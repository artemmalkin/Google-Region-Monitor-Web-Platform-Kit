/// <reference lib="webworker" />

import {
  prepareReportKeywordMarks,
  type ReportKeywordArticle,
  type ReportKeywordContent,
} from "../../../packages/core/src/collection/report-keywords";
import type { ArticleMarks } from "../../../packages/core/src/text-marks";

export type HighlightRequest =
  | { content: ReportKeywordContent; queryIndexes: number[] }
  | { translations: [string, string][] }
  | {
      articles: {
        index: number;
        revision: number;
        entry: ReportKeywordArticle;
        original?: ReportKeywordArticle;
      }[];
    };

export type ReportMatchTag = { text: string; important: boolean };

export type HighlightResult =
  | { terms: string[] }
  | {
      matches: {
        index: number;
        revision: number;
        marks: ArticleMarks | undefined;
        tags: ReportMatchTag[];
      }[];
    };

const worker = self as unknown as DedicatedWorkerGlobalScope;
let highlights: ReturnType<typeof prepareReportKeywordMarks> | undefined;
let translations = new Map<string, string>();

function tagsFor(article: ReportKeywordArticle): ReportMatchTag[] {
  const match = highlights?.match(article);
  if (!match) return [];
  const terms = new Map<string, ReportMatchTag>();
  for (const field of ["title", "snippet"] as const) {
    for (const { start, end, important } of match[field]) {
      const text = article[field].slice(start, end);
      const key = text.normalize("NFKC").toLowerCase();
      if (important || !terms.has(key)) terms.set(key, { text, important });
    }
  }
  return [...terms.values()].sort(
    (a, b) => Number(b.important) - Number(a.important),
  );
}

worker.onmessage = ({ data }: MessageEvent<HighlightRequest>) => {
  if ("content" in data) {
    highlights = prepareReportKeywordMarks(data.content);
    worker.postMessage({
      terms: highlights.glossary(data.queryIndexes),
    } satisfies HighlightResult);
  } else if ("translations" in data) {
    translations = new Map(data.translations);
  } else {
    worker.postMessage({
      matches: data.articles.map(({ index, revision, entry, original }) => ({
        index,
        revision,
        marks: highlights?.match(entry, original ? translations : undefined),
        tags: original ? tagsFor(original) : [],
      })),
    } satisfies HighlightResult);
  }
};
