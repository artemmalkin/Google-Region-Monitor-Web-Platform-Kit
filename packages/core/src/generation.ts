import { createHash } from "node:crypto";
import { z } from "zod";

export const collectionModes = [
  "google_api",
  "2captcha_scrape",
  "combined",
] as const;
export const apiTypes = ["web", "news", "web_news", "ai_mode"] as const;

export const generationOptions = z.strictObject({
  mode: z.enum(collectionModes).default("google_api"),
  searchType: z.enum(apiTypes).default("web"),
  withAi: z.boolean().default(false),
  period: z
    .enum(["hour", "day", "week", "month", "year", "all"])
    .default("day"),
  maxPages: z.number().int().min(1).max(10).default(1),
  groupIds: z.array(z.string().min(1).max(100)).max(100).default([]),
  forceRefresh: z.boolean().default(false),
});

export function normalizedOptions(input: z.infer<typeof generationOptions>) {
  const searchType =
    input.mode === "2captcha_scrape" ? "web" : input.searchType;
  return {
    mode: input.mode,
    searchType,
    withAi:
      input.mode !== "2captcha_scrape" &&
      ["web", "web_news"].includes(searchType) &&
      input.withAi,
    period: input.period,
    maxPages: input.maxPages,
    groupIds: [...new Set(input.groupIds)].sort(),
  };
}

export type GenerationOptions = ReturnType<typeof normalizedOptions>;
export const defaultGeneration = generationOptions.parse({});

const source = z.object({
  queries: z.array(z.string()).optional(),
  queryGroups: z
    .array(
      z.object({
        id: z.string().optional(),
        name: z.string(),
        queries: z.array(z.string()),
      }),
    )
    .optional(),
  region: z.string().optional(),
  interfaceLang: z.string().optional(),
  resultLangs: z.union([z.string(), z.array(z.string())]).optional(),
  allowedDomains: z.array(z.string()).optional(),
  excludedDomains: z.array(z.string()).optional(),
});

export class GenerationError extends Error {
  constructor(
    readonly code:
      | "INVALID_PROFILE"
      | "UNKNOWN_QUERY_GROUP"
      | "NO_QUERIES"
      | "QUEUE_LIMIT"
      | "KEY_CONFLICT",
  ) {
    super(code);
  }
}

export function prepareGeneration(
  config: unknown,
  options: GenerationOptions,
  quickQuery?: string,
) {
  const parsed = source.safeParse(config);
  if (!parsed.success) throw new GenerationError("INVALID_PROFILE");

  const profile = parsed.data;
  const groups = (profile.queryGroups ?? []).map((group, index) => ({
    ...group,
    id: group.id || "group-" + (index + 1),
  }));
  const selected = quickQuery
    ? []
    : options.groupIds.length
      ? groups.filter((group) => options.groupIds.includes(group.id))
      : groups;

  if (options.groupIds.some((id) => !selected.some((group) => group.id === id)))
    throw new GenerationError("UNKNOWN_QUERY_GROUP");

  const queries = (
    quickQuery
      ? [{ text: quickQuery, groupId: null }]
      : selected.length
        ? selected.flatMap((group) =>
            group.queries.map((text) => ({ text, groupId: group.id })),
          )
        : (profile.queries ?? []).map((text) => ({ text, groupId: null }))
  ).filter((query) => query.text.trim());
  if (!queries.length) throw new GenerationError("NO_QUERIES");

  return {
    ...options,
    groupIds: [...new Set(selected.map((group) => group.id))].sort(),
    queries,
    region: profile.region ?? "",
    interfaceLang: profile.interfaceLang ?? "",
    resultLangs: profile.resultLangs ?? [],
    allowedDomains: profile.allowedDomains ?? [],
    excludedDomains: profile.excludedDomains ?? [],
  };
}

export function hashGeneration(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
