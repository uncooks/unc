import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import {
  lockMcpPauseTaskOwners,
  assertMcpExecutionUnpaused,
  withMcpPauseScopeRetry,
} from "@/server/mcp/pause-authority";
import { activeConversationBranchRolloverSql } from "./conversation-branch-rollover-query";
import {
  resultPolicyRequiresAtomicAutoAccept,
  acceptResultAttemptInTransaction,
  maybeNotifyGoalieOfResultAttempt,
} from "./review";
import { demandResultCi } from "@/server/integrations/forge/ci-demand";
import { isTerminalMemoryRepairOnly } from "@/server/engine/memory/terminal-repair-owner";
import { assertNoMemoryConflicts } from "./memory-application";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  resolveStaleMergeNotificationsForTask,
  withTerminalLeaseNotificationTransaction,
} from "@/server/notifications/notifications";
import { dbNow } from "@/server/db/sql-clock";
import { armProviderMergeRepair } from "@/server/scheduler/due-work-producers";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import {
  captureValidationEntityPublication,
  enclosedValidationEntityPublication,
} from "@/server/engine/validation-entity-publication";
import { prelockSubmissionValidators } from "@/server/engine/validator-selection";
import { publishInsertedTaskEvent, insertTaskEventRowIfAbsent } from "@/server/engine/events";
import type { EventRow } from "@/server/engine/pending-input-insert";
import { getColumns, and, desc, eq, isNull, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  artifacts,
  documentProposals,
  events,
  resultAttempts,
  resultItems,
  resultReviews,
  runtimeStateStreamCursors,
  taskResults,
  taskStates,
  tasks,
  validations,
} from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { McpToolError } from "@/server/engine/delivery";
import { formatPlanningPhaseRefusal } from "@/server/engine/messages";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { openRound } from "@/server/engine/validation-rounds";
import {
  publishAndDispatchArmedSpawns,
  type ArmedAgentSpawnRepair,
} from "@/server/engine/spawn-repair";
import { planPassesForTarget } from "@/server/engine/validation";
import {
  assertFindingDecisionsSettled,
  closeCappedUserLineages,
  closeOrdinaryFindingsForBudgetExhaustion,
} from "@/server/engine/findings";
import { withDbRetry } from "@/server/db/retry";
import { parseCommitRefData } from "@/lib/commit-artifact";
import { liveCommitArtifactFilter } from "@/server/task-state/effects/commit-artifact-reconcile";
import { withResultInputInvalidationDrain } from "./input-invalidation-intents";
import { collectResultItems, prelockResultSubmissionProviderAuthority } from "./items";
import { resultRequestHash } from "./hash";
import { resolveResultPolicy } from "./policy";
import type {
  RepositoryResultObservation,
  ResultAttemptView,
  ResultPolicy,
  ResultSubmissionRequest,
} from "./types";
import { loadResultAttemptView } from "./view";
import {
  armResultNotice,
  withResultNoticeBatch,
} from "@/server/integrations/outbound/result-notices";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { cancelTaskCardMutation, lockTaskCardMutation } from "@/server/task-state/card-publication";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { publishCommittedTaskMutation } from "@/server/engine/user-signals";
import { resultCheckoutBinding, loadResultPublishIntent } from "./publication-intent";
import { resultRoundWaitsForReviewDream } from "./deferred-round-state";
import { validationBudgetState } from "@/server/engine/validation-budget";
import {
  loadPostmergeResultDocumentRepairForCurrentCycle,
  loadRecordedResultDocumentRepair,
  recordedRepairUnresolvedProposalIds,
  postmergeRepairCarriesDocuments,
  type RecordedResultDocumentRepair,
} from "./document-repair";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";

export interface CommitResultSubmissionInput {
  taskId: string;
  projectId: string;
  coordinatorAgentId: number;
  executionGeneration: number;
  expectedCycle: number;
  request: ResultSubmissionRequest;
  repository: RepositoryResultObservation | null;
  suppressGoalNotice?: boolean;
  /** Arms the repository publication effect this many seconds after commit. E2E fixtures use it to hold publication pending. */
  publicationDelaySeconds?: number;
}

export interface ResultReplay {
  requestHash: string;
  attemptId: string;
  resultId: string;
}

/**
 * Attempt states that admit a new attempt on the same open Result.
 */
export const RESUBMITTABLE_ATTEMPT_STATES = ["changes_requested", "invalidated"] as const;

export function attemptAdmitsResubmission(
  state: (typeof resultAttempts.$inferSelect)["state"] | undefined,
): state is (typeof RESUBMITTABLE_ATTEMPT_STATES)[number] {
  return state !== undefined && (RESUBMITTABLE_ATTEMPT_STATES as readonly string[]).includes(state);
}

export function taskPhaseAcceptsResultSubmission(
  task: Pick<typeof tasks.$inferSelect, "kind">,
  phase: (typeof taskStates.$inferSelect)["phase"],
): boolean {
  return task.kind === "goal" ? phase === "assess" : phase === "execute";
}

