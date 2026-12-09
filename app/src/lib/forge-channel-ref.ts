export interface ForgeChannelRef {
  host: string;
  repoId: string;
  targetKind: "issue" | "pr";
  number: number;
}

export function forgeChannelRefKey({ host, repoId, targetKind, number }: ForgeChannelRef): string {
  return JSON.stringify([host, repoId, targetKind, number]);
}

export function forgeItemKindLabel(provider: string, targetKind: ForgeChannelRef["targetKind"]) {
  return targetKind === "issue" ? "Issue" : provider === "gitlab" ? "MR" : "PR";
}

/** Provider links may point to self-managed installations, but never execute script. */
export function forgeChannelWebUrl(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
    )
      return parsed.href;
  } catch {
    // A row with no usable URL still has a display label.
  }
  return undefined;
}
