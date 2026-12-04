import { optionalOffset, pageResult, paging } from "./pagination";
import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { ApiCookieAuth } from "@nestjs/swagger";
import { costSummary } from "../../../packages/core/src/collection/costs";
import { readAccess } from "./access";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const logView = {
  requestId: true,
  apiTokenId: true,
  method: true,
  pathTemplate: true,
  statusCode: true,
  durationMs: true,
  createdAt: true,
} as const;

@Controller()
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class UsageController {
  constructor(private readonly runtime: Runtime) {}

  @Get("account/usage")
  async own(
    @Req() request: SessionRequest,
    @Query("offset") rawOffset?: string,
  ) {
    const offset = optionalOffset(rawOffset);
    const db = this.runtime.database;
    const userId = request.account.id;
    const [costs, requests] = await Promise.all([
      costSummary(db, userId),
      db.apiRequestLog.findMany({
        where: { token: { userId } },
        select: logView,
        orderBy: [{ createdAt: "desc" }, { requestId: "desc" }],
        ...paging(offset, 50),
      }),
    ]);
    if (offset === undefined) return { costs, requests };
    const page = pageResult(requests, offset);
    return { costs, requests: page.items, nextOffset: page.nextOffset };
  }

  @Get("admin/costs")
  async costs(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.costs.view");
    return costSummary(db);
  }

  @Get("admin/api-requests")
  async requests(
    @Req() request: SessionRequest,
    @Query("offset") rawOffset?: string,
  ) {
    const offset = optionalOffset(rawOffset);
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.logs.view");
    const items = await db.apiRequestLog.findMany({
      select: { ...logView, ipAddress: true },
      orderBy: [{ createdAt: "desc" }, { requestId: "desc" }],
      ...paging(offset, 100),
    });
    return offset === undefined ? items : pageResult(items, offset);
  }
}
