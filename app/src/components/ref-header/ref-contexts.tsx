"use client";

import { createContext, useContext, type ReactNode } from "react";

/**
 * The contexts a ref header reads, and nothing else: no UI imports.
 *
 * `components/ui/dialog.tsx` resets both for every dialog it renders, and
 * `ref-header.tsx` renders dialog primitives. Keeping the contexts in a module
 * of their own is what lets both import them without a cycle.
 */

/** The drawer a header sits in: its expand state and whether it offers one. */
export interface RefDrawerContextValue {
  expanded: boolean;
  setExpanded: (next: boolean) => void;
  /** False for a drawer whose wider layout has nothing to show. */
  expandable: boolean;
  /** Visible text beside the expand icon; its accessible name stays "Expand drawer". */
  expandLabel?: ReactNode;
}

export const RefDrawerContext = createContext<RefDrawerContextValue | null>(null);

/**
 * The href a drawer was opened from. It stands in for the drawer's identity
 * until the body has loaded the authoritative one.
 */
export const RequestedRefContext = createContext<string | null>(null);

export function useRefDrawer(): RefDrawerContextValue | null {
  return useContext(RefDrawerContext);
}

export function useRequestedRef(): string | null {
  return useContext(RequestedRefContext);
}

/**
 * The ref a header shows, from what the body knows about its identity.
 *
 * - `undefined`: still unresolved, so the requested href stands in (or none,
 *   for a drawer opened by ID).
 * - a string: the canonical ref built from loaded data.
 * - `null`: the loaded view intentionally names no single entity, so there is
 *   no ref line, even when the drawer was opened from an href.
 */
export function resolveHeaderRef(
  identity: string | null | undefined,
  requested: string | null,
): string | null {
  return identity === undefined ? requested : identity;
}

export function useHeaderRef(identity: string | null | undefined): string | null {
  return resolveHeaderRef(identity, useContext(RequestedRefContext));
}

/**
 * Cuts a subtree off from the drawer around it. A dialog opened from inside a
 * drawer body is a React child of that drawer, so without this its header
 * would offer the drawer's expand and close and show the drawer's ref.
 */
export function RefContextsReset({ children }: { children?: ReactNode }) {
  return (
    <RefDrawerContext.Provider value={null}>
      <RequestedRefContext.Provider value={null}>{children}</RequestedRefContext.Provider>
    </RefDrawerContext.Provider>
  );
}
