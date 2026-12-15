"use client";

import { useCallback, useState } from "react";
import { trpc } from "@/components/providers";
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
 * Which project remotes groups the served router exposes. Never persisted and
 * never assumed: callers wait for `surfaces` before choosing a path.
 */
export function useRemoteSurfaces() {
  const query = trpc.remoteCutover.surfaces.useQuery(undefined, {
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
 * `StaleRepositoryFormError` on a mismatch, without relying on the user socket
 * (first-run onboarding does not mount it). `stale` also follows the live read,
 * so a subview kept open across the switch stops offering its form.
 */
export function useCutoverFence(group: RemoteSurfaceGroup, opened: boolean | undefined) {
  const utils = trpc.useUtils();
  const { surfaces } = useRemoteSurfaces();
  const [latched, setLatched] = useState(false);
  const ensure = useCallback(async () => {
    if (opened === undefined) throw new StaleRepositoryFormError();
    const fresh = await utils.remoteCutover.surfaces.fetch(undefined, { staleTime: 0 });
    if (fresh[group] !== opened) {
      setLatched(true);
      throw new StaleRepositoryFormError();
    }
  }, [utils, group, opened]);
  const stale =
    latched || (opened !== undefined && surfaces !== undefined && surfaces[group] !== opened);
  return { ensure, stale };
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
