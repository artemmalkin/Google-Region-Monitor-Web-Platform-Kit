import type { PrismaClient } from "@prisma/client";
import { refreshRss } from "../../../packages/core/src/rss/refresh";
import { refreshGdelt } from "../../../packages/core/src/rss/gdelt";
import { routeNextReport } from "../../../packages/core/src/collection/report-routing";

export function startRss(db: PrismaClient, secret: string) {
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  let gdelt: Promise<void> | undefined;
  let routing: Promise<boolean | void> | undefined;
  function tick() {
    active ??= refreshRss(db, controller.signal)
      .catch(() => console.error("RSS update failed."))
      .finally(() => {
        active = undefined;
      });
    gdelt ??= refreshGdelt(db, controller.signal)
      .catch(() => console.error("GDELT update failed."))
      .finally(() => {
        gdelt = undefined;
      });
    routing ??= routeNextReport(db, secret)
      .catch(() => console.error("Cross-country report update failed."))
      .finally(() => {
        routing = undefined;
      });
  }
  const timer = setInterval(tick, 15_000);
  tick();
  return () => {
    clearInterval(timer);
    controller.abort();
    return Promise.all([active, gdelt, routing]);
  };
}
