import { optionalOffset, pageResult, paging } from "./pagination";
import {
  type CanActivate,
  Body,
  Controller,
  Delete,
  type ExecutionContext,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  Query,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiCookieAuth, ApiHeader } from "@nestjs/swagger";
import type { Request, Response } from "express";
import { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import { generationOptions } from "../../../packages/core/src/generation";
import { randomToken, tokenHash } from "../../../packages/core/src/identity";
import { readAccess } from "./access";
import { ApiInput, input, profileId, uuid } from "./inputs";
import { keySchema, MonitoringService } from "./monitoring";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const scopes = z.enum([
  "companion.connect",
  "daily_links.view",
  "api.reports.read",
  "api.reports.generate",
  "api.tasks.read",
]);
type Scope = z.infer<typeof scopes>;
const createTokenBody = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(scopes).min(1).max(5),
  expiresInDays: z.number().int().min(1).max(365).default(30),
});

const tokenView = {
  id: true,
  name: true,
  scopes: true,
  createdAt: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
} as const;

@Controller("account/api-tokens")
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class ApiTokensController {
  constructor(private readonly runtime: Runtime) {}

  @Get()
  async list(
    @Req() request: SessionRequest,
    @Query("offset") rawOffset?: string,
  ) {
    const offset = optionalOffset(rawOffset);
    const items = await this.runtime.database.apiToken.findMany({
      where: { userId: request.account.id },
      select: tokenView,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...paging(offset, 100),
    });
    return offset === undefined ? items : pageResult(items, offset);
  }

  @Post()
  @ApiInput(createTokenBody)
  create(@Req() request: SessionRequest, @Body() value: unknown) {
    const body = input(createTokenBody, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const userId = request.account.id;
      const access = await readAccess(tx, userId, request.sessionId);
      access.require("api.tokens.manage_self");
      const requested = [...new Set(body.scopes)];
      for (const scope of requested) access.require(scope);
      if (
        (await tx.apiToken.count({
          where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
        })) >= 20
      )
        throw new HttpException("Token limit", 429);
      const token = "grm_" + randomToken();
      const entry = await tx.apiToken.create({
        data: {
          userId,
          name: body.name,
          scopes: requested,
          tokenHash: tokenHash(token),
          expiresAt: new Date(Date.now() + body.expiresInDays * 86400_000),
        },
        select: tokenView,
      });
      await recordAudit(tx, userId, "api.token_created", entry.id, {
        scopes: requested,
      });
      return { ...entry, token };
    });
  }

  @Delete(":id")
  @HttpCode(204)
  revoke(@Req() request: SessionRequest, @Param("id") rawId: string) {
    const id = input(uuid, rawId);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const userId = request.account.id;
      await readAccess(tx, userId, request.sessionId);
      const entry = await tx.apiToken.findFirst({
        where: { id, userId },
        select: { revokedAt: true },
      });
      if (!entry) throw new NotFoundException();
      if (entry.revokedAt) return;
      await tx.apiToken.update({
        where: { id },
        data: { revokedAt: new Date() },
      });
      await recordAudit(tx, userId, "api.token_revoked", id);
    });
  }
}

export type ExternalRequest = Request & {
  apiTokenId: string;
  account: { id: string };
  scopes: string[];
};

export function bearer(request: Request) {
  return /^Bearer (grm_[A-Za-z0-9_-]{43})$/i.exec(
    request.headers.authorization ?? "",
  )?.[1];
}

const externalPaths: [string, RegExp, string][] = [
  ["GET", /^\/api\/v1\/external\/profiles\/?$/i, "/api/v1/external/profiles"],
  [
    "GET",
    /^\/api\/v1\/external\/profiles\/[^/]+\/?$/i,
    "/api/v1/external/profiles/:id",
  ],
  [
    "POST",
    /^\/api\/v1\/external\/tasks\/[^/]+\/cancel\/?$/i,
    "/api/v1/external/tasks/:id/cancel",
  ],

  [
    "GET",
    /^\/api\/v1\/reports\/[^/]+\/latest\/?$/i,
    "/api/v1/reports/:profileId/latest",
  ],
  [
    "POST",
    /^\/api\/v1\/reports\/[^/]+\/generate\/?$/i,
    "/api/v1/reports/:profileId/generate",
  ],
  [
    "GET",
    /^\/api\/v1\/external\/tasks\/[^/]+\/?$/i,
    "/api/v1/external/tasks/:id",
  ],
  [
    "GET",
    /^\/api\/v1\/external\/report-versions\/[^/]+\/?$/i,
    "/api/v1/external/report-versions/:id",
  ],
];

