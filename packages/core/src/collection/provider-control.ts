import type { PrismaClient } from "@prisma/client";
import type Redis from "ioredis";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const providerSettingsSchema = z.strictObject({
  concurrentRequests: z.number().int().min(1).max(10),
  intervalMs: z.number().int().min(0).max(10_000),
});
export type ProviderSettings = z.infer<typeof providerSettingsSchema>;
export const statsKey = "grm:2captcha:stats";
export const statsRefreshKey = statsKey + ":refresh";
export const statsPendingKey = statsKey + ":pending";

export async function readProviderSettings(
  db: PrismaClient,
  defaults: ProviderSettings,
) {
  const saved = await db.providerSettings.findUnique({
    where: { id: "2captcha" },
    select: { concurrentRequests: true, intervalMs: true },
  });
  return saved ?? defaults;
}

const providerSlots = "grm:2captcha:http:slots";
const lastStart = "grm:2captcha:http:start";
const acquire = `
local server = redis.call('TIME')
local now = tonumber(server[1]) * 1000 + math.floor(tonumber(server[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local last = tonumber(redis.call('GET', KEYS[2]) or '0')
local delay = last + tonumber(ARGV[3]) - now
if delay > 0 then return delay end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 250 end
redis.call('ZADD', KEYS[1], now + 45000, ARGV[1])
redis.call('PEXPIRE', KEYS[1], 60000)
redis.call('SET', KEYS[2], now, 'PX', 60000)
return 0
`;

export function providerRequestGate(
  db: PrismaClient,
  redis: Redis,
  defaults: ProviderSettings,
) {
  return async <T>(run: () => Promise<T>): Promise<T> => {
    const member = randomUUID();
    for (;;) {
      const current = await readProviderSettings(db, defaults);
      const delay = await redis.eval(
        acquire,
        2,
        providerSlots,
        lastStart,
        member,
        current.concurrentRequests,
        current.intervalMs,
      );
      if (typeof delay !== "number")
        throw new Error("PROVIDER_LIMIT_UNAVAILABLE");
      if (delay === 0) break;
      await sleep(Math.min(500, delay));
    }
    try {
      return await run();
    } finally {
      await redis.zrem(providerSlots, member).catch(() => undefined);
    }
  };
}
