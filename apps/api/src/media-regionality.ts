import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { domainToASCII } from "node:url";
import type { MediaProvider } from "@prisma/client";
import { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import { MediaChatError } from "../../../packages/core/src/media-chat";
import {
  emptyMediaProxy,
  mediaRequestLogDays,
  mediaRequestLogCutoff,
  mediaTestDomain,
  submitMediaRequest,
} from "../../../packages/core/src/media-provider";
import {
  countryFromMediaDomain,
  infinityEndpoint,
  mediaCacheInput,
  mediaCountry,
  mediaDomain,
  mediaProviderInput,
  mediaSettingsId,
  mediaSettingsInput,
  mediaWriteLock,
  sealMediaSecret,
  socialMediaHost,
} from "../../../packages/core/src/media-regionality";
import { publicLink } from "../../../packages/core/src/collection/links";
import {
  rssFeedChange,
  rssUrlsInput,
} from "../../../packages/core/src/rss/settings";
import { TransferProblem } from "../../../packages/core/src/transfer-file";
import { readAccess } from "./access";
import { ApiInput, input, uuid } from "./inputs";
import { optionalOffset, pageResult, paging } from "./pagination";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const maxDomainImportBytes = 2 * 1024 * 1024;
const maxDomainImportRows = 1000;
const rssAddress = z
  .string()
  .trim()
  .max(4096)
  .refine((url) => !url || Boolean(publicLink(url)))
  .transform((url) => url || null)
  .nullable()
  .optional();
const domainRow = z.strictObject({
  domain: z
    .string()
    .trim()
    .max(253)
    .regex(/^[\p{L}\p{M}\p{N}.-]+$/u)
    .transform((host) => domainToASCII(host.replace(/\.$/, "")))
    .pipe(mediaDomain)
    .refine(
      (host) =>
        Boolean(publicLink("https://" + host)) && !socialMediaHost(host),
    ),
  country: z.string().trim().toUpperCase().pipe(mediaCountry),
  rssUrl: rssAddress,
  rssUrls: rssUrlsInput.optional(),
});
const domainInput = domainRow.extend({ replace: z.boolean().default(false) });
const importRows = z.array(z.unknown()).min(1).max(maxDomainImportRows);

function readDomainRows(buffer: Buffer) {
  if (buffer.length > maxDomainImportBytes)
    throw new TransferProblem("file", "JSON должен занимать до 2 МБ.");
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    throw new TransferProblem(
      "file",
      "Введите корректный JSON или выберите файл JSON в кодировке UTF-8.",
    );
  }
  const parsed = importRows.safeParse(json);
  if (!parsed.success)
    throw new TransferProblem(
      "file",
      "JSON должен содержать массив от 1 до 1000 доменов.",
    );
  const seen = new Set<string>();
  return parsed.data.map((value, index) => {
    const row = domainRow.safeParse(value);
    if (!row.success)
      throw new TransferProblem(
        "file",
        `Запись № ${index + 1}. Проверьте домен, код страны и адреса RSS.`,
      );
    if (seen.has(row.data.domain))
      throw new TransferProblem(
        "file",
        `Запись № ${index + 1}. Домен повторяется в JSON.`,
      );
    seen.add(row.data.domain);
    return row.data;
  });
}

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
  secret: true,
} as const;

