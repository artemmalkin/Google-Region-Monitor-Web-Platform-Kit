import { Prisma, type PrismaClient, type TaskType } from "@prisma/client";
import { setImmediate as yieldToWorker } from "node:timers/promises";
import { profileLock } from "../access";
import { mediaAddress } from "../media-regionality";
import { gdeltCountry } from "../rss/countries";
import { rssSettings } from "../rss/refresh";
import { routedReportWindow, rssRetentionStart } from "../rss/settings";
import {
  globalReportTypes,
  personalReportTypes,
  reportRendererVersion,
  reportRoutingSources,
  taskLock,
} from "../tasks";
import { containsSecret, gotoKey, publicLink } from "./links";
import {
  appendRoutedArticles,
  isRenderedReport,
  type Compilation,
  type RoutedReportItem,
} from "./report";
import {
  augmentationData,
  commitAugmentation,
  latestGlobalReport,
  readGlobalReport,
} from "./report-augmentation";
import { collectionRequest } from "./plan";
import { collectionResultSchema } from "./results";
import {
  collectRoutedArticles,
  routedMatcher,
  routingProfile,
} from "./routed-articles";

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
  const [source] = await db.$queryRaw<
    {
      id: string;
      gotoRevision: number;
      content: Prisma.JsonValue;
      generatedAt: Date;
      taskId: string;
      taskType: TaskType;
      profileId: string;
      profileConfig: Prisma.JsonValue;
      requestConfig: Prisma.JsonValue;
      rendererVersion: string | null;
      routingPending: boolean;
      routedCachePending: boolean;
    }[]
  >`
    SELECT v.id, v."gotoRevision", v.content, v."generatedAt", v."taskId",
      v."rendererVersion", v."routingPending", v."routedCachePending",
      t.type AS "taskType", t."profileId", t."requestConfig", r."configJson" AS "profileConfig"
    FROM "ReportVersion" v JOIN "Task" t ON t.id = v."taskId"
    JOIN "ProfileRevision" r ON r."profileId" = t."profileId" AND r.revision = t."profileRevision"
    WHERE (v."routingPending" OR v."routedCachePending") AND v."generatedAt" <= ${now}
    ORDER BY v."generatedAt", v.id LIMIT 1
  `;
  if (!source) return false;
  const snapshot = {
    id: source.id,
    gotoRevision: source.gotoRevision,
    routingPending: source.routingPending,
    routedCachePending: source.routedCachePending,
  };
  const clear = { routingPending: false, routedCachePending: false };
  const clearPending = async () => {
    // A report may finish reading the cache just before an article is routed to it.
    // Reconcile once after publication to cover that gap on the latest version.
    if (
      source.routedCachePending &&
      globalReportTypes.includes(source.taskType) &&
      isRenderedReport(source.content) &&
      (await latestGlobalReport(db, source.profileId))?.id === source.id
    ) {
      const report = source.content;
      const request = collectionRequest.safeParse(source.requestConfig);
      const profile = await db.profile.findUnique({
        where: { id: source.profileId },
        select: { isActive: true, deletedAt: true, currentRevision: true },
      });
      if (request.success && profile?.isActive && !profile.deletedAt) {
        const revision = await db.profileRevision.findUnique({
          where: {
            profileId_revision: {
              profileId: source.profileId,
              revision: profile.currentRevision,
            },
          },
          select: { configJson: true },
        });
        const items = await collectRoutedArticles(
          db,
          {
            ...request.data,
            period: report.period,
            dateRange: report.dateRange,
            region: report.options.region ?? request.data.region,
          },
          source.generatedAt,
          revision?.configJson ?? source.profileConfig,
        );
        const merged = appendRoutedArticles(report, items, secret);
        if (merged !== report) {
          const data = { ...augmentationData(source, merged), ...clear };
          return db.$transaction(async (tx) => {
            await profileLock(tx);
            await taskLock(tx);
            const current = await tx.profile.findUnique({
              where: { id: source.profileId },
              select: {
                isActive: true,
                deletedAt: true,
                currentRevision: true,
              },
            });
            if (
              !current?.isActive ||
              current.deletedAt ||
              current.currentRevision !== profile.currentRevision
            )
              return false;
            return commitAugmentation(tx, source.profileId, source, data);
          });
        }
      }
    }
    const result = await db.reportVersion.updateMany({
      where: snapshot,
      data: clear,
    });
    return result.count === 1;
  };
  if (
    !source.routingPending ||
    !reportRoutingSources.includes(source.taskType) ||
    !isRenderedReport(source.content)
  )
    return clearPending();

  // Matching and rendering can run for much longer than queue transactions.
  const origin = routingProfile(source.profileConfig);
  const country = gdeltCountry(
    source.content.options.region?.trim().toUpperCase() || origin.region,
  );
  if (!country) return clearPending();
  const settings = await rssSettings(db);
  const cutoff = rssRetentionStart(
    now,
    settings.retentionDays,
    settings.timezone,
  );
  if (source.generatedAt < cutoff) return clearPending();

  const operations = await db.collectionOperation.findMany({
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
  if (!articles.length) return clearPending();
  const hosts = [...new Set(articles.flatMap(({ domains }) => domains))];
  const media = new Map<
    string,
    { country: string | null; kind: string; domain: string }
  >();
  for (let start = 0; start < hosts.length; start += 1000) {
    const registered = await db.mediaDomain.findMany({
      where: { domain: { in: hosts.slice(start, start + 1000) } },
      select: { country: true, domain: true, kind: true },
    });
    for (const row of registered) media.set(row.domain, row);
  }
  const fromPersonal = personalReportTypes.includes(source.taskType);
  const destinations = await db.$queryRaw<
    { id: string; revision: number; config: Prisma.JsonValue }[]
  >`
  SELECT p.id, r.revision, r."configJson" AS config FROM "Profile" p
  JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
  WHERE p."isActive" AND p."deletedAt" IS NULL
    AND (${fromPersonal} OR p.id <> ${source.profileId})
`;
  const revisions = new Map(
    destinations.map(({ id, revision }) => [id, revision]),
  );
  const byCountry = new Map<
    string,
    { id: string; match: ReturnType<typeof routedMatcher> }[]
  >();
  for (const destination of destinations) {
    const config = routingProfile(destination.config);
    const region = gdeltCountry(config.region);
    const sameProfile = destination.id === source.profileId;
    if (!region || !config.terms.length || (!sameProfile && region === country))
      continue;
    const targets = byCountry.get(region) ?? [];
    targets.push({
      id: destination.id,
      match: routedMatcher(config.terms, config),
    });
    byCountry.set(region, targets);
  }

  const cache = new Map<string, Candidate & { domain: string; key: string }>();
  const pending = new Map<string, { key: string; item: RoutedReportItem }[]>();
  for (const [index, { article, domains }] of articles.entries()) {
    if (index > 0 && index % 64 === 0) await yieldToWorker();
    const registered = domains.map((domain) => media.get(domain)).find(Boolean);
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

  const timestamps = await db.$transaction(
    async (tx) => {
      const [current] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "ReportVersion" WHERE id = ${source.id}::uuid
        AND "routingPending" AND "gotoRevision" = ${source.gotoRevision} FOR UPDATE
    `;
      if (!current) return null;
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

      return timestamps;
    },
    { timeout: 45_000 },
  );
  if (!timestamps) return false;

  for (const [profileId, items] of pending) {
    const version = await readGlobalReport(db, profileId);
    if (!version || !isRenderedReport(version.content)) continue;
    const { period, dateRange } = version.content;
    const window = routedReportWindow(
      period,
      dateRange,
      version.generatedAt,
      now,
      settings.timezone,
    );
    const eligible = items.flatMap(({ key, item }) => {
      const detectedAt = timestamps.get(key) ?? item.detectedAt;
      return detectedAt <= window.lte &&
        (!window.gte || detectedAt >= window.gte) &&
        (!window.lt || detectedAt < window.lt)
        ? [{ ...item, detectedAt }]
        : [];
    });
    const content = appendRoutedArticles(version.content, eligible, secret);
    if (content === version.content) continue;
    const data = {
      ...augmentationData(version, content),
      ...(version.rendererVersion && {
        rendererVersion: reportRendererVersion,
      }),
    };
    const saved = await db.$transaction(
      async (tx) => {
        await profileLock(tx);
        await taskLock(tx);
        if (
          !(await tx.reportVersion.findFirst({
            where: snapshot,
            select: { id: true },
          }))
        )
          return false;
        const profile = await tx.profile.findUnique({
          where: { id: profileId },
          select: { currentRevision: true, isActive: true, deletedAt: true },
        });
        if (!profile?.isActive || profile.deletedAt) return true;
        if (profile.currentRevision !== revisions.get(profileId)) return false;
        return commitAugmentation(tx, profileId, version, data);
      },
      { timeout: 15_000 },
    );
    if (!saved) return false;
  }
  return clearPending();
}
