type ArticleText = { title: string; snippet: string };

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const needsSegmentation =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}]/u;
const commonWords = new Set(
  (
    "and the for from with that this are was were has have but how not into new news " +
    "para por con que los las una del mas como sobre dos das com uma pelo pela quais mais " +
    "les des dans pour sur une est aux par qui avec der die das ein eine und den von mit ist " +
    "это как для что при или его она они над был будут после между ещё уже " +
    "của một các trong cho với tại theo được không những và cũng về trên"
  ).split(" "),
);

function* segmentedWords(value: string) {
  for (const { segment, isWordLike } of segmenter.segment(value))
    yield isWordLike ? segment : "";
}

function features(input: string, limit: number, phrases: boolean) {
  const value = input
    .slice(0, 1000)
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC");
  const words = needsSegmentation.test(value)
    ? segmentedWords(value)
    : (value.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []);
  const result = new Set<string>();
  let previous = "";
  let used = 0;
  for (const word of words) {
    if (
      (!needsSegmentation.test(word) && word.length < 3) ||
      word.length > 48 ||
      commonWords.has(word) ||
      !/\p{L}/u.test(word)
    ) {
      if (word.trim()) previous = "";
      continue;
    }
    result.add(word);
    if (phrases && previous) result.add(previous + " " + word);
    previous = word;
    if (++used === limit) break;
  }
  return result;
}

type Posting = { example: number; inTitle: boolean };
type Term = { weight: number; postings: Posting[] };

const maximumPostings = 48;
const exactSelectionScore = 100_000;

export function createRelevanceModel(examples: ArticleText[]) {
  const vocabulary = new Map<string, Term>();
  const sizes: { title: number; snippet: number }[] = [];
  for (const { title, snippet } of examples) {
    const titleTerms = features(title, 24, true);
    const snippetTerms = features(snippet, 44, false);
    const example = sizes.length;
    sizes.push({ title: titleTerms.size, snippet: snippetTerms.size });
    for (const word of new Set([...titleTerms, ...snippetTerms])) {
      let term = vocabulary.get(word);
      if (!term) {
        term = { weight: 0, postings: [] };
        vocabulary.set(word, term);
      }
      term.weight++;
      if (term.postings.length < maximumPostings)
        term.postings.push({
          example,
          inTitle: titleTerms.has(word),
        });
    }
  }
  // Keep the number of comparisons bounded and discount heavily repeated terms.
  for (const [word, term] of vocabulary)
    term.weight = (word.includes(" ") ? 2 : 1) / Math.sqrt(term.weight);

  return (article: ArticleText, selected: boolean) => {
    if (selected) return exactSelectionScore;
    if (!vocabulary.size) return 0;
    const title = features(article.title, 24, true);
    const snippet = features(article.snippet, 44, false);
    const matches = new Map<number, { title: number; supporting: number }>();
    for (const word of new Set([...title, ...snippet])) {
      const term = vocabulary.get(word);
      if (!term) continue;
      for (const { example, inTitle } of term.postings) {
        let match = matches.get(example);
        if (!match) {
          match = { title: 0, supporting: 0 };
          matches.set(example, match);
        }
        if (title.has(word) && inTitle) match.title += term.weight;
        else match.supporting += term.weight * (inTitle ? 1 : 0.6);
      }
    }
    let best = 0;
    for (const [example, match] of matches) {
      const size = sizes[example];
      const headline =
        match.title / Math.sqrt(Math.max(1, title.size * size.title));
      const supporting =
        match.supporting /
        Math.sqrt(
          Math.max(
            4,
            (title.size + snippet.size) * (size.title + size.snippet),
          ),
        );
      // An annotation alone can contribute only a small fraction of a title match.
      best = Math.max(best, 4 * headline + Math.min(0.2, supporting));
    }
    return Math.round(best * 10_000);
  };
}

export const reportRelevanceFields = {
  relevanceOrder: true,
  relevanceRevision: true,
  relevanceRankedAt: true,
} as const;

export function relevanceOrderFor(
  enabled: boolean,
  version: {
    gotoRevision: number;
    relevanceRevision: number | null;
    relevanceOrder: number[];
    relevanceRankedAt: Date | null;
  },
) {
  return enabled &&
    version.relevanceRevision === version.gotoRevision &&
    version.relevanceRankedAt &&
    version.relevanceOrder.length
    ? version.relevanceOrder
    : null;
}

export function reorderReportEntries<T>(entries: T[], order: number[] | null) {
  return order?.length === entries.length
    ? order.map((position) => entries[position - 1])
    : entries;
}
