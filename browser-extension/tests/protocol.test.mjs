import assert from "node:assert/strict";
import test from "node:test";
import { gotoUrl, resolveGoto, siteOrigin } from "../protocol.js";

test("connects only to the selected HTTPS origin or localhost", () => {
  assert.equal(
    siteOrigin("https://monitor.example.com/page"),
    "https://monitor.example.com",
  );
  assert.equal(siteOrigin("http://localhost:8080"), "http://localhost:8080");
  assert.equal(siteOrigin("localhost:8080"), "http://localhost:8080");
  assert.equal(
    siteOrigin(" monitor.example.com "),
    "https://monitor.example.com",
  );
  assert.equal(
    siteOrigin("monitor.example.com:8443/path"),
    "https://monitor.example.com:8443",
  );
  assert.equal(siteOrigin("http://monitor.example.com"), null);
  assert.equal(siteOrigin("https://user@monitor.example.com"), null);
});

test("resolves chained Google GOTO without requesting the publisher", async () => {
  const first = "https://www.google.com/goto?url=one";
  const second = "https://www.google.com/goto?url=two";
  const requested = [];
  const final = await resolveGoto(first, async (url) => {
    requested.push(url);
    return url === first
      ? "/goto?url=two"
      : "/url?q=https%3A%2F%2Fnews.example.org%2Fstory%23ref";
  });
  assert.deepEqual(requested, [first, second]);
  assert.equal(final, "https://news.example.org/story#ref");
});

test("rejects arbitrary requests, loops and blocked pages", async () => {
  const source = "https://www.google.com/goto?url=one";
  assert.equal(
    gotoUrl("https://www.google.com.example.com/goto?url=one"),
    null,
  );
  assert.equal(gotoUrl("https://user@www.google.com/goto?url=one"), null);
  assert.equal(
    await resolveGoto("https://other.example.com/goto?url=one", () =>
      assert.fail(),
    ),
    null,
  );
  assert.equal(await resolveGoto(source, async () => source), null);
  assert.equal(await resolveGoto(source, async () => "/sorry/index"), null);
});
