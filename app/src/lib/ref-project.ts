/** One directory entry: what `project.list` says a project id is called. */
export interface RefProjectDirectoryEntry {
  accountSlug: string;
  projectSlug: string;
}

/**
 * The same-account project a canonical entity ref names, seen from
 * `effectiveProjectId`. Undefined when the directory cannot place the slug —
 * callers refuse to open it rather than guess the host.
 */
export function resolveUncProjectId(
  refProjectSlug: string,
  effectiveProjectId: string | undefined,
  routeProjectId: string | undefined,
  routeProjectSlug: string | undefined,
  projects: ReadonlyMap<string, RefProjectDirectoryEntry>,
): string | undefined {
  if (!effectiveProjectId) return undefined;
  const current = projects.get(effectiveProjectId);
  if (current?.projectSlug === refProjectSlug) return effectiveProjectId;
  if (!current) {
    return effectiveProjectId === routeProjectId && routeProjectSlug === refProjectSlug
      ? effectiveProjectId
      : undefined;
  }
  for (const [projectId, project] of projects) {
    if (project.accountSlug === current.accountSlug && project.projectSlug === refProjectSlug) {
      return projectId;
    }
  }
  return undefined;
}

/** The refusal shown when a ref's project cannot be opened from the current view. */
export function unopenableProjectMessage(projectSlug: string): string {
  return `Project ${projectSlug} is not one you can open from here`;
}
