import { optionalOffset, pageResult, paging } from "./pagination";
import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth, ApiTags } from "@nestjs/swagger";
import { Prisma } from "@prisma/client";
import type { z } from "zod";
import {
  identityLock,
  isPrivileged,
  permissionCatalog,
  recordAudit,
  type PermissionKey,
} from "../../../packages/core/src/access";
import { randomToken, tokenHash } from "../../../packages/core/src/identity";
import {
  companionLogCutoff,
  companionLogDays,
  companionLogSettings,
} from "../../../packages/core/src/companion-logs";
import { readAccess, type Access } from "./access";
import {
  accountEditBody,
  ApiInput,
  groupBody,
  groupEditBody,
  input,
  inviteUserBody,
  overrideBody,
  uuid,
} from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const userView = {
  id: true,
  email: true,
  displayName: true,
  status: true,
  reportsRequireExtension: true,
  createdAt: true,
  lastLoginAt: true,
  passwordHash: true,
  groupAssignment: {
    select: { group: { select: { id: true, name: true, isSystem: true } } },
  },
  overrides: { select: { permissionKey: true, scope: true, effect: true } },
} satisfies Prisma.UserSelect;

function publicUser({
  passwordHash,
  ...user
}: Prisma.UserGetPayload<{ select: typeof userView }>) {
  return { ...user, canSetInitialPassword: passwordHash === null };
}

const groupView = {
  id: true,
  name: true,
  description: true,
  isSystem: true,
  isArchived: true,
  permissions: { where: { enabled: true }, select: { permissionKey: true } },
} satisfies Prisma.PermissionGroupSelect;

function mayManagePrivileges(actor: Access, keys: string[], system = false) {
  if (!actor.system && (system || keys.some(isPrivileged))) {
    throw new ForbiddenException();
  }
}

async function managedUser(
  db: Prisma.TransactionClient,
  id: string,
  actor: Access,
) {
  const user = await db.user.findUnique({
    where: { id },
    select: {
      ...userView,
      passwordHash: true,
      groupAssignment: { select: { group: { select: groupView } } },
    },
  });
  if (!user) throw new NotFoundException();
  const group = user.groupAssignment?.group;
  mayManagePrivileges(
    actor,
    [
      ...(group?.permissions.map((rule) => rule.permissionKey) ?? []),
      ...user.overrides
        .filter((rule) => rule.effect === "ALLOW")
        .map((rule) => rule.permissionKey),
    ],
    group?.isSystem,
  );
  return user;
}

async function assignableGroup(
  db: Prisma.TransactionClient,
  id: string,
  actor: Access,
) {
  const group = await db.permissionGroup.findUnique({
    where: { id },
    select: groupView,
  });
  if (!group || group.isArchived) throw new NotFoundException();
  mayManagePrivileges(
    actor,
    group.permissions.map((rule) => rule.permissionKey),
    group.isSystem,
  );
  return group;
}

@Injectable()
export class AdminService {
  constructor(private readonly runtime: Runtime) {}

