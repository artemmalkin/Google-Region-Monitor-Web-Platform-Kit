import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type {
  ReportKeywordArticle,
  ReportKeywordContent,
} from "../../../packages/core/src/collection/report-keywords";
import type { ArticleMarks } from "../../../packages/core/src/text-marks";
import type {
  HighlightRequest,
  HighlightResult,
  ReportMatchTag,
} from "./report-highlights.worker";

const fields = ["title", "snippet"] as const;
type Field = (typeof fields)[number];

function registry(name: string) {
  const existing = CSS.highlights.get(name);
  if (existing) return existing;
  const highlight = new Highlight();
  CSS.highlights.set(name, highlight);
  return highlight;
}

function articleField(row: Element, field: Field) {
  return row.querySelector(`[data-article-text="${field}"]`);
}

function textNodes(element: Element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number; end: number }[] = [];
  let length = 0;
  for (
    let node = walker.nextNode() as Text | null;
    node;
    node = walker.nextNode() as Text | null
  ) {
    if (!node.length) continue;
    nodes.push({ node, start: length, end: length + node.length });
    length += node.length;
  }
  return nodes;
}

type Snapshot = {
  title: string;
  snippet: string;
  glossaryRevision: number;
  revision: number;
  marks?: ArticleMarks;
  tags?: ReportMatchTag[];
};

function paintTags(row: Element, tags: ReportMatchTag[] = []) {
  const container = row.querySelector("[data-article-keywords]");
  if (!container) return;
  if (!tags.length) {
    if (container.hasChildNodes()) container.replaceChildren();
    return;
  }
  const label = document.createElement("span");
  label.textContent = "Совпадения в оригинале";
  const chips = tags.map(({ text, important }) => {
    const chip = document.createElement("mark");
    chip.translate = false;
    chip.textContent = text;
    if (important) chip.className = "important";
    return chip;
  });
  container.replaceChildren(label, ...chips);
}

