import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  mediaCountry,
  mediaDomain,
  socialMediaHost,
} from "../../../packages/core/src/media-regionality";
import { rssCountries } from "../../../packages/core/src/rss/countries";
import { rssSettings } from "../../../packages/core/src/rss/refresh";
import {
  rssActivity,
  rssFeedArticles,
  rssFeedTelemetry,
} from "../../../packages/core/src/rss/status";
import {
  rssCountryInput,
  rssFeedInput,
  rssSettingsId,
  rssSettingsInput,
} from "../../../packages/core/src/rss/settings";
import { readAccess } from "./access";
import { ApiInput, input } from "./inputs";
import { optionalOffset, pageResult, paging } from "./pagination";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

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
      if (old && old.intervalMins !== data.intervalMins) {
        await tx.rssFeed.updateMany({
          where: { lease: null, successAt: { not: null }, lastError: null },
          data: { nextAt: new Date() },
        });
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
            enabled: true,
            manual: true,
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
    const { url, enabled } = input(rssFeedInput, value);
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
      const address = url ? new URL(url) : null;
      if (address) address.hash = "";
      const data = {
        enabled,
        manual: Boolean(url),
        url: address?.href ?? null,
        nextAt: new Date(),
        lastError: null,
        failures: 0,
        lease: null,
        phase: null,
        scanStartedAt: null,
        etag: null,
        lastModified: null,
      };
      await tx.rssFeed.upsert({
        where: { domain },
        create: { domain, ...data },
        update: data,
      });
      await recordAudit(tx, request.account.id, "rss.feed_updated", domain, {
        enabled,
        manual: data.manual,
      });
      return { domain, enabled, url: data.url, manual: data.manual };
    });
  }
}
