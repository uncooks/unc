import { unescapeMarkdownText, withoutEmptyLinePlaceholders } from "@/lib/markdown-render";

/**
 * Flatten Markdown source down to a single-line plain-text label.
 *
 * For anywhere a Markdown-authored string is rendered as one span in a fixed
 * row — an `ask_user` question title, a sidebar task row. Block syntax (tables,
 * headings, code fences, lists) either blows up the layout or leaks its markers
 * as literal `#`/`**`/`|` characters. Strip aggressively, collapse whitespace,
 * cap with an ellipsis. The full Markdown stays wherever it is rendered
 * properly — the transcript bubble, the task brief.
 *
 * What comes out has to be the same TEXT the rendered surfaces show, or one
 * task reads two ways depending on which pane it is in:
 *
 * - **Angle brackets are text.** `renderMarkdownToHtml` runs `html: false`, so
 *   markdown-it escapes rather than injects and `Task<T>` renders as typed.
 *   Preserve bracketed text such as a title's generic parameter,
 *   a `/r/<shortId>` path segment, or a `hint_stat_<id>` placeholder.
 * - **Entities are their characters.** markdown-it decodes `&lt;` before it
 *   renders, so brackets escaped in an agent's title read as literal
 *   brackets in both the transcript and the sidebar row and its tooltip.
 */
export function stripMarkdownToPlainText(md: string, maxChars = 120): string {
  let s = md;
  // Drop fenced code blocks entirely (```...```)
  s = s.replace(/```[\s\S]*?```/g, " ");
  // Inline code → keep content
  s = s.replace(/`([^`]*)`/g, "$1");
  // Images ![alt](url) → alt
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Links [text](url) → text
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Reference-style link defs [foo]: url
  s = s.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "");
  // Autolinks <https://example.com> → the URL, which is what they render as.
  s = s.replace(/<((?:[a-z][a-z0-9+.-]*:|mailto:)[^\s<>]+)>/gi, "$1");
  // Heading markers (#, ##, ...)
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  // Blockquote marker
  s = s.replace(/^\s{0,3}>\s?/gm, "");
  // Unordered list bullets and ordered list numbers
  s = s.replace(/^\s{0,3}[-*+]\s+/gm, "");
  s = s.replace(/^\s{0,3}\d+\.\s+/gm, "");
  // Table pipes
  s = s.replace(/\|/g, " ");
  // Horizontal rules
  s = s.replace(/^\s*([-*_])\1{2,}\s*$/gm, "");
  // Emphasis markers ** * ~~ — asterisks emphasise mid-word in CommonMark, so
  // they come off wherever they appear.
  s = s.replace(/(\*\*|~~)([^*~]+)\1/g, "$2");
  s = s.replace(/\*([^*]+)\*/g, "$1");
  // Underscores do NOT emphasise mid-word (CommonMark's flanking rule), and
  // snake_case is what this list is full of: `hint_stat_<id>` and
  // NOVELS_FALLBACK_WEB_URL were being rewritten to `hintstat<id>` and
  // NOVELSFALLBACK_URL in every row and tooltip. Only a run bounded by
  // non-word characters is emphasis here, as it is in the renderer.
  s = s.replace(/(^|\W)__([^_]+)__(?!\w)/g, "$1$2");
  s = s.replace(/(^|\W)_([^_]+)_(?!\w)/g, "$1$2");
  // Entities and backslash escapes, LAST: a `&#42;` decoded any earlier would
  // be read as emphasis by the rules above, which the renderer never does.
  s = unescapeMarkdownText(s);
  // Collapse all whitespace to single spaces
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > maxChars) {
    return `${s.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return s;
}

/**
 * `stripMarkdownToPlainText` for a label a reader sees. Empty-line placeholder
 * paragraphs (Milkdown's `<br />`) are dropped from the whole source first, as
 * the rendered view shows them as empty lines. Text the app sends elsewhere
 * (an issue title, a message) keeps `stripMarkdownToPlainText`.
 */
export function stripMarkdownForDisplay(md: string, maxChars = 120): string {
  return stripMarkdownToPlainText(withoutEmptyLinePlaceholders(md), maxChars);
}
