import { normalizeBranchName } from "@/lib/git-ref";
import {
  boundBaseProvisionSource,
  type BaseBranchProvisionPayload,
} from "@/lib/task-state/first-start-provision";
import type { PinnedExecutionRepository } from "@/server/git/task-repository";
import { assertBranchRules } from "@/server/git/branch-rules";
import { readyRuntimeSessions, runtimeHasCapability } from "@/server/runtime/connection";
import {
  runtimeActorEligibleSql,
  runtimeTaskEligibleSql,
  sharedFirstOrderSql,
} from "@/server/runtime/ownership";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { getDb } from "@/server/db/client";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import type { GitActor } from "@/server/git/credentials";
import { type RepoProject } from "@/server/engine/repo";
import { taskRuntimeCandidateIdsSql } from "@/server/engine/runtime-candidates";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { and, eq, getColumns, sql, type Column, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, runtimes, tasks } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { requireRepo } from "@/server/engine/repo";
import {
  asleepRuntimeMessage,
  isRuntimeAsleep,
  isRuntimeConnectedDb,
  isRuntimePlaceableDb,
  runtimeConnectedSql,
  runtimePlaceableSql,
} from "@/server/runtime/presence";
import { GitProviderError } from "@/server/git/errors";
import { createGitProviderForProject } from "@/server/git/provider";
import type { SelectedBranchProvider } from "@/server/git/remote-credentials";
import { skipE2EBranchOperations } from "@/server/git/e2e-branch-operations";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { TaskEntityMutationCommit } from "@/server/task-state/entity-mutation";
import type { Tx } from "@/server/task-state/tx";

/** Runtime presence can return while durable spawn demand remains pending. */
export class RuntimeOfflineError extends McpToolError {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeOfflineError";
  }
}

export function isRuntimeOfflineError(error: object): boolean {
  return (
    error instanceof RuntimeOfflineError ||
    ("name" in error && error.name === "RuntimeOfflineError")
  );
}

/**
 * Placement presence. `placeable` admits an asleep (idle or queued) runtime,
 * whose durable demand waits for its next handshake; `live` is for callers that
 * send to the runtime inside the same request.
 */
export type RuntimePlacementPresence = "placeable" | "live";

/**
 * Refuses an asleep placement for a path that sends to the runtime inline.
 * Resolution under `placeable` presence returns only placeable rows, so a
 * non-connected row here is asleep.
 */
export function assertRuntimeLive(rt: Pick<typeof runtimes.$inferSelect, "status">): void {
  if (isRuntimeAsleep(rt.status)) throw new RuntimeOfflineError(asleepRuntimeMessage(rt.status));
}

/**
 * Resolve the branch a task's worktrees are cut from, and the branch its
 * rebase/PR/CI messaging targets. `task.baseBranch` is a user-specified
 * override captured at task creation (immutable thereafter); null falls back
 * to the project's `defaultBranch` — the historical, still-default behavior.
 */
export function taskBaseBranch(
  task: Pick<typeof tasks.$inferSelect, "baseBranch">,
  // NOT `Pick<projects, "defaultBranch">`: that column is nullable now, and a
  // repo-less project has no base branch at all. Callers must narrow first
  // (`requireRepo`, or a `hasRepo` degrade branch) so "which branch?" is never
  // asked of a project that has none.
  project: { defaultBranch: string },
): string {
  return task.baseBranch ?? project.defaultBranch;
}

/**
 * Check-or-provision counterpart to `checkBranchExists`, for a task's custom
 * `baseBranch` before it's used as a spawn's `parentBranch`.
 *
 * - `bypassOriginCheck: true` skips validation entirely — no REST round-trip
 *   at all. Reserved for a goal-context spawn whose parent is the goal's own
 *   local, never-pushed branch (B2 children branch off `refs/heads/<goal
 *   branch>`, which by design never exists on origin). No B1 caller sets
 *   this yet; `startTask` always passes `false`/omits it.
 * - Otherwise: `checkBranchExists` the branch. Already exists → no-op.
 *   Missing + `provisionIfMissing: true` (goal task setup only)
 *   → create it on origin at `project.defaultBranch`'s
 *   tip via `GitProvider.pushBranch`, the SAME git-provider REST flow
 *   `checkBranchExists` itself uses (no bespoke runtime command). Missing +
 *   `provisionIfMissing: false` (regular tasks, unchanged behavior) →
 *   throws `GitProviderError` so the caller maps it to its usual 400.
 *
 * Skipped under `E2E_DB` (Vitest/Playwright) before the provisioning call as
 * defense in depth — `checkBranchExists` already short-circuits to
 * `{exists:true}` in that mode so this branch is normally unreachable in
 * tests, but a direct/mocked call to this function shouldn't be able to hit
 * a live provider either.
 */
