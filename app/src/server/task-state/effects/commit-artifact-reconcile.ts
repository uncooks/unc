import { remoteAnchorSchema } from "@/server/git/remote-credential-contract";
import { forgeFailureNotice } from "@/server/engine/chat-failure-stages/forge";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  createSendWitness,
  isLockContention,
  withUnsentDispatchContention,
  type SendWitness,
} from "./lock-contention";
import { sanitizeEffectDiagnostic } from "./sanitize";
import {
  assertEffectExternalOperation,
  externalEffectAdmissionSql,
  ExternalEffectLeaseLostError,
  captureEffectExternalOperation,
  withExternalEffect,
  runEffectExternalOperation,
  prepareEffectExternalOperation,
  effectExternalFailure,
} from "@/server/task-state/effects/external";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import {
  clearExternalFailureCause,
  ExternalAdmissionSupersededError,
  withExternalCause,
} from "@/server/external-failure";
import { observeRemoteAutomationAnchor, type RemoteAnchor } from "@/server/git/remote-connection";
import {
  pinnedRepositoryMatchesSnapshot,
  readTaskExecutionRepository,
  TaskRepositoryUnavailable,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
import { ProjectRepositoryMismatchError } from "@/server/git/errors";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { reportPublicFailure } from "@/server/public-error";
/**
 * Project a coordinator's commit artifacts onto the commits its branch
 * actually carries.
 *
 * A rebase rewrites every commit on the branch. `WorktreeMonitor::poll` drops
 * the replays by patch-id, so nothing new is recorded and every existing row
 * keeps a sha the branch no longer has. The sidebar links to commits that 404
 * and a submission made while the runtime is unreachable freezes a head the
 * branch does not carry.
 *
 * The repair is one rule. Both sides reduce to a sequence of align keys — the
 * commit's patch-id, or `msg:<summary>` for a merge or an empty commit, which
 * produce no patch — and a longest common subsequence pairs them up. A pair
 * re-points the row's sha. An unpaired row is marked withdrawn. An unpaired
 * commit becomes a new row.
 *
 * A rebase preserves patch-id exactly, so a replay pairs with its original
 * outright. LCS rather than a lookup table because one branch can legitimately
 * carry the same patch twice, and rather than positional pairing because a
 * rebase can legitimately change the count: replaying A and B onto a base that
 * already carries A drops A, and positional pairing would call B's replay a
 * new commit and B itself withdrawn.
 *
 * Every agent's branch is reconciled on its own, and branches share commits: a
 * worker cut from the coordinator carries the coordinator's, a coordinator
 * that integrates carries the worker's. A task keeps ONE live row per sha, so
 * no write here re-points, revives or inserts onto a sha another live row
 * holds. When a branch's rows give up a sha nobody else holds live, every
 * other branch walks again and the one still carrying it records it.
 */
import {
  and,
  isNotNull,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { parseCommitRefData } from "@/lib/commit-artifact";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  events,
  projects,
  tasks,
  taskEffects,
  taskStates,
} from "@/server/db/schema";
import {
  RepoRuntimeTargetError,
  resolveRepoRuntimeTarget,
  sendRepoRuntimeCommand,
} from "@/server/engine/repo-runtime";
import { allocateProjectArtifactSerial, reserveArtifactInsert } from "@/server/engine/artifacts";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { executionRepoIsReadOnly } from "@/server/engine/agent-execution-repo";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { listBranchCommitsCommand } from "@/server/runtime/commands";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
import {
  listBranchCommitsResultSchema,
  MAX_BRANCH_COMMITS,
  type ListBranchCommitsResult,
} from "@/server/runtime/protocol";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type { TaskEntitySingleMutation } from "@/server/task-state/entity-mutation";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { armOriginKeyEffects, preallocateEffectIntents, stableTaskEffectOriginKey } from "./arm";
import type { TaskEffectRow } from "./claim";
import { EFFECT_INTENT_SPECS } from "./intents";
import {
  completeEffect,
  deferEffectWithoutAttempt,
  failEffect,
  lockActiveEffectLeaseForCommit,
  lockEffectLeaseForSend,
  type EffectLeaseRef,
} from "./lease";
import type { EffectHandlerResult } from "./routing";

type ReconcilePayload = ReturnType<
  (typeof EFFECT_INTENT_SPECS)["commit_artifact_reconcile"]["payloadSchema"]["parse"]
>;

/** Ack budget. This runs on a queue worker, so it can afford the default. */
const LIST_BRANCH_COMMITS_TIMEOUT_MS = 30_000;

/** The reconcile is armed against this, so the row it produces names it too. */
export function commitArtifactReconcileTarget(branch: string, observedHead: string): string {
  return `${branch}@${observedHead.toLowerCase()}`;
}

/** The saved branch can change through amendGoalBase after the reconcile was armed. */
async function currentReconcileBaseBranch(db: AppDbOrTx, taskId: string): Promise<string | null> {
  const [row] = await db
    .select({ baseBranch: tasks.baseBranch })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), isNotNull(tasks.remoteId)))
    .limit(1);
  return row?.baseBranch ?? null;
}

const reconcileAgentFields = {
  id: agents.id,
  taskId: agents.taskId,
  runtimeId: agents.runtimeId,
  branchName: agents.branchName,
  executionGeneration: agents.executionGeneration,
  executionRepo: agents.executionRepo,
};
type ReconcileAgent = Pick<typeof agents.$inferSelect, keyof typeof reconcileAgentFields>;
type ReconcileTask = typeof tasks.$inferSelect;

async function readReconcileAgent(
  db: AppDbOrTx,
  taskId: string,
  agentId: number,
  lock?: "share" | "nonwaiting",
) {
  const predicate = and(eq(agents.taskId, taskId), eq(agents.id, agentId));
  const select = (tx: AppDbOrTx) =>
    tx.select(reconcileAgentFields).from(agents).where(predicate).limit(1);
  if (lock === "nonwaiting") {
    const [agent] = await acquireRowLocks(db, {
      site: "commit reconcile agent",
      ids: [String(agentId)],
      lock: (tx) => select(tx).for("share", { skipLocked: true }),
      idOf: (row) => String(row.id),
      existing: async (_, tx) => (await select(tx)).map((row) => String(row.id)),
    });
    return agent;
  }
  const query = select(db);
  const [agent] = await (lock === "share" ? query.for("share") : query);
  return agent;
}

async function readReconcileSelection(db: AppDbOrTx, task: ReconcileTask) {
  try {
    const selected = await readTaskExecutionRepository(db, task);
    return selected.kind === "pinned" ? selected : null;
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only application-level selection refusals are converted to unavailable; SQL errors escape.
  } catch (error) {
    if (error instanceof TaskRepositoryUnavailable) return null;
    throw error;
  }
}

function sameCommitAuthority(a: RemoteAnchor | null, b: RemoteAnchor | null) {
  return isDeepStrictEqual(a, b && { ...b, defaultBranch: a?.defaultBranch });
}

function credentialKeyForAnchor(anchor: RemoteAnchor | null) {
  if (!anchor) return "none";
  if (anchor.kind === "pat") return anchor.slot ? `pat:${anchor.slot.secretId}` : "none";
  return `${anchor.kind === "github_app" ? "app" : "gitlab_bot"}:${anchor.integrationId}`;
}

