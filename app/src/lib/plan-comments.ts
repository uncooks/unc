import { isBlankMarkdown } from "@/lib/blank-markdown";
import type { JsonObject } from "@/lib/json-value";

export interface PlanComment {
  id: string;
  quote: string;
  body: string;
  line?: number;
  lineEnd?: number;
}

/**
 * Maps a refused rejection draft whose Reject dialog state is the boolean
 * `rejectOpen` onto `rejectDialog`, the host that opened the dialog: a
 * drawer-origin command carries `reopen`, an inline one does not. Feedback and
 * comments restore unchanged.
 */
export function normalizeLegacyPlanRejectDraft(
  snapshot: JsonObject | undefined,
): JsonObject | undefined {
  const owner = snapshot?.ownerRef;
  const values = snapshot?.values;
  if (
    typeof owner !== "string" ||
    !owner.startsWith("plan:") ||
    !values ||
    typeof values !== "object" ||
    Array.isArray(values) ||
    typeof values.rejectOpen !== "boolean"
  )
    return snapshot;
  const { rejectOpen, ...rest } = values;
  const feedback = rest.rejectFeedback;
  const reopens = rejectOpen && typeof feedback === "string" && !isBlankMarkdown(feedback);
  return {
    ...snapshot,
    values: reopens
      ? { ...rest, rejectDialog: snapshot.reopen === undefined ? "inline" : "drawer" }
      : rest,
  };
}
