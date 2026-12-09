/**
 * Source lines of a comment's region in the markdown it was made on.
 *
 * `markdown-render.ts` stamps every rendered block with the source lines it
 * spans (`data-line` … `data-line-end`). A selection's block gives the range;
 * within it, the line holding the selected text is the one the comment is
 * about. That is what tells a diagram label from the same word in prose, or
 * one line of a diagram or code block from the rest.
 */

export interface SourceLines {
  /** 1-based line the region starts on. */
  line: number;
  /** 1-based line it ends on, when that is a later line. */
  lineEnd?: number;
}

interface BlockLines {
  start: number;
  end: number;
}

/** Whitespace collapsed, inline markdown marks and escapes dropped. */
function comparable(text: string): string {
  return text
    .replace(/\\(.)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The first line of `block` whose source contains `text`, or the block's own
 * start line when none does (a selection across soft-wrapped lines, text the
 * renderer rewrote).
 */
export function lineInBlock(
  sourceLines: readonly string[],
  block: BlockLines,
  text: string,
): number {
  const needle = comparable(text);
  if (needle) {
    for (let line = block.start; line <= block.end; line++) {
      if (comparable(sourceLines[line - 1] ?? "").includes(needle)) return line;
    }
  }
  return block.start;
}

/** The innermost rendered block holding `node`, with its source lines. */
function blockOf(node: Node): BlockLines | null {
  const el = node instanceof Element ? node : node.parentElement;
  const block = el?.closest<HTMLElement | SVGElement>("[data-line]");
  if (!block) return null;
  const start = Number(block.dataset.line);
  const end = Number(block.dataset.lineEnd);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  return { start, end: Math.max(start, end) };
}

/**
 * Where `range` sits in `content`: the line its first selected line is on and,
 * when the selection runs past it, the line its last selected line is on. Null
 * when the selection is not inside rendered markdown.
 */
export function selectionSourceLines(
  range: Range,
  quote: string,
  content: string,
): SourceLines | null {
  const startBlock = blockOf(range.startContainer);
  if (!startBlock) return null;
  const endBlock = blockOf(range.endContainer) ?? startBlock;
  const sourceLines = content.split("\n");
  const quoteLines = quote
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lineInBlock(sourceLines, startBlock, quoteLines[0] ?? "");
  // The last line is searched from the first one on, so text that repeats
  // within the block cannot place the end before the start.
  const last = lineInBlock(
    sourceLines,
    { start: Math.max(endBlock.start, line), end: Math.max(endBlock.end, line) },
    quoteLines[quoteLines.length - 1] ?? "",
  );
  return last > line ? { line, lineEnd: last } : { line };
}

/**
 * File lines of a selection inside raw text, from the text before it and the
 * text it selects. The count is positional, so a line that repeats elsewhere
 * in the file still reports where this selection actually is.
 */
export function codeLinesFromOffsets(before: string, selected: string): SourceLines {
  const line = (before.match(/\n/g)?.length ?? 0) + 1;
  const spanned = selected.replace(/\n+$/, "").match(/\n/g)?.length ?? 0;
  return spanned > 0 ? { line, lineEnd: line + spanned } : { line };
}

/**
 * Where `range` sits in the single code block a text artifact renders as:
 * counted from the block's own text, not searched for in the source. Null
 * outside a `pre code` block.
 */
export function codeSelectionLines(range: Range): SourceLines | null {
  const start = range.startContainer;
  const code = (start instanceof Element ? start : start.parentElement)?.closest("pre code");
  if (!code) return null;
  const before = document.createRange();
  before.setStart(code, 0);
  before.setEnd(range.startContainer, range.startOffset);
  return codeLinesFromOffsets(before.toString(), range.toString());
}
