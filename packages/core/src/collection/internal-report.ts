import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { mediaResult } from "../media-regionality";
import { articleSearchText } from "../rss/keywords";
import { compileRssQuery } from "../rss/query";
import { collectRssReportItems } from "../rss/search";
import {
  defaultRssSettings,
  rssKeywordsInput,
  rssSearchWindow,
  rssSettingsId,
} from "../rss/settings";
import { gotoLink, publicLink } from "./links";
import type { CollectionRequest } from "./plan";
import {
  appendRoutedArticles,
  compileReport,
  type SavedReportItem,
} from "./report";
import { collectRoutedArticles } from "./routed-articles";
import { object } from "./results";

const archivedArticle = z.object({
  title: z.string().default(""),
  snippet: z.string().default(""),
  url: z.string().nullish(),
  display: z.string().default(""),
  publisherDomain: z.string().optional(),
  redirectUrl: z.string().nullish(),
  publishedAt: z.string().nullish(),
  detectedAt: z.string().nullish(),
  visitAlias: z.string().optional(),
  media: mediaResult.optional().catch(undefined),
});

type SourceVersion = {
  id: string;
  generatedAt: Date;
  entries: Prisma.JsonValue;
};

async function savedReportItems(
  db: PrismaClient,
  scope: { profileId: string; initiatedById: string },
  config: CollectionRequest,
  now: Date,
  timeZone: string,
) {
  const dates = rssSearchWindow(config.period, config.dateRange, now, timeZone);
  const queries = config.queries.map(({ text }) =>
    compileRssQuery(text, config),
  );
  const items = new Map<string, SavedReportItem>();
  let cursor: Pick<SourceVersion, "id" | "generatedAt"> | undefined;
  for (;;) {
    const versions: SourceVersion[] = await db.$queryRaw<SourceVersion[]>`
      SELECT v.id, v."generatedAt", v.content->'entries' AS entries
      FROM "ReportVersion" v
      JOIN "Task" t ON t.id = v."taskId"
      WHERE t."profileId" = ${scope.profileId}
        AND v.status IN ('SUCCESS', 'PARTIAL')
        AND v."generatedAt" <= ${now}
        AND (
          t.type IN ('PROFILE_REPORT', 'SCHEDULED_REPORT')
          OR (t.type IN ('CUSTOM_QUERY', 'USER_REPORT') AND t."initiatedById" = ${scope.initiatedById}::uuid)
        )
        AND jsonb_typeof(v.content->'entries') = 'array'
        ${
          cursor
            ? Prisma.sql`AND (v."generatedAt", v.id) < (${cursor.generatedAt}, ${cursor.id}::uuid)`
            : Prisma.empty
        }
      ORDER BY v."generatedAt" DESC, v.id DESC
      LIMIT 8
    `;
    for (const version of versions) {
      if (!Array.isArray(version.entries)) continue;
      for (const raw of version.entries) {
        const { data } = archivedArticle.safeParse(raw);
        if (!data) continue;
        const published = data.publishedAt ? new Date(data.publishedAt) : null;
        const publishedAt =
          published && Number.isFinite(published.getTime()) ? published : null;
        const detected = data.detectedAt ? new Date(data.detectedAt) : null;
        const detectedAt =
          detected && Number.isFinite(+detected) ? detected : null;
        const date = publishedAt ?? detectedAt ?? version.generatedAt;
        if (
          (dates.gte && date < dates.gte) ||
          (dates.lt && date >= dates.lt) ||
          date > dates.lte
        )
          continue;
        const direct = data.url ? publicLink(data.url) : null;
        const redirect =
          data.redirectUrl &&
          gotoLink(data.redirectUrl, "https://www.google.com");
        const target = direct ?? redirect;
        if (!target) continue;
        const searchable = articleSearchText(
          {
            title: data.title,
            description: data.snippet,
            url: target.href,
            publisherDomain: data.publisherDomain,
          },
          config,
        );
        const matches: number[] = [];
        for (const [index, query] of queries.entries())
          if (query(searchable) > 0) matches.push(index);
        if (!matches.length) continue;

        const previous = items.get(target.href);
        if (previous) {
          previous.queryIndexes = [
            ...new Set([...previous.queryIndexes, ...matches]),
          ];
          previous.publishedAt ??= publishedAt?.toISOString();
          previous.detectedAt ??= detectedAt?.toISOString();
          previous.media ??= data.media;
          previous.publisherDomain ??= data.publisherDomain;
          if (!previous.snippet) previous.snippet = data.snippet;
          continue;
        }
        items.set(target.href, {
          title: data.title,
          snippet: data.snippet,
          display: direct?.hostname ?? data.display,
          ...(data.publisherDomain && {
            publisherDomain: data.publisherDomain,
          }),
          url: direct?.href ?? null,
          ...(!direct && redirect && { redirectUrl: redirect.href }),
          visitAlias: data.visitAlias,
          media: data.media,
          publishedAt: publishedAt?.toISOString(),
          detectedAt: detectedAt?.toISOString(),
          queryIndexes: matches,
        });
      }
    }
    const last = versions.at(-1);
    if (!last || versions.length < 8) return [...items.values()];
    cursor = { id: last.id, generatedAt: last.generatedAt };
  }
}

export async function compileInternalReport(
  db: PrismaClient,
  scope: { profileId: string; initiatedById: string; profileConfig: unknown },
  config: CollectionRequest,
  now: Date,
  secret: string,
) {
  const profile = object(scope.profileConfig);
  const settings = await db.rssSettings.findUnique({
    where: { id: rssSettingsId },
    select: { timezone: true },
  });
  const [saved, rss, routed] = await Promise.all([
    savedReportItems(
      db,
      scope,
      config,
      now,
      settings?.timezone ?? defaultRssSettings.timezone,
    ),
    collectRssReportItems(db, config, now, true),
    collectRoutedArticles(db, config, now),
  ]);
  const compiled = compileReport(
    typeof profile.name === "string" ? profile.name : scope.profileId,
    {
      ...config,
      importantKeywords: rssKeywordsInput.safeParse(profile.importantKeywords)
        .data,
    },
    [],
    now,
    secret,
    rss,
    saved,
  );
  const content = appendRoutedArticles(compiled.content, routed, secret);
  return { content, summary: content.summary };
}