export async function ensureBaseBranchAvailable(
  project: Pick<
    RepoProject,
    | "id"
    | "accountId"
    | "gitProvider"
    | "repoUrl"
    | "defaultBranch"
    | "hasGitToken"
    | "connectionReady"
  >,
  branch: string,
  opts: {
    provisionIfMissing: boolean;
    bypassOriginCheck?: boolean;
    taskId?: string;
    actor?: GitActor;
  },
  db: AppDb = getDb(),
): Promise<void> {
  if (opts.bypassOriginCheck) return;

  // Genuinely repo-requiring: there is no origin to check a branch against.
  const repo = requireRepo(project);

  if (skipE2EBranchOperations()) return;
  const branchName = branch.trim();
  if (!branchName) throw new GitProviderError("Branch is required.");
  await assertBranchRules(db, project.id, branchName, opts.actor ?? null);
  const gitProvider = await createGitProviderForProject(db, {
    projectId: project.id,
    taskId: opts.taskId,
    actor: opts.actor ?? null,
  });
  const branchCheck = await gitProvider.checkBranch(branchName);
  if (branchCheck.exists) return;

  if (!opts.provisionIfMissing) {
    throw new GitProviderError(`Branch "${branch}" does not exist on origin`, 404);
  }
  await gitProvider.pushBranch({ branchName: branch, baseShaOrRef: repo.defaultBranch });
}

/** Check the exact writable branch before branch existence or creation. */
async function checkSelectedBranch(db: AppDb, target: SelectedBranchProvider, branch: string) {
  const normalized = normalizeBranchName(branch);
  if (!normalized.ok || normalized.value !== branch)
    throw new GitProviderError("Invalid base branch.");
  const { assertSelectedRemoteBranchRules } = await import("@/server/git/remote-branch-rules");
  await assertSelectedRemoteBranchRules(db, target, branch);
  return target.provider.checkBranch(branch);
}

export async function checkSelectedBaseBranch(
  db: AppDb,
  selected: PinnedExecutionRepository,
  opts?: { branch?: string },
): Promise<{ exists: boolean }> {
  const { createSelectedBranchProvider } = await import("@/server/git/remote-credentials");
  return checkSelectedBranch(
    db,
    await createSelectedBranchProvider(db, selected),
    opts?.branch ?? selected.baseBranch,
  );
}

/** Retry by lookup, never by blindly replaying the potentially accepted creation. */
export async function ensureSelectedBaseBranchAvailable(
  db: AppDb,
  selected: PinnedExecutionRepository,
  recipe: BaseBranchProvisionPayload,
) {
  if (!recipe.bound || !selected.taskWitness || recipe.branch !== selected.baseBranch)
    throw new GitProviderError("Base branch provisioning authority is missing.");
  const normalized = normalizeBranchName(recipe.branch);
  if (!normalized.ok || normalized.value !== recipe.branch)
    throw new GitProviderError("Invalid base branch.");
  const { createSelectedBranchProvider } = await import("@/server/git/remote-credentials");
  const { assertSelectedRemoteBranchRules, settleSelectedMissingBranchPolicy } =
    await import("@/server/git/remote-branch-rules");
  const target = await createSelectedBranchProvider(db, selected, recipe);
  // One existence read. An existing branch only needs its signing check; a
  // missing one needs this caller's own fresh, committed clear before creation.
  if ((await target.provider.checkBranch(recipe.branch)).exists) {
    await assertSelectedRemoteBranchRules(db, target, recipe.branch);
    return;
  }
  await settleSelectedMissingBranchPolicy(db, target, recipe.branch);
  await target.provider.pushBranch({
    branchName: recipe.branch,
    baseShaOrRef: boundBaseProvisionSource(recipe),
  });
}

