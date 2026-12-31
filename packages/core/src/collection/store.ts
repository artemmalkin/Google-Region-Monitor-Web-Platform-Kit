import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import {
  finishCancellationIfIdle,
  publishPreparedOutcome,
  finishTaskInTransaction,
  startTaskInTransaction,
  taskLock,
  type Outcome,
} from "../tasks";
import type { Estimates } from "./costs";
import type { Operation } from "./plan";

const leaseMs = 90_000;
const running = ["RUNNING", "CANCELLING"] as const;

export type CollectionJob = { taskId: string; attempt: number };
export type Claim = CollectionJob & { lease: string };
const collectionTransactionOptions = { maxWait: 10_000, timeout: 15_000 };

export async function claimCollection(
  db: PrismaClient,
  job: CollectionJob,
  providerEnabled = true,
) {
  return db.$transaction(async (tx) => {
    await taskLock(tx);
    const task = await tx.task.findUnique({
      where: { id: job.taskId },
      include: {
        collectionRun: true,
        revision: { select: { configJson: true } },
      },
    });
    if (!task || (!providerEnabled && task.type !== "INTERNAL_REPORT"))
      return null;
    const now = new Date();
    const resuming = running.some((status) => status === task.status);
    if (resuming) {
      if (
        !task.collectionRun ||
        task.attemptNo !== job.attempt ||
        task.collectionRun.attempt !== job.attempt ||
        task.collectionRun.leaseUntil > now
      )
        return null;
      await tx.collectionOperation.updateMany({
        where: { taskId: task.id, status: "SENDING" },
        data: { status: "UNKNOWN", errorCode: "PROVIDER_OUTCOME_UNKNOWN" },
      });
      await tx.taskDispatch.deleteMany({ where: { taskId: task.id } });
    } else if (!(await startTaskInTransaction(tx, task.id, job.attempt, now))) {
      return null;
    }

    const lease = randomUUID();
    const state = {
      attempt: job.attempt,
      lease,
      leaseUntil: new Date(now.getTime() + leaseMs),
    };
    await tx.collectionRun.upsert({
      where: { taskId: task.id },
      create: { taskId: task.id, ...state },
      update: state,
    });
    return { task, claim: { ...job, lease } };
  }, collectionTransactionOptions);
}

function owns(claim: Claim) {
  return { ...claim, leaseUntil: { gt: new Date() } };
}

export async function renewCollection(db: PrismaClient, claim: Claim) {
  const count = await db.collectionRun.updateMany({
    where: owns(claim),
    data: { leaseUntil: new Date(Date.now() + leaseMs) },
  });
  return count.count === 1;
}

// Serialize every provider reservation with recovery and state transitions.
export function collectionTransaction<T>(
  db: PrismaClient,
  claim: Claim,
  action: (tx: Prisma.TransactionClient) => Promise<T>,
  options = collectionTransactionOptions,
) {
  return db.$transaction(async (tx) => {
    await taskLock(tx);
    if (
      !(await tx.collectionRun.findFirst({
        where: owns(claim),
        select: { taskId: true },
      }))
    )
      throw new Error("COLLECTION_LEASE_LOST");
    return action(tx);
  }, options);
}

export async function savePlan(
  db: PrismaClient,
  claim: Claim,
  plan: Operation[],
  estimates?: Estimates,
) {
  return collectionTransaction(db, claim, async (tx) => {
    await tx.collectionOperation.createMany({
      data: plan.map((spec, position) => ({
        taskId: claim.taskId,
        position,
        spec,
        estimatedAmount:
          spec.source === "scrape" ? estimates?.scrape : estimates?.google,
      })),
      skipDuplicates: true,
    });
  });
}

