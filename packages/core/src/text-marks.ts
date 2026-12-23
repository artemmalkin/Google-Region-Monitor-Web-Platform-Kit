export type TextMark = { start: number; end: number; important: boolean };
export type ArticleMarks = { title: TextMark[]; snippet: TextMark[] };

export function markedParts(value: string, ranges: TextMark[] = []) {
  const parts: {
    text: string;
    kind: "normal" | "keyword" | "important";
    start: number;
  }[] = [];
  let end = 0;
  for (const range of ranges) {
    if (end < range.start)
      parts.push({
        text: value.slice(end, range.start),
        kind: "normal",
        start: end,
      });
    parts.push({
      text: value.slice(range.start, range.end),
      kind: range.important ? "important" : "keyword",
      start: range.start,
    });
    end = range.end;
  }
  if (end < value.length)
    parts.push({ text: value.slice(end), kind: "normal", start: end });
  return parts;
}
