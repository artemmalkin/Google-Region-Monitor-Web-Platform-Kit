import type { PrismaClient } from "@prisma/client";
import { refreshRss } from "../../../packages/core/src/rss/refresh";

export function startRss(db: PrismaClient) {
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  function tick() {
    active ??= refreshRss(db, controller.signal)
      .catch(() => console.error("RSS update failed."))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(tick, 15_000);
  tick();
  return () => {
    clearInterval(timer);
    controller.abort();
    return active;
  };
}
