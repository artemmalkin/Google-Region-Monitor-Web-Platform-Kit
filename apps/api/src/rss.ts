import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";
import { isGoogleNewsUrl } from "../../../browser-extension/rss-url.mjs";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  mediaCountry,
  mediaDomain,
  socialMediaHost,
  sealMediaSecret,
} from "../../../packages/core/src/media-regionality";
import { rssCountries } from "../../../packages/core/src/rss/countries";
import {
  publicRssProxy,
  readRssProxy,
  rssProxyId,
  rssProxyInput,
  singleRssProxy,
  testRssProxy,
} from "../../../packages/core/src/rss/proxy";
import {
  feedTransport,
  RssProxyFailure,
  type FeedRequest,
} from "../../../packages/core/src/rss/network";
import { probeRssUrl } from "../../../packages/core/src/rss/probe";
import {
  browserRssProbe,
  countRssBrowsers,
  readRssBrowserSettings,
  rssBrowserInput,
  rssBrowserSettingsId,
} from "../../../packages/core/src/rss/browser";
import { readRssTraffic } from "../../../packages/core/src/rss/traffic";
import { rssSettings } from "../../../packages/core/src/rss/refresh";
import {
  rssActivity,
  rssFeedArticles,
  rssFeedTelemetry,
} from "../../../packages/core/src/rss/status";
import {
  defaultRssSettings,
  rssCountryInput,
  rssFeedChange,
  rssFeedInput,
  rssSettingsId,
  rssSettingsInput,
  rssUrlInput,
  rssUrlsInput,
} from "../../../packages/core/src/rss/settings";
import { readAccess } from "./access";
import { ApiInput, input, uuid } from "./inputs";
import { optionalOffset, pageResult, paging } from "./pagination";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const feedProbeInput = z.strictObject({
  url: rssUrlInput,
  route: z.enum(["direct", "proxy", "both", "extension", "all"]),
  port: z.int().min(1).max(65535).optional(),
});

@Controller("admin/rss")
@UseGuards(SessionGuard)
export class RssController {
  constructor(private readonly runtime: Runtime) {}

  private async access(request: SessionRequest) {
    (
      await readAccess(
        this.runtime.database,
        request.account.id,
        request.sessionId,
      )
    ).require("admin.settings.manage");
  }

  @Get("status")
  async status(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (!access.allows("admin.settings.manage"))
      access.require("admin.system_monitor.view");
    return rssActivity(db);
  }

  @Get("traffic")
  async traffic(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (!access.allows("admin.settings.manage"))
      access.require("admin.system_monitor.view");
    return readRssTraffic(db);
  }

  @Get("browser")
  async browser(@Req() request: SessionRequest) {
    await this.access(request);
    const db = this.runtime.database;
    const settings = await readRssBrowserSettings(db);
    return { ...settings, online: await countRssBrowsers(db, settings) };
  }