/**
 * Resolve which runtime a task's next agent must spawn on.
 *
 * Tasks are pinned to one runtime so all their agents (coordinator + workers)
 * share a single bare clone — coordinator → worker branch integration only
 * works when both live in the same `.git`.
 *
 * Resolution rules:
 * 1. If `task.runtimeId` is set, that runtime is the pin. Validate it is still
 *    present. If `explicitRuntimeId` was supplied and disagrees, refuse.
 * 2. If `task.runtimeId` is null and `explicitRuntimeId` is provided, validate
 *    the explicit runtime is present and use it.
 * 3. Otherwise {@link selectUnpinnedRuntime}: prefer a Dedicated
 *    runtime assigned to the task creator, then a Shared runtime. Agent-host affinity and
 *    compatible runtime affinity follows. Every candidate must be reachable
 *    by the task's own account. Results within each group use `runtimes.id` for
 *    deterministic ordering. This keeps an unpinned task's
 *    first activation from landing on another account's runtime by row-order
 *    luck — the cross-tenant "split bare clone" failure mode task pinning
 *    exists to prevent, before any pin exists. A single-tenant/self-hosted
 *    deployment still matches all of its own account's runtimes.
 *
 * "Present" follows `opts.presence`: `placeable` (default) accepts a connected
 * or idle runtime, `live` only a connected one. Within each preference tier a
 * connected runtime precedes an idle one.
 *
 * Throws `McpToolError` on every failure mode (no live runtime / pin
 * disconnected / pin no longer exists / explicit mismatch).
 *
 * Pairs with {@link pinTaskRuntime}: callers should `pinTaskRuntime` after a
 * successful spawn so subsequent spawns lock to the same runtime.
 */
/** Task ownership facts and optional advisory caller scope for runtime placement. */
export type TaskPlacement = Pick<
  typeof tasks.$inferSelect,
  "id" | "projectId" | "runtimeId" | "createdBy"
> & {
  /** The task's project account, if already known. */
  accountId?: string;
  /** Advisory only: first start takes its own transactional admission locks. */
  actorAdmission?: PlacementActorAdmission;
};

export async function resolveTaskRuntime(
  db: AppDbOrTx,
  task: TaskPlacement,
  opts?: RuntimeCandidateOptions,
): Promise<typeof runtimes.$inferSelect> {
  const candidates = await resolveTaskRuntimeCandidates(db, task, opts);
  const runtime = candidates[0];
  if (!runtime) throw new RuntimeOfflineError("No connected runtime");
  return runtime;
}

/**
 * {@link resolveTaskRuntime} for a caller that sends to the runtime inside the
 * same call. Selection runs over live runtimes only, so an asleep runtime in a
 * higher preference tier never shadows a connected one. When no live runtime
 * exists but an asleep one would be placed, the refusal names its status.
 */
export async function resolveLiveTaskRuntime(
  db: AppDbOrTx,
  task: TaskPlacement,
  opts?: { now?: Date; explicitRuntimeId?: string; agentId?: number },
): Promise<typeof runtimes.$inferSelect> {
  const live = await resolveTaskRuntimeCandidates(db, task, { ...opts, presence: "live" });
  const runtime = live[0];
  if (runtime) return runtime;
  const [asleep] = await resolveTaskRuntimeCandidates(db, task, opts);
  throw new RuntimeOfflineError(
    asleep ? asleepRuntimeMessage(asleep.status) : "No connected runtime",
  );
}

interface PlacementActorAdmission {
  accountId: string;
  userId: string;
  assertEligible: (eligible: boolean) => void;
}

interface RuntimeCandidateOptions {
  now?: Date;
  explicitRuntimeId?: string;
  /** In unpinned placement, prefer affinity with this agent's existing workspace. */
  agentId?: number;
  presence?: RuntimePlacementPresence;
}

function selectRuntimePlacement(db: AppDbOrTx, actorAdmission?: PlacementActorAdmission) {
  return db
    .select({
      runtime: getColumns(runtimes),
      ...(actorAdmission && {
        actorEligible: runtimeActorEligibleSql(
          "runtimes",
          sql`${actorAdmission.accountId}`,
          sql`${actorAdmission.userId}`,
        ),
      }),
    })
    .from(runtimes);
}

/**
 * Resolve every runtime which may own an activation, in the exact preference
 * order used by {@link resolveTaskRuntime}. Most callers only need the first
 * row. Durable recovery callers need the whole ordered set because capacity is
 * serialized under each runtime row: a preferred host can be eligible yet full
 * while a later eligible host still has an unreserved slot.
 */
