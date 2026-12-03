import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { Queue, QueueEvents, Worker } from "bullmq";
import Redis from "ioredis";
import {
  collectionPlan,
  collectionRequest,
} from "../packages/core/src/collection/plan";
import { createCollectionProcessor } from "../packages/core/src/collection/run";
import { twoCaptchaProvider } from "../packages/core/src/collection/provider";
import {
  claimCollection,
  requeueInterruptedCollections,
  reserveSubmission,
  savePlan,
  type CollectionJob,
} from "../packages/core/src/collection/store";
import { collectProfile } from "../packages/core/src/tasks";

type Login = { email: string; password: string };
const secret = "test-provider-key";
const mockPage =
  '<main id="search"><div class="g"><a href="https://news.example.org/story"><h3>News headline</h3></a><p class="VwiC3b">Summary</p></div></main>';

export async function testCollector(
  t: TestContext,
  base: string,
  origin: string,
  db: PrismaClient,
  redisUrl: string,
  root: Login,
) {
  function request(
    path: string,
    method: string,
    cookie?: string,
    value?: unknown,
    key?: string,
  ) {
    return fetch(base + "/api/v1/" + path, {
      method,
      headers: {
        Origin: origin,
        ...(cookie && { Cookie: cookie }),
        ...(key && { "Idempotency-Key": key }),
        ...(value !== undefined && { "Content-Type": "application/json" }),
      },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
  }
  async function login(credentials: Login) {
    const response = await request(
      "account/login",
      "POST",
      undefined,
      credentials,
    );
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    return cookie;
  }
  const cookie = await login(root);
  const profile = await db.profile.findFirstOrThrow({
    where: { name: "Private test" },
  });
  const path = "profiles/" + profile.id;

  async function generate(
    key: string,
    mode: string,
    maxPages: number,
    searchType = "web",
  ) {
    const response = await request(
      path + "/generate",
      "POST",
      cookie,
      { mode, maxPages, searchType },
      key,
    );
    assert.equal(response.status, 202);
    const { taskId } = (await response.json()) as { taskId: string };
    return { taskId, attempt: 1 };
  }

  const settings = {
    concurrency: 2,
    maxOperations: 10,
    searchTypes: ["web", "news"],
    withAi: false,
    secret,
    pollIntervalMs: 100,
  };

  function searchPages(pages = 1) {
    return {
      status: "success",
      groups: {
        organic: {
          items: Array.from({ length: pages }, (_, index) => ({
            title: "Headline including " + secret,
            url: "https://news.example.org/story",
            page_position: { page: index + 1 },
          })),
        },
      },
    };
  }

  await t.test(
    "BullMQ collector executes the combined provider contract and serves authorized HTML",
    async () => {
      const item = await generate("collector-combined-fixture", "combined", 2);
      const observed: string[] = [];
      const payloads = new Map<string, unknown>();
      let peak = 0;
      const provider = twoCaptchaProvider(secret, async (url, options) => {
        assert.ok(
          String(url).startsWith("https://scraper.2captcha.com/tasks/"),
        );
        if (options?.method === "POST") {
          assert.match(
            String(new Headers(options.headers).get("authorization")),
            /^Bearer /,
          );
          const body = JSON.parse(String(options.body)) as {
            task_type: string;
            url: string;
          };
          assert.equal(new URL(body.url).hostname, "www.google.com");
          observed.push("POST:" + body.task_type);
          const result =
            body.task_type === "google_search"
              ? searchPages(2)
              : { status: "success", http_code: 200, body: mockPage };
          const id = "collector-fixture-" + observed.length;
          payloads.set(id, result);
          peak = Math.max(peak, payloads.size);
          return new Response(
            JSON.stringify({ status: "pending", response_id: id }),
            { status: 201 },
          );
        }
        const id = String(url).split("/").pop() ?? "";
        const stored = await db.collectionOperation.findUnique({
          where: { providerRef: id },
        });
        assert.equal(stored?.status, "PENDING");
        observed.push("GET");
        const result = payloads.get(id);
        assert.ok(result);
        payloads.delete(id);
        return Response.json(result);
      });
      const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
      const name = "fixture-collection-" + randomUUID();
      const events = new QueueEvents(name, { connection });
      const queue = new Queue<CollectionJob>(name, { connection });
      const worker = new Worker<CollectionJob>(
        name,
        async (message) => {
          assert.equal(message.name, collectProfile);
          await createCollectionProcessor(db, provider, settings)(message.data);
        },
        { connection },
      );

      try {
        await events.waitUntilReady();
        const job = await queue.add(collectProfile, item);
        await job.waitUntilFinished(events, 15_000);
      } finally {
        await worker.close();
        await events.close();
        await queue.obliterate({ force: true });
        await queue.close();
        connection.disconnect();
      }

      assert.equal(peak, 2);
      assert.equal(
        observed.filter((method) => method.startsWith("POST:")).length,
        3,
      );
      const result = await db.task.findUniqueOrThrow({
        where: { id: item.taskId },
        include: { reportVersion: true },
      });
      assert.equal(result.status, "COMPLETED");
      assert.equal(result.reportVersion?.rendererVersion, "html-v1");
      assert.ok(!JSON.stringify(result.reportVersion).includes(secret));
      assert.deepEqual(result.reportVersion?.summary, {
        requests: 3,
        pages: 4,
        expectedPages: 4,
        links: 1,
        filtered: 0,
        unresolved: 0,
        diagnostics: 0,
      });
      const reportPath =
        path + "/report/" + result.reportVersion?.version + "/html";
      assert.equal((await request(reportPath, "GET")).status, 401);
      const html = await request(reportPath, "GET", cookie);
      assert.equal(html.status, 200);
      assert.match(html.headers.get("content-type") ?? "", /^text\/html/);
      assert.match(
        html.headers.get("content-security-policy") ?? "",
        /^sandbox/,
      );
      assert.match(await html.text(), /Статистика страниц/);
      assert.match(
        (await request(reportPath + "?download=1", "GET", cookie)).headers.get(
          "content-disposition",
        ) ?? "",
        /^attachment/,
      );
    },
  );

  await t.test(
    "collector resumes accepted operations and refuses to resend interrupted submissions",
    async () => {
      async function prepareRecovery(item: CollectionJob) {
        const flow = await claimCollection(db, item);
        assert.ok(flow);
        const config = collectionRequest.parse(flow.task.requestConfig);
        await savePlan(db, flow.claim, collectionPlan(config, 10)!);
        assert.ok(await reserveSubmission(db, flow.claim, 0, 2));
        return flow;
      }

      const accepted = await generate(
        "collector-resume-known",
        "google_api",
        1,
      );
      await prepareRecovery(accepted);
      await db.collectionOperation.update({
        where: { taskId_position: { taskId: accepted.taskId, position: 0 } },
        data: {
          status: "PENDING",
          providerRef: "already-accepted-test",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await db.collectionRun.update({
        where: { taskId: accepted.taskId },
        data: { leaseUntil: new Date(0) },
      });
      await requeueInterruptedCollections(db);
      assert.ok(
        await db.taskDispatch.findUnique({
          where: { taskId: accepted.taskId },
        }),
      );
      let polls = 0;
      const processor = createCollectionProcessor(
        db,
        twoCaptchaProvider(secret, async (url, options) => {
          assert.notEqual(options?.method, "POST");
          assert.match(String(url), /already-accepted-test$/);
          polls++;
          return Response.json(searchPages());
        }),
        settings,
      );
      await processor(accepted);
      assert.equal(polls, 1);
      assert.equal(
        (await db.task.findUniqueOrThrow({ where: { id: accepted.taskId } }))
          .status,
        "COMPLETED",
      );

      const uncertain = await generate(
        "collector-resume-ambiguous",
        "google_api",
        1,
        "news",
      );
      await prepareRecovery(uncertain);
      await db.collectionRun.update({
        where: { taskId: uncertain.taskId },
        data: { leaseUntil: new Date(0) },
      });
      await processor(uncertain);
      assert.equal(polls, 1);
      assert.equal(
        (await db.task.findUniqueOrThrow({ where: { id: uncertain.taskId } }))
          .status,
        "WAITING",
      );
      await processor(uncertain);
      assert.equal(polls, 1);
      assert.equal(
        await db.taskDispatch.count({ where: { taskId: uncertain.taskId } }),
        0,
      );
    },
  );
  await t.test(
    "a Google block stops new Scrape operations and keeps the last successful report",
    async () => {
      const blocked = await generate(
        "collector-stopped-by-google",
        "2captcha_scrape",
        3,
      );
      const previous = await db.report.findUniqueOrThrow({
        where: { key: "profile:" + profile.id },
      });
      let submitted = 0;
      const provider = twoCaptchaProvider(secret, async (_url, options) => {
        if (options?.method === "POST") {
          submitted++;
          return Response.json(
            { status: "pending", response_id: "google-blocked-fixture" },
            { status: 201 },
          );
        }
        return Response.json({
          status: "success",
          http_code: 200,
          body: '<form id="captcha-form">Google</form>',
        });
      });
      const blockingProcessor = createCollectionProcessor(db, provider, {
        ...settings,
        concurrency: 1,
      });
      await blockingProcessor(blocked);
      assert.equal(submitted, 1);
      const last = await db.task.findUniqueOrThrow({
        where: { id: blocked.taskId },
      });
      assert.equal(last.status, "FAILED");
      assert.equal(last.errorCode, "GOOGLE_BLOCKED");
      assert.equal(
        await db.collectionOperation.count({
          where: { taskId: blocked.taskId, status: "SKIPPED" },
        }),
        2,
      );
      assert.equal(
        (await db.report.findUniqueOrThrow({ where: { key: previous.key } }))
          .latestSuccessfulVersionId,
        previous.latestSuccessfulVersionId,
      );
    },
  );
}
