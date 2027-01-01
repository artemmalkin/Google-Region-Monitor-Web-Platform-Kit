import type { PrismaClient } from "@prisma/client";
import { z } from "zod";

export const companionLogDays = 7;
export const companionLogSettings = z.strictObject({ enabled: z.boolean() });
export const companionVersion = z.string().regex(/^\d{1,5}(?:\.\d{1,5}){0,3}$/);
export const companionLogBatch = z
  .array(
    z.strictObject({
      id: z.uuid(),
      action: z.enum([
        "connection",
        "permissions",
        "scripts",
        "history",
        "history_display",
        "goto",
        "goto_submit",
        "tracking",
        "update",
        "disconnect",
      ]),
      reason: z
        .enum([
          "network",
          "timeout",
          "http",
          "bad_response",
          "browser_error",
          "no_permission",
          "no_history_access",
          "no_destination",
          "busy",
        ])
        .optional(),
      statusCode: z.number().int().min(100).max(599).optional(),
      count: z.number().int().min(0).max(1000).optional(),
      matched: z.number().int().min(0).max(1000).optional(),
      at: z.number().int().nonnegative(),
    }),
  )
  .max(20);

type ClientEvent = z.infer<typeof companionLogBatch>[number];
type CompanionLogInput = Partial<
  Pick<ClientEvent, "reason" | "statusCode" | "count" | "matched">
> & {
  action:
    | ClientEvent["action"]
    | "pulse"
    | "history_request"
    | "goto_complete"
    | "rss_pulse";
  error: boolean;
  source: "browser" | "server";
  version?: string;
  occurredAt?: string;
  durationMs?: number;
  clientEventId?: string;
};

export function browserCompanionLogs(events: ClientEvent[], version?: string) {
  const now = Date.now();
  const oldest = companionLogCutoff(now).getTime();
  return events.map(({ at, id, reason, ...event }): CompanionLogInput => ({
    ...event,
    reason,
    source: "browser",
    error: reason !== undefined && reason !== "busy",
    version,
    clientEventId: id,
    occurredAt: new Date(Math.min(now, Math.max(at, oldest))).toISOString(),
  }));
}

export function companionLogCutoff(now = Date.now()) {
  return new Date(now - companionLogDays * 86_400_000);
}

export async function appendCompanionLogs(
  db: PrismaClient,
  userId: string,
  events: CompanionLogInput[],
) {
  if (!events.length) return;
  await db.$executeRaw`
    INSERT INTO "CompanionLog"
      ("userId", "action", "source", "error", "reason", "statusCode",
       "count", "matched", "version", "occurredAt", "durationMs", "clientEventId")
    SELECT enabled.id, entry.action, entry.source, entry.error, entry.reason,
           entry."statusCode", entry.count, entry.matched, entry.version,
           COALESCE(entry."occurredAt", now()), entry."durationMs", entry."clientEventId"
    FROM (
      SELECT id FROM "User" WHERE id = ${userId}::uuid AND "companionLogsEnabled"
      FOR SHARE
    ) AS enabled
    CROSS JOIN jsonb_to_recordset(${JSON.stringify(events)}::jsonb) AS entry(
      action text, source text, error boolean, reason text, "statusCode" int,
      count int, matched int, version text, "occurredAt" timestamptz, "durationMs" int,
      "clientEventId" uuid
    )
    ON CONFLICT ("clientEventId") DO NOTHING
  `;
}
