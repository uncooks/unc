"use client";

import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { trpc } from "@/components/providers";

export interface ProjectSlugInfo {
  accountSlug: string;
  projectSlug: string;
}

export type ProjectSlugMap = ReadonlyMap<string, ProjectSlugInfo>;

/**
 * Three states, not two. A lookup that misses the map means something different
 * in each: still loading (wait), the request failed (retry), or the directory
 * loaded and this project genuinely is not in it (the only one that is about
 * access). Collapsing the middle one into the last makes a permission claim
 * about a request that never completed.
 */
export type ProjectDirectoryStatus = "loading" | "error" | "ready";

interface ProjectSlugState {
  map: ProjectSlugMap;
  status: ProjectDirectoryStatus;
  retry: () => void;
}

const EMPTY: ProjectSlugMap = new Map();

const ProjectSlugContext = createContext<ProjectSlugState>({
  map: EMPTY,
  status: "ready",
  retry: () => undefined,
});

export function projectSlugMap(
  projects: readonly { id: string; slug: string; accountSlug: string }[],
): ProjectSlugMap {
  return new Map(
    projects.map((project) => [
      project.id,
      { accountSlug: project.accountSlug, projectSlug: project.slug },
    ]),
  );
}

/**
 * Makes the already-cached sidebar project directory available to global
 * drawer stacks, including while the current route has no project segments.
 */
export function ProjectSlugProvider({ children }: { children: ReactNode }) {
  const { data: projects, isPending, isError, refetch } = trpc.project.list.useQuery();
  // `isPending` goes false the moment the query SETTLES, error included, so it
  // cannot carry the failure on its own.
  const status: ProjectDirectoryStatus = isPending ? "loading" : isError ? "error" : "ready";
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  const value = useMemo(
    () => ({ map: projectSlugMap(projects ?? []), status, retry }),
    [projects, status, retry],
  );
  return <ProjectSlugContext.Provider value={value}>{children}</ProjectSlugContext.Provider>;
}

export function useProjectSlugs(): ProjectSlugMap {
  return useContext(ProjectSlugContext).map;
}

/** One project's slug: null without a project, or before the directory holds it. */
export function useProjectSlug(projectId: string | null | undefined): string | null {
  const map = useProjectSlugs();
  return projectId ? (map.get(projectId)?.projectSlug ?? null) : null;
}

/**
 * How the directory itself is doing, plus the handle to try again. A surface
 * that keys off a slug needs this to tell "not loaded yet" and "load failed"
 * apart from "not yours".
 */
export function useProjectDirectory(): { status: ProjectDirectoryStatus; retry: () => void } {
  const { status, retry } = useContext(ProjectSlugContext);
  return { status, retry };
}
