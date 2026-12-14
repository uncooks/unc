import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";

type UserActTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "user-act" }>;

/** `text` as one markdown blockquote, line by line. */
function blockquote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

/** `text` as an inline code span that survives backticks inside it. */
function codeSpan(text: string): string {
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

/** `text` with the markdown that could restyle a bold label escaped. */
function escapeInline(text: string): string {
  return text.replace(/[\\`*_[\]<]/g, (ch) => `\\${ch}`);
}

function commentBlocks(ev: UserActTranscriptEvent): string[] {
  switch (ev.variant) {
    case "plan-rejected":
    case "plan-commented":
      return (ev.planComments ?? []).map((c) =>
        c.quote.trim() ? `${blockquote(c.quote)}\n\n${c.body}` : c.body,
      );
    case "result-changes-requested":
    case "diff-commented":
      return (ev.diffComments ?? []).map(
        (c) =>
          `${codeSpan(`${c.file}:${String(c.line)}`)}${c.side === "old" ? " (old)" : ""}\n\n${c.body}`,
      );
    case "document-commented":
      return (ev.documentComments ?? []).map((c) => {
        const marker =
          c.field === "body" && c.side === "after"
            ? null
            : `${codeSpan(c.field)}${c.side === "before" ? " (before)" : ""}`;
        const quoted = c.quote.trim() ? `${blockquote(c.quote)}\n\n${c.body}` : c.body;
        return marker ? `${marker}\n\n${quoted}` : quoted;
      });
    case "wireframe-commented":
      return (ev.wireframeComments ?? []).map(
        (c) => `**${escapeInline(c.elementName)}**\n\n${c.body}`,
      );
    case "result-accepted":
    case "result-merging":
    case "result-merged":
    case "result-merge-failed":
    case "result-accept-returned":
    case "plan-approved":
      return [];
  }
}

/**
 * The markdown a person's act renders in its bubble: each stored comment with
 * what it points at (the quoted plan or document text, `file:line`, or the
 * wireframe element), then the freeform feedback. Null when the person wrote nothing the
 * row stored, which keeps it one compact line.
 *
 * Both the row and `rendersProse` read this, so the bubble, the prose rhythm
 * and the avatar column cannot disagree about whether there is one.
 */
export function userActBody(ev: UserActTranscriptEvent): string | null {
  const blocks = commentBlocks(ev);
  if (
    (ev.variant === "plan-rejected" ||
      ev.variant === "diff-commented" ||
      ev.variant === "document-commented" ||
      ev.variant === "result-changes-requested" ||
      ev.variant === "result-accept-returned" ||
      ev.variant === "wireframe-commented") &&
    ev.feedback
  ) {
    blocks.push(ev.feedback);
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

export function userActFailureReason(ev: UserActTranscriptEvent): string | undefined {
  return ev.variant === "result-merge-failed" ? ev.reason : undefined;
}