function publicProvider({
  secret,
  ...provider
}: Pick<MediaProvider, keyof typeof providerView>) {
  return { ...provider, hasApiKey: secret !== null };
}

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
          proxyHost: emptyMediaProxy.proxyHost,
          proxyUser: emptyMediaProxy.proxyUser,
          proxyFirst: emptyMediaProxy.proxyFirst,
          proxyLast: emptyMediaProxy.proxyLast,
          hasProxyPassword: false,
        };
    return {
      settings,
      providers: providers.map(publicProvider),
      testDomain: mediaTestDomain,
    };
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
      const savedSecret =
        previous?.endpoint === endpoint && previous.kind === fields.kind
          ? previous.secret
          : null;
      const secret = apiKey === null ? null : (incoming ?? savedSecret);
      if (!secret && fields.kind !== "chatinfinity")
        throw new BadRequestException();
      const keyChanged =
        incoming !== undefined || (previous?.secret != null && secret === null);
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
              ...(keyChanged &&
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
      return publicProvider(row);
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

  @Delete("providers/:id")
  @HttpCode(204)
  async deleteProvider(
    @Req() request: SessionRequest,
    @Param("id") raw: string,
  ) {
    await this.access(request);
    const id = input(uuid, raw);
    await this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      (await readAccess(tx, request.account.id, request.sessionId)).require(
        "admin.settings.manage",
      );
      const { count } = await tx.mediaProvider.deleteMany({ where: { id } });
      if (!count) throw new NotFoundException();
      await recordAudit(tx, request.account.id, "media.provider_deleted", id);
    });
  }

  @Post("providers/:id/test")
  @HttpCode(200)
  async testProvider(@Req() request: SessionRequest, @Param("id") raw: string) {
    await this.access(request);
    const id = input(uuid, raw);
    const db = this.runtime.database;
    const [provider, settings] = await Promise.all([
      db.mediaProvider.findUnique({ where: { id }, select: { model: true } }),
      db.mediaSettings.findUnique({ where: { id: mediaSettingsId } }),
    ]);
    if (!provider) throw new NotFoundException();
    try {
      const { requestId, items } = await submitMediaRequest(
        db,
        this.runtime.config.DATABASE_URL,
        settings ?? emptyMediaProxy,
        id,
        "test",
        [mediaTestDomain],
      );
      return { ok: true, requestId, domain: mediaTestDomain, answer: items[0] };
    } catch (error) {
      if (!(error instanceof MediaChatError)) throw error;
      if (error.code === "HTTP_429" || error.code === "PROVIDER_BUSY") {
        const cooldown = await db.mediaProvider.findFirst({
          where: {
            id,
            lease: null,
            lastError: "HTTP_429",
            nextAt: { gt: new Date() },
          },
          select: { nextAt: true },
        });
        if (cooldown)
          return { ok: false, error: "HTTP_429", retryAt: cooldown.nextAt };
      }
      return { ok: false, error: error.code };
    }
  }

  @Get("requests")
  async requests(
    @Req() request: SessionRequest,
    @Query("offset") offset?: string,
    @Query("provider") provider?: string,
  ) {
    await this.access(request);
    const start = optionalOffset(offset) ?? 0;
    const rows = await this.runtime.database.mediaRequestLog.findMany({
      where: {
        ...(provider && { providerId: input(uuid, provider) }),
        startedAt: { gte: mediaRequestLogCutoff() },
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      ...paging(start),
    });
    return { ...pageResult(rows, start), retentionDays: mediaRequestLogDays };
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
        rss: { select: { url: true, additionalUrls: true } },
        kind: true,
        country: true,
        dueAt: true,
        updatedAt: true,
        lastError: true,
      },
    });
    return pageResult(rows, start);
  }

  @Post("cache")
  async addDomain(@Req() request: SessionRequest, @Body() value: unknown) {
    await this.access(request);
    const parsed = domainInput.safeParse(value);
    if (!parsed.success)
      throw new TransferProblem(
        "file",
        "Проверьте домен, код страны и адрес RSS.",
      );
    const { replace, ...row } = parsed.data;
    return this.saveDomains(request, [row], replace);
  }

  @Post("cache/import")
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor("file", {
      limits: {
        fileSize: maxDomainImportBytes,
        files: 1,
        fields: 2,
        fieldSize: maxDomainImportBytes + 1,
      },
    }),
  )
  async importDomains(
    @Req() request: SessionRequest,
    @Body() value: unknown,
    @UploadedFile() upload?: { buffer: Buffer },
  ) {
    await this.access(request);
    const { mode, json } = input(
      z.strictObject({
        mode: z.enum(["keep", "replace"]),
        json: z.string().trim().optional(),
      }),
      value,
    );
    if (Boolean(upload) === Boolean(json))
      throw new TransferProblem(
        "file",
        "Выберите файл или вставьте текст JSON.",
      );
    return this.saveDomains(
      request,
      readDomainRows(upload?.buffer ?? Buffer.from(json ?? "", "utf8")),
      mode === "replace",
    );
  }

  private saveDomains(
    request: SessionRequest,
    rows: z.infer<typeof domainRow>[],
    replace: boolean,
  ) {
    return this.runtime.database.$transaction(
      async (tx) => {
        await identityLock(tx);
        (await readAccess(tx, request.account.id, request.sessionId)).require(
          "admin.settings.manage",
        );
        await mediaWriteLock(tx);
        const existing = new Set(
          (
            await tx.mediaDomain.findMany({
              where: { domain: { in: rows.map(({ domain }) => domain) } },
              select: { domain: true },
            })
          ).map(({ domain }) => domain),
        );
        const result = { added: 0, updated: 0, skipped: 0 };
        for (const { domain, country, rssUrl, rssUrls } of rows) {
          const exists = existing.has(domain);
          if (exists && !replace) {
            result.skipped++;
            continue;
          }
          const data = { kind: "media", country };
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
          if (rssUrls !== undefined || rssUrl !== undefined) {
            const feed = rssFeedChange(
              rssUrls ?? rssUrlsInput.parse(rssUrl ? [rssUrl] : []),
            );
            await tx.rssFeed.upsert({
              where: { domain },
              create: { domain, ...feed },
              update: feed,
            });
          }
          if (exists) result.updated++;
          else result.added++;
        }
        if (result.added || result.updated) {
          await tx.mediaSettings.upsert({
            where: { id: mediaSettingsId },
            create: { id: mediaSettingsId, cacheRevision: 1 },
            update: { cacheRevision: { increment: 1 } },
          });
          await recordAudit(
            tx,
            request.account.id,
            "media.domains_saved",
            "media",
            result,
          );
        }
        return result;
      },
      { timeout: 30_000 },
    );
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