export async function resolveTaskRuntimeCandidates(
  db: AppDbOrTx,
  task: TaskPlacement,
  opts?: RuntimeCandidateOptions,
): Promise<(typeof runtimes.$inferSelect)[]> {
  const placement = await readTaskRuntimeCandidates(db, task, opts);
  if ("refusal" in placement) throw placement.refusal;
  return placement.candidates;
}

/** Unavailable placement is a domain result; a failed SQL statement still throws. */
export async function readTaskRuntimeCandidates(
  db: AppDbOrTx,
  task: TaskPlacement,
  opts?: RuntimeCandidateOptions,
): Promise<{ candidates: (typeof runtimes.$inferSelect)[] } | { refusal: McpToolError }> {
  const presence = opts?.presence ?? "placeable";
  const isPresent = (runtimeId: string) =>
    presence === "placeable"
      ? isRuntimePlaceableDb(db, runtimeId, { now: opts?.now })
      : isRuntimeConnectedDb(db, runtimeId, { now: opts?.now });
  // 1. Pinned path
  if (task.runtimeId) {
    if (opts?.explicitRuntimeId && opts.explicitRuntimeId !== task.runtimeId) {
      return {
        refusal: new McpToolError(
          "Task is pinned to a different runtime — cannot spawn on the requested one",
        ),
      };
    }
    const [row] = await selectRuntimePlacement(db, task.actorAdmission)
      .where(eq(runtimes.id, task.runtimeId))
      .limit(1);
    if (!row) {
      // FK ON DELETE SET NULL clears runtimeId when a runtime row is deleted,
      // so this is a defensive guard against a torn read.
      return { refusal: new McpToolError("Pinned runtime no longer exists") };
    }
    const rt = row.runtime;
    if (!(await isRuntimeEligibleForTask(db, rt.id, task))) {
      return {
        refusal: new McpToolError(
          "Pinned runtime cannot start this task; use the task creator's dedicated runtime or a shared runtime",
        ),
      };
    }
    task.actorAdmission?.assertEligible(row.actorEligible === true);
    if (!(await isPresent(rt.id))) {
      return {
        refusal: new RuntimeOfflineError(
          isRuntimeAsleep(rt.status)
            ? `Task is pinned to runtime "${rt.name}" which is ${rt.status}`
            : `Task is pinned to runtime "${rt.name}" which is currently disconnected`,
        ),
      };
    }
    return { candidates: [rt] };
  }

  // 2. Unpinned + explicit
  if (opts?.explicitRuntimeId) {
    const [row] = await selectRuntimePlacement(db, task.actorAdmission)
      .where(eq(runtimes.id, opts.explicitRuntimeId))
      .limit(1);
    if (!row) return { refusal: new McpToolError("Runtime not found") };
    const rt = row.runtime;
    if (!(await isRuntimeEligibleForTask(db, rt.id, task))) {
      return {
        refusal: new McpToolError(
          "Selected runtime cannot start this task; use the task creator's dedicated runtime or a shared runtime",
        ),
      };
    }
    task.actorAdmission?.assertEligible(row.actorEligible === true);
    if (!(await isPresent(rt.id))) {
      return {
        refusal: new RuntimeOfflineError(
          isRuntimeAsleep(rt.status)
            ? asleepRuntimeMessage(rt.status)
            : "Selected runtime is not connected",
        ),
      };
    }
    return { candidates: [rt] };
  }

  // 3. Fallback — agent-host affinity, then the first connected runtime
  //    reachable by the task's account. Shares `selectUnpinnedRuntime` with
  //    `respawnAgent` and manager first-chat admission
  //    so every unpinned path runs the exact same scoped query.
  const projectRows =
    task.accountId === undefined
      ? await db
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .limit(1)
      : [{ accountId: task.accountId }];
  const accountId = projectRows[0]?.accountId;
  if (!accountId) {
    // task.projectId is a NOT NULL FK — defensive torn-read guard only.
    return { refusal: new McpToolError("Task's project no longer exists") };
  }

  const candidates = await selectUnpinnedRuntimeCandidates(db, {
    accountId,
    preferredUserId: task.createdBy,
    agentId: opts?.agentId,
    taskId: task.id,
    taskCreatedBy: task.createdBy,
    now: opts?.now,
    presence,
    actorAdmission: task.actorAdmission,
  });
  return { candidates };
}

/** Account reachability is weaker than task or actor eligibility. */
export function runtimeReachableByAccountSql(accountId: string | Column) {
  return eq(runtimes.accountId, accountId);
}

