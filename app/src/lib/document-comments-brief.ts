import { formatRegionComment, type RegionCommentLine } from "@/lib/region-comment-lines";

export type DocumentRegionComment = RegionCommentLine;

function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, (char) => `\\${char}`);
}

/**
 * The brief a task created from document comments opens with: a header linking
 * the exact revision the comments were made on, then blank-line-separated
 * comment entries: `L<line> "<quote>": <note>` (`region-comment-lines.ts`).
 * Blank comments are dropped.
 */
export function formatDocumentCommentsBrief(input: {
  title: string;
  ref: string;
  comments: readonly DocumentRegionComment[];
}): string {
  const title = input.title.trim() || "Untitled document";
  const header = `Comments on [${escapeLinkText(title)}](${input.ref}):`;
  const comments = input.comments.filter((comment) => comment.body.trim().length > 0);
  return comments.length > 0
    ? `${header}\n\n${comments.map(formatRegionComment).join("\n\n")}`
    : header;
}
