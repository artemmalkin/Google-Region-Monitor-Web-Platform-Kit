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

import { claimGdeltFile, finishGdeltFile, gdeltMonitorId } from "./gdelt-queue";

export { gdeltMonitorId } from "./gdelt-queue";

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
  const job = await claimGdeltFile(db, now, cutoff);
  if (!job) return false;
  const { lease } = job;
  const cancellation = new AbortController();
  const timeout = AbortSignal.timeout(job.timeoutMs);
  const deadline = AbortSignal.any([signal, cancellation.signal, timeout]);
  let lastMatches = 0;
  let lastDomains = 0;
  try {
    const response = await request(gdeltFile(job.minute), deadline);
    if (response.status === 404) {
      // GDELT publishes in bursts. Many minute timestamps have no file.
      await response.body?.cancel();
      await finishGdeltFile(db, job, { kind: "missing" }, new Date());
      return true;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status === 429 || response.status === 503) {
        const retryAfter = response.headers.get("retry-after") ?? "";
        const delay = /^\d+$/.test(retryAfter)
          ? Number(retryAfter) * 1000
          : Date.parse(retryAfter) - Date.now();
        const pauseUntil = new Date(
          Date.now() +
            Math.min(
              60 * gdeltMinuteMs,
              Math.max(gdeltMinuteMs, Number.isFinite(delay) ? delay : 0),
            ),
        );
        await finishGdeltFile(
          db,
          job,
          { kind: "error", error: "HTTP_" + response.status, pauseUntil },
          new Date(),
        );
        return true;
      }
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
    let metadataLimit = job.retry ? 0 : 36;
    let metadataDeadline: AbortSignal | undefined;
    const body = Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream<Uint8Array>,
    );
    async function flush() {
      if (!hits.length) return;
      deadline.throwIfAborted();
      if (metadataLimit > 0)
        metadataDeadline ??= AbortSignal.any([
          deadline,
          AbortSignal.timeout(12_000),
        ]);
      for (
        let start = 0;
        start < hits.length &&
        metadataLimit > 0 &&
        metadataDeadline &&
        !metadataDeadline.aborted;
        start += 4
      ) {
        const metadataSignal = metadataDeadline;
        const batch = hits.slice(start, start + Math.min(metadataLimit, 4));
        metadataLimit -= batch.length;
        hits.splice(
          start,
          batch.length,
          ...(await Promise.all(
            batch.map((article) =>
              enrich(article, pageRequest, metadataSignal),
            ),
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
    await finishGdeltFile(
      db,
      job,
      { kind: "success", matches: lastMatches, domains: lastDomains },
      new Date(),
    );
  } catch (failure) {
    const error = timeout.aborted
      ? "FILE_TIMEOUT"
      : signal.aborted
        ? "WORKER_INTERRUPTED"
        : failure instanceof GdeltError
          ? failure.message
          : "READ_FAILED";
    await finishGdeltFile(db, job, { kind: "error", error }, new Date());
  } finally {
    cancellation.abort();
  }
  return true;
}
