/// <reference lib="webworker" />

import {
  prepareReportKeywordMarks,
  type ReportKeywordArticle,
  type ReportKeywordContent,
  type ReportKeywordOccurrence,
} from "../../../packages/core/src/collection/report-keywords";
import type { ArticleMarks } from "../../../packages/core/src/text-marks";

export type HighlightRequest =
  | { content: ReportKeywordContent }
  | { translations: [string, string][] }
  | {
      articles: {
        index: number;
        revision: number;
        entry: ReportKeywordArticle;
        original?: ReportKeywordArticle;
      }[];
    };

export type ReportMatchTag = {
  text: string;
  localized: boolean;
};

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

function occurrenceKey({
  field,
  start,
  end,
}: Omit<ReportKeywordOccurrence, "keyword">) {
  return `${field}:${start}:${end}`;
}

function matchArticle(
  entry: ReportKeywordArticle,
  original?: ReportKeywordArticle,
) {
  if (!original) return { marks: highlights?.match(entry), tags: [] };

  const forms = new Map<string, string>();
  const marks = highlights?.match(
    entry,
    translations,
    ({ field, keyword, start, end }) => {
      const form = entry[field].slice(start, end);
      if (/\p{Script=Cyrillic}/u.test(form) && !forms.has(keyword))
        forms.set(keyword, form);
    },
  );

  const labels = new Map<string, string>();
  const originalMarks = highlights?.match(original, undefined, (occurrence) => {
    const label =
      translations.get(occurrence.keyword) ?? forms.get(occurrence.keyword);
    if (label) labels.set(occurrenceKey(occurrence), label);
  });
  const tags = new Map<string, ReportMatchTag>();
  for (const field of ["title", "snippet"] as const) {
    for (const range of originalMarks?.[field] ?? []) {
      const { start, end } = range;
      const source = original[field].slice(start, end);
      const localized =
        labels.get(occurrenceKey({ ...range, field })) ??
        translations.get(source);
      const text = localized ?? source;
      const key = text.normalize("NFKC").toLowerCase();
      if (!tags.has(key))
        tags.set(key, { text, localized: Boolean(localized) });
    }
  }
  return {
    marks,
    tags: [...tags.values()],
  };
}

worker.onmessage = ({ data }: MessageEvent<HighlightRequest>) => {
  if ("content" in data) {
    highlights = prepareReportKeywordMarks(data.content);
    worker.postMessage({
      terms: highlights.glossary,
    } satisfies HighlightResult);
  } else if ("translations" in data) {
    translations = new Map(data.translations);
  } else {
    worker.postMessage({
      matches: data.articles.map(({ index, revision, entry, original }) => ({
        index,
        revision,
        ...matchArticle(entry, original),
      })),
    } satisfies HighlightResult);
  }
};
