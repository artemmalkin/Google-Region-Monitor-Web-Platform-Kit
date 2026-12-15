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
import type { Request } from "express";
import { z } from "zod";
import { claimGoto, completeGoto } from "../../../packages/core/src/goto-queue";
import {
  promoteVisit,
  visitKey,
} from "../../../packages/core/src/report-visits";
import { readReportPolicy } from "../../../packages/core/src/report-retention";
import { readAccess } from "./access";
import { ExternalGuard, type ExternalRequest } from "./external";
import { ApiInput, input, uuid } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const completion = z.strictObject({
  leaseId: uuid,
  target: z.httpUrl().max(4096).nullable(),
});
const pulseBody = z.strictObject({ claim: z.boolean() });
export const companionScope = "companion.connect";

// The extension endpoints authenticate an explicit bearer credential.
export function isExtensionRequest(request: Request) {
  return (
    request.method === "POST" &&
    /^\/api\/v1\/companion\/v1\/(?:extension\/(?:pulse|complete)|history\/lookup)\/?$/i.test(
      request.path,
    ) &&
    (!request.headers.origin ||
      /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin))
  );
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
    if (!resolved) return;
    const from = visitKey(resolved.url);
    const to = visitKey(resolved.target);
    if (from && to)
      await readReportPolicy(db)
        .then(({ visitDays }) =>
          promoteVisit(this.runtime.redis, from, to, visitDays),
        )
        .catch(() => undefined);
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
    const { claim } = input(pulseBody, value);
    const capabilities = await this.connect(request);
    return {
      capabilities,
      job:
        claim && capabilities.goto
          ? await this.queue.claim(request.account.id)
          : null,
    };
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