/**
 * The refusal for a submission outside `taskPhaseAcceptsResultSubmission`.
 * In `plan` it names the way out, since a coordinator that did its work while
 * planning otherwise stops here and leaves the task in `plan`.
 */
export function resultSubmissionPhaseError(
  task: Pick<typeof tasks.$inferSelect, "requirePlanApproval" | "validationEffort">,
  state: Pick<typeof taskStates.$inferSelect, "phase" | "planGate">,
): string {
  if (state.phase === "plan") {
    return formatPlanningPhaseRefusal({
      tool: "submit_result",
      planGate: state.planGate,
      requirePlanApproval: task.requirePlanApproval,
      validationEffort: task.validationEffort,
    });
  }
  return "a new Result attempt is accepted only during execution, or goal assessment";
}

export async function loadFrozenResultValidationRequirement(
  db: AppDb | Tx,
  attemptId: string,
): Promise<boolean> {
  const [attempt] = await db
    .select({ validationRequired: resultAttempts.validationRequired })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, attemptId))
    .limit(1);
  if (!attempt) throw new McpToolError("Result attempt not found");
  return attempt.validationRequired;
}

async function replayRow(
  db: AppDb,
  input: { taskId: string; cycle: number; commandId: string },
): Promise<ResultReplay | null> {
  const [attempt] = await db
    .select()
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.cycle, input.cycle),
        eq(resultAttempts.commandId, input.commandId),
      ),
    )
    .limit(1);
  return attempt
    ? {
        requestHash: attempt.requestHash,
        attemptId: attempt.id,
        resultId: attempt.resultId,
      }
    : null;
}

export async function findResultSubmissionReplay(
  db: AppDb,
  input: { taskId: string; expectedCycle: number; request: ResultSubmissionRequest },
): Promise<ResultAttemptView | null> {
  const requestHash = resultRequestHash(input.request);
  const replay = await replayRow(db, {
    taskId: input.taskId,
    cycle: input.expectedCycle,
    commandId: input.request.commandId,
  });
  if (!replay) return null;
  if (replay.requestHash !== requestHash) {
    throw new McpToolError("command_id already belongs to a different Result submission");
  }
  const validationRequired = await loadFrozenResultValidationRequirement(db, replay.attemptId);
  return loadResultAttemptView(db, {
    taskId: input.taskId,
    attemptId: replay.attemptId,
    validationRequired,
  });
}

export function validateResultRequest(request: ResultSubmissionRequest): void {
  const summary = request.summary.trim();
  if (summary.length < 1 || summary.length > 65_535) {
    throw new McpToolError("summary must contain 1 to 65535 characters");
  }
}

async function assertRepositoryObservationCurrent(
  db: AppDb,
  input: {
    taskId: string;
    task: typeof tasks.$inferSelect;
    coordinator: Pick<typeof agents.$inferSelect, "id" | "branchName" | "executionRepo">;
    policy: ResultPolicy;
    repository: RepositoryResultObservation | null;
    expectedCycle: number;
  },
): Promise<void> {
  if (input.policy.primaryKind === "itemless" || input.policy.primaryKind === "explicit") {
    if (input.repository !== null) throw new McpToolError("unexpected repository evidence");
    return;
  }
  const repository = input.repository;
  if (!repository) throw new McpToolError("repository publication evidence is missing");
  const expectedKind =
    input.policy.primaryKind === "goal_child" ? "goal_child_snapshot" : "repository_snapshot";
  if (repository.kind !== expectedKind) throw new McpToolError("repository evidence kind is stale");
  if (input.policy.primaryKind === "repository") {
    const repair = await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
      taskId: input.taskId,
      expectedCycle: input.expectedCycle,
    });
    if (repair) {
      if (
        repository.branch !== repair.repository.branch ||
        repository.headSha.toLowerCase() !== repair.repository.headSha.toLowerCase() ||
        repository.provider !== repair.repository.provider ||
        repository.prNumber !== repair.repository.prNumber ||
        repository.prUrl !== repair.repository.prUrl ||
        repository.mergeCommitSha?.toLowerCase() !==
          repair.repository.mergeCommitSha?.toLowerCase() ||
        JSON.stringify(repository.providerReceipt) !==
          JSON.stringify(repair.repository.providerReceipt) ||
        JSON.stringify(repository.runtimeStreamBarrier) !==
          JSON.stringify(repair.repository.runtimeStreamBarrier)
      ) {
        throw new McpToolError("repository repair evidence changed during Result submission");
      }
      return;
    }
  }
  const { task, coordinator } = input;
  const binding = await resultCheckoutBinding(db, task, coordinator.executionRepo, "nowait");
  if (
    !binding ||
    (binding.kind === "pinned" &&
      (!taskRepositoryExecutionEnabled() || binding.verifiedOwner.provider !== repository.provider))
  )
    throw new McpToolError("Result checkout no longer matches the task repository");
  if (coordinator.branchName !== repository.branch) {
    throw new McpToolError("coordinator branch changed during Result submission");
  }
  if (input.policy.primaryKind === "goal_child") {
    if (repository.prNumber !== null || repository.prUrl !== null) {
      throw new McpToolError("goal-child Result evidence cannot contain a pull request");
    }
    return;
  }
  if (repository.prNumber !== null || repository.prUrl !== null) {
    throw new McpToolError("repository snapshot cannot contain a pull request designation");
  }
  // The newest coordinator commit artifact ON THE FROZEN BRANCH must still be
  // the one the freeze saw. Scoped in the query, so a commit the agent made on a
  // detour branch in the gap cannot reject a submission it has nothing to do
  // with — that commit moved no assigned ref. Its SHA is deliberately not compared: the frozen
  // head comes from the assigned branch ref, which a rebase moves without
  // writing any artifact at all. What this catches is a commit landing between
  // the probe and this transaction — that replaces the newest artifact, and the
  // retry re-probes and freezes the head it created.
  //
  // No `sourceArtifactId` means the freeze found no live row at all and took
  // its head from the branch journal. There is nothing to compare, and the
  // `!latest` throw below would refuse exactly the submission that case exists
  // to let through.
  if (repository.sourceArtifactId === undefined) return;
  // The same predicate the freeze selected with. Filtering one and not the
  // other would make them disagree the moment the newest row is withdrawn, and
  // every submission would then fail its own freshness check forever.
  const [latest] = await db
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(
      liveCommitArtifactFilter({
        taskId: input.taskId,
        agentId: coordinator.id,
        branch: repository.branch,
      }),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  const parsed = latest ? parseCommitRefData(latest.refData) : null;
  if (
    !latest ||
    latest.id !== repository.sourceArtifactId ||
    parsed?.branch !== repository.branch
  ) {
    throw new McpToolError("repository head changed during Result submission; retry");
  }
}

