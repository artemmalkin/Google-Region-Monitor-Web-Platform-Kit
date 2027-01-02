import { defaultImportantKeywordColor } from "./text-marks";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { identityLock, profileLock } from "./access";
import { TransferProblem } from "./transfer-file";
import {
  gotoPolicyInput,
  readGotoPolicy,
  writeGotoPolicy,
} from "./goto-policy";
import {
  dailyLinkLock,
  dailyLinkPolicyInput,
  dailyPolicy,
  dailyPolicyId,
} from "./daily-links";

export const transferSections = ["settings", "profiles", "users"] as const;
export type TransferSection = (typeof transferSections)[number];

const row = z.record(z.string(), z.json());
type Row = z.infer<typeof row>;
const rows = z.array(row);
const snapshotSchema = z
  .object({
    version: z.literal(1),
    createdAt: z.iso.datetime(),
    access: z
      .object({
        permissions: rows,
        groups: rows,
        rules: rows,
      })
      .optional(),
    users: z
      .object({
        accounts: rows,
        assignments: rows,
        overrides: rows,
        tokens: rows,
      })
      .optional(),
    profiles: z.object({ profiles: rows, revisions: rows }).optional(),
    settings: z
      .object({
        schedules: rows,
        provider: rows,
        reports: rows,
        dailyLinks: dailyLinkPolicyInput.optional(),
        goto: gotoPolicyInput.optional(),
      })
      .optional(),
  })
  .strict()
  .refine(
    ({ access, settings, users, profiles }) =>
      Boolean(settings || users || profiles) &&
      Boolean(access) === Boolean(settings || users),
  );

type Snapshot = z.infer<typeof snapshotSchema>;
type Tx = Prisma.TransactionClient;
type Authorize = (tx: Tx) => Promise<void>;

function parseSnapshot(input: unknown) {
  const snapshot = snapshotSchema.safeParse(input);
  if (!snapshot.success)
    throw new TransferProblem(
      "file",
      "Файл не содержит поддерживаемую копию настроек, профилей или пользователей.",
    );
  return snapshot.data;
}

export function inspectData(input: unknown) {
  const snapshot = parseSnapshot(input);
  return {
    createdAt: snapshot.createdAt,
    available: transferSections.filter((name) => snapshot[name]),
  };
}

const permission = { name: "Permission", key: ["key"] };
const group = { name: "PermissionGroup", key: ["id"] };
const groupPermission = {
  name: "GroupPermission",
  key: ["groupId", "permissionKey"],
};
const user = { name: "User", key: ["id"] };
const assignment = { name: "UserGroupAssignment", key: ["userId"] };
const override = {
  name: "UserPermissionOverride",
  key: ["userId", "permissionKey", "scope"],
};
const token = { name: "ApiToken", key: ["id"] };
const profile = { name: "Profile", key: ["id"] };
const revision = { name: "ProfileRevision", key: ["profileId", "revision"] };
const schedule = { name: "ProfileSchedule", key: ["id"] };
const provider = { name: "ProviderSettings", key: ["id"] };
const reports = { name: "ReportPolicy", key: ["id"] };

type Table = { name: string; key: string[] };
const identifier = (name: string) =>
  Prisma.raw('"' + name.replaceAll('"', '""') + '"');

function readRows(tx: Tx, table: Table) {
  return tx.$queryRaw<
    { data: unknown }[]
  >`SELECT to_jsonb(entry) AS data FROM ${identifier(table.name)} AS entry`.then(
    (entries) => entries.map(({ data }) => row.parse(data)),
  );
}

export async function exportData(
  db: PrismaClient,
  sections: TransferSection[],
  authorize?: Authorize,
) {
  return db.$transaction(
    async (tx): Promise<Snapshot> => {
      await authorize?.(tx);
      const snapshot: Snapshot = {
        version: 1,
        createdAt: new Date().toISOString(),
      };
      if (sections.includes("settings") || sections.includes("users"))
        snapshot.access = {
          permissions: await readRows(tx, permission),
          groups: await readRows(tx, group),
          rules: await readRows(tx, groupPermission),
        };
      if (sections.includes("users"))
        snapshot.users = {
          accounts: await readRows(tx, user),
          assignments: await readRows(tx, assignment),
          overrides: await readRows(tx, override),
          tokens: await readRows(tx, token),
        };
      if (sections.includes("profiles"))
        snapshot.profiles = {
          profiles: await readRows(tx, profile),
          revisions: await readRows(tx, revision),
        };
      if (sections.includes("settings"))
        snapshot.settings = {
          schedules: await readRows(tx, schedule),
          provider: await readRows(tx, provider),
          reports: await readRows(tx, reports),
          dailyLinks: await dailyPolicy(tx),
          goto: await readGotoPolicy(tx),
        };
      return snapshotSchema.parse(snapshot);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 60_000,
    },
  );
}

