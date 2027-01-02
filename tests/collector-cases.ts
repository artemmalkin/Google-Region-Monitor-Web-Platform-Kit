import dns from "node:dns/promises";
import {
  fetchRssInBrowser,
  rssBrowserDefaults,
} from "../packages/core/src/rss/browser";
import { createRssNetwork } from "../packages/core/src/rss/proxy";
import { RssProxyFailure } from "../packages/core/src/rss/network";
import { rssTrafficBatch } from "../packages/core/src/rss/traffic";
import { refreshRss } from "../packages/core/src/rss/refresh";
import {
  claimGdeltFile,
  finishGdeltFile,
} from "../packages/core/src/rss/gdelt-queue";
import { testCrossCountryRouting } from "./report-routing-cases";
import { requiredReportExtensionVersion } from "../apps/api/src/report-extension";
import { refreshGdelt, gdeltMonitorId } from "../packages/core/src/rss/gdelt";
import { gdeltFile } from "../packages/core/src/rss/gdelt-stream";
import { collectRssReportItems } from "../packages/core/src/rss/search";
import { gzipSync } from "node:zlib";
import { randomToken, tokenHash } from "../packages/core/src/identity";
import { finishTask, startTask } from "../packages/core/src/tasks";
import assert from "node:assert/strict";
import { load } from "cheerio";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { startMediaRegionality } from "../apps/worker/src/media-regionality";
import { providerRequestGate } from "../packages/core/src/collection/provider-control";
import { fetchProviderStats } from "../packages/core/src/collection/provider-stats";
import {
  compileReport,
  isRenderedReport,
  renderReport,
} from "../packages/core/src/collection/report";
import { parseProviderResult } from "../packages/core/src/collection/results";
import { gotoKey } from "../packages/core/src/collection/links";
import {
  claimGoto,
  completeGoto,
  processGotoBackground,
} from "../packages/core/src/goto-queue";
import { gotoLock } from "../packages/core/src/goto-policy";
import { exportData } from "../packages/core/src/data-transfer";
import { pruneExpiredReports } from "../packages/core/src/report-retention";
import {
  markVisits,
  pruneVisits,
  visitKey,
  lookupVisits,
} from "../packages/core/src/report-visits";
import { reconcileTwoCaptcha } from "../packages/core/src/collection/costs";
import { twoCaptchaHistory } from "../packages/core/src/collection/provider";
import type { TestContext } from "node:test";
import type { PrismaClient, TaskType } from "@prisma/client";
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
import { deliverPending } from "../packages/core/src/task-outbox";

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

  await t.test(
    "budget uses current query counts from visible profiles",
    async () => {
      const response = await request("profiles?queryCounts=1", "GET", cookie);
      assert.equal(response.status, 200);
      const rows = (await response.json()) as {
        id: string;
        queryCount: number;
      }[];
      assert.equal(rows.find(({ id }) => id === profile.id)?.queryCount, 1);
      assert.equal(
        (await request("profiles?queryCounts=1", "GET")).status,
        401,
      );
    },
  );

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
      { mode, maxPages, searchType, forceRefresh: true },
      key,
    );
    assert.equal(response.status, 202);
    const { taskId } = (await response.json()) as { taskId: string };
    return { taskId, attempt: 1 };
  }

  const settings = {
    concurrency: 2,
    maxOperations: 10,
    searchTypes: ["web", "news", "web_news"],
    withAi: false,
    secret,
    pollIntervalMs: 100,
  };

  function searchPages(pages = 1, group: "organic" | "news" = "organic") {
    return {
      status: "success",
      groups: {
        [group]: {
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
    "a paired extension processes private GOTO and shows online without a website session",
    async () => {
      const item = await generate("browser-goto", "google_api", 1, "news");
      const helper = await db.user.create({
        data: {
          email: "goto-helper@example.test",
          displayName: "Goto Helper",
          status: "ACTIVE",
          overrides: {
            create: {
              permissionKey: "companion.connect",
              scope: "global",
              effect: "ALLOW",
            },
          },
        },
      });
      const token = randomToken();
      const helperSession = await db.userSession.create({
        data: {
          userId: helper.id,
          tokenHash: tokenHash(token),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const helperCookie =
        (origin.startsWith("https:") ? "__Host-grm_session=" : "grm_session=") +
        token;
      const extensionToken = "grm_" + randomToken();
      const extensionKey = await db.apiToken.create({
        data: {
          userId: helper.id,
          name: "Browser companion",
          scopes: ["companion.connect"],
          tokenHash: tokenHash(extensionToken),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      function extensionPost(
        action: string,
        value: unknown,
        from = "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        auth = extensionToken,
      ) {
        return fetch(base + "/api/v1/companion/v1/extension/" + action, {
          method: "POST",
          headers: {
            Origin: from,
            Authorization: "Bearer " + auth,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(value),
        });
      }
      const claimFromExtension = async () => {
        const response = await extensionPost("pulse", { claim: true });
        assert.equal(response.status, 200);
        const data = (await response.json()) as {
          capabilities: { goto: boolean; history: boolean };
          job: { leaseId: string; url: string } | null;
        };
        assert.deepEqual(data.capabilities, { goto: true, history: false });
        return data.job;
      };
      const completeFromExtension = async (leaseId: string, target: string) => {
        assert.equal(
          (await extensionPost("complete", { leaseId, target })).status,
          204,
        );
      };
      async function presence() {
        const response = await request("admin/presence", "GET", cookie);
        assert.equal(response.status, 200);
        const data = (await response.json()) as {
          accounts: {
            id: string;
            status: string;
            companionOnline: boolean;
            lastCompanionSeenAt: string | null;
          }[];
          companionOnlineCount: number;
        };
        return {
          account: data.accounts.find(({ id }) => id === helper.id)!,
          count: data.companionOnlineCount,
        };
      }
      const wrappers = ["opaque_one", "opaque_two"].map(
        (id) => "https://www.google.com/goto?url=" + id,
      );
      const provider = {
        submit: async () => ({
          kind: "accepted" as const,
          reference: "provider-live-goto",
          result: {
            status: "success",
            groups: {
              news: {
                items: wrappers.map((url, index) => ({
                  title: "Test link " + index,
                  url,
                })),
              },
            },
          },
        }),
        poll: async () => assert.fail("Immediate result should not poll"),
      };
      await createCollectionProcessor(db, provider, settings)(item);
      const version = await db.reportVersion.findUniqueOrThrow({
        where: { taskId: item.taskId },
      });
      const previewPath = "reports/" + version.id + "/preview";
      async function readPreview(known = "") {
        const response = await request(
          previewPath + "?" + new URLSearchParams({ watch: "1", known }),
          "GET",
          cookie,
        );
        assert.equal(response.status, 200);
        return (await response.json()) as {
          cursor: string;
          live: boolean;
          content?: {
            entries: {
              title: string;
              url: string | null;
              redirectUrl?: string;
            }[];
          };
        };
      }
      const claim = async (session: string) => {
        const response = await request(
          "companion/v1/goto/claim",
          "POST",
          session,
        );
        assert.equal(response.status, 200);
        return (await response.json()).job as {
          leaseId: string;
          url: string;
        } | null;
      };
      const complete = async (
        session: string,
        leaseId: string,
        target: string,
      ) =>
        assert.equal(
          (
            await request("companion/v1/goto/complete", "POST", session, {
              leaseId,
              target,
            })
          ).status,
          204,
        );

      assert.equal(
        (await request(previewPath + "?watch=1", "GET", helperCookie)).status,
        404,
      );
      assert.equal(
        (await request("companion/v1/goto/claim", "POST")).status,
        401,
      );
      await db.userSession.update({
        where: { id: helperSession.id },
        data: { revokedAt: new Date() },
      });
      assert.equal(
        (await request("account/me", "GET", helperCookie)).status,
        401,
      );
      assert.equal(
        (
          await extensionPost(
            "pulse",
            { claim: false },
            "https://other.example.test",
          )
        ).status,
        403,
      );
      assert.equal(
        (await extensionPost("pulse", { claim: false }, undefined, "invalid"))
          .status,
        401,
      );
      assert.equal((await presence()).account.companionOnline, false);
      assert.equal(await claimFromExtension(), null);
      const connected = await presence();
      assert.equal(connected.account.status, "offline");
      assert.equal(connected.account.companionOnline, true);
      assert.ok(connected.account.lastCompanionSeenAt);
      assert.equal(connected.count, 1);
      let view = await readPreview();
      assert.equal(view.live, false);
      assert.deepEqual(
        view.content?.entries.map((entry) => entry.redirectUrl),
        wrappers,
      );
      const pendingHtml = await request(
        "reports/" + version.id + "/content?format=html",
        "GET",
        cookie,
      );
      assert.equal(pendingHtml.status, 200);
      const pendingDocument = load(await pendingHtml.text());
      const pendingArticles = pendingDocument(
        '[data-grm-articles="1"] article[data-grm-article][data-grm-link-state="goto"]',
      );
      assert.deepEqual(
        pendingArticles
          .find('a[data-grm-field="url"]')
          .map((_, link) => pendingDocument(link).attr("href"))
          .get(),
        wrappers,
      );
      assert.equal(pendingArticles.filter("[data-grm-domain]").length, 0);

      const helperJob = await claimFromExtension();
      const ownerJob = await claim(cookie);
      assert.ok(helperJob && ownerJob);
      assert.deepEqual(Object.keys(helperJob).sort(), ["leaseId", "url"]);
      assert.deepEqual(
        new Set([helperJob.url, ownerJob.url]),
        new Set(wrappers),
      );
      assert.equal(await claimFromExtension(), null);
      await complete(
        cookie,
        helperJob.leaseId,
        "https://bad.example.org/mismatched-worker",
      );
      const firstTarget = "https://news.example.org/archive#/original-one";
      await completeFromExtension(helperJob.leaseId, firstTarget);
      const firstCursor = view.cursor;
      view = await readPreview(firstCursor);
      assert.notEqual(view.cursor, firstCursor);
      assert.ok(
        view.content?.entries.some((entry) => entry.url === firstTarget),
      );
      assert.ok(
        view.content?.entries.some(
          (entry) => entry.redirectUrl === ownerJob.url,
        ),
      );
      const unchanged = await readPreview(view.cursor);
      assert.equal(unchanged.cursor, view.cursor);
      assert.equal(unchanged.content, undefined);

      await db.gotoResolution.updateMany({
        where: { leaseId: ownerJob.leaseId },
        data: { leaseUntil: new Date(0) },
      });
      await db.reportVersion.update({
        where: { id: version.id },
        data: { gotoWatchedUntil: new Date(0) },
      });
      assert.equal(await claimFromExtension(), null);
      await readPreview();
      await delay(3000);
      const reassigned = await claimFromExtension();
      assert.equal(reassigned?.url, ownerJob.url);
      assert.notEqual(reassigned?.leaseId, ownerJob.leaseId);
      const secondTarget = "https://news.example.org/archive#/original-two";
      await completeFromExtension(reassigned!.leaseId, secondTarget);
      view = await readPreview(view.cursor);
      assert.deepEqual(
        new Set(view.content?.entries.map((entry) => entry.url)),
        new Set([firstTarget, secondTarget]),
      );
      const html = await request(
        "reports/" + version.id + "/content?format=html",
        "GET",
        cookie,
      );
      assert.equal(html.status, 200);
      const document = load(await html.text());
      assert.deepEqual(
        document(
          'article[data-grm-article][data-grm-link-state="direct"] a[data-grm-field="url"]',
        )
          .map((_, link) => ({
            title: document(link).text(),
            url: document(link).attr("href"),
          }))
          .get(),
        view.content?.entries.map(({ title, url }) => ({ title, url })),
      );
      assert.equal("debugLinks" in view.content!, false);
      const jsonPath = "reports/" + version.id + "/content?format=json";
      const downloaded = await request(jsonPath, "GET", cookie);
      assert.equal(downloaded.status, 200);
      const full = await downloaded.json();
      assert.deepEqual(
        new Set(
          full.content.debugLinks.map(
            ({ redirectUrl }: { redirectUrl: string }) => redirectUrl,
          ),
        ),
        new Set(wrappers),
      );

      const saved = await db.reportVersion.findUniqueOrThrow({
        where: { id: version.id },
      });
      assert.ok(isRenderedReport(saved.content));
      const legacy = {
        ...saved.content,
        entries: [...saved.content.entries, saved.content.entries[0]],
      };
      delete legacy.debugLinks;
      await db.reportVersion.update({
        where: { id: version.id },
        data: { rendererVersion: "html-v1", content: legacy },
      });
      const recovered = await request(jsonPath, "GET", cookie);
      assert.equal(recovered.status, 200);
      const legacyExport = await recovered.json();
      assert.equal(legacyExport.content.entries.length, 2);
      const recoveredUrls = legacyExport.content.debugLinks.map(
        ({ url }: { url: string }) => url,
      );
      assert.deepEqual(
        new Set(recoveredUrls),
        new Set([firstTarget, secondTarget]),
      );

      const batchLinks = Array.from({ length: 10 }, (_, index) => {
        const url = "https://www.google.com/goto?url=browser_batch_" + index;
        return { id: gotoKey(url), url };
      });
      const clientA = randomUUID();
      const clientB = randomUUID();
      const previousPolicy = await (
        await request("admin/goto-policy", "GET", cookie)
      ).json();
      const flow = {
        batchSize: 4,
        parallelism: 3,
        accountLimit: 8,
        batchIntervalMs: 3500,
      };
      async function exchange(
        clientId: string,
        claim = true,
        results: { leaseId: string; target: string }[] = [],
      ) {
        const reply = await extensionPost("pulse", {
          claim,
          batch: { clientId, results },
        });
        assert.equal(reply.status, 200);
        return (await reply.json()) as {
          jobs: { leaseId: string; url: string }[];
          flow: { parallelism: number; batchIntervalMs: number };
        };
      }
      try {
        assert.equal(
          (
            await request("admin/goto-policy", "PUT", cookie, {
              ...previousPolicy,
              flow,
            })
          ).status,
          200,
        );
        await db.gotoResolution.createMany({ data: batchLinks });
        await db.reportGoto.createMany({
          data: batchLinks.map(({ id }) => ({
            reportId: version.id,
            gotoId: id,
          })),
        });
        await db.reportVersion.update({
          where: { id: version.id },
          data: { gotoWatchedUntil: new Date(Date.now() + 60_000) },
        });
        const [first, second] = await Promise.all([
          exchange(clientA),
          exchange(clientB),
        ]);
        assert.equal(first.jobs.length, 4);
        assert.equal(second.jobs.length, 4);
        assert.equal(first.flow.parallelism, 3);
        assert.equal(first.flow.batchIntervalMs, 3500);
        assert.equal(
          new Set([...first.jobs, ...second.jobs].map(({ url }) => url)).size,
          8,
        );
        assert.deepEqual((await exchange(randomUUID())).jobs, []);

        const abandoned = first.jobs[0];
        await exchange(clientB, false, [
          {
            leaseId: abandoned.leaseId,
            target: "https://example.org/wrong-browser",
          },
        ]);
        const handedOut = await db.gotoResolution.findUniqueOrThrow({
          where: { leaseId: abandoned.leaseId },
        });
        assert.equal(handedOut.target, null);
        await db.gotoResolution.update({
          where: { id: handedOut.id },
          data: { leaseUntil: new Date(0) },
        });
        const results = second.jobs.map(({ leaseId }, index) => ({
          leaseId,
          target: `https://example.org/browser-batch/${index}`,
        }));
        const continued = await exchange(clientB, true, results);
        assert.equal(continued.jobs.length, 3);
        assert.notEqual(
          continued.jobs.find(({ url }) => url === abandoned.url)?.leaseId,
          abandoned.leaseId,
        );
        assert.ok(continued.jobs.some(({ url }) => url === abandoned.url));
        assert.deepEqual(
          new Set(
            (await exchange(clientB, true, results)).jobs.map(
              ({ leaseId }) => leaseId,
            ),
          ),
          new Set(continued.jobs.map(({ leaseId }) => leaseId)),
        );
        assert.equal(
          await db.gotoResolution.count({
            where: {
              id: { in: batchLinks.map(({ id }) => id) },
              target: { not: null },
            },
          }),
          4,
        );
      } finally {
        await db.gotoResolution.deleteMany({
          where: { id: { in: batchLinks.map(({ id }) => id) } },
        });
        assert.equal(
          (await request("admin/goto-policy", "PUT", cookie, previousPolicy))
            .status,
          200,
        );
      }

      await db.apiToken.update({
        where: { id: extensionKey.id },
        data: { lastCompanionSeenAt: new Date(Date.now() - 91_000) },
      });
      assert.equal((await presence()).account.companionOnline, false);
      assert.equal(await claimFromExtension(), null);
      await db.apiToken.update({
        where: { id: extensionKey.id },
        data: { revokedAt: new Date() },
      });
      assert.equal((await presence()).account.companionOnline, false);
      assert.equal((await extensionPost("pulse", { claim: true })).status, 401);

      const direct = await request(
        "tasks/" + item.taskId + "/report-preview",
        "GET",
        cookie,
      );
      assert.equal(direct.status, 200);
      const stats = await fetchProviderStats(
        db,
        secret,
        async (run) => run(),
        async (target, options) => {
          const url = new URL(String(target));
          if (url.pathname === "/getBalance") {
            assert.equal(url.origin, "https://api.2captcha.com");
            assert.deepEqual(JSON.parse(String(options?.body)), {
              clientKey: secret,
            });
            return Response.json({ errorId: 0, balance: 3 });
          }
          assert.equal(url.pathname, "/task_history");
          return Response.json(
            url.searchParams.get("task_type") === "google_search"
              ? [
                  {
                    status: "done",
                    response_id: "provider-live-goto",
                    price: 0.1,
                    params: {
                      url: "https://www.google.com/search?q=fixture&udm=12",
                      page_num: 1,
                    },
                  },
                ]
              : [],
          );
        },
      );
      assert.equal(stats.balance, 3);
      assert.equal(stats.types[0].estimatedRemaining, 30);
      assert.equal(stats.lastReport?.amount, 0.1);
      assert.deepEqual(stats.budgetRates, [
        { source: "news", pages: 1, withAi: false, count: 1, average: 0.1 },
      ]);
    },
  );

  await t.test(
    "GOTO policy queues unopened reports, prioritizes viewers, and pauses assignment",
    async () => {
      const policyPath = "admin/goto-policy";
      const originalResponse = await request(policyPath, "GET", cookie);
      assert.equal(originalResponse.status, 200);
      const original = await originalResponse.json();
      assert.deepEqual(original, {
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
      });
      const viewer = await login({
        email: "viewer@example.test",
        password: "example-viewer-password",
      });
      assert.equal((await request(policyPath, "GET", viewer)).status, 403);
      assert.equal(
        (await request(policyPath, "PUT", viewer, original)).status,
        403,
      );
      const actor = await db.user.findUniqueOrThrow({
        where: { email: root.email },
      });

      async function publish(key: string) {
        const job = await generate(key, "google_api", 1, "news");
        const task = await db.task.findUniqueOrThrow({
          where: { id: job.taskId },
        });
        const config = collectionRequest.parse(task.requestConfig);
        const [operation] = collectionPlan(config, 10)!;
        const wrapper = "https://www.google.com/goto?url=" + key;
        const result = parseProviderResult(operation, {
          status: "success",
          groups: { news: { items: [{ title: key, url: wrapper }] } },
        });
        const { summary, content } = compileReport(
          profile.name,
          config,
          [{ operation, result, errorCode: null }],
          new Date(),
        );
        assert.ok(await startTask(db, job.taskId, job.attempt));
        await finishTask(db, job.taskId, job.attempt, {
          kind: "success",
          content,
          summary,
          html: renderReport(content),
        });
        const report = await db.reportVersion.findUniqueOrThrow({
          where: { taskId: job.taskId },
        });
        return { report, wrapper };
      }

      const older = await publish("goto-policy-old");
      await db.reportVersion.update({
        where: { id: older.report.id },
        data: { generatedAt: new Date(Date.now() - 3 * 86_400_000) },
      });
      const closed = await publish("goto-policy-closed");
      const opened = await publish("goto-policy-opened");
      const continuous = {
        mode: "CONTINUOUS",
        watchSeconds: 45,
        preferWatched: true,
        backgroundDays: 2,
        flow: {
          batchSize: 6,
          parallelism: 3,
          accountLimit: 10,
          batchIntervalMs: 3500,
        },
      };
      try {
        await processGotoBackground(db);
        assert.equal(
          await db.reportGoto.count({ where: { reportId: closed.report.id } }),
          0,
        );
        assert.equal(await claimGoto(db, actor.id), null);
        assert.equal(
          (
            await request(policyPath, "PUT", cookie, {
              ...continuous,
              watchSeconds: 0,
            })
          ).status,
          400,
        );
        const updated = await request(policyPath, "PUT", cookie, continuous);
        assert.equal(updated.status, 200);
        assert.deepEqual(await updated.json(), continuous);
        const { flow, ...legacySettings } = continuous;
        const legacyUpdate = await request(
          policyPath,
          "PUT",
          cookie,
          legacySettings,
        );
        assert.equal(legacyUpdate.status, 200);
        assert.deepEqual((await legacyUpdate.json()).flow, flow);
        assert.equal(
          (
            await request(policyPath, "PUT", cookie, {
              ...continuous,
              flow: { ...flow, batchSize: 2 },
            })
          ).status,
          400,
        );
        assert.deepEqual(
          (await exportData(db, ["settings"])).settings?.goto,
          continuous,
        );

        await processGotoBackground(db);
        assert.equal(
          await db.reportGoto.count({ where: { reportId: closed.report.id } }),
          1,
        );
        assert.equal(
          await db.reportGoto.count({ where: { reportId: older.report.id } }),
          0,
        );
        const preview = await request(
          "reports/" + opened.report.id + "/preview?watch=1",
          "GET",
          cookie,
        );
        assert.equal(preview.status, 200);
        const watched = await db.reportVersion.update({
          where: { id: opened.report.id },
          data: { gotoLastServedAt: new Date() },
        });
        assert.ok(
          watched.gotoWatchedUntil &&
            watched.gotoWatchedUntil.getTime() > Date.now(),
        );
        assert.ok(watched.gotoWatchedUntil.getTime() <= Date.now() + 45_000);

        const first = await claimGoto(db, actor.id);
        assert.equal(first?.url, opened.wrapper);
        assert.equal(
          (
            await request(policyPath, "PUT", cookie, {
              ...continuous,
              mode: "PAUSED",
            })
          ).status,
          200,
        );
        assert.ok(
          await completeGoto(
            db,
            actor.id,
            first!.leaseId,
            "https://example.org/opened",
          ),
        );
        assert.equal(await claimGoto(db, actor.id), null);

        assert.equal(
          (await request(policyPath, "PUT", cookie, continuous)).status,
          200,
        );
        const next = await claimGoto(db, actor.id);
        assert.equal(next?.url, closed.wrapper);
        const destination = "https://example.com/closed";
        assert.ok(await completeGoto(db, actor.id, next!.leaseId, destination));
        await processGotoBackground(db);
        const result = await db.reportVersion.findUniqueOrThrow({
          where: { id: closed.report.id },
        });
        assert.equal(result.gotoWatchedUntil, null);
        assert.match(result.html ?? "", /https:\/\/example\.com\/closed/);
        assert.equal(
          await db.reportGoto.count({ where: { reportId: result.id } }),
          0,
        );

        assert.equal(
          (
            await request(policyPath, "PUT", cookie, {
              ...continuous,
              backgroundDays: null,
            })
          ).status,
          200,
        );
        await processGotoBackground(db);
        const last = await claimGoto(db, actor.id);
        assert.equal(last?.url, older.wrapper);
        assert.ok(
          await completeGoto(
            db,
            actor.id,
            last!.leaseId,
            "https://example.org/older",
          ),
        );
        await processGotoBackground(db);
      } finally {
        assert.equal(
          (await request(policyPath, "PUT", cookie, original)).status,
          200,
        );
      }
    },
  );

  await t.test(
    "opening 25 articles does not wait for GOTO locks and watched reports still update",
    async () => {
      const job = await generate("deferred-preview", "google_api", 1, "news");
      const task = await db.task.findUniqueOrThrow({
        where: { id: job.taskId },
      });
      const config = collectionRequest.parse(task.requestConfig);
      const [operation] = collectionPlan(config, 10)!;
      const wrapper =
        "https://www.google.com/goto?url=fixture_deferred_preview";
      const result = parseProviderResult(operation, {
        status: "success",
        groups: {
          news: { items: [{ title: "Deferred preview", url: wrapper }] },
        },
      });
      const { content, summary } = compileReport(
        profile.name,
        config,
        [{ operation, result, errorCode: null }],
        new Date(),
      );
      assert.ok(await startTask(db, job.taskId, job.attempt));
      await finishTask(db, job.taskId, job.attempt, {
        kind: "success",
        content,
        summary,
        html: renderReport(content),
      });
      const report = await db.reportVersion.findUniqueOrThrow({
        where: { taskId: job.taskId },
      });
      const preview =
        "reports/" + report.id + "/preview?items=25&page=1&watch=background";

      let confirmLocked!: () => void;
      let releaseLock!: () => void;
      const locked = new Promise<void>((resolve) => {
        confirmLocked = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const blocker = db.$transaction(
        async (tx) => {
          await gotoLock(tx);
          await tx.$queryRaw`SELECT id FROM "ReportVersion" WHERE id = ${report.id}::uuid FOR UPDATE`;
          confirmLocked();
          await released;
        },
        { timeout: 15_000 },
      );
      try {
        await Promise.race([locked, blocker]);
        const response = await Promise.race([
          request(preview, "GET", cookie),
          delay(8_000, undefined, { ref: false }).then(() => {
            throw new Error("Report preview waited for a GOTO lock.");
          }),
        ]);
        assert.equal(response.status, 200);
        assert.equal(
          (await response.json()).content.entries[0].redirectUrl,
          wrapper,
        );
      } finally {
        releaseLock();
        await blocker;
      }

      assert.equal((await request(preview, "GET", cookie)).status, 200);
      const watching = await db.reportVersion.findUniqueOrThrow({
        where: { id: report.id },
      });
      assert.equal(watching.gotoIndexed, false);
      assert.ok(
        watching.gotoWatchedUntil &&
          watching.gotoWatchedUntil.getTime() > Date.now(),
      );
      await processGotoBackground(db);
      const pending = await db.reportGoto.findFirstOrThrow({
        where: { reportId: report.id },
      });
      const target = "https://news.example.org/deferred-preview";
      await db.gotoResolution.update({
        where: { id: pending.gotoId },
        data: { target },
      });
      const before = await (await request(preview, "GET", cookie)).json();
      assert.equal(before.content.entries[0].redirectUrl, wrapper);
      await processGotoBackground(db);
      const after = await (await request(preview, "GET", cookie)).json();
      assert.notEqual(after.cursor, before.cursor);
      assert.equal(after.content.entries[0].url, target);
    },
  );

  await t.test(
    "publishing changed domain filters invalidates launch defaults from older profile revisions",
    async () => {
      const initial = {
        name: "Profile domain revision",
        queries: ["regional news"],
        allowedDomains: [".com"],
        excludedDomains: ["old.example.com"],
      };
      const made = await request("profiles", "POST", cookie, {
        config: initial,
      });
      assert.equal(made.status, 201);
      const original = await made.json();
      const url = "profiles/" + original.id;
      assert.equal(
        (await request(url, "PATCH", cookie, { visibility: "SHARED" })).status,
        200,
      );
      const originalJob = await request(
        url + "/generate",
        "POST",
        cookie,
        { mode: "google_api", forceRefresh: true },
        "domain-version-old",
      );
      assert.equal(originalJob.status, 202);
      const originalId = (await originalJob.json()).taskId;
      assert.ok(await startTask(db, originalId, 1));
      await finishTask(db, originalId, 1, { kind: "success", content: {} });
      async function launch() {
        const response = await request(url + "/report?offset=0", "GET", cookie);
        assert.equal(response.status, 200);
        return (await response.json()).latest.launch;
      }
      assert.deepEqual((await launch()).options.allowedDomains, [".com"]);

      const changed = {
        ...initial,
        allowedDomains: [".cn"],
        excludedDomains: [],
      };
      const draft = await request(url + "/revisions", "POST", cookie, {
        baseRevision: original.revision,
        config: changed,
      });
      assert.equal(draft.status, 201);
      const revision = (await draft.json()).revision;
      const published = await request(
        url + "/revisions/" + revision + "/publish",
        "POST",
        cookie,
      );
      assert.equal(published.status, 201);
      const stored = await request(url, "GET", cookie);
      assert.equal(stored.status, 200);
      const profile = await stored.json();
      assert.equal(profile.revision, revision);
      assert.deepEqual(profile.config.allowedDomains, [".cn"]);
      assert.deepEqual(profile.config.excludedDomains, []);
      const stale = await launch();
      assert.equal(stale.profileRevision, original.revision);
      assert.equal(stale.options.allowedDomains, undefined);
      assert.equal(stale.options.excludedDomains, undefined);

      const submitted = await request(
        url + "/generate",
        "POST",
        cookie,
        { mode: "google_api", forceRefresh: true, profileRevision: revision },
        "domain-version-new",
      );
      assert.equal(submitted.status, 202);
      const id = (await submitted.json()).taskId;
      const job = await db.task.findUniqueOrThrow({ where: { id } });
      const config = collectionRequest.parse(job.requestConfig);
      assert.equal(job.profileRevision, revision);
      assert.deepEqual(config.allowedDomains, [".cn"]);
      assert.deepEqual(config.excludedDomains, []);
      assert.ok(await startTask(db, id, 1));
      await finishTask(db, id, 1, { kind: "cancelled" });
    },
  );

  await t.test(
    "administrator controls global provider request concurrency and interval",
    async () => {
      const configPath = "admin/provider/settings";
      const original = await request(configPath, "GET", cookie).then(
        (response) => response.json(),
      );
      const changed = await request(configPath, "PUT", cookie, {
        concurrentRequests: 1,
        intervalMs: 120,
      });
      assert.equal(changed.status, 200);
      assert.equal(
        (
          await request(configPath, "PUT", cookie, {
            concurrentRequests: 0,
            intervalMs: 10,
          })
        ).status,
        400,
      );
      const connection = new Redis(redisUrl);
      const gate = providerRequestGate(db, connection, original);
      const times: number[] = [];
      let active = 0;
      try {
        await Promise.all(
          Array.from({ length: 3 }, () =>
            gate(async () => {
              assert.equal(++active, 1);
              times.push(Date.now());
              await delay(40);
              active--;
            }),
          ),
        );
        assert.ok(times[1] - times[0] >= 100);
        assert.ok(times[2] - times[1] >= 100);
        const load = await request("admin/system/load", "GET", cookie);
        assert.equal(load.status, 200);
        const points = await load.json();
        assert.equal(points.length, 97);
        assert.equal(typeof points[0].running, "number");
      } finally {
        connection.disconnect();
        assert.equal(
          (await request(configPath, "PUT", cookie, original)).status,
          200,
        );
      }
    },
  );

  await t.test(
    "RSS respects country controls, discovers a public feed and merges its matching articles into reports",
    async () => {
      const feedDomain = "rss-case.example.org";
      const address = "https://rss-case.example.org/feed.xml";
      const articleUrl = "https://rss-case.example.org/saved";
      const undatedUrl = "https://rss-case.example.org/undated";
      const route = "admin/rss";
      await db.mediaDomain.create({
        data: { domain: feedDomain, country: "BO", kind: "media" },
      });
      const state = await (await request(route, "GET", cookie)).json();
      assert.equal(state.settings.intervalMins, 60);
      assert.equal(state.settings.retentionDays, 3);
      assert.equal(
        state.countries.find((row: { country: string }) => row.country === "BO")
          ?.enabled,
        true,
      );
      assert.equal((await request(route, "GET")).status, 401);
      assert.equal(
        (
          await request(route + "/countries/BO", "PUT", cookie, {
            enabled: false,
          })
        ).status,
        200,
      );
      let lookedUp = false;
      let observedPhase: string | null | undefined;
      const recent = new Date(Date.now() - 10 * 60_000).toISOString();
      const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
      let undatedDate = "";
      let notModified = false;
      const fetchFixture = async (url: string) => {
        if (url.startsWith("https://" + feedDomain)) {
          lookedUp = true;
          observedPhase ??= (
            await db.rssFeed.findUnique({ where: { domain: feedDomain } })
          )?.phase;
        }
        const body =
          url === address
            ? `<rss><channel><item><title>Rosatom · artículo</title><link>${articleUrl}</link><description>Anotación RSS</description><pubDate>${recent}</pubDate></item><item><title>Rosatom · sin fecha</title><link>${undatedUrl}</link><pubDate>${undatedDate}</pubDate></item><item><title>Rosatom · anterior</title><link>https://${feedDomain}/old</link><pubDate>${old}</pubDate></item><item><title>Otro artículo</title><link>https://${feedDomain}/other</link><pubDate>${recent}</pubDate></item></channel></rss>`
            : `<!doctype html><link rel="alternate" type="application/rss+xml" href="${address}">`;
        return {
          url,
          body,
          status: notModified ? 304 : 200,
          links: "",
          etag: null,
          lastModified: null,
          retryAt: null,
        };
      };
      await refreshRss(db, new AbortController().signal, fetchFixture);
      assert.equal(lookedUp, false);
      assert.equal(
        (
          await request(route + "/countries/BO", "PUT", cookie, {
            enabled: null,
          })
        ).status,
        200,
      );
      const scan = () =>
        refreshRss(db, new AbortController().signal, fetchFixture);
      await scan();
      const storedFeed = await db.rssFeed.findUniqueOrThrow({
        where: { domain: feedDomain },
      });
      assert.equal(storedFeed.url, address);
      assert.equal(observedPhase, "discovering");
      assert.equal(storedFeed.phase, null);
      assert.equal(storedFeed.lastHttpStatus, 200);
      assert.equal(storedFeed.lastItemCount, 4);
      assert.equal(typeof storedFeed.lastDurationMs, "number");
      const feedPath = route + "/feeds/" + feedDomain;
      const readFeed = () =>
        db.rssFeed.findUniqueOrThrow({ where: { domain: feedDomain } });
      const setFeedInterval = (intervalMins: number | null) =>
        request(feedPath, "PUT", cookie, {
          enabled: true,
          url: "",
          intervalMins,
        });
      const intervalAfterCheck = (feed: typeof storedFeed) =>
        (+feed.nextAt - +feed.checkedAt!) / 60_000;
      assert.equal(intervalAfterCheck(storedFeed), 60);
      assert.equal((await setFeedInterval(4)).status, 400);
      assert.equal((await setFeedInterval(12)).status, 200);
      const custom = await readFeed();
      assert.equal(custom.url, address);
      assert.equal(custom.manual, false);
      assert.equal(custom.intervalMins, 12);
      assert.equal(intervalAfterCheck(custom), 12);

      const { enabled, timezone, retentionDays } = state.settings;
      const setDefault = (intervalMins: number) =>
        request(route, "PUT", cookie, {
          enabled,
          timezone,
          retentionDays,
          intervalMins,
        });
      assert.equal((await setDefault(90)).status, 200);
      assert.deepEqual((await readFeed()).nextAt, custom.nextAt);

      const forceDue = () =>
        db.rssFeed.update({
          where: { domain: feedDomain },
          data: { nextAt: new Date(0) },
        });
      await forceDue();
      await refreshRss(db, new AbortController().signal, async (url) => {
        if (url === address) {
          const running = await readFeed();
          assert.ok(running.lease);
          assert.equal((await setFeedInterval(20)).status, 200);
          assert.equal((await readFeed()).lease, running.lease);
        }
        return fetchFixture(url);
      });
      assert.equal(intervalAfterCheck(await readFeed()), 20);

      await forceDue();
      const retryAt = new Date(Date.now() + 8 * 3_600_000);
      await refreshRss(db, new AbortController().signal, async (url) => ({
        ...(await fetchFixture(url)),
        status: 429,
        retryAt,
      }));
      const retry = await readFeed();
      assert.equal(retry.lastError, "HTTP_429");
      assert.deepEqual(retry.nextAt, retryAt);
      assert.equal((await setFeedInterval(null)).status, 200);
      assert.deepEqual((await readFeed()).nextAt, retryAt);
      assert.equal((await readFeed()).intervalMins, null);
      await forceDue();
      await scan();
      assert.equal(intervalAfterCheck(await readFeed()), 90);
      assert.equal((await setDefault(60)).status, 200);
      assert.equal(intervalAfterCheck(await readFeed()), 60);

      const diagnostics = await request(route + "/status", "GET", cookie);
      assert.equal(diagnostics.status, 200);
      assert.ok((await diagnostics.json()).stages.scheduled >= 1);
      const cached = await request(
        route + "/feeds/" + feedDomain + "/articles",
        "GET",
        cookie,
      );
      assert.equal(cached.status, 200);
      assert.ok(
        (await cached.json()).some(
          ({ url }: { url: string }) => url === undatedUrl,
        ),
      );
      assert.equal(
        await db.rssArticle.count({ where: { domain: feedDomain } }),
        3,
      );
      const undated = await db.rssArticle.findFirstOrThrow({
        where: { domain: feedDomain, url: undatedUrl },
      });
      assert.deepEqual(undated.publishedAt, storedFeed.successAt);
      assert.equal(
        (
          await request(route + "/feeds/" + feedDomain, "PUT", cookie, {
            enabled: true,
            url: address,
          })
        ).status,
        200,
      );
      assert.equal(
        (await db.rssFeed.findUniqueOrThrow({ where: { domain: feedDomain } }))
          .manual,
        true,
      );
      await scan();
      const undatedId = { domain: feedDomain, key: undated.key };
      assert.deepEqual(
        (
          await db.rssArticle.findUniqueOrThrow({
            where: { domain_key: undatedId },
          })
        ).publishedAt,
        undated.publishedAt,
      );

      const submitted = await request(
        path + "/search",
        "POST",
        cookie,
        {
          query: 'Росатом OR "energía nuclear"',
          overrides: { region: "BO" },
        },
        "rss-report-fixture",
      );
      assert.equal(submitted.status, 202);
      const { taskId } = (await submitted.json()) as { taskId: string };
      await createCollectionProcessor(
        db,
        {
          submit: async () => ({
            kind: "accepted",
            reference: "rss-provider-fixture",
            result: searchPages(1),
          }),
          poll: async () => {
            throw new Error("unexpected poll");
          },
        },
        settings,
      )({ taskId, attempt: 1 });
      const report = await db.reportVersion.findUniqueOrThrow({
        where: { taskId },
      });
      const saved = report.content as {
        entries: {
          url: string;
          snippet: string;
          sources: { source: string }[];
        }[];
      };
      assert.equal(saved.entries.length, 3);
      assert.deepEqual(
        saved.entries.find(({ url }) => url === articleUrl)?.sources,
        [{ source: "rss", page: 0, queryIndex: 0 }],
      );
      assert.equal(
        saved.entries.find(({ url }) => url === articleUrl)?.snippet,
        "Anotación RSS",
      );
      assert.deepEqual(
        saved.entries.find(({ url }) => url === undatedUrl)?.sources,
        [{ source: "rss", page: 0, queryIndex: 0 }],
      );
      assert.match(report.html ?? "", /Из RSS 2/);

      const profileConfig = {
        name: "RSS query fallback",
        region: "BO",
        queries: ["Rosatom"],
      };
      const created = await request("profiles", "POST", cookie, {
        config: profileConfig,
      });
      assert.equal(created.status, 201);
      const profile = await created.json();
      const profilePath = "profiles/" + profile.id;
      assert.equal(
        (await request(profilePath, "PATCH", cookie, { visibility: "SHARED" }))
          .status,
        200,
      );
      const keywords = ["Otro artículo"];
      const draft = await request(profilePath + "/revisions", "POST", cookie, {
        baseRevision: profile.revision,
        config: { ...profileConfig, rssKeywords: keywords },
      });
      assert.equal(draft.status, 201);
      const { revision } = await draft.json();
      assert.equal(
        (
          await request(
            profilePath + "/revisions/" + revision + "/publish",
            "POST",
            cookie,
          )
        ).status,
        201,
      );
      const published = await (
        await request(profilePath, "GET", cookie)
      ).json();
      assert.deepEqual(published.config.rssKeywords, keywords);

      const paid: string[] = [];
      const collect = createCollectionProcessor(
        db,
        {
          submit: async (operation) => {
            paid.push(new URL(operation.url).searchParams.get("q")!);
            return {
              kind: "accepted",
              reference: "rss-keyword-fixture-" + paid.length,
              result: searchPages(1),
            };
          },
          poll: async () => {
            throw new Error("unexpected poll");
          },
        },
        settings,
      );
      const extraUrl = "https://" + feedDomain + "/other";
      for (const forceRefresh of [true, false]) {
        const queued = await request(
          profilePath + "/generate",
          "POST",
          cookie,
          { forceRefresh },
          "rss-extra-keywords-" + forceRefresh,
        );
        assert.equal(queued.status, 202);
        const { taskId } = await queued.json();
        await collect({ taskId, attempt: 1 });
        const version = await db.reportVersion.findUniqueOrThrow({
          where: { taskId },
        });
        const content = version.content as {
          queries: { text: string; rssOnly?: boolean }[];
          entries: {
            url: string;
            sources: { source: string; queryIndex: number }[];
          }[];
        };
        const extra = content.entries.find(({ url }) => url === extraUrl);
        if (forceRefresh) {
          assert.deepEqual(content.queries[1], {
            text: keywords[0],
            rssOnly: true,
            groupId: null,
          });
          assert.equal(extra?.sources[0].queryIndex, 1);
          assert.match(version.html ?? "", /Otro artículo · Только RSS/);
          const html = load(version.html ?? "");
          const article = html("article[data-grm-article]").filter(
            (_, node) =>
              html(node).find('a[data-grm-field="url"]').attr("href") ===
              articleUrl,
          );
          assert.equal(article.attr("data-grm-country"), "BO");
          assert.equal(article.attr("data-report-result-date"), recent);
          assert.equal(
            article
              .find(
                '[data-grm-field="snippet"][data-report-result-snippet="true"]',
              )
              .text(),
            "Anotación RSS",
          );
          assert.equal(
            article
              .find('time[data-grm-field="published-at"]')
              .attr("datetime"),
            recent,
          );
          assert.equal(
            article.find('[data-grm-source="rss"]').attr("data-grm-page"),
            undefined,
          );
          const preview = await request(
            "reports/" + version.id + "/preview?queries=1",
            "GET",
            cookie,
          );
          assert.equal(preview.status, 200);
          const jobs = await request(
            "admin/system/tasks?mode=recent",
            "GET",
            cookie,
          );
          assert.equal(jobs.status, 200);
          assert.ok(
            (await jobs.json()).items.some(
              ({ id }: { id: string }) => id === taskId,
            ),
          );
          const inspect = await request(
            "admin/system/tasks/" + taskId,
            "GET",
            cookie,
          );
          assert.equal(inspect.status, 200);
          const trace = await inspect.json();
          assert.equal(trace.operations.items[0].status, "DONE");
          assert.ok(trace.events.length);
          const filtered = await preview.json();
          assert.deepEqual(
            filtered.content.entries.map(({ url }: { url: string }) => url),
            [extraUrl],
          );
        } else {
          assert.equal(content.queries.length, 1);
          assert.equal(extra, undefined);
        }
      }
      assert.deepEqual(paid, ["Rosatom", "Rosatom"]);

      const forceScan = async () => {
        await db.rssFeed.update({
          where: { domain: feedDomain },
          data: { nextAt: new Date(0) },
        });
        await scan();
      };
      await db.rssFeed.update({
        where: { domain: feedDomain },
        data: { undatedFirstSeen: { [undated.key]: Date.parse(old) } },
      });
      await db.rssArticle.update({
        where: { domain_key: undatedId },
        data: { publishedAt: new Date(old) },
      });
      notModified = true;
      await forceScan();
      notModified = false;
      await forceScan();
      assert.equal(
        await db.rssArticle.findUnique({ where: { domain_key: undatedId } }),
        null,
      );
      undatedDate = recent;
      await forceScan();
      assert.deepEqual(
        (
          await db.rssArticle.findUniqueOrThrow({
            where: { domain_key: undatedId },
          })
        ).publishedAt,
        new Date(recent),
      );
      undatedDate = old;
      await forceScan();
      assert.equal(
        await db.rssArticle.findUnique({ where: { domain_key: undatedId } }),
        null,
      );
      await db.rssArticle.create({
        data: {
          domain: feedDomain,
          key: "0".repeat(64),
          title: "old",
          url: `https://${feedDomain}/expired`,
          description: "",
          publishedAt: new Date(old),
        },
      });
      await db.rssSettings.upsert({
        where: { id: "rss" },
        create: { id: "rss", enabled: false },
        update: { enabled: false },
      });
      await refreshRss(db, new AbortController().signal, async () => {
        throw new Error("RSS disabled");
      });
      assert.equal(
        await db.rssArticle.count({ where: { domain: feedDomain } }),
        2,
      );
      await db.mediaDomain.delete({ where: { domain: feedDomain } });
    },
  );

  await t.test(
    "internal reports search visible saved articles and the RSS cache without a paid collector",
    async () => {
      const creation = await request("profiles", "POST", cookie, {
        config: {
          name: "Internal report fixture",
          region: "BO",
          queryGroups: [
            { id: "energy", name: "Energy", queries: ["energy storage"] },
            { id: "wind", name: "Wind", queries: ["wind turbine"] },
          ],
        },
      });
      assert.equal(creation.status, 201);
      const target = await creation.json();
      const profilePath = "profiles/" + target.id;
      assert.equal(
        (await request(profilePath, "PATCH", cookie, { visibility: "SHARED" }))
          .status,
        200,
      );
      const [owner, other] = await Promise.all([
        db.user.findUniqueOrThrow({ where: { email: root.email } }),
        db.user.findUniqueOrThrow({ where: { email: "viewer@example.test" } }),
      ]);
      const otherCookie = await login({
        email: other.email,
        password: "example-viewer-password",
      });
      const now = Date.now();
      const recent = new Date(now - 5 * 60_000);
      const older = new Date(now - 3 * 86_400_000);
      const domain = "internal-report.example.org";
      const address = (name: string) => "https://" + domain + "/" + name;
      const entry = (name: string, title: string, publishedAt?: Date) => ({
        title,
        url: address(name),
        display: domain,
        snippet: "",
        ...(publishedAt && { publishedAt: publishedAt.toISOString() }),
        sources: [{ source: "web", queryIndex: 0, page: 1 }],
      });
      async function archive(
        type: TaskType,
        userId: string,
        entries: ReturnType<typeof entry>[],
        generatedAt = recent,
        profileId = target.id,
        revision = target.revision,
      ) {
        const task = await db.task.create({
          data: {
            type,
            initiatedById: type === "SCHEDULED_REPORT" ? null : userId,
            profileId,
            profileRevision: revision,
            dedupeKey: randomUUID(),
            priority: 1,
            requestConfig: { mediaRegionality: false },
          },
        });
        assert.ok(await startTask(db, task.id, 1));
        await finishTask(
          db,
          task.id,
          1,
          { kind: "success", content: { entries } },
          generatedAt,
        );
      }
      await archive("PROFILE_REPORT", owner.id, [
        entry("both", "Energy storage research", recent),
        entry("dated-old", "Energy storage research", older),
      ]);
      await archive("SCHEDULED_REPORT", owner.id, [
        entry("archive-only", "Energy storage funding"),
      ]);
      await archive(
        "PROFILE_REPORT",
        owner.id,
        [entry("undated-old", "Energy storage archive")],
        older,
      );
      for (let index = 0; index < 5; index++) {
        await archive("PROFILE_REPORT", owner.id, [
          entry("non-matching-" + index, "Garden forecasts"),
        ]);
      }
      await archive("USER_REPORT", owner.id, [
        entry("both", "Energy storage research", recent),
        entry("mine", "Energy storage project"),
      ]);
      await archive("USER_REPORT", other.id, [
        entry("private", "Energy storage private"),
      ]);
      await archive("INTERNAL_REPORT", owner.id, [
        entry("prior-internal", "Energy storage prior internal"),
      ]);
      const chile = await db.profile.findUniqueOrThrow({
        where: { id: "chile" },
      });
      await archive(
        "USER_REPORT",
        owner.id,
        [entry("another-country", "Energy storage elsewhere")],
        recent,
        chile.id,
        chile.currentRevision,
      );

      await db.mediaDomain.create({
        data: {
          domain,
          country: "BO",
          kind: "media",
          rss: { create: { url: address("feed") } },
        },
      });
      await db.rssArticle.createMany({
        data: [
          entry("both", "Energy storage research", recent),
          entry("rss-only", "Energy storage bulletin", recent),
          entry("rss-wind", "Wind turbine capacity", recent),
          entry("rss-old", "Energy storage old", older),
        ].map(({ title, url, publishedAt }) => ({
          domain,
          key: randomUUID().replaceAll("-", "").padEnd(64, "0"),
          title,
          url,
          description: "",
          publishedAt: new Date(publishedAt!),
        })),
      });
      const route = profilePath + "/internal-report";
      assert.equal(
        (
          await request(
            route,
            "POST",
            otherCookie,
            { groupIds: ["energy"] },
            "internal-permission",
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            route,
            "POST",
            cookie,
            { query: "energy", groupIds: ["wind"] },
            "internal-invalid",
          )
        ).status,
        400,
      );
      const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
      const queue = new Queue("internal-report-fixture-" + randomUUID(), {
        connection: redis,
      });
      let providerCalls = 0;
      async function unexpectedCall(): Promise<never> {
        providerCalls++;
        throw new Error("Internal reports must never call the provider");
      }
      const process = createCollectionProcessor(
        db,
        { submit: unexpectedCall, poll: unexpectedCall },
        { ...settings, providerEnabled: false },
      );
      try {
        async function makeReport(key: string, body: object) {
          const submitted = await request(route, "POST", cookie, body, key);
          assert.equal(submitted.status, 202);
          const { taskId } = await submitted.json();
          const replay = await (
            await request(route, "POST", cookie, body, key)
          ).json();
          assert.equal(replay.taskId, taskId);
          assert.equal(replay.deduplicated, true);
          assert.equal(await deliverPending(db, queue, new Date(), false), 1);
          const message = await queue.getJob(taskId + "-1");
          assert.ok(message);
          await process(message.data);
          const version = await db.reportVersion.findUniqueOrThrow({
            where: { taskId },
            include: { task: true, report: true },
          });
          assert.equal(version.task.type, "INTERNAL_REPORT");
          assert.equal(
            collectionRequest.safeParse(version.task.requestConfig).success,
            false,
          );
          assert.equal(version.status, "SUCCESS");
          assert.equal(version.mediaEnabled, false);
          assert.equal(version.report.key, "query:" + taskId);
          assert.equal(
            await db.collectionOperation.count({ where: { taskId } }),
            0,
          );
          assert.ok(isRenderedReport(version.content));
          assert.equal(version.content.mode, "internal");
          assert.equal(version.content.summary.requests, 0);
          return { ...version, content: version.content };
        }

        const grouped = await makeReport("internal-group", {
          period: "day",
          queryIndexes: [0],
          profileRevision: target.revision,
        });
        assert.deepEqual(
          grouped.content.queries.map(({ text, groupId }) => ({
            text,
            groupId,
          })),
          [{ text: "energy storage", groupId: "energy" }],
        );
        assert.deepEqual(
          new Set(grouped.content.entries.map(({ url }) => url)),
          new Set(["both", "archive-only", "mine", "rss-only"].map(address)),
        );
        assert.equal(grouped.content.entries.length, 4);
        assert.deepEqual(
          grouped.content.entries
            .find(({ url }) => url === address("both"))
            ?.sources.map(({ source }) => source),
          ["saved", "rss"],
        );
        assert.equal(grouped.content.summary.rssLinks, 2);
        assert.equal(grouped.content.summary.savedLinks, 3);
        assert.match(grouped.html ?? "", /Внутренний отчёт/);
        const previewPath = "reports/" + grouped.id + "/preview";
        for (const [country, total] of [
          ["BO", 4],
          ["BR", 0],
        ] as const) {
          const response = await request(
            previewPath +
              "?items=25&mediaFilter=country&mediaCountry=" +
              country,
            "GET",
            cookie,
          );
          assert.equal(response.status, 200);
          const preview = await response.json();
          assert.equal(preview.internal, true);
          assert.equal(preview.version.mediaEnabled, false);
          assert.equal(preview.version.canClassifyMedia, false);
          assert.equal(preview.profileRegion, "BO");
          assert.equal(preview.pageInfo.total, total);
          if (total) {
            assert.deepEqual(
              preview.content.entries.map(
                (entry: { media: { country: string } }) => entry.media.country,
              ),
              ["BO", "BO", "BO", "BO"],
            );
          }
        }
        assert.equal(
          (await request(previewPath, "GET", otherCookie)).status,
          404,
        );

        const day = recent.toISOString().slice(0, 10);
        const custom = await makeReport("internal-custom", {
          query: "wind turbine",
          period: "custom",
          dateRange: { from: day, to: day },
        });
        assert.deepEqual(
          custom.content.entries.map(({ url }) => url),
          [address("rss-wind")],
        );
        const mine = await (
          await request(profilePath + "/my-requests", "GET", cookie)
        ).json();
        assert.ok(
          mine.items.some(
            ({
              id,
              keyword,
              type,
            }: {
              id: string;
              keyword?: string;
              type: string;
            }) =>
              id === custom.taskId &&
              type === "INTERNAL_REPORT" &&
              keyword === "wind turbine",
          ),
        );

        const oldDay = older.toISOString().slice(0, 10);
        const historical = await makeReport("internal-historical", {
          query: "energy storage",
          period: "custom",
          dateRange: { from: oldDay, to: oldDay },
        });
        assert.deepEqual(
          new Set(historical.content.entries.map(({ url }) => url)),
          new Set(["dated-old", "undated-old"].map(address)),
        );
        const empty = await makeReport("internal-empty", {
          query: '"unmatched orchid phrase"',
          period: "all",
        });
        assert.equal(empty.content.summary.links, 0);
        assert.equal(providerCalls, 0);
      } finally {
        await db.mediaDomain.delete({ where: { domain } });
        await queue.obliterate({ force: true });
        await queue.close();
        redis.disconnect();
      }
    },
  );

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
      assert.equal(result.reportVersion?.rendererVersion, "html-v4");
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
      const markup = await html.text();
      assert.match(markup, /Статистика страниц/);
      const document = load(markup);
      const article = document(
        '[data-grm-articles="1"] article.result[data-grm-article][data-report-result-card="true"]',
      );
      assert.equal(article.length, 1);
      assert.equal(article.attr("data-grm-position"), "1");
      assert.equal(article.attr("data-grm-domain"), "news.example.org");
      assert.match(
        article.find('[data-grm-field="title"]').text(),
        /^(?:Headline|News headline)/,
      );
      assert.equal(
        article.find('h3 a[data-report-result-link="true"]').attr("href"),
        "https://news.example.org/story",
      );
      assert.ok(
        article.find(
          '[data-grm-source="web"][data-grm-page="1"][data-grm-query-index="0"]',
        ).length,
      );
      assert.match(
        (await request(reportPath + "?download=1", "GET", cookie)).headers.get(
          "content-disposition",
        ) ?? "",
        /^attachment/,
      );

      const version = result.reportVersion!;
      const policyPath = "admin/report-policy";
      const policy = await (await request(policyPath, "GET", cookie)).json();
      assert.equal(
        (
          await request(policyPath, "PUT", cookie, {
            ...policy,
            highlightKeywords: false,
          })
        ).status,
        200,
      );
      await db.reportVersion.update({
        where: { id: version.id },
        data: {
          rendererVersion: "html-v3",
          html: "<ol><li><article>Old HTML</article></li></ol>",
          mediaEnabled: true,
        },
      });
      await db.mediaDomain.create({
        data: { domain: "news.example.org", country: "BR", kind: "media" },
      });
      try {
        for (const url of [
          reportPath,
          "reports/" + version.id + "/content?format=html&download=1",
        ]) {
          const exported = await request(url, "GET", cookie);
          assert.equal(exported.status, 200);
          const parsed = load(await exported.text());
          assert.equal(
            parsed(
              'article[data-grm-article][data-grm-country="BR"][data-grm-media-kind="media"]',
            ).length,
            1,
          );
          assert.equal(
            parsed('[data-grm-field="url"]').attr("href"),
            "https://news.example.org/story",
          );
        }
      } finally {
        await db.reportVersion.update({
          where: { id: version.id },
          data: {
            html: version.html,
            rendererVersion: version.rendererVersion,
            mediaEnabled: version.mediaEnabled,
          },
        });
        await db.mediaDomain.delete({ where: { domain: "news.example.org" } });
        assert.equal(
          (await request(policyPath, "PUT", cookie, policy)).status,
          200,
        );
      }
    },
  );

  await t.test(
    "a 72-operation report keeps its results when submission and polling are uncertain",
    async () => {
      const item = await generate(
        "collector-large-report",
        "combined",
        10,
        "web_news",
      );
      const task = await db.task.findUniqueOrThrow({
        where: { id: item.taskId },
      });
      await db.task.update({
        where: { id: item.taskId },
        data: {
          requestConfig: {
            ...collectionRequest.parse(task.requestConfig),
            queries: Array.from({ length: 6 }, (_, index) => ({
              text: "Fixture query " + index,
              groupId: null,
            })),
          },
        },
      });

      const submitted = new Set<string>();
      const provider: Parameters<typeof createCollectionProcessor>[1] = {
        async submit({ source, queryIndex, firstPage }) {
          const reference = [queryIndex, source, firstPage].join("-");
          assert.ok(!submitted.has(reference), "No repeated submission");
          submitted.add(reference);
          return reference === "0-web-1"
            ? { kind: "unknown" }
            : { kind: "accepted", reference };
        },
        async poll(reference) {
          if (reference === "0-news-1") return { kind: "pending", delayMs: 20 };
          return {
            kind: "result",
            result: reference.includes("-scrape-")
              ? { status: "success", http_code: 200, body: mockPage }
              : searchPages(
                  10,
                  reference.includes("-news-") ? "news" : "organic",
                ),
          };
        },
      };
      await createCollectionProcessor(db, provider, {
        ...settings,
        concurrency: 10,
        maxOperations: 100,
        pollIntervalMs: 20,
        pollTimeoutMs: 1,
      })(item);

      const collected = await db.task.findUniqueOrThrow({
        where: { id: item.taskId },
        include: { reportVersion: true, collections: true },
      });
      assert.equal(submitted.size, 72);
      assert.equal(collected.status, "COMPLETED_WITH_WARNINGS");
      assert.equal(collected.reportVersion?.status, "PARTIAL");
      assert.equal(
        collected.collections.filter(({ status }) => status === "DONE").length,
        70,
      );
      assert.deepEqual(
        collected.collections
          .filter(({ status }) => status === "UNKNOWN")
          .map(({ errorCode, providerRef, submissions }) => ({
            errorCode,
            providerRef,
            submissions,
          }))
          .sort((a, b) =>
            String(a.errorCode).localeCompare(String(b.errorCode)),
          ),
        [
          {
            errorCode: "PROVIDER_OUTCOME_UNKNOWN",
            providerRef: null,
            submissions: 1,
          },
          {
            errorCode: "PROVIDER_POLL_TIMEOUT",
            providerRef: "0-news-1",
            submissions: 1,
          },
        ],
      );
      assert.equal(
        (collected.reportVersion?.summary as { pages: number }).pages,
        160,
      );

      const partial = await request(
        path + "/report?offset=0&includePartial=1",
        "GET",
        cookie,
      );
      assert.equal(partial.status, 200);
      assert.equal(
        (await partial.json()).latest.id,
        collected.reportVersion?.id,
      );
      const successful = await request(
        path + "/report?offset=0",
        "GET",
        cookie,
      );
      assert.equal(successful.status, 200);
      assert.equal((await successful.json()).latest.status, "SUCCESS");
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
        "web_news",
      );
      const acceptedFlow = await prepareRecovery(accepted);
      assert.ok(await reserveSubmission(db, acceptedFlow.claim, 1, 2));
      for (const position of [0, 1]) {
        await db.collectionOperation.update({
          where: { taskId_position: { taskId: accepted.taskId, position } },
          data: {
            status: "PENDING",
            providerRef: "already-accepted-" + position,
            nextActionAt: new Date(2 - position),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
      }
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
      const polls: string[] = [];
      const processor = createCollectionProcessor(
        db,
        twoCaptchaProvider(secret, async (url, options) => {
          assert.notEqual(options?.method, "POST");
          const reference = new URL(String(url)).pathname.split("/").at(-1)!;
          polls.push(reference);
          return Response.json(
            searchPages(1, reference.endsWith("-1") ? "news" : "organic"),
          );
        }),
        settings,
      );
      await processor(accepted);
      assert.deepEqual(polls, ["already-accepted-1", "already-accepted-0"]);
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
      assert.equal(polls.length, 2);
      assert.equal(
        (await db.task.findUniqueOrThrow({ where: { id: uncertain.taskId } }))
          .status,
        "WAITING",
      );
      await processor(uncertain);
      assert.equal(polls.length, 2);
      assert.equal(
        await db.taskDispatch.count({ where: { taskId: uncertain.taskId } }),
        0,
      );
    },
  );
  await t.test(
    "interrupted report assembly uses saved results without paid retries and has a durable limit",
    async () => {
      let pages = 5;
      async function seed(key: string, finalizationAttempts: number) {
        const job = await generate(key, "google_api", ++pages, "news");
        const flow = await claimCollection(db, job);
        assert.ok(flow);
        await savePlan(
          db,
          flow.claim,
          collectionPlan(collectionRequest.parse(flow.task.requestConfig), 10)!,
        );
        assert.ok(await reserveSubmission(db, flow.claim, 0, 2));
        await db.collectionOperation.update({
          where: { taskId_position: { taskId: job.taskId, position: 0 } },
          data: {
            status: "DONE",
            result: {
              pages: [
                {
                  page: 1,
                  items: [
                    {
                      url: "https://example.org/stored-article",
                      redirect: null,
                      display: "example.org",
                      title: "Saved result after interruption",
                      snippet: "State saved before restart",
                    },
                  ],
                },
              ],
              warnings: [],
            },
          },
        });
        await db.collectionRun.update({
          where: { taskId: job.taskId },
          data: { finalizationAttempts, leaseUntil: new Date(0) },
        });
        return job;
      }
      const forbid = async () =>
        assert.fail("Finalization must use stored results");
      const processor = createCollectionProcessor(
        db,
        { submit: forbid, poll: forbid },
        settings,
      );
      const retry = await seed("collector-recover-render", 1);
      await processor(retry);
      const recovered = await db.task.findUniqueOrThrow({
        where: { id: retry.taskId },
        include: {
          reportVersion: true,
          collectionRun: true,
          collections: true,
        },
      });
      assert.equal(recovered.status, "COMPLETED_WITH_WARNINGS");
      assert.equal(recovered.reportVersion?.status, "PARTIAL");
      assert.match(
        recovered.reportVersion?.html ?? "",
        /Отчёт восстановлен из результатов провайдера/,
      );
      assert.match(
        recovered.reportVersion?.html ?? "",
        /Saved result after interruption/,
      );
      assert.equal(recovered.collections[0]?.submissions, 1);
      assert.equal(recovered.collectionRun, null);
      const exhausted = await seed("collector-render-budget", 2);
      await processor(exhausted);
      const failed = await db.task.findUniqueOrThrow({
        where: { id: exhausted.taskId },
        include: {
          collections: true,
          collectionRun: true,
          reportVersion: true,
        },
      });
      assert.equal(failed.status, "FAILED");
      assert.equal(failed.errorCode, "REPORT_FINALIZATION_FAILED");
      assert.equal(failed.collections[0]?.submissions, 1);
      assert.ok(failed.collections[0]?.result);
      assert.equal(failed.reportVersion?.status, "FAILED");
      assert.equal(failed.collectionRun, null);

      const simultaneous = [
        await seed("collector-render-first", 1),
        await seed("collector-render-second", 1),
      ];
      let readers = 0;
      let peak = 0;
      const observedDb = db.$extends({
        query: {
          collectionOperation: {
            async findMany({ args, query }) {
              if (!args.select?.result) return query(args);
              readers++;
              peak = Math.max(peak, readers);
              try {
                await new Promise((resolve) => setTimeout(resolve, 50));
                return await query(args);
              } finally {
                readers--;
              }
            },
          },
        },
      }) as unknown as PrismaClient;
      const observedProcessor = createCollectionProcessor(
        observedDb,
        { submit: forbid, poll: forbid },
        settings,
      );
      await Promise.all(simultaneous.map((job) => observedProcessor(job)));
      assert.equal(peak, 1);
      assert.equal(
        await db.reportVersion.count({
          where: {
            taskId: { in: simultaneous.map(({ taskId }) => taskId) },
            status: "PARTIAL",
          },
        }),
        2,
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
  await t.test(
    "one-off search preserves the profile and isolates history and every export format",
    async () => {
      const owner = await login({
        email: "premium-monitoring@example.test",
        password: "fixture-premium-secret",
      });
      const viewer = await login({
        email: "viewer@example.test",
        password: "example-viewer-password",
      });
      const search = { query: "private fixture query", maxPages: 1 };
      const viewerSearch = await request(
        path + "/search",
        "POST",
        viewer,
        {
          ...search,
          mode: "google_api",
          searchType: "web",
          period: "custom",
          dateRange: { from: "2026-12-01", to: "2026-12-04" },
        },
        "viewer-quick-key",
      );
      assert.equal(viewerSearch.status, 202);
      const viewerTaskId = (await viewerSearch.json()).taskId as string;
      assert.equal(
        (
          await request(
            path + "/generate",
            "POST",
            viewer,
            { forceRefresh: true },
            "viewer-shared-report",
          )
        ).status,
        403,
      );
      async function submit(actor: string, key: string) {
        const response = await request(
          path + "/search",
          "POST",
          actor,
          search,
          key,
        );
        assert.equal(response.status, 202);
        return (await response.json()).taskId as string;
      }
      const task = await submit(owner, "private-owner-key");
      assert.equal(await submit(owner, "private-owner-key"), task);
      assert.notEqual(await submit(cookie, "private-admin-key"), task);
      const stored = await db.task.findUniqueOrThrow({ where: { id: task } });
      assert.equal(stored.type, "CUSTOM_QUERY");
      assert.deepEqual(
        (stored.requestConfig as { queries: unknown[] }).queries,
        [{ text: search.query, groupId: null }],
      );
      assert.equal(
        (await db.profile.findUniqueOrThrow({ where: { id: profile.id } }))
          .currentRevision,
        profile.currentRevision,
      );
      assert.equal((await request("tasks/" + task, "GET", viewer)).status, 404);

      assert.ok(await startTask(db, task, 1));
      await finishTask(db, task, 1, {
        kind: "success",
        html: "<h1>Private fixture</h1>",
        content: {
          queries: [{ text: search.query, groupId: null }],
          entries: [
            {
              title: "  =1+1",
              snippet: 'a,"b"',
              url: "https://example.org",
              display: "example.org",
              sources: [
                { source: "web", queryIndex: 0, page: 1 },
                { source: "scrape", queryIndex: 0, page: 1 },
              ],
            },
          ],
        },
      });
      const version = await db.reportVersion.findUniqueOrThrow({
        where: { taskId: task },
      });
      for (const actor of [owner, cookie, viewer]) {
        const history = await request("reports", "GET", actor);
        assert.equal(history.status, 200);
        const items = (await history.json()).items as {
          id: string;
          private: boolean;
        }[];
        assert.equal(
          items.some((item) => item.id === version.id && item.private),
          actor !== viewer,
        );
      }
      const minePath = path + "/my-requests";
      const mine = await request(minePath, "GET", viewer);
      assert.equal(mine.status, 200);
      const { items } = await mine.json();
      assert.equal(
        items.find(({ id }: { id: string }) => id === viewerTaskId)?.period,
        "custom",
      );
      assert.deepEqual(
        items.find(({ id }: { id: string }) => id === viewerTaskId)?.dateRange,
        { from: "2026-12-01", to: "2026-12-04" },
      );
      assert.ok(items.every(({ id }: { id: string }) => id !== task));
      assert.equal(
        (await request("reports/" + version.id, "DELETE", viewer)).status,
        404,
      );
      const preview = await request(
        "reports/" + version.id + "/preview",
        "GET",
        owner,
      );
      assert.equal(preview.status, 200);
      const metadata = await preview.json();
      assert.equal(metadata.profileName, profile.name);
      assert.equal(metadata.personal, true);
      assert.equal(metadata.version.canDelete, true);
      assert.ok(await startTask(db, viewerTaskId, 1));
      await finishTask(db, viewerTaskId, 1, {
        kind: "success",
        html: "<h1>Viewer fixture</h1>",
        content: {
          queries: [{ text: search.query, groupId: null }],
          entries: [],
        },
      });
      const viewerVersion = await db.reportVersion.findUniqueOrThrow({
        where: { taskId: viewerTaskId },
      });
      assert.equal(
        (await request("reports/" + viewerVersion.id, "DELETE", viewer)).status,
        204,
      );
      const remaining = await request(minePath, "GET", viewer);
      assert.ok(
        (await remaining.json()).items.every(
          ({ id }: { id: string }) => id !== viewerTaskId,
        ),
      );
      const direct = "reports/" + version.id + "/content?format=";
      for (const format of ["html", "json", "csv"]) {
        assert.equal(
          (await request(direct + format, "GET", viewer)).status,
          404,
        );
        const allowed = await request(direct + format, "GET", owner);
        assert.equal(allowed.status, 200);
        if (format === "csv") {
          const csv = await allowed.text();
          assert.ok(csv.includes("'  =1+1"));
          assert.ok(csv.includes('"a,""b"""'));
          assert.equal(csv.split("\r\n").length, 4);
        }
        if (format === "json")
          assert.equal((await allowed.json()).id, version.id);
      }
      const latest = await request(path + "/report", "GET", owner);
      assert.notEqual((await latest.json()).latest.id, version.id);
      assert.equal(
        (
          await request(
            "admin/users/" + stored.initiatedById + "/permission",
            "PUT",
            cookie,
            {
              permission: "reports.export",
              profileId: profile.id,
              effect: "DENY",
            },
          )
        ).status,
        204,
      );
      assert.equal((await request(direct + "html", "GET", owner)).status, 200);
      assert.equal((await request(direct + "csv", "GET", owner)).status, 403);
    },
  );
  await t.test(
    "external API scopes, replay, rate limits, revocation and sanitized audit",
    async () => {
      const tokenBody = {
        name: "Test integration",
        scopes: ["api.reports.read"],
        expiresInDays: 2,
      };
      async function issue(scopes: string[], actor = cookie) {
        const response = await request("account/api-tokens", "POST", actor, {
          ...tokenBody,
          scopes,
        });
        assert.equal(response.status, 201);
        return (await response.json()) as { id: string; token: string };
      }
      function external(
        path: string,
        token?: string,
        value?: unknown,
        key?: string,
        from?: string,
      ) {
        return fetch(base + "/api/v1/" + path, {
          method: value === undefined ? "GET" : "POST",
          headers: {
            ...(token && { Authorization: "Bearer " + token }),
            ...(from && { Origin: from }),
            ...(key && { "Idempotency-Key": key }),
            ...(value !== undefined && { "Content-Type": "application/json" }),
          },
          body: value === undefined ? undefined : JSON.stringify(value),
        });
      }
      const read = await issue(["api.reports.read"]);
      const generated = await issue(["api.reports.generate", "api.tasks.read"]);
      const replacement = await issue(["api.reports.generate"]);
      const latestPath = "reports/" + profile.id + "/latest";
      const generatePath = "reports/" + profile.id + "/generate";
      const latest = await external(latestPath, read.token);
      assert.equal(latest.status, 200);
      const { contentUrl } = (await latest.json()) as { contentUrl: string };
      assert.match(contentUrl, /^\/api\/v1\/external\/report-versions\//);
      assert.equal(
        (await external(contentUrl.slice("/api/v1/".length), read.token))
          .status,
        200,
      );
      assert.equal(
        (await external("external/profiles/" + profile.id, read.token)).status,
        200,
      );
      assert.equal((await external(latestPath, generated.token)).status, 403);
      assert.equal(
        (await external(generatePath, read.token, {}, "external-replay"))
          .status,
        403,
      );
      assert.equal(
        (await external(generatePath, generated.token, {}, undefined)).status,
        400,
      );
      assert.equal(
        (await external(generatePath, undefined, {}, "external-replay")).status,
        401,
      );
      assert.equal(
        (
          await external(
            generatePath,
            generated.token,
            {},
            "external-replay",
            "https://example.invalid",
          )
        ).status,
        403,
      );
      assert.equal(
        (await external("account/api-tokens", read.token)).status,
        401,
      );

      const list = await request("account/api-tokens", "GET", cookie);
      assert.equal(list.status, 200);
      assert.ok(!(await list.text()).includes(read.token));
      assert.notEqual(
        (await db.apiToken.findUniqueOrThrow({ where: { id: read.id } }))
          .tokenHash,
        read.token,
      );
      const payload = { mode: "google_api", maxPages: 9, period: "hour" };
      const accepted = await external(
        generatePath,
        generated.token,
        payload,
        "external-replay",
      );
      assert.equal(accepted.status, 202);
      const initial = (await accepted.json()) as {
        taskId: string;
        statusUrl: string;
        deduplicated: boolean;
      };
      assert.equal(initial.deduplicated, false);
      assert.equal(
        (
          await external(
            initial.statusUrl.slice("/api/v1/".length),
            generated.token,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await external(
            initial.statusUrl.slice("/api/v1/".length),
            replacement.token,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await external(
            generatePath,
            generated.token,
            { ...payload, maxPages: 10 },
            "external-replay",
          )
        ).status,
        409,
      );
      assert.ok(await startTask(db, initial.taskId, 1));
      await finishTask(db, initial.taskId, 1, {
        kind: "failure",
        error: "COLLECTION_ERROR",
      });
      const replay = await external(
        generatePath,
        replacement.token,
        payload,
        "external-replay",
      );
      assert.equal(replay.status, 202);
      assert.deepEqual(await replay.json(), initial);

      const viewerCookie = await login({
        email: "viewer@example.test",
        password: "example-viewer-password",
      });
      assert.equal(
        (
          await request("account/api-tokens", "POST", viewerCookie, {
            ...tokenBody,
            scopes: ["api.reports.generate"],
          })
        ).status,
        403,
      );
      const viewerToken = await issue(["api.reports.read"], viewerCookie);
      const viewer = await db.user.findUniqueOrThrow({
        where: { email: "viewer@example.test" },
      });
      assert.equal(
        (
          await request(
            "admin/users/" + viewer.id + "/permission",
            "PUT",
            cookie,
            {
              permission: "reports.view",
              profileId: profile.id,
              effect: "DENY",
            },
          )
        ).status,
        204,
      );
      assert.equal((await external(latestPath, viewerToken.token)).status, 403);
      assert.equal(
        (
          await request("admin/users/" + viewer.id, "PATCH", cookie, {
            status: "BLOCKED",
          })
        ).status,
        200,
      );
      assert.ok(
        (await db.apiToken.findUniqueOrThrow({ where: { id: viewerToken.id } }))
          .revokedAt,
      );
      assert.equal((await external(latestPath, viewerToken.token)).status, 401);

      const limited = await issue(["api.reports.read"]);
      for (let index = 0; index < 60; index++) {
        const response = await external(latestPath, limited.token);
        assert.equal(response.status, 200);
        await response.arrayBuffer();
      }
      const throttled = await external(latestPath, limited.token);
      assert.equal(throttled.status, 429);
      assert.equal(throttled.headers.get("retry-after"), "60");

      const revoked = await request(
        "account/api-tokens/" + read.id,
        "DELETE",
        cookie,
      );
      assert.equal(revoked.status, 204);
      assert.equal((await external(latestPath, read.token)).status, 401);
      await db.apiToken.update({
        where: { id: replacement.id },
        data: { expiresAt: new Date(0) },
      });
      assert.equal(
        (
          await external(
            generatePath,
            replacement.token,
            payload,
            "external-replay",
          )
        ).status,
        401,
      );

      const catalog = await external(
        latestPath + "?test=secret-value",
        limited.token,
      );
      const requestId = catalog.headers.get("x-request-id")!;
      let audit = await db.apiRequestLog.findUnique({ where: { requestId } });
      for (let attempt = 0; !audit && attempt < 20; attempt++) {
        await delay(20);
        audit = await db.apiRequestLog.findUnique({ where: { requestId } });
      }
      assert.equal(audit?.statusCode, 429);
      assert.equal(audit?.pathTemplate, "/api/v1/reports/:profileId/latest");
      assert.equal(audit?.apiTokenId, limited.id);
      assert.ok(!JSON.stringify(audit).includes("secret-value"));
    },
  );

  await t.test(
    "report access can require a recent pulse from the bundled extension",
    async () => {
      const owner = await db.user.findUniqueOrThrow({
        where: { email: root.email },
      });
      const accountPath = "admin/users/" + owner.id;
      const report = await db.report.findUniqueOrThrow({
        where: { key: "profile:" + profile.id },
      });
      const versionId = report.latestSuccessfulVersionId;
      assert.ok(versionId);
      const reportPath = "reports/" + versionId;
      const bearer = "grm_" + randomToken();
      const token = await db.apiToken.create({
        data: {
          userId: owner.id,
          name: "Report extension requirement",
          tokenHash: tokenHash(bearer),
          scopes: ["companion.connect", "api.reports.read"],
          expiresAt: new Date(Date.now() + 60 * 60_000),
        },
      });
      const clientId = randomUUID();
      const external = () =>
        fetch(base + "/api/v1/external/report-versions/" + versionId, {
          headers: { Authorization: "Bearer " + bearer },
        });
      const pulse = (extensionVersion: string) =>
        fetch(base + "/api/v1/companion/v1/extension/pulse", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + bearer,
            Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
            "X-GRM-Extension-Version": extensionVersion,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ claim: false, batch: { clientId } }),
        });
      async function availability(status: string) {
        const account = await request("account/access", "GET", cookie);
        assert.equal(account.status, 200);
        assert.deepEqual((await account.json()).reportExtension, {
          status,
          version: requiredReportExtensionVersion,
        });
      }
      async function blocked(response: Response) {
        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, "REPORT_EXTENSION_REQUIRED");
      }

      try {
        assert.equal(
          (await request(reportPath + "/preview", "GET", cookie)).status,
          200,
        );
        const updated = await request(accountPath, "PATCH", cookie, {
          reportsRequireExtension: true,
        });
        assert.equal(updated.status, 200);
        assert.equal((await updated.json()).reportsRequireExtension, true);
        await availability("offline");
        await blocked(await request(path + "/report", "GET", cookie));
        await blocked(await request(reportPath + "/preview", "GET", cookie));
        await blocked(
          await request(reportPath + "/content?format=json", "GET", cookie),
        );
        await blocked(await external());

        assert.equal((await pulse("0.1.0")).status, 200);
        await availability("outdated");
        await blocked(await external());

        assert.equal((await pulse(requiredReportExtensionVersion)).status, 200);
        await availability("connected");
        assert.equal(
          (await request(reportPath + "/preview", "GET", cookie)).status,
          200,
        );
        assert.equal((await external()).status, 200);

        await db.companionBrowser.updateMany({
          where: { tokenId: token.id, clientId },
          data: { lastSeenAt: new Date(Date.now() - 120_000) },
        });
        await availability("offline");
        await blocked(await external());

        assert.equal(
          (
            await request(accountPath, "PATCH", cookie, {
              reportsRequireExtension: false,
            })
          ).status,
          200,
        );
        assert.equal((await external()).status, 200);
      } finally {
        await db.user.update({
          where: { id: owner.id },
          data: { reportsRequireExtension: owner.reportsRequireExtension },
        });
        await db.apiToken.delete({ where: { id: token.id } });
      }
    },
  );

  await t.test(
    "provider costs reconcile by reference and keep attribution, estimates and unknowns separate",
    async () => {
      const actor = await db.user.findUniqueOrThrow({
        where: { email: root.email },
      });
      const own = await db.task.findFirstOrThrow({
        where: {
          initiatedById: actor.id,
          requests: { some: { key: "external:external-replay" } },
        },
      });
      const jobForSchedule = await db.task.findFirstOrThrow({
        where: { type: "SCHEDULED_REPORT" },
      });
      const premium = await login({
        email: "premium-monitoring@example.test",
        password: "fixture-premium-secret",
      });
      await db.collectionOperation.createMany({
        data: [
          {
            taskId: own.id,
            position: 0,
            status: "DONE",
            spec: { source: "web" },
            providerRef: "cost-paid-web",
            estimatedAmount: "0.5",
          },
          {
            taskId: own.id,
            position: 1,
            status: "DONE",
            spec: { source: "news" },
            providerRef: "cost-paid-news",
          },
          {
            taskId: own.id,
            position: 2,
            status: "UNKNOWN",
            spec: { source: "scrape" },
          },
          {
            taskId: own.id,
            position: 3,
            status: "DONE",
            spec: { source: "scrape" },
            providerRef: "cost-estimate-only",
            estimatedAmount: "0.0045",
          },
          {
            taskId: jobForSchedule.id,
            position: 99,
            status: "DONE",
            spec: { source: "scrape" },
            providerRef: "cost-system-scrape",
          },
        ],
      });
      let calls = 0;
      const history: Parameters<typeof twoCaptchaHistory>[4] = async (
        target,
        options,
      ) => {
        calls++;
        const url = new URL(String(target));
        assert.equal(
          url.origin + url.pathname,
          "https://scraper.2captcha.com/task_history",
        );
        assert.equal(options?.method, undefined);
        assert.equal(
          new Headers(options?.headers).get("authorization"),
          "Bearer " + secret,
        );
        assert.equal(url.searchParams.get("offset"), "0");
        return Response.json(
          url.searchParams.get("task_type") === "scrape"
            ? [
                {
                  response_id: "cost-system-scrape",
                  status: "done",
                  price: 0.0000001,
                },
                {
                  response_id: "cost-estimate-only",
                  status: "done",
                  price: null,
                },
                { response_id: "cost-paid-news", status: "done", price: "99" },
              ]
            : [
                {
                  response_id: "cost-paid-web",
                  status: "done",
                  price: "0.00101",
                },
                { response_id: "cost-paid-news", status: "done", price: 0 },
                {
                  response_id: "foreign-provider-ref",
                  status: "done",
                  price: 999,
                },
              ],
        );
      };
      const fetchHistory: Parameters<typeof reconcileTwoCaptcha>[3] = (
        key,
        type,
        offset,
        limit,
      ) => twoCaptchaHistory(key, type, offset, limit, history);
      const synced = await reconcileTwoCaptcha(db, secret, 0, fetchHistory);
      assert.deepEqual(synced, { confirmed: 3, unavailableTypes: 0 });
      assert.equal(
        (await reconcileTwoCaptcha(db, secret, 0, fetchHistory)).confirmed,
        0,
      );
      assert.equal(calls, 4);
      const summary = await request("account/usage", "GET", cookie);
      assert.equal(summary.status, 200);
      const ownCosts = (await summary.json()).costs;
      assert.equal(ownCosts.actual, "0.00101");
      assert.equal(ownCosts.actualCount, 2);
      assert.equal(ownCosts.currency, "USD");
      assert.equal(ownCosts.estimated, "0.0045");
      assert.ok(ownCosts.unknownCount > 0);
      const all = await request("admin/costs", "GET", cookie);
      assert.equal(all.status, 200);
      const totals = await all.json();
      assert.equal(totals.actual, "0.0010101");
      assert.equal(totals.system.actual, "0.0000001");
      assert.equal((await request("admin/costs", "GET", premium)).status, 403);
      const otherUsage = await request("account/usage", "GET", premium);
      assert.equal(otherUsage.status, 200);
      assert.equal((await otherUsage.json()).costs.actual, null);
    },
  );
  await t.test(
    "report pages, shared visits, deletion and timed cleanup preserve independent versions",
    async () => {
      const member = await login({
        email: "premium-monitoring@example.test",
        password: "fixture-premium-secret",
      });
      const target = "https://news.example.org/shared-article-" + randomUUID();
      const domains = new Map<number, string>([
        [25, "https://another.net/article"],
        [26, "https://example.ru:8443/article"],
        [27, "https://world.example.ru/article"],
        [28, "https://notexample.ru/article"],
      ]);
      const content = {
        queries: [{ text: "Headline", groupId: "group-1" }],
        importantKeywords: ["urgent"],
        entries: Array.from({ length: 31 }, (_, index) => ({
          title: "Headline " + index,
          snippet: index === 0 ? "An urgent update" : "",
          display:
            index === 30 ? "archive.example.ru › articles" : "news.example.org",
          url:
            index === 30
              ? null
              : (domains.get(index) ??
                ([0, 29].includes(index)
                  ? target + "#item-" + index
                  : target + "-" + index)),
          ...(index === 30 && {
            redirectUrl:
              "https://www.google.com/goto?url=fixture_report_domain",
          }),
          sources: [{ source: "web", queryIndex: 0, page: 1 }],
        })),
      };
      async function publish(key: string, reportContent = content) {
        const job = await generate(key, "google_api", 9, "news");
        assert.ok(await startTask(db, job.taskId, 1));
        await finishTask(db, job.taskId, 1, {
          kind: "success",
          content: reportContent,
          html: "<h1>Read fixture</h1>",
        });
        return db.reportVersion.findUniqueOrThrow({
          where: { taskId: job.taskId },
        });
      }
      const yesterday = await publish("retention-yesterday");
      const today = await publish("retention-today");
      const newest = "reports/" + today.id;
      const url = "reports/" + yesterday.id + "/preview";
      assert.equal(
        (await request(url + "?page=1&items=25", "GET")).status,
        401,
      );
      async function preview(
        path: string,
        page: number,
        items: string,
        actor: string,
      ) {
        const response = await request(
          path + "?page=" + page + "&items=" + items,
          "GET",
          actor,
        );
        assert.equal(response.status, 200);
        return (await response.json()) as {
          cursor: string;
          keywordHighlightColor: string | null;
          content: {
            entries: {
              url?: string | null;
              highlights?: unknown;
              sources: { source: string }[];
            }[];
            importantKeywords?: string[];
            queries: { groupName?: string }[];
          };
          marks: {
            keys: string[];
            signature: string;
            expires: number;
            visited: boolean;
          }[];
          pageInfo: { total: number; page: number; size: number };
        };
      }
      const first = await preview(url, 1, "25", cookie);
      assert.deepEqual(first.pageInfo, { page: 1, size: 25, total: 31 });
      assert.equal(first.content.entries.length, 25);
      assert.equal(first.content.queries[0].groupName, "News");
      assert.equal(first.content.entries[0].highlights, undefined);
      assert.match(first.keywordHighlightColor ?? "", /^#[0-9a-f]{6}$/);
      const displayPolicy = "admin/report-policy";
      const days = { reportDays: null, visitDays: 30 };
      assert.equal(
        (
          await request(displayPolicy, "PUT", cookie, {
            ...days,
            importantKeywordColor: "rebeccapurple",
          })
        ).status,
        400,
      );
      async function currentSettings() {
        return (
          await request(
            url + "?page=1&items=25&known=" + first.cursor,
            "GET",
            cookie,
          )
        ).json();
      }
      await request(displayPolicy, "PUT", cookie, {
        ...days,
        highlightKeywords: false,
        importantKeywordColor: "#2349AF",
      });
      const hidden = await currentSettings();
      assert.equal(hidden.cursor, first.cursor);
      assert.equal(hidden.keywordHighlightColor, null);
      assert.equal(hidden.content, undefined);
      await request(displayPolicy, "PUT", cookie, {
        ...days,
        highlightKeywords: true,
      });
      const colored = await currentSettings();
      assert.equal(colored.cursor, first.cursor);
      assert.equal(colored.keywordHighlightColor, "#2349af");
      assert.equal(colored.content, undefined);
      assert.equal(first.marks[0].visited, false);
      const { keys, signature, expires } = first.marks[0];
      const receipt = { keys, signature, expires };
      assert.equal(
        (await request("account/report-visits", "POST", member, receipt))
          .status,
        403,
      );
      assert.equal(
        (
          await request("account/report-visits", "POST", cookie, {
            ...receipt,
            keys: ["a".repeat(64)],
          })
        ).status,
        403,
      );
      assert.equal(
        (await request("account/report-visits", "POST", cookie, receipt))
          .status,
        204,
      );
      const other = await preview(newest + "/preview", 2, "25", member);
      assert.equal(other.content.entries.length, 6);
      assert.equal(other.marks[4].visited, true);
      const all = await preview(newest + "/preview", 1, "all", member);
      assert.equal(all.content.entries.length, 31);
      assert.equal(all.marks[0].visited, true);
      assert.equal(all.marks[29].visited, true);
      assert.equal(all.marks[1].visited, false);

      const filters = new URLSearchParams({
        allowedDomains: ".RU",
        excludedDomains: "https://world.example.ru/articles, notexample.ru",
        page: "2",
        items: "25",
        queries: "0",
        q: "Headline",
      });
      for (const reference of [
        url,
        "tasks/" + today.taskId + "/report-preview",
        path + "/report-preview",
      ]) {
        const response = await request(
          reference + "?" + filters,
          "GET",
          cookie,
        );
        assert.equal(response.status, 200);
        const filtered = await response.json();
        assert.deepEqual(filtered.pageInfo, { page: 1, size: 25, total: 2 });
        assert.deepEqual(
          filtered.content.entries.map(({ title }: { title: string }) => title),
          ["Headline 26", "Headline 30"],
        );
      }
      const exact = await request(
        url + "?allowedDomains=example.ru&items=all",
        "GET",
        cookie,
      );
      assert.equal(exact.status, 200);
      assert.equal((await exact.json()).pageInfo.total, 3);
      const disallowed = await request(
        url + "?allowedDomains=.net&excludedDomains=another.net",
        "GET",
        cookie,
      );
      assert.equal(disallowed.status, 200);
      assert.equal((await disallowed.json()).pageInfo.total, 0);

      assert.equal((await request(newest, "DELETE", member)).status, 403);
      await db.collectionOperation.create({
        data: {
          taskId: today.taskId,
          position: 0,
          status: "DONE",
          spec: {},
          result: { stored: true },
        },
      });
      assert.equal((await request(newest, "DELETE", cookie)).status, 204);
      assert.equal(
        (await request(newest + "/content?format=html", "GET", cookie)).status,
        404,
      );
      assert.ok(await db.task.findUnique({ where: { id: today.taskId } }));
      assert.equal(
        (
          await db.collectionOperation.findFirstOrThrow({
            where: { taskId: today.taskId },
          })
        ).result,
        null,
      );
      assert.equal(
        (await db.report.findUniqueOrThrow({ where: { id: today.reportId } }))
          .latestSuccessfulVersionId,
        yesterday.id,
      );
      const next = await publish("retention-next-version", {
        ...content,
        queries: Array.from({ length: 100 }, (_, index) => ({
          text: "RSS query " + index,
          groupId: "group-1",
          rssOnly: true,
        })),
        importantKeywords: Array.from(
          { length: 100 },
          (_, index) => "important " + index,
        ),
        entries: Array.from({ length: 1200 }, (_, index) => ({
          ...content.entries[0],
          url: "https://news.example.org/article-" + index,
          publishedAt: new Date().toISOString(),
          sources: [{ source: "rss", queryIndex: index % 100, page: 1 }],
        })),
      });
      const large = await preview(
        "reports/" + next.id + "/preview",
        1,
        "all",
        cookie,
      );
      assert.deepEqual(large.pageInfo, { page: 1, size: 0, total: 1200 });
      assert.equal(large.content.entries.length, 1200);
      assert.equal(large.content.queries.length, 100);
      assert.equal(large.content.importantKeywords?.length, 100);
      assert.equal(large.content.entries[0].sources[0].source, "rss");
      assert.ok(
        large.content.entries.every(
          ({ highlights }) => highlights === undefined,
        ),
      );
      const secondPage = await preview(
        "reports/" + next.id + "/preview",
        2,
        "100",
        cookie,
      );
      assert.deepEqual(secondPage.pageInfo, {
        page: 2,
        size: 100,
        total: 1200,
      });
      assert.equal(secondPage.content.entries.length, 100);
      assert.equal(
        secondPage.content.entries[0].url,
        "https://news.example.org/article-100",
      );
      assert.equal(
        secondPage.content.entries.at(-1)?.url,
        "https://news.example.org/article-199",
      );
      const prefix = "reports/" + next.id + "/preview?items=all&batch=";
      async function loadBatch(batch: string, known = "") {
        const response = await request(
          prefix + batch + "&known=" + known,
          "GET",
          cookie,
        );
        assert.equal(response.status, 200);
        return response.json();
      }
      const opening = await loadBatch("0:50");
      assert.deepEqual(opening.pageInfo, { page: 1, size: 0, total: 1200 });
      assert.equal(opening.content.entries.length, 50);
      assert.equal(opening.marks.length, 50);
      const continuation = await loadBatch("50:200", opening.cursor);
      assert.equal(continuation.content, undefined);
      assert.equal(continuation.batch.after, 50);
      assert.equal(continuation.batch.entries.length, 200);
      assert.equal(
        continuation.batch.entries[0].url,
        "https://news.example.org/article-50",
      );
      assert.equal(continuation.marks.length, 200);
      const last = await loadBatch("1150:200", opening.cursor);
      assert.equal(last.batch.entries.length, 50);
      assert.equal(
        last.batch.entries.at(-1).url,
        "https://news.example.org/article-1199",
      );
      const stale = await loadBatch("50:200", "obsolete");
      assert.equal(stale.batch, undefined);
      assert.equal(
        stale.content.entries[0].url,
        "https://news.example.org/article-0",
      );
      assert.equal(stale.content.entries.length, 200);
      assert.equal(
        (await request(prefix + "0:1000", "GET", cookie)).status,
        400,
      );
      assert.equal(next.version, today.version + 1);
      assert.equal(
        (await request(newest + "/preview?page=1&items=25", "GET", cookie))
          .status,
        404,
      );

      const configuration = "admin/report-policy";
      assert.equal(
        (
          await request(configuration, "PUT", member, {
            reportDays: 1,
            visitDays: 1,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await request(configuration, "PUT", cookie, {
            reportDays: 1,
            visitDays: 1,
          })
        ).status,
        200,
      );
      await db.reportVersion.update({
        where: { id: yesterday.id },
        data: { generatedAt: new Date(Date.now() - 172_800_000) },
      });
      assert.ok((await pruneExpiredReports(db)) >= 1);
      assert.equal(
        await db.reportVersion.findUnique({ where: { id: yesterday.id } }),
        null,
      );
      assert.ok(await db.reportVersion.findUnique({ where: { id: next.id } }));
      assert.equal(
        (
          await request(configuration, "PUT", cookie, {
            reportDays: null,
            visitDays: 30,
          })
        ).status,
        200,
      );

      const redis = new Redis(redisUrl);
      const aged = visitKey("https://news.example.org/aged")!;
      try {
        await markVisits(redis, [aged], 30, Date.now() - 172_800_000);
        assert.equal((await lookupVisits(redis, [aged], 30)).has(aged), true);
        assert.equal((await lookupVisits(redis, [aged], 1)).has(aged), false);
        await pruneVisits(redis, 1);
        assert.equal((await lookupVisits(redis, [aged], 30)).has(aged), false);
      } finally {
        redis.disconnect();
      }

      const tasks = await request("tasks?offset=0", "GET", cookie);
      assert.equal(tasks.status, 200);
      assert.equal((await tasks.json()).items.length, 25);
      const logs = await request("admin/audit?offset=0", "GET", cookie);
      assert.equal(logs.status, 200);
      assert.equal((await logs.json()).items.length, 25);
    },
  );
  await t.test(
    "personal reports expose selected queries and parameters only to the owner or a delegate",
    async () => {
      const member = await login({
        email: "premium-monitoring@example.test",
        password: "fixture-premium-secret",
      });
      const asia = "profiles/japan";
      const launch = await request(
        asia + "/generate",
        "POST",
        member,
        {
          queryIndexes: [0],
          period: "week",
          overrides: {
            region: "DE",
            interfaceLang: "de",
            resultLangs: "de, en",
            allowedDomains: [],
            excludedDomains: ["example.net"],
          },
        },
        "personal-report-0412",
      );
      assert.equal(launch.status, 202);
      const { taskId } = await launch.json();
      const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      assert.equal(task.type, "USER_REPORT");
      const options = collectionRequest.parse(task.requestConfig);
      assert.equal(options.queries.length, 1);
      assert.equal(options.region, "DE");
      assert.equal(options.interfaceLang, "de");
      assert.equal(options.period, "week");
      const [operation] = collectionPlan(options, 50)!;
      const google = new URL(operation.url);
      assert.equal(google.searchParams.get("gl"), "DE");
      assert.equal(google.searchParams.get("hl"), "de");
      assert.equal(google.searchParams.get("lr"), "lang_de|lang_en");
      assert.equal(google.searchParams.get("tbs"), "qdr:w");
      assert.ok(await startTask(db, taskId, 1));
      await finishTask(db, taskId, 1, {
        kind: "success",
        content: {
          queries: [{ text: options.queries[0].text }, { text: "Other query" }],
          entries: [
            {
              title: "Market UPDATE",
              snippet: "Berlin figures",
              url: "https://example.org/a",
              sources: [{ source: "web", queryIndex: 0, page: 1 }],
            },
            {
              title: "Market update",
              snippet: "Another city",
              url: "https://example.org/b",
              sources: [{ source: "web", queryIndex: 1, page: 1 }],
            },
            {
              title: "Unrelated",
              snippet: "Berlin conference",
              url: "https://example.org/c",
              sources: [{ source: "web", queryIndex: 0, page: 1 }],
            },
          ],
        },
      });
      const record = await db.reportVersion.findUniqueOrThrow({
        where: { taskId },
      });
      const historyPath = "reports?scope=";
      const mine = await request(historyPath + "own", "GET", member).then(
        (response) => response.json(),
      );
      assert.ok(
        mine.items.some((item: { id: string }) => item.id === record.id),
      );
      const globals = await request(historyPath + "global", "GET", cookie).then(
        (response) => response.json(),
      );
      assert.ok(
        !globals.items.some((item: { id: string }) => item.id === record.id),
      );
      const delegated = await request(
        historyPath + "user&owner=" + task.initiatedById,
        "GET",
        cookie,
      );
      assert.equal(delegated.status, 200);
      assert.ok(
        (await delegated.json()).items.some(
          (item: { id: string }) => item.id === record.id,
        ),
      );
      assert.equal(
        (
          await request(
            historyPath + "user&owner=" + task.initiatedById,
            "GET",
            member,
          )
        ).status,
        403,
      );
      const directory = await request("reports/owners", "GET", cookie).then(
        (response) => response.json(),
      );
      assert.ok(
        directory.owners.some(
          (item: { id: string }) => item.id === task.initiatedById,
        ),
      );
      const filter = await request(
        "reports/" +
          record.id +
          "/preview?items=25&queries=0&q=Market%20Berlin",
        "GET",
        member,
      );
      assert.equal(filter.status, 200);
      const filtered = await filter.json();
      assert.equal(filtered.pageInfo.total, 1);
      assert.equal(filtered.content.entries[0].url, "https://example.org/a");
      assert.deepEqual(
        await request("reports/owners", "GET", member).then((response) =>
          response.json(),
        ),
        { allowed: false, owners: [] },
      );
    },
  );
  await t.test(
    "domain import validates the whole file and applies the chosen conflict policy",
    async () => {
      const cache = "admin/media-regionality/cache";
      const original = {
        domain: "WWW.Import-Only.Example.org",
        country: "br",
        rssUrl: "https://import-only.example.org/feed#news",
      };
      async function upload(rows: unknown, mode: string, paste = false) {
        const body = new FormData();
        if (paste) body.set("json", JSON.stringify(rows));
        else body.set("file", new Blob([JSON.stringify(rows)]), "domains.json");
        body.set("mode", mode);
        return fetch(base + "/api/v1/" + cache + "/import", {
          method: "POST",
          headers: { Origin: origin, Cookie: cookie },
          body,
        });
      }
      assert.equal(
        (await request(cache, "POST", undefined, original)).status,
        401,
      );
      const added = await request(cache, "POST", cookie, original);
      assert.equal(added.status, 201);
      assert.deepEqual(await added.json(), {
        added: 1,
        updated: 0,
        skipped: 0,
      });
      const domain = "import-only.example.org";
      const list = async () =>
        (await (await request(cache + "?q=import-only", "GET", cookie)).json())
          .items[0];
      assert.equal(
        (await list()).rss.url,
        "https://import-only.example.org/feed",
      );
      const replacement = { domain, country: "BO" };
      assert.deepEqual(await (await upload([replacement], "keep")).json(), {
        added: 0,
        updated: 0,
        skipped: 1,
      });
      assert.equal((await list()).country, "BR");
      const invalid = await upload(
        [replacement, { domain: "facebook.com", country: "US" }],
        "replace",
      );
      assert.equal(invalid.status, 400);
      assert.match((await invalid.json()).message, /№ 2/);
      assert.equal((await list()).country, "BR");
      assert.deepEqual(await (await upload([replacement], "replace")).json(), {
        added: 0,
        updated: 1,
        skipped: 0,
      });
      assert.equal((await list()).country, "BO");
      assert.equal(
        (await list()).rss.url,
        "https://import-only.example.org/feed",
      );
      const rssUrls = [
        "https://import-only.example.org/category/feed",
        "https://import-only.example.org/world.xml",
      ];
      assert.deepEqual(
        await (
          await upload(
            [
              {
                ...replacement,
                rssUrls: [...rssUrls, rssUrls[0] + "#duplicate"],
              },
            ],
            "replace",
            true,
          )
        ).json(),
        { added: 0, updated: 1, skipped: 0 },
      );
      assert.equal((await list()).rss.url, rssUrls[0]);
      assert.deepEqual((await list()).rss.additionalUrls, rssUrls.slice(1));
      assert.equal(
        (await upload([{ ...replacement, rssUrl: null }], "replace")).status,
        200,
      );
      assert.equal((await list()).rss.url, null);
      await db.mediaDomain.delete({ where: { domain } });
    },
  );

  await t.test(
    "RSS proxy settings hide credentials and traffic is grouped by route",
    async () => {
      const settings = {
        host: "proxy.example.org",
        mode: "direct_then_proxy",
        protocol: "http",
        username: "test",
        password: "example-proxy-password",
        firstPort: 10000,
        lastPort: 10999,
        attempts: 2,
        cooldownSeconds: 120,
        timeoutMs: 6000,
        rotation: "domain",
      };
      const initial = await request("admin/rss/proxy", "GET", cookie);
      assert.equal((await initial.json()).mode, "direct");
      const result = await request("admin/rss/proxy", "PUT", cookie, settings);
      assert.equal(result.status, 200);
      const saved = await result.json();
      assert.equal(saved.hasPassword, true);
      assert.equal(saved.password, undefined);
      assert.equal(saved.mode, "direct_then_proxy");
      assert.equal(
        (
          await request("admin/rss/feeds/test", "POST", cookie, {
            url: "http://127.0.0.1/feed",
            route: "direct",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request("admin/rss/feeds/test", "POST", cookie, {
            url: "https://news.example.org/feed",
            route: "both",
            port: 11000,
          })
        ).status,
        400,
      );
      const controls = { ...settings, password: undefined };
      assert.equal(
        (
          await (
            await request("admin/rss/proxy", "PUT", cookie, controls)
          ).json()
        ).hasPassword,
        true,
      );
      const origin = "https://feeds.example.org";
      const direct = new MockAgent();
      direct.disableNetConnect();
      direct
        .get(origin)
        .intercept({ path: "/busy" })
        .reply(429, "", { headers: { "retry-after": "120" } });
      direct
        .get(origin)
        .intercept({ path: "/feed" })
        .replyWithError(
          Object.assign(new Error("network"), { code: "ECONNRESET" }),
        );
      direct
        .get(origin)
        .intercept({ path: "/next" })
        .replyWithError(
          Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
        );
      const attempts: number[] = [];
      const trafficRoutes: string[] = [];
      const scanner = createRssNetwork(db, process.env.DATABASE_URL!, {
        direct,
        proxy: (_settings, password, port) => {
          assert.equal(password, settings.password);
          const agent = new MockAgent();
          agent.disableNetConnect();
          attempts.push(port);
          if (port === 10000) {
            agent
              .get(origin)
              .intercept({ path: "/feed" })
              .replyWithError(new RssProxyFailure("RSS_PROXY_CONNECT"));
          } else {
            agent.get(origin).intercept({ path: "/feed" }).reply(200, "<rss/>");
            agent.get(origin).intercept({ path: "/next" }).reply(200, "<rss/>");
          }
          return {
            agent,
            close: async () => {
              agent.assertNoPendingInterceptors();
              await agent.close();
            },
          };
        },
      });
      const connection = await scanner.batch((route) =>
        trafficRoutes.push(route),
      );
      try {
        const feed = connection.request();
        const signal = new AbortController().signal;
        assert.equal((await feed(origin + "/busy", signal)).status, 429);
        assert.deepEqual(attempts, []);
        assert.equal((await feed(origin + "/feed", signal)).body, "<rss/>");
        assert.deepEqual(attempts, [10000, 10001]);
        assert.equal((await feed(origin + "/next", signal)).status, 200);
        assert.deepEqual(attempts, [10000, 10001]);
        assert.deepEqual(trafficRoutes, [
          "direct",
          "direct",
          "proxy",
          "proxy",
          "direct",
          "proxy",
        ]);
        direct.assertNoPendingInterceptors();
      } finally {
        await connection.close();
        await direct.close();
      }

      const changed = await request("admin/rss/proxy", "PUT", cookie, {
        ...controls,
        host: "another-proxy.example.org",
      });
      assert.equal(changed.status, 200);
      assert.equal((await changed.json()).hasPassword, false);

      const batch = rssTrafficBatch(db);
      const now = new Date();
      const response = {
        requests: 1,
        networkErrors: 0,
        requestBytes: 120,
        responseHeaders: 250,
        responseBody: 1000,
      };
      batch.track("direct", now, response);
      batch.track("proxy", now, response);
      batch.track("proxy", now, {
        ...response,
        networkErrors: 1,
        responseBody: 0,
      });
      await batch.save();
      try {
        const traffic = await request("admin/rss/traffic", "GET", cookie);
        assert.equal(traffic.status, 200);
        const days = await traffic.json();
        assert.equal(
          days.find((row: { route: string }) => row.route === "direct").bytes,
          1370,
        );
        assert.equal(
          days.find((row: { route: string }) => row.route === "proxy").requests,
          2,
        );
      } finally {
        await db.rssProxySettings.deleteMany();
        await db.rssTrafficDay.deleteMany();
      }
    },
  );

  await t.test(
    "Google News RSS uses the saved proxy even in direct mode and respects a 429",
    async () => {
      const google = new URL(
        "https://news.google.com/rss/search?q=site%3Abdnews24.com&hl=en-US&gl=US&ceid=US%3Aen",
      );
      const googlePath = google.pathname + google.search;
      const origin = "https://feeds.example.org";
      const redirect = { headers: { location: google.href } };
      const direct = new MockAgent();
      const proxy = new MockAgent();
      direct.disableNetConnect();
      proxy.disableNetConnect();
      direct
        .get(origin)
        .intercept({ path: "/redirect" })
        .reply(302, "", redirect);
      proxy
        .get(origin)
        .intercept({ path: "/redirect" })
        .reply(302, "", redirect);
      proxy
        .get(google.origin)
        .intercept({ path: googlePath })
        .reply(429, "", {
          headers: { "retry-after": "120" },
        });
      proxy
        .get(google.origin)
        .intercept({ path: googlePath })
        .reply(200, "<rss/>");

      await db.rssProxySettings.create({
        data: { id: "rss", host: "proxy.example.org", mode: "direct" },
      });
      await db.rssBrowserSettings.create({
        data: { id: "rss", enabled: true },
      });
      const ports: number[] = [];
      const routes: string[] = [];
      const network = createRssNetwork(db, process.env.DATABASE_URL!, {
        direct,
        browser: async () =>
          assert.fail("Google News must not be queued for a browser"),
        proxy: (_settings, _password, port) => {
          ports.push(port);
          return { agent: proxy, close: async () => proxy.close() };
        },
      });
      const connection = await network.batch((route) => routes.push(route));
      try {
        const feed = connection.request({
          domain: "feeds.example.org",
          url: null,
          additionalUrls: [],
        });
        const signal = new AbortController().signal;
        const limited = await feed(google.href, signal);
        assert.equal(limited.status, 429);
        assert.ok(limited.retryAt && +limited.retryAt > Date.now());
        assert.deepEqual(ports, [10000]);
        assert.deepEqual(routes, ["proxy"]);
        const redirected = await feed(origin + "/redirect", signal);
        assert.equal(redirected.status, 200);
        assert.equal(redirected.url, google.href);
        assert.deepEqual(routes, ["proxy", "direct", "proxy", "proxy"]);
        direct.assertNoPendingInterceptors();
        proxy.assertNoPendingInterceptors();
      } finally {
        await connection.close();
        await direct.close();
        await db.rssBrowserSettings.deleteMany();
        await db.rssProxySettings.deleteMany();
      }
    },
  );

  await t.test(
    "RSS falls back through authorized browsers before proxy and isolates manual test traffic",
    async (fixture) => {
      const lookup = dns.lookup;
      fixture.mock.method(dns, "lookup", ((
        hostname: string,
        ...args: unknown[]
      ) => {
        if (["rss-probe.example.org", "news.google.com"].includes(hostname))
          return Promise.resolve([{ address: "93.184.215.14", family: 4 }]);
        if (hostname === "private-probe.example.org")
          return Promise.resolve([{ address: "127.0.0.1", family: 4 }]);
        return Reflect.apply(lookup, dns, [hostname, ...args]);
      }) as typeof dns.lookup);
      const probe = (url: string, route = "extension") =>
        request("admin/rss/feeds/test", "POST", cookie, { url, route });

      const owner = await db.user.findUniqueOrThrow({
        where: { email: root.email },
      });
      const bearer = "grm_" + randomToken();
      const token = await db.apiToken.create({
        data: {
          userId: owner.id,
          name: "RSS browser fixture",
          scopes: ["companion.connect"],
          tokenHash: tokenHash(bearer),
          expiresAt: new Date(Date.now() + 120_000),
        },
      });
      const clientId = randomUUID();
      async function pulse(
        device: string,
        result?: Record<string, unknown>,
        version = "0.5.5",
      ) {
        const response = await fetch(
          base + "/api/v1/companion/v1/extension/rss/pulse",
          {
            method: "POST",
            headers: {
              Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
              Authorization: "Bearer " + bearer,
              "X-GRM-Extension-Version": version,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              clientId: device,
              ...(result && { result }),
            }),
          },
        );
        assert.equal(response.status, 200);
        return response.json();
      }
      const source = {
        domain: "feeds.example.org",
        url: "https://feeds.example.org/feed.xml",
        additionalUrls: [],
      };
      const proxyHost = "proxy.example.org";
      const direct = new MockAgent();
      direct.disableNetConnect();
      const upstream = direct.get("https://feeds.example.org");
      const fail = () =>
        Object.assign(new Error("network"), { code: "ECONNRESET" });
      upstream.intercept({ path: "/feed.xml" }).replyWithError(fail());
      upstream.intercept({ path: "/fallback.xml" }).replyWithError(fail());
      upstream
        .intercept({ path: "/busy" })
        .reply(429, "", { headers: { "retry-after": "120" } });
      const trace: string[] = [];
      const network = createRssNetwork(db, process.env.DATABASE_URL!, {
        direct,
        browser: (database, policy, source, url, signal, validators) => {
          trace.push("browser");
          return fetchRssInBrowser(
            database,
            policy,
            source,
            url,
            signal,
            validators,
            async () => [{ address: "93.184.215.14", family: 4 }],
          );
        },
        proxy: (_settings, _password, port) => {
          trace.push("proxy:" + port);
          const agent = new MockAgent();
          agent.disableNetConnect();
          agent
            .get("https://feeds.example.org")
            .intercept({ path: "/fallback.xml" })
            .reply(200, "<rss/>");
          return {
            agent,
            close: async () => {
              agent.assertNoPendingInterceptors();
              await agent.close();
            },
          };
        },
      });
      const abort = new AbortController();
      try {
        assert.equal((await pulse(clientId)).enabled, false);
        const comparison = await probe(
          "https://private-probe.example.org/feed.xml",
          "all",
        );
        assert.equal(comparison.status, 200);
        const cards = await comparison.json();
        assert.deepEqual(
          cards.map(({ route }: { route: string }) => route),
          ["direct", "extension", "proxy"],
        );
        assert.equal(cards[1].error, "RSS_BROWSER_DISABLED");
        assert.equal(cards[2].error, "RSS_PROXY_UNAVAILABLE");
        const googleUrl =
          "https://news.google.com/rss/search?q=site%3Abdnews24.com&hl=en-US&gl=US&ceid=US%3Aen";
        for (const route of ["extension", "all"]) {
          const googleCheck = await probe(googleUrl, route);
          assert.equal(googleCheck.status, 200);
          const results = await googleCheck.json();
          assert.deepEqual(
            results.map(({ route }: { route: string }) => route),
            ["proxy"],
          );
          assert.equal(results[0].error, "RSS_PROXY_UNAVAILABLE");
        }

        assert.equal(
          (
            await request("admin/rss/browser", "PUT", cookie, {
              ...rssBrowserDefaults,
              enabled: true,
              perAccount: 1,
              maxKiB: 512,
            })
          ).status,
          200,
        );
        assert.equal((await pulse(clientId)).enabled, false);
        const offline = await probe("https://rss-probe.example.org/feed.xml");
        assert.equal(offline.status, 200);
        assert.equal((await offline.json())[0].error, "RSS_BROWSER_OFFLINE");
        const accountPath = "admin/rss/browser/users/" + owner.id;
        assert.equal(
          (await request(accountPath, "PUT", cookie, { enabled: true })).status,
          200,
        );
        assert.equal(
          (await pulse(clientId, undefined, "0.5.4")).enabled,
          false,
        );
        assert.equal((await pulse(clientId)).enabled, true);
        assert.equal(
          (await (await request("admin/rss/browser", "GET", cookie)).json())
            .online,
          1,
        );
        await db.rssProxySettings.create({
          data: { id: "rss", host: proxyHost, mode: "direct_then_proxy" },
        });

        const connection = await network.batch((route) => trace.push(route));
        try {
          const feed = connection.request(source);
          const delivery = feed(source.url, abort.signal);
          const observer = delivery.catch(() => null);
          let claimed;
          for (let attempt = 0; attempt < 12 && !claimed; attempt++) {
            claimed = (await pulse(clientId)).job;
            if (!claimed) await delay(100);
          }
          assert.ok(claimed);
          assert.equal(claimed.url, source.url);
          const extra = await db.rssBrowserJob.create({
            data: {
              url: source.url,
              maxBytes: 64 * 1024,
              expiresAt: new Date(Date.now() + 5000),
            },
          });
          assert.equal((await pulse(randomUUID())).job, undefined);
          await db.rssBrowserJob.delete({ where: { id: extra.id } });
          const xml =
            "<rss><channel><title>" +
            "a".repeat(145_000) +
            "</title></channel></rss>";
          const result = {
            jobId: claimed.id,
            leaseId: claimed.leaseId,
            status: 200,
            body: Buffer.from(xml).toString("base64"),
            contentType: "application/rss+xml",
            etag: null,
            lastModified: null,
            links: "",
            retryAfter: null,
            headerBytes: 120,
            responseBytes: 925,
          };
          await pulse(randomUUID(), result);
          assert.equal(
            (
              await db.rssBrowserJob.findUniqueOrThrow({
                where: { id: claimed.id },
              })
            ).completedAt,
            null,
          );
          await pulse(clientId, result);
          await pulse(clientId, result);
          assert.equal((await observer)?.body, xml);
          assert.deepEqual(trace, ["direct", "browser"]);
          const summary = await (
            await request("admin/rss/traffic", "GET", cookie)
          ).json();
          assert.equal(
            summary.find((row: { route: string }) => row.route === "extension")
              ?.requests,
            1,
          );

          const unsafe = await probe(
            "https://rss-probe.example.org/feed.xml?token=private",
          );
          assert.equal(unsafe.status, 200);
          assert.equal(
            (await unsafe.json())[0].error,
            "RSS_BROWSER_UNSUPPORTED_URL",
          );
          const privateDns = await probe(
            "https://private-probe.example.org/feed.xml",
          );
          assert.equal(privateDns.status, 200);
          assert.equal((await privateDns.json())[0].error, "RSS_BROWSER_DNS");

          const probeUrl = "https://rss-probe.example.org/feed.xml";
          const pendingProbe = probe(probeUrl);
          let probeJob;
          for (let attempt = 0; attempt < 12 && !probeJob; attempt++) {
            probeJob = (await pulse(clientId)).job;
            if (!probeJob) await delay(100);
          }
          assert.ok(probeJob);
          assert.equal(probeJob.url, probeUrl);
          assert.equal(
            (
              await db.rssBrowserJob.findUniqueOrThrow({
                where: { id: probeJob.id },
              })
            ).manualCheck,
            true,
          );
          const probeXml =
            "<rss><channel><item><title>Browser RSS preview</title><link>https://rss-probe.example.org/item</link></item></channel></rss>";
          await pulse(clientId, {
            ...result,
            jobId: probeJob.id,
            leaseId: probeJob.leaseId,
            body: Buffer.from(probeXml).toString("base64"),
          });
          const manual = await pendingProbe;
          assert.equal(manual.status, 200);
          const [parsed] = await manual.json();
          assert.equal(parsed.route, "extension");
          assert.equal(parsed.status, 200);
          assert.equal(parsed.finalUrl, probeUrl);
          assert.equal(parsed.items, 1);
          assert.deepEqual(parsed.titles, ["Browser RSS preview"]);
          assert.equal(parsed.error, null);

          const obsolete = await db.rssBrowserJob.create({
            data: {
              url: googleUrl,
              maxBytes: 64 * 1024,
              manualCheck: true,
              expiresAt: new Date(Date.now() + 10_000),
            },
          });
          assert.equal(
            (await pulse(clientId, undefined, requiredReportExtensionVersion))
              .job,
            undefined,
          );
          assert.equal(
            (
              await db.rssBrowserJob.findUniqueOrThrow({
                where: { id: obsolete.id },
              })
            ).leaseId,
            null,
          );
          await db.rssBrowserJob.delete({ where: { id: obsolete.id } });

          const afterProbe = await (
            await request("admin/rss/traffic", "GET", cookie)
          ).json();
          assert.deepEqual(afterProbe, summary);

          assert.equal(
            (await feed("https://feeds.example.org/busy", abort.signal)).status,
            429,
          );
          assert.deepEqual(trace, ["direct", "browser", "direct"]);
          await request(accountPath, "PUT", cookie, { enabled: false });
          assert.equal((await pulse(clientId)).enabled, false);
          assert.equal(
            (await feed("https://feeds.example.org/fallback.xml", abort.signal))
              .body,
            "<rss/>",
          );
          assert.deepEqual(trace.slice(-4), [
            "direct",
            "browser",
            "proxy:10000",
            "proxy",
          ]);
        } finally {
          abort.abort();
          await connection.close();
        }
        direct.assertNoPendingInterceptors();
      } finally {
        await direct.close();
        await db.user.update({
          where: { id: owner.id },
          data: { rssBrowserEnabled: null },
        });
        await db.apiToken.delete({ where: { id: token.id } });
        await db.rssBrowserJob.deleteMany();
        await db.rssBrowserSettings.deleteMany();
        await db.rssProxySettings.deleteMany();
        await db.rssTrafficDay.deleteMany({ where: { route: "extension" } });
      }
    },
  );

  await t.test(
    "RSS scans multiple feeds and uses the public aggregator only for unavailable feeds",
    async () => {
      const domain = "multi-feed.example.org";
      const url = "https://" + domain;
      const feeds = [url + "/live.xml", url + "/missing.xml"];
      const previous = await db.rssSettings.findUniqueOrThrow({
        where: { id: "rss" },
      });
      await db.rssSettings.update({
        where: { id: "rss" },
        data: { enabled: true, aggregatorFallback: true },
      });
      await db.mediaDomain.create({
        data: { domain, country: "BO", kind: "media" },
      });
      try {
        assert.equal(
          (
            await request("admin/rss/feeds/" + domain, "PUT", cookie, {
              enabled: true,
              urls: feeds,
            })
          ).status,
          200,
        );
        // Prioritize this fixture in the domain scanner's bounded queue.
        await db.rssFeed.update({
          where: { domain },
          data: { nextAt: new Date(0) },
        });
        const requested: string[] = [];
        await refreshRss(db, new AbortController().signal, async (address) => {
          requested.push(address);
          const baseResponse = {
            url: address,
            links: "",
            etag: null,
            lastModified: null,
            retryAt: null,
          };
          if (address === feeds[0])
            return {
              ...baseResponse,
              status: 200,
              body:
                "<rss><channel><item><title>Direct article</title><link>" +
                url +
                "/direct</link></item></channel></rss>",
            };
          if (address.startsWith("https://feedly.com/v3/search/feeds"))
            return {
              ...baseResponse,
              status: 200,
              body: JSON.stringify({ results: [] }),
            };
          if (
            address.startsWith("https://feedly.com/v3/streams/contents") &&
            new URL(address).searchParams.get("streamId") === "feed/" + feeds[1]
          )
            return {
              ...baseResponse,
              status: 200,
              body: JSON.stringify({
                items: [
                  {
                    title: "Cached in aggregator",
                    originId: url + "/cached",
                    published: Date.now() - 10_000,
                  },
                  {
                    title: "Another publisher",
                    originId: "https://other.example.net/cached",
                  },
                ],
              }),
            };
          return { ...baseResponse, status: 404, body: "" };
        });
        for (const feed of feeds) assert.ok(requested.includes(feed));
        assert.equal(
          requested.some((address) =>
            address.includes(encodeURIComponent("feed/" + feeds[0])),
          ),
          false,
        );
        const saved = await db.rssFeed.findUniqueOrThrow({ where: { domain } });
        assert.equal(saved.usingAggregator, true);
        assert.deepEqual(saved.endpointErrors, { [feeds[1]]: "HTTP_404" });
        assert.deepEqual(
          (
            await db.rssArticle.findMany({
              where: { domain },
              orderBy: { url: "asc" },
            })
          ).map(({ url }) => url),
          [url + "/cached", url + "/direct"],
        );
      } finally {
        await db.mediaDomain.delete({ where: { domain } });
        await db.rssSettings.update({
          where: { id: "rss" },
          data: {
            enabled: previous.enabled,
            aggregatorFallback: previous.aggregatorFallback,
          },
        });
      }
    },
  );

  await t.test(
    "RSS discovers Google News articles for a feedless publisher and filters them by publisher in reports",
    async () => {
      const domain = "google-fallback.example.org";
      const wrapper = "https://news.google.com/rss/articles/CBMiTest";
      const published = new Date(Date.now() - 3000).toUTCString();
      const previous = await db.rssSettings.findUniqueOrThrow({
        where: { id: "rss" },
      });
      assert.equal(previous.googleNewsPeriod, "1d");
      const savedSettings = await request("admin/rss", "PUT", cookie, {
        enabled: true,
        aggregatorFallback: true,
        retentionDays: 3,
        intervalMins: previous.intervalMins,
        timezone: previous.timezone,
        googleNewsPeriod: "6h",
      });
      assert.equal(savedSettings.status, 200);
      assert.equal((await savedSettings.json()).googleNewsPeriod, "6h");
      await db.mediaDomain.create({
        data: {
          domain,
          country: "BO",
          kind: "media",
          rss: { create: { nextAt: new Date(0) } },
        },
      });
      try {
        const requested: URL[] = [];
        await refreshRss(db, new AbortController().signal, async (address) => {
          const target = new URL(address);
          requested.push(target);
          const google = target.hostname === "news.google.com";
          return {
            url: address,
            status: google ? 200 : 404,
            body: google
              ? `<rss><channel>
                <item><title>Zirconium mining</title><link>${wrapper}</link><pubDate>${published}</pubDate><source url="https://news.${domain}">Publisher</source></item>
                <item><title>Zirconium elsewhere</title><link>${wrapper}2</link><pubDate>${published}</pubDate><source url="https://${domain}.example.net">Other</source></item>
                <item><title>Zirconium with unsafe link</title><link>https://unrelated.example.net/article</link><source url="https://${domain}">Publisher</source></item>
              </channel></rss>`
              : "",
            links: "",
            etag: null,
            lastModified: null,
            retryAt: null,
          };
        });
        const firstOfficialRequest = requested.findIndex(
          ({ hostname }) => hostname === domain,
        );
        const googleIndex = requested.findIndex(
          ({ hostname }) => hostname === "news.google.com",
        );
        assert.ok(
          firstOfficialRequest >= 0 && googleIndex > firstOfficialRequest,
        );
        const google = requested[googleIndex];
        assert.equal(
          google.searchParams.get("q"),
          "site:" + domain + " when:6h",
        );
        assert.equal(google.searchParams.get("hl"), "es-419");
        assert.equal(google.searchParams.get("ceid"), "US:es-419");
        assert.ok(!requested.some(({ hostname }) => hostname === "feedly.com"));

        const saved = await db.rssFeed.findUniqueOrThrow({ where: { domain } });
        assert.equal(saved.usingAggregator, true);
        assert.equal(saved.url, null);
        assert.equal(
          saved.endpointErrors &&
            (saved.endpointErrors as Record<string, unknown>).discovery,
          "FEED_NOT_FOUND",
        );
        assert.deepEqual(
          await db.rssArticle.findMany({
            where: { domain },
            select: { url: true },
          }),
          [{ url: wrapper }],
        );
        const config = collectionRequest.parse({
          region: "BO",
          mode: "google_api",
          period: "day",
          queries: [{ text: "zirconium site:" + domain, groupId: null }],
          allowedDomains: [domain],
        });
        const articles = await collectRssReportItems(db, config, new Date());
        const report = compileReport(
          "Publisher",
          config,
          [],
          new Date(),
          secret,
          articles,
        );
        assert.equal(report.content.entries.length, 1);
        assert.equal(report.content.entries[0].url, wrapper);
        assert.equal(report.content.entries[0].publisherDomain, domain);
        assert.equal(report.content.entries[0].media?.country, "BO");
        assert.match(renderReport(report.content), /через Google Новости/);
      } finally {
        await db.mediaDomain.delete({ where: { domain } });
        await db.rssSettings.update({
          where: { id: "rss" },
          data: {
            enabled: previous.enabled,
            retentionDays: previous.retentionDays,
            googleNewsPeriod: previous.googleNewsPeriod,
            aggregatorFallback: previous.aggregatorFallback,
          },
        });
      }
    },
  );

  await t.test(
    "GDELT scans minute files and includes matching media in reports by country",
    async () => {
      const config = {
        name: "Web NGrams profile",
        region: "BO",
        queryGroups: [
          { id: "gdelt", name: "Web NGrams", queries: ["zirconium"] },
        ],
        rssKeywords: ["neodymium"],
        importantKeywords: ["ytterbium"],
      };
      const profileResponse = await request("profiles", "POST", cookie, {
        config,
      });
      assert.equal(profileResponse.status, 201);
      const profile = await profileResponse.json();
      const known = "gdelt-known.example.org";
      const discovered = "gdelt-discovered.bo";
      const endpoint = "admin/rss";
      const previous = (await (await request(endpoint, "GET", cookie)).json())
        .settings;
      const settings = {
        enabled: previous.enabled,
        retentionDays: previous.retentionDays,
        timezone: previous.timezone,
        intervalMins: previous.intervalMins,
        aggregatorFallback: previous.aggregatorFallback,
      };
      await db.mediaDomain.create({
        data: { domain: known, country: "BO", kind: "media" },
      });
      try {
        assert.equal(
          (
            await request(endpoint, "PUT", cookie, {
              ...settings,
              gdeltEnabled: true,
            })
          ).status,
          200,
        );
        const now = new Date();
        const minute = new Date(
          Math.floor((Date.now() - 10 * 60_000) / 60_000) * 60_000,
        );
        await db.gdeltMonitor.create({
          data: { id: gdeltMonitorId, nextMinute: minute, nextAt: new Date(0) },
        });
        function record(domain: string, slug: string, ngram: string, type = 1) {
          return {
            type,
            pos: 0,
            url: "https://" + domain + "/" + slug,
            ngram,
            pre: "",
            post: "",
          };
        }
        const rows = [
          record(known, "regular-query", "zirconium"),
          record(known, "rss-query", "neodymium"),
          record(discovered, "important-query", "ytterbium"),
          record(discovered, "unrelated", "irrelevant"),
          record("gdelt-unknown.example.org", "no-country", "ytterbium"),
          record("gdelt-unlisted.bo", "unrelated", "irrelevant"),
          record("pinterest.com.br", "social-media", "ytterbium"),
          record("gdelt-inactive-country.de", "inactive", "ytterbium"),
        ];
        const signal = new AbortController().signal;
        await refreshGdelt(
          db,
          signal,
          async (url) => {
            assert.equal(url, gdeltFile(minute));
            return new Response(
              Uint8Array.from(
                gzipSync(rows.map((row) => JSON.stringify(row)).join("\n")),
              ),
            );
          },
          async () => {
            throw new Error("publisher page unavailable");
          },
          now,
        );
        const check = await db.gdeltMonitor.findUniqueOrThrow({
          where: { id: gdeltMonitorId },
        });
        assert.equal(check.lastError, null);
        assert.equal(check.files, 1);
        assert.equal(check.lastMatches, 3);
        assert.equal(check.lastDomains, 1);
        assert.equal(
          (
            await db.mediaDomain.findUniqueOrThrow({
              where: { domain: discovered },
            })
          ).country,
          "BO",
        );
        assert.equal(
          await db.mediaDomain.count({
            where: {
              domain: {
                in: [
                  "gdelt-unknown.example.org",
                  "gdelt-unlisted.bo",
                  "pinterest.com.br",
                  "gdelt-inactive-country.de",
                ],
              },
            },
          }),
          0,
        );
        const reportConfig = {
          ...collectionRequest.parse({
            region: "BO",
            mode: "google_api",
            period: "day",
            queries: [{ text: "zirconium", groupId: null }],
          }),
          rssKeywords: config.rssKeywords,
          gdeltKeywords: config.importantKeywords,
        };
        const items = await collectRssReportItems(db, reportConfig, now);
        assert.deepEqual(
          items
            .filter(({ source }) => source === "gdelt")
            .map(({ queryIndexes }) => queryIndexes[0])
            .sort(),
          [0, 1, 2],
        );
        const compiled = compileReport(
          config.name,
          reportConfig,
          [],
          now,
          "",
          items,
        );
        assert.equal(compiled.summary.gdeltLinks, 3);
        assert.match(renderReport(compiled.content), /GDELT Web NGrams/);
        const other = await collectRssReportItems(
          db,
          { ...reportConfig, region: "BR" },
          now,
        );
        assert.equal(
          other.some(({ source }) => source === "gdelt"),
          false,
        );
        const status = await (
          await request(endpoint + "/status", "GET", cookie)
        ).json();
        assert.equal(status.gdelt.articles, 3);
        assert.equal(status.gdelt.progress.files, 1);
      } finally {
        await db.gdeltMonitor.deleteMany({ where: { id: gdeltMonitorId } });
        await db.mediaDomain.deleteMany({
          where: { domain: { in: [known, discovered] } },
        });
        await request(endpoint, "PUT", cookie, {
          ...settings,
          gdeltEnabled: previous.gdeltEnabled,
        });
        await request("profiles/" + profile.id, "DELETE", cookie);
      }
    },
  );

  await t.test(
    "GDELT defers an interrupted minute without blocking newer files and retries it later",
    async () => {
      const step = 60_000;
      const now = new Date(Math.floor(Date.now() / step) * step);
      const cutoff = new Date(+now - 86_400_000);
      const minute = new Date(+now - 12 * step);
      await db.gdeltMonitor.create({
        data: { id: gdeltMonitorId, nextMinute: minute, nextAt: now },
      });
      const read = () =>
        db.gdeltMonitor.findUniqueOrThrow({ where: { id: gdeltMonitorId } });
      const at = (delta: number) => new Date(+now + delta * step);
      try {
        const blocked = await claimGdeltFile(db, now, cutoff);
        assert.ok(blocked);
        assert.deepEqual(blocked.minute, minute);
        await finishGdeltFile(
          db,
          blocked,
          { kind: "error", error: "FILE_TIMEOUT" },
          now,
        );
        const deferred = await db.gdeltRetryFile.findUniqueOrThrow({
          where: { minute },
        });
        assert.deepEqual(deferred.nextAt, at(5));
        assert.deepEqual((await read()).nextMinute, at(-11));

        const newer = await claimGdeltFile(db, now, cutoff);
        assert.ok(newer);
        assert.deepEqual(newer.minute, at(-11));
        await finishGdeltFile(
          db,
          newer,
          { kind: "success", matches: 3, domains: 0 },
          now,
        );
        const state = await read();
        assert.deepEqual(state.lastFileMinute, at(-11));
        assert.deepEqual(state.processedAt, now);
        assert.deepEqual(state.lastFailedMinute, minute);
        const status = await (
          await request("admin/rss/status", "GET", cookie)
        ).json();
        assert.equal(status.gdelt.deferred, 1);
        assert.equal(status.gdelt.progress.lastError, "FILE_TIMEOUT");

        const abandoned = await claimGdeltFile(db, now, cutoff);
        assert.ok(abandoned);
        const next = await claimGdeltFile(db, at(5), cutoff);
        assert.ok(next);
        assert.deepEqual(next.minute, at(-9));
        assert.equal(
          (
            await db.gdeltRetryFile.findUniqueOrThrow({
              where: { minute: abandoned.minute },
            })
          ).error,
          "WORKER_INTERRUPTED",
        );
        await finishGdeltFile(
          db,
          abandoned,
          { kind: "success", matches: 99, domains: 0 },
          at(5),
        );
        assert.equal((await read()).files, 1);
        await finishGdeltFile(db, next, { kind: "missing" }, at(5));
        for (let offset = -8; offset <= -5; offset++) {
          const current = await claimGdeltFile(db, at(5), cutoff);
          assert.ok(current);
          assert.deepEqual(current.minute, at(offset));
          await finishGdeltFile(db, current, { kind: "missing" }, at(5));
        }
        const retry = await claimGdeltFile(db, at(5), cutoff);
        assert.ok(retry?.retry);
        assert.deepEqual(retry.minute, minute);
        await finishGdeltFile(
          db,
          retry,
          { kind: "success", matches: 2, domains: 0 },
          at(5),
        );
        assert.deepEqual((await read()).nextMinute, at(-4));
        assert.equal(await db.gdeltRetryFile.count(), 1);
      } finally {
        await db.gdeltRetryFile.deleteMany();
        await db.gdeltMonitor.deleteMany({ where: { id: gdeltMonitorId } });
      }
    },
  );

  await t.test(
    "articles reach the correct global report across countries or within a personal search's profile without copying private queries",
    () => testCrossCountryRouting(db, root.email),
  );

  await t.test(
    "ChatInfinity can be configured without an API key",
    async () => {
      const admin = "admin/media-regionality";
      const input = {
        name: "Guest ChatInfinity fixture",
        kind: "chatinfinity",
        endpoint: "",
        model: "fixture-chat",
        enabled: false,
        viaProxy: false,
        priority: 10,
      };
      const created = await request(
        admin + "/providers",
        "POST",
        cookie,
        input,
      );
      assert.equal(created.status, 201);
      const provider = await created.json();
      assert.equal(provider.hasApiKey, false);
      assert.equal(provider.viaProxy, true);
      assert.equal(
        provider.endpoint,
        "https://api.chatinfinity.com.au/chat/reliable",
      );
      const id = provider.id;
      async function edit(apiKey: string | null, hasApiKey: boolean) {
        const response = await request(
          admin + "/providers/" + id,
          "PUT",
          cookie,
          {
            ...input,
            apiKey,
          },
        );
        assert.equal(response.status, 200);
        const saved = await response.json();
        assert.equal(saved.hasApiKey, hasApiKey);
        assert.equal(Object.hasOwn(saved, "secret"), false);
      }
      await edit("test-optional-key", true);
      await edit("", true);
      await edit(null, false);
      assert.equal(
        (await db.mediaProvider.findUniqueOrThrow({ where: { id } })).secret,
        null,
      );
      const settings = await (await request(admin, "GET", cookie)).json();
      assert.equal(
        settings.providers.find((row: { id: string }) => row.id === id)
          ?.hasApiKey,
        false,
      );
      const compatible = await request(admin + "/providers", "POST", cookie, {
        ...input,
        kind: "compatible",
        endpoint: "https://chat.example.test/v1/chat/completions",
      });
      assert.equal(compatible.status, 400);
      assert.equal((await request(admin + "/requests", "GET")).status, 401);
      const testPath = admin + "/providers/" + id + "/test";
      const response = await request(testPath, "POST", cookie);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).error, "PROXY_REQUIRED");
      const before = new Date(Date.now() + 60_000);
      await db.mediaProvider.update({
        where: { id },
        data: { lastError: "HTTP_401", nextAt: before },
      });
      const repeated = await (await request(testPath, "POST", cookie)).json();
      assert.equal(repeated.error, "PROXY_REQUIRED");
      assert.equal(repeated.retryAt, undefined);
      await db.mediaProvider.update({
        where: { id },
        data: { lastError: "HTTP_429", nextAt: before },
      });
      const limited = await (await request(testPath, "POST", cookie)).json();
      assert.equal(limited.error, "HTTP_429");
      assert.equal(limited.retryAt, before.toISOString());
      assert.equal(
        (await request(admin + "/providers/" + id, "DELETE")).status,
        401,
      );
      assert.equal(
        (await request(admin + "/providers/" + id, "DELETE", cookie)).status,
        204,
      );
      assert.equal((await request(testPath, "POST", cookie)).status, 404);
      const log = await (
        await request(admin + "/requests?provider=" + id, "GET", cookie)
      ).json();
      assert.equal(log.items.length, 2);
      assert.equal(log.items[0].origin, "test");
      assert.equal(log.items[0].usingKey, false);
      assert.equal(log.items[0].error, "PROXY_REQUIRED");
      assert.ok(log.items[0].finishedAt);
    },
  );

  await t.test(
    "old reports infer national zones locally and send only eligible domains to the chat API",
    async () => {
      const job = await generate("region-fixture", "google_api", 1);
      assert.ok(await startTask(db, job.taskId, 1));
      await finishTask(db, job.taskId, 1, {
        kind: "success",
        content: {
          entries: [
            "https://www.bolivia.example.org/1",
            "https://x.com/person/status/1",
            "https://pinterest.com.br/pin/1",
            "https://new.example.org/story",
            "https://news-fixture.com.br/story",
            "https://municipality.example.org/story",
            "https://association.example.org/story",
            "https://news-fixture.example.net/story",
          ].map((url) => ({ url, sources: [] })),
        },
      });
      const version = await db.reportVersion.findUniqueOrThrow({
        where: { taskId: job.taskId },
      });
      assert.equal(version.mediaEnabled, false);
      const report = "reports/" + version.id;
      const admin = "admin/media-regionality";
      assert.equal(
        (
          await request(admin + "/cache/bolivia.example.org", "PUT", cookie, {
            country: "BO",
            kind: "media",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request(admin + "/cache/x.com", "PUT", cookie, {
            country: "BR",
            kind: "media",
          })
        ).status,
        400,
      );
      for (const [domain, country, kind] of [
        ["municipality.example.org", "BO", "other"],
        ["association.example.org", "BO", "unknown"],
        ["news-fixture.example.net", "UK", "media"],
      ]) {
        assert.equal(
          (
            await request(admin + "/cache/" + domain, "PUT", cookie, {
              country,
              kind,
            })
          ).status,
          200,
        );
      }
      async function filtered(mode: string, known?: string, country = "BO") {
        const response = await request(
          report +
            "/preview?items=25&mediaCountry=" +
            country +
            "&mediaFilter=" +
            mode +
            (known ? "&known=" + encodeURIComponent(known) : ""),
          "GET",
          cookie,
        );
        assert.equal(response.status, 200);
        return await response.json();
      }
      const media = await filtered("country");
      assert.equal(media.version.mediaEnabled, false);
      assert.equal(media.pageInfo.total, 3);
      assert.deepEqual(
        media.content.entries.map((entry: { media: unknown }) => entry.media),
        [
          { kind: "media", country: "BO" },
          { kind: "other", country: "BO" },
          { kind: "unknown", country: "BO" },
        ],
      );
      assert.deepEqual(
        (await filtered("country", undefined, "GB")).content.entries.map(
          (entry: { url: string }) => entry.url,
        ),
        ["https://news-fixture.example.net/story"],
      );
      assert.deepEqual(
        (await filtered("with_pending")).content.entries.map(
          (entry: { url: string }) => entry.url,
        ),
        [
          "https://www.bolivia.example.org/1",
          "https://new.example.org/story",
          "https://news-fixture.com.br/story",
          "https://municipality.example.org/story",
          "https://association.example.org/story",
        ],
      );
      assert.equal((await filtered("all")).pageInfo.total, 8);
      assert.equal(
        (
          await request(admin + "/cache/bolivia.example.org", "PUT", cookie, {
            country: "BR",
            kind: "media",
          })
        ).status,
        200,
      );
      const changed = await filtered("country", media.cursor);
      assert.notEqual(changed.cursor, media.cursor);
      assert.equal(changed.pageInfo.total, 2);
      assert.ok(changed.content);

      assert.equal(
        (
          await request(report + "/media-regionality", "PUT", cookie, {
            enabled: true,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request(admin, "PUT", cookie, {
            enabled: true,
            automatic: false,
            batchSize: 20,
            strategy: "available",
            proxyHost: "",
            proxyUser: "",
            proxyFirst: 10000,
            proxyLast: 10999,
          })
        ).status,
        200,
      );
      const databaseUrl = process.env.DATABASE_URL;
      assert.ok(databaseUrl);
      const stopBeforeProvider = startMediaRegionality(db, databaseUrl);
      try {
        for (let attempt = 0; attempt < 50; attempt++) {
          if (
            await db.mediaDomain.findUnique({
              where: { domain: "news-fixture.com.br" },
            })
          )
            break;
          await delay(50);
        }
        assert.equal(
          (
            await db.mediaDomain.findUniqueOrThrow({
              where: { domain: "news-fixture.com.br" },
            })
          ).country,
          "BR",
        );
        const page = await filtered("all");
        assert.equal(
          page.content.entries.find(
            ({ url }: { url: string }) =>
              url === "https://pinterest.com.br/pin/1",
          )?.media?.country ?? null,
          null,
        );
      } finally {
        await stopBeforeProvider();
      }
      await request(report + "/media-regionality", "PUT", cookie, {
        enabled: true,
      });
      const provider = await request(admin + "/providers", "POST", cookie, {
        name: "Fixture chat API",
        kind: "compatible",
        endpoint: "https://chat.example.test/v1/chat/completions",
        model: "fixture-chat",
        enabled: true,
        viaProxy: false,
        priority: 10,
        apiKey: "fixture-media-key",
      });
      assert.equal(provider.status, 201);
      const providerJson = await provider.text();
      assert.doesNotMatch(providerJson, /fixture-media-key/);
      const { id: providerId } = JSON.parse(providerJson);
      const previousDispatcher = getGlobalDispatcher();
      const mock = new MockAgent();
      mock.disableNetConnect();
      mock.enableNetConnect(new URL(base).host);
      let submitted: unknown;
      const simulatedReply = mock
        .get("https://chat.example.test")
        .intercept({ path: "/v1/chat/completions", method: "POST" })
        .reply(200, ({ body }) => {
          const { messages } = JSON.parse(String(body));
          assert.equal(messages.length, 1);
          const { requestId, items } = JSON.parse(
            messages[0].content.split("\n").at(-1),
          );
          submitted = items;
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    requestId,
                    items: [{ id: "1", kind: "media", country: "BO" }],
                  }),
                },
              },
            ],
          };
        });
      simulatedReply.times(2);
      setGlobalDispatcher(mock);
      const stopRegionality = startMediaRegionality(db, databaseUrl);
      try {
        for (let attempt = 0; attempt < 50; attempt++) {
          if (
            await db.mediaDomain.findUnique({
              where: { domain: "new.example.org" },
            })
          )
            break;
          await delay(50);
        }
        assert.deepEqual(submitted, [{ id: "1", domain: "new.example.org" }]);
        assert.equal(
          await db.mediaDomain.count({ where: { domain: "x.com" } }),
          0,
        );
        await stopRegionality();
        await db.mediaProvider.update({
          where: { id: providerId },
          data: { enabled: false },
        });
        const test = await request(
          admin + "/providers/" + providerId + "/test",
          "POST",
          cookie,
        );
        assert.equal(test.status, 200);
        const result = await test.json();
        assert.equal(result.ok, true);
        assert.deepEqual(result.answer, { kind: "media", country: "BO" });
        assert.deepEqual(submitted, [{ id: "1", domain: result.domain }]);
        mock.assertNoPendingInterceptors();
        const logs = await request(
          admin + "/requests?provider=" + providerId,
          "GET",
          cookie,
        );
        assert.equal(logs.status, 200);
        const body = await logs.text();
        assert.doesNotMatch(body, /fixture-media-key|new\.example\.org/);
        const { items } = JSON.parse(body);
        assert.deepEqual(
          items.map((row: { origin: string }) => row.origin),
          ["test", "report"],
        );
        assert.equal(items[0].id, result.requestId);
        assert.equal(items[0].error, null);
      } finally {
        await stopRegionality();
        setGlobalDispatcher(previousDispatcher);
        await mock.close();
        await db.mediaProvider.deleteMany({
          where: { name: "Fixture chat API" },
        });
      }
      assert.equal(await db.mediaDomainClaim.count(), 0);
      assert.deepEqual(
        (await filtered("country")).content.entries.map(
          (entry: { url: string }) => entry.url,
        ),
        [
          "https://new.example.org/story",
          "https://municipality.example.org/story",
          "https://association.example.org/story",
        ],
      );
    },
  );
}
