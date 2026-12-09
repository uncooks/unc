"use client";

import { useEffect, useState } from "react";

/**
 * Height of the on-screen keyboard, in px, or 0 when it is closed.
 *
 * The visual viewport shrinks when the keyboard opens; the gap it leaves below
 * itself IS the keyboard. Used to lift a bottom-docked input above it — on
 * narrow screens iOS paints its own selection callout (Copy / Look Up /
 * Translate) directly over any web element near the selection, above OR below
 * it depending on room, so a floating control anchored to the selection is
 * unreliably hidden and the input has to dock at the viewport edge instead.
 *
 * Returns 0 where `visualViewport` is unavailable, which is also the correct
 * value for a device with no on-screen keyboard.
 */
export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      setInset(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);

  return inset;
}
