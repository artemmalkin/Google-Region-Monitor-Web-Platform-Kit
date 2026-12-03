import { makeApp } from "./app";
import { Runtime } from "./runtime";

async function main() {
  const app = await makeApp();
  app.enableShutdownHooks();
  const port = app.get(Runtime).config.API_PORT;
  await app.listen(port, "0.0.0.0");
  console.log("API listening on port " + port);
}

void main().catch(() => {
  console.error(
    "API startup failed. Check API_PORT, APP_BASE_URL, DATABASE_URL and REDIS_URL.",
  );
  process.exit(1);
});
