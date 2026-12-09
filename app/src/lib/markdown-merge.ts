/**
 * Markdown as blocks and lines: splitting, three-way merging and block-level
 * write planning. jsdiff only, no DOM, no database.
 *
 * Three consumers share the block splitter, and they only work while it agrees
 * with how a Slack canvas divides a document (`readCanvasBlocks` in
 * `canvas-mirror.ts`): the Canvas planner diffs the observation's blocks against
 * the proposal's, the editor's untouched-block guard aligns a round-tripped body
 * with the edited one, and `stepSatisfied` checks a read-back block by block.
 * Disagreeing boundaries do not break anything, they just turn every write into
 * a replace run.
 */
import { diffArrays, diffLines, type ChangeObject } from "diff";

// ——— Block splitting —————————————————————————————————————————————————————

type LineKind = "blank" | "fence" | "heading" | "rule" | "table" | "quote" | "list" | "para";

/** CommonMark: a fence may be indented at most 3 spaces (4 = indented code). */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const TABLE_ROW = /^\s*\|/;
const QUOTE = /^ {0,3}>/;
const LIST_ITEM = /^\s*(?:[*+-]|\d+[.)])\s+/;

function kindOf(line: string): LineKind {
  if (line.trim() === "") return "blank";
  if (FENCE_OPEN.test(line)) return "fence";
  if (THEMATIC_BREAK.test(line)) return "rule";
  if (HEADING.test(line)) return "heading";
  if (TABLE_ROW.test(line)) return "table";
  if (QUOTE.test(line)) return "quote";
  if (LIST_ITEM.test(line)) return "list";
  return "para";
}

/**
 * Whether a line of `kind` extends an open block of `open` kind.
 *
 * A table or quote run takes only more rows of its own kind. A list run also
 * takes plain prose hard against an item — Slack folds such a line into the
 * `<li>` above it (lazy continuation). A paragraph ends where anything that is
 * not a plain line starts. Headings, rules and fences never extend.
 */
function extendsBlock(open: LineKind, kind: LineKind): boolean {
  switch (open) {
    case "table":
    case "quote":
    case "para":
      return kind === open;
    case "list":
      return kind === "list" || kind === "para";
    default:
      return false;
  }
}

interface Segments {
  blocks: string[];
  /** `gaps[i]` is the raw text between `blocks[i]` and `blocks[i + 1]`. */
  gaps: string[];
}

/** A block still taking lines. */
interface OpenBlock {
  lines: string[];
  kind: LineKind;
  /** Inside a fence: the marker a closing line has to match. */
  fence: { char: string; length: number } | null;
}

/**
 * Split into blocks and keep the raw separators, so a caller substituting
 * blocks can put the document back together with the whitespace it had.
 * Leading and trailing blank lines belong to no block and are dropped.
 */
function splitSegments(markdown: string): Segments {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  const gaps: string[] = [];
  let open: OpenBlock | null = null;
  /** Blank lines seen since the last block closed. */
  let pendingGap: string[] = [];

  /** Push the open block, if any; the caller assigns the result to `open`. */
  const closeOpen = (): null => {
    if (open !== null) blocks.push(open.lines.join("\n"));
    return null;
  };

  for (const line of lines) {
    if (open?.fence) {
      open.lines.push(line);
      // A ``` block is closed only by ``` (never ~~~) of AT LEAST the opening
      // length, so a ````-fenced block quoting ``` markdown stays one block.
      const { char, length } = open.fence;
      const closer = FENCE_CLOSE.exec(line)?.[1];
      if (closer?.startsWith(char) && closer.length >= length) open = closeOpen();
      continue;
    }
    const kind = kindOf(line);
    if (kind === "blank") {
      open = closeOpen();
      pendingGap.push(line);
      continue;
    }
    if (open !== null) {
      if (extendsBlock(open.kind, kind)) {
        open.lines.push(line);
        continue;
      }
      open = closeOpen();
    }
    if (blocks.length > 0) gaps.push(`\n${pendingGap.map((blank) => `${blank}\n`).join("")}`);
    pendingGap = [];
    // A heading or rule is complete on its own line.
    if (kind === "heading" || kind === "rule") {
      blocks.push(line);
      continue;
    }
    const marker = kind === "fence" ? (FENCE_OPEN.exec(line)?.[1] ?? "```") : null;
    open = {
      lines: [line],
      kind,
      fence: marker === null ? null : { char: marker.slice(0, 1), length: marker.length },
    };
  }
  closeOpen();
  return { blocks, gaps };
}

