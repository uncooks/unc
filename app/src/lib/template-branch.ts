import { normalizeBranchName } from "./git-ref";
import { parsePlaceholders } from "@/server/integrations/routing/template-language/placeholders";

/** Keep branch-template syntax distinct from the rendered Git ref validation. */
export function normalizeBranchTemplate(raw: string | null) {
  try {
    if (
      raw !== null &&
      parsePlaceholders(raw, { singleLine: true }).some((part) => part.kind === "placeholder")
    )
      return { ok: true as const, value: raw.trim() };
  } catch {
    return { ok: false as const, reason: "invalid_base_branch" as const };
  }
  return normalizeBranchName(raw);
}

export function hasBranchPlaceholders(raw: string): boolean {
  try {
    return parsePlaceholders(raw, { singleLine: true }).some((part) => part.kind === "placeholder");
  } catch {
    return false;
  }
}
