import type { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { availableParallelism, loadavg } from "node:os";
import { setImmediate as yieldToWorker } from "node:timers/promises";
import { createRelevanceModel } from "../../../packages/core/src/collection/report-relevance";
import {
  readRelevanceArticleBatch,
  relevanceArticleKey,
  scanRelevanceExamples,
} from "../../../packages/core/src/collection/report-relevance-scan";

const sampleSize = 1200;
const modelIntervalMs = 120_000;
const tickIntervalMs = 4000;

function resourcesAvailable() {
  return (
    process.availableMemory() >= 512 * 1024 * 1024 &&
    loadavg()[0] < Math.max(1, availableParallelism() * 0.9)
  );
}

type Version = {
  id: string;
  gotoRevision: number;
  relevanceRankedAt: Date | null;
};

async function nextVersion(db: PrismaClient, modelSince: Date) {
  const [dirty] = await db.$queryRaw<Version[]>`
    SELECT id, "gotoRevision", "relevanceRankedAt" FROM "ReportVersion"
    WHERE "relevanceRevision" IS DISTINCT FROM "gotoRevision"
      AND status IN ('SUCCESS', 'PARTIAL') AND content IS NOT NULL
    ORDER BY "generatedAt" DESC, id DESC LIMIT 1
  `;
  if (dirty) return dirty;
  return db.reportVersion.findFirst({
    where: {
      relevanceRankedAt: { lt: modelSince },
      status: { in: ["SUCCESS", "PARTIAL"] },
    },
    orderBy: [{ relevanceRankedAt: "asc" }, { id: "asc" }],
    select: { id: true, gotoRevision: true, relevanceRankedAt: true },
  });
}

export async function rankNextReport(
  db: PrismaClient,
  score: ReturnType<typeof createRelevanceModel>,
  modelSince: Date,
  keepGoing = () => true,
) {
  const version = await nextVersion(db, modelSince);
  if (!version) return;
  const { id, gotoRevision } = version;
  const scores: { position: number; score: number }[] = [];
  let offset = 0;
  let total: number;
  do {
    if (!keepGoing()) return;
    const batch = await readRelevanceArticleBatch(db, id, offset, gotoRevision);
    if (!batch || batch.revision !== gotoRevision) return;
    total = batch.total;
    const keys = batch.articles.map(relevanceArticleKey);
    const chosenKeys = [...new Set(keys.filter((key) => key !== null))];
    const chosen = new Set(
      chosenKeys.length
        ? (
            await db.dailyLink.findMany({
              where: { key: { in: chosenKeys } },
              select: { key: true },
            })
          ).map(({ key }) => key)
        : [],
    );
    for (const [index, article] of batch.articles.entries()) {
      if (index % 64 === 0) await yieldToWorker();
      const key = keys[index];
      scores.push({
        position: offset + index + 1,
        score: score(article, key !== null && chosen.has(key)),
      });
    }
    offset += batch.articles.length;
  } while (offset < total);

  if (!keepGoing()) return;
  scores.sort(
    (first, second) =>
      second.score - first.score || first.position - second.position,
  );
  const order = scores.some(({ position }, index) => position !== index + 1)
    ? scores.map(({ position }) => position)
    : [];
  await db.reportVersion.updateMany({
    where: { id, gotoRevision, relevanceRankedAt: version.relevanceRankedAt },
    data: {
      relevanceRankedAt: new Date(),
      relevanceRevision: gotoRevision,
      relevanceOrder: order,
    },
  });
}

export function startReportRelevance(db: PrismaClient) {
  let active: Promise<void> | undefined;
  let stopped = false;
  let model:
    | {
        signature: string;
        since: Date;
        score: ReturnType<typeof createRelevanceModel>;
      }
    | undefined;
  let refreshAt = 0;
  let historyCount = 0;

  async function run() {
    const enabled = Boolean(
      (
        await db.reportPolicy.findUnique({
          where: { id: "reports" },
          select: { relevanceEnabled: true },
        })
      )?.relevanceEnabled,
    );
    if (!enabled) {
      model = undefined;
      refreshAt = 0;
      historyCount = 0;
      return;
    }
    if (stopped || !resourcesAvailable()) return;
    const now = new Date();
    if (historyCount > 0) await scanRelevanceExamples(db, now);
    if (now.getTime() >= refreshAt) {
      const [history, samples] = await Promise.all([
        db.dailyLink.aggregate({ _count: true, _max: { addedAt: true } }),
        db.reportRelevanceExample.findMany({
          orderBy: [{ addedAt: "desc" }, { key: "desc" }],
          take: sampleSize,
          select: { key: true, title: true, snippet: true },
        }),
      ]);
      historyCount = history._count;
      const digest = createHash("sha256").update(JSON.stringify(history));
      for (const sample of samples) digest.update(JSON.stringify(sample));
      const signature = digest.digest("hex");
      if (signature !== model?.signature)
        model = { signature, since: now, score: createRelevanceModel(samples) };
      refreshAt = now.getTime() + modelIntervalMs;
    }
    if (model) {
      await rankNextReport(
        db,
        model.score,
        model.since,
        () => !stopped && resourcesAvailable(),
      );
    }
  }

  const timer = setInterval(() => {
    active ??= run()
      .catch(() => {
        if (!stopped) console.error("DOCX report relevance update failed.");
      })
      .finally(() => {
        active = undefined;
      });
  }, tickIntervalMs);

  return async () => {
    stopped = true;
    clearInterval(timer);
    await active;
  };
}
