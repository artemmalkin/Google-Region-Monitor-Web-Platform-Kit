import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Injectable,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiCookieAuth } from "@nestjs/swagger";
import type { Request, Response } from "express";
import { z } from "zod";
import {
  appendCompanionLogs,
  browserCompanionLogs,
  companionLogBatch,
  companionVersion,
} from "../../../packages/core/src/companion-logs";
import {
  claimGoto,
  completeGoto,
  exchangeGotoBatch,
} from "../../../packages/core/src/goto-queue";
import { maxGotoBatchSize } from "../../../packages/core/src/goto-policy";
import { tokenHash } from "../../../packages/core/src/identity";
import {
  promoteVisit,
  visitKey,
} from "../../../packages/core/src/report-visits";
import {
  browserRssAccount,
  browserRssVersion,
  exchangeRssBrowser,
  readRssBrowserSettings,
  rssBrowserResult,
} from "../../../packages/core/src/rss/browser";
import { readReportPolicy } from "../../../packages/core/src/report-retention";
import { readAccess } from "./access";
import { bearer, ExternalGuard, type ExternalRequest } from "./external";
import { ApiInput, input, uuid } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const completion = z.strictObject({
  leaseId: uuid,
  target: z.httpUrl().max(4096).nullable(),
});
const pulseBody = z.strictObject({
  claim: z.boolean(),
  events: companionLogBatch.optional(),
  batch: z
    .strictObject({
      clientId: uuid,
      results: z.array(completion).max(maxGotoBatchSize).optional(),
    })
    .optional(),
});
const rssPulseBody = z.strictObject({
  clientId: uuid,
  result: rssBrowserResult.optional(),
});
export const companionScope = "companion.connect";

function companionAction(request: Request) {
  const path = request.path.toLowerCase().replace(/\/$/, "");
  const prefix = "/api/v1/companion/v1/";
  if (!path.startsWith(prefix)) return;
  const route = path.slice(prefix.length);
  if (route === "history/lookup" && ["GET", "POST"].includes(request.method))
    return "history_request";
  if (request.method !== "POST") return;
  if (route === "extension/pulse") return "pulse";
  if (route === "extension/complete") return "goto_complete";
  if (route === "extension/rss/pulse") return "rss_pulse";
}

// The extension endpoints authenticate an explicit bearer credential.
export function isExtensionRequest(request: Request) {
  return (
    request.method === "POST" &&
    Boolean(companionAction(request)) &&
    (!request.headers.origin ||
      /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin))
  );
}

function extensionVersion(request: Request) {
  return companionVersion.safeParse(request.get("X-GRM-Extension-Version"))
    .data;
}

export function auditCompanion(
  runtime: Runtime,
  request: Request,
  response: Response,
) {
  const action = companionAction(request);
  if (!action) return;
  const start = performance.now();
  response.once("finish", () => {
    const statusCode = response.statusCode;
    const durationMs = Math.round(performance.now() - start);
    const record = async () => {
      const db = runtime.database;
      let userId = (request as Partial<ExternalRequest>).account?.id;
      if (!userId && statusCode === 401) {
        const token = bearer(request);
        if (token) {
          userId = (
            await db.apiToken.findUnique({
              where: { tokenHash: tokenHash(token) },
              select: { userId: true },
            })
          )?.userId;
        }
      }
      if (!userId) return;
      await appendCompanionLogs(db, userId, [
        {
          action,
          source: "server",
          error: statusCode >= 400,
          statusCode,
          durationMs,
          version: extensionVersion(request),
        },
      ]);
    };
    void record().catch(() =>
      console.error("Could not save companion request log."),
    );
  });
}

@Injectable()
export class CompanionQueue {
  constructor(private readonly runtime: Runtime) {}

  async claim(userId: string) {
    const key = "grm:companion:claim:" + userId;
    const redis = this.runtime.redis;
    if (await redis.exists(key).catch(() => 0)) return null;
    const job = await claimGoto(this.runtime.database, userId);
    if (job) await redis.set(key, "1", "PX", 3000).catch(() => undefined);
    return job;
  }

  async complete(userId: string, value: z.infer<typeof completion>) {
    const db = this.runtime.database;
    const resolved = await completeGoto(
      db,
      userId,
      value.leaseId,
      value.target,
    );
    if (resolved) await this.promoteVisits([resolved]);
  }

  async exchange(
    userId: string,
    clientKey: string,
    claim: boolean,
    results: z.infer<typeof completion>[],
  ) {
    const { jobs, resolved, flow } = await exchangeGotoBatch(
      this.runtime.database,
      userId,
      clientKey,
      claim,
      results,
    );
    await this.promoteVisits(resolved);
    return { jobs, flow };
  }

  private async promoteVisits(resolved: { url: string; target: string }[]) {
    if (!resolved.length) return;
    try {
      const { visitDays } = await readReportPolicy(this.runtime.database);
      await Promise.all(
        resolved.map(({ url, target }) => {
          const from = visitKey(url);
          const to = visitKey(target);
          if (from && to)
            return promoteVisit(this.runtime.redis, from, to, visitDays);
        }),
      );
    } catch {
      // The resolution is persisted independently of the read marker.
    }
  }
}

