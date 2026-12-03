import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { parse, serialize } from "cookie";
import type { Request, Response } from "express";
import {
  randomToken,
  tokenHash,
  verifyPassword,
} from "../../../packages/core/src/identity";
import { Runtime } from "./runtime";
import type { AccountView, LoginBody } from "./dto";

const plainCookie = "grm_session";
const secureCookie = "__Host-grm_session";
const rateWindow = 900;

const incrementAttempts = `
local attempts = redis.call('INCR', KEYS[1])
if attempts == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return attempts
`;

export type SessionRequest = Request & {
  account: AccountView;
  sessionId: string;
};

@Injectable()
export class Sessions {
  constructor(private readonly runtime: Runtime) {}

  get secure() {
    return new URL(this.runtime.config.APP_BASE_URL).protocol === "https:";
  }

  get cookieName() {
    return this.secure ? secureCookie : plainCookie;
  }

  setCookie(response: Response, token: string, maxAge: number) {
    response.setHeader(
      "Set-Cookie",
      serialize(this.cookieName, token, {
        path: "/",
        sameSite: "lax",
        httpOnly: true,
        secure: this.secure,
        maxAge,
      }),
    );
  }

  async checkRate(source: string, subject: string, operation = "login") {
    let sourceCount: unknown;
    let accountCount: unknown;
    try {
      sourceCount = await this.runtime.redis.eval(
        incrementAttempts,
        1,
        "grm:" + operation + ":source:" + tokenHash(source),
        rateWindow,
      );
      if (typeof sourceCount !== "number")
        throw new Error("Invalid Redis reply");
      if (sourceCount <= 60) {
        accountCount = await this.runtime.redis.eval(
          incrementAttempts,
          1,
          "grm:" + operation + ":pair:" + tokenHash(source + "\0" + subject),
          rateWindow,
        );
        if (typeof accountCount !== "number")
          throw new Error("Invalid Redis reply");
      }
    } catch {
      throw new ServiceUnavailableException();
    }

    if (
      sourceCount > 60 ||
      (typeof accountCount === "number" && accountCount > 10)
    ) {
      throw new HttpException("Too many login attempts", 429);
    }
  }

  async login(
    body: LoginBody,
    request: Request,
    response: Response,
  ): Promise<AccountView> {
    await this.checkRate(request.ip ?? "unknown", body.email);

    const credentials = await this.runtime.database.user.findUnique({
      where: { email: body.email },
      select: { id: true, passwordHash: true },
    });
    if (
      !(await verifyPassword(body.password, credentials?.passwordHash)) ||
      !credentials
    ) {
      throw new UnauthorizedException();
    }

    const token = randomToken();
    const maxAge = this.runtime.config.SESSION_HOURS * 3600;
    const previousToken = this.readToken(request);
    const account = await this.runtime.database.$transaction(
      async (database) => {
        const now = new Date();
        const login = await database.user.updateMany({
          where: {
            id: credentials.id,
            status: "ACTIVE",
            passwordHash: credentials.passwordHash,
          },
          data: { lastLoginAt: now },
        });
        if (login.count !== 1) throw new UnauthorizedException();
        if (previousToken) {
          await database.userSession.updateMany({
            where: { tokenHash: tokenHash(previousToken), revokedAt: null },
            data: { revokedAt: now },
          });
        }
        await database.userSession.create({
          data: {
            userId: credentials.id,
            tokenHash: tokenHash(token),
            expiresAt: new Date(now.getTime() + maxAge * 1000),
          },
        });
        return database.user.findUniqueOrThrow({
          where: { id: credentials.id },
          select: { id: true, email: true, displayName: true },
        });
      },
    );

    this.setCookie(response, token, maxAge);
    return account;
  }

  private readToken(request: Request) {
    const token = parse(request.headers.cookie ?? "")[this.cookieName];
    return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  }

  async authenticate(request: Request) {
    const token = this.readToken(request);
    if (!token) throw new UnauthorizedException();
    const session = await this.runtime.database.userSession.findFirst({
      where: {
        tokenHash: tokenHash(token),
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { status: "ACTIVE" },
      },
      select: {
        id: true,
        user: { select: { id: true, email: true, displayName: true } },
      },
    });
    if (!session) throw new UnauthorizedException();
    return session;
  }

  async logout(request: Request, response: Response) {
    const token = this.readToken(request);
    if (token) {
      await this.runtime.database.userSession.updateMany({
        where: { tokenHash: tokenHash(token), revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    this.setCookie(response, "", 0);
  }
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly sessions: Sessions) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<SessionRequest>();
    const session = await this.sessions.authenticate(request);
    request.account = session.user;
    request.sessionId = session.id;
    return true;
  }
}