  private mutate<T>(
    request: SessionRequest,
    key: PermissionKey,
    operation: (tx: Prisma.TransactionClient, access: Access) => Promise<T>,
  ) {
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      access.require(key);
      return operation(tx, access);
    });
  }

  async users(request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (
      !access.allows("admin.users.manage") &&
      !access.allows("admin.permissions.manage") &&
      !(access.administrator && access.allows("admin.logs.view"))
    )
      throw new ForbiddenException();
    const users = await db.user.findMany({
      select: userView,
      orderBy: [{ displayName: "asc" }, { id: "asc" }],
    });
    return users.map(publicUser);
  }

  async groups(request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (
      ![
        "admin.users.manage",
        "admin.groups.manage",
        "admin.permissions.manage",
      ].some((key) => access.allows(key as PermissionKey)) &&
      !(access.administrator && access.allows("admin.logs.view"))
    )
      throw new ForbiddenException();
    return {
      groups: await db.permissionGroup.findMany({
        select: groupView,
        orderBy: { name: "asc" },
      }),
      permissions: permissionCatalog,
    };
  }

  async audit(request: SessionRequest, offset?: number) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.logs.view");
    const items = await db.auditEvent.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...paging(offset, 100),
      include: { actor: { select: { displayName: true } } },
    });
    return offset === undefined ? items : pageResult(items, offset);
  }

  async companionLogs(
    request: SessionRequest,
    id: string,
    offset: number,
    errors: boolean,
  ) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (!access.administrator) throw new ForbiddenException();
    access.require("admin.logs.view");
    const user = await db.user.findUnique({
      where: { id },
      select: { companionLogsEnabled: true },
    });
    if (!user) throw new NotFoundException();
    const items = await db.companionLog.findMany({
      where: {
        userId: id,
        createdAt: { gte: companionLogCutoff() },
        ...(errors && { error: true }),
      },
      orderBy: { id: "desc" },
      ...paging(offset),
      omit: { userId: true, createdAt: true, clientEventId: true },
    });
    return {
      ...pageResult(items, offset),
      enabled: user.companionLogsEnabled,
      retentionDays: companionLogDays,
    };
  }

  setCompanionLogs(request: SessionRequest, id: string, enabled: boolean) {
    return this.mutate(request, "admin.logs.view", async (tx, access) => {
      if (!access.administrator) throw new ForbiddenException();
      const user = await tx.user.findUnique({
        where: { id },
        select: { companionLogsEnabled: true },
      });
      if (!user) throw new NotFoundException();
      if (user.companionLogsEnabled !== enabled) {
        await tx.user.update({
          where: { id },
          data: { companionLogsEnabled: enabled },
        });
        await recordAudit(
          tx,
          request.account.id,
          "account.companion_logs_updated",
          id,
          { enabled },
        );
      }
      return { enabled };
    });
  }

  private async issueInvitation(tx: Prisma.TransactionClient, userId: string) {
    const token = randomToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    await tx.invitation.updateMany({
      where: { userId, usedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.invitation.create({
      data: { userId, tokenHash: tokenHash(token), expiresAt },
    });
    const url = new URL(this.runtime.config.APP_BASE_URL);
    url.hash = "invite=" + token;
    return { invitationUrl: url.href, expiresAt };
  }

  invite(request: SessionRequest, body: z.infer<typeof inviteUserBody>) {
    return this.mutate(request, "admin.users.manage", async (tx, actor) => {
      await assignableGroup(tx, body.groupId, actor);
      const user = await tx.user.create({
        data: {
          email: body.email,
          displayName: body.displayName,
          groupAssignment: { create: { groupId: body.groupId } },
        },
        select: userView,
      });
      const invitation = await this.issueInvitation(tx, user.id);
      await recordAudit(tx, request.account.id, "account.invited", user.id, {
        groupId: body.groupId,
      });
      return { user: publicUser(user), ...invitation };
    });
  }

  reissue(request: SessionRequest, id: string) {
    return this.mutate(request, "admin.users.manage", async (tx, actor) => {
      const current = await managedUser(tx, id, actor);
      if (current.passwordHash) throw new ConflictException();
      if (current.status !== "INVITED")
        await tx.user.update({ where: { id }, data: { status: "INVITED" } });
      const invitation = await this.issueInvitation(tx, id);
      await recordAudit(
        tx,
        request.account.id,
        "account.invitation_reissued",
        id,
      );
      return invitation;
    });
  }

  revokeSessions(request: SessionRequest, id: string) {
    return this.mutate(request, "admin.users.manage", async (tx, actor) => {
      await managedUser(tx, id, actor);
      // Serialize with the user row update performed by login.
      await tx.user.update({ where: { id }, data: { updatedAt: new Date() } });
      const result = await tx.userSession.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await recordAudit(
        tx,
        request.account.id,
        "account.sessions_revoked",
        id,
        { count: result.count },
      );
    });
  }

  editUser(
    request: SessionRequest,
    id: string,
    body: z.infer<typeof accountEditBody>,
  ) {
    return this.mutate(request, "admin.users.manage", async (tx, actor) => {
      const current = await managedUser(tx, id, actor);
      const nextGroup = body.groupId
        ? await assignableGroup(tx, body.groupId, actor)
        : undefined;
      const nextStatus = body.status ?? current.status;
      if (nextStatus === "ACTIVE" && !current.passwordHash)
        throw new ConflictException();

      if (
        current.status === "ACTIVE" &&
        current.groupAssignment?.group.isSystem &&
        (nextStatus !== "ACTIVE" || nextGroup?.isSystem === false)
      ) {
        const another = await tx.user.count({
          where: {
            id: { not: id },
            status: "ACTIVE",
            groupAssignment: { group: { isSystem: true, isArchived: false } },
          },
        });
        if (!another) throw new ConflictException();
      }

      const user = await tx.user.update({
        where: { id },
        data: {
          displayName: body.displayName,
          status: body.status,
          reportsRequireExtension: body.reportsRequireExtension,
          groupAssignment: nextGroup
            ? {
                upsert: {
                  create: { groupId: nextGroup.id },
                  update: { groupId: nextGroup.id, assignedAt: new Date() },
                },
              }
            : undefined,
        },
        select: userView,
      });
      if (body.status && nextStatus !== "ACTIVE") {
        const now = new Date();
        await tx.userSession.updateMany({
          where: { userId: id, revokedAt: null },
          data: { revokedAt: now },
        });
        await tx.apiToken.updateMany({
          where: { userId: id, revokedAt: null },
          data: { revokedAt: now },
        });
        await tx.invitation.updateMany({
          where: { userId: id, usedAt: null, revokedAt: null },
          data: { revokedAt: now },
        });
      }
      await recordAudit(tx, request.account.id, "account.updated", id, {
        status: user.status,
        groupId: user.groupAssignment?.group.id ?? null,
        ...(body.reportsRequireExtension !== undefined && {
          reportsRequireExtension: user.reportsRequireExtension,
        }),
      });
      return publicUser(user);
    });
  }

  createGroup(request: SessionRequest, body: z.infer<typeof groupBody>) {
    return this.mutate(request, "admin.groups.manage", async (tx, actor) => {
      mayManagePrivileges(actor, body.permissions);
      const group = await tx.permissionGroup.create({
        data: {
          name: body.name,
          description: body.description,
          permissions: {
            create: [...new Set(body.permissions)].map((permissionKey) => ({
              permissionKey,
              enabled: true,
            })),
          },
        },
        select: groupView,
      });
      await recordAudit(tx, request.account.id, "group.created", group.id, {
        permissions: body.permissions,
      });
      return group;
    });
  }

  editGroup(
    request: SessionRequest,
    id: string,
    body: z.infer<typeof groupEditBody>,
  ) {
    return this.mutate(request, "admin.groups.manage", async (tx, actor) => {
      const group = await tx.permissionGroup.findUnique({
        where: { id },
        select: groupView,
      });
      if (!group) throw new NotFoundException();
      if (group.isSystem) throw new ForbiddenException();
      mayManagePrivileges(actor, [
        ...group.permissions.map((rule) => rule.permissionKey),
        ...(body.permissions ?? []),
      ]);
      if (body.permissions) {
        await tx.groupPermission.deleteMany({ where: { groupId: id } });
        await tx.groupPermission.createMany({
          data: [...new Set(body.permissions)].map((permissionKey) => ({
            groupId: id,
            permissionKey,
            enabled: true,
          })),
        });
      }
      const updated = await tx.permissionGroup.update({
        where: { id },
        data: {
          name: body.name,
          description: body.description,
          isArchived: body.isArchived,
        },
        select: groupView,
      });
      await recordAudit(tx, request.account.id, "group.updated", id, {
        archived: updated.isArchived,
        permissions: updated.permissions.map((rule) => rule.permissionKey),
      });
      return updated;
    });
  }

  override(
    request: SessionRequest,
    id: string,
    body: z.infer<typeof overrideBody>,
  ) {
    return this.mutate(
      request,
      "admin.permissions.manage",
      async (tx, actor) => {
        await managedUser(tx, id, actor);
        mayManagePrivileges(actor, [body.permission]);
        const scope = body.profileId ? "profile:" + body.profileId : "global";
        if (body.profileId) {
          if (
            ![
              "profiles.view",
              "profiles.edit_custom",
              "profiles.manage_standard",
              "reports.view",
              "reports.view_all",
              "reports.generate_profile",
              "reports.generate_custom_query",
              "api.reports.read",
              "api.reports.generate",
              "api.tasks.read",
              "reports.export",
              "reports.delete",
              "reports.force_refresh",
              "reports.media_regionality",
              "tasks.view_own",
              "tasks.cancel_own",
              ...Object.keys(permissionCatalog).filter((key) =>
                key.startsWith("collection."),
              ),
            ].includes(body.permission)
          )
            throw new ConflictException();
          if (
            !(await tx.profile.findUnique({
              where: { id: body.profileId },
              select: { id: true },
            }))
          )
            throw new NotFoundException();
        }
        const key = { userId: id, permissionKey: body.permission, scope };
        if (body.effect === null) {
          await tx.userPermissionOverride.deleteMany({ where: key });
        } else {
          await tx.userPermissionOverride.upsert({
            where: { userId_permissionKey_scope: key },
            update: { effect: body.effect },
            create: { ...key, effect: body.effect },
          });
        }
        await recordAudit(
          tx,
          request.account.id,
          "account.permission_updated",
          id,
          {
            permission: body.permission,
            scope,
            effect: body.effect,
          },
        );
      },
    );
  }
}

@ApiTags("Administration")
@ApiCookieAuth("session")
@UseGuards(SessionGuard)
@Controller("admin")
export class AdminController {
  constructor(private readonly service: AdminService) {}

  @Get("users")
  users(@Req() request: SessionRequest) {
    return this.service.users(request);
  }

  @Post("users")
  @ApiInput(inviteUserBody)
  invite(@Req() request: SessionRequest, @Body() value: unknown) {
    return this.service.invite(request, input(inviteUserBody, value));
  }

  @Post("users/:id/invitation")
  @HttpCode(200)
  reissue(@Req() request: SessionRequest, @Param("id") id: string) {
    return this.service.reissue(request, input(uuid, id));
  }

  @Post("users/:id/sessions/revoke")
  @HttpCode(204)
  revokeSessions(@Req() request: SessionRequest, @Param("id") id: string) {
    return this.service.revokeSessions(request, input(uuid, id));
  }

  @Patch("users/:id")
  @ApiInput(accountEditBody)
  editUser(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.editUser(
      request,
      input(uuid, id),
      input(accountEditBody, value),
    );
  }

  @Put("users/:id/permission")
  @HttpCode(204)
  @ApiInput(overrideBody)
  override(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.override(
      request,
      input(uuid, id),
      input(overrideBody, value),
    );
  }

  @Get("groups")
  groups(@Req() request: SessionRequest) {
    return this.service.groups(request);
  }

  @Get("users/:id/companion-logs")
  companionLogs(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("offset") offset?: string,
    @Query("errors") errors?: string,
  ) {
    return this.service.companionLogs(
      request,
      input(uuid, id),
      optionalOffset(offset) ?? 0,
      errors === "1",
    );
  }

  @Put("users/:id/companion-logs")
  @ApiInput(companionLogSettings)
  setCompanionLogs(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.setCompanionLogs(
      request,
      input(uuid, id),
      input(companionLogSettings, value).enabled,
    );
  }

  @Post("groups")
  @ApiInput(groupBody)
  createGroup(@Req() request: SessionRequest, @Body() value: unknown) {
    return this.service.createGroup(request, input(groupBody, value));
  }

  @Patch("groups/:id")
  @ApiInput(groupEditBody)
  editGroup(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.editGroup(
      request,
      input(uuid, id),
      input(groupEditBody, value),
    );
  }

  @Get("audit")
  audit(@Req() request: SessionRequest, @Query("offset") offset?: string) {
    return this.service.audit(request, optionalOffset(offset));
  }
}
