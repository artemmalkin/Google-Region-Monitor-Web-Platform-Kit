import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  countryFromMediaDomain,
  infinityEndpoint,
  mediaCacheInput,
  mediaDomain,
  mediaProviderInput,
  mediaSettingsId,
  mediaSettingsInput,
  mediaWriteLock,
  sealMediaSecret,
  socialMediaHost,
} from "../../../packages/core/src/media-regionality";
import { readAccess } from "./access";
import { ApiInput, input, uuid } from "./inputs";
import { optionalOffset, pageResult, paging } from "./pagination";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const providerView = {
  id: true,
  name: true,
  kind: true,
  endpoint: true,
  model: true,
  enabled: true,
  viaProxy: true,
  priority: true,
  lastError: true,
  nextAt: true,
} as const;

@Controller("admin/media-regionality")
@UseGuards(SessionGuard)
export class MediaRegionalityController {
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

  @Get()
  async settings(@Req() request: SessionRequest) {
    await this.access(request);
    const db = this.runtime.database;
    const [raw, providers] = await Promise.all([
      db.mediaSettings.findUnique({ where: { id: mediaSettingsId } }),
      db.mediaProvider.findMany({
        select: providerView,
        orderBy: [{ priority: "asc" }, { id: "asc" }],
      }),
    ]);
    const settings = raw
      ? {
          enabled: raw.enabled,
          automatic: raw.automatic,
          batchSize: raw.batchSize,
          strategy: raw.strategy,
          proxyHost: raw.proxyHost,
          proxyUser: raw.proxyUser,
          proxyFirst: raw.proxyFirst,
          proxyLast: raw.proxyLast,
          hasProxyPassword: raw.proxySecret !== null,
        }
      : {
          enabled: false,
          automatic: false,
          batchSize: 20,
          strategy: "available",
          proxyHost: "",
          proxyUser: "",
          proxyFirst: 10000,
          proxyLast: 10999,
          hasProxyPassword: false,
        };
    return { settings, providers };
  }

