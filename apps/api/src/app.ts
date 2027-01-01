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
import { json, type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import helmet from "helmet";
import { AccountController, HealthController } from "./controllers";
import { Runtime } from "./runtime";
import {
  reportExtensionErrorCode,
  ReportExtensionRequired,
} from "./report-extension";
import { NoticesController } from "./notices";
import {
  CompanionController,
  CompanionQueue,
  ExtensionController,
  auditCompanion,
  isExtensionRequest,
} from "./companion";
import {
  DailyLinksController,
  DailyLinkLookupController,
  DailyUploadAccess,
} from "./daily-links";
import { UsageController } from "./usage";
import { TransferProblem } from "../../../packages/core/src/transfer-file";
import {
  DataTransferController,
  OneTransferAtATime,
  TransferAccess,
} from "./data-transfer";
import { PresenceController } from "./presence";
import { ReportPolicyController } from "./report-policy";
import { GotoPolicyController } from "./goto-policy";
import { ReportVisitController } from "./report-visit";
import { ProviderAdminController } from "./provider-admin";
import { OperationsController } from "./operations";
import { ProfilesController, ProfileService } from "./profiles";
import { AdminController, AdminService } from "./admin";
import { AccountSecurity, AccountSecurityController } from "./account";
import { SessionGuard, Sessions } from "./session";
import { MonitoringController, MonitoringService } from "./monitoring";
import { MediaRegionalityController } from "./media-regionality";
import { RssController } from "./rss";
import {
  ApiTokensController,
  ExternalController,
  ExternalGuard,
  auditExternal,
  externalPath,
} from "./external";

@Module({
  controllers: [
    AccountController,
    NoticesController,
    CompanionController,
    ExtensionController,
    DailyLinksController,
    DailyLinkLookupController,
    HealthController,
    ProfilesController,
    AdminController,
    AccountSecurityController,
    MonitoringController,
    MediaRegionalityController,
    RssController,
    ApiTokensController,
    ExternalController,
    UsageController,
    PresenceController,
    OperationsController,
    ProviderAdminController,
    ReportVisitController,
    ReportPolicyController,
    GotoPolicyController,
    DataTransferController,
  ],
  providers: [
    Runtime,
    CompanionQueue,
    Sessions,
    SessionGuard,
    TransferAccess,
    OneTransferAtATime,
    ProfileService,
    AdminService,
    AccountSecurity,
    MonitoringService,
    ExternalGuard,
    DailyUploadAccess,
  ],
})
class AppModule {}

const errorCodes: Record<number, string> = {
  400: "INVALID_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  429: "RATE_LIMITED",
  503: "UNAVAILABLE",
};

function writeError(response: Response, status: number, external = false) {
  const requestId = response.getHeader("X-Request-Id");
  const code = errorCodes[status] ?? "SERVER_ERROR";
  if (status >= 500) console.error(JSON.stringify({ requestId, status, code }));
  if (status === 429)
    response.setHeader("Retry-After", external ? "60" : "900");
  response.status(status).json({ code, message: code, requestId });
}

@Catch()
class SafeErrors {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    if (error instanceof TransferProblem) {
      const status = { file: 400, size: 413, conflict: 409 }[error.kind];
      response.status(status).json({
        code: errorCodes[status],
        message: error.message,
        requestId: response.getHeader("X-Request-Id"),
      });
    } else if (error instanceof ReportExtensionRequired) {
      response.status(403).json({
        code: reportExtensionErrorCode,
        message: reportExtensionErrorCode,
        requestId: response.getHeader("X-Request-Id"),
      });
    } else if (error instanceof HttpException) {
      writeError(
        response,
        error.getStatus(),
        Boolean(externalPath(host.switchToHttp().getRequest<Request>())) ||
          isExtensionRequest(host.switchToHttp().getRequest<Request>()),
      );
    } else if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      writeError(response, 409);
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

    const path = externalPath(request);
    if (path) auditExternal(runtime, request, response, path);
    auditCompanion(runtime, request, response);
    if (
      !(path && !request.headers.origin) &&
      !isExtensionRequest(request) &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      request.headers.origin !== localOrigin
    ) {
      writeError(response, 403);
      return;
    }
    next();
  });
  app.use(
    "/api/v1/companion/v1/extension/rss/pulse",
    json({ limit: "1100kb", inflate: false }),
  );
  app.useBodyParser("json", { limit: "128kb" });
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
    .setVersion("0.3.0")
    .addBearerAuth({ type: "http", scheme: "bearer" }, "integration")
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
