import { createServer } from "node:http";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";
import { readWorkerConfig } from "../../../packages/core/src/config";
import {
  createDatabase,
  createRedis,
  dependenciesReady,
} from "../../../packages/core/src/connections";
import {
  maintenanceQueue,
  pruneSessions,
  refreshProviderStats,
} from "../../../packages/core/src/maintenance";

import {
  schedulerTickKey,
  maintenanceTickKey,
  processMemory,
  workerHeartbeatKey,
  workerMemoryKey,
  workerJobKey,
  workerErrorCode,
} from "../../../packages/core/src/operations";
import { scheduleDueProfiles } from "../../../packages/core/src/scheduler";
import { deliverPending } from "../../../packages/core/src/task-outbox";
import {
  collectProfile,
  collectionQueue,
} from "../../../packages/core/src/tasks";

import {
  requeueInterruptedCollections,
  type CollectionJob,
} from "../../../packages/core/src/collection/store";
import { createCollectionProcessor } from "../../../packages/core/src/collection/run";
import {
  pruneExpiredReports,
  readReportPolicy,
} from "../../../packages/core/src/report-retention";
import { pruneVisits } from "../../../packages/core/src/report-visits";
import { pruneDailyLinks } from "../../../packages/core/src/daily-links";
import { companionLogCutoff } from "../../../packages/core/src/companion-logs";
import { mediaRequestLogCutoff } from "../../../packages/core/src/media-provider";
import {
  processGotoBackground,
  pruneUnusedGoto,
} from "../../../packages/core/src/goto-queue";
import { fetchProviderStats } from "../../../packages/core/src/collection/provider-stats";
import {
  providerRequestGate,
  readProviderSettings,
  statsKey,
  statsPendingKey,
} from "../../../packages/core/src/collection/provider-control";
import { twoCaptchaProvider } from "../../../packages/core/src/collection/provider";
import { startDailyMail } from "./daily-mail";
import { startMediaRegionality } from "./media-regionality";
import { startRss } from "./rss";
import { startReportRelevance } from "./report-relevance";

