import { z } from "zod";
import { generationOptions } from "../generation";

export const google = "https://www.google.com";
const periods = {
  hour: "h",
  day: "d",
  week: "w",
  month: "m",
  year: "y",
  all: "",
};
const languages = new Map(
  "ar bg ca zh-CN zh-TW hr cs da nl en et fi fr de el iw hu is id it ja ko lv lt no pl pt ro ru sr sk sl es sv th tr vi"
    .split(" ")
    .map((code) => [code.toLowerCase(), code]),
);
const localeAliases = new Map(
  Object.entries({
    "en-gb": "en",
    "fr-ca": "fr",
    "pt-br": "pt",
    "pt-pt": "pt",
    "es-419": "es",
    "sr-latn": "sr",
    he: "iw",
  }),
);

export const collectionRequest = z.object({
  ...generationOptions.shape,
  queries: z
    .array(
      z.object({
        text: z.string().min(1).max(2048),
        groupId: z.string().nullable(),
      }),
    )
    .min(1),
  region: z.string().default(""),
  interfaceLang: z.string().default(""),
  resultLangs: z.union([z.string(), z.array(z.string())]).default([]),
  allowedDomains: z.array(z.string()).default([]),
  excludedDomains: z.array(z.string()).default([]),
});
export type CollectionRequest = z.infer<typeof collectionRequest>;

export const operationSchema = z.object({
  source: z.enum(["web", "news", "ai_mode", "scrape"]),
  queryIndex: z.number().int().min(0),
  firstPage: z.number().int().min(1).max(10),
  lastPage: z.number().int().min(1).max(10),
  url: z.string().url(),
  withAi: z.boolean(),
});
export type Operation = z.infer<typeof operationSchema>;

export function resultLanguageFilter(requested: string | string[]) {
  const values = (
    Array.isArray(requested) ? requested : requested.split(/[,;|\s]+/)
  )
    .map((item) =>
      item
        .trim()
        .replace(/^lang_/i, "")
        .toLowerCase(),
    )
    .filter(Boolean);
  const codes = values.map((value) =>
    languages.get(localeAliases.get(value) ?? value),
  );
  if (codes.some((code) => !code)) return "";
  return [...new Set(codes)].map((code) => "lang_" + code).join("|");
}

export function collectionPlan(
  request: CollectionRequest,
  maxOperations: number,
) {
  const sources: Operation["source"][] =
    request.mode === "2captcha_scrape"
      ? []
      : request.searchType === "web_news"
        ? ["web", "news"]
        : [request.searchType];
  const scrape = request.mode !== "google_api";
  const count =
    request.queries.length * (sources.length + (scrape ? request.maxPages : 0));
  if (count > maxOperations) return null;
  const lr = resultLanguageFilter(request.resultLangs);
  const plan: Operation[] = [];

  for (const [queryIndex, query] of request.queries.entries()) {
    const base = new URL("/search", google);
    base.searchParams.set("q", query.text);
    if (
      /^[A-Za-z]{2}(?:-[A-Za-z0-9]{2,8})*$/.test(request.interfaceLang.trim())
    )
      base.searchParams.set("hl", request.interfaceLang.trim());
    if (/^[A-Za-z]{2}$/.test(request.region.trim()))
      base.searchParams.set("gl", request.region.trim().toUpperCase());
    if (lr) base.searchParams.set("lr", lr);
    if (periods[request.period])
      base.searchParams.set("tbs", "qdr:" + periods[request.period]);

    for (const source of sources) {
      const url = new URL(base);
      if (source !== "web")
        url.searchParams.set("udm", source === "news" ? "12" : "50");
      plan.push({
        source,
        queryIndex,
        firstPage: 1,
        lastPage: source === "ai_mode" ? 1 : request.maxPages,
        url: url.href,
        withAi: source === "web" && request.withAi,
      });
    }
    if (scrape) {
      base.searchParams.set("filter", "0");
      for (let page = 1; page <= request.maxPages; page++) {
        const url = new URL(base);
        if (page > 1) url.searchParams.set("start", String((page - 1) * 10));
        plan.push({
          source: "scrape",
          queryIndex,
          firstPage: page,
          lastPage: page,
          url: url.href,
          withAi: false,
        });
      }
    }
  }
  return plan;
}

export function providerRequest(operation: Operation) {
  const url = new URL(operation.url);
  if (
    url.origin !== google ||
    url.username ||
    url.password ||
    url.pathname !== "/search" ||
    !url.searchParams.get("q")
  )
    throw new Error("INVALID_COLLECTION_SPEC");
  if (operation.source === "scrape") {
    return {
      task_type: "scrape" as const,
      url: url.href,
      data_format: "raw",
      format: "json",
    };
  }
  return {
    task_type: "google_search" as const,
    url: url.href,
    data_format: "json",
    format: "json",
    page_num: operation.lastPage - operation.firstPage + 1,
    ...(operation.lastPage > operation.firstPage && { with_html: true }),
    ...(operation.source === "web" && { with_ai: operation.withAi }),
  };
}
