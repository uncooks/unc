"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * The three non-ready arms every ref body owes its reader, and the derivation
 * that picks between them.
 *
 * A boolean cannot carry this. react-query drops `isPending` the moment a query
 * SETTLES, error included, so `isPending ? spinner : body` renders an empty
 * panel on failure — which is the shape of most of the dead clicks this work
 * started from.
 */

/**
 * A resolution that never settles is the one failure a `.catch` cannot see: no
 * rejection, no dialog, no change to the pill. Bounding the wait turns it into
 * the same error body every other failure produces.
 */
export const RESOLVE_TIMEOUT_MS = 10_000;

/** Exported so a test can assert the words rather than a class name. Neither
 *  string may claim the reader lacks access: the request that would have
 *  decided that never completed, and telling someone they cannot open their own
 *  row also tells them not to retry, which is the one thing that would work. */
export const UNC_REF_DRAWER_COPY = {
  error: "Could not load this reference. Try again.",
  missing: (label: string) => `${label} was not found.`,
} as const;

/** One drawer shell for every kind, so a fold cannot drift the chrome apart.
 *  Bodies render their own `DrawerContent` with this class: the findings body
 *  needs `expandControls` on it for its pass switcher, and the shell has no way
 *  to know what a body wants there. */
export const UNC_REF_DRAWER_CONTENT_CLASS =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-line bg-content p-0 shadow-lg outline-none";

export type RefQueryState = "loading" | "error" | "missing" | "ready";

interface QueryLike<T> {
  isPending: boolean;
  isError: boolean;
  data: T | null | undefined;
  /**
   * An absence the server reports as a FAILURE.
   *
   * Several procedures answer a row that is not there with tRPC `NOT_FOUND`
   * rather than a null, and a reader following a ref to a deleted document
   * needs to read that it is gone, not that something went wrong and might work
   * next time. Callers derive it from the error's own code.
   */
  isMissing?: boolean;
}

export interface TimeoutLatch {
  pending: boolean;
  generation: number;
  timedOut: boolean;
}

/**
 * Whether the latch still speaks for this render, and what it reads.
 *
 * `pending` alone cannot clear it, and that is the whole difficulty. A
 * transport request that hangs past the bound stays `isPending` through a
 * `refetch()`, so a latch keyed on `pending` alone reads the same before and
 * after the click: `timedOut` survives, the drawer keeps its error body, and
 * Retry is a button that does nothing on exactly the failure it exists for.
 * `generation` is the second key — Retry bumps it, which both resets the latch
 * and restarts the interval.
 *
 * Pure, and exported, because the arm it decides is the one no render reaches.
 */
export function readTimeoutLatch(
  latch: TimeoutLatch,
  pending: boolean,
  generation: number,
): { stale: boolean; timedOut: boolean } {
  const stale = latch.pending !== pending || latch.generation !== generation;
  return { stale, timedOut: !stale && latch.timedOut };
}

function useTimedOut(pending: boolean, bound: number, generation: number): boolean {
  // The reset happens during render, not in the effect: adjusting state when an
  // input changes is a render-phase concern, and doing it in the effect would
  // render one frame claiming a finished request had timed out.
  const [seen, setSeen] = useState<TimeoutLatch>({ pending, generation, timedOut: false });
  const read = readTimeoutLatch(seen, pending, generation);
  if (read.stale) setSeen({ pending, generation, timedOut: false });
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setSeen({ pending: true, generation, timedOut: true });
    }, bound);
    return () => {
      clearTimeout(timer);
    };
  }, [pending, bound, generation]);
  return read.timedOut;
}

/**
 * The derivation itself, without the hook, so a test can drive all four arms
 * including the timeout one — which is the arm no render can reach.
 */
export function refQueryState<T>(query: QueryLike<T> & { timedOut?: boolean }): RefQueryState {
  // Before the error arm: a `NOT_FOUND` IS an error as far as the query is
  // concerned, and reading it as one hides the only fact the reader wanted.
  if (query.isMissing === true) return "missing";
  if (query.isError || query.timedOut === true) return "error";
  if (query.isPending) return "loading";
  return query.data === null || query.data === undefined ? "missing" : "ready";
}

