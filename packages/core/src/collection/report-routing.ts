import { Prisma, type PrismaClient, type TaskType } from "@prisma/client";
import { mediaAddress } from "../media-regionality";
import { gdeltCountry } from "../rss/countries";
import { rssSettings } from "../rss/refresh";
import { rssRetentionStart, rssSearchWindow } from "../rss/settings";
import {
  personalReportTypes,
  reportRendererVersion,
  reportRoutingSources,
  taskLock,
} from "../tasks";
import { containsSecret, gotoKey, publicLink } from "./links";
import {
  appendRoutedArticles,
  isRenderedReport,
  renderReport,
  type Compilation,
  type RoutedReportItem,
} from "./report";
import { collectionResultSchema } from "./results";
import { routedMatcher, routingProfile } from "./routed-articles";

type Candidate = Pick<
  RoutedReportItem,
  "url" | "title" | "snippet" | "detectedAt"
>;

function candidates(
  report: Compilation,
  generatedAt: Date,
  results: { result: unknown; resultAt: Date | null }[],
  secret: string,
) {
  const found = new Map<string, Candidate>();
  function add(
    url: string | null | undefined,
    title: string,
    snippet: string,
    detectedAt = generatedAt,
  ) {
    const target = url && !containsSecret(url, secret) ? publicLink(url) : null;
    if (!target || (!title && !snippet)) return;
    const previous = found.get(target.href);
    found.set(target.href, {
      url: target.href,
      title: previous?.title || title,
      snippet:
        previous && previous.snippet.length > snippet.length
          ? previous.snippet
          : snippet,
      detectedAt:
        previous && previous.detectedAt < detectedAt
          ? previous.detectedAt
          : detectedAt,
    });
  }
  for (const entry of report.entries)
    if (
      entry.sources?.some(
        ({ source }) =>
          source === "web" ||
          source === "news" ||
          source === "ai_mode" ||
          source === "scrape",
      )
    )
      add(entry.url, entry.title, entry.snippet);
  const resolved = new Map(
    (report.debugLinks ?? []).flatMap(({ url, redirectUrl }) =>
      url && redirectUrl ? [[redirectUrl, url] as const] : [],
    ),
  );
  for (const { result, resultAt } of results) {
    const parsed = collectionResultSchema.safeParse(result);
    for (const page of parsed.data?.pages ?? [])
      for (const item of page.items)
        add(
          item.url ?? (item.redirect ? resolved.get(item.redirect) : null),
          item.title,
          item.snippet,
          resultAt ?? generatedAt,
        );
  }
  return [...found.values()];
}

function containingDomains(host: string) {
  const parts = host.split(".");
  return parts.slice(1).map((_, index) => parts.slice(index).join("."));
}

