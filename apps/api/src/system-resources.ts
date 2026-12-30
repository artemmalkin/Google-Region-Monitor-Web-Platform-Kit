import { readFile, statfs } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { z } from "zod";
import {
  processMemory,
  workerMemoryKey,
} from "../../../packages/core/src/operations";
import type { Runtime } from "./runtime";

const bytes = z.number().safe().nonnegative();
const memoryShape = z.object({ rss: bytes, heapUsed: bytes, heapTotal: bytes });
const backupStorage = z.object({ bytes, count: bytes, at: z.iso.datetime() });
const backupDirectory = "/var/lib/grm-operations/";

function value<T>(result: PromiseSettledResult<T>) {
  return result.status === "fulfilled" ? result.value : null;
}

async function fileNumber(path: string) {
  const contents = (await readFile(path, "utf8").catch(() => "")).trim();
  const number = Number(contents);
  return /^\d+$/.test(contents) && Number.isSafeInteger(number) ? number : null;
}

async function memory() {
  const meminfo = await readFile("/proc/meminfo", "utf8").catch(() => "");
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
  const detectedTotal = /^MemTotal:\s+(\d+) kB$/m.exec(meminfo);
  const total = detectedTotal ? Number(detectedTotal[1]) * 1024 : totalmem();
  const free = available ? Number(available[1]) * 1024 : freemem();
  const [usage, limit] = await Promise.all([
    fileNumber("/sys/fs/cgroup/memory.current"),
    fileNumber("/sys/fs/cgroup/memory.max"),
  ]);
  return { total, free, container: usage === null ? null : { usage, limit } };
}

async function disk() {
  const volume = await statfs("/");
  return {
    total: volume.blocks * volume.bsize,
    free: volume.bavail * volume.bsize,
    used: (volume.blocks - volume.bfree) * volume.bsize,
    reserved: (volume.bfree - volume.bavail) * volume.bsize,
  };
}

function tableGroup(table: string) {
  if (/^(Rss|Gdelt|RoutedArticle|ReportCacheUpdate)/.test(table)) return "rss";
  if (/^(Report|GotoResolution)/.test(table)) return "reports";
  if (/^(Task|Collection|ProfileSchedule|ScheduleRun)/.test(table))
    return "queue";
  if (/^(Daily)/.test(table)) return "daily";
  if (/^(Media)/.test(table)) return "media";
  if (/^(ApiRequestLog|Audit|CompanionLog|Provider)/.test(table)) return "logs";
  return "other";
}

async function postgresStorage(db: Runtime["database"]) {
  const [[database], tables] = await Promise.all([
    db.$queryRaw<
      { total: number; sharedBuffers: number; connections: number }[]
    >`
      SELECT pg_database_size(current_database())::float8 AS total,
             pg_size_bytes(current_setting('shared_buffers'))::float8 AS "sharedBuffers",
             (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections
    `,
    db.$queryRaw<{ name: string; bytes: number }[]>`
      SELECT c.relname AS name, pg_total_relation_size(c.oid)::float8 AS bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'm')
      ORDER BY bytes DESC, name
    `,
  ]);
  const groups = new Map<string, { bytes: number; tables: typeof tables }>();
  for (const table of tables) {
    const name = tableGroup(table.name);
    const group = groups.get(name) ?? { bytes: 0, tables: [] };
    group.bytes += table.bytes;
    group.tables.push(table);
    groups.set(name, group);
  }
  return {
    ...database,
    groups: [...groups]
      .map(([name, group]) => ({ name, ...group }))
      .sort((a, b) => b.bytes - a.bytes),
  };
}

async function redisStorage(redis: Runtime["redis"]) {
  const [stats, rawWorker, keys] = await Promise.all([
    redis.info(),
    redis.get(workerMemoryKey),
    redis.dbsize(),
  ]);
  const field = (name: string) => {
    const match = new RegExp("^" + name + ":(\\d+)\\r?$", "m").exec(stats);
    return match ? Number(match[1]) : null;
  };
  return {
    keys,
    used: field("used_memory"),
    resident: field("used_memory_rss"),
    limit: field("maxmemory") || null,
    aof: field("aof_current_size"),
    worker: rawWorker
      ? (memoryShape.safeParse(JSON.parse(rawWorker)).data ?? null)
      : null,
  };
}

export async function systemResources({ database, redis }: Runtime) {
  const [ram, volume, postgres, redisStats, backups] = await Promise.allSettled(
    [
      memory(),
      disk(),
      postgresStorage(database),
      redisStorage(redis),
      readFile(backupDirectory + "backup-storage.json", "utf8").then(
        (contents) => backupStorage.parse(JSON.parse(contents)),
      ),
    ],
  );
  return {
    at: new Date().toISOString(),
    api: processMemory(),
    ram: value(ram),
    disk: value(volume),
    postgres: value(postgres),
    redis: value(redisStats),
    backups: value(backups),
  };
}
