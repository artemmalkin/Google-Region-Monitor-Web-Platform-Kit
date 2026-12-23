import { Prisma } from "@prisma/client";
import { z } from "zod";
import { decorateReportArticles } from "../../../packages/core/src/collection/report-keywords";
import { object } from "../../../packages/core/src/collection/results";
import { socialMediaDomains } from "../../../packages/core/src/media-regionality";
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
  mediaCountry?: string,
  mediaFilter?: string,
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
      mediaCountry,
      mediaFilter,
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
    mediaCountry: input(
      z.string().regex(/^(?:[A-Z]{2})?$/),
      mediaCountry ?? "",
    ),
    mediaFilter: input(
      z.enum(["all", "country", "with_pending", "pending"]),
      mediaFilter ?? "all",
    ),
  };
}
export type ArticleRange = NonNullable<ReturnType<typeof articleRange>>;

const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const regionNames = new Intl.DisplayNames("ru", { type: "region" });
const countryAliases = letters
  .flatMap((first) => letters.map((second) => first + second))
  .map((code) => ({ code, canonical: new Intl.Locale("und-" + code).region }))
  .filter(
    ({ code, canonical }) =>
      canonical &&
      code !== canonical &&
      regionNames.of(code) === regionNames.of(canonical),
  );

function countryCodes(country: string) {
  const canonical =
    countryAliases.find(({ code }) => code === country)?.canonical ?? country;
  return [
    canonical,
    ...countryAliases
      .filter((alias) => alias.canonical === canonical)
      .map(({ code }) => code),
  ];
}

