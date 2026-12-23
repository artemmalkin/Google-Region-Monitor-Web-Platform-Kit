export const defaultImportantKeywordColor = "#ffd5b5";
export const keywordColorPattern = /^#[0-9a-f]{6}$/i;

export function importantKeywordStyle(color: string) {
  const backgroundColor = keywordColorPattern.test(color)
    ? color
    : defaultImportantKeywordColor;
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel =
      Number.parseInt(backgroundColor.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return { backgroundColor, color: luminance >= 0.179 ? "#000000" : "#ffffff" };
}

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
