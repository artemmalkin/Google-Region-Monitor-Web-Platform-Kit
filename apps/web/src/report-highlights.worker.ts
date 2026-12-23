/// <reference lib="webworker" />

import {
  reportKeywordMarks,
  type ReportKeywordArticle,
  type ReportKeywordContent,
} from "../../../packages/core/src/collection/report-keywords";
import type { ArticleMarks } from "../../../packages/core/src/text-marks";

export type HighlightRequest =
  | { content: ReportKeywordContent }
  | { articles: { index: number; entry: ReportKeywordArticle }[] };

export type HighlightResult = { index: number; marks: ArticleMarks }[];

const worker = self as unknown as DedicatedWorkerGlobalScope;
let highlight: ReturnType<typeof reportKeywordMarks> | undefined;
worker.onmessage = ({ data }: MessageEvent<HighlightRequest>) => {
  if ("content" in data) {
    highlight = reportKeywordMarks(data.content);
    return;
  }
  const matches: HighlightResult = [];
  for (const { index, entry } of data.articles) {
    const marks = highlight?.(entry);
    if (marks) matches.push({ index, marks });
  }
  worker.postMessage(matches);
};
