import { articleSearchText, type KeywordOptions } from "../rss/keywords";
import { compileRssQuery, type QueryMark } from "../rss/query";
import type { ArticleMarks, TextMark } from "../text-marks";

export type ReportKeywordArticle = {
  title: string;
  snippet: string;
  url?: string | null;
  redirectUrl?: string;
  sources?: { queryIndex: number }[];
};

export type ReportKeywordContent = {
  options?: {
    region?: string;
    interfaceLang?: string;
    resultLanguageFilter?: string;
  };
  queries?: { text: string }[];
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

function prepare(query: string, options: KeywordOptions) {
  const terms: QueryMark[] = [];
  const score = compileRssQuery(query, options, (term) => terms.push(term));
  return { score, terms };
}

export function rankReportEntries<T extends ReportKeywordArticle>(
  entries: T[],
  importantKeywords: string[] | undefined,
  options: KeywordOptions,
) {
  if (!importantKeywords?.length) return entries;
  const rules = importantKeywords.map((query) =>
    compileRssQuery(query, options),
  );
  return entries
    .map((entry) => {
      const text = searchText(entry, options);
      const scores = rules.map((rule) => rule(text));
      return {
        entry,
        strongest: Math.max(...scores),
        total: scores.reduce((sum, score) => sum + score, 0),
      };
    })
    .sort((a, b) => b.strongest - a.strongest || b.total - a.total)
    .map(({ entry }) => entry);
}

function mergedMarks(
  text: ReturnType<typeof searchText>,
  field: "title" | "description",
  length: number,
  regular: QueryMark[],
  important: QueryMark[],
): TextMark[] {
  const grades = new Uint8Array(length);
  for (const [terms, grade] of [
    [regular, 1],
    [important, 2],
  ] as const) {
    for (const term of terms) {
      if (term.field && term.field !== field) continue;
      for (const { start, end } of term.ranges(text[field]))
        grades.fill(grade, start, end);
    }
  }
  const marks: TextMark[] = [];
  for (let at = 0; at < grades.length;) {
    const grade = grades[at];
    const start = at++;
    while (at < grades.length && grades[at] === grade) at++;
    if (grade) marks.push({ start, end: at, important: grade === 2 });
  }
  return marks;
}

export function reportKeywordMarks({
  options: { region, interfaceLang, resultLanguageFilter } = {},
  importantKeywords,
  queries,
}: ReportKeywordContent) {
  const options = { region, interfaceLang, resultLangs: resultLanguageFilter };
  const priorities =
    importantKeywords
      ?.filter((term) => typeof term === "string")
      .slice(0, 100) ?? [];
  const importantRules = priorities.map((query) => prepare(query, options));
  const ordinaryRules = new Map<number, QueryMark[]>();
  function queryMarks(index: number) {
    const existing = ordinaryRules.get(index);
    if (existing) return existing;
    const text = queries?.[index]?.text;
    const marks =
      typeof text === "string"
        ? prepare(text.slice(0, 2048), options).terms
        : [];
    ordinaryRules.set(index, marks);
    return marks;
  }
  return (article: ReportKeywordArticle): ArticleMarks | undefined => {
    const indexes = new Set(
      (article.sources ?? []).map(({ queryIndex }) => queryIndex),
    );
    const regular = [...indexes].flatMap(queryMarks);
    if (!regular.length && !importantRules.length) return undefined;
    const text = searchText(article, options);
    const important = importantRules
      .filter(({ score }) => score(text) > 0)
      .flatMap(({ terms }) => terms);
    const title = mergedMarks(
      text,
      "title",
      article.title.length,
      regular,
      important,
    );
    const snippet = mergedMarks(
      text,
      "description",
      article.snippet.length,
      regular,
      important,
    );
    return title.length || snippet.length ? { title, snippet } : undefined;
  };
}
