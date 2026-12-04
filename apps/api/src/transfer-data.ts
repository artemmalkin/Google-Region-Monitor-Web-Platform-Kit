import { once } from "node:events";
import { link, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import {
  readDatabaseUrl,
  readRedisUrl,
} from "../../../packages/core/src/config";
import {
  createDatabase,
  createRedis,
} from "../../../packages/core/src/connections";
import {
  exportData,
  importData,
  transferSections,
} from "../../../packages/core/src/data-transfer";
import { readReportPolicy } from "../../../packages/core/src/report-retention";
import {
  exportVisitMarks,
  importVisitMarks,
} from "../../../packages/core/src/report-visits";
import {
  decryptTransfer,
  encryptTransfer,
  maximumTransferBytes,
  visitSnapshot,
} from "../../../packages/core/src/transfer-file";

const usage =
  "Команда: npm run data:transfer -- export|check|import <файл.grm> [settings,profiles,users] или visits-export|visits-import <файл.grm>";

async function passphrase(confirm: boolean) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "Запустите команду в интерактивном терминале для скрытого ввода пароля.",
    );
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const reader = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const cancellation = new AbortController();
  reader.on("SIGINT", () => cancellation.abort());
  async function ask(label: string) {
    process.stdout.write(label);
    try {
      return await reader.question("", { signal: cancellation.signal });
    } finally {
      process.stdout.write("\n");
    }
  }
  try {
    const password = await ask("Пароль файла: ");
    if (confirm && (password.length < 15 || password.length > 256))
      throw new Error("Придумайте пароль от 15 до 256 символов.");
    if (confirm && password !== (await ask("Повторите пароль файла: ")))
      throw new Error("Пароли не совпадают.");
    return password;
  } finally {
    reader.close();
  }
}

async function readFileBounded(path: string) {
  const file = await open(path, "r");
  try {
    const stats = await file.stat();
    const { size } = stats;
    // Read one extra byte so concurrent file growth cannot bypass the input limit.
    if (!stats.isFile() || size > maximumTransferBytes)
      throw new Error("Укажите обычный файл GRM размером до 64 МБ.");
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== size) throw new Error("Файл изменился во время чтения.");
    return buffer.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function saveTransfer(path: string, file: Buffer) {
  const temp = await mkdtemp(join(dirname(path), ".grm-"));
  const staged = join(temp, "snapshot");
  try {
    await writeFile(staged, file, { flag: "wx", mode: 0o600 });
    await link(staged, path);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const [command, path, selection, ...extra] = process.argv.slice(2);
  const visits = command === "visits-export" || command === "visits-import";
  if (
    !path ||
    extra.length ||
    (visits && selection !== undefined) ||
    (!visits && !["export", "check", "import"].includes(command))
  )
    throw new Error(usage);
  const requested = selection?.split(",");
  const sections = requested
    ? transferSections.filter((name) => requested.includes(name))
    : undefined;
  if (requested && sections?.length !== requested.length)
    throw new Error(usage);
  const exporting = command === "export" || command === "visits-export";
  const encrypted = exporting ? undefined : await readFileBounded(path);
  const password = await passphrase(exporting);
  const input = encrypted
    ? await decryptTransfer(encrypted, password)
    : undefined;
  const db = createDatabase(readDatabaseUrl());
  const redis = visits ? createRedis(readRedisUrl()) : undefined;
  try {
    if (redis) {
      if (redis.status !== "ready")
        await once(redis, "ready", { signal: AbortSignal.timeout(5000) });
      if (command === "visits-export") {
        await redis.ping();
        const marks = await exportVisitMarks(redis);
        const snapshot = visitSnapshot.parse({
          format: "report-visits",
          version: 1,
          marks,
        });
        await saveTransfer(path, await encryptTransfer(snapshot, password));
        console.log(`Файл создан: ${path}. Отметок: ${marks.length}.`);
      } else {
        const { marks } = visitSnapshot.parse(input);
        const { visitDays } = await readReportPolicy(db);
        await redis.ping();
        const count = await importVisitMarks(redis, marks, visitDays);
        console.log(`Обработано актуальных отметок: ${count}.`);
      }
    } else if (command === "export") {
      const selected = sections ?? [...transferSections];
      const snapshot = await exportData(db, selected);
      await saveTransfer(path, await encryptTransfer(snapshot, password));
      console.log(`Файл создан: ${path}. Разделы: ${selected.join(", ")}.`);
    } else {
      const result = await importData(db, input, sections, command === "check");
      console.log(
        command === "check"
          ? "Проверка успешна. Изменения отменены."
          : "Разделы восстановлены.",
      );
      console.log(
        `Копия от ${result.createdAt}. Разделы: ${result.selected.join(", ")}.`,
      );
    }
  } finally {
    redis?.disconnect();
    await db.$disconnect();
  }
}

void main().catch((error: unknown) => {
  let message = "Операция завершилась ошибкой.";
  if (error instanceof ZodError)
    message = "Содержимое файла не соответствует формату этой команды.";
  else if (error instanceof Prisma.PrismaClientKnownRequestError) {
    message = `PostgreSQL отклонил операцию (${error.code}). Проверьте конфликты данных и версию проекта.`;
  } else if (
    error instanceof Prisma.PrismaClientUnknownRequestError ||
    error instanceof Prisma.PrismaClientInitializationError
  )
    message =
      "Ошибка PostgreSQL. Проверьте доступность базы и примените миграции.";
  else if (error instanceof Error) message = error.message;
  console.error(message);
  process.exitCode = 1;
});
