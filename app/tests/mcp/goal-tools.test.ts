import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { agentDataRemovals } from "@/server/db/schema";
import { fixtureCodePin } from "../helpers/fixtures";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { RuntimeGitProvider } from "@/server/git/provider";
import {
  fixtureGitProbe,
  seedVerifiedGitAgents,
  seedVerifiedGitCoordinator,
  seedVerifiedGitTaskAgents,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  grantDocumentAttachmentAsHuman,
  resolveAuthorizedDocumentReadTarget,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { mcpAskChild } from "@/server/engine/ask-child";
import { mcpAskUser } from "@/server/engine/todo-create";
import { mcpCreateTodo } from "@/server/engine/todos";
import * as findingPacket from "@/server/engine/goal-child-finding-packet";
import { assertRefReadableInTransaction } from "@/server/engine/ref-read-scope";
import {
  activeDocumentTaskAttachmentSql,
  activeTaskAttachmentSql,
} from "@/server/db/task-attachment-rows";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { IDLE_TTL_STOP_REASON } from "@/server/engine/idle-agent-rest";
import {
  createDocumentAsHuman,
  promoteDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { RESULT_ACCEPT_PENDING_MESSAGE } from "@/server/engine/messages";
import {
  seedPendingDecisionFinding,
  decideOpenFindingsAsCoordinator,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";
import {
  childStatusEffects,
  scaffoldCollabChildAdmission,
  seedTaskOwners,
  updateTaskPolicy,
  buildMcpSession,
  createValidatorTopology,
  makeWorkerValidator,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  drainAllResultInputInvalidationIntents,
  seedSubmittedResult,
  seedGoalChildResultAtAttemptFive,
  seedSubmittedGoalChildResult as seedSubmittedGoalChildResultFixture,
  seedSubmittedResultV2,
} from "../helpers/result-fixtures";
import {
  mcpAcceptCollabChild,
  mcpCancelCollabChild,
  mcpRequestCollabChildChanges,
  mcpListCollabChildren,
  mcpSetCollabProgress,
  COLLAB_PROGRESS_COMPLETE_NEXT,
  mcpCollabFindingDecision,
  mcpCreateCollabChild,
  mcpUpdateCollabChild,
  prelockCollabChildCreation,
} from "@/server/engine/collab-child-tools";
import {
  projectLinks,
  members,
  agents,
  artifacts,
  events,
  taskAttachments,
  findingDecisions,
  goalChildBranchHeads,
  goalDocumentHeads,
  memoryKinds,
  memoryStages,
  documentProposals,
  documentRevisions,
  documents,
  pendingAgentInputs,
  pendingInputCancellations,
  plans,
  projects,
  runtimes,
  resultAttempts,
  resultMemberMergeCommands,
  resultItems,
  resultReviews,
  taskResults,
  taskDormantEpisodeOwners,
  taskEffects,
  taskCardChanges,
  taskStates,
  tasks,
  todos,
  userTaskSeen,
  validationFindings,
  validationRounds,
  validations,
  workflowRoles,
  workflows,
  taskChildAdmissions,
} from "@/server/db/schema";
import { applyUiPrefsPatch } from "@/server/ui/ui-prefs";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
import { readTaskText, readWorkflowText } from "../helpers/mcp-text";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { observeCreation } from "../helpers/creation-publication";
import { publicErrorMessage } from "@/server/public-error";
import { withTaskExecutionPolicy, taskPolicyForIdentity } from "@/lib/task-policy";
import { commitResultSubmission } from "@/server/engine/results/submission";
import {
  runSendBoundary,
  checkedSpyOn,
  acceptRuntimeCommand,
} from "../helpers/runtime-command-mocks";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  raiseTestMergeBlockedNotification,
  subscribeTestNotifications,
  notificationRow,
} from "../helpers/notifications";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import {
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatTaskRef,
  formatValidationFindingRef,
  parseUncRef,
} from "@/lib/unc-ref";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { markTaskSeen } from "@/server/trpc/routers/task-seen";
import { isDraftUnseen } from "@/lib/task-unseen";
import { and, asc, desc, eq, inArray, like, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { z } from "zod";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import type {
  RunMutationTool,
  RunRuntimeIoMutationTool,
  ToolRegistrar,
} from "@/server/mcp/register-tools";
import { registerGoalieTools } from "@/server/mcp/tools/goalie";
import { registerMcpTools } from "@/server/mcp/register-tools";
import type { JsonValue } from "@/lib/json-value";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { handleMcpRequest } from "@/server/mcp/handler";
import {
  mcpCancelGoalChild as mcpCancelGoalChildExact,
  mcpAccept,
  mcpAcceptResult as mcpAcceptResultExact,
  mcpCreateGoalChild,
  mcpRequestChanges,
  mcpFindingDecision,
  mcpRequestValidation,
  mcpPromoteTaskToBacklog as mcpPromoteTaskToBacklogExact,
  mcpSetTaskProgress as mcpSetTaskProgressExact,
  GOAL_PROGRESS_COMPLETE_NEXT,
  mcpUpdateChild,
  mcpPromoteCollabDraftToBacklog,
} from "@/server/engine/goal-tools";
import { childConfigKey } from "@/lib/child-workflow-keys";
import {
  mcpSubmitPlan,
  preCreateWorkflowAgents,
  recordPlanApproval,
  recordPlanRejection,
  releaseApprovedPlan,
} from "@/server/engine/plan";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createTestRuntime,
  connectTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { resolveTaskState } from "@/server/task-state/resolve";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { readTaskStatus } from "../helpers/task-lifecycle";
import {
  connectReplacementRuntime,
  REPLACEMENT_SNAPSHOT_BRANCH,
  REPLACEMENT_SNAPSHOT_HEAD,
  seedReplacementFindingSet,
  seedReplacementResultValidation,
} from "../helpers/replacement-goal-child";
import {
  freezeGoalChildWriter,
  recordGoalChildBranchHead,
  type GoalReviewAuthority,
} from "@/server/engine/results/goal-branch-head";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { rebuildAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import { requestGoalChildResultChanges } from "@/server/engine/results/review";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { completeValidationPass } from "@/server/engine/validation";
import { openPlannedReverification } from "../helpers/planned-reverification";
import { decideFinding, reportFinding, updateFinding } from "@/server/engine/findings";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import {
  formatGoalAgentCapRefusal,
  formatGoalReopenedResultClosedMessage,
  renderGoalChildFindingPacket,
} from "@/server/engine/messages";
import { RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE } from "@/lib/result-command-attempt";
import { liveGoalAgentIds } from "@/server/engine/goal-validator-instances";
import { wave1TaskRetentionUnpinnedSql } from "@/server/db/wave1-deletion";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { flushBackgroundWork } from "@/server/engine/background";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { listLinkedDevTargets } from "@/server/engine/linked-dev-targets";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";
import { insertCreatedDraft, scaffoldDevTaskHandoff } from "../helpers/dev-task";
import { mcpCancelCollabDraft } from "@/server/engine/collab-drafts";
import { collabDraftCancellationCanvasPrelock } from "@/server/mcp/cancellation-prelock";
import { isGoalOwnedDescendant } from "@/server/engine/goal-ownership";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import * as terminalLease from "@/server/task-state/terminal-lease";
import * as routedTaskStart from "@/server/engine/routed-task-start";
import * as terminalTransition from "@/server/engine/close-transition";
import * as coordinatorStartConfig from "@/server/engine/coordinator-start-config";
import * as runtimeCommands from "@/server/runtime/commands";
import * as runtimeConnection from "@/server/runtime/connection";
import * as lifecycle from "@/server/engine/lifecycle";

/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */

beforeEach(() => {
  process.env.VITEST = "true";
});

function readChildEffects(db: TestDb, taskId: string) {
  return db
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.taskId, taskId))
    .orderBy(taskEffects.id);
}

async function seedSubmittedGoalChildResult(db: TestDb, taskId: string) {
  const result = await seedSubmittedGoalChildResultFixture(db, taskId);
  const [task] = await db
    .select({ projectId: tasks.projectId, goalTaskId: tasks.goalTaskId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (!task?.goalTaskId) throw new Error("goal child fixture missing");
  const roundId = ulid();
  const validationId = ulid();
  const serial = await allocateTaskOwnedProjectSerial(db, taskId, "validation");
  await db.insert(validationRounds).values({
    id: roundId,
    projectId: task.projectId,
    taskId,
    targetKind: "result",
    resultId: result.result_id,
    attemptId: result.attempt_id,
    status: "settled",
    settlementReason: "test goalie review",
    settledAt: new Date(),
  });
  await db.insert(validations).values({
    id: validationId,
    projectId: serial.projectId,
    number: serial.number,
    taskId,
    roundId,
    attemptId: result.attempt_id,
    kind: "result",
    status: "completed",
    result: "test goalie review complete",
    requesterKind: "goalie",
    requesterTaskId: task.goalTaskId,
    completedAt: new Date(),
  });
  return result;
}

async function appendChildLifecycle(
  db: TestDb,
  taskId: string,
  dedupeKey: string,
  payload: Parameters<typeof appendAndProjectTaskLifecycle>[1]["payload"],
) {
  await db.transaction(async (tx) => {
    const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
    await appendAndProjectTaskLifecycle(tx, {
      taskId,
      source: "system",
      dedupeKey,
      previousLifecycleEventId: state?.lastLifecycleEventId ?? null,
      payload,
    });
  });
}

/** Park the child the way the dormancy sweep commits it, without the sweep's dream sequencing. */
async function parkChildDormant(db: TestDb, taskId: string, phase: "execute" | "assess") {
  await appendChildLifecycle(db, taskId, `test:child-dormant:${phase}`, {
    type: "TaskBecameDormant",
    cycle: 1,
    phase,
  });
  await db.update(tasks).set({ dormantReleasedAt: new Date() }).where(eq(tasks.id, taskId));
  expect(
    await db
      .select({ returnPhase: taskDormantEpisodeOwners.returnPhase })
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, taskId)),
  ).toEqual([{ returnPhase: phase }]);
}

async function resultAttemptRefFor(db: TestDb, projectSlug: string, attemptId: string) {
  const [row] = await db
    .select({ resultNumber: taskResults.number, attemptNumber: resultAttempts.attemptNumber })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(eq(resultAttempts.id, attemptId));
  if (!row) throw new Error("Result attempt fixture missing");
  return formatResultAttemptRef(projectSlug, row.resultNumber, row.attemptNumber);
}

async function addResultFinding(
  db: TestDb,
  input: {
    taskId: string;
    attemptId: string;
    decision?: "wont_fix" | "fix" | "answer";
    decisionStatus?: "pending" | "resolved";
  },
) {
  const [validation] = await db
    .select({ id: validations.id, projectId: validations.projectId })
    .from(validations)
    .where(and(eq(validations.taskId, input.taskId), eq(validations.attemptId, input.attemptId)))
    .limit(1);
  if (!validation) throw new Error("validation fixture missing");
  const id = ulid();
  await db.insert(validationFindings).values({
    id,
    projectId: validation.projectId,
    validationId: validation.id,
    lineageRootFindingId: id,
    attemptId: input.attemptId,
    position: 0,
    severity: "MAJOR",
    title: "Goalie decision required",
    status: "open",
    decision: input.decision,
    decisionStatus: input.decisionStatus ?? "resolved",
    proposal: input.decision === "wont_fix" ? "Child disputes this finding" : "Approve scope",
  });
  return id;
}

async function prepareCappedReplacementSource(db: TestDb, s: ScaffoldResult) {
  const childId = await insertChild(db, s, {
    number: 20,
    status: "review",
    goalTaskId: s.taskId,
    withCoordinator: true,
  });
  const result = await seedGoalChildResultAtAttemptFive(db, childId, {
    snapshotBranch: REPLACEMENT_SNAPSHOT_BRANCH,
    snapshotHeadSha: REPLACEMENT_SNAPSHOT_HEAD,
  });
  for (const attemptId of result.attempt_ids) {
    await seedReplacementResultValidation(db, s, childId, result, attemptId);
  }
  const { runtimeId } = await connectReplacementRuntime(db, s, childId);
  return {
    childId,
    result,
    runtimeId,
  };
}

async function addOpenReplacementFinding(
  db: TestDb,
  input: {
    taskId: string;
    attemptId: string;
    position: number;
    decision: "fix" | "answer" | "reject" | "wont_fix" | null;
    decisionStatus?: "none" | "pending" | "resolved";
    title?: string;
    detail?: string;
  },
) {
  const [validation] = await db
    .select({ id: validations.id, projectId: validations.projectId })
    .from(validations)
    .where(and(eq(validations.taskId, input.taskId), eq(validations.attemptId, input.attemptId)))
    .limit(1);
  if (!validation) throw new Error("replacement finding validation fixture missing");
  const id = ulid();
  await db.insert(validationFindings).values({
    id,
    projectId: validation.projectId,
    validationId: validation.id,
    lineageRootFindingId: id,
    attemptId: input.attemptId,
    position: input.position,
    severity: input.position === 0 ? "BLOCKER" : "MAJOR",
    title: input.title ?? `Replacement finding ${String(input.position + 1)}`,
    detail: input.detail ?? `Detail ${String(input.position + 1)}`,
    status: "open",
    decision: input.decision,
    decisionStatus: input.decisionStatus ?? "resolved",
    authorizedChange: input.decision === "answer" ? "Keep the approved response shape." : null,
  });
  return id;
}

async function replacementAdmissionSnapshot(db: TestDb, projectId: string) {
  return {
    tasks: await db
      .select({ id: tasks.id, replacementSourceAttemptId: tasks.replacementSourceAttemptId })
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .orderBy(tasks.id),
    findings: await db
      .select({ id: validationFindings.id, carriedToTaskId: validationFindings.carriedToTaskId })
      .from(validationFindings)
      .where(eq(validationFindings.projectId, projectId))
      .orderBy(validationFindings.id),
    artifacts: await db.select({ id: artifacts.id }).from(artifacts).orderBy(artifacts.id),
  };
}

async function exactStateWitness(db: TestDb, taskId: string) {
  const state = await resolveTaskState(db, taskId);
  if (state === null) throw new Error("missing test task state");
  return { expected_revision: state.revision, expected_cycle: state.cycle };
}

async function exactChildWitness(db: TestDb, session: ResolvedMcpSession, taskWire: string) {
  const ref = parseUncRef(taskWire);
  if (ref?.kind !== "task" || ref.projectSlug !== session.projectSlug) {
    throw new Error("invalid test child ref");
  }
  const number = ref.taskNumber;
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, number)))
    .limit(1);
  if (task === undefined) throw new Error("missing test child");
  const [related] =
    task.relatedTaskId === null
      ? []
      : await db
          .select({ number: tasks.number })
          .from(tasks)
          .where(eq(tasks.id, task.relatedTaskId));
  return {
    ...(await exactStateWitness(db, task.id)),
    expected_goal_task_id:
      related === undefined ? null : formatTaskRef(session.projectSlug, related.number),
  };
}

async function exactChildRelation(db: TestDb, session: ResolvedMcpSession, taskWire: string) {
  const witness = await exactChildWitness(db, session, taskWire);
  return { expected_goal_task_id: witness.expected_goal_task_id };
}

async function freezeGoalChildWriterForLineageTest(
  db: TestDb,
  input: {
    taskId: string;
    reviewOwner: { kind: "result_attempt" | "code_validation" | "pr_artifact"; id: string };
    goalReviewAuthority: GoalReviewAuthority;
  },
) {
  const freezeToken = `lineage-test:${input.reviewOwner.kind}:${input.reviewOwner.id}`;
  const [coordinator] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
  if (!coordinator) throw new Error("missing child coordinator");
  const [frozen] =
    coordinator.goalAcceptanceFreezeToken === freezeToken &&
    coordinator.goalAcceptanceFreezeStopConfirmedAt !== null
      ? [coordinator]
      : await db
          .update(agents)
          .set({
            state: "unknown",
            executionGeneration: coordinator.executionGeneration,
            goalAcceptanceFreezeToken: freezeToken,
            goalAcceptanceFreezeStopConfirmedAt: new Date(),
          })
          .where(eq(agents.id, coordinator.id))
          .returning();
  if (!frozen) throw new Error("failed to freeze child coordinator");
  return {
    coordinatorAgentId: frozen.id,
    executionGeneration: frozen.executionGeneration,
    branch: frozen.branchName,
    freezeToken,
  };
}

/**
 * A goal child whose coordinator is live on a connected runtime, with
 * StopAgent ACKed by a fake runtime that runs the dispatch-boundary write.
 */
async function seedLiveChildWriter(db: TestDb) {
  const { s, session } = await makeGoal(db);
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
  });
  const childId = await insertChild(db, s, {
    number: 2,
    status: "review",
    goalTaskId: s.taskId,
    withCoordinator: true,
  });
  const result = await seedSubmittedGoalChildResult(db, childId);
  const [childCoordinator] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
  if (!childCoordinator) throw new Error("missing child coordinator");
  const incarnation = "00000000-0000-4000-8000-00000000067c";
  await db
    .update(agents)
    .set({
      runtimeId,
      executionGeneration: 1,
      turnIncarnationId: incarnation,
      state: "working",
      pid: 682,
      turnEpoch: 1,
    })
    .where(eq(agents.id, childCoordinator.id));
  await seedAgentLifecycleProjection(db, childCoordinator.id);
  const [goalie] = await db
    .select({
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .where(eq(agents.id, session.agentId));
  if (!goalie) throw new Error("missing goalie");
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: "test-connection",
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  vi.spyOn(runtimeConnection, "localReadySessions").mockReturnValue([
    { runtimeId, connectionId: "test-connection", activeConnectionSeq: 1 },
  ]);
  vi.spyOn(runtimeConnection, "authorityForRuntime").mockReturnValue({
    runtimeId,
    connectionId: "test-connection",
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (fencedDb: TestDb, fn: (tx: unknown) => Promise<unknown>) =>
      fencedDb.transaction(fn),
  } as never);
  const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
    async (...args: unknown[]) => {
      await (args[5] as (() => Promise<void>) | undefined)?.();
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: String(args[4]),
        accepted: true,
      } as never;
    },
  );
  const appendExactExit = async () => {
    const [owner] = await db
      .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
      .from(agents)
      .where(eq(agents.id, childCoordinator.id));
    const exit = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: childId,
        agentId: childCoordinator.id,
        dedupeKey: `test:goal-freeze-late-exit:${childId}`,
        previousLifecycleEventId: owner?.lastLifecycleEventId ?? null,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: childCoordinator.id,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    if (!exit.applied) throw new Error("exact exit was not applied");
  };
  const stopEffects = () =>
    db
      .select({ state: taskEffects.state, attemptState: taskEffects.attemptState })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, childId), eq(taskEffects.effectKind, "runtime_stop")));
  const freezeInput = {
    taskId: childId,
    projectId: s.projectId,
    reviewOwner: { kind: "result_attempt" as const, id: result.attempt_id },
    goalReviewAuthority: {
      goalTaskId: s.taskId,
      goalieAgentId: session.agentId,
      ...goalie,
      resultId: result.result_id,
      attemptId: result.attempt_id,
    },
  };
  return { session, childId, childCoordinator, send, appendExactExit, stopEffects, freezeInput };
}

async function mcpSetTaskProgress(
  db: TestDb,
  session: ResolvedMcpSession,
  input: { pct: number; note: string },
) {
  if (session.scopeTaskId === null) {
    return mcpSetTaskProgressExact(db, session, {
      ...input,
      ...(await exactStateWitness(db, session.taskId)),
    });
  }
  return mcpSetTaskProgressExact(db, session, {
    ...input,
    ...(await exactStateWitness(db, session.scopeTaskId)),
  });
}

async function mcpCancelGoalChild(
  db: TestDb,
  session: ResolvedMcpSession,
  input: { task_id: string },
) {
  if (!session.isGoalie) {
    return mcpCancelGoalChildExact(db, session, {
      ...input,
      expected_revision: 1,
      expected_cycle: 1,
      expected_goal_task_id: null,
    });
  }
  return mcpCancelGoalChildExact(db, session, {
    ...input,
    ...(await exactChildWitness(db, session, input.task_id)),
  });
}

async function mcpPromoteTaskToBacklog(
  db: TestDb,
  session: ResolvedMcpSession,
  input: { task_id: string; reason?: string },
) {
  if (!session.isGoalie) {
    return mcpPromoteTaskToBacklogExact(db, session, {
      ...input,
      expected_revision: 1,
      expected_cycle: 1,
      expected_goal_task_id: null,
    });
  }
  return mcpPromoteTaskToBacklogExact(db, session, {
    ...input,
    ...(await exactChildWitness(db, session, input.task_id)),
  });
}

async function mcpAcceptResult(
  db: TestDb,
  session: ResolvedMcpSession,
  input: { task_id: string; merge_commit_sha: string },
) {
  const taskRef = parseUncRef(input.task_id);
  if (taskRef?.kind !== "task") throw new Error("invalid test child ref");
  const number = taskRef.taskNumber;
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, number)));
  if (!task) throw new Error("missing test child");
  const state = await resolveTaskState(db, task.id);
  let result;
  if (state?.phase === "closed") {
    result = {
      attempt_ref: formatResultAttemptRef(session.projectSlug, 2_000_000_000, 1),
      owner_ref: formatResultAttemptRef(session.projectSlug, 2_000_000_000, 1),
    };
  } else if (state?.deliverableReviewOwner?.kind === "result_attempt") {
    const [attempt] = await db
      .select({ resultNumber: taskResults.number, attemptNumber: resultAttempts.attemptNumber })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(eq(resultAttempts.id, state.deliverableReviewOwner.id))
      .limit(1);
    if (!attempt) throw new Error("missing current Result attempt");
    const attemptRef = formatResultAttemptRef(
      session.projectSlug,
      attempt.resultNumber,
      attempt.attemptNumber,
    );
    result = {
      attempt_ref: attemptRef,
      owner_ref: attemptRef,
    };
  } else {
    result = await seedSubmittedGoalChildResult(db, task.id);
  }
  let goalReviewAuthority: GoalReviewAuthority | null = null;
  return mcpAcceptResultExact(
    db,
    session,
    {
      ...input,
      ...result,
      ...(await exactChildRelation(db, session, input.task_id)),
    },
    undefined,
    {
      freezeWriter: async ({ reviewOwner, goalReviewAuthority: authority }) => {
        goalReviewAuthority = authority;
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")));
        if (!coordinator) throw new Error("missing child coordinator");
        const freezeToken = `test-freeze:${reviewOwner.kind}:${reviewOwner.id}`;
        const [frozen] = await db
          .update(agents)
          .set({
            state: "unknown",
            executionGeneration: coordinator.executionGeneration,
            goalAcceptanceFreezeToken: freezeToken,
            goalAcceptanceFreezeStopConfirmedAt: new Date(),
          })
          .where(eq(agents.id, coordinator.id))
          .returning();
        if (!frozen) throw new Error("failed to freeze child coordinator");
        return {
          coordinatorAgentId: frozen.id,
          executionGeneration: frozen.executionGeneration,
          branch: frozen.branchName,
          freezeToken,
        };
      },
      verifyResultLineage: async ({ mergeSha, writerFreeze }) => {
        if (!goalReviewAuthority) throw new Error("missing goal review authority");
        const branchFence = await recordGoalChildBranchHead(db, {
          taskId: task.id,
          projectId: task.projectId,
          coordinatorAgentId: writerFreeze.coordinatorAgentId,
          executionGeneration: writerFreeze.executionGeneration,
          branch: writerFreeze.branch,
          headSha: "b".repeat(40),
          freezeToken: writerFreeze.freezeToken,
          goalReviewAuthority,
        });
        return { acceptedHeadSha: "b".repeat(40), mergeSha, branchFence };
      },
    },
  );
}

function mockRepoAuthority() {
  vi.spyOn(runtimeConnection, "authorityForRuntime").mockImplementation((runtimeId) => ({
    runtimeId,
    connectionId: "test-repo-connection",
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (db, mutate) => db.transaction(mutate),
  }));
}

async function cardSeq(db: TestDb, id: string) {
  const [row] = await db.select({ seq: tasks.cardChangeSeq }).from(tasks).where(eq(tasks.id, id));
  if (row?.seq == null) throw new Error("Missing task revision");
  return row.seq;
}

/** Scaffold an executing goal with a pinned runtime and goalie session. */
async function makeGoal(db: TestDb, options: { planning?: boolean } = {}) {
  const s = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "goal-1",
    taskStatus: options.planning ? "planning" : "running",
    requirePlanApproval: options.planning ?? false,
    coordinatorState: "working",
  });
  await seedVerifiedGitCoordinator(db, s);
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(fixtureGitProbe);
  onTestFinished(() => {
    probe.mockRestore();
  });
  if (!options.planning) {
    await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));
  }
  // Promote the scaffolded task to a goal; scaffold already populated content
  // ("d"), so the goal target is considered set.
  await updateTaskPolicy(db, s.taskId, { kind: "goal" });
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  const session = buildMcpSession(s, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: s.taskId,
    requirePlanApproval: options.planning ?? false,
  });
  return { s, session };
}

function buildTrpcCtx(db: TestDb, s: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function insertChild(
  db: TestDb,
  s: ScaffoldResult,
  opts: { number: number; status: LegacyTaskStatus; goalTaskId: string; withCoordinator?: boolean },
): Promise<string> {
  const id = ulid();
  const [goalie] = await db
    .select({ branch: agents.branchName })
    .from(agents)
    .where(eq(agents.id, s.coordinator.id));
  if (!goalie) throw new Error("Missing goal coordinator");
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: s.projectId,
      number: opts.number,
      kind: "regular",
      ...(await fixtureCodePin(db, s.projectId)),
      baseBranch: goalie.branch,
      deliveryCode: "required",
      resultRequirement: "required",
      workflowId: s.workflowId,
      goalTaskId: opts.goalTaskId,
      parentTaskId: opts.goalTaskId,
      relatedTaskId: opts.goalTaskId,
      slug: `child-${String(opts.number)}`,
      title: "child",
      content: "child content",
      requirePlanApproval: false,
      createdBy: s.userId,
    }),
    commandId: `test:goal-child:${id}`,
    ingress: "mcp_agent",

    receipt: { scope: "project", scopeId: s.projectId },
  });
  if (opts.status !== "created") {
    await installLegacyTaskStatusPreset(db, id, opts.status);
  }
  if (opts.withCoordinator) {
    const [goalCoordinator] = await db
      .select({ runtimeId: agents.runtimeId })
      .from(agents)
      .where(eq(agents.id, s.coordinator.id));
    // `unknown` = a released/stopped coordinator, so delivery queues the
    // findings (and attempts a guarded respawn) instead of trying an immediate
    // send to a runtime that isn't connected in tests.
    await db.insert(agents).values({
      taskId: id,
      roleId: s.coordinatorRoleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/wc",
      branchName: "child-branch",
      ...verifiedGitExecution(s.projectId),
      runtimeId: goalCoordinator?.runtimeId ?? null,
      wireName: "coordinator",
      instanceIndex: 1,
    });
  }
  return id;
}

/** A task linked into the goal subtree by `relatedTaskId` ALONE — what a child
 *  produces with `create_task`. Never a goal child (`goalTaskId` stays null). */
