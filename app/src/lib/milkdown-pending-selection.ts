import type { EditorView } from "@milkdown/kit/prose/view";

/** The part of prosemirror-view's internal `DOMObserver` this reads. */
interface PendingSelectionView {
  domObserver?: { onSelectionChange?: () => void };
}

/**
 * Hands ProseMirror a DOM selection it has not read yet.
 *
 * ProseMirror reads a selection it did not make itself (a script's range, the
 * browser's Select All, Playwright's `fill`) from the `selectionchange` event,
 * which Chromium queues as a task. Input events run ahead of queued tasks on a
 * busy page, so a key can reach ProseMirror while its state still holds the
 * old caret. Delete at the old caret (the end of the text) deletes nothing and
 * the selected text survives. Its keydown handler flushes the DOM observer
 * only when a flush is already scheduled, so it does not catch this itself.
 *
 * This runs the observer's own `selectionchange` handler, which compares the
 * DOM selection with the one it last saw and returns when they are equal.
 * `domObserver` is internal to prosemirror-view and absent from its types; when
 * its shape changes this does nothing, and `e2e/documents-library.spec.ts`
 * (the held-`selectionchange` clears) fails.
 */
export function flushPendingDomSelection(view: EditorView): void {
  const observer = (view as EditorView & PendingSelectionView).domObserver;
  if (typeof observer?.onSelectionChange !== "function") return;
  observer.onSelectionChange();
}