type RuntimeOwner = Pick<typeof runtimes.$inferSelect, "assigneeUserId">;

export async function isRuntimeReachableByProject(
  db: AppDbOrTx,
  runtimeId: string,
  projectId: string,
): Promise<boolean> {
  return (await reachableRuntimeOwner(db, runtimeId, projectId)) !== null;
}

/** The runtime's owner when the project's account reaches it. */
async function reachableRuntimeOwner(
  db: AppDbOrTx,
  runtimeId: string,
  projectId: string,
  accountId?: string,
): Promise<RuntimeOwner | null> {
  const [project] =
    accountId === undefined
      ? await db
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1)
      : [{ accountId }];
  if (project === undefined) return null;
  const [runtime] = await db
    .select({ assigneeUserId: runtimes.assigneeUserId })
    .from(runtimes)
    .where(and(eq(runtimes.id, runtimeId), runtimeReachableByAccountSql(project.accountId)))
    .limit(1);
  return runtime ?? null;
}

/**
 * Transactional reachability fence for lifecycle transitions that arm runtime
 * work. The runtime share lock serializes deletion with the transition, so
 * offboarding either wins first and rejects the transition or waits until the
 * already-authorized transition commits. Effect dispatch performs the same
 * check again before runtime I/O.
 */
export async function lockRuntimeReachabilityForProject(
  tx: AppDbOrTx,
  runtimeId: string,
  projectId: string,
  known: RuntimeEligibilityFacts = {},
  options: Readonly<{ nonWaiting?: true }> = {},
): Promise<boolean> {
  return (await lockReachableRuntimeOwner(tx, runtimeId, projectId, known, options)) !== null;
}

/** The share-locked runtime's owner when the project's account reaches it. */
async function lockReachableRuntimeOwner(
  tx: AppDbOrTx,
  runtimeId: string,
  projectId: string,
  known: RuntimeEligibilityFacts = {},
  options: Readonly<{ nonWaiting?: true }> = {},
): Promise<RuntimeOwner | null> {
  const [project] =
    known.accountId === undefined
      ? await tx
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1)
      : [{ accountId: known.accountId }];
  if (project === undefined) return null;
  if (known.lockedRuntime?.id === runtimeId) {
    return known.lockedRuntime.accountId === project.accountId ? known.lockedRuntime : null;
  }
  const predicate = eq(runtimes.id, runtimeId);
  const query = tx
    .select({
      accountId: runtimes.accountId,
      assigneeUserId: runtimes.assigneeUserId,
    })
    .from(runtimes)
    .where(predicate)
    .limit(1);
  const [runtime] = options.nonWaiting
    ? await acquireRowLocks(tx, {
        site: "repository runtime reachability",
        ids: [runtimeId],
        lock: () => query.for("share", { skipLocked: true }),
        idOf: () => runtimeId,
        existing: async (_, db) =>
          (await db.select({ id: runtimes.id }).from(runtimes).where(predicate)).map(
            (row) => row.id,
          ),
      })
    : await query.for("share");
  return runtime?.accountId === project.accountId ? runtime : null;
}

/** A Shared runtime can run any account task; a Dedicated runtime only its assignee's. */
export function runtimeMatchesTaskOwner(
  runtime: RuntimeOwner,
  createdBy: string | null | undefined,
): boolean {
  return runtime.assigneeUserId === null || runtime.assigneeUserId === createdBy;
}

/**
 * A task's immutable placement owner, when the caller already read it;
 * `accountId` is its project's account.
 */
export type TaskOwnership = { id: string; accountId?: string } & Pick<
  typeof tasks.$inferSelect,
  "projectId" | "createdBy"
>;

interface RuntimeEligibilityFacts {
  accountId?: string;
  /** The runtime row this transaction holds at least a share lock on. */
  lockedRuntime?: Pick<typeof runtimes.$inferSelect, "id" | "accountId" | "assigneeUserId">;
}

