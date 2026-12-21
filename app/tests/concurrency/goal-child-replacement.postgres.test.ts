import { defaultProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { attachTestRemote } from "../helpers/postgres-task-state";
import { seedTestGitPat } from "../helpers/secrets";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { formatResultAttemptRef, formatTaskRef, formatValidationFindingRef } from "@/lib/unc-ref";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { flushBackgroundWork } from "@/server/engine/background";
import { decideFinding } from "@/server/engine/findings";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { lockReplacementStartFailureParentRows } from "@/server/engine/goal-child-replacement-start-failure";
import { closeUnconsumedReplacementStartFailure } from "@/server/engine/goal-child-replacement-start-failure";
import { requestBrowserAgentStop } from "@/server/engine/browser-agent-actions";
import { retireAgent } from "@/server/engine/agent-retire";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import {
  mcpCancelGoalChild,
  mcpCreateGoalChild,
  mcpAcceptResult,
  mcpFindingDecision,
  mcpUpdateChild,
  type AcceptResultHooks,
} from "@/server/engine/goal-tools";
import {
  freezeGoalChildWriter,
  recordGoalChildBranchHead,
  type GoalReviewAuthority,
} from "@/server/engine/results/goal-branch-head";
import {
  consumeDeliveredInput,
  settleInitialAssignmentConsumptionWithWriter,
} from "@/server/engine/pending-input-outbox";
import {
  spawnCoordinatorAndDeliverTask,
  readScheduledDispatchConfigurations,
} from "@/server/engine/scheduled-dispatch";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
// Race fixtures defer eager start, then admit canonical first start at their controlled boundary.
vi.mock("@/server/engine/routed-task-start", () => ({
  startRoutedTask: vi.fn(() => Promise.resolve("waiting")),
}));

async function startCanonicalChild(
  db: AppDb,
  input: {
    taskId: string;
    runtimeId: string;
    hooks?: { afterStateLock?: () => void | Promise<void> };
  },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  const config = (await readScheduledDispatchConfigurations(db, [input.taskId])).get(input.taskId);
  if (!task || !config) throw new Error("child start configuration missing");
  return spawnCoordinatorAndDeliverTask(db, {
    task,
    project: config.project,
    coordinatorRoleId: config.workflow.coordinatorRoleId,
    rt: { id: input.runtimeId },
    spawnConfig: await resolveCoordinatorStartConfig(
      db,
      task,
      config.workflow,
      config.coordinatorRole,
    ),
    autoResumeOnQuota: false,
    action: { commandId: `routing-start:${task.id}` },
    ingress: "scheduler",
    hooks: input.hooks,
  });
}
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { completeEffect } from "@/server/task-state/effects/lease";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import { sessionAuthority } from "@/server/runtime/session-authority";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  buildMcpSession,
  fixtureCodePin,
  fixtureExecution,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
  type TestRepository,
} from "../helpers/fixtures";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  seedGoalChildResultAtAttemptFive,
  type seedSubmittedGoalChildResult,
} from "../helpers/result-fixtures";
import { seedReplacementResultValidation } from "../helpers/replacement-goal-child";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  activeAgentsSignal,
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    runtimeHasCapability: vi.fn(() => true),
  });
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

interface GoalFixture {
  scaffold: ScaffoldResult;
  session: ResolvedMcpSession;
  runtimeId: string;
}

interface SourceFixture extends GoalFixture {
  childId: string;
  childRef: string;
  result: Awaited<ReturnType<typeof seedSubmittedGoalChildResult>>;
  findingId: string;
}

interface ConsumptionFixture extends SourceFixture {
  replacementId: string;
  agentId: number;
  notificationId: string;
  pendingId: string;
  deliveryAttemptId: string;
  spawnIncarnationId: string;
}

interface ReplacementStartFixture extends SourceFixture {
  replacementId: string;
  replacementRef: string;
}

interface ReplacementFailureFixture extends ConsumptionFixture {
  replacementRef: string;
}

const REPLACEMENT_ORIGINAL_ASSIGNMENT = "Continue from the frozen source snapshot";

function expectNotDeadlock(result: { status: "fulfilled" } | PromiseRejectedResult): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  if (pgErrorInfo(error).code === "40P01") throw error;
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

