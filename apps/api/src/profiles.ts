import { optionalOffset, pageResult, paging } from "./pagination";
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  HttpCode,
  ForbiddenException,
  Get,
  Injectable,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { type Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  identityLock,
  profileLock,
  recordAudit,
  viewProfiles,
} from "../../../packages/core/src/access";
import type { ApiConfig } from "../../../packages/core/src/config";
import { readAccess, type Access } from "./access";
import {
  apiTypes,
  collectionModes,
  defaultGeneration,
  GenerationError,
  prepareGeneration,
} from "../../../packages/core/src/generation";
import { ProfileSummary, ProfileView } from "./dto";
import { ApiInput, input, profileId } from "./inputs";
import { Runtime } from "./runtime";
import { rssKeywordsInput } from "../../../packages/core/src/rss/settings";
import { activeStatuses, taskLock } from "../../../packages/core/src/tasks";
import { SessionGuard, type SessionRequest } from "./session";

const query = z.string().trim().min(1).max(2048);
const domain = z.string().trim().min(1).max(253);
const settings = z.looseObject({
  name: z.string().trim().min(1).max(100),
  region: z.string().max(20).optional(),
  interfaceLang: z.string().max(35).optional(),
  resultLangs: z
    .union([z.string().max(2000), z.array(z.string().max(35)).max(50)])
    .optional(),
  profileGroup: z.string().max(80).optional(),
  queries: z.array(query).max(500).optional(),
  rssKeywords: rssKeywordsInput.optional(),
  importantKeywords: rssKeywordsInput.optional(),
  queryGroups: z
    .array(
      z.looseObject({
        id: z.string().max(100).optional(),
        name: z.string().trim().min(1).max(80),
        queries: z.array(query).max(500),
      }),
    )
    .max(100)
    .optional(),
  allowedDomains: z.array(domain).max(250).optional(),
  excludedDomains: z.array(domain).max(250).optional(),
  queryGroupsRevision: z.number().int().min(0).max(100).optional(),
});
const createBody = z.strictObject({ config: settings });
const draftBody = createBody.extend({
  baseRevision: z.number().int().positive(),
});
const metadataBody = z
  .strictObject({
    visibility: z.enum(["SHARED", "PRIVATE"]).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0);
const revisionNumber = z.coerce.number().int().positive().max(2147483647);

type Request = SessionRequest;
const summary = {
  id: true,
  name: true,
  profileType: true,
  visibility: true,
  isActive: true,
  deletedAt: true,
  ownerUserId: true,
  currentRevision: true,
} satisfies Prisma.ProfileSelect;

type Profile = Prisma.ProfileGetPayload<{ select: typeof summary }>;

export function readProfile(access: Access, profile: Profile, userId: string) {
  const scope = "profile:" + profile.id;
  const manager = access.allows("admin.profiles.manage", scope);
  const owner = profile.ownerUserId === userId;
  return (
    profile.deletedAt === null &&
    access.allows(viewProfiles, scope) &&
    (profile.isActive ||
      owner ||
      manager ||
      canEdit(access, profile, userId)) &&
    (profile.visibility === "SHARED" || owner || manager)
  );
}

function canEdit(access: Access, profile: Profile, userId: string) {
  const scope = "profile:" + profile.id;
  if (profile.profileType === "STANDARD")
    return access.allows("profiles.manage_standard", scope);
  if (profile.ownerUserId === userId)
    return (
      access.allows("profiles.edit_custom", scope) ||
      access.allows("admin.profiles.manage", scope)
    );
  return access.allows("admin.profiles.manage", scope);
}

function canDelete(access: Access, profile: Profile, userId: string) {
  if (!canEdit(access, profile, userId)) return false;
  return (
    profile.profileType === "STANDARD" ||
    profile.visibility === "PRIVATE" ||
    access.allows("admin.profiles.manage", "profile:" + profile.id)
  );
}

function configGroup(value: Prisma.JsonValue) {
  const name =
    value && typeof value === "object" && !Array.isArray(value)
      ? value.profileGroup
      : undefined;
  return typeof name === "string" ? name.trim() : "";
}

function view(
  profile: Profile,
  access: Access,
  userId: string,
  config: ApiConfig,
) {
  return {
    id: profile.id,
    name: profile.name,
    revision: profile.currentRevision,
    type: profile.profileType,
    visibility: profile.visibility,
    isActive: profile.isActive,
    canEdit: canEdit(access, profile, userId),
    canDelete: canDelete(access, profile, userId),
    monitoring: {
      collectorEnabled: config.COLLECTION_ENABLED,
      withAi: config.TWO_CAPTCHA_WITH_AI,
      canQuickSearch:
        profile.isActive &&
        access.allows("reports.generate_custom_query", "profile:" + profile.id),
      canExport: access.allows("reports.export", "profile:" + profile.id),
      canReadReports: access.allows("reports.view", "profile:" + profile.id),
      canClassifyMedia: access.allows(
        "reports.media_regionality",
        "profile:" + profile.id,
      ),
      canGenerate:
        profile.isActive &&
        access.allows("reports.generate_profile", "profile:" + profile.id),
      canForceRefresh: access.allows(
        "reports.force_refresh",
        "profile:" + profile.id,
      ),
      modes: collectionModes.filter((mode) =>
        access.allows(`collection.mode.${mode}`, "profile:" + profile.id),
      ),
      searchTypes: apiTypes.filter(
        (type) =>
          config.TWO_CAPTCHA_GOOGLE_TYPES.includes(type) &&
          access.allows(
            `collection.google_api_type.${type}`,
            "profile:" + profile.id,
          ),
      ),
    },
    canChangeVisibility:
      profile.profileType === "CUSTOM" &&
      access.allows("admin.profiles.manage", "profile:" + profile.id),
  };
}

@Injectable()
export class ProfileService {
  constructor(private readonly runtime: Runtime) {}

  private async profile(
    db: Prisma.TransactionClient,
    access: Access,
    userId: string,
    id: string,
  ) {
    const profile = await db.profile.findUnique({
      where: { id },
      select: summary,
    });
    if (!profile || !readProfile(access, profile, userId))
      throw new NotFoundException();
    return profile;
  }

  private async editable(
    db: Prisma.TransactionClient,
    access: Access,
    userId: string,
    id: string,
  ) {
    const profile = await this.profile(db, access, userId, id);
    if (!canEdit(access, profile, userId)) throw new ForbiddenException();
    return profile;
  }

  private mutate<T>(
    request: Request,
    operation: (tx: Prisma.TransactionClient, access: Access) => Promise<T>,
  ) {
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      await profileLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      return operation(tx, access);
    });
  }

  async list(request: Request, includeQueryCount = false) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    const profiles = await db.profile.findMany({
      where: { deletedAt: null },
      select: summary,
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const groups = await db.$queryRaw<
      { id: string; profileGroup: string | null; config: Prisma.JsonValue }[]
    >`
      SELECT p.id, CASE WHEN jsonb_typeof(r."configJson"->'profileGroup') = 'string'
        THEN r."configJson"->>'profileGroup' END AS "profileGroup",
        CASE WHEN ${includeQueryCount} THEN r."configJson" END AS config
      FROM "Profile" p JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
      WHERE p."deletedAt" IS NULL
    `;
    const configById = new Map(groups.map((row) => [row.id, row]));
    return profiles
      .filter((profile) => readProfile(access, profile, userId))
      .map((profile) => {
        const row = configById.get(profile.id);
        const result = {
          ...view(profile, access, userId, this.runtime.config),
          profileGroup: row?.profileGroup?.trim() ?? "",
        };
        if (!includeQueryCount) return result;
        try {
          const { queries } = prepareGeneration(row?.config, defaultGeneration);
          return { ...result, queryCount: queries.length };
        } catch (error) {
          if (!(error instanceof GenerationError)) throw error;
          return { ...result, queryCount: 0 };
        }
      });
  }

  async get(request: Request, id: string) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    const profile = await this.profile(db, access, userId, id);
    const snapshot = await db.profileRevision.findUniqueOrThrow({
      where: {
        profileId_revision: {
          profileId: id,
          revision: profile.currentRevision,
        },
      },
    });
    return {
      ...view(profile, access, userId, this.runtime.config),
      config: snapshot.configJson,
      profileGroup: configGroup(snapshot.configJson),
    };
  }

  async revisions(request: Request, id: string, offset?: number) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    const profile = await this.editable(db, access, userId, id);
    const revisions = await db.profileRevision.findMany({
      where: { profileId: id },
      orderBy: { revision: "desc" },
      ...paging(offset),
      select: {
        revision: true,
        baseRevision: true,
        createdAt: true,
        publishedAt: true,
      },
    });
    if (offset === undefined)
      return { currentRevision: profile.currentRevision, revisions };
    const page = pageResult(revisions, offset);
    return {
      currentRevision: profile.currentRevision,
      revisions: page.items,
      nextOffset: page.nextOffset,
    };
  }

  async revision(request: Request, id: string, revision: number) {
    const db = this.runtime.database;
    const userId = request.account.id;
    const access = await readAccess(db, userId, request.sessionId);
    await this.editable(db, access, userId, id);
    const item = await db.profileRevision.findUnique({
      where: { profileId_revision: { profileId: id, revision } },
      select: {
        revision: true,
        baseRevision: true,
        createdAt: true,
        publishedAt: true,
        configJson: true,
      },
    });
    if (!item) throw new NotFoundException();
    return item;
  }

  create(request: Request, body: z.infer<typeof createBody>) {
    return this.mutate(request, async (tx, access) => {
      access.require("profiles.create_custom");
      const userId = request.account.id;
      const id = "custom-" + randomUUID();
      const profile = await tx.profile.create({
        data: {
          id,
          name: body.config.name,
          profileType: "CUSTOM",
          visibility: "PRIVATE",
          ownerUserId: userId,
          revisions: {
            create: {
              revision: 1,
              configJson: { ...body.config, id } as Prisma.InputJsonObject,
              createdById: userId,
              publishedAt: new Date(),
            },
          },
        },
        select: summary,
      });
      await recordAudit(tx, userId, "profile.created", id);
      return {
        ...view(profile, access, userId, this.runtime.config),
        profileGroup: body.config.profileGroup?.trim() ?? "",
      };
    });
  }

  draft(request: Request, id: string, body: z.infer<typeof draftBody>) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const profile = await this.editable(tx, access, userId, id);
      if (profile.currentRevision !== body.baseRevision)
        throw new ConflictException();
      const newest = await tx.profileRevision.aggregate({
        where: { profileId: id },
        _max: { revision: true },
      });
      const draft = await tx.profileRevision.create({
        data: {
          profileId: id,
          revision: (newest._max.revision ?? profile.currentRevision) + 1,
          baseRevision: profile.currentRevision,
          configJson: { ...body.config, id } as Prisma.InputJsonObject,
          createdById: userId,
        },
        select: { revision: true },
      });
      await recordAudit(tx, userId, "profile.draft_created", id, {
        revision: draft.revision,
      });
      return draft;
    });
  }

  publish(request: Request, id: string, revision: number) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const profile = await this.editable(tx, access, userId, id);
      if (profile.currentRevision === revision)
        return view(profile, access, userId, this.runtime.config);
      const draft = await tx.profileRevision.findUnique({
        where: { profileId_revision: { profileId: id, revision } },
      });
      if (!draft) throw new NotFoundException();
      if (draft.publishedAt || draft.baseRevision !== profile.currentRevision)
        throw new ConflictException();
      const config = input(settings, draft.configJson);
      const published = await tx.profile.update({
        where: { id },
        data: {
          name: config.name,
          currentRevision: revision,
          revisions: {
            update: {
              where: { profileId_revision: { profileId: id, revision } },
              data: { publishedAt: new Date() },
            },
          },
        },
        select: summary,
      });
      await recordAudit(tx, userId, "profile.published", id, { revision });
      return {
        ...view(published, access, userId, this.runtime.config),
        profileGroup: config.profileGroup?.trim() ?? "",
      };
    });
  }

  remove(request: Request, id: string) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const profile = await this.profile(tx, access, userId, id);
      if (!canDelete(access, profile, userId)) throw new ForbiddenException();
      await taskLock(tx);
      const active = await tx.task.findFirst({
        where: { profileId: id, status: { in: activeStatuses } },
        select: { id: true },
      });
      if (active) throw new ConflictException();
      await tx.profile.update({
        where: { id },
        data: { isActive: false, deletedAt: new Date() },
      });
      await tx.profileSchedule.updateMany({
        where: { profileId: id },
        data: { policy: "DISABLED", nextRunAt: null },
      });
      await recordAudit(tx, userId, "profile.deleted", id);
    });
  }

  metadata(request: Request, id: string, body: z.infer<typeof metadataBody>) {
    return this.mutate(request, async (tx, access) => {
      const userId = request.account.id;
      const profile = await this.editable(tx, access, userId, id);
      if (body.visibility !== undefined) {
        if (profile.profileType !== "CUSTOM") throw new ConflictException();
        access.require("admin.profiles.manage", "profile:" + id);
      }
      const updated = await tx.profile.update({
        where: { id },
        data: body,
        select: summary,
      });
      await recordAudit(tx, userId, "profile.settings_updated", id, {
        visibility: updated.visibility,
        active: updated.isActive,
      });
      return view(updated, access, userId, this.runtime.config);
    });
  }
}