/**
 * One query → one of the four states, plus the Retry that can leave the error
 * arm again.
 *
 * `enabled: false` reads as `loading`, which is what a caller waiting on an
 * earlier hop wants: the drawer shows a spinner, never an empty panel.
 *
 * `reset` is the operation Retry performs, and it must be a RESET, not a
 * `refetch()`. TanStack only replaces an in-flight fetch when the query already
 * holds data (`query.ts`: `state.data !== undefined && cancelRefetch`); on a
 * first request that never settles it hands back the same retryer promise, so
 * `refetch()` issues nothing and the drawer returns to the error arm one bound
 * later having asked the server nothing. `utils.<procedure>.reset(input)`
 * cancels the retryer, clears the state and refetches the active observer.
 *
 * Deliberately NOT read off the query object: react-query's own `refetch` is
 * structurally compatible and would wire the broken half in silently.
 */
export function useRefQueryState<T>(
  query: QueryLike<T>,
  options?: { bound?: number; reset?: () => void },
): { state: RefQueryState; retry: () => void } {
  const bound = options?.bound ?? RESOLVE_TIMEOUT_MS;
  const [generation, setGeneration] = useState(0);
  const timedOut = useTimedOut(query.isPending, bound, generation);
  // Not memoized: callers build their reset inline, so a `useCallback` would
  // take a fresh dependency every render anyway. `retry` only ever reaches a
  // button's `onClick`, which no dependency array watches.
  const retry = () => {
    setGeneration((previous) => previous + 1);
    options?.reset?.();
  };
  return { state: refQueryState({ ...query, timedOut }), retry };
}

/** A read that failed while its content stays on screen, and the read that replaces it. */
export interface RefRefreshFailure {
  pending: boolean;
  retry: () => void;
}

/** The notice beside content whose refresh failed: the content stays, possibly out of date. */
export function RefRefreshNotice({
  failure,
  className,
  "data-testid": testId,
}: {
  failure: RefRefreshFailure;
  className?: string;
  "data-testid": string;
}) {
  return (
    <div
      className={cn("flex shrink-0 items-center gap-2 text-12 text-t3", className)}
      data-testid={testId}
    >
      <span className="min-w-0 flex-1">Could not check for newer revisions.</span>
      <Button size="sm" variant="ghost" disabled={failure.pending} onClick={failure.retry}>
        Retry
      </Button>
    </div>
  );
}

/**
 * The body for a state that is not `ready`. A plain padded block, no scroller:
 * the shell's scroll contract belongs to whichever body it eventually renders.
 */
export function RefDrawerState({
  state,
  label,
  onRetry,
  missingText,
}: {
  state: Exclude<RefQueryState, "ready">;
  /** What was asked for — the href, or `Task #7`. Named, because several refs
   *  can sit in one paragraph and a bare "not found" leaves the reader guessing. */
  label: string;
  onRetry?: () => void;
  /** Overrides the default not-found wording where a surface already has its own. */
  missingText?: string;
}) {
  // Loading is the body it will become, top-aligned where that body lands; the
  // other states are centred messages.
  if (state === "loading") {
    return <SkeletonRows className="gap-3 p-4" rowClassName="h-4" data-testid="unc-ref-loading" />;
  }
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-13 text-t3"
      data-testid={`unc-ref-${state}`}
    >
      {state === "error" ? (
        <>
          <p>{UNC_REF_DRAWER_COPY.error}</p>
          <p className="font-mono text-11 break-all text-t3/70">{label}</p>
          {onRetry ? (
            <Button size="sm" variant="outline" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
        </>
      ) : null}
      {state === "missing" ? <p>{missingText ?? UNC_REF_DRAWER_COPY.missing(label)}</p> : null}
    </div>
  );
}
