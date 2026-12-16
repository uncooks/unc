export const PINNED_PR_PREFIX = "pinned-pr-v1:";
export function pinnedKey(phase: "reserved" | "possible" | "adopt", id: string) {
  return PINNED_PR_PREFIX + phase + ":" + id;
}
export function prMarker(id: string) {
  return "<!-- unc:pr:" + id + " -->\n";
}
