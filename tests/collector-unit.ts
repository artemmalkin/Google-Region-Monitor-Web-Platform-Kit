import { manualSearchUrls } from "../packages/core/src/search-url";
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
  directLink,
  gotoLink,
} from "../packages/core/src/collection/links";
import { parseProviderResult } from "../packages/core/src/collection/results";
import {
  applyGotoDestinations,
  compileReport,
  renderReport,
} from "../packages/core/src/collection/report";
import {
  generationOptions,
  normalizedOptions,
  prepareGeneration,
} from "../packages/core/src/generation";
import { twoCaptchaProvider } from "../packages/core/src/collection/provider";
import { collectionWorkload } from "../packages/core/src/collection/workload";
import { parseReportDomains } from "../packages/core/src/report-domains";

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

test("report domain filters accept sites, zones, and international domains", () => {
  assert.deepEqual(
    parseReportDomains(
      ".RU, https://News.Example.com/articles\n*.рф; news.example.com",
    ),
    ["ru", "news.example.com", "xn--p1ai"],
  );
  assert.deepEqual(parseReportDomains(""), []);
  assert.equal(parseReportDomains("https://user@example.com"), null);
});

test("manual searches carry the selected period, language, domains and source", () => {
  const links = manualSearchUrls("fixture", {
    mode: "combined",
    searchType: "web_news",
    period: "day",
    region: "DE",
    interfaceLang: "de",
    resultLangs: "de",
    allowedDomains: [".de"],
    excludedDomains: ["example.de"],
  });
  assert.deepEqual(
    links.map(({ source }) => source),
    ["web", "news", "scrape"],
  );
  for (const { source, url } of links) {
    const { searchParams } = new URL(url);
    assert.equal(searchParams.get("tbs"), "qdr:d");
    assert.equal(searchParams.get("q"), "fixture site:de -site:example.de");
    assert.equal(searchParams.get("lr"), "lang_de");
    assert.equal(searchParams.get("hl"), "de");
    assert.equal(searchParams.get("gl"), "DE");
    assert.equal(searchParams.get("udm"), source === "news" ? "12" : null);
    assert.equal(searchParams.get("filter"), source === "scrape" ? "0" : null);
  }
});

test("calendar dates reach each provider request and the report search link", () => {
  const dateRange = { from: "2024-02-29", to: "2024-03-03" };
  const input = {
    ...generationOptions.parse({ mode: "combined", searchType: "web_news" }),
    period: "custom",
    dateRange,
  };
  const options = normalizedOptions(generationOptions.parse(input));
  const request = collectionRequest.parse(
    prepareGeneration({ queries: [query.text] }, options),
  );
  const planned = collectionPlan(request, 10);
  assert.ok(planned?.length);
  for (const operation of planned) {
    const url = new URL(providerRequest(operation).url);
    assert.equal(
      url.searchParams.get("tbs"),
      "cdr:1,cd_min:2/29/2024,cd_max:3/3/2024",
    );
  }
  const report = compileReport("Профиль", request, [], new Date());
  assert.deepEqual(report.content.dateRange, dateRange);
  assert.match(renderReport(report.content), /2024-02-29 — 2024-03-03/);
  const savedQuery = report.content.queries[0];
  assert.ok("url" in savedQuery);
  assert.equal(
    new URL(savedQuery.url).searchParams.get("tbs"),
    "cdr:1,cd_min:2/29/2024,cd_max:3/3/2024",
  );
  assert.equal(
    generationOptions.safeParse({ period: "custom" }).success,
    false,
  );
  assert.equal(
    generationOptions.safeParse({
      ...input,
      dateRange: { from: "2026-02-29", to: "2026-03-01" },
    }).success,
    false,
  );
  assert.equal(
    generationOptions.safeParse({
      ...input,
      dateRange: { from: dateRange.to, to: dateRange.from },
    }).success,
    false,
  );
  assert.equal(
    generationOptions.safeParse({ ...input, period: "day" }).success,
    false,
  );
});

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

