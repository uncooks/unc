"use client";

import type { Ref } from "react";
import { FieldSection } from "./field-diff-section";
import type { CommentProse, CommentUploadGate } from "@/components/inline-comment";
import { MarkdownView } from "@/components/markdown-view";
import { PlanDiffView } from "@/components/plan-diff-view";
import { PlanReview, type PlanComment, type PlanReviewHandle } from "@/components/plan-review";

/** Selection comments on the rendered field, owned by the host. */
export interface RenderedFieldReview {
  comments: PlanComment[];
  onAddComment: (comment: PlanComment) => void;
  onEditComment: (id: string, body: string) => void;
  onRemoveComment: (id: string) => void;
  uploadGate: CommentUploadGate;
  reviewRef: Ref<PlanReviewHandle>;
  /** The host's comment field scope, so uploads and references behave as in its other comments. */
  prose: CommentProse | null;
  holdText?: (read: () => string) => () => void;
  /** The host's review root: focus returns there when a comment closes. */
  returnFocus?: HTMLElement | null;
  /** The host's batch is sending: cards are read-only and Save waits. */
  pending?: boolean;
}

/** What a rendered field draws; only the new snapshot takes selection comments. */
export type RenderedFieldView =
  | { view?: "diff" | "before"; review?: never }
  | { view: "after"; review?: RenderedFieldReview };

/**
 * The same field rendered as markdown. `view` picks what is drawn: the
 * insertions and deletions marked inline (`diff`), or one snapshot alone
 * (`before` / `after`). With `review`, selected text in `after` takes comments.
 */
export function RenderedFieldDiffSection({
  label,
  testId,
  before,
  after,
  projectId,
  taskId,
  view = "diff",
  bare = false,
  review,
}: {
  label?: string;
  testId: string;
  before: string;
  after: string;
  projectId?: string;
  taskId?: string;
  /** No card: the field is the surface's whole reading column. */
  bare?: boolean;
} & RenderedFieldView) {
  if (view === "diff") {
    return (
      <FieldSection label={label} testId={testId} bare={bare}>
        <PlanDiffView
          oldContent={before}
          newContent={after}
          projectId={projectId}
          taskId={taskId}
          scrollable={false}
        />
      </FieldSection>
    );
  }
  const testIdSuffix = view === "before" ? "old" : "new";
  const commented =
    review && projectId !== undefined
      ? {
          ref: review.reviewRef,
          projectId,
          taskId: review.prose?.taskId ?? taskId,
          repoUrl: review.prose?.repoUrl,
          defaultBranch: review.prose?.defaultBranch,
          onUploaded: review.prose?.onUploaded,
          attachesDocuments: review.prose?.attachesDocuments,
          holdText: review.holdText,
          uploadGate: review.uploadGate,
          comments: review.comments,
          onAddComment: review.onAddComment,
          onEditComment: review.onEditComment,
          onRemoveComment: review.onRemoveComment,
          returnFocus: review.returnFocus,
          pending: review.pending,
        }
      : null;
  return (
    <FieldSection label={label} testId={testId} bare={bare}>
      <div className="p-4" data-testid={`document-diff-${testIdSuffix}-body`}>
        {commented ? (
          <PlanReview {...commented} content={after} />
        ) : (
          <MarkdownView
            value={view === "before" ? before : after}
            projectId={projectId}
            taskId={taskId}
            className="text-sm text-t1"
          />
        )}
      </div>
    </FieldSection>
  );
}
