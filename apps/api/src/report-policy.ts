import { Body, Controller, Get, Put, Req, UseGuards } from "@nestjs/common";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  readReportPolicy,
  reportPolicyInput,
} from "../../../packages/core/src/report-retention";
import { readAccess } from "./access";
import { ApiInput, input } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

@Controller("admin/report-policy")
@UseGuards(SessionGuard)
export class ReportPolicyController {
  constructor(private readonly runtime: Runtime) {}

  @Get()
  async get(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.report_retention.manage");
    return this.policyWithRelevance();
  }

  @Put()
  @ApiInput(reportPolicyInput)
  async update(@Req() request: SessionRequest, @Body() value: unknown) {
    const body = input(reportPolicyInput, value);
    await this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      access.require("admin.report_retention.manage");
      await tx.reportPolicy.upsert({
        where: { id: "reports" },
        create: { id: "reports", ...body },
        update: body,
      });
      await recordAudit(
        tx,
        request.account.id,
        "reports.retention_updated",
        "reports",
        body,
      );
    });
    return this.policyWithRelevance();
  }

  private async policyWithRelevance() {
    const db = this.runtime.database;
    const policy = await readReportPolicy(db);
    if (!policy.relevanceEnabled) return policy;
    const [examples, last] = await Promise.all([
      db.reportRelevanceExample.count(),
      db.reportVersion.findFirst({
        where: { relevanceRankedAt: { not: null } },
        orderBy: { relevanceRankedAt: "desc" },
        select: { relevanceRankedAt: true },
      }),
    ]);
    return {
      ...policy,
      relevance: { examples, lastRankedAt: last?.relevanceRankedAt ?? null },
    };
  }
}
