import { PrismaClient } from "@prisma/client";
import Redis from "ioredis";

export function createDatabase(url: string) {
  return new PrismaClient({ datasourceUrl: url });
}

export function createRedis(url: string) {
  const redis = new Redis(url, {
    connectTimeout: 2000,
    commandTimeout: 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  redis.on("error", () => {});
  return redis;
}

export async function dependenciesReady(database: PrismaClient, redis: Redis) {
  if (redis.status !== "ready") return false;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([database.$queryRaw`SELECT 1`, redis.ping()]),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Health check timed out")),
          2000,
        );
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
