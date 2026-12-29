import { z } from "zod";
import { generationInput, validSearchPeriod } from "../generation";

import { google, googleSearchUrl } from "../search-url";
import { collectionSources, collectionWorkload } from "./workload";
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
export type ReportCollectionRequest = CollectionRequest & {
  rssKeywords?: string[];
  importantKeywords?: string[];
  gdeltKeywords?: string[];
};

export const operationSchema = z.object({
  source: z.enum(collectionSources),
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
  const workload = collectionWorkload(request, request.queries.length);
  const search = workload.filter(({ source }) => source !== "scrape");
  const scrape = request.mode !== "google_api";
  const count = workload.reduce(
    (total, operation) => total + operation.count,
    0,
  );
  if (count > maxOperations) return null;
  const plan: Operation[] = [];

  for (const [queryIndex, query] of request.queries.entries()) {
    const base = googleSearchUrl(query.text, request);
    for (const { source, pages, withAi } of search) {
      const url = googleSearchUrl(query.text, request, source);
      plan.push({
        source,
        queryIndex,
        firstPage: 1,
        lastPage: pages,
        url: url.href,
        withAi,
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
