import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readReportPolicy } from "../../../packages/core/src/report-retention";
import { markVisits } from "../../../packages/core/src/report-visits";
import { input } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const key = z.string().regex(/^[0-9a-f]{64}$/);
const receiptSchema = z.strictObject({
  keys: z.array(key).min(1).max(2),
  signature: key,
  expires: z.number().int().positive(),
});

export function signVisit(secret: string, keys: string[], expires: number) {
  return createHmac("sha256", secret)
    .update(JSON.stringify([keys, expires]))
    .digest("hex");
}

@Controller("account/report-visits")
@UseGuards(SessionGuard)
export class ReportVisitController {
  constructor(private readonly runtime: Runtime) {}

  @Post()
  @HttpCode(204)
  async mark(@Req() request: SessionRequest, @Body() value: unknown) {
    const { keys, signature, expires } = input(receiptSchema, value);
    if (expires < Date.now()) throw new ForbiddenException();
    const db = this.runtime.database;
    const session = await db.userSession.findFirst({
      where: {
        id: request.sessionId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { tokenHash: true },
    });
    if (
      !session ||
      !timingSafeEqual(
        Buffer.from(signature, "hex"),
        Buffer.from(signVisit(session.tokenHash, keys, expires), "hex"),
      )
    )
      throw new ForbiddenException();
    const { visitDays } = await readReportPolicy(db);
    await markVisits(this.runtime.redis, keys, visitDays);
  }
}