  @Put()
  @ApiInput(mediaSettingsInput)
  async updateSettings(@Req() request: SessionRequest, @Body() value: unknown) {
    const { proxyPassword, ...settings } = input(mediaSettingsInput, value);
    await this.access(request);
    const db = this.runtime.database;
    const incoming = proxyPassword
      ? await sealMediaSecret(this.runtime.config.DATABASE_URL, proxyPassword)
      : undefined;
    return db.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const previous = await tx.mediaSettings.findUnique({
        where: { id: mediaSettingsId },
      });
      if (
        settings.proxyHost &&
        (!settings.proxyUser ||
          (!incoming &&
            (!previous?.proxySecret ||
              previous.proxyHost !== settings.proxyHost ||
              previous.proxyUser !== settings.proxyUser)))
      )
        throw new BadRequestException();
      const changed =
        Boolean(incoming) ||
        !previous ||
        previous.proxyHost !== settings.proxyHost ||
        previous.proxyUser !== settings.proxyUser ||
        previous.proxyFirst !== settings.proxyFirst ||
        previous.proxyLast !== settings.proxyLast;
      const proxySecret = settings.proxyHost
        ? (incoming ?? previous?.proxySecret)
        : null;
      await tx.mediaSettings.upsert({
        where: { id: mediaSettingsId },
        create: { id: mediaSettingsId, ...settings, proxySecret },
        update: {
          ...settings,
          proxySecret,
          ...(changed && { proxyRevision: { increment: 1 } }),
        },
      });
      await recordAudit(
        tx,
        request.account.id,
        "media.settings_updated",
        mediaSettingsId,
        {
          enabled: settings.enabled,
          automatic: settings.automatic,
          batchSize: settings.batchSize,
        },
      );
      return { enabled: settings.enabled };
    });
  }

  private async writeProvider(
    request: SessionRequest,
    value: unknown,
    id?: string,
  ) {
    await this.access(request);
    const { apiKey, ...fields } = input(mediaProviderInput, value);
    const endpoint =
      fields.kind === "chatinfinity"
        ? infinityEndpoint
        : new URL(fields.endpoint).href;
    const db = this.runtime.database;
    const incoming = apiKey
      ? await sealMediaSecret(this.runtime.config.DATABASE_URL, apiKey)
      : undefined;
    return db.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const previous = id
        ? await tx.mediaProvider.findUnique({ where: { id } })
        : null;
      if (id && !previous) throw new NotFoundException();
      if (
        fields.kind === "chatinfinity" &&
        (await tx.mediaProvider.findFirst({
          where: { kind: "chatinfinity", ...(id && { id: { not: id } }) },
          select: { id: true },
        }))
      )
        throw new ConflictException();
      const secret =
        incoming ??
        (previous?.endpoint === endpoint && previous.kind === fields.kind
          ? previous.secret
          : undefined);
      if (!secret) throw new BadRequestException();
      const data = {
        ...fields,
        endpoint,
        secret,
        viaProxy: fields.kind === "chatinfinity" || fields.viaProxy,
      };
      const row = id
        ? await tx.mediaProvider.update({
            where: { id },
            data: {
              ...data,
              ...(incoming &&
                previous?.lastError !== "HTTP_429" &&
                !previous?.lease && { nextAt: new Date(), lastError: null }),
            },
            select: providerView,
          })
        : await tx.mediaProvider.create({ data, select: providerView });
      await recordAudit(
        tx,
        request.account.id,
        "media.provider_updated",
        row.id,
        { kind: row.kind, enabled: row.enabled },
      );
      return row;
    });
  }

  @Post("providers")
  @ApiInput(mediaProviderInput)
  create(@Req() request: SessionRequest, @Body() body: unknown) {
    return this.writeProvider(request, body);
  }

  @Put("providers/:id")
  @ApiInput(mediaProviderInput)
  edit(
    @Req() request: SessionRequest,
    @Body() body: unknown,
    @Param("id") id: string,
  ) {
    return this.writeProvider(request, body, input(uuid, id));
  }

  @Get("cache")
  async cache(
    @Req() request: SessionRequest,
    @Query("offset") offset?: string,
    @Query("q") q?: string,
  ) {
    await this.access(request);
    const term = input(z.string().trim().max(253), q ?? "");
    const start = optionalOffset(offset) ?? 0;
    const rows = await this.runtime.database.mediaDomain.findMany({
      where: term ? { domain: { contains: term.toLowerCase() } } : {},
      orderBy: { domain: "asc" },
      ...paging(start),
      select: {
        domain: true,
        kind: true,
        country: true,
        dueAt: true,
        updatedAt: true,
        lastError: true,
      },
    });
    return pageResult(rows, start);
  }

  @Put("cache/:domain")
  @ApiInput(mediaCacheInput)
  async editCache(
    @Req() request: SessionRequest,
    @Param("domain") raw: string,
    @Body() body: unknown,
  ) {
    const domain = input(mediaDomain, raw);
    if (socialMediaHost(domain)) throw new BadRequestException();
    const data = input(mediaCacheInput, body);
    await this.access(request);
    return this.runtime.database.$transaction(async (tx) => {
      await mediaWriteLock(tx);
      await tx.mediaDomain.upsert({
        where: { domain },
        create: { domain, ...data },
        update: {
          ...data,
          revision: { increment: 1 },
          dueAt: null,
          lease: null,
          lastError: null,
        },
      });
      await tx.mediaSettings.upsert({
        where: { id: mediaSettingsId },
        create: { id: mediaSettingsId, cacheRevision: 1 },
        update: { cacheRevision: { increment: 1 } },
      });
      await recordAudit(tx, request.account.id, "media.cache_edited", domain);
      return { domain, ...data };
    });
  }

  @Post("cache/:domain/retry")
  async retry(@Req() request: SessionRequest, @Param("domain") raw: string) {
    await this.access(request);
    const domain = input(mediaDomain, raw);
    if (socialMediaHost(domain)) throw new BadRequestException();
    const country = countryFromMediaDomain(domain);
    if (country) {
      if (
        !(await this.runtime.database.mediaDomain.findUnique({
          where: { domain },
          select: { domain: true },
        }))
      )
        throw new NotFoundException();
      await this.editCache(request, domain, { country, kind: "media" });
      return { queued: false };
    }
    const result = await this.runtime.database.mediaDomain.updateMany({
      where: { domain },
      data: {
        dueAt: new Date(),
        lease: null,
        lastError: null,
        revision: { increment: 1 },
      },
    });
    if (!result.count) throw new NotFoundException();
    return { queued: true };
  }
}
