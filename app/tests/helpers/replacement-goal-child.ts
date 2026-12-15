import type { AppDb } from "@/server/db/client";
import {
  agents,
  projects,
  roles,
  runtimes,
  taskStates,
  tasks,
  validations,
  workflows,
} from "@/server/db/schema";
import { mcpCreateGoalChild } from "@/server/engine/goal-tools";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { markRuntimeReady, registerStubRuntimeSocket } from "@/server/runtime/connection";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { and, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import type { ScaffoldResult } from "./fixtures";
import { buildMcpSession, scaffoldTask, scaffoldTaskView, updateTaskPolicy } from "./fixtures";
import {
  seedGoalChildResultAtAttemptFive,
  type SeedGoalChildResultAtAttemptFiveResult,
} from "./result-fixtures";
import { createTestRuntime } from "./runtime-fixtures";
import {
  seedValidationFinding,
  seedValidationRound,
  type SeededValidationFinding,
} from "./validation-v2-schema";

export const REPLACEMENT_SNAPSHOT_BRANCH = "unc/frozen-source/coordinator";
export const REPLACEMENT_SNAPSHOT_HEAD = "b".repeat(40);
export const REPLACEMENT_AUTHORIZED_CHANGE = "Keep the approved response shape.";

export interface ReplacementGoalChildFixture {
  scaffold: ScaffoldResult;
  runtimeId: string;
  authority: SessionAuthority;
  sourceTaskId: string;
  replacementTaskId: string;
  result: SeedGoalChildResultAtAttemptFiveResult;
  findings: SeededReplacementFindingSet;
  assignment: string;
}

/** Seed the admission topology shared by first-start, consumption, and retirement specs. */
export function seedReplacementGoalChildFixture(db: AppDb): Promise<ReplacementGoalChildFixture> {
  return deferredPostCommitWork.run([], () => seedReplacementGoalChildFixtureInner(db));
}
async function seedReplacementGoalChildFixtureInner(
  db: AppDb,
): Promise<ReplacementGoalChildFixture> {
  const scaffold = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "replacement-goal",
    taskStatus: "running",
    coordinatorState: "working",
  });
  await updateTaskPolicy(db, scaffold.taskId, { kind: "goal" });
  await db
    .update(taskStates)
    .set({ phase: "execute" })
    .where(eq(taskStates.taskId, scaffold.taskId));
  const { runtimeId, authority } = await connectReplacementRuntime(db, scaffold, scaffold.taskId);
  const session = buildMcpSession(scaffold, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: scaffold.taskId,
  });
  const source = await mcpCreateGoalChild(
    db,
    session,
    { user_managed: false, title: "Frozen source", assignment: "Original work", workflow: "W" },
    undefined,
    { commandId: `replacement-fixture-source:${ulid()}` },
  );
  // The fixture's store holds post-commit work, so it starts the child itself.
  await startRoutedTask(db, source.taskDbId);
  await advanceStartedChild(db, source.taskDbId, true);
  await db
    .update(agents)
    .set({
      state: "unknown",
      worktreePath: "/tmp/frozen-source",
      branchName: REPLACEMENT_SNAPSHOT_BRANCH,
    })
    .where(and(eq(agents.taskId, source.taskDbId), eq(agents.wireName, "coordinator")));
  const result = await seedGoalChildResultAtAttemptFive(db, source.taskDbId, {
    snapshotBranch: REPLACEMENT_SNAPSHOT_BRANCH,
    snapshotHeadSha: REPLACEMENT_SNAPSHOT_HEAD,
  });
  const findings = await seedReplacementFindingSet(db, scaffold, source.taskDbId, result);
  const assignment = "Finish the repair from the frozen source.";
  const replacement = await mcpCreateGoalChild(
    db,
    session,
    {
      user_managed: false,
      title: "Replacement child",
      assignment,
      workflow: "W",
      from_result: result.attempt_ref,
    },
    undefined,
    { commandId: `replacement-fixture-destination:${ulid()}` },
  );
  // The fixture's store holds post-commit work, so it starts the child itself.
  await startRoutedTask(db, replacement.taskDbId);
  return {
    scaffold,
    runtimeId,
    authority,
    sourceTaskId: source.taskDbId,
    replacementTaskId: replacement.taskDbId,
    result,
    findings,
    assignment,
  };
}

export interface ConnectedReplacementRuntime {
  runtimeId: string;
  authority: SessionAuthority;
}

/**
 * Connect the exact runtime shared by the goalie and replacement source.
 * The real connection registry supplies capability checks and dispatch
 * authority, so callers do not need permissive runtime mocks.
 */
export async function connectReplacementRuntime(
  db: AppDb,
  goal: ScaffoldResult,
  sourceTaskId: string,
  capabilities: readonly string[] = [],
): Promise<ConnectedReplacementRuntime> {
  // These scenarios start real Git-backed children against a fixed fixture repository.
  await db
    .update(projects)
    .set({ forgeRepoId: "7" })
    .where(and(eq(projects.id, goal.projectId), isNull(projects.forgeRepoId)));
  const { runtimeId } = await createTestRuntime(db, {
    accountId: goal.accountId,
  });
  const authority = registerStubRuntimeSocket(runtimeId, capabilities);
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, goal.coordinator.id));
  await db.update(agents).set({ runtimeId }).where(eq(agents.taskId, sourceTaskId));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, sourceTaskId));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, goal.taskId));
  return { runtimeId, authority };
}

