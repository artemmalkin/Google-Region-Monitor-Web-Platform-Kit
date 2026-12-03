import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { readApiConfig } from "../../../packages/core/src/config";
import {
  createDatabase,
  createRedis,
} from "../../../packages/core/src/connections";

@Injectable()
export class Runtime implements OnModuleDestroy {
  readonly config = readApiConfig();
  readonly database = createDatabase(this.config.DATABASE_URL);
  readonly redis = createRedis(this.config.REDIS_URL);

  async onModuleDestroy() {
    this.redis.disconnect();
    await this.database.$disconnect();
  }
}