/**
 * Re-settle the attempt's temporal fence in the transaction that creates it.
 *
 * `freezeResultRepositoryEvidence` samples the fence before this transaction
 * opens, and a repository observation can be applied in between. That signal
 * finds no submitted attempt to invalidate, the transaction then freezes the
 * artifact it already contradicted, and the monitor stays quiet afterwards
 * because the new sha is already its fingerprint. The attempt would sit
 * `submitted` on a ref that has moved, with nothing left to notice.
 *
 * Two outcomes, no third:
 *
 * - Runtime or epoch changed since the fence was taken → reject retryably.
 *   Sequences only mean anything inside one runtime and one epoch, so a fence
 *   from E1 cannot order a fact applied in E2, and folding E2's high-water in
 *   would swallow exactly what this exists to catch. A restart mid-submission
 *   is rare and the retry re-probes.
 * - Same runtime and epoch → look for a contradicting fact on the FROZEN
 *   branch in the interval, reject if there is one, otherwise widen the fence
 *   to the coordinator's own applied sequence. Its facts are applied in its
 *   own order, so everything at or below that sequence is pre-submission and
 *   every unapplied one is above it. The runtime-wide cursor is no such
 *   watermark: another task's frame can be applied ahead of an unarrived
 *   coordinator fact, and folding it in would hide that fact.
 *
 * Deliberately NOT "reject if the high-water moved at all": every ordered
 * state signal advances it, so an `AgentStateChanged` landing in the gap would
 * fail an innocent submission.
 */
