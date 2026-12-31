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
    "https://news.example.org/first",
    "https://news.example.org/second",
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
  } finally {
    await db.reportRankingUpdate.deleteMany({
      where: { profileId: profile.id },
    });
    await request(path, "DELETE");
  }
}