function matchesPinnedReconcileAgent(
  selected: PinnedExecutionRepository,
  agent: ReconcileAgent | undefined,
  branch: string,
) {
  return (
    !!agent?.executionRepo &&
    agent.branchName === branch &&
    pinnedRepositoryMatchesSnapshot(selected, agent.executionRepo)
  );
}

/** Retry notices belong to the still-authorized pinned branch walk. */
export async function pinnedReconcileFailureBase(
  db: AppDbOrTx,
  task: ReconcileTask,
  payload: ReconcilePayload,
): Promise<string | null> {
  if (!payload.pinned || !payload.repository) return null;
  const selected = await readReconcileSelection(db, task);
  if (selected?.kind !== "pinned") return null;
  const agent = await readReconcileAgent(db, task.id, payload.agentId);
  const repository = executionGitRepository(agent?.executionRepo ?? null);
  if (
    !repository ||
    !sameVerifiedGitRepository(payload.repository, repository) ||
    !matchesPinnedReconcileAgent(selected, agent, payload.branch) ||
    agent?.executionGeneration !== payload.pinned.executionGeneration ||
    credentialKeyForAnchor(await observeRemoteAutomationAnchor(db, selected.ref)) !==
      payload.pinned.credentialKey
  )
    return null;
  return selected.baseBranch;
}

/**
 * The rows a submission may select and the reconcile may re-point: every
 * commit artifact for this agent's branch that the branch still carries.
 *
 * Shared deliberately. The freeze picks the newest row and the submission's
 * freshness check re-reads it; filtering one and not the other would make them
 * disagree the moment the newest row is withdrawn, and every submission would
 * fail its own freshness check forever.
 */
export function liveCommitArtifactFilter(input: {
  taskId: string;
  agentId: number;
  branch: string;
}) {
  return and(
    eq(artifacts.taskId, input.taskId),
    eq(artifacts.agentId, input.agentId),
    eq(artifacts.type, "commit"),
    sql`${artifacts.refData}->>'branch' = ${input.branch}`,
    sql`coalesce((${artifacts.refData}->>'rewriteRetired')::boolean, false) = false`,
  );
}

/**
 * Pair two key sequences by longest common subsequence, returning the index
 * pairs in order.
 *
 * Ties resolve to the LATEST old occurrence. Old keys `P,Q,P` against a new
 * list of `P` alone must re-point the third row and withdraw the first: git
 * drops the occurrences the base already carries, which are the earlier ones,
 * so the survivor is the later.
 */
export function alignKeySequences(
  oldKeys: readonly string[],
  newKeys: readonly string[],
): { oldIndex: number; newIndex: number }[] {
  const n = oldKeys.length;
  const m = newKeys.length;
  // One flat array rather than nested ones: 1000x1000 is the cap and the row
  // stride keeps it a single allocation.
  const dp = new Int32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[at(i, j)] =
        oldKeys[i - 1] === newKeys[j - 1]
          ? (dp[at(i - 1, j - 1)] ?? 0) + 1
          : Math.max(dp[at(i - 1, j)] ?? 0, dp[at(i, j - 1)] ?? 0);
    }
  }
  const pairs: { oldIndex: number; newIndex: number }[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (oldKeys[i - 1] === newKeys[j - 1] && dp[at(i, j)] === (dp[at(i - 1, j - 1)] ?? 0) + 1) {
      pairs.push({ oldIndex: i - 1, newIndex: j - 1 });
      i -= 1;
      j -= 1;
      // Walking back from the end and preferring to drop the OLDER old
      // element on a tie is what makes a repeated key resolve to the latest.
    } else if ((dp[at(i - 1, j)] ?? 0) >= (dp[at(i, j - 1)] ?? 0)) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return pairs.reverse();
}

/**
 * The newest journaled `WorktreeChanged` fact for this agent and branch, or
 * null if there is none. `headSha` is null when that fact named the branch
 * without a head: the runtime saw the ref and it did not resolve, so it was
 * deleted or renamed away.
 *
 * Newest is insertion order, not `payload.stateSequence`. That counter belongs
 * to one `streamEpoch` and restarts from zero when the runtime's stream is
 * replaced, so ordering on it sends a reconnected runtime's facts to the back
 * of the queue until the new epoch counts past the old one's high-water. A row
 * predating the counter sorts first outright, since PostgreSQL puts NULL first
 * under DESC. Rows reach this table in applied order, so that is what to read.
 */
function latestJournaledBranchObservationQuery(
  tx: AppDbOrTx,
  input: { taskId: string; agentId: number; branch: string },
) {
  return tx
    .select({ headSha: sql<string | null>`${events.payload}->>'assignedBranchHead'` })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.agentId, input.agentId),
        eq(events.eventType, "WorktreeChanged"),
        sql`${events.payload}->>'assignedBranch' = ${input.branch}`,
        sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
}

export async function latestJournaledBranchObservation(
  tx: AppDbOrTx,
  input: { taskId: string; agentId: number; branch: string },
): Promise<{ headSha: string | null } | null> {
  const [row] = await latestJournaledBranchObservationQuery(tx, input);
  return row ? { headSha: row.headSha?.toLowerCase() ?? null } : null;
}

/** The `assignedBranchHead` of that fact, or null when it has none or there is none. */
export async function latestJournaledBranchHead(
  tx: AppDbOrTx,
  input: { taskId: string; agentId: number; branch: string },
): Promise<string | null> {
  return (await latestJournaledBranchObservation(tx, input))?.headSha ?? null;
}

/**
 * The same read, named for the one caller that runs BEFORE the current
 * observation's own event row is inserted, which is what makes "newest" mean
 * "previous".
 */
export async function previousAssignedBranchHead(
  tx: Tx,
  input: { taskId: string; agentId: number; branch: string },
): Promise<string | null> {
  return latestJournaledBranchHead(tx, input);
}

/**
 * Insert one reconcile row for `<branch>@<head>` under its own origin key.
 * Every arming path ends here; they differ only in when they decide one is
 * wanted.
 */
async function insertCommitArtifactReconcile(
  tx: Tx,
  input: {
    taskId: string;
    agentId: number;
    branch: string;
    baseBranch: string | null;
    head: string;
    ownerKey: string;
  },
): Promise<boolean> {
  const [origin] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (!origin) throw new Error(`Task ${input.taskId} has no lifecycle projection`);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
  if (!task) return false;
  const agent = await readReconcileAgent(tx, input.taskId, input.agentId);
  const repository = executionGitRepository(agent?.executionRepo ?? null);
  const pinned = await readReconcileSelection(tx, task);
  if (!pinned || !agent || !repository || !matchesPinnedReconcileAgent(pinned, agent, input.branch))
    return false;
  const anchor = await observeRemoteAutomationAnchor(tx, pinned.ref);
  const payload: ReconcilePayload = {
    agentId: input.agentId,
    branch: input.branch,
    baseBranch: pinned.baseBranch,
    observedHead: input.head.toLowerCase(),
    repository,
    pinned: {
      executionGeneration: agent.executionGeneration,
      credentialKey: credentialKeyForAnchor(anchor),
    },
  };
  const intents = preallocateEffectIntents([
    {
      kind: "commit_artifact_reconcile",
      target: commitArtifactReconcileTarget(input.branch, input.head),
      payload,
    },
  ]);
  const armed = await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originKey: stableTaskEffectOriginKey("commit_artifact_reconcile", input.ownerKey),
      originCycle: origin.cycle,
    },
    intents,
  );
  // Transaction start precedes any wait for the task lock. Rank fresh walks
  // by when they were armed under that lock, not when they began waiting.
  const [walk] = armed;
  if (walk && walk.id === intents[0]?.id) {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Stamp the fresh walk under the task lock; no entity fields change.
    await tx
      .update(taskEffects)
      .set({ createdAt: sql`clock_timestamp()` })
      .where(and(eq(taskEffects.id, walk.id), sql`${taskEffects.createdAt} = now()`));
  }
  return armed.length > 0;
}

