import { z } from "zod";
import { generationInput, validSearchPeriod } from "../generation";

import { google, googleSearchUrl } from "../search-url";
export { google, resultLanguageFilter } from "../search-url";

export const collectionRequest = z
  .object({
    ...generationInput.shape,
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
  })
  .refine(validSearchPeriod, { path: ["dateRange"] });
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
  const plan: Operation[] = [];

  for (const [queryIndex, query] of request.queries.entries()) {
    const base = googleSearchUrl(query.text, request);
    for (const source of sources) {
      const url = googleSearchUrl(query.text, request, source);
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
