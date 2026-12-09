"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Escape pressed inside `containerRef` goes to `onEscape` and nowhere else.
 *
 * A Radix dialog or a Vaul drawer dismisses on Escape from a `document`
 * capture listener, which runs before any React `onKeyDown`. Listening on
 * `window` in the capture phase runs earlier still, so stopping the event
 * here keeps the dialog or drawer open.
 *
 * A floating menu open inside the container (the `@` popover, the slash
 * menu: Milkdown providers mark theirs `data-show="true"`) gets the press
 * instead; its own listener closes it.
 */
export function useEscapeWithin(
  containerRef: RefObject<HTMLElement | null>,
  onEscape: (() => void) | undefined,
): void {
  const onEscapeRef = useRef(onEscape);
  useEffect(() => {
    onEscapeRef.current = onEscape;
  });
  const active = onEscape !== undefined;
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const container = containerRef.current;
      const target = event.target;
      if (!container || !(target instanceof Node) || !container.contains(target)) return;
      if (container.querySelector('[data-show="true"]')) return;
      const handler = onEscapeRef.current;
      if (!handler) return;
      event.preventDefault();
      event.stopPropagation();
      handler();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [active, containerRef]);
}