/** The newest reconcile row for a target, by insertion order. */
async function newestReconcileRow(
  tx: AppDbOrTx,
  input: { taskId: string; target: string },
): Promise<{ state: string; lastError: string | null } | null> {
  const [row] = await tx
    .select({ state: taskEffects.state, lastError: taskEffects.lastError })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "commit_artifact_reconcile"),
        eq(taskEffects.target, input.target),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(1);
  return row ?? null;
}

/**
 * Arm a reconcile for this observation, if one is wanted.
 *
 * Two rules, because each covers what the other cannot:
 *
 * 1. The head moved since the previous observation (or there was none). This
 *    is the ordinary case — a rebase moves the ref.
 * 2. The newest row for this target is absent or terminal without success.
 *    A retired walk older than that row does not block a fresh demand.
 *
 * The target is keyed on the observation rather than on the head alone,
 * because a branch can return to a sha it left. A base change at a standing
 * head re-arms through `armCommitArtifactReconcileForBaseChange` and
 * `rearmPartialCommitArtifactReconciles`.
 */
export async function armCommitArtifactReconcile(
  tx: Tx,
  input: {
    taskId: string;
    agentId: number;
    branch: string;
    baseBranch: string | null;
    observedHead: string;
    previousHead: string | null;
    lifecycleEventId: string;
  },
): Promise<boolean> {
  const target = commitArtifactReconcileTarget(input.branch, input.observedHead);
  if (
    input.previousHead !== null &&
    input.previousHead.toLowerCase() === input.observedHead.toLowerCase()
  ) {
    const newest = await newestReconcileRow(tx, { taskId: input.taskId, target });
    if (newest && ["pending", "leased", "ambiguous", "succeeded"].includes(newest.state))
      return false;
  }
  return insertCommitArtifactReconcile(tx, {
    taskId: input.taskId,
    agentId: input.agentId,
    branch: input.branch,
    baseBranch: input.baseBranch,
    head: input.observedHead,
    ownerKey: `${String(input.agentId)}:${input.lifecycleEventId}`,
  });
}

/**
 * Arm a reconcile for the coordinator's newest journaled head after the
 * task's base changed. Call it in the transaction that writes
 * `tasks.base_branch`, after the write: the reconcile apply holds the same
 * task row, so an in-flight walk either applied before this and its success
 * is visible here, or applies after and fails the base fence.
 *
 * A rebase onto the new base can leave the head where it was, and then no
 * `WorktreeChanged` moves the head to arm one. A `pending`, `leased` or
 * `ambiguous` row is already the walk against the new base: the handler reads
 * the base at run time and the apply fences on it.
 */
export async function armCommitArtifactReconcileForBaseChange(
  tx: Tx,
  input: { taskId: string; baseBranch: string | null },
): Promise<boolean> {
  const coordinator = await getCoordinatorAgentForTask(tx, input.taskId);
  if (!coordinator?.branchName) return false;
  const branch = coordinator.branchName;
  const head = await latestJournaledBranchHead(tx, {
    taskId: input.taskId,
    agentId: coordinator.id,
    branch,
  });
  if (head === null) return false;
  const newest = await newestReconcileRow(tx, {
    taskId: input.taskId,
    target: commitArtifactReconcileTarget(branch, head),
  });
  if (newest && ["pending", "leased", "ambiguous"].includes(newest.state)) return false;
  return insertCommitArtifactReconcile(tx, {
    taskId: input.taskId,
    agentId: coordinator.id,
    branch,
    baseBranch: input.baseBranch,
    head,
    ownerKey: `${String(coordinator.id)}:base:${ulid()}`,
  });
}

/**
 * After a fetch, re-arm every branch of this task whose current-head target
 * may hold a baseless answer. `FetchRepo` does not say which refs resolve, so
 * the re-run is the probe: a restored base walks in full and settles with no
 * note, a base still missing settles partial again.
 *
 * The newest row for `<branch>@<head>` decides:
 * - `succeeded` with a `last_error` note settled on a partial walk;
 * - `leased` or `ambiguous` may have listed the branch before the fetch, and
 *   its baseless reply passes the apply fence, because the base's name did
 *   not change.
 * The row armed here becomes the newest for the target, so a late settle of
 * the older one is not what the Result receipt reads, and a second fetch
 * finds it `pending` and arms nothing.
 *
 * Call under the task owner lock. Returns how many rows it armed.
 */
export async function rearmPartialCommitArtifactReconcilesInTransaction(
  tx: Tx,
  taskId: string,
): Promise<number> {
  const owners = await tx
    .select({ id: agents.id, branch: agents.branchName })
    .from(agents)
    .where(eq(agents.taskId, taskId))
    .orderBy(asc(agents.id));
  let baseBranch: string | null | undefined;
  let armed = 0;
  for (const owner of owners) {
    if (!owner.branch) continue;
    const head = await latestJournaledBranchHead(tx, {
      taskId,
      agentId: owner.id,
      branch: owner.branch,
    });
    if (head === null) continue;
    const newest = await newestReconcileRow(tx, {
      taskId,
      target: commitArtifactReconcileTarget(owner.branch, head),
    });
    const rerun =
      newest !== null &&
      (newest.state === "leased" ||
        newest.state === "ambiguous" ||
        (newest.state === "succeeded" && newest.lastError !== null));
    if (!rerun) continue;
    baseBranch ??= await currentReconcileBaseBranch(tx, taskId);
    const inserted = await insertCommitArtifactReconcile(tx, {
      taskId,
      agentId: owner.id,
      branch: owner.branch,
      baseBranch,
      head,
      ownerKey: `${String(owner.id)}:fetch:${ulid()}`,
    });
    if (inserted) armed += 1;
  }
  return armed;
}

/** Standalone fetch repair; callers already holding the task owner use the transaction helper. */
export async function rearmPartialCommitArtifactReconciles(
  db: AppDb,
  taskId: string,
): Promise<number> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const committed = await db.transaction((tx) =>
    boundary.mutateInTransaction(
      tx,
      taskId,
      async (ownerTx): Promise<TaskEntitySingleMutation<number>> => {
        const armed = await rearmPartialCommitArtifactReconcilesInTransaction(ownerTx, taskId);
        return {
          value: armed,
          sources: armed > 0 ? ["task_effects"] : [],
        };
      },
    ),
  );
  const settlement = await boundary.settleForPublication(Promise.resolve(committed), [taskId]);
  if (settlement.value > 0) {
    await publishCommittedTaskMutation(db, {
      taskId,
      signals: [{ tag: "taskChanged" }],
      settlement,
    });
  }
  return settlement.value;
}

