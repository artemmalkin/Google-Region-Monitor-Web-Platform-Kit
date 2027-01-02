import {
  articleSearchText,
  keywordMatcher,
  type KeywordOptions,
} from "../rss/keywords";
import { compileRssQuery, type QueryMark } from "../rss/query";
import type { ArticleMarks, TextMark } from "../text-marks";

export type ReportKeywordArticle = {
  title: string;
  snippet: string;
  url?: string | null;
  redirectUrl?: string;
  publisherDomain?: string;
};

export type ReportKeywordContent = {
  options?: {
    region?: string;
    interfaceLang?: string;
    resultLanguageFilter?: string;
  };
  importantKeywords?: string[];
};

function searchText(article: ReportKeywordArticle, options: KeywordOptions) {
  let url = "https://example.invalid";
  try {
    url = new URL(article.url ?? article.redirectUrl ?? url).href;
  } catch {
    // Older reports may lack a parseable destination.
  }
  return articleSearchText(
    { ...article, description: article.snippet, url },
    options,
  );
}

function compileQueryMarks(query: string, options: KeywordOptions) {
  const terms: QueryMark[] = [];
  compileRssQuery(query, options, (term) => terms.push(term));
  return terms;
}

export function rankReportEntries<T extends ReportKeywordArticle>(
  entries: T[],
  importantKeywords: string[] | undefined,
  options: KeywordOptions,
) {
  if (!importantKeywords?.length) return entries;
  return sortedScores(entries.map(reportScorer<T>(importantKeywords, options)));
}

type ReportScore<T> = {
  entry: T;
  strongest: number;
  total: number;
  priority: number;
};

function reportScorer<T extends ReportKeywordArticle>(
  keywords: string[],
  options: KeywordOptions,
) {
  const rules = keywords.map((query) => compileRssQuery(query, options));
  return (entry: T): ReportScore<T> => {
    const text = searchText(entry, options);
    let strongest = 0;
    let total = 0;
    let priority = rules.length;
    for (const [index, rule] of rules.entries()) {
      const score = rule(text);
      if (score > strongest) {
        strongest = score;
        priority = index;
      }
      total += score;
    }
    return { entry, strongest, total, priority };
  };
}

function sortedScores<T>(scores: ReportScore<T>[]) {
  return scores
    .sort(
      (a, b) =>
        b.strongest - a.strongest ||
        b.total - a.total ||
        a.priority - b.priority,
    )
    .map(({ entry }) => entry);
}

export async function rerankSavedEntries<T extends ReportKeywordArticle>(
  entries: T[],
  keywords: string[],
  options: KeywordOptions,
  yieldControl: () => Promise<void>,
) {
  if (!keywords.length) return entries;
  const score = reportScorer<T>(keywords, options);
  const scores = [];
  for (const [index, entry] of entries.entries()) {
    if (index % 16 === 0) await yieldControl();
    scores.push(score(entry));
  }
  return sortedScores(scores);
}

export type ReportKeywordOccurrence = TextMark & {
  field: "title" | "snippet";
  keyword: string;
};

function mergedMarks(
  text: ReturnType<typeof searchText>,
  field: "title" | "description",
  length: number,
  important: QueryMark[],
  translatedRanges?: (term: QueryMark) => QueryMark["ranges"] | undefined,
  onOccurrence?: (occurrence: ReportKeywordOccurrence) => void,
): TextMark[] {
  const mask = new Uint8Array(length);
  for (const term of important) {
    if (term.field && term.field !== field) continue;
    const ranges = term.ranges(text[field]);
    const translated = translatedRanges?.(term)?.(text[field]);
    if (translated?.length) ranges.push(...translated);
    for (const { start, end } of ranges) {
      mask.fill(1, start, end);
      onOccurrence?.({
        start,
        end,
        keyword: term.text,
        field: field === "title" ? "title" : "snippet",
      });
    }
  }
  const marks: TextMark[] = [];
  for (let at = 0; at < mask.length;) {
    const marked = mask[at];
    const start = at++;
    while (at < mask.length && mask[at] === marked) at++;
    if (marked) marks.push({ start, end: at });
  }
  return marks;
}

export function prepareReportKeywordMarks({
  options: { region, interfaceLang, resultLanguageFilter } = {},
  importantKeywords,
}: ReportKeywordContent) {
  const options = { region, interfaceLang, resultLangs: resultLanguageFilter };
  const priorities =
    importantKeywords
      ?.filter((term) => typeof term === "string")
      .slice(0, 100) ?? [];
  const important = priorities.flatMap((query) =>
    compileQueryMarks(query, options),
  );
  const glossary = [...new Set(important.map(({ text }) => text))];

  const russian = keywordMatcher({ resultLangs: "ru" });
  const translatedTerms = new Map<string, QueryMark["ranges"] | undefined>();
  function match(
    article: ReportKeywordArticle,
    translations?: ReadonlyMap<string, string>,
    onOccurrence?: (occurrence: ReportKeywordOccurrence) => void,
  ): ArticleMarks | undefined {
    function translatedRanges(term: QueryMark) {
      const phrase = translations?.get(term.text);
      if (!phrase) return undefined;
      if (!translatedTerms.has(phrase)) {
        // Russian nouns such as «заголовок» drop the vowel in forms such as «заголовка».
        const withoutFleetingVowel = phrase.replace(
          /(\p{Script=Cyrillic}{4,})[ое]к(?![\p{L}\p{M}])/giu,
          "$1к",
        );
        const terms = [...new Set([phrase, withoutFleetingVowel])].map(
          (value) => russian.term(value, false, false),
        );
        if (translatedTerms.size >= 4096) translatedTerms.clear();
        translatedTerms.set(phrase, (field) =>
          terms.flatMap((term) => term?.ranges(field, true) ?? []),
        );
      }
      return translatedTerms.get(phrase);
    }

    if (!important.length) return undefined;
    const text = searchText(article, options);
    const title = mergedMarks(
      text,
      "title",
      article.title.length,
      important,
      translations && translatedRanges,
      onOccurrence,
    );
    const snippet = mergedMarks(
      text,
      "description",
      article.snippet.length,
      important,
      translations && translatedRanges,
      onOccurrence,
    );
    return title.length || snippet.length ? { title, snippet } : undefined;
  }
  return { glossary, match };
}

export function reportKeywordMarks(content: ReportKeywordContent) {
  return prepareReportKeywordMarks(content).match;
}
