import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiConsumes, ApiCookieAuth } from "@nestjs/swagger";
import { z } from "zod";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  checkDailyLinks,
  dailyLinkCheckInput,
  dailyLinkLock,
  dailyLinkPolicyInput,
  dailyLinkSources,
  dailyPolicy,
  dailyPolicyId,
} from "../../../packages/core/src/daily-links";
import {
  maxDocxBytes,
  maxDocxFiles,
} from "../../../packages/core/src/docx-links";
import {
  parseDailyUploads,
  saveDailyUploads,
  type DailyUploadFile,
} from "../../../packages/core/src/daily-upload";
import {
  dailyMailId,
  dailyMailSettingsInput,
  sealDailyMailPassword,
} from "../../../packages/core/src/daily-mail";
import { readAccess } from "./access";
import { ExternalGuard, type ExternalRequest } from "./external";
import { ApiInput, input, uuid } from "./inputs";
import { optionalOffset, pageResult, paging } from "./pagination";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const lookupKey = z.string().regex(/^[a-f0-9]{64}$/);
const lookupBatch = z.strictObject({
  keys: z.array(lookupKey).min(1).max(100),
});

@Injectable()
export class DailyUploadAccess {
  constructor(private readonly runtime: Runtime) {}

  async canActivate(context: ExecutionContext) {
    const { account, sessionId } = context
      .switchToHttp()
      .getRequest<SessionRequest>();
    (await readAccess(this.runtime.database, account.id, sessionId)).require(
      "daily_links.upload",
    );
    return true;
  }
}

