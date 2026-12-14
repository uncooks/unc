import { workflowMatchesType } from "@/lib/task-identity-options";

interface LiveMarkdownReader {
  getMarkdown: () => string;
}

export function serializeQuickCreateBrief(
  editor: LiveMarkdownReader | null,
  debouncedBrief: string,
): string {
  return (editor?.getMarkdown() ?? debouncedBrief).replace(/\\\n/g, "\n").trim();
}

export type QuickCreateIntent = "code" | "answer" | "collab" | "manager";

export function quickCreateIntent(
  stored: string,
  hasRepo: boolean,
  managerSelected: boolean,
): QuickCreateIntent {
  if (managerSelected) return "manager";
  // `chat` is an accepted spelling of the Collab Type in saved drafts.
  if (stored === "collab" || stored === "chat") return "collab";
  return stored === "answer" || !hasRepo ? "answer" : "code";
}

export function quickCreateWorkflowMatches(
  intent: QuickCreateIntent,
  workflow: { isGoalWorkflow: boolean; isCollabWorkflow: boolean },
): boolean {
  return intent !== "manager" && workflowMatchesType(intent, workflow);
}

/** A <=31 char task slug from free text; `fallback` when nothing slug-worthy remains. */
export function slugFromBrief(text: string, fallback = "task"): string {
  return (
    text
      .trim()
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 31)
      // SLUG_REGEX needs a leading letter and no trailing hyphen, which the
      // cut can leave behind.
      .replace(/-+$/, "")
      .replace(/^[^a-z]+/, "") || fallback
  );
}

const MANAGER_TITLE_MAX = 120;

/**
 * A Manager task's title: the brief's first non-empty line without its
 * leading markdown markers, cut at a word boundary past 120 characters.
 */
export function managerTitleFromBrief(brief: string): string {
  const line =
    brief
      .split("\n")
      .map((l) =>
        l
          .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)*/, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .find((l) => l.length > 0) ?? "";
  if (line.length <= MANAGER_TITLE_MAX) return line || "Manager";
  const cut = line.slice(0, MANAGER_TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > MANAGER_TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
