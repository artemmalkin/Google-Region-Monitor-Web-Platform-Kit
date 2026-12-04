import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
} from "node:crypto";
import { z } from "zod";

const magic = Buffer.from("GRM-TRANSFER-1\n");
const saltLength = 16;
const ivLength = 12;
const tagLength = 16;
const headerLength = magic.length + saltLength + ivLength + tagLength;
export const maximumTransferBytes = 64 * 1024 * 1024;

export class TransferProblem extends Error {
  constructor(
    readonly kind: "file" | "size" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

function deriveKey(passphrase: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      passphrase,
      salt,
      32,
      { N: 32_768, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function encryptTransfer(data: unknown, passphrase: string) {
  const json = Buffer.from(JSON.stringify(data));
  if (json.length + headerLength > maximumTransferBytes)
    throw new TransferProblem(
      "size",
      "Разделы превышают 64 МБ. Экспортируйте их отдельно или используйте полную копию PostgreSQL.",
    );
  const salt = randomBytes(saltLength);
  const iv = randomBytes(ivLength);
  const key = await deriveKey(passphrase, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(magic);
    const encrypted = Buffer.concat([cipher.update(json), cipher.final()]);
    return Buffer.concat([magic, salt, iv, cipher.getAuthTag(), encrypted]);
  } finally {
    key.fill(0);
    json.fill(0);
  }
}

export async function decryptTransfer(
  file: Buffer,
  passphrase: string,
): Promise<unknown> {
  if (
    file.length <= headerLength ||
    file.length > maximumTransferBytes ||
    !file.subarray(0, magic.length).equals(magic)
  )
    throw new TransferProblem(
      "file",
      "Не удалось распознать формат файла GRM.",
    );

  const ivStart = magic.length + saltLength;
  const tagStart = ivStart + ivLength;
  const key = await deriveKey(passphrase, file.subarray(magic.length, ivStart));
  try {
    const cipher = createDecipheriv(
      "aes-256-gcm",
      key,
      file.subarray(ivStart, tagStart),
    );
    cipher.setAAD(magic);
    cipher.setAuthTag(file.subarray(tagStart, headerLength));
    const json = Buffer.concat([
      cipher.update(file.subarray(headerLength)),
      cipher.final(),
    ]);
    try {
      return JSON.parse(json.toString("utf8"));
    } finally {
      json.fill(0);
    }
  } catch {
    throw new TransferProblem(
      "file",
      "Не удалось открыть файл. Проверьте пароль и целостность копии.",
    );
  } finally {
    key.fill(0);
  }
}

export const visitSnapshot = z
  .object({
    format: z.literal("report-visits"),
    version: z.literal(1),
    marks: z
      .array(
        z.tuple([
          z.string().regex(/^[a-f0-9]{64}$/),
          z.number().int().positive(),
        ]),
      )
      .max(100_000),
  })
  .strict();
