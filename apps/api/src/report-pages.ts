import { Prisma } from "@prisma/client";
import { z } from "zod";
import { object } from "../../../packages/core/src/collection/results";
import {
  socialMediaDomains,
  type MediaResult,
} from "../../../packages/core/src/media-regionality";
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
  batch?: string,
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
      batch,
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
    deferGoto: watch === "background",
    page: input(z.coerce.number().int().min(1).max(100_000), page ?? "1"),
    size: input(z.enum(["25", "50", "100", "all"]), items ?? "25"),
    batch:
      items === "all" && batch !== undefined
        ? input(
            z
              .string()
              .regex(/^\d{1,7}:\d{1,3}$/)
              .transform((value) => {
                const [after, count] = value.split(":").map(Number);
                return { after, count };
              })
              .refine(({ count }) => count >= 1 && count <= 200),
            batch,
          )
        : undefined,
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

function mediaJoin(when: Prisma.Sql) {
  // Keep the hostname calculation outside the per-domain comparison.
  return Prisma.sql`LEFT JOIN LATERAL (
    SELECT COALESCE(
      "mediaResults"->(item.entry->>'url'),
      CASE WHEN EXISTS (
        SELECT 1 FROM unnest(ARRAY[${Prisma.join(socialMediaDomains)}]::text[]) AS social(domain)
        WHERE site.host = social.domain OR right(site.host, length(social.domain) + 1) = '.' || social.domain
      ) THEN '{"kind":"social","country":null}'::jsonb END,
      CASE WHEN cache.domain IS NOT NULL THEN jsonb_build_object('country', cache.country, 'kind', cache.kind) END
    ) AS media
    FROM (
      SELECT regexp_replace(lower(rtrim(COALESCE(
        NULLIF(item.entry->>'publisherDomain', ''),
        substring(item.entry->>'url' FROM ${"(?i)^https?://([^/:?#@[:space:]]+)(?:[/:?#]|$)"})), '.')), '^www[.]', '') AS host
      OFFSET 0
    ) AS site
    LEFT JOIN "MediaDomain" cache ON cache.domain = site.host
    WHERE ${when}
    OFFSET 0
  ) AS assessment ON true`;
}

const annotatedArticle = Prisma.sql`CASE WHEN assessment.media IS NULL THEN item.entry
  ELSE item.entry || jsonb_build_object('media', assessment.media) END`;

export async function readReportExportMedia(
  database: Runtime["database"],
  id: string,
) {
  const rows = await database.$queryRaw<{ url: string; media: MediaResult }[]>`
    WITH doc AS MATERIALIZED (
      SELECT content->'entries' AS entries, "mediaResults"
      FROM "ReportVersion"
      WHERE id = ${id}::uuid AND "mediaEnabled" AND jsonb_typeof(content->'entries') = 'array'
    )
    SELECT item.entry->>'url' AS url, assessment.media
    FROM doc CROSS JOIN LATERAL jsonb_array_elements(entries) AS item(entry)
    ${mediaJoin(Prisma.sql`true`)}
    WHERE assessment.media IS NOT NULL AND jsonb_typeof(item.entry->'url') = 'string'
  `;
  return new Map(rows.map(({ url, media }) => [url, media]));
}

