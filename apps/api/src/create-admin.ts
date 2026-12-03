import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { Prisma } from "@prisma/client";
import { readDatabaseUrl } from "../../../packages/core/src/config";
import { createDatabase } from "../../../packages/core/src/connections";
import { bootstrapAdmin } from "../../../packages/core/src/identity";

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Для безопасного ввода пароля запустите команду в интерактивном терминале.",
    );
  }
  const database = createDatabase(readDatabaseUrl());
  let hideInput = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hideInput) process.stdout.write(chunk);
      done();
    },
  });
  const reader = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const cancelled = new AbortController();
  reader.on("SIGINT", () => cancelled.abort());
  const ask = (label: string) =>
    reader.question(label, { signal: cancelled.signal });

  async function secret(label: string) {
    process.stdout.write(label);
    hideInput = true;
    try {
      return await ask("");
    } finally {
      hideInput = false;
      process.stdout.write("\n");
    }
  }

  try {
    const email = await ask("Email: ");
    const displayName = await ask("Имя: ");
    const password = await secret("Пароль (от 15 символов): ");
    if (password !== (await secret("Повторите пароль: ")))
      throw new Error("Пароли не совпадают.");
    await bootstrapAdmin(database, { email, displayName, password });
    console.log("Первичный администратор создан.");
  } finally {
    reader.close();
    await database.$disconnect();
  }
}

void main().catch((error: unknown) => {
  const prismaError =
    error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientUnknownRequestError;
  console.error(
    prismaError
      ? "Ошибка PostgreSQL при создании учётной записи."
      : error instanceof Error
        ? error.message
        : "Создать учётную запись не удалось.",
  );
  process.exitCode = 1;
});
