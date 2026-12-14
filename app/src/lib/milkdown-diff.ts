/**
 * Rich markdown diff for ProseMirror / Milkdown documents.
 *
 * Given two parsed documents (old + new) that share a schema, produce a single
 * merged document where changed inline content carries a `diffMark` mark
 * (`{ kind: "inserted" | "deleted" }`). Rendering the merged doc read-only —
 * with CSS that colours the mark — yields a WYSIWYG markdown diff: added text
 * highlighted, removed text struck-through, everything else rendered normally.
 *
 * This is a self-contained implementation (no third-party ProseMirror-diff
 * dependency): it walks the two docs structurally, aligns block children by
 * structural equality across the full sequence of siblings, recurses
 * into matched blocks, marks unmatched blocks whole, and word-diffs the inline
 * text of edited blocks with the `diff` package while preserving the source
 * inline marks (bold / code / links).
 *
 * Pure module: imports only the ProseMirror model + `diff`. No Milkdown-runtime
 * or React imports, so it is unit-testable against a minimal hand-built schema.
 */
import { diffArrays, diffWordsWithSpace } from "diff";
import {
  Fragment,
  Mark,
  type MarkType,
  type Node as PMNode,
  type Schema,
} from "@milkdown/kit/prose/model";

/** Name of the mark the merged doc uses to flag changed inline text. */
export const DIFF_MARK_NAME = "diffMark";
/** Atom block between two changed ranges of a {@link diffChangedBlocks} doc. */
export const DIFF_GAP_NAME = "diffGap";
/** Atom block standing for a changed block with no inline content to mark. */
export const DIFF_BLOCK_NOTE_NAME = "diffBlockNote";

export type DiffKind = "inserted" | "deleted";

/**
 * A normalized child slot: either a single non-text (block/leaf) node, or a
 * run of consecutive inline text nodes grouped together (so inline runs are
 * word-diffed as a unit rather than compared node-by-node).
 */
type Slot = PMNode | PMNode[];

/**
 * Diff two documents of the same top-level type. Returns a new merged document
 * with `diffMark` marks on changed inline text. `schema` must define a mark
 * named {@link DIFF_MARK_NAME} accepting a `kind` attribute.
 */
export function diffMarkdownDocs(schema: Schema, oldDoc: PMNode, newDoc: PMNode): PMNode {
  if (!schema.marks[DIFF_MARK_NAME]) {
    throw new Error(`diffMarkdownDocs: schema is missing the "${DIFF_MARK_NAME}" mark`);
  }
  if (oldDoc.type !== newDoc.type) {
    // Different top-level types can't be merged in place — represent as a full
    // delete-then-insert so the caller still gets a renderable doc.
    const deleted: PMNode[] = [];
    const inserted: PMNode[] = [];
    markSubtree(schema, oldDoc, "deleted").content.forEach((n) => deleted.push(n));
    markSubtree(schema, newDoc, "inserted").content.forEach((n) => inserted.push(n));
    return newDoc.copy(Fragment.fromArray([...deleted, ...inserted]));
  }
  return patchNode(schema, oldDoc, newDoc);
}

/** Diff two nodes of the same type, returning a rebuilt node with diff marks. */
function patchNode(schema: Schema, oldNode: PMNode, newNode: PMNode): PMNode {
  const out: PMNode[] = [];
  let removed: Slot[] = [];
  let added: Slot[] = [];
  const flushEdits = () => {
    if (!removed.length && !added.length) return;
    for (const node of patchRemainNodes(schema, removed, added)) out.push(node);
    removed = [];
    added = [];
  };

  for (const part of diffArrays(normalize(oldNode), normalize(newNode), {
    comparator: slotsEqual,
  })) {
    if (part.removed) removed = part.value;
    else if (part.added) added = part.value;
    else {
      flushEdits();
      for (const slot of part.value) out.push(...toNodes(slot));
    }
  }
  flushEdits();
  return oldNode.copy(Fragment.fromArray(out));
}

/**
 * Diff the non-common middle slices. Recurses into leading/trailing pairs of
 * the same block type; anything left over is a delete (old) + insert (new).
 * Two inline leaves (a ref pill, an image) have no children to recurse into,
 * so a pair of the same type with different attrs is a delete + insert too.
 */
