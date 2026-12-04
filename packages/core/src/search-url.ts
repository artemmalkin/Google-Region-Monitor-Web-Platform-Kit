export const google = "https://www.google.com";
const periods = {
  hour: "h",
  day: "d",
  week: "w",
  month: "m",
  year: "y",
  all: "",
};
const languages = new Map(
  "ar bg ca zh-CN zh-TW hr cs da nl en et fi fr de el iw hu is id it ja ko lv lt no pl pt ro ru sr sk sl es sv th tr vi"
    .split(" ")
    .map((code) => [code.toLowerCase(), code]),
);
const localeAliases = new Map(
  Object.entries({
    "en-gb": "en",
    "fr-ca": "fr",
    "pt-br": "pt",
    "pt-pt": "pt",
    "es-419": "es",
    "sr-latn": "sr",
    he: "iw",
  }),
);

export function resultLanguageFilter(requested: string | string[]) {
  const values = (
    Array.isArray(requested) ? requested : requested.split(/[,;|\s]+/)
  )
    .map((item) =>
      item
        .trim()
        .replace(/^lang_/i, "")
        .toLowerCase(),
    )
    .filter(Boolean);
  const codes = values.map((value) =>
    languages.get(localeAliases.get(value) ?? value),
  );
  if (codes.some((code) => !code)) return "";
  return [...new Set(codes)].map((code) => "lang_" + code).join("|");
}

export function googleSearchUrl(
  query: string,
  config: {
    region?: string;
    interfaceLang?: string;
    resultLangs?: string | string[];
    resultLanguageFilter?: string;
    period?: string;
  },
  source: string = "web",
) {
  const url = new URL("/search", google);
  url.searchParams.set("q", query);
  const interfaceLang = config.interfaceLang?.trim() ?? "";
  const region = config.region?.trim() ?? "";
  if (/^[A-Za-z]{2}(?:-[A-Za-z0-9]{2,8})*$/.test(interfaceLang))
    url.searchParams.set("hl", interfaceLang);
  if (/^[A-Za-z]{2}$/.test(region))
    url.searchParams.set("gl", region.toUpperCase());
  const lr =
    config.resultLanguageFilter ??
    resultLanguageFilter(config.resultLangs ?? []);
  if (lr) url.searchParams.set("lr", lr);
  const period = periods[config.period as keyof typeof periods];
  if (typeof period === "string" && period)
    url.searchParams.set("tbs", "qdr:" + period);
  if (source === "scrape") url.searchParams.set("filter", "0");
  if (source === "news" || source === "ai_mode")
    url.searchParams.set("udm", source === "news" ? "12" : "50");
  return url;
}