/**
 * The shas among `shas` that a live commit row on the task holds, leaving out
 * the rows in `excludeIds`. Lowercased.
 */
async function liveTaskCommitShas(
  tx: AppDbOrTx,
  input: { taskId: string; shas: readonly string[]; excludeIds: readonly string[] },
): Promise<Set<string>> {
  if (input.shas.length === 0) return new Set();
  const shaExpr = sql<string>`lower(${artifacts.refData}->>'sha')`;
  const found = await tx
    .selectDistinct({ sha: shaExpr })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, input.taskId),
        eq(artifacts.type, "commit"),
        inArray(
          shaExpr,
          input.shas.map((sha) => sha.toLowerCase()),
        ),
        sql`coalesce((${artifacts.refData}->>'rewriteRetired')::boolean, false) = false`,
        input.excludeIds.length > 0 ? notInArray(artifacts.id, [...input.excludeIds]) : undefined,
      ),
    );
  return new Set(found.map((row) => row.sha));
}

/**
 * Arm a reconcile for every other agent's branch at its newest journaled head
 * after `agentId`'s reconcile left a sha with no live row on the task.
 *
 * A branch whose reconcile skipped that sha because this agent's row held it
 * still carries it, and its head may never move again, so the standing-head
 * rule in `armCommitArtifactReconcile` would never walk it. A target whose
 * newest row is `pending`, `leased` or `ambiguous` is still to apply, and its
 * apply re-reads the rows after this transaction commits.
 */
async function armReconcilesForReleasedCommits(
  tx: Tx,
  input: { taskId: string; agentId: number },
): Promise<number> {
  const owners = await tx
    .select({ id: agents.id, branch: agents.branchName })
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), ne(agents.id, input.agentId)))
    .orderBy(asc(agents.id));
  let baseBranch: string | null | undefined;
  let armed = 0;
  for (const owner of owners) {
    if (!owner.branch) continue;
    const head = await latestJournaledBranchHead(tx, {
      taskId: input.taskId,
      agentId: owner.id,
      branch: owner.branch,
    });
    if (head === null) continue;
    // Only the NEWEST row for the target is sure to apply after this release:
    // an older active row is skipped once a newer one settled clean
    // (`newerCompleteReconcile`), and that newer walk may predate the release.
    const newest = await newestReconcileRow(tx, {
      taskId: input.taskId,
      target: commitArtifactReconcileTarget(owner.branch, head),
    });
    if (
      newest !== null &&
      (newest.state === "pending" || newest.state === "leased" || newest.state === "ambiguous")
    ) {
      continue;
    }
    baseBranch ??= await currentReconcileBaseBranch(tx, input.taskId);
    const inserted = await insertCommitArtifactReconcile(tx, {
      taskId: input.taskId,
      agentId: owner.id,
      branch: owner.branch,
      baseBranch,
      head,
      ownerKey: `${String(owner.id)}:released:${ulid()}`,
    });
    if (inserted) armed += 1;
  }
  return armed;
}

/** What the apply transaction decided, and whether it touched a row. */
interface ReconcileOutcome {
  outcome: "settled" | "stale" | "lost_lease";
  changed: boolean;
}

interface RowState {
  id: string;
  sha: string;
  key: string;
  retired: boolean;
  priorShas: string[];
}

/** How many earlier shas a commit row remembers. */
const MAX_PRIOR_SHAS = 20;

/**
 * The row's earlier shas once it moves from `from` to `to`, oldest first.
 * Review reads the newest of them that has a snapshot while `to` has none:
 * the pair shares one align key, so the patch is the same.
 */
export function nextPriorShas(prior: readonly string[], from: string, to: string): string[] {
  const out = prior.filter((sha) => sha !== from && sha !== to);
  if (from && from !== to) out.push(from);
  return out.slice(-MAX_PRIOR_SHAS);
}

function rowAlignKey(
  refData: ReturnType<typeof parseCommitRefData>,
  known: Map<string, string>,
): string {
  // Stored key first. It is written when the row is created, so it survives
  // git pruning the object the row names, which is what happens to every
  // artifact this task exists to repair.
  if (refData?.alignKey) return refData.alignKey;
  const live = refData ? known.get(refData.sha.toLowerCase()) : undefined;
  return live ?? `msg:${refData?.message ?? ""}`;
}

/**
 * Every commit artifact on this agent's branch, oldest first, withdrawn rows
 * included: a reset can put a withdrawn row's commit back and the reconcile
 * has to notice.
 */
async function readBranchCommitArtifacts(
  tx: AppDbOrTx,
  input: { taskId: string; agentId: number; branch: string },
): Promise<{ id: string; refData: typeof artifacts.$inferSelect.refData }[]> {
  return tx
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, input.taskId),
        eq(artifacts.agentId, input.agentId),
        eq(artifacts.type, "commit"),
        sql`${artifacts.refData}->>'branch' = ${input.branch}`,
      ),
    )
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id));
}

/**
 * The `knownShas` a `ListBranchCommits` carries for these rows (oldest first):
 * each sha once, at most `MAX_BRANCH_COMMITS` of them, since the command
 * schema refuses more and a refused command fails every retry the same way.
 *
 * Over the cap, the shas some row has no stored `alignKey` for go first: the
 * runtime's `known` entry is the only key those rows get besides their
 * message. The rest of the budget goes to the oldest shas, and the result
 * keeps creation order, because a baseless walk anchors on the first one that
 * still resolves.
 */
export function reconcileKnownShas(
  rows: readonly { refData: typeof artifacts.$inferSelect.refData }[],
): string[] {
  const seen = new Set<string>();
  const keyless = new Set<string>();
  for (const row of rows) {
    const refData = parseCommitRefData(row.refData);
    if (!refData) continue;
    const sha = refData.sha.toLowerCase();
    seen.add(sha);
    if (!refData.alignKey) keyless.add(sha);
  }
  const order = [...seen];
  if (order.length <= MAX_BRANCH_COMMITS) return order;
  const kept = new Set(order.filter((sha) => keyless.has(sha)).slice(0, MAX_BRANCH_COMMITS));
  for (const sha of order) {
    if (kept.size >= MAX_BRANCH_COMMITS) break;
    kept.add(sha);
  }
  return order.filter((sha) => kept.has(sha));
}

/**
 * Whether a reconcile row for the same target, armed after this one, settled
 * `succeeded` with no partial-walk note. Insertion order, the same order
 * `newestReconcileSucceeded` reads.
 */
export async function newerCompleteReconcile(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.effectKind, "commit_artifact_reconcile"),
        eq(taskEffects.target, effect.target),
        eq(taskEffects.state, "succeeded"),
        isNull(taskEffects.lastError),
        sql`(${taskEffects.createdAt}, ${taskEffects.id}) > (SELECT e.created_at, e.id FROM task_effects e WHERE e.id = ${effect.id})`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * A branch's current head takes priority over timestamps. Only a complete
 * walk for that head can supersede an older target after it stops being active.
 */
