import { reconcileTwoCaptcha } from "../../../packages/core/src/collection/costs";
import { readWorkerConfig } from "../../../packages/core/src/config";
import { twoCaptchaHistory } from "../../../packages/core/src/collection/provider";
import { providerRequestGate } from "../../../packages/core/src/collection/provider-control";
import {
  createDatabase,
  createRedis,
} from "../../../packages/core/src/connections";

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] && !/^\d{1,6}$/.test(args[0]))) {
    console.error("Usage: npm run costs:reconcile -- [history offset]");
    process.exitCode = 1;
    return;
  }
  const config = readWorkerConfig();
  if (!/^[A-Za-z0-9._-]{12,256}$/.test(config.TWO_CAPTCHA_API_KEY)) {
    console.error(
      "Set the server-side TWO_CAPTCHA_API_KEY before reconciling.",
    );
    process.exitCode = 1;
    return;
  }
  const database = createDatabase(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  const gate = providerRequestGate(database, redis, {
    concurrentRequests: config.COLLECTION_CONCURRENCY,
    intervalMs: config.PROVIDER_REQUEST_INTERVAL_MS,
  });
  try {
    const result = await reconcileTwoCaptcha(
      database,
      config.TWO_CAPTCHA_API_KEY,
      Number(args[0] ?? 0),
      (key, type, offset, limit) =>
        gate(() => twoCaptchaHistory(key, type, offset, limit)),
    );
    console.log(JSON.stringify(result));
    if (result.unavailableTypes) process.exitCode = 1;
  } finally {
    redis.disconnect();
    await database.$disconnect();
  }
}

void main().catch(() => {
  console.error("Could not reconcile provider history.");
  process.exitCode = 1;
});