async function runtimeMatchesPersistedTask(
  db: AppDbOrTx,
  runtimeId: string,
  taskId: string | TaskOwnership,
  locked: boolean,
  lockedRuntime?: RuntimeEligibilityFacts["lockedRuntime"],
): Promise<boolean> {
  const [task]: Pick<TaskOwnership, "projectId" | "createdBy" | "accountId">[] =
    typeof taskId === "string"
      ? await db
          .select({ projectId: tasks.projectId, createdBy: tasks.createdBy })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .limit(1)
      : [taskId];
  if (!task) return false;
  const accountId = task.accountId;
  const owner = locked
    ? await lockReachableRuntimeOwner(db, runtimeId, task.projectId, {
        ...(accountId === undefined ? {} : { accountId }),
        ...(lockedRuntime === undefined ? {} : { lockedRuntime }),
      })
    : await reachableRuntimeOwner(db, runtimeId, task.projectId, accountId);
  return owner !== null && runtimeMatchesTaskOwner(owner, task.createdBy);
}

/**
 * Advisory eligibility for a joined task, project and runtime; never a lock proof.
 * `aliases` names the three relations when a raw query aliases them.
 */
export function runtimeTaskEligibilitySql(aliases?: {
  runtime: string;
  project: string;
  task: string;
}): SQL<boolean> {
  const p = sql.identifier(aliases?.project ?? "projects");
  const t = sql.identifier(aliases?.task ?? "tasks");
  return sql<boolean>`coalesce((
    ${runtimeTaskEligibleSql(aliases?.runtime ?? "runtimes", sql`${p}.account_id`, sql`${t}.created_by`)}
  ), false)`;
}

export function isRuntimeEligibleForTask(
  db: AppDbOrTx,
  runtimeId: string,
  task: string | TaskOwnership,
): Promise<boolean> {
  if (typeof task !== "string") return runtimeMatchesPersistedTask(db, runtimeId, task, false);
  // Advisory placement only. Dispatch re-enters the locked eligibility path;
  // no row from this joined read is retained as authority.
  return db
    .select({ id: runtimes.id })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(runtimes, eq(runtimes.id, runtimeId))
    .where(and(eq(tasks.id, task), runtimeTaskEligibilitySql()))
    .limit(1)
    .then((rows) => rows.length > 0);
}

/**
 * Retains the runtime share lock through placement commit or
 * dispatch. A `lockedRuntime` row this transaction already locks stands in for
 * the runtime share lock.
 */
export function lockRuntimeEligibilityForTask(
  db: AppDbOrTx,
  runtimeId: string,
  task: string | TaskOwnership,
  lockedRuntime?: RuntimeEligibilityFacts["lockedRuntime"],
): Promise<boolean> {
  return runtimeMatchesPersistedTask(db, runtimeId, task, true, lockedRuntime);
}

/**
 * The unpinned runtime pick used before a task acquires its durable pin.
 *
 * The task creator's Dedicated runtimes come first, then Shared runtimes.
 * Affinity can only rank ownership-compatible candidates.
 *
 * Affinity is keyed on `agentId` first because the scratch dir is: a task's
 * other agents may sit on a different host than this one. `orderBy(agents.id)`
 * makes the sibling fallback deterministic rather than row-order luck — the same
 * property `selectAccountScopedConnectedRuntime` gets from `orderBy(runtimes.id)`.
 *
 * **Affinity never widens the tenant scope.** Candidates are intersected with
 * the account-reachable set before being returned, so a stale `agents.runtimeId`
 * can never restore access to a deleted or foreign runtime. That
 * is the same cross-tenant boundary `selectAccountScopedConnectedRuntime` and
 * `assertRuntimeEligible` enforce; affinity only reorders what is already
 * allowed.
 *
 * Each tier lists connected runtimes before idle ones; `presence: "live"`
 * drops idle runtimes entirely.
 *
 * Used by every unpinned path, repo-backed or not: a repo-backed task that
 * genuinely reaches it (first spawn, or a pin cleared by a deleted runtime)
 * benefits from the same affinity — that is where its worktree already is — and
 * on a true first spawn no agent has a runtime yet, so it degrades to exactly
 * the previous behaviour.
 */
export async function selectUnpinnedRuntime(
  db: AppDb,
  opts: {
    accountId: string;
    preferredUserId?: string;
    agentId?: number;
    taskId?: string;
    now?: Date;
    presence?: RuntimePlacementPresence;
  },
): Promise<typeof runtimes.$inferSelect | null> {
  return (await selectUnpinnedRuntimeCandidates(db, opts))[0] ?? null;
}

/**
 * The full deterministic unpinned candidate order: task creator, account,
 * target-agent and sibling affinity among ownership-compatible runtimes.
 * Dedupe preserves the first occurrence.
 */
