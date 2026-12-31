import { Body, Controller, Get, Put, Req, UseGuards } from "@nestjs/common";
import { ApiCookieAuth } from "@nestjs/swagger";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  gotoPolicyInput,
  readGotoPolicy,
  writeGotoPolicy,
} from "../../../packages/core/src/goto-policy";
import { readAccess } from "./access";
import { ApiInput, input } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

@Controller("admin/goto-policy")
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class GotoPolicyController {
  constructor(private readonly runtime: Runtime) {}

  @Get()
  async get(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.settings.manage");
    return readGotoPolicy(db);
  }

  @Put()
  @ApiInput(gotoPolicyInput)
  update(@Req() request: SessionRequest, @Body() value: unknown) {
    const policy = input(gotoPolicyInput, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      access.require("admin.settings.manage");
      const saved = await writeGotoPolicy(tx, policy);
      await recordAudit(
        tx,
        request.account.id,
        "reports.goto_policy_updated",
        "goto",
        saved,
      );
      return saved;
    });
  }
}
