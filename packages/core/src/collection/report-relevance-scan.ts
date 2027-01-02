import { Prisma, type PrismaClient } from "@prisma/client";
import { dailyUrl } from "../../../../browser-extension/daily-url.mjs";
import { dailyLinkKey } from "../daily-links";

export type RelevanceArticle = {
  title: string;
  snippet: string;
  url: string | null;
  redirectUrl?: string | null;
};

export const relevanceBatchSize = 512;

export function relevanceArticleKey(article: RelevanceArticle) {
  const url = dailyUrl(article.url ?? article.redirectUrl ?? "");
  return url ? dailyLinkKey(url) : null;
}

type ReportCursor = { id: string; generatedAt: string };
type ReportScan = ReportCursor & { revision: number; offset: number };
type CacheScan = { domain: string; key: string };
type ScanCursor = ReportScan | CacheScan;

const scans = ["report", "rss", "gdelt", "routed"] as const;
const caches = {
  rss: {
    table: Prisma.sql`"RssArticle"`,
    snippet: Prisma.sql`description`,
    priority: 4,
  },
  gdelt: {
    table: Prisma.sql`"GdeltArticle"`,
    snippet: Prisma.sql`description`,
    priority: 3,
  },
  routed: {
    table: Prisma.sql`"RoutedArticle"`,
    snippet: Prisma.sql`snippet`,
    priority: 2,
  },
};

export async function readRelevanceArticleBatch(
  db: PrismaClient,
  id: string,
  offset: number,
  revision: number,
  batchSize: number,
) {
  const [row] = await db.$queryRaw<
    {
      revision: number;
      offset: number;
      total: number;
      articles: RelevanceArticle[];
    }[]
  >`
    WITH doc AS MATERIALIZED (
      SELECT "gotoRevision" AS revision,
        CASE WHEN "gotoRevision" = ${revision} THEN ${offset}::int ELSE 0 END AS start_index,
        CASE WHEN jsonb_typeof(content->'entries') = 'array'
          THEN content->'entries' ELSE '[]'::jsonb END AS entries
      FROM "ReportVersion" WHERE id = ${id}::uuid
    )
    SELECT revision, start_index AS "offset", jsonb_array_length(entries) AS total, COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'title', left(COALESCE(article->>'title', ''), 550),
        'snippet', left(COALESCE(article->>'snippet', ''), 1000),
        'url', left(article->>'url', 4097),
        'redirectUrl', left(article->>'redirectUrl', 4097)
      ) ORDER BY n)
      FROM generate_series(doc.start_index, LEAST(doc.start_index + ${batchSize}::int, jsonb_array_length(entries)) - 1) AS slot(n)
      CROSS JOIN LATERAL (VALUES (entries->slot.n)) AS item(article)
    ), '[]'::jsonb) AS articles FROM doc
  `;
  return row;
}

async function scanReport(
  db: PrismaClient,
  batchSize: number,
  cursor?: ReportScan,
) {
  if (cursor && cursor.offset >= 0) {
    const row = await readRelevanceArticleBatch(
      db,
      cursor.id,
      cursor.offset,
      cursor.revision,
      batchSize,
    );
    if (row)
      return {
        articles: row.articles,
        priority: 1,
        cursor: {
          ...cursor,
          revision: row.revision,
          offset:
            row.offset + row.articles.length < row.total
              ? row.offset + row.articles.length
              : -1,
        },
      };
  }
  const after = cursor
    ? Prisma.sql`AND ("generatedAt", id) < (${cursor.generatedAt}::timestamptz, ${cursor.id}::uuid)`
    : Prisma.empty;
  const [next] = await db.$queryRaw<
    { id: string; generatedAt: Date; gotoRevision: number }[]
  >`
    SELECT id, "generatedAt", "gotoRevision" FROM "ReportVersion"
    WHERE status IN ('SUCCESS', 'PARTIAL') AND content IS NOT NULL ${after}
    ORDER BY "generatedAt" DESC, id DESC LIMIT 1
  `;
  if (!next) return null;
  return scanReport(db, batchSize, {
    id: next.id,
    generatedAt: next.generatedAt.toISOString(),
    revision: next.gotoRevision,
    offset: 0,
  });
}

