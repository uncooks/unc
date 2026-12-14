import { isBlankMarkdown } from "@/lib/blank-markdown";
import type { ResultCommandAttempt } from "@/lib/result-command-attempt";
import { resolveResultCommandAttempt } from "@/lib/result-command-attempt";

export type DocumentDiffTarget =
  | { kind: "proposal_diff"; proposalRef: string }
  | {
      kind: "revision_diff";
      documentRef: string;
      fromRef: string | null;
      toRef: string;
    };

/** The longest quote `document.submitDiffComments` accepts for one comment. */
export const DOCUMENT_DIFF_COMMENT_QUOTE_MAX = 8192;

/**
 * A selection's quote cut to what the comment API accepts, marked when cut.
 * The cut never splits a surrogate pair: a lone surrogate is invalid JSON text
 * for the event store.
 */
export function boundedCommentQuote(quote: string): string {
  if (quote.length <= DOCUMENT_DIFF_COMMENT_QUOTE_MAX) return quote;
  let end = DOCUMENT_DIFF_COMMENT_QUOTE_MAX - 1;
  const last = quote.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${quote.slice(0, end)}…`;
}

export interface DocumentDiffCommentDraft {
  id: string;
  field: "body";
  /** Comments anchor to the revised document only. */
  side: "after";
  line?: number;
  quote: string;
  body: string;
  changeKey?: string;
  /** Made by selecting rendered text: a live Range anchors it and it carries no `line`. */
  anchor?: "selection";
}

export interface DocumentDiffRouteContext {
  projectId: string;
  taskId: string;
  target: DocumentDiffTarget;
  resultAttemptRef?: string;
}

/** Line comments anchor to the revised text only; a deleted line takes none. */
export function documentBodyCommentAnchor(
  change:
    | { type: "insert"; lineNumber: number }
    | { type: "delete"; lineNumber: number }
    | { type: "normal"; oldLineNumber: number; newLineNumber: number },
): { side: "after"; line: number } | null {
  if (change.type === "delete") return null;
  return {
    side: "after",
    line: change.type === "insert" ? change.lineNumber : change.newLineNumber,
  };
}

export function filledDocumentDiffComments(comments: readonly DocumentDiffCommentDraft[]) {
  return comments.flatMap(({ field, side, line, quote, body }) => {
    const trimmed = body.trim();
    return trimmed
      ? [
          {
            field,
            side,
            ...(line === undefined ? {} : { line }),
            quote,
            body: trimmed,
          },
        ]
      : [];
  });
}

function feedbackPayload(feedback: string) {
  return isBlankMarkdown(feedback) ? {} : { feedback: feedback.trim() };
}

export function resolveDocumentDiffCommentAttempt(
  current: ResultCommandAttempt | null,
  context: DocumentDiffRouteContext,
  comments: readonly DocumentDiffCommentDraft[],
  createCommandId: () => string,
  feedback = "",
): ResultCommandAttempt {
  return resolveResultCommandAttempt(
    current,
    {
      ...context,
      resultAttemptRef: context.resultAttemptRef ?? null,
      comments: filledDocumentDiffComments(comments),
      ...feedbackPayload(feedback),
    },
    createCommandId,
  );
}

export function documentDiffCommentsRequest(
  context: DocumentDiffRouteContext,
  comments: readonly DocumentDiffCommentDraft[],
  commandId: string,
  feedback = "",
) {
  return {
    ...context,
    commandId,
    comments: filledDocumentDiffComments(comments),
    ...feedbackPayload(feedback),
  };
}
