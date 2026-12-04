import { personalReportTypes } from "../tasks";
import type { PrismaClient } from "@prisma/client";
import {
  twoCaptchaBalance,
  twoCaptchaHistory,
  type HistoryType,
} from "./provider";
import { object } from "./results";

function price(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim()))
    return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

export async function fetchProviderStats(
  db: PrismaClient,
  secret: string,
  gate: <T>(run: () => Promise<T>) => Promise<T>,
  send: typeof fetch = fetch,
) {
  const latest = await db.reportVersion.findFirst({
    where: {
      task: {
        type: { notIn: personalReportTypes },
        collections: { some: { providerRef: { not: null } } },
      },
      status: { in: ["SUCCESS", "PARTIAL"] },
    },
    orderBy: [{ generatedAt: "desc" }, { id: "desc" }],
    select: {
      generatedAt: true,
      task: {
        select: {
          collections: {
            where: { providerRef: { not: null } },
            select: { providerRef: true, spec: true },
          },
        },
      },
    },
  });
  const types = ["google_search", "scrape"] as const;
  const balanceRequest = gate(() => twoCaptchaBalance(secret, send));
  async function history(type: HistoryType) {
    const refs = new Set(
      (latest?.task.collections ?? [])
        .filter(
          ({ spec }) =>
            (object(spec).source === "scrape") === (type === "scrape"),
        )
        .flatMap(({ providerRef }) => providerRef ?? []),
    );
    const confirmations = new Map<string, number>();
    const recent = new Map<string, number>();
    let historyAvailable = false;
    for (let offset = 0; offset < 1000; offset += 100) {
      let batch: unknown[];
      try {
        batch = await gate(() =>
          twoCaptchaHistory(secret, type, offset, 100, send),
        );
        historyAvailable = true;
      } catch {
        break;
      }
      for (const raw of batch) {
        const row = object(raw);
        const id = row.response_id;
        const amount = price(row.price);
        if (typeof id !== "string" || row.status !== "done" || amount === null)
          continue;
        if (offset === 0) recent.set(id, amount);
        if (refs.has(id)) confirmations.set(id, amount);
      }
      if (batch.length < 100 || refs.size === confirmations.size) break;
    }
    const total = [...recent.values()].reduce((sum, item) => sum + item, 0);
    return {
      available: historyAvailable,
      completed: recent.size,
      average: recent.size ? total / recent.size : null,
      reportCount: refs.size,
      reportConfirmed: confirmations.size,
      reportTotal: [...confirmations.values()].reduce(
        (sum, item) => sum + item,
        0,
      ),
    };
  }
  const [balanceResult, results] = await Promise.all([
    balanceRequest.then(
      (value) => value,
      () => null,
    ),
    Promise.all(types.map(history)),
  ]);
  const reportCount = results.reduce(
    (sum, result) => sum + result.reportCount,
    0,
  );
  return {
    updatedAt: new Date().toISOString(),
    balance: balanceResult,
    types: results.map(({ available, completed, average }, index) => ({
      type: types[index],
      available,
      completed,
      average,
      estimatedRemaining:
        balanceResult !== null && average && average > 0
          ? Math.floor(balanceResult / average)
          : null,
    })),
    lastReport:
      latest && reportCount
        ? {
            at: latest.generatedAt.toISOString(),
            count: reportCount,
            confirmed: results.reduce(
              (sum, result) => sum + result.reportConfirmed,
              0,
            ),
            amount: results.every(
              (result) => result.reportCount === result.reportConfirmed,
            )
              ? results.reduce((sum, result) => sum + result.reportTotal, 0)
              : null,
          }
        : null,
  };
}
