import type { PrismaClient } from "@prisma/client";

export function gdeltCountry(code: string) {
  return /^[A-Z]{2}$/.test(code)
    ? (new Intl.Locale("und-" + code).region ?? code)
    : "";
}

export async function rssCountries(db: PrismaClient) {
  const [profiles, overrides] = await Promise.all([
    db.$queryRaw<{ country: string }[]>`
      SELECT DISTINCT UPPER(TRIM(r."configJson"->>'region')) AS country
      FROM "Profile" p JOIN "ProfileRevision" r ON r."profileId" = p.id AND r.revision = p."currentRevision"
      WHERE p."isActive" AND p."deletedAt" IS NULL AND TRIM(r."configJson"->>'region') ~ '^[A-Za-z]{2}$'
    `,
    db.rssCountry.findMany(),
  ]);
  const active = new Set(profiles.map(({ country }) => country));
  const manual = new Map(
    overrides.map(({ country, enabled }) => [country, enabled]),
  );
  return [...new Set([...active, ...manual.keys()])].sort().map((country) => ({
    country,
    active: active.has(country),
    override: manual.get(country) ?? null,
    enabled: manual.get(country) ?? active.has(country),
  }));
}
