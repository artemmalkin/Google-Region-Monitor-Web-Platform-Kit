import type { GenerationOptions } from "../generation";

export const collectionSources = ["web", "news", "ai_mode", "scrape"] as const;
export type CollectionSource = (typeof collectionSources)[number];
export type WorkloadOptions = Pick<
  GenerationOptions,
  "mode" | "searchType" | "maxPages" | "withAi"
>;

export type OperationKind = {
  source: CollectionSource;
  pages: number;
  withAi: boolean;
};

export type BudgetRate = OperationKind & { count: number; average: number };

export function operationKey({ source, pages, withAi }: OperationKind) {
  return `${source}:${pages}:${withAi}`;
}

export function collectionWorkload(options: WorkloadOptions, queries: number) {
  const search =
    options.searchType === "web_news"
      ? (["web", "news"] as const)
      : [options.searchType];
  const operations: (OperationKind & { count: number })[] =
    options.mode === "2captcha_scrape"
      ? []
      : search.map((source) => ({
          source,
          pages: source === "ai_mode" ? 1 : options.maxPages,
          withAi: source === "web" && options.withAi,
          count: queries,
        }));
  if (options.mode !== "google_api")
    operations.push({
      source: "scrape",
      pages: 1,
      withAi: false,
      count: queries * options.maxPages,
    });
  return operations;
}
