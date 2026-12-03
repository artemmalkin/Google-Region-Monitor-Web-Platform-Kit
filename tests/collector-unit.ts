import assert from "node:assert/strict";
import test from "node:test";
import {
  collectionPlan,
  collectionRequest,
  providerRequest,
  resultLanguageFilter,
} from "../packages/core/src/collection/plan";
import {
  isPublicIp,
  resolveGoogleGoto,
} from "../packages/core/src/collection/links";
import { parseProviderResult } from "../packages/core/src/collection/results";
import {
  compileReport,
  renderReport,
} from "../packages/core/src/collection/report";
import { twoCaptchaProvider } from "../packages/core/src/collection/provider";

const query = { text: "news site:example.com", groupId: "news" };
const config = collectionRequest.parse({
  mode: "combined",
  searchType: "web_news",
  maxPages: 2,
  withAi: true,
  region: "MX",
  interfaceLang: "es-419",
  resultLangs: ["es-419", "en"],
  queries: [query],
  allowedDomains: [".ar", "example.com"],
  excludedDomains: ["example.com"],
});
const plan = collectionPlan(config, 10)!;
const page = (link: string, title = "Readable headline") =>
  `<!doctype html><main id="search"><div class="g"><a href="${link}"><h3>${title}</h3></a><p class="VwiC3b">Report snippet</p></div></main>`;

test("collector plans distinct Web, News and Scrape operations from the immutable profile data", () => {
  assert.deepEqual(
    plan.map((item) => item.source),
    ["web", "news", "scrape", "scrape"],
  );
  assert.equal(collectionPlan(config, 3), null);
  const [web, news, first, second] = plan.map(providerRequest);
  assert.ok(web.task_type === "google_search");
  assert.equal(web.page_num, 2);
  assert.equal(web.with_ai, true);
  assert.equal(web.with_html, true);
  assert.ok(!new URL(web.url).searchParams.has("filter"));
  assert.equal(new URL(news.url).searchParams.get("udm"), "12");
  assert.equal("with_ai" in news, false);
  assert.equal(new URL(first.url).searchParams.get("filter"), "0");
  assert.equal(new URL(second.url).searchParams.get("start"), "10");
  assert.equal(new URL(first.url).searchParams.get("lr"), "lang_es|lang_en");
  assert.equal(
    resultLanguageFilter(["th", "vi", "en"]),
    "lang_th|lang_vi|lang_en",
  );
  assert.equal(resultLanguageFilter(["es", "bn"]), "");
});

test("collector gives direct addresses priority, fills HTML fallback pages and detects a blocked page", () => {
  const opaque = "https://www.google.com/goto?url=opaque";
  const parsed = parseProviderResult(plan[0], {
    status: "success",
    groups: {
      organic: {
        items: [
          {
            title: "Chile",
            url: opaque,
            target_url: "https://news.com.ar/item",
            page_position: { page: 1 },
          },
        ],
      },
    },
    html: [{ page: 2, html: page("https://example.com/fixture") }],
  });
  assert.equal(parsed.pages[0].items[0].url, "https://news.com.ar/item");
  assert.equal(parsed.pages[1].page, 2);
  assert.deepEqual(parsed.warnings, []);
  const blocked = parseProviderResult(plan[2], {
    status: "success",
    http_code: 200,
    body: '<form id="captcha-form">Google</form>',
  });
  assert.deepEqual(blocked.warnings, ["GOOGLE_BLOCKED"]);
  assert.equal(
    parseProviderResult(plan[2], {
      status: "success",
      http_code: 200,
      body:
        page("https://example.com") +
        '<script>const text="automated queries";</script>',
    }).pages.length,
    1,
  );
});

