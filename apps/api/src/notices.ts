import {
  Body,
  Controller,
  Delete,
  NotFoundException,
  Param,
  Patch,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import { readAccess, type Access } from "./access";
import { ApiInput, input, uuid } from "./inputs";
import { optionalOffset, pageResult, paging } from "./pagination";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const contents = {
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(4000),
};
const sendBody = z.discriminatedUnion("audience", [
  z.strictObject({ ...contents, audience: z.literal("everyone") }),
  z.strictObject({
    ...contents,
    audience: z.literal("selected"),
    userIds: z.array(uuid).min(1).max(500),
  }),
]);
const readBody = z.strictObject({ id: uuid.optional() });

const editBody = z.strictObject(contents);
const noticeFields = {
  id: true,
  title: true,
  body: true,
  createdAt: true,
  editedAt: true,
} satisfies Prisma.SiteNoticeSelect;

function sentScope(
  access: Access,
  userId: string,
): Prisma.SiteNoticeWhereInput {
  access.require("admin.notices.send");
  return access.administrator ? {} : { authorId: userId };
}

@Controller("notices")
@UseGuards(SessionGuard)
export class NoticesController {
  constructor(private readonly runtime: Runtime) {}

  @Get()
  async list(
    @Req() request: SessionRequest,
    @Query("offset") rawOffset?: string,
  ) {
    const userId = request.account.id;
    const offset = optionalOffset(rawOffset) ?? 0;
    const rows = await this.runtime.database.noticeRecipient.findMany({
      where: { userId },
      orderBy: [{ notice: { createdAt: "desc" } }, { noticeId: "desc" }],
      select: {
        readAt: true,
        notice: {
          select: noticeFields,
        },
      },
      ...paging(offset),
    });
    return pageResult(
      rows.map(({ notice, readAt }) => ({ ...notice, readAt })),
      offset,
    );
  }

  @Get("unread")
  async unread(@Req() request: SessionRequest) {
    return {
      count: await this.runtime.database.noticeRecipient.count({
        where: { userId: request.account.id, readAt: null },
      }),
    };
  }

  @Post("read")
  @HttpCode(204)
  @ApiInput(readBody)
  async read(@Req() request: SessionRequest, @Body() value: unknown) {
    const { id } = input(readBody, value);
    await this.runtime.database.noticeRecipient.updateMany({
      where: { userId: request.account.id, noticeId: id, readAt: null },
      data: { readAt: new Date() },
    });
  }

  @Get("recipients")
  async recipients(
    @Req() request: SessionRequest,
    @Query("q") raw?: string,
    @Query("offset") rawOffset?: string,
  ) {
    const db = this.runtime.database;
    (await readAccess(db, request.account.id, request.sessionId)).require(
      "admin.notices.send",
    );
    const q = input(z.string().trim().max(100), raw ?? "");
    const offset = optionalOffset(rawOffset) ?? 0;
    const rows = await db.user.findMany({
      where: {
        ...(q && {
          OR: [
            { displayName: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
          ],
        }),
      },
      orderBy: [{ displayName: "asc" }, { id: "asc" }],
      select: { id: true, displayName: true, email: true },
      ...paging(offset),
    });
    return pageResult(rows, offset);
  }

  @Get("sent")
  async sent(
    @Req() request: SessionRequest,
    @Query("offset") rawOffset?: string,
  ) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    const offset = optionalOffset(rawOffset) ?? 0;
    const rows = await db.siteNotice.findMany({
      where: sentScope(access, userId),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        ...noticeFields,
        author: { select: { displayName: true } },
        _count: { select: { recipients: true } },
      },
      ...paging(offset),
    });
    return pageResult(
      rows.map(({ _count, author, ...notice }) => ({
        ...notice,
        authorName: author?.displayName ?? null,
        recipientCount: _count.recipients,
      })),
      offset,
    );
  }

  private manage(
    request: SessionRequest,
    id: string,
    operation: (
      tx: Prisma.TransactionClient,
      notice: { title: string; body: string },
    ) => Promise<void>,
  ) {
    const userId = request.account.id;
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(tx, userId, request.sessionId);
      const notice = await tx.siteNotice.findFirst({
        where: { id, ...sentScope(access, userId) },
        select: { title: true, body: true },
      });
      if (!notice) throw new NotFoundException();
      await operation(tx, notice);
    });
  }

  @Patch(":id")
  @HttpCode(204)
  @ApiInput(editBody)
  async edit(
    @Req() request: SessionRequest,
    @Param("id") rawId: string,
    @Body() value: unknown,
  ) {
    const id = input(uuid, rawId);
    const fields = input(editBody, value);
    await this.manage(request, id, async (tx, previous) => {
      if (previous.title === fields.title && previous.body === fields.body)
        return;
      await tx.siteNotice.update({
        where: { id },
        data: { ...fields, editedAt: new Date() },
      });
      await tx.noticeRecipient.updateMany({
        where: { noticeId: id, readAt: { not: null } },
        data: { readAt: null },
      });
      await recordAudit(tx, request.account.id, "notices.edited", id);
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() request: SessionRequest, @Param("id") rawId: string) {
    const id = input(uuid, rawId);
    await this.manage(request, id, async (tx) => {
      await tx.siteNotice.delete({ where: { id } });
      await recordAudit(tx, request.account.id, "notices.deleted", id);
    });
  }

  @Post()
  @ApiInput(sendBody)
  async send(@Req() request: SessionRequest, @Body() value: unknown) {
    const body = input(sendBody, value);
    const userId = request.account.id;
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, userId, request.sessionId)).require(
        "admin.notices.send",
      );
      const users = await tx.user.findMany({
        where: {
          ...(body.audience === "selected" && { id: { in: body.userIds } }),
        },
        select: { id: true },
      });
      if (!users.length) return { count: 0 };
      const notice = await tx.siteNotice.create({
        data: {
          authorId: userId,
          title: body.title,
          body: body.body,
          recipients: {
            createMany: { data: users.map(({ id }) => ({ userId: id })) },
          },
        },
        select: { id: true },
      });
      await recordAudit(tx, userId, "notices.sent", notice.id, {
        count: users.length,
        audience: body.audience,
      });
      return { count: users.length };
    });
  }
}
