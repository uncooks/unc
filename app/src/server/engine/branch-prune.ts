// Local branch pruning for runtime bare clones.
//
// Every agent cuts its branch in the runtime's bare clone of its repo.
// `PruneBranches` deletes stale local branches there, such as those of
// finished or deleted tasks; the worktree retention sweep sends it to each
// runtime whose pass completed, after that pass's worktree removals. The
// control plane hands the runtime a KEEP set per repo: every branch name
// owned by a task that is not proven terminal, so a name shared by a terminal
// task and one that is not proven terminal is kept. The runtime deletes
// another local branch only when its own rules also allow it: the branch is
// merged into the default branch, no HEAD, worktree or symbolic ref holds it,
// and no running or recent spawn used it.
//
// SAFETY POSTURE. The keep set is the control plane's protection for a live
// task's local branch, so it errs towards keeping: a task keeps its branches
// unless its composite state PROVES it terminal. A missing row, a structurally
// invalid row, and an unarchived failure all keep. An oversized keep set is
// never truncated; the runtime is skipped instead.
import { and, eq, gte, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, union } from "drizzle-orm/pg-core";
import type { JsonValue } from "@/lib/json-value";
import {
  CLOSURE_CAUSES,
  taskOutcomeEnum,
  type TaskClosureCause,
  type TaskOutcome,
} from "@/lib/task-state/axes";
import type { AppDb } from "@/server/db/client";
import { agents, tasks, taskStates } from "@/server/db/schema";
import { verifiedGitRepositorySchema } from "@/server/git/verified-repository-owner";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import {
  PRUNE_BRANCHES_ACK_TIMEOUT_MS,
  pruneBranchesCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import { runtimeHasCapability } from "@/server/runtime/connection";
import type { RuntimeDispatchFence } from "@/server/runtime/dispatch-policy";
import {
  PRUNE_BRANCHES_CAPABILITY,
  PRUNE_BRANCHES_MAX_KEEP_BRANCHES,
  PRUNE_BRANCHES_MAX_REPOS,
  pruneBranchesResultSchema,
  type PruneBranchesResult,
} from "@/server/runtime/protocol";
import type { SessionAuthority } from "@/server/runtime/session-authority";

/**
 * Which closed outcomes release a task's branches. A failure stays the user's
 * to resume until they archive it, so only an archived failure releases them.
 */
const OUTCOME_RELEASES_BRANCHES = {
  success: "always",
  abandoned: "always",
  error: "when_archived",
} as const satisfies Record<TaskOutcome, "always" | "when_archived">;

function closureReleasesBranches(outcome: TaskOutcome): SQL | undefined {
  // `unknown` is a valid cause for every outcome but fails the structural
  // invariants, so it proves nothing.
  const causes: readonly TaskClosureCause[] = CLOSURE_CAUSES[outcome];
  return and(
    eq(taskStates.outcome, outcome),
    inArray(
      taskStates.closureCause,
      causes.filter((cause) => cause !== "unknown"),
    ),
    OUTCOME_RELEASES_BRANCHES[outcome] === "when_archived"
      ? isNotNull(tasks.errorArchivedAt)
      : undefined,
  );
}

/**
 * True exactly when the joined `task_states` row PROVES the `tasks` row
 * terminal, never NULL: a structurally valid closed state (the SQL form of
 * `taskClosureSchema` plus `checkTaskStateStructuralInvariants` for a closed
 * row) whose outcome releases its branches. A LEFT-joined missing row is false.
 * Reads `task_states` and `tasks` by their table names.
 */
export const provenTerminalTaskStateSql: SQL<boolean> = sql<boolean>`coalesce(${and(
  eq(taskStates.phase, "closed"),
  isNotNull(taskStates.finishedAt),
  eq(taskStates.planGate, "none"),
  eq(taskStates.assessMode, "none"),
  gte(taskStates.cycle, 1),
  gte(taskStates.lifecycleVersion, 1),
  or(...taskOutcomeEnum.map(closureReleasesBranches)),
)}, false)`;

export interface BranchKeepRepo {
  repoUrl: string;
  keepBranches: string[];
}

export type BranchKeepSet =
  | { status: "ok"; repos: BranchKeepRepo[]; branches: number }
  | { status: "unproven_repository" }
  /** Past a wire cap; sending a truncated keep set would delete live branches. */
  | { status: "too_large"; reason: "branches" | "repos" };

/**
 * The branches `runtimeId` must keep, per repo URL.
 *
 * In scope: tasks pinned to the runtime and tasks with any agent row on it.
 * Every in-scope task that is not proven terminal contributes the non-empty
 * branch name of each of its agents, wherever they run. Only a proven scratch
 * execution can omit a repository. A branch without a durable endpoint
 * prevents pruning: the runtime would otherwise apply an empty keep set to it.
 */
export async function loadBranchKeepSet(db: AppDb, runtimeId: string): Promise<BranchKeepSet> {
  const scopeAgents = alias(agents, "branch_prune_scope_agents");
  const scope = union(
    db.select({ taskId: tasks.id }).from(tasks).where(eq(tasks.runtimeId, runtimeId)),
    db
      .select({ taskId: scopeAgents.taskId })
      .from(scopeAgents)
      .where(eq(scopeAgents.runtimeId, runtimeId)),
  );
  const rows = await db
    .selectDistinct({
      kind: sql<string | null>`${agents.executionRepo}->>'kind'`,
      provider: sql<string | null>`${agents.executionRepo}->>'gitProvider'`,
      repoUrl: sql<string | null>`${agents.executionRepo}->>'effectiveRepoUrl'`,
      verifiedOwner: sql<JsonValue>`${agents.executionRepo}->'verifiedOwner'`,
      branchName: agents.branchName,
    })
    .from(tasks)
    .innerJoin(agents, eq(agents.taskId, tasks.id))
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        inArray(tasks.id, scope),
        sql`not ${provenTerminalTaskStateSql}`,
        ne(agents.branchName, ""),
        sql`${agents.executionRepo}->>'kind' IS DISTINCT FROM 'scratch'`,
      ),
    )
    // One past the cap tells an oversized keep set from one exactly at it.
    .limit(PRUNE_BRANCHES_MAX_KEEP_BRANCHES + 1);
  if (rows.length > PRUNE_BRANCHES_MAX_KEEP_BRANCHES) {
    return { status: "too_large", reason: "branches" };
  }
  const byRepo = new Map<string, Set<string>>();
  for (const row of rows) {
    const repo = verifiedGitRepositorySchema.safeParse({
      repoUrl: row.repoUrl,
      verifiedOwner: row.verifiedOwner,
    });
    if (!repo.success || row.kind !== "git" || row.provider !== repo.data.verifiedOwner.provider)
      return { status: "unproven_repository" };
    const names = byRepo.get(repo.data.repoUrl);
    if (names) names.add(row.branchName);
    else byRepo.set(repo.data.repoUrl, new Set([row.branchName]));
  }
  if (byRepo.size > PRUNE_BRANCHES_MAX_REPOS) return { status: "too_large", reason: "repos" };
  const repos = [...byRepo]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([url, names]) => ({ repoUrl: url, keepBranches: [...names].sort() }));
  return {
    status: "ok",
    repos,
    branches: repos.reduce((sum, repo) => sum + repo.keepBranches.length, 0),
  };
}

