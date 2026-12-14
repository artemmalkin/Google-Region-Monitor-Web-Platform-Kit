import { Prisma } from "@prisma/client";
import { z } from "zod";
import { object } from "../../../packages/core/src/collection/results";
import {
  parseReportDomains,
  reportDomainFilterLength,
} from "../../../packages/core/src/report-domains";
import { readReportPolicy } from "../../../packages/core/src/report-retention";
import {
  lookupVisits,
  promoteVisit,
  visitKey,
} from "../../../packages/core/src/report-visits";
import { input } from "./inputs";
import { signVisit } from "./report-visit";
import type { Runtime } from "./runtime";

export function articleRange(
  page?: string,
  items?: string,
  queries?: string,
  search?: string,
  watch?: string,
  allowedDomains?: string,
  excludedDomains?: string,
) {
  if (
    [
      page,
      items,
      queries,
      search,
      watch,
      allowedDomains,
      excludedDomains,
    ].every((value) => value === undefined)
  )
    return undefined;
  const ids = input(
    z
      .string()
      .max(3000)
      .regex(/^(?:[0-9]{1,5}(?:,[0-9]{1,5})*)?$/),
    queries ?? "",
  );
  const domains = z
    .string()
    .max(reportDomainFilterLength)
    .transform(parseReportDomains)
    .pipe(z.array(z.string()));
  return {
    watch: watch === "1",
    page: input(z.coerce.number().int().min(1).max(100_000), page ?? "1"),
    size: input(z.enum(["25", "50", "100", "all"]), items ?? "25"),
    queries: ids ? [...new Set(ids.split(",").map(Number))].slice(0, 500) : [],
    keywords: input(z.string().trim().max(200), search ?? "")
      .split(/\s+/)
      .filter(Boolean),
    allowedDomains: input(domains, allowedDomains ?? ""),
    excludedDomains: input(domains, excludedDomains ?? ""),
  };
}
export type ArticleRange = NonNullable<ReturnType<typeof articleRange>>;