async function insertBacklogUnder(
  db: TestDb,
  s: ScaffoldResult,
  opts: { number: number; relatedTaskId: string; status: LegacyTaskStatus },
): Promise<string> {
  const id = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: s.projectId,
      number: opts.number,
      kind: "regular",
      workflowId: s.workflowId,
      relatedTaskId: opts.relatedTaskId,
      slug: `backlog-${String(opts.number)}`,
      title: "backlog task",
      content: "content",
      deliveryCode: "required",
      resultRequirement: "required",
      requirePlanApproval: false,
      createdBy: s.userId,
    }),
    commandId: `test:goal-backlog:${id}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: s.projectId },
  });
  if (opts.status !== "created") await installLegacyTaskStatusPreset(db, id, opts.status);
  return id;
}

describe("create_child", () => {
  it("requires the explicit management flag and persists it with the parent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const token = await coordinatorToken(s.projectId, s.taskNumber);
      const refused = await callTool(token, "create_child", {
        title: "Missing flag",
        assignment: "Work",
        workflow: "W",
      });
      expect(refused.result?.content[0]?.text ?? refused.error?.message).toContain("user_managed");
      const start = vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const created = await mcpCreateGoalChild(db, session, {
        title: "Member child",
        assignment: "Work",
        workflow: "W",
        user_managed: true,
      });
      const [child] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      // A user-managed child waits in setup for a member's Start.
      expect(child).toMatchObject({
        parentTaskId: s.taskId,
        goalTaskId: s.taskId,
        userManaged: true,
        autoStartRequestedAt: null,
      });
      const startedIds = () => start.mock.calls.map((call) => call[1]);
      start.mockClear();
      await mcpUpdateChild(db, session, { task_id: created.task_id, title: "Member child v2" });
      expect(startedIds()).toEqual([]);
      await mcpUpdateChild(db, session, { task_id: created.task_id, user_managed: false });
      const [armed] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      expect(armed?.userManaged).toBe(false);
      expect(armed?.autoStartRequestedAt).not.toBeNull();
      expect(startedIds()).toEqual([created.taskDbId]);
      await mcpUpdateChild(db, session, { task_id: created.task_id, user_managed: true });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, created.taskDbId)))[0],
      ).toMatchObject({ userManaged: true, autoStartRequestedAt: null });
      await mcpUpdateChild(db, session, { task_id: created.task_id, user_managed: false });
      await installLegacyTaskStatusPreset(db, created.taskDbId, "running");
      await expect(
        mcpUpdateChild(db, session, { task_id: created.task_id, user_managed: true }),
      ).rejects.toThrow("created");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("inherits user management for replacements and refuses lowering it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      await db.update(tasks).set({ userManaged: true }).where(eq(tasks.id, childId));
      const input = {
        title: "Member replacement",
        assignment: "Repair",
        workflow: "W",
        from_result: result.attempt_ref,
      };
      await expect(
        mcpCreateGoalChild(db, session, { ...input, user_managed: false }),
      ).rejects.toThrow("user_managed must match replacement source (true)");
      vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValueOnce("waiting");
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const created = await mcpCreateGoalChild(db, session, { ...input, user_managed: true });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, created.taskDbId)))[0],
      ).toMatchObject({ parentTaskId: s.taskId, userManaged: true, autoStartRequestedAt: null });
      await expect(
        mcpUpdateChild(db, session, { task_id: created.task_id, user_managed: false }),
      ).rejects.toThrow("user_managed must match replacement source (true)");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("replays goal create_child receipts by their own approval default and keeps the goal branch read-only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
      const input = { user_managed: true, title: "Receipt", assignment: "Work", workflow: "W" };
      const current = await mcpCreateGoalChild(db, session, input, undefined, {
        commandId: "goal:v2",
      });
      const [currentRow] = await db.select().from(tasks).where(eq(tasks.id, current.taskDbId));
      expect(currentRow?.requirePlanApproval).toBe(true);
      await expect(
        mcpCreateGoalChild(db, session, { ...input, require_plan_approval: true }, undefined, {
          commandId: "goal:v2",
        }),
      ).resolves.toEqual(current);
      await expect(
        mcpCreateGoalChild(db, session, { ...input, require_plan_approval: false }, undefined, {
          commandId: "goal:v2",
        }),
      ).rejects.toThrow("command id conflicts with the committed request");

      const legacy = await mcpCreateGoalChild(
        db,
        session,
        { ...input, title: "Legacy" },
        undefined,
        { commandId: "goal:legacy" },
      );
      // A receipt written before versioning hashed an omitted approval as false.
      const legacyHash = hashTaskStatePayload({
        kind: "create_child",
        value: {
          goalTaskId: s.taskId,
          title: "Legacy",
          assignment: "Work",
          workflow: "W",
          userManaged: true,
          requirePlanApproval: false,
        },
      });
      await db
        .update(tasks)
        .set({ creationRequestHash: legacyHash })
        .where(eq(tasks.id, legacy.taskDbId));
      const legacyInput = { ...input, title: "Legacy" };
      const command = { commandId: "goal:legacy" };
      await expect(
        mcpCreateGoalChild(db, session, legacyInput, undefined, command),
      ).resolves.toEqual(legacy);
      await expect(
        mcpCreateGoalChild(
          db,
          session,
          { ...legacyInput, require_plan_approval: false },
          undefined,
          command,
        ),
      ).resolves.toEqual(legacy);
      await expect(
        mcpCreateGoalChild(
          db,
          session,
          { ...legacyInput, require_plan_approval: true },
          undefined,
          command,
        ),
      ).rejects.toThrow("command id conflicts with the committed request");

      await expect(
        commitSetupTaskEdit(db, {
          projectId: s.projectId,
          taskId: current.taskDbId,
          baseBranch: "elsewhere",
          expectedCardChangeSeq: await cardSeq(db, current.taskDbId),
        }),
      ).rejects.toThrow("Goal children use the goal branch");
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, current.taskDbId)))[0]?.baseBranch,
      ).toBe(currentRow?.baseBranch);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes child creation once and never on MCP replay while retaining audit cards", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await makeGoal(db);
      const token = await coordinatorToken(s.projectId, s.taskNumber);
      const observed = observeCreation(s);
      const args = { title: "Published child", assignment: "Work", workflow: "W" };
      const first = await callTool(
        token,
        "create_child",
        { user_managed: false, ...args },
        "creation-publication",
      );
      expect(first.error).toBeUndefined();
      const [created] = await db.select().from(tasks).where(eq(tasks.goalTaskId, s.taskId));
      if (!created) throw new Error(JSON.stringify(first));
      observed.expectCreated(created.id, [s.projectId]);
      observed.clear();
      const replay = await callTool(
        token,
        "create_child",
        { user_managed: false, ...args },
        "creation-publication",
      );
      expect(replay).toEqual(first);
      observed.expectNoCreation(created.id);
      expect(
        observed.signals.some(
          (signal) => signal.type === "taskCardChanged" && signal.taskId === s.taskId,
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["success", "error"] as const)(
    "retains exact approved Plan authority after an execute reopen from %s",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db, { planning: true });
        const plan = await mcpSubmitPlan(db, session, "Deliver the serving target.", {
          currentPlanId: null,
        });
        await recordPlanApproval(db, {
          taskId: s.taskId,
          planId: plan.planId,
          userId: s.userId,
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        expect((await resolveTaskState(db, s.taskId))?.phase).toBe("execute");
        await claimTaskCloseTransition(db, s.taskId, {
          ...(outcome === "success"
            ? { status: "completed", cause: "user" }
            : { status: "failed", cause: "agent_exit" }),
          commandId: `close-goal-${outcome}`,
          ingress: "browser",
          eagerDevNotification: false,
        });
        const closed = await resolveTaskState(db, s.taskId);
        if (closed?.phase !== "closed") throw new Error("Goal did not close");
        await runGuardedReopenCommand(db, {
          taskId: s.taskId,
          terminalEventId: closed.transitionId,
          commandId: `reopen-goal-${outcome}`,
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          ...(outcome === "success"
            ? {
                proposal: { type: "success_followup", toPhase: "execute" },
                followupOwner: {
                  agentId: s.coordinator.id,
                  executionGeneration: 0,
                  branchName: "b1",
                },
              }
            : { proposal: { type: "retry_error", toPhase: "execute" } }),
        });
        expect((await resolveTaskState(db, s.taskId))?.phase).toBe("execute");
        const [historicalPlan] = await db.select().from(plans).where(eq(plans.id, plan.planId));
        expect(historicalPlan).toMatchObject({ approvalStatus: "approved", isCurrent: false });
        const child = await mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "Follow-up child",
          assignment: "Verify the serving target.",
          workflow: "W",
        });
        const [created] = await db.select().from(tasks).where(eq(tasks.id, child.taskDbId));
        expect(created).toMatchObject({ goalTaskId: s.taskId, relatedTaskId: s.taskId });
        await db.update(plans).set({ approvalStatus: "rejected" }).where(eq(plans.id, plan.planId));
        await expect(
          mcpCreateGoalChild(db, session, {
            user_managed: false,
            title: "Unapproved follow-up",
            assignment: "Requires approved scope.",
            workflow: "W",
          }),
        ).rejects.toThrow("the goal plan must be approved before creating children");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a never-approved goal before and after an execute reopen", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await updateTaskPolicy(db, s.taskId, { requirePlanApproval: true });
      const input = {
        title: "Unapproved child",
        assignment: "Requires approved scope.",
        workflow: "W",
      };
      await expect(
        mcpCreateGoalChild(db, session, { user_managed: false, ...input }),
      ).rejects.toThrow("the goal plan must be approved before creating children");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "user",
        commandId: "close-never-approved-goal",
        ingress: "browser",
        eagerDevNotification: false,
      });
      const closed = await resolveTaskState(db, s.taskId);
      if (closed?.phase !== "closed") throw new Error("Goal did not close");
      await runGuardedReopenCommand(db, {
        taskId: s.taskId,
        terminalEventId: closed.transitionId,
        commandId: "reopen-never-approved-goal",
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "success_followup", toPhase: "execute" },
        followupOwner: {
          agentId: s.coordinator.id,
          executionGeneration: 0,
          branchName: "b1",
        },
      });
      await expect(
        mcpCreateGoalChild(db, session, { user_managed: false, ...input }),
      ).rejects.toThrow("the goal plan must be approved before creating children");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the direct-child relation through creation, cancellation and promotion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const cancelled = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "Cancel me",
        assignment: "Do it",
        workflow: "W",
      });
      const promoted = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "Promote me",
        assignment: "Do it",
        workflow: "W",
      });
      for (const id of [cancelled.taskDbId, promoted.taskDbId]) {
        const [row] = await db.select().from(tasks).where(eq(tasks.id, id));
        expect(row).toMatchObject({ goalTaskId: s.taskId, relatedTaskId: s.taskId });
      }
      await mcpCancelGoalChild(db, session, { task_id: cancelled.task_id });
      await mcpPromoteTaskToBacklog(db, session, { task_id: promoted.task_id });
      const [cancelledRow] = await db.select().from(tasks).where(eq(tasks.id, cancelled.taskDbId));
      const [promotedRow] = await db.select().from(tasks).where(eq(tasks.id, promoted.taskDbId));
      expect(cancelledRow).toMatchObject({ goalTaskId: s.taskId, relatedTaskId: s.taskId });
      expect(promotedRow).toMatchObject({
        goalTaskId: null,
        parentTaskId: null,
        relatedTaskId: s.taskId,
      });
      expect(promotedRow?.promotedToBacklogAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts three queue-free children immediately on the locked goalie runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const [goalie] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!goalie?.runtimeId) throw new Error("goalie runtime missing");
      await connectTestRuntime(db, goalie.runtimeId);
      for (let index = 0; index < 3; index += 1) {
        const result = await mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: `Child ${index}`,
          assignment: "Do it",
          workflow: "W",
        });
        const [child] = await db.select().from(tasks).where(eq(tasks.id, result.taskDbId));
        expect(child).toMatchObject({
          runtimeId: goalie.runtimeId,

          autoStartRequestedAt: null,
        });
        expect((await readTaskLifecycleState(db, result.taskDbId))?.phase).toBe("plan");
        const [spawn] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, result.taskDbId),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          );
        expect(spawn?.payload).toMatchObject({ firstStartParentBranch: goalie.branchName });
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries durable child start after reconnect and parks it while the goal replans", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const result = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "Retry",
        assignment: "Do it",
        workflow: "W",
      });
      const [goalie] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!goalie?.runtimeId) throw new Error("goalie runtime missing");
      await connectTestRuntime(db, goalie.runtimeId);
      await db.update(taskStates).set({ phase: "plan" }).where(eq(taskStates.taskId, s.taskId));
      expect(await startRoutedTask(db, result.taskDbId)).toBe("waiting");
      expect((await readTaskLifecycleState(db, result.taskDbId))?.phase).toBe("setup");
      await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));
      expect(await startRoutedTask(db, result.taskDbId)).toBe("started");
      expect((await readTaskLifecycleState(db, result.taskDbId))?.phase).toBe("plan");
      expect(await startRoutedTask(db, result.taskDbId)).toBe("skipped");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits durable child start demand and rolls it back with creation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const input = { title: "Retry child", assignment: "Do it", workflow: "W" };
      await expect(
        mcpCreateGoalChild(
          db,
          session,
          { user_managed: false, ...input },
          {
            afterSharedLocks: () => {
              throw new Error("rollback child");
            },
          },
          { commandId: "rollback-child" },
        ),
      ).rejects.toThrow("rollback child");
      expect(await db.select().from(tasks).where(eq(tasks.goalTaskId, s.taskId))).toEqual([]);
      const result = await mcpCreateGoalChild(db, session, { user_managed: false, ...input });
      const [child] = await db.select().from(tasks).where(eq(tasks.id, result.taskDbId));
      const [goalie] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(child?.runtimeId).toBe(goalie?.runtimeId);
      expect(child?.autoStartRequestedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays one command without another child or parent card version", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const observed = observeCreation(s);
      const commandId = "test:create-goal-child:replay";
      const input = { title: "Replay child", assignment: "Do it once", workflow: "W" };
      const before = await db
        .select({ taskId: taskCardChanges.taskId })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, s.taskId));
      const first = await mcpCreateGoalChild(
        db,
        session,
        { user_managed: false, ...input },
        undefined,
        { commandId },
      );
      observed.expectCreated(first.taskDbId, [s.projectId]);
      observed.clear();
      const afterFirst = await db
        .select({ taskId: taskCardChanges.taskId })
        .from(taskCardChanges)
        .where(inArray(taskCardChanges.taskId, [s.taskId, first.taskDbId]));
      const replay = await mcpCreateGoalChild(
        db,
        session,
        { user_managed: false, ...input },
        undefined,
        { commandId },
      );
      observed.expectNoCreation(first.taskDbId);
      const afterReplay = await db
        .select({ taskId: taskCardChanges.taskId })
        .from(taskCardChanges)
        .where(inArray(taskCardChanges.taskId, [s.taskId, first.taskDbId]));
      expect(replay).toEqual(first);
      expect(afterReplay).toEqual(afterFirst);
      expect(afterFirst.filter((change) => change.taskId === s.taskId)).toHaveLength(
        before.length + 1,
      );
      expect(afterFirst.filter((change) => change.taskId === first.taskDbId)).toHaveLength(1);
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.goalTaskId, s.taskId)),
      ).toHaveLength(1);
      const [created] = await db.select().from(tasks).where(eq(tasks.id, first.taskDbId));
      expect(created?.content).toBe("Do it once");
      expect(created?.replacementSourceAttemptId).toBeNull();
      expect(
        await db
          .select({ id: validationFindings.id })
          .from(validationFindings)
          .where(eq(validationFindings.carriedToTaskId, first.taskDbId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.creationCommandScope, "task"),
              eq(tasks.creationCommandScopeId, s.taskId),
              eq(tasks.creationCommandId, commandId),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts one replacement and carries every open source finding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      await db
        .update(resultAttempts)
        .set({ attemptNumber: 8 })
        .where(eq(resultAttempts.id, result.attempt_id));
      result.attempt_ref = await resultAttemptRefFor(db, session.projectSlug, result.attempt_id);
      const findingSet = await seedReplacementFindingSet(db, s, childId, result);
      const findingIds = [
        findingSet.fix.findingId,
        findingSet.approveChange.findingId,
        findingSet.earlierUndecided.findingId,
      ];
      const closedFindingId = await addOpenReplacementFinding(db, {
        taskId: childId,
        attemptId: result.attempt_id,
        position: 2,
        decision: "fix",
      });
      await db
        .update(validationFindings)
        .set({ status: "closed", closedReason: "resolved", closedAt: new Date() })
        .where(eq(validationFindings.id, closedFindingId));

      const observed = observeCreation(s);
      const created = await mcpCreateGoalChild(
        db,
        session,
        {
          user_managed: false,
          title: "Replacement child",
          assignment: "Finish the capped work",
          workflow: "W",
          from_result: result.attempt_ref,
        },
        undefined,
        { commandId: "test:create-goal-child:replacement" },
      );
      const [creation] = await db
        .select({ version: taskCardChanges.cardChangeSeq })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, created.taskDbId))
        .orderBy(asc(taskCardChanges.cardChangeSeq))
        .limit(1);
      if (!creation) throw new Error("Missing replacement creation cursor");
      const creationFrames = observed.signals.filter(
        (signal) =>
          signal.type === "TaskEntityChanged" &&
          signal.taskId === created.taskDbId &&
          signal.toVersion === creation.version,
      );
      expect(creationFrames).toHaveLength(1);
      expect(creationFrames[0]).toMatchObject({
        fromVersion: null,
        entity: { id: created.taskDbId },
      });
      observed.clear();
      const replay = await mcpCreateGoalChild(
        db,
        session,
        {
          user_managed: false,
          title: "Replacement child",
          assignment: "Finish the capped work",
          workflow: "W",
          from_result: result.attempt_ref,
        },
        undefined,
        { commandId: "test:create-goal-child:replacement" },
      );
      expect(replay).toEqual(created);
      observed.expectNoCreation(created.taskDbId);

      const [replacement] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      expect(replacement).toMatchObject({
        replacementSourceAttemptId: result.attempt_id,
        content: "Finish the capped work",
        goalTaskId: s.taskId,
        relatedTaskId: s.taskId,
      });

      expect((await readTaskLifecycleState(db, created.taskDbId))?.phase).toBe("plan");
      const [spawn] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, created.taskDbId),
            eq(taskEffects.effectKind, "runtime_spawn"),
          ),
        );
      expect(spawn?.payload).toMatchObject({
        firstStartParentBranch: REPLACEMENT_SNAPSHOT_BRANCH,
        firstStartExpectedParentSha: REPLACEMENT_SNAPSHOT_HEAD,
      });
      expect(
        await db
          .select({ id: validationFindings.id })
          .from(validationFindings)
          .where(eq(validationFindings.carriedToTaskId, created.taskDbId))
          .orderBy(validationFindings.id),
      ).toEqual(findingIds.toSorted().map((id) => ({ id })));
      expect(
        (
          await db
            .select({ carriedToTaskId: validationFindings.carriedToTaskId })
            .from(validationFindings)
            .where(eq(validationFindings.id, closedFindingId))
        )[0]?.carriedToTaskId,
      ).toBeNull();
      expect(
        await db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, created.taskDbId), eq(agents.wireName, "coordinator"))),
      ).toHaveLength(1);
      await expect(
        mcpCreateGoalChild(
          db,
          session,
          {
            user_managed: false,
            title: "Replacement child",
            assignment: "Finish the capped work",
            workflow: "W",
          },
          undefined,
          { commandId: "test:create-goal-child:replacement" },
        ),
      ).rejects.toThrow(/command id conflicts/i);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("includes an ordinary fix finding with no owner decision in the capped replacement packet", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      const findingId = await addOpenReplacementFinding(db, {
        taskId: childId,
        attemptId: result.attempt_id,
        position: 0,
        decision: "fix",
        decisionStatus: "none",
        title: "Missing retry guard",
        detail: "Reject a duplicate retry before writing.",
      });
      const created = await mcpCreateGoalChild(
        db,
        session,
        {
          user_managed: false,
          title: "Repair retry guard",
          assignment: "Finish the retry repair",
          workflow: "W",
          from_result: result.attempt_ref,
        },
        undefined,
        { commandId: "replacement-ordinary-fix" },
      );
      const [replacement] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      const metadata = z
        .object({ replacement_first_assignment: z.string() })
        .parse(replacement?.metadata);
      const ref = (await formatValidationFindingIds(db, [findingId])).get(findingId);
      expect(metadata.replacement_first_assignment).toContain(
        `BLOCKER ${ref} — Missing retry guard\n  Reject a duplicate retry before writing.`,
      );
      expect(metadata.replacement_first_assignment).toContain(
        "Assignment for this turn:\nFinish the retry repair",
      );
      expect(
        await db.select().from(findingDecisions).where(eq(findingDecisions.findingId, findingId)),
      ).toEqual([]);
      expect(
        (await db.select().from(validationFindings).where(eq(validationFindings.id, findingId)))[0],
      ).toMatchObject({
        status: "open",
        decision: "fix",
        decisionStatus: "none",
        carriedToTaskId: created.taskDbId,
      });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["not at cap", "create_child_attempt_not_capped"],
    ["missing snapshot", "create_child_snapshot_missing"],
    ["two primary snapshots", "create_child_snapshot_ambiguous"],
    ["terminal source", "create_child_source_terminal"],
    ["non-current submitted attempt", "create_child_result_attempt_stale"],
    ["null source runtime", "create_child_source_runtime_missing"],
    ["runtime mismatch", "create_child_runtime_mismatch"],
    ["pending finding", "create_child_pending_finding_decisions"],
    ["undecided finding", "create_child_undecided_findings"],
  ] as const)("refuses replacement admission for a %s without writes", async (variant, code) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      if (variant === "not at cap") {
        await db
          .update(validations)
          .set({ status: "cancelled" })
          .where(eq(validations.attemptId, result.attempt_id));
      } else if (variant === "missing snapshot") {
        await db.delete(resultItems).where(eq(resultItems.attemptId, result.attempt_id));
      } else if (variant === "two primary snapshots") {
        await db.insert(resultItems).values({
          id: ulid(),
          projectId: s.projectId,
          attemptId: result.attempt_id,
          position: 1,
          registeredType: "goal_child_snapshot",
          role: "primary",
          title: "second primary",
          displayMetadata: {
            branch: `${REPLACEMENT_SNAPSHOT_BRANCH}-second`,
            headSha: "c".repeat(40),
          },
          snapshotSourceTaskId: childId,
          snapshotBranch: `${REPLACEMENT_SNAPSHOT_BRANCH}-second`,
          snapshotHeadSha: "c".repeat(40),
          snapshotProvider: "github",
        });
      } else if (variant === "terminal source") {
        await claimTaskCloseTransition(db, childId, {
          status: "cancelled",
          cause: "user",
          commandId: `test:terminal-replacement-source:${childId}`,
          ingress: "browser",
        });
      } else if (variant === "non-current submitted attempt") {
        await db
          .update(taskResults)
          .set({ currentAttemptId: result.attempt_ids[0] })
          .where(eq(taskResults.id, result.result_id));
      } else if (variant === "null source runtime") {
        await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, childId));
      } else if (variant === "runtime mismatch") {
        const otherRuntime = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await db
          .update(tasks)
          .set({ runtimeId: otherRuntime.runtimeId })
          .where(eq(tasks.id, childId));
      } else {
        const findingVariant = {
          "pending finding": { decision: "fix" as const, decisionStatus: "pending" as const },
          "undecided finding": { decision: null, decisionStatus: "none" as const },
        }[variant];
        await seedReplacementResultValidation(db, s, childId, result);
        await addOpenReplacementFinding(db, {
          taskId: childId,
          attemptId: result.attempt_id,
          position: 0,
          ...findingVariant,
        });
      }
      const before = await replacementAdmissionSnapshot(db, s.projectId);
      let message = "";
      try {
        await mcpCreateGoalChild(
          db,
          session,
          {
            user_managed: false,
            title: `Refused ${variant}`,
            assignment: "Do not create this replacement",
            workflow: "W",
            from_result:
              variant === "not at cap"
                ? await resultAttemptRefFor(db, session.projectSlug, result.attempt_id)
                : result.attempt_ref,
          },
          undefined,
          { commandId: `test:create-goal-child:refuse:${variant}` },
        );
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain(code);
      expect(message).toContain("unc://");
      expect(await replacementAdmissionSnapshot(db, s.projectId)).toEqual(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an oversized first block with its largest finding and no writes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      await seedReplacementResultValidation(db, s, childId, result);
      const findingId = await addOpenReplacementFinding(db, {
        taskId: childId,
        attemptId: result.attempt_id,
        position: 0,
        decision: "fix",
        title: "Oversized repair packet",
        detail: "x".repeat(270_000),
      });
      const findingRefs = await formatValidationFindingIds(db, [findingId]);
      const findingRef = findingRefs.get(findingId);
      if (!findingRef) throw new Error("oversized finding ref missing");
      const before = await replacementAdmissionSnapshot(db, s.projectId);
      let message = "";
      try {
        await mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "Oversized replacement",
          assignment: "Repair it",
          workflow: "W",
          from_result: result.attempt_ref,
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/create_child_first_block_too_large:bytes=27\d{4,},max=262144/);
      expect(message).toContain(findingRef);
      expect(await replacementAdmissionSnapshot(db, s.projectId)).toEqual(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects at admission when the latest current-decision comment makes the packet oversized", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      await seedReplacementResultValidation(db, s, childId, result);
      const findingId = await addOpenReplacementFinding(db, {
        taskId: childId,
        attemptId: result.attempt_id,
        position: 0,
        decision: "fix",
        title: "Comment-sensitive repair packet",
        detail: "d".repeat(235_000),
      });
      await db.insert(findingDecisions).values([
        {
          id: ulid(),
          findingId,
          projectId: s.projectId,
          seq: 1,
          decision: "fix",
          actorKind: "goalie",
          actorAgentId: s.coordinator.id,
          comment: "Short initial direction.",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        {
          id: ulid(),
          findingId,
          projectId: s.projectId,
          seq: 2,
          decision: "fix",
          actorKind: "goalie",
          actorAgentId: s.coordinator.id,
          comment: "z".repeat(32_000),
          createdAt: new Date("2026-01-02T00:00:00.000Z"),
        },
      ]);
      const findingRef = (await formatValidationFindingIds(db, [findingId])).get(findingId);
      if (!findingRef) throw new Error("comment-sensitive finding ref missing");
      const packetUsingOldestComment = renderGoalChildFindingPacket({
        resultAttemptRef: result.attempt_ref,
        findings: [
          {
            ref: findingRef,
            severity: "BLOCKER",
            decision: "fix",
            comment: "Short initial direction.",
            authorizedChange: null,
            title: "Comment-sensitive repair packet",
            detail: "d".repeat(235_000),
          },
        ],
        assignment: "Repair it",
      });
      expect(new TextEncoder().encode(packetUsingOldestComment).byteLength).toBeLessThan(262_144);

      const before = await replacementAdmissionSnapshot(db, s.projectId);
      let message = "";
      try {
        await mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "Latest-comment oversized replacement",
          assignment: "Repair it",
          workflow: "W",
          from_result: result.attempt_ref,
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/create_child_first_block_too_large:bytes=26\d{4,},max=262144/);
      expect(message).toContain(findingRef);
      expect(await replacementAdmissionSnapshot(db, s.projectId)).toEqual(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("names the existing live replacement on a second command", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { result } = await prepareCappedReplacementSource(db, s);
      const first = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "First replacement",
        assignment: "Own the repair",
        workflow: "W",
        from_result: result.attempt_ref,
      });
      const before = await replacementAdmissionSnapshot(db, s.projectId);
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "Second replacement",
          assignment: "Race the repair",
          workflow: "W",
          from_result: result.attempt_ref,
        }),
      ).rejects.toThrow(`create_child_live_replacement:${first.task_id}`);
      expect(await replacementAdmissionSnapshot(db, s.projectId)).toEqual(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("translates the replacement-attempt unique fence instead of leaking 23505", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { result } = await prepareCappedReplacementSource(db, s);
      const priorId = await insertChild(db, s, {
        number: 30,
        status: "created",
        goalTaskId: s.taskId,
      });
      await claimTaskCloseTransition(db, priorId, {
        status: "cancelled",
        cause: "user",
        commandId: `test:terminal-prior-replacement:${priorId}`,
        ingress: "browser",
      });
      await db
        .update(tasks)
        .set({ replacementSourceAttemptId: result.attempt_id })
        .where(eq(tasks.id, priorId));
      const before = await replacementAdmissionSnapshot(db, s.projectId);

      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "Replacement after terminal owner",
          assignment: "Exercise the DB fence",
          workflow: "W",
          from_result: result.attempt_ref,
        }),
      ).rejects.toThrow(`create_child_live_replacement:${formatTaskRef(session.projectSlug, 30)}`);
      expect(await replacementAdmissionSnapshot(db, s.projectId)).toEqual(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("releases a browser-cancelled queued replacement and carries its findings again", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const { childId, result } = await prepareCappedReplacementSource(db, s);
      const findingSet = await seedReplacementFindingSet(db, s, childId, result);
      const findingIds = [
        findingSet.fix.findingId,
        findingSet.approveChange.findingId,
        findingSet.earlierUndecided.findingId,
      ].toSorted();
      const cancelled = await mcpCreateGoalChild(
        db,
        session,
        {
          user_managed: false,
          title: "Cancelled replacement",
          assignment: "Cancel before the first assignment",
          workflow: "W",
          from_result: result.attempt_ref,
        },
        undefined,
        { commandId: "test:create-cancelled-replacement" },
      );

      await claimTaskCloseTransition(db, cancelled.taskDbId, {
        status: "cancelled",
        cause: "user",
        commandId: "test:browser-cancel-queued-replacement",
        ingress: "browser",
      });

      const [released] = await db
        .select({
          replacementSourceAttemptId: tasks.replacementSourceAttemptId,
          errorArchivedAt: tasks.errorArchivedAt,
        })
        .from(tasks)
        .where(eq(tasks.id, cancelled.taskDbId));
      expect(released).toEqual({ replacementSourceAttemptId: null, errorArchivedAt: null });
      await expect(resolveTaskState(db, cancelled.taskDbId)).resolves.toMatchObject({
        phase: "closed",
        outcome: "abandoned",
      });
      expect(
        await db
          .select({ id: validationFindings.id })
          .from(validationFindings)
          .where(eq(validationFindings.carriedToTaskId, cancelled.taskDbId)),
      ).toEqual([]);

      const replacement = await mcpCreateGoalChild(
        db,
        session,
        {
          user_managed: false,
          title: "Replacement after cancellation",
          assignment: "Continue the capped work",
          workflow: "W",
          from_result: result.attempt_ref,
        },
        undefined,
        { commandId: "test:create-after-cancelled-replacement" },
      );
      expect(replacement.taskDbId).not.toBe(cancelled.taskDbId);
      expect(
        await db
          .select({ id: validationFindings.id })
          .from(validationFindings)
          .where(eq(validationFindings.carriedToTaskId, replacement.taskDbId))
          .orderBy(validationFindings.id),
      ).toEqual(findingIds.map((id) => ({ id })));
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a stale goalie generation before creating children", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await db
        .update(agents)
        .set({ executionGeneration: session.executionGeneration + 1 })
        .where(eq(agents.id, s.coordinator.id));
      const commandId = "test:create-goal-child:stale";
      const snapshot = async () => ({
        children: await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.goalTaskId, s.taskId)),
        cards: await db
          .select({ seq: taskCardChanges.cardChangeSeq })
          .from(taskCardChanges)
          .where(eq(taskCardChanges.projectId, s.projectId)),
        artifacts: await db
          .select({ id: artifacts.id })
          .from(artifacts)
          .where(eq(artifacts.taskId, s.taskId)),
        events: await db.select({ id: events.id }).from(events).where(eq(events.taskId, s.taskId)),
      });
      const before = await snapshot();
      await expect(
        mcpCreateGoalChild(
          db,
          session,
          {
            user_managed: false,
            title: "Stale child",
            assignment: "Must not be inserted",
            workflow: "W",
          },
          undefined,
          { commandId },
        ),
      ).rejects.toThrow(/no longer authoritative/i);
      expect(await snapshot()).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("inserts a child; rejects a goal workflow; requires assignment; does not create queues; errors with no runtime; rejects until the goal target is set", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const res = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "First wave",
        assignment: "Do the first slice",
        workflow: "W",
      });
      expect(res.task_id).toBe(formatTaskRef(session.projectSlug, 2));
      const child = (await db.select().from(tasks).where(eq(tasks.id, res.taskDbId)).limit(1))[0];
      expect(child?.kind).toBe("regular");
      expect(child?.deliveryCode).toBe("required");
      expect(child?.goalTaskId).toBe(s.taskId);
      expect(child?.relatedTaskId).toBe(s.taskId);

      expect(await readTaskStatus(db, child?.id)).toBe("created");
      expect(child?.baseBranch).toBe("b1"); // the goalie's own branch
      expect(child?.workflowId).toBe(s.workflowId);
      // Plan approval defaults to true when the goalie omits it.
      expect(child?.requirePlanApproval).toBe(true);
      // No override and no validator on W: the creator's preference cannot apply.
      expect(child?.validationEffort).toBe("off");
      expect(
        (
          await db
            .select({
              revision: taskStates.lifecycleVersion,
              cycle: taskStates.cycle,
              phase: taskStates.phase,
            })
            .from(taskStates)
            .where(eq(taskStates.taskId, res.taskDbId))
        )[0],
      ).toEqual({ revision: 1, cycle: 1, phase: "setup" });

      // variant: rejects a goal workflow for a child
      await db.insert(workflows).values({
        id: ulid(),
        projectId: s.projectId,
        name: "GW",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: true,
      });
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "x",
          assignment: "y",
          workflow: "GW",
        }),
      ).rejects.toThrow(/standard.*workflow/i);

      await db.insert(workflows).values({
        id: ulid(),
        projectId: s.projectId,
        name: "CW",
        coordinatorRoleId: s.coordinatorRoleId,
        isCollabWorkflow: true,
      });
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "x",
          assignment: "y",
          workflow: "CW",
        }),
      ).rejects.toThrow(/standard.*workflow/i);

      // variant: requires an assignment
      await expect(
        mcpCreateGoalChild(db, session, { user_managed: false, title: "x", workflow: "W" }),
      ).rejects.toThrow(/assignment/i);

      const [goalie] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(child?.runtimeId).toBe(goalie?.runtimeId);

      await db.update(agents).set({ runtimeId: null }).where(eq(agents.id, s.coordinator.id));
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "x",
          assignment: "y",
          workflow: "W",
        }),
      ).rejects.toThrow(/goalie runtime is missing/i);

      // variant: rejects until the goal target (content) is set
      await db.update(tasks).set({ content: "" }).where(eq(tasks.id, s.taskId));
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "x",
          assignment: "y",
          workflow: "W",
        }),
      ).rejects.toThrow(/set the goal target/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the goal's per-workflow validation effort override, then the goal creator's preference", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      // A second non-goal workflow without an override entry.
      const w2Id = ulid();
      await db.insert(workflows).values({
        id: w2Id,
        projectId: s.projectId,
        name: "W2",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: false,
      });
      await db.insert(workflowRoles).values({ workflowId: w2Id, roleId: s.workerRoleId });
      await makeWorkerValidator(db, s.workerRoleId);
      await applyUiPrefsPatch(db, s.userId, { validationEffort: "medium" });

      // The goal overrides the effort for its default workflow only.
      await db
        .update(tasks)
        .set({ goalChildValidationEffort: { [s.workflowId]: "full" } })
        .where(eq(tasks.id, s.taskId));

      const overridden = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "Overridden",
        assignment: "x",
        workflow: "W",
      });
      const child1 = (
        await db.select().from(tasks).where(eq(tasks.id, overridden.taskDbId)).limit(1)
      )[0];
      expect(child1?.validationEffort).toBe("full");

      // A workflow with no map entry takes the goal creator's preferred effort.
      const unmapped = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "Unmapped",
        assignment: "x",
        workflow: "W2",
      });
      const child2 = (
        await db.select().from(tasks).where(eq(tasks.id, unmapped.taskDbId)).limit(1)
      )[0];
      expect(child2?.validationEffort).toBe("medium");

      // An 'off' override is honored too (not treated as falsy/missing).
      await db
        .update(tasks)
        .set({ goalChildValidationEffort: { [w2Id]: "off" } })
        .where(eq(tasks.id, s.taskId));
      const offChild = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "Off",
        assignment: "x",
        workflow: "W2",
      });
      const child3 = (
        await db.select().from(tasks).where(eq(tasks.id, offChild.taskDbId)).limit(1)
      )[0];
      expect(child3?.validationEffort).toBe("off");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: goalie-only gating is an authorization check kept isolated per rule 5
  // (and uses a plain scaffoldTask, not makeGoal, so it doesn't share a scaffold
  // with the merged test above).
  it("rejects a non-goalie session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 5, taskSlug: "reg-5" });
      const session = buildMcpSession(s, "coordinator"); // isGoalie: false
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "x",
          assignment: "y",
          workflow: "W",
        }),
      ).rejects.toThrow(/goalie/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to create code children on a repo-less project without inserting", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await db.transaction(async (tx) => {
        const remote = await defaultProjectRemote(tx, s);
        if (!remote) throw new Error("Missing Git fixture repository");
        await retireProjectRemote(tx, remote, "retiring");
        await retireProjectRemote(tx, remote, "retired");
      });
      const before = await db.select().from(tasks).where(eq(tasks.projectId, s.projectId));

      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "Code child",
          assignment: "Implement it",
          workflow: "W",
        }),
      ).rejects.toThrow("Task repository or base branch is unavailable");
      expect(await db.select().from(tasks).where(eq(tasks.projectId, s.projectId))).toHaveLength(
        before.length,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // a goal may restrict its children to a subset of non-goal
  // workflows via the goal task's `workerAgentOverrides` (keyed by workflow id).
  it("honors the goal's child-workflow allow-list", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      // A second non-goal workflow the goal can (dis)allow.
      const w2Id = ulid();
      await db.insert(workflows).values({
        id: w2Id,
        projectId: s.projectId,
        name: "W2",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: false,
      });
      await db.insert(workflowRoles).values({ workflowId: w2Id, roleId: s.workerRoleId });

      // Unrestricted (no allow-list stored) → both workflows accepted.
      await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "a",
        assignment: "x",
        workflow: "W",
      });
      await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "b",
        assignment: "x",
        workflow: "W2",
      });

      // Restrict the goal to only W2, pinning its coordinator AND a worker role
      // (composite keys). A worker pin must land on the created child's own
      // workerAgentOverrides; the coordinator pin must NOT (it's applied at
      // dispatch, keyed by role, so the coordinator role id is excluded).
      const caller = taskOrchestrationRouter.createCaller(buildTrpcCtx(db, s));
      await caller.setWorkerAgentOverrides({
        projectId: s.projectId,
        taskId: s.taskId,
        overrides: {
          [childConfigKey(w2Id, s.coordinatorRoleId)]: {
            type: "claude",
            model: "opus",
            effort: "high",
          },
          [childConfigKey(w2Id, s.workerRoleId)]: {
            type: "claude",
            model: "haiku",
            effort: "low",
          },
        },
        expected: {},
      });

      // W is now outside the allow-list; W2 remains accepted.
      await expect(
        mcpCreateGoalChild(db, session, {
          user_managed: false,
          title: "c",
          assignment: "x",
          workflow: "W",
        }),
      ).rejects.toThrow(/not allowed/i);
      const ok = await mcpCreateGoalChild(db, session, {
        user_managed: false,
        title: "d",
        assignment: "x",
        workflow: "W2",
      });
      expect(ok.taskDbId).toBeTruthy();
      const child = (await db.select().from(tasks).where(eq(tasks.id, ok.taskDbId)).limit(1))[0];
      expect(child?.workerAgentOverrides).toEqual({
        [s.workerRoleId]: { type: "claude", model: "haiku", effort: "low" },
      });

      // Scheduler dispatch calls this after spawning the child coordinator. A
      // future child therefore pre-creates its actual workflow worker with the
      // config persisted by the live sidebar control, including effort.
      await preCreateWorkflowAgents(db, ok.taskDbId);
      const childWorker = (
        await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, ok.taskDbId), eq(agents.roleId, s.workerRoleId)))
          .limit(1)
      )[0];
      expect(childWorker?.agentConfig).toEqual({
        type: "claude",
        model: "haiku",
        effort: "low",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("set_task_progress", () => {
  it("rejects pct=100 with a live child; persists pct<100; pct=100 with no live child flips to review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const goalCardCount = async () =>
        db
          .select({ taskId: taskCardChanges.taskId })
          .from(taskCardChanges)
          .where(eq(taskCardChanges.taskId, s.taskId))
          .then((rows) => rows.length);
      const assessmentCount = async () =>
        db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskAssessmentStarted")))
          .then((rows) => rows.length);
      const openingCards = await goalCardCount();

      // variant: pct=100 with a live child is rejected and persists nothing
      const liveChildId = await insertChild(db, s, {
        number: 2,
        status: "running",
        goalTaskId: s.taskId,
      });
      await expect(
        mcpSetTaskProgress(db, session, { pct: 100, note: "premature" }),
      ).rejects.toThrow(/still active: unc:\/\/.*\/task\/2 \(execute\)/i);
      const beforeAny = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(beforeAny?.progressPct).toBeNull(); // nothing persisted
      expect(beforeAny?.progressNote).toBeNull();
      expect(await readTaskStatus(db, beforeAny?.id)).toBe("running"); // no flip
      expect(await goalCardCount()).toBe(openingCards);
      expect(await assessmentCount()).toBe(0);

      // Resolve the live child from the previous variant so it doesn't block
      // the completion variant below.
      await claimTaskCloseTransition(db, liveChildId, {
        status: "cancelled",
        cause: "agent",
        commandId: `test:resolve-live-goal-child:${liveChildId}`,
        ingress: "scheduler",
      });

      // variant: persists progress for pct < 100 without flipping to review
      const partial = await mcpSetTaskProgress(db, session, { pct: 40, note: "wave one landed" });
      expect(partial.reached).toBe(false);
      expect(partial).not.toHaveProperty("next");
      const afterPartial = (
        await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1)
      )[0];
      expect(afterPartial?.progressPct).toBe(40);
      expect(afterPartial?.progressNote).toBe("wave one landed");
      expect(await readTaskStatus(db, afterPartial?.id)).toBe("running");
      expect(await goalCardCount()).toBe(openingCards + 1);
      expect(await assessmentCount()).toBe(0);

      // variant: pct=100 carries the locked pct=40/note predecessor through the
      // exact owner CAS, then persists both new progress values and flips the
      // goal to review.
      // A completed child does not block completion.
      await insertChild(db, s, { number: 3, status: "completed", goalTaskId: s.taskId });
      const complete = await mcpSetTaskProgress(db, session, { pct: 100, note: "done" });
      expect(complete.reached).toBe(true);
      // Reaching 100 tells the goalie its next step is the Result.
      expect(complete.next).toBe(GOAL_PROGRESS_COMPLETE_NEXT);
      expect(complete.next).toContain("submit_result");
      const afterComplete = (
        await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1)
      )[0];
      expect(afterComplete?.progressPct).toBe(100);
      expect(afterComplete?.progressNote).toBe("done");
      expect(await readTaskStatus(db, afterComplete?.id)).toBe("review");
      expect(await goalCardCount()).toBe(openingCards + 2);
      expect(await assessmentCount()).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("blocks on untriaged `created` descendants, but not on work that is not the goal's to resolve", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const child = await insertChild(db, s, {
        number: 2,
        status: "completed",
        goalTaskId: s.taskId,
      });

      // A backlog task the child spun off with `create_task`: linked by
      // `relatedTaskId` only, never a goal child. It is the goal's residue and
      // the goalie can resolve it, so it blocks.
      const leftover = await insertBacklogUnder(db, s, {
        number: 3,
        relatedTaskId: child,
        status: "created",
      });
      await expect(mcpSetTaskProgress(db, session, { pct: 100, note: "done" })).rejects.toThrow(
        /pending under this goal[\s\S]*promote_task_to_backlog/i,
      );
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]?.progressPct,
      ).toBeNull();

      // A RUNNING descendant that is not a child — e.g. the user's own follow-up
      // of a child, started by them. The goalie has no tool that can resolve it
      // (`cancel_task`/`promote_task_to_backlog` are `created`-only), so blocking
      // on it would deadlock the goal forever.
      await insertBacklogUnder(db, s, { number: 4, relatedTaskId: child, status: "running" });

      // A `created` descendant parked on ANOTHER queue is the user's scheduled
      // work — also not a blocker.

      const released = await insertBacklogUnder(db, s, {
        number: 5,
        relatedTaskId: child,
        status: "created",
      });
      await db.update(tasks).set({ promotedToBacklogAt: new Date() }).where(eq(tasks.id, released));

      // Promoting the leftover releases the goal — and the walk prunes at a
      // promoted node, so a `created` task BENEATH it stops blocking too.
      await insertBacklogUnder(db, s, { number: 6, relatedTaskId: leftover, status: "created" });
      await mcpPromoteTaskToBacklog(db, session, {
        task_id: formatTaskRef(session.projectSlug, 3),
        reason: "out of scope",
      });

      const reached = await mcpSetTaskProgress(db, session, { pct: 100, note: "done" });
      expect(reached.reached).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: goalie-only gating is an authorization check kept isolated per rule 5.
  it("rejects a non-goalie session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 7, taskSlug: "reg-7" });
      const session = buildMcpSession(s, "coordinator");
      await expect(mcpSetTaskProgress(db, session, { pct: 10, note: "x" })).rejects.toThrow(
        /goalie/i,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("set_task_progress — own-task witness", () => {
  async function goalState(db: TestDb, taskId: string) {
    const state = await resolveTaskState(db, taskId);
    if (state === null) throw new Error("missing test goal state");
    return state;
  }

  async function goalRow(db: TestDb, taskId: string) {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (row === undefined) throw new Error("missing test goal row");
    return row;
  }

  it("ignores compatibility revisions while partial progress leaves lifecycle unchanged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const opening = await goalState(db, s.taskId);

      await mcpSetTaskProgressExact(
        db,
        session,
        { pct: 10, note: "wave one", ...(await exactStateWitness(db, s.taskId)) },
        { commandId: "test:goal-progress:first" },
      );
      // Partial progress is a task-row owner mutation plus one card version.
      const moved = await goalState(db, s.taskId);
      expect(moved.revision).toBe(opening.revision);
      expect(moved.phase).toBe("execute");

      const partial = await mcpSetTaskProgressExact(
        db,
        session,
        {
          pct: 60,
          note: "wave two",
          expected_revision: opening.revision,
          expected_cycle: opening.cycle,
        },
        { commandId: "test:goal-progress:stale-partial" },
      );
      expect(partial.progress_pct).toBe(60);
      expect((await goalRow(db, s.taskId)).progressNote).toBe("wave two");

      const reached = await mcpSetTaskProgressExact(
        db,
        session,
        {
          pct: 100,
          note: "done",
          expected_revision: opening.revision,
          expected_cycle: opening.cycle,
        },
        { commandId: "test:goal-progress:stale-complete" },
      );
      expect(reached.reached).toBe(true);
      expect((await goalState(db, s.taskId)).phase).toBe("assess");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not admit progress through compatibility cycle fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { revision, cycle } = await goalState(db, s.taskId);

      await mcpSetTaskProgressExact(
        db,
        session,
        {
          pct: 40,
          note: "owner mutation",
          expected_revision: revision,
          expected_cycle: cycle + 98,
        },
        { commandId: "test:goal-progress:cycle-partial" },
      );

      const row = await goalRow(db, s.taskId);
      expect(row.progressPct).toBe(40);
      expect(row.progressNote).toBe("owner mutation");
      expect((await goalState(db, s.taskId)).phase).toBe("execute");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  async function seedMemberMergeCommand(
    db: TestDb,
    s: ScaffoldResult,
    submitted: { resultId: string; attemptId: string },
    providerMutationState: "dispatched" | "not_started",
  ) {
    await db.insert(resultMemberMergeCommands).values({
      id: ulid(),
      taskId: s.taskId,
      projectId: s.projectId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actorUserId: s.userId,
      commandId: `merge-${providerMutationState}`,
      requestHash: "c".repeat(64),
      cycle: (await goalState(db, s.taskId)).cycle,
      provider: "github",
      prNumber: 1,
      branch: "goal-branch",
      submittedHeadSha: "a".repeat(40),
      providerMutationState,
      ...(providerMutationState === "dispatched"
        ? { providerMutationDispatchedAt: new Date("2026-11-13T13:00:00Z") }
        : {}),
    });
  }

  async function seedDocumentApplicationEffect(db: TestDb, s: ScaffoldResult, attemptId: string) {
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: s.taskId,
      originCycle: (await goalState(db, s.taskId)).cycle,
      effectKind: "result_document_apply",
      target: attemptId,
      payload: { acceptanceRequestHash: "d".repeat(64) },
    });
  }

  async function reachGoal(db: TestDb, s: ScaffoldResult, session: ResolvedMcpSession) {
    await mcpSetTaskProgressExact(
      db,
      session,
      { pct: 100, note: "done", ...(await exactStateWitness(db, s.taskId)) },
      { commandId: "test:goal-progress:reach" },
    );
    expect((await goalState(db, s.taskId)).phase).toBe("assess");
  }

  async function attemptState(db: TestDb, attemptId: string) {
    const [row] = await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    return row?.state;
  }

  it("reopens a reached goal on lower progress and still refuses a late completion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await reachGoal(db, s, session);

      await expect(
        mcpSetTaskProgressExact(
          db,
          session,
          { pct: 100, note: "late completion", ...(await exactStateWitness(db, s.taskId)) },
          { commandId: "test:goal-progress:review-complete" },
        ),
      ).rejects.toThrow(/goal is not executing/i);

      const partial = await mcpSetTaskProgressExact(
        db,
        session,
        { pct: 50, note: "merge main first", ...(await exactStateWitness(db, s.taskId)) },
        { commandId: "test:goal-progress:review-partial" },
      );
      expect(partial).toEqual({ ok: true, progress_pct: 50, reached: false });
      const row = await goalRow(db, s.taskId);
      expect(row.progressPct).toBe(50);
      expect(row.progressNote).toBe("merge main first");
      expect((await goalState(db, s.taskId)).phase).toBe("execute");
      const resumed = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.lifecycleTaskId, s.taskId),
            eq(
              events.dedupeKey,
              "assessment-resume:goal-progress-reopen:test:goal-progress:review-partial",
            ),
          ),
        );
      expect(resumed).toHaveLength(1);

      // The reopened goal admits children again.
      vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValueOnce("waiting");
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const child = await mcpCreateGoalChild(db, session, {
        title: "Merge main",
        assignment: "Merge origin/main",
        workflow: "W",
        user_managed: false,
      });
      const [created] = await db.select().from(tasks).where(eq(tasks.id, child.taskDbId));
      expect(created?.parentTaskId).toBe(s.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("invalidates a submitted goal Result when lower progress reopens the goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await reachGoal(db, s, session);
      const submitted = await seedSubmittedResult(db, s.taskId, "Goal reached");

      await mcpSetTaskProgressExact(
        db,
        session,
        { pct: 60, note: "conflict with main", ...(await exactStateWitness(db, s.taskId)) },
        { commandId: "test:goal-progress:reopen-submitted" },
      );
      expect(await attemptState(db, submitted.attemptId)).toBe("invalidated");
      expect((await goalState(db, s.taskId)).phase).toBe("execute");
      expect((await goalRow(db, s.taskId)).progressPct).toBe(60);
      const [notice] = await db
        .select({ payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.notificationId, `result-review-exit:${submitted.attemptId}`),
          ),
        );
      expect(notice?.payload).toBe(formatGoalReopenedResultClosedMessage());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to reopen a paused goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await reachGoal(db, s, session);
      await db
        .update(taskStates)
        .set({ pausedAt: new Date("2026-11-13T13:00:00Z"), pausedBy: s.userId })
        .where(eq(taskStates.taskId, s.taskId));
      await expect(
        mcpSetTaskProgressExact(
          db,
          session,
          { pct: 50, note: "paused", ...(await exactStateWitness(db, s.taskId)) },
          { commandId: "test:goal-progress:paused" },
        ),
      ).rejects.toThrow(/paused/i);
      expect((await goalState(db, s.taskId)).phase).toBe("assess");
      expect((await goalRow(db, s.taskId)).progressPct).toBe(100);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dispatched", "not_started"] as const)(
    "refuses to reopen while a %s member merge owns the goal Result",
    async (providerMutationState) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        await reachGoal(db, s, session);
        const submitted = await seedSubmittedResult(db, s.taskId, "Goal reached");
        await seedMemberMergeCommand(db, s, submitted, providerMutationState);
        await expect(
          mcpSetTaskProgressExact(
            db,
            session,
            { pct: 50, note: "reopen", ...(await exactStateWitness(db, s.taskId)) },
            { commandId: `test:goal-progress:merge-${providerMutationState}` },
          ),
        ).rejects.toThrow(/member merge of the goal Result is in progress/);
        expect(await attemptState(db, submitted.attemptId)).toBe("submitted");
        expect((await goalState(db, s.taskId)).phase).toBe("assess");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses to reopen while a document application owns the goal Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await reachGoal(db, s, session);
      const submitted = await seedSubmittedResult(db, s.taskId, "Goal reached");
      await seedDocumentApplicationEffect(db, s, submitted.attemptId);
      await expect(
        mcpSetTaskProgressExact(
          db,
          session,
          { pct: 50, note: "reopen", ...(await exactStateWitness(db, s.taskId)) },
          { commandId: "test:goal-progress:document-apply" },
        ),
      ).rejects.toThrow(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
      expect(await attemptState(db, submitted.attemptId)).toBe("submitted");
      expect((await goalState(db, s.taskId)).phase).toBe("assess");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never reopens through a replayed or reused progress command id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const partial = { pct: 50, note: "half" };
      await mcpSetTaskProgressExact(db, session, partial, {
        commandId: "test:goal-progress:a",
      });
      await reachGoal(db, s, session);
      const submitted = await seedSubmittedResult(db, s.taskId, "Goal reached");

      // An equal replay of the earlier partial command writes nothing.
      await expect(
        mcpSetTaskProgressExact(db, session, partial, { commandId: "test:goal-progress:a" }),
      ).resolves.toEqual({ ok: true, progress_pct: 50, reached: false });
      // The completion's id reused with a lower value conflicts before any write.
      await expect(
        mcpSetTaskProgressExact(
          db,
          session,
          { pct: 50, note: "done" },
          { commandId: "test:goal-progress:reach" },
        ),
      ).rejects.toThrow(/conflicts with another request/);

      expect(await attemptState(db, submitted.attemptId)).toBe("submitted");
      expect((await goalState(db, s.taskId)).phase).toBe("assess");
      expect((await goalRow(db, s.taskId)).progressPct).toBe(100);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses both branches once the goal is cancelled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `test:cancel-goal:${s.taskId}`,
        ingress: "browser",
      });
      expect((await goalState(db, s.taskId)).phase).toBe("closed");

      const witness = await exactStateWitness(db, s.taskId);
      await expect(
        mcpSetTaskProgressExact(
          db,
          session,
          { pct: 50, note: "after cancel", ...witness },
          { commandId: "test:goal-progress:closed-partial" },
        ),
      ).rejects.toThrow(/goal is not executing/i);
      await expect(
        mcpSetTaskProgressExact(
          db,
          session,
          { pct: 100, note: "after cancel", ...witness },
          { commandId: "test:goal-progress:closed-complete" },
        ),
      ).rejects.toThrow(/goal is not executing/i);

      const row = await goalRow(db, s.taskId);
      expect(row.progressPct).toBeNull();
      expect(row.progressNote).toBeNull();
      expect((await goalState(db, s.taskId)).phase).toBe("closed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("cancel_goal_child", () => {
  it.each(["root", "outer"] as const)(
    "handles a terminal send lease at the %s transaction owner without losing the cancel command",
    async (owner) => {
      const { db, pglite } = await createTestDatabase();
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      const ref = formatTaskRef(session.projectSlug, 2);
      const input = { task_id: ref, ...(await exactChildWitness(db, session, ref)) };
      const identity = { commandId: `test:cancel-child-send-lease:${owner}` };
      const busy = new terminalLease.TaskTerminalLeaseBusyError(childId);
      const lease = vi
        .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
        .mockRejectedValueOnce(busy);
      try {
        if (owner === "outer") {
          await expect(
            db.transaction((tx) =>
              mcpCancelGoalChildExact(tx as unknown as TestDb, session, input, identity),
            ),
          ).rejects.toBe(busy);
          expect(await readTaskStatus(db, childId)).toBe("created");
          expect(
            await db
              .select()
              .from(events)
              .where(and(eq(events.taskId, childId), eq(events.eventType, "TaskCancelled"))),
          ).toEqual([]);
          expect(publicErrorMessage(busy)).toBe("task is closing, retry");
        }
        await expect(mcpCancelGoalChildExact(db, session, input, identity)).resolves.toMatchObject({
          ok: true,
        });
        expect(lease).toHaveBeenCalledTimes(2);
        expect(await readTaskStatus(db, childId)).toBe("cancelled");
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, childId), eq(events.eventType, "TaskCancelled"))),
        ).toHaveLength(1);
      } finally {
        lease.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("cancels both created and running children", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);

      // variant: cancels a created child
      const childId = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      await mcpCancelGoalChild(db, session, { task_id: formatTaskRef(session.projectSlug, 2) });
      const child = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(await readTaskStatus(db, child?.id)).toBe("cancelled");

      const runningId = await insertChild(db, s, {
        number: 3,
        status: "running",
        goalTaskId: s.taskId,
      });
      await mcpCancelGoalChild(db, session, { task_id: formatTaskRef(session.projectSlug, 3) });
      expect(await readTaskStatus(db, runningId)).toBe("cancelled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /*
   * A failed child is the other thing the goalie cancels, and it means
   * something different: the child cannot go `closed -> closed`, so it is
   * retired instead. That stamps the archive marker, retires the agents the
   * failure left behind, and reclaims the tree the failure deliberately kept.
   */
  it("retires a failed child, and refuses one already retired", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "failed",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const failed = await resolveTaskState(db, childId);
      expect(failed?.phase).toBe("closed");
      expect(failed?.outcome).toBe("error");
      // The failure kept everything, which is why retiring it is a decision.
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0]?.errorArchivedAt,
      ).toBeNull();

      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ state: "working", pid: 123, runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      const [liveCoordinator] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      if (!liveCoordinator) throw new Error("child coordinator fixture missing");
      await seedAgentLifecycleProjection(db, liveCoordinator.id);
      const command = { commandId: "test:cancel-goal-child:retire" };
      const cardCounts = async () =>
        db
          .select({ taskId: taskCardChanges.taskId })
          .from(taskCardChanges)
          .where(inArray(taskCardChanges.taskId, [s.taskId, childId]));
      const cardsBefore = await cardCounts();

      await mcpCancelGoalChildExact(
        db,
        session,
        { task_id: formatTaskRef(session.projectSlug, 2) },
        command,
      );

      const retired = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(retired?.errorArchivedAt).not.toBeNull();
      // History still reads true: it failed, it was not cancelled.
      const archivedState = await resolveTaskState(db, childId);
      expect(archivedState?.outcome).toBe("error");
      expect(archivedState?.availableActions.map((action) => action.kind)).toEqual([
        "duplicate_as_new",
      ]);
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      expect(coordinator?.state).toBe("unknown");
      expect(coordinator?.stopReason).toBe("archive_failure");
      expect(coordinator?.lastLifecycleEventId).not.toBeNull();
      const cardsAfter = await cardCounts();
      expect(cardsAfter.filter((row) => row.taskId === s.taskId)).toHaveLength(
        cardsBefore.filter((row) => row.taskId === s.taskId).length + 1,
      );
      expect(cardsAfter.filter((row) => row.taskId === childId)).toHaveLength(
        cardsBefore.filter((row) => row.taskId === childId).length + 1,
      );
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.dedupeKey, `task-lifecycle-command:${command.commandId}`)),
      ).toEqual([]);
      await mcpCancelGoalChildExact(
        db,
        session,
        { task_id: formatTaskRef(session.projectSlug, 2) },
        command,
      );
      expect(await cardCounts()).toEqual(cardsAfter);

      // A fresh command still sees the archived owner and is refused.
      await expect(
        mcpCancelGoalChild(db, session, { task_id: formatTaskRef(session.projectSlug, 2) }),
      ).rejects.toThrow(/already archived|created/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects failed-child retirement from a stale goalie without mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "failed",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await db
        .update(agents)
        .set({ executionGeneration: session.executionGeneration + 1 })
        .where(eq(agents.id, s.coordinator.id));
      const commandId = "test:cancel-goal-child:stale-retire";
      const snapshot = async () => ({
        task: await db
          .select({ errorArchivedAt: tasks.errorArchivedAt })
          .from(tasks)
          .where(eq(tasks.id, childId)),
        agents: await db
          .select({ state: agents.state, stopReason: agents.stopReason })
          .from(agents)
          .where(eq(agents.taskId, childId)),
        cards: await db
          .select({ seq: taskCardChanges.cardChangeSeq })
          .from(taskCardChanges)
          .where(inArray(taskCardChanges.taskId, [s.taskId, childId])),
      });
      const before = await snapshot();
      await expect(
        mcpCancelGoalChildExact(
          db,
          session,
          { task_id: formatTaskRef(session.projectSlug, 2) },
          { commandId },
        ),
      ).rejects.toThrow(/no longer authoritative/i);
      expect(await snapshot()).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: cross-goal scoping is an IDOR-style authorization check kept isolated per rule 5.
  it("rejects a child that belongs to a different goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      // A real sibling goal in the same project; its child is out of scope.
      const otherGoalId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: otherGoalId,
          projectId: s.projectId,
          number: 90,
          kind: "goal",
          slug: "other-goal",
          title: "other",
          content: "c",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      await insertChild(db, s, { number: 2, status: "created", goalTaskId: otherGoalId });
      await expect(
        mcpCancelGoalChild(db, session, { task_id: formatTaskRef(session.projectSlug, 2) }),
      ).rejects.toThrow(/child task not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("promote_task_to_backlog", () => {
  it("promotes a created descendant out of the goal, keeps it goalie-operable, and refuses everything else", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const child = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      const leftover = await insertBacklogUnder(db, s, {
        number: 3,
        relatedTaskId: child,
        status: "created",
      });

      const readPromotionNotices = () =>
        db
          .select()
          .from(events)
          .where(and(eq(events.taskId, leftover), eq(events.eventType, "SystemInput")));
      expect(await readPromotionNotices()).toEqual([]);

      await mcpPromoteTaskToBacklog(db, session, {
        task_id: formatTaskRef(session.projectSlug, 3),
        reason: "not this goal",
      });
      const promoted = (await db.select().from(tasks).where(eq(tasks.id, leftover)).limit(1))[0];
      expect(promoted?.promotedToBacklogAt).not.toBeNull();
      // No longer a goal child (so the terminal cascade leaves it alone), but
      // still linked to the goal so the goalie can reach it and the sidebar can
      // group it.
      expect(promoted?.goalTaskId).toBeNull();
      expect(promoted?.relatedTaskId).toBe(s.taskId);

      expect(await readTaskStatus(db, promoted?.id)).toBe("created");

      expect(await readPromotionNotices()).toEqual([]);
      const promotedAt = promoted?.promotedToBacklogAt;
      await expect(
        mcpPromoteTaskToBacklog(db, session, { task_id: formatTaskRef(session.projectSlug, 3) }),
      ).resolves.toEqual({ ok: true, taskDbId: leftover });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, leftover)).limit(1))[0]
          ?.promotedToBacklogAt,
      ).toEqual(promotedAt);
      expect(await readPromotionNotices()).toEqual([]);

      // Not `created` → refused, and nothing written.
      const running = await insertBacklogUnder(db, s, {
        number: 4,
        relatedTaskId: child,
        status: "running",
      });
      await expect(
        mcpPromoteTaskToBacklog(db, session, { task_id: formatTaskRef(session.projectSlug, 4) }),
      ).rejects.toThrow(/setup/i);
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, running)).limit(1))[0]
          ?.promotedToBacklogAt,
      ).toBeNull();

      // Historical membership does not prevent explicit promotion.

      const queued = await insertBacklogUnder(db, s, {
        number: 5,
        relatedTaskId: child,
        status: "created",
      });
      await expect(
        mcpPromoteTaskToBacklog(db, session, { task_id: formatTaskRef(session.projectSlug, 5) }),
      ).resolves.toMatchObject({ ok: true });
      const stillQueued = (await db.select().from(tasks).where(eq(tasks.id, queued)).limit(1))[0];

      expect(stillQueued?.promotedToBacklogAt).toBeInstanceOf(Date);

      // Outside the goal's subtree → not found.
      const outsiderId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: outsiderId,
          projectId: s.projectId,
          number: 6,
          kind: "regular",
          workflowId: s.workflowId,
          slug: "outsider",
          title: "outsider",
          content: "c",
          deliveryCode: "required",
          resultRequirement: "required",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
        commandId: `test:goal-outsider:${outsiderId}`,
        ingress: "browser",

        receipt: { scope: "project", scopeId: s.projectId },
      });
      await expect(
        mcpPromoteTaskToBacklog(db, session, { task_id: formatTaskRef(session.projectSlug, 6) }),
      ).rejects.toThrow(/not found/i);
      // An outsider promoted elsewhere is still out of reach, not a replay.
      await db
        .update(tasks)
        .set({ promotedToBacklogAt: new Date() })
        .where(eq(tasks.id, outsiderId));
      await expect(
        mcpPromoteTaskToBacklog(db, session, { task_id: formatTaskRef(session.projectSlug, 6) }),
      ).rejects.toThrow(/not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: goalie-only gating is an authorization check kept isolated per rule 5.
  it("rejects a non-goalie session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await makeGoal(db);
      const plain = buildMcpSession(s, "coordinator");
      await expect(
        mcpPromoteTaskToBacklog(db, plain, { task_id: formatTaskRef(plain.projectSlug, 2) }),
      ).rejects.toThrow(/only available to the goalie/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("accept_result", () => {
  it("rejects a stale goalie generation before freezing the child writer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const freezeWriter = vi.fn();
      await expect(
        mcpAcceptResultExact(
          db,
          { ...session, executionGeneration: session.executionGeneration + 1 },
          {
            task_id: formatTaskRef(session.projectSlug, 2),
            merge_commit_sha: "a".repeat(40),
            ...result,
            expected_goal_task_id: formatTaskRef(session.projectSlug, 1),
          },
          { commandId: "test:stale-goalie-generation" },
          { freezeWriter },
        ),
      ).rejects.toThrow(/goalie session is no longer authoritative/i);
      expect(freezeWriter).not.toHaveBeenCalled();
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, childId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks the goalie process inside writer freeze before child mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      // Start and Result submission already own transcript history repairs.
      const effectsBefore = await readChildEffects(db, childId);
      const [beforeChild] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      if (!beforeChild) throw new Error("missing child coordinator");
      const replacementIncarnation = "00000000-0000-4000-8000-000000000677";
      const verifyResultLineage = vi.fn();
      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            task_id: formatTaskRef(session.projectSlug, 2),
            merge_commit_sha: "b".repeat(40),
            ...result,
            expected_goal_task_id: formatTaskRef(session.projectSlug, 1),
          },
          { commandId: "test:goalie-restart-during-accept" },
          {
            freezeWriter: async (input) => {
              await db
                .update(agents)
                .set({
                  executionGeneration: session.executionGeneration + 1,
                  turnIncarnationId: replacementIncarnation,
                })
                .where(eq(agents.id, session.agentId));
              return freezeGoalChildWriter(db, input);
            },
            verifyResultLineage,
          },
        ),
      ).rejects.toThrow(/authority is stale before writer freeze/i);
      expect(verifyResultLineage).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator"))),
      ).toEqual([beforeChild]);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, childId), eq(events.eventType, "AgentLifecycleStopRequested")),
          ),
      ).toEqual([]);
      expect(await readChildEffects(db, childId)).toEqual(effectsBefore);
      expect(await db.select().from(goalChildBranchHeads)).toEqual([]);
      expect(
        await db
          .select({ taskId: resultReviews.taskId, state: resultReviews.state })
          .from(resultReviews),
      ).toEqual([{ taskId: childId, state: "pending" }]);
      expect(
        (
          await db.execute<{ unpinned: boolean }>(
            sql`select (${wave1TaskRetentionUnpinnedSql(sql`${s.taskId}`)}) as unpinned`,
          )
        ).rows[0]?.unpinned,
      ).toBe(true);
      const pendingView = await loadTaskResultViews(db, childId);
      expect(pendingView.currentResult?.attempts[0]?.reviews).toEqual([]);

      await db
        .update(agents)
        .set({
          executionGeneration: session.executionGeneration,
          turnIncarnationId: null,
        })
        .where(eq(agents.id, session.agentId));
      const otherChildId = await insertChild(db, s, {
        number: 3,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const otherResult = await seedSubmittedGoalChildResult(db, otherChildId);
      const otherFreezeWriter = vi.fn();
      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            task_id: formatTaskRef(session.projectSlug, 3),
            merge_commit_sha: "b".repeat(40),
            ...otherResult,
            expected_goal_task_id: formatTaskRef(session.projectSlug, 1),
          },
          { commandId: "test:goalie-restart-during-accept" },
          { freezeWriter: otherFreezeWriter },
        ),
      ).rejects.toThrow(/command_id already belongs to a different Result review/i);
      expect(otherFreezeWriter).not.toHaveBeenCalled();
      await db
        .update(agents)
        .set({
          executionGeneration: session.executionGeneration + 1,
          turnIncarnationId: replacementIncarnation,
        })
        .where(eq(agents.id, session.agentId));

      await expect(
        mcpAcceptResult(
          db,
          { ...session, executionGeneration: session.executionGeneration + 1 },
          { task_id: formatTaskRef(session.projectSlug, 2), merge_commit_sha: "b".repeat(40) },
        ),
      ).resolves.toEqual({ ok: true, taskDbId: childId, pending: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets a competing change request invalidate acceptance before lineage I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const [childCoordinator] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      if (!childCoordinator) throw new Error("missing child coordinator");
      const incarnation = "00000000-0000-4000-8000-00000000067a";
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: 1,
          turnIncarnationId: incarnation,
          state: "working",
          pid: 680,
          turnEpoch: 1,
        })
        .where(eq(agents.id, childCoordinator.id));
      await seedAgentLifecycleProjection(db, childCoordinator.id);
      const [goalie] = await db
        .select({ spawnIncarnationId: agents.turnIncarnationId })
        .from(agents)
        .where(eq(agents.id, session.agentId));
      if (!goalie) throw new Error("missing goalie");
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test:changes-wins-after-freeze",
        accepted: true,
      });
      const verifyResultLineage = vi.fn();
      const winnerSnapshots: {
        childAgent: unknown[];
        childState: unknown[];
        attempt: unknown[];
        result: unknown[];
        reviews: unknown[];
        cards: unknown[];
        goal: unknown[];
        branchHeads: unknown[];
      }[] = [];
      const acceptance = mcpAcceptResultExact(
        db,
        session,
        {
          task_id: formatTaskRef(session.projectSlug, 2),
          merge_commit_sha: "b".repeat(40),
          ...result,
          expected_goal_task_id: formatTaskRef(session.projectSlug, 1),
        },
        { commandId: "test:accept-loses-after-freeze" },
        {
          freezeWriter: async ({ reviewOwner }) => {
            const freezeToken = `test-review-race:${reviewOwner.id}`;
            await db
              .update(agents)
              .set({
                goalAcceptanceFreezeToken: freezeToken,
                goalAcceptanceFreezeStopConfirmedAt: new Date(),
              })
              .where(eq(agents.id, childCoordinator.id));
            return {
              coordinatorAgentId: childCoordinator.id,
              executionGeneration: 1,
              branch: childCoordinator.branchName,
              freezeToken,
            };
          },
          beforeLineageIo: async () => {
            await requestGoalChildResultChanges(db, {
              taskId: childId,
              resultId: result.result_id,
              attemptId: result.attempt_id,
              goalTaskId: s.taskId,
              goalieAgentId: session.agentId,
              targetCoordinatorAgentId: childCoordinator.id,
              feedback: "Revise the submitted change before it is merged.",
              commandId: "test:changes-wins-after-freeze",
              goalieProcess: {
                executionGeneration: session.executionGeneration,
                spawnIncarnationId: goalie.spawnIncarnationId,
              },
            });
            winnerSnapshots.push({
              childAgent: await db
                .select()
                .from(agents)
                .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator"))),
              childState: await db.select().from(taskStates).where(eq(taskStates.taskId, childId)),
              attempt: await db
                .select()
                .from(resultAttempts)
                .where(eq(resultAttempts.id, result.attempt_id)),
              result: await db
                .select()
                .from(taskResults)
                .where(eq(taskResults.id, result.result_id)),
              reviews: await db
                .select()
                .from(resultReviews)
                .where(eq(resultReviews.taskId, childId)),
              cards: await db
                .select()
                .from(taskCardChanges)
                .where(inArray(taskCardChanges.taskId, [s.taskId, childId])),
              goal: await db.select().from(tasks).where(eq(tasks.id, s.taskId)),
              branchHeads: await db
                .select()
                .from(goalChildBranchHeads)
                .where(eq(goalChildBranchHeads.taskId, childId)),
            });
          },
          verifyResultLineage,
        },
      );
      await expect(acceptance).rejects.toThrow(
        /Result attempt is stale|review authority is stale/i,
      );
      expect(verifyResultLineage).not.toHaveBeenCalled();
      const winnerSnapshot = winnerSnapshots[0];
      if (!winnerSnapshot) throw new Error("change request did not complete");
      await expect(
        recordGoalChildBranchHead(db, {
          taskId: childId,
          projectId: s.projectId,
          coordinatorAgentId: childCoordinator.id,
          executionGeneration: 1,
          branch: childCoordinator.branchName,
          headSha: "b".repeat(40),
          freezeToken: `test-review-race:${result.attempt_id}`,
          goalReviewAuthority: {
            goalTaskId: s.taskId,
            goalieAgentId: session.agentId,
            executionGeneration: session.executionGeneration,
            spawnIncarnationId: goalie.spawnIncarnationId,
            resultId: result.result_id,
            attemptId: result.attempt_id,
          },
        }),
      ).rejects.toThrow(/review authority is stale before branch fence/i);
      expect(
        await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator"))),
      ).toEqual(winnerSnapshot.childAgent);
      expect(await db.select().from(taskStates).where(eq(taskStates.taskId, childId))).toEqual(
        winnerSnapshot.childState,
      );
      expect(
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attempt_id)),
      ).toEqual(winnerSnapshot.attempt);
      expect(
        await db.select().from(taskResults).where(eq(taskResults.id, result.result_id)),
      ).toEqual(winnerSnapshot.result);
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, childId)),
      ).toEqual(winnerSnapshot.reviews);
      expect(
        await db
          .select()
          .from(taskCardChanges)
          .where(inArray(taskCardChanges.taskId, [s.taskId, childId])),
      ).toEqual(winnerSnapshot.cards);
      expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual(
        winnerSnapshot.goal,
      );
      expect(
        await db
          .select()
          .from(goalChildBranchHeads)
          .where(eq(goalChildBranchHeads.taskId, childId)),
      ).toEqual(winnerSnapshot.branchHeads);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps StopRequested projection-neutral and lets only the exact exit settle it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const [childCoordinator] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      if (!childCoordinator) throw new Error("missing child coordinator");
      const incarnation = "00000000-0000-4000-8000-000000000678";
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: 1,
          turnIncarnationId: incarnation,
          state: "working",
          pid: 678,
          turnEpoch: 1,
        })
        .where(eq(agents.id, childCoordinator.id));
      await seedAgentLifecycleProjection(db, childCoordinator.id);
      const [goalie] = await db
        .select({
          executionGeneration: agents.executionGeneration,
          spawnIncarnationId: agents.turnIncarnationId,
        })
        .from(agents)
        .where(eq(agents.id, session.agentId));
      if (!goalie) throw new Error("missing goalie");
      const projectionColumns = {
        state: agents.state,
        pid: agents.pid,
        runtimeId: agents.runtimeId,
        executionGeneration: agents.executionGeneration,
        turnIncarnationId: agents.turnIncarnationId,
        runningMs: agents.runningMs,
        runningSince: agents.runningSince,
        stoppedAt: agents.stoppedAt,
      };
      const [before] = await db
        .select(projectionColumns)
        .from(agents)
        .where(eq(agents.id, childCoordinator.id));
      const writerFreeze = await freezeGoalChildWriter(
        db,
        {
          taskId: childId,
          projectId: s.projectId,
          reviewOwner: { kind: "result_attempt", id: result.attempt_id },
          goalReviewAuthority: {
            goalTaskId: s.taskId,
            goalieAgentId: session.agentId,
            ...goalie,
            resultId: result.result_id,
            attemptId: result.attempt_id,
          },
        },
        {
          afterPrepared: async () => {
            const [prepared] = await db
              .select(projectionColumns)
              .from(agents)
              .where(eq(agents.id, childCoordinator.id));
            expect(prepared).toEqual(before);
            await db.transaction((tx) =>
              rebuildAgentLifecycleProjection(tx, childId, childCoordinator.id),
            );
            const [rebuilt] = await db
              .select(projectionColumns)
              .from(agents)
              .where(eq(agents.id, childCoordinator.id));
            expect(rebuilt).toEqual(before);
            const [ownerAfterRebuild] = await db
              .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
              .from(agents)
              .where(eq(agents.id, childCoordinator.id));
            if (!ownerAfterRebuild?.lastLifecycleEventId) {
              throw new Error("missing lifecycle owner after rebuild");
            }
            const staleExit = await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: childId,
                agentId: childCoordinator.id,
                dedupeKey: `test:goal-freeze-stale-exit:${childId}`,
                previousLifecycleEventId: ownerAfterRebuild.lastLifecycleEventId,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleExited",
                  agentId: childCoordinator.id,
                  runtimeId,
                  executionGeneration: 1,
                  spawnIncarnationId: "00000000-0000-4000-8000-000000000679",
                  exitCode: 0,
                  signal: null,
                  reason: "stopped",
                },
              }),
            );
            expect(staleExit.applied).toBe(false);
            expect(
              await db
                .select(projectionColumns)
                .from(agents)
                .where(eq(agents.id, childCoordinator.id)),
            ).toEqual([before]);
            const exactExit = await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: childId,
                agentId: childCoordinator.id,
                dedupeKey: `test:goal-freeze-exact-exit:${childId}`,
                previousLifecycleEventId: staleExit.event.id,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleExited",
                  agentId: childCoordinator.id,
                  runtimeId,
                  executionGeneration: 1,
                  spawnIncarnationId: incarnation,
                  exitCode: 0,
                  signal: null,
                  reason: "stopped",
                },
              }),
            );
            expect(exactExit.applied).toBe(true);
            await db.transaction((tx) =>
              rebuildAgentLifecycleProjection(tx, childId, childCoordinator.id),
            );
          },
        },
      );
      expect(writerFreeze).toMatchObject({
        coordinatorAgentId: childCoordinator.id,
        executionGeneration: 1,
        branch: childCoordinator.branchName,
      });
      const [frozen] = await db.select().from(agents).where(eq(agents.id, childCoordinator.id));
      expect(frozen).toMatchObject({
        state: "unknown",
        pid: null,
        runtimeId,
        executionGeneration: 1,
        turnIncarnationId: incarnation,
        goalAcceptanceFreezeToken: `goal-acceptance:${childId}:result_attempt:${result.attempt_id}`,
      });
      expect(frozen?.goalAcceptanceFreezeStopConfirmedAt).toBeInstanceOf(Date);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, childId), eq(events.eventType, "AgentLifecycleStopRequested")),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for an exit that lands after the StopAgent ACK and settles the stop once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const writer = await seedLiveChildWriter(db);
      let exitLanded: Promise<void> | undefined;
      const ack = writer.send.getMockImplementation();
      if (!ack) throw new Error("fake runtime missing");
      writer.send.mockImplementation(async (...args) => {
        const response = await ack(...args);
        // The runtime ACKs once the terminal signal is broadcast; the server
        // ingests the exit later. Land it only after the stop went ambiguous.
        exitLanded = (async () => {
          for (;;) {
            const [effect] = await writer.stopEffects();
            if (effect?.state === "ambiguous") break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await writer.appendExactExit();
        })();
        return response;
      });

      const frozen = await freezeGoalChildWriter(db, writer.freezeInput);
      await exitLanded;

      expect(frozen.coordinatorAgentId).toBe(writer.childCoordinator.id);
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, writer.childCoordinator.id));
      expect(coordinator?.state).toBe("unknown");
      expect(coordinator?.goalAcceptanceFreezeStopConfirmedAt).toBeInstanceOf(Date);
      expect(await writer.stopEffects()).toEqual([{ state: "succeeded", attemptState: "acked" }]);
      expect(writer.send.mock.calls.map((call) => call[1].type)).toEqual(["StopAgent"]);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("settles an ambiguous freeze stop on retry without a second StopAgent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const writer = await seedLiveChildWriter(db);
      await expect(
        freezeGoalChildWriter(db, writer.freezeInput, { exitWaitMs: 0 }),
      ).rejects.toThrow(/goal-child writer stop is not confirmed/);
      expect(await writer.stopEffects()).toEqual([
        { state: "ambiguous", attemptState: "dispatched" },
      ]);

      await writer.appendExactExit();
      const frozen = await freezeGoalChildWriter(db, writer.freezeInput);

      expect(frozen.coordinatorAgentId).toBe(writer.childCoordinator.id);
      expect(await writer.stopEffects()).toEqual([{ state: "succeeded", attemptState: "acked" }]);
      expect(writer.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a child parked dormant mid-review through the real writer freeze", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const writer = await seedLiveChildWriter(db);
      const { session } = writer;
      // The coordinator already exited on its idle TTL before the park.
      await writer.appendExactExit();
      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: DORMANCY_PARK_STOP_REASON })
        .where(eq(agents.id, writer.childCoordinator.id));
      await parkChildDormant(db, writer.childId, "assess");
      const result = {
        attempt_ref: await resultAttemptRefFor(
          db,
          session.projectSlug,
          writer.freezeInput.goalReviewAuthority.attemptId,
        ),
      };
      const taskRef = formatTaskRef(session.projectSlug, 2);

      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            task_id: taskRef,
            merge_commit_sha: "c".repeat(40),
            attempt_ref: result.attempt_ref,
            owner_ref: result.attempt_ref,
            ...(await exactChildRelation(db, session, taskRef)),
          },
          { commandId: "test:dormant-review-accept" },
          {
            verifyResultLineage: async ({ mergeSha, writerFreeze }) => {
              const branchFence = await recordGoalChildBranchHead(db, {
                taskId: writer.childId,
                projectId: writer.freezeInput.projectId,
                coordinatorAgentId: writerFreeze.coordinatorAgentId,
                executionGeneration: writerFreeze.executionGeneration,
                branch: writerFreeze.branch,
                headSha: "b".repeat(40),
                freezeToken: writerFreeze.freezeToken,
                goalReviewAuthority: writer.freezeInput.goalReviewAuthority,
              });
              return { acceptedHeadSha: "b".repeat(40), mergeSha, branchFence };
            },
          },
        ),
      ).resolves.toEqual({ ok: true, taskDbId: writer.childId, pending: false });

      expect(await writer.stopEffects()).toEqual([expect.objectContaining({ state: "succeeded" })]);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, writer.childId)))[0],
      ).toMatchObject({ phase: "closed" });
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, writer.childId)),
      ).toEqual([]);
      expect(
        await db
          .select({ decision: resultReviews.decision, state: resultReviews.state })
          .from(resultReviews)
          .where(eq(resultReviews.taskId, writer.childId)),
      ).toEqual([{ decision: "accept", state: "committed" }]);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts a child integrated through an accepted sibling's goal merge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ runtimeId, branchName: "goal-branch" })
        .where(eq(agents.id, s.coordinator.id));
      mockRepoAuthority();
      // The child is integrated through a fix-up sibling whose head merges the
      // child's head. The goal merge's second parent is the sibling's head, so
      // the child's head is only an ancestor of it, not a direct parent.
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const fixupId = await insertChild(db, s, {
        number: 3,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const childResult = await seedSubmittedGoalChildResult(db, childId);
      const fixupResult = await seedSubmittedGoalChildResult(db, fixupId);
      const [childFrozen] = await db
        .select({ headSha: resultItems.snapshotHeadSha })
        .from(resultItems)
        .where(eq(resultItems.snapshotSourceTaskId, childId));
      const childHead = childFrozen?.headSha;
      if (!childHead) throw new Error("child frozen head missing");
      const fixupHead = "b".repeat(40);
      await db
        .update(resultItems)
        .set({ snapshotHeadSha: fixupHead })
        .where(eq(resultItems.snapshotSourceTaskId, fixupId));
      const goalBase = "d".repeat(40);
      const mergeSha = "c".repeat(40);
      const canonicalHead = "e".repeat(40);
      const inspection = { submittedIsAncestor: true, mergeIsOnCanonicalFirstParent: true };
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const command = args[1];
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          ok: true,
          result:
            command.type === "WorktreeStatus"
              ? {
                  gitBacked: true,
                  branch: "goal-branch",
                  head: canonicalHead,
                  dirty: false,
                  changedPaths: [],
                  changedCount: 0,
                }
              : {
                  submittedSha: command.type === "InspectGitMerge" ? command.submittedSha : "",
                  acceptedHeadSha: fixupHead,
                  mergeCommitSha: mergeSha,
                  parentShas: [goalBase, fixupHead],
                  submittedIsAncestor:
                    command.type === "InspectGitMerge" && command.submittedSha === fixupHead
                      ? true
                      : inspection.submittedIsAncestor,
                  acceptedIsAncestorOfMerge: true,
                  canonicalHeadSha: canonicalHead,
                  mergeIsOnCanonicalFirstParent: inspection.mergeIsOnCanonicalFirstParent,
                },
        } as never;
      });
      const hooks = {
        freezeWriter: (input: Parameters<typeof freezeGoalChildWriterForLineageTest>[1]) =>
          freezeGoalChildWriterForLineageTest(db, input),
      };
      const acceptInput = async (number: number, result: typeof childResult) => ({
        task_id: formatTaskRef(session.projectSlug, number),
        merge_commit_sha: mergeSha,
        ...result,
        ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, number))),
      });
      const childInput = await acceptInput(2, childResult);
      const childIdentity = { commandId: "test:transitive-child-accept" };
      const refusal = "goal merge does not contain the canonical child Result lineage";

      // No sibling has been accepted at this merge yet.
      await expect(
        mcpAcceptResultExact(db, session, childInput, childIdentity, hooks),
      ).rejects.toThrow(
        `${refusal}: frozen child head ${childHead} is not the merge's direct second parent ${fixupHead}, and ${fixupHead} is not the accepted head of another goal child accepted at this merge`,
      );

      await mcpAcceptResultExact(
        db,
        session,
        await acceptInput(3, fixupResult),
        { commandId: "test:transitive-fixup-accept" },
        hooks,
      );

      inspection.submittedIsAncestor = false;
      await expect(
        mcpAcceptResultExact(db, session, childInput, childIdentity, hooks),
      ).rejects.toThrow(
        `${refusal}: frozen child head ${childHead} is not an ancestor of the merge's second parent ${fixupHead}`,
      );
      inspection.submittedIsAncestor = true;
      inspection.mergeIsOnCanonicalFirstParent = false;
      await expect(
        mcpAcceptResultExact(db, session, childInput, childIdentity, hooks),
      ).rejects.toThrow(
        `${refusal}: merge ${mergeSha} is not on the goal branch's first-parent line`,
      );
      inspection.mergeIsOnCanonicalFirstParent = true;

      await expect(
        mcpAcceptResultExact(db, session, childInput, childIdentity, hooks),
      ).resolves.toEqual({ ok: true, taskDbId: childId, pending: false });
      const reviews = await db
        .select({
          taskId: resultReviews.taskId,
          state: resultReviews.state,
          acceptedHeadSha: resultReviews.acceptedHeadSha,
          mergeSha: resultReviews.goalMergeSha,
        })
        .from(resultReviews)
        .where(eq(resultReviews.decision, "accept"));
      expect(reviews).toEqual(
        expect.arrayContaining([
          { taskId: fixupId, state: "committed", acceptedHeadSha: fixupHead, mergeSha },
          { taskId: childId, state: "committed", acceptedHeadSha: childHead, mergeSha },
        ]),
      );
      expect((await resolveTaskState(db, childId))?.phase).toBe("closed");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts the frozen submitted head as the merge parent without probing the stopped child", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ runtimeId, branchName: "goal-branch" })
        .where(eq(agents.id, s.coordinator.id));
      mockRepoAuthority();
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const submittedHead = "a".repeat(40);
      let mergedChildHead = "b".repeat(40);
      let inspectionError: Error | null = null;
      const mergeSha = "c".repeat(40);
      const canonicalHead = "e".repeat(40);
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          await runSendBoundary(args);
          const command = args[1];
          if (command.type === "InspectGitMerge" && inspectionError) throw inspectionError;
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: ulid(),
            ok: true,
            result:
              command.type === "WorktreeStatus"
                ? {
                    gitBacked: true,
                    branch: "goal-branch",
                    head: canonicalHead,
                    dirty: false,
                    changedPaths: [],
                    changedCount: 0,
                  }
                : {
                    submittedSha: submittedHead,
                    acceptedHeadSha: mergedChildHead,
                    mergeCommitSha: mergeSha,
                    parentShas: ["d".repeat(40), mergedChildHead],
                    submittedIsAncestor: true,
                    acceptedIsAncestorOfMerge: true,
                    canonicalHeadSha: canonicalHead,
                    mergeIsOnCanonicalFirstParent: true,
                  },
          } as never;
        },
      );

      const completionInput = {
        task_id: formatTaskRef(session.projectSlug, 2),
        merge_commit_sha: mergeSha,
        ...result,
        ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, 2))),
      };
      const hooks = {
        freezeWriter: (input: Parameters<typeof freezeGoalChildWriterForLineageTest>[1]) =>
          freezeGoalChildWriterForLineageTest(db, input),
      };
      const identity = { commandId: "test:canonical-goal-acceptance" };
      const invalidMerge = new runtimeCommands.CommandAckRejectedError(
        "invalid-merge",
        "InspectGitMerge supplied commit has no child-side parent",
      );
      for (const error of [
        invalidMerge,
        new runtimeCommands.CommandAckRejectedError("lineage-rejected", "private runtime detail"),
        new Error("Failed query: select private_lineage from tasks"),
      ]) {
        inspectionError = error;
        const refused = error === invalidMerge;
        await expect(
          mcpAcceptResultExact(db, session, completionInput, identity, hooks),
        ).rejects.toMatchObject({
          message: refused
            ? `goal merge does not contain the canonical child Result lineage: merge ${mergeSha} has no second parent; it must be a two-parent merge`
            : error instanceof runtimeCommands.CommandAckRejectedError
              ? error.message
              : "Internal server error",
          failure: !refused,
          cause: error,
        });
      }
      inspectionError = null;
      // A merge of a child commit past the frozen submitted head is refused:
      // the frozen head is the only child head acceptance can carry.
      await expect(
        mcpAcceptResultExact(db, session, completionInput, identity, hooks),
      ).rejects.toThrow(
        `goal merge does not contain the canonical child Result lineage: frozen child head ${submittedHead} is not the merge's direct second parent ${mergedChildHead}, and ${mergedChildHead} is not the accepted head of another goal child accepted at this merge`,
      );
      send.mockClear();
      mergedChildHead = submittedHead;
      // A quiescence replay can queue the same review after its first copy is consumed.
      // Acceptance retires that copy, including an input already queued in the runtime.
      const staleReviewId = ulid();
      const deliveryAttemptId = crypto.randomUUID();
      const sentSpawnIncarnationId = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id: staleReviewId,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        sourceChildTaskId: childId,
        kind: "goal_child_notice",
        payload: "Frozen child Result review",
        notificationId: `goal-result-review:${result.attempt_id}`,
        deliveryAttemptId,
        sentSpawnIncarnationId,
        dispatchClaimedAt: new Date(),
      });
      await mcpAcceptResultExact(db, session, completionInput, identity, hooks);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, staleReviewId)),
      ).toEqual([]);
      expect(
        await db
          .select({ deliveryAttemptId: pendingInputCancellations.deliveryAttemptId })
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
      ).toEqual([{ deliveryAttemptId }]);
      expect(send.mock.calls.map((call) => call[1].type)).toEqual([
        "WorktreeStatus",
        "InspectGitMerge",
      ]);
      expect(send.mock.calls[0]?.[1]).toMatchObject({ agentId: String(session.agentId) });
      expect(send.mock.calls[1]?.[1]).toMatchObject({
        submittedSha: submittedHead,
        mergeSha,
        canonicalBranchRef: "refs/heads/goal-branch",
      });
      expect(send.mock.calls[1]?.[1]).not.toHaveProperty("acceptedHeadSha");
      const [review] = await db
        .select({
          acceptedHeadSha: resultReviews.acceptedHeadSha,
          mergeSha: resultReviews.goalMergeSha,
        })
        .from(resultReviews)
        .where(eq(resultReviews.taskId, childId));
      expect(review).toEqual({ acceptedHeadSha: submittedHead, mergeSha });
      await db.update(agents).set({ runtimeId: null }).where(eq(agents.taskId, childId));
      await expect(
        mcpAcceptResultExact(db, session, completionInput, identity, hooks),
      ).resolves.toEqual({
        ok: true,
        taskDbId: childId,
        pending: false,
      });
      expect(send).toHaveBeenCalledTimes(2);

      const closed = await resolveTaskState(db, childId);
      if (closed?.phase !== "closed") throw new Error("accepted child did not close");
      const [closedRow] = await db
        .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, childId));
      if (!closedRow?.lastLifecycleEventId) throw new Error("accepted child owner missing");
      const [childCoordinator] = await db
        .select({ id: agents.id, executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")))
        .limit(1);
      if (!childCoordinator) throw new Error("accepted child coordinator missing");
      await runGuardedReopenCommand(db, {
        taskId: childId,
        commandId: "test:goal-child-followup",
        expectedRevision: closed.revision,
        expectedCycle: closed.cycle,
        terminalEventId: closedRow.lastLifecycleEventId,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "success_followup", toPhase: "execute" },
        followupOwner: {
          agentId: childCoordinator.id,
          executionGeneration: childCoordinator.executionGeneration,
          branchName: "",
        },
      });
      await db
        .update(agents)
        .set({
          goalAcceptanceFreezeToken: null,
          goalAcceptanceFreezeStopConfirmedAt: null,
        })
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      await expect(
        mcpAcceptResultExact(db, session, completionInput, identity, hooks),
      ).resolves.toEqual({ ok: true, taskDbId: childId, pending: false });
      await expect(
        mcpAcceptResultExact(
          db,
          session,
          { ...completionInput, merge_commit_sha: "f".repeat(40) },
          identity,
          hooks,
        ),
      ).rejects.toThrow(/different Result review/i);
      const conflictingAttemptRef = formatResultAttemptRef(session.projectSlug, 2_000_000_000, 1);
      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            ...completionInput,
            attempt_ref: conflictingAttemptRef,
            owner_ref: conflictingAttemptRef,
          },
          identity,
          hooks,
        ),
      ).rejects.toThrow(/not found/i);
      await expect(
        mcpRequestChanges(
          db,
          session,
          {
            ref: completionInput.attempt_ref,
            assignment: "Changed action must not reuse acceptance authority",
          },
          identity,
        ),
      ).rejects.toThrow(/different Result review/i);

      const siblingId = await insertChild(db, s, {
        number: 3,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const siblingResult = await seedSubmittedGoalChildResult(db, siblingId);
      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            task_id: formatTaskRef(session.projectSlug, 3),
            merge_commit_sha: mergeSha,
            ...siblingResult,
            ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, 3))),
          },
          identity,
          hooks,
        ),
      ).rejects.toThrow(/different Result review/i);

      const otherGoal = await makeGoal(db);
      const otherChildId = await insertChild(db, otherGoal.s, {
        number: 2,
        status: "review",
        goalTaskId: otherGoal.s.taskId,
        withCoordinator: true,
      });
      const otherResult = await seedSubmittedGoalChildResult(db, otherChildId);
      await expect(
        mcpAcceptResultExact(
          db,
          otherGoal.session,
          {
            task_id: formatTaskRef(otherGoal.session.projectSlug, 2),
            merge_commit_sha: mergeSha,
            ...otherResult,
            ...(await exactChildWitness(
              db,
              otherGoal.session,
              formatTaskRef(otherGoal.session.projectSlug, 2),
            )),
          },
          identity,
          hooks,
        ),
      ).rejects.toThrow(/different Result review/i);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["fix", "answer", "pending"] as const)(
    "accepts a merged child Result over a %s finding and publishes its removal",
    async (decision) => {
      const { db, pglite } = await createTestDatabase();
      let subscriber: ReturnType<typeof subscribeTestNotifications> | undefined;
      try {
        const { s, session } = await makeGoal(db);
        const childId = await insertChild(db, s, {
          number: 2,
          status: "review",
          goalTaskId: s.taskId,
          withCoordinator: true,
        });
        const result = await seedSubmittedGoalChildResult(db, childId);
        const findingId = await addResultFinding(db, {
          taskId: childId,
          attemptId: result.attempt_id,
          decision: decision === "pending" ? undefined : decision,
          decisionStatus: decision === "pending" ? "pending" : "resolved",
        });
        const card = await raiseTestMergeBlockedNotification(
          db,
          { ...s, taskId: childId },
          { resultId: result.result_id, attemptId: result.attempt_id },
        );
        subscriber = subscribeTestNotifications(s);
        await expect(
          mcpAcceptResult(db, session, {
            task_id: formatTaskRef(session.projectSlug, 2),
            merge_commit_sha: "c".repeat(40),
          }),
        ).resolves.toMatchObject({ ok: true });
        expect(await readTaskStatus(db, childId)).toBe("completed");
        expect((await notificationRow(db, card.id)).state).toBe("resolved");
        for (const frames of subscriber.clients)
          expect(
            frames.some((frame) => frame.accountId === s.accountId && frame.cards.length === 0),
          ).toBe(true);
        expect(
          await db
            .select({
              status: validationFindings.status,
              closedReason: validationFindings.closedReason,
            })
            .from(validationFindings)
            .where(eq(validationFindings.id, findingId)),
        ).toEqual([{ status: "closed", closedReason: "accepted" }]);
      } finally {
        subscriber?.close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("marks reviewed children completed and refuses cleanup while a worker is still live", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);

      // variant: marks a reviewed child completed and records the merge sha
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
      });
      await mcpAcceptResult(db, session, {
        task_id: formatTaskRef(session.projectSlug, 2),
        merge_commit_sha: "c".repeat(40),
      });
      const child = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(await readTaskStatus(db, child?.id)).toBe("completed");
      const [review] = await db
        .select({
          acceptedHeadSha: resultReviews.acceptedHeadSha,
          mergeSha: resultReviews.goalMergeSha,
        })
        .from(resultReviews)
        .where(eq(resultReviews.taskId, childId));
      expect(review).toEqual({
        acceptedHeadSha: "b".repeat(40),
        mergeSha: "c".repeat(40),
      });

      // variant: rejects completing an already-terminal child
      await insertChild(db, s, { number: 3, status: "cancelled", goalTaskId: s.taskId });
      await expect(
        mcpAcceptResult(db, session, {
          task_id: formatTaskRef(session.projectSlug, 3),
          merge_commit_sha: "c".repeat(40),
        }),
      ).rejects.toThrow(/Result attempt|review owner/i);

      // variant: stops the child's live agents on completion (no leaked agents)
      const childId2 = await insertChild(db, s, {
        number: 4,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await db.update(agents).set({ runtimeId }).where(eq(agents.taskId, childId2));
      await db.insert(agents).values({
        taskId: childId2,
        runtimeId,
        roleId: s.coordinatorRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/wt-worker",
        branchName: "child-worker",
        wireName: "worker",
        instanceIndex: 2,
      });
      await expect(
        mcpAcceptResult(db, session, {
          task_id: formatTaskRef(session.projectSlug, 4),
          merge_commit_sha: "c".repeat(40),
        }),
      ).rejects.toThrow(/workers must be stopped/i);
      expect(await readTaskStatus(db, childId2)).toBe("review");
      await db
        .update(agents)
        .set({ state: "unknown" })
        .where(and(eq(agents.taskId, childId2), eq(agents.wireName, "worker")));
      await mcpAcceptResult(db, session, {
        task_id: formatTaskRef(session.projectSlug, 4),
        merge_commit_sha: "c".repeat(40),
      });
      const child2 = (await db.select().from(tasks).where(eq(tasks.id, childId2)).limit(1))[0];
      expect(await readTaskStatus(db, child2?.id)).toBe("completed");
      const childAgents = await db.select().from(agents).where(eq(agents.taskId, childId2));
      expect(childAgents.length).toBeGreaterThan(0);
      const removals = await db
        .select({
          agentId: agentDataRemovals.agentId,
          runtimeId: agentDataRemovals.runtimeId,
          scope: agentDataRemovals.scope,
        })
        .from(agentDataRemovals)
        .innerJoin(agents, eq(agents.id, agentDataRemovals.agentId))
        .where(eq(agents.taskId, childId2))
        .orderBy(agents.id);
      expect(removals).toEqual(
        childAgents
          .flatMap((agent) =>
            agent.runtimeId === null
              ? []
              : [
                  {
                    agentId: agent.id,
                    runtimeId: agent.runtimeId,
                    scope: "checkout",
                  },
                ],
          )
          .sort((a, b) => a.agentId - b.agentId),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses unrelated merge lineage before acceptance or cleanup", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ runtimeId, branchName: "goal-branch" })
        .where(eq(agents.id, s.coordinator.id));
      mockRepoAuthority();
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const effectsBefore = await readChildEffects(db, childId);
      const mergeSha = "d".repeat(40);
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const command = args[1];
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          ok: true,
          result:
            command.type === "WorktreeStatus"
              ? {
                  gitBacked: true,
                  branch:
                    command.agentId === String(session.agentId) ? "goal-branch" : "child-branch",
                  head: command.agentId === String(session.agentId) ? mergeSha : "b".repeat(40),
                  dirty: false,
                  changedPaths: [],
                  changedCount: 0,
                }
              : {
                  submittedSha: "a".repeat(40),
                  acceptedHeadSha: "b".repeat(40),
                  mergeCommitSha: mergeSha,
                  parentShas: ["c".repeat(40), "b".repeat(40)],
                  submittedIsAncestor: true,
                  acceptedIsAncestorOfMerge: false,
                  canonicalHeadSha: mergeSha,
                  mergeIsOnCanonicalFirstParent: true,
                },
        } as never;
      });
      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            task_id: formatTaskRef(session.projectSlug, 2),
            merge_commit_sha: mergeSha,
            ...result,
            ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, 2))),
          },
          undefined,
          {
            freezeWriter: (input) => freezeGoalChildWriterForLineageTest(db, input),
          },
        ),
      ).rejects.toThrow(/does not contain the canonical child Result lineage/);
      expect(await readTaskStatus(db, childId)).toBe("review");
      const [storedResult] = await db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, result.result_id));
      expect(storedResult?.state).toBe("open");
      expect(await readChildEffects(db, childId)).toEqual(effectsBefore);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    {
      label: "child tip supplied as merge",
      suppliedSha: "6".repeat(40),
      canonicalHead: "7".repeat(40),
      onCanonicalBranch: false,
    },
    {
      label: "later unrelated goal commit supplied as merge",
      suppliedSha: "8".repeat(40),
      canonicalHead: "8".repeat(40),
      onCanonicalBranch: true,
    },
  ])("refuses $label", async ({ suppliedSha, canonicalHead, onCanonicalBranch }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ runtimeId, branchName: "goal-branch" })
        .where(eq(agents.id, s.coordinator.id));
      mockRepoAuthority();
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const effectsBefore = await readChildEffects(db, childId);
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const command = args[1];
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          ok: true,
          result:
            command.type === "WorktreeStatus"
              ? {
                  gitBacked: true,
                  branch:
                    command.agentId === String(session.agentId) ? "goal-branch" : "child-branch",
                  head:
                    command.agentId === String(session.agentId) ? canonicalHead : "b".repeat(40),
                  dirty: false,
                  changedPaths: [],
                  changedCount: 0,
                }
              : {
                  submittedSha: "a".repeat(40),
                  acceptedHeadSha: suppliedSha,
                  mergeCommitSha: suppliedSha,
                  parentShas: ["9".repeat(40)],
                  submittedIsAncestor: true,
                  acceptedIsAncestorOfMerge: true,
                  canonicalHeadSha: canonicalHead,
                  mergeIsOnCanonicalFirstParent: onCanonicalBranch,
                },
        } as never;
      });

      await expect(
        mcpAcceptResultExact(
          db,
          session,
          {
            task_id: formatTaskRef(session.projectSlug, 2),
            merge_commit_sha: suppliedSha,
            ...result,
            ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, 2))),
          },
          undefined,
          {
            freezeWriter: (input) => freezeGoalChildWriterForLineageTest(db, input),
          },
        ),
      ).rejects.toThrow(/does not contain the canonical child Result lineage/);
      expect(await readTaskStatus(db, childId)).toBe("review");
      expect(await readChildEffects(db, childId)).toEqual(effectsBefore);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("update_child", () => {
  it("leaves a promoted child unseen after a goalie text edit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      const textSeqOf = async () =>
        (await db.select({ textSeq: tasks.textSeq }).from(tasks).where(eq(tasks.id, childId)))[0]
          ?.textSeq ?? -1;
      const seenAt = await textSeqOf();
      await markTaskSeen(db, { userId: s.userId, taskId: childId, seq: seenAt, textSeq: seenAt });

      await mcpUpdateChild(db, session, {
        task_id: formatTaskRef(session.projectSlug, 2),
        title: "goalie rewrite",
      });
      // Rewriting the same title is not a text change.
      await mcpUpdateChild(db, session, {
        task_id: formatTaskRef(session.projectSlug, 2),
        title: "goalie rewrite",
      });
      expect(await textSeqOf()).toBe(seenAt + 1);

      await mcpPromoteTaskToBacklog(db, session, {
        task_id: formatTaskRef(session.projectSlug, 2),
        reason: "outside target",
      });
      const [seen] = await db
        .select({ seenSeq: userTaskSeen.seenSeq })
        .from(userTaskSeen)
        .where(and(eq(userTaskSeen.userId, s.userId), eq(userTaskSeen.taskId, childId)));
      expect(isDraftUnseen({ phase: "setup", textSeq: await textSeqOf() }, seen?.seenSeq)).toBe(
        true,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("edits a created child; rejects editing a non-created child", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);

      // variant: edits a created child
      const childId = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      await mcpUpdateChild(db, session, {
        task_id: formatTaskRef(session.projectSlug, 2),
        title: "new title",
      });
      const child = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(child?.title).toBe("new title");

      // variant: rejects editing a child that is not `created`
      await insertChild(db, s, { number: 3, status: "running", goalTaskId: s.taskId });
      await expect(
        mcpUpdateChild(db, session, {
          task_id: formatTaskRef(session.projectSlug, 3),
          title: "x",
        }),
      ).rejects.toThrow(/created/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("versions the child and parent once for edit, promotion, and cancellation replays", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const edited = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      const promoted = await insertChild(db, s, {
        number: 3,
        status: "created",
        goalTaskId: s.taskId,
      });
      const cancelled = await insertChild(db, s, {
        number: 4,
        status: "created",
        goalTaskId: s.taskId,
      });
      const counts = async () => {
        const rows = await db
          .select({ taskId: taskCardChanges.taskId })
          .from(taskCardChanges)
          .where(inArray(taskCardChanges.taskId, [s.taskId, edited, promoted, cancelled]));
        return rows.reduce<Record<string, number>>((result, row) => {
          result[row.taskId] = (result[row.taskId] ?? 0) + 1;
          return result;
        }, {});
      };
      const before = await counts();

      const editInput = { task_id: formatTaskRef(session.projectSlug, 2), title: "edited once" };
      await mcpUpdateChild(db, session, editInput);
      const afterEdit = await counts();
      await mcpUpdateChild(db, session, editInput);
      expect(await counts()).toEqual(afterEdit);
      expect(afterEdit[edited]).toBe((before[edited] ?? 0) + 1);
      expect(afterEdit[s.taskId]).toBe((before[s.taskId] ?? 0) + 1);

      const promoteCommand = { commandId: "test:promote-goal-child:replay" };
      const promoteInput = {
        task_id: formatTaskRef(session.projectSlug, 3),
        reason: "outside target",
      };
      await mcpPromoteTaskToBacklogExact(db, session, promoteInput, promoteCommand);
      const afterPromote = await counts();
      await mcpPromoteTaskToBacklogExact(db, session, promoteInput, promoteCommand);
      expect(await counts()).toEqual(afterPromote);
      expect(afterPromote[promoted]).toBe((afterEdit[promoted] ?? 0) + 1);
      expect(afterPromote[s.taskId]).toBe((afterEdit[s.taskId] ?? 0) + 1);

      const cancelCommand = { commandId: "test:cancel-goal-child:replay" };
      const cancelInput = { task_id: formatTaskRef(session.projectSlug, 4) };
      await mcpCancelGoalChildExact(db, session, cancelInput, cancelCommand);
      const afterCancel = await counts();
      await mcpCancelGoalChildExact(db, session, cancelInput, cancelCommand);
      expect(await counts()).toEqual(afterCancel);
      expect(afterCancel[cancelled]).toBe((afterPromote[cancelled] ?? 0) + 1);
      expect(afterCancel[s.taskId]).toBe((afterPromote[s.taskId] ?? 0) + 1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal-child Plan review flow", () => {
  it("holds a core child after automatic validation and lets the goalie decide its pending finding", async () => {
    const { db, pglite } = await createTestDatabase();
    // The goalie request adds a validator; no runtime is connected to check its config.
    vi.spyOn(lifecycle, "assertForkConfigAvailable").mockResolvedValue();
    try {
      const { s: goal, session: goalieSession } = await makeGoal(db);
      await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const child = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        taskNumber: 2,
        taskSlug: "core-child",
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await updateTaskPolicy(db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        validationEffort: "light",
      });
      child.projectId = goal.projectId;
      await seedVerifiedGitTaskAgents(db, child);
      await makeWorkerValidator(db, child.workerRoleId);
      const childSession = buildMcpSession(child, "coordinator", {
        taskKind: "regular",
        requirePlanApproval: true,
        validationEffort: "light",
      });

      const submitted = await mcpSubmitPlan(db, childSession, "Implement the core dependency", {
        commandId: "core-plan",
      });
      expect(submitted.approval_status).toBe("pending");
      await runEffectSweep(db, { kinds: ["automatic_validation_kick"] });
      const [automatic] = await db
        .select()
        .from(validations)
        .where(
          and(
            eq(validations.taskId, child.taskId),
            eq(validations.kind, "plan"),
            eq(validations.status, "running"),
          ),
        );
      if (!automatic?.assignmentTodoId || !automatic.validatorAgentId) {
        throw new Error("automatic Plan pass missing");
      }
      const [automaticAgent] = await db
        .select({ wireName: agents.wireName })
        .from(agents)
        .where(eq(agents.id, automatic.validatorAgentId));
      await completeValidationPass(db, {
        validationId: automatic.id,
        todoId: automatic.assignmentTodoId,
        summary: "Automatic child pass complete",
        senderAgentId: automatic.validatorAgentId,
        senderWire: automaticAgent?.wireName ?? "validator",
        commandId: "automatic-plan-complete",
      });
      expect((await resolveTaskState(db, child.taskId))?.planGate).toBe("awaiting_goalie");

      const planRef = await formatPlanRevisionRefById(db, {
        projectId: goal.projectId,
        projectSlug: goal.projectSlug,
        taskId: child.taskId,
        planId: submitted.planId,
      });
      const opened = await mcpRequestValidation(
        db,
        goalieSession,
        { ref: planRef, assignment: "Review the core Plan end to end" },
        { commandId: "goalie-plan-round" },
      );
      const [goaliePass] = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, opened.round_id));
      if (!goaliePass?.assignmentTodoId || !goaliePass.validatorAgentId) {
        throw new Error("goalie Plan pass missing");
      }
      const finding = await reportFinding(db, {
        validationId: goaliePass.id,
        callerAgentId: goaliePass.validatorAgentId,
        commandId: "plan-finding",
        severity: "MAJOR",
        title: "The Plan changes a public contract",
        needsDecision: true,
        proposal: "Approve the documented contract change",
      });
      const [goalieAgent] = await db
        .select({ wireName: agents.wireName })
        .from(agents)
        .where(eq(agents.id, goaliePass.validatorAgentId));
      await completeValidationPass(db, {
        validationId: goaliePass.id,
        todoId: goaliePass.assignmentTodoId,
        summary: "Goalie Plan pass complete",
        senderAgentId: goaliePass.validatorAgentId,
        senderWire: goalieAgent?.wireName ?? "validator",
        commandId: "goalie-plan-complete",
      });

      // The validator only suggests the owner decide; the child coordinator
      // puts the question to the goalie with its options.
      await expect(
        mcpAccept(db, goalieSession, { ref: planRef }, { commandId: "accept-plan-suggested" }),
      ).rejects.toThrow(
        "Resolve the open BLOCKER or MAJOR findings before you can approve this plan.",
      );
      await decideFinding(db, {
        findingId: finding.id,
        commandId: "child-escalates-contract",
        actor: { kind: "coordinator", agentId: childSession.agentId },
        decision: "needs_decision",
        comment: "Approve the documented contract change?",
        options: ["Approve the documented contract change.", "Keep the current contract."],
      });
      await expect(
        mcpAccept(db, goalieSession, { ref: planRef }, { commandId: "accept-plan-pending" }),
      ).rejects.toThrow("Resolve the pending finding decisions before you can approve this plan.");
      const findingRef = formatValidationFindingRef(
        goal.projectSlug,
        goaliePass.number,
        finding.position + 1,
      );
      await mcpFindingDecision(
        db,
        goalieSession,
        {
          ref: findingRef,
          decision: "answer",
          answer: "Approved for this core child",
        },
        { commandId: "approve-plan-change" },
      );
      await expect(
        mcpAccept(db, goalieSession, { ref: planRef }, { commandId: "accept-before-repair" }),
      ).rejects.toThrow(
        "Resolve the open BLOCKER or MAJOR findings before you can approve this plan.",
      );
      await mcpRequestChanges(
        db,
        goalieSession,
        { ref: planRef, assignment: "Apply the approved contract change" },
        { commandId: "repair-plan" },
      );
      await decideOpenFindingsAsCoordinator(db, {
        taskId: childSession.taskId,
        kind: "plan",
        coordinatorAgentId: childSession.agentId,
      });
      const repaired = await mcpSubmitPlan(
        db,
        childSession,
        "The Plan includes the authorized contract change",
        { commandId: "repaired-plan", currentPlanId: submitted.planId },
      );
      const [reverify] = await db
        .select()
        .from(validations)
        .where(and(eq(validations.planId, repaired.planId), eq(validations.purpose, "reverify")));
      expect(reverify?.validatorAgentId).toBe(goaliePass.validatorAgentId);
      if (!reverify?.assignmentTodoId || !reverify.validatorAgentId)
        throw new Error("missing original reviewer's repair pass");
      await updateFinding(db, {
        findingId: finding.id,
        callerAgentId: reverify.validatorAgentId,
        commandId: "verify-approved-plan",
        outcome: "resolved",
        detail: "Authorized change included",
      });
      await completeValidationPass(db, {
        validationId: reverify.id,
        todoId: reverify.assignmentTodoId,
        senderAgentId: reverify.validatorAgentId,
        senderWire: goalieAgent?.wireName ?? "validator",
        commandId: "repaired-plan-complete",
        summary: "Approved change verified",
      });
      const repairedRef = await formatPlanRevisionRefById(db, {
        projectId: goal.projectId,
        projectSlug: goal.projectSlug,
        taskId: child.taskId,
        planId: repaired.planId,
      });
      await expect(
        mcpAccept(db, goalieSession, { ref: repairedRef }, { commandId: "accept-plan" }),
      ).resolves.toMatchObject({ ok: true, taskDbId: child.taskId });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

async function goalChildPlan(
  db: TestDb,
  goal: ScaffoldResult,
  input: { taskNumber: number; withValidator: boolean },
) {
  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    withWorker: input.withValidator,
    taskNumber: input.taskNumber,
    taskSlug: `plan-child-${String(input.taskNumber)}`,
    taskStatus: "planning",
    requirePlanApproval: true,
    coordinatorState: "idle",
    ...(input.withValidator ? { workerState: "idle" as const } : {}),
  });
  const validationEffort = input.withValidator ? "light" : "off";
  await updateTaskPolicy(db, child.taskId, {
    projectId: goal.projectId,
    goalTaskId: goal.taskId,
    relatedTaskId: goal.taskId,
    validationEffort,
  });
  child.projectId = goal.projectId;
  if (input.withValidator) {
    await seedVerifiedGitTaskAgents(db, child);
    await makeWorkerValidator(db, child.workerRoleId);
  }
  const childSession = buildMcpSession(child, "coordinator", {
    taskKind: "regular",
    requirePlanApproval: true,
    validationEffort,
  });
  const submitted = await mcpSubmitPlan(db, childSession, "Implement the core dependency", {
    commandId: `plan-child-${String(input.taskNumber)}`,
  });
  if (input.withValidator) await runEffectSweep(db, { kinds: ["automatic_validation_kick"] });
  const planRef = await formatPlanRevisionRefById(db, {
    projectId: goal.projectId,
    projectSlug: goal.projectSlug,
    taskId: child.taskId,
    planId: submitted.planId,
  });
  return { child, planId: submitted.planId, planRef };
}

async function runningPlanPass(db: TestDb, taskId: string) {
  const [pass] = await db
    .select({ id: validations.id, roundId: validations.roundId })
    .from(validations)
    .where(
      and(
        eq(validations.taskId, taskId),
        eq(validations.kind, "plan"),
        eq(validations.status, "running"),
      ),
    );
  if (!pass?.roundId) throw new Error("running Plan pass missing");
  return { id: pass.id, roundId: pass.roundId };
}

async function planApproval(db: TestDb, planId: string) {
  const [plan] = await db
    .select({ approvalStatus: plans.approvalStatus })
    .from(plans)
    .where(eq(plans.id, planId));
  return plan?.approvalStatus;
}

describe("child Plan rejection recovery budget", () => {
  it.each([
    ["goalie", null],
    ["collab parent", null],
    ["human", null],
    ["goalie", IDLE_TTL_STOP_REASON],
    ["collab parent", IDLE_TTL_STOP_REASON],
  ] as const)(
    "applies the capped coordinator's recovery budget (%s, stop=%s)",
    async (reviewer, stopReason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const target = await (async () => {
          if (reviewer === "collab parent") {
            const f = await scaffoldCollabChildAdmission(db, false, true);
            const plan = await mcpSubmitPlan(
              db,
              buildMcpSession(f.child, "coordinator", { requirePlanApproval: true }),
              "Other child plan",
              { commandId: "plan-for-cap-collab-review" },
            );
            const ref = await formatPlanRevisionRefById(db, {
              projectId: f.child.projectId,
              projectSlug: f.child.projectSlug,
              taskId: f.child.taskId,
              planId: plan.planId,
            });
            return {
              child: f.child,
              planId: plan.planId,
              reject: () =>
                mcpRequestCollabChildChanges(
                  db,
                  f.session,
                  { ref, assignment: "Narrow the scope" },
                  { commandId: "capped-collab-change-request" },
                ),
            };
          }
          const { s: goal, session } = await makeGoal(db);
          const f = await goalChildPlan(db, goal, { taskNumber: 2, withValidator: false });
          await updateTaskPolicy(db, f.child.taskId, { deliveryCode: "not_required" });
          // The goal Plan fixture pins the child to the goal's project; the
          // runtime execution fence also requires its coordinator role there.
          await db
            .update(tasks)
            .set({ workflowId: goal.workflowId })
            .where(eq(tasks.id, f.child.taskId));
          await db
            .update(agents)
            .set({ roleId: goal.coordinatorRoleId })
            .where(eq(agents.id, f.child.coordinator.id));
          return {
            child: f.child,
            planId: f.planId,
            reject: () =>
              reviewer === "human"
                ? recordPlanRejection(db, {
                    taskId: f.child.taskId,
                    planId: f.planId,
                    commandId: "capped-human-plan-rejection",
                    userId: f.child.userId,
                    ingress: "browser",
                    deliveryPayload: "Narrow the scope",
                  })
                : mcpRequestChanges(
                    db,
                    session,
                    { ref: f.planRef, assignment: "Narrow the scope" },
                    { commandId: "capped-goalie-change-request" },
                  ),
          };
        })();
        await flushBackgroundWork();
        const { child, planId } = target;
        expect(await planApproval(db, planId)).toBe("pending");
        expect(await resolveTaskState(db, child.taskId)).toMatchObject({
          phase: "plan",
          planGate: "awaiting_user",
          activePlanValidationRoundId: null,
        });
        const { runtimeId } = await createTestRuntime(db, { accountId: child.accountId });
        const runtimeSession = await connectTestRuntime(db, runtimeId);
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, child.taskId));
        await db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            stopReason,
            runtimeId,
            autoStartCount: AUTO_START_MAX,
            turnIncarnationId: crypto.randomUUID(),
          })
          .where(eq(agents.id, child.coordinator.id));
        await seedAgentLifecycleProjection(db, child.coordinator.id);
        const childCommands: Extract<RuntimeCommandBody, { type: "SpawnAgent" | "SendInput" }>[] =
          [];
        checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(async (...args) => {
          await runSendBoundary(args, () => {
            const command = args[1];
            if (
              (command.type === "SpawnAgent" || command.type === "SendInput") &&
              command.agentId === String(child.coordinator.id)
            ) {
              childCommands.push(command);
            }
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: String(args[4]),
            accepted: true,
          };
        });

        await target.reject();
        await flushBackgroundWork();
        expect(await planApproval(db, planId)).toBe("rejected");

        const starts = async () =>
          (await readChildEffects(db, child.taskId)).filter(
            (row) => row.effectKind === "agent_spawn_request" || row.effectKind === "runtime_spawn",
          );
        for (const kind of ["agent_spawn_request", "runtime_spawn"] as const) {
          await runEffectSweep(db, {
            kinds: [kind],
            effectIds: (await starts())
              .filter((row) => row.effectKind === kind)
              .map((row) => row.id),
          });
          await flushBackgroundWork();
        }
        const [agent] = await db.select().from(agents).where(eq(agents.id, child.coordinator.id));
        const startEffects = await starts();
        const children = startEffects.filter((row) => row.effectKind === "runtime_spawn");
        const verdicts = () =>
          db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, child.coordinator.id),
                eq(pendingAgentInputs.kind, "plan_verdict"),
              ),
            );
        expect(await verdicts()).toMatchObject([
          { refId: planId, dispatchClaimedAt: null, payload: "Narrow the scope" },
        ]);
        const startErrors = children
          .map((child) => child.lastError)
          .filter(Boolean)
          .join("; ");
        const rested = stopReason === IDLE_TTL_STOP_REASON;
        if (reviewer === "human" || rested) {
          expect(childCommands, startErrors).toMatchObject([
            { type: "SpawnAgent", spawnIncarnationId: agent?.turnIncarnationId },
          ]);
          expect(agent).toMatchObject({
            errorType: null,
            autoStartCount: rested ? AUTO_START_MAX : 0,
          });
          const restartBudget = rested ? "none" : "manual_reset";
          expect(children).toMatchObject([
            { state: "ambiguous", autoStartChargedAt: null, payload: { restartBudget } },
          ]);
          if (rested) {
            expect(
              startEffects.filter((row) => row.effectKind === "agent_spawn_request"),
            ).toMatchObject([{ payload: { restartBudget: "none" } }]);
            if (!agent?.turnIncarnationId) throw new Error("missing Plan wake incarnation");
            const identity = {
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
              turnEpoch: agent.turnEpoch,
            };
            await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
            const authority = sessionAuthority(
              runtimeId,
              runtimeSession.connectionId,
              runtimeSession.activeConnectionSeq,
            );
            const context = () =>
              testSignalContext({
                runtimeId,
                connectionId: runtimeSession.connectionId,
                signalId: crypto.randomUUID(),
                sessionAuthority: authority,
              });
            const { handleRuntimeSignal } = await import("@/server/runtime/signals");
            await handleRuntimeSignal(
              identifiedRuntimeSignal({ type: "AgentSpawned", ...identity, pid: 555 }),
              context(),
            );
            await handleRuntimeSignal(
              identifiedRuntimeSignal({
                type: "AgentStateChanged",
                ...identity,
                state: { newState: "idle" },
              }),
              context(),
            );
            await flushBackgroundWork();
            expect(childCommands.map((command) => command.type)).toEqual([
              "SpawnAgent",
              "SendInput",
            ]);
            const delivered = childCommands[1];
            if (delivered?.type !== "SendInput") throw new Error("missing Plan verdict send");
            expect(delivered.text).toContain("Narrow the scope");
            expect(delivered.expectedSpawnIncarnationId).toBe(agent.turnIncarnationId);
            expect(delivered.deliveryAttemptId).toBeTypeOf("string");
            expect(await verdicts()).toMatchObject([
              {
                deliveryAttemptId: delivered.deliveryAttemptId,
                sentSpawnIncarnationId: agent.turnIncarnationId,
              },
            ]);
          }
        } else {
          expect(childCommands).toEqual([]);
          expect(agent, startErrors).toMatchObject({
            state: "errored",
            pid: null,
            autoStartCount: AUTO_START_MAX,
            errorType: "restart_loop",
          });
          expect(children).toMatchObject([
            { state: "dead", autoStartChargedAt: null, payload: { restartBudget: "charge" } },
          ]);
        }
      } finally {
        await flushBackgroundWork();
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("goalie Plan decisions override validation", () => {
  it("accepts a child Plan while its round is validating and cancels the round", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const f = await goalChildPlan(db, goal, { taskNumber: 2, withValidator: true });
      const pass = await runningPlanPass(db, f.child.taskId);
      expect((await resolveTaskState(db, f.child.taskId))?.planGate).toBe("validating");

      await expect(
        mcpAccept(db, session, { ref: f.planRef }, { commandId: "accept-validating-plan" }),
      ).resolves.toMatchObject({ ok: true, taskDbId: f.child.taskId });
      expect(await planApproval(db, f.planId)).toBe("approved");
      expect(
        await db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, pass.roundId)),
      ).toEqual([{ status: "cancelled" }]);
      expect(
        await db
          .select({ status: validations.status })
          .from(validations)
          .where(eq(validations.id, pass.id)),
      ).toEqual([{ status: "cancelled" }]);
      const cancelled = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, f.child.taskId), eq(events.eventType, "ValidationCancelled")));
      const payloads = cancelled.map(
        (row) => row.payload as { validationId?: string; reason?: string },
      );
      expect(payloads.map((payload) => payload.validationId)).toEqual([pass.id]);
      expect(payloads[0]?.reason).toMatch(/^Validation cancelled because /);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a child Plan while its round is validating and cancels the round", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const f = await goalChildPlan(db, goal, { taskNumber: 2, withValidator: true });
      const pass = await runningPlanPass(db, f.child.taskId);

      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: f.planRef, assignment: "Split the migration out" },
          { commandId: "reject-validating-plan" },
        ),
      ).resolves.toMatchObject({ ok: true });
      expect(await planApproval(db, f.planId)).toBe("rejected");
      expect(
        await db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, pass.roundId)),
      ).toEqual([{ status: "cancelled" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("mirrors a child Plan review notice with one plan_submitted row on the goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal } = await makeGoal(db);
      const f = await goalChildPlan(db, goal, { taskNumber: 2, withValidator: false });
      await flushBackgroundWork();
      await runEffectSweep(db, { kinds: ["db_repair"] });
      const review = await db
        .select({ notificationId: pendingAgentInputs.notificationId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, `goal-plan-review:${f.planId}`));
      expect(review).toEqual([{ notificationId: `goal-plan-review:${f.planId}` }]);
      expect(
        await db
          .select({ payload: events.payload, dedupeKey: events.dedupeKey })
          .from(events)
          .where(and(eq(events.taskId, goal.taskId), eq(events.eventType, "ChildTaskTransition"))),
      ).toEqual([
        {
          payload: {
            type: "ChildTaskTransition",
            childTaskId: f.child.taskId,
            transition: "plan_submitted",
            planId: f.planId,
          },
          dedupeKey: `child_transition:notice:goal-plan-review:${f.planId}`,
        },
      ]);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["accept", "request_changes"] as const)(
    "lets the goalie %s a direct child Plan submitted with no round",
    async (decision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s: goal, session } = await makeGoal(db);
        const f = await goalChildPlan(db, goal, { taskNumber: 2, withValidator: false });
        expect(await resolveTaskState(db, f.child.taskId)).toMatchObject({
          planGate: "awaiting_user",
          activePlanValidationRoundId: null,
        });
        if (decision === "accept") {
          await expect(
            mcpAccept(db, session, { ref: f.planRef }, { commandId: "accept-no-round" }),
          ).resolves.toMatchObject({ ok: true });
          expect(await planApproval(db, f.planId)).toBe("approved");
        } else {
          await expect(
            mcpRequestChanges(
              db,
              session,
              { ref: f.planRef, assignment: "Narrow the scope" },
              { commandId: "reject-no-round" },
            ),
          ).resolves.toMatchObject({ ok: true });
          expect(await planApproval(db, f.planId)).toBe("rejected");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("ref-based goalie review refusals", () => {
  it("rejects a stale goalie generation before delivering Result changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      await expect(
        mcpRequestChanges(
          db,
          { ...session, executionGeneration: session.executionGeneration + 1 },
          { ref: result.attempt_ref, assignment: "Repair it" },
          { commandId: "stale-goalie-request-changes" },
        ),
      ).rejects.toThrow(/goalie session is no longer authoritative/i);
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, childId)),
      ).toEqual([]);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, childId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a reviewed child to work once and follows up through the returned attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, childId));
      const result = await seedSubmittedGoalChildResult(db, childId);
      const input = { ref: result.attempt_ref, assignment: "Fix the edge case" };
      const identity = { commandId: "request-result-repair" };
      await expect(mcpRequestChanges(db, session, input, identity)).resolves.toMatchObject({
        ok: true,
        taskDbId: childId,
        queued: true,
      });
      await expect(mcpRequestChanges(db, session, input, identity)).resolves.toMatchObject({
        ok: true,
        taskDbId: childId,
        queued: true,
      });
      const [beforeFollowUp] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, childId));
      await expect(
        mcpRequestChanges(
          db,
          session,
          { ...input, assignment: "Also rebase onto the goal branch" },
          { commandId: "follow-up-request" },
        ),
      ).resolves.toMatchObject({ ok: true, taskDbId: childId, queued: true });
      expect(await db.select().from(taskStates).where(eq(taskStates.taskId, childId))).toEqual([
        beforeFollowUp,
      ]);
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, childId)),
      ).toHaveLength(1);

      const [childCoordinator] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")))
        .limit(1);
      if (!childCoordinator) throw new Error("child coordinator missing");
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, childCoordinator.id));
      expect(pending).toHaveLength(2);
      expect(pending.map((row) => row.payload)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("Fix the edge case"),
          expect.stringContaining("Also rebase onto the goal branch"),
        ]),
      );

      await insertChild(db, s, {
        number: 3,
        status: "running",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await expect(
        mcpRequestChanges(
          db,
          session,
          {
            ref: formatResultAttemptRef(session.projectSlug, 2_000_000_000, 1),
            assignment: "Not a submitted Result",
          },
          { commandId: "request-changes-running-child" },
        ),
      ).rejects.toThrow(/stale|exact owner|not found|direct child/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delivers an assignment to a child whose validator already returned the attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, childId));
      const result = await seedSubmittedGoalChildResult(db, childId);
      await db
        .update(resultAttempts)
        .set({ state: "changes_requested" })
        .where(eq(resultAttempts.id, result.attempt_id));
      await db
        .update(taskStates)
        .set({ phase: "execute", assessMode: "none" })
        .where(eq(taskStates.taskId, childId));
      const [beforeDelivery] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, childId));

      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: result.attempt_ref, assignment: "Rebase onto the goal branch" },
          { commandId: "validator-returned-follow-up" },
        ),
      ).resolves.toMatchObject({ ok: true, taskDbId: childId, queued: true });

      expect(await db.select().from(taskStates).where(eq(taskStates.taskId, childId))).toEqual([
        beforeDelivery,
      ]);
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, childId)),
      ).toEqual([]);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, childId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toContain("Rebase onto the goal branch");

      await expect(
        mcpRequestChanges(
          db,
          session,
          {
            ref: formatTaskRef(session.projectSlug, 2),
            assignment: "Must go through the returned attempt",
          },
          { commandId: "task-ref-with-returned-attempt" },
        ),
      ).rejects.toThrow(`request_changes_stale_ref:current=${result.attempt_ref}`);

      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, childId));
      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: result.attempt_ref, assignment: "Must not reach an assessing child" },
          { commandId: "validator-returned-assessing" },
        ),
      ).rejects.toThrow(/request_changes_no_current_ref/);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, childId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reaches an executing child with nothing submitted through its task ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "running",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, childId));
      const taskRef = formatTaskRef(session.projectSlug, 2);

      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: taskRef, assignment: "Pick up the S rebase" },
          { commandId: "task-ref-assignment" },
        ),
      ).resolves.toMatchObject({ ok: true, taskDbId: childId });
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, childId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toContain("Pick up the S rebase");

      const result = await seedSubmittedGoalChildResult(db, childId);
      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: taskRef, assignment: "Must go through the review" },
          { commandId: "task-ref-under-review" },
        ),
      ).rejects.toThrow(`request_changes_stale_ref:current=${result.attempt_ref}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reaches a child parked dormant from execute after its attempt was invalidated", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "running",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, childId));
      const result = await seedSubmittedGoalChildResultFixture(db, childId);
      await appendChildLifecycle(db, childId, "test:child-invalidated", {
        type: "ResultInvalidated",
        cycle: 1,
        resultId: result.result_id,
        attemptId: result.attempt_id,
      });
      await db
        .update(resultAttempts)
        .set({ state: "invalidated" })
        .where(eq(resultAttempts.id, result.attempt_id));
      await parkChildDormant(db, childId, "execute");

      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: formatTaskRef(session.projectSlug, 2), assignment: "Resubmit the Result" },
          { commandId: "dormant-child-task-ref" },
        ),
      ).resolves.toMatchObject({ ok: true, taskDbId: childId });

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, childId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toContain("Assignment from the goalie:");
      expect(pending[0]?.payload).toContain("Resubmit the Result");
      const [resumed] = await db.select().from(taskStates).where(eq(taskStates.taskId, childId));
      expect(resumed).toMatchObject({ phase: "execute", assessMode: "none" });
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, childId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps resolving a child parked during review to its submitted attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "running",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, childId));
      const result = await seedSubmittedGoalChildResultFixture(db, childId);
      await parkChildDormant(db, childId, "assess");

      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: formatTaskRef(session.projectSlug, 2), assignment: "Must go through the review" },
          { commandId: "dormant-review-task-ref" },
        ),
      ).rejects.toThrow(`request_changes_stale_ref:current=${result.attempt_ref}`);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, childId)),
      ).toEqual([]);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, childId)))[0],
      ).toMatchObject({ phase: "assess", assessMode: "dormant" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a child parked dormant mid-review to execution with the findings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const [coordinator] = await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: DORMANCY_PARK_STOP_REASON,
        })
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")))
        .returning();
      if (!coordinator) throw new Error("missing child coordinator");
      await parkChildDormant(db, childId, "assess");

      await mcpRequestChanges(
        db,
        session,
        { ref: result.attempt_ref, assignment: "Fix the parked attempt" },
        { commandId: "dormant-review-request-changes" },
      );

      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attempt_id)),
      ).toEqual([{ state: "changes_requested" }]);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, childId)))[0],
      ).toMatchObject({ phase: "execute" });
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, childId)),
      ).toEqual([]);
      expect(
        await db
          .select({
            dormantReleasedAt: tasks.dormantReleasedAt,
            dormancyStartedAt: tasks.dormancyStartedAt,
          })
          .from(tasks)
          .where(eq(tasks.id, childId)),
      ).toEqual([{ dormantReleasedAt: null, dormancyStartedAt: null }]);
      expect(
        await db
          .select({ intentionalStopAt: agents.intentionalStopAt, stopReason: agents.stopReason })
          .from(agents)
          .where(eq(agents.id, coordinator.id)),
      ).toEqual([{ intentionalStopAt: null, stopReason: null }]);
      expect(
        await db
          .select({ kind: events.eventType })
          .from(events)
          .where(and(eq(events.taskId, childId), eq(events.eventType, "ResultChangesRequested"))),
      ).toHaveLength(1);
      const feedback = await db
        .select({
          kind: pendingAgentInputs.kind,
          targetAgentId: pendingAgentInputs.targetAgentId,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, childId));
      expect(feedback).toEqual([{ kind: "review_notice", targetAgentId: coordinator.id }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a Result owned by another goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const otherGoalId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: otherGoalId,
          projectId: s.projectId,
          number: 40,
          kind: "goal",
          workflowId: s.workflowId,
          slug: "other-goal",
          title: "Other goal",
          content: "Other target",
          deliveryCode: "required",
          resultRequirement: "required",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
        commandId: "test:other-goal",
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      const childId = await insertChild(db, s, {
        number: 41,
        status: "review",
        goalTaskId: otherGoalId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResultFixture(db, childId);
      const ref = await resultAttemptRefFor(db, session.projectSlug, result.attempt_id);
      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref, assignment: "Must not cross goals" },
          { commandId: "cross-goal" },
        ),
      ).rejects.toThrow(/ref does not name a direct child Result attempt/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("names pending finding refs before request_changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      await addResultFinding(db, {
        taskId: childId,
        attemptId: result.attempt_id,
        decisionStatus: "pending",
      });
      await expect(
        mcpRequestChanges(
          db,
          session,
          { ref: result.attempt_ref, assignment: "Repair" },
          { commandId: "pending-decision" },
        ),
      ).rejects.toThrow(/request_changes_pending_finding_decisions:unc:\/\/.+\/validation\/\d+\/1/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not refuse the goalie over a child's dispute", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      await addResultFinding(db, {
        taskId: childId,
        attemptId: result.attempt_id,
        decision: "wont_fix",
      });
      // The child's case goes to the validator that re-verifies the finding.
      // The goalie holds the user's hand of cards, which has no answer to a
      // dispute in it, so acceptance stops asking about one.
      let message = "";
      try {
        await mcpAccept(db, session, { ref: result.attempt_ref }, { commandId: "live-dispute" });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toContain("finding_disputes");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancels a still-running round on accept", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const roundId = ulid();
      const serial = await allocateTaskOwnedProjectSerial(db, childId, "validation");
      await db.insert(validationRounds).values({
        id: roundId,
        projectId: s.projectId,
        taskId: childId,
        targetKind: "result",
        resultId: result.result_id,
        attemptId: result.attempt_id,
        status: "running",
      });
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        projectId: serial.projectId,
        number: serial.number,
        taskId: childId,
        roundId,
        attemptId: result.attempt_id,
        kind: "result",
        status: "running",
        requesterKind: "goalie",
        requesterTaskId: s.taskId,
      });
      await expect(
        mcpAcceptResult(db, session, {
          task_id: formatTaskRef(session.projectSlug, 2),
          merge_commit_sha: "c".repeat(40),
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(await readTaskStatus(db, childId)).toBe("completed");
      expect(
        await db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, roundId)),
      ).toEqual([{ status: "cancelled" }]);
      expect(
        await db
          .select({ status: validations.status })
          .from(validations)
          .where(eq(validations.id, validationId)),
      ).toEqual([{ status: "cancelled" }]);
      const cancelled = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, childId), eq(events.eventType, "ValidationCancelled")));
      expect(cancelled.map((row) => row.payload)).toEqual([
        expect.objectContaining({
          validationId,
          reason: "Validation cancelled because the Result was accepted.",
        }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { reviewed: 4, cancelled: false, refused: false },
    { reviewed: 5, cancelled: false, refused: true },
    { reviewed: 5, cancelled: true, refused: false },
  ])(
    "enforces the reviewed budget at $reviewed with cancelled-only=$cancelled",
    async ({ reviewed, cancelled, refused }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        const childId = await insertChild(db, s, {
          number: 2,
          status: "review",
          goalTaskId: s.taskId,
          withCoordinator: true,
        });
        const result = await seedGoalChildResultAtAttemptFive(db, childId);
        for (const attemptId of result.attempt_ids.slice(0, reviewed)) {
          await seedReplacementResultValidation(db, s, childId, result, attemptId);
        }
        if (cancelled) {
          await db
            .update(validationRounds)
            .set({ status: "cancelled" })
            .where(eq(validationRounds.attemptId, result.attempt_id));
        }
        const ref = await resultAttemptRefFor(db, session.projectSlug, result.attempt_id);
        const call = mcpRequestChanges(
          db,
          session,
          { ref, assignment: "One more repair" },
          { commandId: `cap-${String(reviewed)}-${String(cancelled)}` },
        );
        if (refused) {
          await expect(call).rejects.toThrow(
            /request_changes_attempt_cap:attempt=5,cap=5; use accept or create_child\(from_result=<attempt ref>\) or ask_user/,
          );
        } else {
          await expect(call).resolves.toMatchObject({ ok: true, taskDbId: childId });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

interface McpToolResponse {
  result?: { content: { type: string; text: string }[]; isError?: boolean };
  error?: { message: string };
}

async function callTool(
  rawToken: string,
  toolName: string,
  args: Record<string, unknown> = {},
  requestId: string | number = 1,
  machine = false,
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${rawToken}`,
        "mcp-protocol-version": "2024-11-05",
        ...(machine ? { "x-unc-client": "doc" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

async function coordinatorToken(projectId: string, taskNumber: number): Promise<string> {
  return signMcpJwt(
    {
      sub: "coordinator",
      task: formatTaskSessionClaimForTest(taskNumber),
      projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

describe("goalie list_tasks scoping + registration", () => {
  it("scopes list_tasks to the goal's whole subtree (children AND their descendants) for a goalie", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await makeGoal(db);
      const child2 = await insertChild(db, s, {
        number: 2,
        status: "created",
        goalTaskId: s.taskId,
      });
      await insertChild(db, s, { number: 3, status: "running", goalTaskId: s.taskId });
      // A backlog task the child #2 spun off via create_task: relatedTaskId → the
      // child, goalTaskId null. "Related-of-related is related" → it must appear.
      await insertBacklogUnder(db, s, { number: 4, relatedTaskId: child2, status: "created" });
      // An unrelated regular task in the same project — must NOT appear.
      const unrelatedId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: unrelatedId,
          projectId: s.projectId,
          number: 50,
          kind: "regular",
          slug: "unrelated",
          title: "unrelated",
          content: "c",
          deliveryCode: "required",
          resultRequirement: "required",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
        commandId: `test:goal-unrelated:${unrelatedId}`,
        ingress: "browser",

        receipt: { scope: "project", scopeId: s.projectId },
      });

      const token = await coordinatorToken(s.projectId, 1);
      const body = await callTool(token, "list_tasks", { limit: 20 });
      const parsed = readTaskText(body.result?.content[0]?.text ?? "") as {
        tasks: { id: string }[];
      };
      const ids = parsed.tasks.map((t) => t.id).sort();
      expect(ids).toEqual(
        [
          formatTaskRef(s.projectSlug, 2),
          formatTaskRef(s.projectSlug, 3),
          formatTaskRef(s.projectSlug, 4),
        ].sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // The goalie's list_workflows honors the goal's child-workflow
  // allow-list (all when unrestricted, the subset when restricted).
  it("filters the goalie's list_workflows to the goal's allowed child workflows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await makeGoal(db);
      const w2Id = ulid();
      await db.insert(workflows).values({
        id: w2Id,
        projectId: s.projectId,
        name: "W2",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: false,
      });

      const token = await coordinatorToken(s.projectId, 1);

      // Unrestricted → both W and W2 offered.
      const all = await callTool(token, "list_workflows", {});
      const allNames = (
        readWorkflowText(all.result?.content[0]?.text ?? "") as { workflows: { name: string }[] }
      ).workflows
        .map((w) => w.name)
        .sort();
      expect(allNames).toEqual(["W", "W2"]);

      // Restrict to only W2 (composite coordinator key).
      await db
        .update(tasks)
        .set({
          workerAgentOverrides: {
            [childConfigKey(w2Id, s.coordinatorRoleId)]: { type: "claude", model: "opus" },
          },
        })
        .where(eq(tasks.id, s.taskId));
      const restricted = await callTool(token, "list_workflows", {});
      const restrictedNames = (
        readWorkflowText(restricted.result?.content[0]?.text ?? "") as {
          workflows: { name: string }[];
        }
      ).workflows.map((w) => w.name);
      expect(restrictedNames).toEqual(["W2"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: registration-gating check kept isolated per rule 5 — it also uses a
  // plain scaffoldTask (non-goal coordinator), not makeGoal.
  it("does not register goal tools for a regular (non-goal) coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 1,
        taskSlug: "reg-1",
        coordinatorState: "working",
      });
      const token = await coordinatorToken(s.projectId, 1);
      const body = await callTool(token, "set_task_progress", { pct: 100, note: "x" });
      // Unknown tool for a non-goalie: JSON-RPC error or tool-level error.
      const text = body.result?.content[0]?.text ?? "";
      const errored = body.error !== undefined || /error|not found|unknown|invalid/i.test(text);
      expect(errored).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goalie tool registration", () => {
  it.each(["collab", "regular", "goal"] as const)(
    "registers the %s parent capability without duplicate finding tools",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const schemas = new Map<string, unknown>();
        const registrar = {
          registerTool(name: string, config: { inputSchema?: unknown }) {
            expect(schemas.has(name), `duplicate tool ${name}`).toBe(false);
            schemas.set(name, config.inputSchema);
          },
        } as ToolRegistrar;
        const session = buildMcpSession(s, "coordinator", {
          taskKind: kind,
          childParent: kind === "regular" ? null : kind,
          isGoalie: kind === "goal",
          scopeTaskId: kind === "regular" ? null : s.taskId,
        });
        registerCoordinatorTools(registrar, db, session, () => Promise.resolve({ content: [] }));
        registerGoalieTools(registrar, session, () => Promise.resolve({ content: [] }));
        for (const name of [
          "create_child",
          "update_child",
          "cancel_child",
          "request_changes",
          "accept",
          "set_task_progress",
        ])
          expect(schemas.has(name), name).toBe(kind !== "regular");
        expect(schemas.has("finding_decision")).toBe(true);
        expect(schemas.has("request_validation")).toBe(kind === "goal");
        expect(schemas.has("promote_task_to_backlog")).toBe(kind !== "regular");
        if (kind === "collab") {
          const create = schemas.get("create_child") as z.ZodType;
          const props = Object.keys(z.toJSONSchema(create).properties ?? {});
          expect(props).toContain("project");
          expect(props).toContain("product");
          expect(props).toContain("branch");
          expect(props).not.toContain("user_managed");
          expect(
            create.safeParse({
              title: "Work",
              assignment: "Do work",
              workflow: "W",
              project: "target",
              product: "other",
            }).success,
          ).toBe(true);
          expect(
            create.safeParse({
              title: "Work",
              assignment: "Do work",
              workflow: "W",
              user_managed: true,
            }).success,
          ).toBe(false);
          const update = schemas.get("update_child") as z.ZodType;
          expect(Object.keys(z.toJSONSchema(update).properties ?? {})).not.toContain(
            "user_managed",
          );
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("registers the six ref-based tools with their exact argument names", () => {
    const schemas = new Map<string, unknown>();
    const registrar = {
      registerTool(name: string, config: { inputSchema?: unknown }) {
        schemas.set(name, config.inputSchema);
      },
    } as ToolRegistrar;
    const session = { isGoalie: true, source: "runtime" } as ResolvedMcpSession;
    const runMutation = (() => undefined) as unknown as RunMutationTool;

    registerGoalieTools(registrar, session, runMutation);

    const propertyKeys = (name: string) => {
      const schema = schemas.get(name);
      if (schema && typeof schema === "object" && "_zod" in schema) {
        return Object.keys(z.toJSONSchema(schema as z.ZodType).properties ?? {});
      }
      return Object.keys((schema as Record<string, unknown> | undefined) ?? {});
    };

    expect(propertyKeys("create_child")).toEqual([
      "title",
      "assignment",
      "assignment_path",
      "workflow",
      "user_managed",
      "require_plan_approval",
      "from_result",
    ]);
    expect(propertyKeys("cancel_child")).toEqual(["ref"]);
    expect(propertyKeys("request_validation")).toEqual([
      "ref",
      "assignment",
      "assignment_path",
      "validations",
    ]);
    expect(propertyKeys("request_changes")).toEqual(["ref", "assignment", "assignment_path"]);
    expect(propertyKeys("accept")).toEqual(["ref"]);
    expect(propertyKeys("finding_decision")).toEqual([
      "ref",
      "decision",
      "option",
      "answer",
      "comment",
      "options",
    ]);

    expect(schemas.has("update_child")).toBe(true);
    expect(schemas.has("promote_task_to_backlog")).toBe(true);
    expect(schemas.has("set_task_progress")).toBe(true);
  });
});

async function stageToolAcceptanceMemory(db: TestDb, taskId: string, projectId: string) {
  const kindId = ulid();
  await db
    .insert(memoryKinds)
    .values({ id: kindId, projectId, name: "entity", description: "Entities" });
  await db.insert(memoryStages).values({
    id: ulid(),
    projectId,
    ownerTaskId: taskId,
    cycle: 1,
    seq: 808,
    op: "create",
    baseKind: "none",
    kindId,
    description: "MCP acceptance memory",
    content: "Staged knowledge",
  });
}

function expectAcceptWire(response: McpToolResponse, expected: object, isError = false) {
  expect(response.error).toBeUndefined();
  const payload = response.result?.content[0]?.text;
  expect(Boolean(response.result?.isError), payload).toBe(isError);
  if (!payload) throw new Error("registered accept returned no content");
  expect(JSON.parse(payload)).toEqual(expected);
}

describe("registered accept outcome", () => {
  it.each([false, true])("serializes a goalie acceptance (deferred=%s)", async (pending) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const writer = await seedLiveChildWriter(db);
      const { session, freezeInput } = writer;
      await writer.appendExactExit();
      await freezeGoalChildWriter(db, freezeInput);
      const [goalie] = await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, session.agentId))
        .returning();
      if (!goalie) throw new Error("goalie missing");
      if (pending) await stageToolAcceptanceMemory(db, writer.childId, session.projectId);
      mockRepoAuthority();
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const merged = "c".repeat(40);
      const childHead = "a".repeat(40);
      writer.send.mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const command = args[1];
        const result =
          command.type === "WorktreeStatus"
            ? {
                gitBacked: true,
                branch: goalie.branchName,
                head: merged,
                dirty: false,
                changedPaths: [],
                changedCount: 0,
              }
            : {
                submittedSha: childHead,
                acceptedHeadSha: childHead,
                mergeCommitSha: merged,
                parentShas: ["d".repeat(40), childHead],
                submittedIsAncestor: true,
                acceptedIsAncestorOfMerge: true,
                canonicalHeadSha: merged,
                mergeIsOnCanonicalFirstParent: true,
              };
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          ok: true,
          result,
        } as never;
      });
      const token = await coordinatorToken(session.projectId, session.taskNumber);
      const ref = await resultAttemptRefFor(
        db,
        session.projectSlug,
        freezeInput.goalReviewAuthority.attemptId,
      );
      expectAcceptWire(
        await callTool(token, "accept", { ref }, 1, true),
        pending ? { acceptance: "pending", message: RESULT_ACCEPT_PENDING_MESSAGE } : { ok: true },
      );
      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.taskId, writer.childId));
      expect(review?.state).toBe(pending ? "pending" : "committed");
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "serializes a collab acceptance and refuses an invalidated replay (deferred=%s)",
    async (pending) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldCollabChildAdmission(db);
        const submitted = await seedSubmittedResult(
          db,
          f.child.taskId,
          "Collab accept wire Result",
        );
        const ref = await resultAttemptRefFor(db, f.child.projectSlug, submitted.attemptId);
        const human = { projectId: f.child.projectId, userId: f.child.userId };
        const document = pending
          ? await createDocumentAsHuman(db, human, {
              placement: "task",
              taskId: f.child.taskId,
              kind: "general",
              title: "Frozen child evidence",
              body: "First version",
              rationale: "Document evidence",
            })
          : undefined;
        if (document) {
          await db.insert(resultItems).values({
            id: ulid(),
            projectId: f.child.projectId,
            attemptId: submitted.attemptId,
            position: 0,
            registeredType: "document_revision",
            role: "supporting",
            title: document.title,
            displayMetadata: { document: document.resultRef },
            documentId: document.id,
            documentRevisionId: document.revision.id,
          });
          await stageToolAcceptanceMemory(db, f.child.taskId, f.child.projectId);
        }
        const token = await coordinatorToken(f.parent.projectId, f.parent.taskNumber);
        const invokeAccept = () => callTool(token, "accept", { ref }, "collab-accept-wire", true);
        expectAcceptWire(
          await invokeAccept(),
          pending
            ? { acceptance: "pending", message: RESULT_ACCEPT_PENDING_MESSAGE }
            : { ok: true },
        );
        if (!document) return;

        const [apply] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.child.taskId),
              eq(taskEffects.effectKind, "result_document_apply"),
            ),
          );
        if (!apply) throw new Error("collab application missing");
        expect(apply).toMatchObject({
          state: "pending",
          resultDocumentExecutionState: "not_started",
        });
        await saveDocumentAsHuman(db, human, {
          documentId: document.id,
          version: document.version,
          kind: "general",
          title: document.title,
          body: "Evidence advanced",
          rationale: "Replace the frozen read",
        });
        await drainAllResultInputInvalidationIntents(db);
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(attempt?.state).toBe("invalidated");
        const [review] = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, submitted.attemptId));
        expect(review).toMatchObject({ state: "abandoned", abandonmentCode: "result_invalidated" });
        expect(review?.abandonedAt).toBeInstanceOf(Date);

        await runEffectSweep(db, { effectIds: [apply.id] });
        const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, apply.id));
        expect(settled).toMatchObject({ state: "dead", resultDocumentExecutionStartedAt: null });
        expect(await runEffectSweep(db, { effectIds: [apply.id] })).toMatchObject({ claimed: 0 });

        const notices = (await childStatusEffects(db, f.child.taskId)).filter(
          ({ discriminator }) => discriminator === apply.id,
        );
        expect(notices).toHaveLength(1);
        const [notice] = notices;
        if (!notice) throw new Error("collab outcome missing");
        expect(notice).toMatchObject({ status: "acceptance_ended", parentTaskId: f.parent.taskId });
        await runEffectSweep(db, { effectIds: [notice.effect.id] });
        const inputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.kind, "child_status_notice"),
              eq(pendingAgentInputs.refId, notice.refId),
            ),
          );
        const childRef = formatTaskRef(f.child.projectSlug, f.child.taskNumber);
        expect(inputs).toMatchObject([
          {
            taskId: f.parent.taskId,
            targetAgentId: f.parent.coordinator.id,
            payload: `Your acceptance of ${ref} (child ${childRef}) ended: the attempt was invalidated. Do not retry this ref.`,
          },
        ]);
        expectAcceptWire(
          await invokeAccept(),
          {
            error:
              "Acceptance ended: the attempt was invalidated; review the child's current Result.",
          },
          true,
        );
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("goalie accept routing", () => {
  it("runs Result acceptance through the runtime-I/O runner bound to its phase-1 goalie", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, session.agentId));
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
      type AcceptHandler = (input: { ref: string }, extra: { requestId: number }) => unknown;
      let accept: AcceptHandler | undefined;
      const registrar = {
        registerTool(name: string, _config: unknown, handler: AcceptHandler) {
          if (name === "accept") accept = handler;
        },
      } as unknown as ToolRegistrar;
      const runMutation = vi.fn(() => Promise.resolve("plain-fence"));
      const runRuntimeIo = vi.fn(
        (
          _name: string,
          _input: object,
          fn: (ioDb: TestDb, authority: Record<string, unknown>) => Promise<unknown>,
        ) =>
          fn(db, {
            agentId: session.agentId,
            taskId: session.taskId,
            runtimeId: "runtime-from-another-incarnation",
            executionGeneration: session.executionGeneration,
            spawnIncarnationId: "00000000-0000-4000-8000-00000000067d",
          }),
      );
      registerGoalieTools(
        registrar,
        session,
        runMutation as unknown as RunMutationTool,
        runRuntimeIo as unknown as RunRuntimeIoMutationTool,
      );
      if (!accept) throw new Error("accept was not registered");

      await expect(
        Promise.resolve(accept({ ref: result.attempt_ref }, { requestId: 1 })),
      ).rejects.toThrow(/goalie session is no longer authoritative/);
      expect(runRuntimeIo.mock.calls.map((call) => call[0])).toEqual(["accept"]);
      expect(runMutation).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      await expect(
        Promise.resolve(
          accept({ ref: formatPlanRevisionRef(session.projectSlug, 1, 1) }, { requestId: 2 }),
        ),
      ).resolves.toBe("plain-fence");
      expect(runMutation.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["accept"]);
      expect(runRuntimeIo).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goalie request_validation provisions a validator per pass", () => {
  beforeEach(() => {
    // No runtime is connected to check the new validator's adapter and model.
    vi.spyOn(lifecycle, "assertForkConfigAvailable").mockResolvedValue();
  });

  async function goalChildResult(db: TestDb, goal: ScaffoldResult, taskNumber: number) {
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber,
      taskSlug: `child-${String(taskNumber)}`,
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    child.projectId = goal.projectId;
    await seedVerifiedGitTaskAgents(db, child);
    const result = await seedSubmittedGoalChildResultFixture(db, child.taskId);
    return { child, result };
  }

  const slugOf = (name: string) =>
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");

  async function goalAgents(db: TestDb, goalTaskId: string) {
    return db.select().from(agents).where(eq(agents.taskId, goalTaskId));
  }

  it("returns a new ordinary goalie finding for repair and re-verifies it with the original reviewer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const { child, result } = await goalChildResult(db, goal, 2);
      await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, child.taskId));
      const opened = await mcpRequestValidation(
        db,
        session,
        { ref: result.attempt_ref, assignment: "Review retry flow" },
        { commandId: "ordinary-goalie-round" },
      );
      const [pass] = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, opened.round_id));
      if (!pass?.validatorAgentId || !pass.assignmentTodoId) throw new Error("missing goalie pass");
      const finding = await reportFinding(db, {
        validationId: pass.id,
        callerAgentId: pass.validatorAgentId,
        commandId: "ordinary-retry-finding",
        severity: "MAJOR",
        title: "Missing retry guard",
        detail: "Reject a duplicate retry before writing.",
      });
      await completeValidationPass(db, {
        validationId: pass.id,
        todoId: pass.assignmentTodoId,
        senderAgentId: pass.validatorAgentId,
        senderWire: opened.validations[0]?.validator ?? "validator",
        commandId: "ordinary-goalie-complete",
        summary: "Retry guard needs repair",
      });
      expect((await resolveTaskState(db, child.taskId))?.phase).toBe("assess");
      const [settled] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, opened.round_id));
      expect(settled?.status).toBe("settled");
      await mcpRequestChanges(
        db,
        session,
        { ref: result.attempt_ref, assignment: "Add the retry guard" },
        { commandId: "ordinary-finding-repair" },
      );
      expect((await resolveTaskState(db, child.taskId))?.phase).toBe("execute");
      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attempt_id)))[0]
          ?.state,
      ).toBe("changes_requested");
      const [open] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      expect(open).toMatchObject({
        status: "open",
        decision: "fix",
        decisionStatus: "none",
        lineageRootFindingId: finding.id,
        validationId: pass.id,
      });
      expect(
        await db.select().from(findingDecisions).where(eq(findingDecisions.findingId, finding.id)),
      ).toEqual([]);
      const ref = (await formatValidationFindingIds(db, [finding.id])).get(finding.id);
      const packets = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, child.taskId));
      expect(
        packets.some(
          (packet) =>
            packet.payload.includes(ref ?? "missing-ref") &&
            packet.payload.includes("Assignment for this turn:\nAdd the retry guard"),
        ),
      ).toBe(true);
      await decideFinding(db, {
        findingId: finding.id,
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "fixed",
        comment: "Added the retry guard",
        commandId: "child-fixed-retry",
      });
      const [writer] = await db
        .select({ branchName: agents.branchName, executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, child.coordinator.id));
      if (!writer?.branchName) throw new Error("missing child branch");
      const repaired = await commitResultSubmission(db, {
        taskId: child.taskId,
        projectId: child.projectId,
        coordinatorAgentId: child.coordinator.id,
        executionGeneration: writer.executionGeneration,
        expectedCycle: 1,
        request: {
          commandId: "submit-repaired-retry",
          summary: "Retry guard repaired",
          include: [],
        },
        repository: {
          kind: "goal_child_snapshot",
          branch: writer.branchName,
          headSha: "b".repeat(40),
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { source: "test" },
        },
      });
      const [reverify] = await db
        .select()
        .from(validations)
        .where(
          and(eq(validations.attemptId, repaired.attemptId), eq(validations.purpose, "reverify")),
        );
      expect(reverify?.validatorAgentId).toBe(pass.validatorAgentId);
      if (!reverify?.validatorAgentId || !reverify.assignmentTodoId)
        throw new Error("missing original reviewer re-verification");
      await updateFinding(db, {
        findingId: finding.id,
        callerAgentId: reverify.validatorAgentId,
        commandId: "verify-retry-guard",
        outcome: "resolved",
        detail: "Duplicate retry rejected",
      });
      await completeValidationPass(db, {
        validationId: reverify.id,
        todoId: reverify.assignmentTodoId,
        senderAgentId: reverify.validatorAgentId,
        senderWire: opened.validations[0]?.validator ?? "validator",
        commandId: "ordinary-repair-verified",
        summary: "Retry guard verified",
      });
      expect(
        (
          await db.select().from(validationFindings).where(eq(validationFindings.id, finding.id))
        )[0],
      ).toMatchObject({ status: "closed", closedReason: "resolved" });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("runs the first pass on the never-reviewed validator and mints the next instance after it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      const topology = await createValidatorTopology(db, goal, {
        freezeExecution: true,
        count: 1,
        state: "idle",
        roleNamePrefix: "reviewer",
      });
      await seedVerifiedGitAgents(
        db,
        goal,
        topology.validators.map(({ agent }) => agent.id),
      );
      const existing = topology.validators[0]?.agent;
      if (!existing) throw new Error("validator fixture missing");
      const role = slugOf("reviewer-1");
      const first = await mcpRequestValidation(
        db,
        session,
        { ref: (await goalChildResult(db, goal, 2)).result.attempt_ref, assignment: "Review" },
        { commandId: "p0" },
      );
      expect(first).toMatchObject({
        ok: true,
        validations: [{ role, validator: existing.wireName, status: "running" }],
      });
      const response = await mcpRequestValidation(
        db,
        session,
        {
          ref: (await goalChildResult(db, goal, 3)).result.attempt_ref,
          assignment: "Review end to end",
        },
        { commandId: "p1" },
      );
      expect(response).toMatchObject({
        ok: true,
        validations: [{ role, validator: `${role}_2`, status: "running" }],
      });
      expect(response.validations[0]?.ref).toMatch(/\/validation\/\d+$/);
      const added = (await goalAgents(db, goal.taskId)).find(
        (agent) => agent.wireName === `${role}_2`,
      );
      expect(added).toMatchObject({ state: "unknown", roleId: existing.roleId, instanceIndex: 2 });
      const [pass] = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, response.round_id));
      expect(pass?.validatorAgentId).toBe(added?.id);
      expect(
        await db.select().from(validations).where(eq(validations.validatorAgentId, existing.id)),
      ).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("runs a multi-role request's first round on each role's never-reviewed validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      const topology = await createValidatorTopology(db, goal, {
        freezeExecution: true,
        count: 2,
        state: "unknown",
        roleNamePrefix: "check",
      });
      await seedVerifiedGitAgents(
        db,
        goal,
        topology.validators.map(({ agent }) => agent.id),
      );
      const { result } = await goalChildResult(db, goal, 2);
      const before = (await goalAgents(db, goal.taskId)).length;
      const response = await mcpRequestValidation(
        db,
        session,
        {
          ref: result.attempt_ref,
          validations: topology.validators.map((member) => ({
            role: slugOf(member.roleName),
            assignment: `Review as ${member.roleName}`,
          })),
        },
        { commandId: "p2" },
      );
      expect(response.validations.map((pass) => pass.validator)).toEqual(
        topology.validators.map((member) => member.agent.wireName),
      );
      expect(response.validations.every((pass) => pass.status === "running")).toBe(true);
      expect((await goalAgents(db, goal.taskId)).length).toBe(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("runs reviews of two children at once on two new validators", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      await createValidatorTopology(db, goal, {
        freezeExecution: true,
        count: 1,
        state: "unknown",
      });
      const one = await goalChildResult(db, goal, 2);
      const two = await goalChildResult(db, goal, 3);
      const first = await mcpRequestValidation(
        db,
        session,
        { ref: one.result.attempt_ref, assignment: "Review one" },
        { commandId: "p3-one" },
      );
      const second = await mcpRequestValidation(
        db,
        session,
        { ref: two.result.attempt_ref, assignment: "Review two" },
        { commandId: "p3-two" },
      );
      expect(first.validations[0]?.validator).not.toBe(second.validations[0]?.validator);
      const running = await db
        .select()
        .from(validations)
        .where(inArray(validations.roundId, [first.round_id, second.round_id]));
      expect(running.map((pass) => pass.status)).toEqual(["running", "running"]);
      expect(new Set(running.map((pass) => pass.validatorAgentId)).size).toBe(2);
      // Both new validators hold a goal slot from the moment they are added.
      expect(await liveGoalAgentIds(db, goal.taskId)).toEqual(
        expect.arrayContaining(running.map((pass) => pass.validatorAgentId)),
      );
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses at the goal cap without writing anything", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      await createValidatorTopology(db, goal, {
        freezeExecution: true,
        count: 3,
        state: "working",
      });
      const { result } = await goalChildResult(db, goal, 2);
      const counts = async () => ({
        agents: (await db.select().from(agents)).length,
        rounds: (await db.select().from(validationRounds)).length,
        passes: (await db.select().from(validations)).length,
        todos: (await db.select().from(todos)).length,
      });
      const before = await counts();
      await expect(
        mcpRequestValidation(
          db,
          session,
          { ref: result.attempt_ref, validations: [{ assignment: "Over the cap" }] },
          { commandId: "p4" },
        ),
      ).rejects.toThrow(formatGoalAgentCapRefusal({ live: 4, requested: 1, cap: 4 }));
      expect(await counts()).toEqual(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("sends a repair retry back to its original reviewer without adding one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s: goal, session } = await makeGoal(db);
      const topology = await createValidatorTopology(db, goal, {
        freezeExecution: true,
        count: 1,
        state: "idle",
      });
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("validator fixture missing");
      const child = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        withWorker: false,
        taskNumber: 2,
        taskSlug: "repaired",
        taskStatus: "running",
      });
      await updateTaskPolicy(db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        validationEffort: "off",
      });
      child.projectId = goal.projectId;
      await seedVerifiedGitTaskAgents(db, child);
      const result = await seedSubmittedResultV2(db, child.taskId, { attemptNumber: 2 });
      const old = await seedValidationRound(db, child, {
        target: {
          targetKind: "result",
          resultId: result.resultId,
          attemptId: result.attemptIds[0] ?? result.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: reviewer.agent.id,
            requestedRoleId: reviewer.roleId,
            requestedRoleSlug: reviewer.roleName,
            requesterKind: "goalie",
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
            purpose: "fresh",
            isReverification: false,
          },
        ],
      });
      await seedValidationFinding(db, child, {
        validationId: old.passes[0]?.id ?? "",
        severity: "MAJOR",
        decision: "answer",
        decisionStatus: "resolved",
      });
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, reviewer.agent.id));
      await openPlannedReverification(db, {
        target: { kind: "result", taskId: child.taskId, ...result },
        commandId: "p5-unavailable",
      });
      await db.update(agents).set({ state: "idle" }).where(eq(agents.id, reviewer.agent.id));
      const [resultRow] = await db
        .select({ number: taskResults.number })
        .from(taskResults)
        .where(eq(taskResults.id, result.resultId));
      const before = (await goalAgents(db, goal.taskId)).length;
      const retry = await mcpRequestValidation(
        db,
        session,
        {
          ref: formatResultAttemptRef(goal.projectSlug, resultRow?.number ?? 0, 2),
          assignment: "Retry the repair review",
        },
        { commandId: "p5-retry" },
      );
      expect(retry.validations).toEqual([
        expect.objectContaining({ validator: reviewer.agent.wireName, status: "running" }),
      ]);
      expect((await goalAgents(db, goal.taskId)).length).toBe(before);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["no open findings", false],
    ["open findings", true],
  ] as const)(
    "stops a provisioned validator after its goalie pass with %s, keeping its session",
    async (_label, withFinding) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s: goal, session } = await makeGoal(db);
        await createValidatorTopology(db, goal, {
          freezeExecution: true,
          count: 1,
          state: "unknown",
        });
        const { result } = await goalChildResult(db, goal, 2);
        const response = await mcpRequestValidation(
          db,
          session,
          { ref: result.attempt_ref, assignment: "Review" },
          { commandId: "p6" },
        );
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.roundId, response.round_id));
        if (!pass?.validatorAgentId || !pass.assignmentTodoId) throw new Error("pass missing");
        const { runtimeId } = await createTestRuntime(db, {
          accountId: goal.accountId,
          assigneeUserId: goal.userId,
        });
        await db
          .update(agents)
          .set({
            state: "idle",
            runtimeId,
            turnIncarnationId: crypto.randomUUID(),
            sessionId: "S-P6",
          })
          .where(eq(agents.id, pass.validatorAgentId));
        if (withFinding)
          await reportFinding(db, {
            validationId: pass.id,
            callerAgentId: pass.validatorAgentId,
            commandId: "p6-finding",
            severity: "MAJOR",
            title: "Gap",
            detail: "Missing case",
          });
        await completeValidationPass(db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: "Done",
          senderAgentId: pass.validatorAgentId,
          senderWire: response.validations[0]?.validator ?? "",
          commandId: "p6-complete",
        });
        const [validator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, pass.validatorAgentId));
        expect(validator?.validatorRecycleToken).not.toBeNull();
        expect(validator?.sessionId).toBe("S-P6");
      } finally {
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("goalie accept typed runtime errors", () => {
  it("reports both goal-child WorktreeStatus rejection call sites on the goalie's exact execution", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const setIncarnation = async () => {
        const incarnation = crypto.randomUUID();
        await db
          .update(agents)
          .set({ runtimeId, branchName: "goal-branch", turnIncarnationId: incarnation })
          .where(eq(agents.id, session.agentId));
        return incarnation;
      };
      const first = await setIncarnation();
      mockRepoAuthority();
      const childId = await insertChild(db, s, {
        number: 2,
        status: "review",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const result = await seedSubmittedGoalChildResult(db, childId);
      vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const rejection = new runtimeCommands.CommandAckRejectedError(
        "probe",
        "private git error",
        undefined,
        "worktree_git_failed",
      );
      const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockRejectedValue(rejection);
      const input = {
        task_id: formatTaskRef(session.projectSlug, 2),
        merge_commit_sha: "c".repeat(40),
        ...result,
        ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, 2))),
      };
      const applyReview = () =>
        mcpAcceptResultExact(
          db,
          session,
          input,
          { commandId: "test:goal-status-review" },
          { freezeWriter: (request) => freezeGoalChildWriterForLineageTest(db, request) },
        );
      const notices = () =>
        db.select().from(events).where(eq(events.eventType, "SystemExternalFailed"));
      send.mockRejectedValueOnce(
        new runtimeCommands.CommandAckRejectedError("probe", "unknown agent"),
      );
      await expect(applyReview()).rejects.toThrow();
      expect(await notices()).toEqual([]);
      await expect(applyReview()).rejects.toThrow();
      expect(await notices()).toMatchObject([
        {
          taskId: s.taskId,
          agentId: session.agentId,
          dedupeKey: `worktree-status-failed:${session.agentId}:${session.executionGeneration}:${first}`,
          payload: { operation: "git_status" },
        },
      ]);

      const accept = () =>
        mcpAccept(db, session, { ref: result.attempt_ref }, { commandId: "accept-status" });
      await expect(accept()).rejects.toBe(rejection);
      expect(await notices()).toHaveLength(1);
      send.mockImplementationOnce(async () => {
        await setIncarnation();
        throw rejection;
      });
      await expect(accept()).rejects.toBe(rejection);
      expect(await notices()).toHaveLength(1);
      await expect(accept()).rejects.toBe(rejection);
      expect(await notices()).toHaveLength(2);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["rejection", "timeout"] as const)(
    "exposes InspectGitMerge %s without masking the failure",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
        await db
          .update(agents)
          .set({ runtimeId, branchName: "goal-branch" })
          .where(eq(agents.id, s.coordinator.id));
        mockRepoAuthority();
        const childId = await insertChild(db, s, {
          number: 2,
          status: "review",
          goalTaskId: s.taskId,
          withCoordinator: true,
        });
        const result = await seedSubmittedGoalChildResult(db, childId);
        const failure =
          kind === "rejection"
            ? new runtimeCommands.CommandAckRejectedError("inspection", "ENOENT: /repo/child")
            : new CommandAckTimeoutError({
                runtimeId,
                commandId: "inspection",
                commandType: "InspectGitMerge",
                dispatchedAt: new Date(),
                timeoutMs: 5000,
              });
        vi.spyOn(runtimeConnection, "isRuntimeConnected").mockReturnValue(true);
        vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
        checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(async (...args) => {
          await runSendBoundary(args);
          if (args[1].type === "InspectGitMerge") throw failure;
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: ulid(),
            ok: true,
            result: {
              gitBacked: true,
              branch: "goal-branch",
              head: "e".repeat(40),
              dirty: false,
              changedPaths: [],
              changedCount: 0,
            },
          } as never;
        });
        const input = {
          task_id: formatTaskRef(session.projectSlug, 2),
          merge_commit_sha: "c".repeat(40),
          ...result,
          ...(await exactChildRelation(db, session, formatTaskRef(session.projectSlug, 2))),
        };
        const outcome = await mcpAcceptResultExact(
          db,
          session,
          input,
          { commandId: `test:runtime-error:${kind}` },
          { freezeWriter: (request) => freezeGoalChildWriterForLineageTest(db, request) },
        ).catch((error: Error) => error);
        expect(outcome).toMatchObject({ failure: true, cause: failure });
        expect(publicErrorMessage(outcome)).toContain(
          kind === "rejection" ? "ENOENT: /repo/child" : "may have executed; retry the same call",
        );
        expect((await resolveTaskState(db, childId))?.phase).not.toBe("closed");
      } finally {
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("cancel_child any non-terminal phase", () => {
  it.each(["created", "planning", "running", "review", "dormant"] as const)(
    "cancels %s children with healthy coordinators and replays the exact receipt",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, session } = await makeGoal(db);
        const child = await scaffoldTask(db, {
          accountId: s.accountId,
          userId: s.userId,
          taskNumber: 2,
          taskSlug: "live-child",
          taskStatus: status === "dormant" ? "running" : status,
          withWorker: false,
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: s.projectId,
          goalTaskId: s.taskId,
          relatedTaskId: s.taskId,
        });
        if (status === "dormant") await parkChildDormant(db, child.taskId, "execute");
        const input = { task_id: formatTaskRef(session.projectSlug, 2) };
        await mcpCancelGoalChildExact(db, session, input, { commandId: "cancel-live-child" });
        expect(await readTaskLifecycleState(db, child.taskId)).toMatchObject({
          phase: "closed",
          outcome: "abandoned",
        });
        await expect(
          mcpCancelGoalChildExact(db, session, input, { commandId: "cancel-live-child" }),
        ).resolves.toMatchObject({ ok: true });
        await expect(
          mcpCancelGoalChildExact(db, session, input, { commandId: "another-cancel" }),
        ).rejects.toThrow("non-terminal");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("goal child document proposal acceptance", () => {
  it("stages a reserved create through the goalie lifecycle authority without a global revision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const childId = await insertChild(db, s, {
        number: 2,
        status: "running",
        goalTaskId: s.taskId,
        withCoordinator: true,
      });
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, childId), eq(agents.wireName, "coordinator")));
      if (!coordinator) throw new Error("coordinator missing");
      const childSession = buildMcpSession(
        {
          ...s,
          taskId: childId,
          taskNumber: 2,
          coordinator: { id: coordinator.id, wireName: coordinator.wireName },
        },
        "coordinator",
      );
      const proposal = await createDocumentProposal(
        db,
        childSession,
        {
          title: "Private goal output",
          kind: "general",
          body: "accepted child content",
          rationale: "goal deliverable",
        },
        documentProposalMutationCommand(childSession, "create_document", 1),
      );
      const result = await seedSubmittedGoalChildResult(db, childId);
      const [source] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.taskId, childId));
      if (!source) throw new Error("proposal missing");
      await db.insert(resultItems).values({
        id: ulid(),
        projectId: s.projectId,
        attemptId: result.attempt_id,
        position: 1,
        role: "primary",
        registeredType: "document_proposal",
        title: source.title,
        displayMetadata: { document: proposal.result_ref },
        documentId: source.documentId,
        documentProposalId: source.id,
      });
      await mcpAcceptResult(db, session, {
        task_id: formatTaskRef(s.projectSlug, 2),
        merge_commit_sha: "c".repeat(40),
      });
      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attempt_id)))[0]
          ?.state,
      ).toBe("accepted");
      expect(
        (await db.select().from(documentProposals).where(eq(documentProposals.id, source.id)))[0],
      ).toMatchObject({ state: "staged", appliedRevisionId: null });
      expect(await db.select().from(goalDocumentHeads)).toEqual([
        expect.objectContaining({
          goalTaskId: s.taskId,
          proposalId: source.id,
          generation: 1,
          state: "pending",
        }),
      ]);
      expect(
        (await db.select().from(documents).where(eq(documents.id, source.documentId)))[0],
      ).toMatchObject({ state: "reserved", currentRevisionId: null, version: null });
      expect(
        await db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, source.documentId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collab linked child commands", () => {
  it("triages a linked child's drafts: promote, cancel, and the completion gate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const draft = (number: number, kind?: "regular" | "collab") =>
        insertCreatedDraft(db, {
          projectId: f.child.projectId,
          creatorTaskId: f.child.taskId,
          userId: f.parent.userId,
          number,
          kind,
        });
      const ref = (number: number) => formatTaskRef(f.child.projectSlug, number);
      const toCancel = await draft(950);
      const toPromote = await draft(951, "collab");
      const started = await draft(952);
      await installLegacyTaskStatusPreset(db, started, "running");
      const childRef = formatTaskRef(f.child.projectSlug, f.child.taskNumber);

      // A collab-workflow draft promotes like a regular one.
      const promoted = await mcpPromoteCollabDraftToBacklog(db, f.session, {
        task_id: ref(951),
      });
      expect(promoted).toEqual({ ok: true, taskDbId: toPromote, projectId: f.child.projectId });
      const [promotedRow] = await db.select().from(tasks).where(eq(tasks.id, toPromote));
      expect(promotedRow?.promotedToBacklogAt).not.toBeNull();
      expect(promotedRow?.relatedTaskId).toBe(f.child.taskId);
      expect(await isGoalOwnedDescendant(db, f.parent.projectId, f.parent.taskId, toPromote)).toBe(
        false,
      );
      // A promoted task is no longer this collab's, so a repeat promotion refuses,
      // as does an unrelated task another owner promoted elsewhere in the account.
      await expect(
        mcpPromoteCollabDraftToBacklog(db, f.session, { task_id: ref(951) }),
      ).rejects.toThrow("task not found under this collab");
      const elsewhere = await scaffoldTask(db, {
        accountId: f.parent.accountId,
        userId: f.parent.userId,
        withWorker: false,
        taskNumber: 960,
      });
      await db
        .update(tasks)
        .set({ promotedToBacklogAt: new Date() })
        .where(eq(tasks.id, elsewhere.taskId));
      await expect(
        mcpPromoteCollabDraftToBacklog(db, f.session, {
          task_id: formatTaskRef(elsewhere.projectSlug, 960),
        }),
      ).rejects.toThrow("task not found under this collab");
      // Direct children and started drafts are not triageable.
      await expect(
        mcpPromoteCollabDraftToBacklog(db, f.session, { task_id: childRef }),
      ).rejects.toThrow("task not found under this collab");
      await expect(
        mcpPromoteCollabDraftToBacklog(db, f.session, { task_id: ref(952) }),
      ).rejects.toThrow(/can only promote a task during setup/);

      const prelock = collabDraftCancellationCanvasPrelock(f.session, ref(950)).prelock;
      expect(await prelock?.canvasTasks?.(db as never)).toEqual([toCancel]);
      const cancel = (taskRef: string, commandId: string) =>
        mcpCancelCollabDraft(db, f.session, { task_id: taskRef }, { commandId });
      await expect(cancel(childRef, "cancel-direct-child")).rejects.toThrow("task not found");
      await expect(cancel(ref(951), "cancel-promoted")).rejects.toThrow("task not found");
      const startedCancellation = cancel(ref(952), "cancel-started");
      await expect(startedCancellation).rejects.toThrow(`Task ${ref(952)} cannot be cancelled`);
      await expect(startedCancellation).rejects.toThrow("required: setup");
      await expect(startedCancellation).rejects.not.toThrow(started);

      // The child is done; the setup draft alone holds completion.
      await claimTaskCloseTransition(db, f.child.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: "test:child-done",
        ingress: "browser",
      });
      await expect(
        mcpSetCollabProgress(
          db,
          f.session,
          { pct: 100, note: "Done" },
          { commandId: "collab-progress-blocked" },
        ),
      ).rejects.toThrow(new RegExp(`untriaged.*${ref(950)}`));
      expect(await cancel(ref(950), "cancel-draft")).toEqual({
        taskDbId: toCancel,
        projectId: f.child.projectId,
      });
      expect(await readTaskStatus(db, toCancel)).toBe("cancelled");
      await expect(
        mcpSetCollabProgress(
          db,
          f.session,
          { pct: 100, note: "Done" },
          { commandId: "collab-progress-done" },
        ),
      ).resolves.toMatchObject({ ok: true, progress_pct: 100 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("denies a regular coordinator direct child mutation authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const regular = buildMcpSession(f.parent, "coordinator", {
        taskKind: "regular",
        childParent: null,
        isGoalie: false,
        scopeTaskId: null,
      });
      const before = await db.select().from(events);
      await expect(
        mcpCancelCollabChild(
          db,
          regular,
          {
            task_id: formatTaskRef(f.child.projectSlug, f.child.taskNumber),
          },
          { commandId: "regular-cannot-cancel-child" },
        ),
      ).rejects.toThrow(/only available/);
      await expect(
        mcpSetCollabProgress(
          db,
          regular,
          { pct: 100, note: "Done" },
          { commandId: "regular-cannot-complete-parent" },
        ),
      ).rejects.toThrow(/only available/);
      expect(await db.select().from(events)).toEqual(before);
      expect(await readTaskStatus(db, f.child.taskId)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["result", "plan"])("refuses Code %s acceptance without writes", async (kind) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db, true, kind === "plan");
      let ref: string;
      if (kind === "plan") {
        const plan = await mcpSubmitPlan(
          db,
          buildMcpSession(f.child, "coordinator", { requirePlanApproval: true }),
          "Code plan",
          { commandId: "collab-code-plan" },
        );
        ref = await formatPlanRevisionRefById(db, {
          projectId: f.child.projectId,
          projectSlug: f.child.projectSlug,
          taskId: f.child.taskId,
          planId: plan.planId,
        });
      } else {
        const result = await seedSubmittedResult(db, f.child.taskId, "Code work");
        ref = await resultAttemptRefFor(db, f.child.projectSlug, result.attemptId);
      }
      const before = await db.select().from(events);
      await expect(
        mcpAcceptCollabChild(db, f.session, { ref }, { commandId: `refuse:${ref}` }),
      ).rejects.toThrow("user-managed child: members accept and merge this child's PR");
      expect(await db.select().from(events)).toEqual(before);
      expect(await db.select().from(resultReviews)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["accept", "changes"])("lets the parent decide an Other Plan (%s)", async (decision) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db, false, true);
      const plan = await mcpSubmitPlan(
        db,
        buildMcpSession(f.child, "coordinator", { requirePlanApproval: true }),
        "Other child plan",
        { commandId: `other-plan:${decision}` },
      );
      const ref = await formatPlanRevisionRefById(db, {
        projectId: f.child.projectId,
        projectSlug: f.child.projectSlug,
        taskId: f.child.taskId,
        planId: plan.planId,
      });
      if (decision === "accept")
        await mcpAcceptCollabChild(
          db,
          f.session,
          { ref },
          { commandId: "collab-other-plan-accept" },
        );
      else
        await mcpRequestCollabChildChanges(
          db,
          f.session,
          { ref, assignment: "Narrow the scope" },
          { commandId: "collab-other-plan-changes" },
        );
      expect(
        (await db.select().from(plans).where(eq(plans.id, plan.planId)))[0]?.approvalStatus,
      ).toBe(decision === "accept" ? "approved" : "rejected");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "requests Result changes and cancels either product (Code=%s)",
    async (code) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldCollabChildAdmission(db, code);
        const result = await seedSubmittedResult(db, f.child.taskId, "Child review");
        const ref = await resultAttemptRefFor(db, f.child.projectSlug, result.attemptId);
        await mcpRequestCollabChildChanges(
          db,
          f.session,
          { ref, assignment: "Clarify the outcome" },
          { commandId: `collab-changes:${code}` },
        );
        expect(
          (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId)))[0]
            ?.state,
        ).toBe("changes_requested");
        const review = (await db.select().from(resultReviews))[0];
        expect(review).toMatchObject({
          owningGoalTaskId: null,
          parentAcceptance: f.parentAcceptance,
        });
        expect(
          (await db.select().from(pendingAgentInputs)).some((row) =>
            row.notificationId?.startsWith(`child-admission:${f.admission.id}:`),
          ),
        ).toBe(true);
        await mcpCancelCollabChild(
          db,
          f.session,
          { task_id: formatTaskRef(f.child.projectSlug, f.child.taskNumber) },
          { commandId: `collab-cancel:${code}` },
        );
        expect(await readTaskStatus(db, f.child.taskId)).toBe("cancelled");
      } finally {
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "queues direct child feedback for either product (Code=%s)",
    async (code) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldCollabChildAdmission(db, code);
        // Through the registered tool, so the persisted audit is asserted too.
        type Handler = (
          input: Record<string, JsonValue>,
          extra: { requestId: string },
        ) => Promise<{ isError?: true }>;
        const handlers = new Map<string, Handler>();
        const server = {
          registerTool(name: string, _config: object, handler: Handler) {
            handlers.set(name, handler);
            return {};
          },
        } as unknown as McpServer;
        await registerMcpTools(server, db, f.session);
        const requestChanges = handlers.get("request_changes");
        if (!requestChanges) throw new Error("request_changes was not registered");
        const result = await requestChanges(
          {
            ref: formatTaskRef(f.child.projectSlug, f.child.taskNumber),
            assignment: "New child assignment",
          },
          { requestId: `collab-direct-feedback:${String(code)}` },
        );
        expect(result.isError).toBeUndefined();
        expect((await db.select().from(pendingAgentInputs))[0]).toMatchObject({
          taskId: f.child.taskId,
          payload: "New child assignment",
        });
        const [audit] = await db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, f.session.taskId), eq(events.eventType, "McpToolCall")))
          .orderBy(desc(events.id))
          .limit(1);
        expect(audit?.payload).toMatchObject({
          tool: "request_changes",
          entityRef: { kind: "task", taskDbId: f.child.taskId, projectId: f.child.projectId },
          targetProjectId: f.child.projectId,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a sixth reviewed Result request and records collab child finding authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const submitted = await seedSubmittedResultV2(db, f.child.taskId, { attemptNumber: 5 });
      const passIds: string[] = [];
      for (const attemptId of submitted.attemptIds) {
        const serial = await allocateTaskOwnedProjectSerial(db, f.child.taskId, "validation");
        const id = ulid();
        passIds.push(id);
        await db.insert(validations).values({
          id,
          projectId: f.child.projectId,
          taskId: f.child.taskId,
          number: serial.number,
          attemptId,
          kind: "result",
          status: "completed",
          completedAt: new Date(),
          result: "Reviewed",
        });
      }
      const ref = await resultAttemptRefFor(db, f.child.projectSlug, submitted.attemptId);
      await expect(
        mcpRequestCollabChildChanges(
          db,
          f.session,
          { ref, assignment: "Another review" },
          { commandId: "collab-review-cap" },
        ),
      ).rejects.toThrow("review budget exhausted");
      const finding = await seedPendingDecisionFinding(db, f.child, {
        validationId: passIds[4] ?? "",
        validatorAgentId: f.child.coordinator.id,
        proposal: "Narrow the scope",
      });
      const refs = await formatValidationFindingIds(db, [finding.findingId]);
      const findingRef = refs.get(finding.findingId);
      if (!findingRef) throw new Error("finding ref missing");
      await mcpCollabFindingDecision(
        db,
        f.session,
        { ref: findingRef, decision: "answer", option: 1 },
        { commandId: "collab-finding-answer" },
      );
      expect(
        (
          await db
            .select()
            .from(findingDecisions)
            .where(eq(findingDecisions.commandId, "collab-finding-answer"))
        )[0],
      ).toMatchObject({
        actorKind: "collab_parent",
        actorAgentId: f.parent.coordinator.id,
        decision: "answer",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("routes a carried A-to-B finding to the recipient with its admission marker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await scaffoldCollabChildAdmission(db);
      const replacement = await scaffoldCollabChildAdmission(db, false, false, source.parent);
      const submitted = await seedSubmittedResult(db, source.child.taskId, "Carried outcome");
      const serial = await allocateTaskOwnedProjectSerial(db, source.child.taskId, "validation");
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        projectId: source.child.projectId,
        taskId: source.child.taskId,
        number: serial.number,
        attemptId: submitted.attemptId,
        kind: "result",
        status: "completed",
        result: "Review completed",
        completedAt: new Date(),
      });
      const finding = await seedPendingDecisionFinding(db, source.child, {
        validationId,
        validatorAgentId: source.child.coordinator.id,
        proposal: "Carry this scope decision",
      });
      await db
        .update(validationFindings)
        .set({ carriedToTaskId: replacement.child.taskId })
        .where(eq(validationFindings.id, finding.findingId));
      const refs = await formatValidationFindingIds(db, [finding.findingId]);
      const ref = refs.get(finding.findingId);
      if (!ref) throw new Error("carried finding ref missing");
      await mcpCollabFindingDecision(
        db,
        source.session,
        { ref, decision: "answer", option: 1 },
        { commandId: "allowed-carried" },
      );
      expect(
        (await db.select().from(pendingAgentInputs)).some(
          (row) =>
            row.taskId === replacement.child.taskId &&
            row.notificationId?.startsWith(`child-admission:${replacement.admission.id}:`),
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lists linked ownership, ignores related provenance, and keeps progress presentational", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const related = await scaffoldTask(db, {
        accountId: f.parent.accountId,
        userId: f.parent.userId,
        withWorker: false,
      });
      await db
        .update(tasks)
        .set({ relatedTaskId: f.parent.taskId })
        .where(eq(tasks.id, related.taskId));
      const listed = await mcpListCollabChildren(db, f.session, { limit: 50, offset: 0 });
      expect(listed.tasks.map((row) => row.id)).toEqual([
        formatTaskRef(f.child.projectSlug, f.child.taskNumber),
      ]);
      const partial = await mcpSetCollabProgress(
        db,
        f.session,
        { pct: 35, note: "Progress" },
        { commandId: "collab-progress-35" },
      );
      expect(partial).not.toHaveProperty("next");
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, f.parent.taskId)))[0]?.progressPct,
      ).toBe(35);
      await expect(
        mcpSetCollabProgress(
          db,
          f.session,
          { pct: 100, note: "Done" },
          { commandId: "collab-progress-blocked" },
        ),
      ).rejects.toThrow("child");
      await mcpCancelCollabChild(
        db,
        f.session,
        { task_id: formatTaskRef(f.child.projectSlug, f.child.taskNumber) },
        { commandId: "collab-progress-cancel-child" },
      );
      const complete = await mcpSetCollabProgress(
        db,
        f.session,
        { pct: 100, note: "Done" },
        { commandId: "collab-progress-complete" },
      );
      // 100% tells the collab coordinator to submit its Result for review.
      expect(complete.next).toBe(COLLAB_PROGRESS_COMPLETE_NEXT);
      expect((await readTaskLifecycleState(db, f.parent.taskId))?.phase).toBe("execute");
      expect(
        (await db.select().from(events)).filter(
          (event) =>
            event.lifecycleTaskId === f.parent.taskId &&
            ["TaskAssessmentStarted", "GoalReached", "TaskCompleted"].includes(event.eventType),
        ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collab child creation and setup", () => {
  async function collabFixture(db: TestDb) {
    const f = await scaffoldDevTaskHandoff(db);
    const session = buildMcpSession(f.source, "coordinator", {
      taskKind: "collab",
      childParent: "collab",
      scopeTaskId: f.source.taskId,
    });
    vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
    return { ...f, session };
  }
  function childInput(f: Awaited<ReturnType<typeof collabFixture>>) {
    return {
      title: "Implement feature",
      assignment: "Build this feature",
      workflow: "W",
      project: f.target.projectSlug,
    };
  }

  it("auto-starts parent-managed Other children, holds Code children, and defaults approval and effort", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      await makeWorkerValidator(db, f.target.workerRoleId);
      await applyUiPrefsPatch(db, f.source.userId, { validationEffort: "medium" });
      const code = await mcpCreateCollabChild(db, f.session, childInput(f), {
        commandId: "collab:gate:code",
      });
      const other = await mcpCreateCollabChild(
        db,
        f.session,
        { ...childInput(f), product: "other" },
        { commandId: "collab:gate:other" },
      );
      const rows = await db
        .select()
        .from(tasks)
        .where(inArray(tasks.id, [code.taskDbId, other.taskDbId]));
      const codeRow = rows.find((row) => row.id === code.taskDbId);
      const otherRow = rows.find((row) => row.id === other.taskDbId);
      expect(codeRow).toMatchObject({
        userManaged: true,
        autoStartRequestedAt: null,
        requirePlanApproval: true,
        validationEffort: "medium",
      });
      expect(otherRow).toMatchObject({
        userManaged: false,
        requirePlanApproval: true,
        validationEffort: "medium",
      });
      expect(otherRow?.autoStartRequestedAt).not.toBeNull();

      vi.mocked(routedTaskStart.startRoutedTask).mockRestore();
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
      expect(await startRoutedTask(db, code.taskDbId)).toBe("skipped");
      expect(await startRoutedTask(db, other.taskDbId)).toBe("started");
      expect(await readTaskStatus(db, other.taskDbId)).not.toBe("created");
      expect(await readTaskStatus(db, code.taskDbId)).toBe("created");
      const explicit = await mcpCreateCollabChild(
        db,
        f.session,
        { ...childInput(f), require_plan_approval: false },
        { commandId: "collab:gate:explicit" },
      );
      const [explicitRow] = await db.select().from(tasks).where(eq(tasks.id, explicit.taskDbId));
      expect(explicitRow?.requirePlanApproval).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("enforces the collab's per-project child-workflow policy and copies its pins and effort", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      await applyUiPrefsPatch(db, f.source.userId, { validationEffort: "medium" });
      const w2 = ulid();
      await db.insert(workflows).values({
        id: w2,
        projectId: f.target.projectId,
        name: "W2",
        coordinatorRoleId: f.target.coordinatorRoleId,
      });
      await db.insert(workflowRoles).values({ workflowId: w2, roleId: f.target.workerRoleId });
      const coordinatorPin = { type: "claude" as const, model: "opus" };
      const workerPin = { type: "claude" as const, model: "sonnet" };
      await db
        .update(tasks)
        .set({
          workerAgentOverrides: {
            [`${w2}:${f.target.coordinatorRoleId}`]: coordinatorPin,
            [`${w2}:${f.target.workerRoleId}`]: workerPin,
          },
          goalChildValidationEffort: { [w2]: "off", [f.target.workflowId]: "light" },
        })
        .where(eq(tasks.id, f.source.taskId));

      await expect(
        mcpCreateCollabChild(db, f.session, childInput(f), { commandId: "policy:refused" }),
      ).rejects.toThrow(/not allowed for this collab's children/);
      const listed = await listLinkedDevTargets(db, f.session);
      expect(listed.find((t) => t.projectId === f.target.projectId)?.workflows).toEqual([
        { id: w2, name: "W2" },
      ]);

      const pinned = await mcpCreateCollabChild(
        db,
        f.session,
        { ...childInput(f), workflow: "W2" },
        { commandId: "policy:pinned" },
      );
      const [pinnedRow] = await db.select().from(tasks).where(eq(tasks.id, pinned.taskDbId));
      expect(pinnedRow).toMatchObject({
        workerAgentOverrides: { [f.target.workerRoleId]: workerPin },
        coordinatorAgentOverride: coordinatorPin,
        validationEffort: "off",
      });
      // The child's setup prefill reads the copied pin through task meta.
      const meta = await taskHeavySlicesRouter
        .createCaller({
          db,
          session: {
            user: { id: f.source.userId },
            session: { userId: f.source.userId, activeOrganizationId: f.source.accountId },
          },
        } as never)
        .taskMetaSlice({ projectId: f.target.projectId, taskId: pinned.taskDbId });
      expect(meta.goalChildCoordinatorConfig).toEqual(coordinatorPin);

      // Keys for another project only: this target is unrestricted again. A
      // non-off effort applies only while the child's workflow has a validator.
      await db
        .update(tasks)
        .set({
          workerAgentOverrides: {
            [`${f.source.workflowId}:${f.source.coordinatorRoleId}`]: coordinatorPin,
          },
        })
        .where(eq(tasks.id, f.source.taskId));
      const unvalidated = await mcpCreateCollabChild(db, f.session, childInput(f), {
        commandId: "policy:unvalidated",
      });
      await makeWorkerValidator(db, f.target.workerRoleId);
      const validated = await mcpCreateCollabChild(db, f.session, childInput(f), {
        commandId: "policy:validated",
      });
      const rows = await db
        .select()
        .from(tasks)
        .where(inArray(tasks.id, [unvalidated.taskDbId, validated.taskDbId]));
      const unvalidatedRow = rows.find((row) => row.id === unvalidated.taskDbId);
      expect(unvalidatedRow?.validationEffort).not.toBe("light");
      expect(unvalidatedRow).toMatchObject({
        workerAgentOverrides: null,
        coordinatorAgentOverride: null,
      });
      expect(rows.find((row) => row.id === validated.taskDbId)?.validationEffort).toBe("light");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps start demand in sync with update_child product edits and withdraws stale demand", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const created = await mcpCreateCollabChild(db, f.session, childInput(f), {
        commandId: "collab:flip",
      });
      const marker = async () =>
        (await db.select().from(tasks).where(eq(tasks.id, created.taskDbId)))[0];
      expect((await marker())?.autoStartRequestedAt).toBeNull();
      const start = vi.mocked(routedTaskStart.startRoutedTask);
      start.mockClear();
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        expected_card_change_seq: await cardSeq(db, created.taskDbId),
        product: "other",
      });
      expect(await marker()).toMatchObject({ userManaged: false });
      expect((await marker())?.autoStartRequestedAt).not.toBeNull();
      expect(start.mock.calls.map((call) => call[1])).toEqual([created.taskDbId]);
      start.mockClear();
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        expected_card_change_seq: await cardSeq(db, created.taskDbId),
        product: "code",
      });
      expect(await marker()).toMatchObject({ userManaged: true, autoStartRequestedAt: null });
      expect(start.mock.calls).toHaveLength(0);
      // A marker from before the rule stays inert on a user-managed child.
      await db
        .update(tasks)
        .set({ autoStartRequestedAt: new Date() })
        .where(eq(tasks.id, created.taskDbId));
      vi.mocked(routedTaskStart.startRoutedTask).mockRestore();
      expect(await startRoutedTask(db, created.taskDbId)).toBe("skipped");
      const [cleared] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      expect(cleared?.autoStartRequestedAt).toBeNull();
      expect(await readTaskStatus(db, created.taskDbId)).toBe("created");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an in-flight routed start whose demand was withdrawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const created = await mcpCreateCollabChild(
        db,
        f.session,
        { ...childInput(f), product: "other" },
        { commandId: "collab:withdrawn" },
      );
      const [armed] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      expect(armed?.autoStartRequestedAt).not.toBeNull();
      vi.mocked(routedTaskStart.startRoutedTask).mockRestore();
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
      // The setup edit commits after the routed preflight read the armed task
      // and before canonical admission locks it.
      const resolveStartConfig = coordinatorStartConfig.resolveCoordinatorStartConfig;
      const boundary = vi
        .spyOn(coordinatorStartConfig, "resolveCoordinatorStartConfig")
        .mockImplementation(async (...args) => {
          await mcpUpdateCollabChild(db, f.session, {
            task_id: created.task_id,
            expected_card_change_seq: await cardSeq(db, created.taskDbId),
            product: "code",
          });
          return resolveStartConfig(...args);
        });
      expect(await startRoutedTask(db, created.taskDbId)).toBe("skipped");
      expect(boundary).toHaveBeenCalledTimes(1);
      expect(await readTaskStatus(db, created.taskDbId)).toBe("created");
      const firstStarts = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.taskId, created.taskDbId), like(events.dedupeKey, "task-first-start:%")),
        );
      expect(firstStarts).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["admission", "failure close"] as const)(
    "keeps a routed child out of %s after its collab parent closes ahead of the cascade",
    async (boundary) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await collabFixture(db);
        const created = await mcpCreateCollabChild(
          db,
          f.session,
          { ...childInput(f), product: "other" },
          { commandId: `collab:parent-closed:${boundary}` },
        );
        vi.mocked(routedTaskStart.startRoutedTask).mockRestore();
        checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
          acceptRuntimeCommand,
        );
        const [child] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
        if (!child?.runtimeId || !child.parentTaskId) throw new Error("routed child missing");
        // The collab's cancellation commits after the routed assessment; the
        // durable child cascade has not reached the child yet.
        const closeParent = () =>
          db
            .update(taskStates)
            .set({
              phase: "closed",
              outcome: "abandoned",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, child.parentTaskId ?? ""));
        if (boundary === "admission") {
          const resolveStartConfig = coordinatorStartConfig.resolveCoordinatorStartConfig;
          vi.spyOn(coordinatorStartConfig, "resolveCoordinatorStartConfig").mockImplementation(
            async (...args) => {
              await closeParent();
              return resolveStartConfig(...args);
            },
          );
        } else {
          // The pinned runtime loses the adapter the child's roles require.
          await db
            .update(runtimes)
            .set({ availableAdapters: [] })
            .where(eq(runtimes.id, child.runtimeId));
          const claim = terminalTransition.claimTaskCloseTransition;
          vi.spyOn(terminalTransition, "claimTaskCloseTransition").mockImplementation(
            async (...args) => {
              await closeParent();
              return claim(...args);
            },
          );
        }
        expect(await startRoutedTask(db, created.taskDbId)).toBe(
          boundary === "admission" ? "waiting" : "skipped",
        );
        expect(await readTaskStatus(db, created.taskDbId)).toBe("created");
        const firstStarts = await db
          .select({ id: events.id })
          .from(events)
          .where(
            and(eq(events.taskId, created.taskDbId), like(events.dedupeKey, "task-first-start:%")),
          );
        expect(firstStarts).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("replays a legacy receipt by its own approval default and a current one by the true default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const input = childInput(f);
      const created = await mcpCreateCollabChild(db, f.session, input, {
        commandId: "collab:receipt:v2",
      });
      await expect(
        mcpCreateCollabChild(
          db,
          f.session,
          { ...input, require_plan_approval: true },
          { commandId: "collab:receipt:v2" },
        ),
      ).resolves.toEqual(created);
      await expect(
        mcpCreateCollabChild(
          db,
          f.session,
          { ...input, require_plan_approval: false },
          { commandId: "collab:receipt:v2" },
        ),
      ).rejects.toThrow("command id conflicts with the committed request");

      // A receipt written before versioning hashed an omitted approval as false.
      const legacyHash = createHash("sha256")
        .update(
          JSON.stringify({
            title: input.title,
            assignment: input.assignment,
            workflow: input.workflow,
            project: input.project,
            product: null,
            branch: null,
            requirePlanApproval: false,
            fromResult: null,
          }),
        )
        .digest("hex");
      const legacy = await mcpCreateCollabChild(db, f.session, input, {
        commandId: "collab:receipt:legacy",
      });
      await db
        .update(tasks)
        .set({ creationRequestHash: legacyHash })
        .where(eq(tasks.id, legacy.taskDbId));
      await db
        .update(taskChildAdmissions)
        .set({
          admissionSource: sql`jsonb_set(${taskChildAdmissions.admissionSource}, '{requestHash}', to_jsonb(${legacyHash}::text))`,
        })
        .where(eq(taskChildAdmissions.childTaskIdentity, legacy.taskDbId));
      const command = { commandId: "collab:receipt:legacy" };
      await expect(mcpCreateCollabChild(db, f.session, input, command)).resolves.toEqual(legacy);
      await expect(
        mcpCreateCollabChild(db, f.session, { ...input, require_plan_approval: false }, command),
      ).resolves.toEqual(legacy);
      await expect(
        mcpCreateCollabChild(db, f.session, { ...input, require_plan_approval: true }, command),
      ).rejects.toThrow("command id conflicts with the committed request");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("names the parent's children slice in the creation frame", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const observed = observeCreation(f.source);
      await mcpCreateCollabChild(db, f.session, childInput(f), {
        commandId: "collab:create:children-frame",
      });
      const parentFrame = observed.signals.find(
        (signal) => signal.type === "TaskEntityChanged" && signal.taskId === f.source.taskId,
      );
      if (parentFrame?.type !== "TaskEntityChanged") throw new Error("parent frame missing");
      expect(parentFrame.lazySlices).toEqual(expect.arrayContaining(["children", "artifacts"]));
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("creates a linked Code child with the parent's principal, target routing and base branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const other = await scaffoldTask(db, { withWorker: false });
      const created = await mcpCreateCollabChild(
        db,
        { ...f.session, userId: other.userId },
        { ...childInput(f), branch: "release" },
        { commandId: "collab:create:code" },
      );
      const [child] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      expect(child).toMatchObject({
        projectId: f.target.projectId,
        parentTaskId: f.source.taskId,
        relatedTaskId: f.source.taskId,
        goalTaskId: null,
        userManaged: true,
        createdBy: f.source.userId,
        baseBranch: "release",
        runtimeId: f.runtimeId,
        creationCommandId: "collab:create:code",
        creationCommandScope: "task",
        creationCommandScopeId: f.source.taskId,
      });
      expect(created.task_id).toBe(formatTaskRef(f.target.projectSlug, child?.number ?? 0));
      const [admission] = await db
        .select()
        .from(taskChildAdmissions)
        .where(eq(taskChildAdmissions.childTaskIdentity, created.taskDbId));
      expect(admission).toMatchObject({
        parentTaskIdentity: f.source.taskId,
        principalUserId: f.source.userId,
        targetProjectIdentity: f.target.projectId,
      });
      if (!admission) throw new Error("child admission missing");
      const [pointer] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, f.source.taskId));
      expect(pointer?.refData).toMatchObject({
        child_admission_id: admission.id,
        target_task_id: created.taskDbId,
        target_project_id: f.target.projectId,
      });
      const replay = await mcpCreateCollabChild(
        db,
        f.session,
        { ...childInput(f), branch: "release" },
        { commandId: "collab:create:code" },
      );
      expect(replay).toEqual(created);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("replays an admitted child without its grant, but refuses new creation and tombstone replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const input = childInput(f);
      const command = { commandId: "collab:replay" };
      const created = await mcpCreateCollabChild(db, f.session, input, command);
      const beforeUnlink = await db.select({ id: tasks.id }).from(tasks).orderBy(tasks.id);
      await db
        .delete(projectLinks)
        .where(
          and(
            eq(projectLinks.sourceProjectId, f.source.projectId),
            eq(projectLinks.targetProjectId, f.target.projectId),
          ),
        );

      await expect(mcpCreateCollabChild(db, f.session, input, command)).resolves.toEqual(created);
      const changed = { ...input, assignment: "A different request under the same command" };
      await expect(mcpCreateCollabChild(db, f.session, changed, command)).rejects.toThrow(
        "command id conflicts with the committed request",
      );
      await expect(
        mcpCreateCollabChild(db, f.session, input, { commandId: "collab:fresh" }),
      ).rejects.toThrow("linked child: target project is not authorized");
      expect(await db.select({ id: tasks.id }).from(tasks).orderBy(tasks.id)).toEqual(beforeUnlink);

      await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
        target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
        actorUserId: f.source.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      const [admission] = await db
        .select()
        .from(taskChildAdmissions)
        .where(eq(taskChildAdmissions.childTaskIdentity, created.taskDbId));
      expect(admission).toMatchObject({ childTaskId: null, targetProjectId: null });
      const afterDeletion = await db.select({ id: tasks.id }).from(tasks).orderBy(tasks.id);
      await expect(mcpCreateCollabChild(db, f.session, input, command)).rejects.toThrow(
        "committed child unavailable",
      );
      await expect(mcpCreateCollabChild(db, f.session, changed, command)).rejects.toThrow(
        "command id conflicts with the committed request",
      );
      expect(await db.select({ id: tasks.id }).from(tasks).orderBy(tasks.id)).toEqual(
        afterDeletion,
      );
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("journals a linked child's own project on the task entity the row opens", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      type Handler = (
        input: Record<string, JsonValue>,
        extra: { requestId: string },
      ) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;
      const handlers = new Map<string, Handler>();
      const server = {
        registerTool(name: string, _config: object, handler: Handler) {
          handlers.set(name, handler);
          return {};
        },
      } as unknown as McpServer;
      await registerMcpTools(server, db, f.session);
      const call = async (name: string, input: Record<string, JsonValue>, requestId: string) => {
        const handler = handlers.get(name);
        if (!handler) throw new Error(`${name} was not registered`);
        const result = await handler(input, { requestId });
        expect(result.isError).toBeUndefined();
      };
      await call("create_child", childInput(f), "linked-create");
      const [child] = await db
        .select({ id: tasks.id, number: tasks.number })
        .from(tasks)
        .where(eq(tasks.projectId, f.target.projectId))
        .orderBy(desc(tasks.createdAt))
        .limit(1);
      if (!child) throw new Error("linked child missing");
      const childRef = formatTaskRef(f.target.projectSlug, child.number);
      await call("update_child", { task_id: childRef, title: "Renamed feature" }, "linked-update");

      const rows = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "McpToolCall")))
        .orderBy(events.id);
      const payloads = rows.map((row) => row.payload as Record<string, JsonValue>);
      const [admission] = await db
        .select({ id: taskChildAdmissions.id })
        .from(taskChildAdmissions)
        .where(eq(taskChildAdmissions.childTaskId, child.id));
      if (!admission) throw new Error("linked child admission missing");
      // The result's typed entityRef binds the admission at write time.
      const created = payloads.find((payload) => payload.tool === "create_child");
      expect(created).toMatchObject({
        entityRef: { kind: "task", taskDbId: child.id, projectId: f.target.projectId },
      });
      expect(created?.taskRefBindings).toContainEqual(
        expect.objectContaining({ taskDbId: child.id, childAdmissionIds: [admission.id] }),
      );
      expect(payloads.find((payload) => payload.tool === "update_child")).toMatchObject({
        entityRef: { kind: "task", taskDbId: child.id, projectId: f.target.projectId },
        targetProjectId: f.target.projectId,
      });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps Other children parent-reviewed through both setup writers and plan-policy edits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const created = await mcpCreateCollabChild(
        db,
        f.session,
        { ...childInput(f), product: "other" },
        { commandId: "collab:other" },
      );
      const read = async () => {
        const [row] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
        if (!row) throw new Error("child missing");
        return row;
      };
      expect(await read()).toMatchObject({
        userManaged: false,
        deliveryCode: "not_required",
        resultRequirement: "required",
        executionPolicy: { resultRequirement: "required", autonomous: false },
      });
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        product: "code",
        expected_card_change_seq: await cardSeq(db, created.taskDbId),
        branch: "release",
      });
      expect(await read()).toMatchObject({
        userManaged: true,
        deliveryCode: "required",
        baseBranch: "release",
      });
      await commitSetupTaskEdit(db, {
        projectId: f.target.projectId,
        taskId: created.taskDbId,
        expectedCardChangeSeq: await cardSeq(db, created.taskDbId),
        deliverable: "answer",
      });
      expect(await read()).toMatchObject({
        userManaged: false,
        resultRequirement: "required",
        baseBranch: null,
      });
      expect(taskPolicyForIdentity(await read(), { planApproval: true })).toMatchObject({
        userManaged: false,
        resultRequirement: "required",
        executionPolicy: { resultRequirement: "required" },
      });
      await expect(
        mcpUpdateCollabChild(db, f.session, { task_id: created.task_id, branch: "main" }),
      ).rejects.toThrow(/Other/);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("validates repo-less Code, Other branch, goal workflow and the admission principal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const input = childInput(f);
      await expect(
        mcpCreateCollabChild(
          db,
          f.session,
          { ...input, product: "other", branch: "main" },
          { commandId: "invalid:branch" },
        ),
      ).rejects.toThrow(/Other/);
      await db
        .update(workflows)
        .set({ isGoalWorkflow: true })
        .where(eq(workflows.id, f.target.workflowId));
      await expect(
        mcpCreateCollabChild(
          db,
          f.session,
          { ...input, product: "other" },
          { commandId: "invalid:goal" },
        ),
      ).rejects.toThrow(/Other/);
      const goal = await mcpCreateCollabChild(
        db,
        f.session,
        { ...input, product: "code" },
        {
          commandId: "nested:goal",
        },
      );
      expect((await db.select().from(tasks).where(eq(tasks.id, goal.taskDbId)))[0]).toMatchObject({
        kind: "goal",
        userManaged: true,
        goalTaskId: null,
        parentTaskId: f.source.taskId,
      });
      await expect(
        mcpUpdateCollabChild(db, f.session, { task_id: goal.task_id, product: "other" }),
      ).rejects.toThrow();
      await db
        .update(workflows)
        .set({ isGoalWorkflow: false })
        .where(eq(workflows.id, f.target.workflowId));
      await db.transaction(async (tx) => {
        const remote = await defaultProjectRemote(tx, f.target);
        if (!remote) throw new Error("Missing Git fixture repository");
        await retireProjectRemote(tx, remote, "retiring");
        await retireProjectRemote(tx, remote, "retired");
      });
      await db
        .update(workflows)
        .set({ isGoalWorkflow: true })
        .where(eq(workflows.id, f.target.workflowId));
      // A goal child is Code, so a repo-less target offers no goal workflow.
      expect(await listLinkedDevTargets(db, f.session)).toMatchObject([
        { projectId: f.source.projectId, current: true, hasRepo: true },
        {
          projectId: f.target.projectId,
          current: false,
          hasRepo: false,
          workflows: [],
        },
      ]);
      await db
        .update(workflows)
        .set({ isGoalWorkflow: false })
        .where(eq(workflows.id, f.target.workflowId));
      await expect(
        mcpCreateCollabChild(
          db,
          f.session,
          { ...input, product: "code" },
          { commandId: "invalid:repo" },
        ),
      ).rejects.toThrow(/repository/);
      const other = await mcpCreateCollabChild(db, f.session, input, {
        commandId: "repoless:other",
      });
      const [row] = await db.select().from(tasks).where(eq(tasks.id, other.taskDbId));
      expect(row?.deliveryCode).toBe("not_required");
      await db.delete(members).where(eq(members.userId, f.source.userId));
      await expect(
        mcpCreateCollabChild(db, f.session, input, { commandId: "invalid:member" }),
      ).rejects.toThrow(/admitting principal is not a member/);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([true])("creates the exact-SHA capped Code replacement", async (supported) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session: goalie } = await makeGoal(db);
      const source = await prepareCappedReplacementSource(db, s);
      await updateTaskPolicy(db, s.taskId, { kind: "collab", deliveryCode: "not_required" });
      await db
        .update(tasks)
        .set({ goalTaskId: null, userManaged: true, baseBranch: "main" })
        .where(eq(tasks.id, source.childId));
      await db
        .update(resultItems)
        .set({ registeredType: "repository_snapshot" })
        .where(eq(resultItems.attemptId, source.result.attempt_id));
      const session = {
        ...goalie,
        isGoalie: false,
        taskKind: "collab" as const,
        childParent: "collab" as const,
      };
      const deferredStart = vi
        .spyOn(routedTaskStart, "startRoutedTask")
        .mockResolvedValue("waiting");
      const original = runtimeConnection.runtimeHasCapability;
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockImplementation(
        (runtimeId, capability) =>
          capability === "mcp-stdio-v1" ? supported : original(runtimeId, capability),
      );
      const third = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
        taskNumber: 81,
      });
      const carriedSpec = await createDocumentAsHuman(
        db,
        { projectId: third.projectId, userId: third.userId },
        {
          placement: "library",
          title: "Carried spec",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Carried",
          rationale: "Cited by a carried answer.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: third.projectId, userId: third.userId },
        { documentId: carriedSpec.id, taskId: s.taskId, role: "reference", agentAccess: "read" },
      );
      const carriedFindingId = await addOpenReplacementFinding(db, {
        taskId: source.childId,
        attemptId: source.result.attempt_id,
        position: 0,
        decision: "answer",
      });
      await db
        .update(validationFindings)
        .set({
          authorizedChange: `Follow ${carriedSpec.resultRef.replace(/-\d+$/, "")}.`,
        })
        .where(eq(validationFindings.id, carriedFindingId));
      const input = {
        title: "Replacement",
        assignment: "Continue the accepted finding lineage",
        workflow: "W",
        from_result: source.result.attempt_ref,
      };
      if (!supported)
        await expect(
          mcpCreateCollabChild(db, session, input, { commandId: "collab:replacement" }),
        ).rejects.toThrow(/no eligible target runtime/);
      else {
        // An owner answer that lands between preparation and the locked packet read.
        const lateSpec = await createDocumentAsHuman(
          db,
          { projectId: third.projectId, userId: third.userId },
          {
            placement: "library",
            title: "Late spec",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "# Late",
            rationale: "Cited by an answer that lands mid-creation.",
          },
        );
        const lateCitation = `Follow ${lateSpec.resultRef.replace(/-\d+$/, "")}.`;
        const buildPacket = findingPacket.buildGoalChildFindingPacket;
        vi.spyOn(findingPacket, "buildGoalChildFindingPacket").mockImplementationOnce(
          (tx, packetInput) =>
            buildPacket(tx, {
              ...packetInput,
              findings: packetInput.findings.map((finding) => ({
                ...finding,
                authorizedChange: lateCitation,
              })),
            }),
        );
        await expect(
          mcpCreateCollabChild(db, session, input, { commandId: "collab:replacement:late" }),
        ).rejects.toThrow("cited refs changed; retry");
        const created = await mcpCreateCollabChild(db, session, input, {
          commandId: "collab:replacement",
        });
        const [row] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
        expect(row).toMatchObject({
          startPointRequestSha: REPLACEMENT_SNAPSHOT_HEAD,
          userManaged: true,
          baseBranch: "main",
          goalTaskId: null,
          replacementSourceAttemptId: source.result.attempt_id,
          autoStartRequestedAt: null,
        });
        expect(
          (
            await db
              .select()
              .from(taskAttachments)
              .where(eq(taskAttachments.taskId, created.taskDbId))
          ).map((attachment) => attachment.documentId),
        ).toEqual([carriedSpec.id]);
        if (!row?.runtimeId) throw new Error("replacement runtime pin missing");
        deferredStart.mockRestore();
        const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
          acceptRuntimeCommand,
        );
        // A user-managed Code child waits for a member's Start.
        expect(await startRoutedTask(db, created.taskDbId)).toBe("skipped");
        const config = (await readScheduledDispatchConfigurations(db, [row.id])).get(row.id);
        if (!config) throw new Error("replacement start configuration missing");
        await spawnCoordinatorAndDeliverTask(db, {
          task: row,
          project: config.project,
          coordinatorRoleId: config.coordinatorRole.id,
          rt: { id: row.runtimeId },
          spawnConfig: await resolveCoordinatorStartConfig(
            db,
            row,
            config.workflow,
            config.coordinatorRole,
          ),
          autoResumeOnQuota: false,
          action: { commandId: `member-start:${row.id}` },
          ingress: "scheduler",
          pinTaskRuntime: true,
        });
        const [effect] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, created.taskDbId),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          );
        if (!effect) throw new Error("replacement spawn effect missing");
        await flushBackgroundWork();
        await dispatchRuntimeSpawnEffectById(db, effect.id);
        await flushBackgroundWork();
        const spawn = send.mock.calls
          .map((call) => call[1])
          .find((command) => command.type === "SpawnAgent");
        expect(spawn).toMatchObject({
          type: "SpawnAgent",
          gitConfig: { worktree: { type: "Branch", startPointSha: REPLACEMENT_SNAPSHOT_HEAD } },
        });
        if (spawn?.type === "SpawnAgent" && spawn.gitConfig?.worktree.type === "Branch") {
          expect(spawn.gitConfig.worktree.localStartPoint).not.toBe(true);
          expect(spawn.gitConfig.worktree.expectedParentSha).toBeUndefined();
        }
      }
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collab child document references", () => {
  function bareDocumentRef(document: { resultRef: string }): string {
    return document.resultRef.replace(/-\d+$/, "");
  }
  async function collabFixture(db: TestDb) {
    const f = await scaffoldDevTaskHandoff(db);
    const session = buildMcpSession(f.source, "coordinator", {
      taskKind: "collab",
      childParent: "collab",
      scopeTaskId: f.source.taskId,
    });
    vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
    const human = { projectId: f.source.projectId, userId: f.source.userId };
    const library = await createDocumentAsHuman(db, human, {
      placement: "library",
      title: "Collab spec",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Spec",
      rationale: "Cited by the collab.",
    });
    const own = await createDocumentAsHuman(db, human, {
      placement: "task",
      taskId: f.source.taskId,
      title: "Collab notes",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Notes",
      rationale: "The collab's own document.",
    });
    return { ...f, session, library, own };
  }
  async function citationWireframe(db: TestDb, host: ScaffoldResult, commandId: string) {
    const wireframe = await createWireframe({
      db,
      actor: { kind: "human", projectId: host.projectId, userId: host.userId },
      document: wireframeCopy(createNeutralElements()),
      command: { id: commandId, requestHash: "a".repeat(64) },
      rationale: "Cited by the collab.",
      sourceTaskId: host.taskId,
    });
    await db.transaction((tx) =>
      associateWireframeWithTask(tx, {
        projectId: host.projectId,
        taskId: host.taskId,
        ref: wireframe.ref,
      }),
    );
    return wireframe;
  }

  async function childWireframeCitations(db: TestDb, taskId: string) {
    return db
      .select()
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.taskId, taskId),
          eq(taskAttachments.kind, "wireframeRevision"),
          activeTaskAttachmentSql(taskAttachments),
        ),
      );
  }
  async function childAttachments(db: TestDb, taskId: string) {
    return db
      .select()
      .from(taskAttachments)
      .where(
        and(eq(taskAttachments.taskId, taskId), activeDocumentTaskAttachmentSql(taskAttachments)),
      )
      .orderBy(taskAttachments.documentId);
  }

  it("attaches cited collab documents to a linked child with the collab's access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const native = await createDocumentAsHuman(
        db,
        { projectId: f.target.projectId, userId: f.target.userId },
        {
          placement: "library",
          title: "Target doc",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Native",
          rationale: "Native to the child project.",
        },
      );
      const fenced = await createDocumentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        {
          placement: "library",
          title: "Fenced",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Fenced",
          rationale: "Only inside a code block.",
        },
      );
      const created = await mcpCreateCollabChild(
        db,
        f.session,
        {
          title: "Implement feature",
          assignment: [
            `Read ${bareDocumentRef(f.library)} and [notes](${bareDocumentRef(f.own)}).`,
            `Also \`${bareDocumentRef(native)}\`.`,
            "",
            "```",
            bareDocumentRef(fenced),
            "```",
          ].join("\n"),
          workflow: "W",
          project: f.target.projectSlug,
          product: "other",
        },
        { commandId: "collab:docs:create" },
      );
      const attached = await childAttachments(db, created.taskDbId);
      expect(
        attached.map((row) => [row.documentId, row.agentAccess, row.role, row.grantedByUserId]),
      ).toEqual(
        [
          [f.library.id, "read", "reference", f.source.userId],
          [f.own.id, "edit", "reference", f.source.userId],
        ].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
      );
      const granted = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, created.taskDbId),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        );
      expect(granted).toHaveLength(2);
      for (const event of granted) {
        expect(event.agentId).toBe(f.session.agentId);
        expect(event.payload).toMatchObject({
          operation: "grant",
          actor: { kind: "agent", id: f.session.agentId },
          source: "parent_agent_reference",
        });
      }
      const [childRow] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      if (!childRow) throw new Error("child missing");
      const childSession = buildMcpSession(
        { ...f.target, taskId: childRow.id, taskNumber: childRow.number },
        "coordinator",
      );
      const read = await resolveAuthorizedDocumentReadTarget(
        db,
        childSession,
        bareDocumentRef(f.library),
      );
      expect(read.document.id).toBe(f.library.id);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("grants a Library-promoted collab document as read when update_child cites it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const created = await mcpCreateCollabChild(
        db,
        f.session,
        {
          title: "Implement feature",
          assignment: "Build it",
          workflow: "W",
          project: f.target.projectSlug,
          product: "other",
        },
        { commandId: "collab:docs:update" },
      );
      await promoteDocumentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        { documentId: f.own.id, version: 1, rationale: "Shared beyond the collab." },
      );
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        content: `Build it per ${bareDocumentRef(f.own)}`,
      });
      expect(
        (await childAttachments(db, created.taskDbId)).map((row) => [
          row.documentId,
          row.agentAccess,
        ]),
      ).toEqual([[f.own.id, "read"]]);
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        brief: `Also use ${bareDocumentRef(f.library)}`,
      });
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        { documentId: f.own.id, taskId: created.taskDbId, role: "reference", agentAccess: "read" },
      );
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        brief: "No setup references",
        content: "Build it",
      });
      expect(await childAttachments(db, created.taskDbId)).toMatchObject([
        { documentId: f.own.id, setup: false, independent: true },
      ]);
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("grants from the child's stored setup text", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const fenced = await createDocumentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        {
          placement: "library",
          title: "Escaped fence",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Fenced",
          rationale: "Fenced once the assignment is normalized.",
        },
      );
      const created = await mcpCreateCollabChild(
        db,
        f.session,
        {
          title: "Implement feature",
          assignment: [
            `Spec:<br>${bareDocumentRef(f.library)}`,
            "",
            "\\`\\`\\`",
            bareDocumentRef(fenced),
            "\\`\\`\\`",
          ].join("\n"),
          workflow: "W",
          project: f.target.projectSlug,
          product: "other",
        },
        { commandId: "collab:docs:normalized" },
      );
      expect((await childAttachments(db, created.taskDbId)).map((row) => row.documentId)).toEqual([
        f.library.id,
      ]);
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        content: `Notes:<br>${bareDocumentRef(f.own)}`,
      });
      expect(
        (await childAttachments(db, created.taskDbId)).map((row) => row.documentId).sort(),
      ).toEqual([f.library.id, f.own.id].sort());
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to accept different creation text than the registered prefix prepared", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const input = {
        title: "Implement feature",
        assignment: "No citations yet.",
        workflow: "W",
        project: f.target.projectSlug,
        product: "other" as const,
      };
      const commandId = "collab:docs:late-fence";
      await db.transaction(async (fence) => {
        await prelockCollabChildCreation(fence, f.session, input, commandId);
        await expect(
          mcpCreateCollabChild(
            fence as never as TestDb,
            f.session,
            { ...input, assignment: `Read ${bareDocumentRef(f.library)}` },
            { commandId },
          ),
        ).rejects.toThrow("cited refs changed; retry");
      });
      expect(await db.select().from(taskAttachments)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("shares a task without a reverse link and does not infer a grant from an unsubmitted setup field", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const source = formatTaskRef(f.source.projectSlug, f.source.taskNumber);
      const localNumber = f.target.taskNumber + 100;
      const local = formatTaskRef(f.target.projectSlug, localNumber);
      const created = await mcpCreateCollabChild(
        db,
        f.session,
        {
          title: "Implement feature",
          assignment: `Read ${source} and ${local} and unc://${f.target.projectSlug}/wireframe/1000.`,
          workflow: "W",
          project: f.target.projectSlug,
          product: "other",
        },
        { commandId: "collab:cite:setup" },
      );
      const [row] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      if (!row) throw new Error("Missing child");
      const childSession = buildMcpSession(
        { ...f.target, taskId: row.id, taskNumber: row.number },
        "coordinator",
      );
      expect(await assertRefReadableInTransaction(db, childSession, source)).toMatchObject({
        branch: "attachment",
      });

      // The local ref now resolves. Replacing just content may retain an old
      // brief claim but cannot admit new refs from the untouched brief.
      await db.update(tasks).set({ number: localNumber }).where(eq(tasks.id, f.target.taskId));
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        content: "New content",
      });
      async function grants() {
        return db
          .select({
            source: taskAttachments.retentionSourceTaskId,
            setup: taskAttachments.setup,
          })
          .from(taskAttachments)
          .where(eq(taskAttachments.taskId, created.taskDbId));
      }
      expect(await grants()).toEqual([{ source: f.source.taskId, setup: true }]);
      await mcpUpdateCollabChild(db, f.session, {
        task_id: created.task_id,
        brief: `Read ${local}`,
      });
      expect(await grants()).toEqual([{ source: f.target.taskId, setup: true }]);
      await expect(assertRefReadableInTransaction(db, childSession, source)).rejects.toThrow();
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a cited document the collab cannot read and creates nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const third = await scaffoldTask(db, {
        accountId: f.source.accountId,
        userId: f.source.userId,
        withWorker: false,
        taskNumber: 77,
      });
      const foreign = await createDocumentAsHuman(
        db,
        { projectId: third.projectId, userId: third.userId },
        {
          placement: "library",
          title: "Foreign",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Foreign",
          rationale: "Not attached to the collab.",
        },
      );
      const before = await db.select({ id: tasks.id }).from(tasks);
      await expect(
        mcpCreateCollabChild(
          db,
          f.session,
          {
            title: "Implement feature",
            assignment: `Read ${bareDocumentRef(foreign)}`,
            workflow: "W",
            project: f.target.projectSlug,
            product: "other",
          },
          { commandId: "collab:docs:refused" },
        ),
      ).rejects.toThrow(/is not readable by this task/);
      expect(await db.select({ id: tasks.id }).from(tasks)).toEqual(before);
      expect(await db.select().from(taskAttachments)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("grants on a registered create_child, and its receipt replay leaves a revoked grant revoked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await collabFixture(db);
      const token = await coordinatorToken(f.source.projectId, f.source.taskNumber);
      const args = {
        title: "Implement feature",
        assignment: `Read ${bareDocumentRef(f.library)}`,
        workflow: "W",
        project: f.target.projectSlug,
        product: "other",
      };
      const created = await callTool(token, "create_child", args, "create-docs");
      expect(created.result?.isError, JSON.stringify(created)).not.toBe(true);
      const [attachment] = await db.select().from(taskAttachments);
      expect(attachment?.documentId).toBe(f.library.id);
      if (!attachment) throw new Error("attachment missing");
      await revokeDocumentAttachmentAsHuman(
        db,
        { projectId: f.source.projectId, userId: f.source.userId },
        { taskId: attachment.taskId, documentId: f.library.id },
      );
      const replayed = await callTool(token, "create_child", args, "create-docs");
      expect(replayed.result?.isError, JSON.stringify(replayed)).not.toBe(true);
      const rows = await db.select().from(taskAttachments);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revokedAt).not.toBeNull();
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a registered ask_child receipt after the cited project entered deletion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const third = await scaffoldTask(db, {
        accountId: f.parent.accountId,
        userId: f.parent.userId,
        withWorker: false,
        taskNumber: 78,
      });
      const shared = await createDocumentAsHuman(
        db,
        { projectId: third.projectId, userId: third.userId },
        {
          placement: "library",
          title: "Shared",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Shared",
          rationale: "Attached to the collab.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: third.projectId, userId: third.userId },
        { documentId: shared.id, taskId: f.parent.taskId, role: "reference", agentAccess: "edit" },
      );
      const wire = await createWireframe({
        db,
        actor: { kind: "human", projectId: f.parent.projectId, userId: f.parent.userId },
        document: wireframeCopy(createNeutralElements()),
        command: { id: "collab:ask:wireframe", requestHash: "a".repeat(64) },
        rationale: "Cited by the collab.",
        sourceTaskId: f.parent.taskId,
      });
      await db.transaction((tx) =>
        associateWireframeWithTask(tx, {
          projectId: f.parent.projectId,
          taskId: f.parent.taskId,
          ref: wire.ref,
        }),
      );
      const token = await coordinatorToken(f.parent.projectId, f.parent.taskNumber);
      const args = {
        ref: formatTaskRef(f.child.projectSlug, f.child.taskNumber),
        content: `Does ${bareDocumentRef(shared)} match ${wire.ref} or unc://${f.child.projectSlug}/wireframe/1000?`,
      };
      const asked = await callTool(token, "ask_child", args, "ask-docs");
      expect(asked.result?.isError, JSON.stringify(asked)).not.toBe(true);
      const granted = await childAttachments(db, f.child.taskId);
      expect(granted.map((row) => [row.documentId, row.agentAccess])).toEqual([
        [shared.id, "edit"],
      ]);
      await expect(
        assertRefReadableInTransaction(db, buildMcpSession(f.child, "coordinator"), wire.ref),
      ).resolves.toMatchObject({ branch: "attachment" });
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, third.projectId));
      const replayed = await callTool(token, "ask_child", args, "ask-docs");
      expect(replayed.result?.isError, JSON.stringify(replayed)).not.toBe(true);
      expect(replayed.result?.content[0]?.text).toBe(asked.result?.content[0]?.text);
      const fresh = await callTool(token, "ask_child", args, "ask-docs-fresh");
      expect(fresh.result?.isError).toBe(true);
      expect(fresh.result?.content[0]?.text).toMatch(/is not readable by this task/);
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back a registered ask_child(return_to_planning) refused at question delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db, false, true);
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: f.child.taskId,
        planId,
        content: "Original plan",
        approvalStatus: "approved",
      });
      await releaseApprovedPlan(db, { taskId: f.child.taskId });
      // Everything a committed replan would retire: open todos, the submitted
      // attempt and its live validation round.
      const childSession = buildMcpSession(f.child, "coordinator", {
        contentParentTaskId: f.parent.taskId,
      });
      await mcpAskUser(db, childSession, {
        user: "testuser",
        questions: [{ content: "Which API version?" }],
      });
      await mcpCreateTodo(db, childSession, { content: "Old plan step" });
      const submitted = await seedSubmittedGoalChildResultFixture(db, f.child.taskId);
      const round = await seedValidationRound(db, f.child, {
        target: {
          targetKind: "result",
          resultId: submitted.result_id,
          attemptId: submitted.attempt_id,
        },
        passes: [
          {
            kind: "result",
            status: "running",
            requestedRoleId: f.child.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "user",
            requesterUserId: f.child.userId,
          },
        ],
      });
      // A coordinator still shutting down refuses the question after the replan applied.
      await db
        .update(agents)
        .set({ shutdownRequestedAt: new Date(), pid: 4242, state: "working" })
        .where(eq(agents.id, f.child.coordinator.id));
      await flushBackgroundWork();
      const taskIds = [f.parent.taskId, f.child.taskId];
      const snapshot = async () => ({
        state: await resolveTaskState(db, f.child.taskId),
        plans: await db.select().from(plans).where(eq(plans.taskId, f.child.taskId)),
        attempts: await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.taskId, f.child.taskId)),
        rounds: await db
          .select()
          .from(validationRounds)
          .where(eq(validationRounds.taskId, f.child.taskId)),
        todos: await db
          .select()
          .from(todos)
          .where(inArray(todos.taskId, taskIds))
          .orderBy(todos.id),
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.taskId, taskIds))
          .orderBy(pendingAgentInputs.id),
        events: (
          await db.select().from(events).where(inArray(events.taskId, taskIds)).orderBy(events.id)
        ).map((row) => row.id),
        effects: (
          await db
            .select()
            .from(taskEffects)
            .where(inArray(taskEffects.taskId, taskIds))
            .orderBy(taskEffects.id)
        ).map((row) => row.id),
      });
      const before = await snapshot();
      expect(before.state).toMatchObject({ phase: "assess", currentPlanId: planId });
      expect(before.attempts.map((row) => row.state)).toEqual(["submitted"]);
      expect(before.rounds).toEqual([
        expect.objectContaining({ id: round.roundId, status: "running" }),
      ]);
      expect(
        before.todos
          .filter((row) => row.taskId === f.child.taskId && !row.completed)
          .map((row) => row.kind)
          .sort(),
      ).toEqual(["question", "todo"]);
      expect(before.inputs.map((row) => row.notificationId)).toContain(`plan-approval:${planId}`);
      const token = await coordinatorToken(f.parent.projectId, f.parent.taskNumber);
      const refused = await callTool(
        token,
        "ask_child",
        {
          ref: formatTaskRef(f.child.projectSlug, f.child.taskNumber),
          content: "Rework the plan around the new API.",
          return_to_planning: true,
        },
        "ask-replan-refused",
      );
      expect(refused.result?.isError, JSON.stringify(refused)).toBe(true);
      expect(refused.result?.content[0]?.text).toMatch(/is shutting down/);
      await flushBackgroundWork();
      // No replan, question pair, input, notice, outbox intent or invocation receipt survives.
      expect(await snapshot()).toEqual(before);
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a grant once the collab's own project entered deletion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const own = await createDocumentAsHuman(
        db,
        { projectId: f.parent.projectId, userId: f.parent.userId },
        {
          placement: "library",
          title: "Collab spec",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Spec",
          rationale: "Cited by the collab.",
        },
      );
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, f.parent.projectId));
      await expect(
        mcpAskChild(db, f.session, {
          ref: formatTaskRef(f.child.projectSlug, f.child.taskNumber),
          content: `See ${bareDocumentRef(own)}`,
        }),
      ).rejects.toThrow();
      expect(await childAttachments(db, f.child.taskId)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves goalie children on inherited goal attachments", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, session } = await makeGoal(db);
      const other = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
        taskNumber: 79,
      });
      const linked = await createDocumentAsHuman(
        db,
        { projectId: other.projectId, userId: other.userId },
        {
          placement: "library",
          title: "Linked",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Linked",
          rationale: "Attached to the goal.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: other.projectId, userId: other.userId },
        { documentId: linked.id, taskId: s.taskId, role: "reference", agentAccess: "read" },
      );
      vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
      vi.spyOn(runtimeConnection, "runtimeHasCapability").mockReturnValue(true);
      const created = await mcpCreateGoalChild(db, session, {
        title: "Goal child",
        assignment: `Read ${bareDocumentRef(linked)}`,
        workflow: "W",
        user_managed: false,
      });
      expect(await childAttachments(db, created.taskDbId)).toEqual([]);
      const [childRow] = await db.select().from(tasks).where(eq(tasks.id, created.taskDbId));
      if (!childRow) throw new Error("child missing");
      const read = await resolveAuthorizedDocumentReadTarget(
        db,
        buildMcpSession({ ...s, taskId: childRow.id, taskNumber: childRow.number }, "coordinator"),
        bareDocumentRef(linked),
      );
      expect(read.document.id).toBe(linked.id);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("grants a decision's chosen option to the child the finding is carried to", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await scaffoldCollabChildAdmission(db);
      const replacement = await scaffoldCollabChildAdmission(db, false, false, source.parent);
      const spec = await createDocumentAsHuman(
        db,
        { projectId: source.parent.projectId, userId: source.parent.userId },
        {
          placement: "library",
          title: "Decision spec",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Decision",
          rationale: "Cited by a decision option.",
        },
      );
      const valid = await citationWireframe(db, replacement.child, "finding-wireframe");
      const missing = `unc://${replacement.child.projectSlug}/wireframe/99999`;
      const submitted = await seedSubmittedResult(db, source.child.taskId, "Carried outcome");
      const serial = await allocateTaskOwnedProjectSerial(db, source.child.taskId, "validation");
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        projectId: source.child.projectId,
        taskId: source.child.taskId,
        number: serial.number,
        attemptId: submitted.attemptId,
        kind: "result",
        status: "completed",
        result: "Review completed",
        completedAt: new Date(),
      });
      const finding = await seedPendingDecisionFinding(db, source.child, {
        validationId,
        validatorAgentId: source.child.coordinator.id,
        options: [
          "Keep the current scope.",
          `Follow ${bareDocumentRef(spec)} and ${valid.ref}. Replace ${missing}.`,
        ],
      });
      await db
        .update(validationFindings)
        .set({ carriedToTaskId: replacement.child.taskId })
        .where(eq(validationFindings.id, finding.findingId));
      const ref = (await formatValidationFindingIds(db, [finding.findingId])).get(
        finding.findingId,
      );
      if (!ref) throw new Error("finding ref missing");
      const note = await createDocumentAsHuman(
        db,
        { projectId: source.parent.projectId, userId: source.parent.userId },
        {
          placement: "library",
          title: "Decision note",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Note",
          rationale: "Cited by an indented comment the decision trims.",
        },
      );
      await mcpCollabFindingDecision(
        db,
        source.session,
        { ref, decision: "answer", option: 2, comment: `    ${bareDocumentRef(note)}` },
        { commandId: "collab-finding-docs" },
      );
      expect(await childAttachments(db, source.child.taskId)).toEqual([]);
      expect(
        (await childAttachments(db, replacement.child.taskId))
          .filter((row) => row.kind === "document")
          .map((row) => row.documentId)
          .sort(),
      ).toEqual([spec.id, note.id].sort());
      expect(await childWireframeCitations(db, replacement.child.taskId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "wireframeRevision",
            wireframeRevisionId: valid.id,
            independent: true,
          }),
        ]),
      );
      const [notice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, replacement.child.taskId),
            eq(pendingAgentInputs.kind, "finding_notice"),
          ),
        );
      expect(notice?.payload).toContain(missing);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["result", "plan"])(
    "grants documents a %s change request cites and validates exact wireframes atomically",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldCollabChildAdmission(db, false, kind === "plan");
        const spec = await createDocumentAsHuman(
          db,
          { projectId: f.parent.projectId, userId: f.parent.userId },
          {
            placement: "library",
            title: "Review spec",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "# Review",
            rationale: "Cited by a change request.",
          },
        );
        let ref: string;
        if (kind === "plan") {
          const plan = await mcpSubmitPlan(
            db,
            buildMcpSession(f.child, "coordinator", { requirePlanApproval: true }),
            "Other child plan",
            { commandId: "docs-plan" },
          );
          ref = await formatPlanRevisionRefById(db, {
            projectId: f.child.projectId,
            projectSlug: f.child.projectSlug,
            taskId: f.child.taskId,
            planId: plan.planId,
          });
        } else {
          const result = await seedSubmittedResult(db, f.child.taskId, "Child review");
          ref = await resultAttemptRefFor(db, f.child.projectSlug, result.attemptId);
        }
        const wireframe = await citationWireframe(db, f.parent, `changes-wireframe:${kind}`);
        const local = await citationWireframe(db, f.child, `changes-local-wireframe:${kind}`);
        const missing = `unc://${f.child.projectSlug}/wireframe/99999`;
        const assignment = `Align with ${bareDocumentRef(spec)}, ${wireframe.ref}, and ${local.ref}. Replace ${missing}.`;
        const before = await childAttachments(db, f.child.taskId);
        const wireframesBefore = await childWireframeCitations(db, f.child.taskId);
        await expect(
          mcpRequestCollabChildChanges(
            db,
            f.session,
            {
              ref,
              assignment: `${assignment} Also use unc://${f.parent.projectSlug}/wireframe/99999.`,
            },
            { commandId: `refused-changes:${kind}` },
          ),
        ).rejects.toThrow("not readable");
        expect(await childAttachments(db, f.child.taskId)).toEqual(before);
        expect(await childWireframeCitations(db, f.child.taskId)).toEqual(wireframesBefore);

        const token = await coordinatorToken(f.parent.projectId, f.parent.taskNumber);
        const response = await callTool(
          token,
          "request_changes",
          { ref, assignment },
          `docs-changes:${kind}`,
        );
        expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
        const childSession = buildMcpSession(f.child, "coordinator");
        expect(await assertRefReadableInTransaction(db, childSession, wireframe.ref)).toMatchObject(
          {
            branch: "attachment",
          },
        );
        const pinned = await childWireframeCitations(db, f.child.taskId);
        for (const frame of [wireframe, local])
          expect(pinned.find((row) => row.wireframeRevisionId === frame.id)).toMatchObject({
            kind: "wireframeRevision",
            independent: true,
          });
        expect(
          (await childAttachments(db, f.child.taskId))
            .filter((row) => row.kind === "document")
            .map((row) => [row.documentId, row.agentAccess]),
        ).toEqual([[spec.id, "read"]]);
      } finally {
        await flushBackgroundWork();
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps a child's member-issued read attachment and grants on ask_child and follow-ups", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const human = { projectId: f.parent.projectId, userId: f.parent.userId };
      const own = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: f.parent.taskId,
        title: "Collab notes",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Notes",
        rationale: "Collab's own.",
      });
      const second = await createDocumentAsHuman(db, human, {
        placement: "library",
        title: "Second",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Second",
        rationale: "Cited by a follow-up.",
      });
      await grantDocumentAttachmentAsHuman(db, human, {
        documentId: own.id,
        taskId: f.child.taskId,
        role: "reference",
        agentAccess: "read",
      });
      const childRef = formatTaskRef(f.child.projectSlug, f.child.taskNumber);
      await mcpAskChild(db, f.session, {
        ref: childRef,
        content: `Is ${bareDocumentRef(own)} still right?`,
      });
      const afterAsk = await childAttachments(db, f.child.taskId);
      expect(afterAsk.map((row) => [row.documentId, row.agentAccess])).toEqual([[own.id, "read"]]);
      // A missing document of the child's own project asks for no grant.
      await mcpAskChild(db, f.session, {
        ref: childRef,
        content: `Please recreate unc://${f.child.projectSlug}/document/999 from scratch.`,
      });
      expect(await childAttachments(db, f.child.taskId)).toEqual(afterAsk);

      const token = await coordinatorToken(f.parent.projectId, f.parent.taskNumber);
      const response = await callTool(token, "request_changes", {
        ref: childRef,
        assignment: `Also follow ${bareDocumentRef(second)}.`,
      });
      expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
      const afterFollowUp = await childAttachments(db, f.child.taskId);
      expect(
        afterFollowUp.map((row) => [row.documentId, row.agentAccess, row.grantedByUserId]),
      ).toEqual(
        [
          [own.id, "read", f.parent.userId],
          [second.id, "read", f.parent.userId],
        ].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
      );
    } finally {
      await flushBackgroundWork();
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});