test("Google link resolver pins public addresses and keeps requests on Google's redirect endpoint", async () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "192.168.10.1",
    "169.254.169.254",
    "100.64.1.1",
    "::1",
    "::ffff:8.8.8.8",
    "fd00::1",
  ])
    assert.equal(isPublicIp(address), false, address);
  assert.equal(isPublicIp("8.8.8.8"), true);
  assert.equal(isPublicIp("2606:4700:4700::1111"), true);

  const traffic: { host: string; pinned: string }[] = [];
  const resolved = await resolveGoogleGoto(
    "https://www.google.com/goto?url=one",
    {
      addresses: async () => [{ address: "8.8.8.8", family: 4 }],
      location: async (target, pinned) => {
        traffic.push({ host: target.hostname, pinned: pinned.address });
        return target.searchParams.get("url") === "one"
          ? "/goto?url=two"
          : "https://example.com/article#tracking";
      },
    },
  );
  assert.equal(resolved, "https://example.com/article");
  assert.deepEqual(traffic, [
    { host: "www.google.com", pinned: "8.8.8.8" },
    { host: "www.google.com", pinned: "8.8.8.8" },
  ]);
  assert.equal(
    await resolveGoogleGoto("https://www.google.com/goto?url=one", {
      addresses: async (host) =>
        host === "www.google.com"
          ? [{ address: "8.8.8.8", family: 4 }]
          : [
              { address: "8.8.8.8", family: 4 },
              { address: "10.1.1.1", family: 4 },
            ],
      location: async () => "https://example.com/",
    }),
    null,
  );
  assert.equal(
    await resolveGoogleGoto("https://user@www.google.com/goto?url=one", {
      addresses: async () =>
        assert.fail("Credentials must be rejected before lookup"),
      location: async () => assert.fail("Request must not be sent"),
    }),
    null,
  );
});

test("collector filters after redirect resolution, merges origins and escapes offline HTML", async () => {
  const opaque = "https://www.google.com/goto?url=final";
  const evil = "<script>alert(1)</script>";
  const web = parseProviderResult(plan[0], {
    status: "success",
    groups: {
      organic: {
        items: [
          { title: evil, url: opaque },
          { title: "Excluded", url: "https://sub.example.com/article" },
          { title: "Also excluded", url: "https://example.net/article" },
        ],
      },
    },
  });
  const scrape = parseProviderResult(plan[2], {
    status: "success",
    http_code: 200,
    body: page("https://press.com.ar/article"),
  });
  const compiled = await compileReport(
    evil,
    config,
    [
      { operation: plan[0], result: web, errorCode: null },
      { operation: plan[2], result: scrape, errorCode: null },
    ],
    new Date(),
    async (url) => {
      assert.equal(url, opaque);
      return "https://press.com.ar/article";
    },
  );
  assert.equal(compiled.summary.filtered, 2);
  assert.equal(compiled.summary.links, 1);
  assert.deepEqual(
    compiled.content.entries[0].sources.map((item) => item.source),
    ["web", "scrape"],
  );
  const html = renderReport(compiled.content);
  assert.ok(!html.includes("<script>"));
  assert.match(html, /&lt;script&gt;/);
  assert.ok(!html.includes(opaque));
  assert.match(html, /href="https:\/\/press\.com\.ar\/article"/);
});

test("provider distinguishes explicit overload, unknown POST outcomes and authorized creation", async () => {
  const responses = [
    new Response(
      JSON.stringify({ status: "error", error: "Service overloaded" }),
      { status: 503, headers: { "Retry-After": "9" } },
    ),
    new Response(
      JSON.stringify({ status: "error", error: "generic gateway error" }),
      { status: 503 },
    ),
    new Response(JSON.stringify({ status: "pending" }), {
      status: 408,
      headers: { "X-Debug": '{"response_id":"async-reference"}' },
    }),
    new Response(JSON.stringify({ status: "pending" }), { status: 202 }),
    new Response(JSON.stringify({ status: "no_results" }), { status: 200 }),
  ];
  const send: typeof fetch = async (target, init) => {
    assert.ok(String(target).startsWith("https://scraper.2captcha.com/tasks/"));
    const response = responses.shift();
    assert.ok(response);
    if (init?.method === "POST")
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer fixture-key",
      );
    else assert.equal(new Headers(init?.headers).get("authorization"), null);
    assert.equal(init?.redirect, "error");
    return response;
  };
  const provider = twoCaptchaProvider("fixture-key", send);
  assert.deepEqual(await provider.submit(plan[0]), {
    kind: "overloaded",
    delayMs: 9000,
  });
  assert.deepEqual(await provider.submit(plan[0]), { kind: "unknown" });
  assert.deepEqual(await provider.submit(plan[0]), {
    kind: "accepted",
    reference: "async-reference",
  });
  assert.equal((await provider.poll("async-reference")).kind, "pending");
  assert.equal((await provider.poll("async-reference")).kind, "result");
});
