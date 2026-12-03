import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import {
  ApiCookieAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from "@nestjs/swagger";
import type { Request, Response } from "express";
import { dependenciesReady } from "../../../packages/core/src/connections";
import { permits, viewProfiles } from "../../../packages/core/src/identity";
import { AccountView, LoginBody, ProfileSummary, ProfileView } from "./dto";
import { Runtime } from "./runtime";
import { SessionGuard, Sessions, type SessionRequest } from "./session";

const sharedStandard = {
  profileType: "STANDARD",
  visibility: "SHARED",
  isActive: true,
} as const;

@Injectable()
export class ProfilePolicy {
  constructor(private readonly runtime: Runtime) {}

  async forUser(userId: string) {
    const access = await this.runtime.database.user.findFirst({
      where: { id: userId, status: "ACTIVE" },
      select: {
        groupAssignment: {
          select: {
            group: {
              select: {
                isArchived: true,
                permissions: { where: { permissionKey: viewProfiles } },
              },
            },
          },
        },
        overrides: {
          where: { permissionKey: viewProfiles },
          select: { scope: true, effect: true },
        },
      },
    });
    if (!access) throw new ForbiddenException();
    const group = access.groupAssignment?.group;
    const groupAllows = Boolean(
      !group?.isArchived && group?.permissions[0]?.enabled,
    );
    return (id: string) =>
      permits(groupAllows, access.overrides, "profile:" + id);
  }
}

@ApiTags("Service")
@Controller()
export class HealthController {
  constructor(private readonly runtime: Runtime) {}

  @Get("health")
  @ApiOkResponse({ schema: { example: { status: "ok" } } })
  health() {
    return { status: "ok" };
  }

  @Get("ready")
  @ApiOkResponse({ schema: { example: { status: "ready" } } })
  async ready() {
    if (!(await dependenciesReady(this.runtime.database, this.runtime.redis))) {
      throw new ServiceUnavailableException();
    }
    return { status: "ready" };
  }
}

@ApiTags("Account")
@Controller("account")
export class AccountController {
  constructor(private readonly sessions: Sessions) {}

  @Post("login")
  @HttpCode(200)
  @ApiOkResponse({ type: AccountView })
  login(
    @Body() body: LoginBody,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.sessions.login(body, request, response);
  }

  @Post("logout")
  @HttpCode(204)
  @ApiNoContentResponse()
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.sessions.logout(request, response);
  }

  @Get("me")
  @UseGuards(SessionGuard)
  @ApiCookieAuth("session")
  @ApiOkResponse({ type: AccountView })
  me(@Req() request: SessionRequest) {
    return request.account;
  }
}

@ApiTags("Profiles")
@ApiCookieAuth("session")
@UseGuards(SessionGuard)
@Controller("profiles")
export class ProfilesController {
  constructor(
    private readonly runtime: Runtime,
    private readonly policy: ProfilePolicy,
  ) {}

  @Get()
  @ApiOkResponse({ type: [ProfileSummary] })
  async list(@Req() request: SessionRequest) {
    const allows = await this.policy.forUser(request.account.id);
    const profiles = await this.runtime.database.profile.findMany({
      where: sharedStandard,
      select: { id: true, name: true, currentRevision: true },
      orderBy: { name: "asc" },
    });

    return profiles
      .filter((profile) => allows(profile.id))
      .map((profile) => ({
        id: profile.id,
        name: profile.name,
        revision: profile.currentRevision,
      }));
  }

  @Get(":id")
  @ApiOkResponse({ type: ProfileView })
  async get(@Req() request: SessionRequest, @Param("id") id: string) {
    const allows = await this.policy.forUser(request.account.id);
    if (!allows(id)) throw new NotFoundException();

    const profile = await this.runtime.database.profile.findFirst({
      where: { ...sharedStandard, id },
      select: {
        id: true,
        name: true,
        currentRevision: true,
        revisions: {
          orderBy: { revision: "desc" },
          take: 1,
          select: { revision: true, configJson: true },
        },
      },
    });
    if (!profile) throw new NotFoundException();

    const snapshot = profile.revisions[0];
    if (!snapshot || snapshot.revision !== profile.currentRevision)
      throw new ServiceUnavailableException();
    return {
      id: profile.id,
      name: profile.name,
      revision: snapshot.revision,
      config: snapshot.configJson,
    };
  }
}
