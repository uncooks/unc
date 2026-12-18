import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectGitRemotes as remotes, tasks, type GitProvider } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";
import { effectiveGitRepoUrl, repositoryCoordinates, sameRepositoryUrl } from "./repo-url";
import { canonicalVerifiedForgeOrigin } from "./verified-repository-owner";

interface Route {
  gitProvider: GitProvider;
  repoUrl: string;
}
export interface RepositoryObservation extends Route {
  repoId: string;
}
type Remote = typeof remotes.$inferSelect;
type PinnedRepository = Remote & { forgeRepoId: string; state: "attached" };

/** The recovery version identifies the attached repository and its conflict revision. */
export function recoveryVersion(remote: Remote) {
  if (remote.state !== "attached" || !remote.forgeRepoId || !remote.repositoryConflictRevision)
    return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        remote.accountId,
        remote.projectId,
        remote.id,
        remote.gitProvider,
        remote.origin,
        remote.repoUrl,
        remote.forgeRepoId,
        remote.repositoryConflictRevision,
      ]),
    )
    .digest("hex");
}

function coordinates(route: Route) {
  try {
    const repo = repositoryCoordinates(route.repoUrl);
    return repo.gitProvider === route.gitProvider ? repo : null;
  } catch {
    return null;
  }
}

/** Folded URL keys locate candidates only; they are not exact GitLab path evidence. */
export function matchesRepositoryRoute(remote: Route & { origin: string }, candidate: Route) {
  const stored = coordinates(remote);
  const observed = coordinates(candidate);
  if (
    !stored ||
    !observed ||
    stored.origin !== remote.origin ||
    stored.gitProvider !== observed.gitProvider
  )
    return false;
  const storedUrl = effectiveGitRepoUrl(stored.repoUrl);
  const observedUrl = effectiveGitRepoUrl(observed.repoUrl);
  const origin = canonicalVerifiedForgeOrigin(storedUrl, stored.gitProvider);
  return (
    origin !== null &&
    origin === canonicalVerifiedForgeOrigin(observedUrl, observed.gitProvider) &&
    sameRepositoryUrl(storedUrl, observedUrl, stored.gitProvider)
  );
}

