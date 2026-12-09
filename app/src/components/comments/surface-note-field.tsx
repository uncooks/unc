"use client";

import {
  CommentFeedbackField,
  CommentProseProvider,
  type CommentFeedbackFieldProps,
  type CommentProse,
} from "@/components/inline-comment";

export interface SurfaceNoteFieldProps extends Omit<CommentFeedbackFieldProps, "placeholder"> {
  placeholder?: string;
  /** Omit to inherit the review scope; null deliberately selects the plain embed variant. */
  prose?: CommentProse | null;
}

/** One row of overall feedback, growing to eight rows while preserving its editor/ownership. */
export function SurfaceNoteField({
  prose,
  placeholder = "General comment…",
  ariaLabel = "General comment",
  ...props
}: SurfaceNoteFieldProps) {
  const field = <CommentFeedbackField {...props} placeholder={placeholder} ariaLabel={ariaLabel} />;
  return prose === undefined ? (
    field
  ) : (
    <CommentProseProvider value={prose}>{field}</CommentProseProvider>
  );
}
