import { Prisma } from "@prisma/client";
import { z } from "zod";
import { object } from "../../../packages/core/src/collection/results";
import { readReportPolicy } from "../../../packages/core/src/report-retention";
import {
  lookupVisits,
  promoteVisit,
  visitKey,
} from "../../../packages/core/src/report-visits";
import { input } from "./inputs";
import { signVisit } from "./report-visit";
import type { Runtime } from "./runtime";

export function articleRange(page?: string, items?: string) {
  if (page === undefined && items === undefined) return undefined;
  return {
    page: input(z.coerce.number().int().min(1).max(100_000), page ?? "1"),
    size: input(z.enum(["25", "50", "100", "all"]), items ?? "25"),
  };
}
export type ArticleRange = NonNullable<ReturnType<typeof articleRange>>;

export async function reportPage(
  runtime: Runtime,
  sessionId: string,
  source: { live: boolean; id: string },
  range: ArticleRange,
  unchanged: boolean,
) {
  const size = range.size === "all" ? 0 : Number(range.size);
  const publisher = source.live
    ? Prisma.sql`SELECT preview AS content FROM "CollectionRun" WHERE "taskId" = ${source.id}::uuid`
    : Prisma.sql`SELECT content FROM "ReportVersion" WHERE id = ${source.id}::uuid`;
  const [row] = await runtime.database.$queryRaw<
    {
      content: Prisma.JsonValue | null;
      articles: Prisma.JsonValue[];
      total: number;
      page: number;
    }[]
  >`
    WITH doc AS (${publisher}), data AS (
      SELECT content, CASE WHEN jsonb_typeof(content->'entries') = 'array'
        THEN content->'entries' ELSE '[]'::jsonb END AS entries FROM doc
    ), totals AS (SELECT *, jsonb_array_length(entries) AS total FROM data),
    bounds AS (
      SELECT *, CASE WHEN ${size}::int = 0 THEN 1 ELSE
        LEAST(GREATEST(1, ceil(total::numeric / NULLIF(${size}::int, 0)))::int, ${range.page}::int) END AS page
      FROM totals
    )
    SELECT CASE WHEN NOT ${unchanged} AND jsonb_typeof(content) = 'object' THEN content - 'entries' END AS content,
      total, page,
      COALESCE((
        SELECT jsonb_agg(
          CASE WHEN ${unchanged}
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
    ...(!unchanged && {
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