describePostgres("goal-child replacement concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "goal_child_replacement",
      schema: { kind: "app" },
    });
    seeder = await env.session("replacement fixture seeder");
    setTestDb(seeder.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  afterEach(async () => {
    await flushBackgroundWork();
    // Each case owns its proof actors; only the fixture seeder spans cases.
    await env.retireBackends([seeder]);
  });

  async function makeGoal(repository?: TestRepository): Promise<GoalFixture> {
    const scaffold = await scaffoldTask(seeder.db, {
      repository,
      freezeGitExecution: true,
      withWorker: false,
      taskNumber: 1,
      taskSlug: `g-${ulid()}`,
      taskStatus: "running",
      coordinatorState: "working",
    });
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: scaffold.accountId,
      name: `replacement-runtime-${ulid()}`,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "sonnet" },
            { efforts: [], id: "opus" },
          ],
        },
      ],
    });
    await seeder.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: 0,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seeder.db, runtimeId);
    await updateTaskPolicy(seeder.db, scaffold.taskId, { kind: "goal" });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    await seeder.db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
        branchName: "goal-branch",
      })
      .where(eq(agents.id, scaffold.coordinator.id));

    return {
      scaffold,
      runtimeId,
      session: buildMcpSession(scaffold, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: scaffold.taskId,
      }),
    };
  }

  async function insertChild(
    goal: GoalFixture,
    status: LegacyTaskStatus,
    withCoordinator = true,
  ): Promise<string> {
    const id = ulid();
    const number = 20;
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        id,
        projectId: goal.scaffold.projectId,
        ...(await fixtureCodePin(seeder.db, goal.scaffold.projectId)),
        baseBranch: "goal-branch",
        number,
        kind: "regular",
        deliveryCode: "required",
        resultRequirement: "required",
        workflowId: goal.scaffold.workflowId,
        goalTaskId: goal.scaffold.taskId,
        parentTaskId: goal.scaffold.taskId,
        relatedTaskId: goal.scaffold.taskId,
        runtimeId: goal.runtimeId,
        slug: `s-${id}`,
        title: "Replacement source",
        content: "Finish the source child",
        requirePlanApproval: false,
        createdBy: goal.scaffold.userId,
      }),
      commandId: `fixture:replacement-source:${id}`,
      ingress: "mcp_agent",
      receipt: { scope: "project", scopeId: goal.scaffold.projectId },
    });
    if (status !== "created") await installLegacyTaskStatusPreset(seeder.db, id, status);
    if (withCoordinator) {
      const [coordinator] = await seeder.db
        .insert(agents)
        .values({
          taskId: id,
          runtimeId: goal.runtimeId,
          roleId: goal.scaffold.coordinatorRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: `/worktrees/${id}`,
          branchName: "source-branch",
          ...(await fixtureExecution(seeder.db, id)),
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning({ id: agents.id });
      if (!coordinator) throw new Error("source coordinator fixture missing");
    }
    return id;
  }

  async function makeSource(repository?: TestRepository): Promise<SourceFixture> {
    const goal = await makeGoal(repository);
    const childId = await insertChild(goal, "review");
    const result = await seedGoalChildResultAtAttemptFive(seeder.db, childId);
    for (const attemptId of result.attempt_ids.slice(0, -1)) {
      await seedReplacementResultValidation(seeder.db, goal.scaffold, childId, result, attemptId);
    }
    const [storedResult] = await seeder.db
      .select({ number: taskResults.number })
      .from(taskResults)
      .where(eq(taskResults.id, result.result_id));
    if (!storedResult) throw new Error("replacement Result fixture missing");
    const attemptRef = formatResultAttemptRef(goal.scaffold.projectSlug, storedResult.number, 5);
    const roundId = ulid();
    const serial = await allocateTaskOwnedProjectSerial(seeder.db, childId, "validation");
    const validationId = ulid();
    await seeder.db.insert(validationRounds).values({
      id: roundId,
      projectId: goal.scaffold.projectId,
      taskId: childId,
      targetKind: "result",
      resultId: result.result_id,
      attemptId: result.attempt_id,
      status: "settled",
      settlementReason: "replacement fixture",
      settledAt: new Date(),
    });
    await seeder.db.insert(validations).values({
      id: validationId,
      projectId: serial.projectId,
      number: serial.number,
      taskId: childId,
      roundId,
      attemptId: result.attempt_id,
      kind: "result",
      status: "completed",
      result: "replacement fixture complete",
      requesterKind: "goalie",
      requesterTaskId: goal.scaffold.taskId,
      completedAt: new Date(),
    });
    const findingId = ulid();
    await seeder.db.insert(validationFindings).values({
      id: findingId,
      projectId: goal.scaffold.projectId,
      validationId,
      lineageRootFindingId: findingId,
      attemptId: result.attempt_id,
      position: 0,
      severity: "MAJOR",
      title: "Carry this repair",
      detail: "The replacement must preserve this fix.",
      status: "open",
      decision: "fix",
      decisionStatus: "resolved",
    });
    return {
      ...goal,
      childId,
      childRef: formatTaskRef(goal.scaffold.projectSlug, 20),
      result: { ...result, attempt_ref: attemptRef, owner_ref: attemptRef },
      findingId,
    };
  }

  async function createReplacement(writer: PostgresSession, source: SourceFixture, title: string) {
    return mcpCreateGoalChild(
      writer.db,
      source.session,
      {
        user_managed: false,
        title,
        assignment: REPLACEMENT_ORIGINAL_ASSIGNMENT,
        workflow: "W",
        from_result: source.result.attempt_ref,
      },
      undefined,
      { commandId: `replacement:${title}:${ulid()}` },
    );
  }

  it("uses the attached goal repository for children and capped replacements without a project PAT", async () => {
    const source = await makeSource({
      repoUrl: "https://github.com/test/goal",
      forgeRepoId: "42",
      defaultBranch: "trunk",
    });
    const f = source.scaffold;
    const goalRemote = await defaultProjectRemote(seeder.db, f);
    if (!goalRemote) throw new Error("Missing goal repository");
    const patId = await seedTestGitPat(seeder.db, {
      accountId: f.accountId,
      gitProvider: goalRemote.gitProvider,
      origin: goalRemote.origin,
      repositories: [goalRemote],
    });
    const pats = await seeder.db
      .select({ id: accountIntegrations.id, accessMode: accountIntegrations.accessMode })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.accountId, f.accountId),
          eq(accountIntegrations.provider, "git_pat"),
        ),
      );
    expect(pats).toEqual([{ id: patId, accessMode: "all_projects" }]);
    const another = await attachTestRemote(seeder, f, "another", "release");
    await seeder.db.transaction((tx) => setDefaultProjectRemote(tx, another));
    expect(await fixtureCodePin(seeder.db, f.projectId)).toEqual({
      remoteId: another.id,
      baseBranch: "release",
    });

    const child = await mcpCreateGoalChild(
      seeder.db,
      source.session,
      {
        user_managed: true,
        title: "Direct",
        assignment: "Use goal branch",
        workflow: "W",
      },
      undefined,
      { commandId: ulid() },
    );
    const replacement = await createReplacement(seeder, source, "Replacement");
    for (const id of [child.taskDbId, replacement.taskDbId]) {
      const [row] = await seeder.db.select().from(tasks).where(eq(tasks.id, id));
      expect(row).toMatchObject({ remoteId: goalRemote.id, baseBranch: "goal-branch" });
    }
  });

  async function makeReplacementStartFixture(label: string): Promise<ReplacementStartFixture> {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `${label}-${ulid()}`);
    return {
      ...source,
      replacementId: replacement.taskDbId,
      replacementRef: replacement.task_id,
    };
  }

  function startReplacement(
    starter: PostgresSession,
    fixture: ReplacementStartFixture,
    hooks: NonNullable<Parameters<typeof startCanonicalChild>[1]["hooks"]> = {},
  ) {
    return startCanonicalChild(starter.db, {
      taskId: fixture.replacementId,
      runtimeId: fixture.runtimeId,
      hooks,
    });
  }

  function mutateReplacement(
    kind: "update" | "cancel",
    writer: PostgresSession,
    fixture: ReplacementStartFixture,
  ) {
    return kind === "update"
      ? mcpUpdateChild(writer.db, fixture.session, {
          task_id: fixture.replacementRef,
          content: `Edited assignment ${fixture.replacementId}`,
        })
      : mcpCancelGoalChild(
          writer.db,
          fixture.session,
          { task_id: fixture.replacementRef },
          { commandId: `replacement-start-cancel:${ulid()}` },
        );
  }

  function cancelReplacement(
    writer: PostgresSession,
    source: SourceFixture,
    replacement: Awaited<ReturnType<typeof createReplacement>>,
  ) {
    return mcpCancelGoalChild(
      writer.db,
      source.session,
      { task_id: replacement.task_id },
      { commandId: `replacement-race-cancel:${ulid()}` },
    );
  }

  async function expectCancelledReplacementReleased(
    source: SourceFixture,
    replacementId: string,
  ): Promise<void> {
    const [replacement] = await env.readCommitted<{
      replacement_source_attempt_id: string | null;
      error_archived_at: Date | null;
      phase: string;
      outcome: string | null;
    }>(
      `SELECT t.replacement_source_attempt_id, t.error_archived_at, s.phase, s.outcome
         FROM tasks t
         JOIN task_states s ON s.task_id = t.id
        WHERE t.id = $1`,
      [replacementId],
    );
    expect(replacement?.error_archived_at).toBeInstanceOf(Date);
    expect(replacement).toMatchObject({
      replacement_source_attempt_id: null,
      phase: "closed",
      outcome: "abandoned",
    });
    const carries = await env.readCommitted<{ id: string }>(
      "SELECT id FROM validation_findings WHERE project_id = $1 AND carried_to_task_id = $2",
      [source.scaffold.projectId, replacementId],
    );
    expect(carries).toEqual([]);
  }

  async function makeConsumptionFixture(): Promise<ConsumptionFixture> {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `consumption-${ulid()}`);
    const spawnIncarnationId = crypto.randomUUID();
    const [agent] = await seeder.db
      .insert(agents)
      .values({
        taskId: replacement.taskDbId,
        runtimeId: source.runtimeId,
        roleId: source.scaffold.coordinatorRoleId,
        state: "idle",
        pid: 7001,
        executionGeneration: 0,
        turnIncarnationId: spawnIncarnationId,
        turnEpoch: 1,
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/worktrees/${replacement.taskDbId}`,
        branchName: `replacement-${replacement.taskDbId}`,
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("replacement coordinator fixture missing");
    await seedAgentLifecycleProjection(seeder.db, agent.id);
    const [state] = await seeder.db
      .select({ eventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, replacement.taskDbId));
    if (!state?.eventId) throw new Error("replacement lifecycle fixture missing");
    const notificationId = `first-start-assignment:${replacement.taskDbId}`;
    const pendingId = `replacement-assignment:${replacement.taskDbId}`;
    await seeder.db.insert(pendingAgentInputs).values({
      id: pendingId,
      taskId: replacement.taskDbId,
      targetAgentId: agent.id,
      notificationId,
      payload: "Continue from the frozen source snapshot",
      kind: "review_notice",
    });
    return {
      ...source,
      replacementId: replacement.taskDbId,
      agentId: agent.id,
      notificationId,
      pendingId,
      deliveryAttemptId: crypto.randomUUID(),
      spawnIncarnationId,
    };
  }

  async function prepareSeparateRuntimeReconciliation(
    fixture: ConsumptionFixture,
    disposition: "dropped" | null,
  ) {
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: fixture.scaffold.accountId,
      name: `replacement-child-runtime-${ulid()}`,
    });
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    await seeder.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seeder.db, runtimeId);
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.replacementId));
    await seeder.db.update(agents).set({ runtimeId }).where(eq(agents.id, fixture.agentId));
    if (disposition !== null) {
      await seeder.db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: fixture.deliveryAttemptId,
          sentSpawnIncarnationId: fixture.spawnIncarnationId,
        })
        .where(eq(pendingAgentInputs.id, fixture.pendingId));
    }
    const signal = activeAgentsSignal(
      [
        {
          agentId: String(fixture.agentId),
          state: "idle",
          pid: 7001,
          worktreePath: `/worktrees/${fixture.replacementId}`,
          executionGeneration: 0,
          spawnIncarnationId: fixture.spawnIncarnationId,
          turnEpoch: 1,
          ...(disposition === null
            ? {}
            : {
                deliveryDispositions: [{ id: fixture.deliveryAttemptId, disposition }] as const,
              }),
        },
      ],
      connectionId,
      { streamEpoch, stateSequenceHighWater: 1 },
    );
    return {
      runtimeId,
      signal,
      authority: sessionAuthority(runtimeId, connectionId, 1),
    };
  }

  async function makeReplacementFailureFixture(): Promise<ReplacementFailureFixture> {
    const fixture = await makeConsumptionFixture();
    await installLegacyTaskStatusPreset(seeder.db, fixture.replacementId, "running");
    await seeder.db
      .update(tasks)
      .set({ runtimeId: fixture.runtimeId })
      .where(eq(tasks.id, fixture.replacementId));
    await seeder.db
      .update(agents)
      .set({ state: "errored", pid: null, retryNotBefore: null })
      .where(eq(agents.id, fixture.agentId));
    const [replacement] = await seeder.db
      .select({ number: tasks.number })
      .from(tasks)
      .where(eq(tasks.id, fixture.replacementId));
    if (!replacement) throw new Error("replacement failure fixture missing");
    return {
      ...fixture,
      replacementRef: formatTaskRef(fixture.scaffold.projectSlug, replacement.number),
    };
  }

  function closeReplacementStartFailure(
    writer: PostgresSession,
    fixture: ReplacementFailureFixture,
    insideOuterTransaction: boolean,
  ) {
    const input = {
      taskId: fixture.replacementId,
      agentId: fixture.agentId,
      executionGeneration: 0,
      spawnIncarnationId: fixture.spawnIncarnationId,
      error: "SpawnFailed: replacement coordinator could not start",
      commandId: `replacement-start-failure-race:${ulid()}`,
      assignment: {
        id: fixture.pendingId,
        taskId: fixture.replacementId,
        targetAgentId: fixture.agentId,
        notificationId: fixture.notificationId,
        executionGeneration: 0,
        deliveryAttemptId: null,
        sentSpawnIncarnationId: null,
      },
    };
    return insideOuterTransaction
      ? writer.db.transaction((tx) => closeUnconsumedReplacementStartFailure(tx, input))
      : closeUnconsumedReplacementStartFailure(writer.db, input);
  }

  async function expectReplacementFailureRaceReleased(
    fixture: ReplacementFailureFixture,
    expected: {
      outcome: "error" | "abandoned";
      terminalEventType: "TaskFailed" | "TaskCancelled";
      noticeCount: number;
    },
  ): Promise<void> {
    const [replacement] = await env.readCommitted<{
      replacement_source_attempt_id: string | null;
      error_archived_at: Date | null;
      phase: string;
      outcome: string | null;
    }>(
      `SELECT t.replacement_source_attempt_id, t.error_archived_at, s.phase, s.outcome
         FROM tasks t
         JOIN task_states s ON s.task_id = t.id
        WHERE t.id = $1`,
      [fixture.replacementId],
    );
    expect(replacement?.error_archived_at).toBeInstanceOf(Date);
    expect(replacement).toMatchObject({
      replacement_source_attempt_id: null,
      phase: "closed",
      outcome: expected.outcome,
    });
    expect(
      await env.readCommitted<{ carried_to_task_id: string | null }>(
        "SELECT carried_to_task_id FROM validation_findings WHERE id = $1",
        [fixture.findingId],
      ),
    ).toEqual([{ carried_to_task_id: null }]);
    expect(
      await env.readCommitted<{ event_type: string }>(
        `SELECT event_type
           FROM events
          WHERE task_id = $1
            AND event_type IN ('TaskFailed', 'TaskCancelled')`,
        [fixture.replacementId],
      ),
    ).toEqual([{ event_type: expected.terminalEventType }]);
    const notices = await env.readCommitted<{ payload: string }>(
      `SELECT payload
         FROM pending_agent_inputs
        WHERE notification_id = $1
          AND task_id = $2
          AND target_agent_id = $3`,
      [
        `replacement-start-failure:${fixture.replacementId}`,
        fixture.scaffold.taskId,
        fixture.session.agentId,
      ],
    );
    expect(notices).toHaveLength(expected.noticeCount);
    // Nothing else renders the failure for the goalie: `TaskFailed` belongs to
    // the closed replacement, not to the goal task this notice lands on. So the
    // queued row owes the goal's transcript one of its own.
    for (const notice of notices) {
      expect(
        await env.readCommitted<{ kind: string; agent_id: number }>(
          `SELECT payload->>'kind' AS kind, agent_id
             FROM events
            WHERE task_id = $1
              AND event_type = 'SystemInput'
              AND payload->>'text' = $2`,
          [fixture.scaffold.taskId, notice.payload],
        ),
      ).toEqual([{ kind: "goal_replacement_notice", agent_id: fixture.session.agentId }]);
    }

    const fresh = await createReplacement(
      seeder,
      fixture,
      `replacement-after-start-failure-race-${ulid()}`,
    );
    expect(fresh.taskDbId).not.toBe(fixture.replacementId);
    expect(
      await env.readCommitted<{ replacement_source_attempt_id: string | null }>(
        "SELECT replacement_source_attempt_id FROM tasks WHERE id = $1",
        [fresh.taskDbId],
      ),
    ).toEqual([{ replacement_source_attempt_id: fixture.result.attempt_id }]);
    expect(
      await env.readCommitted<{ carried_to_task_id: string | null }>(
        "SELECT carried_to_task_id FROM validation_findings WHERE id = $1",
        [fixture.findingId],
      ),
    ).toEqual([{ carried_to_task_id: fresh.taskDbId }]);
  }

  it.each(["update", "cancel"] as const)(
    "lets replacement first start win before %s without a deadlock",
    async (kind) => {
      const fixture = await makeReplacementStartFixture(`start-first-${kind}`);
      const starter = await env.session(`replacement start before ${kind}`);
      const writer = await env.session(`replacement ${kind} behind start`);
      const locked = barrier();
      const release = barrier();

      const start = startReplacement(starter, fixture, {
        afterStateLock: async () => {
          locked.release();
          await release.wait;
        },
      });
      await locked.wait;
      const mutation = mutateReplacement(kind, writer, fixture);
      expect(await env.waitUntilBlocked(writer)).toContain(starter.pid);
      expect(await settleState(mutation)).toBe("pending");
      const [beforeCommit] = await env.readCommitted<{ phase: string; outcome: string | null }>(
        "SELECT phase, outcome FROM task_states WHERE task_id = $1",
        [fixture.replacementId],
      );
      expect(beforeCommit).toEqual({ phase: "setup", outcome: null });
      release.release();

      const [startResult, mutationResult] = await Promise.allSettled([start, mutation]);
      expectNotDeadlock(startResult);
      expectNotDeadlock(mutationResult);
      expect(startResult.status).toBe("fulfilled");
      if (kind === "update") {
        expect(mutationResult.status).toBe("rejected");
        if (mutationResult.status !== "rejected")
          throw new Error("expected update refusal after first start");
        expect(String(mutationResult.reason)).toContain(
          "can only edit children in `created` status",
        );
      } else {
        expect(mutationResult.status).toBe("fulfilled");
      }
      const [committed] = await env.readCommitted<{ phase: string; outcome: string | null }>(
        "SELECT phase, outcome FROM task_states WHERE task_id = $1",
        [fixture.replacementId],
      );
      expect(committed).toEqual(
        kind === "cancel"
          ? { phase: "closed", outcome: "abandoned" }
          : { phase: "plan", outcome: null },
      );
    },
  );

  it.each(["update", "cancel"] as const)(
    "lets replacement %s win before first start without a deadlock",
    async (kind) => {
      const fixture = await makeReplacementStartFixture(`${kind}-first`);
      const goalStateHolder = await env.session(`replacement ${kind} goal-state gate`);
      const writer = await env.session(`replacement ${kind} before start`);
      const starter = await env.session(`replacement start behind ${kind}`);
      await goalStateHolder.query("BEGIN");
      let holderOpen = true;
      try {
        await goalStateHolder.query(
          "SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE",
          [fixture.scaffold.taskId],
        );
        const mutation = mutateReplacement(kind, writer, fixture);
        expect(await env.waitUntilBlocked(writer)).toContain(goalStateHolder.pid);
        expect(await settleState(mutation)).toBe("pending");

        const start = startReplacement(starter, fixture);
        expect(await env.waitUntilBlocked(starter)).toContain(writer.pid);
        expect(await settleState(start)).toBe("pending");
        const [beforeRelease] = await env.readCommitted<{
          content: string;
          phase: string;
          outcome: string | null;
        }>(
          `SELECT t.content, s.phase, s.outcome
             FROM tasks t
             JOIN task_states s ON s.task_id = t.id
            WHERE t.id = $1`,
          [fixture.replacementId],
        );
        expect(beforeRelease?.content).toBe(REPLACEMENT_ORIGINAL_ASSIGNMENT);
        expect(beforeRelease?.phase).toBe("setup");
        expect(beforeRelease?.outcome).toBeNull();

        await goalStateHolder.query("COMMIT");
        holderOpen = false;
        const [mutationResult, startResult] = await Promise.allSettled([mutation, start]);
        expectNotDeadlock(mutationResult);
        expectNotDeadlock(startResult);
        expect(mutationResult.status).toBe("fulfilled");
        const [committed] = await env.readCommitted<{
          content: string;
          phase: string;
          outcome: string | null;
        }>(
          `SELECT t.content, s.phase, s.outcome
             FROM tasks t
             JOIN task_states s ON s.task_id = t.id
            WHERE t.id = $1`,
          [fixture.replacementId],
        );
        if (kind === "update") {
          expect(startResult.status).toBe("fulfilled");
          expect(committed).toMatchObject({
            content: `Edited assignment ${fixture.replacementId}`,
            phase: "plan",
            outcome: null,
          });
          const [assignment] = await env.readCommitted<{ payload: string }>(
            "SELECT payload FROM pending_agent_inputs WHERE task_id = $1",
            [fixture.replacementId],
          );
          expect(assignment?.payload).toContain(`Edited assignment ${fixture.replacementId}`);
          expect(assignment?.payload).not.toContain(REPLACEMENT_ORIGINAL_ASSIGNMENT);
        } else {
          expect(startResult.status).toBe("rejected");
          if (startResult.status !== "rejected") {
            throw new Error("expected first start to observe committed replacement cancellation");
          }
          expect(String(startResult.reason)).toContain(
            "Replacement goal child was cancelled before first start",
          );
          expect(committed).toMatchObject({ phase: "closed", outcome: "abandoned" });
        }
      } finally {
        if (holderOpen) await goalStateHolder.query("ROLLBACK");
      }
    },
  );

  it("reports the cancelled-replacement refusal when cancellation commits during first start", async () => {
    const fixture = await makeReplacementStartFixture(`cancelled-refusal-${ulid()}`);
    const attemptHolder = await env.session("cancelled replacement attempt gate");
    const canceller = await env.session("cancelled replacement winner");
    const starter = await env.session("first start behind cancelled replacement");
    await attemptHolder.query("BEGIN");
    let holderOpen = true;
    try {
      await attemptHolder.query("SELECT id FROM result_attempts WHERE id = $1 FOR UPDATE", [
        fixture.result.attempt_id,
      ]);
      const cancellation = mutateReplacement("cancel", canceller, fixture);
      expect(await env.waitUntilBlocked(canceller)).toContain(attemptHolder.pid);
      expect(await settleState(cancellation)).toBe("pending");

      const start = startReplacement(starter, fixture);
      expect(await env.waitUntilBlocked(starter)).toContain(canceller.pid);
      expect(await settleState(start)).toBe("pending");

      await attemptHolder.query("COMMIT");
      holderOpen = false;
      const [cancelResult, startResult] = await Promise.allSettled([cancellation, start]);
      expectNotDeadlock(cancelResult);
      expectNotDeadlock(startResult);
      expect(cancelResult.status).toBe("fulfilled");
      expect(startResult.status).toBe("rejected");
      if (startResult.status !== "rejected") {
        throw new Error("expected first start to observe committed replacement cancellation");
      }
      expect(String(startResult.reason)).toContain(
        "Replacement goal child was cancelled before first start",
      );
      const [committed] = await env.readCommitted<{
        replacement_source_attempt_id: string | null;
        error_archived_at: Date | null;
        phase: string;
        outcome: string | null;
      }>(
        `SELECT t.replacement_source_attempt_id, t.error_archived_at, s.phase, s.outcome
           FROM tasks t
           JOIN task_states s ON s.task_id = t.id
          WHERE t.id = $1`,
        [fixture.replacementId],
      );
      expect(committed?.replacement_source_attempt_id).toBeNull();
      expect(committed?.error_archived_at).toBeInstanceOf(Date);
      expect(committed).toMatchObject({ phase: "closed", outcome: "abandoned" });
    } finally {
      if (holderOpen) await attemptHolder.query("ROLLBACK");
    }
  });

  it("returns the named live-replacement refusal to the loser of one source attempt", async () => {
    const source = await makeSource();
    const first = await env.session("replacement race first");
    const second = await env.session("replacement race second");
    const locked = barrier();
    const release = barrier();

    const winner = mcpCreateGoalChild(
      first.db,
      source.session,
      {
        user_managed: false,
        title: "First replacement",
        assignment: "Continue from the frozen source snapshot",
        workflow: "W",
        from_result: source.result.attempt_ref,
      },
      {
        afterSharedLocks: async () => {
          locked.release();
          await release.wait;
        },
      },
      { commandId: `replacement-race-first:${ulid()}` },
    );
    await locked.wait;
    const loser = createReplacement(second, source, "Second replacement");
    const loserSettled = Promise.allSettled([loser]);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    release.release();

    const created = await winner;
    const [loserResult] = await loserSettled;
    expect(loserResult.status).toBe("rejected");
    if (loserResult.status !== "rejected") throw new Error("expected replacement loser");
    expect(String(loserResult.reason)).toContain(
      `create_child_live_replacement:${created.task_id}`,
    );
    const rows = await env.readCommitted<{ id: string }>(
      "SELECT id FROM tasks WHERE replacement_source_attempt_id = $1",
      [source.result.attempt_id],
    );
    expect(rows).toEqual([{ id: created.taskDbId }]);
  });

  it("cancels a running replacement under the parent prefix and replays without another event", async () => {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `running-cancel-${ulid()}`);
    await installLegacyTaskStatusPreset(seeder.db, replacement.taskDbId, "running");
    const holder = await env.session("running replacement parent holder");
    const canceller = await env.session("running replacement canceller");
    const identity = { commandId: `running-cancel:${ulid()}` };
    const input = { task_id: replacement.task_id };
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [source.scaffold.taskId]);
    const operation = mcpCancelGoalChild(canceller.db, source.session, input, identity);
    const observed = Promise.allSettled([operation]);
    try {
      expect(await env.waitUntilBlocked(canceller, { operation })).toContain(holder.pid);
      expect(
        await env.readCommitted("SELECT phase FROM task_states WHERE task_id = $1", [
          replacement.taskDbId,
        ]),
      ).toEqual([{ phase: "execute" }]);
    } finally {
      await holder.query("COMMIT");
    }
    const [outcome] = await observed;
    expect(outcome.status).toBe("fulfilled");
    const reply = await operation;
    expect(
      await env.readCommitted("SELECT phase, outcome FROM task_states WHERE task_id = $1", [
        replacement.taskDbId,
      ]),
    ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    const eventIds = await env.readCommitted(
      "SELECT id FROM events WHERE task_id = $1 ORDER BY id",
      [replacement.taskDbId],
    );
    expect(await mcpCancelGoalChild(canceller.db, source.session, input, identity)).toEqual(reply);
    expect(
      await env.readCommitted("SELECT id FROM events WHERE task_id = $1 ORDER BY id", [
        replacement.taskDbId,
      ]),
    ).toEqual(eventIds);
    await expect(
      mcpCancelGoalChild(canceller.db, source.session, input, { commandId: ulid() }),
    ).rejects.toThrow("non-terminal child");
  });

  it.each(["cancel-first", "create-first"] as const)(
    "serializes replacement cancellation with same-attempt creation, %s",
    async (order) => {
      const source = await makeSource();
      const replacement = await createReplacement(seeder, source, `cancel-create-${ulid()}`);
      const holder = await env.session(`replacement ${order} gate`);
      const canceller = await env.session(`replacement ${order} canceller`);
      const creator = await env.session(`replacement ${order} creator`);
      await holder.query("BEGIN");
      let holderOpen = true;
      try {
        if (order === "cancel-first") {
          await holder.query("SELECT id FROM result_attempts WHERE id = $1 FOR UPDATE", [
            source.result.attempt_id,
          ]);
          const cancellation = cancelReplacement(canceller, source, replacement);
          expect(await env.waitUntilBlocked(canceller)).toContain(holder.pid);
          expect(await settleState(cancellation)).toBe("pending");
          const creation = createReplacement(creator, source, `after-cancel-${ulid()}`);
          expect(await env.waitUntilBlocked(creator)).toContain(canceller.pid);
          expect(await settleState(creation)).toBe("pending");

          await holder.query("COMMIT");
          holderOpen = false;
          const [cancelResult, createResult] = await Promise.allSettled([cancellation, creation]);
          expectNotDeadlock(cancelResult);
          expectNotDeadlock(createResult);
          expect(cancelResult.status).toBe("fulfilled");
          expect(createResult.status).toBe("fulfilled");
          if (createResult.status !== "fulfilled") throw createResult.reason;
          expect(createResult.value.taskDbId).not.toBe(replacement.taskDbId);
          expect(
            await env.readCommitted<{ id: string; replacement_source_attempt_id: string | null }>(
              "SELECT id, replacement_source_attempt_id FROM tasks WHERE id = $1",
              [createResult.value.taskDbId],
            ),
          ).toEqual([
            {
              id: createResult.value.taskDbId,
              replacement_source_attempt_id: source.result.attempt_id,
            },
          ]);
          expect(
            await env.readCommitted<{ id: string }>(
              "SELECT id FROM validation_findings WHERE carried_to_task_id = $1",
              [createResult.value.taskDbId],
            ),
          ).toHaveLength(1);
        } else {
          await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [source.childId]);
          const creation = createReplacement(creator, source, `before-cancel-${ulid()}`);
          expect(await env.waitUntilBlocked(creator)).toContain(holder.pid);
          expect(await settleState(creation)).toBe("pending");
          const cancellation = cancelReplacement(canceller, source, replacement);
          expect(await env.waitUntilBlocked(canceller)).toContain(creator.pid);
          expect(await settleState(cancellation)).toBe("pending");

          await holder.query("COMMIT");
          holderOpen = false;
          const [createResult, cancelResult] = await Promise.allSettled([creation, cancellation]);
          expectNotDeadlock(createResult);
          expectNotDeadlock(cancelResult);
          expect(cancelResult.status).toBe("fulfilled");
          expect(createResult.status).toBe("rejected");
          if (createResult.status !== "rejected") {
            throw new Error("expected the still-live replacement fence to refuse creation");
          }
          expect(pgErrorInfo(createResult.reason as Error).code).not.toBe("23505");
          expect(String(createResult.reason)).toContain(
            `create_child_live_replacement:${replacement.task_id}`,
          );
        }

        await expectCancelledReplacementReleased(source, replacement.taskDbId);
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
      }
    },
  );

  it("lets a replacement start failure close before cancellation without a deadlock", async () => {
    const fixture = await makeReplacementFailureFixture();
    const stateHolder = await env.session("replacement failure state gate");
    const failureWriter = await env.session("replacement failure winner");
    const canceller = await env.session("replacement cancellation behind failure");
    await stateHolder.query("BEGIN");
    let holderOpen = true;
    try {
      await stateHolder.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
        fixture.replacementId,
      ]);
      const failure = closeReplacementStartFailure(failureWriter, fixture, false);
      expect(await env.waitUntilBlocked(failureWriter)).toContain(stateHolder.pid);
      expect(await settleState(failure)).toBe("pending");

      const cancellation = mcpCancelGoalChild(
        canceller.db,
        fixture.session,
        { task_id: fixture.replacementRef },
        { commandId: `replacement-cancel-behind-failure:${ulid()}` },
      );
      expect(await env.waitUntilBlocked(canceller)).toContain(failureWriter.pid);
      expect(await settleState(cancellation)).toBe("pending");

      await stateHolder.query("COMMIT");
      holderOpen = false;
      const [failureResult, cancellationResult] = await Promise.allSettled([failure, cancellation]);
      expectNotDeadlock(failureResult);
      expectNotDeadlock(cancellationResult);
      expect(failureResult).toEqual({ status: "fulfilled", value: "closed" });
      expect(cancellationResult.status).toBe("rejected");
      if (cancellationResult.status !== "rejected") {
        throw new Error("expected cancellation to observe the committed failure close");
      }
      expect(String(cancellationResult.reason)).toContain(
        "can only cancel a non-terminal child or retire a failed child",
      );
      await expect(
        mcpCancelGoalChild(
          canceller.db,
          fixture.session,
          { task_id: fixture.replacementRef },
          { commandId: `replacement-cancel-after-failure:${ulid()}` },
        ),
      ).rejects.toThrow("can only cancel a child in `created` status or one that failed");
      await expectReplacementFailureRaceReleased(fixture, {
        outcome: "error",
        terminalEventType: "TaskFailed",
        noticeCount: 1,
      });
    } finally {
      if (holderOpen) await stateHolder.query("ROLLBACK");
    }
  });

  it.each([false, true])(
    "keeps parent-first order for dropped assignment versus browser stop (outer savepoint: %s)",
    async (outerSavepoint) => {
      const fixture = await makeConsumptionFixture();
      await installLegacyTaskStatusPreset(seeder.db, fixture.replacementId, "running");
      await seeder.db
        .update(tasks)
        .set({ runtimeId: fixture.runtimeId })
        .where(eq(tasks.id, fixture.replacementId));
      const stateHolder = await env.session("replacement drop state gate");
      const dropWriter = await env.session("replacement drop winner");
      const browserStopper = await env.session("replacement browser stop behind drop");
      await stateHolder.query("BEGIN");
      let holderOpen = true;
      try {
        await stateHolder.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
          fixture.replacementId,
        ]);
        const removal = {
          identity: {
            id: fixture.pendingId,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          },
          reason: "dropped" as const,
          replacementFailure: {
            executionGeneration: 0,
            spawnIncarnationId: fixture.spawnIncarnationId,
            error: "runtime dropped initial assignment before consumption",
            commandId: `replacement-drop-race:${ulid()}`,
          },
        };
        const emitted = new EmittedSystemInputs();
        const dropped = outerSavepoint
          ? dropWriter.db
              .transaction(async (outer) => {
                const parentLocks = await lockReplacementStartFailureParentRows(
                  outer,
                  fixture.replacementId,
                );
                return outer.transaction((child) =>
                  terminallyRemovePendingInput(child, {
                    ...removal,
                    replacementFailure: { ...removal.replacementFailure, parentLocks, emitted },
                  }),
                );
              })
              .then(async (result) => {
                await emitted.publish(dropWriter.db);
                return result;
              })
          : terminallyRemovePendingInput(dropWriter.db, removal);
        expect(await env.waitUntilBlocked(dropWriter)).toContain(stateHolder.pid);
        expect(await settleState(dropped)).toBe("pending");

        const browserStop = requestBrowserAgentStop(browserStopper.db, {
          projectId: fixture.scaffold.projectId,
          taskId: fixture.replacementId,
          agentId: fixture.agentId,
          commandId: `replacement-browser-stop-race:${ulid()}`,
          userId: fixture.scaffold.userId,
        });
        expect(await env.waitUntilBlocked(browserStopper)).toContain(dropWriter.pid);
        expect(await settleState(browserStop)).toBe("pending");

        await stateHolder.query("COMMIT");
        holderOpen = false;
        const [dropResult, stopResult] = await Promise.allSettled([dropped, browserStop]);
        expectNotDeadlock(dropResult);
        expectNotDeadlock(stopResult);
        expect(dropResult.status).toBe("fulfilled");
        if (dropResult.status !== "fulfilled") throw dropResult.reason;
        expect(dropResult.value).toMatchObject({ removed: true, replacementOutcome: "closed" });
        expect(stopResult.status).toBe("fulfilled");
      } finally {
        if (holderOpen) await stateHolder.query("ROLLBACK");
      }
    },
  );

  it("keeps parent-first order when ActiveAgents drops a replacement assignment during browser stop", async () => {
    const fixture = await makeConsumptionFixture();
    await installLegacyTaskStatusPreset(seeder.db, fixture.replacementId, "running");
    const reconciliation = await prepareSeparateRuntimeReconciliation(fixture, "dropped");
    expect(reconciliation.runtimeId).not.toBe(fixture.runtimeId);

    const stateHolder = await env.session("active agents replacement drop state gate");
    const dropWriter = await env.session("active agents replacement drop winner");
    const browserStopper = await env.session("browser stop behind active agents drop");
    await stateHolder.query("BEGIN");
    let holderOpen = true;
    try {
      await stateHolder.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
        fixture.replacementId,
      ]);
      const dropped = reconcileActiveAgents(dropWriter.db, {
        ...reconciliation,
        refireExecutionInvalidationFence: () => Promise.resolve(),
      });
      expect(await env.waitUntilBlocked(dropWriter)).toContain(stateHolder.pid);
      expect(await settleState(dropped)).toBe("pending");

      const browserStop = requestBrowserAgentStop(browserStopper.db, {
        projectId: fixture.scaffold.projectId,
        taskId: fixture.replacementId,
        agentId: fixture.agentId,
        commandId: `active-agents-replacement-browser-stop-race:${ulid()}`,
        userId: fixture.scaffold.userId,
      });
      expect(await env.waitUntilBlocked(browserStopper)).toContain(dropWriter.pid);
      expect(await settleState(browserStop)).toBe("pending");

      await stateHolder.query("COMMIT");
      holderOpen = false;
      const [dropResult, stopResult] = await Promise.allSettled([dropped, browserStop]);
      expectNotDeadlock(dropResult);
      expectNotDeadlock(stopResult);
      expect(dropResult.status).toBe("fulfilled");
      expect(stopResult.status).toBe("fulfilled");
      expect(
        await env.readCommitted<{ id: string }>(
          "SELECT id FROM pending_agent_inputs WHERE id = $1",
          [fixture.pendingId],
        ),
      ).toEqual([]);
      expect(
        await env.readCommitted<{ phase: string; outcome: string | null }>(
          "SELECT phase, outcome FROM task_states WHERE task_id = $1",
          [fixture.replacementId],
        ),
      ).toEqual([{ phase: "closed", outcome: "error" }]);
    } finally {
      if (holderOpen) await stateHolder.query("ROLLBACK");
    }
  });

  it("locks a lower-id candidate goal before a dropped replacement's parent prefix", async () => {
    const fixture = await makeConsumptionFixture();
    await installLegacyTaskStatusPreset(seeder.db, fixture.replacementId, "running");
    const reconciliation = await prepareSeparateRuntimeReconciliation(fixture, "dropped");
    // A live goal on the same runtime whose id sorts before the replacement's goal.
    const lowGoalId = `00000000-0000-4000-8000-${crypto.randomUUID().slice(-12)}`;
    expect(lowGoalId < fixture.scaffold.taskId).toBe(true);
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        id: lowGoalId,
        projectId: fixture.scaffold.projectId,
        number: 30,
        kind: "goal",
        deliveryCode: "required",
        resultRequirement: "required",
        workflowId: fixture.scaffold.workflowId,
        runtimeId: reconciliation.runtimeId,
        slug: `lg-${lowGoalId.slice(-12)}`,
        title: "Lower-id goal",
        content: "Share the runtime with a replacement",
        requirePlanApproval: false,
        createdBy: fixture.scaffold.userId,
      }),
      commandId: `fixture:low-goal:${lowGoalId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: fixture.scaffold.projectId },
    });
    await installLegacyTaskStatusPreset(seeder.db, lowGoalId, "running");
    const lowGoalIncarnation = crypto.randomUUID();
    const [lowGoalie] = await seeder.db
      .insert(agents)
      .values({
        taskId: lowGoalId,
        runtimeId: reconciliation.runtimeId,
        roleId: fixture.scaffold.coordinatorRoleId,
        state: "idle",
        pid: 7002,
        executionGeneration: 0,
        turnIncarnationId: lowGoalIncarnation,
        turnEpoch: 1,
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/worktrees/${lowGoalId}`,
        branchName: `goal-${lowGoalId}`,
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id });
    if (!lowGoalie) throw new Error("lower-id goalie fixture missing");
    await seedAgentLifecycleProjection(seeder.db, lowGoalie.id);
    const signal = {
      ...reconciliation.signal,
      agents: [
        ...reconciliation.signal.agents,
        {
          agentId: String(lowGoalie.id),
          state: "idle" as const,
          pid: 7002,
          worktreePath: `/worktrees/${lowGoalId}`,
          executionGeneration: 0,
          spawnIncarnationId: lowGoalIncarnation,
          turnEpoch: 1,
        },
      ],
    };

    // Quota publication locks goals goal-first by id: the lower goal, then the
    // replacement's goal.
    const publisher = await env.session("goal-first batch publisher");
    const reconciler = await env.session("active agents prefix-plus-batch reconciler");
    await publisher.query("BEGIN");
    let publisherOpen = true;
    try {
      await publisher.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [lowGoalId]);
      const reconciled = reconcileActiveAgents(reconciler.db, {
        ...reconciliation,
        signal,
        refireExecutionInvalidationFence: () => Promise.resolve(),
      });
      void Promise.allSettled([reconciled]);
      expect(await env.waitUntilBlocked(reconciler)).toContain(publisher.pid);
      // Reconciliation waits on the lower goal before the replacement's parent prefix.
      await publisher.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
        fixture.scaffold.taskId,
      ]);
      await publisher.query("COMMIT");
      publisherOpen = false;
      const [result] = await Promise.allSettled([reconciled]);
      expectNotDeadlock(result);
      expect(result.status).toBe("fulfilled");
    } finally {
      if (publisherOpen) await publisher.query("ROLLBACK");
    }
  });

  it("locks a candidate collab before a dropped replacement's goal prefix", async () => {
    const fixture = await makeConsumptionFixture();
    await installLegacyTaskStatusPreset(seeder.db, fixture.replacementId, "running");
    const reconciliation = await prepareSeparateRuntimeReconciliation(fixture, "dropped");
    // A live collab on the same runtime whose id sorts after the replacement's goal.
    const collabId = `ffffffff-ffff-4fff-8fff-${crypto.randomUUID().slice(-12)}`;
    expect(collabId > fixture.scaffold.taskId).toBe(true);
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        id: collabId,
        projectId: fixture.scaffold.projectId,
        number: 31,
        kind: "goal",
        deliveryCode: "required",
        resultRequirement: "required",
        workflowId: fixture.scaffold.workflowId,
        runtimeId: reconciliation.runtimeId,
        slug: `co-${collabId.slice(-12)}`,
        title: "Higher-id collab",
        content: "Share the runtime with a replacement",
        requirePlanApproval: false,
        createdBy: fixture.scaffold.userId,
      }),
      commandId: `fixture:collab:${collabId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: fixture.scaffold.projectId },
    });
    await seeder.db.update(tasks).set({ kind: "collab" }).where(eq(tasks.id, collabId));
    await installLegacyTaskStatusPreset(seeder.db, collabId, "running");
    const collabIncarnation = crypto.randomUUID();
    const [collabCoordinator] = await seeder.db
      .insert(agents)
      .values({
        taskId: collabId,
        runtimeId: reconciliation.runtimeId,
        roleId: fixture.scaffold.coordinatorRoleId,
        state: "idle",
        pid: 7003,
        executionGeneration: 0,
        turnIncarnationId: collabIncarnation,
        turnEpoch: 1,
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/worktrees/${collabId}`,
        branchName: `collab-${collabId}`,
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id });
    if (!collabCoordinator) throw new Error("collab coordinator fixture missing");
    await seedAgentLifecycleProjection(seeder.db, collabCoordinator.id);
    const signal = {
      ...reconciliation.signal,
      agents: [
        ...reconciliation.signal.agents,
        {
          agentId: String(collabCoordinator.id),
          state: "idle" as const,
          pid: 7003,
          worktreePath: `/worktrees/${collabId}`,
          executionGeneration: 0,
          spawnIncarnationId: collabIncarnation,
          turnEpoch: 1,
        },
      ],
    };

    // A parent-first batch publisher holds the collab and would next lock the goal.
    const publisher = await env.session("parent-first collab batch publisher");
    const reconciler = await env.session("active agents collab prefix reconciler");
    await publisher.query("BEGIN");
    let publisherOpen = true;
    try {
      await publisher.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [collabId]);
      const reconciled = reconcileActiveAgents(reconciler.db, {
        ...reconciliation,
        signal,
        refireExecutionInvalidationFence: () => Promise.resolve(),
      });
      void Promise.allSettled([reconciled]);
      expect(await env.waitUntilBlocked(reconciler)).toContain(publisher.pid);
      // Reconciliation waits on the collab before the replacement's goal prefix.
      await publisher.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
        fixture.scaffold.taskId,
      ]);
      await publisher.query("COMMIT");
      publisherOpen = false;
      const [result] = await Promise.allSettled([reconciled]);
      expectNotDeadlock(result);
      expect(result.status).toBe("fulfilled");
    } finally {
      if (publisherOpen) await publisher.query("ROLLBACK");
    }
  });

  it("does not lock a replacement parent for an ActiveAgents snapshot with no drop", async () => {
    const fixture = await makeConsumptionFixture();
    await installLegacyTaskStatusPreset(seeder.db, fixture.replacementId, "running");
    const reconciliation = await prepareSeparateRuntimeReconciliation(fixture, null);
    const goalHolder = await env.session("ordinary active agents unrelated goal holder");
    const reconciler = await env.session("ordinary active agents reconciler");
    await goalHolder.query("BEGIN");
    try {
      await goalHolder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
        fixture.scaffold.taskId,
      ]);
      const ordinaryReconnect = reconcileActiveAgents(reconciler.db, {
        ...reconciliation,
        refireExecutionInvalidationFence: () => Promise.resolve(),
      });
      for (let poll = 0; poll < 100; poll += 1) {
        if ((await settleState(ordinaryReconnect)) !== "pending") break;
        await env.assertNotBlocked(reconciler);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await settleState(ordinaryReconnect)).toBe("fulfilled");
      await ordinaryReconnect;
    } finally {
      await goalHolder.query("ROLLBACK");
    }
  });

  it("keeps parent-first order when agent retirement races a dropped first assignment", async () => {
    const fixture = await makeReplacementFailureFixture();
    const [replacementAgent] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.agentId));
    if (!replacementAgent) throw new Error("replacement coordinator fixture missing");

    const stateHolder = await env.session("replacement retire state gate");
    const dropWriter = await env.session("replacement retire drop winner");
    const retireWriter = await env.session("replacement retire behind drop");
    await stateHolder.query("BEGIN");
    let holderOpen = true;
    try {
      await stateHolder.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
        fixture.replacementId,
      ]);
      const dropped = terminallyRemovePendingInput(dropWriter.db, {
        identity: {
          id: fixture.pendingId,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        },
        reason: "dropped",
        replacementFailure: {
          executionGeneration: 0,
          spawnIncarnationId: fixture.spawnIncarnationId,
          error: "runtime dropped initial assignment before consumption",
          commandId: `replacement-retire-drop-race:${ulid()}`,
        },
      });
      expect(await env.waitUntilBlocked(dropWriter)).toContain(stateHolder.pid);
      expect(await settleState(dropped)).toBe("pending");

      const retired = retireAgent(retireWriter.db, replacementAgent, {
        reason: "replacement coordinator retired during delivery",
        source: "system",
      });
      expect(await env.waitUntilBlocked(retireWriter)).toContain(dropWriter.pid);
      expect(await settleState(retired)).toBe("pending");

      await stateHolder.query("COMMIT");
      holderOpen = false;
      const [dropResult, retireResult] = await Promise.allSettled([dropped, retired]);
      expectNotDeadlock(dropResult);
      expectNotDeadlock(retireResult);
      expect(dropResult.status).toBe("fulfilled");
      expect(retireResult.status).toBe("fulfilled");
      await expectReplacementFailureRaceReleased(fixture, {
        outcome: "error",
        terminalEventType: "TaskFailed",
        noticeCount: 1,
      });
    } finally {
      if (holderOpen) await stateHolder.query("ROLLBACK");
    }
  });

  it("lets cancellation close before an outer-transaction start failure without a deadlock", async () => {
    const fixture = await makeReplacementFailureFixture();
    const taskHolder = await env.session("replacement cancellation task gate");
    const canceller = await env.session("replacement cancellation winner");
    const failureWriter = await env.session("outer replacement failure behind cancellation");
    await taskHolder.query("BEGIN");
    let holderOpen = true;
    try {
      await taskHolder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
        fixture.replacementId,
      ]);
      const cancellation = mcpCancelGoalChild(
        canceller.db,
        fixture.session,
        { task_id: fixture.replacementRef },
        { commandId: `replacement-cancel-before-failure:${ulid()}` },
      );
      expect(await env.waitUntilBlocked(canceller)).toContain(taskHolder.pid);
      expect(await settleState(cancellation)).toBe("pending");

      const failure = closeReplacementStartFailure(failureWriter, fixture, true);
      expect(await env.waitUntilBlocked(failureWriter)).toContain(canceller.pid);
      expect(await settleState(failure)).toBe("pending");

      await taskHolder.query("COMMIT");
      holderOpen = false;
      const [cancellationResult, failureResult] = await Promise.allSettled([cancellation, failure]);
      expectNotDeadlock(cancellationResult);
      expectNotDeadlock(failureResult);
      expect(cancellationResult.status).toBe("fulfilled");
      expect(failureResult).toEqual({ status: "fulfilled", value: "not_replacement" });
      await expectReplacementFailureRaceReleased(fixture, {
        outcome: "abandoned",
        terminalEventType: "TaskCancelled",
        noticeCount: 0,
      });
    } finally {
      if (holderOpen) await taskHolder.query("ROLLBACK");
    }
  });

  it("serializes a carried finding decision before replacement cancellation", async () => {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `cancel-decision-${ulid()}`);
    const gate = await env.session("replacement cancellation finding gate");
    const decider = await env.session("replacement cancellation finding decider");
    const canceller = await env.session("replacement cancellation behind finding");
    const suffix = ulid().toLowerCase();
    const functionName = `replacement_cancel_finding_gate_${suffix}`;
    const triggerName = `replacement_cancel_finding_trigger_${suffix}`;
    const advisoryKey = `replacement-cancel-finding-${suffix}`;
    await seeder.query(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           PERFORM pg_advisory_xact_lock(hashtext('${advisoryKey}'));
           RETURN NEW;
         END
       $$`,
    );
    await seeder.query(
      `CREATE TRIGGER ${triggerName}
         BEFORE INSERT ON finding_decisions
         FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    // The owner's `answer` needs a root that is asking.
    // Admission refuses a pending decision, so the escalation lands after the
    // replacement exists, which is also the order a real goal child sees it.
    await seeder.db
      .update(validationFindings)
      .set({ decisionStatus: "pending", proposal: "Widen the repair?" })
      .where(eq(validationFindings.id, source.findingId));
    await gate.query("BEGIN");
    let gateOpen = true;
    try {
      await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [advisoryKey]);
      const decision = decideFinding(decider.db, {
        findingId: source.findingId,
        commandId: `replacement-cancel-decision:${ulid()}`,
        actor: { kind: "user", userId: source.scaffold.userId },
        decision: "answer",
        authorizedChange: "Keep this repair after releasing the cancelled replacement.",
      });
      expect(await env.waitUntilBlocked(decider)).toContain(gate.pid);
      expect(await settleState(decision)).toBe("pending");
      const cancellation = cancelReplacement(canceller, source, replacement);
      expect(await env.waitUntilBlocked(canceller)).toContain(decider.pid);
      expect(await settleState(cancellation)).toBe("pending");

      await gate.query("COMMIT");
      gateOpen = false;
      const [decisionResult, cancelResult] = await Promise.allSettled([decision, cancellation]);
      expectNotDeadlock(decisionResult);
      expectNotDeadlock(cancelResult);
      expect(decisionResult.status).toBe("fulfilled");
      expect(cancelResult.status).toBe("fulfilled");
      await expectCancelledReplacementReleased(source, replacement.taskDbId);
      const [finding] = await env.readCommitted<{
        decision: string | null;
        carried_to_task_id: string | null;
      }>("SELECT decision, carried_to_task_id FROM validation_findings WHERE id = $1", [
        source.findingId,
      ]);
      expect(finding).toEqual({ decision: "answer", carried_to_task_id: null });
    } finally {
      if (gateOpen) await gate.query("ROLLBACK");
      await seeder.query(`DROP TRIGGER IF EXISTS ${triggerName} ON finding_decisions`);
      await seeder.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }
  });

  it("sends a goalie decision to the source child after a concurrent replacement release", async () => {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `release-goalie-${ulid()}`);
    // A coordinator on the replacement, so a notice routed from a stale carry
    // would have a recipient there instead of failing for a missing one.
    const [replacementCoordinator] = await seeder.db
      .insert(agents)
      .values({
        taskId: replacement.taskDbId,
        runtimeId: source.runtimeId,
        roleId: source.scaffold.coordinatorRoleId,
        state: "idle",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/worktrees/${replacement.taskDbId}`,
        branchName: "replacement-branch",
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id });
    if (!replacementCoordinator) throw new Error("replacement coordinator fixture missing");
    const [carried] = await env.readCommitted<{ carried_to_task_id: string | null }>(
      "SELECT carried_to_task_id FROM validation_findings WHERE id = $1",
      [source.findingId],
    );
    expect(carried?.carried_to_task_id).toBe(replacement.taskDbId);
    const [owner] = await seeder.db
      .select({ number: validations.number })
      .from(validationFindings)
      .innerJoin(validations, eq(validations.id, validationFindings.validationId))
      .where(eq(validationFindings.id, source.findingId));
    if (!owner) throw new Error("carried finding validation missing");
    const findingRef = formatValidationFindingRef(source.scaffold.projectSlug, owner.number, 1);

    const gate = await env.session("replacement release carry gate");
    const canceller = await env.session("replacement release holding the goal prefix");
    const decider = await env.session("goalie decision behind replacement release");
    const suffix = ulid().toLowerCase();
    const functionName = `replacement_release_carry_gate_${suffix}`;
    const triggerName = `replacement_release_carry_trigger_${suffix}`;
    const advisoryKey = `replacement-release-carry-${suffix}`;
    await seeder.query(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           PERFORM pg_advisory_xact_lock(hashtext('${advisoryKey}'));
           RETURN NEW;
         END
       $$`,
    );
    await seeder.query(
      `CREATE TRIGGER ${triggerName}
         BEFORE UPDATE ON validation_findings
         FOR EACH ROW
         WHEN (OLD.carried_to_task_id IS NOT NULL AND NEW.carried_to_task_id IS NULL)
         EXECUTE FUNCTION ${functionName}()`,
    );
    await gate.query("BEGIN");
    let gateOpen = true;
    const commandId = `goalie-rejects-carried-${ulid()}`;
    try {
      await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [advisoryKey]);
      // Cancellation takes the goal prefix and parks at the carry release.
      const cancellation = cancelReplacement(canceller, source, replacement);
      expect(await env.waitUntilBlocked(canceller)).toContain(gate.pid);
      // The goalie's decision starts while the carry still names the replacement.
      const decision = mcpFindingDecision(
        decider.db,
        source.session,
        { ref: findingRef, decision: "reject", comment: "Keep the repair as scoped" },
        { commandId },
      );
      expect(await env.waitUntilBlocked(decider)).toContain(canceller.pid);
      expect(await settleState(decision)).toBe("pending");

      await gate.query("COMMIT");
      gateOpen = false;
      const [cancelResult, decisionResult] = await Promise.allSettled([cancellation, decision]);
      expectNotDeadlock(cancelResult);
      expectNotDeadlock(decisionResult);
      expect(cancelResult.status).toBe("fulfilled");
      expect(decisionResult.status).toBe("fulfilled");
      await flushBackgroundWork();
      await expectCancelledReplacementReleased(source, replacement.taskDbId);
      const notices = await env.readCommitted<{ task_id: string; target_agent_id: number }>(
        "SELECT task_id, target_agent_id FROM pending_agent_inputs WHERE notification_id = $1",
        [`finding-decision:${commandId}`],
      );
      const [sourceCoordinator] = await seeder.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.taskId, source.childId), eq(agents.wireName, "coordinator")));
      expect(notices).toEqual([
        { task_id: source.childId, target_agent_id: sourceCoordinator?.id },
      ]);
      const [finding] = await env.readCommitted<{
        closed_reason: string | null;
        carried_to_task_id: string | null;
      }>("SELECT closed_reason, carried_to_task_id FROM validation_findings WHERE id = $1", [
        source.findingId,
      ]);
      expect(finding).toEqual({ closed_reason: "rejected", carried_to_task_id: null });
    } finally {
      if (gateOpen) await gate.query("ROLLBACK");
      await seeder.query(`DROP TRIGGER IF EXISTS ${triggerName} ON validation_findings`);
      await seeder.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }
  });

  it("serializes a carried goalie reject behind the replacement coordinator's fenced decision", async () => {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `carried-race-${ulid()}`);
    const [replacementCoordinator] = await seeder.db
      .insert(agents)
      .values({
        taskId: replacement.taskDbId,
        runtimeId: source.runtimeId,
        roleId: source.scaffold.coordinatorRoleId,
        state: "idle",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/worktrees/${replacement.taskDbId}`,
        branchName: "replacement-branch",
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id });
    if (!replacementCoordinator) throw new Error("replacement coordinator fixture missing");
    const coordinatorSession = buildMcpSession(source.scaffold, "coordinator", {
      agent: {
        id: replacementCoordinator.id,
        wireName: "coordinator",
        roleId: source.scaffold.coordinatorRoleId,
        runtimeId: source.runtimeId,
      },
      taskId: replacement.taskDbId,
    });
    const [owner] = await seeder.db
      .select({ number: validations.number })
      .from(validationFindings)
      .innerJoin(validations, eq(validations.id, validationFindings.validationId))
      .where(eq(validationFindings.id, source.findingId));
    if (!owner) throw new Error("carried finding validation missing");
    const findingRef = formatValidationFindingRef(source.scaffold.projectSlug, owner.number, 1);

    const coordinatorLog: string[] = [];
    const coordinator = await env.session("replacement coordinator fenced decision", {
      onQuery: (query) => {
        coordinatorLog.push(query);
      },
    });
    const goalie = await env.session("goalie carried reject");
    const entered = barrier();
    const mayDecide = barrier();
    const commandId = `goalie-rejects-carried-race-${ulid()}`;
    try {
      // The fence holds the replacement task, state and coordinator and parks
      // before `decideFinding` reaches the source task.
      const coordinatorDecision = withRuntimeMcpMutationFence(
        coordinator.db,
        coordinatorSession,
        "finding_decision",
        async (tx) => {
          entered.release();
          await mayDecide.wait;
          return decideFinding(tx, {
            findingId: source.findingId,
            commandId: `replacement-disputes-${ulid()}`,
            actor: { kind: "coordinator", agentId: replacementCoordinator.id },
            decision: "wont_fix",
            comment: "The replacement already preserves this fix",
          });
        },
      );
      await entered.wait;
      const goalieDecision = mcpFindingDecision(
        goalie.db,
        source.session,
        { ref: findingRef, decision: "reject", comment: "Keep the repair as scoped" },
        { commandId },
      );
      expect(await env.waitUntilBlocked(goalie)).toContain(coordinator.pid);
      mayDecide.release();

      const [coordinatorResult, goalieResult] = await Promise.allSettled([
        coordinatorDecision,
        goalieDecision,
      ]);
      expectNotDeadlock(coordinatorResult);
      expectNotDeadlock(goalieResult);
      expect(coordinatorResult.status).toBe("fulfilled");
      expect(goalieResult.status).toBe("fulfilled");
      // A deadlock victim inside the fence retries; its first transaction must commit.
      const firstEnd = coordinatorLog.findIndex(
        (query) => query === "commit" || query === "rollback",
      );
      expect(coordinatorLog[firstEnd]).toBe("commit");
      await flushBackgroundWork();

      const notices = await env.readCommitted<{ task_id: string; target_agent_id: number }>(
        "SELECT task_id, target_agent_id FROM pending_agent_inputs WHERE notification_id = $1",
        [`finding-decision:${commandId}`],
      );
      expect(notices).toEqual([
        { task_id: replacement.taskDbId, target_agent_id: replacementCoordinator.id },
      ]);
      const decisions = await env.readCommitted<{ decision: string; actor_kind: string }>(
        "SELECT decision, actor_kind FROM finding_decisions WHERE finding_id = $1 ORDER BY seq",
        [source.findingId],
      );
      expect(decisions).toEqual([
        { decision: "wont_fix", actor_kind: "coordinator" },
        { decision: "reject", actor_kind: "goalie" },
      ]);
    } finally {
      entered.release();
      mayDecide.release();
    }
  });

  it("makes a retirement writer wait for consumption and observe its commit", async () => {
    const fixture = await makeConsumptionFixture();
    const consumer = await env.session("held replacement consumption");
    const retirement = await env.session("replacement retirement observer");
    const settled = barrier();
    const release = barrier();

    const consumption = consumer.db.transaction(async (tx) => {
      const consumed = await settleInitialAssignmentConsumptionWithWriter(
        tx,
        fixture.notificationId,
        {
          taskId: fixture.replacementId,
          agentId: fixture.agentId,
          executionGeneration: 0,
        },
      );
      settled.release();
      await release.wait;
      return consumed;
    });
    await settled.wait;
    const retirementRead = retirement.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.replacementId))
        .for("update");
      const [replacement] = await tx
        .select({ handedOffAt: tasks.initialAssignmentHandedOffAt })
        .from(tasks)
        .where(eq(tasks.id, fixture.replacementId));
      return replacement?.handedOffAt ?? null;
    });
    expect(await env.waitUntilBlocked(retirement)).toContain(consumer.pid);
    release.release();

    await expect(consumption).resolves.toBe(true);
    await expect(retirementRead).resolves.toBeInstanceOf(Date);
    const effects = await env.readCommitted<{ effect_kind: string }>(
      "SELECT effect_kind FROM task_effects WHERE task_id = $1 AND effect_kind = 'goal_child_replacement_retire'",
      [fixture.replacementId],
    );
    expect(effects).toEqual([{ effect_kind: "goal_child_replacement_retire" }]);
  });

  it("never finalizes retirement against an uncommitted last cleanup settlement", async () => {
    const fixture = await makeConsumptionFixture();
    await seeder.db.transaction((tx) =>
      settleInitialAssignmentConsumptionWithWriter(tx, fixture.notificationId, {
        taskId: fixture.replacementId,
        agentId: fixture.agentId,
        executionGeneration: 0,
      }),
    );
    const [retirement] = await seeder.db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, fixture.replacementId),
          eq(taskEffects.effectKind, "goal_child_replacement_retire"),
        ),
      );
    if (!retirement) throw new Error("replacement retirement effect missing");
    const firstSweep = await runEffectSweep(seeder.db, { effectIds: [retirement.id], limit: 1 });
    expect(firstSweep).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    const cleanup = await seeder.db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, fixture.childId),
          eq(taskEffects.effectKind, "worktree_cleanup"),
        ),
      );
    const lastCleanup = cleanup.at(-1);
    if (!lastCleanup) throw new Error("source retirement did not arm worktree cleanup");
    await seeder.query(
      `UPDATE task_effects
          SET state = 'succeeded', attempt_state = 'acked', lease_token = NULL,
              lease_expires_at = NULL, last_error = NULL, updated_at = now()
        WHERE task_id = $1
          AND ((effect_kind = 'worktree_cleanup' AND id <> $2)
            OR effect_kind = 'db_repair')`,
      [fixture.childId, lastCleanup.id],
    );
    const cleanupLeaseToken = crypto.randomUUID();
    await seeder.query(
      `UPDATE task_effects
          SET state = 'leased', attempt_state = 'claimed', lease_token = $2,
              lease_expires_at = now() + interval '1 minute', updated_at = now()
        WHERE id = $1`,
      [lastCleanup.id, cleanupLeaseToken],
    );
    await seeder.query(
      "UPDATE task_effects SET available_at = now() WHERE id = $1 AND state = 'pending'",
      [retirement.id],
    );
    const cleanupWriter = await env.session("last replacement cleanup settlement");
    const finalizer = await env.session("replacement retirement finalizer");
    const cleanupSettled = barrier();
    const allowCleanupCommit = barrier();
    const cleanupSettlement = cleanupWriter.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.childId))
        .for("update");
      const result = await completeEffect(tx, {
        id: lastCleanup.id,
        leaseToken: cleanupLeaseToken,
      });
      cleanupSettled.release();
      await allowCleanupCommit.wait;
      return result;
    });
    await cleanupSettled.wait;
    const racedSweep = runEffectSweep(finalizer.db, {
      effectIds: [retirement.id],
      limit: 1,
      now: await effectRetryClock(seeder.db, { effectIds: [retirement.id] }),
    });
    expect(await env.waitUntilBlocked(finalizer)).toContain(cleanupWriter.pid);
    const [beforeCommit] = await env.readCommitted<{ state: string }>(
      "SELECT state FROM task_effects WHERE id = $1",
      [retirement.id],
    );
    expect(beforeCommit?.state).toBe("leased");
    allowCleanupCommit.release();
    await expect(cleanupSettlement).resolves.toMatchObject({ outcome: "applied" });
    const settled = await racedSweep;
    expect(settled).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    const [afterCommit] = await env.readCommitted<{ state: string }>(
      "SELECT state FROM task_effects WHERE id = $1",
      [retirement.id],
    );
    expect(afterCommit?.state).toBe("succeeded");
  });

  it("serializes source finding decisions behind replacement admission without a deadlock", async () => {
    const source = await makeSource();
    const creator = await env.session("replacement finding creator");
    const decider = await env.session("replacement finding decider");
    const locked = barrier();
    const release = barrier();
    const creation = mcpCreateGoalChild(
      creator.db,
      source.session,
      {
        user_managed: false,
        title: "Finding race replacement",
        assignment: "Carry the resolved finding",
        workflow: "W",
        from_result: source.result.attempt_ref,
      },
      {
        afterSharedLocks: async () => {
          locked.release();
          await release.wait;
        },
      },
    );
    await locked.wait;
    const decision = decideFinding(decider.db, {
      findingId: source.findingId,
      commandId: `late-source-decision:${ulid()}`,
      actor: { kind: "user", userId: source.scaffold.userId },
      decision: "answer",
      authorizedChange: "Late decision must not overtake the carry.",
    });
    expect(await env.waitUntilBlocked(decider)).toContain(creator.pid);
    release.release();

    const [created, decided] = await Promise.allSettled([creation, decision]);
    expect(created.status).toBe("fulfilled");
    expect(decided.status).toBe("rejected");
    for (const result of [created, decided]) expectNotDeadlock(result);
    if (created.status !== "fulfilled") throw created.reason;
    const [finding] = await env.readCommitted<{ carried_to_task_id: string | null }>(
      "SELECT carried_to_task_id FROM validation_findings WHERE id = $1",
      [source.findingId],
    );
    expect(finding?.carried_to_task_id).toBe(created.value.taskDbId);
  });

  it("checks the committed source runtime after a concurrent repin", async () => {
    const source = await makeSource();
    const replacement = await createReplacement(seeder, source, `repin-${ulid()}`);
    const { runtimeId: otherRuntimeId } = await createTestRuntime(seeder.db, {
      accountId: source.scaffold.accountId,
    });
    const repinner = await env.session("replacement source repinner");
    const starter = await env.session("replacement source checker");
    await repinner.query("BEGIN");
    await repinner.query("UPDATE tasks SET runtime_id = $1 WHERE id = $2", [
      otherRuntimeId,
      source.childId,
    ]);
    const dispatch = startCanonicalChild(starter.db, {
      taskId: replacement.taskDbId,
      runtimeId: source.runtimeId,
    });
    const dispatchSettled = Promise.allSettled([dispatch]);
    expect(await env.waitUntilBlocked(starter)).toContain(repinner.pid);
    await repinner.query("COMMIT");

    const [dispatchResult] = await dispatchSettled;
    expect(dispatchResult.status).toBe("rejected");
    if (dispatchResult.status !== "rejected") throw new Error("expected stale source runtime");
    expect(String(dispatchResult.reason)).toMatch(
      /source task is not pinned to the dispatch runtime/i,
    );
    const [state] = await env.readCommitted<{ phase: string }>(
      "SELECT phase FROM task_states WHERE task_id = $1",
      [replacement.taskDbId],
    );
    expect(state?.phase).toBe("setup");
  });

  function acceptanceInput(source: SourceFixture) {
    return {
      task_id: source.childRef,
      attempt_ref: source.result.attempt_ref,
      owner_ref: source.result.owner_ref,
      merge_commit_sha: "b".repeat(40),
      expected_goal_task_id: formatTaskRef(source.scaffold.projectSlug, 1),
    };
  }

  async function fakeFreeze(
    db: AppDb,
    input: Parameters<NonNullable<AcceptResultHooks["freezeWriter"]>>[0],
  ) {
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
    if (!coordinator) throw new Error("source coordinator missing");
    const freezeToken = `replacement-lock-test:${input.reviewOwner.id}`;
    await db
      .update(agents)
      .set({
        state: "unknown",
        goalAcceptanceFreezeToken: freezeToken,
        goalAcceptanceFreezeStopConfirmedAt: new Date(),
      })
      .where(eq(agents.id, coordinator.id));
    return {
      coordinatorAgentId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
      branch: coordinator.branchName,
      freezeToken,
    };
  }

  it.each([1, 2, 3, 4, 5])(
    "does not deadlock with acceptance parked in its preflight, attempt %i",
    async () => {
      const source = await makeSource();
      const holder = await env.session("acceptance attempt holder");
      const accepter = await env.session("replacement acceptance preflight");
      const creator = await env.session("replacement behind acceptance preflight");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM result_attempts WHERE id = $1 FOR UPDATE", [
        source.result.attempt_id,
      ]);
      let authority: GoalReviewAuthority | null = null;
      const acceptance = mcpAcceptResult(
        accepter.db,
        source.session,
        acceptanceInput(source),
        { commandId: `acceptance-preflight:${ulid()}` },
        {
          freezeWriter: async (input) => {
            authority = input.goalReviewAuthority;
            return fakeFreeze(accepter.db, input);
          },
          verifyResultLineage: async ({ mergeSha, writerFreeze }) => {
            if (!authority) throw new Error("acceptance authority missing");
            const branchFence = await recordGoalChildBranchHead(accepter.db, {
              taskId: source.childId,
              projectId: source.scaffold.projectId,
              coordinatorAgentId: writerFreeze.coordinatorAgentId,
              executionGeneration: writerFreeze.executionGeneration,
              branch: writerFreeze.branch,
              headSha: "a".repeat(40),
              freezeToken: writerFreeze.freezeToken,
              goalReviewAuthority: authority,
            });
            return { acceptedHeadSha: "a".repeat(40), mergeSha, branchFence };
          },
        },
      );
      expect(await env.waitUntilBlocked(accepter)).toContain(holder.pid);
      const creation = createReplacement(creator, source, `preflight-${ulid()}`);
      expect(await env.waitUntilBlocked(creator)).toContain(accepter.pid);
      await holder.query("COMMIT");

      const outcomes = await Promise.allSettled([acceptance, creation]);
      for (const result of outcomes) expectNotDeadlock(result);
      expect(outcomes.some((result) => result.status === "fulfilled")).toBe(true);
    },
  );

  it("does not deadlock with writer freeze parked at the entity mutation boundary", async () => {
    const source = await makeSource();
    const freezer = await env.session("replacement writer freezer");
    const creator = await env.session("replacement behind writer freeze");
    const cardHolder = await env.session("replacement freeze card holder");
    const [coordinator] = await seeder.db
      .select()
      .from(agents)
      .where(and(eq(agents.taskId, source.childId), eq(agents.wireName, "coordinator")));
    if (!coordinator) throw new Error("source coordinator missing");
    await seeder.db
      .update(agents)
      .set({
        state: "working",
        pid: 7101,
        runtimeId: source.runtimeId,
        executionGeneration: 0,
        turnIncarnationId: crypto.randomUUID(),
      })
      .where(eq(agents.id, coordinator.id));
    await seedAgentLifecycleProjection(seeder.db, coordinator.id);
    const [goalie] = await seeder.db
      .select({
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.id, source.session.agentId));
    if (!goalie) throw new Error("goalie owner missing");
    await cardHolder.query("BEGIN");
    await cardHolder.query(
      "SELECT seq FROM project_task_card_counters WHERE project_id = $1 FOR UPDATE",
      [source.scaffold.projectId],
    );
    const freeze = freezeGoalChildWriter(
      freezer.db,
      {
        taskId: source.childId,
        projectId: source.scaffold.projectId,
        reviewOwner: { kind: "result_attempt", id: source.result.attempt_id },
        goalReviewAuthority: {
          goalTaskId: source.scaffold.taskId,
          goalieAgentId: source.session.agentId,
          ...goalie,
          resultId: source.result.result_id,
          attemptId: source.result.attempt_id,
        },
      },
      { exitWaitMs: 0 },
    );
    expect(await env.waitUntilBlocked(freezer)).toContain(cardHolder.pid);
    const creation = createReplacement(creator, source, `freeze-${ulid()}`);
    expect(await env.waitUntilBlocked(creator)).toContain(freezer.pid);
    await cardHolder.query("COMMIT");

    const outcomes = await Promise.allSettled([freeze, creation]);
    for (const result of outcomes) expectNotDeadlock(result);
    expect(outcomes[0].status).toBe("rejected");
    if (outcomes[0].status !== "rejected") throw new Error("expected unconfirmed fake stop");
    expect(String(outcomes[0].reason)).toContain("writer stop is not confirmed");
    expect(outcomes[1].status).toBe("fulfilled");
  });

  it("does not deadlock with branch-head recording parked after the parent locks", async () => {
    const source = await makeSource();
    const recorder = await env.session("replacement branch recorder");
    const creator = await env.session("replacement behind branch recorder");
    const childHolder = await env.session("replacement branch child holder");
    const authority: GoalReviewAuthority = {
      goalTaskId: source.scaffold.taskId,
      goalieAgentId: source.session.agentId,
      executionGeneration: source.session.executionGeneration,
      spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      resultId: source.result.result_id,
      attemptId: source.result.attempt_id,
    };
    const writerFreeze = await fakeFreeze(seeder.db, {
      taskId: source.childId,
      projectId: source.scaffold.projectId,
      reviewOwner: { kind: "result_attempt", id: source.result.attempt_id },
      goalReviewAuthority: authority,
    });
    await childHolder.query("BEGIN");
    await childHolder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [source.childId]);
    const recording = recordGoalChildBranchHead(recorder.db, {
      taskId: source.childId,
      projectId: source.scaffold.projectId,
      coordinatorAgentId: writerFreeze.coordinatorAgentId,
      executionGeneration: writerFreeze.executionGeneration,
      branch: writerFreeze.branch,
      headSha: "a".repeat(40),
      freezeToken: writerFreeze.freezeToken,
      goalReviewAuthority: authority,
    });
    expect(await env.waitUntilBlocked(recorder)).toContain(childHolder.pid);
    const creation = createReplacement(creator, source, `branch-${ulid()}`);
    expect(await env.waitUntilBlocked(creator)).toContain(recorder.pid);
    await childHolder.query("COMMIT");

    const outcomes = await Promise.allSettled([recording, creation]);
    for (const result of outcomes) expectNotDeadlock(result);
    expect(outcomes.every((result) => result.status === "fulfilled")).toBe(true);
  });

  it("does not deadlock with concurrent source cancellation", async () => {
    const source = await makeSource();
    const creator = await env.session("replacement before cancellation");
    const canceller = await env.session("replacement source canceller");
    await seeder.db
      .update(agents)
      .set({ state: "errored", pid: null, retryNotBefore: null })
      .where(and(eq(agents.taskId, source.childId), eq(agents.wireName, "coordinator")));
    const [sourceCoordinator] = await seeder.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, source.childId), eq(agents.wireName, "coordinator")));
    if (!sourceCoordinator) throw new Error("source cancellation coordinator missing");
    await seedAgentLifecycleProjection(seeder.db, sourceCoordinator.id);
    const locked = barrier();
    const release = barrier();
    const creation = mcpCreateGoalChild(
      creator.db,
      source.session,
      {
        user_managed: false,
        title: "Replacement before source cancel",
        assignment: "Carry the source work before retirement",
        workflow: "W",
        from_result: source.result.attempt_ref,
      },
      {
        afterSharedLocks: async () => {
          locked.release();
          await release.wait;
        },
      },
    );
    await locked.wait;
    const cancellation = mcpCancelGoalChild(
      canceller.db,
      source.session,
      { task_id: source.childRef },
      { commandId: `cancel-source:${ulid()}` },
    );
    expect(await env.waitUntilBlocked(canceller)).toContain(creator.pid);
    release.release();

    const outcomes = await Promise.allSettled([creation, cancellation]);
    for (const result of outcomes) expectNotDeadlock(result);
    expect(outcomes[0].status).toBe("fulfilled");
    expect(outcomes[1].status).toBe("rejected");
    if (outcomes[1].status !== "rejected") throw new Error("expected premature cancel refusal");
    expect(String(outcomes[1].reason)).toContain("replacement_retirement_assignment_unconsumed");
  });

  it("consumes a delivered replacement assignment only once", async () => {
    const fixture = await makeConsumptionFixture();
    const consumer = await env.session("replacement delivered consumer");
    await consumer.query(
      `UPDATE pending_agent_inputs
          SET dispatch_claimed_at = now(),
              delivery_attempt_id = $3,
              sent_spawn_incarnation_id = $2
        WHERE id = $1`,
      [fixture.pendingId, fixture.spawnIncarnationId, fixture.deliveryAttemptId],
    );
    const identity = {
      agentId: fixture.agentId,
      executionGeneration: 0,
      spawnIncarnationId: fixture.spawnIncarnationId,
      deliveryAttemptId: fixture.deliveryAttemptId,
    };
    await expect(consumeDeliveredInput(consumer.db, identity)).resolves.toBe(true);
    await expect(consumeDeliveredInput(consumer.db, identity)).resolves.toBe(false);
    const [row] = await env.readCommitted<{ consumed_at: Date | null; effects: string }>(
      `SELECT t.initial_assignment_handed_off_at AS consumed_at,
              (SELECT count(*)::text FROM task_effects e
                WHERE e.task_id = t.id
                  AND e.effect_kind = 'goal_child_replacement_retire') AS effects
         FROM tasks t
        WHERE t.id = $1`,
      [fixture.replacementId],
    );
    expect(row?.consumed_at).toBeInstanceOf(Date);
    expect(row?.effects).toBe("1");
  });
});