function observationCoordinates(observation: RepositoryObservation) {
  if (!/^https:\/\//i.test(observation.repoUrl) || !/^[1-9][0-9]{0,19}$/.test(observation.repoId))
    return null;
  return coordinates(observation);
}

function indexObservations(observations: readonly RepositoryObservation[]) {
  const byKey = new Map<string, RepositoryObservation[]>();
  for (const observation of observations) {
    const repo = observationCoordinates(observation);
    if (!repo) continue;
    const matches = byKey.get(repo.repoUrlKey) ?? [];
    matches.push({ ...observation, repoUrl: repo.repoUrl });
    byKey.set(repo.repoUrlKey, matches);
  }
  return byKey;
}

function candidatePredicate(accountId: string, keys: string[]) {
  return and(
    eq(remotes.accountId, accountId),
    eq(remotes.state, "attached"),
    isNotNull(remotes.forgeRepoId),
    inArray(remotes.repoUrlKey, keys),
  );
}

/** Discovery only. A positive snapshot requires independent locking settlement. */
export function repositoryObservationCandidatesSql(
  accountId: string,
  observations: readonly RepositoryObservation[],
) {
  const keys = [...indexObservations(observations).keys()];
  return sql`EXISTS (SELECT 1 FROM ${remotes} WHERE ${candidatePredicate(accountId, keys)})`;
}

/**
 * Caller supplies already authenticated account-bound observations and holds
 * any actor/credential-generation fences. Locks only candidate remotes, by ID,
 * so grant or topology selection cannot erase a contradictory observation.
 */
export async function recordRepositoryObservationsInTransaction(
  tx: Tx,
  accountId: string,
  observations: readonly RepositoryObservation[],
  assertFresh?: (tx: Tx) => Promise<void>,
  options: { noWait?: boolean } = {},
): Promise<number> {
  const byKey = indexObservations(observations);
  if (!byKey.size) return 0;
  const rows = await tx
    .select({
      projectId: remotes.projectId,
      id: remotes.id,
      origin: remotes.origin,
      gitProvider: remotes.gitProvider,
      repoUrl: remotes.repoUrl,
      repoUrlKey: remotes.repoUrlKey,
      forgeRepoId: remotes.forgeRepoId,
    })
    .from(remotes)
    .where(candidatePredicate(accountId, [...byKey.keys()]))
    .orderBy(remotes.id)
    .for("no key update", options.noWait ? { noWait: true } : undefined);

  const conflicts = rows.filter((row) =>
    byKey
      .get(row.repoUrlKey)
      ?.some(
        (observation) =>
          observation.repoId !== row.forgeRepoId && matchesRepositoryRoute(row, observation),
      ),
  );
  if (!conflicts.length) return 0;
  await assertFresh?.(tx);
  for (const row of conflicts) {
    await tx
      .update(remotes)
      .set({ repositoryConflictRevision: randomUUID() })
      .where(eq(remotes.id, row.id));
  }
  // One observation can invalidate open file links in multiple projects.
  // Refresh only after the conflict revisions are visible to readers.
  for (const projectId of new Set(conflicts.map((row) => row.projectId))) {
    deferPublication("repository conflict " + projectId, async (db) => {
      const { publishProjectChanged } = await import("@/server/engine/user-signals");
      await publishProjectChanged(db, projectId, true);
    });
  }
  return conflicts.length;
}

/** For observations whose account/credential admission does not require transaction-local locks. */
export function recordRepositoryObservations(
  db: AppDb,
  accountId: string,
  observations: readonly RepositoryObservation[],
  assertFresh?: (tx: Tx) => Promise<void>,
): Promise<number> {
  if (!observations.length) return Promise.resolve(0);
  return db.transaction((tx) =>
    recordRepositoryObservationsInTransaction(tx, accountId, observations, assertFresh),
  );
}

/**
 * Read the owned attached task pin, including the conflict revision. No default
 * or scalar fallback. With a lock, use a caller-owned transaction and obey its
 * owner lock order. NOWAIT propagates lock contention to the caller.
 */
export async function readTaskPinnedRepository(
  db: AppDbOrTx,
  target: { accountId: string; projectId: string; taskId: string },
  options: { lock?: "share" | "nowait" } = {},
): Promise<PinnedRepository | null> {
  const { accountId, projectId, taskId } = target;
  const lockOptions = options.lock === "nowait" ? ({ noWait: true } as const) : undefined;
  const taskQuery = db
    .select({ remoteId: tasks.remoteId })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
  const [task] = options.lock ? await taskQuery.for("share", lockOptions) : await taskQuery;
  if (!task?.remoteId) return null;
  const remoteQuery = db
    .select()
    .from(remotes)
    .where(
      and(
        eq(remotes.id, task.remoteId),
        eq(remotes.accountId, accountId),
        eq(remotes.projectId, projectId),
        eq(remotes.state, "attached"),
      ),
    );
  const [remote] = options.lock ? await remoteQuery.for("share", lockOptions) : await remoteQuery;
  return remote?.state === "attached" && remote.forgeRepoId
    ? { ...remote, state: remote.state, forgeRepoId: remote.forgeRepoId }
    : null;
}

/** Current must be an independent fresh authenticated proof, not the pinned row. */
export function historicalRepositoryCoordinates(
  remote: PinnedRepository | null,
  frozen: RepositoryObservation,
  current: RepositoryObservation | null,
): RepositoryObservation | null {
  if (
    remote?.repositoryConflictRevision !== null ||
    remote.forgeRepoId !== frozen.repoId ||
    current?.repoId !== frozen.repoId ||
    !observationCoordinates(current) ||
    !matchesRepositoryRoute(remote, frozen) ||
    !matchesRepositoryRoute(remote, current)
  )
    return null;
  const webUrl = new URL(effectiveGitRepoUrl(current.repoUrl));
  webUrl.pathname = webUrl.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  return { gitProvider: remote.gitProvider, repoId: remote.forgeRepoId, repoUrl: webUrl.href };
}