  @Put("browser")
  @ApiInput(rssBrowserInput)
  async updateBrowser(@Req() request: SessionRequest, @Body() value: unknown) {
    await this.access(request);
    const data = input(rssBrowserInput, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      await tx.rssBrowserSettings.upsert({
        where: { id: rssBrowserSettingsId },
        create: { id: rssBrowserSettingsId, ...data },
        update: data,
      });
      if (!data.enabled) {
        const now = new Date();
        await tx.rssBrowserJob.updateMany({
          where: { expiresAt: { gt: now }, completedAt: null },
          data: { expiresAt: now },
        });
      }
      await recordAudit(
        tx,
        request.account.id,
        "rss.browser_settings_updated",
        rssBrowserSettingsId,
        data,
      );
      return data;
    });
  }

  @Get("browser/users")
  async browserUsers(
    @Req() request: SessionRequest,
    @Query("offset") offset?: string,
    @Query("q") raw?: string,
  ) {
    await this.access(request);
    const start = optionalOffset(offset) ?? 0;
    const q = input(z.string().trim().max(100), raw ?? "");
    const rows = await this.runtime.database.user.findMany({
      where: {
        status: { in: ["ACTIVE", "BLOCKED", "DISABLED"] },
        ...(q && {
          OR: [
            { displayName: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
          ],
        }),
      },
      orderBy: [{ displayName: "asc" }, { id: "asc" }],
      ...paging(start),
      select: {
        id: true,
        displayName: true,
        email: true,
        status: true,
        rssBrowserEnabled: true,
      },
    });
    return pageResult(rows, start);
  }

  @Put("browser/users/:id")
  async browserUser(
    @Req() request: SessionRequest,
    @Param("id") rawId: string,
    @Body() value: unknown,
  ) {
    await this.access(request);
    const id = input(uuid, rawId);
    const { enabled } = input(
      z.strictObject({ enabled: z.boolean().nullable() }),
      value,
    );
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const updated = await tx.user.updateMany({
        where: { id },
        data: { rssBrowserEnabled: enabled },
      });
      if (!updated.count) throw new NotFoundException();
      if (enabled === false) {
        const now = new Date();
        await tx.rssBrowserJob.updateMany({
          where: { userId: id, expiresAt: { gt: now }, completedAt: null },
          data: { expiresAt: now },
        });
      }
      await recordAudit(
        tx,
        request.account.id,
        "rss.browser_user_updated",
        id,
        { enabled },
      );
      return { enabled };
    });
  }

  @Get("proxy")
  async proxy(@Req() request: SessionRequest) {
    await this.access(request);
    return publicRssProxy(await readRssProxy(this.runtime.database));
  }

  @Put("proxy")
  @ApiInput(rssProxyInput)
  async updateProxy(@Req() request: SessionRequest, @Body() value: unknown) {
    await this.access(request);
    const { password, clearPassword, ...controls } = input(
      rssProxyInput,
      value,
    );
    const encrypted = password
      ? await sealMediaSecret(this.runtime.config.DATABASE_URL, password)
      : undefined;
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const previous = await tx.rssProxySettings.findUnique({
        where: { id: rssProxyId },
        select: { host: true, username: true, protocol: true },
      });
      const sameCredentials =
        previous?.host === controls.host &&
        previous.username === controls.username &&
        previous.protocol === controls.protocol;
      const secret =
        encrypted ??
        (clearPassword || !controls.username || !sameCredentials
          ? null
          : undefined);
      const saved = await tx.rssProxySettings.upsert({
        where: { id: rssProxyId },
        create: { id: rssProxyId, ...controls, password: secret },
        update: { ...controls, password: secret, revision: { increment: 1 } },
      });
      await recordAudit(
        tx,
        request.account.id,
        "rss.proxy_updated",
        rssProxyId,
        {
          mode: controls.mode,
          firstPort: controls.firstPort,
          lastPort: controls.lastPort,
        },
      );
      return publicRssProxy(saved);
    });
  }

  @Post("proxy/test")
  async testProxy(@Req() request: SessionRequest, @Body() value: unknown) {
    await this.access(request);
    const { port } = input(
      z.strictObject({ port: z.int().min(1).max(65535).optional() }),
      value,
    );
    const settings = await readRssProxy(this.runtime.database);
    const chosen = port ?? settings?.firstPort;
    if (
      !settings?.host ||
      chosen === undefined ||
      chosen < settings.firstPort ||
      chosen > settings.lastPort
    )
      throw new BadRequestException();
    return testRssProxy(
      settings,
      this.runtime.config.DATABASE_URL,
      chosen,
      AbortSignal.timeout(12_000),
    );
  }

  @Post("feeds/test")
  @HttpCode(200)
  @ApiInput(feedProbeInput)
  async testFeed(@Req() request: SessionRequest, @Body() value: unknown) {
    await this.access(request);
    const { url, route, port } = input(feedProbeInput, value);
    const db = this.runtime.database;
    const googleNews = isGoogleNewsUrl(url);
    const routes: ("direct" | "extension" | "proxy")[] = googleNews
      ? ["proxy"]
      : route === "all"
        ? ["direct", "extension", "proxy"]
        : route === "both"
          ? ["direct", "proxy"]
          : [route];
    const proxy =
      routes.includes("direct") || routes.includes("proxy")
        ? await readRssProxy(db)
        : null;
    const chosen = port ?? proxy?.firstPort;
    if (
      routes.includes("proxy") &&
      ((!googleNews && route !== "all" && !proxy?.host) ||
        (port !== undefined &&
          (!proxy?.host || port < proxy.firstPort || port > proxy.lastPort)))
    )
      throw new BadRequestException();

    return Promise.all(
      routes.map(async (kind) => {
        let transport: FeedRequest;
        if (kind === "direct")
          transport = feedTransport({ timeoutMs: proxy?.timeoutMs });
        else if (kind === "extension")
          transport = browserRssProbe(db, await readRssBrowserSettings(db));
        else if (proxy?.host && chosen !== undefined)
          transport = singleRssProxy(
            proxy,
            this.runtime.config.DATABASE_URL,
            chosen,
          );
        else
          transport = async () => {
            throw new RssProxyFailure("RSS_PROXY_UNAVAILABLE");
          };
        return {
          route: kind,
          port: kind === "proxy" && proxy?.host ? (chosen ?? null) : null,
          ...(await probeRssUrl(
            url,
            transport,
            AbortSignal.timeout(kind === "extension" ? 30_000 : 15_000),
          )),
        };
      }),
    );
  }

  @Get("feeds/:domain/articles")
  async articles(@Req() request: SessionRequest, @Param("domain") raw: string) {
    await this.access(request);
    return rssFeedArticles(this.runtime.database, input(mediaDomain, raw));
  }

  @Get()
  async settings(@Req() request: SessionRequest) {
    await this.access(request);
    const db = this.runtime.database;
    const [settings, countries] = await Promise.all([
      rssSettings(db),
      rssCountries(db),
    ]);
    return { settings, countries };
  }

  @Put()
  @ApiInput(rssSettingsInput)
  async update(@Req() request: SessionRequest, @Body() value: unknown) {
    await this.access(request);
    const data = input(rssSettingsInput, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const old = await tx.rssSettings.findUnique({
        where: { id: rssSettingsId },
      });
      const saved = await tx.rssSettings.upsert({
        where: { id: rssSettingsId },
        create: { id: rssSettingsId, ...data },
        update: data,
      });
      if (
        (old?.intervalMins ?? defaultRssSettings.intervalMins) !==
        data.intervalMins
      ) {
        await tx.$executeRaw`
          UPDATE "RssFeed"
          SET "nextAt" = greatest(now(), "successAt" + ${data.intervalMins}::int * interval '1 minute')
          WHERE enabled AND "intervalMins" IS NULL AND lease IS NULL
            AND "successAt" IS NOT NULL AND "lastError" IS NULL
        `;
      }
      await recordAudit(
        tx,
        request.account.id,
        "rss.settings_updated",
        rssSettingsId,
      );
      return saved;
    });
  }

  @Put("countries/:code")
  @ApiInput(rssCountryInput)
  async country(
    @Req() request: SessionRequest,
    @Param("code") code: string,
    @Body() value: unknown,
  ) {
    await this.access(request);
    const country = input(mediaCountry, code);
    const { enabled } = input(rssCountryInput, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      if (enabled === null)
        await tx.rssCountry.deleteMany({ where: { country } });
      else
        await tx.rssCountry.upsert({
          where: { country },
          create: { country, enabled },
          update: { enabled },
        });
      if (enabled === true) {
        await tx.rssFeed.updateMany({
          where: {
            source: { country },
            lease: null,
            OR: [{ lastError: null }, { lastError: { not: "HTTP_429" } }],
          },
          data: { nextAt: new Date() },
        });
      }
      await recordAudit(
        tx,
        request.account.id,
        "rss.country_updated",
        country,
        { enabled },
      );
      return { country, enabled };
    });
  }

  @Get("feeds")
  async feeds(
    @Req() request: SessionRequest,
    @Query("offset") offset?: string,
    @Query("q") raw?: string,
    @Query("country") code?: string,
  ) {
    await this.access(request);
    const start = optionalOffset(offset) ?? 0;
    const q = input(z.string().trim().max(253), raw ?? "").toLowerCase();
    const country = code ? input(mediaCountry, code) : undefined;
    const rows = await this.runtime.database.mediaDomain.findMany({
      where: {
        kind: "media",
        country: country ?? { not: null },
        ...(q && { domain: { contains: q } }),
      },
      orderBy: { domain: "asc" },
      ...paging(start),
      select: {
        domain: true,
        country: true,
        rss: {
          select: {
            url: true,
            additionalUrls: true,
            endpointErrors: true,
            usingAggregator: true,
            enabled: true,
            manual: true,
            intervalMins: true,
            ...rssFeedTelemetry,
            _count: { select: { articles: true } },
          },
        },
      },
    });
    return pageResult(rows, start);
  }

  @Put("feeds/:domain")
  @ApiInput(rssFeedInput)
  async feed(
    @Req() request: SessionRequest,
    @Param("domain") raw: string,
    @Body() value: unknown,
  ) {
    await this.access(request);
    const domain = input(mediaDomain, raw);
    const { url, urls, enabled, intervalMins } = input(rssFeedInput, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const source = await tx.mediaDomain.findFirst({
        where: { domain, kind: "media", country: { not: null } },
        select: { domain: true },
      });
      if (!source || socialMediaHost(domain)) throw new NotFoundException();
      // Keep interval edits separate from the worker's lease and feed discovery.
      await tx.$queryRaw`SELECT domain FROM "RssFeed" WHERE domain = ${domain} FOR UPDATE`;
      const previous = await tx.rssFeed.findUnique({ where: { domain } });
      const change = rssFeedChange(
        urls ?? rssUrlsInput.parse(url ? [url] : []),
      );
      const addressChanged =
        !previous ||
        previous.manual !== change.manual ||
        (change.manual &&
          (previous.url !== change.url ||
            previous.additionalUrls.length !== change.additionalUrls.length ||
            previous.additionalUrls.some(
              (address, index) => address !== change.additionalUrls[index],
            )));
      const intervalChanged =
        intervalMins !== undefined && intervalMins !== previous?.intervalMins;
      let nextAt: Date | undefined;
      if (!addressChanged && previous && enabled && !previous.lastError) {
        if (!previous.enabled) nextAt = new Date();
        else if (intervalChanged && !previous.lease && previous.successAt) {
          const minutes = intervalMins ?? (await rssSettings(tx)).intervalMins;
          nextAt = new Date(
            Math.max(
              Date.now(),
              previous.successAt.getTime() + minutes * 60_000,
            ),
          );
        }
      }
      const data = {
        enabled,
        ...(intervalMins !== undefined && { intervalMins }),
        ...(addressChanged && change),
        ...(previous?.enabled && !enabled && { lease: null, phase: null }),
        ...(nextAt && { nextAt }),
      };
      const saved = await tx.rssFeed.upsert({
        where: { domain },
        create: { domain, ...data },
        update: data,
        select: {
          domain: true,
          enabled: true,
          url: true,
          additionalUrls: true,
          manual: true,
          intervalMins: true,
        },
      });
      await recordAudit(tx, request.account.id, "rss.feed_updated", domain, {
        enabled,
        manual: saved.manual,
        intervalMins: saved.intervalMins,
      });
      return saved;
    });
  }
}
