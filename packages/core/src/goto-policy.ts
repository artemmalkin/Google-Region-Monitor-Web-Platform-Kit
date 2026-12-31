import type { Prisma } from "@prisma/client";
import { z } from "zod";

export const maxGotoBatchSize = 8;
const gotoFlowInput = z
  .strictObject({
    batchSize: z.number().int().min(1).max(maxGotoBatchSize),
    parallelism: z.number().int().min(1).max(4),
    accountLimit: z.number().int().min(1).max(32),
    batchIntervalMs: z.number().int().min(1500).max(15000),
  })
  .refine(({ parallelism, batchSize }) => parallelism <= batchSize, {
    path: ["parallelism"],
  });

export const gotoPolicyInput = z.strictObject({
  mode: z.enum(["WATCHED", "CONTINUOUS", "PAUSED"]),
  watchSeconds: z.number().int().min(15).max(3600),
  preferWatched: z.boolean(),
  backgroundDays: z.number().int().min(1).max(3650).nullable(),
  flow: gotoFlowInput.optional(),
});

type GotoPolicyInput = z.infer<typeof gotoPolicyInput>;
export type GotoPolicy = Omit<GotoPolicyInput, "flow"> & {
  flow: z.infer<typeof gotoFlowInput>;
};

const id = "goto";
const defaults: GotoPolicy = {
  mode: "WATCHED",
  watchSeconds: 120,
  preferWatched: true,
  backgroundDays: null,
  flow: {
    batchSize: 4,
    parallelism: 2,
    accountLimit: 12,
    batchIntervalMs: 2500,
  },
};

export function gotoLock(tx: Prisma.TransactionClient) {
  return tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(190482, 4)`;
}

export async function readGotoPolicy(
  db: Prisma.TransactionClient,
): Promise<GotoPolicy> {
  const saved = await db.gotoPolicy.findUnique({
    where: { id },
    select: {
      mode: true,
      watchSeconds: true,
      preferWatched: true,
      backgroundDays: true,
      flow: true,
    },
  });
  if (!saved) return defaults;
  return {
    ...saved,
    flow: gotoFlowInput.safeParse(saved.flow).data ?? defaults.flow,
  };
}

export async function writeGotoPolicy(
  tx: Prisma.TransactionClient,
  policy: GotoPolicyInput,
) {
  await gotoLock(tx);
  const previous = await readGotoPolicy(tx);
  const next = { ...policy, flow: policy.flow ?? previous.flow };
  await tx.gotoPolicy.upsert({
    where: { id },
    create: { id, ...next },
    update: next,
  });
  const delta = policy.watchSeconds - previous.watchSeconds;
  if (delta) {
    await tx.$executeRaw`
      UPDATE "ReportVersion"
      SET "gotoWatchedUntil" = "gotoWatchedUntil" + ${delta}::int * interval '1 second'
      WHERE "gotoWatchedUntil" > now()
    `;
  }
  return next;
}
