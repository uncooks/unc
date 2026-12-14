export type NormalizedBranchName =
  | { ok: true; value: string | null }
  | { ok: false; reason: "invalid_base_branch" };

/** Validate the constructed refs/heads/<name>, with the runtime wire's string and byte limits. */
export function normalizeBranchName(raw: string | null): NormalizedBranchName {
  if (raw === null) return { ok: true, value: null };
  const value = raw.trim();
  const ref = `refs/heads/${value}`;
  if (
    !value ||
    value.length > 256 ||
    new TextEncoder().encode(value).length > 512 ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{") ||
    ref
      .split("")
      .some(
        (char) =>
          char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f || " ~^:?*[\\".includes(char),
      ) ||
    ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    return { ok: false, reason: "invalid_base_branch" };
  return { ok: true, value };
}
