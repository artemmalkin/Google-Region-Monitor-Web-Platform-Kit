import { probeRssUrl } from "../packages/core/src/rss/probe";
import { googleNewsFeedUrl } from "../packages/core/src/rss/google-news";
import { gzipSync } from "node:zlib";
import { once } from "node:events";
import { createServer } from "node:http";
import { Agent, buildConnector, MockAgent } from "undici";
import { feedTransport } from "../packages/core/src/rss/network";
import {
  canFallbackToRssProxy,
  rssProxyInput,
} from "../packages/core/src/rss/proxy";
import assert from "node:assert/strict";
import test from "node:test";
import { linkedFeeds, parseFeed } from "../packages/core/src/rss/parse";
import {
  prepareReportKeywordMarks,
  rankReportEntries,
  reportKeywordMarks,
} from "../packages/core/src/collection/report-keywords";
import { markedParts } from "../packages/core/src/text-marks";
import { articleSearchText } from "../packages/core/src/rss/keywords";
import { compileRssQuery, rssQuery } from "../packages/core/src/rss/query";
import {
  rssRetentionStart,
  rssSearchWindow,
} from "../packages/core/src/rss/settings";

test("Google News uses its canonical Brazilian edition and a configurable search window", () => {
  const search = (region: string, period: string) =>
    new URL(googleNewsFeedUrl("te1.com.br", region, period)).searchParams;
  assert.deepEqual(Object.fromEntries(search("BR", "1d")), {
    q: "site:te1.com.br when:1d",
    hl: "pt-BR",
    gl: "BR",
    ceid: "BR:pt-419",
  });
  assert.equal(search("PT", "1h").get("ceid"), "PT:pt-150");
  assert.equal(search("BR", "1h").get("q"), "site:te1.com.br when:1h");
  assert.equal(search("BR", "latest").get("q"), "site:te1.com.br");
});

