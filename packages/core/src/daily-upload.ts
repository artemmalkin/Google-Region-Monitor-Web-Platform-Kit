import type { Prisma } from "@prisma/client";
import { recordAudit } from "./access";
import {
  dailyLinkLock,
  dailyLinkSources,
  type DailyLinkInput,
} from "./daily-links";
import { collectDocxLinks, DocxProblem } from "./docx-links";

export type DailyUploadFile = { originalname: string; buffer: Buffer };
type ParsedFile =
  | { name: string; links: DailyLinkInput[]; error?: never }
  | { name: string; error: string; links?: never };

function fileName(value: string, multipart: boolean) {
  let name = value;
  if (
    multipart &&
    [...value].every((character) => character.charCodeAt(0) <= 255)
  ) {
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(value, "latin1"),
      );
    } catch {
      /* The filename was not UTF-8 encoded. */
    }
  }
  return (name.split(/[\\/]/).at(-1) ?? "")
    .replace(/\p{Cc}/gu, "")
    .slice(0, 240);
}

export async function parseDailyUploads(
  uploads: DailyUploadFile[],
  multipart = false,
) {
  const files: ParsedFile[] = [];
  for (const upload of uploads) {
    const name = fileName(upload.originalname, multipart) || "Документ";
    try {
      if (!/\.docx$/i.test(name))
        throw new DocxProblem("Выберите файл с расширением .docx.");
      files.push({ name, links: await collectDocxLinks(upload.buffer) });
    } catch (error) {
      if (!(error instanceof DocxProblem)) throw error;
      files.push({ name, error: error.message });
    } finally {
      upload.buffer.fill(0);
    }
  }

  return files;
}

export async function saveDailyUploads(
  tx: Prisma.TransactionClient,
  files: ParsedFile[],
  ownerId: string | null,
  source: "web" | "email",
  includeSources = false,
) {
  await dailyLinkLock(tx);
  const keys = [
    ...new Set(
      files.flatMap((file) => file.links?.map(({ key }) => key) ?? []),
    ),
  ];
  const known = new Set(
    (
      await tx.dailyLink.findMany({
        where: { key: { in: keys } },
        select: { key: true },
      })
    ).map(({ key }) => key),
  );
  const newLinks: DailyLinkInput[] = [];
  const duplicateLinks = new Map<string, string>();
  const results = files.map((file) => {
    if (!file.links) return { name: file.name, error: file.error };
    const duplicates: string[] = [];
    let added = 0;
    for (const link of file.links) {
      if (known.has(link.key)) {
        duplicates.push(link.url);
        duplicateLinks.set(link.key, link.url);
      } else {
        known.add(link.key);
        newLinks.push(link);
        added++;
      }
    }
    return { name: file.name, added, duplicates };
  });
  if (newLinks.length) await tx.dailyLink.createMany({ data: newLinks });
  for (const file of files) {
    if (!file.links?.length) continue;
    await tx.dailyUpload.create({
      data: {
        fileName: file.name,
        ownerId,
        source,
        links: {
          createMany: {
            data: file.links.map(({ key }) => ({ linkKey: key })),
          },
        },
      },
    });
  }
  let duplicateSources: Record<string, string[]> | undefined;
  if (includeSources) {
    const names = await dailyLinkSources(tx, [...duplicateLinks.keys()]);
    duplicateSources = Object.fromEntries(
      [...duplicateLinks].map(([key, url]) => [url, names.get(key) ?? []]),
    );
  }
  await recordAudit(tx, ownerId, "daily_links.upload", "daily-links", {
    files: files.length,
    added: newLinks.length,
    ...(source === "email" && { source }),
  });
  return {
    files: results,
    count: await tx.dailyLink.count(),
    duplicateSources,
  };
}