function joinSegments(blocks: readonly string[], gaps: readonly string[]): string {
  let out = "";
  blocks.forEach((block, index) => {
    out += index === 0 ? block : `${gaps[index - 1] ?? "\n\n"}${block}`;
  });
  return out;
}

/**
 * Split markdown on blank lines AND on block-kind boundaries, the way Slack's
 * HTML export does: a heading line is a block of its own (`## H\ntext` is two
 * blocks), a fence is one block, a table or list run is one block, a paragraph
 * ends where a list, quote, rule, table or fence starts.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  return splitSegments(markdown).blocks;
}

// ——— Three-way line merge ————————————————————————————————————————————————

export interface MergeConflict {
  /** Base line range the two sides both changed, end exclusive. */
  baseStart: number;
  baseEnd: number;
  /** What each side made of that range; the merged body carries `latest`. */
  latest: string;
  proposal: string;
}

export interface MergeResult {
  body: string;
  conflicts: MergeConflict[];
}

/** One side's change to base: the range it replaces and what it puts there. */
interface LineEdit {
  baseStart: number;
  baseEnd: number;
  lines: string[];
}

function toLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

/**
 * Every line, the last one included, carries its newline into `diffLines`, so
 * appending a line never reads as "the last line changed too".
 */
function withTerminator(text: string): string {
  return text === "" ? "" : `${text}\n`;
}

function changeLines(change: ChangeObject<string>): string[] {
  return change.value.split("\n").slice(0, change.count);
}

function lineEdits(base: string, side: string): LineEdit[] {
  const edits: LineEdit[] = [];
  let baseIndex = 0;
  let pending: LineEdit | null = null;
  for (const change of diffLines(withTerminator(base), withTerminator(side))) {
    if (!change.added && !change.removed) {
      if (pending !== null) edits.push(pending);
      pending = null;
      baseIndex += change.count;
      continue;
    }
    pending ??= { baseStart: baseIndex, baseEnd: baseIndex, lines: [] };
    if (change.removed) {
      pending.baseEnd += change.count;
      baseIndex += change.count;
    } else {
      pending.lines.push(...changeLines(change));
    }
  }
  if (pending !== null) edits.push(pending);
  return edits;
}

function isInsertion(edit: LineEdit): boolean {
  return edit.baseStart === edit.baseEnd;
}

/**
 * Two edits collide when they share a base line, or when both insert at the
 * same point. An insertion at the edge of a range the other side replaced is
 * NOT a collision: it lands before or after the replacement, in base order.
 */
function overlaps(a: LineEdit, b: LineEdit): boolean {
  if (a.baseStart < b.baseEnd && b.baseStart < a.baseEnd) return true;
  return isInsertion(a) && isInsertion(b) && a.baseStart === b.baseStart;
}

/** Apply one side's edits inside a base range and return the resulting lines. */
function applyEdits(
  baseLines: readonly string[],
  start: number,
  end: number,
  edits: readonly LineEdit[],
): string[] {
  const out: string[] = [];
  let position = start;
  for (const edit of edits) {
    out.push(...baseLines.slice(position, edit.baseStart), ...edit.lines);
    position = edit.baseEnd;
  }
  out.push(...baseLines.slice(position, end));
  return out;
}

/**
 * Line-level three-way merge. Edits to disjoint base ranges apply from both
 * sides; where the sides collide, the merged body takes `latest` and a conflict
 * hunk records both readings. Both sides making the same change is not a
 * conflict.
 */