@Controller("companion/v1")
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class CompanionController {
  constructor(private readonly queue: CompanionQueue) {}

  @Post("goto/claim")
  @HttpCode(200)
  async claim(@Req() request: SessionRequest) {
    return { job: await this.queue.claim(request.account.id) };
  }

  @Post("goto/complete")
  @HttpCode(204)
  complete(@Req() request: SessionRequest, @Body() value: unknown) {
    return this.queue.complete(request.account.id, input(completion, value));
  }
}

@Controller("companion/v1/extension")
@UseGuards(ExternalGuard)
@ApiBearerAuth("integration")
export class ExtensionController {
  constructor(
    private readonly runtime: Runtime,
    private readonly queue: CompanionQueue,
  ) {}

  private async connect(request: ExternalRequest) {
    const db = this.runtime.database;
    const access = await readAccess(
      db,
      request.account.id,
      undefined,
      request.apiTokenId,
    );
    const goto =
      request.scopes.includes(companionScope) && access.allows(companionScope);
    const history =
      request.scopes.includes("daily_links.view") &&
      access.allows("daily_links.view");
    if (!goto && !history) throw new ForbiddenException();
    const now = new Date();
    const updated = await db.apiToken.updateMany({
      where: {
        id: request.apiTokenId,
        revokedAt: null,
        expiresAt: { gt: now },
        user: { status: "ACTIVE" },
      },
      data: { lastCompanionSeenAt: now },
    });
    if (!updated.count) throw new UnauthorizedException();
    return { goto, history };
  }

  @Post("pulse")
  @HttpCode(200)
  @ApiInput(pulseBody)
  async pulse(@Req() request: ExternalRequest, @Body() value: unknown) {
    const { claim, events, batch } = input(pulseBody, value);
    const capabilities = await this.connect(request);
    const db = this.runtime.database;
    const clientId = batch?.clientId ?? "legacy";
    const version = extensionVersion(request);
    await db.$executeRaw`
      INSERT INTO "CompanionBrowser" ("tokenId", "clientId", version, "lastSeenAt")
      VALUES (${request.apiTokenId}::uuid, ${clientId}, ${version ?? null}, now())
      ON CONFLICT ("tokenId", "clientId") DO UPDATE
      SET version = coalesce(EXCLUDED.version, "CompanionBrowser".version),
          "lastSeenAt" = EXCLUDED."lastSeenAt"
      WHERE "CompanionBrowser"."lastSeenAt" < now() - interval '10 seconds'
         OR (EXCLUDED.version IS NOT NULL AND EXCLUDED.version IS DISTINCT FROM "CompanionBrowser".version)
    `.catch(() => console.error("Could not save companion browser presence."));
    const account = await db.user.findUnique({
      where: { id: request.account.id },
      select: { companionLogsEnabled: true, rssBrowserEnabled: true },
    });
    const rss = Boolean(
      batch &&
      account &&
      browserRssVersion(version) &&
      browserRssAccount(
        account.rssBrowserEnabled,
        await readRssBrowserSettings(db),
      ),
    );
    const diagnostics = account?.companionLogsEnabled;
    const diagnosticsAccepted =
      diagnostics && events?.length
        ? await appendCompanionLogs(
            db,
            request.account.id,
            browserCompanionLogs(events, extensionVersion(request)),
          ).then(
            () => true,
            () => {
              console.error("Could not save browser companion events.");
              return false;
            },
          )
        : false;
    return {
      capabilities,
      ...(rss && { rss: true }),
      ...(diagnostics && { diagnostics: true }),
      ...(diagnosticsAccepted && { diagnosticsAccepted: true }),
      ...(batch &&
        (capabilities.goto
          ? await this.queue.exchange(
              request.account.id,
              request.apiTokenId + ":" + batch.clientId,
              claim,
              batch.results ?? [],
            )
          : { jobs: [] })),
      job:
        !batch && claim && capabilities.goto
          ? await this.queue.claim(request.account.id)
          : null,
    };
  }

  @Post("rss/pulse")
  @HttpCode(200)
  @ApiInput(rssPulseBody)
  async rssPulse(@Req() request: ExternalRequest, @Body() value: unknown) {
    const { clientId, result } = input(rssPulseBody, value);
    await this.connect(request);
    const version = extensionVersion(request);
    if (!browserRssVersion(version)) return { enabled: false };
    return exchangeRssBrowser(
      this.runtime.database,
      {
        clientId,
        version,
        userId: request.account.id,
        tokenId: request.apiTokenId,
      },
      result,
    );
  }

  @Post("complete")
  @HttpCode(204)
  @ApiInput(completion)
  async complete(@Req() request: ExternalRequest, @Body() value: unknown) {
    const body = input(completion, value);
    const { goto } = await this.connect(request);
    if (!goto) throw new ForbiddenException();
    return this.queue.complete(request.account.id, body);
  }
}
