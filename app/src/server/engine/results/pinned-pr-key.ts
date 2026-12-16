export const PINNED_PR_PREFIX = "pinned-pr-v1:";
export function pinnedKey(phase: "reserved" | "possible" | "adopt", id: string) {
  return PINNED_PR_PREFIX + phase + ":" + id;
}
export function prMarker(id: string) {
  return "<!-- unc:pr:" + id + " -->\n";
}

/** Only the exact saved HTTP :80 pin loses its port in the scalar URL.host stamp. */
export function legacyGitlabHost(provider: string, repoUrl: string, effectiveHost: string) {
  return provider === "gitlab" &&
    effectiveHost.endsWith(":80") &&
    repoUrl.startsWith("http://" + effectiveHost + "/")
    ? effectiveHost.slice(0, -3)
    : null;
}
