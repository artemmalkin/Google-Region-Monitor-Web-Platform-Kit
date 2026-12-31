import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import { randomUUID } from "node:crypto";
import { collectProfile, pendingTaskStatuses } from "./tasks";

const leaseMs = 30_000;
const reconcileMs = 60_000;

type Delivery = {
  taskId: string;
  failures: number;
};

export function deliveryPriority(priority: number, readyAt: Date, now: Date) {
  return Math.max(
    1,
    priority -
      Math.max(
        0,
        Math.floor((now.getTime() - readyAt.getTime()) / (15 * 60_000)),
      ),
  );
}

export async function deliverPending(
  db: PrismaClient,
  queue: Queue,
  now = new Date(),
  providerEnabled = true,
) {
  const leaseId = randomUUID();
  const claimed = await db.$queryRaw<Delivery[]>`
    WITH due AS (
      SELECT d."taskId"
      FROM "TaskDispatch" d
      JOIN "Task" t ON t.id = d."taskId"
      LEFT JOIN "CollectionRun" r ON r."taskId" = t.id
      WHERE d."availableAt" <= ${now}
      AND (${providerEnabled} OR t.type = 'INTERNAL_REPORT' OR t.status = 'CANCELLED')
      AND (
        (t."readyAt" <= ${now} AND t.status IN ('QUEUED', 'RETRY_SCHEDULED', 'CANCELLED'))
        OR (t.status IN ('RUNNING', 'CANCELLING') AND r."leaseUntil" <= ${now})
      )
      ORDER BY d."availableAt", t.priority, t."createdAt"
      LIMIT 10
      FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE "TaskDispatch" d
    SET "leaseId" = ${leaseId}::uuid, "availableAt" = ${new Date(now.getTime() + leaseMs)}
    FROM due
    WHERE d."taskId" = due."taskId"
    RETURNING d."taskId", d.failures
  `;

  let delivered = 0;
  for (const row of claimed) {
    const where = { taskId: row.taskId, leaseId };
    try {
      const task = await db.task.findUnique({
        where: { id: row.taskId },
        include: { collectionRun: true },
      });
      if (!task) continue;
      if (task.status === "CANCELLED") {
        const job = await queue.getJob(task.id + "-" + (task.attemptNo + 1));
        await job?.remove();
        await db.taskDispatch.deleteMany({ where });
        continue;
      }
      const resuming =
        ["RUNNING", "CANCELLING"].includes(task.status) &&
        task.collectionRun !== null &&
        task.collectionRun.leaseUntil <= now;
      if (
        !resuming &&
        (!pendingTaskStatuses.includes(task.status) || task.readyAt > now)
      )
        continue;
      const attempt = task.attemptNo + (resuming ? 0 : 1);
      const jobId = task.id + "-" + attempt;
      const priority = deliveryPriority(task.priority, task.readyAt, now);
      const existing = await queue.getJob(jobId);
      const state = await existing?.getState();
      if (
        existing &&
        (state === "completed" || state === "failed" || state === "unknown")
      )
        await existing.remove();
      if (
        !existing ||
        state === "completed" ||
        state === "failed" ||
        state === "unknown"
      ) {
        await queue.add(
          collectProfile,
          { taskId: task.id, attempt },
          {
            jobId,
            priority,
            removeOnComplete: 1000,
            removeOnFail: 1000,
          },
        );
      } else if (
        existing.priority !== priority &&
        ["waiting", "prioritized", "delayed"].includes(state ?? "")
      ) {
        await existing.changePriority({ priority });
      }
      await db.taskDispatch.updateMany({
        where,
        data: {
          deliveredAt: now,
          availableAt: new Date(
            now.getTime() + (resuming ? 5000 : reconcileMs),
          ),
          leaseId: null,
          failures: 0,
        },
      });
      delivered++;
    } catch {
      const backoff = Math.min(60_000, 1000 * 2 ** Math.min(row.failures, 10));
      await db.taskDispatch.updateMany({
        where,
        data: {
          failures: { increment: 1 },
          availableAt: new Date(
            now.getTime() + backoff + Math.floor(Math.random() * 1000),
          ),
          leaseId: null,
        },
      });
    }
  }
  return delivered;
}
