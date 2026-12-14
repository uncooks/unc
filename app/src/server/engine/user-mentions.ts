import { fromMarkdown } from "mdast-util-from-markdown";
import { parseCustomLink } from "@/lib/custom-link";

/** Only authored Markdown links count: quoted and code content cannot ping people. */
export function extractUserMentions(markdown: readonly string[]): string[] {
  const recipients = new Set<string>();
  interface Node {
    type: string;
    url?: string;
    position?: { start: { offset?: number } };
    children?: readonly Node[];
  }
  const visit = (node: Node, source: string): void => {
    if (node.type === "blockquote" || node.type === "code" || node.type === "inlineCode") return;
    // User autolinks also have link nodes; only an explicit pill
    // link is an authored mention, not a bare URL made clickable by Markdown.
    const start = node.position?.start.offset;
    if (node.type === "link" && node.url && start !== undefined && source[start] === "[") {
      const link = parseCustomLink(node.url);
      if (link?.kind === "user") recipients.add(link.userId);
    }
    for (const child of node.children ?? []) visit(child, source);
  };
  for (const body of markdown) visit(fromMarkdown(body), body);
  return [...recipients];
}

/** Whether the text pills a user other than its author. */
export function isPeopleAddressed(markdown: string, authorId: string): boolean {
  return extractUserMentions([markdown]).some((userId) => userId !== authorId);
}
