import { readTaskBinding, taskPinColumns } from "@/server/git/task-repository-metadata";
import { pinnedRepositoryMatchesSnapshot } from "@/server/git/task-repository";
import { recordWorktreeStatusFailure } from "@/server/engine/chat-failure-events";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { projectRepoSelection } from "@/server/engine/repo";
import { and, desc, eq } from "drizzle-orm";
import { parseCommitRefData } from "@/lib/commit-artifact";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  projects,
  resultAttempts,
  resultItems,
  runtimeStateStreamCursors,
  taskEffects,
  taskStates,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { executionRepoIsReadOnly } from "@/server/engine/agent-execution-repo";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { McpToolError } from "@/server/engine/delivery";
import { readTaskPinnedRepository } from "@/server/git/repository-conflict";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import { requireRepo } from "@/server/engine/repo";
import { taskBaseBranch } from "@/server/engine/runtime-pinning";
import {
  CommandAckRejectedError,
  exactAgentCommandIdentity,
  sendRuntimeCommand,
  worktreeStatusCommand,
} from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { worktreeStatusResultSchema } from "@/server/runtime/protocol";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import {
  commitArtifactReconcileTarget,
  latestJournaledBranchObservation,
  liveCommitArtifactFilter,
} from "@/server/task-state/effects/commit-artifact-reconcile";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import type { RepositoryResultObservation, ResultPolicy } from "./types";
import { isEmptyRepositoryReceipt } from "./member-completion-scope";
import {
  hasCoordinatorCommitEvidence,
  latestCoordinatorCommitObservation,
} from "./coordinator-commit-evidence";
import {
  loadPostmergeResultDocumentRepairForAttempt,
  loadPostmergeResultDocumentRepairForCurrentCycle,
} from "./document-repair";

type Db = AppDb | import("@/server/task-state/tx").Tx;
export type ResultPublishIntent = Extract<TaskEffectIntent, { kind: "result_publish" }>;

/**
 * The coordinator's newest `commit` artifact ON `input.branch`.
 *
 * The branch is a WHERE clause, not a check after the fact. Ordering across
 * every branch and then rejecting a mismatch answers "did the agent's last
 * commit anywhere land on this branch", which is a question nobody wants: a
 * commit on a detour branch moves the assigned ref not at all, invalidates
 * nothing, and must not make the branch it never touched look unproduced.
 * Reading it as staleness killed the publication effect for an untouched ref
 * and refused submissions that had every commit they needed.
 */
export async function latestCoordinatorCommit(
  db: Db,
  input: { taskId: string; agentId: number; branch: string },
) {
  const [artifact] = await db
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(liveCommitArtifactFilter(input))
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  const parsed = artifact ? parseCommitRefData(artifact.refData) : null;
  return artifact && parsed?.branch === input.branch
    ? { artifactId: artifact.id, branch: parsed.branch, headSha: parsed.sha.toLowerCase() }
    : null;
}

/**
 * Ack budget for the fence probe. Short on purpose, and copied from
 * `server/mcp/commit-claim-gate.ts`: commands share one ordered FIFO per
 * runtime, and this sits inside an MCP tool call. A timeout refuses the
 * submission, which the coordinator retries.
 */
const RESULT_FENCE_PROBE_TIMEOUT_MS = 5_000;

type FrozenFence = NonNullable<RepositoryResultObservation["runtimeStreamBarrier"]>;

/**
 * The refusal for a submission whose coordinator runtime cannot be reached.
 * Repository signals travel over the runtime WebSocket while `submit_result`
 * arrives over HTTP, so with the socket down the control plane's newest commit
 * can be an earlier attempt's head. Nothing is submitted; the retry is fresh.
 */
function runtimeUnreachable(reason: string): McpToolError {
  return new McpToolError(
    `submit_result refused: ${reason}, so the control plane may not have seen your latest work. ` +
      "Nothing was submitted. Wait about 30 seconds and call submit_result again.",
  );
}

/**
 * Admission for a runtime agent's `submit_result`, before any policy branch.
 * Every Result kind is refused while the coordinator's runtime socket is down,
 * repository or not: the socket is how this control plane learns what the
 * agent did. Client-MCP sessions have no runtime socket and do not call this.
 */
