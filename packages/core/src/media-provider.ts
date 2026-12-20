import { randomUUID } from "node:crypto";
import type { MediaSettings, Prisma, PrismaClient } from "@prisma/client";
import { classifyMedia, MediaChatError } from "./media-chat";
import { nextMediaConnection, openMediaSecret } from "./media-regionality";

const delay = (ms: number) => new Date(Date.now() + ms);
const holdMs = 120_000;

export const mediaRequestLogDays = 14;
export const mediaTestDomain = "reuters.com";
export function mediaRequestLogCutoff() {
  return new Date(Date.now() - mediaRequestLogDays * 86_400_000);
}

type ProxySettings = Pick<
  MediaSettings,
  | "proxyHost"
  | "proxyUser"
  | "proxySecret"
  | "proxyFirst"
  | "proxyLast"
  | "proxyRevision"
>;
export const emptyMediaProxy: ProxySettings = {
  proxyHost: "",
  proxyUser: "",
  proxySecret: null,
  proxyFirst: 10000,
  proxyLast: 10999,
  proxyRevision: 0,
};
type MediaRequestOrigin = "test" | "report" | "cache";

function manualProviderReadyWhere(): Prisma.MediaProviderWhereInput {
  return {
    OR: [
      { nextAt: { lte: new Date() } },
      {
        lease: null,
        OR: [{ lastError: null }, { lastError: { not: "HTTP_429" } }],
      },
    ],
  };
}

async function reserveProvider(
  db: PrismaClient,
  settings: ProxySettings,
  id: string,
  origin: MediaRequestOrigin,
  count: number,
) {
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "MediaProvider" WHERE id = ${id}::uuid
        FOR UPDATE SKIP LOCKED
    `;
    if (!locked) return;
    const provider = await tx.mediaProvider.findFirst({
      where: {
        id,
        ...(origin === "test"
          ? manualProviderReadyWhere()
          : { enabled: true, nextAt: { lte: new Date() } }),
      },
    });
    if (!provider) return;
    const { newSession, port, attempts } = nextMediaConnection(
      provider,
      settings,
    );
    const requestId = randomUUID();
    const reserved = await tx.mediaProvider.update({
      where: { id },
      data: {
        lease: requestId,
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
    await tx.mediaRequestLog.create({
      data: {
        id: requestId,
        providerId: id,
        providerName: provider.name,
        model: provider.model,
        origin,
        domainCount: count,
        proxyPort:
          provider.viaProxy || provider.kind === "chatinfinity" ? port : null,
        usingKey: provider.secret !== null,
      },
    });
    return { provider: reserved, requestId };
  });
}

export async function submitMediaRequest(
  db: PrismaClient,
  databaseUrl: string,
  settings: ProxySettings,
  providerId: string,
  origin: MediaRequestOrigin,
  domains: string[],
) {
  const reservation = await reserveProvider(
    db,
    settings,
    providerId,
    origin,
    domains.length,
  );
  if (!reservation) throw new MediaChatError("PROVIDER_BUSY", 5000);
  const { provider, requestId } = reservation;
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
    const apiKey = provider.secret
      ? await openMediaSecret(databaseUrl, provider.secret)
      : undefined;
    const items = await classifyMedia(
      { ...provider, apiKey, proxy },
      requestId,
      domains.map((domain, index) => ({ id: String(index + 1), domain })),
    );
    return { requestId, items };
  } catch (failure) {
    error =
      failure instanceof MediaChatError
        ? failure
        : new MediaChatError("CREDENTIALS_OR_PROVIDER");
    throw error;
  } finally {
    await db.$transaction([
      db.mediaProvider.updateMany({
        where: { id: provider.id, lease: requestId },
        data: {
          lease: null,
          nextAt: delay(
            error && (origin !== "test" || error.code === "HTTP_429")
              ? error.waitMs
              : 0,
          ),
          lastError: error?.code ?? null,
          advancePort: error?.failedProxy ?? false,
        },
      }),
      db.mediaRequestLog.update({
        where: { id: requestId },
        data: { finishedAt: new Date(), error: error?.code ?? null },
      }),
    ]);
  }
}
