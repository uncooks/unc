"use client";

import { useCallback, useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEventCallback } from "@/hooks/use-event-callback";

type ModEnterEvent = Pick<KeyboardEvent, "defaultPrevented" | "preventDefault" | "target">;

function isModEnter(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey">): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}

/**
 * Hands a Cmd/Ctrl+Enter to `handle`, once per press. An auto-repeat is the
 * same press: held after a comment card saves and closes, it must not go on to
 * run the surface's action, so it is consumed and dropped.
 */
function handleModEnter(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "repeat"> & ModEnterEvent,
  handle: (event: ModEnterEvent) => void,
) {
  if (!isModEnter(event)) return;
  if (event.repeat) {
    event.preventDefault();
    return;
  }
  handle(event);
}

/** A field that takes typing, where focus must stay. */
function isEditableField(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable) return true;
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLInputElement) {
    return !["button", "checkbox", "radio", "range", "reset", "submit", "color", "file"].includes(
      element.type,
    );
  }
  return false;
}

/**
 * The focusable root of a review view (code diff, document diff). Spread
 * `rootRef` on it and pass `root` to `useReviewRootModEnter`.
 *
 * `refocusRoot` runs after a line comment saves or cancels. Its editor is gone
 * by then and focus fell somewhere: the page, or the drawer content Radix
 * focuses. Unless it landed in another editable field, it goes back to the
 * root, so the next Cmd/Ctrl+Enter submits.
 */
export function useReviewRoot() {
  // State, not a ref: the root may mount after a loading render, and the
  // host listener has to follow it.
  const [root, rootRef] = useState<HTMLElement | null>(null);
  const refocusRoot = useCallback(() => {
    requestAnimationFrame(() => {
      if (!root?.isConnected || isEditableField(document.activeElement)) return;
      root.focus({ preventScroll: true });
    });
  }, [root]);
  return { root, rootRef, refocusRoot };
}

/**
 * Cmd/Ctrl+Enter that no field consumed, on the review root: returns its
 * `onKeyDown`. A drawer hosting the view gets the same handling while it holds
 * focus itself, since a keydown there never reaches the root below it.
 */
export function useReviewRootModEnter(
  root: HTMLElement | null,
  onModEnter: (event: ModEnterEvent) => void,
) {
  const handle = useEventCallback(onModEnter);

  useEffect(() => {
    const host = root?.parentElement?.closest<HTMLElement>('[data-slot="drawer-content"]');
    if (!host) return;
    const onHostKeyDown = (event: KeyboardEvent) => {
      if (event.target !== host) return;
      handleModEnter(event, handle);
    };
    host.addEventListener("keydown", onHostKeyDown);
    return () => {
      host.removeEventListener("keydown", onHostKeyDown);
    };
  }, [root, handle]);

  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // Fields that handle Cmd/Ctrl+Enter stop it, so what reaches here was
      // typed outside any field.
      handleModEnter(event, handle);
    },
    [handle],
  );
}

/** Popups that are not part of the review root: a portaled dialog, menu or list. */
const POPUP_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

export function inForeignPopup(target: EventTarget | null, root: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  const popup = target.closest(POPUP_SELECTOR);
  return !!popup && !(root && popup.contains(root));
}

/** A surface's primary batch action, such as Send, Comment or Create task. */
export interface ReviewAction {
  /**
   * Runs the action. `typed` is the general note's submitted Markdown, newer
   * than any debounced state; the action checks emptiness from live content.
   */
  run: (typed?: string) => void;
  /** Process gates only (sending, uploading, not decidable), never emptiness. */
  blocked: boolean;
}

/**
 * The primary action behind Cmd/Ctrl+Enter on the review root and behind the
 * general note's submit shortcut. Both wait while the surface has a layer open
 * (`isOpen`): a comment card, the comment list, a picker or a dialog.
 *
 * A Cmd/Ctrl+Enter reaching the root is consumed even when nothing runs, so a
 * review surface nested in another never lets it through to the outer one. A
 * key typed inside a portaled popup that is not part of this root is left alone.
 */
export function useCommentActionModEnter(
  root: HTMLElement | null,
  isOpen: () => boolean,
  action: ReviewAction | null,
) {
  const runPrimary = useEventCallback((typed?: string) => {
    if (!action || action.blocked || isOpen()) return;
    action.run(typed);
  });
  const onRootKeyDown = useReviewRootModEnter(root, (event) => {
    if (event.defaultPrevented || inForeignPopup(event.target, root)) return;
    event.preventDefault();
    runPrimary();
  });
  return { runPrimary, onRootKeyDown };
}

/**
 * Focuses the review root when it mounts, so Cmd/Ctrl+Enter works straight
 * away on a view reopened from elsewhere. Focus stays where it is in a field
 * that takes typing, inside the root, or in a popup the root is not part of.
 */
export function useFocusRootOnEntry(root: HTMLElement | null) {
  useEffect(() => {
    if (!root) return;
    const active = document.activeElement;
    if (isEditableField(active)) return;
    if (active && active !== document.body && root.contains(active)) return;
    const popup = active?.closest('[role="dialog"], [role="alertdialog"]');
    if (popup && !popup.contains(root)) return;
    root.focus({ preventScroll: true });
  }, [root]);
}
