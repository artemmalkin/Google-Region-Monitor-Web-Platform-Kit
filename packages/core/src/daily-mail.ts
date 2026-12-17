import type { PrismaClient } from "@prisma/client";
import { simpleParser } from "mailparser";
import { z } from "zod";
import { maxDocxBytes, maxDocxFiles } from "./docx-links";
import { dailyLinkLock } from "./daily-links";
import { parseDailyUploads, saveDailyUploads } from "./daily-upload";
import { decryptTransfer, encryptTransfer } from "./transfer-file";

export const dailyMailId = "daily-mail";
export const maxDailyMailBytes = 44 * 1024 * 1024;
export const dailyMailSettingsInput = z.strictObject({
  enabled: z.boolean(),
  address: z.email().max(254),
  host: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/),
  port: z.number().int().min(1).max(65535),
  user: z.string().trim().min(1).max(254),
  password: z.string().max(1024).optional(),
  intervalSeconds: z.number().int().min(30).max(3600),
});

function mailPassphrase(databaseUrl: string) {
  return "grm-daily-mail:" + new URL(databaseUrl).password;
}

export async function sealDailyMailPassword(
  databaseUrl: string,
  password: string,
) {
  return encryptTransfer({ password }, mailPassphrase(databaseUrl));
}

export async function openDailyMailPassword(
  databaseUrl: string,
  secret: Uint8Array,
) {
  return z
    .object({ password: z.string() })
    .parse(
      await decryptTransfer(Buffer.from(secret), mailPassphrase(databaseUrl)),
    ).password;
}

export async function processDailyMail(
  db: PrismaClient,
  mailbox: { cursorId: string; revision: number },
  uid: number,
  source?: Buffer,
) {
  const mail =
    source &&
    (await simpleParser(source, {
      skipHtmlToText: true,
      skipTextToHtml: true,
      skipImageLinks: true,
    }).catch(() => undefined));
  try {
    const attachments = (mail ? mail.attachments : []).filter(
      ({ filename, content }) =>
        /\.docx$/i.test(filename ?? "") && content.length <= maxDocxBytes,
    );
    const files = await parseDailyUploads(
      attachments.map(({ filename, content }) => ({
        originalname: filename ?? "",
        buffer: content,
      })),
    );
    await db.$transaction(
      async (tx) => {
        await dailyLinkLock(tx);
        const current = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "DailyMailSettings"
        WHERE id = ${dailyMailId} AND enabled AND revision = ${mailbox.revision} FOR SHARE
      `;
        if (!current.length) return;
        const updated = await tx.dailyMailCursor.updateMany({
          where: { id: mailbox.cursorId, lastUid: { lt: uid } },
          data: { lastUid: uid },
        });
        if (!updated.count) return;
        for (let start = 0; start < files.length; start += maxDocxFiles) {
          const batch = files.slice(start, start + maxDocxFiles);
          await saveDailyUploads(tx, batch, null, "email");
        }
      },
      { timeout: 30_000 },
    );
  } finally {
    if (mail)
      for (const attachment of mail.attachments) attachment.content.fill(0);
  }
}
