/**
 * Region comments as agents read them: one line each, `L<line> \`<quote>\`:
 * <body>`. The line says where the comment is; the quote only says what on
 * that line, so a long one is cut to its first and last words.
 */

import * as z from "zod";
import { MAX_PG_INTEGER } from "@/lib/pg-limits";

/** The optional source-line fields a region comment carries, at every boundary that validates one. */
export const regionCommentLineFields = {
  line: z.number().int().positive().max(MAX_PG_INTEGER).optional(),
  lineEnd: z.number().int().positive().max(MAX_PG_INTEGER).optional(),
};

/** `line`/`lineEnd` copied when present, for a payload that must not carry undefined keys. */
export function regionCommentLines(comment: { line?: number; lineEnd?: number }): {
  line?: number;
  lineEnd?: number;
} {
  return {
    ...(comment.line === undefined ? {} : { line: comment.line }),
    ...(comment.lineEnd === undefined ? {} : { lineEnd: comment.lineEnd }),
  };
}

export interface RegionCommentLine {
  /** The region (plain text) the comment refers to; empty for a general note. */
  quote: string;
  body: string;
  /** 1-based source line the region starts on, when it was recorded. */
  line?: number;
  /** 1-based source line it ends on, when that is a later line. */
  lineEnd?: number;
}

const QUOTE_MAX = 60;
const QUOTE_SIDE = 28;

/** `L12`, `L12–15`, or null without a line. */
export function regionLineLabel(
  comment: Pick<RegionCommentLine, "line" | "lineEnd">,
): string | null {
  if (comment.line === undefined) return null;
  return comment.lineEnd !== undefined && comment.lineEnd > comment.line
    ? `L${String(comment.line)}–${String(comment.lineEnd)}`
    : `L${String(comment.line)}`;
}

/** Up to `max` characters from one end of `text`, cut at a word boundary. */
function wordsFrom(text: string, max: number, end: "start" | "end"): string {
  if (end === "start") {
    const cut = text.slice(0, max);
    const space = cut.lastIndexOf(" ");
    return space > 0 ? cut.slice(0, space) : cut;
  }
  const cut = text.slice(-max);
  const space = cut.indexOf(" ");
  return space >= 0 && space < cut.length - 1 ? cut.slice(space + 1) : cut;
}

/** The quote on one line, its middle elided past `QUOTE_MAX` characters. */
export function shortQuote(quote: string): string {
  const flat = quote.replace(/\s+/g, " ").trim();
  if (flat.length <= QUOTE_MAX) return flat;
  return `${wordsFrom(flat, QUOTE_SIDE, "start")} … ${wordsFrom(flat, QUOTE_SIDE, "end")}`;
}

/**
 * `text` as one inline code span: the fence is longer than any backtick run
 * inside, so quoted punctuation never pairs with the surrounding Markdown and
 * mention and ref parsers, which skip code, read nothing from it.
 */
export function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** `<head>: <first body line>`, later body lines indented under it. */
export function formatCommentLines(head: string, body: string): string {
  const [first = "", ...rest] = body.trim().split("\n");
  return [`${head}: ${first}`, ...rest.map((line) => (line.trim() ? `  ${line}` : ""))].join("\n");
}

function formatHeadedRegionComment(comment: RegionCommentLine, generalHead: string): string {
  const quote = shortQuote(comment.quote);
  const label = regionLineLabel(comment);
  const head = quote ? `${label ? `${label} ` : ""}${codeSpan(quote)}` : (label ?? generalHead);
  return formatCommentLines(head, comment.body);
}

/** One comment's lines: the first carries the location and the quote as code. */
export function formatRegionComment(comment: RegionCommentLine): string {
  return formatHeadedRegionComment(comment, "General");
}

/** `generalHead` names a comment that has neither a quote nor a line. */
export function formatRegionComments(
  comments: readonly RegionCommentLine[],
  generalHead = "General",
): string {
  return comments.map((comment) => formatHeadedRegionComment(comment, generalHead)).join("\n");
}