interface ValidationOwner {
  scaffold: ScaffoldResult;
  validationId: string;
}

export async function seedReplacementResultValidation(
  db: AppDb,
  goal: ScaffoldResult,
  sourceTaskId: string,
  result: Pick<SeedGoalChildResultAtAttemptFiveResult, "result_id" | "attempt_id">,
  attemptId = result.attempt_id,
): Promise<ValidationOwner> {
  const scaffold = await scaffoldTaskView(db, goal, sourceTaskId);
  const round = await seedValidationRound(db, scaffold, {
    target: { targetKind: "result", resultId: result.result_id, attemptId },
    status: "settled",
    settlementReason: "replacement fixture review",
    passes: [
      {
        kind: "result",
        status: "completed",
        requestedRoleId: goal.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh",
        isReverification: false,
        requesterKind: "goalie",
        requestedByAgentId: goal.coordinator.id,
        requesterTaskId: goal.taskId,
        result: "Replacement fixture review complete",
      },
    ],
  });
  const validationId = round.passes[0]?.id;
  if (!validationId) throw new Error("replacement validation fixture is missing its pass");
  return { scaffold, validationId };
}

export interface SeededReplacementFindingSet {
  fix: SeededValidationFinding;
  approveChange: SeededValidationFinding;
  earlierUndecided: SeededValidationFinding;
}

export interface ReplacementCarryScenario {
  goal: ScaffoldResult;
  goalieSession: ResolvedMcpSession;
  runtimeId: string;
  source: ScaffoldResult;
  replacement: ScaffoldResult;
  sourceValidatorAgentId: number;
  replacementValidatorAgentId: number;
  result: SeedGoalChildResultAtAttemptFiveResult;
  findings: SeededReplacementFindingSet;
}

/**
 * Build a real admitted replacement, then install the task agents needed by
 * finding ownership and Result re-verification specs.
 */
export function seedReplacementCarryScenario(db: AppDb): Promise<ReplacementCarryScenario> {
  return deferredPostCommitWork.run([], () => seedReplacementCarryScenarioInner(db));
}
async function seedReplacementCarryScenarioInner(db: AppDb): Promise<ReplacementCarryScenario> {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "replacement-carry-goal",
    taskStatus: "running",
    coordinatorState: "working",
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, goal.taskId));
  const { runtimeId } = await connectReplacementRuntime(db, goal, goal.taskId);
  const goalieSession = buildMcpSession(goal, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: goal.taskId,
  });
  const sourceCreated = await mcpCreateGoalChild(
    db,
    goalieSession,
    { user_managed: false, title: "Capped source", assignment: "Original work", workflow: "W" },
    undefined,
    { commandId: "fixture:replacement-carry:source" },
  );
  // The fixture's store holds post-commit work, so it starts the child itself.
  await startRoutedTask(db, sourceCreated.taskDbId);
  await advanceStartedChild(db, sourceCreated.taskDbId, true);
  const [sourceCoordinator] = await db
    .update(agents)
    .set({
      state: "unknown",
      worktreePath: "/tmp/replacement-carry-source",
      branchName: REPLACEMENT_SNAPSHOT_BRANCH,
    })
    .where(and(eq(agents.taskId, sourceCreated.taskDbId), eq(agents.wireName, "coordinator")))
    .returning();
  const [sourceValidator] = await db
    .insert(agents)
    .values({
      taskId: sourceCreated.taskDbId,
      roleId: goal.workerRoleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/tmp/replacement-carry-source-validator",
      branchName: `${REPLACEMENT_SNAPSHOT_BRANCH}-validator`,
      wireName: "worker",
      instanceIndex: 1,
    })
    .returning();
  if (!sourceCoordinator || !sourceValidator) {
    throw new Error("replacement source agents are missing");
  }
  const result = await seedGoalChildResultAtAttemptFive(db, sourceCreated.taskDbId, {
    snapshotBranch: REPLACEMENT_SNAPSHOT_BRANCH,
    snapshotHeadSha: REPLACEMENT_SNAPSHOT_HEAD,
  });
  await db
    .update(roles)
    .set({ name: "worker", isValidator: true })
    .where(eq(roles.id, goal.workerRoleId));
  await db
    .update(workflows)
    .set({ defaultValidatorRoleId: goal.workerRoleId })
    .where(eq(workflows.id, goal.workflowId));
  const findings = await seedReplacementFindingSet(db, goal, sourceCreated.taskDbId, result);
  await db
    .update(validations)
    .set({ validatorAgentId: sourceValidator.id })
    .where(eq(validations.taskId, sourceCreated.taskDbId));

  const replacementCreated = await mcpCreateGoalChild(
    db,
    goalieSession,
    {
      user_managed: false,
      title: "Replacement child",
      assignment: "Finish the carried repair",
      workflow: "W",
      from_result: result.attempt_ref,
    },
    undefined,
    { commandId: "fixture:replacement-carry:replacement" },
  );
  // The fixture's store holds post-commit work, so it starts the child itself.
  await startRoutedTask(db, replacementCreated.taskDbId);
  await advanceStartedChild(db, replacementCreated.taskDbId, false);
  await db
    .update(tasks)
    .set({ runtimeId, validationEffort: "off" })
    .where(eq(tasks.id, replacementCreated.taskDbId));
  const [replacementCoordinator] = await db
    .update(agents)
    .set({
      runtimeId,
      state: "working",
      sessionId: "replacement-coordinator-session",
      worktreePath: "/tmp/replacement-carry-destination",
      branchName: "unc/replacement-carry/coordinator",
    })
    .where(and(eq(agents.taskId, replacementCreated.taskDbId), eq(agents.wireName, "coordinator")))
    .returning();
  const [replacementValidator] = await db
    .update(agents)
    .set({
      runtimeId,
      state: "working",
      sessionId: "replacement-validator-session",
      worktreePath: "/tmp/replacement-carry-validator",
      branchName: "unc/replacement-carry/worker",
    })
    .where(and(eq(agents.taskId, replacementCreated.taskDbId), eq(agents.wireName, "worker")))
    .returning();
  if (!replacementCoordinator || !replacementValidator) {
    throw new Error("replacement destination agents are missing");
  }
  return {
    goal,
    goalieSession,
    runtimeId,
    source: await scaffoldTaskView(db, goal, sourceCreated.taskDbId),
    replacement: await scaffoldTaskView(db, goal, replacementCreated.taskDbId),
    sourceValidatorAgentId: sourceValidator.id,
    replacementValidatorAgentId: replacementValidator.id,
    result,
    findings,
  };
}