async function settleRepositoryFence(
  tx: AppDb,
  input: {
    taskId: string;
    coordinatorAgentId: number;
    repository: RepositoryResultObservation;
  },
): Promise<RepositoryResultObservation> {
  const fence = input.repository.runtimeStreamBarrier;
  if (!fence) return input.repository;
  const [live] = await tx
    .select({
      epoch: runtimeStateStreamCursors.epoch,
    })
    .from(runtimeStateStreamCursors)
    .where(eq(runtimeStateStreamCursors.runtimeId, fence.runtimeId))
    .limit(1);
  const [coordinator] = await tx
    .select({
      runtimeId: agents.runtimeId,
      epoch: agents.runtimeStreamEpoch,
      sequence: agents.runtimeStreamSequence,
    })
    .from(agents)
    .where(eq(agents.id, input.coordinatorAgentId))
    .limit(1);
  if (coordinator?.runtimeId !== fence.runtimeId || (live?.epoch ?? null) !== fence.streamEpoch) {
    throw new McpToolError("repository head changed during Result submission; retry");
  }
  if (fence.streamEpoch === null) {
    // No stream was installed when the fence was taken and none is installed
    // now, so no ordered signal has been applied at all — an uninstalled epoch
    // is refused as `epoch_not_installed` before it reaches a handler.
    return input.repository;
  }
  // A `WorktreeChanged` fact names the ASSIGNED branch, a `CommitDetected` one
  // names the branch the commit landed on. Filtering to the frozen branch is
  // load-bearing, not tidiness: "newest fact of any branch" is maskable, since
  // an observation naming some other branch says nothing about where the
  // frozen ref points and would hide the one that does. A fact carrying
  // neither field coalesces to null, matches no branch, and is skipped — the
  // same runtimes whose signals cannot invalidate either.
  const branch = sql`COALESCE(${events.payload}->>'assignedBranch', ${events.payload}->>'branch')`;
  const headSha = sql`COALESCE(${events.payload}->>'assignedBranchHead', ${events.payload}->>'sha')`;
  const sequence = sql`(${events.payload}->>'stateSequence')::bigint`;
  const [contradiction] = await tx
    .select({ headSha: sql<string | null>`${headSha}` })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.agentId, input.coordinatorAgentId),
        inArray(events.eventType, ["WorktreeChanged", "CommitDetected"]),
        sql`${events.payload}->>'streamEpoch' = ${fence.streamEpoch}`,
        sql`${sequence} > ${fence.stateSequenceHighWater}`,
        sql`${branch} = ${input.repository.branch}`,
      ),
    )
    .orderBy(sql`${sequence} DESC`)
    .limit(1);
  // A row matched the frozen branch with a null head: the `WorktreeChanged`
  // that named the ref could not resolve it. The branch is gone, which is as
  // contradicted as a frozen sha gets.
  if (
    contradiction &&
    contradiction.headSha?.toLowerCase() !== input.repository.headSha.toLowerCase()
  ) {
    throw new McpToolError("repository head changed during Result submission; retry");
  }
  return {
    ...input.repository,
    runtimeStreamBarrier: {
      ...fence,
      stateSequenceHighWater: Math.max(
        fence.stateSequenceHighWater,
        coordinator.epoch === live?.epoch ? (coordinator.sequence ?? 0) : 0,
      ),
    },
  };
}

// The final remote fence runs after task locks: release them before retrying NOWAIT.
function retrySubmission<T>(run: () => Promise<T>) {
  return withDbRetry(run, { extraRetryableCodes: new Set(["55P03"]) });
}

