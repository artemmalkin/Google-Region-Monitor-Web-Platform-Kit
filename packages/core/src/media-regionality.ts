import { domainToASCII } from "node:url";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { decryptTransfer, encryptTransfer } from "./transfer-file";

export const mediaSettingsId = "media-regionality";
export const infinityEndpoint = "https://api.chatinfinity.com.au/chat/reliable";
export function mediaWriteLock(tx: Prisma.TransactionClient) {
  return tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(190482, 6)`;
}
export const mediaCountry = z.string().regex(/^[A-Z]{2}$/);
export const mediaKind = z.enum(["media", "social", "other", "unknown"]);
export const mediaResult = z.strictObject({
  country: mediaCountry.nullable(),
  kind: mediaKind,
});
export type MediaResult = z.infer<typeof mediaResult>;

export function nextMediaConnection(
  current: {
    attempts: number;
    proxyPort: number | null;
    proxyRevision: number;
    advancePort: boolean;
  },
  settings: { proxyFirst: number; proxyLast: number; proxyRevision: number },
) {
  const { proxyFirst, proxyLast, proxyRevision } = settings;
  const sameProxy = current.proxyRevision === proxyRevision;
  const newSession =
    !sameProxy || current.attempts === 0 || current.attempts >= 3;
  const previous = current.proxyPort;
  let port = proxyFirst;
  if (
    sameProxy &&
    previous !== null &&
    previous >= proxyFirst &&
    previous <= proxyLast
  )
    port =
      newSession || current.advancePort
        ? previous === proxyLast
          ? proxyFirst
          : previous + 1
        : previous;
  return { newSession, port, attempts: newSession ? 1 : current.attempts + 1 };
}

const hostPattern = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
export const mediaDomain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(hostPattern)
  .refine((host) => host.includes(".") && !host.includes(".."))
  .transform((host) => host.replace(/^www\./, ""));
const port = z.int().min(1).max(65535);
export const mediaSettingsInput = z
  .strictObject({
    enabled: z.boolean(),
    automatic: z.boolean(),
    batchSize: z.int().min(1).max(20),
    strategy: z.enum(["available", "parallel"]),
    proxyHost: z
      .string()
      .trim()
      .toLowerCase()
      .refine(
        (host) => !host || (hostPattern.test(host) && !host.includes("..")),
      ),
    proxyUser: z
      .string()
      .trim()
      .max(254)
      .regex(/^[^:\r\n]*$/),
    proxyFirst: port,
    proxyLast: port,
    proxyPassword: z.string().max(2048).optional(),
  })
  .refine((value) => value.proxyFirst <= value.proxyLast, {
    path: ["proxyLast"],
  });

export const mediaProviderInput = z
  .strictObject({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(["chatinfinity", "compatible"]),
    endpoint: z.string().trim().max(2048),
    model: z.string().trim().min(1).max(160),
    enabled: z.boolean(),
    viaProxy: z.boolean(),
    priority: z.int().min(1).max(100),
    apiKey: z
      .string()
      .trim()
      .max(4096)
      .regex(/^[^\r\n]*$/)
      .nullable()
      .optional(),
  })
  .refine(
    ({ kind, endpoint }) => {
      if (kind === "chatinfinity") return true;
      try {
        const url = new URL(endpoint);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.hostname.replace(/\.$/, "") !==
            new URL(infinityEndpoint).hostname &&
          url.pathname !== "/"
        );
      } catch {
        return false;
      }
    },
    { path: ["endpoint"] },
  );

export const mediaCacheInput = z.strictObject({
  country: mediaCountry.nullable(),
  kind: z.enum(["media", "other", "unknown"]),
});

export const socialMediaDomains = [
  "facebook.com",
  "fb.com",
  "instagram.com",
  "threads.net",
  "threads.com",
  "x.com",
  "twitter.com",
  "t.co",
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "t.me",
  "telegram.org",
  "reddit.com",
  "linkedin.com",
  "vk.com",
  "vk.ru",
  "vk.me",
  "ok.ru",
  "bsky.app",
  "mastodon.social",
  "weibo.com",
  "weibo.cn",
  "pinterest.com",
  "snapchat.com",
  "discord.com",
  "discord.gg",
  "pinterest.ru",
  "pinterest.com.br",
  "pinterest.co.uk",
  "rutube.ru",
  "dzen.ru",
  "douyin.com",
  "bilibili.com",
  "kwai.com",
  "kuaishou.com",
  "xiaohongshu.com",
  "xhslink.com",
  "zhihu.com",
  "tieba.baidu.com",
  "whatsapp.com",
  "wa.me",
  "signal.org",
  "line.me",
  "wechat.com",
  "twitch.tv",
  "vimeo.com",
  "tumblr.com",
];

export const socialMediaHost = (domain: string) =>
  socialMediaDomains.some(
    (social) => domain === social || domain.endsWith("." + social),
  );

// Some ccTLDs are used globally, e.g. .ai, .co, .io and .tv. Only infer a
// country for zones where the suffix is normally a local signal.
const countryZones = new Set(
  `ad ae af ag al am ao aq ar at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo
   bq br bs bt bv bw by ca cd cf cg ch ci ck cl cm cn cr cu cv cw cx cy cz de dk dm
   do dz ec ee eg eh er es et fi fj fk fo fr ga gb gd ge gf gh gi gl gm gn gp gq
   gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in iq ir is it je jm jo jp ke
   kg kh ki km kn kp kr kw ky kz lb lc li lk lr ls lt lu lv ma mc md mf mg mh mk
   ml mm mn mo mp mq mr mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nz om
   pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sd se sg sh
   si sj sk sl sm sn so ss st sv sx sy sz tc td tf tg th tj tl tm tn tr tt tw tz
   ua ug um us uy uz va vc ve vg vi vn vu wf ye yt za zm zw`.split(/\s+/),
);
const countryAliases = new Map(
  Object.entries({
    uk: "GB",
    中国: "CN",
    中國: "CN",
    台灣: "TW",
    台湾: "TW",
    香港: "HK",
    рф: "RU",
    бел: "BY",
    укр: "UA",
    қаз: "KZ",
    срб: "RS",
    мон: "MN",
    한국: "KR",
    भारत: "IN",
    இலங்கை: "LK",
    ไทย: "TH",
    السعودية: "SA",
    امارات: "AE",
    مصر: "EG",
    الجزائر: "DZ",
    المغرب: "MA",
    تونس: "TN",
    فلسطين: "PS",
    قطر: "QA",
    عمان: "OM",
    ايران: "IR",
    ישראל: "IL",
    ελ: "GR",
  }).map(([zone, country]) => [domainToASCII(zone), country] as const),
);

export function countryFromMediaDomain(domain: string) {
  if (socialMediaHost(domain)) return null;
  if (/\.(?:com|org|net|gov|edu)\.co$/.test(domain)) return "CO";
  const suffix = domain.slice(domain.lastIndexOf(".") + 1);
  return (
    countryAliases.get(suffix) ??
    (countryZones.has(suffix) ? suffix.toUpperCase() : null)
  );
}

export function mediaAddress(value: unknown) {
  if (typeof value !== "string" || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    const domain = mediaDomain.safeParse(url.hostname.replace(/\.$/, ""));
    if (!domain.success) return;
    return {
      domain: domain.data,
      url: value,
      social: socialMediaHost(domain.data),
    };
  } catch {
    return;
  }
}

function credentialPassphrase(databaseUrl: string) {
  return "grm-media-regionality:" + new URL(databaseUrl).password;
}

export function sealMediaSecret(databaseUrl: string, value: string) {
  return encryptTransfer(value, credentialPassphrase(databaseUrl));
}

export async function openMediaSecret(databaseUrl: string, value: Uint8Array) {
  return z
    .string()
    .parse(
      await decryptTransfer(
        Buffer.from(value),
        credentialPassphrase(databaseUrl),
      ),
    );
}
