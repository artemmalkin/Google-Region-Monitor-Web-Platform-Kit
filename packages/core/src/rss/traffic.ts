import { Prisma, type PrismaClient } from "@prisma/client";

export type TrafficRoute = "direct" | "proxy" | "extension";
export type Traffic = {
  requests: number;
  networkErrors: number;
  requestBytes: number;
  responseHeaders: number;
  responseBody: number;
};
export type TrackTraffic = (
  route: TrafficRoute,
  started: Date,
  scan: Traffic,
) => void;

function zero() {
  return {
    requests: 0,
    networkErrors: 0,
    requestBytes: 0,
    responseHeaders: 0,
    responseBody: 0,
  };
}

export function rssTrafficBatch(db: Prisma.TransactionClient) {
  const counts = new Map<
    string,
    { day: string; route: TrafficRoute; count: Traffic }
  >();
  const track: TrackTraffic = (route, started, scan) => {
    const day = started.toISOString().slice(0, 10);
    const key = day + ":" + route;
    const row = counts.get(key) ?? { day, route, count: zero() };
    for (const field of Object.keys(row.count) as (keyof Traffic)[])
      row.count[field] += scan[field];
    counts.set(key, row);
  };
  return {
    track,
    async save() {
      if (!counts.size) return;
      await db.$executeRaw`
        INSERT INTO "RssTrafficDay" (day, route, requests, "networkErrors", "requestBytes", "responseHeaders", "responseBody")
        VALUES ${Prisma.join(
          [...counts.values()]
            .sort(
              (a, b) =>
                a.day.localeCompare(b.day) || a.route.localeCompare(b.route),
            )
            .map(
              ({ day, route, count }) => Prisma.sql`(
          ${day}::date, ${route}, ${count.requests}::int, ${count.networkErrors}::int, ${count.requestBytes}::bigint, ${count.responseHeaders}::bigint, ${count.responseBody}::bigint
        )`,
            ),
        )}
        ON CONFLICT (day, route) DO UPDATE SET
          requests = "RssTrafficDay".requests + excluded.requests,
          "networkErrors" = "RssTrafficDay"."networkErrors" + excluded."networkErrors",
          "requestBytes" = "RssTrafficDay"."requestBytes" + excluded."requestBytes",
          "responseHeaders" = "RssTrafficDay"."responseHeaders" + excluded."responseHeaders",
          "responseBody" = "RssTrafficDay"."responseBody" + excluded."responseBody"
      `;
    },
  };
}

export async function readRssTraffic(db: PrismaClient) {
  const firstDay = new Date();
  firstDay.setUTCHours(0, 0, 0, 0);
  firstDay.setUTCDate(firstDay.getUTCDate() - 29);
  const days = await db.rssTrafficDay.findMany({
    where: { day: { gte: firstDay } },
    orderBy: [{ day: "desc" }, { route: "asc" }],
  });
  return days.map(
    ({ day, requestBytes, responseHeaders, responseBody, ...row }) => ({
      ...row,
      day: day.toISOString().slice(0, 10),
      bytes: Number(requestBytes + responseHeaders + responseBody),
      bodyBytes: Number(responseBody),
    }),
  );
}
