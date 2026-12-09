"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Dismiss a comment surface on a press outside it. Only presses inside the
 * element and the host's `ignore` predicate are exempt: the editor's own
 * layers (mention, slash, selection toolbar) live inside the card's DOM, while
 * the comment list and unrelated menus are outside presses and close the card.
 */
export function useOutsidePress(
  ref: RefObject<HTMLElement | null>,
  onOutsidePress: (() => void) | undefined,
  ignore?: (event: PointerEvent) => boolean,
): void {
  const latest = useRef({ onOutsidePress, ignore });
  useEffect(() => {
    latest.current = { onOutsidePress, ignore };
  });
  const enabled = onOutsidePress !== undefined;
  useEffect(() => {
    if (!enabled) return;
    const onPointerDown = (event: PointerEvent) => {
      const element = ref.current;
      if (element && pressDismisses(event, element, latest.current.ignore)) {
        latest.current.onOutsidePress?.();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [enabled, ref]);
}

function isNode(target: EventTarget | null): target is Node {
  return target !== null && "nodeType" in target;
}

/** A primary press on a node outside `element` that the host does not claim. */
export function pressDismisses(
  event: PointerEvent,
  element: Pick<HTMLElement, "contains">,
  ignore?: (event: PointerEvent) => boolean,
): boolean {
  if (event.button !== 0 || !isNode(event.target)) return false;
  if (element.contains(event.target)) return false;
  return !(ignore?.(event) ?? false);
}
