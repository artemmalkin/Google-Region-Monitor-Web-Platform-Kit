export const googleNewsPeriods = [
  "latest",
  "1h",
  "6h",
  "12h",
  "1d",
  "3d",
  "7d",
  "30d",
] as const;
export type GoogleNewsPeriod = (typeof googleNewsPeriods)[number];
export const defaultGoogleNewsPeriod: GoogleNewsPeriod = "1d";
