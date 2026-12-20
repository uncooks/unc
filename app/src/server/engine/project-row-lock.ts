import { withLockSite } from "@/server/db/error";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { eq } from "drizzle-orm";
import { projects } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const projectWriteLocks = new WeakMap<AppDbOrTx, Set<string>>();

export function holdsProjectWriteLock(db: AppDbOrTx, projectId: string): boolean {
  return projectWriteLocks.get(db)?.has(projectId) ?? false;
}

/**
 * Lock one project row ahead of any task row in the same transaction.
 *
 * Quota policy locks the project `FOR NO KEY UPDATE` and then a page of its
 * tasks `FOR NO KEY UPDATE`. A transaction holding a task row that later waits on
 * the project in a conflicting mode closes a 40P01 cycle with it, so callers
 * that need the project take it here first. Re-locking a row the transaction
 * already holds never waits.
 *
 * With `skipLocked` a held row returns null instead of waiting.
 * With `nonWaiting` a held row raises typed contention instead.
 */
export async function lockProjectRow(
  db: AppDbOrTx,
  projectId: string,
  mode: "share" | "no key update",
  options: Readonly<
    { skipLocked?: boolean; nonWaiting?: never } | { nonWaiting: true; skipLocked?: never }
  > = {},
): Promise<{ id: string; accountId: string } | null> {
  return withLockSite("project row", async () => {
    const predicate = eq(projects.id, projectId);
    const query = db
      .select({ id: projects.id, accountId: projects.accountId })
      .from(projects)
      .where(predicate)
      .limit(1);
    const [project] = options.nonWaiting
      ? await acquireRowLocks(db, {
          site: "project row",
          ids: [projectId],
          lock: () => query.for(mode, { skipLocked: true }),
          idOf: (row) => row.id,
          existing: async (_, tx) =>
            (await tx.select({ id: projects.id }).from(projects).where(predicate)).map(
              (row) => row.id,
            ),
        })
      : await query.for(mode, options.skipLocked ? { skipLocked: true } : undefined);
    if (project && mode === "no key update" && !("$client" in db)) {
      const locks = projectWriteLocks.get(db) ?? new Set<string>();
      locks.add(project.id);
      projectWriteLocks.set(db, locks);
    }
    return project ?? null;
  });
}
