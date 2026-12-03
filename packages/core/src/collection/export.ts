import { z } from "zod";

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