export type BranchPruneOutcome =
  | { status: "pruned"; result: PruneBranchesResult }
  | {
      status: "skipped";
      reason: "unsupported" | "unproven_repository" | "keep_set_too_large" | "not_dispatched";
    };

/**
 * Send one runtime its keep set. Skips a runtime without `prune_branches_v1`
 * (the advisory check spares the keep-set query; the send's capability gate on
 * the selected socket is the binding one) and an oversized keep set. Session
 * and lease loss, a rejected or lost ACK, and a malformed result throw.
 */
export async function pruneRuntimeBranches(
  db: AppDb,
  runtimeId: string,
  options: { authority?: SessionAuthority; dispatchFence?: RuntimeDispatchFence } = {},
): Promise<BranchPruneOutcome> {
  if (!runtimeHasCapability(runtimeId, PRUNE_BRANCHES_CAPABILITY)) {
    return { status: "skipped", reason: "unsupported" };
  }
  const keep = await loadBranchKeepSet(db, runtimeId);
  if (keep.status === "unproven_repository") {
    return { status: "skipped", reason: "unproven_repository" };
  }
  if (keep.status === "too_large") {
    console.warn(
      `[branch-prune] runtime ${runtimeId}: keep set exceeds the ${
        keep.reason === "branches"
          ? `${String(PRUNE_BRANCHES_MAX_KEEP_BRANCHES)}-branch`
          : `${String(PRUNE_BRANCHES_MAX_REPOS)}-repo`
      } cap — not pruning.`,
    );
    return { status: "skipped", reason: "keep_set_too_large" };
  }
  let ack;
  try {
    ack = await sendRuntimeCommand(
      runtimeId,
      pruneBranchesCommand(keep.repos),
      PRUNE_BRANCHES_ACK_TIMEOUT_MS,
      options.authority,
      undefined,
      undefined,
      options.dispatchFence,
    );
  } catch (err) {
    if (!(err instanceof CommandNotDispatchedError)) throw err;
    console.info(`[branch-prune] runtime ${runtimeId}: not dispatched — ${err.message}`);
    return { status: "skipped", reason: "not_dispatched" };
  }
  return { status: "pruned", result: pruneBranchesResultSchema.parse(ack.result) };
}
