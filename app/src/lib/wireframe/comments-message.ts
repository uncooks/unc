export const WIREFRAME_COMMENT_LIMITS = Object.freeze({
  comments: 32,
  bodyBytes: 4096,
  payloadBytes: 192 * 1024,
});

export interface WireframeElementComment {
  elementId: string;
  elementName: string;
  offsetX: number;
  offsetY: number;
  body: string;
}

/** Agent delivery for one batch of comments pinned to an immutable revision. */
export function formatWireframeCommentsMessage(input: {
  ref: string;
  comments: readonly WireframeElementComment[];
  feedback?: string;
}): string {
  return [
    `Wireframe comments on ${input.ref}:`,
    ...input.comments.map(
      (comment) =>
        `- ${comment.elementName} [${comment.elementId}] at (${String(comment.offsetX)}, ${String(comment.offsetY)}) px within the element: ${comment.body}`,
    ),
    ...(input.feedback ? [`\nAdditional feedback:\n\n${input.feedback.trim()}\n`] : []),
    `Read ${input.ref} and inspect its PNG before revising, if needed.`,
  ].join("\n");
}
