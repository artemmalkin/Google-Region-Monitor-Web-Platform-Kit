import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Put,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import { ApiCookieAuth } from "@nestjs/swagger";
import { Queue } from "bullmq";
import { identityLock, recordAudit } from "../../../packages/core/src/access";
import {
  maintenanceQueue,
  refreshProviderStats,
} from "../../../packages/core/src/maintenance";
import {
  providerSettingsSchema,
  readProviderSettings,
  statsKey,
  statsRefreshKey,
  statsPendingKey,
} from "../../../packages/core/src/collection/provider-control";
import { readAccess } from "./access";
import { ApiInput, input } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

@Controller("admin/provider")
@UseGuards(SessionGuard)
@ApiCookieAuth("session")
export class ProviderAdminController {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}

  @Get("stats")
  async stats(@Req() request: SessionRequest) {
    const { database, redis } = this.runtime;
    const access = await readAccess(
      database,
      request.account.id,
      request.sessionId,
    );
    access.require("admin.costs.view");
    try {
      const [stored, pending] = await redis.mget(statsKey, statsPendingKey);
      return {
        snapshot: stored ? (JSON.parse(stored) as unknown) : null,
        refreshing: Boolean(pending),
      };
    } catch {
      throw new ServiceUnavailableException();
    }
  }

  @Post("stats/refresh")
  @HttpCode(202)
  async refresh(@Req() request: SessionRequest) {
    const { database, redis } = this.runtime;
    const access = await readAccess(
      database,
      request.account.id,
      request.sessionId,
    );
    access.require("admin.costs.view");
    let queue: Queue | undefined;
    try {
      if (await redis.set(statsRefreshKey, "1", "EX", 60, "NX")) {
        await redis.set(statsPendingKey, "1", "EX", 600);
        queue = new Queue(maintenanceQueue, { connection: redis });
        await queue.add(
          refreshProviderStats,
          {},
          {
            jobId: refreshProviderStats,
            removeOnComplete: true,
            removeOnFail: true,
          },
        );
      }
    } catch {
      throw new ServiceUnavailableException();
    } finally {
      await queue?.close();
    }
  }

  @Get("settings")
  async settings(@Req() request: SessionRequest) {
    const { database, config } = this.runtime;
    const access = await readAccess(
      database,
      request.account.id,
      request.sessionId,
    );
    access.require("admin.settings.manage");
    return readProviderSettings(database, {
      concurrentRequests: config.COLLECTION_CONCURRENCY,
      intervalMs: config.PROVIDER_REQUEST_INTERVAL_MS,
    });
  }

  @Put("settings")
  @ApiInput(providerSettingsSchema)
  async update(@Req() request: SessionRequest, @Body() value: unknown) {
    const body = input(providerSettingsSchema, value);
    return this.runtime.database.$transaction(async (tx) => {
      await identityLock(tx);
      const access = await readAccess(
        tx,
        request.account.id,
        request.sessionId,
      );
      access.require("admin.settings.manage");
      await tx.providerSettings.upsert({
        where: { id: "2captcha" },
        create: { id: "2captcha", ...body },
        update: body,
      });
      await recordAudit(
        tx,
        request.account.id,
        "provider.settings_updated",
        "2captcha",
        body,
      );
      return body;
    });
  }
}
