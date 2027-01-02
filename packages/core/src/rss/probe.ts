import { RssBrowserFailure } from "./browser";
import { RssProxyFailure, type FeedRequest } from "./network";
import { parseFeed } from "./parse";

export async function probeRssUrl(
  url: string,
  request: FeedRequest,
  signal: AbortSignal,
) {
  const started = Date.now();
  try {
    const response = await request(url, signal);
    const ok = response.status >= 200 && response.status < 300;
    const feed = ok ? parseFeed(response.body, response.url) : null;
    return {
      status: response.status,
      durationMs: Date.now() - started,
      finalUrl: response.url,
      items: feed?.items.length ?? null,
      titles:
        feed?.items.slice(0, 3).map(({ title }) => title.slice(0, 240)) ?? [],
      error:
        response.status === 503
          ? "RSS_SOURCE_UNAVAILABLE"
          : ok && !feed
            ? "INVALID_FEED"
            : null,
    };
  } catch (error) {
    return {
      status: null,
      durationMs: Date.now() - started,
      finalUrl: null,
      items: null,
      titles: [],
      ...(error instanceof RssBrowserFailure && error.browserFailure
        ? { browserFailure: error.browserFailure }
        : {}),
      error:
        error instanceof RssProxyFailure || error instanceof RssBrowserFailure
          ? error.code
          : error instanceof Error &&
              (error.name === "TimeoutError" || signal.aborted)
            ? "RSS_TIMEOUT"
            : "RSS_PROBE_FAILED",
    };
  }
}