async function main() {
  const config = readWorkerConfig();
  const database = createDatabase(config.DATABASE_URL);
  const probe = createRedis(config.REDIS_URL);
  const connection = new Redis(config.REDIS_URL, {
    connectTimeout: 2000,
    maxRetriesPerRequest: null,
  });
  const queue = new Queue(maintenanceQueue, { connection });
  const providerDefaults = {
    concurrentRequests: config.COLLECTION_CONCURRENCY,
    intervalMs: config.PROVIDER_REQUEST_INTERVAL_MS,
  };
  const providerGate = providerRequestGate(database, probe, providerDefaults);
  const limits = () => readProviderSettings(database, providerDefaults);
  const provider = twoCaptchaProvider(config.TWO_CAPTCHA_API_KEY);
  const worker = new Worker(
    maintenanceQueue,
    async (job) => {
      if (job.name === refreshProviderStats) {
        try {
          const stats = config.TWO_CAPTCHA_API_KEY
            ? await fetchProviderStats(
                database,
                config.TWO_CAPTCHA_API_KEY,
                providerGate,
              )
            : { unconfigured: true };
          await probe.set(statsKey, JSON.stringify(stats), "EX", 86400);
        } catch {
          await probe.set(
            statsKey,
            JSON.stringify({ failed: true }),
            "EX",
            86400,
          );
        } finally {
          await probe.del(statsPendingKey);
        }
        return;
      }
      if (job.name !== pruneSessions)
        throw new Error("Unrecognized maintenance job");
      const [result] = await database.$transaction([
        database.userSession.deleteMany({
          where: { expiresAt: { lte: new Date() } },
        }),
        database.presenceTab.deleteMany({
          where: { lastSeenAt: { lte: new Date(Date.now() - 3_600_000) } },
        }),
        database.providerLoadSample.deleteMany({
          where: { at: { lt: new Date(Date.now() - 172_800_000) } },
        }),
        database.companionLog.deleteMany({
          where: { createdAt: { lt: companionLogCutoff() } },
        }),
        database.companionBrowser.deleteMany({
          where: { lastSeenAt: { lt: new Date(Date.now() - 30 * 86_400_000) } },
        }),
        database.rssBrowserJob.deleteMany({
          where: { expiresAt: { lt: new Date(Date.now() - 120_000) } },
        }),
        database.rssTrafficDay.deleteMany({
          where: { day: { lt: new Date(Date.now() - 90 * 86_400_000) } },
        }),
        database.mediaDomainClaim.deleteMany({
          where: { expiresAt: { lte: new Date() } },
        }),
        database.mediaRequestLog.deleteMany({
          where: { startedAt: { lt: mediaRequestLogCutoff() } },
        }),
      ]);
      for (let batch = 0; batch < 20; batch++) {
        if ((await pruneExpiredReports(database)) < 100) break;
      }
      await pruneVisits(probe, (await readReportPolicy(database)).visitDays);
      await pruneUnusedGoto(database);
      await pruneDailyLinks(database);
      await probe
        .set(maintenanceTickKey, new Date().toISOString())
        .catch(() => undefined);
      return { removed: result.count };
    },
    { connection },
  );

  let scheduling = false;
  let registered = false;

  async function ensureSchedule() {
    if (scheduling || registered || connection.status !== "ready") return;
    scheduling = true;
    try {
      await queue.upsertJobScheduler(
        pruneSessions,
        { every: 60 * 60 * 1000 },
        {
          name: pruneSessions,
          opts: {
            attempts: 3,
            backoff: { type: "exponential", delay: 5000 },
            removeOnComplete: 10,
            removeOnFail: 25,
          },
        },
      );
      registered = connection.status === "ready";
    } catch {
      console.error("Could not register the session maintenance schedule.");
    } finally {
      scheduling = false;
    }
  }

  connection.on("close", () => {
    registered = false;
  });
  connection.on("ready", () => {
    void ensureSchedule();
  });
  connection.on("error", () => {});
  queue.on("error", () => console.error("Maintenance queue connection error."));
  worker.on("error", (error) =>
    console.error("Maintenance worker error", workerErrorCode(error)),
  );
  worker.on("failed", () => console.error("Maintenance job failed."));
  const maintenanceTimer = setInterval(() => {
    void ensureSchedule();
  }, 10000);

  const dispatchQueue = new Queue(collectionQueue, { connection: probe });
  dispatchQueue.on("error", () =>
    console.error("Collection queue connection error."),
  );
  const processor = createCollectionProcessor(
    database,
    {
      submit: (operation) => providerGate(() => provider.submit(operation)),
      poll: (reference) => providerGate(() => provider.poll(reference)),
    },
    {
      providerEnabled: config.COLLECTION_ENABLED,
      concurrency: async () => (await limits()).concurrentRequests,
      maxOperations: config.COLLECTION_MAX_OPERATIONS,
      searchTypes: config.TWO_CAPTCHA_GOOGLE_TYPES,
      withAi: config.TWO_CAPTCHA_WITH_AI,
      secret: config.TWO_CAPTCHA_API_KEY,
      onFinalizationTimeout(taskId) {
        console.error("Report finalization timed out", taskId);
        shutdown();
      },
      estimates: {
        google: config.TWO_CAPTCHA_ESTIMATED_GOOGLE_USD,
        scrape: config.TWO_CAPTCHA_ESTIMATED_SCRAPE_USD,
      },
    },
  );
  const collectionWorker = new Worker<CollectionJob>(
    collectionQueue,
    async (job) => {
      if (job.name !== collectProfile)
        throw new Error("Unrecognized collection job");
      await processor(job.data);
      await probe
        .set(workerJobKey, new Date().toISOString())
        .catch(() => undefined);
    },
    { connection, concurrency: 10 },
  );
  collectionWorker.on("error", (error) =>
    console.error("Collection worker error", workerErrorCode(error)),
  );
  collectionWorker.on("failed", (job, error) =>
    console.error(
      "Collection worker execution interrupted",
      job?.id,
      workerErrorCode(error),
    ),
  );

  let working: Promise<void> | undefined;
  let queueConcurrency: number | undefined;
  let lastHeartbeat = 0;
  let sampledAt = -1;

  async function sampleProviderLoad() {
    const currentMinute = Math.floor(Date.now() / 60_000);
    if (sampledAt === currentMinute) return;
    const at = new Date(currentMinute * 60_000);
    await database.$executeRaw`
      INSERT INTO "ProviderLoadSample" (at, queued, running)
      SELECT ${at},
        COUNT(*) FILTER (WHERE o.status = 'READY')::int,
        COUNT(*) FILTER (WHERE o.status IN ('SENDING', 'PENDING'))::int
      FROM "CollectionOperation" o JOIN "Task" t ON t.id = o."taskId"
      WHERE t.status IN ('RUNNING', 'CANCELLING')
        AND o.status IN ('READY', 'SENDING', 'PENDING')
      ON CONFLICT (at) DO NOTHING
    `;
    sampledAt = currentMinute;
  }

  probe.on("close", () => {
    queueConcurrency = undefined;
  });

  function tick() {
    if (working) return;
    working = (async () => {
      const scheduleTime = await scheduleDueProfiles(database)
        .then(() => new Date().toISOString())
        .catch(() => {
          console.error("Scheduling tick failed.");
          return null;
        });
      if (probe.status !== "ready") return;
      try {
        const currentConcurrency = (await limits()).concurrentRequests;
        if (queueConcurrency !== currentConcurrency) {
          await dispatchQueue.setGlobalConcurrency(currentConcurrency);
          queueConcurrency = currentConcurrency;
        }
        await sampleProviderLoad();
        const now = new Date();
        await requeueInterruptedCollections(
          database,
          now,
          config.COLLECTION_ENABLED,
        );
        await deliverPending(
          database,
          dispatchQueue,
          now,
          config.COLLECTION_ENABLED,
        );
        if (Date.now() - lastHeartbeat >= 10_000) {
          const now = new Date();
          if (scheduleTime) await probe.set(schedulerTickKey, scheduleTime);
          if (
            registered &&
            worker.isRunning() &&
            collectionWorker.isRunning()
          ) {
            await probe
              .multi()
              .set(workerHeartbeatKey, now.toISOString(), "EX", 45)
              .set(workerMemoryKey, JSON.stringify(processMemory()), "EX", 45)
              .exec();
            lastHeartbeat = now.getTime();
          }
        }
      } catch (error) {
        console.error("Collection dispatch failed", workerErrorCode(error));
      }
    })().finally(() => {
      working = undefined;
    });
  }
  const taskTimer = setInterval(tick, 2000);
  tick();

  let gotoWork: Promise<void> | undefined;
  function tickGoto() {
    gotoWork ??= processGotoBackground(database)
      .catch(() => console.error("Background GOTO queue update failed."))
      .finally(() => {
        gotoWork = undefined;
      });
  }
  const gotoTimer = setInterval(tickGoto, 5000);
  tickGoto();
  const stopReportRelevance = startReportRelevance(database);
  const stopDailyMail = startDailyMail(database, config.DATABASE_URL);
  const stopRss = startRss(
    database,
    config.TWO_CAPTCHA_API_KEY ?? "",
    config.DATABASE_URL,
  );
  const stopMediaRegionality = startMediaRegionality(
    database,
    config.DATABASE_URL,
  );

  const health = createServer((request, response) => {
    const reply = (status: number, label: string) => {
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify({ status: label }));
    };
    if (request.method !== "GET") return reply(405, "method_not_allowed");
    if (request.url === "/health") return reply(200, "ok");
    if (request.url !== "/ready") return reply(404, "not_found");

    void dependenciesReady(database, probe).then((ready) => {
      if (
        ready &&
        registered &&
        queueConcurrency !== undefined &&
        worker.isRunning() &&
        collectionWorker.isRunning() &&
        connection.status === "ready"
      ) {
        reply(200, "ready");
      } else {
        reply(503, "unavailable");
      }
    });
  });
  health.listen(config.WORKER_HEALTH_PORT, "0.0.0.0");

  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(maintenanceTimer);
    clearInterval(taskTimer);
    clearInterval(gotoTimer);
    health.close();
    const timeout = setTimeout(() => process.exit(1), 10000);
    timeout.unref();
    void Promise.all([
      worker.close(),
      collectionWorker.close(),
      stopDailyMail?.(),
      stopMediaRegionality(),
      stopRss(),
      stopReportRelevance(),
    ])
      .then(() => Promise.all([queue.close(), working, gotoWork]))
      .then(() => dispatchQueue.close())
      .then(async () => {
        connection.disconnect();
        probe.disconnect();
        await database.$disconnect();
        clearTimeout(timeout);
      })
      .catch(() => process.exit(1));
  }

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

void main().catch(() => {
  console.error(
    "Worker startup failed. Check database, Redis, worker and daily mail settings.",
  );
  process.exit(1);
});
