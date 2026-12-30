import type { PrismaClient } from "@prisma/client";
import { refreshRss } from "../../../packages/core/src/rss/refresh";
import { refreshGdelt } from "../../../packages/core/src/rss/gdelt";
import { routeNextReport } from "../../../packages/core/src/collection/report-routing";
import { refreshImportantCacheReports } from "../../../packages/core/src/collection/important-cache-updates";

export function startRss(db: PrismaClient, secret: string) {
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  let gdelt: Promise<void> | undefined;
  let gdeltTimer: ReturnType<typeof setTimeout> | undefined;
  let routing: Promise<boolean | void> | undefined;
  let important: Promise<void> | undefined;
  function tick() {
    active ??= refreshRss(db, controller.signal)
      .catch(() => console.error("RSS update failed."))
      .finally(() => {
        active = undefined;
      });
    routing ??= routeNextReport(db, secret)
      .catch(() => console.error("Cross-country report update failed."))
      .finally(() => {
        routing = undefined;
      });
    important ??= refreshImportantCacheReports(db, secret)
      .catch(() => console.error("Important cache report update failed."))
      .finally(() => {
        important = undefined;
      });
  }
  function tickGdelt() {
    gdelt = refreshGdelt(db, controller.signal)
      .catch(() => {
        console.error("GDELT update failed.");
        return false;
      })
      .then((advanced) => {
        if (!controller.signal.aborted)
          gdeltTimer = setTimeout(tickGdelt, advanced ? 1000 : 15_000);
      });
  }
  const timer = setInterval(tick, 15_000);
  tick();
  tickGdelt();
  return () => {
    clearInterval(timer);
    clearTimeout(gdeltTimer);
    controller.abort();
    return Promise.all([active, gdelt, routing, important]);
  };
}
