import { stemmer as arabic } from "@orama/stemmers/arabic";
import { stemmer as german } from "@orama/stemmers/german";
import { stemmer as english } from "@orama/stemmers/english";
import { stemmer as spanish } from "@orama/stemmers/spanish";
import { stemmer as french } from "@orama/stemmers/french";
import { stemmer as indonesian } from "@orama/stemmers/indonesian";
import { stemmer as italian } from "@orama/stemmers/italian";
import { stemmer as portuguese } from "@orama/stemmers/portuguese";
import { stemmer as russian } from "@orama/stemmers/russian";
import { stemmer as turkish } from "@orama/stemmers/turkish";
import { stemmer as ukrainian } from "@orama/stemmers/ukrainian";
import { Converter } from "opencc-js/t2cn";

const stemmers = new Map(
  Object.entries({
    ar: arabic,
    de: german,
    en: english,
    es: spanish,
    fr: french,
    id: indonesian,
    it: italian,
    pt: portuguese,
    ru: russian,
    tr: turkish,
    uk: ukrainian,
  }),
);

const segmenter = new Intl.Segmenter("und", { granularity: "word" });
const simplified = Converter({ from: "t", to: "cn" });
const easternWord =
  /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{M}]{2,}$/u;
const latinLetter = /\p{Script=Latin}/u;
const cyrillic = /\p{Script=Cyrillic}/u;
const typoWord = /^[\p{Script=Latin}\p{Script=Cyrillic}]{5,}$/u;
const stopWords = new Set(
  "a an and as at by de da das do dos del di e el en for from in la las le les los of on or para por the to um uma un una von with y в во для и из к на о об от по с со у".split(
    " ",
  ),
);

// Common names, acronyms and concepts from the bundled monitoring profiles.
const equivalents = [
  ["Rosatom", "Росатом", "俄罗斯国家原子能公司", "ロスアトム", "로사톰"],
  ["TVEL", "ТВЭЛ"],
  ["Uranium One", "Ураниум Уан"],
  ["Westinghouse", "Westinghouse Electric", "Вестингауз", "西屋电气"],
  ["EDF", "Électricité de France"],
  ["KHNP", "Korea Hydro & Nuclear Power", "한국수력원자력"],
  ["CNNC", "China National Nuclear Corporation", "中国核工业集团", "中核集团"],
  ["BRICS", "БРИКС", "金砖国家"],
  ["Rooppur", "Ruppur", "Руппур", "রূপপুর"],
  ["Kudankulam", "Koodankulam", "Куданкулам", "கூடங்குளம்", "कुडनकुलम"],
  [
    "SMR",
    "small modular reactor",
    "small modular reactors",
    "reactor modular pequeño",
    "reactores modulares pequeños",
    "pequeno reator modular",
    "pequenos reatores modulares",
    "малый модульный реактор",
    "小型模块化反应堆",
    "小型モジュール炉",
    "소형모듈원전",
  ],
  [
    "nuclear energy",
    "nuclear power",
    "atomic energy",
    "energía nuclear",
    "energía atómica",
    "energia nuclear",
    "energia atômica",
    "атомная энергетика",
    "ядерная энергия",
    "核电",
    "原子力",
    "원자력",
    "điện hạt nhân",
  ],
  [
    "nuclear power plant",
    "nuclear power station",
    "nuclear plant",
    "central nuclear",
    "usina nuclear",
    "planta nuclear",
    "атомная электростанция",
    "АЭС",
    "核电站",
    "原発",
    "PLTN",
    "โรงไฟฟ้านิวเคลียร์",
  ],
];

export type KeywordOptions = {
  resultLangs?: string | string[];
  interfaceLang?: string;
  region?: string;
};

function languageCodes(options: KeywordOptions) {
  const requested = Array.isArray(options.resultLangs)
    ? options.resultLangs.join(" ")
    : options.resultLangs;
  const values = requested?.trim() || options.interfaceLang || "";
  return [
    ...new Set(
      values
        .toLowerCase()
        .split(/[,;|\s]+/)
        .map((code) => code.replace(/^lang_/, "").split("-")[0])
        .filter((code) => /^[a-z]{2,3}$/.test(code))
        .concat("en"),
    ),
  ];
}