function matchesDomain(rules: string[]) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM unnest(ARRAY[${Prisma.join(rules)}]::text[]) AS listed(domain)
    WHERE destination.host = listed.domain
      OR right(destination.host, length(listed.domain) + 1) = '.' || listed.domain
  )`;
}

export async function reportPage(
  runtime: Runtime,
  sessionId: string,
  source: { live: boolean; id: string },
  range: ArticleRange,
  known: string,
) {
  const size = range.size === "all" ? 0 : Number(range.size);
  const publisher = source.live
    ? Prisma.sql`SELECT preview AS content, "taskId"::text || '.' || "liveRevision"::text AS cursor
        FROM "CollectionRun" WHERE "taskId" = ${source.id}::uuid`
    : Prisma.sql`SELECT content, id::text || CASE WHEN "gotoRevision" = 0 THEN ''
        ELSE '.' || "gotoRevision"::text END AS cursor
        FROM "ReportVersion" WHERE id = ${source.id}::uuid`;
  const queryFilter = range.queries.length
    ? Prisma.sql`
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(item.entry->'sources') = 'array' THEN item.entry->'sources' ELSE '[]'::jsonb END
      ) AS origin
      WHERE origin->>'queryIndex' IN (${Prisma.join(range.queries.map(String))})
    )`
    : Prisma.empty;
  const keywordFilter = range.keywords.length
    ? Prisma.sql`
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY[${Prisma.join(range.keywords)}]::text[]) word
      WHERE strpos(lower(COALESCE(item.entry->>'title','') || ' ' || COALESCE(item.entry->>'snippet','')), lower(word)) = 0
    )`
    : Prisma.empty;
  const hasDomains =
    range.allowedDomains.length > 0 || range.excludedDomains.length > 0;
  const hostColumn = hasDomains
    ? Prisma.sql`CROSS JOIN LATERAL (
        VALUES (lower(rtrim(COALESCE(
          substring(item.entry->>'url' FROM ${"(?i)^https?://([^/:?#@[:space:]]+)(?:[/:?#]|$)"}),
          substring(btrim(item.entry->>'display') FROM ${"(?i)^(?:https?://)?([^/:?#@[:space:]›»|]+)(?:[/:?#[:space:]›»|]|$)"}),
          ''), '.')))
      ) AS destination(host)`
    : Prisma.empty;
  const allowedFilter = range.allowedDomains.length
    ? Prisma.sql`AND ${matchesDomain(range.allowedDomains)}`
    : Prisma.empty;
  const excludedFilter = range.excludedDomains.length
    ? Prisma.sql`AND NOT ${matchesDomain(range.excludedDomains)}`
    : Prisma.empty;
  const filtered =
    range.queries.length || range.keywords.length || hasDomains
      ? Prisma.sql`SELECT content, cursor, COALESCE((
        SELECT jsonb_agg(item.entry ORDER BY item.position)
        FROM jsonb_array_elements(entries) WITH ORDINALITY AS item(entry, position)
        ${hostColumn}
        WHERE true ${queryFilter} ${keywordFilter} ${allowedFilter} ${excludedFilter}
      ), '[]'::jsonb) AS entries FROM source_data`
      : Prisma.sql`SELECT content, cursor, entries FROM source_data`;
  const [row] = await runtime.database.$queryRaw<
    {
      content: Prisma.JsonValue | null;
      cursor: string;
      unchanged: boolean;
      articles: Prisma.JsonValue[];
      total: number;
      page: number;
    }[]
  >`
    WITH doc AS (${publisher}), source_data AS (
      SELECT content, cursor, CASE WHEN jsonb_typeof(content->'entries') = 'array'
        THEN content->'entries' ELSE '[]'::jsonb END AS entries FROM doc
    ), data AS (${filtered}), totals AS (
      SELECT *, jsonb_array_length(entries) AS total, cursor = ${known}::text AS unchanged FROM data
    ),
    bounds AS (
      SELECT *, CASE WHEN ${size}::int = 0 THEN 1 ELSE
        LEAST(GREATEST(1, ceil(total::numeric / NULLIF(${size}::int, 0)))::int, ${range.page}::int) END AS page
      FROM totals
    )
    SELECT CASE WHEN NOT unchanged AND jsonb_typeof(content) = 'object'
      THEN content - 'entries' - 'debugLinks' END AS content,
      cursor, unchanged, total, page,
      COALESCE((
        SELECT jsonb_agg(
          CASE WHEN unchanged
            THEN jsonb_build_array(entries->idx->>'url', entries->idx->>'redirectUrl', entries->idx->>'visitAlias')
            ELSE entries->idx END ORDER BY idx)
        FROM generate_series(CASE WHEN ${size}::int = 0 THEN 0 ELSE (page-1)*${size}::int END,
          CASE WHEN ${size}::int = 0 THEN total-1 ELSE LEAST(total, page*${size}::int)-1 END) AS idx
      ), '[]'::jsonb) AS articles
    FROM bounds
  `;
  if (!row) return null;
  const keys = row.articles.map((item) => {
    const { url, redirectUrl, visitAlias } = Array.isArray(item)
      ? { url: item[0], redirectUrl: item[1], visitAlias: item[2] }
      : object(item);
    const primary = visitKey(url ?? redirectUrl);
    const alternate =
      typeof visitAlias === "string" &&
      /^[0-9a-f]{64}$/.test(visitAlias) &&
      visitAlias !== primary
        ? visitAlias
        : null;
    return primary ? [primary, ...(alternate ? [alternate] : [])] : [];
  });
  const [policy, session] = await Promise.all([
    readReportPolicy(runtime.database),
    runtime.database.userSession.findUnique({
      where: { id: sessionId },
      select: { tokenHash: true },
    }),
  ]);
  const visited = await lookupVisits(
    runtime.redis,
    [...new Set(keys.flat())],
    policy.visitDays,
  ).catch(() => new Set<string>());
  const promotions = new Map<string, string>();
  for (const [primary, alias] of keys) {
    if (alias && visited.has(alias) && !visited.has(primary))
      promotions.set(primary, alias);
  }
  await Promise.all(
    [...promotions].map(([primary, alias]) =>
      promoteVisit(runtime.redis, alias, primary, policy.visitDays)
        .then(() => visited.add(primary))
        .catch(() => undefined),
    ),
  );
  const expires = (Math.floor(Date.now() / 3_600_000) + 2) * 3_600_000;
  return {
    cursor: row.cursor,
    ...(!row.unchanged && {
      content:
        row.content === null
          ? null
          : { ...object(row.content), entries: row.articles },
    }),
    pageInfo: { total: row.total, page: row.page, size },
    marks: keys.map((items) =>
      items.length && session
        ? {
            keys: items,
            visited: items.some((item) => visited.has(item)),
            expires,
            signature: signVisit(session.tokenHash, items, expires),
          }
        : null,
    ),
  };
}
