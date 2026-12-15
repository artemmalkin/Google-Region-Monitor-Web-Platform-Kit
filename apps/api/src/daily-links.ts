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
  type DailyLinkInput,
} from "../../../packages/core/src/daily-links";
import {
  collectDocxLinks,
  DocxProblem,
  maxDocxBytes,
  maxDocxFiles,
} from "../../../packages/core/src/docx-links";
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

type Upload = { originalname: string; buffer: Buffer };
type ParsedFile =
  | { name: string; links: DailyLinkInput[]; error?: never }
  | { name: string; error: string; links?: never };

function fileName(value: string) {
  let name = value;
  if ([...value].every((character) => character.charCodeAt(0) <= 255)) {
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(value, "latin1"),
      );
    } catch {
      /* The filename was not UTF-8 encoded. */
    }
  }
  return (name.split(/[\\/]/).at(-1) ?? "")
    .replace(/\p{Cc}/gu, "")
    .slice(0, 240);
}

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
    const [count, policy, ownUpload] = await Promise.all([
      db.dailyLink.count(),
      dailyPolicy(db),
      db.dailyUpload.findFirst({
        where: { ownerId: request.account.id },
        select: { id: true },
      }),
    ]);
    return { count, ...policy, hasUploads: Boolean(ownUpload) };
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
    @UploadedFiles() uploads: Upload[],
  ) {
    if (!uploads?.length) throw new BadRequestException();
    const files: ParsedFile[] = [];
    for (const upload of uploads) {
      const name = fileName(upload.originalname) || "Документ";
      try {
        if (!/\.docx$/i.test(name))
          throw new DocxProblem("Выберите файл с расширением .docx.");
        files.push({ name, links: await collectDocxLinks(upload.buffer) });
      } catch (error) {
        if (!(error instanceof DocxProblem)) throw error;
        files.push({ name, error: error.message });
      } finally {
        upload.buffer.fill(0);
      }
    }

    return this.runtime.database.$transaction(
      async (tx) => {
        await identityLock(tx);
        const access = await readAccess(
          tx,
          request.account.id,
          request.sessionId,
        );
        access.require("daily_links.upload");
        await dailyLinkLock(tx);
        const keys = [
          ...new Set(
            files.flatMap((file) => file.links?.map(({ key }) => key) ?? []),
          ),
        ];
        const known = new Set(
          (
            await tx.dailyLink.findMany({
              where: { key: { in: keys } },
              select: { key: true },
            })
          ).map(({ key }) => key),
        );
        const newLinks: DailyLinkInput[] = [];
        const duplicateLinks = new Map<string, string>();
        const results = files.map((file) => {
          if (!file.links) return { name: file.name, error: file.error };
          const duplicates: string[] = [];
          let added = 0;
          for (const link of file.links) {
            if (known.has(link.key)) {
              duplicates.push(link.url);
              duplicateLinks.set(link.key, link.url);
            } else {
              known.add(link.key);
              newLinks.push(link);
              added++;
            }
          }
          return { name: file.name, added, duplicates };
        });
        if (newLinks.length) await tx.dailyLink.createMany({ data: newLinks });
        for (const file of files) {
          if (!file.links?.length) continue;
          await tx.dailyUpload.create({
            data: {
              fileName: file.name,
              ownerId: request.account.id,
              links: {
                createMany: {
                  data: file.links.map(({ key }) => ({ linkKey: key })),
                },
              },
            },
          });
        }
        let duplicateSources: Record<string, string[]> | undefined;
        if (access.allows("daily_links.view")) {
          const names = await dailyLinkSources(tx, [...duplicateLinks.keys()]);
          duplicateSources = Object.fromEntries(
            [...duplicateLinks].map(([key, url]) => [
              url,
              names.get(key) ?? [],
            ]),
          );
        }
        await recordAudit(
          tx,
          request.account.id,
          "daily_links.upload",
          "daily-links",
          {
            files: files.length,
            added: newLinks.length,
          },
        );
        return {
          files: results,
          count: await tx.dailyLink.count(),
          duplicateSources,
        };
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