async function readBranchWalkOrder(
  tx: AppDbOrTx,
  effectId: string,
  input: { taskId: string; agentId: number; branch: string },
): Promise<{ journalHead: string | null; superseded: boolean }> {
  const current = alias(taskEffects, "current_walk");
  // Take the journal head and candidate walks from one snapshot even when
  // the early check holds only the effect lease.
  const head = tx.$with("branch_head").as(
    tx
      .select({
        sha: sql<string | null>`lower((${latestJournaledBranchObservationQuery(tx, input)}))`.as(
          "sha",
        ),
      })
      .from(sql`(SELECT 1) AS branch_head_seed`),
  );
  const target = sql`${input.branch + "@"}::text || ${head.sha}`;
  const newer = sql`(${taskEffects.createdAt}, ${taskEffects.id}) > (${current.createdAt}, ${current.id})`;
  const ranksHigher = sql`(coalesce(${taskEffects.target} = (${target}), false), ${taskEffects.createdAt}, ${taskEffects.id})
        > (coalesce(${current.target} = (${target}), false), ${current.createdAt}, ${current.id})`;
  const candidate = tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .innerJoin(current, and(eq(current.id, effectId), eq(current.taskId, taskEffects.taskId)))
    .where(
      and(
        eq(taskEffects.effectKind, "commit_artifact_reconcile"),
        sql`${taskEffects.payload}->>'agentId' = ${String(input.agentId)}`,
        sql`${taskEffects.payload}->>'branch' = ${input.branch}`,
        or(
          and(inArray(taskEffects.state, ["pending", "leased"]), ranksHigher),
          and(
            isNotNull(head.sha),
            eq(taskEffects.state, "succeeded"),
            isNull(taskEffects.lastError),
            or(
              and(eq(taskEffects.target, target), ne(current.target, target)),
              and(eq(taskEffects.target, current.target), newer),
            ),
          ),
        ),
      ),
    );
  const [row] = await tx
    .with(head)
    .select({ journalHead: head.sha, superseded: sql<boolean>`EXISTS (${candidate})` })
    .from(head);
  return row ?? { journalHead: null, superseded: false };
}

async function completeSupersededBranchWalk(
  tx: Tx,
  ref: EffectLeaseRef,
): Promise<EffectHandlerResult> {
  const result = await completeEffect(tx, ref, "superseded by a newer branch walk");
  return { outcome: result.outcome === "applied" ? "completed_in_handler" : "lost_lease" };
}

/**
 * A stale pinned owner cannot lend its origin/credential to the next walk.
 * Replace it only with a fresh observation of the same verified store.
 */
async function refreshPinnedCommitReconcile(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ReconcilePayload,
  repository: NonNullable<ReconcilePayload["repository"]>,
): Promise<EffectHandlerResult> {
  const [owner] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (!owner) return { outcome: "failed", error: "commit artifact task is unavailable" };
  const boundary = productionTaskEntityMutationBoundary(db);
  const committed = await db.transaction(async (tx) => {
    await lockProjectRow(tx, owner.projectId, "share");
    return boundary.mutateInTransaction<EffectHandlerResult>(tx, effect.taskId, async (ownerTx) => {
      const current = await readReconcileAgent(ownerTx, effect.taskId, payload.agentId, "share");
      const physical = executionGitRepository(current?.executionRepo ?? null);
      const ref = { id: effect.id, leaseToken: effect.leaseToken ?? "" };
      const lease = await lockActiveEffectLeaseForCommit(ownerTx, ref);
      if (lease.outcome === "lost_lease") return { value: { outcome: "lost_lease" }, sources: [] };
      const { journalHead: head, superseded } = await readBranchWalkOrder(ownerTx, effect.id, {
        taskId: effect.taskId,
        ...payload,
      });
      if (superseded)
        return { value: await completeSupersededBranchWalk(ownerTx, ref), sources: [] };
      const armed =
        head &&
        physical &&
        sameVerifiedGitRepository(repository, physical) &&
        (await insertCommitArtifactReconcile(ownerTx, {
          taskId: effect.taskId,
          agentId: payload.agentId,
          branch: payload.branch,
          baseBranch: null,
          head,
          ownerKey: `${String(payload.agentId)}:stale:${ulid()}`,
        }));
      if (!armed)
        return {
          value: { outcome: "failed", error: "commit artifact repository owner changed" },
          sources: [],
        };
      const result = await completeEffect(
        ownerTx,
        {
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
        },
        "superseded by a fresh branch observation",
      );
      return {
        value: { outcome: result.outcome === "applied" ? "retry_scheduled" : "lost_lease" },
        sources: ["task_effects"],
      };
    });
  });
  return (await boundary.settleForPublication(Promise.resolve(committed), [effect.taskId])).value;
}

class CommitReconcileLeaseLostError extends Error {}
class CommitReconcileChangedError extends Error {}
class CommitReconcileSupersededError extends Error {}

