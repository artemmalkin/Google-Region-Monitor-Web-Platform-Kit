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
        translated: boolean;
      }[];
    };

export type HighlightResult =
  | { terms: string[] }
  | {
      matches: {
        index: number;
        revision: number;
        marks: ArticleMarks | undefined;
      }[];
    };

const worker = self as unknown as DedicatedWorkerGlobalScope;
let highlights: ReturnType<typeof prepareReportKeywordMarks> | undefined;
let translations = new Map<string, string>();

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
      matches: data.articles.map(({ index, revision, entry, translated }) => ({
        index,
        revision,
        marks: highlights?.match(entry, translated ? translations : undefined),
      })),
    } satisfies HighlightResult);
  }
};
