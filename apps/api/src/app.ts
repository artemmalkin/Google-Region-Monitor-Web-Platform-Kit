import "reflect-metadata";
import {
  type ArgumentsHost,
  Catch,
  HttpException,
  Module,
  ValidationPipe,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import helmet from "helmet";
import {
  AccountController,
  HealthController,
  ProfilePolicy,
  ProfilesController,
} from "./controllers";
import { Runtime } from "./runtime";
import { SessionGuard, Sessions } from "./session";

@Module({
  controllers: [AccountController, HealthController, ProfilesController],
  providers: [Runtime, Sessions, SessionGuard, ProfilePolicy],
})
class AppModule {}

const errorCodes: Record<number, string> = {
  400: "INVALID_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  413: "PAYLOAD_TOO_LARGE",
  429: "RATE_LIMITED",
  503: "UNAVAILABLE",
};

function writeError(response: Response, status: number) {
  const requestId = response.getHeader("X-Request-Id");
  const code = errorCodes[status] ?? "SERVER_ERROR";
  if (status >= 500) console.error(JSON.stringify({ requestId, status, code }));
  if (status === 429) response.setHeader("Retry-After", "900");
  response.status(status).json({ code, message: code, requestId });
}

@Catch()
class SafeErrors {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    if (error instanceof HttpException) {
      writeError(response, error.getStatus());
    } else {
      writeError(response, 500);
    }
  }
}

export async function makeApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
    abortOnError: false,
  });
  const runtime = app.get(Runtime);
  const localOrigin = new URL(runtime.config.APP_BASE_URL).origin;
  app.set("trust proxy", Number(runtime.config.TRUST_PROXY_HOPS));
  app.setGlobalPrefix("api/v1", { exclude: ["health", "ready"] });
  app.use(helmet());
  app.use((request: Request, response: Response, next: NextFunction) => {
    response.setHeader("X-Request-Id", randomUUID());
    response.setHeader("Cache-Control", "no-store");

    if (
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      request.headers.origin !== localOrigin
    ) {
      writeError(response, 403);
      return;
    }
    next();
  });
  app.useBodyParser("json", { limit: "8kb" });
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      validationError: { target: false, value: false },
    }),
  );
  app.useGlobalFilters(new SafeErrors());

  const description = new DocumentBuilder()
    .setTitle("Google Region Monitor")
    .setVersion("0.1.0")
    .addCookieAuth(app.get(Sessions).cookieName, { type: "apiKey" }, "session")
    .build();
  SwaggerModule.setup(
    "api/docs",
    app,
    () => SwaggerModule.createDocument(app, description),
    {
      ui: false,
      raw: ["json"],
    },
  );

  return app;
}
