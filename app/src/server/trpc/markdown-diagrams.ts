import { TRPCError } from "@trpc/server";
import { assertMarkdownDiagrams, type MarkdownField } from "@/server/diagrams/mermaid-check";

/**
 * Refuse a human write whose markdown holds a mermaid diagram that does not
 * parse, as BAD_REQUEST carrying mermaid's message; the editors show it as
 * their save error.
 */
export function assertTrpcMarkdownDiagrams(fields: readonly MarkdownField[]): Promise<void> {
  return assertMarkdownDiagrams(
    fields,
    (message) => new TRPCError({ code: "BAD_REQUEST", message }),
  );
}

/** `key[i].body`-style fields for a list of review comments. */
export function commentBodyFields(
  key: string,
  comments: readonly { body: string }[] | undefined,
): MarkdownField[] {
  return (comments ?? []).map((comment, i) => ({
    field: `${key}[${String(i)}].body`,
    markdown: comment.body,
  }));
}
