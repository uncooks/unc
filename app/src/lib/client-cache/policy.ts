import { taskEntityEnvelopeKind } from "@/lib/task-entity-envelope";
import { TASK_ENTITY_SHAPE_FINGERPRINT } from "@/lib/task-state/entity";
import type { QueryKey } from "@tanstack/react-query";

// Bump this whenever the *shape* of any persisted (tRPC) query result changes
// incompatibly — it discards every previously persisted cache on load, so a new
// deploy never restores an incompatible shape and paints it before revalidation.
// A rolling deploy does not bust the cache on its own: the app version below is
// the package version, which CI patches only for a `v*` tag.
export const CACHE_SCHEMA_VERSION = "14";
// The task entity's field names are folded in automatically: every persisted
// task row carries that shape, and a row missing a renamed field cannot be read
// back, so entity field changes need no manual bump.
export const CACHE_BUSTER = `${CACHE_SCHEMA_VERSION}:${TASK_ENTITY_SHAPE_FINGERPRINT}:${process.env.NEXT_PUBLIC_APP_VERSION ?? "dev"}`;

// Persist for 3 days. Freshness is *not* provided by this bound — it comes from
// WS-driven invalidation + on-mount revalidation; `buster` only guards shape.
// `maxAge` only decides how old the instantly-painted data may be when
// revalidation can't run (offline); 3 days maximizes instant paint on reopen.
export const PERSIST_MAX_AGE = 1000 * 60 * 60 * 24 * 3;

// Shell-query persistence excludes normalized memberships and task-detail rows.
const NON_PERSISTED_QUERY_PATHS = new Set<string>([
  "notifications.list",
  // Admin rows carry invitation redeem tokens; keep them out of IndexedDB.
  "invitation.list",
  // Admin-only PAT detail and impact (owner, host, suffix, coverage, grants):
  // a demoted admin must not reopen them from disk before authorization runs.
  "accountGitPat.get",
  "accountGitPat.previewImpact",
  // The query input is the unsent bug report draft.
  "uncover.search",
  // unc.sh content read with the viewer's own link; never kept past the session.
  "uncover.read",
  "uncover.browse",
  "uncover.links",
  "task.list",
  "task.listDone",
  "task.snapshot",
  "task.actions",
  "task.planSlice",
  "task.todoSlice",
  "task.resultSlice",
  "task.artifactSlice",
  "task.agentSlice",
  "task.agentCommandAttempts",
  "task.joinableRolesSlice",
  "task.validationSlice",
  "task.taskMetaSlice",
  "task.runtimeSlice",
  "task.goalSlice",
  "task.documentsSlice",
  "task.uncoverSlice",
  // The roster is filtered by live human access, including private channels.
  "task.channels.list",
  // A channel-scoped name answer is authorized by that same roster; restoring
  // it from disk would show names before authorization runs again.
  "task.slackMentionNames",
  "task.getValidationTarget",
  "task.projectSetupSlice",
  "task.childrenSlice",
  "task.listAgents",
  // Reconnect pages have coverage in the normalized checkpoint.
  "task.listCardChanges",
  // On-demand commit diff (full `changedFiles`) — the whole point of lazy-
  // loading it in the drawer is defeated if it lands back in the cache.
  "task.getArtifact",
  "memory.list",
  "memory.changelog",
  "memory.taskChanges",
  "memory.taskChangeSummaries",
  "memory.descriptionsBySeqs",
  "memory.searchAsAgent",
  "memory.getBySeq",
  // Unpublished staged bodies: neither durable nor stable under one stage id.
  "memory.getStage",
  "task.repositorySetup",
  "project.checkBranchExists",
  "project.listRepoFiles",
  "upload.list",
]);

/** True when a query's cache entry should be excluded from persistence.
 *  tRPC keys are `[[...path], { input, type }]`; other libs may use flat keys.
 *  Exported for `tests/unit/query-persistence.test.ts` — the predicate mixes
 *  exact matches with prefixes, and a path added to the wrong one is silently
 *  inert. */
export function isNonPersistedQuery(queryKey: QueryKey): boolean {
  const head = queryKey[0];
  if (!Array.isArray(head)) return false;
  const path = (head as readonly string[]).join(".");
  // Document bodies are large, live project content. Exclude `document.*`, not
  // only today's list/get pair, so future document queries cannot accidentally
  // become stale cross-session IndexedDB entries.
  //
  // `diff.*` for both reasons at once. A scope diff runs to the runtime's 4MB
  // cap and a blob to 1MB, which is not what a shell/nav cache is for; and two
  // of the three review scopes have no immutable revision in their key —
  // `uncommitted` is whatever is on disk right now, `task` moves on every
  // commit, and the blob read asks for the literal rev `HEAD`. Persisted, those
  // paint a three-day-old worktree before revalidation can say otherwise.
  //
  // `projectRemotes.*` and `remoteCutover.*`: repository setup reads gate
  // writes on coverage, versions and the served contract. A restored copy would
  // paint Ready or a stale version before revalidation.
  if (
    path.startsWith("analytics.") ||
    path.startsWith("document.") ||
    path.startsWith("diff.") ||
    path.startsWith("projectRemotes.") ||
    path.startsWith("remoteCutover.") ||
    NON_PERSISTED_QUERY_PATHS.has(path) ||
    taskEntityEnvelopeKind(path) !== null
  )
    return true;
  return false;
}

export const TASK_DETAIL_QUERY_PATHS = [
  "task.snapshot",
  "task.actions",
  "task.planSlice",
  "task.todoSlice",
  "task.resultSlice",
  "task.artifactSlice",
  "task.agentSlice",
  "task.validationSlice",
  "task.taskMetaSlice",
  "task.runtimeSlice",
  "task.goalSlice",
  "task.documentsSlice",
  "task.uncoverSlice",
  "task.projectSetupSlice",
  "task.childrenSlice",
  "task.joinableRolesSlice",
] as const;

export type TaskDetailQueryPath = (typeof TASK_DETAIL_QUERY_PATHS)[number];

export const RESOURCE_JOINED_TASK_SLICE_PATHS: ReadonlySet<TaskDetailQueryPath> = new Set([
  "task.agentSlice",
  "task.joinableRolesSlice",
  "task.validationSlice",
  "task.taskMetaSlice",
  "task.projectSetupSlice",
  "task.runtimeSlice",
  "task.resultSlice",
  "task.documentsSlice",
]);

export function queryPath(queryKey: QueryKey): string | null {
  const head = queryKey[0];
  return Array.isArray(head) ? (head as readonly string[]).join(".") : null;
}

export function isTaskDetailQueryPath(path: string): path is TaskDetailQueryPath {
  return TASK_DETAIL_QUERY_PATHS.some((candidate) => candidate === path);
}
