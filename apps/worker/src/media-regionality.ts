import { randomUUID } from "node:crypto";
import {
  Prisma,
  type MediaProvider,
  type MediaSettings,
  type PrismaClient,
} from "@prisma/client";
import {
  classifyMedia,
  MediaChatError,
} from "../../../packages/core/src/media-chat";
import { updateReportGoto } from "../../../packages/core/src/goto-queue";
import { object } from "../../../packages/core/src/collection/results";
import {
  countryFromMediaDomain,
  mediaAddress,
  mediaSettingsId,
  mediaWriteLock,
  nextMediaConnection,
  openMediaSecret,
  type MediaResult,
} from "../../../packages/core/src/media-regionality";

const delay = (ms: number) => new Date(Date.now() + ms);
const holdMs = 120_000;

type Candidate = {
  domain: string;
  urls: string[];
};

async function reserveProvider(
  db: PrismaClient,
  settings: MediaSettings,
  id: string,
) {
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "MediaProvider" WHERE id = ${id}::uuid AND enabled
        AND "nextAt" <= now() FOR UPDATE SKIP LOCKED
    `;
    if (!locked) return;
    const provider = await tx.mediaProvider.findUniqueOrThrow({
      where: { id },
    });
    const { newSession, port, attempts } = nextMediaConnection(
      provider,
      settings,
    );
    return tx.mediaProvider.update({
      where: { id },
      data: {
        lease: randomUUID(),
        nextAt: delay(holdMs),
        attempts,
        session: newSession
          ? "session-" + Date.now() + "-" + randomUUID()
          : provider.session,
        proxyPort: port,
        proxyRevision: settings.proxyRevision,
        advancePort: false,
      },
    });
  });
}

async function submit(
  db: PrismaClient,
  databaseUrl: string,
  settings: MediaSettings,
  providerId: string,
  candidates: Candidate[],
) {
  const provider = await reserveProvider(db, settings, providerId);
  if (!provider) throw new MediaChatError("PROVIDER_BUSY", 5000);
  let error: MediaChatError | undefined;
  try {
    const viaProxy = provider.viaProxy || provider.kind === "chatinfinity";
    if (
      viaProxy &&
      (!settings.proxyHost ||
        !settings.proxyUser ||
        !settings.proxySecret ||
        !provider.proxyPort)
    )
      throw new MediaChatError("PROXY_REQUIRED", 60_000);
    const proxy =
      viaProxy && settings.proxySecret && provider.proxyPort
        ? {
            host: settings.proxyHost,
            port: provider.proxyPort,
            username: settings.proxyUser,
            password: await openMediaSecret(databaseUrl, settings.proxySecret),
          }
        : undefined;
    const apiKey = await openMediaSecret(databaseUrl, provider.secret);
    const requestId = randomUUID();
    return await classifyMedia(
      { ...provider, apiKey, proxy },
      requestId,
      candidates.map((item, index) => ({
        id: String(index + 1),
        domain: item.domain,
      })),
    );
  } catch (failure) {
    error =
      failure instanceof MediaChatError
        ? failure
        : new MediaChatError("CREDENTIALS_OR_PROVIDER");
    throw error;
  } finally {
    await db.mediaProvider.updateMany({
      where: { id: provider.id, lease: provider.lease },
      data: {
        lease: null,
        nextAt: delay(error?.waitMs ?? 1000),
        lastError: error?.code ?? null,
        advancePort: error?.failedProxy ?? false,
      },
    });
  }
}

async function cacheBatch(
  db: PrismaClient,
  databaseUrl: string,
  settings: MediaSettings,
  provider: MediaProvider,
) {
  const rows = await db.mediaDomain.findMany({
    where: { dueAt: { lte: new Date() } },
    orderBy: { dueAt: "asc" },
    take: settings.batchSize,
  });
  const lease = randomUUID();
  const claimed: typeof rows = [];
  for (const row of rows) {
    if (
      (
        await db.mediaDomain.updateMany({
          where: {
            domain: row.domain,
            dueAt: { lte: new Date() },
            revision: row.revision,
          },
          data: { lease, dueAt: delay(holdMs) },
        })
      ).count
    )
      claimed.push(row);
  }
  if (!claimed.length) return false;

  try {
    const results = await submit(
      db,
      databaseUrl,
      settings,
      provider.id,
      claimed.map(({ domain }) => ({ domain, urls: [] })),
    );
    await db.$transaction(async (tx) => {
      await mediaWriteLock(tx);
      let reevaluate = false;
      for (const [index, row] of claimed.entries()) {
        const value = results[index];
        const where = { domain: row.domain, lease, revision: row.revision };
        if (value.kind === "social") {
          if ((await tx.mediaDomain.deleteMany({ where })).count)
            reevaluate = true;
        } else {
          await tx.mediaDomain.updateMany({
            where,
            data: { ...value, dueAt: null, lease: null, lastError: null },
          });
        }
      }
      if (reevaluate)
        await tx.reportVersion.updateMany({
          where: { mediaEnabled: true, mediaDueAt: null },
          data: { mediaDueAt: new Date() },
        });
      await tx.mediaSettings.update({
        where: { id: mediaSettingsId },
        data: { cacheRevision: { increment: 1 } },
      });
    });
  } catch (failure) {
    const error =
      failure instanceof MediaChatError
        ? failure
        : new MediaChatError("STORAGE");
    await db.mediaDomain.updateMany({
      where: { lease },
      data: {
        lease: null,
        dueAt: delay(Math.min(error.waitMs, 60_000)),
        lastError: error.code,
      },
    });
  }
  return true;
}

async function reportBatch(
  db: PrismaClient,
  databaseUrl: string,
  settings: MediaSettings,
  provider?: MediaProvider,
) {
  const lease = randomUUID();
  const next = await db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "ReportVersion" WHERE "mediaEnabled" AND "mediaDueAt" <= now()
      ORDER BY "mediaDueAt", id LIMIT 1 FOR UPDATE SKIP LOCKED
    `;
    if (!locked) return;
    return tx.reportVersion.update({
      where: { id: locked.id },
      data: { mediaLease: lease, mediaDueAt: delay(holdMs), mediaError: null },
    });
  });
  if (!next) return;
  const where = { id: next.id, mediaEnabled: true, mediaLease: lease };
  try {
    await updateReportGoto(db, next, false);
    const row = await db.reportVersion.findFirst({
      where,
      select: { content: true, mediaResults: true },
    });
    if (!row) return;
    const content = object(row.content);
    const links = Array.isArray(content.entries)
      ? content.entries.map(object)
      : [];
    const hasPending = links.some(
      ({ url, redirectUrl }) => !url && redirectUrl,
    );
    const previous = object(row.mediaResults) as Record<string, MediaResult>;
    const candidates = new Map<string, Candidate>();
    for (const link of links) {
      const address = mediaAddress(link.url);
      if (!address || address.social || Object.hasOwn(previous, address.url))
        continue;
      const key = address.domain;
      const candidate = candidates.get(key);
      if (candidate) {
        if (!candidate.urls.includes(address.url))
          candidate.urls.push(address.url);
      } else {
        candidates.set(key, {
          domain: address.domain,
          urls: [address.url],
        });
      }
    }
    const cached = new Map<string, true>();
    const domains = [...candidates.values()].map(({ domain }) => domain);
    for (let start = 0; start < domains.length; start += 1000) {
      const known = await db.mediaDomain.findMany({
        where: { domain: { in: domains.slice(start, start + 1000) } },
        select: { domain: true },
      });
      for (const { domain } of known) cached.set(domain, true);
    }
    const cold: Candidate[] = [];
    const regional: { domain: string; country: string; kind: "media" }[] = [];
    for (const candidate of candidates.values()) {
      if (cached.has(candidate.domain)) continue;
      const country = countryFromMediaDomain(candidate.domain);
      if (country)
        regional.push({ domain: candidate.domain, country, kind: "media" });
      else cold.push(candidate);
    }
    if (regional.length) {
      await db.$transaction(async (tx) => {
        await mediaWriteLock(tx);
        for (let start = 0; start < regional.length; start += 1000) {
          await tx.mediaDomain.createMany({
            data: regional.slice(start, start + 1000),
            skipDuplicates: true,
          });
        }
        await tx.mediaSettings.update({
          where: { id: mediaSettingsId },
          data: { cacheRevision: { increment: 1 } },
        });
      });
    }
    const readyLinks = cold.reduce(
      (count, item) => count + item.urls.length,
      0,
    );
    if (
      !provider ||
      !cold.length ||
      (hasPending && readyLinks < settings.batchSize)
    ) {
      await db.reportVersion.updateMany({
        where,
        data: {
          mediaLease: null,
          mediaDueAt: hasPending || cold.length ? delay(30_000) : null,
        },
      });
      return;
    }
    const available = cold.slice(0, settings.batchSize);
    const claimed = await db.$transaction(async (tx) => {
      await mediaWriteLock(tx);
      return tx.$queryRaw<{ domain: string }[]>`
        INSERT INTO "MediaDomainClaim" (domain, lease, "expiresAt")
        SELECT candidate.domain, ${lease}::uuid, ${delay(holdMs)}
        FROM unnest(ARRAY[${Prisma.join(available.map(({ domain }) => domain))}]::text[]) candidate(domain)
        WHERE NOT EXISTS (SELECT 1 FROM "MediaDomain" WHERE domain = candidate.domain)
        ON CONFLICT (domain) DO UPDATE SET lease = excluded.lease, "expiresAt" = excluded."expiresAt"
        WHERE "MediaDomainClaim"."expiresAt" <= now()
        RETURNING domain
      `;
    });
    const domainsTaken = new Set(claimed.map(({ domain }) => domain));
    const batch = available.filter(({ domain }) => domainsTaken.has(domain));
    if (!batch.length) {
      await db.reportVersion.updateMany({
        where,
        data: { mediaLease: null, mediaDueAt: delay(5000) },
      });
      return;
    }
    const results = await submit(db, databaseUrl, settings, provider.id, batch);
    await db.$transaction(async (tx) => {
      await mediaWriteLock(tx);
      const local = { ...previous };
      const shared = [];
      for (const [index, item] of batch.entries()) {
        const value = results[index];
        if (value.kind === "social") {
          for (const url of item.urls)
            local[url] = { country: null, kind: "social" };
        } else shared.push({ domain: item.domain, ...value });
      }
      const updated = await tx.reportVersion.updateMany({
        where,
        data: {
          mediaLease: null,
          mediaResults: local as Prisma.InputJsonValue,
          mediaDueAt:
            cold.length > batch.length
              ? new Date()
              : hasPending
                ? delay(30_000)
                : null,
          mediaRevision: { increment: 1 },
          mediaError: null,
        },
      });
      if (updated.count && shared.length) {
        await tx.mediaDomain.createMany({ data: shared, skipDuplicates: true });
        await tx.mediaSettings.update({
          where: { id: mediaSettingsId },
          data: { cacheRevision: { increment: 1 } },
        });
      }
    });
  } catch (failure) {
    const error =
      failure instanceof MediaChatError
        ? failure
        : new MediaChatError("STORAGE");
    await db.reportVersion.updateMany({
      where,
      data: {
        mediaLease: null,
        mediaError: error.code,
        mediaDueAt: delay(Math.min(error.waitMs, 60_000)),
      },
    });
  } finally {
    await db.mediaDomainClaim
      .deleteMany({ where: { lease } })
      .catch(() => undefined);
  }
}

export function startMediaRegionality(db: PrismaClient, databaseUrl: string) {
  let active: Promise<void> | undefined;
  let stopped = false;
  async function process() {
    const settings = await db.mediaSettings.findUnique({
      where: { id: mediaSettingsId },
    });
    if (stopped || !settings?.enabled) return;
    const providers = await db.mediaProvider.findMany({
      where: { enabled: true, nextAt: { lte: new Date() } },
      orderBy: [{ priority: "asc" }, { id: "asc" }],
      take: settings.strategy === "parallel" ? 5 : 1,
    });
    if (!providers.length) {
      await reportBatch(db, databaseUrl, settings);
      return;
    }
    for (const outcome of await Promise.allSettled(
      providers.map(async (provider) => {
        if (!(await cacheBatch(db, databaseUrl, settings, provider)))
          await reportBatch(db, databaseUrl, settings, provider);
      }),
    )) {
      if (outcome.status === "rejected")
        console.error("Media regionality worker failed.");
    }
  }
  function tick() {
    active ??= process()
      .catch(() => console.error("Media regionality scheduling failed."))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(tick, 5000);
  tick();
  return () => {
    stopped = true;
    clearInterval(timer);
    return active;
  };
}