export function externalPath(request: Request) {
  const method = request.method === "HEAD" ? "GET" : request.method;
  return externalPaths.find(
    ([verb, path]) => method === verb && path.test(request.path),
  )?.[2];
}

export function auditExternal(
  runtime: Runtime,
  request: Request,
  response: Response,
  pathTemplate: string,
) {
  const start = performance.now();
  response.once("finish", () => {
    void runtime.database.apiRequestLog
      .create({
        data: {
          requestId: String(response.getHeader("X-Request-Id")),
          apiTokenId: (request as Partial<ExternalRequest>).apiTokenId,
          method: request.method,
          pathTemplate,
          statusCode: response.statusCode,
          durationMs: Math.round(performance.now() - start),
          ipAddress: request.ip,
        },
      })
      .catch(() => console.error("Could not save external API request log."));
  });
}

@Injectable()
export class ExternalGuard implements CanActivate {
  constructor(private readonly runtime: Runtime) {}

  private async limit(key: string, maximum: number) {
    let count: unknown;
    try {
      count = await this.runtime.redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n",
        1,
        "grm:external:" + key,
      );
      if (typeof count !== "number") throw new Error("Invalid Redis reply");
    } catch {
      throw new ServiceUnavailableException();
    }
    if (count > maximum) throw new HttpException("API rate limit", 429);
  }

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ExternalRequest>();
    const token = bearer(request);
    await this.limit("ip:" + tokenHash(request.ip ?? "unknown"), 240);
    if (!token) throw new UnauthorizedException();
    const entry = await this.runtime.database.apiToken.findFirst({
      where: {
        tokenHash: tokenHash(token),
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { status: "ACTIVE" },
      },
      select: { id: true, userId: true, scopes: true },
    });
    if (!entry) throw new UnauthorizedException();
    request.apiTokenId = entry.id;
    request.account = { id: entry.userId };
    request.scopes = entry.scopes;
    const rss = /^\/api\/v1\/companion\/v1\/extension\/rss\/pulse\/?$/i.test(
      request.path,
    );
    await this.limit((rss ? "rss:" : "token:") + entry.id, rss ? 100 : 60);
    await this.runtime.database.apiToken.update({
      where: { id: entry.id },
      data: { lastUsedAt: new Date() },
    });
    return true;
  }
}

function requireScope(request: ExternalRequest, scope: Scope) {
  if (!request.scopes.includes(scope)) throw new ForbiddenException();
}

@Controller()
@UseGuards(ExternalGuard)
@ApiBearerAuth("integration")
export class ExternalController {
  constructor(private readonly monitoring: MonitoringService) {}

  @Get("external/profiles")
  profiles(@Req() request: ExternalRequest) {
    requireScope(request, "api.reports.read");
    return this.monitoring.externalProfiles(request);
  }

  @Get("external/profiles/:id")
  profile(@Req() request: ExternalRequest, @Param("id") id: string) {
    requireScope(request, "api.reports.read");
    return this.monitoring.externalProfiles(request, input(profileId, id));
  }

  @Post("external/tasks/:id/cancel")
  @HttpCode(200)
  cancel(@Req() request: ExternalRequest, @Param("id") id: string) {
    requireScope(request, "api.reports.generate");
    return this.monitoring.cancel(request, input(uuid, id));
  }

  @Get("reports/:id/latest")
  latest(@Req() request: ExternalRequest, @Param("id") id: string) {
    requireScope(request, "api.reports.read");
    return this.monitoring.externalLatest(request, input(profileId, id));
  }

  @Post("reports/:id/generate")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiInput(generationOptions)
  generate(
    @Req() request: ExternalRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
    @Body() value: unknown,
  ) {
    requireScope(request, "api.reports.generate");
    return this.monitoring.generate(
      request,
      input(profileId, id),
      input(keySchema, key),
      input(generationOptions, value),
    );
  }

  @Get("external/tasks/:id")
  async task(@Req() request: ExternalRequest, @Param("id") id: string) {
    requireScope(request, "api.tasks.read");
    const task = await this.monitoring.task(request, input(uuid, id));
    const version = task.reportVersion;
    return {
      taskId: task.id,
      status: task.status,
      errorCode: task.errorCode,
      ...(version && {
        reportVersionId: version.id,
        contentUrl:
          version.status !== "FAILED"
            ? "/api/v1/external/report-versions/" + version.id
            : null,
      }),
    };
  }

  @Get("external/report-versions/:id")
  async content(
    @Req() request: ExternalRequest,
    @Param("id") id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    requireScope(request, "api.reports.read");
    const html = await this.monitoring.versionContent(
      request,
      input(uuid, id),
      "html",
      false,
    );
    response.type("html");
    response.setHeader(
      "Content-Security-Policy",
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    return html;
  }
}