async function scanCache(
  db: PrismaClient,
  id: keyof typeof caches,
  batchSize: number,
  cursor?: CacheScan,
) {
  const { table, snippet, priority } = caches[id];
  const after = cursor
    ? Prisma.sql`WHERE (domain, key) > (${cursor.domain}, ${cursor.key}::char(64))`
    : Prisma.empty;
  const articles = await db.$queryRaw<(RelevanceArticle & CacheScan)[]>`
    SELECT domain, key, left(url, 4097) AS url,
           left(title, 550) AS title, left(${snippet}, 1000) AS snippet
    FROM ${table} ${after} ORDER BY domain, key LIMIT ${batchSize}::int
  `;
  const last = articles.at(-1);
  return last
    ? { articles, priority, cursor: { domain: last.domain, key: last.key } }
    : null;
}

async function saveExamples(
  db: Prisma.TransactionClient,
  articles: RelevanceArticle[],
  priority: number,
) {
  const candidates = new Map<
    string,
    { key: string; title: string; snippet: string }
  >();
  for (const article of articles) {
    const key = article.title.trim() && relevanceArticleKey(article);
    if (key && !candidates.has(key))
      candidates.set(key, {
        key,
        title: article.title,
        snippet: article.snippet,
      });
  }
  if (!candidates.size) return;
  await db.$executeRaw`
    INSERT INTO "ReportRelevanceExample" ("key", "url", "title", "snippet", "priority", "addedAt")
    SELECT link.key, link.url, candidate.title, candidate.snippet, ${priority}, link."addedAt"
    FROM jsonb_to_recordset(${JSON.stringify([...candidates.values()])}::jsonb)
      AS candidate(key char(64), title text, snippet text)
    JOIN "DailyLink" link ON link.key = candidate.key
    ON CONFLICT ("key") DO UPDATE SET
      "title" = EXCLUDED."title", "snippet" = EXCLUDED."snippet",
      "priority" = EXCLUDED."priority"
    WHERE "ReportRelevanceExample"."priority" < EXCLUDED."priority"
      OR (
        "ReportRelevanceExample"."priority" = EXCLUDED."priority" AND
        "ReportRelevanceExample"."title" = EXCLUDED."title" AND
        "ReportRelevanceExample"."snippet" = '' AND EXCLUDED."snippet" <> ''
      )
  `;
}

export async function scanRelevanceExamples(
  db: PrismaClient,
  now = new Date(),
  batchSize = relevanceBatchSize,
) {
  await db.reportRelevanceScan.createMany({
    data: scans.map((id) => ({ id, nextAt: now })),
    skipDuplicates: true,
  });
  const state = await db.reportRelevanceScan.findFirst({
    where: { id: { in: [...scans] }, nextAt: { lte: now } },
    orderBy: [{ nextAt: "asc" }, { id: "asc" }],
  });
  if (!state) return;
  const { id } = state;
  const cursor = (state.cursor ?? undefined) as ScanCursor | undefined;
  const batch =
    id === "report"
      ? await scanReport(db, batchSize, cursor as ReportScan | undefined)
      : await scanCache(
          db,
          id as keyof typeof caches,
          batchSize,
          cursor as CacheScan | undefined,
        );
  const completed = batch === null;
  await db.$transaction(async (tx) => {
    const advanced = await tx.reportRelevanceScan.updateMany({
      where: { id, nextAt: state.nextAt },
      data: {
        cursor: batch?.cursor ?? Prisma.DbNull,
        nextAt: new Date(now.getTime() + (completed ? 15 * 60_000 : 1000)),
      },
    });
    if (advanced.count && batch)
      await saveExamples(tx, batch.articles, batch.priority);
  });
}
