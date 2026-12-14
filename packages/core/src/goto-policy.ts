import type { Prisma } from "@prisma/client";
import { z } from "zod";

export const gotoPolicyInput = z.strictObject({
  mode: z.enum(["WATCHED", "CONTINUOUS", "PAUSED"]),
  watchSeconds: z.number().int().min(15).max(3600),
  preferWatched: z.boolean(),
  backgroundDays: z.number().int().min(1).max(3650).nullable(),
});

export type GotoPolicy = z.infer<typeof gotoPolicyInput>;

const id = "goto";
const defaults: GotoPolicy = {
  mode: "WATCHED",
  watchSeconds: 120,
  preferWatched: true,
  backgroundDays: null,
};

export function gotoLock(tx: Prisma.TransactionClient) {
  return tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(190482, 4)`;
}

export async function readGotoPolicy(db: Prisma.TransactionClient) {
  return (
    (await db.gotoPolicy.findUnique({
      where: { id },
      select: {
        mode: true,
        watchSeconds: true,
        preferWatched: true,
        backgroundDays: true,
      },
    })) ?? defaults
  );
}

export async function writeGotoPolicy(
  tx: Prisma.TransactionClient,
  policy: GotoPolicy,
) {
  await gotoLock(tx);
  const previous = await readGotoPolicy(tx);
  await tx.gotoPolicy.upsert({
    where: { id },
    create: { id, ...policy },
    update: policy,
  });
  const delta = policy.watchSeconds - previous.watchSeconds;
  if (delta) {
    await tx.$executeRaw`
      UPDATE "ReportVersion"
      SET "gotoWatchedUntil" = "gotoWatchedUntil" + ${delta}::int * interval '1 second'
      WHERE "gotoWatchedUntil" > now()
    `;
  }
  return policy;
}
