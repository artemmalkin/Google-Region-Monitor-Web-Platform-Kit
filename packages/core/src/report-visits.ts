import { createHash } from "node:crypto";
import type Redis from "ioredis";
import { dayCutoff } from "./report-retention";
import { publicLink } from "./collection/links";

const visits = "grm:reports:visits";
const capacity = 100_000;

export function visitKey(target: unknown) {
  if (typeof target !== "string") return null;
  const url = publicLink(target);
  if (!url) return null;
  url.hash = "";
  return createHash("sha256").update(url.href).digest("hex");
}

const trim = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local overflow = redis.call('ZCARD', KEYS[1]) - tonumber(ARGV[2])
if overflow > 0 then redis.call('ZREMRANGEBYRANK', KEYS[1], 0, overflow - 1) end
`;

export async function pruneVisits(
  redis: Redis,
  days: number,
  now = Date.now(),
) {
  await redis.eval(trim, 1, visits, dayCutoff(days, now).getTime(), capacity);
}

export async function markVisits(
  redis: Redis,
  keys: string[],
  days: number,
  now = Date.now(),
) {
  await redis.eval(
    `
    for i = 4, #ARGV do redis.call('ZADD', KEYS[1], 'GT', ARGV[3], ARGV[i]) end
  ` + trim,
    1,
    visits,
    dayCutoff(days, now).getTime(),
    capacity,
    now,
    ...keys,
  );
}

export async function lookupVisits(
  redis: Redis,
  keys: string[],
  days: number,
  now = Date.now(),
) {
  const cutoff = dayCutoff(days, now).getTime();
  const found = new Set<string>();
  for (let offset = 0; offset < keys.length; offset += 1000) {
    const batch = keys.slice(offset, offset + 1000);
    const result = await redis.zmscore(visits, ...batch);
    for (const [index, time] of result.entries()) {
      if (time !== null && Number(time) > cutoff) found.add(batch[index]);
    }
  }
  return found;
}

export async function promoteVisit(
  redis: Redis,
  from: string,
  to: string,
  days: number,
) {
  if (from === to) return;
  await redis.eval(
    `
    local read = redis.call('ZSCORE', KEYS[1], ARGV[3])
    if read and tonumber(read) > tonumber(ARGV[1]) then
      redis.call('ZADD', KEYS[1], 'GT', read, ARGV[4])
    end
  ` + trim,
    1,
    visits,
    dayCutoff(days).getTime(),
    capacity,
    from,
    to,
  );
}

export async function exportVisitMarks(
  redis: Redis,
): Promise<[string, number][]> {
  const response = await redis.zrange(visits, -capacity, -1, "WITHSCORES");
  const result: [string, number][] = [];
  for (let index = 0; index < response.length; index += 2)
    result.push([response[index], Number(response[index + 1])]);
  return result;
}

export async function importVisitMarks(
  redis: Redis,
  marks: [string, number][],
  days: number,
  now = Date.now(),
) {
  const cutoff = dayCutoff(days, now).getTime();
  const recent = marks.filter(([, time]) => time > cutoff);
  const batch = redis.multi();
  for (let offset = 0; offset < recent.length; offset += 1000) {
    const entries = recent.slice(offset, offset + 1000);
    batch.zadd(visits, "GT", ...entries.flatMap(([key, time]) => [time, key]));
  }
  batch.eval(trim, 1, visits, cutoff, capacity);
  const results = await batch.exec();
  if (!results || results.some(([error]) => error))
    throw new Error("Ошибка записи отметок в Redis.");
  return recent.length;
}
