/** One org's members, as the sidebar needs them: enough to draw an avatar and
 *  name a creator. */
export interface SidebarMember {
  userId: string;
  name: string;
  image: string | null;
}

/** Viewer first, then teammates alphabetically. A person-scope menu renders
 * its all-users control separately, immediately before this array. */
export function orderSidebarMembers<T extends SidebarMember>(
  members: readonly T[],
  viewerId: string,
): T[] {
  return [...members].sort((a, b) => {
    if (a.userId === viewerId) return b.userId === viewerId ? 0 : -1;
    if (b.userId === viewerId) return 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}
