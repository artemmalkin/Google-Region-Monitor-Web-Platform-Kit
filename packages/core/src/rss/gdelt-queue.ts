import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { gdeltMinuteMs } from "./gdelt-stream";

export const gdeltMonitorId = "web-ngrams";
export const gdeltLagMs = 10 * gdeltMinuteMs;
const initialLookback = 25 * gdeltMinuteMs;
const retryDelay = 5 * gdeltMinuteMs;

type GdeltJob = {
  minute: Date;
  retry: boolean;
  lease: string;
  timeoutMs: number;
};

type GdeltOutcome =
  | { kind: "success"; matches: number; domains: number }
  | { kind: "missing" }
  | { kind: "error"; error: string; pauseUntil?: Date };

async function defer(
  tx: Prisma.TransactionClient,
  minute: Date,
  error: string,
  now: Date,
) {
  const prior = await tx.gdeltRetryFile.findUnique({ where: { minute } });
  const attempts = (prior?.attempts ?? 0) + 1;
  const delay = Math.min(
    120 * gdeltMinuteMs,
    retryDelay * 2 ** Math.min(attempts - 1, 5),
  );
  const data = { attempts, error, nextAt: new Date(+now + delay) };
  await tx.gdeltRetryFile.upsert({
    where: { minute },
    create: { minute, ...data },
    update: data,
  });
}

const floorMinute = (time: number) =>
  new Date(Math.floor(time / gdeltMinuteMs) * gdeltMinuteMs);

export function claimGdeltFile(db: PrismaClient, now: Date, cutoff: Date) {
  return db.$transaction(async (tx): Promise<GdeltJob | undefined> => {
    await tx.gdeltMonitor.upsert({
      where: { id: gdeltMonitorId },
      create: {
        id: gdeltMonitorId,
        nextMinute: floorMinute(+now - initialLookback),
        nextAt: now,
      },
      update: {},
    });
    const [monitor] = await tx.$queryRaw<
      {
        nextMinute: Date;
        currentMinute: Date | null;
        lease: string | null;
      }[]
    >`
      SELECT "nextMinute", "currentMinute", lease FROM "GdeltMonitor"
      WHERE id = ${gdeltMonitorId} AND "nextAt" <= ${now} FOR UPDATE
    `;
    if (!monitor) return;
    let cursor = new Date(Math.max(+monitor.nextMinute, +cutoff));
    const expired =
      monitor.lease && monitor.currentMinute && monitor.currentMinute >= cutoff;
    if (expired && monitor.currentMinute) {
      await defer(tx, monitor.currentMinute, "WORKER_INTERRUPTED", now);
      if (+monitor.currentMinute === +cursor)
        cursor = new Date(+cursor + gdeltMinuteMs);
    }
    const latest = floorMinute(+now - gdeltLagMs);
    const retry =
      cursor > latest
        ? await tx.gdeltRetryFile.findFirst({
            where: { nextAt: { lte: now }, minute: { gte: cutoff } },
            orderBy: [{ nextAt: "asc" }, { minute: "asc" }],
          })
        : null;
    const minute = retry?.minute ?? (cursor <= latest ? cursor : null);
    const lease = minute ? randomUUID() : null;
    const timeoutMs = (retry ? 8 : 4) * gdeltMinuteMs;
    if (minute || monitor.lease || +cursor !== +monitor.nextMinute) {
      await tx.gdeltMonitor.update({
        where: { id: gdeltMonitorId },
        data: {
          nextMinute: cursor,
          currentMinute: minute,
          lease,
          ...(minute && { startedAt: now }),
          nextAt: minute ? new Date(+now + timeoutMs + gdeltMinuteMs) : now,
          ...(expired && {
            lastError: "WORKER_INTERRUPTED",
            lastFailedMinute: monitor.currentMinute,
          }),
        },
      });
    }
    if (minute && lease)
      return { minute, retry: Boolean(retry), lease, timeoutMs };
  });
}

export function finishGdeltFile(
  db: PrismaClient,
  job: GdeltJob,
  outcome: GdeltOutcome,
  now: Date,
) {
  return db.$transaction(async (tx) => {
    const data: Prisma.GdeltMonitorUpdateManyMutationInput = {
      lease: null,
      currentMinute: null,
      nextAt:
        outcome.kind === "error" && outcome.pauseUntil
          ? outcome.pauseUntil
          : now,
      ...(!job.retry && { nextMinute: new Date(+job.minute + gdeltMinuteMs) }),
    };
    if (outcome.kind === "success") {
      Object.assign(data, {
        processedAt: now,
        lastFileMinute: job.minute,
        files: { increment: 1 },
        lastMatches: outcome.matches,
        lastDomains: outcome.domains,
      });
    } else if (outcome.kind === "missing") {
      data.missingFiles = { increment: 1 };
    } else {
      data.lastError = outcome.error;
      data.lastFailedMinute = job.minute;
    }
    const updated = await tx.gdeltMonitor.updateMany({
      where: { id: gdeltMonitorId, lease: job.lease },
      data,
    });
    if (!updated.count) return;
    if (outcome.kind === "error")
      await defer(tx, job.minute, outcome.error, now);
    else if (job.retry) {
      await tx.gdeltRetryFile.deleteMany({ where: { minute: job.minute } });
      await tx.gdeltMonitor.updateMany({
        where: { id: gdeltMonitorId, lastFailedMinute: job.minute },
        data: { lastError: null, lastFailedMinute: null },
      });
    }
  });
}
