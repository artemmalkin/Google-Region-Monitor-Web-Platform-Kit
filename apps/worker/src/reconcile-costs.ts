import { reconcileTwoCaptcha } from "../../../packages/core/src/collection/costs";
import { readWorkerConfig } from "../../../packages/core/src/config";
import { createDatabase } from "../../../packages/core/src/connections";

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
  try {
    const result = await reconcileTwoCaptcha(
      database,
      config.TWO_CAPTCHA_API_KEY,
      Number(args[0] ?? 0),
    );
    console.log(JSON.stringify(result));
    if (result.unavailableTypes) process.exitCode = 1;
  } finally {
    await database.$disconnect();
  }
}

void main().catch(() => {
  console.error("Could not reconcile provider history.");
  process.exitCode = 1;
});
