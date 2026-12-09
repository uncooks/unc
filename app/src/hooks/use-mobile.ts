import * as React from "react";

const MOBILE_BREAKPOINT = 768;
const NARROW_BREAKPOINT = 1024;

function subscribeToMediaQuery(maxWidthPx: number) {
  return (callback: () => void) => {
    const mql = window.matchMedia(`(max-width: ${String(maxWidthPx)}px)`);
    mql.addEventListener("change", callback);
    return () => {
      mql.removeEventListener("change", callback);
    };
  };
}

const subscribeMobile = subscribeToMediaQuery(MOBILE_BREAKPOINT - 1);
const subscribeNarrow = subscribeToMediaQuery(NARROW_BREAKPOINT - 1);

function getMobileSnapshot() {
  return window.innerWidth < MOBILE_BREAKPOINT;
}
function getNarrowSnapshot() {
  return window.innerWidth < NARROW_BREAKPOINT;
}
function getServerSnapshot() {
  return false;
}

export function useIsMobile() {
  return React.useSyncExternalStore(subscribeMobile, getMobileSnapshot, getServerSnapshot);
}

/** Returns true for mobile and tablet (< 1024 px, i.e. below Tailwind's `lg`). */
export function useIsNarrow() {
  return React.useSyncExternalStore(subscribeNarrow, getNarrowSnapshot, getServerSnapshot);
}

const subscribeNever = () => () => undefined;

/**
 * False on the server and through hydration, true from the first client render.
 *
 * `getServerSnapshot` above is `false` unconditionally, so the hydration render
 * always claims a desktop viewport. A surface that would have to REMOUNT when
 * the real answer arrives — a diff swapping `viewType` rebuilds its whole
 * `<colgroup>` and every hunk row — should hold off until this is true rather
 * than paint the wrong layout and throw it away.
 */
export function useViewportResolved() {
  return React.useSyncExternalStore(subscribeNever, () => true, getServerSnapshot);
}