export function mergeMarkdownThreeWay(base: string, latest: string, proposal: string): MergeResult {
  const baseLines = toLines(base);
  const latestEdits = lineEdits(base, latest);
  const proposalEdits = lineEdits(base, proposal);
  const out: string[] = [];
  const conflicts: MergeConflict[] = [];
  let position = 0;
  let i = 0;
  let j = 0;

  const emitBase = (to: number) => {
    out.push(...baseLines.slice(position, to));
    position = to;
  };

  while (i < latestEdits.length || j < proposalEdits.length) {
    const a = latestEdits[i];
    const b = proposalEdits[j];
    if (a !== undefined && b !== undefined && overlaps(a, b)) {
      const start = Math.min(a.baseStart, b.baseStart);
      let end = Math.max(a.baseEnd, b.baseEnd);
      let nextI = i + 1;
      let nextJ = j + 1;
      // Grow the region while a further edit on either side reaches into it.
      for (;;) {
        const moreA = latestEdits[nextI];
        const moreB = proposalEdits[nextJ];
        if (moreA !== undefined && moreA.baseStart < end) {
          end = Math.max(end, moreA.baseEnd);
          nextI += 1;
          continue;
        }
        if (moreB !== undefined && moreB.baseStart < end) {
          end = Math.max(end, moreB.baseEnd);
          nextJ += 1;
          continue;
        }
        break;
      }
      const latestLines = applyEdits(baseLines, start, end, latestEdits.slice(i, nextI));
      const proposalLines = applyEdits(baseLines, start, end, proposalEdits.slice(j, nextJ));
      emitBase(start);
      out.push(...latestLines);
      position = end;
      const latestText = latestLines.join("\n");
      const proposalText = proposalLines.join("\n");
      if (latestText !== proposalText) {
        conflicts.push({
          baseStart: start,
          baseEnd: end,
          latest: latestText,
          proposal: proposalText,
        });
      }
      i = nextI;
      j = nextJ;
      continue;
    }
    // Earlier base position first. Equal positions mean one side inserts where
    // the other replaces (two ranges, or two insertions, would collide): the
    // insertion goes first, before the line it was written above.
    let takeLatest: boolean;
    if (a === undefined) takeLatest = false;
    else if (b === undefined) takeLatest = true;
    else if (a.baseStart !== b.baseStart) takeLatest = a.baseStart < b.baseStart;
    else takeLatest = isInsertion(a);
    const edit = takeLatest ? a : b;
    if (edit === undefined) break;
    emitBase(edit.baseStart);
    out.push(...edit.lines);
    position = edit.baseEnd;
    if (takeLatest) i += 1;
    else j += 1;
  }
  emitBase(baseLines.length);
  return { body: out.join("\n"), conflicts };
}

// ——— Editor: keep untouched prose byte-identical —————————————————————————

/**
 * For the editor. `normalized` is `original` after a parse + serialize through
 * the editor's own pipeline, and `edited` is what the editor holds now. Where
 * an `edited` block equals a `normalized` block at the aligned position, the
 * `original` block is substituted (with the original separator between two
 * such neighbours), so the serializer's respelling of prose nobody touched
 * never reaches the server. When `original` and `normalized` do not split into
 * the same number of blocks the alignment is unknown and `edited` is returned
 * as is.
 */
