import type { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { availableParallelism, loadavg } from "node:os";
import { setImmediate as yieldToWorker } from "node:timers/promises";
import { createRelevanceModel } from "../../../packages/core/src/collection/report-relevance";
import {
  readRelevanceArticleBatch,
  relevanceArticleKey,
  relevanceBatchSize,
  scanRelevanceExamples,
} from "../../../packages/core/src/collection/report-relevance-scan";

const sampleSize = 1200;
const modelIntervalMs = 120_000;
const tickIntervalMs = 4000;

export function relevanceWorkSchedule(
  memoryBytes: number,
  minuteLoad: number,
  cores: number,
) {
  if (memoryBytes < 512 * 1024 * 1024)
    return { batchSize: 0, intervalMs: tickIntervalMs };
  if (minuteLoad >= Math.max(1, cores * 0.9))
    return { batchSize: 128, intervalMs: 16_000 };
  return { batchSize: relevanceBatchSize, intervalMs: tickIntervalMs };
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

type Ranking = {
  version: Version;
  scores: { position: number; score: number }[];
};

async function rankReportBatch(
  db: PrismaClient,
  score: ReturnType<typeof createRelevanceModel>,
  modelSince: Date,
  now: Date,
  batchSize: number,
  previous?: Ranking,
): Promise<Ranking | undefined> {
  const version = previous?.version ?? (await nextVersion(db, modelSince));
  if (!version) return;
  const { id, gotoRevision } = version;
  const scores = previous?.scores ?? [];
  const offset = scores.length;
  const batch = await readRelevanceArticleBatch(
    db,
    id,
    offset,
    gotoRevision,
    batchSize,
  );
  if (!batch || batch.revision !== gotoRevision) return;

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
  if (scores.length < batch.total) return { version, scores };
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
      relevanceRankedAt: now,
      relevanceRevision: gotoRevision,
      relevanceOrder: order,
    },
  });
}

export function createReportRelevanceRun(db: PrismaClient) {
  let ranking: Ranking | undefined;
  let model:
    | {
        signature: string;
        since: Date;
        score: ReturnType<typeof createRelevanceModel>;
      }
    | undefined;
  let refreshAt = 0;
  let historyCount = 0;

  return async (now: Date, batchSize: number) => {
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
      ranking = undefined;
      refreshAt = 0;
      historyCount = 0;
      return;
    }
    if (!batchSize) return;
    // Finish a multi-batch report with one model; load fresh examples on the next pass.
    if (!ranking && now.getTime() >= refreshAt) {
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
    if (historyCount > 0) await scanRelevanceExamples(db, now, batchSize);
    if (model)
      ranking = await rankReportBatch(
        db,
        model.score,
        model.since,
        now,
        batchSize,
        ranking,
      );
  };
}

export function startReportRelevance(db: PrismaClient) {
  const run = createReportRelevanceRun(db);
  let active: Promise<void> | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  function tick() {
    const { batchSize, intervalMs } = relevanceWorkSchedule(
      process.availableMemory(),
      loadavg()[0],
      availableParallelism(),
    );
    active = run(new Date(), batchSize)
      .catch(() => {
        if (!stopped) console.error("DOCX report relevance update failed.");
      })
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  }
  timer = setTimeout(tick, tickIntervalMs);

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
