"use client";

import { useCallback, useEffect, useRef } from "react";

/** A queued form write is only valid while its own draft and form are current. */
export interface ActionGuard {
  current: () => boolean;
}

/**
 * Thrown before a request when the action that started it no longer stands:
 * its form closed, the user dismissed it or edited the draft it was sending.
 * Nothing was sent and nothing is shown.
 */
export class SupersededActionError extends Error {
  constructor() {
    super("The action was superseded before it was sent.");
    this.name = "SupersededActionError";
  }
}

export function requireCurrentAction(current: () => boolean) {
  if (!current()) throw new SupersededActionError();
}

/**
 * The lifetime of a form's submits. `begin()` starts an action and returns its
 * `current` check: false once the form unmounts, the action is abandoned
 * (Cancel, Back, Skip) or a newer action starts. Abandoning ends only the
 * pending action, so a form that stays open can submit again.
 */
export function useFormActions() {
  const mounted = useRef(true);
  const epoch = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const begin = useCallback(() => {
    epoch.current += 1;
    const started = epoch.current;
    return () => mounted.current && epoch.current === started;
  }, []);
  const abandon = useCallback(() => {
    epoch.current += 1;
  }, []);
  const alive = useCallback(() => mounted.current, []);
  return { begin, abandon, alive };
}
