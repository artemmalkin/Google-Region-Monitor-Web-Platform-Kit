import type { DailyMailSettings, PrismaClient } from "@prisma/client";
import { ImapFlow } from "imapflow";
import {
  dailyMailId,
  maxDailyMailBytes,
  openDailyMailPassword,
  processDailyMail,
} from "../../../packages/core/src/daily-mail";
import { tokenHash } from "../../../packages/core/src/identity";

export function startDailyMail(db: PrismaClient, databaseUrl: string) {
  let active: Promise<void> | undefined;
  let nextCheck = 0;
  let revision = 0;
  let stopped = false;
  let client: ImapFlow | undefined;

  async function checkInbox(settings: DailyMailSettings) {
    const password = await openDailyMailPassword(databaseUrl, settings.secret);
    if (stopped) return;
    const imap = new ImapFlow({
      host: settings.host,
      port: settings.port,
      secure: true,
      auth: { user: settings.user, pass: password },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    imap.on("error", () => {});
    client = imap;
    try {
      await imap.connect();
      const lock = await imap.getMailboxLock("INBOX", { readOnly: true });
      try {
        if (!imap.mailbox || !imap.mailbox.exists) return;
        const cursorId = tokenHash(
          JSON.stringify([
            settings.host,
            settings.port,
            settings.user,
            String(imap.mailbox.uidValidity),
          ]),
        );
        const mailbox = { cursorId, revision: settings.revision };
        await db.dailyMailCursor.createMany({
          data: { id: cursorId },
          skipDuplicates: true,
        });
        const { lastUid } = await db.dailyMailCursor.findUniqueOrThrow({
          where: { id: cursorId },
        });
        const nextUid = Number(lastUid) + 1;
        if (nextUid >= imap.mailbox.uidNext) return;
        const candidates = await imap.search(
          { uid: nextUid + ":*" },
          { uid: true },
        );
        if (!candidates) throw new Error("IMAP search failed.");
        const uids = candidates
          .filter((uid) => uid >= nextUid)
          .sort((a, b) => a - b)
          .slice(0, 10);
        for (const uid of uids) {
          if (stopped) return;
          const header = await imap.fetchOne(
            String(uid),
            { size: true },
            { uid: true },
          );
          if (header && header.size === undefined)
            throw new Error("IMAP did not return the message size.");
          const message =
            header &&
            header.size! <= maxDailyMailBytes &&
            (await imap.fetchOne(
              String(uid),
              { source: { start: 0, maxLength: maxDailyMailBytes + 1 } },
              { uid: true },
            ));
          if (message && !message.source)
            throw new Error("IMAP did not return the message body.");
          const source = message ? message.source : undefined;
          try {
            await processDailyMail(
              db,
              mailbox,
              uid,
              source && source.length <= maxDailyMailBytes ? source : undefined,
            );
          } finally {
            source?.fill(0);
          }
        }
      } finally {
        lock.release();
      }
    } finally {
      imap.close();
      client = undefined;
    }
  }

  async function poll() {
    const settings = await db.dailyMailSettings.findUnique({
      where: { id: dailyMailId },
    });
    if (
      stopped ||
      !settings?.enabled ||
      (settings.revision === revision && Date.now() < nextCheck)
    )
      return;
    revision = settings.revision;
    const lastError = await checkInbox(settings).then(
      () => false,
      () => {
        if (!stopped) console.error("Daily DOCX inbox check failed.");
        return true;
      },
    );
    nextCheck = Date.now() + settings.intervalSeconds * 1000;
    if (!stopped)
      await db.dailyMailSettings.updateMany({
        where: { id: dailyMailId, revision: settings.revision },
        data: { lastError, lastCheckedAt: new Date() },
      });
  }

  function tick() {
    active ??= poll()
      .catch(() => {
        if (!stopped) console.error("Could not read daily DOCX mail settings.");
      })
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(tick, 5000);
  tick();
  return () => {
    stopped = true;
    clearInterval(timer);
    client?.close();
    return active;
  };
}
