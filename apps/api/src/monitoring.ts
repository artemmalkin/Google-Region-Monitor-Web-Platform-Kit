import {
  updateReportGoto,
  watchReportGoto,
} from "../../../packages/core/src/goto-queue";
import { optionalOffset, pageResult, paging } from "./pagination";
import { createHash, randomUUID } from "node:crypto";
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
  Query,
  UseGuards,
  BadRequestException,
  HttpException,
} from "@nestjs/common";
import { ApiCookieAuth, ApiHeader, ApiTags } from "@nestjs/swagger";
import { Prisma, type TaskType } from "@prisma/client";
import { z } from "zod";
import type { Response } from "express";
import {
  identityLock,
  profileLock,
  recordAudit,
} from "../../../packages/core/src/access";
import {
  generationInput,
  generationOptions,
  searchDatesSchema,
  validSearchPeriod,
  GenerationError,
  hashGeneration,
  normalizedOptions,
  prepareGeneration,
} from "../../../packages/core/src/generation";
import {
  nextSchedule,
  scheduleBody,
  scheduledGenerationOptions,
} from "../../../packages/core/src/schedule-rules";
import {
  globalScheduleId,
  profileScheduleId,
  supplementalScheduleId,
} from "../../../packages/core/src/scheduler";
import {
  cancelTask,
  enqueueProfile,
  globalReportTypes,
  personalReportTypes,
  reportRendererVersion,
  taskLock,
} from "../../../packages/core/src/tasks";
import { resultLanguageFilter } from "../../../packages/core/src/search-url";
import {
  exportReportCsv,
  recoverReportDebugLinks,
} from "../../../packages/core/src/collection/export";
import {
  isRenderedReport,
  renderReport,
} from "../../../packages/core/src/collection/report";
import { object } from "../../../packages/core/src/collection/results";
import {
  relevanceOrderFor,
  reorderReportEntries,
  reportRelevanceFields,
} from "../../../packages/core/src/collection/report-relevance";
import { readAccess, type Access } from "./access";
import { ApiInput, input, profileId, uuid } from "./inputs";
import { readProfile } from "./profiles";
import {
  deleteReportVersions,
  readReportPolicy,
} from "../../../packages/core/src/report-retention";
import {
  articleRange,
  readReportExportMedia,
  reportPage,
  type ArticleRange,
} from "./report-pages";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

export const keySchema = z.string().regex(/^[A-Za-z0-9._-]{8,128}$/);

const reportHtmlFields = {
  ...reportRelevanceFields,
  id: true,
  html: true,
  content: true,
  mediaEnabled: true,
  rendererVersion: true,
  gotoIndexed: true,
  gotoRevision: true,
  gotoWatchedUntil: true,
} satisfies Prisma.ReportVersionSelect;

const taskView = {
  id: true,
  type: true,
  status: true,
  priority: true,
  attemptNo: true,
  initiatedById: true,
  profileId: true,
  profileRevision: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
  readyAt: true,
  errorCode: true,
  profile: { select: { name: true } },
  _count: { select: { subscribers: true } },
  reportVersion: { select: { id: true, status: true, version: true } },
} satisfies Prisma.TaskSelect;

async function visibleProfile(
  db: Prisma.TransactionClient,
  access: Access,
  userId: string,
  id: string,
) {
  const profile = await db.profile.findUnique({ where: { id } });
  if (!profile || !readProfile(access, profile, userId))
    throw new NotFoundException();
  return profile;
}

function visibleTasks(access: Access, userId: string, profiles: string[]) {
  const all = profiles.filter((id) =>
    access.allows("tasks.view_all", "profile:" + id),
  );
  const own = profiles.filter((id) =>
    access.allows("tasks.view_own", "profile:" + id),
  );
  return {
    OR: [
      {
        profileId: { in: all },
        OR: [
          { type: { notIn: personalReportTypes } },
          { initiatedById: userId },
          {
            profileId: {
              in: all.filter((id) =>
                access.allows("reports.view_all", "profile:" + id),
              ),
            },
          },
        ],
      },
      {
        profileId: { in: own },
        subscribers: { some: { userId } },
        OR: [
          { type: { notIn: personalReportTypes } },
          { initiatedById: userId },
        ],
      },
    ],
  } satisfies Prisma.TaskWhereInput;
}

function cancellationAllowed(
  access: Access,
  userId: string,
  task: {
    profileId: string;
    initiatedById: string | null;
    _count: { subscribers: number };
  },
) {
  const scope = "profile:" + task.profileId;
  return (
    access.allows("tasks.cancel_all", scope) ||
    (access.allows("tasks.cancel_own", scope) &&
      task.initiatedById === userId &&
      task._count.subscribers === 1)
  );
}

function requireGeneration(
  access: Access,
  id: string,
  options: ReturnType<typeof normalizedOptions>,
  quick = false,
) {
  const scope = "profile:" + id;
  access.require(
    quick ? "reports.generate_custom_query" : "reports.generate_profile",
    scope,
  );
  access.require(`collection.mode.${options.mode}`, scope);
  if (options.mode !== "2captcha_scrape")
    access.require(`collection.google_api_type.${options.searchType}`, scope);
}

async function submitProfile(
  tx: Prisma.TransactionClient,
  taskRequest: Parameters<typeof enqueueProfile>[1],
) {
  try {
    const { task, reused } = await enqueueProfile(tx, taskRequest);
    return { taskId: task.id, status: task.status, deduplicated: reused };
  } catch (error) {
    if (!(error instanceof GenerationError)) throw error;
    if (error.code === "KEY_CONFLICT" || error.code === "NO_BASE_REPORT")
      throw new ConflictException();
    if (error.code === "QUEUE_LIMIT")
      throw new HttpException("Queue limit", 429);
    throw new BadRequestException();
  }
}

const quickQueryBody = generationInput
  .omit({ groupIds: true, queryIndexes: true, forceRefresh: true })
  .extend({
    query: z.string().trim().min(1).max(2048),
  })
  .refine(validSearchPeriod, { path: ["dateRange"] });

const supplementQueries = z
  .array(z.string().trim().min(1).max(2048))
  .min(1)
  .max(100)
  .transform((queries) => [...new Set(queries)]);

const supplementBody = generationInput
  .omit({ forceRefresh: true })
  .extend({ queries: supplementQueries.optional() })
  .refine(validSearchPeriod, { path: ["dateRange"] })
  .refine(
    ({ queries, groupIds, queryIndexes }) =>
      !queries || (!groupIds.length && !queryIndexes),
    { path: ["queries"] },
  );