export function assertSubmittingRuntimeConnected(
  runtimeId: string | null,
): asserts runtimeId is string {
  if (!runtimeId) throw runtimeUnreachable("this agent has no runtime");
  if (!isRuntimeConnected(runtimeId)) {
    throw runtimeUnreachable("your runtime is disconnected from the control plane");
  }
}

/**
 * Our own applied high-water for the coordinator: its last applied sequence in
 * the runtime's current epoch.
 *
 * The coordinator's facts are emitted and applied in its own order, so any
 * coordinator fact not yet applied carries a higher sequence and can still
 * invalidate the attempt it predates. Per agent, not the runtime-wide cursor:
 * another task's frame can be applied ahead of an unarrived coordinator fact.
 * This can lag the runtime's emitted high-water by any amount while the
 * coordinator is quiet, which only makes the fence admit more observations.
 *
 * It is used only when a runtime answered the probe without a stream cursor.
 * What this MUST do is admit every observation applied after the submission,
 * so ref movement always invalidates, which is why the fallback is a real
 * fence and not a null.
 */
async function controlPlaneFence(
  db: AppDb,
  runtimeId: string,
  coordinatorAgentId: number,
): Promise<FrozenFence> {
  const [row] = await db
    .select({
      epoch: runtimeStateStreamCursors.epoch,
    })
    .from(runtimeStateStreamCursors)
    .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId))
    .limit(1);
  const [agent] = await db
    .select({ epoch: agents.runtimeStreamEpoch, sequence: agents.runtimeStreamSequence })
    .from(agents)
    .where(eq(agents.id, coordinatorAgentId))
    .limit(1);
  return {
    source: "control_plane",
    runtimeId,
    streamEpoch: row?.epoch ?? null,
    stateSequenceHighWater: agent?.epoch === row?.epoch ? (agent?.sequence ?? 0) : 0,
  };
}

/**
 * What the coordinator's runtime answered about its assigned branch: where the
 * ref points, and how far the runtime's own signal stream has got.
 *
 * `headSha` is THE frozen head when this comes back. Not the newest commit
 * artifact's sha: that artifact comes from a feed filtered for what belongs in
 * the task's Git sidebar, and the filter drops rebase replays on purpose
 * (`rev_list_new_commits`, `--cherry-pick`). Everything downstream of
 * submission already means "where `refs/heads/<assigned>` points" when it says
 * frozen head: publication pushes the BRANCH and then refuses unless
 * `pushed.headSha` equals the frozen sha, goal-child acceptance requires the
 * frozen sha to be an ancestor of the accepted child head, and invalidation
 * fires exactly when that ref leaves that sha. A sha the ref does not carry
 * cannot publish and cannot be accepted, so freezing one is never right.
 *
 * `fence` is separate because the two answers have different fallbacks: with no
 * head we freeze the record's sha, and with no stream cursor we fall back to
 * our own applied high-water.
 */
interface RuntimeBranchProbe {
  fence: FrozenFence | null;
  headSha: string | null;
  /**
   * Whether `headSha`'s tree differs from its fork point with the requested
   * base. Null whenever the runtime did not answer it: absence proves nothing.
   */
  changesBase: boolean | null;
}

/**
 * Ask the coordinator's runtime where its assigned branch points and how far
 * its own signal stream has got.
 *
 * The runtime reads the outbox cursor BEFORE the git probe, so any repository
 * fact emitted during or after it carries a greater sequence and is free to
 * contradict this answer. That ordering is the whole value of asking.
 *
 * A runtime that cannot be asked refuses the submission: no runtime, no
 * incarnation, no socket, a timeout, a rejected ack or an unreadable answer.
 * The record lags the branch whenever the socket is down: a newer commit's
 * signal sits in the runtime's outbox, and the newest commit artifact is an
 * earlier attempt's head.
 * A runtime that answers without a head (a repo-less agent, or a runtime too
 * old to report the assigned ref) comes back with a null head, and the caller
 * falls back to the record that same runtime produced.
 *
 * Also throws when there is nothing to freeze: the runtime names a different
 * branch as this agent's, or names ours and cannot resolve it.
 */