test("RSS discovery resolves declared links and validates RSS, Atom and JSON Feed", () => {
  const base = "https://editorial.example.org/news/";
  assert.deepEqual(
    linkedFeeds(
      `<link rel="alternate" type="application/atom+xml" href="../atom.xml"><a href="/rss">RSS</a><base href="/archive/">`,
      base,
      '<https://cdn.example.org/feed>; rel="alternate"; type="application/rss+xml"',
    ),
    [
      "https://cdn.example.org/feed",
      "https://editorial.example.org/atom.xml",
      "https://editorial.example.org/rss",
    ],
  );
  const date = "2026-03-08T19:00:00Z";
  const rss = parseFeed(
    `<rss><channel><item><title>A &amp; B</title><link>story#top</link><description><![CDATA[<em>Описание</em>]]></description><pubDate>${date}</pubDate></item><item><title>Без даты</title><link>/no-date</link></item></channel></rss>`,
    base,
  );
  assert.deepEqual(rss?.items, [
    {
      title: "A & B",
      url: base + "story",
      description: "Описание",
      publishedAt: new Date(date),
    },
    {
      title: "Без даты",
      url: "https://editorial.example.org/no-date",
      description: "",
      publishedAt: null,
    },
  ]);
  const atom = parseFeed(
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:base="/archive/"><entry><title>Атом</title><link rel="self" href="/self"/><link href="article"/><published>${date}</published><updated>2026-03-09T01:00:00Z</updated></entry><link rel="next" href="./next"/></feed>`,
    base,
  );
  assert.equal(
    atom?.items[0].url,
    "https://editorial.example.org/archive/article",
  );
  assert.deepEqual(atom?.items[0].publishedAt, new Date(date));
  assert.equal(atom?.next, "https://editorial.example.org/archive/next");
  const json = parseFeed(
    JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      items: [
        {
          url: base + "1",
          title: "JSON",
          date_published: "invalid",
          date_modified: date,
        },
        { url: base + "2", title: "JSON without a date" },
      ],
    }),
    base,
  );
  assert.equal(json?.items[0].url, base + "1");
  assert.deepEqual(json?.items[0].publishedAt, new Date(date));
  assert.equal(json?.items[1].publishedAt, null);
  assert.equal(parseFeed("<html><title>Страница</title></html>", base), null);
  assert.equal(parseFeed("<!DOCTYPE root><rss><channel/></rss>", base), null);
});

test("RSS keywords respect words, alternatives, phrases and exclusions; days use the configured local calendar", () => {
  const match = rssQuery('Rosatom OR ("energía nuclear" EDF -deporte)');
  const article = (title: string, description = "") =>
    articleSearchText({
      title,
      description,
      url: "https://editorial.example.org/article",
    });
  assert.equal(match(article("ROSATOM", "noticias")), true);
  assert.equal(match(article("Energía nuclear", "contrato EDF")), true);
  assert.equal(match(article("Energía nuclear EDF", "deporte")), false);
  assert.equal(match(article("proRosatom energía eléctrica", "EDF")), false);
  assert.equal(rssQuery("site:.org -deporte")(article("Noticia")), false);
  const now = new Date("2026-03-09T04:30:00Z");
  assert.equal(
    rssRetentionStart(now, 3, "America/New_York").toISOString(),
    "2026-03-07T05:00:00.000Z",
  );
  const bounds = rssSearchWindow(
    "custom",
    { from: "2026-03-08", to: "2026-03-08" },
    now,
    "America/New_York",
  );
  assert.equal(bounds.gte?.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(bounds.lt?.toISOString(), "2026-03-09T04:00:00.000Z");
});

test("RSS finds inflections, spelling variants, and catalog names across languages", () => {
  const examples = [
    {
      language: "pt-BR",
      query: "eleição",
      title: "Eleições municipais em São Paulo",
    },
    {
      language: "pt",
      query: "São Paulo",
      title: "Sao Paulo abre novo centro de pesquisa",
    },
    {
      language: "es",
      query: "nuclear elección",
      title: "Elecciones y centrales nucleares",
    },
    {
      language: "ru",
      query: "выборы Росатом",
      title: "Об итогах выборов и проектах Росатома",
    },
    {
      language: "en",
      query: "Rosatom",
      title: "Дочерняя компания Росатома подписала соглашение",
    },
    {
      language: "es",
      query: "SMR",
      title: "Avanza proyecto de reactores modulares pequeños",
    },
    { language: "en", query: "SMR", title: "S.M.R. project announced" },
    {
      language: "en",
      query: "nuclear energy",
      title: "Investimentos em energia nuclear",
    },
    {
      language: "vi",
      query: "điện hạt nhân",
      title: "Trien vong dien hat nhan Viet Nam",
    },
    { language: "zh-CN", query: "中国 核电", title: "中國核電產業迎來新政策" },
    {
      language: "ko",
      query: "원자력",
      title: "정부가 원자력발전소 계획을 발표했다",
    },
  ];
  for (const { language, query, title } of examples) {
    const options = { resultLangs: [language] };
    const article = articleSearchText(
      { title, description: "", url: "https://editorial.example.org/article" },
      options,
    );
    assert.equal(
      rssQuery(query, options)(article),
      true,
      `${query} → ${title}`,
    );
  }
});

test("RSS prefers full headline matches and widens ordinary queries while honoring strict terms", () => {
  const options = { resultLangs: "pt, en", region: "BR" };
  const article = (
    title: string,
    description = "",
    url = "https://news.example.org/article",
  ) => articleSearchText({ title, description, url }, options);
  const score = compileRssQuery("Rosatom Brasil", options);
  assert.ok(score(article("Rosatom Brasil")) > score(article("Rosatom")));
  assert.ok(score(article("Rosatom")) > 0);
  assert.equal(score(article("Brasil abre nova fábrica")), 0);
  assert.ok(score(article("Rosaotm Brasil")) > 0);
  assert.ok(
    score(article("Rosatom Brasil")) >
      score(article("Reportagem", "Rosatom Brasil")),
  );

  const partial = rssQuery("contrato instalação pesquisa");
  assert.equal(partial(article("Contrato e pesquisa")), true);
  assert.equal(partial(article("Contrato")), false);
  assert.equal(
    rssQuery("the of pesquisa instalação")(article("the of")),
    false,
  );
  assert.equal(
    rssQuery("contrato AND instalação pesquisa")(
      article("Contrato e pesquisa"),
    ),
    false,
  );
  assert.equal(
    rssQuery("contrato +instalação pesquisa")(article("Contrato e pesquisa")),
    false,
  );
  assert.equal(rssQuery("SMR")(article("SMA")), false);
  assert.equal(
    rssQuery(
      "«energia nuclear»",
      options,
    )(article("Novas políticas de energia", "nuclear")),
    false,
  );
  assert.equal(
    rssQuery(
      "«energia nuclear»",
      options,
    )(article("Novas políticas de energia-nuclear")),
    true,
  );
  assert.equal(
    rssQuery("intitle:Rosatom")(article("Comunicado", "Rosatom")),
    false,
  );
  assert.equal(
    rssQuery(
      "allintitle:Rosatom Brasil",
      options,
    )(article("Rosatom", "Brasil")),
    false,
  );
  assert.equal(
    rssQuery("Rosatom -(rumor OR deporte)")(article("Rosatom", "rumor")),
    false,
  );
  assert.equal(
    rssQuery("Rosatom OR EDF -site:example.org")(article("Rosatom")),
    false,
  );
  assert.equal(
    rssQuery("Rosatom (site:br OR site:org)")(article("Rosatom")),
    true,
  );
  assert.equal(
    rssQuery("Rosatom (site:br OR site:org)")(
      article("Rosatom", "", "https://news.example.net/"),
    ),
    false,
  );
  assert.equal(
    rssQuery("Rosatom OR site:example.org")(article("Otro tema")),
    false,
  );
  assert.equal(
    rssQuery("Rosatom site:пример.рф")(
      article("Rosatom", "", "https://пример.рф/"),
    ),
    true,
  );
});

test("report highlights only important phrases and ranks matches before pagination", () => {
  const ordinary = {
    title: "Notícias de eleições",
    snippet: "Porto e futebol",
    url: "https://news.example.org/1",
    sources: [{ queryIndex: 0 }],
  };
  const inSnippet = {
    ...ordinary,
    title: "Jornal",
    snippet: "Porto anuncia acordo nuclear",
  };
  const inTitle = {
    ...ordinary,
    title: "🤝 Acordo nuclear e eleições",
    snippet: "Porto, acordo nuclear e futebol",
  };
  const alsoOrdinary = { ...ordinary, title: "Notícias locais" };
  const importantKeywords = ['"acordo nuclear"'];
  const options = { resultLanguageFilter: "lang_pt" };
  assert.deepEqual(
    rankReportEntries(
      [ordinary, inSnippet, inTitle, alsoOrdinary],
      importantKeywords,
      { resultLangs: "lang_pt" },
    ),
    [inTitle, inSnippet, ordinary, alsoOrdinary],
  );
  const marks = reportKeywordMarks({ options, importantKeywords });
  const result = marks(inTitle);
  assert.deepEqual(
    markedParts(inTitle.title, result?.title)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [["important", "Acordo nuclear"]],
  );
  assert.deepEqual(
    markedParts(inTitle.snippet, result?.snippet)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [["important", "acordo nuclear"]],
  );
  assert.equal(marks({ ...inSnippet, snippet: "Nada importante" }), undefined);
});

test("an important word is highlighted even when the rest of its line is absent", () => {
  const title = "Rosatom boosts nuclear capacity";
  const snippet =
    "The nuclear plant is expanding. The regulator announced a review.";
  const marks = reportKeywordMarks({
    importantKeywords: [
      "Rosatom agreement",
      "nuclear construction",
      '"regulator approval"',
      "-capacity",
    ],
  })({ title, snippet });
  assert.deepEqual(
    markedParts(title, marks?.title)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [
      ["important", "Rosatom"],
      ["important", "nuclear"],
    ],
  );
  assert.deepEqual(
    markedParts(snippet, marks?.snippet)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [["important", "nuclear"]],
  );
});

test("translated important keywords match Russian inflections", () => {
  const highlights = prepareReportKeywordMarks({
    importantKeywords: ["urgent", "headline", '"clean energy"'],
  });
  assert.deepEqual(highlights.glossary, ["urgent", "headline", "clean energy"]);
  const title = "Срочного соглашения ждут журналисты. Смысл заголовка";
  const snippet = "О чистой энергии, новой энергии и чистой воде";
  const marks = highlights.match(
    { title, snippet },
    new Map([
      ["urgent", "срочный"],
      ["headline", "заголовок"],
      ["agreement", "соглашение"],
      ["clean energy", "чистая энергия"],
    ]),
  );
  assert.deepEqual(
    markedParts(title, marks?.title)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [
      ["important", "Срочного"],
      ["important", "заголовка"],
    ],
  );
  assert.deepEqual(
    markedParts(snippet, marks?.snippet)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [["important", "чистой энергии"]],
  );
});

test("RSS traffic counts compressed bytes and redirects separately", async () => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const origin = agent.get("https://feeds.example.org");
  const xml = "<rss><channel>" + "data".repeat(200) + "</channel></rss>";
  const compressed = gzipSync(xml);
  origin.intercept({ path: "/", method: "GET" }).reply(302, "", {
    headers: { location: "/rss.xml" },
  });
  origin.intercept({ path: "/rss.xml", method: "GET" }).reply(200, compressed, {
    headers: { "content-encoding": "gzip", etag: '"rss1"' },
  });
  origin
    .intercept({
      path: "/rss.xml",
      method: "GET",
      headers: { "if-none-match": '"rss1"' },
    })
    .reply(304, "");
  const events: { route: string; body: number; headers: number }[] = [];
  const read = feedTransport({
    dispatcher: agent,
    route: "proxy",
    track: (route, _date, traffic) =>
      events.push({
        route,
        body: traffic.responseBody,
        headers: traffic.responseHeaders,
      }),
  });
  const signal = new AbortController().signal;
  try {
    assert.equal((await read("https://feeds.example.org/", signal)).body, xml);
    assert.equal(
      (
        await read("https://feeds.example.org/rss.xml", signal, {
          etag: '"rss1"',
        })
      ).status,
      304,
    );
    assert.deepEqual(
      events.map(({ route, body }) => [route, body]),
      [
        ["proxy", 0],
        ["proxy", compressed.length],
        ["proxy", 0],
      ],
    );
    assert.ok(events.every(({ headers }) => headers > 0));
    agent.assertNoPendingInterceptors();
  } finally {
    await agent.close();
  }
});

test("RSS fallback allows connectivity failures and keeps routing and security failures distinct", () => {
  assert.ok(
    canFallbackToRssProxy(Object.assign(new Error(), { code: "ECONNRESET" })),
  );
  assert.ok(canFallbackToRssProxy(new DOMException("timeout", "TimeoutError")));
  assert.ok(!canFallbackToRssProxy(new Error("RSS_PRIVATE_ADDRESS")));
  assert.ok(
    !canFallbackToRssProxy(
      Object.assign(new Error(), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
    ),
  );
  const settings = {
    host: "proxy.example.org",
    mode: "direct_then_proxy",
    protocol: "http",
    username: "test",
    firstPort: 10000,
    lastPort: 10999,
    attempts: 2,
    cooldownSeconds: 120,
    timeoutMs: 6000,
    rotation: "domain",
  };
  assert.ok(rssProxyInput.safeParse(settings).success);
  assert.ok(!rssProxyInput.safeParse({ ...settings, lastPort: 11000 }).success);
  assert.ok(
    !rssProxyInput.safeParse({ ...settings, host: "127.0.0.1" }).success,
  );
});

test("manual RSS probe distinguishes a parsed feed, an HTML page and an HTTP error", async () => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const base = "https://feeds.example.org";
  const origin = agent.get(base);
  origin
    .intercept({ path: "/requested" })
    .reply(302, "", { headers: { location: "/actual" } });
  origin
    .intercept({ path: "/actual" })
    .reply(
      200,
      "<rss><channel><item><title>Test article</title><link>https://feeds.example.org/article</link></item></channel></rss>",
    );
  origin
    .intercept({ path: "/html" })
    .reply(200, "<html><title>A website</title></html>");
  origin.intercept({ path: "/busy" }).reply(429, "");
  origin.intercept({ path: "/unavailable" }).reply(503, "");
  const read = feedTransport({ dispatcher: agent });
  const signal = new AbortController().signal;
  try {
    const feed = await probeRssUrl(base + "/requested", read, signal);
    assert.equal(feed.finalUrl, base + "/actual");
    assert.equal(feed.items, 1);
    assert.deepEqual(feed.titles, ["Test article"]);
    const html = await probeRssUrl(base + "/html", read, signal);
    assert.equal(html.status, 200);
    assert.equal(html.error, "INVALID_FEED");
    const busy = await probeRssUrl(base + "/busy", read, signal);
    assert.equal(busy.status, 429);
    assert.equal(busy.items, null);
    const unavailable = await probeRssUrl(base + "/unavailable", read, signal);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error, "RSS_SOURCE_UNAVAILABLE");
    agent.assertNoPendingInterceptors();
  } finally {
    await agent.close();
  }
});

test(
  "RSS discards live redirect and error bodies without crashing the scanner",
  { timeout: 10_000 },
  async (t) => {
    const connect = buildConnector({});
    const xml = "<rss><channel><title>Fixture</title></channel></rss>";
    const server = createServer((request, response) => {
      switch (request.url) {
        case "/start":
          response.writeHead(302, { location: "/next" });
          break;
        case "/next":
          response.writeHead(503, { "retry-after": "120" });
          break;
        case "/cached":
          response.writeHead(304);
          response.end();
          return;
        case "/unsupported":
          response.writeHead(200, { "content-encoding": "unsupported" });
          response.write("Unfinished response");
          return;
        default:
          response.writeHead(200, { "content-encoding": "gzip" });
          response.end(gzipSync(xml));
          return;
      }
      // Complete the HTTP response before the scanner discards its unread body.
      response.end("Unused response body");
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const agent = new Agent({
      connect: (options, callback) =>
        connect(
          { ...options, hostname: "127.0.0.1", port: String(address.port) },
          callback,
        ),
    });
    const read = feedTransport({ dispatcher: agent });
    const signal = new AbortController().signal;
    const base = "http://feeds.example.org";
    try {
      const unavailable = await read(base + "/start", signal);
      assert.equal(unavailable.url, base + "/next");
      assert.equal(unavailable.status, 503);
      assert.equal(unavailable.body, "");
      assert.ok(unavailable.retryAt && unavailable.retryAt > new Date());
      assert.equal((await read(base + "/cached", signal)).status, 304);
      await assert.rejects(
        read(base + "/unsupported", signal),
        /RSS_UNSUPPORTED_ENCODING/,
      );
      assert.equal((await read(base + "/feed", signal)).body, xml);
    } finally {
      await agent.destroy();
    }
  },
);