const internalReportBody = generationInput
  .pick({
    period: true,
    dateRange: true,
    groupIds: true,
    queryIndexes: true,
    profileRevision: true,
  })
  .extend({ query: z.string().trim().min(1).max(2048).optional() })
  .refine(validSearchPeriod, { path: ["dateRange"] })
  .refine(
    ({ query, groupIds, queryIndexes }) =>
      !query || (!groupIds.length && !queryIndexes),
    {
      path: ["query"],
    },
  );

const storedOptions = z.object(generationInput.shape);

const storedLaunch = storedOptions.extend({
  queries: z.array(z.object({ text: z.string() })).optional(),
  region: z.string().optional(),
  interfaceLang: z.string().optional(),
  resultLangs: z.union([z.string(), z.array(z.string())]).optional(),
  allowedDomains: z.array(z.string()).optional(),
  excludedDomains: z.array(z.string()).optional(),
});

function launchDefaults(
  config: unknown,
  profileRevision: number,
  currentRevision: number,
) {
  const { data } = storedLaunch.safeParse(config);
  if (!data) return;
  const sameRevision = profileRevision === currentRevision;
  return {
    profileRevision,
    mode: data.mode,
    period: data.period,
    dateRange: data.dateRange,
    queries: sameRevision ? data.queries : undefined,
    options: {
      ...(sameRevision && {
        region: data.region,
        interfaceLang: data.interfaceLang,
        resultLanguageFilter: resultLanguageFilter(data.resultLangs ?? ""),
        allowedDomains: data.allowedDomains,
        excludedDomains: data.excludedDomains,
      }),
      searchType: data.searchType,
      pagesPerQuery: data.maxPages,
      withAi: data.withAi,
    },
  };
}

function displayContent(content: Prisma.JsonValue) {
  if (!content || typeof content !== "object" || Array.isArray(content))
    return content;
  const view = { ...content };
  delete view.debugLinks;
  return view;
}

function reportOrderCursor(cursor: string, order: number[] | null) {
  if (!order) return cursor;
  const checksum = createHash("md5")
    .update("{" + order.join(",") + "}")
    .digest("hex")
    .slice(0, 12);
  return cursor + ".r" + checksum;
}

function orderedReportContent(
  content: Prisma.JsonValue,
  order: number[] | null,
) {
  const view = object(content);
  if (!order || !Array.isArray(view.entries)) return content;
  return {
    ...view,
    entries: reorderReportEntries(view.entries, order),
  } as Prisma.JsonObject;
}

type MonitoringActor = {
  account: { id: string };
  sessionId?: string;
  apiTokenId?: string;
};

@Injectable()
export class MonitoringService {
  constructor(private readonly runtime: Runtime) {}