export function searchWords(value: string) {
  const normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u00ad\u200b-\u200f\ufeff]/g, "")
    .replace(/['’ʼ]/g, " ")
    .replace(/\b(?:[a-z]\.){2,}[a-z]?\b/gi, (initials) =>
      initials.replaceAll(".", ""),
    );
  return Array.from(segmenter.segment(normalized), ({ segment, isWordLike }) =>
    isWordLike ? segment : "",
  ).filter(Boolean);
}

function foldWord(word: string, chinese: boolean) {
  if (latinLetter.test(word)) {
    return word
      .replace(/\p{Script=Latin}\p{M}*/gu, (letter) =>
        letter.normalize("NFD").replace(/\p{M}/gu, ""),
      )
      .replaceAll("đ", "d");
  }
  if (chinese && /\p{Script=Han}/u.test(word)) return simplified(word);
  return word.replaceAll("ё", "е");
}

function stemsFor(word: string, languages: string[]) {
  if (cyrillic.test(word))
    return languages.includes("uk") ? ["uk", "ru"] : ["ru"];
  if (latinLetter.test(word))
    return languages.filter(
      (code) => stemmers.has(code) && !["ru", "uk", "ar"].includes(code),
    );
  return /\p{Script=Arabic}/u.test(word) ? ["ar"] : [];
}

function stemKeys(word: string, code: string, chinese: boolean) {
  const stem = stemmers.get(code)!;
  // Portuguese plurals in -ões and -ães do not stem to the same form as -ão.
  const singular = code === "pt" ? word.replace(/(?:ões|ães)$/u, "ão") : word;
  const forms =
    singular === word ? [word, stem(word)] : [word, stem(word), stem(singular)];
  return forms
    .map((form) => foldWord(form, chinese))
    .filter((form) => form.length >= 3);
}

function oneEditAway(first: string, second: string) {
  if (Math.abs(first.length - second.length) > 1) return false;
  const [short, long] =
    first.length <= second.length ? [first, second] : [second, first];
  let at = 0;
  while (at < short.length && short[at] === long[at]) at++;
  if (short.length !== long.length)
    return short.slice(at) === long.slice(at + 1);
  return (
    short.slice(at + 1) === long.slice(at + 1) ||
    (short[at] === long[at + 1] &&
      short[at + 1] === long[at] &&
      short.slice(at + 2) === long.slice(at + 2))
  );
}

type TextRange = { start: number; end: number };

function positionedWords(value: string) {
  return Array.from(segmenter.segment(value)).flatMap(
    ({ segment, index, isWordLike }) =>
      isWordLike
        ? searchWords(segment).map((token) => ({
            token,
            start: index,
            end: index + segment.length,
          }))
        : [],
  );
}

type SearchField = ReturnType<typeof searchField>;
function searchField(value: string, chinese: boolean) {
  const tokens = searchWords(value);
  const exact = new Set(tokens);
  const normalized = tokens.map((word) => foldWord(word, chinese));
  const folded = new Set(normalized);
  const phrase = " " + tokens.join(" ") + " ";
  const foldedPhrase = " " + normalized.join(" ") + " ";
  const stemIndex = new Map<string, Set<string>>();
  const typos = new Map<string, boolean>();
  let compact: string | undefined;
  let positions: ReturnType<typeof positionedWords> | undefined;
  return {
    positions: () => (positions ??= positionedWords(value)),

    exact,
    folded,
    phrase,
    foldedPhrase,
    compactIncludes(word: string) {
      compact ??= foldedPhrase.replaceAll(" ", "");
      return compact.includes(word);
    },
    hasStem(code: string, key: string) {
      let stems = stemIndex.get(code);
      if (!stems) {
        stems = new Set();
        for (const token of exact) {
          if (token.length >= 4)
            for (const form of stemKeys(token, code, chinese)) stems.add(form);
        }
        stemIndex.set(code, stems);
      }
      return stems.has(key);
    },
    hasTypo(word: string) {
      if (!typos.has(word)) {
        typos.set(
          word,
          normalized.some(
            (candidate) =>
              typoWord.test(candidate) && oneEditAway(word, candidate),
          ),
        );
      }
      return typos.get(word)!;
    },
  };
}

export function articleSearchText(
  article: {
    title: string;
    description: string;
    url: string;
    publisherDomain?: string;
  },
  options: KeywordOptions = {},
) {
  const chinese = languageCodes(options).includes("zh");
  return {
    title: searchField(article.title, chinese),
    description: searchField(article.description, chinese),
    host:
      article.publisherDomain ??
      new URL(article.url).hostname.replace(/\.$/, ""),
  };
}

export type SearchText = ReturnType<typeof articleSearchText>;

const aliasIndex = new Map<boolean, Map<string, string[]>>();
export function keywordMatcher(options: KeywordOptions) {
  const languages = languageCodes(options);
  const chinese = languages.includes("zh");
  const normalize = (value: string) =>
    searchWords(value)
      .map((token) => foldWord(token, chinese))
      .join(" ");
  let aliases = aliasIndex.get(chinese);
  if (!aliases) {
    aliases = new Map(
      equivalents.flatMap((group) =>
        group.map((variant) => [normalize(variant), group] as const),
      ),
    );
    aliasIndex.set(chinese, aliases);
  }
  const knownAliases = aliases;
  const region = options.region?.trim().toUpperCase();
  const localNames = new Set(
    region && /^[A-Z]{2}$/.test(region)
      ? [...languages, "ru"].map((language) =>
          normalize(
            new Intl.DisplayNames(language, { type: "region" }).of(region) ??
              "",
          ),
        )
      : [],
  );

  const wordFields = new Map<string, SearchField>();
  function wordField(token: string) {
    const cached = wordFields.get(token);
    if (cached) return cached;
    const field = searchField(token, chinese);
    if (wordFields.size < 4096) wordFields.set(token, field);
    return field;
  }

  function wordMatch(token: string, approximate: boolean, acronym: boolean) {
    const folded = foldWord(token, chinese);
    const stems =
      !acronym && token.length >= 4
        ? stemsFor(token, languages).flatMap((code) =>
            stemKeys(token, code, chinese).map((key) => [code, key] as const),
          )
        : [];
    return (field: SearchField) => {
      if (field.exact.has(token)) return 1;
      if (field.folded.has(folded)) return 0.94;
      if (easternWord.test(folded) && field.compactIncludes(folded)) return 0.9;
      if (stems.some(([code, key]) => field.hasStem(code, key))) return 0.86;
      if (
        approximate &&
        !acronym &&
        folded.length >= 6 &&
        typoWord.test(folded) &&
        field.hasTypo(folded)
      )
        return 0.66;
      return 0;
    };
  }

  return {
    hasAlias: (value: string) => knownAliases.has(normalize(value)),
    term(value: string, literal: boolean, approximate: boolean) {
      const tokens = searchWords(value);
      if (!tokens.length) return undefined;
      const key = normalize(value);
      const acronym = /^[\p{Lu}.]{2,5}$/u.test(value);
      const words = tokens.map((token) =>
        wordMatch(token, approximate, acronym),
      );
      const phrase = " " + tokens.join(" ") + " ";
      const alternates =
        literal || !approximate
          ? []
          : (knownAliases.get(key) ?? [])
              .map((alias) => ({
                tokens: searchWords(alias),
                folded: " " + normalize(alias) + " ",
              }))
              .filter(({ folded }) => folded !== " " + key + " ")
              .map(({ tokens, folded }) => ({
                folded,
                tokens: tokens.map((token) => foldWord(token, chinese)),
                word:
                  tokens.length === 1
                    ? wordMatch(tokens[0], false, false)
                    : undefined,
              }));
      function match(text: SearchText, titleOnly: boolean) {
        const fields = titleOnly
          ? [text.title]
          : [text.title, text.description];
        if (literal)
          return Math.max(
            ...fields.map((field, index) =>
              field.phrase.includes(phrase) ? (index ? 0.76 : 1) : 0,
            ),
          );
        const grades = words.map((word) =>
          Math.max(
            word(text.title),
            titleOnly ? 0 : word(text.description) * 0.76,
          ),
        );
        let score = grades.every(Boolean)
          ? grades.reduce((total, grade) => total + grade, 0) / grades.length
          : 0;
        for (const [index, field] of fields.entries()) {
          if (
            alternates.some(({ word, folded }) =>
              word ? word(field) >= 0.86 : field.foldedPhrase.includes(folded),
            )
          )
            score = Math.max(score, index ? 0.64 : 0.84);
        }
        return score;
      }
      function ranges(field: SearchField, consecutive = false): TextRange[] {
        function occurrences(
          length: number,
          matches: (token: string, index: number) => boolean,
        ) {
          const positions = field.positions();
          const hits: TextRange[] = [];
          for (let at = 0; at + length <= positions.length; at++) {
            const sequence = positions.slice(at, at + length);
            if (sequence.every(({ token }, index) => matches(token, index))) {
              hits.push({
                start: sequence[0].start,
                end: sequence[length - 1].end,
              });
            }
          }
          return hits;
        }
        if (literal)
          return field.phrase.includes(phrase)
            ? occurrences(
                tokens.length,
                (token, index) => token === tokens[index],
              )
            : [];
        if (consecutive && words.length > 1) {
          return words.every((word) => word(field) > 0)
            ? occurrences(
                words.length,
                (token, index) => words[index](wordField(token)) > 0,
              )
            : [];
        }
        const activeWords = words.filter((word) => word(field) > 0);
        const activeAliases = alternates.filter(({ word, folded }) =>
          word ? word(field) >= 0.86 : field.foldedPhrase.includes(folded),
        );
        if (!activeWords.length && !activeAliases.length) return [];
        const hits = field.positions().filter(({ token }) => {
          const single = wordField(token);
          return (
            activeWords.some((word) => word(single) > 0) ||
            activeAliases.some(({ word }) => (word?.(single) ?? 0) >= 0.86)
          );
        });
        return [
          ...hits,
          ...activeAliases.flatMap((alias) =>
            alias.word
              ? []
              : occurrences(
                  alias.tokens.length,
                  (token, index) =>
                    foldWord(token, chinese) === alias.tokens[index],
                ),
          ),
        ];
      }
      return {
        match,
        ranges,
        key,
        stop: tokens.length === 1 && stopWords.has(key),
        country: localNames.has(key),
        // A named entity, acronym, or number cannot be dropped from a partial match.
        omittable:
          tokens.length === 1 &&
          /^\p{L}[\p{L}\p{M}]{3,}$/u.test(key) &&
          !acronym &&
          !knownAliases.has(key),
      };
    },
  };
}
