import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient, TaskType } from "@prisma/client";
import { collectionRequest } from "../packages/core/src/collection/plan";
import {
  compileReport,
  isRenderedReport,
  renderReport,
} from "../packages/core/src/collection/report";
import { routeNextReport } from "../packages/core/src/collection/report-routing";
import { collectRoutedArticles } from "../packages/core/src/collection/routed-articles";
import { compileInternalReport } from "../packages/core/src/collection/internal-report";
import { updateReportGoto } from "../packages/core/src/goto-queue";
import { finishTask, startTask } from "../packages/core/src/tasks";

export async function testCrossCountryRouting(db: PrismaClient, email: string) {
  const personalTerms = "private-search-terms-fixture";
  const destination = {
    name: "Routing destination fixture",
    region: "BD",
    queryGroups: [{ id: "local", name: "Local", queries: ["zirconium"] }],
    rssKeywords: ["neodymium"],
    importantKeywords: ["ytterbium"],
  };
  const originConfig = {
    name: "Routing origin fixture",
    region: "MY",
    queries: ["domestic"],
    rssKeywords: ["tungsten"],
  };
  const [target, origin] = await Promise.all(
    [destination, originConfig].map((configJson) =>
      db.profile.create({
        data: {
          id: randomUUID(),
          name: configJson.name,
          isActive: true,
          profileType: "CUSTOM",
          visibility: "SHARED",
          revisions: {
            create: { revision: 1, configJson, publishedAt: new Date() },
          },
        },
      }),
    ),
  );
  const user = await db.user.findUniqueOrThrow({ where: { email } });
  const day = new Date().toISOString().slice(0, 10);
  const now = new Date(day + "T12:00:00Z");
  const yesterday = new Date(+now - 86_400_000).toISOString().slice(0, 10);
  const domain = "routing-fixture.example.org";
  const url = "https://www." + domain + "/";
  const localDomain = "same-profile-routing.example.org";
  const localUrl = "https://www." + localDomain + "/";
  const previousTimezone = (
    await db.rssSettings.findUniqueOrThrow({ where: { id: "rss" } })
  ).timezone;
  await db.rssSettings.update({
    where: { id: "rss" },
    data: { timezone: "UTC" },
  });
  await db.reportVersion.updateMany({
    where: { OR: [{ routingPending: true }, { routedCachePending: true }] },
    data: { routingPending: false, routedCachePending: false },
  });
  await db.mediaDomain.createMany({
    data: [
      { domain, country: "BD", kind: "media" },
      { domain: localDomain, country: "MY", kind: "media" },
    ],
  });
  const requestFor = (region: string, text: string, date = day) =>
    collectionRequest.parse({
      region,
      mode: "google_api",
      period: "custom",
      dateRange: { from: date, to: date },
      queries: [{ text, groupId: null }],
    });
  async function save(
    profile: typeof target,
    region: string,
    at: string,
    date = day,
    article?: { title: string; url: string | null; redirect?: string },
    type: TaskType = "PROFILE_REPORT",
    rollingReportDay?: string,
  ) {
    const text =
      type === "USER_REPORT" || type === "CUSTOM_QUERY"
        ? personalTerms
        : region === "BD"
          ? "zirconium"
          : "domestic";
    const config = rollingReportDay
      ? collectionRequest.parse({
          region,
          mode: "google_api",
          period: "day",
          queries: [{ text, groupId: null }],
        })
      : requestFor(region, text, date);
    const task = await db.task.create({
      data: {
        type,
        initiatedById: user.id,
        profileId: profile.id,
        profileRevision: 1,
        dedupeKey: randomUUID(),
        priority: 1,
        requestConfig: { ...config, mediaRegionality: false },
      },
    });
    assert.ok(await startTask(db, task.id, 1));
    const generatedAt = new Date((rollingReportDay ?? day) + "T" + at + ":00Z");
    const operation = {
      source: "web" as const,
      queryIndex: 0,
      firstPage: 1,
      lastPage: 1,
      url: "https://www.google.com/search?" + new URLSearchParams({ q: text }),
      withAi: false,
    };
    const result = article && {
      pages: [
        {
          page: 1,
          items: [
            {
              title: article.title,
              url: article.url,
              redirect: article.redirect ?? null,
              snippet: "",
              display: domain,
            },
          ],
        },
      ],
      warnings: [],
    };
    if (result) {
      await db.collectionOperation.create({
        data: {
          taskId: task.id,
          position: 0,
          spec: operation,
          status: "DONE",
          result,
          resultAt: new Date(+generatedAt - 60_000),
        },
      });
    }
    const compiled = compileReport(
      region,
      config,
      result ? [{ operation, errorCode: null, result }] : [],
      generatedAt,
    );
    await finishTask(
      db,
      task.id,
      1,
      {
        kind: "success",
        content: compiled.content,
        summary: compiled.summary,
        html: renderReport(compiled.content),
      },
      generatedAt,
    );
    return db.reportVersion.findUniqueOrThrow({ where: { taskId: task.id } });
  }
  try {
    const saved = await save(target, "BD", "09:00");
    const direct = await save(origin, "MY", "10:00", day, {
      title: "Ytterbium update",
      url: url + "late",
    });
    let checked = false;
    const observed = db.$extends({
      query: {
        collectionOperation: {
          async findMany({ args, query }) {
            if (args.where?.taskId === direct.taskId) {
              const [probe] = await db.$queryRaw<{ available: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(190482, 3) AS available
          `;
              assert.ok(
                probe.available,
                "Reading routing candidates must leave the task lock available",
              );
              checked = true;
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const run = () => routeNextReport(observed, "", now);
    assert.equal(await run(), true);
    assert.equal(await run(), true);
    assert.equal(await run(), false);
    assert.ok(checked);
    const latest = await db.reportVersion.findUniqueOrThrow({
      where: { id: saved.id },
    });
    assert.ok(isRenderedReport(latest.content));
    assert.ok(isRenderedReport(direct.content));
    assert.equal(direct.content.entries[0].url, url + "late");
    assert.equal(latest.content.summary.routedLinks, 1);
    assert.equal(latest.content.entries[0].detectedAt, day + "T09:59:00.000Z");
    assert.equal(latest.content.entries[0].sources[0].source, "routed");
    assert.equal(
      latest.content.queries[latest.content.entries[0].sources[0].queryIndex]
        .text,
      "ytterbium",
    );
    assert.match(latest.html ?? "", /Из другого отчёта/);
    assert.ok(latest.gotoRevision > saved.gotoRevision);

    const redirect = "https://www.google.com/goto?url=routing-fixture-article";
    const wrapped = await save(
      origin,
      "MY",
      "10:30",
      day,
      {
        title: "Zirconium bulletin",
        url: null,
        redirect,
      },
      "CUSTOM_QUERY",
    );
    await run();
    await updateReportGoto(db, wrapped, true, now);
    await db.gotoResolution.updateMany({
      where: { url: redirect },
      data: { target: url + "resolved" },
    });
    const indexed = await db.reportVersion.findUniqueOrThrow({
      where: { id: wrapped.id },
    });
    await updateReportGoto(db, indexed, false, now);
    assert.equal(await run(), true);
    const updated = await db.reportVersion.findUniqueOrThrow({
      where: { id: saved.id },
    });
    assert.ok(isRenderedReport(updated.content));
    assert.equal(updated.content.summary.routedLinks, 2);

    const userReport = await save(
      origin,
      "MY",
      "10:45",
      day,
      {
        title: "Ytterbium field note",
        url: url + "personal",
      },
      "USER_REPORT",
    );
    assert.ok(isRenderedReport(userReport.content));
    assert.equal(userReport.content.queries[0].text, personalTerms);
    assert.equal(await run(), true);
    const publicReport = await db.reportVersion.findUniqueOrThrow({
      where: { id: saved.id },
    });
    assert.ok(isRenderedReport(publicReport.content));
    assert.equal(publicReport.content.summary.routedLinks, 3);
    const publicArticle = publicReport.content.entries.find(
      (entry) => entry.url === url + "personal",
    );
    assert.equal(publicArticle?.title, "Ytterbium field note");
    assert.equal(
      publicReport.content.queries[publicArticle.sources[0].queryIndex].text,
      "ytterbium",
    );
    assert.ok(
      publicReport.content.entries.some(
        (entry) => entry.url === url + "resolved",
      ),
    );
    assert.doesNotMatch(
      JSON.stringify(publicReport.content),
      new RegExp(personalTerms),
    );
    assert.doesNotMatch(publicReport.html ?? "", new RegExp(personalTerms));
    for (const privateReport of [wrapped, userReport]) {
      const ownerReport = await db.report.findUniqueOrThrow({
        where: { id: privateReport.reportId },
      });
      assert.equal(ownerReport.key, "query:" + privateReport.taskId);
      assert.ok(
        !JSON.stringify(publicReport.content).includes(privateReport.taskId),
      );
    }

    const closed = await save(target, "BD", "11:00", yesterday);
    await save(
      origin,
      "MY",
      "11:30",
      day,
      {
        title: "Neodymium news",
        url: url + "out-of-period",
      },
      "USER_REPORT",
    );
    await run();
    await run();
    const closedAfter = await db.reportVersion.findUniqueOrThrow({
      where: { id: closed.id },
    });
    assert.deepEqual(closedAfter.content, closed.content);
    const fresh = await collectRoutedArticles(
      db,
      requestFor("BD", "zirconium"),
      now,
      destination,
    );
    assert.deepEqual(
      new Set(fresh.map(({ url }) => url)),
      new Set(
        ["late", "resolved", "personal", "out-of-period"].map(
          (path) => url + path,
        ),
      ),
    );
    const personal = await collectRoutedArticles(
      db,
      requestFor("BD", "neodymium"),
      now,
    );
    assert.deepEqual(
      personal.map(({ url }) => url),
      [url + "out-of-period"],
    );
    const internal = await compileInternalReport(
      db,
      {
        profileId: target.id,
        initiatedById: user.id,
        profileConfig: destination,
      },
      requestFor("BD", "neodymium"),
      now,
      "",
    );
    assert.equal(internal.summary.routedLinks, 1);

    const rebuilt = await save(target, "BD", "11:31");
    assert.ok(isRenderedReport(rebuilt.content));
    assert.equal(rebuilt.content.entries.length, 0);
    assert.equal(rebuilt.routedCachePending, true);
    assert.equal(await run(), true);
    const reconciled = await db.reportVersion.findUniqueOrThrow({
      where: { id: rebuilt.id },
    });
    assert.ok(isRenderedReport(reconciled.content));
    assert.ok(
      reconciled.content.entries.some(
        (entry) => entry.url === url + "out-of-period",
      ),
    );
    assert.match(reconciled.html ?? "", /Из другого отчёта/);
    assert.equal(reconciled.routedCachePending, false);

    const shared = await save(origin, "MY", "11:35", day, {
      title: "Domestic story already present",
      url: localUrl + "already-present",
    });
    await save(
      origin,
      "MY",
      "11:40",
      day,
      {
        title: "Tungsten supply",
        url: localUrl + "local-search",
      },
      "USER_REPORT",
    );
    assert.equal(await run(), true);
    assert.equal(
      await db.routedArticle.count({ where: { domain: localDomain } }),
      0,
    );
    assert.equal(await run(), true);

    const sharedAfter = await db.reportVersion.findUniqueOrThrow({
      where: { id: shared.id },
    });
    assert.ok(isRenderedReport(sharedAfter.content));
    assert.equal(sharedAfter.content.summary.links, 2);
    assert.equal(sharedAfter.content.summary.routedLinks, 1);
    const localArticle = sharedAfter.content.entries.find(
      ({ url }) => url === localUrl + "local-search",
    );
    assert.ok(localArticle);
    assert.equal(
      sharedAfter.content.queries[localArticle.sources[0].queryIndex].text,
      "tungsten",
    );
    assert.equal(localArticle.media?.country, "MY");
    assert.ok(sharedAfter.gotoRevision > shared.gotoRevision);
    assert.doesNotMatch(
      JSON.stringify(sharedAfter.content),
      new RegExp(personalTerms),
    );

    await save(
      origin,
      "MY",
      "11:45",
      day,
      {
        title: "Tungsten supply",
        url: localUrl + "local-search",
      },
      "CUSTOM_QUERY",
    );
    await save(
      origin,
      "MY",
      "11:50",
      day,
      {
        title: "Unrelated story",
        url: localUrl + "unrelated",
      },
      "USER_REPORT",
    );
    assert.equal(await run(), true);
    assert.equal(await run(), true);
    assert.equal(await run(), false);
    const deduplicated = await db.reportVersion.findUniqueOrThrow({
      where: { id: shared.id },
    });
    assert.deepEqual(deduplicated.content, sharedAfter.content);
    const localCache = await collectRoutedArticles(
      db,
      requestFor("MY", "domestic"),
      now,
      originConfig,
    );
    assert.deepEqual(
      localCache.map(({ url }) => url),
      [localUrl + "local-search"],
    );
    const oldRolling = await save(
      target,
      "BD",
      "23:55",
      yesterday,
      undefined,
      "PROFILE_REPORT",
      yesterday,
    );
    await save(origin, "MY", "11:55", day, {
      title: "Neodymium since yesterday",
      url: url + "next-calendar-day",
    });
    assert.equal(await run(), true);
    assert.equal(await run(), true);
    const oldAfter = await db.reportVersion.findUniqueOrThrow({
      where: { id: oldRolling.id },
    });
    assert.deepEqual(oldAfter.content, oldRolling.content);
    assert.ok(
      await db.routedArticle.findFirst({
        where: { url: url + "next-calendar-day" },
      }),
    );
    const currentRolling = await save(
      target,
      "BD",
      "11:58",
      day,
      undefined,
      "PROFILE_REPORT",
      day,
    );
    assert.equal(await run(), true);
    const currentAfter = await db.reportVersion.findUniqueOrThrow({
      where: { id: currentRolling.id },
    });
    assert.ok(isRenderedReport(currentAfter.content));
    assert.ok(
      currentAfter.content.entries.some(
        (entry) => entry.url === url + "next-calendar-day",
      ),
    );
  } finally {
    await db.mediaDomain.deleteMany({
      where: { domain: { in: [domain, localDomain] } },
    });
    await db.rssSettings.update({
      where: { id: "rss" },
      data: { timezone: previousTimezone },
    });
    await db.profile.updateMany({
      where: { id: { in: [origin.id, target.id] } },
      data: { isActive: false, deletedAt: now },
    });
  }
}
