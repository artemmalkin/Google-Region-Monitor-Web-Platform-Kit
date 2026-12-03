import type { Profile } from "./api";

export function groupProfiles(profiles: Profile[]) {
  const groups = new Map<string, Profile[]>();
  for (const profile of profiles) {
    const group = profile.profileGroup?.trim() ?? "";
    const members = groups.get(group) ?? [];
    members.push(profile);
    groups.set(group, members);
  }
  return [...groups].sort(([first], [second]) =>
    first && second
      ? first.localeCompare(second, "ru")
      : Number(!first) - Number(!second),
  );
}
