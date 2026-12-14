/**
 * The smallest top-level replacement that turns one document into another.
 *
 * Swapping a whole document (`replaceWith(0, size, …)`) makes ProseMirror map
 * every position inside it to the boundary, so a caret anywhere lands at the
 * end and a caret restored by hand shifts by the size delta whenever text
 * lands above it. Replacing only the span between the common prefix and suffix
 * of top-level children lets the mapping do the work for a caret outside the
 * changed span. `createValueSwapTransaction` restores a caret inside the span
 * by its relative offset.
 *
 * Pure module: imports only ProseMirror modules, so it is unit-testable against
 * a minimal hand-built schema.
 */
import { Fragment, type Node as PMNode } from "@milkdown/kit/prose/model";
import {
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@milkdown/kit/prose/state";

export interface ValueSwap {
  /** Document positions of the span to replace, in the OLD document. */
  from: number;
  to: number;
  /** The new document's children that go in its place; may be empty. */
  content: Fragment;
}

/**
 * `null` when the documents are equal child for child, so the caller
 * dispatches nothing.
 */
export function planValueSwap(oldDoc: PMNode, newDoc: PMNode): ValueSwap | null {
  const oldCount = oldDoc.childCount;
  const newCount = newDoc.childCount;
  const shared = Math.min(oldCount, newCount);

  let prefix = 0;
  while (prefix < shared && oldDoc.child(prefix).eq(newDoc.child(prefix))) prefix += 1;
  if (prefix === oldCount && prefix === newCount) return null;

  let suffix = 0;
  while (
    suffix < shared - prefix &&
    oldDoc.child(oldCount - 1 - suffix).eq(newDoc.child(newCount - 1 - suffix))
  )
    suffix += 1;

  let from = 0;
  for (let index = 0; index < prefix; index += 1) from += oldDoc.child(index).nodeSize;
  let to = oldDoc.content.size;
  for (let index = 0; index < suffix; index += 1) to -= oldDoc.child(oldCount - 1 - index).nodeSize;

  const middle: PMNode[] = [];
  for (let index = prefix; index < newCount - suffix; index += 1) middle.push(newDoc.child(index));
  return { from, to, content: Fragment.fromArray(middle) };
}

function isInside(position: number, from: number, to: number): boolean {
  return position > from && position < to;
}

function textPositionNear(doc: PMNode, position: number, from: number, to: number): number | null {
  const clamped = Math.max(from, Math.min(position, to));
  const $position = doc.resolve(clamped);
  if ($position.parent.inlineContent) return clamped;

  const after = Selection.findFrom($position, 1, true)?.head;
  const before = Selection.findFrom($position, -1, true)?.head;
  const candidates = [after, before].filter(
    (candidate): candidate is number =>
      candidate !== undefined && candidate >= from && candidate <= to,
  );
  if (candidates.length === 0) return null;
  return candidates.reduce((nearest, candidate) =>
    Math.abs(candidate - clamped) < Math.abs(nearest - clamped) ? candidate : nearest,
  );
}

/**
 * Build the external-value transaction, including selection handling.
 *
 * ProseMirror maps text-selection endpoints outside the replacement normally.
 * Endpoints inside it keep their offset from the start of the replaced span,
 * clamped to a text position in the inserted content. Anchor and head are
 * handled independently so backward selections stay backward.
 */
export function createValueSwapTransaction(state: EditorState, newDoc: PMNode): Transaction | null {
  const swap = planValueSwap(state.doc, newDoc);
  if (!swap) return null;

  const { selection } = state;
  const tr = state.tr.replaceWith(swap.from, swap.to, swap.content);

  if (selection instanceof TextSelection) {
    const insertedTo = swap.from + swap.content.size;
    const mapped = tr.selection;
    const restoreEndpoint = (position: number, mappedPosition: number) => {
      if (!isInside(position, swap.from, swap.to)) return mappedPosition;
      return (
        textPositionNear(tr.doc, swap.from + (position - swap.from), swap.from, insertedTo) ??
        mappedPosition
      );
    };
    const anchor = restoreEndpoint(selection.anchor, mapped.anchor);
    const head = restoreEndpoint(selection.head, mapped.head);
    tr.setSelection(TextSelection.create(tr.doc, anchor, head));
  }

  // External values are authoritative. Undo must not restore a document that
  // the caller no longer holds.
  return tr.setMeta("addToHistory", false);
}
