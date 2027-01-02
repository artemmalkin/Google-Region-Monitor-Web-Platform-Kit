import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient, TaskType } from "@prisma/client";
import { collectionRequest } from "../packages/core/src/collection/plan";
import {
  compileReport,
  isRenderedReport,
  renderReport,
} from "../packages/core/src/collection/report";
import { rerankNextGlobalReport } from "../packages/core/src/collection/report-ranking";
import {
  createReportRelevanceRun,
  relevanceWorkSchedule,
} from "../apps/worker/src/report-relevance";
import { dailyLinkKey } from "../packages/core/src/daily-links";
import { finishTask, startTask } from "../packages/core/src/tasks";

export async function testSavedReportRanking(
  db: PrismaClient,
  request: (path: string, method: string, body?: unknown) => Promise<Response>,
) {
  const config = {
    name: "Saved report ordering fixture",
    region: "VN",
    queries: ["industry"],
    importantKeywords: ["zirconium", "tungsten"],
  };
  const created = await request("profiles", "POST", { config });
  assert.equal(created.status, 201);
  const profile: { id: string; revision: number } = await created.json();
  const path = "profiles/" + profile.id;
  const initialRevision = profile.revision;
  let latestRevision = initialRevision;
  const urls = [
    "https://relevance-report.example.org/first",
    "https://relevance-report.example.org/second",
  ];
  const titles = ["Zirconium bulletin", "Tungsten bulletin"];
  const prepared = {
    ...config,
    queries: [{ text: "industry", groupId: null }],
  };

  async function save(type: TaskType, kind: "success" | "partial" = "success") {
    const task = await db.task.create({
      data: {
        type,
        profileId: profile.id,
        profileRevision: initialRevision,
        dedupeKey: randomUUID(),
        priority: 10,
        requestConfig: prepared,
      },
    });
    assert.ok(await startTask(db, task.id, 1));
    const at = new Date();
    const report = compileReport(
      config.name,
      {
        ...collectionRequest.parse(prepared),
        importantKeywords: config.importantKeywords,
      },
      [
        {
          operation: {
            source: "web",
            firstPage: 1,
            lastPage: 1,
            queryIndex: 0,
            url: "https://www.google.com/search?q=industry",
            withAi: false,
          },
          result: {
            pages: [
              {
                page: 1,
                items: titles.map((title, index) => ({
                  title,
                  url: urls[index],
                  snippet: "",
                  redirect: null,
                  display: "news.example.org",
                })),
              },
            ],
            warnings: [],
          },
          errorCode: null,
        },
      ],
      at,
    );
    await finishTask(
      db,
      task.id,
      1,
      {
        kind,
        content: report.content,
        summary: report.summary,
        html: renderReport(report.content),
      },
      at,
    );
    return db.reportVersion.findUniqueOrThrow({ where: { taskId: task.id } });
  }

  const queued = () =>
    db.reportRankingUpdate.count({ where: { profileId: profile.id } });
  async function changeKeywords(importantKeywords: string[]) {
    const draft = await request(path + "/revisions", "POST", {
      baseRevision: latestRevision,
      config: { ...config, importantKeywords },
    });
    assert.equal(draft.status, 201);
    assert.equal(await queued(), 0);
    const { revision }: { revision: number } = await draft.json();
    const published = await request(
      path + `/revisions/${revision}/publish`,
      "POST",
    );
    assert.ok(published.ok);
    latestRevision = revision;
    assert.equal(await queued(), 1);
  }

  async function drain() {
    for (let count = 0; count < 60 && (await queued()); count++)
      await rerankNextGlobalReport(db, "");
    assert.equal(await queued(), 0);
  }

  async function checkDocxRelevance(reportIds: string[]) {
    const domain = "relevance-cache.example.org";
    const rssUrl = "https://" + domain + "/rss-article";
    const gdeltUrl = "https://" + domain + "/gdelt-article";
    const unmatchedUrl = "https://" + domain + "/not-collected";
    const picked = [urls[1], rssUrl, gdeltUrl, unmatchedUrl];
    const keys = picked.map(dailyLinkKey);
    const settings = { reportDays: null, visitDays: 30 };
    const policy = "admin/report-policy";
    const reportPath = "reports/" + reportIds[0];

    try {
      await db.mediaDomain.create({
        data: { domain, kind: "media", country: "VN" },
      });
      await db.rssFeed.create({ data: { domain, enabled: false } });
      await db.rssArticle.create({
        data: {
          domain,
          key: keys[1],
          url: rssUrl + "?utm_source=feed#headline",
          title: "Rare metal supply agreement",
          description: "Published from RSS",
          publishedAt: new Date(),
        },
      });
      await db.gdeltArticle.create({
        data: {
          domain,
          key: keys[2],
          url: gdeltUrl,
          title: "Overseas mining policy",
          description: "Published from GDELT",
          context: "",
          detectedAt: new Date(),
        },
      });
      await db.dailyLink.createMany({
        data: picked.map((url, index) => ({
          url,
          key: keys[index],
          preserveWithoutSources: true,
        })),
      });
      const base = await (
        await request(reportPath + "/preview?items=25", "GET")
      ).json();
      assert.equal(base.content.entries[0].url, urls[0]);
      const enabled = await request(policy, "PUT", {
        ...settings,
        relevanceEnabled: true,
      });
      assert.equal(enabled.status, 200);
      const run = createReportRelevanceRun(db);
      const constrained = relevanceWorkSchedule(2871 * 1024 ** 2, 2.25, 2);
      assert.deepEqual(constrained, { batchSize: 128, intervalMs: 16_000 });
      const now = Date.now();
      await run(
        new Date(now),
        relevanceWorkSchedule(256 * 1024 ** 2, 2.25, 2).batchSize,
      );
      assert.equal(await db.reportRelevanceScan.count(), 0);

      await run(new Date(now), 1);
      assert.equal(await db.reportRelevanceScan.count(), 4);
      assert.equal(
        await db.reportVersion.count({
          where: { id: { in: reportIds }, relevanceRankedAt: { not: null } },
        }),
        0,
      );

      for (let tick = 1; tick <= 32; tick++)
        await run(
          new Date(now + tick * constrained.intervalMs),
          constrained.batchSize,
        );
      const samples = await db.reportRelevanceExample.findMany({
        where: { key: { in: keys } },
      });
      assert.deepEqual(
        new Set(samples.map(({ url }) => url)),
        new Set(picked.slice(0, 3)),
      );
      assert.equal(samples.find(({ url }) => url === rssUrl)?.priority, 4);

      const stored = await db.reportVersion.findMany({
        where: { id: { in: reportIds } },
      });
      assert.equal(stored.length, reportIds.length);
      for (const version of stored) {
        assert.ok(isRenderedReport(version.content));
        assert.deepEqual(
          version.content.entries.map(({ url }) => url),
          urls,
        );
        assert.deepEqual(version.relevanceOrder, [2, 1]);
      }

      for (const query of [
        "",
        "?items=25",
        "?items=all&q=bulletin",
        "?items=all&batch=0:1",
        "?items=25&q=tungsten",
      ]) {
        const response = await request(reportPath + "/preview" + query, "GET");
        assert.equal(response.status, 200, await response.clone().text());
        const view = await response.json();
        assert.equal(view.content.entries[0].url, urls[1]);
      }
      for (const format of ["html", "csv", "json"]) {
        const response = await request(
          reportPath + "/content?format=" + format,
          "GET",
        );
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(
          body.indexOf(urls[1]) >= 0 &&
            body.indexOf(urls[1]) < body.indexOf(urls[0]),
        );
      }

      // A newer report revision invalidates scores while a rerank is pending.
      await db.reportVersion.update({
        where: { id: reportIds[1] },
        data: { gotoRevision: { increment: 1 } },
      });
      const changed = await (
        await request("reports/" + reportIds[1] + "/preview?items=25", "GET")
      ).json();
      assert.equal(changed.content.entries[0].url, urls[0]);

      const ranked = await (
        await request(reportPath + "/preview?items=25", "GET")
      ).json();
      assert.notEqual(ranked.cursor, base.cursor);
      await db.reportVersion.update({
        where: { id: reportIds[0] },
        data: { relevanceRankedAt: new Date(Date.now() + 1000) },
      });
      const unchanged = await (
        await request(
          reportPath +
            "/preview?items=25&known=" +
            encodeURIComponent(ranked.cursor),
          "GET",
        )
      ).json();
      assert.equal(unchanged.cursor, ranked.cursor);
      assert.equal(unchanged.content, undefined);

      await request(policy, "PUT", { ...settings, relevanceEnabled: false });
      const restored = await (
        await request(
          reportPath +
            "/preview?items=25&known=" +
            encodeURIComponent(ranked.cursor),
          "GET",
        )
      ).json();
      assert.equal(restored.cursor, base.cursor);
      assert.equal(restored.content.entries[0].url, urls[0]);
    } finally {
      await request(policy, "PUT", { ...settings, relevanceEnabled: false });
      await db.dailyLink.deleteMany({ where: { key: { in: keys } } });
      assert.equal(
        await db.reportRelevanceExample.count({ where: { key: { in: keys } } }),
        0,
      );
      await db.mediaDomain.deleteMany({ where: { domain } });
    }
  }

  try {
    const older = await save("SCHEDULED_REPORT");
    const latest = await save("PROFILE_REPORT", "partial");
    const personal = await save("USER_REPORT");
    assert.equal(await queued(), 0);
    const priorities = ["tungsten", "zirconium"];
    await changeKeywords(priorities);
    await drain();
    for (const before of [older, latest]) {
      const after = await db.reportVersion.findUniqueOrThrow({
        where: { id: before.id },
      });
      assert.ok(isRenderedReport(after.content));
      assert.deepEqual(
        after.content.entries.map(({ url }) => url),
        [urls[1], urls[0]],
      );
      assert.deepEqual(after.content.importantKeywords, priorities);
      assert.deepEqual(after.generatedAt, before.generatedAt);
      assert.equal(after.status, before.status);
      assert.deepEqual(after.summary, before.summary);
      assert.equal(after.gotoRevision, before.gotoRevision + 1);
      assert.ok(
        after.html!.indexOf(titles[1]) < after.html!.indexOf(titles[0]),
      );
    }
    assert.deepEqual(
      (await db.reportVersion.findUniqueOrThrow({ where: { id: personal.id } }))
        .content,
      personal.content,
    );

    const late = await save("SCHEDULED_REPORT");
    assert.equal(await queued(), 1);
    await drain();
    const refreshed = await db.reportVersion.findUniqueOrThrow({
      where: { id: late.id },
    });
    assert.ok(isRenderedReport(refreshed.content));
    assert.equal(refreshed.content.entries[0]?.url, urls[1]);

    await changeKeywords([]);
    await drain();
    for (const before of [older, latest, late]) {
      const after = await db.reportVersion.findUniqueOrThrow({
        where: { id: before.id },
      });
      assert.ok(isRenderedReport(after.content));
      assert.deepEqual(
        after.content.entries.map(({ url }) => url),
        urls,
      );
      assert.equal(after.content.importantKeywords, undefined);
    }
    assert.equal(await db.task.count({ where: { profileId: profile.id } }), 4);
    await checkDocxRelevance([latest.id, late.id, older.id, personal.id]);
  } finally {
    await db.reportRankingUpdate.deleteMany({
      where: { profileId: profile.id },
    });
    await request(path, "DELETE");
  }
}
