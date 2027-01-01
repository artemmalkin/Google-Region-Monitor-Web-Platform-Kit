import { createHash } from "node:crypto";
import { z } from "zod";

export const collectionModes = [
  "google_api",
  "2captcha_scrape",
  "combined",
] as const;
export const apiTypes = ["web", "news", "web_news", "ai_mode"] as const;
export const searchPeriods = [
  "hour",
  "day",
  "week",
  "month",
  "year",
  "all",
  "custom",
] as const;

const language = z
  .string()
  .trim()
  .regex(/^(?:[A-Za-z]{2}(?:-[A-Za-z0-9]{2,8})*)?$/);
const domains = z.array(z.string().trim().min(1).max(253)).max(250);

export const searchDatesSchema = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
});

export function validSearchPeriod(value: {
  period: string;
  dateRange?: z.infer<typeof searchDatesSchema>;
}) {
  return value.period === "custom"
    ? !!value.dateRange && value.dateRange.from <= value.dateRange.to
    : !value.dateRange;
}

export const generationInput = z.strictObject({
  mode: z.enum(collectionModes).default("google_api"),
  searchType: z.enum(apiTypes).default("web"),
  withAi: z.boolean().default(false),
  period: z.enum(searchPeriods).default("day"),
  dateRange: searchDatesSchema.optional(),
  maxPages: z.number().int().min(1).max(10).default(1),
  groupIds: z.array(z.string().min(1).max(100)).max(100).default([]),
  queryIndexes: z
    .array(z.number().int().min(0).max(50_000))
    .min(1)
    .max(500)
    .optional(),
  profileRevision: z.number().int().positive().optional(),
  overrides: z
    .strictObject({
      region: z
        .string()
        .trim()
        .regex(/^(?:[A-Za-z]{2})?$/)
        .optional(),
      interfaceLang: language.optional(),
      resultLangs: z.string().trim().max(2000).optional(),
      allowedDomains: domains.optional(),
      excludedDomains: domains.optional(),
    })
    .optional(),
  forceRefresh: z.boolean().default(false),
  mediaRegionality: z.boolean().optional(),
});

export const generationOptions = generationInput.refine(validSearchPeriod, {
  path: ["dateRange"],
  message: "Select an ordered date range for a custom period",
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
    ...(input.dateRange && { dateRange: input.dateRange }),
    maxPages: input.maxPages,
    groupIds: [...new Set(input.groupIds)].sort(),
    ...(input.queryIndexes && {
      queryIndexes: [...new Set(input.queryIndexes)].sort((a, b) => a - b),
    }),
    ...(input.overrides && { overrides: input.overrides }),
    ...(input.mediaRegionality !== undefined && {
      mediaRegionality: input.mediaRegionality,
    }),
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
      | "PROFILE_QUERIES_CHANGED"
      | "NO_BASE_REPORT"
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
  customQuery?: string | string[],
) {
  const parsed = source.safeParse(config);
  if (!parsed.success) throw new GenerationError("INVALID_PROFILE");

  const profile = parsed.data;
  const groups = (profile.queryGroups ?? []).map((group, index) => ({
    ...group,
    id: group.id || "group-" + (index + 1),
  }));
  const selected = customQuery
    ? []
    : options.groupIds.length
      ? groups.filter((group) => options.groupIds.includes(group.id))
      : groups;
  if (options.groupIds.some((id) => !selected.some((group) => group.id === id)))
    throw new GenerationError("UNKNOWN_QUERY_GROUP");

  const candidates = groups.length
    ? groups.flatMap((group) =>
        group.queries.map((text) => ({ text, groupId: group.id })),
      )
    : (profile.queries ?? []).map((text) => ({ text, groupId: null }));
  if (options.queryIndexes?.some((index) => !candidates[index]?.text.trim()))
    throw new GenerationError("NO_QUERIES");
  const queries = (
    customQuery
      ? (typeof customQuery === "string" ? [customQuery] : customQuery).map(
          (text) => ({ text, groupId: null }),
        )
      : candidates.filter(
          ({ groupId }, index) =>
            (!options.queryIndexes || options.queryIndexes.includes(index)) &&
            (!options.groupIds.length ||
              (groupId !== null && options.groupIds.includes(groupId))),
        )
  ).filter((query) => query.text.trim());
  if (!queries.length) throw new GenerationError("NO_QUERIES");

  return {
    ...options,
    groupIds: [...new Set(selected.map((group) => group.id))].sort(),
    queries,
    region: options.overrides?.region ?? profile.region ?? "",
    interfaceLang:
      options.overrides?.interfaceLang ?? profile.interfaceLang ?? "",
    resultLangs: options.overrides?.resultLangs ?? profile.resultLangs ?? [],
    allowedDomains:
      options.overrides?.allowedDomains ?? profile.allowedDomains ?? [],
    excludedDomains:
      options.overrides?.excludedDomains ?? profile.excludedDomains ?? [],
  };
}

export function hashGeneration(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
