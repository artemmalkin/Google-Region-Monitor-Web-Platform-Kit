import assert from "node:assert/strict";
import test from "node:test";
import { linkedFeeds, parseFeed } from "../packages/core/src/rss/parse";
import { articleSearchText, rssQuery } from "../packages/core/src/rss/search";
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
