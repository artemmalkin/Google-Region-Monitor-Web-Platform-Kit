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

test("report highlights match source queries and rank priority matches before pagination", () => {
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
  const marks = reportKeywordMarks({
    options,
    queries: [
      { text: "eleição Porto -futebol site:example.org" },
      { text: "Jornal" },
    ],
    importantKeywords,
  });
  const result = marks(inTitle);
  assert.deepEqual(
    markedParts(inTitle.title, result?.title)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [
      ["important", "Acordo nuclear"],
      ["keyword", "eleições"],
    ],
  );
  assert.deepEqual(
    markedParts(inTitle.snippet, result?.snippet)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [
      ["keyword", "Porto"],
      ["important", "acordo nuclear"],
    ],
  );
  assert.equal(marks({ ...inSnippet, snippet: "Nada importante" }), undefined);
});

test("an important word overrides a source query highlight even when the rest of its line is absent", () => {
  const title = "Rosatom boosts nuclear capacity";
  const snippet =
    "The nuclear plant is expanding. The regulator announced a review.";
  const marks = reportKeywordMarks({
    queries: [{ text: "Rosatom nuclear capacity expanding regulator" }],
    importantKeywords: [
      "Rosatom agreement",
      "nuclear construction",
      '"regulator approval"',
      "-capacity",
    ],
  })({ title, snippet, sources: [{ queryIndex: 0 }] });
  assert.deepEqual(
    markedParts(title, marks?.title)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [
      ["important", "Rosatom"],
      ["important", "nuclear"],
      ["keyword", "capacity"],
    ],
  );
  assert.deepEqual(
    markedParts(snippet, marks?.snippet)
      .filter(({ kind }) => kind !== "normal")
      .map(({ kind, text }) => [kind, text]),
    [
      ["important", "nuclear"],
      ["keyword", "expanding"],
      ["keyword", "regulator"],
    ],
  );
});

test("translated report keywords match Russian inflections and keep priority", () => {
  const highlights = prepareReportKeywordMarks({
    queries: [{ text: 'agreement urgent -"bad news"' }, { text: "unrelated" }],
    importantKeywords: ["urgent", "headline", '"clean energy"'],
  });
  assert.deepEqual(highlights.glossary([0]), [
    "urgent",
    "headline",
    "clean energy",
    "agreement",
  ]);
  const title = "Срочного соглашения ждут журналисты. Смысл заголовка";
  const snippet = "О чистой энергии, новой энергии и чистой воде";
  const marks = highlights.match(
    { title, snippet, sources: [{ queryIndex: 0 }] },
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
      ["keyword", "соглашения"],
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