@Controller("daily-links")
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class DailyLinksController {
  constructor(private readonly runtime: Runtime) {}

  @Get()
  async overview(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (
      !access.allows("daily_links.view") &&
      !access.allows("daily_links.upload") &&
      !access.allows("admin.daily_links.manage")
    )
      throw new ForbiddenException();
    const [count, policy, ownUpload, mail] = await Promise.all([
      db.dailyLink.count(),
      dailyPolicy(db),
      db.dailyUpload.findFirst({
        where: { ownerId: request.account.id },
        select: { id: true },
      }),
      db.dailyMailSettings.findUnique({
        where: { id: dailyMailId },
        select: { address: true, enabled: true },
      }),
    ]);
    return {
      count,
      ...policy,
      hasUploads: Boolean(ownUpload),
      ...(mail?.enabled && { mailAddress: mail.address }),
    };
  }

  @Get("mail-settings")
  async mailSettings(@Req() request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    if (!access.administrator) throw new ForbiddenException();
    access.require("admin.daily_links.manage");
    const settings = await db.dailyMailSettings.findUnique({
      where: { id: dailyMailId },
      select: {
        enabled: true,
        address: true,
        host: true,
        port: true,
        user: true,
        intervalSeconds: true,
        lastCheckedAt: true,
        lastError: true,
      },
    });
    return { settings };
  }

  @Put("mail-settings")
  @ApiInput(dailyMailSettingsInput)
  async updateMailSettings(
    @Req() request: SessionRequest,
    @Body() value: unknown,
  ) {
    const { password, ...settings } = input(dailyMailSettingsInput, value);
    return this.manage(request, async (tx) => {
      const current = await tx.dailyMailSettings.findUnique({
        where: { id: dailyMailId },
        select: { host: true, port: true, user: true, secret: true },
      });
      const secret = password
        ? await sealDailyMailPassword(
            this.runtime.config.DATABASE_URL,
            password,
          )
        : current?.host === settings.host &&
            current.port === settings.port &&
            current.user === settings.user
          ? current.secret
          : undefined;
      if (!secret) throw new BadRequestException();
      await tx.dailyMailSettings.upsert({
        where: { id: dailyMailId },
        create: { id: dailyMailId, ...settings, secret },
        update: {
          ...settings,
          secret,
          revision: { increment: 1 },
          lastCheckedAt: null,
          lastError: false,
        },
      });
      await recordAudit(
        tx,
        request.account.id,
        "daily_links.mail_settings_updated",
        dailyMailId,
        { enabled: settings.enabled },
      );
      return { enabled: settings.enabled };
    });
  }

  @Post("check")
  @HttpCode(200)
  @ApiInput(dailyLinkCheckInput)
  async check(@Req() request: SessionRequest, @Body() value: unknown) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("daily_links.view");
    return checkDailyLinks(db, input(dailyLinkCheckInput, value).text);
  }

  @Post("upload")
  @HttpCode(200)
  @UseGuards(DailyUploadAccess)
  @ApiConsumes("multipart/form-data")
  @UseInterceptors(
    FilesInterceptor("files", maxDocxFiles, {
      limits: { fileSize: maxDocxBytes + 1, files: maxDocxFiles, fields: 0 },
    }),
  )
  async upload(
    @Req() request: SessionRequest,
    @UploadedFiles() uploads: DailyUploadFile[],
  ) {
    if (!uploads?.length) throw new BadRequestException();
    const files = await parseDailyUploads(uploads, true);
    return this.runtime.database.$transaction(
      async (tx) => {
        await identityLock(tx);
        const access = await readAccess(
          tx,
          request.account.id,
          request.sessionId,
        );
        access.require("daily_links.upload");
        return saveDailyUploads(
          tx,
          files,
          request.account.id,
          "web",
          access.allows("daily_links.view"),
        );
      },
      { timeout: 20_000 },
    );
  }

  @Get("uploads")
  async uploads(
    @Req() request: SessionRequest,
    @Query("scope") rawScope?: string,
    @Query("offset") rawOffset?: string,
  ) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    const all = input(z.enum(["own", "all"]), rawScope ?? "own") === "all";
    if (all) {
      if (!access.administrator) throw new ForbiddenException();
      access.require("admin.daily_links.manage");
    }
    const offset = optionalOffset(rawOffset) ?? 0;
    const uploads = await db.dailyUpload.findMany({
      where: all ? {} : { ownerId: request.account.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        fileName: true,
        source: true,
        createdAt: true,
        owner: { select: { displayName: true } },
        _count: { select: { links: true } },
      },
      ...paging(offset),
    });
    return pageResult(uploads, offset);
  }

  @Delete("uploads/:id")
  async undoUpload(@Req() request: SessionRequest, @Param("id") rawId: string) {
    const id = input(uuid, rawId);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      await dailyLinkLock(tx);
      const upload = await tx.dailyUpload.findUnique({
        where: { id },
        select: { ownerId: true, links: { select: { linkKey: true } } },
      });
      if (
        !upload ||
        (upload.ownerId !== request.account.id &&
          !(access.administrator && access.allows("admin.daily_links.manage")))
      )
        throw new NotFoundException();
      await tx.dailyUpload.delete({ where: { id } });
      const { count } = await tx.dailyLink.deleteMany({
        where: {
          key: { in: upload.links.map(({ linkKey }) => linkKey) },
          preserveWithoutSources: false,
          sources: { none: {} },
        },
      });
      await recordAudit(tx, request.account.id, "daily_links.undo_upload", id, {
        removed: count,
      });
      return { removed: count, count: await tx.dailyLink.count() };
    });
  }

  @Put("policy")
  @ApiInput(dailyLinkPolicyInput)
  policy(@Req() request: SessionRequest, @Body() value: unknown) {
    const body = input(dailyLinkPolicyInput, value);
    return this.manage(request, async (tx) => {
      await tx.dailyLinkPolicy.upsert({
        where: { id: dailyPolicyId },
        create: { id: dailyPolicyId, ...body },
        update: body,
      });
      await recordAudit(
        tx,
        request.account.id,
        "daily_links.policy",
        dailyPolicyId,
        body,
      );
      return body;
    });
  }

  @Delete()
  clear(@Req() request: SessionRequest) {
    return this.manage(request, async (tx) => {
      const { count } = await tx.dailyLink.deleteMany();
      await tx.dailyUpload.deleteMany();
      await recordAudit(
        tx,
        request.account.id,
        "daily_links.clear",
        dailyPolicyId,
        { count },
      );
      return { count };
    });
  }

  private manage<T>(
    request: SessionRequest,
    action: (
      tx: import("@prisma/client").Prisma.TransactionClient,
    ) => Promise<T>,
  ) {
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      if (!access.administrator) throw new ForbiddenException();
      access.require("admin.daily_links.manage");
      await dailyLinkLock(tx);
      return action(tx);
    });
  }
}

@Controller("companion/v1/history")
@UseGuards(ExternalGuard)
@ApiBearerAuth("integration")
export class DailyLinkLookupController {
  constructor(private readonly runtime: Runtime) {}

  private async requireHistory(request: ExternalRequest) {
    if (!request.scopes.includes("daily_links.view"))
      throw new ForbiddenException();
    const db = this.runtime.database;
    (
      await readAccess(db, request.account.id, undefined, request.apiTokenId)
    ).require("daily_links.view");
    return db;
  }

  @Get("lookup")
  async lookup(@Req() request: ExternalRequest, @Query("key") raw: string) {
    const db = await this.requireHistory(request);
    const key = input(lookupKey, raw);
    return {
      matched: Boolean(
        await db.dailyLink.findUnique({
          where: { key },
          select: { key: true },
        }),
      ),
    };
  }

  @Post("lookup")
  @HttpCode(200)
  @ApiInput(lookupBatch)
  async lookupMany(@Req() request: ExternalRequest, @Body() value: unknown) {
    const db = await this.requireHistory(request);
    const { keys } = input(lookupBatch, value);
    const sources = await dailyLinkSources(db, [...new Set(keys)]);
    return {
      matches: [...sources].map(([key, fileNames]) => ({ key, fileNames })),
    };
  }
}