  private mutate<T>(
    request: MonitoringActor,
    operation: (tx: Prisma.TransactionClient, access: Access) => Promise<T>,
  ) {
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      await profileLock(tx);
      await taskLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
        request.apiTokenId,
      );
      return operation(tx, access);
    });
  }

  private checkProvider(options: ReturnType<typeof normalizedOptions>) {
    const config = this.runtime.config;
    if (
      options.mode !== "2captcha_scrape" &&
      (!config.TWO_CAPTCHA_GOOGLE_TYPES.includes(options.searchType) ||
        (options.withAi && !config.TWO_CAPTCHA_WITH_AI))
    )
      throw new BadRequestException();
  }

  generate(
    request: MonitoringActor,
    id: string,
    key: string,
    body: z.infer<typeof generationOptions>,
    mode?:
      | { kind: "quick"; query: string }
      | { kind: "supplement"; queries?: string[] },
  ) {
    const quickQuery = mode?.kind === "quick" ? mode.query : undefined;
    const supplemental = mode?.kind === "supplement";
    const ownQueries = supplemental ? mode.queries : undefined;
    const global = supplemental || body.forceRefresh;
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const profile = await visibleProfile(tx, access, userId, id);
      if (!profile.isActive) throw new ConflictException();
      const scope = "profile:" + id;
      if (request.apiTokenId) access.require("api.reports.generate", scope);
      const options = normalizedOptions(body);
      if (options.mediaRegionality !== undefined)
        access.require("reports.media_regionality", scope);
      this.checkProvider(options);
      requireGeneration(access, id, options, quickQuery !== undefined);
      if (ownQueries) access.require("reports.generate_custom_query", scope);
      if (
        body.profileRevision !== undefined &&
        body.profileRevision !== profile.currentRevision
      )
        throw new ConflictException();
      if (global) {
        access.require("reports.force_refresh", scope);
        if (profile.visibility !== "SHARED") throw new ConflictException();
      }
      const revision = await tx.profileRevision.findUniqueOrThrow({
        where: {
          profileId_revision: {
            profileId: id,
            revision: profile.currentRevision,
          },
        },
      });

      const storageKey = request.apiTokenId ? "external:" + key : key;
      const result = await submitProfile(tx, {
        ...(quickQuery === undefined
          ? {}
          : { quickQuery, initiatedById: userId }),
        global,
        supplemental,
        supplementalQueries: ownQueries,
        profileId: id,
        profileRevision: profile.currentRevision,
        profileConfig: revision.configJson,
        options,
        initiatedById: userId,
        priority: access.allows("tasks.view_all", scope) ? 1 : 5,
        now: new Date(),
        idempotency: {
          key: storageKey,
          intent: hashGeneration([
            id,
            options,
            global,
            ...(supplemental
              ? ["supplement", ownQueries ?? null]
              : quickQuery
                ? [quickQuery]
                : []),
          ]),
        },
      });
      if (!request.apiTokenId) return result;
      const where = { userId_key: { userId, key: storageKey } };
      const stored = await tx.taskRequest.findUniqueOrThrow({
        where,
        select: { response: true },
      });
      if (stored.response !== null) return stored.response;
      const response = {
        success: true,
        ...result,
        statusUrl: "/api/v1/external/tasks/" + result.taskId,
      };
      await tx.taskRequest.update({ where, data: { response } });
      return response;
    });
  }

  internalReport(
    request: SessionRequest,
    id: string,
    key: string,
    { query, ...body }: z.infer<typeof internalReportBody>,
  ) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const profile = await visibleProfile(tx, access, userId, id);
      const scope = "profile:" + id;
      access.require("reports.view", scope);
      access.require(
        query ? "reports.generate_custom_query" : "reports.generate_profile",
        scope,
      );
      if (
        !profile.isActive ||
        (body.profileRevision !== undefined &&
          body.profileRevision !== profile.currentRevision)
      )
        throw new ConflictException();
      const revision = await tx.profileRevision.findUniqueOrThrow({
        where: {
          profileId_revision: {
            profileId: id,
            revision: profile.currentRevision,
          },
        },
        select: { configJson: true },
      });
      const region = object(revision.configJson).region;
      if (typeof region !== "string" || !/^[A-Z]{2}$/i.test(region.trim()))
        throw new BadRequestException();
      const options = normalizedOptions(generationInput.parse(body));
      return submitProfile(tx, {
        ...(query && { quickQuery: query }),
        internal: true,
        profileId: id,
        profileRevision: profile.currentRevision,
        profileConfig: revision.configJson,
        options,
        initiatedById: userId,
        priority: 5,
        now: new Date(),
        idempotency: {
          key,
          intent: hashGeneration(["INTERNAL_REPORT", id, options, query]),
        },
      });
    });
  }

  async list(request: SessionRequest, offset?: number) {
    const db = this.runtime.database;
    const user = request.account.id;
    const access = await readAccess(db, user, request.sessionId);
    const profiles = await db.profile.findMany();
    const tasks = await db.task.findMany({
      where: visibleTasks(
        access,
        user,
        profiles
          .filter((profile) => readProfile(access, profile, user))
          .map((profile) => profile.id),
      ),
      select: taskView,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...paging(offset, 100),
    });
    const items = tasks.map((task) => ({
      ...task,
      reportVersion:
        access.reportExtension && access.reportExtension.status !== "connected"
          ? null
          : task.reportVersion,
      canCancel: cancellationAllowed(access, user, task),
      canReadReport: access.allows("reports.view", "profile:" + task.profileId),
      canExportReport: access.allows(
        "reports.export",
        "profile:" + task.profileId,
      ),
      canRetry:
        task.status === "FAILED" &&
        task.errorCode !== "REPORT_FINALIZATION_FAILED" &&
        task.type !== "CUSTOM_QUERY" &&
        task.type !== "INTERNAL_REPORT" &&
        access.allows("tasks.retry", "profile:" + task.profileId) &&
        access.allows("reports.generate_profile", "profile:" + task.profileId),
    }));
    return offset === undefined ? items : pageResult(items, offset);
  }

  async myRequests(request: SessionRequest, id: string, offset: number) {
    const db = this.runtime.database;
    const user = request.account.id;
    const access = await readAccess(db, user, request.sessionId);
    await visibleProfile(db, access, user, id);
    access.require("reports.view", "profile:" + id);
    const tasks = await db.task.findMany({
      where: {
        profileId: id,
        initiatedById: user,
        type: { in: personalReportTypes },
        OR: [
          { status: { notIn: ["COMPLETED", "COMPLETED_WITH_WARNINGS"] } },
          { reportVersion: { isNot: null } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...paging(offset),
      select: {
        id: true,
        type: true,
        status: true,
        createdAt: true,
        initiatedById: true,
        profileId: true,
        requestConfig: true,
        _count: { select: { subscribers: true } },
        reportVersion: { select: { id: true, status: true } },
      },
    });
    const details = z.object({
      period: z.string().optional(),
      dateRange: searchDatesSchema.optional(),
      queries: z.array(z.object({ text: z.string() })).optional(),
      internalCustomQuery: z.boolean().optional(),
    });
    const page = pageResult(tasks, offset);
    return {
      nextOffset: page.nextOffset,
      items: page.items.map((task) => {
        const { data } = details.safeParse(task.requestConfig);
        return {
          id: task.id,
          type: task.type,
          status: task.status,
          createdAt: task.createdAt,
          keyword:
            task.type === "CUSTOM_QUERY" || data?.internalCustomQuery
              ? data?.queries?.[0]?.text
              : undefined,
          period: data?.period,
          dateRange: data?.dateRange,
          reportVersion: task.reportVersion,
          canCancel: cancellationAllowed(access, user, task),
        };
      }),
    };
  }

  async task(request: MonitoringActor, id: string) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(
      db,
      userId,
      request.sessionId,
      request.apiTokenId,
    );
    const task = await db.task.findUnique({
      where: { id },
      select: {
        ...taskView,
        profile: true,
        events: {
          orderBy: { createdAt: "asc" },
          select: { id: true, action: true, status: true, createdAt: true },
        },
      },
    });
    if (
      !task ||
      !readProfile(access, task.profile, userId) ||
      !(await db.task.findFirst({
        where: { id, ...visibleTasks(access, userId, [task.profileId]) },
        select: { id: true },
      }))
    )
      throw new NotFoundException();
    if (request.apiTokenId) {
      access.require("api.tasks.read", "profile:" + task.profileId);
      if (task.type === "CUSTOM_QUERY") throw new NotFoundException();
    }
    return {
      ...task,
      profile: { name: task.profile.name },
      reportVersion:
        access.reportExtension && access.reportExtension.status !== "connected"
          ? null
          : task.reportVersion,
    };
  }

  cancel(request: MonitoringActor, id: string) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const task = await tx.task.findUnique({
        where: { id },
        include: { profile: true, _count: { select: { subscribers: true } } },
      });
      if (
        !task ||
        !readProfile(access, task.profile, userId) ||
        !(await tx.task.findFirst({
          where: { id, ...visibleTasks(access, userId, [task.profileId]) },
          select: { id: true },
        }))
      )
        throw new NotFoundException();
      if (request.apiTokenId) {
        if (task.type === "CUSTOM_QUERY") throw new NotFoundException();
        access.require("api.reports.generate", "profile:" + task.profileId);
      }
      if (!cancellationAllowed(access, userId, task))
        throw new ForbiddenException();
      const result = await cancelTask(tx, task);
      return { id: result.id, status: result.status };
    });
  }

  retry(request: SessionRequest, id: string, key: string) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const task = await tx.task.findUnique({
        where: { id },
        include: { profile: true, revision: { select: { configJson: true } } },
      });
      if (
        !task ||
        !readProfile(access, task.profile, userId) ||
        !(await tx.task.findFirst({
          where: { id, ...visibleTasks(access, userId, [task.profileId]) },
          select: { id: true },
        }))
      )
        throw new NotFoundException();
      access.require("tasks.retry", "profile:" + task.profileId);
      if (
        task.status !== "FAILED" ||
        task.errorCode === "REPORT_FINALIZATION_FAILED" ||
        task.type === "CUSTOM_QUERY" ||
        task.type === "INTERNAL_REPORT" ||
        !task.profile.isActive
      )
        throw new ConflictException();
      const options = normalizedOptions(
        input(storedOptions.refine(validSearchPeriod), task.requestConfig),
      );
      this.checkProvider(options);
      if (!personalReportTypes.includes(task.type))
        access.require("reports.force_refresh", "profile:" + task.profileId);
      requireGeneration(access, task.profileId, options);
      const supplementalQueries =
        task.type === "SUPPLEMENTAL_REPORT"
          ? z
              .object({ supplementalQueries: supplementQueries })
              .safeParse(task.requestConfig).data?.supplementalQueries
          : undefined;
      if (supplementalQueries)
        access.require(
          "reports.generate_custom_query",
          "profile:" + task.profileId,
        );
      return submitProfile(tx, {
        supplementalQueries,
        global:
          globalReportTypes.includes(task.type) ||
          task.type === "SUPPLEMENTAL_REPORT",
        supplemental: task.type === "SUPPLEMENTAL_REPORT",
        profileId: task.profileId,
        profileRevision: task.profileRevision,
        profileConfig: task.revision.configJson,
        options,
        initiatedById: userId,
        priority: 15,
        now: new Date(),
        idempotency: { key, intent: hashGeneration(["retry", task.id]) },
      });
    });
  }

  async reports(
    request: MonitoringActor,
    id: string,
    offset?: number,
    includePartial = false,
  ) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(
      db,
      userId,
      request.sessionId,
      request.apiTokenId,
    );
    const profile = await visibleProfile(db, access, userId, id);
    access.require("reports.view", "profile:" + id);
    if (request.apiTokenId) access.require("api.reports.read", "profile:" + id);
    const latestFields = {
      id: true,
      version: true,
      generatedAt: true,
      summary: true,
      status: true,
      task: {
        select: { type: true, requestConfig: true, profileRevision: true },
      },
      content: offset === undefined,
      rendererVersion: true,
    } as const;
    const report = await db.report.findUnique({
      where: { key: "profile:" + id },
      select: {
        id: true,
        latestSuccessfulVersion: { select: latestFields },
        versions: {
          orderBy: { version: "desc" },
          ...paging(offset, 30),
          select: {
            id: true,
            version: true,
            status: true,
            generatedAt: true,
            summary: true,
            rendererVersion: true,
          },
        },
      },
    });
    const withHtml = <T extends { rendererVersion: string | null }>({
      rendererVersion,
      ...entry
    }: T) => ({
      ...entry,
      hasHtml: Boolean(rendererVersion),
    });
    const versions = report?.versions.map(withHtml) ?? [];
    const paged =
      offset === undefined ? undefined : pageResult(versions, offset);
    const latest =
      includePartial && report
        ? await db.reportVersion.findFirst({
            where: {
              reportId: report.id,
              status: { in: ["SUCCESS", "PARTIAL"] },
            },
            orderBy: { version: "desc" },
            select: latestFields,
          })
        : report?.latestSuccessfulVersion;
    const latestVersion = latest && withHtml(latest);
    const task = latestVersion?.task;
    return {
      latest: latestVersion
        ? {
            ...latestVersion,
            ...(offset === undefined && {
              content: displayContent(latestVersion.content),
            }),
            task: undefined,
            taskType: task?.type,
            launch:
              task &&
              launchDefaults(
                task.requestConfig,
                task.profileRevision,
                profile.currentRevision,
              ),
          }
        : null,
      versions: paged?.items ?? versions,
      ...(paged && { nextOffset: paged.nextOffset }),
    };
  }

  async reportPreview(
    request: SessionRequest,
    id: string,
    known: string,
    range?: ArticleRange,
  ) {
    const db = this.runtime.database;
    const user = request.account.id;
    const access = await readAccess(db, user, request.sessionId);
    await visibleProfile(db, access, user, id);
    access.require("reports.view", "profile:" + id);
    return this.previewFor(
      { profileId: id, type: { in: globalReportTypes } },
      { report: { key: "profile:" + id } },
      known,
      request.sessionId,
      access.allows("reports.delete", "profile:" + id),
      range,
      undefined,
      access.allows("reports.media_regionality", "profile:" + id),
    );
  }

  async taskPreview(
    request: SessionRequest,
    id: string,
    known: string,
    range?: ArticleRange,
  ) {
    const task = await this.task(request, id);
    const access = await readAccess(
      this.runtime.database,
      request.account.id,
      request.sessionId,
    );
    access.require("reports.view", "profile:" + task.profileId);
    const preview = await this.previewFor(
      { id },
      { taskId: id },
      known,
      request.sessionId,
      this.canDeleteVersion(access, request.account.id, task),
      range,
      undefined,
      task.type !== "INTERNAL_REPORT" &&
        access.allows("reports.media_regionality", "profile:" + task.profileId),
    );
    return task.type === "INTERNAL_REPORT"
      ? { ...preview, internal: true, profileName: task.profile.name }
      : preview;
  }

  private async previewFor(
    task: Prisma.TaskWhereInput,
    report: Prisma.ReportVersionWhereInput,
    known: string,
    sessionId: string,
    canDelete: boolean,
    range?: ArticleRange,
    versionId?: string,
    canClassifyMedia = false,
  ) {
    const db = this.runtime.database;
    const live =
      !versionId &&
      (await db.collectionRun.findFirst({
        where: {
          preview: { not: Prisma.DbNull },
          task: { ...task, status: "RUNNING" },
        },
        orderBy: [{ task: { createdAt: "desc" } }, { taskId: "desc" }],
        select: { taskId: true, liveRevision: true },
      }));
    if (live) {
      const cursor = live.taskId + "." + live.liveRevision;
      if (range) {
        const page = await reportPage(
          this.runtime,
          sessionId,
          { live: true, id: live.taskId },
          range,
          known,
        );
        if (page) return { live: true, ...page };
      }
      if (cursor === known) return { cursor };
      const row = await db.collectionRun.findUnique({
        where: { taskId: live.taskId },
        select: { preview: true },
      });
      if (row?.preview)
        return { cursor, live: true, content: displayContent(row.preview) };
    }
    const version = await db.reportVersion.findFirst({
      where: {
        ...report,
        ...(!versionId && { status: { in: ["SUCCESS", "PARTIAL"] } }),
      },
      orderBy: { version: "desc" },
      select: {
        id: true,
        version: true,
        status: true,
        generatedAt: true,
        rendererVersion: true,
        gotoIndexed: true,
        gotoRevision: true,
        gotoWatchedUntil: true,
        mediaEnabled: true,
        mediaDueAt: true,
        mediaError: true,
      },
    });
    const revision = version
      ? range?.deferGoto || range?.batch?.after
        ? version.gotoRevision
        : await updateReportGoto(db, version, Boolean(range?.watch))
      : 0;
    const cursor = version
      ? revision
        ? version.id + "." + revision
        : version.id
      : "empty";
    const versionInfo = version && {
      id: version.id,
      version: version.version,
      status: version.status,
      generatedAt: version.generatedAt,
      rendererVersion: version.rendererVersion,
      hasHtml: Boolean(version.rendererVersion),
      canDelete,
      canClassifyMedia,
      mediaEnabled: version.mediaEnabled,
      mediaQueued: Boolean(version.mediaDueAt),
      mediaError: version.mediaError,
    };
    if (range && version) {
      const [page] = await Promise.all([
        reportPage(
          this.runtime,
          sessionId,
          { live: false, id: version.id },
          range,
          known,
        ),
        range.deferGoto && !range.batch?.after
          ? watchReportGoto(db, version)
          : undefined,
      ]);
      if (page)
        return {
          live: false,
          version: versionInfo,
          ...page,
        };
    }
    const policy = version && (await readReportPolicy(db));
    if (!policy?.relevanceEnabled && cursor === known) return { cursor };
    const rank =
      version && policy?.relevanceEnabled
        ? await db.reportVersion.findUnique({
            where: { id: version.id },
            select: { gotoRevision: true, ...reportRelevanceFields },
          })
        : null;
    const rankedCursor = reportOrderCursor(
      cursor,
      rank && relevanceOrderFor(true, rank),
    );
    if (rankedCursor === known) return { cursor: rankedCursor };
    const stored =
      version &&
      (await db.reportVersion.findUnique({
        where: { id: version.id },
        select: { content: true, gotoRevision: true, ...reportRelevanceFields },
      }));
    if (version && !stored)
      return { cursor: "empty", live: false, content: null };
    const order =
      stored && relevanceOrderFor(Boolean(policy?.relevanceEnabled), stored);
    const baseCursor =
      version && stored
        ? version.id + (stored.gotoRevision ? "." + stored.gotoRevision : "")
        : cursor;
    return {
      cursor: reportOrderCursor(baseCursor, order),
      live: false,
      content: displayContent(
        orderedReportContent(stored?.content ?? null, order),
      ),
      version: versionInfo,
    };
  }

  async externalProfiles(request: MonitoringActor, id?: string) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(
      db,
      userId,
      request.sessionId,
      request.apiTokenId,
    );
    const profiles = await db.profile.findMany({
      where: { id },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const data = profiles
      .filter(
        (profile) =>
          readProfile(access, profile, userId) &&
          access.allows("api.reports.read", "profile:" + profile.id),
      )
      .map(({ id, name, profileType, currentRevision, isActive }) => ({
        id,
        name,
        type: profileType,
        revision: currentRevision,
        isActive,
      }));
    if (!id) return data;
    if (!data.length) throw new NotFoundException();
    return data[0];
  }

  async externalLatest(request: MonitoringActor, id: string) {
    const { latest } = await this.reports(request, id);
    if (!latest) throw new NotFoundException();
    return {
      profileId: id,
      report: latest,
      contentUrl: latest.hasHtml
        ? "/api/v1/external/report-versions/" + latest.id
        : null,
    };
  }

  async reportHtml(
    request: SessionRequest,
    id: string,
    version: number,
    download: boolean,
  ) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    await visibleProfile(db, access, userId, id);
    access.require("reports.view", "profile:" + id);
    if (download) access.require("reports.export", "profile:" + id);
    const report = await db.reportVersion.findFirst({
      where: { version, report: { key: "profile:" + id } },
      select: reportHtmlFields,
    });
    if (!report?.html) throw new NotFoundException();
    if ((await updateReportGoto(db, report, false)) === report.gotoRevision)
      return this.storedReportHtml(report);
    const updated = await db.reportVersion.findUnique({
      where: { id: report.id },
      select: reportHtmlFields,
    });
    if (!updated) throw new NotFoundException();
    return this.storedReportHtml(updated);
  }

  private async storedReportHtml(
    report: Prisma.ReportVersionGetPayload<{ select: typeof reportHtmlFields }>,
  ) {
    if (!report.html) throw new NotFoundException();
    if (!isRenderedReport(report.content)) return report.html;
    const db = this.runtime.database;
    const policy = await readReportPolicy(db);
    const order = relevanceOrderFor(policy.relevanceEnabled, report);
    if (
      !order &&
      report.rendererVersion === reportRendererVersion &&
      !policy.highlightKeywords &&
      !report.mediaEnabled
    )
      return report.html;

    let content = order
      ? {
          ...report.content,
          entries: reorderReportEntries(report.content.entries, order),
        }
      : report.content;
    if (report.mediaEnabled) {
      const results = await readReportExportMedia(db, report.id);
      if (results.size)
        content = {
          ...content,
          entries: content.entries.map((entry) => {
            const media = entry.url && results.get(entry.url);
            return media ? { ...entry, media } : entry;
          }),
        };
    }
    return renderReport(
      content,
      policy.highlightKeywords,
      policy.importantKeywordColor,
    );
  }

  async reportOwners(request: SessionRequest) {
    const db = this.runtime.database;
    const user = request.account.id;
    const access = await readAccess(db, user, request.sessionId);
    access.requireReportConnection();
    const privateProfiles = (await db.profile.findMany())
      .filter(
        (profile) =>
          readProfile(access, profile, user) &&
          access.allows("reports.view", "profile:" + profile.id) &&
          access.allows("reports.view_all", "profile:" + profile.id),
      )
      .map(({ id }) => id);
    if (!privateProfiles.length)
      return { allowed: access.allows("reports.view_all"), owners: [] };
    const owners = await db.user.findMany({
      where: {
        initiatedTasks: {
          some: {
            profileId: { in: privateProfiles },
            type: { in: personalReportTypes },
            reportVersion: { isNot: null },
          },
        },
      },
      select: { id: true, displayName: true, email: true },
      orderBy: [{ displayName: "asc" }, { id: "asc" }],
    });
    return { allowed: true, owners };
  }

  async history(
    request: SessionRequest,
    offset: number,
    scope: "all" | "global" | "own" | "user",
    owner?: string,
  ) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    access.requireReportConnection();
    const profiles = (await db.profile.findMany()).filter(
      (profile) =>
        readProfile(access, profile, userId) &&
        access.allows("reports.view", "profile:" + profile.id),
    );
    const readable = profiles.map(({ id }) => id);
    const privateAccess = readable.filter((id) =>
      access.allows("reports.view_all", "profile:" + id),
    );
    if (scope === "user" && (!owner || !privateAccess.length))
      throw new ForbiddenException();
    const eligibility: Prisma.TaskWhereInput =
      scope === "global"
        ? { profileId: { in: readable }, type: { notIn: personalReportTypes } }
        : scope === "own"
          ? {
              profileId: { in: readable },
              type: { in: personalReportTypes },
              initiatedById: userId,
            }
          : scope === "user"
            ? {
                profileId: { in: privateAccess },
                type: { in: personalReportTypes },
                initiatedById: owner,
              }
            : {
                profileId: { in: readable },
                OR: [
                  { type: { notIn: personalReportTypes } },
                  { initiatedById: userId },
                  { profileId: { in: privateAccess } },
                ],
              };
    const pageSize = 25;
    const rows = await db.reportVersion.findMany({
      where: {
        task: eligibility,
      },
      orderBy: [{ generatedAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: pageSize + 1,
      select: {
        id: true,
        version: true,
        status: true,
        generatedAt: true,
        rendererVersion: true,
        task: {
          select: {
            id: true,
            type: true,
            profileId: true,
            initiatedById: true,
            profile: { select: { name: true } },
          },
        },
      },
    });
    return {
      items: rows
        .slice(0, pageSize)
        .map(({ task, rendererVersion, ...row }) => ({
          ...row,
          taskId: task.id,
          profileName: task.profile.name,
          private: personalReportTypes.includes(task.type),
          hasHtml: Boolean(rendererVersion),
          canDelete: this.canDeleteVersion(access, userId, task),
          canExport: access.allows(
            "reports.export",
            "profile:" + task.profileId,
          ),
        })),
      nextOffset: rows.length > pageSize ? offset + pageSize : null,
    };
  }

  private async visibleVersion(
    db: Prisma.TransactionClient,
    access: Access,
    userId: string,
    id: string,
  ) {
    access.requireReportConnection();
    const row = await db.reportVersion.findUnique({
      where: { id },
      select: {
        id: true,
        task: {
          select: {
            type: true,
            profileId: true,
            initiatedById: true,
            profile: true,
          },
        },
      },
    });
    const task = row?.task;
    if (
      !task ||
      !readProfile(access, task.profile, userId) ||
      !access.allows("reports.view", "profile:" + task.profileId) ||
      (personalReportTypes.includes(task.type) &&
        task.initiatedById !== userId &&
        !access.allows("reports.view_all", "profile:" + task.profileId))
    )
      throw new NotFoundException();
    return task;
  }

  private canDeleteVersion(
    access: Access,
    userId: string,
    task: { type: TaskType; profileId: string; initiatedById: string | null },
  ) {
    return (
      access.allows("reports.delete", "profile:" + task.profileId) ||
      (personalReportTypes.includes(task.type) && task.initiatedById === userId)
    );
  }

  async versionPreview(
    request: SessionRequest,
    id: string,
    known: string,
    range?: ArticleRange,
  ) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    const task = await this.visibleVersion(db, access, request.account.id, id);
    const preview = await this.previewFor(
      {},
      { id },
      known,
      request.sessionId,
      this.canDeleteVersion(access, request.account.id, task),
      range,
      id,
      task.type !== "INTERNAL_REPORT" &&
        access.allows("reports.media_regionality", "profile:" + task.profileId),
    );
    return {
      ...preview,
      canExport: access.allows("reports.export", "profile:" + task.profileId),
      profileName: task.profile.name,
      personal: personalReportTypes.includes(task.type),
      ...(task.type === "INTERNAL_REPORT" && { internal: true }),
    };
  }

  deleteVersion(request: SessionRequest, id: string) {
    return this.mutate(request, async (tx, access) => {
      const task = await this.visibleVersion(
        tx,
        access,
        request.account.id,
        id,
      );
      if (!this.canDeleteVersion(access, request.account.id, task))
        throw new ForbiddenException();
      await deleteReportVersions(tx, [id]);
      await recordAudit(tx, request.account.id, "reports.deleted", id);
    });
  }

  setVersionMedia(request: SessionRequest, id: string, enabled: boolean) {
    return this.mutate(request, async (tx, access) => {
      const task = await this.visibleVersion(
        tx,
        access,
        request.account.id,
        id,
      );
      access.require("reports.media_regionality", "profile:" + task.profileId);
      if (task.type === "INTERNAL_REPORT") throw new ConflictException();
      const changed = await tx.reportVersion.updateMany({
        where: { id, status: { in: ["SUCCESS", "PARTIAL"] } },
        data: {
          mediaEnabled: enabled,
          mediaDueAt: enabled ? new Date() : null,
          mediaLease: null,
          mediaError: null,
          mediaRevision: { increment: 1 },
        },
      });
      if (!changed.count) throw new ConflictException();
      await recordAudit(tx, request.account.id, "reports.media_updated", id, {
        enabled,
      });
      return { enabled };
    });
  }

  async versionContent(
    request: MonitoringActor,
    id: string,
    format: "html" | "json" | "csv",
    download: boolean,
  ) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(
      db,
      userId,
      request.sessionId,
      request.apiTokenId,
    );
    access.requireReportConnection();
    let version = await db.reportVersion.findUnique({
      where: { id },
      include: { task: { include: { profile: true } } },
    });
    if (!version) throw new NotFoundException();
    const { task } = version;
    const scope = "profile:" + task.profileId;
    if (
      !readProfile(access, task.profile, userId) ||
      !access.allows("reports.view", scope) ||
      (personalReportTypes.includes(task.type) &&
        task.initiatedById !== userId &&
        !access.allows("reports.view_all", scope))
    )
      throw new NotFoundException();
    if (request.apiTokenId) {
      if (
        personalReportTypes.includes(task.type) &&
        task.initiatedById !== userId
      )
        throw new NotFoundException();
      access.require("api.reports.read", scope);
    }
    if (download || format !== "html") access.require("reports.export", scope);
    if ((await updateReportGoto(db, version, false)) !== version.gotoRevision) {
      version = await db.reportVersion.findUnique({
        where: { id },
        include: { task: { include: { profile: true } } },
      });
      if (!version) throw new NotFoundException();
    }
    if (format === "html" && version.html)
      return this.storedReportHtml(version);
    const policy = await readReportPolicy(db);
    const content = orderedReportContent(
      version.content,
      relevanceOrderFor(policy.relevanceEnabled, version),
    );
    if (format === "json" && content !== null) {
      const debugLinks =
        isRenderedReport(version.content) && !version.content.debugLinks
          ? await recoverReportDebugLinks(
              db,
              version.taskId,
              task.requestConfig,
              version.generatedAt,
            )
          : undefined;
      return JSON.stringify(
        {
          id,
          version: version.version,
          status: version.status,
          generatedAt: version.generatedAt,
          summary: version.summary,
          content: debugLinks ? { ...object(content), debugLinks } : content,
        },
        null,
        2,
      );
    }
    if (format === "csv") {
      const csv = exportReportCsv(content);
      if (csv !== null) return csv;
    }
    throw new NotFoundException();
  }

  async schedules(request: SessionRequest) {
    const db = this.runtime.database;
    const access = await readAccess(db, request.account.id, request.sessionId);
    access.require("admin.schedules.manage");
    const [all, profiles] = await Promise.all([
      db.profileSchedule.findMany({ orderBy: { id: "asc" } }),
      db.profile.findMany({
        where: { isActive: true },
        orderBy: { name: "asc" },
      }),
    ]);
    const visible = profiles.filter((profile) =>
      readProfile(access, profile, request.account.id),
    );
    return {
      provider: {
        searchTypes: this.runtime.config.TWO_CAPTCHA_GOOGLE_TYPES,
        withAi: this.runtime.config.TWO_CAPTCHA_WITH_AI,
      },
      schedules: all.filter(
        (schedule) =>
          !schedule.profileId ||
          visible.some((profile) => profile.id === schedule.profileId),
      ),
      profiles: visible.map(({ id, name, profileType }) => ({
        id,
        name,
        profileType,
      })),
    };
  }

  schedule(
    request: SessionRequest,
    id: string | null,
    body: z.infer<typeof scheduleBody>,
    supplement?: string | null,
  ) {
    return this.mutate(request, async (tx, access) => {
      access.require("admin.schedules.manage");
      const supplemental = supplement !== undefined;
      const key = supplemental
        ? supplementalScheduleId(supplement ?? randomUUID())
        : id
          ? profileScheduleId(id)
          : globalScheduleId;
      let options = body.options;
      if (id) {
        const profile = await visibleProfile(
          tx,
          access,
          request.account.id,
          id,
        );
        if (
          !profile.isActive ||
          ((supplemental || profile.profileType !== "STANDARD") &&
            body.policy === "INHERIT")
        )
          throw new BadRequestException();
        if (
          supplement &&
          !(await tx.profileSchedule.findFirst({
            where: { id: key, profileId: id, supplemental: true },
            select: { id: true },
          }))
        )
          throw new NotFoundException();
        if (supplemental && body.policy === "CUSTOM") {
          const revision = await tx.profileRevision.findUniqueOrThrow({
            where: {
              profileId_revision: {
                profileId: id,
                revision: profile.currentRevision,
              },
            },
            select: { configJson: true },
          });
          if (
            options.queryIndexes &&
            options.profileRevision !== undefined &&
            options.profileRevision !== profile.currentRevision
          )
            throw new ConflictException(
              "Профиль обновился. Заново выберите запросы.",
            );
          try {
            prepareGeneration(
              revision.configJson,
              scheduledGenerationOptions(options, new Date(), body.timezone),
            );
          } catch (error) {
            if (!(error instanceof GenerationError)) throw error;
            throw new BadRequestException(
              "Проверьте выбранные запросы профиля.",
            );
          }
          options = { ...options, profileRevision: profile.currentRevision };
        }
      } else if (body.policy === "INHERIT") {
        throw new BadRequestException();
      }
      const rule = {
        kind: body.kind,
        cron: body.kind === "CRON" ? body.cron.trim() : null,
        intervalMins: body.kind === "INTERVAL" ? body.intervalMins : null,
        timezone: body.timezone,
        windowStart: body.window?.start ?? null,
        windowEnd: body.window?.end ?? null,
        activeFrom: body.activeFrom ? new Date(body.activeFrom) : null,
        activeUntil: body.activeUntil ? new Date(body.activeUntil) : null,
      };
      const now = new Date();
      if (body.policy === "CUSTOM")
        this.checkProvider(
          scheduledGenerationOptions(body.options, now, body.timezone),
        );
      const nextRunAt =
        body.policy === "CUSTOM" ? nextSchedule(rule, now) : null;
      if (body.policy === "CUSTOM" && !nextRunAt)
        throw new BadRequestException();
      const data = {
        ...rule,
        policy: body.policy,
        settings: options,
        nextRunAt,
        lastError: null,
      };
      const result = await tx.profileSchedule.upsert({
        where: { id: key },
        create: { id: key, profileId: id, supplemental, ...data },
        update: data,
      });
      await recordAudit(tx, request.account.id, "schedule.updated", key, {
        policy: body.policy,
        kind: body.kind,
      });
      return result;
    });
  }
}

