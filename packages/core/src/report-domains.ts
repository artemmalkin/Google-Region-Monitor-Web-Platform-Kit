export const reportDomainFilterLength = 1000;

export function parseReportDomains(text: string): string[] | null {
  const domains = new Set<string>();
  for (const raw of text.split(/[,;\s]+/).filter(Boolean)) {
    const value = raw.replace(/^\*?\./, "");
    try {
      const url = new URL(value.includes("://") ? value : "https://" + value);
      const host = url.hostname.replace(/\.$/, "").toLowerCase();
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        host.length > 253 ||
        !host
          .split(".")
          .every((label) =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
          )
      )
        return null;
      domains.add(host);
    } catch {
      return null;
    }
  }
  const result = [...domains];
  return result.join(",").length <= reportDomainFilterLength ? result : null;
}
