import { projectAccessSql } from "@/server/db/normal-work-authority";
import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectLinks, projects } from "@/server/db/schema";

export class MemoryReadScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryReadScopeError";
  }
}

/** Resolve a read-only project projection. Cross-project reads require a
 * directed, same-account project_links edge from the session's host project. */
export async function resolveMemoryReadProject(
  db: AppDb,
  opts: {
    hostProjectId: string;
    accountId: string;
    projectedProjectId?: string | null;
    requestedSlug?: string;
  },
): Promise<{ id: string; slug: string; projected: boolean }> {
  let targetId = opts.projectedProjectId ?? opts.hostProjectId;
  let targetSlug: string | undefined;

  if (opts.requestedSlug !== undefined) {
    const requested = await db
      .select({ id: projects.id, slug: projects.slug })
      .from(projects)
      .where(
        and(
          projectAccessSql(projects.id),
          projectAccessSql(opts.hostProjectId),
          eq(projects.accountId, opts.accountId),
          eq(projects.slug, opts.requestedSlug),
        ),
      )
      .limit(1);
    if (!requested[0]) throw new MemoryReadScopeError("Memory project is unavailable");
    // Intentional explicit-read widening: scoped roles used to be limited to
    // their A/C host+projection pair. `scopeProjectId` is an additive default,
    // not a sandbox, so a role scoped to C must share every direct A→B grant
    // available to unscoped sessions in A. The directed host-edge check below
    // still blocks reverse/transitive reads, and selector-free prompt
    // projection remains driven solely by `projectedProjectId`.
    targetId = requested[0].id;
    targetSlug = requested[0].slug;
  }

  const projected = targetId !== opts.hostProjectId;
  if (projected) {
    const linked = await db
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.accountId, opts.accountId),
          eq(projectLinks.sourceProjectId, opts.hostProjectId),
          eq(projectLinks.targetProjectId, targetId),
        ),
      )
      .limit(1);
    if (!linked[0]) throw new MemoryReadScopeError("Memory project is unavailable");
  }

  if (!targetSlug) {
    const rows = await db
      .select({ slug: projects.slug, accountId: projects.accountId })
      .from(projects)
      .where(
        and(
          eq(projects.id, targetId),
          projectAccessSql(projects.id),
          projectAccessSql(opts.hostProjectId),
        ),
      )
      .limit(1);
    if (rows[0]?.accountId !== opts.accountId) {
      throw new MemoryReadScopeError("Memory project is unavailable");
    }
    targetSlug = rows[0].slug;
  }

  return { id: targetId, slug: targetSlug, projected };
}

/** Default read set: projected target first, then the host working context. */
export async function resolveMemoryReadProjects(
  db: AppDb,
  opts: { hostProjectId: string; accountId: string; projectedProjectId?: string | null },
): Promise<{ id: string; slug: string; projected: boolean }[]> {
  const primary = await resolveMemoryReadProject(db, opts);
  if (!primary.projected) return [primary];
  const host = await resolveMemoryReadProject(db, {
    hostProjectId: opts.hostProjectId,
    accountId: opts.accountId,
  });
  return [primary, host];
}

/**
 * Directed `project_links` targets from `hostProjectId` whose OWN `memoryEnabled`
 * is true — i.e. still reachable via `mem --project <slug>` / the tool's
 * `project` parameter even when the host's own memory is off. Capped at 20:
 * this feeds tool-visibility and prompt copy, not an authorization check (that
 * happens per resolved project, see `memory.ts`'s `enforceMemoryEnabled`).
 */
export async function listMemoryEnabledLinkedProjects(
  db: AppDb,
  hostProjectId: string,
): Promise<{ id: string; slug: string }[]> {
  return db
    .select({ id: projects.id, slug: projects.slug })
    .from(projectLinks)
    .innerJoin(projects, eq(projects.id, projectLinks.targetProjectId))
    .where(
      and(
        projectAccessSql(projectLinks.targetProjectId),
        projectAccessSql(hostProjectId),
        eq(projectLinks.sourceProjectId, hostProjectId),
        eq(projects.memoryEnabled, true),
      ),
    )
    .limit(20);
}

/**
 * Every directly linked project with its memory state, for `list_memory_projects`
 * / `mem projects`.
 *
 * Deliberately NOT `listMemoryEnabledLinkedProjects`, on two counts. It is
 * UNCAPPED: that one's `.limit(20)` is right for prompt copy but wrong for a
 * listing that answers "what can I read", and `project.addLink` enforces no
 * maximum, so a host with 21 links would silently get an incomplete answer. And
 * it keeps memory-OFF targets: they are the answer to "why did
 * `mem --project x` say the project is unavailable", which is exactly the
 * question this listing exists to settle.
 *
 * Ordered, so repeated calls agree with each other.
 */
export async function listLinkedProjectsWithMemoryState(
  db: AppDb,
  hostProjectId: string,
): Promise<{ id: string; slug: string; memoryEnabled: boolean }[]> {
  return db
    .select({ id: projects.id, slug: projects.slug, memoryEnabled: projects.memoryEnabled })
    .from(projectLinks)
    .innerJoin(projects, eq(projects.id, projectLinks.targetProjectId))
    .where(
      and(
        eq(projectLinks.sourceProjectId, hostProjectId),
        projectAccessSql(projectLinks.targetProjectId),
        projectAccessSql(hostProjectId),
      ),
    )
    .orderBy(asc(projects.slug));
}