@ApiTags("Monitoring")
@ApiCookieAuth("session")
@UseGuards(SessionGuard)
@Controller()
export class MonitoringController {
  constructor(private readonly service: MonitoringService) {}

  @Post("profiles/:id/generate")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiInput(generationOptions)
  generate(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
    @Body() value: unknown,
  ) {
    return this.service.generate(
      request,
      input(profileId, id),
      input(keySchema, key),
      input(generationOptions, value ?? {}),
    );
  }

  @Post("profiles/:id/supplement")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiInput(supplementBody)
  supplement(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
    @Body() value: unknown,
  ) {
    const { queries, ...options } = input(supplementBody, value ?? {});
    return this.service.generate(
      request,
      input(profileId, id),
      input(keySchema, key),
      { ...options, forceRefresh: true },
      { kind: "supplement", queries },
    );
  }

  @Post("profiles/:id/search")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiInput(quickQueryBody)
  search(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
    @Body() value: unknown,
  ) {
    const { query, ...options } = input(quickQueryBody, value);
    return this.service.generate(
      request,
      input(profileId, id),
      input(keySchema, key),
      { ...options, groupIds: [], forceRefresh: false },
      { kind: "quick", query },
    );
  }

  @Post("profiles/:id/internal-report")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiInput(internalReportBody)
  internalReport(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
    @Body() value: unknown,
  ) {
    return this.service.internalReport(
      request,
      input(profileId, id),
      input(keySchema, key),
      input(internalReportBody, value ?? {}),
    );
  }

