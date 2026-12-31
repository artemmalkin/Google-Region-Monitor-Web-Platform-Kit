import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth } from "@nestjs/swagger";
import { z } from "zod";
import { identityLock } from "../../../packages/core/src/access";
import { readAccess } from "./access";
import { companionScope } from "./companion";
import { ApiInput, input, uuid } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const heartbeat = z.strictObject({
  tabId: uuid,
  page: z.enum([
    "catalog",
    "security",
    "tasks",
    "reports",
    "my-reports",
    "integration",
    "schedules",
    "admin",
    "operations",
    "daily-links",
    "extension",
    "notifications",
  ]),
  sequence: z.number().int().min(1).max(2147483647),
  focused: z.boolean(),
  active: z.boolean(),
});
const recentMs = 90_000;
const idleMs = 300_000;

@Controller()
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class PresenceController {
  constructor(private readonly runtime: Runtime) {}

  @Post("account/presence")
  @HttpCode(204)
  @ApiInput(heartbeat)
  pulse(@Req() request: SessionRequest, @Body() value: unknown) {
    const body = input(heartbeat, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      await readAccess(tx, request.account.id, request.sessionId);
      const now = new Date();
      const sessionId = request.sessionId;
      const { tabId, page, sequence, focused, active } = body;
      const where = { sessionId_tabId: { sessionId, tabId } };
      const previous = await tx.presenceTab.findUnique({ where });
      if (previous && previous.sequence >= sequence) return;
      if (!previous) {
        const tabs = await tx.presenceTab.count({
          where: {
            sessionId,
            lastSeenAt: { gte: new Date(now.getTime() - recentMs) },
          },
        });
        if (tabs >= 20) return;
      }
      const changedPage =
        previous?.page !== page ||
        previous.lastSeenAt.getTime() < now.getTime() - recentMs;
      const state = {
        page,
        sequence,
        focused,
        pageSince: changedPage ? now : previous.pageSince,
        lastSeenAt: now,
        lastActiveAt:
          focused && active ? now : (previous?.lastActiveAt ?? new Date(0)),
      };
      await tx.presenceTab.upsert({
        where,
        create: { sessionId, tabId, ...state },
        update: state,
      });
      await tx.$executeRaw`UPDATE "User" SET "lastSeenAt" = ${now} WHERE id = ${request.account.id}::uuid`;
    });
  }

  @Get("admin/presence")
  async overview(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.presence.view");
    const now = new Date();
    const cutoff = new Date(now.getTime() - recentMs);
    const deviceCutoff = new Date(now.getTime() - 30 * 86_400_000);
    const accounts = await db.user.findMany({
      where: { status: { in: ["ACTIVE", "BLOCKED", "DISABLED"] } },
      select: {
        id: true,
        displayName: true,
        lastSeenAt: true,
        lastLoginAt: true,
        status: true,
        apiTokens: {
          where: {
            revokedAt: null,
            expiresAt: { gt: now },
            user: { status: "ACTIVE" },
            scopes: { hasSome: [companionScope, "daily_links.view"] },
            lastCompanionSeenAt: { not: null },
          },
          select: {
            id: true,
            lastCompanionSeenAt: true,
            companionBrowsers: {
              where: { lastSeenAt: { gte: deviceCutoff } },
              select: { clientId: true, version: true, lastSeenAt: true },
              orderBy: { lastSeenAt: "desc" },
              take: 20,
            },
          },
          orderBy: { lastCompanionSeenAt: "desc" },
        },
        sessions: {
          where: {
            revokedAt: null,
            expiresAt: { gt: now },
            user: { status: "ACTIVE" },
          },
          select: {
            createdAt: true,
            presence: {
              where: { lastSeenAt: { gte: cutoff } },
              orderBy: { lastActiveAt: "desc" },
            },
          },
        },
      },
      orderBy: [{ displayName: "asc" }, { id: "asc" }],
    });
    const accountsWithPresence = accounts.map(
      ({
        sessions,
        apiTokens,
        status,
        lastSeenAt,
        lastLoginAt,
        ...account
      }) => {
        const lastCompanionSeenAt = apiTokens[0]?.lastCompanionSeenAt ?? null;
        const tabs = sessions.flatMap((session) =>
          session.presence.map((tab) => ({
            tabId: tab.tabId,
            page: tab.page,
            status:
              tab.focused && now.getTime() - tab.lastActiveAt.getTime() < idleMs
                ? "online"
                : "idle",
            pageSeconds: Math.floor(
              (now.getTime() - tab.pageSince.getTime()) / 1000,
            ),
            sessionSeconds: Math.floor(
              (now.getTime() - session.createdAt.getTime()) / 1000,
            ),
            lastSeenAt: tab.lastSeenAt,
          })),
        );
        return {
          ...account,
          accountStatus: status,
          companionOnline: Boolean(
            lastCompanionSeenAt && lastCompanionSeenAt >= cutoff,
          ),
          lastCompanionSeenAt,
          browsers: apiTokens
            .flatMap((token) =>
              token.companionBrowsers.map(
                ({ clientId, version, lastSeenAt: seen }) => ({
                  id: token.id + ":" + clientId,
                  version,
                  lastSeenAt: seen,
                  online: seen >= cutoff,
                }),
              ),
            )
            .sort((a, b) => +b.lastSeenAt - +a.lastSeenAt),
          status: tabs.some((tab) => tab.status === "online")
            ? "online"
            : tabs.length
              ? "idle"
              : "offline",
          lastVisit:
            lastSeenAt && lastLoginAt && lastLoginAt > lastSeenAt
              ? lastLoginAt
              : (lastSeenAt ?? lastLoginAt),
          tabs,
        };
      },
    );
    return {
      onlineCount: accountsWithPresence.filter(
        (account) => account.status === "online",
      ).length,
      companionOnlineCount: accountsWithPresence.filter(
        ({ companionOnline }) => companionOnline,
      ).length,
      accounts: accountsWithPresence,
    };
  }
}