function patchRemainNodes(schema: Schema, oldChildren: Slot[], newChildren: Slot[]): PMNode[] {
  const finalLeft: PMNode[] = [];
  const finalRight: PMNode[] = [];
  const oldLen = oldChildren.length;
  const newLen = newChildren.length;
  let left = 0;
  let right = 0;

  while (oldLen - left - right > 0 && newLen - left - right > 0) {
    const lOld = oldChildren[left];
    const lNew = newChildren[left];
    const rOld = oldChildren[oldLen - right - 1];
    const rNew = newChildren[newLen - right - 1];
    if (lOld === undefined || lNew === undefined || rOld === undefined || rNew === undefined) break;

    // Two inline text runs at the head → word-diff them.
    if (Array.isArray(lOld) && Array.isArray(lNew)) {
      finalLeft.push(...patchTextRun(schema, lOld, lNew));
      left += 1;
      continue;
    }

    if (!Array.isArray(lOld) && !Array.isArray(lNew) && lOld.type === lNew.type) {
      finalLeft.push(...patchPair(schema, lOld, lNew));
      left += 1;
    } else if (!Array.isArray(rOld) && !Array.isArray(rNew) && rOld.type === rNew.type) {
      finalRight.unshift(...patchPair(schema, rOld, rNew));
      right += 1;
    } else {
      finalLeft.push(...markSlot(schema, lOld, "deleted"));
      finalLeft.push(...markSlot(schema, lNew, "inserted"));
      left += 1;
    }
  }

  for (const slot of oldChildren.slice(left, oldLen - right))
    finalLeft.push(...markSlot(schema, slot, "deleted"));
  finalRight.unshift(
    ...newChildren
      .slice(left, newLen - right)
      .flatMap((slot) => markSlot(schema, slot, "inserted")),
  );

  return [...finalLeft, ...finalRight];
}

/** Diff two nodes of the same type: recurse, or replace an inline leaf whole. */
function patchPair(schema: Schema, oldNode: PMNode, newNode: PMNode): PMNode[] {
  if (oldNode.isInline && oldNode.isLeaf && !oldNode.eq(newNode)) {
    return [markSubtree(schema, oldNode, "deleted"), markSubtree(schema, newNode, "inserted")];
  }
  return [patchNode(schema, oldNode, newNode)];
}

/**
 * Word-diff two inline text runs. Unchanged words keep their source marks;
 * inserted/deleted words additionally carry the diff mark. Inline marks (bold,
 * code, links) are preserved by re-slicing the source text nodes by position.
 */
function patchTextRun(schema: Schema, oldRun: PMNode[], newRun: PMNode[]): PMNode[] {
  const oldText = oldRun.map((n) => n.text ?? "").join("");
  const newText = newRun.map((n) => n.text ?? "").join("");
  const parts = diffWordsWithSpace(oldText, newText);

  const out: PMNode[] = [];
  let oldPos = 0;
  let newPos = 0;
  for (const part of parts) {
    const len = part.value.length;
    if (part.removed) {
      out.push(...sliceRun(schema, oldRun, oldPos, oldPos + len, "deleted"));
      oldPos += len;
    } else if (part.added) {
      out.push(...sliceRun(schema, newRun, newPos, newPos + len, "inserted"));
      newPos += len;
    } else {
      out.push(...sliceRun(schema, newRun, newPos, newPos + len, null));
      oldPos += len;
      newPos += len;
    }
  }
  return out;
}

/**
 * Extract `[from, to)` from a run of text nodes, preserving each source node's
 * marks and optionally adding the diff mark. Skips empty slices (ProseMirror
 * forbids empty text nodes).
 */
function sliceRun(
  schema: Schema,
  run: PMNode[],
  from: number,
  to: number,
  kind: DiffKind | null,
): PMNode[] {
  const out: PMNode[] = [];
  let pos = 0;
  for (const node of run) {
    const text = node.text ?? "";
    const start = pos;
    const end = pos + text.length;
    pos = end;
    if (end <= from || start >= to) continue;
    const sub = text.slice(Math.max(from, start) - start, Math.min(to, end) - start);
    if (!sub) continue;
    const marks = kind ? withDiffMark(schema, node.marks, kind) : node.marks;
    out.push(schema.text(sub, marks));
  }
  return out;
}

/**
 * Recursively apply the diff mark to every text node inside a subtree, and to
 * every inline non-text node (a ref pill), which carries marks the same way.
 */
