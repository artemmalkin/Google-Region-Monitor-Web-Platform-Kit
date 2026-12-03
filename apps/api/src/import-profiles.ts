import { Prisma } from "@prisma/client";
import { importCatalog, readCatalog } from "../../../packages/core/src/catalog";
import { readDatabaseUrl } from "../../../packages/core/src/config";
import { createDatabase } from "../../../packages/core/src/connections";

async function main() {
  const database = createDatabase(readDatabaseUrl());
  try {
    const summary = await importCatalog(database, await readCatalog());
    console.log(JSON.stringify(summary, null, 2));
  } finally {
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
      ? "Ошибка PostgreSQL при импорте профилей."
      : error instanceof Error
        ? error.message
        : "Импорт завершился ошибкой.",
  );
  process.exitCode = 1;
});
