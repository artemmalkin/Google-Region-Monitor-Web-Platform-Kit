import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import { readAccess } from "./access";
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
          select: { id: true, title: true, body: true, createdAt: true },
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