function matchesDomain(rules: string[]) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM unnest(ARRAY[${Prisma.join(rules)}]::text[]) AS listed(domain)
    WHERE destination.host = listed.domain
      OR right(destination.host, length(listed.domain) + 1) = '.' || listed.domain
  )`;
}

function withQueryGroups(content: unknown, rawGroups: unknown) {
  const view = object(content);
  if (!Array.isArray(view.queries) || !Array.isArray(rawGroups)) return view;
  const names = new Map<string, string>();
  rawGroups.forEach((value, index) => {
    const { id, name } = object(value);
    if (typeof name === "string")
      names.set(
        typeof id === "string" && id ? id : "group-" + (index + 1),
        name,
      );
  });
  return {
    ...view,
    queries: view.queries.map((value) => {
      const query = object(value);
      const name =
        typeof query.groupId === "string"
          ? names.get(query.groupId)
          : undefined;
      return name ? { ...query, groupName: name } : value;
    }),
  };
}

export async function reportPage(
  runtime: Runtime,
  sessionId: string,
  source: { live: boolean; id: string },
  range: ArticleRange,
  known: string,
) {
  const size = range.size === "all" ? 0 : Number(range.size);
  const policy = await readReportPolicy(runtime.database);
  const highlightRevision = policy.highlightKeywords ? ".h1" : ".h0";
  const publisher = source.live
    ? Prisma.sql`SELECT preview AS content, "taskId", "taskId"::text || '.' || "liveRevision"::text AS cursor,
        false AS "mediaEnabled", NULL::jsonb AS "mediaResults"
        FROM "CollectionRun" WHERE "taskId" = ${source.id}::uuid`
    : Prisma.sql`SELECT content, "taskId", id::text || CASE WHEN "gotoRevision" = 0 THEN ''
        ELSE '.' || "gotoRevision"::text END ||
        CASE WHEN "mediaEnabled" OR "mediaRevision" > 0 THEN '.m' || "mediaRevision"::text || '.' ||
          COALESCE((SELECT "cacheRevision"::text FROM "MediaSettings" WHERE id = 'media-regionality'), '0')
          ELSE '' END AS cursor, "mediaEnabled", "mediaResults"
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
  const mediaMatch = range.mediaCountry
    ? Prisma.sql`(item.entry->'media'->>'kind' IS DISTINCT FROM 'social' AND
      item.entry->'media'->>'country' IN (${Prisma.join(countryCodes(range.mediaCountry))}))`
    : Prisma.sql`false`;
  const pending = Prisma.sql`(item.entry->'media' IS NULL)`;
  const mediaFilter =
    range.mediaFilter === "pending"
      ? Prisma.sql`AND ${pending}`
      : range.mediaFilter === "country"
        ? Prisma.sql`AND ${mediaMatch}`
        : range.mediaFilter === "with_pending"
          ? Prisma.sql`AND (${mediaMatch} OR ${pending})`
          : Prisma.empty;
  const filtered =
    range.queries.length ||
    range.keywords.length ||
    hasDomains ||
    range.mediaFilter !== "all"
      ? Prisma.sql`SELECT content, cursor, COALESCE((
        SELECT jsonb_agg(item.entry ORDER BY item.position)
        FROM jsonb_array_elements(entries) WITH ORDINALITY AS item(entry, position)
        ${hostColumn}
        WHERE true ${queryFilter} ${keywordFilter} ${allowedFilter} ${excludedFilter} ${mediaFilter}
      ), '[]'::jsonb) AS entries FROM annotated`
      : Prisma.sql`SELECT content, cursor, entries FROM annotated`;
  const [row] = await runtime.database.$queryRaw<
    {
      content: Prisma.JsonValue | null;
      cursor: string;
      unchanged: boolean;
      articles: Prisma.JsonValue[];
      queryGroups: Prisma.JsonValue | null;
      total: number;
      page: number;
    }[]
  >`
    WITH doc AS (${publisher}), source_data AS (
      SELECT content, cursor || ${highlightRevision}::text AS cursor, "mediaEnabled", "mediaResults", CASE WHEN jsonb_typeof(content->'entries') = 'array'
        THEN content->'entries' ELSE '[]'::jsonb END AS entries FROM doc
    ), annotated AS (
      SELECT content, cursor, CASE WHEN "mediaEnabled" THEN COALESCE((
        SELECT jsonb_agg(item.entry ||
          CASE WHEN assessment.media IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('media', assessment.media) END ORDER BY item.position)
        FROM jsonb_array_elements(entries) WITH ORDINALITY AS item(entry, position)
        CROSS JOIN LATERAL (VALUES (regexp_replace(lower(rtrim(
          substring(item.entry->>'url' FROM ${"(?i)^https?://([^/:?#@[:space:]]+)(?:[/:?#]|$)"}), '.')), '^www[.]', ''))) AS site(host)
        LEFT JOIN "MediaDomain" cache ON cache.domain = site.host
        CROSS JOIN LATERAL (VALUES (COALESCE(
          "mediaResults"->(item.entry->>'url'),
          CASE WHEN EXISTS (
            SELECT 1 FROM unnest(ARRAY[${Prisma.join(socialMediaDomains)}]::text[]) AS social(domain)
            WHERE site.host = social.domain OR right(site.host, length(social.domain) + 1) = '.' || social.domain
          ) THEN '{"kind":"social","country":null}'::jsonb END,
          CASE WHEN cache.domain IS NOT NULL THEN jsonb_build_object('country', cache.country, 'kind', cache.kind) END
        ))) AS assessment(media)
      ), '[]'::jsonb) ELSE entries END AS entries FROM source_data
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
      CASE WHEN NOT unchanged THEN (
        SELECT revision."configJson"->'queryGroups'
        FROM doc JOIN "Task" task ON task.id = doc."taskId"
        JOIN "ProfileRevision" revision ON revision."profileId" = task."profileId"
          AND revision.revision = task."profileRevision"
      ) END AS "queryGroups",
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
  const session = await runtime.database.userSession.findUnique({
    where: { id: sessionId },
    select: { tokenHash: true },
  });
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
          : {
              ...withQueryGroups(row.content, row.queryGroups),
              entries: decorateReportArticles(
                row.content,
                policy.highlightKeywords,
                row.articles,
              ),
            },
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