export async function selectUnpinnedRuntimeCandidates(
  db: AppDbOrTx,
  opts: {
    accountId: string;
    preferredUserId?: string;
    agentId?: number;
    taskId?: string;
    /** Advisory sort input; candidate eligibility is still selected from persisted owners. */
    taskCreatedBy?: string;
    now?: Date;
    presence?: RuntimePlacementPresence;
    actorAdmission?: PlacementActorAdmission;
  },
): Promise<(typeof runtimes.$inferSelect)[]> {
  const presence = opts.presence ?? "placeable";
  const presenceSql =
    presence === "placeable" ? runtimePlaceableSql(opts.now) : runtimeConnectedSql(opts.now);
  const [task] =
    opts.taskCreatedBy !== undefined
      ? [{ createdBy: opts.taskCreatedBy }]
      : opts.taskId
        ? await db
            .select({ createdBy: tasks.createdBy })
            .from(tasks)
            .where(eq(tasks.id, opts.taskId))
            .limit(1)
        : [];
  const createdBy = opts.taskId ? task?.createdBy : opts.preferredUserId;
  const placement = selectRuntimePlacement(db, opts.actorAdmission);
  const placementsById = opts.taskId
    ? await placement
        .where(
          and(
            sql`${runtimes.id} IN (${taskRuntimeCandidateIdsSql({
              taskId: opts.taskId,
              presence: "placeable",
              now: opts.now,
            })})`,
            presenceSql,
          ),
        )
        .orderBy(runtimes.id)
    : (
        await placement
          .where(and(presenceSql, eq(runtimes.accountId, opts.accountId)))
          .orderBy(sharedFirstOrderSql("runtimes"), runtimes.id)
      ).filter(({ runtime }) => runtimeMatchesTaskOwner(runtime, createdBy));
  if (placementsById.length === 0) return [];
  // Affinity can only reorder candidates, never admit an unreachable owner.
  const only = placementsById[0];
  if (only && placementsById.length === 1) {
    opts.actorAdmission?.assertEligible(only.actorEligible === true);
    return [only.runtime];
  }
  const reachableById = placementsById.map(({ runtime }) => runtime);
  // Stable partition: every tier walk below inherits connected-before-asleep.
  const reachable = [
    ...reachableById.filter((rt) => !isRuntimeAsleep(rt.status)),
    ...reachableById.filter((rt) => isRuntimeAsleep(rt.status)),
  ];

  const ownAffinityIds: string[] = [];
  if (opts.agentId != null) {
    const own = await db
      .select({ runtimeId: agents.runtimeId })
      .from(agents)
      .where(eq(agents.id, opts.agentId))
      .limit(1);
    const ownRuntime = own[0]?.runtimeId;
    if (ownRuntime) ownAffinityIds.push(ownRuntime);
  }

  const siblingAffinityIds: string[] = [];
  if (opts.taskId != null) {
    const siblings = await db
      .select({ runtimeId: agents.runtimeId })
      .from(agents)
      .where(eq(agents.taskId, opts.taskId))
      .orderBy(agents.id);
    for (const s of siblings) {
      if (s.runtimeId && !siblingAffinityIds.includes(s.runtimeId)) {
        siblingAffinityIds.push(s.runtimeId);
      }
    }
  }

  const ordered: (typeof runtimes.$inferSelect)[] = [];
  const included = new Set<string>();
  const append = (rt: typeof runtimes.$inferSelect): void => {
    if (included.has(rt.id)) return;
    ordered.push(rt);
    included.add(rt.id);
  };
  if (createdBy != null) {
    for (const rt of reachable) {
      if (rt.assigneeUserId === createdBy) append(rt);
    }
  }
  for (const rt of reachable) {
    if (rt.assigneeUserId === null) append(rt);
  }
  // `reachable` is already filtered to present + account-scoped, so a
  // candidate that is not in it is either offline or out of tenant — both
  // mean "fall through", never "return it anyway".
  for (const tier of [ownAffinityIds, siblingAffinityIds]) {
    const present = tier.flatMap((id) => reachable.filter((r) => r.id === id));
    for (const rt of present) if (!isRuntimeAsleep(rt.status)) append(rt);
    for (const rt of present) append(rt);
  }

  for (const rt of reachable) append(rt);
  if (opts.actorAdmission)
    opts.actorAdmission.assertEligible(
      placementsById.find(({ runtime }) => runtime.id === ordered[0]?.id)?.actorEligible === true,
    );
  return ordered;
}

