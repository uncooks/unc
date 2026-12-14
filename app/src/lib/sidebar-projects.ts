/** The left sidebar's projects, grouped per org in the viewer's order. */

export interface ProjectRow {
  id: string;
  slug: string;
  accountId: string;
  accountSlug: string;
  accountPosition?: number;
}

export interface OrgGroup {
  accountPosition?: number;
  accountId: string;
  accountSlug: string;
  projects: ProjectRow[];
}

/** Group a flat project list into per-org groups keyed by account. */
export function groupProjectsByOrg(projects: ProjectRow[]): OrgGroup[] {
  const map = new Map<string, OrgGroup>();
  for (const p of projects) {
    let group = map.get(p.accountId);
    if (!group) {
      group = {
        accountId: p.accountId,
        accountSlug: p.accountSlug,
        accountPosition: p.accountPosition ?? 0,
        projects: [],
      };
      map.set(p.accountId, group);
    }
    group.projects.push(p);
  }
  return Array.from(map.values());
}

/** Membership order is personal; equal positions sort by slug and id. */
export function sortOrgGroups(groups: OrgGroup[]): OrgGroup[] {
  return [...groups].sort(
    (a, b) =>
      (a.accountPosition ?? 0) - (b.accountPosition ?? 0) ||
      a.accountSlug.localeCompare(b.accountSlug) ||
      a.accountId.localeCompare(b.accountId),
  );
}
