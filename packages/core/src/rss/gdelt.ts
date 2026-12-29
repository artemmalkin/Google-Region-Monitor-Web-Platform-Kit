import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { Prisma, type PrismaClient } from "@prisma/client";
import { load } from "cheerio";
import { gotoKey } from "../collection/links";
import {
  countryFromMediaDomain,
  mediaSettingsId,
  mediaWriteLock,
} from "../media-regionality";
import { gdeltCountry, rssCountries } from "./countries";
import {
  gdeltFile,
  gdeltLines,
  gdeltMinuteMs,
  gdeltProfileQueries,
  GdeltError,
  scanWebNgrams,
  type GdeltHit,
} from "./gdelt-stream";
import { fetchFeed, type FeedRequest } from "./network";
import { rssSettings } from "./refresh";
import { rssRetentionStart } from "./settings";

export const gdeltMonitorId = "web-ngrams";
const lag = 10 * gdeltMinuteMs;
const initialLookback = 25 * gdeltMinuteMs;
const timeoutMs = 4 * gdeltMinuteMs;
type Download = (url: string, signal: AbortSignal) => Promise<Response>;

const download: Download = (url, signal) =>
  fetch(url, { signal, redirect: "error", credentials: "omit" });

async function enrich(
  item: GdeltHit,
  request: FeedRequest,
  signal: AbortSignal,
) {
  try {
    const response = await request(item.url, signal);
    if (response.status !== 200 || signal.aborted) return item;
    const $ = load(response.body);
    const title =
      $('meta[property="og:title"]').attr("content") ||
      $("title").first().text();
    const description = $(
      'meta[property="og:description"], meta[name="description"]',
    )
      .first()
      .attr("content");
    return {
      ...item,
      title:
        title
          .replace(/[\p{Cc}\s]+/gu, " ")
          .trim()
          .slice(0, 500) || item.title,
      description:
        description
          ?.replace(/[\p{Cc}\s]+/gu, " ")
          .trim()
          .slice(0, 2500) || item.description,
    };
  } catch {
    return item;
  }
}

