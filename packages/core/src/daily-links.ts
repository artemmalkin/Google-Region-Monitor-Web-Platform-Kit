import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";

export const dailyPolicyId = "daily-links";
export const dailyLinkPolicyInput = z.strictObject({
  days: z.number().int().min(1).max(3650).nullable(),
});

export const dailyLinkCheckInput = z.strictObject({
  text: z
    .string()
    .max(20_000)
    .refine((text) => {
      const lines = text.split(/\r\n|[\r\n]/).filter((line) => line.trim());
      return lines.length > 0 && lines.length <= 200;
    }),
});

export type DailyLinkInput = { key: string; url: string };

export function dailyLinkKey(url: string) {
  return createHash("sha256").update(url).digest("hex");
}

export async function dailyLinkSources(
  db: Prisma.TransactionClient,
  keys: string[],
) {
  if (!keys.length) return new Map<string, string[]>();
  const rows = await db.dailyLink.findMany({
    where: { key: { in: keys } },
    select: {
      key: true,
      sources: { select: { upload: { select: { fileName: true } } } },
    },
  });
  return new Map(
    rows.map(({ key, sources }) => [
      key,
      [...new Set(sources.map(({ upload }) => upload.fileName))].sort((a, b) =>
        a.localeCompare(b, "ru"),
      ),
    ]),
  );
}

export async function checkDailyLinks(
  db: Prisma.TransactionClient,
  text: string,
) {
  const { dailyUrl } = await import("../../../browser-extension/daily-url.mjs");
  const links = new Map<string, { url: string; lines: number[] }>();
  const invalid: { line: number; text: string }[] = [];
  for (const [index, raw] of text.split(/\r\n|[\r\n]/).entries()) {
    const value = raw.trim();
    if (!value) continue;
    const url = dailyUrl(value);
    if (!url) {
      invalid.push({ line: index + 1, text: value });
      continue;
    }
    const key = dailyLinkKey(url);
    const previous = links.get(key);
    if (previous) previous.lines.push(index + 1);
    else links.set(key, { url, lines: [index + 1] });
  }
  const sources = await dailyLinkSources(db, [...links.keys()]);
  return {
    links: [...links].map(([key, link]) => ({
      ...link,
      fileNames: sources.get(key) ?? null,
    })),
    invalid,
  };
}

export function dailyLinkLock(tx: Prisma.TransactionClient) {
  return tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(190482, 5)`;
}

export async function dailyPolicy(db: Prisma.TransactionClient) {
  return (
    (await db.dailyLinkPolicy.findUnique({
      where: { id: dailyPolicyId },
      select: { days: true },
    })) ?? { days: null }
  );
}

export async function pruneDailyLinks(db: PrismaClient, now = Date.now()) {
  await db.$transaction(async (tx) => {
    await dailyLinkLock(tx);
    const { days } = await dailyPolicy(tx);
    if (days === null) return;
    await tx.dailyLink.deleteMany({
      where: { addedAt: { lt: new Date(now - days * 86_400_000) } },
    });
    await tx.dailyUpload.deleteMany({ where: { links: { none: {} } } });
  });
}