function markSubtree(schema: Schema, node: PMNode, kind: DiffKind): PMNode {
  if (node.isText) {
    return schema.text(node.text ?? "", withDiffMark(schema, node.marks, kind));
  }
  if (node.isInline) {
    return node.mark(withDiffMark(schema, node.marks, kind));
  }
  const children: PMNode[] = [];
  node.content.forEach((child) => children.push(markSubtree(schema, child, kind)));
  return node.copy(Fragment.fromArray(children));
}

/** Mark a slot (single node or a text run) whole, flattening to nodes. */
function markSlot(schema: Schema, slot: Slot, kind: DiffKind): PMNode[] {
  return toNodes(slot).map((n) => markSubtree(schema, n, kind));
}

/** Append the diff mark of the given kind to an existing mark set. */
function withDiffMark(schema: Schema, marks: readonly Mark[], kind: DiffKind): readonly Mark[] {
  const markType: MarkType | undefined = schema.marks[DIFF_MARK_NAME];
  if (!markType) throw new Error(`withDiffMark: schema is missing the "${DIFF_MARK_NAME}" mark`);
  return markType.create({ kind }).addToSet(marks);
}

/**
 * Split a node's children into slots: consecutive inline text nodes are grouped
 * into a single array slot; every other node is its own slot.
 */
function normalize(node: PMNode): Slot[] {
  const children: PMNode[] = [];
  node.content.forEach((c) => children.push(c));
  const slots: Slot[] = [];
  let i = 0;
  while (i < children.length) {
    const child = children[i];
    if (child === undefined) break;
    if (child.isText) {
      const run: PMNode[] = [];
      let next: PMNode | undefined = child;
      while (next?.isText) {
        run.push(next);
        i++;
        next = children[i];
      }
      slots.push(run);
    } else {
      slots.push(child);
      i++;
    }
  }
  return slots;
}

/** Structural equality of two slots (handles text-run arrays and nodes). */
function slotsEqual(a: Slot, b: Slot): boolean {
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr && bArr) {
    if (a.length !== b.length) return false;
    return a.every((n, i) => {
      const other = b[i];
      return other !== undefined && n.eq(other);
    });
  }
  return (a as PMNode).eq(b as PMNode);
}

/** Flatten a slot into a plain node array. */
function toNodes(slot: Slot): PMNode[] {
  return Array.isArray(slot) ? slot : [slot];
}

/**
 * Only what changed, for a reader who already knows the document: the
 * top-level blocks a `node.eq` alignment cannot pair with an identical block,
 * one {@link DIFF_GAP_NAME} between changed ranges. Inside a range, blocks of
 * the same type and attrs pair in order and are word-diffed, but only when the
 * marks fully account for the edit: with the inserted text removed the pair
 * reads as the old block, with the deleted text removed as the new one.
 * Anything else (a link destination, a heading level, a nested attribute)
 * shows as the old block deleted and the new one inserted, and a block with no
 * inline content as a {@link DIFF_BLOCK_NOTE_NAME}. A source-only edit that
 * parses to identical blocks has nothing to show.
 *
 * `schema` must define the diff mark and both atom nodes.
 */
export function diffChangedBlocks(
  schema: Schema,
  oldDoc: PMNode,
  newDoc: PMNode,
): PMNode | "no_visible_change" {
  const gapType = schema.nodes[DIFF_GAP_NAME];
  if (!gapType) throw new Error(`diffChangedBlocks: schema is missing "${DIFF_GAP_NAME}"`);
  const ranges: { old: PMNode[]; new: PMNode[] }[] = [];
  let current: { old: PMNode[]; new: PMNode[] } | null = null;
  for (const part of diffArrays(childrenOf(oldDoc), childrenOf(newDoc), {
    comparator: visiblyEqual,
  })) {
    if (!part.added && !part.removed) {
      if (current) ranges.push(current);
      current = null;
      continue;
    }
    current ??= { old: [], new: [] };
    (part.removed ? current.old : current.new).push(...part.value);
  }
  if (current) ranges.push(current);
  if (ranges.length === 0) return "no_visible_change";
  const blocks: PMNode[] = [];
  ranges.forEach((range, index) => {
    if (index > 0) blocks.push(gapType.create());
    blocks.push(...patchRange(schema, range.old, range.new));
  });
  return newDoc.copy(Fragment.fromArray(blocks));
}

/**
 * Two blocks that draw the same: equal, or differing only in attributes their
 * DOM leaves out (the `*` or `_` a strong mark was written with), never in a
 * link or image destination.
 */