const textField = (entry: Row, field: string) =>
  z.string().min(1).parse(entry[field]);

/** Table names and column identifiers are from application constants or the PostgreSQL catalog. */
async function writeRows(tx: Tx, table: Table, data: Row[], update = true) {
  if (!data.length) return;
  const name = identifier(table.name);
  const keys = Prisma.join(table.key.map(identifier));
  let action = Prisma.sql`NOTHING`;
  if (update) {
    const columns = await tx.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ${table.name} ORDER BY ordinal_position
    `;
    const updates = columns
      .map(({ column_name }) => column_name)
      .filter((column) => !table.key.includes(column))
      .map((column) => {
        const name = identifier(column);
        return Prisma.sql`${name} = EXCLUDED.${name}`;
      });
    if (updates.length) action = Prisma.sql`UPDATE SET ${Prisma.join(updates)}`;
  }
  await tx.$executeRaw`
    INSERT INTO ${name} SELECT * FROM jsonb_populate_recordset(NULL::${name}, ${JSON.stringify(data)}::jsonb)
    ON CONFLICT (${keys}) DO ${action}
  `;
}

function canonical(data: Row) {
  return JSON.stringify(data, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

async function restoreAccess(
  tx: Tx,
  snapshot: Snapshot,
  restoreSettings: boolean,
  restoreUsers: boolean,
) {
  if (!snapshot.access) return new Map<string, string>();
  const { groups, permissions, rules } = snapshot.access;
  const knownPermissions = permissions.map((entry) => textField(entry, "key"));
  await writeRows(tx, permission, permissions, false);
  const used = new Set(
    restoreUsers
      ? snapshot.users?.assignments.map((entry) => entry.groupId)
      : [],
  );
  const existing = await tx.permissionGroup.findMany();
  const byName = new Map(existing.map((entry) => [entry.name, entry]));
  const byId = new Map(existing.map((entry) => [entry.id, entry]));
  const mapped = new Map<string, string>();
  const updateRules = new Set<string>();
  const rulesByGroup = new Map<string, Row[]>();
  for (const rule of rules) {
    const id = textField(rule, "groupId");
    const entries = rulesByGroup.get(id) ?? [];
    entries.push(rule);
    rulesByGroup.set(id, entries);
  }

  for (const source of groups) {
    const id = textField(source, "id");
    const name = textField(source, "name");
    if (!restoreSettings && !used.has(id)) continue;
    const target = byId.get(id) ?? byName.get(name);
    if (
      source.isSystem !== (name === "Super Admin") ||
      (target &&
        (target.isSystem !== source.isSystem ||
          (byName.has(name) && byName.get(name)?.id !== target.id)))
    )
      throw new TransferProblem("conflict", `Конфликт группы прав «${name}».`);

    const targetId = target?.id ?? id;
    mapped.set(id, targetId);
    if (!target || restoreSettings) {
      await writeRows(tx, group, [{ ...source, id: targetId }]);
      updateRules.add(id);
    } else {
      const current = await tx.groupPermission.findMany({
        where: { groupId: targetId, permissionKey: { in: knownPermissions } },
      });
      const ruleData = (entries: Row[]) =>
        entries.map((rule) => canonical({ ...rule, groupId: null })).sort();
      if (
        target.isArchived !== source.isArchived ||
        JSON.stringify(ruleData(rows.parse(current))) !==
          JSON.stringify(ruleData(rulesByGroup.get(id) ?? []))
      )
        throw new TransferProblem(
          "conflict",
          `Права группы «${name}» различаются. Сначала восстановите настройки групп из той же копии.`,
        );
    }
  }

  if (updateRules.size) {
    await tx.groupPermission.deleteMany({
      where: {
        groupId: { in: [...updateRules].map((id) => mapped.get(id)!) },
        permissionKey: { in: knownPermissions },
      },
    });
    await writeRows(
      tx,
      groupPermission,
      rules
        .filter((entry) => updateRules.has(textField(entry, "groupId")))
        .map((entry) => ({
          ...entry,
          groupId: mapped.get(textField(entry, "groupId"))!,
        })),
    );
  }
  return mapped;
}

async function restoreAccounts(
  tx: Tx,
  accounts: NonNullable<Snapshot["users"]>,
  groups: Map<string, string>,
) {
  const existing = await tx.user.findMany({
    select: { id: true, email: true },
  });
  const byId = new Map(existing.map(({ id, email }) => [id, email]));
  const byEmail = new Map(existing.map(({ id, email }) => [email, id]));
  const ids = accounts.accounts.map((entry) => {
    const id = textField(entry, "id");
    const email = textField(entry, "email");
    if (
      (byId.has(id) && byId.get(id) !== email) ||
      (byEmail.has(email) && byEmail.get(email) !== id)
    )
      throw new TransferProblem(
        "conflict",
        `Конфликт учётной записи «${email}». Для переноса используйте пустую базу или исходную базу этих пользователей.`,
      );
    return id;
  });
  const assignments = accounts.assignments.map((entry) => {
    const groupId = groups.get(textField(entry, "groupId"));
    if (!groupId)
      throw new TransferProblem(
        "conflict",
        "В файле переноса отсутствует группа пользователя.",
      );
    return { ...entry, groupId };
  });
  await writeRows(
    tx,
    user,
    accounts.accounts.map((entry) => ({
      ...entry,
      reportsRequireExtension: entry.reportsRequireExtension ?? false,
    })),
  );
  await tx.userGroupAssignment.deleteMany({ where: { userId: { in: ids } } });
  await tx.userPermissionOverride.deleteMany({
    where: { userId: { in: ids } },
  });
  await writeRows(tx, assignment, assignments);
  await writeRows(tx, override, accounts.overrides);
  await writeRows(tx, token, accounts.tokens);
  const revokedAt = new Date();
  await tx.apiToken.updateMany({
    where: {
      userId: { in: ids },
      id: { notIn: accounts.tokens.map((entry) => textField(entry, "id")) },
      revokedAt: null,
    },
    data: { revokedAt },
  });
  await tx.invitation.updateMany({
    where: { userId: { in: ids }, usedAt: null, revokedAt: null },
    data: { revokedAt },
  });
  // Any live sessions may have been authorized under credentials or roles being replaced.
  await tx.userSession.updateMany({
    where: { userId: { in: ids }, revokedAt: null },
    data: { revokedAt },
  });
}

async function restoreProfiles(
  tx: Tx,
  data: NonNullable<Snapshot["profiles"]>,
) {
  const existing = await tx.profile.findMany({
    select: {
      id: true,
      ownerUserId: true,
      deletedAt: true,
      profileType: true,
    },
  });
  const byId = new Map(existing.map((entry) => [entry.id, entry]));
  for (const entry of data.profiles) {
    const id = textField(entry, "id");
    const target = byId.get(id);
    if (
      target &&
      (target.ownerUserId !== entry.ownerUserId ||
        target.profileType !== entry.profileType)
    )
      throw new TransferProblem(
        "conflict",
        `Конфликт профиля «${id}». Для этой копии используйте отдельную базу.`,
      );
  }
  const key = (entry: Row) => JSON.stringify([entry.profileId, entry.revision]);
  const published = new Set(
    data.revisions.filter((entry) => entry.publishedAt).map(key),
  );
  const profileIds = new Set(data.profiles.map((entry) => entry.id));
  for (const entry of data.profiles) {
    if (!published.has(JSON.stringify([entry.id, entry.currentRevision])))
      throw new TransferProblem(
        "conflict",
        `В файле отсутствует опубликованная версия профиля «${entry.id}».`,
      );
  }

  const currentRevisions = new Map(
    (await readRows(tx, revision)).map((entry) => [key(entry), entry]),
  );
  const publish: { profileId: string; revision: number; publishedAt: Date }[] =
    [];
  for (const entry of data.revisions) {
    if (!profileIds.has(entry.profileId))
      throw new TransferProblem(
        "conflict",
        "В файле есть версия, для которой отсутствует профиль.",
      );
    const current = currentRevisions.get(key(entry));
    if (!current || canonical(current) === canonical(entry)) continue;
    // Publishing a draft only fills publishedAt. Keep an existing publication date
    // because reports and tasks may already depend on this revision.
    if (
      canonical({ ...current, publishedAt: null }) !==
      canonical({ ...entry, publishedAt: null })
    )
      throw new TransferProblem(
        "conflict",
        `Конфликт версии профиля «${entry.profileId}». Для этой копии используйте отдельную базу.`,
      );
    if (!current.publishedAt && typeof entry.publishedAt === "string")
      publish.push({
        profileId: textField(entry, "profileId"),
        revision: z.number().int().parse(entry.revision),
        publishedAt: new Date(entry.publishedAt),
      });
  }
  await writeRows(
    tx,
    profile,
    data.profiles.map((entry) => {
      const deletedAt =
        byId.get(textField(entry, "id"))?.deletedAt?.toISOString() ??
        entry.deletedAt;
      return deletedAt ? { ...entry, isActive: false, deletedAt } : entry;
    }),
  );
  await writeRows(tx, revision, data.revisions, false);
  for (const { profileId, revision, publishedAt } of publish)
    await tx.profileRevision.update({
      where: { profileId_revision: { profileId, revision } },
      data: { publishedAt },
    });
}

const rollbackCheck = Symbol("verify transfer");
const activeSuper = {
  status: "ACTIVE" as const,
  passwordHash: { not: null },
  groupAssignment: { group: { isSystem: true, isArchived: false } },
};

export async function importData(
  db: PrismaClient,
  input: unknown,
  selection?: TransferSection[],
  check = false,
  options: { authorize?: Authorize; actorUserId?: string } = {},
) {
  const snapshot = parseSnapshot(input);
  const available = transferSections.filter((name) => snapshot[name]);
  const selected = selection ?? available;
  if (selected.some((name) => !available.includes(name))) {
    throw new TransferProblem(
      "conflict",
      `В файле доступны разделы ${available.join(", ")}.`,
    );
  }
  const settings = selected.includes("settings")
    ? snapshot.settings
    : undefined;
  const users = selected.includes("users") ? snapshot.users : undefined;
  const profiles = selected.includes("profiles")
    ? snapshot.profiles
    : undefined;
  try {
    await db.$transaction(
      async (tx) => {
        await identityLock(tx);
        await options.authorize?.(tx);
        await profileLock(tx);
        const hadAdmin = (await tx.user.count({ where: activeSuper })) > 0;
        if (settings || users) {
          const groups = await restoreAccess(
            tx,
            snapshot,
            Boolean(settings),
            Boolean(users),
          );
          if (users) await restoreAccounts(tx, users, groups);
        }
        if (profiles) await restoreProfiles(tx, profiles);
        if (settings) {
          if (!settings.provider.length) await tx.providerSettings.deleteMany();
          if (!settings.reports.length) await tx.reportPolicy.deleteMany();
          await writeRows(tx, provider, settings.provider);
          await writeRows(
            tx,
            reports,
            settings.reports.map((row) => ({
              highlightKeywords: true,
              relevanceEnabled: false,
              importantKeywordColor: defaultImportantKeywordColor,
              ...row,
            })),
          );
          if (settings.goto) await writeGotoPolicy(tx, settings.goto);
          await writeRows(
            tx,
            schedule,
            settings.schedules.map((row) => ({ supplemental: false, ...row })),
          );
          if (settings.dailyLinks) {
            await dailyLinkLock(tx);
            await tx.dailyLinkPolicy.upsert({
              where: { id: dailyPolicyId },
              create: { id: dailyPolicyId, ...settings.dailyLinks },
              update: settings.dailyLinks,
            });
          }
        }
        if (
          (hadAdmin || users?.accounts.length) &&
          !(await tx.user.count({ where: activeSuper }))
        )
          throw new TransferProblem(
            "conflict",
            "После переноса в базе должен остаться активный Super Admin с паролем.",
          );
        if (check) throw rollbackCheck;
        await tx.auditEvent.create({
          data: {
            actorUserId: options.actorUserId,
            action: "transfer.import",
            targetId: "database",
            details: { createdAt: snapshot.createdAt, sections: selected },
          },
        });
      },
      { timeout: 60_000 },
    );
  } catch (error) {
    if (error !== rollbackCheck) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2003" ||
          (error.code === "P2010" && error.meta?.code === "23503"))
      ) {
        throw new TransferProblem(
          "conflict",
          "В базе отсутствует связанный пользователь, профиль или группа. Восстановите связанные разделы вместе или начните с пользователей, затем профилей и настроек.",
        );
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2002" ||
          (error.code === "P2010" && error.meta?.code === "23505"))
      )
        throw new TransferProblem(
          "conflict",
          "Данные из файла конфликтуют с записями на этом сайте.",
        );
      throw error;
    }
  }
  return {
    createdAt: snapshot.createdAt,
    selected,
    signInAgain:
      !check &&
      Boolean(
        options.actorUserId &&
        users?.accounts.some(({ id }) => id === options.actorUserId),
      ),
  };
}
