import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { gotoKey } from "./links";
import { collectionRequest, operationSchema } from "./plan";
import { applyGotoDestinations, compileReport } from "./report";
import { collectionResultSchema } from "./results";

const content = z.object({
  queries: z.array(
    z.object({ text: z.string(), groupId: z.string().nullable() }),
  ),
  entries: z.array(
    z.object({
      title: z.string(),
      snippet: z.string(),
      url: z.string().nullable(),
      redirectUrl: z.string().optional(),
      display: z.string(),
      sources: z.array(
        z.object({
          source: z.string(),
          page: z.number(),
          queryIndex: z.number(),
        }),
      ),
    }),
  ),
});

function cell(value: string | number | null) {
  const raw = String(value ?? "");
  // Spreadsheet clients can treat formulas as executable even inside CSV quotes.
  const safe =
    /^[\s\uFEFF]*[=+@-]/u.test(raw) || /^[\t\r\n]/u.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export async function recoverReportDebugLinks(
  db: PrismaClient,
  taskId: string,
  requestConfig: Prisma.JsonValue,
  generatedAt: Date,
) {
  const config = collectionRequest.safeParse(requestConfig);
  if (!config.success) return;
  const rows = await db.collectionOperation.findMany({
    where: { taskId, result: { not: Prisma.DbNull } },
    orderBy: { position: "asc" },
    select: { spec: true, result: true, errorCode: true },
  });
  const collected = rows.flatMap(({ spec, result, errorCode }) => {
    const operation = operationSchema.safeParse(spec);
    const parsed = collectionResultSchema.safeParse(result);
    return operation.success && parsed.success
      ? [{ operation: operation.data, result: parsed.data, errorCode }]
      : [];
  });
  if (!collected.length) return;
  const { content: restored } = compileReport(
    "",
    config.data,
    collected,
    generatedAt,
  );
  const ids = [
    ...new Set(
      restored.debugLinks.flatMap(({ url, redirectUrl }) =>
        !url && redirectUrl ? [gotoKey(redirectUrl)] : [],
      ),
    ),
  ];
  if (!ids.length) return restored.debugLinks;
  const targets = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 1000) {
    const resolutions = await db.gotoResolution.findMany({
      where: {
        id: { in: ids.slice(start, start + 1000) },
        target: { not: null },
      },
      select: { url: true, target: true },
    });
    for (const { url, target } of resolutions)
      if (target) targets.set(url, target);
  }
  return applyGotoDestinations(restored, targets).debugLinks;
}

export function exportReportCsv(value: unknown) {
  const report = content.safeParse(value);
  if (!report.success) return null;
  const rows = [
    ["title", "snippet", "url", "display", "source", "query", "group", "page"]
      .map(cell)
      .join(","),
  ];
  for (const entry of report.data.entries) {
    for (const source of entry.sources) {
      const query = report.data.queries[source.queryIndex];
      rows.push(
        [
          entry.title,
          entry.snippet,
          entry.url ?? entry.redirectUrl ?? null,
          entry.display,
          source.source,
          query?.text ?? "",
          query?.groupId ?? "",
          source.page,
        ]
          .map(cell)
          .join(","),
      );
    }
  }
  return "\uFEFF" + rows.join("\r\n") + "\r\n";
}