export function useReportHighlights(
  list: RefObject<HTMLOListElement | null>,
  content: ReportKeywordContent | null | undefined,
  articles: ReportKeywordArticle[] | undefined,
  enabled: boolean,
) {
  const articleRows = useRef(articles);
  const firstArticle = articles?.[0];
  const { options, queries, importantKeywords } = content ?? {};
  useLayoutEffect(() => {
    articleRows.current = articles;
  }, [articles]);
  useEffect(() => {
    const element = list.current;
    if (
      !enabled ||
      !firstArticle ||
      !element ||
      typeof Worker === "undefined" ||
      typeof Highlight === "undefined" ||
      !CSS.highlights
    )
      return;

    const worker = new Worker(
      new URL("./report-highlights.worker.ts", import.meta.url),
      { type: "module" },
    );
    function send(message: HighlightRequest) {
      worker.postMessage(message);
    }

    const regular = registry("grm-keyword");
    const important = registry("grm-important-keyword");
    const nearby = new Set<number>();
    const snapshots = new Map<number, Snapshot>();
    const painted = new Map<number, { highlight: Highlight; range: Range }[]>();
    const pending = new Set<number>();
    let revision = 0;
    let glossaryRevision = 0;
    let frame = 0;

    // A separate text surface lets Chrome translate the search terms while leaving each article field intact.
    const glossary = document.createElement("div");
    glossary.className = "report-translation-terms";
    glossary.setAttribute("aria-hidden", "true");
    glossary.translate = true;
    element.before(glossary);
    let glossaryTerms: { node: HTMLSpanElement; original: string }[] = [];
    let translations = new Map<string, string>();

    function clear(index: number) {
      for (const { highlight, range } of painted.get(index) ?? [])
        highlight.delete(range);
      painted.delete(index);
    }

    function paint(index: number, snapshot: Snapshot) {
      clear(index);
      const row = element?.children.item(index);
      if (!row) return;
      paintTags(row, snapshot.tags);
      if (!snapshot.marks) return;
      const ranges: { highlight: Highlight; range: Range }[] = [];
      for (const field of fields) {
        const container = articleField(row, field);
        const marks = snapshot.marks[field];
        if (
          !container ||
          !marks.length ||
          container.textContent !== snapshot[field]
        )
          continue;
        const nodes = textNodes(container);
        for (const { start, end, important: priority } of marks) {
          const first = nodes.find((point) => point.end > start);
          const last = nodes.find((point) => point.end >= end);
          if (!first || !last) continue;
          const range = document.createRange();
          range.setStart(first.node, start - first.start);
          range.setEnd(last.node, end - last.start);
          const highlight = priority ? important : regular;
          highlight.add(range);
          ranges.push({ highlight, range });
        }
      }
      painted.set(index, ranges);
    }

    function flush() {
      frame = 0;
      const batch = [];
      for (const index of pending) {
        const source = articleRows.current?.[index];
        const row = element?.children.item(index);
        if (!nearby.has(index) || !source || !row) continue;
        const title = source.title
          ? (articleField(row, "title")?.textContent ?? "")
          : "";
        const snippet = articleField(row, "snippet")?.textContent ?? "";
        const translated = title !== source.title || snippet !== source.snippet;
        const version = translated ? glossaryRevision : 0;
        const cached = snapshots.get(index);
        if (
          cached?.title === title &&
          cached.snippet === snippet &&
          cached.glossaryRevision === version
        ) {
          paint(index, cached);
          continue;
        }
        clear(index);
        const snapshot = {
          title,
          snippet,
          glossaryRevision: version,
          revision: ++revision,
        };
        snapshots.set(index, snapshot);
        batch.push({
          index,
          revision: snapshot.revision,
          entry: { ...source, title, snippet },
          original: translated ? source : undefined,
        });
      }
      pending.clear();
      if (batch.length) send({ articles: batch });
    }

    function schedule(index: number) {
      if (!nearby.has(index)) return;
      pending.add(index);
      if (!frame) frame = requestAnimationFrame(flush);
    }

    worker.onmessage = ({ data }: MessageEvent<HighlightResult>) => {
      if ("terms" in data) {
        const fragment = document.createDocumentFragment();
        glossaryTerms = data.terms.map((original) => {
          const node = document.createElement("span");
          node.textContent = original;
          fragment.append(node);
          return { node, original };
        });
        glossary.replaceChildren(fragment);
        return;
      }
      for (const match of data.matches) {
        const snapshot = snapshots.get(match.index);
        if (snapshot?.revision !== match.revision) continue;
        snapshot.marks = match.marks;
        snapshot.tags = match.tags;
        paint(match.index, snapshot);
      }
    };
    send({
      content: { options, queries, importantKeywords },
      queryIndexes: queries?.map((_, index) => index) ?? [],
    });

    const intersection = new IntersectionObserver(
      (rows) => {
        for (const row of rows) {
          const index = Number(
            (row.target as HTMLLIElement).dataset.articleIndex,
          );
          if (row.isIntersecting) {
            nearby.add(index);
            schedule(index);
          } else {
            nearby.delete(index);
            snapshots.delete(index);
            clear(index);
          }
        }
      },
      { rootMargin: "600px 0px" },
    );
    for (const row of element.children) intersection.observe(row);

    const translatedText = new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        if (target === element) {
          for (const node of addedNodes) {
            if (node instanceof HTMLLIElement) intersection.observe(node);
          }
          continue;
        }
        const text = target instanceof Element ? target : target.parentElement;
        const field = text?.closest("[data-article-text]");
        const row = field?.closest<HTMLLIElement>("[data-article-index]");
        if (row) schedule(Number(row.dataset.articleIndex));
      }
    });
    translatedText.observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    const translatedTerms = new MutationObserver(() => {
      const updated = new Map<string, string>();
      for (const { node, original } of glossaryTerms) {
        const value = node.textContent?.trim();
        if (value && value !== original && value.length <= 2048)
          updated.set(original, value);
      }
      if (
        updated.size === translations.size &&
        [...updated].every(([key, value]) => translations.get(key) === value)
      )
        return;
      translations = updated;
      glossaryRevision++;
      send({ translations: [...translations] });
      for (const index of nearby) schedule(index);
    });
    translatedTerms.observe(glossary, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    return () => {
      cancelAnimationFrame(frame);
      intersection.disconnect();
      translatedText.disconnect();
      translatedTerms.disconnect();
      glossary.remove();
      worker.terminate();
      for (const index of painted.keys()) clear(index);
      for (const row of element.children) paintTags(row);
    };
  }, [list, firstArticle, options, queries, importantKeywords, enabled]);
}
