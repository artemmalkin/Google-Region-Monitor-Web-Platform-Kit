import { z } from "zod";
import { apiTypes } from "./generation";

export const databaseUrlSchema = z.url({ protocol: /^postgres(?:ql)?$/ });

const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const baseUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return (
    url.href === url.origin + "/" &&
    !url.username &&
    !url.password &&
    (url.protocol === "https:" || localHosts.has(url.hostname))
  );
});

const estimate = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z
    .string()
    .regex(/^\d{1,8}(?:\.\d{1,12})?$/)
    .optional(),
);

const servicesSchema = z.object({
  DATABASE_URL: databaseUrlSchema,
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
});
const port = z.coerce.number().int().min(1).max(65535);

const collectionSettings = {
  COLLECTION_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
  PROVIDER_REQUEST_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(400),
  COLLECTION_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  TWO_CAPTCHA_GOOGLE_TYPES: z
    .string()
    .default("web,news,web_news")
    .transform((value) => [
      ...new Set(
        value
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.enum(apiTypes)).min(1)),
  TWO_CAPTCHA_WITH_AI: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
};
const apiSchema = servicesSchema.extend({
  ...collectionSettings,
  APP_BASE_URL: baseUrlSchema,
  API_PORT: port.default(3000),
  TRUST_PROXY_HOPS: z.enum(["0", "1"]).default("0"),
  SESSION_HOURS: z.coerce.number().int().min(1).max(168).default(24),
});
const workerSchema = servicesSchema
  .extend({
    ...collectionSettings,
    WORKER_HEALTH_PORT: port.default(3001),
    COLLECTION_MAX_OPERATIONS: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(100),
    TWO_CAPTCHA_ESTIMATED_GOOGLE_USD: estimate,
    TWO_CAPTCHA_ESTIMATED_SCRAPE_USD: estimate,
    TWO_CAPTCHA_API_KEY: z.string().trim().max(256).default(""),
  })
  .refine(
    (value) =>
      !value.COLLECTION_ENABLED ||
      /^[A-Za-z0-9._-]{12,256}$/.test(value.TWO_CAPTCHA_API_KEY),
    {
      path: ["TWO_CAPTCHA_API_KEY"],
    },
  );

function readConfig<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new Error(
      "Invalid environment variables: " +
        result.error.issues.map((issue) => issue.path.join(".")).join(", "),
    );
  }
  return result.data;
}

export type ApiConfig = z.infer<typeof apiSchema>;
export const readApiConfig = (env = process.env) => readConfig(apiSchema, env);
export const readWorkerConfig = (env = process.env) =>
  readConfig(workerSchema, env);

export function readDatabaseUrl(env = process.env) {
  return readConfig(servicesSchema.pick({ DATABASE_URL: true }), env)
    .DATABASE_URL;
}

export function readRedisUrl(env = process.env) {
  return readConfig(servicesSchema.pick({ REDIS_URL: true }), env).REDIS_URL;
}
