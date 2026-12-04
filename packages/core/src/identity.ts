import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { type PrismaClient, type PermissionEffect } from "@prisma/client";
import { z } from "zod";

import {
  defaultGroupKeys,
  identityLock,
  permissionCatalog,
  permissionKeys,
  recordAudit,
} from "./access";
export { viewProfiles } from "./access";

const emailSchema = z.email().max(254);
const passwordSchema = z.string().min(15).max(128);
const nameSchema = z.string().trim().min(1).max(100);

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const digest = await derivePassword(password, salt);
  return ["scrypt-v1", salt.toString("hex"), digest.toString("hex")].join("$");
}

export async function verifyPassword(
  password: string,
  stored: string | null | undefined,
) {
  const parsed = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(
    stored ?? "",
  );
  const salt = parsed ? Buffer.from(parsed[1], "hex") : Buffer.alloc(16);
  const actual = await derivePassword(password, salt);
  return (
    parsed !== null && timingSafeEqual(actual, Buffer.from(parsed[2], "hex"))
  );
}

export const randomToken = () => randomBytes(32).toString("base64url");
export const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function permits(
  groupAllows: boolean,
  overrides: { scope: string; effect: PermissionEffect }[],
  scope: string,
) {
  const applicable = overrides.filter(
    (rule) => rule.scope === "global" || rule.scope === scope,
  );
  if (applicable.some((rule) => rule.effect === "DENY")) return false;
  return groupAllows || applicable.some((rule) => rule.effect === "ALLOW");
}

const systemGroups = [
  ["Super Admin", "Первичное системное администрирование"],
  ["Admin", "Администрирование платформы"],
  ["Premium", "Расширенный пользовательский доступ"],
  ["Standard", "Стандартный пользовательский доступ"],
] as const;

export async function bootstrapAdmin(
  database: PrismaClient,
  input: { email: string; displayName: string; password: string },
) {
  const email = emailSchema.safeParse(normalizeEmail(input.email));
  const name = nameSchema.safeParse(input.displayName);
  const password = passwordSchema.safeParse(input.password);
  if (!email.success || !name.success || !password.success) {
    throw new Error(
      "Укажите корректный email, имя от 1 до 100 символов и пароль от 15 до 128 символов.",
    );
  }
  const passwordHash = await hashPassword(password.data);
  return database.$transaction(async (transaction) => {
    await identityLock(transaction);
    if (await transaction.user.count()) {
      throw new Error(
        "Первичный администратор уже создан. Команда доступна при пустой таблице пользователей.",
      );
    }
    for (const key of permissionKeys) {
      await transaction.permission.upsert({
        where: { key },
        create: {
          key,
          description: permissionCatalog[key],
          category: key.split(".")[0],
        },
        update: {},
      });
    }
    let adminGroupId = "";
    for (const [groupName, description] of systemGroups) {
      const group = await transaction.permissionGroup.upsert({
        where: { name: groupName },
        update: {},
        create: {
          name: groupName,
          description,
          isSystem: groupName === "Super Admin",
          permissions: {
            create: defaultGroupKeys[groupName].map((permissionKey) => ({
              permissionKey,
              enabled: true,
            })),
          },
        },
      });
      if (groupName === "Super Admin") {
        if (!group.isSystem || group.isArchived)
          throw new Error(
            "Группа Super Admin недоступна для первичной учётной записи.",
          );
        adminGroupId = group.id;
      }
    }

    const user = await transaction.user.create({
      data: {
        email: email.data,
        displayName: name.data,
        passwordHash,
        status: "ACTIVE",
        groupAssignment: { create: { groupId: adminGroupId } },
      },
      select: { id: true },
    });
    await recordAudit(transaction, user.id, "account.bootstrap", user.id);
    return user;
  });
}
