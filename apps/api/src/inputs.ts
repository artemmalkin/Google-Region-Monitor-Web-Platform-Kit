import { BadRequestException } from "@nestjs/common";
import { ApiBody } from "@nestjs/swagger";
import { z } from "zod";
import { permissionKeys } from "../../../packages/core/src/access";
import { normalizeEmail } from "../../../packages/core/src/identity";

export const uuid = z.uuid();
export const profileId = z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/);
export const permission = z.enum(permissionKeys);
const displayName = z.string().trim().min(1).max(100);
const email = z.string().transform(normalizeEmail).pipe(z.email().max(254));
const password = z.string().min(15).max(128).meta({ writeOnly: true });

export const inviteUserBody = z.strictObject({
  email,
  displayName,
  groupId: uuid,
});

export const accountEditBody = z
  .strictObject({
    displayName: displayName.optional(),
    groupId: uuid.optional(),
    status: z.enum(["ACTIVE", "BLOCKED", "DISABLED"]).optional(),
    reportsRequireExtension: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

export const groupBody = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300),
  permissions: z.array(permission).max(permissionKeys.length),
});

export const groupEditBody = groupBody
  .partial()
  .extend({
    isArchived: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

export const overrideBody = z.strictObject({
  permission,
  profileId: profileId.optional(),
  effect: z.enum(["ALLOW", "DENY"]).nullable(),
});

export const acceptBody = z.strictObject({
  token: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .meta({ writeOnly: true }),
  password,
});

export const passwordBody = z
  .strictObject({
    currentPassword: z.string().min(1).max(128).meta({ writeOnly: true }),
    password,
  })
  .refine((value) => value.currentPassword !== value.password);

export function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException();
  return result.data;
}

export function ApiInput(schema: z.ZodType) {
  return ApiBody({
    schema: z.toJSONSchema(schema, {
      io: "input",
      target: "openapi-3.0",
    }) as Extract<Parameters<typeof ApiBody>[0], { schema: unknown }>["schema"],
  });
}