async function probeRuntimeFence(
  db: AppDb,
  coordinator: typeof agents.$inferSelect,
  expected: { branch: string; baseBranch?: string },
): Promise<RuntimeBranchProbe> {
  const runtimeId = coordinator.runtimeId;
  assertSubmittingRuntimeConnected(runtimeId);
  if (!coordinator.turnIncarnationId) {
    throw runtimeUnreachable("this agent has no live runtime incarnation");
  }
  let status;
  try {
    const ack = await sendRuntimeCommand(
      runtimeId,
      worktreeStatusCommand(
        String(coordinator.id),
        exactAgentCommandIdentity(coordinator.executionGeneration, coordinator.turnIncarnationId),
        true,
        expected.baseBranch,
      ),
      RESULT_FENCE_PROBE_TIMEOUT_MS,
    );
    const parsed = worktreeStatusResultSchema.safeParse(ack.result);
    if (!parsed.success) {
      throw runtimeUnreachable(`your runtime gave an unreadable answer about ${expected.branch}`);
    }
    status = parsed.data;
  } catch (err) {
    if (err instanceof McpToolError) throw err;
    console.warn(`[result-fence] worktree status for agent ${String(coordinator.id)}:`, err);
    if (err instanceof CommandAckRejectedError && err.errorClass === "worktree_git_failed") {
      await recordWorktreeStatusFailure(db, {
        taskId: coordinator.taskId,
        agentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
        spawnIncarnationId: coordinator.turnIncarnationId,
        runtimeId,
        cause: "git_command_failed",
      });
      throw new McpToolError(
        `Git status check failed: ${publicFailureReason("git_command_failed")}`,
      );
    }
    throw runtimeUnreachable(`your runtime did not report where ${expected.branch} points`);
  }
  if (!status.gitBacked) return { fence: null, headSha: null, changesBase: null };
  const fence =
    status.streamEpoch && status.stateSequenceHighWater !== undefined
      ? ({
          source: "runtime",
          runtimeId,
          streamEpoch: status.streamEpoch,
          stateSequenceHighWater: status.stateSequenceHighWater,
        } as const)
      : null;
  // The CHECKED-OUT `head` and `branch` are deliberately not read here. They
  // answer what the agent is sitting on, which the commit-claim gate wants and
  // a Result does not: an agent on a detour branch has moved nothing, and
  // rejecting it would refuse a perfectly good submission.
  // An absent assigned branch supplies no runtime observation, so the caller
  // uses the stored record.
  if (!status.assignedBranch) return { fence, headSha: null, changesBase: null };
  if (status.assignedBranch !== expected.branch) {
    throw new McpToolError(
      `the runtime reports branch ${status.assignedBranch} for this agent, not ${expected.branch}; ` +
        "a Result cannot be frozen until the two agree",
    );
  }
  // A name with no head is an ANSWER, not a silence: the ref does not resolve,
  // so it was deleted or renamed away and there is nothing to freeze.
  if (!status.assignedBranchHead) {
    throw new McpToolError(
      `branch ${expected.branch} does not resolve in your worktree; ` +
        "restore it before submitting the Result",
    );
  }
  return {
    fence,
    headSha: status.assignedBranchHead.toLowerCase(),
    changesBase: status.assignedBranchChangesBase ?? null,
  };
}

