import {
  Prisma,
  type PrismaClient,
  type Task,
  type TaskStatus,
  type TaskType,
} from "@prisma/client";
import {
  GenerationError,
  hashGeneration,
  prepareGeneration,
  type GenerationOptions,
} from "./generation";
import {
  appendSupplementalReport,
  isRenderedReport,
} from "./collection/report";
import {
  augmentationData,
  commitAugmentation,
  latestGlobalReport,
  readGlobalReport,
} from "./collection/report-augmentation";

export const collectionQueue = "grm-collection";
export const collectProfile = "collect-profile";
export const pendingTaskStatuses: TaskStatus[] = ["QUEUED", "RETRY_SCHEDULED"];
export const activeStatuses: TaskStatus[] = [
  ...pendingTaskStatuses,
  "RUNNING",
  "WAITING",
  "CANCELLING",
];
const maxAttempts = 4;
const maxTasksPerProfile = 10;
const maxTasksPerAccount = 5;

export async function taskLock(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(190482, 3)`;
}

export const personalReportTypes: TaskType[] = [
  "CUSTOM_QUERY",
  "USER_REPORT",
  "INTERNAL_REPORT",
];
export const globalReportTypes: TaskType[] = [
  "PROFILE_REPORT",
  "SCHEDULED_REPORT",
];
export const reportRoutingSources: readonly TaskType[] = [
  ...globalReportTypes,
  "SUPPLEMENTAL_REPORT",
  "CUSTOM_QUERY",
  "USER_REPORT",
];
export const reportRendererVersion = "html-v4";

type Request = (
  | { quickQuery: string; initiatedById: string }
  | { quickQuery?: never; initiatedById?: string }
) & {
  global?: boolean;
  supplemental?: boolean;
  supplementalQueries?: string[];
  internal?: true;
  profileId: string;
  profileRevision: number;
  profileConfig: Prisma.JsonValue;
  options: GenerationOptions;
  priority: number;
  now: Date;
  idempotency?: { key: string; intent: string };
};

async function subscriber(
  tx: Prisma.TransactionClient,
  taskId: string,
  userId: string,
) {
  const identity = { taskId, userId };
  await tx.taskSubscriber.upsert({
    where: { taskId_userId: identity },
    create: identity,
    update: {},
  });
}

async function setRequest(
  tx: Prisma.TransactionClient,
  taskId: string,
  request: Request,
) {
  if (!request.initiatedById || !request.idempotency) return;
  await tx.taskRequest.create({
    data: { userId: request.initiatedById, ...request.idempotency, taskId },
  });
}

function event(
  tx: Prisma.TransactionClient,
  task: Pick<Task, "id" | "status">,
  action: string,
) {
  return tx.taskEvent.create({
    data: { taskId: task.id, status: task.status, action },
  });
}

export async function enqueueProfile(
  tx: Prisma.TransactionClient,
  request: Request,
) {
  if (request.initiatedById && request.idempotency) {
    const original = await tx.taskRequest.findUnique({
      where: {
        userId_key: {
          userId: request.initiatedById,
          key: request.idempotency.key,
        },
      },
      include: { task: true },
    });
    if (original) {
      if (original.intent !== request.idempotency.intent)
        throw new GenerationError("KEY_CONFLICT");
      return { task: original.task, reused: true };
    }
  }

  if (
    request.supplemental &&
    !(await latestGlobalReport(tx, request.profileId))
  )
    throw new GenerationError("NO_BASE_REPORT");
  const type = request.supplemental
    ? "SUPPLEMENTAL_REPORT"
    : request.internal
      ? "INTERNAL_REPORT"
      : request.quickQuery
        ? "CUSTOM_QUERY"
        : request.initiatedById
          ? request.global
            ? "PROFILE_REPORT"
            : "USER_REPORT"
          : "SCHEDULED_REPORT";
  const requestConfig = {
    ...prepareGeneration(
      request.profileConfig,
      request.options,
      request.supplementalQueries ?? request.quickQuery,
    ),
    ...(request.supplementalQueries && {
      supplementalQueries: request.supplementalQueries,
    }),
    ...(request.internal && {
      mode: "internal",
      mediaRegionality: false,
      internalCustomQuery: Boolean(request.quickQuery),
    }),
  };
  const dedupeKey = hashGeneration([
    request.profileId,
    request.profileRevision,
    { ...requestConfig, queryIndexes: undefined, overrides: undefined },
    ...(request.supplemental ? [type] : []),
    ...(request.initiatedById && !request.global
      ? [type, request.initiatedById]
      : []),
  ]);
  const existing = await tx.task.findUnique({
    where: { activeKey: dedupeKey },
  });
  if (
    existing &&
    request.initiatedById &&
    (await tx.taskSubscriber.findUnique({
      where: {
        taskId_userId: { taskId: existing.id, userId: request.initiatedById },
      },
    }))
  ) {
    await setRequest(tx, existing.id, request);
    return { task: existing, reused: true };
  }

  if (
    request.initiatedById &&
    (await tx.taskSubscriber.count({
      where: {
        userId: request.initiatedById,
        task: { status: { in: activeStatuses } },
      },
    })) >= maxTasksPerAccount
  )
    throw new GenerationError("QUEUE_LIMIT");

  if (existing) {
    if (request.initiatedById)
      await subscriber(tx, existing.id, request.initiatedById);
    await setRequest(tx, existing.id, request);
    if (
      request.priority < existing.priority &&
      pendingTaskStatuses.includes(existing.status)
    ) {
      const updated = await tx.task.update({
        where: { id: existing.id },
        data: { priority: request.priority },
      });
      await tx.taskDispatch.updateMany({
        where: { taskId: existing.id },
        data: {
          availableAt:
            updated.readyAt > request.now ? updated.readyAt : request.now,
          leaseId: null,
        },
      });
      return { task: updated, reused: true };
    }
    return { task: existing, reused: true };
  }
  if (
    (await tx.task.count({
      where: {
        profileId: request.profileId,
        status: { in: activeStatuses },
      },
    })) >= maxTasksPerProfile
  )
    throw new GenerationError("QUEUE_LIMIT");

  const task = await tx.task.create({
    data: {
      type,
      profileId: request.profileId,
      profileRevision: request.profileRevision,
      initiatedById: request.initiatedById,
      requestConfig,
      dedupeKey,
      activeKey: dedupeKey,
      priority: request.priority,
      readyAt: request.now,
      dispatch: { create: { availableAt: request.now } },
    },
  });
  if (request.initiatedById)
    await subscriber(tx, task.id, request.initiatedById);
  await setRequest(tx, task.id, request);
  await event(tx, task, "task.queued");
  return { task, reused: false };
}

async function scheduleTimestamps(
  tx: Prisma.TransactionClient,
  taskId: string,
  field: "lastStartedAt" | "lastSuccessAt",
  date: Date,
) {
  const schedules = await tx.scheduleRun.findMany({
    where: { taskId },
    distinct: ["scheduleId"],
    select: { scheduleId: true },
  });
  if (!schedules.length) return;
  await tx.profileSchedule.updateMany({
    where: {
      id: { in: schedules.map((item) => item.scheduleId) },
      OR: [{ [field]: null }, { [field]: { lt: date } }],
    },
    data: { [field]: date },
  });
}

export async function startTask(
  db: PrismaClient,
  taskId: string,
  attempt: number,
  now = new Date(),
) {
  return db.$transaction(async (tx) => {
    await taskLock(tx);
    return startTaskInTransaction(tx, taskId, attempt, now);
  });
}

export async function startTaskInTransaction(
  tx: Prisma.TransactionClient,
  taskId: string,
  attempt: number,
  now: Date,
) {
  const task = await tx.task.findUnique({ where: { id: taskId } });
  if (
    !task ||
    !pendingTaskStatuses.includes(task.status) ||
    task.attemptNo + 1 !== attempt ||
    task.readyAt > now
  )
    return null;

  const started = await tx.task.update({
    where: { id: task.id },
    data: {
      status: "RUNNING",
      attemptNo: attempt,
      startedAt: task.startedAt ?? now,
      errorCode: null,
      attempts: {
        create: { number: attempt, status: "RUNNING", startedAt: now },
      },
    },
  });
  await tx.taskDispatch.deleteMany({ where: { taskId } });
  await scheduleTimestamps(tx, taskId, "lastStartedAt", now);
  await event(tx, started, "task.started");
  return started;
}

export async function cancelTask(
  tx: Prisma.TransactionClient,
  task: Task,
  now = new Date(),
) {
  if (!activeStatuses.includes(task.status)) return task;
  if (task.status === "WAITING")
    return (
      (await finishTaskInTransaction(
        tx,
        task.id,
        task.attemptNo,
        { kind: "cancelled" },
        now,
      )) ?? task
    );
  const finish = pendingTaskStatuses.includes(task.status);
  if (!finish) {
    const closed = await finishCancellationIfIdle(tx, task, now);
    if (closed) return closed;
    if (task.status === "CANCELLING") return task;
  }
  const updated = await tx.task.update({
    where: { id: task.id },
    data: finish
      ? { status: "CANCELLED", finishedAt: now, activeKey: null }
      : { status: "CANCELLING" },
  });
  if (finish)
    await tx.taskDispatch.updateMany({
      where: { taskId: task.id },
      data: {
        availableAt: new Date(
          Math.max(task.readyAt.getTime(), now.getTime() + 30_000),
        ),
        leaseId: null,
      },
    });
  await event(
    tx,
    updated,
    finish ? "task.cancelled" : "task.cancellation_requested",
  );
  return updated;
}

// The task lock also guards new submissions and updates from the collector.
export async function finishCancellationIfIdle(
  tx: Prisma.TransactionClient,
  task: Pick<Task, "id" | "attemptNo">,
  now: Date,
) {
  const taskId = task.id;
  if (
    await tx.collectionOperation.findFirst({
      where: { taskId, status: { in: ["SENDING", "PENDING"] } },
      select: { position: true },
    })
  )
    return null;
  const unknown = await tx.collectionOperation.findFirst({
    where: { taskId, status: "UNKNOWN" },
    select: { position: true },
  });
  const cancelled = await finishTaskInTransaction(
    tx,
    taskId,
    task.attemptNo,
    { kind: "cancelled", uncertain: Boolean(unknown) },
    now,
  );
  if (!cancelled) return null;
  await tx.collectionOperation.updateMany({
    where: { taskId, status: "READY" },
    data: { status: "SKIPPED" },
  });
  await tx.collectionRun.deleteMany({ where: { taskId } });
  return cancelled;
}

export type Outcome =
  | {
      kind: "success" | "partial";
      content: Prisma.InputJsonValue;
      summary?: Prisma.InputJsonValue;
      html?: string;
    }
  | {
      kind: "failure";
      error:
        | "PROVIDER_UNAVAILABLE"
        | "PROVIDER_REJECTED"
        | "COLLECTION_ERROR"
        | "PROVIDER_UNSUPPORTED"
        | "COLLECTION_LIMIT"
        | "PROVIDER_AUTH_OR_BALANCE"
        | "REPORT_FINALIZATION_FAILED"
        | "GOOGLE_BLOCKED";
      retryAfterSeconds?: number;
      safelyRetryable?: boolean;
    }
  | { kind: "unknown" }
  | { kind: "cancelled"; uncertain?: boolean };

type SupplementalPublication = {
  base: { id: string; gotoRevision: number } | null;
  usableBase: boolean;
  data?: Prisma.ReportVersionUpdateManyMutationInput;
};

class SupplementalBaseChanged extends Error {}

// Compute the merge and HTML before entering the shared task transaction.
export async function publishPreparedOutcome<T>(
  db: PrismaClient,
  taskId: string,
  outcome: Outcome,
  publish: (supplement?: SupplementalPublication) => Promise<T>,
) {
  if (
    (outcome.kind !== "success" && outcome.kind !== "partial") ||
    !isRenderedReport(outcome.content)
  )
    return publish();
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { type: true, profileId: true },
  });
  if (task?.type !== "SUPPLEMENTAL_REPORT") return publish();
  for (let attempt = 1; ; attempt++) {
    const target = await readGlobalReport(db, task.profileId);
    const base = target
      ? { id: target.id, gotoRevision: target.gotoRevision }
      : null;
    const plan: SupplementalPublication = { base, usableBase: false };
    if (target && isRenderedReport(target.content)) {
      plan.usableBase = true;
      const merged = appendSupplementalReport(target.content, outcome.content);
      if (merged !== target.content)
        plan.data = {
          ...augmentationData(target, merged),
          ...(merged.summary.unresolved > target.content.summary.unresolved && {
            gotoIndexed: false,
          }),
        };
    }
    try {
      return await publish(plan);
    } catch (error) {
      if (!(error instanceof SupplementalBaseChanged) || attempt >= 3)
        throw error;
    }
  }
}

async function saveVersion(
  tx: Prisma.TransactionClient,
  task: Task,
  outcome: Outcome,
  now: Date,
  supplement?: SupplementalPublication,
) {
  if (
    outcome.kind !== "success" &&
    outcome.kind !== "partial" &&
    outcome.kind !== "failure"
  )
    return;
  const key =
    task.type === "SUPPLEMENTAL_REPORT"
      ? "supplement:" + task.id
      : personalReportTypes.includes(task.type)
        ? "query:" + task.id
        : "profile:" + task.profileId;
  const report = await tx.report.upsert({
    where: { key },
    create: { key, profileId: task.profileId, nextVersion: 2 },
    update: { nextVersion: { increment: 1 } },
  });
  const request = task.requestConfig as { mediaRegionality?: boolean };
  const mediaEnabled =
    outcome.kind !== "failure" &&
    (request.mediaRegionality ??
      (
        await tx.mediaSettings.findUnique({
          where: { id: "media-regionality" },
          select: { automatic: true },
        })
      )?.automatic ??
      false);
  const version = await tx.reportVersion.create({
    data: {
      reportId: report.id,
      taskId: task.id,
      version: report.nextVersion - 1,
      generatedAt: now,
      routingPending:
        outcome.kind !== "failure" && reportRoutingSources.includes(task.type),
      routedCachePending:
        outcome.kind !== "failure" && globalReportTypes.includes(task.type),
      mediaEnabled,
      mediaDueAt: mediaEnabled ? now : null,
      status:
        outcome.kind === "failure"
          ? "FAILED"
          : outcome.kind === "success"
            ? "SUCCESS"
            : "PARTIAL",
      content: outcome.kind === "failure" ? undefined : outcome.content,
      html: outcome.kind === "failure" ? undefined : outcome.html,
      rendererVersion:
        outcome.kind !== "failure" && outcome.html
          ? reportRendererVersion
          : undefined,
      summary: outcome.kind === "failure" ? undefined : outcome.summary,
    },
  });
  if (supplement) {
    const current = await latestGlobalReport(tx, task.profileId);
    if (
      current?.id !== supplement.base?.id ||
      current?.gotoRevision !== supplement.base?.gotoRevision
    )
      throw new SupplementalBaseChanged();
    if (
      supplement.data &&
      supplement.base &&
      !(await commitAugmentation(
        tx,
        task.profileId,
        supplement.base,
        supplement.data,
      ))
    )
      throw new SupplementalBaseChanged();
    if (!supplement.usableBase) {
      const slots = await tx.scheduleRun.findMany({
        where: { taskId: task.id },
        select: { scheduleId: true, scheduledAt: true },
      });
      for (const slot of slots)
        await tx.profileSchedule.updateMany({
          where: { id: slot.scheduleId, lastRunAt: slot.scheduledAt },
          data: { lastError: "NO_BASE_REPORT" },
        });
    }
  }
  if (outcome.kind === "success") {
    await tx.report.update({
      where: { id: report.id },
      data: { latestSuccessfulVersionId: version.id },
    });
    await scheduleTimestamps(tx, task.id, "lastSuccessAt", now);
  }
}

export async function finishTask(
  db: PrismaClient,
  taskId: string,
  attempt: number,
  outcome: Outcome,
  now = new Date(),
) {
  return publishPreparedOutcome(db, taskId, outcome, (supplement) =>
    db.$transaction(async (tx) => {
      await taskLock(tx);
      return finishTaskInTransaction(
        tx,
        taskId,
        attempt,
        outcome,
        now,
        supplement,
      );
    }),
  );
}

export async function finishTaskInTransaction(
  tx: Prisma.TransactionClient,
  taskId: string,
  attempt: number,
  outcome: Outcome,
  now: Date,
  supplement?: SupplementalPublication,
) {
  const task = await tx.task.findUnique({ where: { id: taskId } });
  if (
    !task ||
    task.attemptNo !== attempt ||
    !["RUNNING", "WAITING", "CANCELLING"].includes(task.status)
  )
    return null;

  let status: TaskStatus;
  let errorCode: string | null = null;
  let readyAt = task.readyAt;
  if (outcome.kind === "cancelled" || task.status === "CANCELLING") {
    status = "CANCELLED";
    if (
      outcome.kind === "unknown" ||
      (outcome.kind === "cancelled" && outcome.uncertain) ||
      task.errorCode === "PROVIDER_OUTCOME_UNKNOWN"
    )
      errorCode = "PROVIDER_OUTCOME_UNKNOWN";
  } else if (outcome.kind === "unknown") {
    status = "WAITING";
    errorCode = "PROVIDER_OUTCOME_UNKNOWN";
    if (task.status === status && task.errorCode === errorCode) return task;
  } else if (outcome.kind === "failure") {
    errorCode = outcome.error;
    if (
      outcome.safelyRetryable &&
      task.status === "RUNNING" &&
      attempt < maxAttempts
    ) {
      status = "RETRY_SCHEDULED";
      const delay = Math.max(
        1000 * 2 ** attempt + Math.floor(Math.random() * 1000),
        (outcome.retryAfterSeconds ?? 0) * 1000,
      );
      readyAt = new Date(now.getTime() + delay);
      await tx.taskDispatch.upsert({
        where: { taskId },
        create: { taskId, availableAt: readyAt },
        update: { availableAt: readyAt, leaseId: null, failures: 0 },
      });
    } else {
      status = "FAILED";
    }
  } else {
    status =
      outcome.kind === "partial" ? "COMPLETED_WITH_WARNINGS" : "COMPLETED";
  }

  const terminal = !activeStatuses.includes(status);
  if (terminal && status !== "CANCELLED")
    await saveVersion(tx, task, outcome, now, supplement);
  if (terminal && status !== "COMPLETED") {
    const schedules = await tx.scheduleRun.findMany({
      where: { taskId },
      distinct: ["scheduleId"],
      select: { scheduleId: true, scheduledAt: true },
      orderBy: { scheduledAt: "desc" },
    });
    for (const slot of schedules)
      await tx.profileSchedule.updateMany({
        where: { id: slot.scheduleId, lastRunAt: slot.scheduledAt },
        data: { lastError: errorCode ?? status },
      });
  }
  if (terminal) await tx.taskDispatch.deleteMany({ where: { taskId } });

  const recorded = await tx.task.update({
    where: { id: taskId },
    data: {
      status,
      errorCode,
      readyAt,
      ...(status === "RETRY_SCHEDULED" && { priority: 15 }),
      ...(terminal && { finishedAt: now, activeKey: null }),
      attempts: {
        update: {
          where: { taskId_number: { taskId, number: attempt } },
          data: {
            status,
            errorCode,
            finishedAt: terminal || status === "RETRY_SCHEDULED" ? now : null,
          },
        },
      },
    },
  });
  await event(tx, recorded, "task." + status.toLowerCase());
  return recorded;
}
