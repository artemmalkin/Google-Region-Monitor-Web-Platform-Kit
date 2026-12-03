import { Prisma, type PrismaClient } from "@prisma/client";
import { type HistoryType, twoCaptchaHistory } from "./provider";
import { object } from "./results";

export const usdPattern = /^\d{1,8}(?:\.\d{1,12})?$/;
export type Estimates = { google?: string; scrape?: string };

const pageSize = 100;
export const costCurrency = "USD";

export async function reconcileTwoCaptcha(
  db: PrismaClient,
  apiKey: string,
  startOffset = 0,
  history: (
    key: string,
    type: HistoryType,
    offset: number,
    limit: number,
  ) => Promise<unknown[]> = twoCaptchaHistory,
) {
  let confirmed = 0;
  let unavailableTypes = 0;
  for (const type of ["google_search", "scrape"] as const) {
    for (
      let offset = startOffset;
      offset < startOffset + 1000;
      offset += pageSize
    ) {
      let page: unknown[];
      try {
        page = await history(apiKey, type, offset, pageSize);
      } catch {
        unavailableTypes++;
        break;
      }
      const prices = new Map<string, Prisma.Decimal>();
      for (const item of page) {
        const { response_id: id, status, price } = object(item);
        if (
          typeof id !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
          status !== "done" ||
          (typeof price !== "number" && typeof price !== "string")
        )
          continue;
        if (usdPattern.test(String(price)))
          prices.set(id, new Prisma.Decimal(price));
        else if (typeof price === "number" && Number.isFinite(price)) {
          const amount = new Prisma.Decimal(price);
          if (usdPattern.test(amount.toFixed())) prices.set(id, amount);
        }
      }
      if (prices.size) {
        const operations = await db.collectionOperation.findMany({
          where: { providerRef: { in: [...prices.keys()] }, usage: null },
          select: { providerRef: true, spec: true },
        });
        const data = operations.flatMap(({ providerRef, spec }) => {
          const source = object(spec).source;
          if (
            !providerRef ||
            !["scrape", "web", "news", "ai_mode"].includes(String(source)) ||
            (source === "scrape") !== (type === "scrape")
          )
            return [];
          return [
            {
              providerRef,
              provider: "2captcha",
              currency: costCurrency,
              actualAmount: prices.get(providerRef)!,
            },
          ];
        });
        if (data.length)
          confirmed += (
            await db.providerUsage.createMany({ data, skipDuplicates: true })
          ).count;
      }
      if (page.length < pageSize) break;
    }
  }
  return { confirmed, unavailableTypes };
}

type Totals = {
  actual: string | null;
  estimated: string | null;
  actualCount: number;
  estimatedCount: number;
  unknownCount: number;
};

export async function costSummary(db: PrismaClient, userId?: string) {
  const groups = await db.$queryRaw<
    (Totals & { category: "all" | "system" | "account" })[]
  >`
    SELECT
      CASE WHEN GROUPING(t."initiatedById" IS NULL) = 1 THEN 'all'
           WHEN (t."initiatedById" IS NULL) THEN 'system' ELSE 'account' END AS category,
      trim_scale(SUM(p."actualAmount"))::text AS actual,
      trim_scale(SUM(o."estimatedAmount") FILTER (WHERE p."providerRef" IS NULL))::text AS estimated,
      COUNT(p."providerRef")::int AS "actualCount",
      COUNT(o."estimatedAmount") FILTER (WHERE p."providerRef" IS NULL)::int AS "estimatedCount",
      COUNT(*) FILTER (WHERE p."providerRef" IS NULL AND o."estimatedAmount" IS NULL)::int AS "unknownCount"
    FROM "CollectionOperation" o
    JOIN "Task" t ON t.id = o."taskId"
    LEFT JOIN "ProviderUsage" p ON p."providerRef" = o."providerRef"
    WHERE (o."providerRef" IS NOT NULL OR o.status = 'UNKNOWN')
      ${userId ? Prisma.sql`AND t."initiatedById" = ${userId}::uuid` : Prisma.empty}
    GROUP BY GROUPING SETS ((), (t."initiatedById" IS NULL))
  `;
  const empty: Totals = {
    actual: null,
    estimated: null,
    actualCount: 0,
    estimatedCount: 0,
    unknownCount: 0,
  };
  function group(category: "all" | "system") {
    const row = groups.find((entry) => entry.category === category);
    if (!row) return empty;
    const { actual, estimated, actualCount, estimatedCount, unknownCount } =
      row;
    return { actual, estimated, actualCount, estimatedCount, unknownCount };
  }
  return {
    currency: costCurrency,
    ...group("all"),
    ...(userId ? {} : { system: group("system") }),
  };
}