export async function freezeResultRepositoryEvidence(
  db: AppDb,
  input: {
    taskId: string;
    projectId: string;
    policy: ResultPolicy;
  },
): Promise<RepositoryResultObservation | null> {
  if (input.policy.primaryKind === "itemless" || input.policy.primaryKind === "explicit") {
    return null;
  }
  if (input.policy.primaryKind === "repository") {
    const [state] = await db
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .limit(1);
    const repair = state
      ? await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
          taskId: input.taskId,
          expectedCycle: state.cycle,
        })
      : null;
    if (repair) return repair.repository;
  }
  const [task] = await db
    .select(taskPinColumns)
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1);
  const coordinator = await getCoordinatorAgentForTask(db, input.taskId);
  if (!task || !coordinator) throw new McpToolError("Result repository owner not found");
  if (executionRepoIsReadOnly(coordinator)) {
    throw new McpToolError("a read-only coordinator cannot submit a repository Result");
  }
  if (!coordinator.branchName) throw new McpToolError("coordinator branch not found");
  // Still required, and still for its original reason: a coordinator that has
  // committed nothing on its branch has no deliverable. What it no longer
  // decides is WHICH commit — see `RuntimeBranchProbe`.
  const branch = coordinator.branchName;
  const commit = await latestCoordinatorCommit(db, {
    taskId: input.taskId,
    agentId: coordinator.id,
    branch,
  });
  const owner = { taskId: input.taskId, agentId: coordinator.id, branch };
  if (!commit && !(await hasCoordinatorCommitEvidence(db, owner))) {
    throw new McpToolError("commit all work before submitting the Result");
  }
  // Only an ordinary repository Result publishes, so only it asks whether
  // there is anything to publish.
  const binding = await readTaskBinding(db, task);
  if (
    binding.kind === "unbound" ||
    (binding.kind === "pinned" &&
      (!taskRepositoryExecutionEnabled() ||
        !coordinator.executionRepo ||
        !pinnedRepositoryMatchesSnapshot(binding, coordinator.executionRepo)))
  )
    throw new McpToolError("Result checkout no longer matches the task repository");
  const baseBranch =
    binding.kind === "pinned"
      ? binding.baseBranch
      : (task.baseBranch ?? binding.summary.defaultBranch);
  if (
    input.policy.primaryKind === "repository" &&
    (!baseBranch || (binding.kind === "legacy" && !binding.hasRepository))
  )
    throw new McpToolError("Result repository unavailable");
  const probe = await probeRuntimeFence(db, coordinator, {
    branch,
    ...(input.policy.primaryKind === "repository" ? { baseBranch: baseBranch ?? undefined } : {}),
  });
  const fence =
    probe.fence ??
    (coordinator.runtimeId
      ? await controlPlaneFence(db, coordinator.runtimeId, coordinator.id)
      : null);
  // No live row: every row was withdrawn (the branch rewrote its history and
  // their shas are the one thing we know it does NOT carry), or the
  // coordinator fast-forwarded onto a worker's head and only journaled
  // `CommitDetected`. The journal's view of the ref comes first. A journaled
  // fact that named the branch without a head says the ref is gone, which no
  // older commit fact can overrule.
  const journal = await latestJournaledBranchObservation(db, owner);
  const journalHead = journal?.headSha ?? null;
  const unproven = !probe.headSha && !commit;
  if (unproven && journal?.headSha === null) {
    throw new McpToolError(
      `branch ${branch} does not resolve in your worktree; ` +
        "restore it before submitting the Result",
    );
  }
  // The journal never named the branch: the coordinator's own newest commit
  // fact on it is all that is left.
  const observation =
    unproven && !journal ? await latestCoordinatorCommitObservation(db, owner) : null;
  const headSha = probe.headSha ?? commit?.headSha ?? journalHead ?? observation?.headSha ?? null;
  if (headSha === null) {
    throw new McpToolError("commit all work before submitting the Result");
  }
  const reconciled =
    journalHead !== null && (await newestReconcileSucceeded(db, input.taskId, branch, journalHead));
  return {
    kind: input.policy.primaryKind === "goal_child" ? "goal_child_snapshot" : "repository_snapshot",
    ...(commit ? { sourceArtifactId: commit.artifactId } : {}),
    branch,
    headSha,
    provider:
      binding.kind === "pinned" ? binding.verifiedOwner.provider : binding.summary.gitProvider,
    prNumber: null,
    prUrl: null,
    mergeCommitSha: null,
    providerReceipt: {
      // What the head actually came from, so a reader can tell a proven
      // selection from a plausible one instead of guessing.
      source: probe.headSha
        ? "assigned_branch_ref"
        : commit
          ? reconciled
            ? "commit_artifact"
            : "commit_artifact_unverified"
          : journalHead
            ? "branch_head_journal"
            : "commit_detected",
      ...(commit ? { artifactId: commit.artifactId } : {}),
      // The runtime compared the very head frozen here with its base and found
      // the same tree: nothing to push, no PR to open, no merge to wait for.
      ...(probe.headSha !== null && probe.changesBase === false ? { emptyDiff: true } : {}),
    },
    runtimeStreamBarrier: fence,
  };
}

/**
 * Whether the commit artifacts have been proven against this exact head.
 *
 * Newest-and-succeeded rather than any-succeeded: a target accumulates rows
 * once a branch revisits a head, and an older success says nothing about the
 * rows as they stand now. A success carrying `last_error` settled on a partial
 * baseless walk, which left some rows unpaired, so it proves nothing either.
 */
async function newestReconcileSucceeded(
  db: AppDb,
  taskId: string,
  branch: string,
  head: string,
): Promise<boolean> {
  const [row] = await db
    .select({ state: taskEffects.state, lastError: taskEffects.lastError })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "commit_artifact_reconcile"),
        eq(taskEffects.target, commitArtifactReconcileTarget(branch, head)),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(1);
  return row?.state === "succeeded" && row.lastError === null;
}

