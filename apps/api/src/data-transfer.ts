import {
  Body,
  Controller,
  ExecutionContext,
  ForbiddenException,
  HttpCode,
  Injectable,
  NestInterceptor,
  type CallHandler,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiConsumes } from "@nestjs/swagger";
import type { Response } from "express";
import type { Prisma } from "@prisma/client";
import { finalize } from "rxjs";
import { z } from "zod";
import { recordAudit } from "../../../packages/core/src/access";
import {
  exportData,
  importData,
  inspectData,
  transferSections,
} from "../../../packages/core/src/data-transfer";
import {
  decryptTransfer,
  encryptTransfer,
  maximumTransferBytes,
  TransferProblem,
} from "../../../packages/core/src/transfer-file";
import { readAccess } from "./access";
import { ApiInput, input } from "./inputs";
import { Runtime } from "./runtime";
import { SessionGuard, type SessionRequest } from "./session";

const sections = z
  .array(z.enum(transferSections))
  .min(1)
  .max(transferSections.length)
  .refine((values) => new Set(values).size === values.length);
const passphrase = z.string().min(1).max(256).meta({ writeOnly: true });
const exportBody = z.strictObject({
  sections,
  passphrase: passphrase.min(15),
});
const importBody = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("inspect"), passphrase }),
  z.strictObject({
    mode: z.enum(["check", "apply"]),
    passphrase,
    sections: z
      .string()
      .max(64)
      .transform((value) => value.split(","))
      .pipe(sections),
  }),
]);

async function requireSuperAdmin(
  db: Prisma.TransactionClient,
  request: SessionRequest,
) {
  const access = await readAccess(db, request.account.id, request.sessionId);
  if (!access.system) throw new ForbiddenException();
}

@Injectable()
export class TransferAccess {
  constructor(private readonly runtime: Runtime) {}

  async canActivate(context: ExecutionContext) {
    await requireSuperAdmin(
      this.runtime.database,
      context.switchToHttp().getRequest<SessionRequest>(),
    );
    return true;
  }
}

@Injectable()
export class OneTransferAtATime implements NestInterceptor {
  private busy = false;

  intercept(_context: ExecutionContext, next: CallHandler) {
    if (this.busy)
      throw new TransferProblem(
        "conflict",
        "Другая операция переноса уже выполняется. Попробуйте через минуту.",
      );
    this.busy = true;
    return next.handle().pipe(
      finalize(() => {
        this.busy = false;
      }),
    );
  }
}

@Controller("admin/data-transfer")
@UseGuards(SessionGuard, TransferAccess)
@UseInterceptors(OneTransferAtATime)
export class DataTransferController {
  constructor(private readonly runtime: Runtime) {}

  @Post("export")
  @HttpCode(200)
  @ApiInput(exportBody)
  async download(
    @Req() request: SessionRequest,
    @Body() value: unknown,
    @Res() response: Response,
  ) {
    const body = input(exportBody, value);
    const db = this.runtime.database;
    const snapshot = await exportData(db, body.sections, (tx) =>
      requireSuperAdmin(tx, request),
    );
    const file = await encryptTransfer(snapshot, body.passphrase);
    await recordAudit(db, request.account.id, "transfer.export", "database", {
      sections: body.sections,
    });
    response
      .attachment(`grm-transfer-${snapshot.createdAt.slice(0, 10)}.grm`)
      .type("application/octet-stream")
      .send(file);
  }

  @Post("import")
  @HttpCode(200)
  @ApiConsumes("multipart/form-data")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: {
        fileSize: maximumTransferBytes + 1,
        files: 1,
        fields: 3,
        fieldSize: 1024,
        fieldNameSize: 32,
      },
    }),
  )
  async upload(
    @Req() request: SessionRequest,
    @Body() value: unknown,
    @UploadedFile() upload?: { buffer: Buffer },
  ) {
    if (!upload) throw new TransferProblem("file", "Выберите файл копии .grm.");
    const body = input(importBody, value);
    const snapshot = await decryptTransfer(upload.buffer, body.passphrase);
    if (body.mode === "inspect") return inspectData(snapshot);
    return importData(
      this.runtime.database,
      snapshot,
      body.sections,
      body.mode === "check",
      {
        authorize: (tx) => requireSuperAdmin(tx, request),
        actorUserId: request.account.id,
      },
    );
  }
}
