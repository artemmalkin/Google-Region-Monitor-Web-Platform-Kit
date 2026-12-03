import { z } from "zod";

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

const servicesSchema = z.object({
  DATABASE_URL: databaseUrlSchema,
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
});
const port = z.coerce.number().int().min(1).max(65535);

const apiSchema = servicesSchema.extend({
  APP_BASE_URL: baseUrlSchema,
  API_PORT: port.default(3000),
  TRUST_PROXY_HOPS: z.enum(["0", "1"]).default("0"),
  SESSION_HOURS: z.coerce.number().int().min(1).max(168).default(24),
});
const workerSchema = servicesSchema.extend({
  WORKER_HEALTH_PORT: port.default(3001),
  COLLECTION_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
});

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
