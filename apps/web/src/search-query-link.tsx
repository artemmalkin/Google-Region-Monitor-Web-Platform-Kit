import {
  manualSearchUrls,
  type GoogleSearchSettings,
} from "../../../packages/core/src/search-url";

const labels: Record<string, string> = {
  web: "Веб-поиск",
  news: "Новости",
  scrape: "Scrape",
};

export function SearchQueryLink({
  query,
  label,
  settings,
}: {
  query: string;
  label?: string;
  settings: GoogleSearchSettings;
}) {
  if (
    settings.period === "custom" &&
    (!settings.dateRange?.from ||
      !settings.dateRange.to ||
      settings.dateRange.from > settings.dateRange.to)
  ) {
    return (
      <span
        className="muted"
        title="Для проверки запроса сначала укажите обе даты"
      >
        {label ?? query}
      </span>
    );
  }
  const sources = manualSearchUrls(query, settings);
  return (
    <span className="manual-search-links">
      {sources.map(({ source, url }, index) => (
        <a
          key={source}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={
            index ? (labels[source] ?? source) + " · " + query : undefined
          }
        >
          {index ? (labels[source] ?? source) : (label ?? query)}
        </a>
      ))}
    </span>
  );
}
