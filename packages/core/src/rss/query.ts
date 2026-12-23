import {
  keywordMatcher,
  type KeywordOptions,
  type SearchText,
} from "./keywords";

type Evaluation = (text: SearchText) => number | null;
export type QueryMark = {
  text: string;
  ranges: NonNullable<
    ReturnType<ReturnType<typeof keywordMatcher>["term"]>
  >["ranges"];
  field: "title" | "description" | null;
};

type Rule = {
  evaluate: Evaluation;
  key?: string;
  missing?: "word" | "country" | "stop";
};

function scoreBranch(text: SearchText, rules: Rule[], strict: boolean) {
  const found = new Map<string | Rule, number>();
  const missing = new Map<string, NonNullable<Rule["missing"]>>();
  const onlyStops = rules.every(({ missing }) => missing === "stop");
  for (const rule of rules) {
    const score = rule.evaluate(text);
    if (score === null) {
      if (strict || !rule.missing || !rule.key) return null;
      missing.set(rule.key, rule.missing);
    } else if (score > 0 && (strict || onlyStops || rule.missing !== "stop")) {
      const key = rule.key ?? rule;
      found.set(key, Math.max(found.get(key) ?? 0, score));
    }
  }
  for (const key of found.keys()) {
    if (typeof key === "string") missing.delete(key);
  }
  if (!found.size) return missing.size ? null : 0;
  const absent = [...missing.values()];
  const words = absent.filter((kind) => kind === "word").length;
  if (
    words &&
    (found.size < 2 ||
      words > Math.min(2, Math.floor((found.size + words) / 3)))
  )
    return null;
  const countryMissing = absent.includes("country");
  const average =
    [...found.values()].reduce((sum, score) => sum + score, 0) / found.size;
  return average * (words ? 0.53 : countryMissing ? 0.72 : 1);
}

function domainRule(value: string): Evaluation {
  const domain = value
    .replace(/^"|"$/g, "")
    .replace(/^https?:\/\//i, "")
    .replace(/^\*?\./, "")
    .split(/[/:?#]/)[0]
    .replace(/\.$/, "");
  let host = "";
  try {
    if (domain && !/[@\s\\]/.test(domain))
      host = new URL("https://" + domain).hostname;
  } catch {
    // Invalid domain filters never match.
  }
  return (text) =>
    host && (text.host === host || text.host.endsWith("." + host)) ? 0 : null;
}

function negate(evaluate: Evaluation): Evaluation {
  return (text) => (evaluate(text) === null ? 0 : null);
}

export function compileRssQuery(
  query: string,
  options: KeywordOptions = {},
  mark?: (keyword: QueryMark) => void,
) {
  const { hasAlias, term } = keywordMatcher(options);
  const tokens =
    query
      .replace(/[“”„«»「」『』]/g, '"')
      .match(/[+-]?(?:[a-z]+:)?"[^"]*"|[^\s()"|]+|[()|]/giu) ?? [];
  let offset = 0;
  const domainExclusions: Evaluation[] = [];
  function group(
    depth: number,
    title = false,
    strict = false,
    excluded = false,
  ): Evaluation {
    const branches: { rules: Rule[]; strict: boolean }[] = [];
    let rules: Rule[] = [];
    let required = strict;
    let titleOnly = title;
    function nextBranch() {
      if (rules.length) branches.push({ rules, strict: required });
      rules = [];
      required = strict;
      titleOnly = title;
    }

    while (offset < tokens.length) {
      let token = tokens[offset++];
      if (token === ")" && depth) break;
      if (token === "OR" || token === "|") {
        nextBranch();
        continue;
      }
      if (token === "AND") {
        required = true;
        continue;
      }
      const negative = token === "NOT" || token.startsWith("-");
      const forced = token.startsWith("+");
      if (token === "NOT" || token === "-" || token === "+")
        token = tokens[offset++] ?? "";
      else if (negative || forced) token = token.slice(1);
      const operator = token.match(/^([a-z]+):(.*)$/is);
      const scope = operator?.[1].toLowerCase();
      let value = operator?.[2] ?? token;
      if (scope === "site") {
        const rule = domainRule(value);
        if (negative && depth === 0) domainExclusions.push(negate(rule));
        else rules.push({ evaluate: negative ? negate(rule) : rule });
        continue;
      }
      if (
        scope &&
        !["intitle", "allintitle", "intext", "allintext"].includes(scope)
      )
        continue;
      if (!negative && (scope === "allintitle" || scope === "allintext"))
        titleOnly = scope === "allintitle";
      const inTitle = scope ? scope.endsWith("title") : titleOnly;
      if (scope && !value) value = tokens[offset++] ?? "";
      if (value === "(") {
        if (depth >= 20) return () => null;
        const nested = group(
          depth + 1,
          inTitle,
          strict || negative,
          excluded || negative,
        );
        rules.push({ evaluate: negative ? negate(nested) : nested });
        continue;
      }

      const literal = value.startsWith('"') && value.endsWith('"');
      if (!literal && !scope && !negative && !forced && !strict) {
        // Match a known multi-word name as one concept before interpreting individual words.
        let candidate = value;
        let aliasEnd = offset;
        for (let i = offset; i < Math.min(offset + 4, tokens.length); i++) {
          const word = tokens[i];
          if (
            ["AND", "OR", "NOT"].includes(word) ||
            !/^[\p{L}\p{M}][\p{L}\p{M}\d.-]*$/u.test(word)
          )
            break;
          candidate += " " + word;
          if (hasAlias(candidate)) {
            value = candidate;
            aliasEnd = i + 1;
          }
        }
        offset = aliasEnd;
      }
      const keyword = term(value, literal, !negative && !strict);
      if (!keyword) continue;
      if (!negative && !excluded && (!keyword.stop || literal))
        mark?.({
          text: literal ? value.slice(1, -1) : value,
          ranges: keyword.ranges,
          field: inTitle
            ? "title"
            : scope?.endsWith("text")
              ? "description"
              : null,
        });
      const evaluate: Evaluation = negative
        ? (text) => (keyword.match(text, inTitle) ? null : 0)
        : (text) => keyword.match(text, inTitle) || null;
      const canSkip = !negative && !forced && !literal && !scope && !inTitle;
      rules.push({
        evaluate,
        ...(!negative &&
          !literal && { key: (inTitle ? "title:" : "") + keyword.key }),
        ...(canSkip && {
          missing: keyword.country
            ? "country"
            : keyword.stop
              ? "stop"
              : keyword.omittable
                ? "word"
                : undefined,
        }),
      });
    }
    nextBranch();
    return (text) => {
      let best: number | null = null;
      for (const branch of branches) {
        const score = scoreBranch(text, branch.rules, branch.strict);
        if (score !== null) best = Math.max(best ?? 0, score);
      }
      return best;
    };
  }
  const evaluate = group(0);
  return (text: SearchText) =>
    domainExclusions.some((exclude) => exclude(text) === null)
      ? 0
      : (evaluate(text) ?? 0);
}

export function rssQuery(query: string, options?: KeywordOptions) {
  const evaluate = compileRssQuery(query, options);
  return (text: SearchText) => evaluate(text) > 0;
}