export async function loadResultPublishIntent(
  db: Db,
  input: { taskId: string; resultId: string; attemptId: string },
): Promise<ResultPublishIntent | null> {
  const [row] = await db
    .select({
      task: tasks,
      project: projectRepoSelection(),
      result: taskResults,
      attempt: resultAttempts,
      item: resultItems,
      coordinator: agents,
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .innerJoin(resultItems, eq(resultItems.attemptId, resultAttempts.id))
    .innerJoin(agents, eq(agents.id, resultAttempts.coordinatorAgentId))
    .where(
      and(
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.resultId, input.resultId),
        eq(resultAttempts.id, input.attemptId),
        eq(resultItems.role, "primary"),
        // A mixed Result carries document proposals as primary items too; only
        // the repository snapshot is published.
        eq(resultItems.registeredType, "repository_snapshot"),
      ),
    )
    .limit(1);
  if (!row) return null;
  // Nothing to push and no PR to open.
  if (isEmptyRepositoryReceipt(row.item.snapshotProviderReceipt)) return null;
  if (
    await loadPostmergeResultDocumentRepairForAttempt(db, {
      taskId: input.taskId,
      attemptId: input.attemptId,
    })
  ) {
    return null;
  }
  if (
    row.task.deliveryCode !== "required" ||
    row.task.goalTaskId !== null ||
    row.result.state !== "open" ||
    row.result.currentAttemptId !== row.attempt.id ||
    row.attempt.state !== "submitted" ||
    !row.item.snapshotBranch ||
    !row.item.snapshotHeadSha ||
    !row.item.snapshotProvider ||
    row.coordinator.taskId !== row.task.id ||
    row.coordinator.branchName !== row.item.snapshotBranch
  ) {
    return null;
  }
  const pinned =
    row.task.remoteId && taskRepositoryExecutionEnabled()
      ? await readTaskPinnedRepository(db, {
          taskId: row.task.id,
          accountId: row.project.accountId,
          projectId: row.project.id,
        })
      : null;
  if (
    row.task.remoteId &&
    (!pinned ||
      pinned.repositoryConflictRevision ||
      !row.task.baseBranch ||
      row.coordinator.executionRepo?.kind !== "git" ||
      row.coordinator.executionRepo.repoUrl !== pinned.repoUrl ||
      row.coordinator.executionRepo.verifiedOwner?.repositoryId !== pinned.forgeRepoId ||
      row.item.snapshotSourceTaskId !== row.task.id ||
      row.attempt.validationStanding === "running" ||
      row.attempt.validationStanding === "failed")
  )
    return null;
  if (!pinned && (await readTaskBinding(db, row.task)).kind !== "legacy") return null;
  const repo = pinned ?? requireRepo(row.project);
  if (repo.gitProvider !== row.item.snapshotProvider) return null;
  // Commit evidence ON the frozen branch, and nothing about its sha: the same
  // predicate the freeze admitted the submission on. The frozen head is where
  // the assigned ref points, which a rebase moves without recording anything,
  // so a sha comparison here would leave a rebased attempt with no publication
  // effect, no push, no PR and no error.
  if (
    !(await hasCoordinatorCommitEvidence(db, {
      taskId: row.task.id,
      agentId: row.coordinator.id,
      branch: row.item.snapshotBranch,
    }))
  ) {
    return null;
  }
  return {
    kind: "result_publish",
    target: row.attempt.id,
    payload: {
      projectId: row.project.id,
      taskId: row.task.id,
      resultId: row.result.id,
      attemptId: row.attempt.id,
      primaryItemId: row.item.id,
      provider: repo.gitProvider,
      repoUrl: repo.repoUrl,
      baseBranch: taskBaseBranch(row.task, { defaultBranch: repo.defaultBranch }),
      headBranch: row.item.snapshotBranch,
      submittedHeadSha: row.item.snapshotHeadSha.toLowerCase(),
      coordinatorAgentId: row.coordinator.id,
      executionGeneration: row.coordinator.executionGeneration,
      spawnIncarnationId: row.coordinator.turnIncarnationId,
      publicationCommandId: `result-publication:${row.attempt.id}`,
      runtimeCommandId: derivedWireCommandId(`result-publish:${row.attempt.id}`),
    },
  };
}