export function reserveSubmission(
  db: PrismaClient,
  claim: Claim,
  position: number,
  limit: number,
) {
  return collectionTransaction(db, claim, async (tx) => {
    const current = await tx.task.findUniqueOrThrow({
      where: { id: claim.taskId },
      select: { status: true },
    });
    if (current.status !== "RUNNING") return false;
    const count = await tx.collectionOperation.count({
      where: { status: { in: ["SENDING", "PENDING"] } },
    });
    if (count >= limit) return false;
    const reserved = await tx.collectionOperation.updateMany({
      where: {
        taskId: claim.taskId,
        position,
        status: "READY",
        nextActionAt: { lte: new Date() },
      },
      data: { status: "SENDING", submissions: { increment: 1 } },
    });
    return reserved.count === 1;
  });
}

export async function updateCollection(
  db: PrismaClient,
  claim: Claim,
  position: number,
  data: Prisma.CollectionOperationUpdateInput,
) {
  await collectionTransaction(db, claim, async (tx) => {
    await tx.collectionOperation.update({
      where: { taskId_position: { taskId: claim.taskId, position } },
      data,
    });
  });
}

export async function suspendCollection(
  db: PrismaClient,
  claim: Claim,
  resumeAt: Date,
) {
  await collectionTransaction(db, claim, async (tx) => {
    await tx.collectionRun.update({
      where: { taskId: claim.taskId },
      data: { leaseUntil: resumeAt },
    });
  });
}

export async function beginFinalization(db: PrismaClient, claim: Claim) {
  const [row] = await db.$queryRaw<{ finalizationAttempts: number }[]>`
    UPDATE "CollectionRun" SET "finalizationAttempts" = "finalizationAttempts" + 1
    WHERE "taskId" = ${claim.taskId}::uuid AND attempt = ${claim.attempt}
      AND lease = ${claim.lease}::uuid AND "leaseUntil" > CURRENT_TIMESTAMP
    RETURNING "finalizationAttempts"
  `;
  if (!row) throw new Error("COLLECTION_LEASE_LOST");
  return row.finalizationAttempts;
}

export async function releaseInterruptedCollection(
  db: PrismaClient,
  claim: Claim,
) {
  await db.collectionRun.updateMany({
    where: { taskId: claim.taskId, attempt: claim.attempt, lease: claim.lease },
    data: { leaseUntil: new Date(Date.now() + 5000) },
  });
}

export async function finishCollection(
  db: PrismaClient,
  claim: Claim,
  outcome: Outcome,
) {
  return publishPreparedOutcome(db, claim.taskId, outcome, (supplement) =>
    collectionTransaction(
      db,
      claim,
      async (tx) => {
        const task = await finishTaskInTransaction(
          tx,
          claim.taskId,
          claim.attempt,
          outcome,
          new Date(),
          supplement,
        );
        await tx.collectionRun.delete({ where: { taskId: claim.taskId } });
        return task;
      },
      { maxWait: 10_000, timeout: 45_000 },
    ),
  );
}

export async function requeueInterruptedCollections(
  db: PrismaClient,
  now = new Date(),
  providerEnabled = true,
) {
  const idleCancellations: Prisma.TaskWhereInput = {
    status: "CANCELLING",
    collections: { none: { status: { in: ["SENDING", "PENDING"] } } },
  };
  if (
    await db.task.findFirst({ where: idleCancellations, select: { id: true } })
  ) {
    await db.$transaction(async (tx) => {
      await taskLock(tx);
      const tasks = await tx.task.findMany({
        where: idleCancellations,
        take: 10,
        orderBy: { updatedAt: "asc" },
        select: { id: true, attemptNo: true },
      });
      for (const task of tasks) await finishCancellationIfIdle(tx, task, now);
    });
  }
  await db.$executeRaw`
    INSERT INTO "TaskDispatch" ("taskId", "availableAt", "failures")
    SELECT r."taskId", ${now}, 0
    FROM "CollectionRun" r
    JOIN "Task" t on t.id = r."taskId" AND t."attemptNo" = r.attempt
    WHERE r."leaseUntil" <= ${now} AND t.status IN ('RUNNING', 'CANCELLING')
      AND (${providerEnabled} OR t.type = 'INTERNAL_REPORT')
    ON CONFLICT ("taskId") DO NOTHING
  `;
}