  @Get("tasks")
  tasks(@Req() request: SessionRequest, @Query("offset") offset?: string) {
    return this.service.list(request, optionalOffset(offset));
  }

  @Get("tasks/:id")
  task(@Req() request: SessionRequest, @Param("id") id: string) {
    return this.service.task(request, input(uuid, id));
  }

  @Post("tasks/:id/cancel")
  @HttpCode(200)
  cancel(@Req() request: SessionRequest, @Param("id") id: string) {
    return this.service.cancel(request, input(uuid, id));
  }

  @Post("tasks/:id/retry")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  retry(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
  ) {
    return this.service.retry(request, input(uuid, id), input(keySchema, key));
  }

  @Get("profiles/:id/my-requests")
  myRequests(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("offset") offset?: string,
  ) {
    return this.service.myRequests(
      request,
      input(profileId, id),
      optionalOffset(offset) ?? 0,
    );
  }

  @Get("profiles/:id/report")
  report(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("offset") offset?: string,
    @Query("includePartial") includePartial?: string,
  ) {
    return this.service.reports(
      request,
      input(profileId, id),
      optionalOffset(offset),
      includePartial === "1",
    );
  }

  @Get("profiles/:id/report-preview")
  preview(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("known") known?: string,
    @Query("page") page?: string,
    @Query("items") items?: string,
    @Query("queries") queries?: string,
    @Query("q") search?: string,
    @Query("watch") watch?: string,
    @Query("allowedDomains") allowedDomains?: string,
    @Query("excludedDomains") excludedDomains?: string,
    @Query("mediaCountry") mediaCountry?: string,
    @Query("mediaFilter") mediaFilter?: string,
    @Query("batch") batch?: string,
  ) {
    return this.service.reportPreview(
      request,
      input(profileId, id),
      input(z.string().max(112), known ?? ""),
      articleRange(
        page,
        items,
        queries,
        search,
        watch,
        allowedDomains,
        excludedDomains,
        mediaCountry,
        mediaFilter,
        batch,
      ),
    );
  }

