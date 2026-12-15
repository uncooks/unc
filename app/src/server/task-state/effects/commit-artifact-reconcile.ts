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
  captureEffectExternalOperation,
  withExternalEffect,
  runEffectExternalOperation,
  effectExternalFailure,
} from "@/server/task-state/effects/external";
import { z } from "zod";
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
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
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

/**
 * The branch a reconcile walks the agent's branch against: the task's own
 * base, else the project default. A null `tasks.base_branch` means "project
 * default", and passing it through raw makes every such task's walk baseless.
 * Null only for a repo-less project.
 */
export function reconcileBaseBranch(input: {
  baseBranch: string | null;
  defaultBranch: string | null;
}): string | null {
  return input.baseBranch ?? input.defaultBranch;
}

/**
 * The task's base as it stands now. Read at run time rather than taken from
 * the payload: `amendGoalBase` can move a goal's base after the reconcile was
 * armed.
 */
async function currentReconcileBaseBranch(db: AppDbOrTx, taskId: string): Promise<string | null> {
  const [row] = await db
    .select({ baseBranch: tasks.baseBranch, defaultBranch: projects.defaultBranch })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  return row ? reconcileBaseBranch(row) : null;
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
export async function latestJournaledBranchObservation(
  tx: AppDbOrTx,
  input: { taskId: string; agentId: number; branch: string },
): Promise<{ headSha: string | null } | null> {
  const [row] = await tx
    .select({ headSha: sql<string | null>`${events.payload}->>'assignedBranchHead'` })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.agentId, input.agentId),
        eq(events.eventType, "WorktreeChanged"),
        sql`${events.payload}->>'assignedBranch' = ${input.branch}`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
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
  const [agent] = await tx
    .select({ executionRepo: agents.executionRepo })
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.id, input.agentId)))
    .limit(1);
  const repository = executionGitRepository(agent?.executionRepo ?? null);
  const payload: ReconcilePayload = {
    agentId: input.agentId,
    branch: input.branch,
    baseBranch: input.baseBranch,
    observedHead: input.head.toLowerCase(),
    ...(repository ? { repository } : {}),
  };
  const armed = await armOriginKeyEffects(
    tx,
    {
      taskId: input.taskId,
      originKey: stableTaskEffectOriginKey("commit_artifact_reconcile", input.ownerKey),
      originCycle: origin.cycle,
    },
    preallocateEffectIntents([
      {
        kind: "commit_artifact_reconcile",
        target: commitArtifactReconcileTarget(input.branch, input.head),
        payload,
      },
    ]),
  );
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
 * 2. No row for this target is `pending`, `leased`, `ambiguous` or
 *    `succeeded`. This backfills a branch that went stale before any of this
 *    shipped and whose head has sat still since, and it re-arms past a `dead`
 *    row, which is deliberately not in that list.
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
    // No agent predicate: a branch belongs to one agent, so the target names
    // it already.
    const [existing] = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, input.taskId),
          eq(taskEffects.effectKind, "commit_artifact_reconcile"),
          eq(taskEffects.target, target),
          inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
        ),
      )
      .limit(1);
    if (existing) return false;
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
  const [active] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "commit_artifact_reconcile"),
        eq(taskEffects.target, commitArtifactReconcileTarget(branch, head)),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(1);
  if (active) return false;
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
 * Returns how many rows it armed.
 */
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
        const owners = await ownerTx
          .select({ id: agents.id, branch: agents.branchName })
          .from(agents)
          .where(eq(agents.taskId, taskId))
          .orderBy(asc(agents.id));
        let baseBranch: string | null | undefined;
        let armed = 0;
        for (const owner of owners) {
          if (!owner.branch) continue;
          const head = await latestJournaledBranchHead(ownerTx, {
            taskId,
            agentId: owner.id,
            branch: owner.branch,
          });
          if (head === null) continue;
          const newest = await newestReconcileRow(ownerTx, {
            taskId,
            target: commitArtifactReconcileTarget(owner.branch, head),
          });
          const rerun =
            newest !== null &&
            (newest.state === "leased" ||
              newest.state === "ambiguous" ||
              (newest.state === "succeeded" && newest.lastError !== null));
          if (!rerun) continue;
          baseBranch ??= await currentReconcileBaseBranch(ownerTx, taskId);
          const inserted = await insertCommitArtifactReconcile(ownerTx, {
            taskId,
            agentId: owner.id,
            branch: owner.branch,
            baseBranch,
            head,
            ownerKey: `${String(owner.id)}:fetch:${ulid()}`,
          });
          if (inserted) armed += 1;
        }
        return {
          value: armed,
          sources: armed > 0 ? (["task_effects"] as TaskEntityDependencySource[]) : [],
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

class CommitReconcileLeaseLostError extends Error {}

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
  const agentId = payload.agentId;
  const [agent] = await db
    .select({
      id: agents.id,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      executionRepo: agents.executionRepo,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  const [owner] = await db
    .select({
      task: tasks,
      repoUrl: projects.repoUrl,
      accountId: projects.accountId,
      provider: projects.gitProvider,
      forgeRepoId: projects.forgeRepoId,
      externalAdmission: externalEffectAdmissionSql(effect, "ListBranchCommits"),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (!owner?.repoUrl) {
    return { outcome: "failed", error: "commit artifact reconcile repository is unavailable" };
  }
  const currentRepository = executionGitRepository(agent?.executionRepo ?? null);
  // Generation zero has no superseded execution to confuse with an old
  // branch notice. With no frozen binding, never infer authority after reset.
  const repository =
    payload.repository ?? (agent?.executionGeneration === 0 ? currentRepository : null);
  if (
    agent?.taskId !== effect.taskId ||
    !repository ||
    !currentRepository ||
    !sameVerifiedGitRepository(repository, currentRepository)
  )
    return { outcome: "failed", error: "commit artifact repository identity unavailable" };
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
  const resolution = await resolveRepoRuntimeTarget(db, owner.task, agent);
  if (resolution.outcome !== "available") {
    return defer();
  }
  const baseBranch = await currentReconcileBaseBranch(db, effect.taskId);
  const existing = await readBranchCommitArtifacts(db, {
    taskId: effect.taskId,
    agentId,
    branch: payload.branch,
  });

  let reply: ListBranchCommitsResult;
  try {
    reply = await runEffectExternalOperation("ListBranchCommits", null, async () => {
      // The socket owner supplies the proof after this bridge invocation begins.
      witness.sendStarted = true;
      const ack = await sendRepoRuntimeCommand(
        db,
        resolution.target,
        listBranchCommitsCommand({
          agentId: String(agentId),
          ...repository,
          branch: payload.branch,
          ...(baseBranch === null ? {} : { baseBranch }),
          knownShas: reconcileKnownShas(existing),
        }),
        {
          timeoutMs: LIST_BRANCH_COMMITS_TIMEOUT_MS,
          nonWaiting: true,

          lockOwners: commitReconcileOwnerPolicy.bind({
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          }),
        },
      );
      return listBranchCommitsResultSchema.parse(ack.result);
    });
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError) {
      sanitizeEffectDiagnostic(error, { expectedContention: true });
      return { outcome: "contention_waiting", site: error.site };
    }
    if (!witness.sendStarted && error instanceof Error && isLockContention(error)) throw error;
    if (error instanceof CommitReconcileLeaseLostError) return { outcome: "lost_lease" };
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
  const committed = await db.transaction((tx) =>
    boundary.mutateInTransaction(
      tx,
      effect.taskId,
      async (ownerTx): Promise<TaskEntitySingleMutation<ReconcileOutcome>> => {
        // The journal comparison and every write are in ONE transaction. Two
        // reconciles can be in flight at once, and an older reply applying last
        // would re-point rows onto commits the branch has since dropped. The
        // runtime resolved the ref once and told us which sha it walked; if the
        // journal has moved past it, this reply describes a branch that is gone
        // and nothing is written.
        const journalHead = await latestJournaledBranchHead(ownerTx, {
          taskId: effect.taskId,
          agentId,
          branch: payload.branch,
        });
        // The base gets the same fence. `amendGoalBase` writes the task row this
        // transaction holds, so the base read here is the one any later reply
        // would walk. A reply walked against another base excludes the wrong
        // commits, and a rebase onto the new base can leave the head where it
        // was, so the head fence alone would let it through.
        const currentBase = await currentReconcileBaseBranch(ownerTx, effect.taskId);
        const [currentAgent] = await ownerTx
          .select({
            executionRepo: agents.executionRepo,
            executionGeneration: agents.executionGeneration,
            runtimeId: agents.runtimeId,
          })
          .from(agents)
          .where(and(eq(agents.id, agentId), eq(agents.taskId, effect.taskId)))
          .for("share")
          .limit(1);
        const applyRepository = executionGitRepository(currentAgent?.executionRepo ?? null);
        const staleReason =
          !applyRepository || !sameVerifiedGitRepository(repository, applyRepository)
            ? "the repository changed while its commits were being listed"
            : journalHead !== null && journalHead !== reply.resolvedHead.toLowerCase()
              ? "the branch moved while its commits were being listed"
              : currentBase !== baseBranch
                ? "the base changed while its commits were being listed"
                : null;
        if (staleReason !== null) {
          const lease = await lockActiveEffectLeaseForCommit(ownerTx, {
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          });
          if (lease.outcome === "lost_lease") {
            return {
              value: { outcome: "lost_lease" as const, changed: false },
              sources: [],
            };
          }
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
          const lease = await lockActiveEffectLeaseForCommit(ownerTx, {
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          });
          if (lease.outcome === "lost_lease") {
            return {
              value: { outcome: "lost_lease" as const, changed: false },
              sources: [],
            };
          }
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
        const lease = await lockActiveEffectLeaseForCommit(ownerTx, {
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
        });
        if (lease.outcome === "lost_lease") {
          return {
            value: { outcome: "lost_lease" as const, changed },
            sources,
          };
        }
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
    ),
  );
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
      return { outcome: "settled" };
  }
}

registerRuntimePolicyError(
  "CommitReconcileLeaseLostError",
  CommitReconcileLeaseLostError.prototype,
);
const commitReconcileOwnerPolicy = defineDispatchOwnerPolicy(
  "commit-reconcile-owner",
  z.object({ id: z.string(), leaseToken: z.string() }),
  async (tx, ref) => {
    const lease = await lockActiveEffectLeaseForCommit(tx as Tx, ref);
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
