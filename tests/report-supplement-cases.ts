import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient, ProfileSchedule } from "@prisma/client";
import { collectionRequest } from "../packages/core/src/collection/plan";
import {
  compileReport,
  isRenderedReport,
  renderReport,
} from "../packages/core/src/collection/report";
import { refreshImportantCacheReports } from "../packages/core/src/collection/important-cache-updates";
import { gotoKey } from "../packages/core/src/collection/links";
import { scheduleDueProfiles } from "../packages/core/src/scheduler";
import { finishTask, startTask } from "../packages/core/src/tasks";

type Request = (
  path: string,
  method: string,
  body?: unknown,
  key?: string,
) => Promise<Response>;

export async function testReportSupplements(
  db: PrismaClient,
  request: Request,
  withoutPublishRights: Request,
) {
  const name = "Vietnam supplement fixture";
  const config = {
    name,
    region: "VN",
    queries: ["base query", "extra selected query", "unused"],
    importantKeywords: ["tungsten"],
  };
  const creation = await request("profiles", "POST", { config });
  assert.equal(creation.status, 201);
  const profile: { id: string; revision: number } = await creation.json();
  await db.profile.update({
    where: { id: profile.id },
    data: { visibility: "SHARED" },
  });
  const supplement = "profiles/" + profile.id + "/supplement";
  const schedule = "admin/schedules/profiles/" + profile.id;
  const now = new Date();
  const reportAt = new Date(+now - 15 * 60_000);
  const domain = "vietnam-supplement.example.org";
  const link = (slug: string) => "https://" + domain + "/" + slug;
  const buildReport = (
    raw: unknown,
    generatedAt: Date,
    pages: { page: number; slug: string[] }[],
    source: "web" | "scrape",
  ) =>
    compileReport(
      name,
      collectionRequest.parse(raw),
      [
        {
          operation: {
            source,
            queryIndex: 0,
            firstPage: 1,
            lastPage: pages.length,
            url: "https://www.google.com/search?q=fixture",
            withAi: false,
          },
          result: {
            pages: pages.map(({ page, slug }) => ({
              page,
              items: slug.map((key) => ({
                title: "Headline: " + key,
                url: link(key),
                snippet: "",
                redirect: null,
                display: domain,
              })),
            })),
            warnings: [],
          },
          errorCode: null,
        },
      ],
      generatedAt,
    );
  async function publish(
    taskId: string,
    report: ReturnType<typeof compileReport>,
    at: Date,
    store = db,
  ) {
    assert.ok(await startTask(db, taskId, 1, at));
    await finishTask(
      store,
      taskId,
      1,
      {
        kind: "success",
        content: report.content,
        summary: report.summary,
        html: renderReport(report.content),
      },
      at,
    );
  }
  const mainOptions = {
    region: "VN",
    mode: "google_api",
    period: "day",
    queries: [{ text: "base query", groupId: null }],
  };
  const task = await db.task.create({
    data: {
      profileId: profile.id,
      profileRevision: profile.revision,
      type: "SCHEDULED_REPORT",
      priority: 10,
      dedupeKey: randomUUID(),
      requestConfig: mainOptions,
      readyAt: reportAt,
    },
  });
  const primary = {
    kind: "CRON",
    cron: "0 12 * * *",
    policy: "CUSTOM",
    timezone: "Asia/Ho_Chi_Minh",
    options: { mode: "google_api", maxPages: 1 },
  };
  const secondary = {
    ...primary,
    cron: "0 13 * * *",
    options: {
      mode: "2captcha_scrape",
      maxPages: 2,
      queryIndexes: [1],
      profileRevision: profile.revision,
    },
  };
  try {
    assert.equal(
      (await withoutPublishRights(supplement, "POST", {}, randomUUID())).status,
      403,
    );
    assert.equal(
      (await request(supplement, "POST", {}, randomUUID())).status,
      409,
    );
    assert.equal((await request(schedule, "PUT", primary)).status, 200);
    await db.profileSchedule.update({
      where: { id: "profile:" + profile.id },
      data: { nextRunAt: new Date(+now + 86_400_000) },
    });
    const created = await request(schedule + "/supplements", "POST", secondary);
    assert.equal(created.status, 201);
    const extra: ProfileSchedule = await created.json();
    assert.equal(extra.supplemental, true);
    assert.equal(
      (
        await request(
          schedule + "/supplements/" + extra.id.slice("supplement:".length),
          "PUT",
          secondary,
        )
      ).status,
      200,
    );

    await db.profileSchedule.update({
      where: { id: extra.id },
      data: { nextRunAt: now },
    });
    assert.equal(await scheduleDueProfiles(db, now), 0);
    assert.equal(
      (await db.profileSchedule.findUniqueOrThrow({ where: { id: extra.id } }))
        .lastError,
      "NO_BASE_REPORT",
    );

    await publish(
      task.id,
      buildReport(
        mainOptions,
        reportAt,
        [{ page: 1, slug: ["existing"] }],
        "web",
      ),
      reportAt,
    );
    const shared = await db.report.findUniqueOrThrow({
      where: { key: "profile:" + profile.id },
    });
    const target = await db.reportVersion.findUniqueOrThrow({
      where: { taskId: task.id },
    });
    await db.profileRevision.create({
      data: {
        profileId: profile.id,
        revision: profile.revision + 1,
        publishedAt: now,
        configJson: { ...config, rssKeywords: ["additional RSS term"] },
      },
    });
    await db.profile.update({
      where: { id: profile.id },
      data: { currentRevision: profile.revision + 1 },
    });
    const due = new Date(+now + 60_000);
    await db.profileSchedule.update({
      where: { id: extra.id },
      data: { nextRunAt: due },
    });
    assert.equal(await scheduleDueProfiles(db, due), 1);
    assert.equal(await scheduleDueProfiles(db, due), 0);
    const run = await db.scheduleRun.findUniqueOrThrow({
      where: {
        scheduleId_profileId_scheduledAt: {
          scheduleId: extra.id,
          profileId: profile.id,
          scheduledAt: due,
        },
      },
      include: { task: true },
    });
    assert.ok(run.task);
    assert.equal(run.task.type, "SUPPLEMENTAL_REPORT");
    assert.equal(run.task.profileRevision, profile.revision + 1);
    const options = collectionRequest.parse(run.task.requestConfig);
    assert.equal(options.mode, "2captcha_scrape");
    assert.equal(options.maxPages, 2);
    assert.deepEqual(
      options.queries.map(({ text }) => text),
      ["extra selected query"],
    );
    let replacedSnapshot = false;
    const concurrent = db.$extends({
      query: {
        reportVersion: {
          async findFirst({ args, query }) {
            if (args.select?.gotoRevision && !replacedSnapshot) {
              replacedSnapshot = true;
              await db.reportVersion.update({
                where: { id: target.id },
                data: { gotoRevision: { increment: 1 } },
              });
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    await publish(
      run.task.id,
      buildReport(
        options,
        due,
        [
          { page: 1, slug: ["existing"] },
          { page: 2, slug: ["supplement"] },
        ],
        "scrape",
      ),
      due,
      concurrent,
    );
    assert.ok(replacedSnapshot);
    const merged = await db.reportVersion.findUniqueOrThrow({
      where: { id: target.id },
    });
    assert.ok(isRenderedReport(merged.content));
    assert.deepEqual(merged.generatedAt, target.generatedAt);
    assert.equal(merged.content.summary.links, 2);
    assert.equal(merged.gotoRevision, target.gotoRevision + 2);
    assert.equal(merged.content.summary.supplementalLinks, 1);
    assert.equal(merged.content.options.pagesPerQuery, 1);
    assert.equal(merged.content.queries[1]?.text, "extra selected query");
    assert.deepEqual(merged.content.entries[1]?.sources[0], {
      source: "scrape",
      queryIndex: 1,
      page: 2,
      supplemental: true,
    });
    assert.match(merged.html ?? "", /Дополняющий запуск/);
    const after = await db.report.findUniqueOrThrow({
      where: { id: shared.id },
    });
    assert.equal(after.latestSuccessfulVersionId, target.id);
    assert.equal(
      await db.reportVersion.count({ where: { reportId: shared.id } }),
      1,
    );

    await db.mediaDomain.create({
      data: { domain, country: "VN", kind: "media", rss: { create: {} } },
    });
    const rssDate = new Date(+now - 3 * 60_000);
    await db.rssArticle.createMany({
      data: [
        {
          domain,
          url: link("rss"),
          title: "Tungsten RSS",
          description: "",
          key: gotoKey(link("rss")),
          publishedAt: rssDate,
        },
        {
          domain,
          url: link("outdated"),
          title: "Tungsten outdated",
          description: "",
          key: gotoKey(link("outdated")),
          publishedAt: new Date(+now - 48 * 3600000),
        },
        {
          domain,
          url: link("unrelated"),
          title: "Unrelated news",
          description: "",
          key: gotoKey(link("unrelated")),
          publishedAt: rssDate,
        },
      ],
    });
    await db.gdeltArticle.create({
      data: {
        domain,
        url: link("gdelt"),
        title: "Industry news",
        description: "",
        context: "a new tungsten supplier",
        key: gotoKey(link("gdelt")),
        detectedAt: rssDate,
      },
    });
    await db.routedArticle.create({
      data: {
        domain,
        url: link("routed"),
        title: "Tungsten in a personal report",
        snippet: "",
        key: gotoKey(link("routed")),
        detectedAt: rssDate,
      },
    });
    for (
      let attempt = 0;
      attempt < 50 && (await db.reportCacheUpdate.count({ where: { domain } }));
      attempt++
    )
      await refreshImportantCacheReports(db, "", due);
    const updated = await db.reportVersion.findUniqueOrThrow({
      where: { id: target.id },
    });
    assert.ok(isRenderedReport(updated.content));
    assert.equal(updated.content.summary.links, 5);
    assert.equal(updated.content.summary.rssLinks, 1);
    assert.equal(updated.content.summary.gdeltLinks, 1);
    assert.equal(updated.content.summary.routedLinks, 1);
    assert.deepEqual(
      new Set(updated.content.entries.map(({ url }) => url)),
      new Set(["existing", "supplement", "routed", "rss", "gdelt"].map(link)),
    );
    assert.ok(updated.gotoRevision > merged.gotoRevision);
    assert.equal(await db.reportCacheUpdate.count({ where: { domain } }), 0);

    const profileOptions = {
      ...secondary.options,
      profileRevision: profile.revision + 1,
    };
    const manualKey = randomUUID();
    const manual = await request(supplement, "POST", profileOptions, manualKey);
    assert.equal(manual.status, 202);
    const manualRun = (await manual.json()) as { taskId: string };
    const repeated = await request(
      supplement,
      "POST",
      profileOptions,
      manualKey,
    );
    assert.equal(repeated.status, 202);
    assert.equal((await repeated.json()).taskId, manualRun.taskId);
    const manualTask = await db.task.findUniqueOrThrow({
      where: { id: manualRun.taskId },
    });
    assert.equal(manualTask.type, "SUPPLEMENTAL_REPORT");
    const selected = collectionRequest.parse(manualTask.requestConfig);
    assert.equal(selected.mode, "2captcha_scrape");
    assert.equal(selected.maxPages, 2);
    assert.deepEqual(
      selected.queries.map(({ text }) => text),
      ["extra selected query"],
    );
    await publish(
      manualTask.id,
      buildReport(selected, due, [{ page: 1, slug: ["manual"] }], "scrape"),
      due,
    );
    const afterManual = await db.reportVersion.findUniqueOrThrow({
      where: { id: target.id },
    });
    assert.ok(isRenderedReport(afterManual.content));
    assert.ok(
      afterManual.content.entries.some(({ url }) => url === link("manual")),
    );

    const customParameters = {
      mode: "combined",
      searchType: "web",
      maxPages: 3,
      period: "custom",
      dateRange: { from: "2027-01-01", to: "2027-01-02" },
      queries: ["custom supplement terms", "another custom check"],
      profileRevision: profile.revision + 1,
    };
    assert.equal(
      (
        await request(
          supplement,
          "POST",
          {
            ...customParameters,
            queryIndexes: [1],
          },
          randomUUID(),
        )
      ).status,
      400,
    );
    const custom = await request(
      supplement,
      "POST",
      customParameters,
      randomUUID(),
    );
    assert.equal(custom.status, 202);
    const customRun = (await custom.json()) as { taskId: string };
    const customTask = await db.task.findUniqueOrThrow({
      where: { id: customRun.taskId },
    });
    const parsed = collectionRequest.parse(customTask.requestConfig);
    assert.equal(customTask.type, "SUPPLEMENTAL_REPORT");
    assert.equal(parsed.mode, "combined");
    assert.equal(parsed.maxPages, 3);
    assert.deepEqual(parsed.dateRange, customParameters.dateRange);
    assert.deepEqual(
      parsed.queries.map(({ text }) => text),
      customParameters.queries,
    );

    assert.ok(await startTask(db, customTask.id, 1, due));
    await finishTask(
      db,
      customTask.id,
      1,
      { kind: "failure", error: "PROVIDER_UNAVAILABLE" },
      due,
    );
    const retry = await request(
      "tasks/" + customTask.id + "/retry",
      "POST",
      undefined,
      randomUUID(),
    );
    assert.equal(retry.status, 202);
    const retried = (await retry.json()) as { taskId: string };
    const retryTask = await db.task.findUniqueOrThrow({
      where: { id: retried.taskId },
    });
    assert.equal(retryTask.type, "SUPPLEMENTAL_REPORT");
    assert.deepEqual(
      collectionRequest
        .parse(retryTask.requestConfig)
        .queries.map(({ text }) => text),
      customParameters.queries,
    );
    await publish(
      retryTask.id,
      buildReport(parsed, due, [{ page: 1, slug: ["manual-custom"] }], "web"),
      due,
    );
    const completed = await db.reportVersion.findUniqueOrThrow({
      where: { id: target.id },
    });
    assert.ok(isRenderedReport(completed.content));
    assert.ok(
      completed.content.entries.some(
        ({ url }) => url === link("manual-custom"),
      ),
    );
    assert.equal(
      await db.reportVersion.count({ where: { reportId: shared.id } }),
      1,
    );

    await db.profileRevision.create({
      data: {
        profileId: profile.id,
        revision: profile.revision + 2,
        publishedAt: now,
        configJson: {
          ...config,
          queries: ["base query", "changed query", "extra selected query"],
        },
      },
    });
    await db.profile.update({
      where: { id: profile.id },
      data: { currentRevision: profile.revision + 2 },
    });
    const later = new Date(+due + 60_000);
    await db.profileSchedule.update({
      where: { id: extra.id },
      data: { nextRunAt: later },
    });
    assert.equal(await scheduleDueProfiles(db, later), 0);
    assert.equal(
      (await db.profileSchedule.findUniqueOrThrow({ where: { id: extra.id } }))
        .lastError,
      "PROFILE_QUERIES_CHANGED",
    );
  } finally {
    await db.reportCacheUpdate.deleteMany({ where: { domain } });
    await db.mediaDomain.deleteMany({ where: { domain } });
    await request("profiles/" + profile.id, "DELETE");
  }
}
