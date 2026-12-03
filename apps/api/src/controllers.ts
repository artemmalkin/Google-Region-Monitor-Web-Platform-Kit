import {
  Body,
  Controller,
  Get,
  HttpCode,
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
import { AccountView, LoginBody } from "./dto";
import { Runtime } from "./runtime";
import { SessionGuard, Sessions, type SessionRequest } from "./session";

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