async function handleCommitArtifactReconcileEffectInner(
  db: AppDb,
  effect: TaskEffectRow,
  witness: SendWitness,
): Promise<EffectHandlerResult> {
  const parsedPayload = EFFECT_INTENT_SPECS.commit_artifact_reconcile.payloadSchema.safeParse(
    effect.payload,
  );
  if (!parsedPayload.success) {
    return {
      outcome: "failed",
      error: "commit artifact reconcile payload is malformed",
    };
  }
  const payload = parsedPayload.data;
  const ref = { id: effect.id, leaseToken: effect.leaseToken ?? "" };
  const settleIfSuperseded = () =>
    db.transaction(async (tx): Promise<EffectHandlerResult | null> => {
      const lease = await lockActiveEffectLeaseForCommit(tx, ref);
      if (lease.outcome === "lost_lease") return { outcome: "lost_lease" };
      const { superseded } = await readBranchWalkOrder(tx, effect.id, {
        taskId: effect.taskId,
        ...payload,
      });
      return superseded ? completeSupersededBranchWalk(tx, ref) : null;
    });
  const superseded = await settleIfSuperseded();
  if (superseded) return superseded;
  const agentId = payload.agentId;
  const agent = await readReconcileAgent(db, effect.taskId, agentId);
  const [owner] = await db
    .select({
      task: tasks,
      externalAdmission: externalEffectAdmissionSql(effect, "ListBranchCommits"),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (
    !owner ||
    effect.target !== commitArtifactReconcileTarget(payload.branch, payload.observedHead)
  )
    return { outcome: "failed", error: "commit artifact reconcile owner is unavailable" };
  const pinned = await readReconcileSelection(db, owner.task);
  if (!pinned) {
    return { outcome: "failed", error: "commit artifact reconcile repository is unavailable" };
  }
  const currentRepository = executionGitRepository(agent?.executionRepo ?? null);
  const repository = payload.repository;
  if (
    !agent ||
    !repository ||
    !currentRepository ||
    !sameVerifiedGitRepository(repository, currentRepository) ||
    !matchesPinnedReconcileAgent(pinned, agent, payload.branch)
  )
    return { outcome: "failed", error: "commit artifact repository identity unavailable" };

  const anchor = await observeRemoteAutomationAnchor(db, pinned.ref);
  const baseBranch = pinned.baseBranch;
  const observation = await latestJournaledBranchObservation(db, {
    taskId: effect.taskId,
    agentId,
    branch: payload.branch,
  });
  if (
    !payload.pinned ||
    payload.pinned.executionGeneration !== agent.executionGeneration ||
    payload.pinned.credentialKey !== credentialKeyForAnchor(anchor)
  ) {
    return refreshPinnedCommitReconcile(db, effect, payload, repository);
  }
  const observedHead = observation?.headSha;
  if (!observedHead)
    return { outcome: "failed", error: "commit artifact branch head is unavailable" };

  const defer = async (): Promise<EffectHandlerResult> => {
    const deferred = await db.transaction(async (tx) => {
      const lease = await lockActiveEffectLeaseForCommit(tx, {
        id: effect.id,
        leaseToken: effect.leaseToken ?? "",
      });
      if (lease.outcome === "lost_lease") return "lost_lease" as const;
      const result = await deferEffectWithoutAttempt(tx, {
        effect: lease.effect,
        leaseToken: effect.leaseToken ?? "",
        reason: "no runtime can list this branch's commits yet",
      });
      return result.outcome === "applied" ? ("retry_scheduled" as const) : ("lost_lease" as const);
    });
    return { outcome: deferred };
  };
  await captureEffectExternalOperation("ListBranchCommits", owner.externalAdmission);
  await assertEffectExternalOperation("ListBranchCommits");
  const admission = await prepareEffectExternalOperation("ListBranchCommits");
  const resolution = await resolveRepoRuntimeTarget(db, owner.task, agent);
  if (resolution.outcome !== "available") {
    return defer();
  }
  if (resolution.target.runtimeId !== agent.runtimeId) return defer();
  const existing = await readBranchCommitArtifacts(db, {
    taskId: effect.taskId,
    agentId,
    branch: payload.branch,
  });

  let reply: ListBranchCommitsResult;
  try {
    const listCommits = async () => {
      // The socket owner supplies the proof after this bridge invocation begins.
      witness.sendStarted = true;
      const options = {
        timeoutMs: LIST_BRANCH_COMMITS_TIMEOUT_MS,
        nonWaiting: true as const,
        pinnedRepository: pinned,
        lockOwners: commitReconcileOwnerPolicy.bind({
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
          pinned: {
            taskId: effect.taskId,
            agentId,
            branch: payload.branch,
            head: observedHead,
            generation: agent.executionGeneration,
            runtimeId: resolution.target.runtimeId,
            baseBranch,
            repository,
            anchor,
          },
        }),
      };
      const ack = await sendRepoRuntimeCommand(
        db,
        resolution.target,
        listBranchCommitsCommand({
          agentId: String(agentId),
          ...repository,
          branch: payload.branch,
          baseBranch,
          knownShas: reconcileKnownShas(existing),
        }),
        options,
      );
      return listBranchCommitsResultSchema.parse(ack.result);
    };
    reply = await (admission
      ? withExternalCause(admission, listCommits)
      : runEffectExternalOperation("ListBranchCommits", null, listCommits));
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError) {
      sanitizeEffectDiagnostic(error, { expectedContention: true });
      return { outcome: "contention_waiting", site: error.site };
    }
    if (!witness.sendStarted && error instanceof Error && isLockContention(error)) throw error;
    if (error instanceof CommitReconcileSupersededError)
      return db.transaction(async (tx) => {
        const lease = await lockActiveEffectLeaseForCommit(tx, ref);
        return lease.outcome === "lost_lease"
          ? { outcome: "lost_lease" }
          : completeSupersededBranchWalk(tx, ref);
      });
    if (error instanceof CommitReconcileLeaseLostError) return { outcome: "lost_lease" };
    if (
      error instanceof CommitReconcileChangedError ||
      error instanceof ProjectRepositoryMismatchError ||
      error instanceof TaskRepositoryUnavailable
    )
      return refreshPinnedCommitReconcile(db, effect, payload, repository);
    if (error instanceof RepoRuntimeTargetError) return defer();
    const external = await effectExternalFailure(
      error instanceof Error ? error : new Error("commit reconciliation failed"),
      "ListBranchCommits",
    );
    return {
      outcome: "retryable",
      error:
        error instanceof Error && isLockContention(error)
          ? sanitizeEffectDiagnostic(error, { expectedContention: true })
          : reportPublicFailure(error, "commit-artifact-reconcile"),
      external,
      chatFailure: {
        ...forgeFailureNotice(
          "commit_refresh",
          error instanceof Error ? error : undefined,
          external?.failure.disposition,
          "uncertain",
        ),
        baseBranch,
      },
    };
  }

  const known = new Map(reply.known.map((entry) => [entry.sha.toLowerCase(), entry.key]));
  const listShas = new Set(reply.commits.map((commit) => commit.sha.toLowerCase()));

  const boundary = productionTaskEntityMutationBoundary(db);
  const apply = (tx: Tx) =>
    boundary.mutateInTransaction(
      tx,
      effect.taskId,
      async (ownerTx): Promise<TaskEntitySingleMutation<ReconcileOutcome>> => {
        const journalHead = await latestJournaledBranchHead(ownerTx, {
          taskId: effect.taskId,
          agentId,
          branch: payload.branch,
        });
        const currentBase = await currentReconcileBaseBranch(ownerTx, effect.taskId);
        const currentAgent = await readReconcileAgent(ownerTx, effect.taskId, agentId, "share");
        const applyRepository = executionGitRepository(currentAgent?.executionRepo ?? null);
        const [applyTask] = await ownerTx
          .select()
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .limit(1);
        const applySelection = applyTask && (await readReconcileSelection(ownerTx, applyTask));
        const lease = await lockActiveEffectLeaseForCommit(ownerTx, {
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
        });
        if (lease.outcome === "lost_lease")
          return { value: { outcome: "lost_lease", changed: false }, sources: [] };
        if (
          applyTask?.runtimeId !== owner.task.runtimeId ||
          applySelection?.kind !== "pinned" ||
          applySelection.ref.remoteId !== pinned.ref.remoteId ||
          !sameCommitAuthority(
            await observeRemoteAutomationAnchor(ownerTx, applySelection.ref),
            anchor,
          ) ||
          !sameVerifiedGitRepository(pinned, applySelection) ||
          !isDeepStrictEqual(pinned.taskWitness, applySelection.taskWitness) ||
          !matchesPinnedReconcileAgent(applySelection, currentAgent, payload.branch) ||
          !isDeepStrictEqual(currentAgent, agent)
        )
          throw new CommitReconcileChangedError("commit reconcile owner changed");
        const staleReason =
          !applyRepository || !sameVerifiedGitRepository(repository, applyRepository)
            ? "the repository changed while its commits were being listed"
            : journalHead !== observedHead || journalHead !== reply.resolvedHead.toLowerCase()
              ? "the branch moved while its commits were being listed"
              : currentBase !== baseBranch
                ? "the base changed while its commits were being listed"
                : null;
        if (staleReason !== null) {
          const failed = await failEffect(ownerTx, {
            effect: lease.effect,
            leaseToken: effect.leaseToken ?? "",
            error: staleReason,
            reconciliation: null,
          });
          return {
            value: {
              outcome:
                failed.outcome === "lost_lease" ? ("lost_lease" as const) : ("stale" as const),
              changed: false,
            },
            sources: ["task_effects"] as TaskEntityDependencySource[],
          };
        }

        // A newer row for this target already applied a complete walk. This
        // reply can be older than that walk: a fetch re-arms while this one is
        // leased, and the head and base name fences both pass. Applying it
        // would undo the complete projection (a baseless pairing clears a
        // withdrawal the full walk made) under a success the receipt trusts.
        if (await newerCompleteReconcile(ownerTx, effect)) {
          const completed = await completeEffect(ownerTx, {
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          });
          return {
            value: {
              outcome:
                completed.outcome === "applied" ? ("settled" as const) : ("lost_lease" as const),
              changed: false,
            },
            sources: ["task_effects"] as TaskEntityDependencySource[],
          };
        }

        // Re-read and re-align under the task lock. The snapshot taken before
        // the command went out is stale by the time it comes back, and two
        // reconciles can resolve the SAME head — H to J and back to H arms a
        // second target — so dedupe against a pre-image would let both insert
        // the same sha. There is deliberately no unique index to catch it.
        const rows: RowState[] = (
          await readBranchCommitArtifacts(ownerTx, {
            taskId: effect.taskId,
            agentId,
            branch: payload.branch,
          })
        ).map((row) => {
          const refData = parseCommitRefData(row.refData);
          return {
            id: row.id,
            sha: (refData?.sha ?? "").toLowerCase(),
            key: rowAlignKey(refData, known),
            retired: refData?.rewriteRetired === true,
            priorShas: (refData?.priorShas ?? []).map((prior) => prior.toLowerCase()),
          };
        });
        const pairs = alignKeySequences(
          rows.map((row) => row.key),
          reply.commits.map((commit) => commit.key),
        );
        const matchedRows = new Set(pairs.map((pair) => pair.oldIndex));
        const matchedCommits = new Set(pairs.map((pair) => pair.newIndex));

        // One live commit row per sha per task. A sha another agent's row (or
        // this agent's row on another branch) holds live stays with that row:
        // this branch carrying it too adds no work.
        const heldElsewhere = await liveTaskCommitShas(ownerTx, {
          taskId: effect.taskId,
          shas: [...listShas],
          excludeIds: rows.map((row) => row.id),
        });
        // A baseless walk withdraws nothing, so an unpaired live row keeps its
        // sha and a pair must not re-point onto it.
        const blocked = new Set(heldElsewhere);
        if (reply.baseless) {
          rows.forEach((row, index) => {
            if (!matchedRows.has(index) && !row.retired) blocked.add(row.sha);
          });
        }
        // Every sha that is live once this apply finishes, so no write below
        // makes a second live row for one.
        const occupied = new Set(blocked);

        let changed = false;
        for (const pair of pairs) {
          const row = rows[pair.oldIndex];
          const commit = reply.commits[pair.newIndex];
          if (!row || !commit) continue;
          const sha = commit.sha.toLowerCase();
          if (blocked.has(sha)) {
            // The replay's sha is already recorded by another live row. Withdraw this row
            // at its old sha rather than re-point it into a duplicate. If that
            // other row is withdrawn later, the release re-arm below runs this
            // branch again and the pair re-points then.
            if (!row.retired) {
              await ownerTx
                .update(artifacts)
                .set({
                  refData: sql`jsonb_set(${artifacts.refData}, '{rewriteRetired}', 'true'::jsonb, true)`,
                })
                .where(eq(artifacts.id, row.id));
              changed = true;
            }
            continue;
          }
          occupied.add(sha);
          if (row.sha === sha && !row.retired) continue;
          const priorShas = JSON.stringify(nextPriorShas(row.priorShas, row.sha, sha));
          await ownerTx
            .update(artifacts)
            .set({
              refData: sql`jsonb_set(jsonb_set(${artifacts.refData}, '{sha}', to_jsonb(${sha}::text), true), '{priorShas}', ${priorShas}::jsonb, true) - 'rewriteRetired'`,
            })
            .where(eq(artifacts.id, row.id));
          changed = true;
        }

        // An unpaired row whose sha the branch still lists keeps or regains
        // its place when no other row holds that sha: a reset can put an
        // original commit back under a row the reconcile already withdrew. A
        // live row goes first, then the latest occurrence, so the repeated
        // patch history of one branch revives one row at most.
        const kept = new Set<number>();
        const candidates = rows
          .map((row, index) => ({ row, index }))
          .filter(({ row, index }) => !matchedRows.has(index) && listShas.has(row.sha))
          .sort((a, b) =>
            a.row.retired === b.row.retired ? b.index - a.index : a.row.retired ? 1 : -1,
          );
        for (const { row, index } of candidates) {
          if (occupied.has(row.sha)) continue;
          occupied.add(row.sha);
          kept.add(index);
          if (!row.retired) continue;
          await ownerTx
            .update(artifacts)
            .set({ refData: sql`${artifacts.refData} - 'rewriteRetired'` })
            .where(eq(artifacts.id, row.id));
          changed = true;
        }

        // A baseless walk returns a SUFFIX of the branch, not all of it: the
        // base ref is gone and the walk is bounded by the artifacts or by a
        // window. Withdrawing against a suffix would tombstone rows whose
        // commits are merely older than the walk, and inserting would duplicate
        // them. Re-pointing stays sound, because it only moves a row onto a
        // commit the branch demonstrably carries.
        if (!reply.baseless) {
          const toRetire = rows.filter(
            (row, index) => !matchedRows.has(index) && !kept.has(index) && !row.retired,
          );
          if (toRetire.length > 0) {
            await ownerTx
              .update(artifacts)
              .set({
                refData: sql`jsonb_set(${artifacts.refData}, '{rewriteRetired}', 'true'::jsonb, true)`,
              })
              .where(
                inArray(
                  artifacts.id,
                  toRetire.map((row) => row.id),
                ),
              );
            changed = true;
          }
          const toInsert = reply.commits.filter(
            (commit, index) =>
              !matchedCommits.has(index) &&
              !occupied.has(commit.sha.toLowerCase()) &&
              !rows.some((row) => row.sha === commit.sha.toLowerCase()),
          );
          if (toInsert.length > 0) {
            const [task] = await ownerTx
              .select({ projectId: tasks.projectId })
              .from(tasks)
              .where(eq(tasks.id, effect.taskId))
              .limit(1);
            if (!task) throw new Error(`Task ${effect.taskId} is gone`);
            // Deliberately NOT `insertArtifact`: that invalidates a frozen
            // Result and cancels a running repository validation. A replayed
            // commit adds no work, so neither belongs here.
            const reservation = await reserveArtifactInsert(ownerTx, {
              projectId: task.projectId,
              taskId: effect.taskId,
            });
            for (const commit of toInsert) {
              const allocation = await allocateProjectArtifactSerial(ownerTx, effect.taskId);
              await ownerTx.insert(artifacts).values({
                id: ulid(),
                projectId: allocation.projectId,
                seq: allocation.seq,
                taskId: effect.taskId,
                agentId,
                type: "commit",
                title: commit.message,
                refData: {
                  sha: commit.sha.toLowerCase(),
                  branch: payload.branch,
                  message: commit.message,
                  alignKey: commit.key,
                  reconcileRecorded: true,
                },
              });
              occupied.add(commit.sha.toLowerCase());
              changed = true;
            }
            // Fresh commit rows need a push even when their monitor signal arrives later.
            if (
              currentAgent?.runtimeId === resolution.target.runtimeId &&
              currentAgent.executionGeneration === agent.executionGeneration &&
              !executionRepoIsReadOnly(currentAgent)
            ) {
              await ownerTx.update(tasks).set({ dirty: true }).where(eq(tasks.id, effect.taskId));
            }
            await recordTaskCardUpsert(ownerTx, reservation.card);
          }
        }

        // A sha this branch held live and no row on the task holds live any
        // more was released. Another branch may still carry it and have
        // skipped it while this row held it, so every other branch walks again.
        const liveBefore = [...new Set(rows.filter((row) => !row.retired).map((row) => row.sha))];
        const stillLive =
          liveBefore.length > 0
            ? await liveTaskCommitShas(ownerTx, {
                taskId: effect.taskId,
                shas: liveBefore,
                excludeIds: [],
              })
            : new Set<string>();
        if (liveBefore.some((sha) => !stillLive.has(sha))) {
          await armReconcilesForReleasedCommits(ownerTx, { taskId: effect.taskId, agentId });
        }

        // A baseless reply that leaves a row unpaired is partial. Retrying the
        // same head returns the same answer, so it settles with the re-points
        // it could make and a note in `last_error`. The note keeps the Result
        // receipt from calling these rows proven. The next head move arms a
        // fresh reconcile, and so does the next fetch for this task
        // (`rearmPartialCommitArtifactReconciles`), which may bring the base
        // back.
        const unpaired = reply.baseless
          ? rows.filter((_, index) => !matchedRows.has(index)).length
          : 0;
        const sources: TaskEntityDependencySource[] = changed
          ? ["artifacts", "artifacts.detail", "task_effects"]
          : ["task_effects"];
        const completed = await completeEffect(
          ownerTx,
          { id: effect.id, leaseToken: effect.leaseToken ?? "" },
          unpaired > 0
            ? `settled on a partial walk: the branch's base is gone and ${String(unpaired)} artifact(s) stayed unpaired`
            : undefined,
        );
        return {
          value: {
            outcome:
              completed.outcome === "applied" ? ("settled" as const) : ("lost_lease" as const),
            changed,
          },
          sources,
        };
      },
    );
  const committed = await db
    .transaction(async (tx) => {
      await resolution.target.authority.assertHeld(tx);
      await lockProjectRow(tx, owner.task.projectId, "share");
      return apply(tx);
    })
    .catch((error: Error) => {
      if (error instanceof SessionSupersededError || error instanceof CommitReconcileChangedError)
        return null;
      throw error;
    });
  if (committed === null) return refreshPinnedCommitReconcile(db, effect, payload, repository);
  const settlement = await boundary.settleForPublication(Promise.resolve(committed), [
    effect.taskId,
  ]);
  if (settlement.value.changed) {
    await publishCommittedTaskMutation(db, {
      taskId: effect.taskId,
      signals: [{ tag: "taskChanged" }],
      settlement,
    });
  }
  switch (settlement.value.outcome) {
    case "lost_lease":
      return { outcome: "lost_lease" };
    // The reply described a head or a base that is gone, so the attempt
    // failed and the row stays pending.
    case "stale":
      return { outcome: "retry_scheduled" };
    default:
      if (admission) await clearExternalFailureCause(db, admission);
      return { outcome: "settled" };
  }
}

registerRuntimePolicyError(
  "CommitReconcileLeaseLostError",
  CommitReconcileLeaseLostError.prototype,
);
registerRuntimePolicyError("CommitReconcileChangedError", CommitReconcileChangedError.prototype);
registerRuntimePolicyError(
  "CommitReconcileSupersededError",
  CommitReconcileSupersededError.prototype,
);
const commitReconcileOwnerPolicy = defineDispatchOwnerPolicy(
  "commit-reconcile-owner",
  z.object({
    id: z.string(),
    leaseToken: z.string(),
    pinned: z
      .strictObject({
        taskId: z.string(),
        agentId: z.number().int().positive(),
        branch: z.string(),
        head: z.string(),
        generation: z.number().int().nonnegative(),
        runtimeId: z.string(),
        baseBranch: z.string(),
        repository: verifiedGitRepositorySchema,
        anchor: remoteAnchorSchema.nullable(),
      })
      .optional(),
  }),
  async (tx, ref) => {
    const { pinned } = ref;
    if (pinned) {
      const { journalHead, superseded } = await readBranchWalkOrder(tx, ref.id, pinned);
      if (superseded) throw new CommitReconcileSupersededError("superseded by a newer branch walk");
      const agent = await readReconcileAgent(tx, pinned.taskId, pinned.agentId, "nonwaiting");
      const repository = executionGitRepository(agent?.executionRepo ?? null);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, pinned.taskId)).limit(1);
      const selected = task && (await readReconcileSelection(tx, task));
      if (
        !agent ||
        !repository ||
        selected?.kind !== "pinned" ||
        !matchesPinnedReconcileAgent(selected, agent, pinned.branch) ||
        !sameVerifiedGitRepository(pinned.repository, repository) ||
        agent.executionGeneration !== pinned.generation ||
        agent.runtimeId !== pinned.runtimeId ||
        selected.baseBranch !== pinned.baseBranch ||
        journalHead !== pinned.head ||
        !sameCommitAuthority(await observeRemoteAutomationAnchor(tx, selected.ref), pinned.anchor)
      )
        throw new CommitReconcileChangedError("commit reconcile owner changed before dispatch");
    }
    const lease = await lockEffectLeaseForSend(tx as Tx, ref, {
      ackTimeoutMs: LIST_BRANCH_COMMITS_TIMEOUT_MS,
    });
    if (lease.outcome === "lost_lease")
      throw new CommitReconcileLeaseLostError("commit reconcile lease lost");
  },
);

export function handleCommitArtifactReconcileEffect(db: AppDb, effect: TaskEffectRow) {
  const witness = createSendWitness();
  return withExternalEffect(db, effect, async () => {
    try {
      return await withUnsentDispatchContention(
        "commit reconciliation preparation",
        () => handleCommitArtifactReconcileEffectInner(db, effect, witness),
        undefined,
        witness,
      );
    } catch (error) {
      if (error instanceof UnsentDispatchContentionError) {
        sanitizeEffectDiagnostic(error, { expectedContention: true });
        return { outcome: "contention_waiting" as const, site: error.site };
      }
      if (error instanceof ExternalEffectLeaseLostError) return { outcome: "lost_lease" as const };
      if (error instanceof ExternalAdmissionSupersededError)
        return { outcome: "retryable" as const, error: "commit artifact admission changed" };
      const external = await effectExternalFailure(
        error instanceof Error ? error : new Error("commit reconciliation failed"),
        "ListBranchCommits",
      );
      if (!external) throw error;
      return {
        outcome: "retryable" as const,
        error: external.failure.message,
        external,
        chatFailure: forgeFailureNotice(
          "commit_refresh",
          error instanceof Error ? error : undefined,
          external.failure.disposition,
        ),
      };
    }
  });
}
