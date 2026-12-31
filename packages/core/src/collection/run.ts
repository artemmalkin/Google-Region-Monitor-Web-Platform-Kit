import type { Prisma, PrismaClient } from "@prisma/client";
import { setTimeout as sleep } from "node:timers/promises";
import type { CollectionProvider } from "./provider";
import { collectionPlan, collectionRequest, operationSchema } from "./plan";
import { collectionResultSchema, object, parseProviderResult } from "./results";
import {
  appendRoutedArticles,
  compileReport,
  renderReport,
  type Compilation,
} from "./report";
import { collectRoutedArticles } from "./routed-articles";
import { compileInternalReport } from "./internal-report";
import { collectRssReportItems } from "../rss/search";
import { rssKeywordsInput } from "../rss/settings";
import { personalReportTypes } from "../tasks";
import {
  beginFinalization,
  claimCollection,
  collectionTransaction,
  finishCollection,
  releaseInterruptedCollection,
  renewCollection,
  reserveSubmission,
  savePlan,
  suspendCollection,
  updateCollection,
  type Claim,
  type CollectionJob,
} from "./store";

type Settings = {
  providerEnabled?: boolean;
  estimates?: import("./costs").Estimates;
  concurrency: number | (() => Promise<number>);
  maxOperations: number;
  searchTypes: string[];
  withAi: boolean;
  secret: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  onFinalizationTimeout?: (taskId: string) => void;
};

const defaultPoll = 3500;
const defaultTimeout = 6 * 60_000;
const maxFinalizationAttempts = 2;
const finalizationTimeoutMs = 5 * 60_000;
const fallbackNotice =
  "Отчёт восстановлен из результатов провайдера. Сборка с данными кэшей прервалась.";
const operationSchedule = {
  position: true,
  spec: true,
  status: true,
  errorCode: true,
  submissions: true,
  providerRef: true,
  nextActionAt: true,
  expiresAt: true,
} as const;
type ScheduledOperation = Prisma.CollectionOperationGetPayload<{
  select: typeof operationSchedule;
}>;

