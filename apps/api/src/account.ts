import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth, ApiTags } from "@nestjs/swagger";
import type { Request, Response } from "express";
import type { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  hashPassword,
  tokenHash,
  verifyPassword,
} from "../../../packages/core/src/identity";
import { readAccess } from "./access";
import { acceptBody, ApiInput, input, passwordBody, uuid } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, Sessions, type SessionRequest } from "./session";

@Injectable()
export class AccountSecurity {
  constructor(
    private readonly runtime: Runtime,
    private readonly sessions: Sessions,
  ) {}

  async accept(request: Request, body: z.infer<typeof acceptBody>) {
    const db = this.runtime.database;
    const hash = tokenHash(body.token);
    await this.sessions.checkRate(request.ip ?? "unknown", hash, "invite");
    const valid = {
      tokenHash: hash,
      usedAt: null,
      revokedAt: null,
      user: { status: "INVITED" as const },
    };
    if (
      !(await db.invitation.findFirst({
        where: { ...valid, expiresAt: { gt: new Date() } },
        select: { id: true },
      }))
    )
      throw new NotFoundException();

    const passwordHash = await hashPassword(body.password);
    await db.$transaction(async (tx) => {
      await identityLock(tx);
      const now = new Date();
      const invite = await tx.invitation.findFirst({
        where: { ...valid, expiresAt: { gt: now } },
        select: { id: true, userId: true },
      });
      if (!invite) throw new NotFoundException();
      await tx.invitation.update({
        where: { id: invite.id },
        data: { usedAt: now },
      });
      await tx.user.update({
        where: { id: invite.userId },
        data: { passwordHash, status: "ACTIVE" },
      });
      await recordAudit(
        tx,
        invite.userId,
        "account.invitation_accepted",
        invite.userId,
      );
    });
  }

  async changePassword(
    request: SessionRequest,
    response: Response,
    body: z.infer<typeof passwordBody>,
  ) {
    const db = this.runtime.database;
    const userId = request.account.id;
    await this.sessions.checkRate(request.ip ?? "unknown", userId, "password");
    const account = await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true },
    });
    if (!(await verifyPassword(body.currentPassword, account.passwordHash)))
      throw new UnauthorizedException();

    const passwordHash = await hashPassword(body.password);
    await db.$transaction(async (tx) => {
      await identityLock(tx);
      await readAccess(tx, userId, request.sessionId);
      const updated = await tx.user.updateMany({
        where: {
          id: userId,
          status: "ACTIVE",
          passwordHash: account.passwordHash,
        },
        data: { passwordHash },
      });
      if (updated.count !== 1) throw new UnauthorizedException();
      await tx.userSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await recordAudit(tx, userId, "account.password_changed", userId);
    });
    this.sessions.setCookie(response, "", 0);
  }

  async access(request: SessionRequest) {
    const access = await readAccess(
      this.runtime.database,
      request.account.id,
      request.sessionId,
    );
    const companionPaired =
      (access.allows("companion.connect") ||
        access.allows("daily_links.view")) &&
      Boolean(
        await this.runtime.database.apiToken.findFirst({
          where: {
            userId: request.account.id,
            lastCompanionSeenAt: { not: null },
          },
          select: { id: true },
        }),
      );
    return {
      permissions: access.permissions,
      scopedPermissions: access.scopedPermissions,
      system: access.system,
      administrator: access.administrator,
      companionPaired,
      ...(access.reportExtension && {
        reportExtension: access.reportExtension,
      }),
    };
  }

  async listSessions(request: SessionRequest) {
    const sessions = await this.runtime.database.userSession.findMany({
      where: {
        userId: request.account.id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true, createdAt: true, expiresAt: true },
      orderBy: { createdAt: "desc" },
    });
    return sessions.map((session) => ({
      ...session,
      current: session.id === request.sessionId,
    }));
  }

  async revokeSession(request: SessionRequest, response: Response, id: string) {
    await this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      await readAccess(tx, request.account.id, request.sessionId);
      const updated = await tx.userSession.updateMany({
        where: {
          id,
          userId: request.account.id,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { revokedAt: new Date() },
      });
      if (updated.count !== 1) throw new NotFoundException();
      await recordAudit(
        tx,
        request.account.id,
        "account.session_revoked",
        request.account.id,
      );
    });
    if (id === request.sessionId) this.sessions.setCookie(response, "", 0);
  }
}

@ApiTags("Account")
@Controller("account")
export class AccountSecurityController {
  constructor(private readonly security: AccountSecurity) {}

  @Post("invitation/accept")
  @HttpCode(204)
  @ApiInput(acceptBody)
  accept(@Req() request: Request, @Body() value: unknown) {
    return this.security.accept(request, input(acceptBody, value));
  }

  @Post("password")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  @ApiCookieAuth("session")
  @ApiInput(passwordBody)
  changePassword(
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: Response,
    @Body() value: unknown,
  ) {
    return this.security.changePassword(
      request,
      response,
      input(passwordBody, value),
    );
  }

  @Get("access")
  @UseGuards(SessionGuard)
  @ApiCookieAuth("session")
  access(@Req() request: SessionRequest) {
    return this.security.access(request);
  }

  @Get("sessions")
  @UseGuards(SessionGuard)
  @ApiCookieAuth("session")
  list(@Req() request: SessionRequest) {
    return this.security.listSessions(request);
  }

  @Post("sessions/:id/revoke")
  @HttpCode(204)
  @UseGuards(SessionGuard)
  @ApiCookieAuth("session")
  revoke(
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: Response,
    @Param("id") id: string,
  ) {
    return this.security.revokeSession(request, response, input(uuid, id));
  }
}
