"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import { readAuthoritative, ReadConflictError } from "@/lib/authoritative-read";
import type { RemoteSurfaces } from "@/server/trpc/routers/remote-cutover";

export type RemoteSurfaceGroup = keyof RemoteSurfaces;

/** Thrown before a request when the form's opened path is no longer the served one. */
export class StaleRepositoryFormError extends Error {
  constructor() {
    super("Repository setup changed. Reopen this form to continue.");
    this.name = "StaleRepositoryFormError";
  }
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

/**
 * Carried by a write queued behind others: `check` runs the capability read as
 * the last await inside the queue, `current` the action's own intent.
 */
export interface ActionGuard {
  current: () => boolean;
  check?: () => Promise<void>;
}

export const REMOTE_SURFACES_FAILED = "Couldn't check repository setup.";

/** Thrown before a request when the served contract could not be read: nothing was sent. */
export class RemoteSurfacesCheckError extends Error {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- keeps the caught failure as the cause.
  constructor(cause: unknown) {
    super(REMOTE_SURFACES_FAILED, { cause });
    this.name = "RemoteSurfacesCheckError";
  }
}

/**
 * Which project remotes groups the served router exposes. Never persisted and
 * never assumed: callers wait for `surfaces` before choosing a path.
 */
export function useRemoteSurfaces({ enabled = true }: { enabled?: boolean } = {}) {
  const query = trpc.remoteCutover.surfaces.useQuery(undefined, {
    enabled,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  return {
    surfaces: query.data,
    pending: query.isPending,
    // An error with cached data still has a resolved path.
    error: query.data ? null : query.error,
    retry,
  };
}

/**
 * Pins a form to the path it was opened under. `ensure()` force-fetches the
 * served contract before each request of a dispatch chain and throws
 * `StaleRepositoryFormError` on a mismatch or `RemoteSurfacesCheckError` when
 * the read fails, without relying on the user socket
 * (first-run onboarding does not mount it). `stale` also follows the live read,
 * so a subview kept open across the switch stops offering its form.
 */
export function useCutoverFence(
  group: RemoteSurfaceGroup,
  opened: boolean | undefined,
  retiring = false,
) {
  const served = useCallback(
    (s: RemoteSurfaces) =>
      s[group] &&
      (!(group === "hooks" || group === "forge" || group === "removal") ||
        (s.remotes && (!retiring || s.removal))),
    [group, retiring],
  );
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const { surfaces } = useRemoteSurfaces();
  // The path a forced fetch refused, so the form stays stopped even if the read flips back.
  const [refused, setRefused] = useState<boolean | null>(null);
  /**
   * The last await before a request. `current` is the action's own intent
   * (form present, draft unchanged), checked once the served contract is known.
   */
  const ensure = useCallback(
    async (current?: () => boolean) => {
      if (opened === undefined) throw new StaleRepositoryFormError();
      if (current && !current()) throw new SupersededActionError();
      // A read already in flight may have been answered before this action, and
      // the cache would hand it over: only a request sent now decides. The
      // page's own read still out, such as a focus refresh queued behind this
      // one, is newer and is waited for, never cancelled.
      let fresh: RemoteSurfaces;
      try {
        fresh = await readAuthoritative({
          queryClient,
          queryKey: getQueryKey(trpc.remoteCutover.surfaces, undefined, "query"),
          read: async () => {
            try {
              return await utils.client.remoteCutover.surfaces.query();
            } catch (error) {
              throw new RemoteSurfacesCheckError(error);
            }
          },
          join: () => utils.remoteCutover.surfaces.fetch(undefined, { staleTime: 0 }),
          publish: (surfaces) => {
            utils.remoteCutover.surfaces.setData(undefined, surfaces);
          },
          same: (a, b) => served(a) === served(b),
        });
      } catch (error) {
        // Reads kept disagreeing about the served path: nothing is sent.
        if (error instanceof ReadConflictError) throw new StaleRepositoryFormError();
        throw error;
      }
      if (served(fresh) !== opened) {
        setRefused(opened);
        throw new StaleRepositoryFormError();
      }
      if (current && !current()) throw new SupersededActionError();
    },
    [utils, queryClient, served, opened],
  );
  const live = surfaces && served(surfaces);
  const stale =
    opened !== undefined && (refused === opened || (live !== undefined && live !== opened));
  return { ensure, stale, live };
}

/** A `projectRemotes` read the server no longer serves re-resolves the served contract. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- a query's error.
export function useMissingProcedureRecheck(error: unknown): void {
  const utils = trpc.useUtils();
  useEffect(() => {
    if (isMissingProcedure(error)) void utils.remoteCutover.surfaces.invalidate();
  }, [error, utils]);
}

/** A missing procedure means the served contract changed: re-resolve it. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- inspects caught values.
export function isMissingProcedure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "code" in error.data &&
    error.data.code === "NOT_FOUND"
  );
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