function visiblyEqual(left: PMNode, right: PMNode): boolean {
  if (left.eq(right)) return true;
  if (left.type !== right.type || left.childCount !== right.childCount) return false;
  if (left.isText && left.text !== right.text) return false;
  if (left.marks.length !== right.marks.length) return false;
  for (const [index, mark] of left.marks.entries()) {
    const other = right.marks[index];
    if (!other || mark.type !== other.type || drawn(mark) !== drawn(other)) return false;
  }
  if (!left.isText && drawn(left) !== drawn(right)) return false;
  for (let index = 0; index < left.childCount; index++) {
    if (!visiblyEqual(left.child(index), right.child(index))) return false;
  }
  return true;
}

/**
 * What a node or mark draws, as comparable text; its attrs when its DOM isn't
 * a spec. Destinations (`href`, `src`) always count: a schema may leave them
 * out of its DOM (the Slack embed's inert links) while they still changed.
 */
function drawn(target: PMNode | Mark): string {
  const spec =
    target instanceof Mark
      ? target.type.spec.toDOM?.(target, true)
      : target.type.spec.toDOM?.(target);
  const { href, src } = target.attrs as { href?: string | null; src?: string | null };
  return JSON.stringify([Array.isArray(spec) ? spec : target.attrs, href ?? null, src ?? null]);
}

function childrenOf(node: PMNode): PMNode[] {
  const children: PMNode[] = [];
  node.content.forEach((child) => children.push(child));
  return children;
}

function patchRange(schema: Schema, oldBlocks: PMNode[], newBlocks: PMNode[]): PMNode[] {
  const out: PMNode[] = [];
  let index = 0;
  for (; index < Math.min(oldBlocks.length, newBlocks.length); index++) {
    const oldBlock = oldBlocks[index];
    const newBlock = newBlocks[index];
    if (!oldBlock || !newBlock || !oldBlock.sameMarkup(newBlock)) break;
    out.push(...patchBlockPair(schema, oldBlock, newBlock));
  }
  for (const block of oldBlocks.slice(index)) out.push(wholeBlock(schema, block, "deleted"));
  for (const block of newBlocks.slice(index)) out.push(wholeBlock(schema, block, "inserted"));
  return out;
}

function patchBlockPair(schema: Schema, oldBlock: PMNode, newBlock: PMNode): PMNode[] {
  if (!oldBlock.isLeaf) {
    const patched = patchNode(schema, oldBlock, newBlock);
    if (
      projectSide(schema, patched, "old").eq(oldBlock) &&
      projectSide(schema, patched, "new").eq(newBlock)
    )
      return [patched];
  }
  return [wholeBlock(schema, oldBlock, "deleted"), wholeBlock(schema, newBlock, "inserted")];
}

function wholeBlock(schema: Schema, block: PMNode, kind: DiffKind): PMNode {
  if (hasInlineContent(block)) return markSubtree(schema, block, kind);
  const noteType = schema.nodes[DIFF_BLOCK_NOTE_NAME];
  if (!noteType) throw new Error(`diffChangedBlocks: schema is missing "${DIFF_BLOCK_NOTE_NAME}"`);
  return noteType.create({ kind, label: blockLabel(block) });
}

function hasInlineContent(node: PMNode): boolean {
  let found = false;
  node.descendants((child) => {
    if (child.isInline) found = true;
    return !found;
  });
  return found;
}

/** `horizontal_rule` → "Horizontal rule". */
function blockLabel(node: PMNode): string {
  const words = node.type.name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** One side of a patched node: the other side's marked content dropped, no diff marks left. */
function projectSide(schema: Schema, node: PMNode, side: "old" | "new"): PMNode {
  const drop: DiffKind = side === "old" ? "inserted" : "deleted";
  const children: PMNode[] = [];
  node.content.forEach((child) => {
    if (child.isInline) {
      const mark = child.marks.find((candidate) => candidate.type.name === DIFF_MARK_NAME);
      if (mark?.attrs.kind === drop) return;
      const marks = child.marks.filter((candidate) => candidate.type.name !== DIFF_MARK_NAME);
      children.push(child.isText ? schema.text(child.text ?? "", marks) : child.mark(marks));
      return;
    }
    children.push(projectSide(schema, child, side));
  });
  return node.copy(Fragment.fromArray(children));
}