export function createCollectionProcessor(
  db: PrismaClient,
  provider: CollectionProvider,
  settings: Settings,
) {
  const pollMs = settings.pollIntervalMs ?? defaultPoll;
  const maxPollMs = settings.pollTimeoutMs ?? defaultTimeout;
  // Keep the expensive cache reads and rendering to one report per Worker.
  let finalization = Promise.resolve();
  async function finalize(
    claim: Claim,
    action: (reduced: boolean) => Promise<void>,
  ) {
    const previous = finalization;
    let release!: () => void;
    finalization = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      if (!(await renewCollection(db, claim))) return;
      const tries = await beginFinalization(db, claim);
      if (tries > maxFinalizationAttempts) {
        await finishCollection(db, claim, {
          kind: "failure",
          error: "REPORT_FINALIZATION_FAILED",
        });
      } else {
        const timer =
          settings.onFinalizationTimeout &&
          setTimeout(
            () => settings.onFinalizationTimeout?.(claim.taskId),
            finalizationTimeoutMs,
          ).unref();
        try {
          await action(tries > 1);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    } finally {
      release();
    }
  }

  async function rememberResult(
    claim: Claim,
    row: ScheduledOperation,
    payload: unknown,
    providerRef: string,
  ) {
    const operation = operationSchema.parse(row.spec);
    const result = parseProviderResult(operation, payload, settings.secret);
    await updateCollection(db, claim, row.position, {
      status: result.pages.length ? "DONE" : "FAILED",
      result,
      resultAt: new Date(),
      providerRef,
      errorCode: result.pages.length
        ? null
        : (result.warnings[0] ?? "PROVIDER_RESULT_ERROR"),
    });
  }

  async function submit(claim: Claim, row: ScheduledOperation) {
    const operation = operationSchema.parse(row.spec);
    const outcome = await provider.submit(operation);
    if (outcome.kind === "accepted") {
      // Preserve the reference before additional parsing or any subsequent call.
      await updateCollection(db, claim, row.position, {
        status: "PENDING",
        providerRef: outcome.reference,
        nextActionAt: new Date(Date.now() + pollMs),
        expiresAt: new Date(Date.now() + maxPollMs),
      });
      if (outcome.result !== undefined)
        await rememberResult(claim, row, outcome.result, outcome.reference);
      return;
    }
    if (outcome.kind === "overloaded" && row.submissions + 1 < 3) {
      await updateCollection(db, claim, row.position, {
        status: "READY",
        nextActionAt: new Date(Date.now() + outcome.delayMs),
      });
      return;
    }
    await updateCollection(
      db,
      claim,
      row.position,
      outcome.kind === "unknown"
        ? { status: "UNKNOWN", errorCode: "PROVIDER_OUTCOME_UNKNOWN" }
        : {
            status: "FAILED",
            errorCode:
              outcome.kind === "rejected"
                ? outcome.code
                : "PROVIDER_OVERLOADED",
          },
    );
  }

  async function poll(claim: Claim, row: ScheduledOperation) {
    if (!row.providerRef || !row.expiresAt) {
      await updateCollection(db, claim, row.position, {
        status: "UNKNOWN",
        errorCode: "PROVIDER_POLL_TIMEOUT",
      });
      return;
    }
    const outcome = await provider.poll(row.providerRef);
    if (outcome.kind === "result") {
      await rememberResult(claim, row, outcome.result, row.providerRef);
      return;
    }
    const now = Date.now();
    const expiresAt = row.expiresAt.getTime();
    await updateCollection(
      db,
      claim,
      row.position,
      outcome.kind === "failed"
        ? { status: "FAILED", errorCode: outcome.code }
        : now >= expiresAt
          ? { status: "UNKNOWN", errorCode: "PROVIDER_POLL_TIMEOUT" }
          : {
              nextActionAt: new Date(
                Math.min(expiresAt, now + Math.max(pollMs, outcome.delayMs)),
              ),
            },
    );
  }

  return async (job: CollectionJob) => {
    const started = await claimCollection(db, job, settings.providerEnabled);
    if (!started) return;
    const { task, claim } = started;
    const heartbeat = setInterval(() => {
      void renewCollection(db, claim).catch(() => undefined);
    }, 25_000);
    try {
      const internal = task.type === "INTERNAL_REPORT";
      const prepared = collectionRequest.safeParse(
        internal
          ? { ...object(task.requestConfig), mode: "google_api" }
          : task.requestConfig,
      );
      if (!prepared.success) {
        await finishCollection(db, claim, {
          kind: "failure",
          error: "COLLECTION_ERROR",
        });
        return;
      }
      const config = prepared.data;
      if (internal) {
        await finalize(claim, async () => {
          const compiled = task.initiatedById
            ? await compileInternalReport(
                db,
                {
                  profileId: task.profileId,
                  initiatedById: task.initiatedById,
                  profileConfig: task.revision.configJson,
                },
                config,
                new Date(),
                settings.secret,
              ).catch(() => {
                console.error("Could not compile the internal report.");
                return null;
              })
            : null;
          await finishCollection(
            db,
            claim,
            compiled
              ? {
                  kind: "success",
                  content: compiled.content,
                  summary: compiled.summary,
                  html: renderReport(compiled.content),
                }
              : {
                  kind: "failure",
                  error: "COLLECTION_ERROR",
                  safelyRetryable: Boolean(task.initiatedById),
                },
          );
        });
        return;
      }
      if (
        !(await db.collectionOperation.count({ where: { taskId: task.id } }))
      ) {
        if (
          config.mode !== "2captcha_scrape" &&
          (!settings.searchTypes.includes(config.searchType) ||
            (config.withAi && !settings.withAi))
        ) {
          await finishCollection(db, claim, {
            kind: "failure",
            error: "PROVIDER_UNSUPPORTED",
          });
          return;
        }
        const plan = collectionPlan(config, settings.maxOperations);
        if (!plan) {
          await finishCollection(db, claim, {
            kind: "failure",
            error: "COLLECTION_LIMIT",
          });
          return;
        }
        await savePlan(db, claim, plan, settings.estimates);
      }

      while (await renewCollection(db, claim)) {
        const [current, rows] = await Promise.all([
          db.task.findUniqueOrThrow({
            where: { id: task.id },
            select: { status: true },
          }),
          db.collectionOperation.findMany({
            where: { taskId: task.id },
            orderBy: { position: "asc" },
            select: operationSchedule,
          }),
        ]);
        const cancelling = current.status === "CANCELLING";
        const unknown = rows.some((row) => row.status === "UNKNOWN");
        const authFailure = rows.some(
          (row) => row.errorCode === "PROVIDER_AUTH_OR_BALANCE",
        );
        const scrapeBlocked = rows.some(
          (row) => row.errorCode === "GOOGLE_BLOCKED",
        );
        const [nextPoll] = rows
          .filter((row) => row.status === "PENDING")
          .sort((a, b) => a.nextActionAt.getTime() - b.nextActionAt.getTime());

        if (cancelling || authFailure || scrapeBlocked) {
          const skip = rows.filter(
            (row) =>
              row.status === "READY" &&
              (cancelling ||
                authFailure ||
                operationSchema.parse(row.spec).source === "scrape"),
          );
          if (skip.length) {
            await collectionTransaction(db, claim, async (tx) => {
              await tx.collectionOperation.updateMany({
                where: {
                  taskId: task.id,
                  status: "READY",
                  position: { in: skip.map((row) => row.position) },
                },
                data: {
                  status: "SKIPPED",
                  errorCode: scrapeBlocked ? "GOOGLE_BLOCKED_SKIP" : null,
                },
              });
            });
            continue;
          }
        }

        const ready = rows.filter((row) => row.status === "READY");
        if (!ready.length && !nextPoll) {
          if (cancelling) {
            await finishCollection(db, claim, {
              kind: unknown ? "unknown" : "cancelled",
            });
          } else {
            await finalize(claim, async (reduced) => {
              const collected = await db.collectionOperation.findMany({
                where: { taskId: task.id },
                orderBy: { position: "asc" },
                select: { spec: true, result: true, errorCode: true },
              });
              const profile = object(task.revision.configJson);
              const generatedAt = new Date();
              const profileKeywords =
                !reduced &&
                task.type !== "SUPPLEMENTAL_REPORT" &&
                !personalReportTypes.includes(task.type);
              const importantKeywords = reduced
                ? []
                : (rssKeywordsInput.safeParse(profile.importantKeywords).data ??
                  []);
              const addedKeywords = profileKeywords
                ? [
                    ...(rssKeywordsInput.safeParse(profile.rssKeywords).data ??
                      []),
                    ...importantKeywords,
                  ]
                : [];
              const originals = new Set(
                config.queries.map(({ text }) => text.trim()),
              );
              const rssKeywords = [...new Set(addedKeywords)].filter(
                (text) => !originals.has(text),
              );
              const reportConfig = {
                ...config,
                rssKeywords,
                importantKeywords,
              };
              const rss = reduced
                ? []
                : await collectRssReportItems(
                    db,
                    reportConfig,
                    generatedAt,
                  ).catch(() => {
                    console.error(
                      "Could not read the RSS cache for the report.",
                    );
                    return [];
                  });
              const compiled = compileReport(
                typeof profile.name === "string"
                  ? profile.name
                  : task.profileId,
                reportConfig,
                collected.map((row) => ({
                  operation: operationSchema.parse(row.spec),
                  result: row.result
                    ? collectionResultSchema.parse(row.result)
                    : null,
                  errorCode: row.errorCode,
                })),
                generatedAt,
                settings.secret,
                rss,
              );
              const routed = reduced
                ? []
                : await collectRoutedArticles(
                    db,
                    config,
                    generatedAt,
                    profileKeywords ? profile : undefined,
                  ).catch(() => {
                    console.error(
                      "Could not read the routed article cache for the report.",
                    );
                    return [];
                  });
              const content: Compilation = appendRoutedArticles(
                compiled.content,
                routed,
                settings.secret,
              );
              if (reduced) content.finalizationNotice = fallbackNotice;
              const { summary } = content;
              const hasResults =
                summary.pages ||
                summary.rssLinks ||
                summary.gdeltLinks ||
                summary.routedLinks;
              if (unknown && !hasResults) {
                await finishCollection(db, claim, { kind: "unknown" });
              } else if (!hasResults) {
                await finishCollection(db, claim, {
                  kind: "failure",
                  error: authFailure
                    ? "PROVIDER_AUTH_OR_BALANCE"
                    : scrapeBlocked
                      ? "GOOGLE_BLOCKED"
                      : "PROVIDER_UNAVAILABLE",
                });
              } else {
                await finishCollection(db, claim, {
                  kind:
                    reduced || unknown || !summary.pages || summary.diagnostics
                      ? "partial"
                      : "success",
                  content,
                  summary,
                  html: renderReport(content),
                });
              }
            });
          }
          return;
        }

        const now = Date.now();
        if (nextPoll && nextPoll.nextActionAt.getTime() <= now) {
          await poll(claim, nextPoll);
          continue;
        }
        const dueSubmit = ready.find(
          (row) => row.nextActionAt.getTime() <= now,
        );
        if (
          dueSubmit &&
          (await reserveSubmission(
            db,
            claim,
            dueSubmit.position,
            typeof settings.concurrency === "number"
              ? settings.concurrency
              : await settings.concurrency(),
          ))
        ) {
          await submit(claim, dueSubmit);
          continue;
        }
        if (!nextPoll) {
          const retryAt = Math.min(
            ...ready.map((row) => row.nextActionAt.getTime()),
          );
          await suspendCollection(
            db,
            claim,
            new Date(Math.max(now + 1000, retryAt)),
          );
          return;
        }
        const dueAt = nextPoll.nextActionAt.getTime();
        await sleep(Math.min(1000, Math.max(10, dueAt - now)));
      }
    } catch (error) {
      clearInterval(heartbeat);
      if (error instanceof Error && error.message === "COLLECTION_LEASE_LOST")
        return;
      // Let the same attempt resume promptly after an exception. After a
      // process exit the persisted lease and finalization budget take over.
      await releaseInterruptedCollection(db, claim).catch(() => undefined);
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  };
}