  @Get("tasks/:id/report-preview")
  taskPreview(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("known") known?: string,
    @Query("page") page?: string,
    @Query("items") items?: string,
    @Query("queries") queries?: string,
    @Query("q") search?: string,
    @Query("watch") watch?: string,
    @Query("allowedDomains") allowedDomains?: string,
    @Query("excludedDomains") excludedDomains?: string,
    @Query("mediaCountry") mediaCountry?: string,
    @Query("mediaFilter") mediaFilter?: string,
    @Query("batch") batch?: string,
  ) {
    return this.service.taskPreview(
      request,
      input(uuid, id),
      input(z.string().max(112), known ?? ""),
      articleRange(
        page,
        items,
        queries,
        search,
        watch,
        allowedDomains,
        excludedDomains,
        mediaCountry,
        mediaFilter,
        batch,
      ),
    );
  }

  @Get("reports/:id/preview")
  versionPreview(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("known") known?: string,
    @Query("page") page?: string,
    @Query("items") items?: string,
    @Query("queries") queries?: string,
    @Query("q") search?: string,
    @Query("watch") watch?: string,
    @Query("allowedDomains") allowedDomains?: string,
    @Query("excludedDomains") excludedDomains?: string,
    @Query("mediaCountry") mediaCountry?: string,
    @Query("mediaFilter") mediaFilter?: string,
    @Query("batch") batch?: string,
  ) {
    return this.service.versionPreview(
      request,
      input(uuid, id),
      input(z.string().max(112), known ?? ""),
      articleRange(
        page,
        items,
        queries,
        search,
        watch,
        allowedDomains,
        excludedDomains,
        mediaCountry,
        mediaFilter,
        batch,
      ),
    );
  }