export async function reportPage(
  runtime: Runtime,
  sessionId: string,
  source: { live: boolean; id: string },
  range: ArticleRange,
  known: string,
) {
  const size = range.size === "all" ? 0 : Number(range.size);
  const following = range.batch?.after ?? 0;
  const byMedia = range.mediaFilter !== "all";
  const publisher = source.live
    ? Prisma.sql`SELECT preview AS content, "taskId", "taskId"::text || '.' || "liveRevision"::text AS cursor,
        NULL::jsonb AS "mediaResults", NULL::int[] AS entry_order
        FROM "CollectionRun" WHERE "taskId" = ${source.id}::uuid`
    : Prisma.sql`SELECT content, "taskId", id::text || CASE WHEN "gotoRevision" = 0 THEN ''
        ELSE '.' || "gotoRevision"::text END ||
        CASE WHEN "mediaEnabled" OR "mediaRevision" > 0 THEN '.m' || "mediaRevision"::text ELSE '' END AS cursor,
        "mediaResults",
        CASE WHEN "relevanceRevision" = "gotoRevision"
          AND "relevanceRankedAt" IS NOT NULL AND cardinality("relevanceOrder") > 0
          AND (SELECT "relevanceEnabled" FROM "ReportPolicy" WHERE id = 'reports')
          THEN "relevanceOrder" END AS entry_order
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
  const hasFilters =
    range.queries.length > 0 ||
    range.keywords.length > 0 ||
    hasDomains ||
    byMedia;
  const hostColumn = hasDomains
    ? Prisma.sql`CROSS JOIN LATERAL (
        VALUES (lower(rtrim(COALESCE(
          NULLIF(item.entry->>'publisherDomain', ''),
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
  const media = Prisma.sql`COALESCE(assessment.media, NULLIF(item.entry->'media', 'null'::jsonb))`;
  const mediaMatch = range.mediaCountry
    ? Prisma.sql`((${media})->>'kind' IS DISTINCT FROM 'social' AND
      (${media})->>'country' IN (${Prisma.join(countryCodes(range.mediaCountry))}))`
    : Prisma.sql`false`;
  const pending = Prisma.sql`(${media} IS NULL)`;
  const mediaFilter =
    range.mediaFilter === "pending"
      ? Prisma.sql`AND ${pending}`
      : range.mediaFilter === "country"
        ? Prisma.sql`AND ${mediaMatch}`
        : range.mediaFilter === "with_pending"
          ? Prisma.sql`AND (${mediaMatch} OR ${pending})`
          : Prisma.empty;
  const orderedItems = Prisma.sql`FROM LATERAL (
    SELECT entry, position FROM jsonb_array_elements(entries) WITH ORDINALITY AS original(entry, position)
    WHERE entry_order IS NULL
    UNION ALL
    SELECT entries->(slot.entry_index - 1), slot.position
    FROM unnest(entry_order) WITH ORDINALITY AS slot(entry_index, position)
  ) AS item`;
  const filtered = hasFilters
    ? Prisma.sql`SELECT content, cursor, "mediaResults", NULL::int[] AS entry_order, COALESCE((
        SELECT jsonb_agg(${byMedia ? annotatedArticle : Prisma.sql`item.entry`} ORDER BY item.position)
        ${orderedItems}
        ${hostColumn}
        ${byMedia ? mediaJoin(Prisma.sql`true`) : Prisma.empty}
        WHERE true ${queryFilter} ${keywordFilter} ${allowedFilter} ${excludedFilter} ${mediaFilter}
        ), '[]'::jsonb) AS entries FROM source_data`
    : Prisma.sql`SELECT * FROM source_data`;
  const start = range.batch
    ? Prisma.sql`CASE WHEN unchanged THEN LEAST(total, ${following}::int) ELSE 0 END`
    : size
      ? Prisma.sql`(page - 1) * ${size}::int`
      : Prisma.sql`0`;
  const stop = range.batch
    ? Prisma.sql`LEAST(total, (${start}) + ${range.batch.count}::int)`
    : size
      ? Prisma.sql`LEAST(total, page * ${size}::int)`
      : Prisma.sql`total`;
  const bounded = Boolean(size || range.batch);
  // Materialize the JSON array once, then read the requested positions for bounded pages.
  const pageItems = bounded
    ? Prisma.sql`FROM generate_series(${start}, (${stop}) - 1) AS slot(entry_offset)
        CROSS JOIN LATERAL (VALUES (
          entries->(COALESCE(entry_order[slot.entry_offset + 1], slot.entry_offset + 1) - 1),
          slot.entry_offset + 1
        )) AS item(entry, position)`
    : orderedItems;
  // Keep the filtered array for both counting matches and extracting the page.
  const [policy, session, [row]] = await Promise.all([
    readReportPolicy(runtime.database),
    runtime.database.userSession.findUnique({
      where: { id: sessionId },
      select: { tokenHash: true },
    }),
    runtime.database.$queryRaw<
      {
        content: Prisma.JsonValue | null;
        cursor: string;
        unchanged: boolean;
        append: boolean;
        articles: Prisma.JsonValue[];
        queryGroups: Prisma.JsonValue | null;
        profileRegion: string | null;
        total: number;
        page: number;
      }[]
    >`
      WITH doc AS (${publisher}), source_data AS ${byMedia ? Prisma.sql`MATERIALIZED` : Prisma.empty} (
        SELECT content, cursor || COALESCE((
          SELECT '.c' || "cacheRevision"::text FROM "MediaSettings"
          WHERE id = 'media-regionality' AND "cacheRevision" > 0
        ), '') || CASE WHEN entry_order IS NOT NULL
          THEN '.r' || left(md5(entry_order::text), 12) ELSE '' END AS cursor,
        "mediaResults", entry_order, CASE WHEN jsonb_typeof(content->'entries') = 'array'
          THEN content->'entries' ELSE '[]'::jsonb END AS entries FROM doc
      ),
      data AS ${hasFilters ? Prisma.sql`MATERIALIZED` : Prisma.empty} (${filtered}), totals AS (
        SELECT *, jsonb_array_length(entries) AS total, cursor = ${known}::text AS unchanged FROM data
      ),
      bounds AS ${bounded ? Prisma.sql`MATERIALIZED` : Prisma.empty} (
        SELECT *, unchanged AND ${following > 0}::boolean AS append,
          CASE WHEN ${size}::int = 0 THEN 1 ELSE
          LEAST(GREATEST(1, ceil(total::numeric / NULLIF(${size}::int, 0)))::int, ${range.page}::int) END AS page
        FROM totals
      )
      SELECT CASE WHEN NOT unchanged AND jsonb_typeof(content) = 'object'
        THEN content - 'entries' - 'debugLinks' END AS content,
        cursor, unchanged, append, total, page,
        profile."queryGroups", profile."profileRegion",
        COALESCE((
          SELECT jsonb_agg(
            CASE WHEN unchanged AND NOT append
              THEN jsonb_build_array(item.entry->>'url', item.entry->>'redirectUrl', item.entry->>'visitAlias')
              ELSE ${byMedia ? Prisma.sql`item.entry` : annotatedArticle} END ORDER BY item.position)
          ${pageItems}
          ${byMedia ? Prisma.empty : mediaJoin(Prisma.sql`NOT unchanged OR append`)}
        ), '[]'::jsonb) AS articles
      FROM bounds LEFT JOIN LATERAL (
        SELECT revision."configJson"->'queryGroups' AS "queryGroups",
               revision."configJson"->>'region' AS "profileRegion"
        FROM doc JOIN "Task" task ON task.id = doc."taskId"
        JOIN "ProfileRevision" revision ON revision."profileId" = task."profileId"
          AND revision.revision = task."profileRevision"
        WHERE NOT bounds.unchanged
      ) AS profile ON true
    `,
  ]);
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
    ...(row.append && { batch: { after: following, entries: row.articles } }),
    keywordHighlightColor: policy.highlightKeywords
      ? policy.importantKeywordColor
      : null,
    ...(!row.unchanged && {
      profileRegion: row.profileRegion,
      content:
        row.content === null
          ? null
          : {
              ...withQueryGroups(row.content, row.queryGroups),
              entries: row.articles,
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