async function storeHits(
  db: PrismaClient,
  lease: string,
  hits: GdeltHit[],
  countries: Set<string>,
) {
  return db.$transaction(async (tx) => {
    await mediaWriteLock(tx);
    const [active] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "GdeltMonitor"
      WHERE id = ${gdeltMonitorId} AND lease = ${lease}::uuid FOR UPDATE
    `;
    if (!active || !(await rssSettings(tx)).gdeltEnabled)
      throw new GdeltError("PAUSED");
    const additions = hits.filter(({ discovered }) => discovered);
    const domains = additions.length
      ? (
          await tx.mediaDomain.createMany({
            data: additions.map(({ domain, country }) => ({
              domain,
              country,
              kind: "media",
            })),
            skipDuplicates: true,
          })
        ).count
      : 0;
    if (domains)
      await tx.mediaSettings.upsert({
        where: { id: mediaSettingsId },
        create: { id: mediaSettingsId, cacheRevision: 1 },
        update: { cacheRevision: { increment: 1 } },
      });
    const eligible = new Set(
      (
        await tx.mediaDomain.findMany({
          where: {
            domain: { in: hits.map(({ domain }) => domain) },
            kind: "media",
          },
          select: { domain: true, country: true },
        })
      )
        .filter(({ country }) => countries.has(gdeltCountry(country ?? "")))
        .map(({ domain }) => domain),
    );
    const unique = new Map<string, Prisma.Sql>();
    for (const {
      domain,
      url,
      title,
      description,
      context,
      detectedAt,
    } of hits) {
      if (!eligible.has(domain)) continue;
      const key = gotoKey(url);
      unique.set(
        domain + ":" + key,
        Prisma.sql`(${domain}, ${key}, ${url}, ${title}, ${description}, ${context}, ${detectedAt})`,
      );
    }
    const rows = [...unique.values()];
    if (rows.length)
      await tx.$executeRaw`
      INSERT INTO "GdeltArticle" (domain, key, url, title, description, context, "detectedAt")
      VALUES ${Prisma.join(rows)}
      ON CONFLICT (domain, key) DO UPDATE SET
        context = CASE WHEN position(EXCLUDED.context in "GdeltArticle".context) > 0 THEN "GdeltArticle".context
          ELSE left("GdeltArticle".context || ' zzgrmfragmentzz ' || EXCLUDED.context, 96000) END,
        "detectedAt" = least("GdeltArticle"."detectedAt", EXCLUDED."detectedAt")
    `;
    return { domains, articles: rows.length };
  });
}

export async function refreshGdelt(
  db: PrismaClient,
  signal: AbortSignal,
  request: Download = download,
  pageRequest: FeedRequest = fetchFeed,
  now = new Date(),
) {
  const settings = await rssSettings(db);
  const cutoff = rssRetentionStart(
    now,
    settings.retentionDays,
    settings.timezone,
  );
  if (!settings.gdeltEnabled || signal.aborted) return;
  const countries = new Set(
    (await rssCountries(db))
      .filter(({ active, enabled }) => active && enabled)
      .map(({ country }) => gdeltCountry(country)),
  );
  if (!countries.size) return;
  const latest = new Date(
    Math.floor((+now - lag) / gdeltMinuteMs) * gdeltMinuteMs,
  );
  const earliest = new Date(
    Math.floor((+now - initialLookback) / gdeltMinuteMs) * gdeltMinuteMs,
  );
  const lease = randomUUID();
  await db.gdeltMonitor.upsert({
    where: { id: gdeltMonitorId },
    create: { id: gdeltMonitorId, nextMinute: earliest },
    update: {},
  });
  const [job] = await db.$queryRaw<{ minute: Date }[]>`
    UPDATE "GdeltMonitor" SET lease = ${lease}::uuid, "startedAt" = ${now},
      "nextAt" = ${new Date(+now + timeoutMs + gdeltMinuteMs)},
      "nextMinute" = greatest("nextMinute", ${cutoff})
    WHERE id = ${gdeltMonitorId} AND "nextMinute" <= ${latest} AND "nextAt" <= ${now}
    RETURNING "nextMinute" AS minute
  `;
  if (!job) return;
  const where = { id: gdeltMonitorId, lease };
  const cancellation = new AbortController();
  const deadline = AbortSignal.any([
    signal,
    cancellation.signal,
    AbortSignal.timeout(timeoutMs),
  ]);
  let lastMatches = 0;
  let lastDomains = 0;
  try {
    const response = await request(gdeltFile(job.minute), deadline);
    if (response.status === 404) {
      // GDELT publishes in bursts. Many minute timestamps have no file.
      await response.body?.cancel();
      await db.gdeltMonitor.updateMany({
        where,
        data: {
          lease: null,
          nextAt: now,
          nextMinute: new Date(+job.minute + gdeltMinuteMs),
          lastError: null,
          missingFiles: { increment: 1 },
        },
      });
      return;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new GdeltError("HTTP_" + response.status);
    }
    const [profiles, sources] = await Promise.all([
      db.$queryRaw<{ config: Prisma.JsonValue }[]>`
        SELECT r."configJson" AS config FROM "Profile" p
        JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
        WHERE p."deletedAt" IS NULL
      `,
      db.mediaDomain.findMany({
        select: { domain: true, kind: true, country: true },
      }),
    ]);
    const known = new Map(sources.map((source) => [source.domain, source]));
    const hits: GdeltHit[] = [];
    let metadataLimit = 36;
    const body = Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream<Uint8Array>,
    );
    async function flush() {
      if (!hits.length) return;
      deadline.throwIfAborted();
      for (
        let start = 0;
        start < hits.length && metadataLimit > 0;
        start += 4
      ) {
        const batch = hits.slice(start, start + Math.min(metadataLimit, 4));
        metadataLimit -= batch.length;
        hits.splice(
          start,
          batch.length,
          ...(await Promise.all(
            batch.map((article) => enrich(article, pageRequest, deadline)),
          )),
        );
      }
      const result = await storeHits(db, lease, hits, countries);
      lastDomains += result.domains;
      lastMatches += result.articles;
      hits.length = 0;
    }
    const mapped = new Map<
      string,
      { domain: string; country: string; discovered: boolean } | null
    >();
    function destination(host: string) {
      const previous = mapped.get(host);
      if (previous !== undefined) return previous ?? undefined;
      let domain = host;
      let source = known.get(domain);
      while (!source && domain.split(".").length > 2) {
        domain = domain.slice(domain.indexOf(".") + 1);
        source = known.get(domain);
      }
      const country = gdeltCountry(
        source ? (source.country ?? "") : (countryFromMediaDomain(host) ?? ""),
      );
      const target =
        country &&
        countries.has(country) &&
        (!source || source.kind === "media")
          ? { domain: source?.domain ?? host, country, discovered: !source }
          : null;
      mapped.set(host, target);
      return target ?? undefined;
    }
    await scanWebNgrams(
      gdeltLines(body, deadline),
      job.minute,
      destination,
      gdeltProfileQueries(profiles.map(({ config }) => config)),
      async (item) => {
        hits.push(item);
        if (hits.length >= 24) await flush();
      },
    );
    await flush();
    await db.gdeltMonitor.updateMany({
      where,
      data: {
        lease: null,
        nextAt: now,
        nextMinute: new Date(+job.minute + gdeltMinuteMs),
        processedAt: new Date(),
        lastError: null,
        files: { increment: 1 },
        lastMatches,
        lastDomains,
      },
    });
  } catch (failure) {
    await db.gdeltMonitor.updateMany({
      where,
      data: {
        lease: null,
        nextAt: new Date(+now + gdeltMinuteMs),
        lastError:
          failure instanceof GdeltError ? failure.message : "READ_FAILED",
      },
    });
  } finally {
    cancellation.abort();
  }
}