@ApiTags("Profiles")
@ApiCookieAuth("session")
@UseGuards(SessionGuard)
@Controller("profiles")
export class ProfilesController {
  constructor(private readonly service: ProfileService) {}

  @Get()
  @ApiOkResponse({ type: [ProfileSummary] })
  list(@Req() request: Request, @Query("queryCounts") queryCounts?: string) {
    return this.service.list(request, queryCounts === "1");
  }

  @Post()
  @ApiInput(createBody)
  create(@Req() request: Request, @Body() value: unknown) {
    return this.service.create(request, input(createBody, value));
  }

  @Get(":id")
  @ApiOkResponse({ type: ProfileView })
  get(@Req() request: Request, @Param("id") id: string) {
    return this.service.get(request, input(profileId, id));
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() request: Request, @Param("id") id: string) {
    await this.service.remove(request, input(profileId, id));
  }

  @Patch(":id")
  @ApiInput(metadataBody)
  metadata(
    @Req() request: Request,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.metadata(
      request,
      input(profileId, id),
      input(metadataBody, value),
    );
  }

  @Get(":id/revisions")
  revisions(
    @Req() request: Request,
    @Param("id") id: string,
    @Query("offset") offset?: string,
  ) {
    return this.service.revisions(
      request,
      input(profileId, id),
      optionalOffset(offset),
    );
  }

  @Post(":id/revisions")
  @ApiInput(draftBody)
  draft(
    @Req() request: Request,
    @Param("id") id: string,
    @Body() value: unknown,
  ) {
    return this.service.draft(
      request,
      input(profileId, id),
      input(draftBody, value),
    );
  }

  @Get(":id/revisions/:revision")
  revision(
    @Req() request: Request,
    @Param("id") id: string,
    @Param("revision") version: string,
  ) {
    return this.service.revision(
      request,
      input(profileId, id),
      input(revisionNumber, version),
    );
  }

  @Post(":id/revisions/:revision/publish")
  publish(
    @Req() request: Request,
    @Param("id") id: string,
    @Param("revision") version: string,
  ) {
    return this.service.publish(
      request,
      input(profileId, id),
      input(revisionNumber, version),
    );
  }
}
