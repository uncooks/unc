"use client";

import { useCallback, useInsertionEffect, useRef } from "react";

// ---------------------------------------------------------------------------
// A callback with a stable identity and no stale closure.
//
// `useCallback` gives one or the other: list every dependency and the identity
// changes whenever any of them does; list none and the body reads whatever the
// first render captured. That trade is fine until a child is `memo`'d, at which
// point a handler rebuilt each render defeats the memo entirely — which is the
// case for the chat composer, whose send path depends on the task snapshot and
// on tRPC mutation objects that are new on every render.
//
// The wrapper below is created once and calls the latest implementation through
// a ref. The ref is written in `useInsertionEffect`, which runs before any
// layout effect of the same commit, so an effect that fires a handler during
// commit still gets the current render's version.
// ---------------------------------------------------------------------------

/**
 * Wrap an event handler so its identity never changes while its body stays
 * current.
 *
 * Call from events, effects or timers. Calling during render reads the
 * previous render's implementation because the ref updates at commit.
 * The wrapper preserves the handler's return value, including promises.
 */
export function useEventCallback<Fn extends (...args: never[]) => void>(fn: Fn): Fn {
  const latest = useRef(fn);
  useInsertionEffect(() => {
    latest.current = fn;
  }, [fn]);
  // `never[]` rather than a concrete parameter list: the constraint has to
  // accept any handler shape, and parameters are checked contravariantly, so
  // `never` is what makes every signature assignable. The cast hands the exact
  // signature back to the caller, which a widened wrapper type would lose.
  return useCallback((...args: never[]) => {
    // The void constraint accepts return values; Fn keeps the handler's exact type.
    // oxlint-disable-next-line typescript/no-confusing-void-expression
    return latest.current(...args);
  }, []) as Fn;
}