test("monthly forecast counts the same provider tasks as a full report", () => {
  const options = { ...config, maxPages: 10 };
  const queries = Array.from({ length: 6 }, () => query);
  const workload = collectionWorkload(options, queries.length);
  assert.deepEqual(workload, [
    { source: "web", pages: 10, withAi: true, count: 6 },
    { source: "news", pages: 10, withAi: false, count: 6 },
    { source: "scrape", pages: 1, withAi: false, count: 60 },
  ]);
  assert.equal(collectionPlan({ ...options, queries }, 100)?.length, 72);
  assert.equal(
    workload.reduce((sum, item) => sum + item.count, 0) * 2 * 31,
    4464,
  );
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

test("report link validation accepts only Google GOTO wrappers and safe public destinations", () => {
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

  const base = "https://www.google.com/goto?url=one";
  assert.equal(
    gotoLink("/goto?url=two#ignored", base)?.href,
    "https://www.google.com/goto?url=two",
  );
  assert.equal(gotoLink("https://example.com/goto?url=one", base), null);
  assert.equal(
    gotoLink("https://user@www.google.com/goto?url=one", base),
    null,
  );
  assert.equal(directLink("https://127.0.0.1/private", base), null);
  assert.equal(directLink("/sorry/index", base), null);
  assert.equal(
    directLink("https://example.com/article#tracking", base)?.href,
    "https://example.com/article#tracking",
  );
});

test("collector merges identical destinations and preserves excluded and duplicate links for debugging", () => {
  const opaque = "https://www.google.com/goto?url=final";
  const excludedGoto = "https://www.google.com/goto?url=excluded";
  const evil = "<script>alert(1)</script>";
  const web = parseProviderResult(plan[0], {
    status: "success",
    groups: {
      organic: {
        items: [
          { title: evil, url: opaque },
          { title: "Excluded after resolving", url: excludedGoto },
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
  const compiled = compileReport(
    evil,
    config,
    [
      { operation: plan[0], result: web, errorCode: null },
      { operation: plan[2], result: scrape, errorCode: null },
    ],
    new Date(),
  );
  assert.equal(compiled.content.entries[0].redirectUrl, opaque);
  const resolved = applyGotoDestinations(
    compiled.content,
    new Map([
      [opaque, "https://press.com.ar/article"],
      [excludedGoto, "https://sub.example.com/resolved"],
    ]),
  );
  assert.equal(resolved.summary.filtered, 3);
  assert.equal(resolved.summary.links, 1);
  assert.equal(resolved.summary.unresolved, 0);
  assert.deepEqual(
    resolved.entries[0].sources.map((item) => item.source),
    ["web", "scrape"],
  );
  assert.deepEqual(
    resolved.debugLinks?.map(({ url, filterReason }) => [url, filterReason]),
    [
      ["https://press.com.ar/article", null],
      ["https://sub.example.com/resolved", "EXCLUDED_DOMAIN"],
      ["https://sub.example.com/article", "EXCLUDED_DOMAIN"],
      ["https://example.net/article", "NOT_ALLOWED_DOMAIN"],
      ["https://press.com.ar/article", null],
    ],
  );
  assert.equal(resolved.debugLinks?.[1].redirectUrl, excludedGoto);
  const html = renderReport(resolved);
  assert.ok(!html.includes("<script>"));
  assert.match(html, /&lt;script&gt;/);
  assert.ok(!html.includes(opaque));
  assert.match(html, /href="https:\/\/press\.com\.ar\/article"/);
  const highlighted = renderReport(
    {
      ...resolved,
      importantKeywords: ["urgent"],
      entries: [
        { ...resolved.entries[0], snippet: "Urgent news from the region" },
      ],
    },
    true,
  );
  assert.match(highlighted, /<mark class="important">Urgent<\/mark> news/);
  assert.equal(highlighted.match(/<mark\b/g)?.length, 1);
});

test("GOTO article routes that differ after # remain distinct without domain filters", () => {
  const request = collectionRequest.parse({
    queries: [{ text: "fixture", groupId: null }],
  });
  const [operation] = collectionPlan(request, 10)!;
  const wrappers = ["one", "two"].map(
    (id) => "https://www.google.com/goto?url=" + id,
  );
  const destinations = ["one", "two"].map(
    (id) => "https://press.example.com/archive#/article/" + id,
  );
  const result = parseProviderResult(operation, {
    status: "success",
    groups: {
      organic: {
        items: wrappers.map((url, index) => ({
          url,
          title: "Article " + index,
        })),
      },
    },
  });
  const { content } = compileReport(
    "Fixture",
    request,
    [{ operation, result, errorCode: null }],
    new Date(),
  );
  const mapped = new Map(
    wrappers.map((url, index) => [
      url,
      directLink(destinations[index], url)!.href,
    ]),
  );
  const resolved = applyGotoDestinations(content, mapped);
  assert.equal(resolved.summary.filtered, 0);
  assert.equal(resolved.summary.links, 2);
  assert.deepEqual(
    resolved.entries.map(({ url }) => url),
    destinations,
  );
  for (const url of destinations)
    assert.ok(renderReport(resolved).includes('href="' + url + '"'));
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

test("regionality checks the request ID and exact response IDs", async () => {
  const { mediaPrompt, parseMediaReply, classifyMedia } =
    await import("../packages/core/src/media-chat.js");
  const items = [
    { id: "1", domain: "news.example.bo" },
    { id: "2", domain: "example.br" },
  ];
  const answers = [
    { id: "2", kind: "media", country: "BR" },
    { id: "1", kind: "media", country: "BO" },
  ];
  assert.match(mediaPrompt("job-1", items), /"requestId":"job-1"/);
  assert.deepEqual(
    parseMediaReply(
      JSON.stringify({ requestId: "job-1", items: answers }),
      "job-1",
      items,
    ),
    [
      { kind: "media", country: "BO" },
      { kind: "media", country: "BR" },
    ],
  );
  assert.throws(
    () =>
      parseMediaReply(
        JSON.stringify({ requestId: "different", items: answers }),
        "job-1",
        items,
      ),
    /INVALID_REPLY/,
  );
  assert.throws(
    () =>
      parseMediaReply(
        JSON.stringify({ requestId: "job-1", items: [answers[0], answers[0]] }),
        "job-1",
        items,
      ),
    /INVALID_REPLY/,
  );
  await assert.rejects(
    classifyMedia(
      {
        kind: "chatinfinity",
        endpoint: "",
        session: "test",
        model: "fixture",
        apiKey: "fixture",
      },
      "job-1",
      items,
    ),
    /PROXY_REQUIRED/,
  );
});

test("chat sessions keep a proxy port for three attempts and skip a failed port", async () => {
  const { nextMediaConnection, mediaAddress } =
    await import("../packages/core/src/media-regionality.js");
  const pool = { proxyFirst: 10000, proxyLast: 10002, proxyRevision: 1 };
  const shared = { proxyPort: 10000, proxyRevision: 1, advancePort: false };
  assert.deepEqual(
    nextMediaConnection({ ...shared, attempts: 0, proxyPort: null }, pool),
    { newSession: true, port: 10000, attempts: 1 },
  );
  assert.deepEqual(nextMediaConnection({ ...shared, attempts: 2 }, pool), {
    newSession: false,
    port: 10000,
    attempts: 3,
  });
  assert.deepEqual(nextMediaConnection({ ...shared, attempts: 3 }, pool), {
    newSession: true,
    port: 10001,
    attempts: 1,
  });
  assert.deepEqual(
    nextMediaConnection(
      { ...shared, attempts: 1, advancePort: true, proxyPort: 10002 },
      pool,
    ),
    { newSession: false, port: 10000, attempts: 2 },
  );
  assert.equal(mediaAddress("https://m.facebook.com/p/1")?.social, true);
  assert.equal(
    mediaAddress("https://newspaper-notfacebook.com/p/1")?.social,
    false,
  );
});

test("national zones assign countries without applying the rule to social or global domains", async () => {
  const { countryFromMediaDomain, mediaAddress } =
    await import("../packages/core/src/media-regionality.js");
  assert.equal(countryFromMediaDomain("noticias.example.br"), "BR");
  assert.equal(countryFromMediaDomain("example.com.br"), "BR");
  assert.equal(countryFromMediaDomain("example.co.uk"), "GB");
  assert.equal(countryFromMediaDomain("example.com.co"), "CO");
  assert.equal(
    countryFromMediaDomain(mediaAddress("https://сайт.рф")!.domain),
    "RU",
  );
  assert.equal(countryFromMediaDomain("example.br.com"), null);
  assert.equal(countryFromMediaDomain("example.io"), null);
  assert.equal(countryFromMediaDomain("m.pinterest.com.br"), null);
  assert.equal(countryFromMediaDomain("vk.ru"), null);
});