export function restoreUntouchedBlocks(
  original: string,
  normalized: string,
  edited: string,
): string {
  const originalSegments = splitSegments(original);
  const normalizedSegments = splitSegments(normalized);
  const editedSegments = splitSegments(edited);
  if (originalSegments.blocks.length !== normalizedSegments.blocks.length) return edited;

  /** Edited block index → normalized (and so original) block index. */
  const aligned = new Map<number, number>();
  let normalizedIndex = 0;
  let editedIndex = 0;
  for (const change of diffArrays(normalizedSegments.blocks, editedSegments.blocks)) {
    if (change.added) {
      editedIndex += change.count;
      continue;
    }
    if (change.removed) {
      normalizedIndex += change.count;
      continue;
    }
    for (let k = 0; k < change.count; k += 1) aligned.set(editedIndex + k, normalizedIndex + k);
    normalizedIndex += change.count;
    editedIndex += change.count;
  }

  const blocks: string[] = [];
  const gaps: string[] = [];
  editedSegments.blocks.forEach((block, index) => {
    const source = aligned.get(index);
    blocks.push(source === undefined ? block : (originalSegments.blocks[source] ?? block));
    if (index === editedSegments.blocks.length - 1) return;
    const nextSource = aligned.get(index + 1);
    const keepOriginalGap = source !== undefined && nextSource === source + 1;
    gaps.push(
      (keepOriginalGap ? originalSegments.gaps[source] : editedSegments.gaps[index]) ?? "\n\n",
    );
  });
  return joinSegments(blocks, gaps);
}

// ——— Canvas: plan one Slack change per changed block run ————————————————

export type BlockEdit =
  | { kind: "replace_run"; targetIds: string[]; markdown: string }
  | { kind: "insert"; afterId?: string; atStart?: true; atEnd?: true; markdown: string }
  | { kind: "delete"; ids: string[] };

export interface AddressedBlock {
  id: string;
  markdown: string;
}

/**
 * A block Slack emitted that carries no content: the empty paragraph it pads
 * a table or quote with. Invisible, never a write target, never an anchor.
 */
export function isPaddingBlock(markdown: string): boolean {
  return markdown.trim() === "";
}

function normalizeBlock(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/**
 * Diff the canvas's current blocks against the proposal's and return the
 * changes in document order: a removed run adjacent to an added run is one
 * `replace_run` (replace the first target with the joined markdown, then delete
 * the remaining targets), an added run alone is an `insert` anchored on the
 * kept block before it (or at the start / end), a removed run alone is a
 * `delete`. Padding blocks are left out of the diff entirely.
 */
export function planBlockEdits(
  latestBlocks: readonly AddressedBlock[],
  proposal: string,
): BlockEdit[] {
  const current = latestBlocks.filter((block) => !isPaddingBlock(block.markdown));
  const proposed = splitMarkdownBlocks(proposal);
  const changes = diffArrays(
    current.map((block) => normalizeBlock(block.markdown)),
    proposed.map(normalizeBlock),
  );

  const edits: BlockEdit[] = [];
  let currentIndex = 0;
  let proposedIndex = 0;
  /** The last kept block before the cursor; an insert anchors after it. */
  let anchorId: string | undefined;
  let removedIds: string[] = [];
  let added: string[] = [];

  const flush = () => {
    if (removedIds.length > 0 && added.length > 0) {
      edits.push({ kind: "replace_run", targetIds: removedIds, markdown: added.join("\n\n") });
    } else if (removedIds.length > 0) {
      edits.push({ kind: "delete", ids: removedIds });
    } else if (added.length > 0) {
      const markdown = added.join("\n\n");
      if (anchorId === undefined) {
        edits.push(
          current.length === 0
            ? { kind: "insert", atEnd: true, markdown }
            : { kind: "insert", atStart: true, markdown },
        );
      } else if (currentIndex === current.length) {
        edits.push({ kind: "insert", atEnd: true, markdown });
      } else {
        edits.push({ kind: "insert", afterId: anchorId, markdown });
      }
    }
    removedIds = [];
    added = [];
  };

  for (const change of changes) {
    if (change.removed) {
      removedIds.push(...current.slice(currentIndex, currentIndex + change.count).map((b) => b.id));
      currentIndex += change.count;
      continue;
    }
    if (change.added) {
      added.push(...proposed.slice(proposedIndex, proposedIndex + change.count));
      proposedIndex += change.count;
      continue;
    }
    flush();
    currentIndex += change.count;
    proposedIndex += change.count;
    anchorId = current[currentIndex - 1]?.id;
  }
  flush();
  return edits;
}