/**
 * The standard replacement carry set. The earlier undecided finding is open,
 * but it is outside the submitted attempt's decision gate and packet filter.
 */
export async function seedReplacementFindingSet(
  db: AppDb,
  goal: ScaffoldResult,
  sourceTaskId: string,
  result: SeedGoalChildResultAtAttemptFiveResult,
): Promise<SeededReplacementFindingSet> {
  for (const attemptId of result.attempt_ids.slice(1, -1)) {
    await seedReplacementResultValidation(db, goal, sourceTaskId, result, attemptId);
  }
  const current = await seedReplacementResultValidation(db, goal, sourceTaskId, result);
  const earlierAttemptId = result.attempt_ids[0];
  if (!earlierAttemptId) throw new Error("replacement Result fixture has no earlier attempt");
  const earlier = await seedReplacementResultValidation(
    db,
    goal,
    sourceTaskId,
    result,
    earlierAttemptId,
  );
  const fix = await seedValidationFinding(db, current.scaffold, {
    validationId: current.validationId,
    attemptId: result.attempt_id,
    position: 0,
    severity: "BLOCKER",
    title: "Repair the parser boundary",
    detail: "Reject truncated input before decoding.",
    status: "open",
    decision: "fix",
    decisionStatus: "resolved",
    decisions: [
      {
        decision: "fix",
        actorKind: "goalie",
        actorAgentId: goal.coordinator.id,
        comment: "The replacement must fix this regression.",
      },
    ],
  });
  const approveChange = await seedValidationFinding(db, current.scaffold, {
    validationId: current.validationId,
    attemptId: result.attempt_id,
    position: 1,
    severity: "MAJOR",
    title: "Apply the approved response change",
    detail: "The response may expose the new stable field.",
    status: "open",
    decision: "answer",
    decisionStatus: "resolved",
    authorizedChange: REPLACEMENT_AUTHORIZED_CHANGE,
    decisions: [
      {
        decision: "answer",
        actorKind: "goalie",
        actorAgentId: goal.coordinator.id,
        comment: "This scope change is authorized.",
        authorizedChange: REPLACEMENT_AUTHORIZED_CHANGE,
      },
    ],
  });
  const earlierUndecided = await seedValidationFinding(db, earlier.scaffold, {
    validationId: earlier.validationId,
    attemptId: earlierAttemptId,
    position: 0,
    severity: "MINOR",
    title: "Earlier attempt observation",
    detail: "Carry this context without rendering it as repair work.",
    status: "open",
    decision: null,
    decisionStatus: "none",
  });
  return { fix, approveChange, earlierUndecided };
}

async function advanceStartedChild(db: AppDb, taskId: string, assess: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    for (const type of assess
      ? (["TaskExecutionStarted", "TaskAssessmentStarted"] as const)
      : (["TaskExecutionStarted"] as const)) {
      const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
      if (!state) throw new Error("child lifecycle missing");
      const result = await appendAndProjectTaskLifecycle(tx, {
        taskId,
        dedupeKey: `replacement-fixture:${type}:${taskId}`,
        previousLifecycleEventId: state.lastLifecycleEventId,
        source: "system",
        payload:
          type === "TaskExecutionStarted"
            ? { type, cycle: state.cycle, planId: null }
            : { type, cycle: state.cycle, resultId: null },
      });
      if (!result.applied) throw new Error(`child fixture ${type} refused`);
    }
  });
}