export async function routeNextReport(
  db: PrismaClient,
  secret: string,
  now = new Date(),
) {
  const due = await db.reportVersion.findFirst({
    where: { routingPending: true, generatedAt: { lte: now } },
    orderBy: [{ generatedAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  if (!due) return false;

  await db.$transaction(
    async (tx) => {
      // Use the same lock as publication and deletion while selecting the latest destination version.
      await taskLock(tx);
      const [source] = await tx.$queryRaw<
        {
          content: Prisma.JsonValue;
          generatedAt: Date;
          taskId: string;
          taskType: TaskType;
          profileId: string;
          profileConfig: Prisma.JsonValue;
        }[]
      >`
      SELECT v.content, v."generatedAt", v."taskId", t.type AS "taskType", t."profileId", r."configJson" AS "profileConfig"
      FROM "ReportVersion" v JOIN "Task" t ON t.id = v."taskId"
      JOIN "ProfileRevision" r ON r."profileId" = t."profileId" AND r.revision = t."profileRevision"
      WHERE v.id = ${due.id}::uuid AND v."routingPending"
      FOR UPDATE OF v
    `;
      if (!source) return;
      await tx.reportVersion.update({
        where: { id: due.id },
        data: { routingPending: false },
      });
      if (
        !reportRoutingSources.includes(source.taskType) ||
        !isRenderedReport(source.content)
      )
        return;
      const origin = routingProfile(source.profileConfig);
      const country = gdeltCountry(
        source.content.options.region?.trim().toUpperCase() || origin.region,
      );
      if (!country) return;
      const settings = await rssSettings(tx);
      const cutoff = rssRetentionStart(
        now,
        settings.retentionDays,
        settings.timezone,
      );
      if (source.generatedAt < cutoff) return;

      const operations = await tx.collectionOperation.findMany({
        where: { taskId: source.taskId, result: { not: Prisma.DbNull } },
        select: { result: true, resultAt: true },
      });
      const articles = candidates(
        source.content,
        source.generatedAt,
        operations,
        secret,
      ).flatMap((article) => {
        if (article.detectedAt < cutoff || article.detectedAt > now) return [];
        const address = mediaAddress(article.url);
        return address && !address.social
          ? [{ article, domains: containingDomains(address.domain) }]
          : [];
      });
      if (!articles.length) return;
      const hosts = [...new Set(articles.flatMap(({ domains }) => domains))];
      const media = new Map<
        string,
        { country: string | null; kind: string; domain: string }
      >();
      for (let start = 0; start < hosts.length; start += 1000) {
        const registered = await tx.mediaDomain.findMany({
          where: { domain: { in: hosts.slice(start, start + 1000) } },
          select: { country: true, domain: true, kind: true },
        });
        for (const row of registered) media.set(row.domain, row);
      }
      const fromPersonal = personalReportTypes.includes(source.taskType);
      const destinations = await tx.$queryRaw<
        { id: string; config: Prisma.JsonValue }[]
      >`
      SELECT p.id, r."configJson" AS config FROM "Profile" p
      JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
      WHERE p."isActive" AND p."deletedAt" IS NULL
        AND (${fromPersonal} OR p.id <> ${source.profileId})
    `;
      const byCountry = new Map<
        string,
        { id: string; match: ReturnType<typeof routedMatcher> }[]
      >();
      for (const destination of destinations) {
        const config = routingProfile(destination.config);
        const region = gdeltCountry(config.region);
        const sameProfile = destination.id === source.profileId;
        if (
          !region ||
          !config.terms.length ||
          (!sameProfile && region === country)
        )
          continue;
        const targets = byCountry.get(region) ?? [];
        targets.push({
          id: destination.id,
          match: routedMatcher(config.terms, config),
        });
        byCountry.set(region, targets);
      }

      const cache = new Map<
        string,
        Candidate & { domain: string; key: string }
      >();
      const pending = new Map<
        string,
        { key: string; item: RoutedReportItem }[]
      >();
      for (const { article, domains } of articles) {
        const registered = domains
          .map((domain) => media.get(domain))
          .find(Boolean);
        if (registered?.kind !== "media" || !registered.country) continue;
        const key = gotoKey(article.url);
        const cacheKey = registered.domain + ":" + key;
        for (const target of byCountry.get(gdeltCountry(registered.country)) ??
          []) {
          const matches = target.match(article);
          if (!matches.length) continue;
          cache.set(cacheKey, { ...article, domain: registered.domain, key });
          const items = pending.get(target.id) ?? [];
          items.push({
            key: cacheKey,
            item: { ...article, country: registered.country, matches },
          });
          pending.set(target.id, items);
        }
      }

      const values = [...cache.values()];
      const timestamps = new Map<string, Date>();
      for (let start = 0; start < values.length; start += 250) {
        const rows = values
          .slice(start, start + 250)
          .map(
            ({ domain, key, url, title, snippet, detectedAt }) =>
              Prisma.sql`(${domain}, ${key}, ${url}, ${title}, ${snippet}, ${detectedAt})`,
          );
        const saved = await tx.$queryRaw<
          { domain: string; key: string; detectedAt: Date }[]
        >`
        INSERT INTO "RoutedArticle" (domain, key, url, title, snippet, "detectedAt")
        VALUES ${Prisma.join(rows)}
        ON CONFLICT (domain, key) DO UPDATE SET
          "detectedAt" = least("RoutedArticle"."detectedAt", EXCLUDED."detectedAt"),
          title = CASE WHEN "RoutedArticle".title = '' THEN EXCLUDED.title ELSE "RoutedArticle".title END,
          snippet = CASE WHEN length(EXCLUDED.snippet) > length("RoutedArticle".snippet)
            THEN EXCLUDED.snippet ELSE "RoutedArticle".snippet END
        RETURNING domain, key, "detectedAt"
      `;
        for (const row of saved)
          timestamps.set(row.domain + ":" + row.key, row.detectedAt);
      }

      for (const [profileId, items] of pending) {
        const [version] = await tx.$queryRaw<
          {
            id: string;
            content: Prisma.JsonValue;
            generatedAt: Date;
            rendererVersion: string | null;
          }[]
        >`
        SELECT v.id, v.content, v."generatedAt", v."rendererVersion"
        FROM "ReportVersion" v JOIN "Report" r ON r.id = v."reportId"
        WHERE r.key = ${"profile:" + profileId} AND v.status IN ('SUCCESS', 'PARTIAL')
        ORDER BY v.version DESC LIMIT 1 FOR UPDATE OF v
      `;
        if (!version || !isRenderedReport(version.content)) continue;
        const { period, dateRange } = version.content;
        const previousWindow = rssSearchWindow(
          period,
          dateRange,
          version.generatedAt,
          settings.timezone,
        );
        const currentWindow = rssSearchWindow(
          period,
          dateRange,
          now,
          settings.timezone,
        );
        const eligible = items.flatMap(({ key, item }) => {
          const detectedAt = timestamps.get(key) ?? item.detectedAt;
          const window =
            detectedAt > version.generatedAt ? currentWindow : previousWindow;
          return detectedAt <= window.lte &&
            (!window.gte || detectedAt >= window.gte) &&
            (!window.lt || detectedAt < window.lt)
            ? [{ ...item, detectedAt }]
            : [];
        });
        const content = appendRoutedArticles(version.content, eligible, secret);
        if (content === version.content) continue;
        await tx.reportVersion.update({
          where: { id: version.id },
          data: {
            content: content as Prisma.InputJsonObject,
            summary: content.summary,
            gotoRevision: { increment: 1 },
            ...(version.rendererVersion && {
              html: renderReport(content),
              rendererVersion: reportRendererVersion,
            }),
          },
        });
      }
    },
    { timeout: 45_000 },
  );
  return true;
}
