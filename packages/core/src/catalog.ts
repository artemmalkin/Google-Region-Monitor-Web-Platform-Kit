import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import Ajv2020 from "ajv/dist/2020";
import { z } from "zod";
import { profileLock } from "./access";

const sourceDirectory = resolve(
  __dirname,
  "../../../../source-extension/config",
);

const entrySchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  queries: z.array(z.string()).optional(),
  queryGroups: z
    .array(z.looseObject({ queries: z.array(z.string()) }))
    .optional(),
  allowedDomains: z.array(z.string().max(253)).optional(),
});
const catalogSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  profiles: z.array(entrySchema).min(1),
});

export type Catalog = z.infer<typeof catalogSchema>;

export async function validateCatalog(input: unknown): Promise<Catalog> {
  const sourceSchema = JSON.parse(
    await readFile(
      resolve(sourceDirectory, "standard-profiles.schema.json"),
      "utf8",
    ),
  ) as object;
  const validate = new Ajv2020().compile(sourceSchema);
  if (!validate(input)) {
    const details = validate.errors
      ?.map((error) => error.instancePath)
      .join(", ");
    throw new Error("Invalid source catalog at " + details);
  }
  const parsed = catalogSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      "Invalid catalog fields at " +
        parsed.error.issues.map((issue) => issue.path.join(".")).join(", "),
    );
  }
  const ids = new Set<string>();
  for (const profile of parsed.data.profiles) {
    if (ids.has(profile.id))
      throw new Error("Duplicate profile ID: " + profile.id);
    ids.add(profile.id);
  }
  return parsed.data;
}

export async function readCatalog() {
  const input: unknown = JSON.parse(
    await readFile(resolve(sourceDirectory, "standard-profiles.json"), "utf8"),
  );
  return validateCatalog(input);
}

export async function importCatalog(database: PrismaClient, input: unknown) {
  const catalog = await validateCatalog(input);
  return database.$transaction(
    async (transaction) => {
      await profileLock(transaction);
      let created = 0;
      let revised = 0;

      for (const entry of catalog.profiles) {
        const current = await transaction.profile.findUnique({
          where: { id: entry.id },
        });
        const configJson = entry as Prisma.InputJsonObject;
        const snapshot = {
          configJson,
          catalogVersion: catalog.schemaVersion,
          catalogDate: catalog.updatedAt,
        };

        if (!current) {
          await transaction.profile.create({
            data: {
              id: entry.id,
              name: entry.name,
              profileType: "STANDARD",
              visibility: "SHARED",
              revisions: {
                create: { ...snapshot, revision: 1, publishedAt: new Date() },
              },
            },
          });
          created++;
          continue;
        }

        if (current.deletedAt) continue;

        if (current.profileType !== "STANDARD") {
          throw new Error(
            "Catalog ID conflicts with a custom profile: " + entry.id,
          );
        }
        const previousImport = await transaction.profileRevision.findFirst({
          where: { profileId: entry.id, catalogVersion: { not: null } },
          orderBy: { revision: "desc" },
        });
        if (isDeepStrictEqual(previousImport?.configJson, configJson)) continue;

        const active = await transaction.profileRevision.findUniqueOrThrow({
          where: {
            profileId_revision: {
              profileId: entry.id,
              revision: current.currentRevision,
            },
          },
        });
        const newest = await transaction.profileRevision.aggregate({
          where: { profileId: entry.id },
          _max: { revision: true },
        });
        const revision = (newest._max.revision ?? current.currentRevision) + 1;
        const publish =
          active.catalogVersion !== null && active.createdById === null;
        await transaction.profile.update({
          where: { id: entry.id },
          data: {
            ...(publish && { name: entry.name, currentRevision: revision }),
            revisions: {
              create: {
                ...snapshot,
                revision,
                baseRevision: current.currentRevision,
                publishedAt: publish ? new Date() : null,
              },
            },
          },
        });
        revised++;
      }

      return {
        profiles: catalog.profiles.length,
        queryGroups: catalog.profiles.reduce(
          (sum, p) => sum + (p.queryGroups?.length ?? 0),
          0,
        ),
        queries: catalog.profiles.reduce(
          (sum, p) => sum + (p.queries?.length ?? 0),
          0,
        ),
        groupedQueries: catalog.profiles.reduce(
          (sum, p) =>
            sum +
            (p.queryGroups?.reduce((total, g) => total + g.queries.length, 0) ??
              0),
          0,
        ),
        created,
        revised,
      };
    },
    { timeout: 15000 },
  );
}
