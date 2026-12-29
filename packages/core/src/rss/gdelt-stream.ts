import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { publicLink } from "../collection/links";
import { mediaAddress } from "../media-regionality";
import { articleSearchText, type KeywordOptions } from "./keywords";
import { compileRssQuery } from "./query";

export const gdeltMinuteMs = 60_000;
const maxContext = 64_000;
const contextSeparator = "\n zzgrmfragmentzz \n";
const maxGzipBytes = 192 * 1024 * 1024;
const maxTextBytes = 1024 * 1024 * 1024;

export function gdeltFile(minute: Date) {
  const stamp = minute.toISOString().slice(0, 16).replace(/\D/g, "") + "00";
  return (
    "https://data.gdeltproject.org/gdeltv3/webngrams/" +
    stamp +
    ".webngrams.json.gz"
  );
}

export class GdeltError extends Error {}

export async function* gdeltLines(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) {
  let compressed = 0;
  let expanded = 0;
  const source = Readable.from(
    (async function* () {
      for await (const chunk of body) {
        signal.throwIfAborted();
        compressed += chunk.byteLength;
        if (compressed > maxGzipBytes) throw new GdeltError("FILE_TOO_LARGE");
        yield chunk;
      }
    })(),
  );
  const unzip = createGunzip();
  const cancel = () => unzip.destroy(new GdeltError("DOWNLOAD_INTERRUPTED"));
  signal.addEventListener("abort", cancel, { once: true });
  source.on("error", (error) => unzip.destroy(error));
  source.pipe(unzip);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let remaining = "";
  try {
    for await (const bytes of unzip) {
      expanded += bytes.length;
      if (expanded > maxTextBytes) throw new GdeltError("FILE_TOO_LARGE");
      const lines = (remaining + decoder.decode(bytes, { stream: true })).split(
        "\n",
      );
      remaining = lines.pop() ?? "";
      if (remaining.length > 32_000) throw new GdeltError("INVALID_NGRAM");
      for (const line of lines) if (line.trim()) yield line;
    }
    remaining += decoder.decode();
    if (remaining.trim()) yield remaining;
  } finally {
    signal.removeEventListener("abort", cancel);
    source.destroy();
    unzip.destroy();
  }
}

export function gdeltProfileQueries(configurations: unknown[]) {
  const groups = new Map<string, ReturnType<typeof compileRssQuery>[]>();
  const seen = new Set<string>();
  for (const raw of configurations) {
    if (!raw || typeof raw !== "object") continue;
    const profile = raw as KeywordOptions & {
      queries?: unknown;
      queryGroups?: { queries?: unknown }[];
      rssKeywords?: unknown;
      importantKeywords?: unknown;
    };
    const texts = (value: unknown) =>
      Array.isArray(value)
        ? value.filter(
            (text): text is string =>
              typeof text === "string" && Boolean(text.trim()),
          )
        : [];
    const options = {
      region: profile.region,
      interfaceLang: profile.interfaceLang,
      resultLangs: profile.resultLangs,
    };
    const chinese = [
      profile.interfaceLang,
      ...(Array.isArray(profile.resultLangs)
        ? profile.resultLangs
        : [profile.resultLangs]),
    ]
      .filter(Boolean)
      .join(" ")
      .split(/[^a-z]+/i)
      .includes("zh");
    const language = chinese ? "zh" : "";
    const matchers = groups.get(language) ?? [];
    groups.set(language, matchers);
    for (const text of new Set([
      ...texts(profile.queries),
      ...(Array.isArray(profile.queryGroups)
        ? profile.queryGroups.flatMap((group) => texts(group?.queries))
        : []),
      ...texts(profile.rssKeywords),
      ...texts(profile.importantKeywords),
    ])) {
      const key = JSON.stringify([options, text]);
      if (seen.has(key)) continue;
      seen.add(key);
      // A Web NGrams hit supplies body text. The actual title, when available,
      // is checked by report search.
      matchers.push(
        compileRssQuery(
          text.replace(/\b(?:all)?intitle:/gi, "intext:"),
          options,
        ),
      );
    }
  }
  return (article: { url: string; title: string; description: string }) => {
    for (const [resultLangs, matchers] of groups) {
      if (!matchers.length) continue;
      const searchable = articleSearchText(article, { resultLangs });
      if (matchers.some((match) => match(searchable) > 0)) return true;
    }
    return false;
  };
}

export type GdeltHit = {
  domain: string;
  country: string;
  discovered: boolean;
  url: string;
  title: string;
  description: string;
  context: string;
  detectedAt: Date;
};

type Destination = Pick<GdeltHit, "domain" | "country" | "discovered">;

function articleTitle(url: URL) {
  try {
    const slug = decodeURIComponent(
      url.pathname.split("/").filter(Boolean).at(-1) ?? "",
    )
      .replace(/\.(?:html?|aspx?|php)$/i, "")
      .replace(/[-_]+/g, " ")
      .replace(/\p{Cc}/gu, " ")
      .trim();
    if (/\p{L}.{5,}\s\p{L}/u.test(slug)) return slug.slice(0, 500);
  } catch {
    // The domain still gives readers a usable link label.
  }
  return url.hostname;
}

export async function scanWebNgrams(
  lines: AsyncIterable<string>,
  minute: Date,
  destination: (host: string) => Destination | undefined,
  matches: ReturnType<typeof gdeltProfileQueries>,
  save: (article: GdeltHit) => Promise<void>,
) {
  let lastUrl: string | undefined;
  let article:
    | (Omit<GdeltHit, "description" | "context"> & {
        snippets: Set<string>;
        length: number;
        opening: string;
      })
    | undefined;
  let records = 0;
  async function flush() {
    if (!article) return;
    const { snippets, opening, length, ...details } = article;
    if (!length) return;
    const context = [...snippets].join(contextSeparator);
    if (matches({ ...details, description: context })) {
      await save({
        ...details,
        context,
        description: opening || [...snippets][0],
      });
    }
  }
  for await (const line of lines) {
    const row = JSON.parse(line) as {
      url?: string;
      type?: number;
      pos?: number;
      ngram?: string;
      pre?: string;
      post?: string;
    } | null;
    if (
      typeof row?.url !== "string" ||
      typeof row.ngram !== "string" ||
      ![1, 2].includes(row.type ?? 0)
    )
      continue;
    records++;
    if (row.url !== lastUrl) {
      await flush();
      lastUrl = row.url;
      article = undefined;
      const url = publicLink(row.url);
      const media = url && mediaAddress(url.href);
      const target =
        media && !media.social ? destination(media.domain) : undefined;
      if (url && target) {
        url.hash = "";
        article = {
          ...target,
          url: url.href,
          detectedAt: minute,
          title: articleTitle(url),
          snippets: new Set(),
          opening: "",
          length: 0,
        };
      }
    }
    if (!article) continue;
    const joiner = row.type === 2 ? "" : " ";
    const snippet = [row.pre, row.ngram, row.post]
      .filter((value): value is string => typeof value === "string")
      .join(joiner)
      .replace(/\p{Cc}+/gu, " ")
      .trim()
      .slice(0, 600);
    if (!snippet || article.snippets.has(snippet)) continue;
    if (article.length + snippet.length > maxContext) {
      await flush();
      article.snippets.clear();
      article.length = 0;
    }
    article.snippets.add(snippet);
    article.length += snippet.length + contextSeparator.length;
    if (!article.opening && row.pos === 0) article.opening = snippet;
  }
  await flush();
  if (!records) throw new GdeltError("INVALID_NGRAM");
}
