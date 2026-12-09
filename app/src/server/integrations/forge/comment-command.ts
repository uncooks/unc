import type { AgentAddressToken } from "../routing/address-recipient";
import { MENTION_REGEX } from "@/lib/name-regex";
import MarkdownIt, { type Token } from "markdown-it";

const markdown = new MarkdownIt();
/**
 * Inline-content ranges that render as no addressable prose, recorded by the parser's own
 * rules per inline token: code spans, autolinks, whole images (alt text is an attribute) and
 * link tails (`(dest "title")` or `[ref]`). The visible label of a link stays prose.
 */
const hiddenRanges = new WeakMap<Token[], [number, number][]>();
const HIDDEN_RULES = {
  backticks: "code",
  autolink: "whole",
  image: "whole",
  link: "tail",
} as const;
for (const [name, kind] of Object.entries(HIDDEN_RULES)) {
  // A probe instance with only this rule enabled exposes the stock rule function.
  const probe = new MarkdownIt();
  probe.inline.ruler.enableOnly([name]);
  const [original] = probe.inline.ruler.getRules("");
  if (!original) throw new Error(`markdown-it inline rule ${name} is missing`);
  markdown.inline.ruler.at(name, (state, silent) => {
    const start = state.pos;
    const labelEnd =
      kind === "tail" && state.src.charCodeAt(start) === 0x5b /* [ */
        ? markdown.helpers.parseLinkLabel(state, start, true)
        : -1;
    const pushed = state.tokens.length;
    if (!original(state, silent)) return false;
    if (silent) return true;
    // An unmatched backtick run is appended as literal text without a code token.
    const literal =
      kind === "code" &&
      (state.tokens.length === pushed || state.tokens.at(-1)?.type !== "code_inline");
    if (literal || (kind === "tail" && labelEnd < 0)) return true;
    const from = kind === "tail" ? labelEnd + 1 : start;
    const ranges = hiddenRanges.get(state.tokens) ?? [];
    ranges.push([from, state.pos]);
    hiddenRanges.set(state.tokens, ranges);
    return true;
  });
}
/** Block tokens whose map covers rendered lines; other non-blank lines are reference definitions. */
const CONTENT_BLOCKS = new Set([
  "paragraph_open",
  "heading_open",
  "fence",
  "code_block",
  "html_block",
  "hr",
  "table_open",
]);
/** Bare scheme and www URLs; each match starts at a token boundary, so the scan is linear. */
const URL_SPANS = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+|(?<![\w.-])www\.\S+/g;
/** A mention starts the text or follows a character outside words and paths (`me@unc`, `/@unc` are skipped). */
const COMMENT_MENTION = new RegExp(`(?<![A-Za-z0-9_./-])${MENTION_REGEX.source}`);

/**
 * Maps each inline-content offset to its body offset. Inline content line `k` is source line
 * `firstLine + k` without its block prefix (indentation, list/quote/heading markers), so each
 * content line is located verbatim in its source line after that line's cursor. The cursor
 * keeps table cells sharing a row in order. A line the parser rewrote (tab expansion,
 * table-escape removal) falls back to aligning its characters in order.
 */
function alignInline(
  content: string,
  body: string,
  firstLine: number,
  lineOffsets: readonly number[],
  cursors: Map<number, number>,
): number[] {
  const offsets: number[] = [];
  content.split("\n").forEach((text, index) => {
    const line = firstLine + index;
    const lineStart = cursors.get(line) ?? lineOffsets[line] ?? body.length;
    const lineEnd = Math.max(lineStart, (lineOffsets[line + 1] ?? body.length + 1) - 1);
    const local = body.slice(lineStart, lineEnd).indexOf(text);
    const found = local < 0 ? -1 : lineStart + local;
    if (found >= 0) {
      for (let char = 0; char < text.length; char++) offsets.push(found + char);
      cursors.set(line, found + text.length);
    } else {
      let at = lineStart;
      // UTF-16 units keep positions aligned with the parser's string offsets.
      for (const unit of text.split("")) {
        let next = at;
        while (next < lineEnd && body[next] !== unit) next++;
        if (next < lineEnd) at = next;
        offsets.push(at);
        if (next < lineEnd) at++;
      }
      cursors.set(line, at);
    }
    offsets.push(lineEnd);
  });
  return offsets;
}

function maskComment(body: string) {
  body = body.replace(/\r\n?/g, "\n");
  const lines = body.split("\n");
  const offsets = [0];
  for (const line of lines) offsets.push((offsets.at(-1) ?? 0) + line.length + 1);
  const masked = body.split("");
  const mask = (start: number, end: number) => {
    for (let index = start; index < end; index++) masked[index] = " ";
  };
  const covered = lines.map(() => false);
  const cursors = new Map<number, number>();
  // Table cells carry no map of their own; they belong to the enclosing row.
  let row: [number, number] | null = null;
  for (const token of markdown.parse(body, {})) {
    if (token.type === "tr_open") row = token.map;
    const map = token.map ?? (token.type === "inline" ? row : null);
    if (!map) continue;
    const start = offsets[map[0]] ?? 0;
    const end = Math.min(offsets[map[1]] ?? body.length, body.length);
    if (CONTENT_BLOCKS.has(token.type))
      for (let line = map[0]; line < map[1]; line++) covered[line] = true;
    if (["blockquote_open", "fence", "code_block"].includes(token.type)) mask(start, end);
    if (token.type !== "inline") continue;
    // Every inline token advances its lines' cursors, so later table cells stay in order.
    const positions = alignInline(token.content, body, map[0], offsets, cursors);
    for (const [from, to] of (token.children && hiddenRanges.get(token.children)) ?? []) {
      const first = positions[from],
        last = positions[to - 1];
      if (to > from && first !== undefined && last !== undefined) mask(first, last + 1);
    }
  }
  lines.forEach((line, index) => {
    const start = offsets[index] ?? 0;
    if (!covered[index] && line.trim()) mask(start, start + line.length);
  });
  // Bare URLs are scanned in prose only; masked syntax bounds each match.
  const prose = masked.join("");
  for (const link of prose.matchAll(URL_SPANS)) mask(link.index, link.index + link[0].length);
  return { body, masked: masked.join("") };
}

/** The first mention outside blockquotes, code and links, for new-task commands. */
export function parseCommentCommandMention(body: string): { name: string; text: string } | null {
  const value = maskComment(body);
  const match = COMMENT_MENTION.exec(value.masked);
  if (!match?.[1]) return null;
  return { name: match[1], text: value.body.slice(match.index + match[0].length).trim() };
}

/** Ordered literal addresses; quoted, code and link regions cannot select a recipient. */
export function parseCommentAddressing(body: string): AgentAddressToken[] {
  const { masked } = maskComment(body);
  const tokens: AgentAddressToken[] = [];
  for (const match of masked.matchAll(new RegExp(COMMENT_MENTION.source, "g"))) {
    const name = match[1];
    if (name) tokens.push(name.toLowerCase() === "unc" ? { kind: "bot" } : { kind: "role", name });
    if (tokens.length >= 32) break;
  }
  return tokens;
}
