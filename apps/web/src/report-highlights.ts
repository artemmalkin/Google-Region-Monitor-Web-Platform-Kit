import { useEffect, type RefObject } from "react";
import type {
  ReportKeywordArticle,
  ReportKeywordContent,
} from "../../../packages/core/src/collection/report-keywords";
import type { ArticleMarks } from "../../../packages/core/src/text-marks";
import type {
  HighlightRequest,
  HighlightResult,
} from "./report-highlights.worker";

function registry(name: string) {
  const existing = CSS.highlights.get(name);
  if (existing) return existing;
  const highlight = new Highlight();
  CSS.highlights.set(name, highlight);
  return highlight;
}

export function useReportHighlights(
  list: RefObject<HTMLOListElement | null>,
  content: ReportKeywordContent | null | undefined,
  articles: ReportKeywordArticle[] | undefined,
  enabled: boolean,
) {
  useEffect(() => {
    const element = list.current;
    if (
      !enabled ||
      !content ||
      !articles?.length ||
      !element ||
      typeof Worker === "undefined" ||
      typeof Highlight === "undefined" ||
      !CSS.highlights
    )
      return;

    const worker = new Worker(
      new URL("./report-highlights.worker.ts", import.meta.url),
      {
        type: "module",
      },
    );
    function send(message: HighlightRequest) {
      worker.postMessage(message);
    }
    send({
      content: {
        options: content.options,
        queries: content.queries,
        importantKeywords: content.importantKeywords,
      },
    });

    const regular = registry("grm-keyword");
    const important = registry("grm-important-keyword");
    const matches = new Map<number, ArticleMarks>();
    const painted = new Map<number, { highlight: Highlight; range: Range }[]>();
    const root = element.ownerDocument.documentElement;

    function clear(index: number) {
      for (const { highlight, range } of painted.get(index) ?? [])
        highlight.delete(range);
      painted.delete(index);
    }
    function paint(index: number) {
      clear(index);
      if (
        root.classList.contains("translated-ltr") ||
        root.classList.contains("translated-rtl")
      )
        return;
      const match = matches.get(index);
      const entry = articles?.[index];
      const row = element?.children.item(index);
      if (!match || !entry || !row) return;

      const ranges: { highlight: Highlight; range: Range }[] = [];
      for (const field of ["title", "snippet"] as const) {
        const container = row.querySelector(`[data-article-text="${field}"]`);
        const node = container?.firstChild;
        // Only apply original offsets to a single, unchanged text node.
        if (
          !(node instanceof Text) ||
          node.data !== entry[field] ||
          node.nextSibling
        )
          continue;
        for (const { start, end, important: priority } of match[field]) {
          const range = new Range();
          range.setStart(node, start);
          range.setEnd(node, end);
          const highlight = priority ? important : regular;
          highlight.add(range);
          ranges.push({ highlight, range });
        }
      }
      painted.set(index, ranges);
    }

    worker.onmessage = ({ data }: MessageEvent<HighlightResult>) => {
      for (const { index, marks } of data) {
        matches.set(index, marks);
        paint(index);
      }
    };
    const nearby = new IntersectionObserver(
      (rows) => {
        const batch = [];
        for (const row of rows) {
          if (!row.isIntersecting) continue;
          nearby.unobserve(row.target);
          const index = Number(
            (row.target as HTMLLIElement).dataset.articleIndex,
          );
          const entry = articles[index];
          if (
            entry &&
            typeof entry.title === "string" &&
            typeof entry.snippet === "string"
          )
            batch.push({ index, entry });
        }
        if (batch.length) send({ articles: batch });
      },
      { rootMargin: "600px 0px" },
    );
    for (const row of element.children) nearby.observe(row);

    const translatedText = new MutationObserver((changes) => {
      if (changes.some(({ target }) => target === root)) {
        for (const index of matches.keys()) paint(index);
        return;
      }
      const changed = new Set<number>();
      for (const { target } of changes) {
        const text = target instanceof Element ? target : target.parentElement;
        const field = text?.closest("[data-article-text]");
        const row = field?.closest<HTMLLIElement>("[data-article-index]");
        if (row) changed.add(Number(row.dataset.articleIndex));
      }
      for (const index of changed) paint(index);
    });
    translatedText.observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    translatedText.observe(root, {
      attributes: true,
      attributeFilter: ["class"],
    });

    return () => {
      nearby.disconnect();
      translatedText.disconnect();
      worker.terminate();
      for (const index of painted.keys()) clear(index);
    };
  }, [list, content, articles, enabled]);
}