  @Put("reports/:id/media-regionality")
  versionMedia(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.setVersionMedia(
      request,
      input(uuid, id),
      input(z.strictObject({ enabled: z.boolean() }), value).enabled,
    );
  }

  @Delete("reports/:id")
  @HttpCode(204)
  async deleteVersion(@Req() request: SessionRequest, @Param("id") id: string) {
    await this.service.deleteVersion(request, input(uuid, id));
  }

  @Get("profiles/:id/report/:version/html")
  async htmlReport(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Param("version") version: string,
    @Query("download") download: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const safeId = input(profileId, id);
    const safeVersion = input(
      z.coerce.number().int().positive().max(2147483647),
      version,
    );
    const html = await this.service.reportHtml(
      request,
      safeId,
      safeVersion,
      download === "1",
    );
    response.type("html");
    response.setHeader(
      "Content-Disposition",
      (download === "1" ? "attachment" : "inline") +
        '; filename="report-' +
        safeId +
        "-" +
        safeVersion +
        '.html"',
    );
    response.setHeader(
      "Content-Security-Policy",
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    return html;
  }

  @Get("reports/owners")
  owners(@Req() request: SessionRequest) {
    return this.service.reportOwners(request);
  }

  @Get("reports")
  history(
    @Req() request: SessionRequest,
    @Query("offset") offset?: string,
    @Query("scope") scope?: string,
    @Query("owner") owner?: string,
  ) {
    return this.service.history(
      request,
      optionalOffset(offset) ?? 0,
      input(z.enum(["all", "global", "own", "user"]), scope ?? "all"),
      owner === undefined ? undefined : input(uuid, owner),
    );
  }

  @Get("reports/:id/content")
  async versionContent(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Query("format") format: string | undefined,
    @Query("download") download: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const version = input(uuid, id);
    const kind = input(z.enum(["html", "json", "csv"]), format ?? "html");
    const attachment = kind !== "html" || download === "1";
    const content = await this.service.versionContent(
      request,
      version,
      kind,
      attachment,
    );
    response.type(kind);
    response.setHeader(
      "Content-Disposition",
      (attachment ? "attachment" : "inline") +
        '; filename="report-' +
        version +
        "." +
        kind +
        '"',
    );
    if (kind === "html")
      response.setHeader(
        "Content-Security-Policy",
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
    return content;
  }

  @Get("admin/schedules")
  schedules(@Req() request: SessionRequest) {
    return this.service.schedules(request);
  }

  @Put("admin/schedules/global")
  @ApiInput(scheduleBody)
  global(@Req() request: SessionRequest, @Body() value: unknown) {
    return this.service.schedule(request, null, input(scheduleBody, value));
  }

  @Put("admin/schedules/profiles/:id")
  @ApiInput(scheduleBody)
  schedule(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.schedule(
      request,
      input(profileId, id),
      input(scheduleBody, value),
    );
  }

  @Post("admin/schedules/profiles/:id/supplements")
  @ApiInput(scheduleBody)
  addSupplement(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.schedule(
      request,
      input(profileId, id),
      input(scheduleBody, value),
      null,
    );
  }

  @Put("admin/schedules/profiles/:id/supplements/:supplement")
  @ApiInput(scheduleBody)
  editSupplement(
    @Req() request: SessionRequest,
    @Param("id") id: string,
    @Param("supplement") supplement: string,
    @Body() value: unknown,
  ) {
    return this.service.schedule(
      request,
      input(profileId, id),
      input(scheduleBody, value),
      input(uuid, supplement),
    );
  }
}