export async function commitResultSubmission(
  db: AppDb,
  input: CommitResultSubmissionInput,
): Promise<ResultAttemptView> {
  const requestHash = resultRequestHash(input.request);
  let committedPolicy = await resolveResultPolicy(db, input.taskId);
  // An atomic auto-accept applies proposals and arms invalidation intents.
  let publication = captureValidationEntityPublication(db);
  const committed = await withResultInputInvalidationDrain(db, () =>
    withMcpPauseScopeRetry(() =>
      retrySubmission(() => {
        const armedValidatorSpawns: ArmedAgentSpawnRepair[] = [];
        const validatorAssignmentEvents: EventRow[] = [];
        let submissionCardEvent: EventRow | null = null;
        return withTerminalLeaseNotificationTransaction(db, async (rawTx) => {
          publication = captureValidationEntityPublication(db);
          armedValidatorSpawns.length = 0;
          validatorAssignmentEvents.length = 0;
          submissionCardEvent = null;
          // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle marker.
          const tx = rawTx as unknown as AppDb;

          await prelockResultSubmissionProviderAuthority(tx, {
            projectId: input.projectId,
            taskId: input.taskId,
            refs: input.request.include,
          });
          const pauseOwner = { taskId: input.taskId, agentId: input.coordinatorAgentId };
          await prelockSubmissionValidators(rawTx, input.taskId, {
            beforeTaskLocks: async (ownerTx) => {
              await lockMcpPauseTaskOwners(ownerTx, pauseOwner);
              await assertMcpExecutionUnpaused(
                ownerTx,
                { ...pauseOwner, role: "coordinator", isGoalie: false },
                "submit_result",
              );
            },
          });
          return withResultNoticeBatch(rawTx, () =>
            publication.mutate(rawTx, input.taskId, async () => {
              const sources = new Set<TaskEntityDependencySource>();
              const value = await (async () => {
                const card = await lockTaskCardMutation(rawTx, {
                  projectId: input.projectId,
                  taskId: input.taskId,
                  writerKind: "result",
                });
                const [task] = await tx
                  .select()
                  .from(tasks)
                  .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
                  .for(TASK_ROW_LOCK)
                  .limit(1);
                if (!task) throw new McpToolError("task not found");

                const [state] = await tx
                  .select({
                    ...getColumns(taskStates),
                    rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
                  })
                  .from(taskStates)
                  .where(eq(taskStates.taskId, input.taskId))
                  .for("update")
                  .limit(1);
                if (!state) throw new McpToolError("task state not found");
                if (state.cycle !== input.expectedCycle) {
                  throw new McpToolError("task cycle changed during Result submission; retry");
                }
                const replay = await replayRow(tx, {
                  taskId: input.taskId,
                  cycle: state.cycle,
                  commandId: input.request.commandId,
                });
                if (replay) {
                  if (replay.requestHash !== requestHash) {
                    throw new McpToolError(
                      "command_id already belongs to a different Result submission",
                    );
                  }
                  await cancelTaskCardMutation(rawTx, card);
                  return {
                    attemptId: replay.attemptId,
                    replayed: true,
                    submissionCardEvent: null,
                    armedSpawns: armedValidatorSpawns,
                    assignmentEvents: validatorAssignmentEvents,
                  };
                }
                if (state.rolloverActive)
                  throw new McpToolError(
                    "The accepted checkpoint is replacing its branches; retry Result submission after rollover settles.",
                  );
                if (await isTerminalMemoryRepairOnly(tx, input.taskId))
                  throw new McpToolError(
                    "This memory-repair-only cycle publishes automatically; do not submit a Result or create another merge.",
                  );
                if (!taskPhaseAcceptsResultSubmission(task, state.phase)) {
                  throw new McpToolError(resultSubmissionPhaseError(task, state));
                }
                const [coordinator] = await tx
                  .select({
                    id: agents.id,
                    branchName: agents.branchName,
                    executionRepo: agents.executionRepo,
                  })
                  .from(agents)
                  .where(
                    and(
                      eq(agents.id, input.coordinatorAgentId),
                      eq(agents.taskId, input.taskId),
                      eq(agents.executionGeneration, input.executionGeneration),
                    ),
                  )
                  .for("update")
                  .limit(1);
                if (!coordinator) throw new McpToolError("stale agent execution generation");
                await associateWireframeReferencesInTransaction(rawTx, {
                  kind: "author_controlled_wireframe_text",
                  markdown: input.request.summary,
                  taskId: input.taskId,
                  actor: { kind: "agent" },
                });
                // Asked again under the lock, and before the budget closure below: a
                // finding can arrive between the authorization pass and this commit.
                await assertFindingDecisionsSettled(tx, { taskId: input.taskId, kind: "result" });
                const policy = await resolveResultPolicy(tx, input.taskId);
                committedPolicy = policy;
                validateResultRequest(input.request);
                await assertRepositoryObservationCurrent(tx, {
                  taskId: input.taskId,
                  task,
                  coordinator,
                  policy,
                  repository: input.repository,
                  expectedCycle: state.cycle,
                });
                // The artifact check above cannot see a reset: a signal reporting one
                // writes no commit artifact, so the latest artifact still reads clean.
                const repository = input.repository
                  ? await settleRepositoryFence(tx, {
                      taskId: input.taskId,
                      coordinatorAgentId: input.coordinatorAgentId,
                      repository: input.repository,
                    })
                  : null;

                const [open] = await tx
                  .select()
                  .from(taskResults)
                  .where(and(eq(taskResults.taskId, input.taskId), eq(taskResults.state, "open")))
                  .for("update")
                  .limit(1);
                if (open && open.cycle !== state.cycle) {
                  throw new McpToolError("an open Result belongs to another task cycle");
                }
                let currentAttempt: typeof resultAttempts.$inferSelect | undefined;
                let repairOwner: RecordedResultDocumentRepair | null = null;
                // The merged attempt a post-merge memory repair replaces; its documents carry.
                let repairCarrySource: { id: string; attemptNumber: number } | undefined;
                if (open?.currentAttemptId) {
                  [currentAttempt] = await tx
                    .select()
                    .from(resultAttempts)
                    .where(eq(resultAttempts.id, open.currentAttemptId))
                    .for("update")
                    .limit(1);
                  if (!attemptAdmitsResubmission(currentAttempt?.state)) {
                    throw new McpToolError("the current Result attempt is still active");
                  }
                  repairOwner = await loadRecordedResultDocumentRepair(tx, {
                    taskId: input.taskId,
                    attemptId: currentAttempt.id,
                  });
                } else {
                  repairOwner =
                    (
                      await loadPostmergeResultDocumentRepairForCurrentCycle(tx, {
                        taskId: input.taskId,
                        expectedCycle: state.cycle,
                      })
                    )?.repair ?? null;
                  if (
                    repairOwner &&
                    (await postmergeRepairCarriesDocuments(tx, task, repairOwner.payload))
                  ) {
                    [repairCarrySource] = await tx
                      .select({
                        id: resultAttempts.id,
                        attemptNumber: resultAttempts.attemptNumber,
                      })
                      .from(resultAttempts)
                      .where(
                        and(
                          eq(resultAttempts.id, repairOwner.payload.attemptId),
                          eq(resultAttempts.taskId, input.taskId),
                        ),
                      )
                      .limit(1);
                  }
                }
                const validationBudget = await validationBudgetState(tx, {
                  taskId: input.taskId,
                  kind: "result",
                  effort: task.validationEffort,
                  offset: task.resultValidationPassOffset,
                });
                if (
                  currentAttempt &&
                  task.kind !== "goal" &&
                  validationBudget.budget > 0 &&
                  validationBudget.exhausted
                ) {
                  const closedFindings = await closeOrdinaryFindingsForBudgetExhaustion(tx, {
                    taskId: input.taskId,
                    target: { targetKind: "result", attemptId: currentAttempt.id },
                    commandId: `${input.request.commandId}:validation-budget-exhausted`,
                  });
                  if (closedFindings.length > 0) sources.add("validations");
                }
                if (task.kind !== "goal") {
                  const cappedFindings = await closeCappedUserLineages(tx, {
                    taskId: input.taskId,
                    kind: "result",
                    commandId: `${input.request.commandId}:user-lineage-capped`,
                  });
                  if (cappedFindings.length > 0) sources.add("validations");
                }

                let result = open;
                if (!result) {
                  const serial = await allocateTaskOwnedProjectSerial(tx, input.taskId, "result");
                  const resultId = ulid();
                  [result] = await tx
                    .insert(taskResults)
                    .values({
                      id: resultId,
                      projectId: input.projectId,
                      taskId: input.taskId,
                      cycle: state.cycle,
                      number: serial.number,
                    })
                    .returning();
                }
                if (!result) throw new McpToolError("could not create Result");
                const attemptId = ulid();
                const attemptNumber = (currentAttempt?.attemptNumber ?? 0) + 1;
                const [answeredReview] = currentAttempt
                  ? await tx
                      .select({ id: resultReviews.id })
                      .from(resultReviews)
                      .where(
                        and(
                          eq(resultReviews.attemptId, currentAttempt.id),
                          eq(resultReviews.decision, "changes_requested"),
                          task.goalTaskId === null
                            ? isNull(resultReviews.owningGoalTaskId)
                            : eq(resultReviews.owningGoalTaskId, task.goalTaskId),
                          eq(resultReviews.state, "committed"),
                        ),
                      )
                      .orderBy(desc(resultReviews.createdAt), desc(resultReviews.id))
                      .limit(1)
                  : [];
                await tx.insert(resultAttempts).values({
                  id: attemptId,
                  projectId: input.projectId,
                  taskId: input.taskId,
                  resultId: result.id,
                  cycle: state.cycle,
                  attemptNumber,
                  coordinatorAgentId: input.coordinatorAgentId,
                  commandId: input.request.commandId,
                  summary: input.request.summary.trim(),
                  requestHash,
                  validationRequired: false,
                  answeredReviewId: answeredReview?.id,
                });
                const carrySource = currentAttempt ?? repairCarrySource;
                const repairUnresolvedProposalIds = repairOwner
                  ? await recordedRepairUnresolvedProposalIds(tx, repairOwner)
                  : [];
                const items = await collectResultItems(tx, {
                  projectId: input.projectId,
                  taskId: input.taskId,
                  attemptId,
                  policy,
                  include: input.request.include,
                  exclude: input.request.exclude ?? [],
                  previousAttempt: carrySource
                    ? {
                        id: carrySource.id,
                        attemptNumber: carrySource.attemptNumber,
                        repairUnresolvedProposalIds,
                      }
                    : null,
                  repository,
                  expectedCycle: state.cycle,
                });
                if (repairOwner) {
                  const repairProposalIds = [
                    ...repairOwner.payload.confirmedProposalIds,
                    ...repairUnresolvedProposalIds,
                  ];
                  const repairProposals =
                    repairProposalIds.length === 0
                      ? []
                      : await tx
                          .select({
                            id: documentProposals.id,
                            documentId: documentProposals.documentId,
                          })
                          .from(documentProposals)
                          .where(inArray(documentProposals.id, repairProposalIds));
                  const replacementDocumentIds = new Set(
                    items.flatMap((item) =>
                      item.registeredType === "document_proposal" && item.documentId
                        ? [item.documentId]
                        : [],
                    ),
                  );
                  const confirmedIds = new Set(repairOwner.payload.confirmedProposalIds);
                  const unresolvedIds = new Set(repairUnresolvedProposalIds);
                  const confirmed = repairProposals.filter((proposal) =>
                    confirmedIds.has(proposal.id),
                  );
                  const unresolved = repairProposals.filter((proposal) =>
                    unresolvedIds.has(proposal.id),
                  );
                  if (
                    unresolved.length !== repairUnresolvedProposalIds.length ||
                    unresolved.some((proposal) => !replacementDocumentIds.has(proposal.documentId))
                  ) {
                    throw new McpToolError(
                      "a document repair Result must replace every unresolved document proposal",
                    );
                  }
                  if (
                    confirmed.some((proposal) => replacementDocumentIds.has(proposal.documentId))
                  ) {
                    throw new McpToolError(
                      "a document repair Result cannot resend a confirmed provider document write",
                    );
                  }
                }
                if (items.length > 0) {
                  await tx.insert(resultItems).values(items);
                  sources.add("result_items");
                }
                await tx
                  .update(taskResults)
                  .set({ currentAttemptId: attemptId, updatedAt: new Date() })
                  .where(and(eq(taskResults.id, result.id), eq(taskResults.state, "open")));
                await armProviderMergeRepair(tx, { taskId: input.taskId });
                await resolveStaleMergeNotificationsForTask(rawTx, input.taskId);
                const publishIntent = await loadResultPublishIntent(tx, {
                  taskId: input.taskId,
                  resultId: result.id,
                  attemptId,
                });
                const priorOwnerIds = await readLifecycleOwnerIds(tx, input.taskId, state.cycle);
                const ownerSnapshot = {
                  ...priorOwnerIds,
                  currentResultId: result.id,
                  currentResultAttemptId: attemptId,
                  activeResultValidationRoundId: null,
                };
                const submitted = await appendAndProjectTaskLifecycle(rawTx, {
                  taskId: input.taskId,
                  dedupeKey: `result-submit:${String(state.cycle)}:${input.request.commandId}`,
                  previousLifecycleEventId: state.lastLifecycleEventId,
                  source: "agent",
                  payload: {
                    type: "ResultSubmitted",
                    cycle: state.cycle,
                    resultId: result.id,
                    attemptId,
                  },
                  lockOwners: () => Promise.resolve(ownerSnapshot),
                  onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
                });
                if (!submitted.applied) throw new McpToolError("Result submission owner is stale");
                // The transcript's copy of the submission: the card renders from this
                // row, joined live with the attempt's review state by the row. Replays
                // return above, but the per-attempt dedupe key keeps a re-run insert
                // from ever doubling the card.
                const submissionCard = await insertTaskEventRowIfAbsent(tx, {
                  taskId: input.taskId,
                  agentId: input.coordinatorAgentId,
                  eventType: "ResultAttemptSubmitted",
                  source: "agent",
                  payload: {
                    type: "ResultAttemptSubmitted",
                    resultId: result.id,
                    attemptId,
                    summary: input.request.summary,
                  },
                  dedupeKey: `result-attempt-card:${attemptId}`,
                });
                submissionCardEvent = submissionCard.row;
                const assessment = await appendAndProjectTaskLifecycle(rawTx, {
                  taskId: input.taskId,
                  dedupeKey: `result-assessment:${attemptId}`,
                  previousLifecycleEventId: submitted.event.id,
                  source: "agent",
                  payload: {
                    type: "TaskAssessmentStarted",
                    cycle: state.cycle,
                    resultId: result.id,
                  },
                  lockOwners: () => Promise.resolve(ownerSnapshot),
                  onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
                });
                if (!assessment.applied) throw new McpToolError("Result assessment owner is stale");
                let lifecycleHead = assessment.event.id;
                const target = {
                  kind: "result" as const,
                  taskId: input.taskId,
                  resultId: result.id,
                  attemptId,
                };
                const validationPasses = (await planPassesForTarget(tx, target)).filter(
                  (pass) => pass.purpose === "reverify" || policy.validationDispatchable,
                );
                const validationRequired = validationPasses.length > 0;
                await tx
                  .update(resultAttempts)
                  .set({ validationRequired })
                  .where(eq(resultAttempts.id, attemptId));
                committedPolicy = {
                  ...policy,
                  validationRequired,
                  validationDispatchable: validationRequired,
                };
                // A solo validator reviews the coordinator's memory edits, and the
                // owed review dream makes most of them: quiescence runs the dream,
                // then `openDeferredResultValidationRound` opens the round.
                const roundDeferred =
                  validationRequired &&
                  (await resultRoundWaitsForReviewDream(tx, {
                    taskId: input.taskId,
                    coordinatorAgentId: input.coordinatorAgentId,
                  }));
                if (validationRequired && !roundDeferred) {
                  const opened = await openRound(
                    tx,
                    {
                      target,
                      requester: { kind: "system", validatorOwnerTaskId: input.taskId },
                      passes: validationPasses,
                      commandId: `${input.request.commandId}:validation-round`,
                    },
                    enclosedValidationEntityPublication(sources),
                  );
                  armedValidatorSpawns.push(...opened.armedSpawns);
                  validatorAssignmentEvents.push(...opened.assignmentEvents);
                } else if (!validationRequired) {
                  const ready = await appendAndProjectTaskLifecycle(rawTx, {
                    taskId: input.taskId,
                    dedupeKey: `result-ready:${attemptId}`,
                    previousLifecycleEventId: lifecycleHead,
                    source: "system",
                    payload: {
                      type: "ResultReadyForReview",
                      cycle: state.cycle,
                      resultId: result.id,
                      attemptId,
                    },
                    lockOwners: () => Promise.resolve(ownerSnapshot),
                    onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
                  });
                  if (!ready.applied) throw new McpToolError("Result review owner is stale");
                  lifecycleHead = ready.event.id;
                  if (publishIntent) {
                    const requested = await appendAndProjectTaskLifecycle(rawTx, {
                      taskId: input.taskId,
                      dedupeKey: `result-publication-requested:${attemptId}`,
                      previousLifecycleEventId: lifecycleHead,
                      source: "system",
                      payload: {
                        type: "ResultPublicationRequested",
                        cycle: state.cycle,
                        resultId: result.id,
                        attemptId,
                        itemId: publishIntent.payload.primaryItemId,
                      },
                      lockOwners: () => Promise.resolve(ownerSnapshot),
                      onApplied: () =>
                        Promise.resolve({ value: undefined, taskViewsChanged: true }),
                    });
                    if (!requested.applied)
                      throw new McpToolError("Result publication owner is stale");
                    lifecycleHead = requested.event.id;
                    await armLifecycleEffects(
                      rawTx,
                      {
                        taskId: input.taskId,
                        lifecycleEventId: requested.event.id,
                        originCycle: state.cycle,
                      },
                      preallocateEffectIntents([
                        input.publicationDelaySeconds === undefined
                          ? publishIntent
                          : { ...publishIntent, delaySeconds: input.publicationDelaySeconds },
                      ]),
                    );
                  }
                }
                if (priorOwnerIds.activeResultValidationRoundId !== null) {
                  sources.add("validations");
                  await tx
                    .update(validations)
                    .set({ reservedRuntimeId: null })
                    .where(
                      and(
                        eq(validations.roundId, priorOwnerIds.activeResultValidationRoundId),
                        eq(validations.taskId, input.taskId),
                      ),
                    );
                }
                await armResultNotice(rawTx, { attemptId });
                if (validationRequired && !roundDeferred) {
                  await armLifecycleEffects(
                    rawTx,
                    {
                      taskId: input.taskId,
                      lifecycleEventId: assessment.event.id,
                      originCycle: state.cycle,
                    },
                    preallocateEffectIntents([
                      {
                        kind: "automatic_validation_kick",
                        target: attemptId,
                        payload: { ownerKind: "result", resultId: result.id, attemptId },
                      },
                    ]),
                  );
                }
                await assertNoMemoryConflicts(tx, input.taskId);
                let terminalOwnsCard = false;
                if (!validationRequired) {
                  const [commitArtifact] = await tx
                    .select({ id: artifacts.id })
                    .from(artifacts)
                    .where(and(eq(artifacts.taskId, input.taskId), eq(artifacts.type, "commit")))
                    .limit(1);
                  if (resultPolicyRequiresAtomicAutoAccept(policy) && !commitArtifact) {
                    sources.add("result_reviews");
                    await cancelTaskCardMutation(rawTx, card);
                    terminalOwnsCard = true;
                    const accepted = await acceptResultAttemptInTransaction(rawTx, {
                      taskId: input.taskId,
                      resultId: result.id,
                      attemptId,
                      actor: { kind: "system", ingress: "mcp_agent" },
                      decision: "accept",
                      commandId: `result-auto-accept:${attemptId}`,
                    });
                    if ("kind" in accepted) terminalOwnsCard = false;
                  }
                }
                if (!terminalOwnsCard) {
                  await tx
                    .update(tasks)
                    .set({ updatedAt: dbNow() })
                    .where(eq(tasks.id, input.taskId));
                }
                if (repository && task.remoteId) {
                  const { admitEvidence, retirePinnedRequests } =
                    await import("@/server/integrations/forge/ci-demand");
                  await retirePinnedRequests(rawTx, input.taskId);
                  await admitEvidence(rawTx, {
                    taskId: input.taskId,
                    attemptId,
                    sha: repository.headSha,
                  });
                }
                if (repository && !task.remoteId)
                  await demandResultCi(rawTx, {
                    projectId: input.projectId,
                    taskId: input.taskId,
                    attemptId,
                    sha: repository.headSha,
                    ...(repository.prNumber ? { prNumber: repository.prNumber } : {}),
                  });
                return {
                  attemptId,
                  replayed: false,
                  submissionCardEvent,
                  armedSpawns: armedValidatorSpawns,
                  assignmentEvents: validatorAssignmentEvents,
                };
              })();
              if (!value.replayed) {
                sources.add("reducer");
                sources.add("task_results");
                sources.add("result_attempts");
                sources.add("tasks.updated_at");
                sources.add("task_effects");
              }
              return { value, sources };
            }),
          );
        });
      }),
    ),
  );
  const entitySettlement = await publication.publish();
  for (const assignment of committed.assignmentEvents) {
    await publishInsertedTaskEvent(db, assignment);
  }
  if (committed.submissionCardEvent) {
    await publishInsertedTaskEvent(db, committed.submissionCardEvent);
  }
  await publishAndDispatchArmedSpawns(db, committed.armedSpawns);
  const view = await loadResultAttemptView(db, {
    taskId: input.taskId,
    attemptId: committed.attemptId,
    validationRequired: committedPolicy.validationRequired,
  });
  if (!committed.replayed && entitySettlement) {
    await publishCommittedTaskMutation(db, {
      settlement: entitySettlement,
      taskId: input.taskId,
      signals: [{ tag: "taskChanged" }],
      slices: ["results"],
    });
  }
  if (!input.suppressGoalNotice) {
    await maybeNotifyGoalieOfResultAttempt(db, {
      taskId: input.taskId,
      attemptId: committed.attemptId,
    });
  }
  return view;
}