/** Pick the first connected runtime for account work, preferring Shared. */
export async function selectAccountScopedConnectedRuntime(
  db: AppDb,
  accountId: string,
): Promise<typeof runtimes.$inferSelect | null> {
  return (await accountScopedConnectedRuntimes(db, accountId))[0] ?? null;
}

/** Connected runtimes for account work; Shared first, then Dedicated, then id. */
export async function accountScopedConnectedRuntimes(
  db: AppDbOrTx,
  accountId: string,
  isConnected?: (runtimeId: string) => boolean | Promise<boolean>,
  options: { now?: Date } = {},
): Promise<(typeof runtimes.$inferSelect)[]> {
  const rows = await accountScopedRuntimes(
    db,
    accountId,
    isConnected ? eq(runtimes.status, "connected") : runtimeConnectedSql(options.now),
  );
  if (!isConnected) return rows;
  const connected: (typeof runtimes.$inferSelect)[] = [];
  for (const row of rows) {
    if (await isConnected(row.id)) connected.push(row);
  }
  return connected;
}

/** Account-owned runtimes matching the requested presence. */
function accountScopedRuntimes(db: AppDbOrTx, accountId: string, presenceSql: SQL | undefined) {
  return db
    .select()
    .from(runtimes)
    .where(and(presenceSql, eq(runtimes.accountId, accountId)))
    .orderBy(sharedFirstOrderSql("runtimes"), runtimes.id);
}

/**
 * Pin a task to a runtime. Idempotent: a no-op if the task is already pinned
 * to the same runtime; throws if pinned to a different one (defense in depth —
 * callers shouldn't try to overwrite a pin).
 */
export async function pinTaskRuntime(
  db: AppDb,
  taskId: string,
  runtimeId: string,
  authority?: SessionAuthority,
): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const update = (tx: Tx) =>
    boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
      const [task] = await ownerTx
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);
      if (!task) throw new McpToolError("Task not found");
      if (task.runtimeId !== null && task.runtimeId !== runtimeId) {
        throw new McpToolError(`Task is already pinned to a different runtime`);
      }
      if (task.runtimeId === runtimeId) return { value: undefined, sources: [] };
      await ownerTx.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
      await requestDispatch(ownerTx, [task.runtimeId, runtimeId]);
      return { value: undefined, sources: ["tasks"] };
    });
  let commit: TaskEntityMutationCommit<void> | undefined;
  if (authority) commit = (await authority.runFenced(db, (tx) => update(tx as Tx))) ?? undefined;
  else commit = await db.transaction(update);
  if (commit !== undefined) await boundary.settle(Promise.resolve(commit), [taskId]);
}

/**
 * Select across ready replicas. The socket owner rechecks readiness at send.
 * A fallback leaves the task's worktree pin unchanged.
 */
export async function selectRuntimeForProviderOp(
  db: AppDbOrTx,
  opts: {
    accountId: string;
    taskId?: string;
    requiredCapability?: string;
    requiredCapabilities?: readonly string[];
    maintenanceRun?: string;
  },
): Promise<typeof runtimes.$inferSelect> {
  const ready = readyRuntimeSessions(opts.maintenanceRun);
  const connected = await accountScopedRuntimes(db, opts.accountId, runtimeConnectedSql());
  const candidates = connected.filter(
    (runtime) =>
      (!opts.requiredCapability || runtimeHasCapability(runtime.id, opts.requiredCapability)) &&
      (opts.requiredCapabilities?.every((capability) =>
        runtimeHasCapability(runtime.id, capability),
      ) ??
        true) &&
      ready.some(
        (session) =>
          session.runtimeId === runtime.id &&
          session.connectionId === runtime.activeConnectionId &&
          session.activeConnectionSeq === runtime.activeConnectionSeq,
      ),
  );
  const [task] = opts.taskId
    ? await db
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(and(eq(tasks.id, opts.taskId), eq(projects.accountId, opts.accountId)))
        .limit(1)
    : [];
  const pin = candidates.find((runtime) => runtime.id === task?.runtimeId);
  const ordered = pin
    ? [pin, ...candidates.filter((runtime) => runtime.id !== pin.id)]
    : candidates;
  const runtime = ordered[0];
  if (runtime) return runtime;
  throw new RuntimeRequiredError();
}
