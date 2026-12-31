import { fixtureCodePin } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  expectProducedNotification,
  raiseTestNotification,
  notificationRow,
  subscribeTestNotifications,
} from "../helpers/notifications";
import { must } from "../helpers/assert";
/** Validation effort gates use real owner writes and mocked runtime delivery. */
import { actionCredentials, validationCredentials } from "../helpers/action-envelope";
import {
  decideOpenFindingsAsCoordinator,
  seedValidationRound,
} from "../helpers/validation-v2-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFixtureGitProbe, seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  ownerNotificationIntents,
  findingDecisions,
  pendingAgentInputs,
  plans,
  projects,
  resultAttempts,
  runtimes,
  resultValidationLinks,
  roles,
  taskResults,
  tasks,
  taskEffects,
  taskStates,
  validationRounds,
  userNotifications,
  todos,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  createValidatorTopology,
  scaffoldTask,
  buildMcpSession,
  makeWorkerValidator,
  spendCoordinatorReviewDream,
  addWorkerRole,
  type ScaffoldResult,
  type ScaffoldOpts,
} from "../helpers/fixtures";
import {
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import {
  cancelRound,
  openRound,
  promoteDeferredValidationPasses,
  settleRoundIfTerminal,
  terminalizeValidationReservationsForRuntimesInTransaction,
} from "@/server/engine/validation-rounds";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import type { TestDb } from "../helpers/db";

const runtimeAuthority = {
  current: null as import("@/server/runtime/session-authority").SessionAuthority | null,
};

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  markRuntimeUnready,
  runtimeHasCapability,
  type LocalReadySession,
} from "@/server/runtime/connection";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { respawnAgent } from "@/server/engine/lifecycle";
import { resultAttemptReviewHeadSha } from "@/server/engine/validation-review-checkout";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  acceptCommandWithAck,
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import {
  answerResultProbe,
  connectResultProbeRuntime,
  legacyWorktreeStatus,
} from "../helpers/result-probe-runtime";
import { mcpSubmitPlan as mcpSubmitPlanRaw, recordPlanApproval } from "@/server/engine/plan";
import { recordPlanValidationUnavailable } from "@/server/engine/plan-validation";
import { resolveTaskState } from "@/server/task-state/resolve";
import { completeValidationPass, failRunningValidationsForAgent } from "@/server/engine/validation";
import {
  assertFindingDecisionsSettled,
  decideFinding,
  openFindingsForTask,
  partitionFindingsByOwnerWait,
  reportFinding,
  updateFinding,
} from "@/server/engine/findings";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { loadSubmissionOutlook } from "@/server/engine/submission-outlook";
import { formatSubmissionOutlook } from "@/server/engine/messages";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import { okJson, type RunMutationTool, type RunTool } from "@/server/mcp/register-tools";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { EFFECT_HANDLERS, type EffectHandlerRegistry } from "@/server/task-state/effects/routing";
import { readTaskStatus } from "../helpers/task-lifecycle";
import {
  activeAgentsSignal,
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
  TEST_STREAM_EPOCH,
  testSignalContext,
} from "../helpers/runtime-signal";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { runQuiescenceForTask } from "../helpers/quiescence-job";
import { submitResult } from "@/server/engine/results/service";
import { ensureResultAttemptValidation } from "@/server/engine/results/validation";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { openDeferredResultValidationRound } from "@/server/engine/results/deferred-validation";
import { taskOwesDeferredResultRound } from "@/server/engine/results/deferred-round-state";
import { resultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import {
  acceptResultAttempt,
  maybeAutoAcceptResultAttempt,
  requestResultChangesAs,
} from "@/server/engine/results/review";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
const commandWithAck = checkedSpyOn(runtimeConnection, "sendCommandWithAck");

/** The live `finding_decision` attention input the status dot reads. */
async function findingDecisionNeeded(db: TestDb, taskId: string): Promise<boolean | undefined> {
  const result = await db.transaction((tx) =>
    recomputeTaskEntityFields(tx, taskId, {
      entityFields: ["findingDecisionNeeded"],
      internalFields: [],
    }),
  );
  return result?.entity.findingDecisionNeeded;
}

async function findingRow(db: TestDb, findingId: string) {
  const [row] = await db
    .select()
    .from(validationFindings)
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  if (!row) throw new Error(`finding ${findingId} missing`);
  return row;
}

async function explicitPlanApprovalCredentials(db: TestDb, taskId: string) {
  const state = await resolveTaskState(db, taskId);
  if (!state?.currentPlanId) throw new Error("current plan missing");
  return {
    action: {
      kind: "approve_plan" as const,
      ownerKind: "plan" as const,
      ownerId: state.currentPlanId,
    },
    commandId: ulid(),
  };
}

/** Call the coordinator's `finding_decision` MCP tool and return its receipt data. */
async function coordinatorFindingDecision(
  db: TestDb,
  s: ScaffoldResult,
  input: { ref: string; decision: "fixed" | "wont_fix"; comment?: string },
): Promise<Record<string, string>> {
  type Handler = (
    input: object,
    extra: { requestId: string },
  ) => Promise<{ content: { text?: string }[] }>;
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _meta: object, handler: Handler) {
      handlers.set(name, handler);
    },
  } as object as Parameters<typeof registerCoordinatorTools>[0];
  const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as never);
  const runMutation: RunMutationTool = async (_name, _input, fn) => okJson((await fn(db)) as never);
  registerCoordinatorTools(server, db, buildMcpSession(s, "coordinator"), runTool, runMutation);
  const tool = handlers.get("finding_decision");
  if (!tool) throw new Error("finding_decision tool missing");
  const result = await tool(input, { requestId: `decision:${input.ref}` });
  return (JSON.parse(result.content[0]?.text ?? "null") as { data: Record<string, string> }).data;
}

/** Scaffold + attach a real runtime row so agent runtimeId FKs resolve. */
async function setup(db: TestDb, opts?: ScaffoldOpts): Promise<ScaffoldResult> {
  const s = await scaffoldTask(db, opts);
  await seedVerifiedGitTaskAgents(db, s);
  if (opts?.taskStatus === "planning") {
    await db
      .update(taskStates)
      .set({ phase: "plan", planGate: "authoring" })
      .where(eq(taskStates.taskId, s.taskId));
  } else if (opts?.taskStatus === "running") {
    await db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, s.taskId));
  }
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  // An asleep runtime is placeable, so a later round can birth its validator.
  await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
  await db
    .update(agents)
    .set({
      runtimeId,
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(eq(agents.taskId, s.taskId));
  return s;
}

beforeEach(async () => {
  await mockFixtureGitProbe();
  process.env.VITEST = "true";
  runtimeAuthority.current = null;
  vi.mocked(authorityForRuntime).mockImplementation((id) =>
    runtimeAuthority.current?.runtimeId === id ? runtimeAuthority.current : null,
  );
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  commandWithAck.mockReset().mockImplementation(acceptCommandWithAck);
  runtimeCommand.mockReset().mockImplementation(answerResultProbe(acceptRuntimeCommand));
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

async function setEffort(
  db: TestDb,
  taskId: string,
  effort: "off" | "light" | "medium" | "full",
): Promise<void> {
  await db.update(tasks).set({ validationEffort: effort }).where(eq(tasks.id, taskId));
}

async function loadTask(db: TestDb, taskId: string) {
  return (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
}
async function latestPlan(db: TestDb, taskId: string) {
  const rows = await db
    .select()
    .from(plans)
    .where(eq(plans.taskId, taskId))
    .orderBy(plans.createdAt);
  return rows[rows.length - 1];
}
async function validationsOfKind(db: TestDb, taskId: string, kind: "plan" | "result") {
  return db
    .select()
    .from(validations)
    .where(and(eq(validations.taskId, taskId), eq(validations.kind, kind)));
}

/**
 * These tests are about the effort budget, so they answer the findings the way
 * a working coordinator would and get on with it. The refusal itself has its
 * own tests.
 */
async function mcpSubmitPlan(
  db: TestDb,
  session: Parameters<typeof mcpSubmitPlanRaw>[1],
  content: string,
  opts?: Parameters<typeof mcpSubmitPlanRaw>[3],
) {
  await decideOpenFindingsAsCoordinator(db, {
    taskId: session.taskId,
    kind: "plan",
    coordinatorAgentId: session.agentId,
  });
  const result = await mcpSubmitPlanRaw(db, session, content, opts);
  await runEffectSweep(db, { kinds: ["automatic_validation_kick"] });
  return result;
}

const SUBMITTED_SHA = "a".repeat(40);

async function submitExactResult(
  db: TestDb,
  s: ScaffoldResult,
  commandId: string,
  options: { reviewDreamOwed?: boolean; leaveFindingsUndecided?: boolean } = {},
) {
  await connectResultProbeRuntime(db, s.coordinator.id);
  if (!options.leaveFindingsUndecided)
    await decideOpenFindingsAsCoordinator(db, {
      taskId: s.taskId,
      kind: "result",
      coordinatorAgentId: s.coordinator.id,
    });
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, s.taskId)),
    id: ulid(),
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "commit",
    title: "Submitted head",
    refData: { branch: "b1", sha: SUBMITTED_SHA, message: "Submitted head" },
  });
  if (!options.reviewDreamOwed) await spendCoordinatorReviewDream(db, s);
  return submitResult(
    db,
    {
      taskId: s.taskId,
      projectId: s.projectId,
      coordinatorAgentId: s.coordinator.id,
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
    },
    { commandId, summary: "Submitted output", include: [] },
  );
}

interface Item {
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  title: string;
  detail?: string;
  path?: string;
  needsDecision?: boolean;
  proposal?: string;
}

/**
 * Report the task's running validation pass of `kind` as the validator
 * instance it runs on, via the engine entry point the MCP
 * `submit_validation_result` tool wraps.
 */
async function reportValidation(
  db: TestDb,
  s: ScaffoldResult,
  kind: "plan" | "result",
  items: Item[],
) {
  await confirmRecycleStops(db);
  const running = (await validationsOfKind(db, s.taskId, kind)).filter(
    (validation) => validation.status === "running",
  );
  // A round carries a fresh review, or one re-verification per validator that
  // owns open findings. `items` are reported against the fresh pass, else the
  // newest instance's re-verification; the others resolve what they hold.
  const val =
    running.find((validation) => !validation.isReverification) ??
    running.toSorted((a, b) => (b.validatorAgentId ?? 0) - (a.validatorAgentId ?? 0))[0];
  if (!val?.assignmentTodoId) throw new Error("no running validation todo");
  const validator = await passValidator(db, val);
  const runningReverifications = running.filter(
    (validation) => validation.isReverification && validation.id !== val.id,
  );
  for (const reverify of runningReverifications) {
    const owner = await passValidator(db, reverify);
    const assigned = await db
      .select({ id: validationFindings.id })
      .from(validationFindings)
      .where(
        and(
          eq(validationFindings.reverifyValidationId, reverify.id),
          eq(validationFindings.status, "open"),
        ),
      );
    for (const finding of assigned) {
      await updateFinding(db, {
        findingId: finding.id,
        callerAgentId: owner.id,
        commandId: `auto-validation-resolved:${reverify.id}:${finding.id}`,
        outcome: "resolved",
      });
    }
    if (!reverify.assignmentTodoId) throw new Error("no re-verification todo");
    await completeValidationPass(db, {
      validationId: reverify.id,
      todoId: reverify.assignmentTodoId,
      summary: "Reported findings are resolved.",
      senderAgentId: owner.id,
      senderWire: owner.wireName,
      commandId: `auto-validation-complete:${reverify.id}`,
    });
  }
  // When the reporting pass is itself the re-verification, dispose of the
  // findings it was handed before it reports and completes below.
  if (val.isReverification) {
    const assigned = await db
      .select({ id: validationFindings.id })
      .from(validationFindings)
      .where(
        and(
          eq(validationFindings.reverifyValidationId, val.id),
          eq(validationFindings.status, "open"),
        ),
      );
    for (const finding of assigned) {
      await updateFinding(db, {
        findingId: finding.id,
        callerAgentId: validator.id,
        commandId: `auto-validation-resolved:${val.id}:${finding.id}`,
        outcome: "resolved",
      });
    }
  }
  await consumeDeliveredRows(db, s.taskId);
  for (const [index, item] of items.entries()) {
    await reportFinding(db, {
      validationId: val.id,
      callerAgentId: validator.id,
      commandId: `auto-validation-finding:${val.id}:${String(index)}`,
      ...item,
    });
  }
  const result = await completeValidationPass(db, {
    validationId: val.id,
    todoId: val.assignmentTodoId,
    summary: items.length === 0 ? "No findings." : `${String(items.length)} finding(s).`,
    senderAgentId: validator.id,
    senderWire: validator.wireName,
    commandId: `auto-validation-complete:${val.id}`,
  });
  await consumeDeliveredRows(db, s.taskId);
  return result;
}

/**
 * Each pass recycles its validator; a pass deferred behind that stop runs once
 * the stop confirms. Confirm every armed recycle as the stop's confirmation
 * would: the next generation, its process gone, the deferred passes promoted.
 */
async function confirmRecycleStops(db: TestDb): Promise<void> {
  const armed = await db
    .select()
    .from(agents)
    .where(
      and(isNotNull(agents.validatorRecycleToken), isNull(agents.validatorRecycleStopConfirmedAt)),
    );
  for (const agent of armed) {
    await db
      .update(agents)
      .set({
        executionGeneration: agent.executionGeneration + 1,
        validatorRecycleStopConfirmedAt: new Date(),
        state: "unknown",
        pid: null,
      })
      .where(eq(agents.id, agent.id));
    await promoteDeferredValidationPasses(db, agent.id);
  }
}

/** The validator instance a pass runs on. */
async function passValidator(
  db: TestDb,
  pass: { validatorAgentId: number | null },
): Promise<{ id: number; wireName: string }> {
  const [agent] = await db
    .select({ id: agents.id, wireName: agents.wireName })
    .from(agents)
    .where(eq(agents.id, pass.validatorAgentId ?? -1));
  if (!agent) throw new Error("pass has no validator");
  return agent;
}

async function consumeDeliveredRows(db: TestDb, taskId: string): Promise<void> {
  const rows = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId));
  for (const row of rows) {
    if (row.deliveryAttemptId === null || row.sentSpawnIncarnationId === null) {
      continue;
    }
    expect(
      await consumeDeliveredInput(db, {
        agentId: row.targetAgentId,
        executionGeneration: 0,
        spawnIncarnationId: row.sentSpawnIncarnationId,
        deliveryAttemptId: row.deliveryAttemptId,
      }),
    ).toBe(true);
  }
}

function buildCtx(db: TestDb, s: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "sess",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 8.64e7),
        token: "t",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "t",
        email: "t@t.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/** Flush the runInBackground notify chain after a non-held plan submit. */
async function flushBackground(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/* ————————————————————————————————————————— Plan gate ————————————————————— */

describe("plan gate", () => {
  it("replays a system plan approval with absent browser metadata without owner writes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, { taskStatus: "planning", requirePlanApproval: true });
      const plan = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Approve once");
      const input = { taskId: s.taskId, planId: plan.planId, userId: s.userId };
      await recordPlanApproval(db, input);
      const before = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const [taskBefore] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      await recordPlanApproval(db, input);
      expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(before);
      const [taskAfter] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(taskAfter?.cardChangeSeq).toBe(taskBefore?.cardChangeSeq);
      expect(before.filter((event) => event.eventType === "PlanApproved")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the validator session and arms one exact recycle stop after its pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("validator worker missing");
      await makeWorkerValidator(db, s.workerRoleId);
      await db.update(projects).set({ validatorMaxTodos: 1 }).where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ sessionId: "validator-session", sessionStartedAt: new Date(0) })
        .where(eq(agents.id, s.worker.id));
      await seedAgentLifecycleProjection(db, s.worker.id);
      await setEffort(db, s.taskId, "light");

      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Recycle validator");
      await reportValidation(db, s, "plan", []);

      const [validator] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
      expect(validator).toMatchObject({
        state: "unknown",
        sessionId: "validator-session",
        validatorRecycleStopConfirmedAt: null,
      });
      expect(validator?.validatorRecycleToken).toBe(
        `validator:${String(s.worker.id)}:recycle:${String(validator?.executionGeneration)}`,
      );
      const stops = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.agentId, String(s.worker.id)),
          ),
        );
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({
        runtimeId: validator?.runtimeId,
        executionGeneration: validator?.executionGeneration,
        spawnIncarnationId: validator?.turnIncarnationId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("durably recovers a submit commit before its automatic validation kick", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      const session = buildMcpSession(s, "coordinator");
      const commandId = "automatic-validation-crash-replay";

      const first = await mcpSubmitPlanRaw(db, session, "Crash-safe plan", { commandId });
      expect(first.note).toMatch(/validation in progress/i);
      expect(await validationsOfKind(db, s.taskId, "plan")).toHaveLength(1);
      const armed = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "automatic_validation_kick"),
          ),
        );
      expect(armed).toHaveLength(1);
      expect(armed[0]).toMatchObject({ state: "pending", target: first.planId });

      const replay = await mcpSubmitPlanRaw(db, session, "Crash-safe plan", { commandId });
      expect(replay).toMatchObject({ planId: first.planId, note: first.note });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "automatic_validation_kick")),
      ).toHaveLength(1);
      const armedEffect = armed[0];
      if (armedEffect === undefined) throw new Error("expected automatic validation kick");

      // Simulate a crash after the kick's validation transaction committed
      // but before the dispatcher acknowledged the effect row. The retry sees
      // the exact active validation and succeeds without creating a second.
      const automaticValidationKick = (EFFECT_HANDLERS as Partial<EffectHandlerRegistry>)
        .automatic_validation_kick;
      if (!automaticValidationKick) throw new Error("automatic validation handler is not routed");
      await expect(automaticValidationKick(armedEffect, { db })).resolves.toEqual({
        outcome: "succeeded",
      });
      expect(await validationsOfKind(db, s.taskId, "plan")).toHaveLength(1);
      const swept = await runEffectSweep(db, { kinds: ["automatic_validation_kick"] });
      expect(swept).toMatchObject({ claimed: 1, completed: 1 });
      const passes = await validationsOfKind(db, s.taskId, "plan");
      expect(passes).toHaveLength(1);
      expect(passes[0]).toMatchObject({ automatic: true, planId: first.planId, status: "running" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records safe failure copy when a connected validator rejects its assignment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      const validator = await liveValidatorOnConnectedRuntime(db, s);
      await setEffort(db, s.taskId, "light");
      const written = vi.fn();
      const ackError = "validator assignment targets a stale generation";
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, () => {
          written(args[1]);
        });
        throw new CommandAckRejectedError(String(args[4]), ackError);
      });
      await mcpSubmitPlanRaw(db, buildMcpSession(s, "coordinator"), "Rejected assignment");

      // Submission returns at the assignment's frame; the rejected ACK settles
      // in background work, which closes the pass with safe copy.
      expect(await runEffectSweep(db, { kinds: ["automatic_validation_kick"] })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      await flushBackgroundWork();

      expect(written).toHaveBeenCalledWith(
        expect.objectContaining({ type: "SendInput", agentId: String(validator.id) }),
      );
      const [pass] = await validationsOfKind(db, s.taskId, "plan");
      expect(pass).toMatchObject({
        status: "errored",
        unavailableReason:
          "Validation could not be dispatched. Retry when a validator is available.",
      });
      expect(JSON.stringify(pass)).not.toContain(ackError);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("masks exception names and messages for validation dispatch failures", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      const validator = await liveValidatorOnConnectedRuntime(db, s);
      await setEffort(db, s.taskId, "light");
      const written = vi.fn();
      const errorMessage = "validator assignment dispatch failed";
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, () => {
          written(args[1]);
        });
        throw new TypeError(errorMessage);
      });
      await mcpSubmitPlanRaw(db, buildMcpSession(s, "coordinator"), "Failed assignment");

      expect(await runEffectSweep(db, { kinds: ["automatic_validation_kick"] })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      await flushBackgroundWork();

      expect(written).toHaveBeenCalledWith(
        expect.objectContaining({ type: "SendInput", agentId: String(validator.id) }),
      );
      const [pass] = await validationsOfKind(db, s.taskId, "plan");
      expect(pass).toMatchObject({
        status: "errored",
        unavailableReason:
          "Validation could not be dispatched. Retry when a validator is available.",
      });
      expect(JSON.stringify(pass)).not.toContain(errorMessage);
      expect(JSON.stringify(pass)).not.toContain("TypeError");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: validation-rounds auto approval, requirePlanApproval=false holds pending and auto-approves on PASS", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      expect(res.approval_status).toBe("pending");
      expect(res.note).toMatch(/validation in progress/i);
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");

      const running = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (v) => v.status === "running",
      );
      expect(running.length).toBe(1);
      expect(running[0]?.automatic).toBe(true);
      expect(running[0]?.attempt).toBe(1);
      expect(running[0]?.planId).toBe(res.planId);

      // The planApproval push is WITHHELD while the gate holds.
      await flushBackground();
      expect(
        (
          await db
            .select()
            .from(userNotifications)
            .where(
              and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
            )
        ).some((n) => n.category === "planApproval"),
      ).toBe(false);

      const automaticCard = await raiseTestNotification(db, s, {
        category: "planApproval",
        subjectRef: `plan:${res.planId}`,
      });
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(coordinator).toBeDefined();
      await db
        .update(agents)
        .set({
          autoStartCount: 30,
          state: "errored",
          pid: null,
          errorType: "restart_loop",
        })
        .where(eq(agents.id, s.coordinator.id));
      await reportValidation(db, s, "plan", []);

      const [fenced] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(fenced).toMatchObject({
        state: "errored",
        autoStartCount: 30,
        errorType: "restart_loop",
        executionGeneration: coordinator?.executionGeneration,
      });
      expect((await notificationRow(db, automaticCard.id)).state).toBe("resolved");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("running");
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("approved");
      // Autonomous approver: the control plane approved it — the user was
      // never asked, so no planApproval push ever fired.
      expect(
        (
          await db
            .select()
            .from(userNotifications)
            .where(
              and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
            )
        ).some((n) => n.category === "planApproval"),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("producer matrix: validation completion, requirePlanApproval=true: PASS leaves the plan pending, sends the withheld push, and approvePlan then succeeds", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      expect(res.approval_status).toBe("pending");
      await flushBackground();
      expect(
        (
          await db
            .select()
            .from(userNotifications)
            .where(
              and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
            )
        ).some((n) => n.category === "planApproval"),
      ).toBe(false);

      await reportValidation(db, s, "plan", []);

      // Not auto-approved (the user still owns approval) — but now approvable,
      // and the completion is what fires the "ready for approval" push.
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("pending");
      expect(
        (
          await db
            .select()
            .from(userNotifications)
            .where(
              and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
            )
        ).some((n) => n.category === "planApproval"),
      ).toBe(true);

      const completedCard = await expectProducedNotification(
        db,
        s,
        "planApproval",
        `plan:${res.planId}`,
      );
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const approval = await caller.approvePlan({
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "approve_plan")),
      });
      expect(approval).toMatchObject({
        ok: true,
        commandOutcome: { kind: "approvePlan", replayed: false, state: "accepted" },
      });
      expect(approval.commandOutcome.eventId).toBeTypeOf("string");
      expect(approval.commandOutcome.committedVersion).toBeTypeOf("number");
      expect((await notificationRow(db, completedCard.id)).state).toBe("resolved");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: validation-rounds FAIL rejects the plan and re-gates the resubmit within budget (medium effort)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");

      const first = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      expect(first.approval_status).toBe("pending");

      const rejectedCard = await raiseTestNotification(db, s, {
        category: "planApproval",
        subjectRef: `plan:${first.planId}`,
      });
      await reportValidation(db, s, "plan", [
        { severity: "MAJOR", title: "no migration path", path: "src/db.ts" },
      ]);

      expect((await notificationRow(db, rejectedCard.id)).state).toBe("resolved");
      // Plan rejected, task still planning, findings handed to the coordinator.
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
      // The revise-and-resubmit round is re-verification alone: that pass also
      // asks for the broader review, so no fresh pass is added beside it. It
      // runs on the finding's reporter once that validator's recycle confirms.
      const second = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
      expect(second.approval_status).toBe("pending");
      const [reporter] = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (v) => v.planId === first.planId,
      );
      const live = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (v) => v.status === "running" || v.status === "queued",
      );
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        status: "queued",
        isReverification: true,
        planId: second.planId,
        validatorAgentId: reporter?.validatorAgentId,
      });

      await reportValidation(db, s, "plan", []);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("approved");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("producer matrix: plan submission, releases the gate once the effort's completed-pass budget is exhausted (light = 1)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      // First submission: held + validated (FAIL → rejected). That single
      // completed pass exhausts the light budget.
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [{ severity: "BLOCKER", title: "unsound" }]);
      expect(
        (await validationsOfKind(db, s.taskId, "plan")).filter((v) => v.status === "completed")
          .length,
      ).toBe(1);

      // Resubmit: the gate releases — the plan takes the normal
      // require-approval rule (pending for the user) and NO new pass is kicked.
      const second = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
      expect(second.approval_status).toBe("pending");
      expect(second.note).toBeUndefined();
      expect(
        (await validationsOfKind(db, s.taskId, "plan")).filter((v) => v.status === "running")
          .length,
      ).toBe(0);
      await expectProducedNotification(db, s, "planApproval", `plan:${second.planId}`);
      await flushBackground();
      expect(
        (
          await db
            .select()
            .from(userNotifications)
            .where(
              and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
            )
        ).some((n) => n.category === "planApproval"),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not hold when no validator is available (errored validator and no runtime to birth one, or no validator role)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // ── variant: validator agent permanently errored and no placeable
      // runtime for a fresh instance → treated as absent
      {
        const s = await setup(db, {
          taskStatus: "planning",
          requirePlanApproval: false,
          coordinatorState: "idle",
          workerState: "errored",
          taskNumber: 1,
          taskSlug: "task-1",
        });
        await makeWorkerValidator(db, s.workerRoleId);
        await setEffort(db, s.taskId, "light");
        await db.update(runtimes).set({ status: "disconnected" });

        const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
        expect(res.approval_status).toBe("approved");
        expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("running");
        expect((await validationsOfKind(db, s.taskId, "plan")).length).toBe(0);
      }

      // ── variant: workflow without a validator role → normal require-approval rule
      {
        const s = await setup(db, {
          taskStatus: "planning",
          requirePlanApproval: true,
          coordinatorState: "idle",
          taskNumber: 2,
          taskSlug: "task-2",
        });
        await setEffort(db, s.taskId, "light");

        const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
        expect(res.approval_status).toBe("pending");
        expect((await validationsOfKind(db, s.taskId, "plan")).length).toBe(0);
        await flushBackground();
        expect(
          (
            await db
              .select()
              .from(userNotifications)
              .where(
                and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
              )
          ).some((n) => n.category === "planApproval"),
        ).toBe(true);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never gates a goal task even when an effort is set", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await updateTaskPolicy(db, s.taskId, { kind: "goal", validationEffort: "light" });

      const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      expect(res.approval_status).toBe("approved");
      expect((await validationsOfKind(db, s.taskId, "plan")).length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps goal Plan submit and resubmit manual-only with full effort", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await updateTaskPolicy(db, s.taskId, { kind: "goal", validationEffort: "full" });
      const session = buildMcpSession(s, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: s.taskId,
      });
      const first = await mcpSubmitPlan(db, session, "First goal Plan", {
        commandId: ulid(),
        currentPlanId: null,
      });
      expect(first.approval_status).toBe("pending");
      const second = await mcpSubmitPlan(db, session, "Revised goal Plan", {
        commandId: ulid(),
        currentPlanId: first.planId,
      });
      expect(second.approval_status).toBe("pending");
      expect(second.planId).not.toBe(first.planId);
      expect(await validationsOfKind(db, s.taskId, "plan")).toEqual([]);
      expect(
        await db.select().from(validationRounds).where(eq(validationRounds.taskId, s.taskId)),
      ).toEqual([]);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "plan",
        planGate: "awaiting_user",
        activePlanValidationRoundId: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("plan-gate is a no-op when validation effort is off", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        withWorker: false,
        coordinatorState: "idle",
      });
      const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      expect(res.approval_status).toBe("approved");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a budget failure whose payload does not match its round", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [{ severity: "BLOCKER", title: "unsound" }]);
      // Light does not arm one at all, so put the row there by hand and point
      // it at a round that is not the one it names.
      const [round] = await db
        .select({ id: validationRounds.id })
        .from(validationRounds)
        .where(eq(validationRounds.taskId, s.taskId));
      if (!round) throw new Error("settled round missing");
      const [state] = await db
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        effectKind: "validation_budget_failure",
        target: round.id,
        payload: {
          roundId: round.id,
          targetKind: "result",
          targetId: "not-this-target",
          kind: "result",
          findingIds: ["whatever"],
        },
        originKey: "test:mismatched-budget-failure",
        originCycle: state?.cycle ?? 0,
      });

      await runEffectSweep(db, { kinds: ["validation_budget_failure"] });
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
      // It was claimed and refused, not skipped: the assertion above would pass
      // on its own if the sweep never reached the row.
      const [attempted] = await db
        .select({ state: taskEffects.state, attempts: taskEffects.attempts })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "validation_budget_failure"),
          ),
        );
      expect(attempted?.attempts).toBeGreaterThan(0);
      expect(attempted?.state).not.toBe("succeeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a resubmission until every finding has an answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [
        { severity: "MAJOR", title: "no migration path" },
        { severity: "MINOR", title: "naming", needsDecision: true, proposal: "Rename it?" },
      ]);
      const open = await openFindingsForTask(db, s.taskId);
      const refs = await formatValidationFindingIds(
        db,
        open.map((finding) => finding.id),
      );
      const suggested = open.find((finding) => finding.lineageDecisionStatus === "suggested");
      if (!suggested) throw new Error("validator suggestion missing");
      const pendingRef = refs.get(suggested.id);

      // A validator's suggestion is the coordinator's to triage: until it
      // answers, both findings are undecided and no owner card exists.
      await expect(
        mcpSubmitPlanRaw(db, buildMcpSession(s, "coordinator"), "Plan B"),
      ).rejects.toThrow("submit_plan_undecided_findings:");
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "escalate-suggestion",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "needs_decision",
        comment: "Rename it?",
        options: ["Rename it.", "Keep the name."],
      });

      // The owner's question comes first: nothing the coordinator does clears
      // it, so the refusal names it alone.
      await expect(
        mcpSubmitPlanRaw(db, buildMcpSession(s, "coordinator"), "Plan B"),
      ).rejects.toThrow(`submit_plan_pending_finding_decisions:${pendingRef ?? ""}`);

      // Both halves are per kind. These two are plan work; a Result submitted
      // while they are open answers for Result findings only.
      await expect(
        assertFindingDecisionsSettled(db, { taskId: s.taskId, kind: "result" }),
      ).resolves.toBeUndefined();

      const pending = suggested;
      await decideFinding(db, {
        findingId: pending.id,
        commandId: "answer-pending",
        actor: { kind: "user", userId: s.userId },
        decision: "reject",
        comment: "Keep the name",
      });

      // Now the ordinary one, which is the coordinator's own to answer.
      const ordinary = open.find((finding) => finding.id !== pending.id);
      if (!ordinary) throw new Error("ordinary finding missing");
      await expect(
        mcpSubmitPlanRaw(db, buildMcpSession(s, "coordinator"), "Plan B"),
      ).rejects.toThrow(`submit_plan_undecided_findings:${refs.get(ordinary.id) ?? ""}`);

      await decideFinding(db, {
        findingId: ordinary.id,
        commandId: "answer-ordinary",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "wont_fix",
        comment: "The migration is handled by the framework",
      });
      await expect(
        mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B"),
      ).resolves.toMatchObject({ approval_status: "pending" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["plan", "result"] as const)(
    "holds a %s on MINOR advice until the coordinator decides it and resubmits",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db, {
          taskStatus: kind === "plan" ? "planning" : "running",
          requirePlanApproval: true,
          coordinatorState: "idle",
          workerState: "idle",
        });
        await makeWorkerValidator(db, s.workerRoleId);
        await setEffort(db, s.taskId, "medium");
        const session = buildMcpSession(s, "coordinator");
        const attemptState = async (attemptId: string) =>
          (
            await db
              .select({
                state: resultAttempts.state,
                standing: resultAttempts.validationStanding,
              })
              .from(resultAttempts)
              .where(eq(resultAttempts.id, attemptId))
          )[0];

        const first =
          kind === "plan"
            ? (await mcpSubmitPlan(db, session, "Plan A")).planId
            : (await submitExactResult(db, s, "minor-advice-first")).attemptId;
        await reportValidation(db, s, kind, [{ severity: "MINOR", title: "naming" }]);
        const [advice] = await openFindingsForTask(db, s.taskId);
        if (!advice) throw new Error("advice missing");
        const rejected = async () => {
          if (kind === "plan") {
            expect(await latestPlan(db, s.taskId)).toMatchObject({
              id: first,
              approvalStatus: "rejected",
            });
          } else {
            expect(await attemptState(first)).toEqual({
              state: "changes_requested",
              standing: "failed",
            });
          }
        };
        await rejected();
        expect(advice).toMatchObject({ severity: "MINOR", status: "open" });

        // Undecided advice refuses the resubmission like any finding.
        await expect(
          kind === "plan"
            ? mcpSubmitPlanRaw(db, session, "Plan B")
            : submitExactResult(db, s, "minor-advice-refused", { leaveFindingsUndecided: true }),
        ).rejects.toThrow(`submit_${kind}_undecided_findings:`);

        // The decision alone does not release the rejected target.
        await decideFinding(db, {
          findingId: advice.id,
          commandId: "fix-advice",
          actor: { kind: "coordinator", agentId: s.coordinator.id },
          decision: "fixed",
        });
        await rejected();

        // The resubmission's clean round releases it.
        if (kind === "plan") {
          const next = await mcpSubmitPlan(db, session, "Plan B");
          await reportValidation(db, s, kind, []);
          expect(await latestPlan(db, s.taskId)).toMatchObject({
            id: next.planId,
            approvalStatus: "pending",
          });
          await expectProducedNotification(db, s, "planApproval", `plan:${next.planId}`);
        } else {
          const next = await submitExactResult(db, s, "minor-advice-second");
          await reportValidation(db, s, kind, []);
          expect(await attemptState(next.attemptId)).toEqual({
            state: "submitted",
            standing: null,
          });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("a disputed MINOR suggestion never asks the owner, and approval retires the old revision's findings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [
        { severity: "MINOR", title: "access moved", needsDecision: true, proposal: "Keep it?" },
        { severity: "MINOR", title: "naming" },
      ]);
      const open = await openFindingsForTask(db, s.taskId);
      const escalated = open.find((finding) => finding.lineageDecisionStatus === "suggested");
      const advice = open.find((finding) => finding.lineageDecisionStatus !== "suggested");
      if (!escalated || !advice) throw new Error("expected a suggested and an advisory finding");
      // A suggestion holds the gate for the coordinator; it is no owner card.
      expect(await findingDecisionNeeded(db, s.taskId)).toBe(false);

      await decideFinding(db, {
        findingId: escalated.id,
        commandId: "dispute-escalated",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "wont_fix",
        comment: "The owner asked for this in the wireframe comments",
      });
      // The receipt of the last decision names the rejected Plan and the resubmission.
      const adviceRef = (await formatValidationFindingIds(db, [advice.id])).get(advice.id);
      if (!adviceRef) throw new Error("advice ref missing");
      const receipt = await coordinatorFindingDecision(db, s, {
        ref: adviceRef,
        decision: "fixed",
      });
      expect(receipt.decision).toBe("fixed");
      expect(receipt.guidance).toBe(
        "Your decision is recorded on the finding. A wont_fix on MINOR advice counts when the running round settles; otherwise a rejected Plan or Result stays rejected until you resubmit. next names where your Plan or Result stands and what to do.",
      );
      expect(receipt.next).toMatch(
        /^Plan unc:\/\/\S+ was rejected and stays that way until you resubmit;.* Next: submit_plan a revision with current_plan: unc:\/\/\S+\.$/,
      );
      // No owner attention. The round rejected the Plan, and nothing reviews
      // the dispute before a resubmission, so the next move is the coordinator's.
      expect(await findingDecisionNeeded(db, s.taskId)).toBe(false);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
      const partition = await partitionFindingsByOwnerWait(db, [escalated.id, advice.id]);
      expect(partition.actionable.map((finding) => finding.id)).toContain(escalated.id);
      const outlook = await loadSubmissionOutlook(db, { taskId: s.taskId, kind: "plan" });
      if (!outlook) throw new Error("plan outlook missing");
      expect(outlook).toMatchObject({ state: "rejected", pendingRefs: [], undecidedRefs: [] });
      expect(formatSubmissionOutlook(outlook)).toBe(
        `Plan ${outlook.targetRef} was rejected and stays that way until you resubmit; nothing reviews your finding decisions before that. Next: submit_plan a revision with current_plan: ${outlook.targetRef}.`,
      );

      const second = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
      const secondPasses = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (pass) => pass.planId === second.planId,
      );
      expect(secondPasses).toHaveLength(1);
      expect(secondPasses[0]?.isReverification).toBe(false);
      await reportValidation(db, s, "plan", []);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("pending");
      expect(await findingRow(db, escalated.id)).toMatchObject({
        status: "open",
        decision: "wont_fix",
      });
      expect((await findingRow(db, advice.id)).status).toBe("open");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const approval = await caller.approvePlan({
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "approve_plan")),
      });
      expect(approval).toMatchObject({
        ok: true,
        commandOutcome: { kind: "approvePlan", replayed: false, state: "accepted" },
      });
      expect(approval.commandOutcome.eventId).toBeTypeOf("string");
      expect(approval.commandOutcome.committedVersion).toBeTypeOf("number");
      for (const id of [escalated.id, advice.id]) {
        expect(await findingRow(db, id)).toMatchObject({
          status: "closed",
          closedReason: "accepted",
        });
      }
      expect(await findingDecisionNeeded(db, s.taskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an owner-answered MINOR open and rejects the Plan when re-verification still finds it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [
        { severity: "MINOR", title: "naming", needsDecision: true, proposal: "Rename it?" },
      ]);
      const [suggested] = await openFindingsForTask(db, s.taskId);
      if (!suggested) throw new Error("validator suggestion missing");
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "escalate-naming",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "needs_decision",
        comment: "Rename it?",
        options: ["Rename it to fooBar.", "Keep the name."],
      });
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "owner-answers-naming",
        actor: { kind: "user", userId: s.userId },
        decision: "answer",
        authorizedChange: "Rename it to fooBar.",
      });
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "coordinator-fixed-naming",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
      });

      // The budget is spent, yet the owner's answer still earns a repair pass.
      const second = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
      await confirmRecycleStops(db);
      const [reverify] = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (pass) => pass.planId === second.planId && pass.status === "running",
      );
      expect(reverify?.isReverification).toBe(true);
      if (!reverify?.assignmentTodoId) throw new Error("re-verification todo missing");
      const updated = await updateFinding(db, {
        findingId: suggested.id,
        callerAgentId: s.worker.id,
        commandId: "naming-still-present",
        outcome: "still_present",
      });
      if (!updated.successor) throw new Error("successor missing");
      await completeValidationPass(db, {
        validationId: reverify.id,
        todoId: reverify.assignmentTodoId,
        summary: "The rename is still missing.",
        senderAgentId: s.worker.id,
        senderWire: s.worker.wireName,
        commandId: "naming-reverify-complete",
      });

      // Settlement neither retires the answer as accepted advice nor approves past it.
      expect(await findingRow(db, updated.successor.id)).toMatchObject({
        status: "open",
        closedReason: null,
      });
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a MAJOR dispute waits only while its re-verification runs, then returns to the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "migration" }]);
      const [disputed] = await openFindingsForTask(db, s.taskId);
      if (!disputed) throw new Error("finding missing");
      await decideFinding(db, {
        findingId: disputed.id,
        commandId: "dispute-migration",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "wont_fix",
        comment: "The framework runs the migration",
      });
      const actionable = async (ids: string[]) =>
        (await partitionFindingsByOwnerWait(db, ids)).actionable.map((finding) => finding.id);
      // Rejected and not under review: resubmitting is the coordinator's move.
      expect(await actionable([disputed.id])).toEqual([disputed.id]);

      const second = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
      await confirmRecycleStops(db);
      const [reverify] = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (pass) => pass.planId === second.planId && pass.status === "running",
      );
      expect(reverify?.isReverification).toBe(true);
      if (!reverify?.assignmentTodoId) throw new Error("re-verification todo missing");
      // The validator holds the dispute while its pass runs.
      expect(await partitionFindingsByOwnerWait(db, [disputed.id])).toMatchObject({
        awaitingOthers: [{ id: disputed.id }],
        actionable: [],
      });
      const updated = await updateFinding(db, {
        findingId: disputed.id,
        callerAgentId: s.worker.id,
        commandId: "migration-still-present",
        outcome: "still_present",
      });
      if (!updated.successor) throw new Error("successor missing");
      const successorId = updated.successor.id;
      expect(await actionable([successorId])).toEqual([]);
      expect((await loadSubmissionOutlook(db, { taskId: s.taskId, kind: "plan" }))?.state).toBe(
        "validating",
      );

      await completeValidationPass(db, {
        validationId: reverify.id,
        todoId: reverify.assignmentTodoId,
        summary: "The migration is still missing.",
        senderAgentId: s.worker.id,
        senderWire: s.worker.wireName,
        commandId: "migration-reverify-complete",
      });
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
      expect(await actionable([successorId])).toEqual([successorId]);
      const outlook = await loadSubmissionOutlook(db, { taskId: s.taskId, kind: "plan" });
      if (!outlook) throw new Error("plan outlook missing");
      const successorRef = (await formatValidationFindingIds(db, [successorId])).get(successorId);
      expect(outlook).toMatchObject({ state: "rejected", undecidedRefs: [successorRef] });
      expect(formatSubmissionOutlook(outlook)).toBe(
        `Plan ${outlook.targetRef} was rejected. Record a finding_decision on ${successorRef ?? ""}, then submit_plan a revision with current_plan: ${outlook.targetRef}.`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-verifies a finding the owner answers after the repair chain reached its bound", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "no migration path" }]);
      const [major] = await openFindingsForTask(db, s.taskId);
      if (!major) throw new Error("major finding missing");
      await decideFinding(db, {
        findingId: major.id,
        commandId: "fixed-major",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
      });

      // Plan B's re-verification still finds the MAJOR.
      const second = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
      await confirmRecycleStops(db);
      const [secondPass] = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (pass) => pass.planId === second.planId,
      );
      if (!secondPass?.assignmentTodoId) throw new Error("plan B re-verification missing");
      expect(secondPass.isReverification).toBe(true);
      const stillPresent = await updateFinding(db, {
        findingId: major.id,
        callerAgentId: s.worker.id,
        commandId: "major-still-present",
        outcome: "still_present",
      });
      if (!stillPresent.successor) throw new Error("successor missing");
      await completeValidationPass(db, {
        validationId: secondPass.id,
        todoId: secondPass.assignmentTodoId,
        summary: "Still missing.",
        senderAgentId: s.worker.id,
        senderWire: s.worker.wireName,
        commandId: "major-reverify-complete",
      });
      await decideFinding(db, {
        findingId: stillPresent.successor.id,
        commandId: "fixed-major-again",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
      });

      // Plan C's re-verification resolves it and reports a new suggestion.
      // Medium effort's chain allowance of 2 is now spent.
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan C");
      // Plan B's verdict recycled the validator; its stop confirms, and the
      // deferred re-verification starts on the next generation.
      await reportValidation(db, s, "plan", [
        { severity: "MINOR", title: "naming", needsDecision: true, proposal: "Rename it?" },
      ]);
      const [suggested] = await openFindingsForTask(db, s.taskId);
      if (!suggested) throw new Error("validator suggestion missing");
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "escalate-naming",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "needs_decision",
        comment: "Rename it?",
        options: ["Rename it to fooBar.", "Keep the name."],
      });
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "owner-answers-naming",
        actor: { kind: "user", userId: s.userId },
        decision: "answer",
        authorizedChange: "Rename it to fooBar.",
      });
      await decideFinding(db, {
        findingId: suggested.id,
        commandId: "coordinator-fixed-naming",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
      });

      // At the bound the owner's answer still gets its re-verification, in
      // the slot the remaining fresh pass would have taken.
      const fourth = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan D");
      expect(fourth.approval_status).toBe("pending");
      const fourthPasses = (await validationsOfKind(db, s.taskId, "plan")).filter(
        (pass) => pass.planId === fourth.planId,
      );
      expect(fourthPasses).toHaveLength(1);
      const repair = fourthPasses[0];
      expect(repair?.isReverification).toBe(true);
      expect(await findingRow(db, suggested.id)).toMatchObject({
        status: "open",
        reverifyValidationId: repair?.id,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("plan approval resolves a pending plan decision and withdraws its owner intent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      const submitted = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      expect(submitted.approval_status).toBe("pending");
      // No live round can hold this: its gate refuses approval on a pending
      // decision. A pass with no round, as an older revision's would look once
      // its round is gone, is what plan approval has to settle.
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        taskId: s.taskId,
        projectId: s.projectId,
        number: 30_001,
        kind: "plan",
        planId: submitted.planId,
        status: "completed",
      });
      const findingId = ulid();
      await db.insert(validationFindings).values({
        id: findingId,
        projectId: s.projectId,
        validationId,
        position: 0,
        severity: "MINOR",
        title: "header button removed",
        status: "open",
        decision: "fix",
        decisionStatus: "none",
        lineageRootFindingId: findingId,
      });
      await decideFinding(db, {
        findingId,
        commandId: "escalate",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "needs_decision",
        comment: "Keep the button?",
        options: ["Keep the button.", "Remove the button."],
      });
      // A legacy standalone owner intent must still be withdrawn on approval.
      const [decision] = await db
        .select()
        .from(findingDecisions)
        .where(eq(findingDecisions.commandId, "escalate"));
      if (!decision) throw new Error("plan owner decision missing");
      const intentPayload = {
        projectId: s.projectId,
        taskId: s.taskId,
        findingId,
        decisionId: decision.id,
        decision: "needs_decision" as const,
        actorAgentId: s.coordinator.id,
      };
      await db.insert(ownerNotificationIntents).values({
        id: ulid(),
        ...intentPayload,
        payload: intentPayload,
      });
      expect(await findingDecisionNeeded(db, s.taskId)).toBe(true);
      const [intent] = await db
        .select()
        .from(ownerNotificationIntents)
        .where(eq(ownerNotificationIntents.findingId, findingId));
      expect(intent?.consumedAt).toBeNull();

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const approval = await caller.approvePlan({
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "approve_plan")),
      });
      expect(approval).toMatchObject({
        ok: true,
        commandOutcome: { kind: "approvePlan", replayed: false, state: "accepted" },
      });
      expect(approval.commandOutcome.eventId).toBeTypeOf("string");
      expect(approval.commandOutcome.committedVersion).toBeTypeOf("number");
      expect(await findingRow(db, findingId)).toMatchObject({
        status: "closed",
        closedReason: "accepted",
        decisionStatus: "resolved",
      });
      const [consumed] = await db
        .select()
        .from(ownerNotificationIntents)
        .where(eq(ownerNotificationIntents.findingId, findingId));
      expect(consumed?.consumedAt).not.toBeNull();
      expect(await findingDecisionNeeded(db, s.taskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails the task when full effort runs out with a BLOCKER still open", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "full");

      // Each round carries a fresh pass or one re-verification per reporter. A
      // fresh pass spends budget; the re-verification rounds that follow it do
      // not, and run until the chain bound.
      // The gate releases when no pass can be planned at all.
      const shape: string[] = [];
      let handoff: Awaited<ReturnType<typeof mcpSubmitPlan>> | undefined;
      for (let round = 1; round <= 40; round++) {
        const res = await mcpSubmitPlan(
          db,
          buildMcpSession(s, "coordinator"),
          `Plan rev ${String(round)}`,
        );
        if (res.approval_status === "approved") {
          handoff = res;
          break;
        }
        await confirmRecycleStops(db);
        const running = (await validationsOfKind(db, s.taskId, "plan")).filter(
          (v) => v.status === "running",
        );
        shape.push(running.map((pass) => (pass.isReverification ? "reverify" : "fresh")).join("+"));

        await reportValidation(db, s, "plan", [
          { severity: "BLOCKER", title: `still broken ${String(round)}` },
        ]);
        await runEffectSweep(db, { kinds: ["validation_budget_failure"] });
        expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
        if ((await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)) === "failed") break;
        // Non-final FAIL: plan rejected, task stays planning for the next round.
        expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
      }
      // Full effort budgets four fresh passes and bounds each repair chain at
      // four re-verifications, which spend no budget of their own. The fourth
      // fresh pass settles with the BLOCKER still open, and that is where the
      // promise comes due: no fifth chain, no handoff, the task fails.
      // From the second chain on, the first repair round re-verifies the
      // previous chain's open finding on its reporter beside the new one.
      const firstChain = ["fresh", "reverify", "reverify", "reverify", "reverify"];
      const laterChain = ["fresh", "reverify+reverify", "reverify", "reverify", "reverify"];
      expect(shape).toEqual([...firstChain, ...laterChain, ...laterChain, "fresh"]);
      expect(handoff).toBeUndefined();
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("failed");
      const [failure] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskFailed")));
      const payload = failure?.payload as { cause?: string; failureReason?: string } | undefined;
      expect(payload?.cause).toBe("plan_validation");
      expect(payload?.failureReason).toContain(
        "Validation ran its full budget on this Plan and BLOCKER or MAJOR findings are still open.",
      );
      // The handler closes the task and writes nothing to `task_effects`, so
      // the dispatcher still owes this row its completion. A row left `leased`
      // here is a close that repeats on every lease sweep until burial.
      const [budgetEffect] = await db
        .select({ state: taskEffects.state, payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "validation_budget_failure"),
          ),
        );
      expect(budgetEffect?.state).toBe("succeeded");
      const findingIds = (budgetEffect?.payload as { findingIds: string[] } | undefined)
        ?.findingIds;
      if (!findingIds?.length) throw new Error("Budget failure must retain its finding ids");
      const findingRefs = await formatValidationFindingIds(db, findingIds);
      expect(payload?.failureReason).toBe(
        [
          "Validation ran its full budget on this Plan and BLOCKER or MAJOR findings are still open.",
          ...findingIds.map((id) => `finding: ${findingRefs.get(id) ?? id}`),
        ].join(" "),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ——————————————————————————— User-requested lineages ———————————————————— */

/**
 * A completed pass a user requested from the worker validator, holding one
 * open MAJOR the coordinator still has to answer. `requesterKind` is what makes
 * it a chat-mention pass; it is neither budgeted nor counted in the chain.
 */
async function seedUserFindings(
  db: TestDb,
  s: ScaffoldResult,
  input: { kind: "plan" | "result"; targetId: string | null; number: number; titles: string[] },
): Promise<string[]> {
  if (!s.worker) throw new Error("expected worker");
  const validationId = ulid();
  await db.insert(validations).values({
    id: validationId,
    projectId: s.projectId,
    number: input.number,
    taskId: s.taskId,
    kind: input.kind,
    ...(input.targetId === null
      ? {}
      : input.kind === "plan"
        ? { planId: input.targetId }
        : { attemptId: input.targetId }),
    status: "completed",
    requesterKind: "user",
    requesterUserId: s.userId,
    validatorAgentId: s.worker.id,
    requestedRoleId: s.workerRoleId,
    isReverification: false,
    purpose: "fresh",
    automatic: false,
    completedAt: new Date(),
  });
  const ids: string[] = [];
  for (const [position, title] of input.titles.entries()) {
    const id = ulid();
    await db.insert(validationFindings).values({
      id,
      projectId: s.projectId,
      validationId,
      ...(input.kind === "result" && input.targetId !== null ? { attemptId: input.targetId } : {}),
      position,
      severity: "MAJOR",
      title,
      status: "open",
      decision: "fix",
      decisionStatus: "none",
      lineageRootFindingId: id,
    });
    ids.push(id);
  }
  return ids;
}

/** `count` still-present successors under a root; returns the open one. */
async function addSuccessors(db: TestDb, rootId: string, count: number): Promise<string> {
  let current = rootId;
  for (let index = 0; index < count; index++) {
    const [row] = await db
      .select()
      .from(validationFindings)
      .where(eq(validationFindings.id, current));
    if (!row) throw new Error("lineage row missing");
    await db
      .update(validationFindings)
      .set({ status: "closed", closedReason: "superseded", closedAt: new Date() })
      .where(eq(validationFindings.id, current));
    const id = ulid();
    await db.insert(validationFindings).values({
      id,
      projectId: row.projectId,
      validationId: row.validationId,
      attemptId: row.attemptId,
      position: row.position + 100 + index,
      severity: row.severity,
      title: row.title,
      status: "open",
      supersedesFindingId: current,
      lineageRootFindingId: rootId,
    });
    current = id;
  }
  return current;
}

/** Completed system passes of `kind`: `fresh` budgeted ones, then `reverify` chain rounds. */
async function seedSystemPasses(
  db: TestDb,
  s: ScaffoldResult,
  kind: "plan" | "result",
  input: { fresh: number; reverify: number },
): Promise<void> {
  const rows = [
    ...Array.from({ length: input.fresh }, () => false),
    ...Array.from({ length: input.reverify }, () => true),
  ];
  await db.insert(validations).values(
    rows.map((isReverification, index) => ({
      id: ulid(),
      projectId: s.projectId,
      number: 9001 + index,
      taskId: s.taskId,
      kind,
      status: "completed" as const,
      requesterKind: "system" as const,
      isReverification,
      purpose: isReverification ? ("reverify" as const) : ("fresh" as const),
      automatic: true,
      attempt: index + 1,
      completedAt: new Date(),
    })),
  );
}

/** Medium effort: three plan rounds leave the repair chain at its bound of 2. */
async function reachChainBound(db: TestDb, s: ScaffoldResult): Promise<string> {
  await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
  await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "chain 1" }]);
  await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan B");
  await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "chain 2" }]);
  await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan C");
  await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "chain 3" }]);
  const [stale] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(and(eq(validationFindings.title, "chain 3"), eq(validationFindings.status, "open")));
  if (!stale) throw new Error("chain 3 finding missing");
  return stale.id;
}

async function runningPasses(db: TestDb, taskId: string, kind: "plan" | "result") {
  await confirmRecycleStops(db);
  return (await validationsOfKind(db, taskId, kind)).filter((pass) => pass.status === "running");
}

/** The current open row of a lineage. */
async function openLineageRow(db: TestDb, rootId: string) {
  const [row] = await db
    .select()
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.lineageRootFindingId, rootId),
        eq(validationFindings.status, "open"),
      ),
    );
  return row;
}

/** The pass re-verifies each lineage it holds and finds it still present. */
async function stillPresent(
  db: TestDb,
  s: ScaffoldResult,
  pass: typeof validations.$inferSelect,
): Promise<void> {
  const owner = await passValidator(db, pass);
  const assigned = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.reverifyValidationId, pass.id),
        eq(validationFindings.status, "open"),
      ),
    );
  if (assigned.length === 0) throw new Error("pass holds no open finding");
  for (const finding of assigned) {
    await updateFinding(db, {
      findingId: finding.id,
      callerAgentId: owner.id,
      commandId: `still-present:${pass.id}:${finding.id}`,
      outcome: "still_present",
    });
  }
  await completePass(db, s, pass);
}

async function completePass(
  db: TestDb,
  s: ScaffoldResult,
  pass: typeof validations.$inferSelect,
): Promise<void> {
  const owner = await passValidator(db, pass);
  if (!pass.assignmentTodoId) throw new Error("pass has no todo");
  await consumeDeliveredRows(db, s.taskId);
  await completeValidationPass(db, {
    validationId: pass.id,
    todoId: pass.assignmentTodoId,
    summary: "Done.",
    senderAgentId: owner.id,
    senderWire: owner.wireName,
    commandId: `complete:${pass.id}`,
  });
  await consumeDeliveredRows(db, s.taskId);
}

async function plansPasses(db: TestDb, taskId: string, planId: string) {
  return (await validationsOfKind(db, taskId, "plan")).filter((pass) => pass.planId === planId);
}

describe("user-requested lineages", () => {
  it("re-verifies a user lineage past the chain bound beside the fresh pass, at most twice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      const stale = await reachChainBound(db, s);
      const planC = await latestPlan(db, s.taskId);
      if (!planC) throw new Error("plan C missing");
      const [userRoot] = await seedUserFindings(db, s, {
        kind: "plan",
        targetId: planC.id,
        number: 70_001,
        titles: ["user finding"],
      });
      if (!userRoot) throw new Error("user finding missing");

      // At the bound: the user's reviewer re-verifies beside the fresh pass;
      // the system lineage gives way.
      const d = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan D");
      const dPasses = await runningPasses(db, s.taskId, "plan");
      expect(dPasses.map((pass) => pass.planId)).toEqual([d.planId, d.planId]);
      const repair = dPasses.find((pass) => pass.isReverification);
      const fresh = dPasses.find((pass) => !pass.isReverification);
      if (!repair || !fresh) throw new Error("expected a repair and a fresh pass");
      expect(repair.validatorAgentId).toBe(s.worker.id);
      expect(repair.requesterKind).toBe("user");
      expect((await findingRow(db, userRoot)).reverifyValidationId).toBe(repair.id);
      expect((await findingRow(db, stale)).reverifyValidationId).toBeNull();
      await stillPresent(db, s, repair);
      await completePass(db, s, fresh);

      // The budget is spent: the stale earlier-revision lineage closes; the
      // user lineage, re-verified once, gets its second.
      const e = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan E");
      expect(await findingRow(db, stale)).toMatchObject({
        status: "closed",
        closedReason: "budget_exhausted",
      });
      const ePasses = await runningPasses(db, s.taskId, "plan");
      expect(ePasses).toHaveLength(1);
      expect(ePasses[0]).toMatchObject({ planId: e.planId, isReverification: true });
      const [second] = ePasses;
      if (!second) throw new Error("second re-verification missing");
      await stillPresent(db, s, second);

      // Two re-verifications spent: the next submission closes it, no third.
      const capped = await openLineageRow(db, userRoot);
      if (!capped) throw new Error("capped row missing");
      const f = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan F");
      expect(await findingRow(db, capped.id)).toMatchObject({
        status: "closed",
        closedReason: "budget_exhausted",
      });
      expect(await plansPasses(db, s.taskId, f.planId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("groups an answered and a protected lineage of one reviewer into one pass at the bound", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await reachChainBound(db, s);
      const planC = await latestPlan(db, s.taskId);
      if (!planC) throw new Error("plan C missing");
      const [protectedRoot, answeredRoot] = await seedUserFindings(db, s, {
        kind: "plan",
        targetId: planC.id,
        number: 70_101,
        titles: ["protected", "answered"],
      });
      if (!protectedRoot || !answeredRoot) throw new Error("user findings missing");
      // The answered lineage already went through both re-verifications: the
      // owner's answer outranks the cap.
      const answeredCurrent = await addSuccessors(db, answeredRoot, 2);
      await decideFinding(db, {
        findingId: answeredCurrent,
        commandId: "escalate-answered",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "needs_decision",
        comment: "Which way?",
        options: ["Do it.", "Skip it."],
      });
      await decideFinding(db, {
        findingId: answeredCurrent,
        commandId: "owner-answers",
        actor: { kind: "user", userId: s.userId },
        decision: "answer",
        authorizedChange: "Do it.",
      });

      const d = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan D");
      const passes = await plansPasses(db, s.taskId, d.planId);
      expect(passes).toHaveLength(1);
      const [repair] = passes;
      expect(repair).toMatchObject({ isReverification: true, validatorAgentId: s.worker.id });
      expect((await findingRow(db, protectedRoot)).reverifyValidationId).toBe(repair?.id);
      expect(await findingRow(db, answeredCurrent)).toMatchObject({
        status: "open",
        reverifyValidationId: repair?.id,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let a clean fresh pass settle past an unavailable user re-verification", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await reachChainBound(db, s);
      const planC = await latestPlan(db, s.taskId);
      if (!planC) throw new Error("plan C missing");
      const [userRoot] = await seedUserFindings(db, s, {
        kind: "plan",
        targetId: planC.id,
        number: 70_201,
        titles: ["user finding"],
      });
      if (!userRoot) throw new Error("user finding missing");

      const d = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan D");
      const dPasses = await runningPasses(db, s.taskId, "plan");
      const repair = dPasses.find((pass) => pass.isReverification);
      const fresh = dPasses.find((pass) => !pass.isReverification);
      if (!repair || !fresh) throw new Error("expected a repair and a fresh pass");
      await settleRoundIfTerminal(db, {
        validationId: repair.id,
        status: "unavailable",
        unavailableCode: "validator_lost",
        unavailableReason: "The reviewer's session is gone.",
      });
      await completePass(db, s, fresh);

      const [round] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.planId, d.planId));
      expect(round).toMatchObject({
        status: "settled",
        settlementReason: "original reviewers unavailable; repair findings remain open",
      });
      expect((await latestPlan(db, s.taskId))?.approvalStatus).not.toBe("approved");
      expect(await findingRow(db, userRoot)).toMatchObject({ status: "open" });

      // A member's Validate on the same revision opens a fresh-only round: a
      // clean report there does not approve past the unchecked repair either.
      const { requestValidation } = await import("@/server/engine/validation");
      await requestValidation(db, {
        taskId: s.taskId,
        kind: "plan",
        commandId: "member-validate-retry",
        ingress: "mcp_agent",
        participantUserId: s.userId,
        requesterUserId: s.userId,
      });
      const [retryPass] = (await runningPasses(db, s.taskId, "plan")).filter(
        (pass) => !pass.isReverification,
      );
      if (!retryPass) throw new Error("missing retry");
      await completePass(db, s, retryPass);
      expect(await findingRow(db, userRoot)).toMatchObject({ status: "open" });
      expect((await latestPlan(db, s.taskId))?.approvalStatus).not.toBe("approved");

      // The next submission plans the repair again, on a fresh instance.
      const e = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan E");
      const ePasses = await plansPasses(db, s.taskId, e.planId);
      expect(ePasses).toHaveLength(1);
      expect(ePasses[0]?.isReverification).toBe(true);
      expect(ePasses[0]?.validatorAgentId).not.toBe(s.worker.id);
      expect((await findingRow(db, userRoot)).reverifyValidationId).toBe(ePasses[0]?.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets a manual retry approve once effort off retires the unchecked user repair", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await reachChainBound(db, s);
      const planC = await latestPlan(db, s.taskId);
      if (!planC) throw new Error("plan C missing");
      const [userRoot] = await seedUserFindings(db, s, {
        kind: "plan",
        targetId: planC.id,
        number: 70_251,
        titles: ["user finding"],
      });
      if (!userRoot) throw new Error("user finding missing");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan D");
      const dPasses = await runningPasses(db, s.taskId, "plan");
      const repair = dPasses.find((pass) => pass.isReverification);
      const fresh = dPasses.find((pass) => !pass.isReverification);
      if (!repair || !fresh) throw new Error("expected a repair and a fresh pass");
      await settleRoundIfTerminal(db, {
        validationId: repair.id,
        status: "unavailable",
        unavailableCode: "validator_lost",
        unavailableReason: "The reviewer's session is gone.",
      });
      await completePass(db, s, fresh);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).not.toBe("approved");

      // Effort off moves the cutoff past the lineage: nothing assigns its
      // repair any more, so nothing it left unchecked holds the Plan.
      await taskOrchestrationRouter.createCaller(buildCtx(db, s)).setValidationEffort({
        projectId: s.projectId,
        taskId: s.taskId,
        effort: "off",
      });
      const { requestValidation } = await import("@/server/engine/validation");
      await requestValidation(db, {
        taskId: s.taskId,
        kind: "plan",
        commandId: "member-validate-after-off",
        ingress: "mcp_agent",
        participantUserId: s.userId,
        requesterUserId: s.userId,
      });
      const [retryPass] = await runningPasses(db, s.taskId, "plan");
      if (!retryPass) throw new Error("missing retry");
      await completePass(db, s, retryPass);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("approved");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a commented manual Result lineage after two re-verifications with effort off", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "off");
      const first = await submitExactResult(db, s, "user-lineage-r1");
      const [userRoot] = await seedUserFindings(db, s, {
        kind: "result",
        targetId: first.attemptId,
        number: 70_401,
        titles: ["manual result finding"],
      });
      if (!userRoot) throw new Error("user finding missing");
      // The owner sends each attempt back, as nothing automatic reviews it.
      const sendBack = async (attempt: { resultId: string; attemptId: string }) => {
        const [state] = await db
          .select({ phase: taskStates.phase })
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        if (state?.phase === "execute") return;
        await requestResultChangesAs(db, {
          taskId: s.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "user", id: s.userId },
          feedback: "Change it.",
          commandId: `send-back:${attempt.attemptId}`,
        });
      };
      await sendBack(first);
      await decideFinding(db, {
        findingId: userRoot,
        commandId: "owner-comment",
        actor: { kind: "user", userId: s.userId },
        decision: "comment",
        comment: "Look again",
      });

      for (const commandId of ["user-lineage-r2", "user-lineage-r3"]) {
        const attempt = await submitExactResult(db, s, commandId);
        const passes = await runningPasses(db, s.taskId, "result");
        expect(passes.map((pass) => [pass.attemptId, pass.isReverification])).toEqual([
          [attempt.attemptId, true],
        ]);
        const [repair] = passes;
        if (!repair) throw new Error("re-verification missing");
        expect(repair.validatorAgentId).toBe(s.worker.id);
        await stillPresent(db, s, repair);
        await sendBack(attempt);
      }

      const capped = await openLineageRow(db, userRoot);
      if (!capped) throw new Error("capped row missing");
      const fourth = await submitExactResult(db, s, "user-lineage-r4");
      expect(await findingRow(db, capped.id)).toMatchObject({
        status: "closed",
        closedReason: "budget_exhausted",
      });
      expect(
        (await validationsOfKind(db, s.taskId, "result")).filter(
          (pass) => pass.attemptId === fourth.attemptId,
        ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not release a Result past an errored user re-verification beside a clean fresh pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      // One of two fresh passes spent, the repair chain at its bound of 2.
      await seedSystemPasses(db, s, "result", { fresh: 1, reverify: 2 });
      const [userRoot] = await seedUserFindings(db, s, {
        kind: "result",
        targetId: null,
        number: 70_601,
        titles: ["user finding"],
      });
      if (!userRoot) throw new Error("user finding missing");

      const submitted = await submitExactResult(db, s, "errored-repair-result");
      const passes = await runningPasses(db, s.taskId, "result");
      const repair = passes.find((pass) => pass.isReverification);
      if (!repair || !passes.some((pass) => !pass.isReverification))
        throw new Error("expected a repair and a fresh pass");
      // A failed review checkout settles the repair `errored`.
      await settleRoundIfTerminal(db, {
        validationId: repair.id,
        status: "errored",
        summary: "Review checkout failed.",
      });
      await reportValidation(db, s, "result", []);

      const [round] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.attemptId, submitted.attemptId));
      expect(round).toMatchObject({
        status: "settled",
        settlementReason: "original reviewers unavailable; repair findings remain open",
      });
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "ResultReadyForReview"))),
      ).toEqual([]);
      expect(await findingRow(db, userRoot)).toMatchObject({ status: "open" });

      // The broken checkout belongs to the original reviewer: the next
      // attempt's repair goes to a fresh instance of its role.
      const [state] = await db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      if (state?.phase !== "execute")
        await requestResultChangesAs(db, {
          taskId: s.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: s.userId },
          feedback: "Change it.",
          commandId: "send-back-errored",
        });
      await submitExactResult(db, s, "errored-repair-result-2");
      const retry = (await runningPasses(db, s.taskId, "result")).find(
        (pass) => pass.isReverification,
      );
      expect(retry?.validatorAgentId).not.toBe(s.worker?.id);
      expect((await findingRow(db, userRoot)).reverifyValidationId).toBe(retry?.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails full effort on the ordinary MAJOR beside an unavailable user re-verification", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "full");
      // Three of four fresh passes spent, the repair chain at its bound of 4.
      await seedSystemPasses(db, s, "plan", { fresh: 3, reverify: 4 });
      const [userRoot] = await seedUserFindings(db, s, {
        kind: "plan",
        targetId: null,
        number: 70_501,
        titles: ["user finding"],
      });
      if (!userRoot) throw new Error("user finding missing");

      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
      const passes = await runningPasses(db, s.taskId, "plan");
      const repair = passes.find((pass) => pass.isReverification);
      if (!repair || !passes.some((pass) => !pass.isReverification))
        throw new Error("expected a repair and a fresh pass");
      await settleRoundIfTerminal(db, {
        validationId: repair.id,
        status: "unavailable",
        unavailableCode: "validator_lost",
        unavailableReason: "The reviewer's session is gone.",
      });
      await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "default finding" }]);
      await runEffectSweep(db, { kinds: ["validation_budget_failure"] });

      expect(await readTaskStatus(db, s.taskId)).toBe("failed");
      const [effect] = await db
        .select({ payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "validation_budget_failure"),
          ),
        );
      const [ordinary] = await db
        .select({ id: validationFindings.id })
        .from(validationFindings)
        .where(eq(validationFindings.title, "default finding"));
      expect((effect?.payload as { findingIds: string[] }).findingIds).toEqual([ordinary?.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "does not fail full effort on a user lineage it still owes or will close, mixed=%s",
    async (mixed) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db, {
          taskStatus: "planning",
          requirePlanApproval: false,
          coordinatorState: "idle",
          workerState: "idle",
        });
        await makeWorkerValidator(db, s.workerRoleId);
        await setEffort(db, s.taskId, "full");
        await db.insert(validations).values(
          [1, 2, 3].map((number) => ({
            id: ulid(),
            projectId: s.projectId,
            number: 9000 + number,
            taskId: s.taskId,
            kind: "plan" as const,
            status: "completed" as const,
            requesterKind: "system" as const,
            isReverification: false,
            automatic: true,
            attempt: number,
            completedAt: new Date(),
          })),
        );
        const failed = async () => {
          await runEffectSweep(db, { kinds: ["validation_budget_failure"] });
          return (await readTaskStatus(db, s.taskId)) === "failed";
        };

        // The last fresh pass settles while a user lineage is open on its plan.
        const a = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan A");
        await confirmRecycleStops(db);
        const [userRoot] = await seedUserFindings(db, s, {
          kind: "plan",
          targetId: a.planId,
          number: 70_301,
          titles: ["user finding"],
        });
        if (!userRoot) throw new Error("user finding missing");
        await reportValidation(
          db,
          s,
          "plan",
          mixed ? [{ severity: "MAJOR", title: "default finding" }] : [],
        );
        if (mixed) {
          // An ordinary severe finding keeps the full-effort promise: the task
          // fails on it, and only on it.
          expect(await failed()).toBe(true);
          const [effect] = await db
            .select({ payload: taskEffects.payload })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.effectKind, "validation_budget_failure"),
              ),
            );
          const [ordinary] = await db
            .select({ id: validationFindings.id })
            .from(validationFindings)
            .where(eq(validationFindings.title, "default finding"));
          expect((effect?.payload as { findingIds: string[] }).findingIds).toEqual([ordinary?.id]);
          return;
        }
        expect(await failed()).toBe(false);

        // Both re-verifications find it still present; neither fails the task.
        for (const revision of ["Plan B", "Plan C"]) {
          const submitted = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), revision);
          const passes = await runningPasses(db, s.taskId, "plan");
          expect(passes.map((pass) => [pass.planId, pass.isReverification])).toEqual([
            [submitted.planId, true],
          ]);
          const [repair] = passes;
          if (!repair) throw new Error("re-verification missing");
          await stillPresent(db, s, repair);
          expect(await failed()).toBe(false);
        }

        const capped = await openLineageRow(db, userRoot);
        if (!capped) throw new Error("capped row missing");
        const d = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Plan D");
        expect(await findingRow(db, capped.id)).toMatchObject({
          status: "closed",
          closedReason: "budget_exhausted",
        });
        expect(await plansPasses(db, s.taskId, d.planId)).toEqual([]);
        expect(await failed()).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

/* ———————————————————————————————————————— Result gate ———————————————————— */

describe("result gate", () => {
  it("persists the Result budget failure reason and retained finding ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "full");
      await db.insert(validations).values(
        [1, 2, 3].map((number) => ({
          id: ulid(),
          projectId: s.projectId,
          number: 9000 + number,
          taskId: s.taskId,
          kind: "result" as const,
          status: "completed" as const,
          requesterKind: "system" as const,
          isReverification: false,
          automatic: true,
          attempt: number,
          completedAt: new Date(),
        })),
      );
      await submitExactResult(db, s, "result-full-budget-final");
      await reportValidation(db, s, "result", [
        { severity: "MAJOR", title: "Retained thermostat boundary" },
      ]);
      await runEffectSweep(db, { kinds: ["validation_budget_failure"] });
      const [pass] = (await validationsOfKind(db, s.taskId, "result")).filter(
        (row) => row.assignmentTodoId !== null,
      );
      if (!pass) throw new Error("Expected final Result validation pass");
      const [finding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.validationId, pass.id));
      if (!finding) throw new Error("Expected retained MAJOR finding");
      expect(finding).toMatchObject({ severity: "MAJOR", status: "open" });
      const [failure] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskFailed")));
      expect(failure?.payload).toMatchObject({
        cause: "code_validation",
        failureReason:
          "Validation ran its full budget on this Result and BLOCKER or MAJOR findings are still open. " +
          `finding: unc://${s.projectSlug}/validation/${pass.number}/${finding.position + 1}`,
      });
      expect(await readTaskStatus(db, s.taskId)).toBe("failed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not validate a repair Result after light effort is exhausted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      await submitExactResult(db, s, "light-result-first");
      await reportValidation(db, s, "result", [
        { severity: "MAJOR", title: "Repair before review" },
      ]);
      const [reported] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.title, "Repair before review"));
      if (!reported) throw new Error("expected reported finding");

      const repaired = await submitExactResult(db, s, "light-result-repair");
      expect(repaired.validation).toMatchObject({ required: false, status: "not_required" });
      expect(await validationsOfKind(db, s.taskId, "result")).toHaveLength(1);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "automatic_validation_kick"),
              eq(taskEffects.target, repaired.attemptId),
            ),
          ),
      ).toHaveLength(0);
      const [closed] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, reported.id));
      // `closedReason` carries the honest reason on its own. The decision is
      // the coordinator's `fixed` from before the resubmission, untouched: a
      // spent pass counter is not a judgement anybody made.
      expect(closed).toMatchObject({
        status: "closed",
        closedReason: "budget_exhausted",
        decision: "fixed",
        decisionStatus: "resolved",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let an open Result finding hold a Plan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "medium");
      await submitExactResult(db, s, "cross-kind-result");
      await reportValidation(db, s, "result", [
        { severity: "MAJOR", title: "flaky retry loop" },
        { severity: "MAJOR", title: "rename the column", needsDecision: true, proposal: "Rename?" },
      ]);
      const suggestion = (await openFindingsForTask(db, s.taskId)).find(
        (finding) => finding.lineageDecisionStatus === "suggested",
      );
      if (!suggestion) throw new Error("validator suggestion missing");
      await decideFinding(db, {
        findingId: suggestion.id,
        commandId: "escalate-result-suggestion",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "needs_decision",
        comment: "Rename the column?",
        options: ["Rename the column.", "Keep the column name."],
      });

      // A revived or replanning task carries its old Result findings. They are
      // the next Result's business, and the Plan gate must not read them.
      await expect(
        assertFindingDecisionsSettled(db, { taskId: s.taskId, kind: "plan" }),
      ).resolves.toBeUndefined();
      await expect(
        assertFindingDecisionsSettled(db, { taskId: s.taskId, kind: "result" }),
      ).rejects.toThrow(/^submit_result_pending_finding_decisions:/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts only completed code passes against the Result effort budget", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, { taskStatus: "running" });
      await setEffort(db, s.taskId, "medium");
      await db.insert(validations).values([
        {
          id: "completed-code-pass",
          projectId: s.projectId,
          number: 9001,
          taskId: s.taskId,
          kind: "result",
          status: "completed",
          requesterKind: "system",
          isReverification: false,
          automatic: false,
          attempt: 1,
          completedAt: new Date(),
        },
        {
          id: "cancelled-code-pass",
          projectId: s.projectId,
          number: 9002,
          taskId: s.taskId,
          kind: "result",
          status: "cancelled",
          attempt: 2,
        },
      ]);

      expect((await resolveResultPolicy(db, s.taskId)).validationRequired).toBe(true);

      await db.insert(validations).values({
        id: "completed-reverification-pass",
        projectId: s.projectId,
        number: 9004,
        taskId: s.taskId,
        kind: "result",
        status: "completed",
        requesterKind: "coordinator",
        isReverification: true,
        automatic: false,
        attempt: 3,
        completedAt: new Date(),
      });
      expect((await resolveResultPolicy(db, s.taskId)).validationRequired).toBe(true);

      await db.insert(validations).values({
        id: "second-completed-code-pass",
        projectId: s.projectId,
        number: 9003,
        taskId: s.taskId,
        kind: "result",
        status: "completed",
        requesterKind: "coordinator",
        isReverification: false,
        automatic: false,
        attempt: 4,
        completedAt: new Date(),
      });
      expect((await resolveResultPolicy(db, s.taskId)).validationRequired).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("binds validation to the exact submitted Result attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const submitted = await submitExactResult(db, s, "result-validation-exact");
      expect(submitted.validation).toMatchObject({ required: true, status: "running" });

      const [link] = await db
        .select()
        .from(resultValidationLinks)
        .where(eq(resultValidationLinks.attemptId, submitted.attemptId));
      expect(link?.attemptId).toBe(submitted.attemptId);
      expect(
        (
          await db
            .select({ standing: resultAttempts.validationStanding })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId))
        )[0]?.standing,
      ).toBe("running");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        deliverableReviewOwner: {
          kind: "result_attempt",
          id: submitted.attemptId,
        },
      });

      await reportValidation(db, s, "result", []);
      const [validation] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, link?.validationId ?? ""));
      expect(validation?.status).toBe("completed");
      expect(
        (
          await db
            .select({ standing: resultAttempts.validationStanding })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId))
        )[0]?.standing,
      ).toBeNull();
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        deliverableReviewOwner: {
          kind: "result_attempt",
          id: submitted.attemptId,
        },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("review checkout", () => {
    async function reviewedPass(db: TestDb, attemptId: string) {
      const [link] = await db
        .select({ validationId: resultValidationLinks.validationId })
        .from(resultValidationLinks)
        .where(eq(resultValidationLinks.attemptId, attemptId));
      if (!link) throw new Error("Result pass under review missing");
      expect(await resultAttemptReviewHeadSha(db, attemptId)).toBe(SUBMITTED_SHA);
      return link;
    }

    function agentCommands(agentId: number) {
      return vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .filter((command) => "agentId" in command && command.agentId === String(agentId));
    }

    async function assignmentRow(db: TestDb, validationId: string) {
      return (
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `validation:${validationId}:assignment`))
      )[0];
    }

    /** A live validator holding the assignment of a freshly submitted Result. */
    async function submittedForLiveValidator(db: TestDb, commandId: string) {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("validator worker missing");
      const worker = s.worker;
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      const detour = legacyWorktreeStatus();
      expect(detour.head).toMatch(/^[a-f0-9]{40}$/);
      expect(detour.head).not.toBe(SUBMITTED_SHA);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        return args[1].type === "WorktreeStatus" ? { ...ack, result: detour } : ack;
      });
      const submitted = await submitExactResult(db, s, commandId);
      expect(agentCommands(s.coordinator.id)).toContainEqual(
        expect.objectContaining({ type: "WorktreeStatus" }),
      );
      const pass = await reviewedPass(db, submitted.attemptId);
      expect(agentCommands(worker.id)).toEqual([]);
      expect(await assignmentRow(db, pass.validationId)).toBeDefined();
      vi.mocked(sendRuntimeCommand).mockClear();
      const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
      if (!row?.runtimeId) throw new Error("validator has no runtime");
      const session = await connectValidator(db, row.runtimeId);
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, worker.id));
      return { s, worker, submitted, pass, session };
    }

    async function expectReviewDelivery(db: TestDb, workerId: number, session: LocalReadySession) {
      const written: Parameters<typeof sendRuntimeCommand>[1][] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const [runtimeId, command, timeout, authority, commandId] = args;
        await runSendBoundary(args, () => {
          expect(runtimeId).toBe(session.runtimeId);
          expect(authority).toMatchObject(session);
          written.push(command);
        });
        return acceptRuntimeCommand(runtimeId, command, timeout, authority, commandId);
      });

      expect(await dispatchPendingInputsForAgent(db, workerId)).toBe("sent");
      expect(agentCommands(workerId).map((command) => command.type)).toEqual([
        "CheckoutReviewHead",
        "SendInput",
      ]);
      const agentId = String(workerId);
      expect(written).toMatchObject([
        { type: "CheckoutReviewHead", agentId, sha: SUBMITTED_SHA },
        { type: "SendInput", agentId, reviewHeadSha: SUBMITTED_SHA },
      ]);
    }

    it("holds the assignment until the validator is live, then detaches it at the attempt commit first", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { worker, session } = await submittedForLiveValidator(db, "review-checkout-order");
        await expectReviewDelivery(db, worker.id, session);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps the same review assignment offline and checks out its exact SHA on reconnect", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { worker, pass, session } = await submittedForLiveValidator(
          db,
          "review-checkout-reconnect",
        );
        const assignment = await assignmentRow(db, pass.validationId);
        const { runtimeId, connectionId, activeConnectionSeq } = session;
        markRuntimeUnready(runtimeId, connectionId, activeConnectionSeq);
        runtimeAuthority.current = null;
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        await db
          .update(runtimes)
          .set({ status: "disconnected", connectionLeaseAt: null })
          .where(eq(runtimes.id, runtimeId));

        await dispatchPendingInputsForAgent(db, worker.id);
        expect(agentCommands(worker.id)).toEqual([]);
        expect(await assignmentRow(db, pass.validationId)).toEqual(assignment);

        const replacement = await connectValidator(db, runtimeId, activeConnectionSeq + 1);
        expect(replacement.connectionId).not.toBe(connectionId);
        await expectReviewDelivery(db, worker.id, replacement);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([false, true])(
      "respawns a validator mid-review detached at the reviewed commit (role unmarked: %s)",
      async (unmark) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { s, worker } = await submittedForLiveValidator(db, "review-checkout-respawn");
          if (unmark)
            await db.update(roles).set({ isValidator: false }).where(eq(roles.id, s.workerRoleId));
          await db
            .update(agents)
            .set({ state: "errored", pid: null })
            .where(eq(agents.id, worker.id));
          await seedAgentLifecycleProjection(db, worker.id);

          await respawnAgent(db, worker.id);
          await flushBackgroundWork();

          const spawn = agentCommands(worker.id).find((command) => command.type === "SpawnAgent");
          if (spawn?.type !== "SpawnAgent") throw new Error("expected validator SpawnAgent");
          expect(spawn.gitConfig?.assignedBranchOnly).not.toBe(true);
          expect(spawn.gitConfig?.worktree).toMatchObject({
            type: "Branch",
            reviewHeadSha: SUBMITTED_SHA,
          });
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("errors the pass when the runtime cannot detach the validator worktree", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { worker, pass } = await submittedForLiveValidator(db, "review-checkout-rejected");
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "CheckoutReviewHead") {
            throw new CommandAckRejectedError(
              "checkout",
              `ReviewCheckoutFailed: commit ${SUBMITTED_SHA} is not present in the runtime bare clone`,
            );
          }
          return acceptRuntimeCommand(...args);
        });

        await dispatchPendingInputsForAgent(db, worker.id);

        expect(agentCommands(worker.id).map((command) => command.type)).toEqual([
          "CheckoutReviewHead",
        ]);
        const [validation] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, pass.validationId));
        expect(validation).toMatchObject({
          status: "errored",
          unavailableCode: "review_checkout_failed",
        });
        expect(validation?.unavailableReason).toContain("is not present in the runtime bare clone");
        expect(await assignmentRow(db, pass.validationId)).toBeUndefined();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("never delivers a pass cancelled while its checkout runs", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { worker, pass } = await submittedForLiveValidator(db, "review-checkout-cancelled");
        let checkoutStarted!: () => void;
        const started = new Promise<void>((resolve) => (checkoutStarted = resolve));
        let releaseCheckout!: () => void;
        const released = new Promise<void>((resolve) => (releaseCheckout = resolve));
        const written: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const [, command] = args;
          if (command.type === "CheckoutReviewHead") {
            checkoutStarted();
            await released;
          }
          await runSendBoundary(args, () => {
            if ("agentId" in command && command.agentId === String(worker.id))
              written.push(command.type);
          });
          // The boundary ran above; answer without running it a second time.
          return acceptRuntimeCommand(args[0], command, args[2], args[3]);
        });

        const drain = dispatchPendingInputsForAgent(db, worker.id);
        await started;
        const [validation] = await db
          .select({ roundId: validations.roundId })
          .from(validations)
          .where(eq(validations.id, pass.validationId));
        await cancelRound(db, { roundId: validation?.roundId ?? "", reason: "Superseded" });
        releaseCheckout();
        await drain;

        expect(written).toEqual(["CheckoutReviewHead"]);
        expect(await assignmentRow(db, pass.validationId)).toBeUndefined();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses the claimed assignment at the final fence once its pass is rebound", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { worker, pass } = await submittedForLiveValidator(db, "review-checkout-fence");
        let fenceError: Error | undefined;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type !== "SendInput") return acceptRuntimeCommand(...args);
          // Claimed after the checkout ACK; the pass moves on before the socket write.
          await args[5]?.();
          await db
            .update(validations)
            .set({
              validatorExecutionGeneration: sql`${validations.validatorExecutionGeneration} + 1`,
            })
            .where(eq(validations.id, pass.validationId));
          let wrote = false;
          try {
            await args[6]?.(() => (wrote = true));
          } catch (error) {
            fenceError = error instanceof Error ? error : new Error(String(error));
          }
          expect(wrote).toBe(false);
          throw fenceError ?? new Error("the final fence admitted the send");
        });

        await dispatchPendingInputsForAgent(db, worker.id);

        expect(fenceError?.message).toContain("Review checkout no longer current");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("records a failed validation standing on the exact Result attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const submitted = await submitExactResult(db, s, "result-validation-failed-standing");
      await reportValidation(db, s, "result", [
        { severity: "MAJOR", title: "Member must decide whether to override" },
      ]);

      expect(
        (
          await db
            .select({ standing: resultAttempts.validationStanding })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId))
        )[0]?.standing,
      ).toBe("failed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dispatches the result-owned kick while its attempt owns the review, and kills it after", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const submitted = await submitExactResult(db, s, "result-kick-owner-fence");
      // A Result review is held until its validator runs a process to detach.
      await db
        .update(agents)
        .set({ pid: 4242 })
        .where(eq(agents.id, s.worker?.id ?? -1));
      const armed = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "automatic_validation_kick"),
          ),
        );
      expect(armed).toHaveLength(1);
      expect(armed[0]).toMatchObject({
        state: "pending",
        target: submitted.attemptId,
        payload: { ownerKind: "result", attemptId: submitted.attemptId },
      });

      // The attempt is the live deliverable review owner, so the kick runs. It
      // is the durable retry owner for a submission whose inline validation
      // request did not land, and it must reach its handler to be one.
      expect(await runEffectSweep(db, { kinds: ["automatic_validation_kick"] })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.some((call) => call[1].type === "SendInput"),
      ).toBe(true);
      const [dispatched] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, armed[0]?.id ?? ""));
      expect(dispatched?.state).toBe("succeeded");
      expect(dispatched?.lastError).toBeNull();

      // Re-arm the same kick against a review owner that has moved on. A kick
      // naming an attempt nobody is reviewing is stale work and dies.
      await db
        .update(taskEffects)
        .set({ state: "pending", lastError: null, attempts: 0 })
        .where(eq(taskEffects.id, armed[0]?.id ?? ""));
      await db
        .update(resultAttempts)
        .set({ state: "cancelled" })
        .where(eq(resultAttempts.id, submitted.attemptId));
      await runEffectSweep(db, { kinds: ["automatic_validation_kick"] });
      const [stale] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, armed[0]?.id ?? ""));
      expect(stale?.state).toBe("dead");
      expect(stale?.lastError).toBe(
        "pre-execution deliverable_review_owner fence rejected the armed effect",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["closed", "foreign_agent", "non_validator"] as const)(
    "skips automatic validation dispatch for a %s target",
    async (refusal) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await setup(db, {
          taskStatus: "running",
          coordinatorState: "idle",
          workerState: "idle",
        });
        await makeWorkerValidator(db, s.workerRoleId);
        await setEffort(db, s.taskId, "light");
        await submitExactResult(db, s, `result-kick-${refusal}`);
        const [armed] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "automatic_validation_kick"),
            ),
          );
        if (armed === undefined) throw new Error("automatic validation kick missing");

        if (refusal === "closed") {
          await db
            .update(taskStates)
            .set({
              phase: "closed",
              assessMode: "none",
              outcome: "abandoned",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, s.taskId));
        } else if (refusal === "foreign_agent") {
          const foreign = await setup(db, {
            taskStatus: "running",
            coordinatorState: "idle",
            workerState: "idle",
          });
          if (foreign.worker === undefined) throw new Error("foreign worker missing");
          const [foreignWorker] = await db
            .select({ executionGeneration: agents.executionGeneration })
            .from(agents)
            .where(eq(agents.id, foreign.worker.id))
            .limit(1);
          if (foreignWorker === undefined) throw new Error("foreign worker row missing");
          await db
            .update(validations)
            .set({
              validatorAgentId: foreign.worker.id,
              validatorExecutionGeneration: foreignWorker.executionGeneration,
            })
            .where(eq(validations.taskId, s.taskId));
        } else {
          await db.update(roles).set({ isValidator: false }).where(eq(roles.id, s.workerRoleId));
        }

        vi.mocked(sendRuntimeCommand).mockClear();
        const spawnOwnersBefore = (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
        ).filter((effect) => effect.effectKind === "agent_spawn_request").length;
        const automaticValidationKick = (EFFECT_HANDLERS as Partial<EffectHandlerRegistry>)
          .automatic_validation_kick;
        if (!automaticValidationKick) throw new Error("automatic validation handler is not routed");

        await expect(automaticValidationKick(armed, { db })).resolves.toEqual({
          outcome: "succeeded",
        });
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
            (effect) => effect.effectKind === "agent_spawn_request",
          ),
        ).toHaveLength(spawnOwnersBefore);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("replays one exact submission without duplicating its attempt or validation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const first = await submitExactResult(db, s, "result-validation-replay");
      const replay = await submitExactResult(db, s, "result-validation-replay");
      expect(replay.attemptId).toBe(first.attemptId);
      expect(
        await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, s.taskId)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(resultValidationLinks)
          .where(eq(resultValidationLinks.taskId, s.taskId)),
      ).toHaveLength(1);

      await expect(
        submitResult(
          db,
          {
            taskId: s.taskId,
            projectId: s.projectId,
            coordinatorAgentId: s.coordinator.id,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          },
          {
            commandId: "result-validation-replay",
            summary: "Conflicting output",
            include: [],
          },
        ),
      ).rejects.toThrow(/different Result submission/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits required validation as unavailable when no validator can run", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "errored",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      // No placeable runtime can birth a replacement for the errored validator.
      await db.update(runtimes).set({ status: "disconnected" });

      await expect(
        submitExactResult(db, s, "result-validation-unavailable"),
      ).resolves.toMatchObject({
        attemptState: "submitted",
        review: "awaiting_review",
        validation: { required: false, status: "not_required" },
      });
      expect(
        await db.select().from(taskResults).where(eq(taskResults.taskId, s.taskId)),
      ).toHaveLength(1);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        deliverableReviewOwner: { kind: "result_attempt" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses validation reconciliation after the exact attempt becomes stale", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      const submitted = await submitExactResult(db, s, "result-validation-stale");

      await db
        .update(resultAttempts)
        .set({ state: "cancelled" })
        .where(eq(resultAttempts.id, submitted.attemptId));

      await expect(
        ensureResultAttemptValidation(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
        }),
      ).rejects.toThrow(/attempt is stale/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps validation off while assessment remains owned by the submitted Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "off");

      const submitted = await submitExactResult(db, s, "result-validation-off");
      expect(submitted.validation).toMatchObject({ required: false, status: "not_required" });
      expect(await validationsOfKind(db, s.taskId, "result")).toEqual([]);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        deliverableReviewOwner: {
          kind: "result_attempt",
          id: submitted.attemptId,
        },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ——————————————————————————— Validator loss mid-plan-gate ——————————————— */

describe("Plan gate after validator loss", () => {
  async function runningPlanPass(db: TestDb) {
    const s = await setup(db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
      workerState: "idle",
    });
    await makeWorkerValidator(db, s.workerRoleId);
    await setEffort(db, s.taskId, "light");
    const plan = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
    const pass = must((await validationsOfKind(db, s.taskId, "plan"))[0], "running Plan pass");
    expect(pass).toMatchObject({ status: "running", planId: plan.planId });
    await flushBackgroundWork();
    return {
      s,
      input: {
        taskId: s.taskId,
        planId: plan.planId,
        validationId: pass.id,
        commandId: ulid(),
        reason: "Validator unavailable",
        expectedValidatorExecutionGeneration: pass.validatorExecutionGeneration,
        keepValidatorProcess: true,
      },
    };
  }

  it("refuses unavailable settlement for a rejected Plan with an open pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await runningPlanPass(db);
      // Keep the delayed pass live so the locked Plan status decides the outcome.
      await db.update(plans).set({ approvalStatus: "rejected" }).where(eq(plans.id, input.planId));
      const before = await resolveTaskState(db, s.taskId);
      expect(before).toMatchObject({ phase: "plan", currentPlanId: input.planId });
      expect(before?.planGate).not.toBe("awaiting_user");

      await expect(recordPlanValidationUnavailable(db, input)).rejects.toThrow(
        "current plan is not pending",
      );
      expect(await resolveTaskState(db, s.taskId)).toEqual(before);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
      expect(await validationsOfKind(db, s.taskId, "plan")).toMatchObject([{ status: "running" }]);
      expect(
        await db
          .select()
          .from(userNotifications)
          .where(
            and(
              eq(userNotifications.taskId, s.taskId),
              eq(userNotifications.category, "planApproval"),
            ),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back the unavailable settlement card without publishing a snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, input } = await runningPlanPass(db);
      const subjectRef = `plan:${input.planId}`;
      const subscriber = subscribeTestNotifications(s);
      try {
        const transaction = db.transaction.bind(db);
        const rollback = new Error("rollback unavailable settlement");
        const trap = vi.spyOn(db, "transaction").mockImplementation((run, config) =>
          transaction(async (tx) => {
            const result = await run(tx);
            const [pass] = await tx
              .select({ status: validations.status })
              .from(validations)
              .where(eq(validations.id, input.validationId));
            if (pass?.status !== "unavailable") return result;
            expect(
              await tx
                .select()
                .from(userNotifications)
                .where(eq(userNotifications.taskId, s.taskId)),
            ).toMatchObject([{ category: "planApproval", subjectRef, state: "pending" }]);
            throw rollback;
          }, config),
        );
        try {
          await expect(recordPlanValidationUnavailable(db, input)).rejects.toBe(rollback);
        } finally {
          trap.mockRestore();
        }
        await flushBackgroundWork();
        expect(await db.select().from(userNotifications)).toEqual([]);
        expect(subscriber.clients).toEqual([[], []]);
        expect(await validationsOfKind(db, s.taskId, "plan")).toMatchObject([
          { status: "running" },
        ]);

        await recordPlanValidationUnavailable(db, input);
        const card = await expectProducedNotification(db, s, "planApproval", subjectRef);
        for (const frames of subscriber.clients) {
          expect(frames).toEqual([
            expect.objectContaining({
              cards: [expect.objectContaining({ id: card.id, category: "planApproval" })],
            }),
          ]);
        }
      } finally {
        subscriber.close();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("producer matrix: plan-validation unavailable, requirePlanApproval=true: leaves the plan pending and pushes the user (no subagent nudge anywhere)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      const res = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      expect(res.approval_status).toBe("pending");

      // Validator dies with the pass in flight.
      if (!s.worker) throw new Error("expected worker");
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, s.worker.id));
      await failRunningValidationsForAgent(db, s.worker.id, 0);
      await expect(resolveTaskState(db, s.taskId)).resolves.toMatchObject({
        phase: "plan",
        planGate: "awaiting_user",
        activePlanValidationRoundId: null,
      });

      // The pass is errored and its question closed; the held plan stays
      // pending for the USER (no auto-approve, no subagent fallback nudge).
      const vals = await validationsOfKind(db, s.taskId, "plan");
      expect(vals[0]?.status).toBe("unavailable");
      const question = (
        await db
          .select()
          .from(todos)
          .where(eq(todos.id, vals[0]?.assignmentTodoId ?? ""))
          .limit(1)
      )[0];
      expect(question?.completed).toBe(true);
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("pending");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");

      const pushes = await db
        .select()
        .from(userNotifications)
        .where(
          and(
            eq(userNotifications.taskId, s.taskId),
            eq(userNotifications.category, "planApproval"),
            eq(userNotifications.state, "pending"),
          ),
        );
      expect(pushes.length).toBe(1);
      await expectProducedNotification(db, s, "planApproval", `plan:${res.planId}`);
      expect(pushes[0]?.body).toMatch(/validator agent errored: The agent stopped on an error/);

      // No Plan validation reminder is emitted
      // event may exist anywhere in this flow.
      const systemInputs = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
      expect(
        systemInputs.filter(
          (e) => (e.payload as { kind?: string }).kind === "plan_validation_findings_nudge",
        ).length,
      ).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /** A Plan in a running round of first reviews, with each pass's ending as a function. */
  async function reviewedPlan(
    db: TestDb,
    input: { passes: number; requirePlanApproval: boolean; reverifyLast?: boolean },
  ) {
    const s = await setup(db, {
      taskStatus: "planning",
      requirePlanApproval: input.requirePlanApproval,
      coordinatorState: "idle",
      withWorker: false,
    });
    const topology = await createValidatorTopology(db, s, { count: input.passes });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(db, {
      planId,
      taskId: s.taskId,
      content: "Review with several validators",
    });
    const requester = { kind: "system" as const, validatorOwnerTaskId: s.taskId };
    const round = await openRound(db, {
      target: { kind: "plan", taskId: s.taskId, planId },
      requester,
      passes: topology.validators.map((validator, index) => ({
        roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
        assignment: "Review the Plan",
        requester,
        ...(input.reverifyLast === true && index === input.passes - 1
          ? { purpose: "reverify" as const }
          : {}),
      })),
    });
    await flushBackgroundWork();
    const rows = await validationsOfKind(db, s.taskId, "plan");
    const passAt = (index: number) =>
      must(
        rows.find((row) => row.id === round.validations[index]?.validationId),
        "round pass",
      );
    const validatorOf = (index: number) => must(passAt(index).validatorAgentId, "validator");
    const queue = (index: number) =>
      db
        .update(validations)
        .set({ status: "queued" })
        .where(eq(validations.id, passAt(index).id));
    return {
      s,
      planId,
      roundId: round.roundId,
      lose: async (index: number) => {
        await failRunningValidationsForAgent(
          db,
          validatorOf(index),
          passAt(index).validatorExecutionGeneration,
        );
        await flushBackgroundWork();
      },
      complete: async (index: number) => {
        const pass = passAt(index);
        const validator = await passValidator(db, pass);
        await completeValidationPass(db, {
          validationId: pass.id,
          todoId: must(pass.assignmentTodoId, "assignment"),
          summary: "No findings.",
          senderAgentId: validator.id,
          senderWire: validator.wireName,
          commandId: `complete:${pass.id}`,
        });
        await flushBackgroundWork();
      },
      /** The pass waits for its validator, which errors before it can start. */
      loseQueued: async (index: number) => {
        await queue(index);
        await db
          .update(agents)
          .set({ state: "errored" })
          .where(eq(agents.id, validatorOf(index)));
        const promoted = await promoteDeferredValidationPasses(db, validatorOf(index));
        expect(promoted.settled).toEqual([passAt(index).id]);
        await flushBackgroundWork();
      },
      /** The pass waits for its validator, whose runtime a member deletes. */
      deleteQueuedRuntime: async (index: number) => {
        await queue(index);
        const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
        await db
          .update(agents)
          .set({ runtimeId })
          .where(eq(agents.id, validatorOf(index)));
        const publication = captureValidationEntityPublication(db);
        await db.transaction((tx) =>
          terminalizeValidationReservationsForRuntimesInTransaction(tx, [runtimeId], publication),
        );
        await publication.publish();
        await flushBackgroundWork();
      },
      pushes: () =>
        db
          .select({
            body: userNotifications.body,
            subjectRef: userNotifications.subjectRef,
            state: userNotifications.state,
          })
          .from(userNotifications)
          .where(
            and(
              eq(userNotifications.taskId, s.taskId),
              eq(userNotifications.category, "planApproval"),
            ),
          ),
    };
  }

  it.each(["completed", "lost", "reverify-lost", "lost while queued", "runtime deleted"] as const)(
    "keeps the Plan in validation after one of two passes is lost, until the other is %s",
    async (ending) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await reviewedPlan(db, {
          passes: 2,
          requirePlanApproval: true,
          reverifyLast: ending === "reverify-lost",
        });
        await f.lose(0);
        await expect(resolveTaskState(db, f.s.taskId)).resolves.toMatchObject({
          planGate: "validating",
          activePlanValidationRoundId: f.roundId,
        });
        expect(await f.pushes()).toEqual([]);

        if (ending === "completed") await f.complete(1);
        else if (ending === "lost while queued") await f.loseQueued(1);
        else if (ending === "runtime deleted") await f.deleteQueuedRuntime(1);
        else await f.lose(1);
        await expect(resolveTaskState(db, f.s.taskId)).resolves.toMatchObject({
          planGate: "awaiting_user",
          activePlanValidationRoundId: null,
        });
        const raised = await f.pushes();
        expect(raised.map((push) => push.subjectRef)).toEqual([`plan:${f.planId}`]);
        if (ending !== "completed")
          expect(raised[0]?.body).toContain("the validator agent became unavailable");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { name: "its only pass is lost while queued", passes: 1, end: "loseQueued" },
    { name: "the runtime of its only pass is deleted", passes: 1, end: "deleteQueuedRuntime" },
    { name: "the last pass is lost while queued after a clean one", passes: 2, end: "loseQueued" },
  ] as const)("asks the owner to decide the Plan when $name", async ({ passes, end }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await reviewedPlan(db, { passes, requirePlanApproval: true });
      if (passes === 2) await f.complete(0);
      expect(await f.pushes()).toEqual([]);
      await f[end](passes - 1);
      await expect(resolveTaskState(db, f.s.taskId)).resolves.toMatchObject({
        planGate: "awaiting_user",
        activePlanValidationRoundId: null,
      });
      expect(await f.pushes()).toEqual([
        expect.objectContaining({ subjectRef: `plan:${f.planId}`, state: "pending" }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["a clean pass follows a lost one", "a lost pass follows a clean one"] as const)(
    "requirePlanApproval=false: approves the Plan when %s",
    async (order) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await reviewedPlan(db, { passes: 2, requirePlanApproval: false });
        if (order === "a clean pass follows a lost one") {
          await f.lose(0);
          await f.complete(1);
        } else {
          await f.complete(0);
          await f.lose(1);
        }
        const [plan] = await db.select().from(plans).where(eq(plans.id, f.planId));
        expect(plan?.approvalStatus).toBe("approved");
        expect((await f.pushes()).filter((push) => push.state === "pending")).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("requirePlanApproval=false: still waits for an explicit user override", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");

      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");

      if (!s.worker) throw new Error("expected worker");
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, s.worker.id));
      await failRunningValidationsForAgent(db, s.worker.id, 0);
      await expect(resolveTaskState(db, s.taskId)).resolves.toMatchObject({
        phase: "plan",
        planGate: "awaiting_user",
        activePlanValidationRoundId: null,
      });

      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("pending");
      expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
      expect(
        (
          await db
            .select()
            .from(userNotifications)
            .where(
              and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
            )
        ).some((n) => n.category === "planApproval"),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("is a no-op when the effort is off or no plan is pending", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // ── variant: effort off (a manually requested pass dies) — the pending
      //    plan is left alone and the recovery fires no push.
      {
        const s = await setup(db, {
          taskStatus: "planning",
          requirePlanApproval: true,
          coordinatorState: "idle",
          workerState: "idle",
          taskNumber: 1,
          taskSlug: "task-1",
        });
        await makeWorkerValidator(db, s.workerRoleId);
        // effort stays 'off'; a user-requested Validate pass is in flight.
        await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
        // The non-held submit itself pushes planApproval — flush it, then
        // clear so only the RECOVERY's pushes count below.
        await flushBackground();
        const { requestValidation } = await import("@/server/engine/validation");
        await requestValidation(db, { taskId: s.taskId, kind: "plan" });

        if (!s.worker) throw new Error("expected worker");
        await db.update(agents).set({ state: "errored" }).where(eq(agents.id, s.worker.id));
        await failRunningValidationsForAgent(db, s.worker.id, 0);

        expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("pending");
        expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
        expect(
          (
            await db
              .select()
              .from(userNotifications)
              .where(
                and(eq(userNotifications.taskId, s.taskId), eq(userNotifications.state, "pending")),
              )
          ).some((n) => n.category === "planApproval"),
        ).toBe(true);
      }

      // ── variant: gated effort but no pending plan (already rejected) → no-op
      {
        const s = await setup(db, {
          taskStatus: "planning",
          requirePlanApproval: true,
          coordinatorState: "idle",
          workerState: "idle",
          taskNumber: 2,
          taskSlug: "task-2",
        });
        await makeWorkerValidator(db, s.workerRoleId);
        await setEffort(db, s.taskId, "light");
        await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
        await reportValidation(db, s, "plan", [{ severity: "MAJOR", title: "nope" }]);
        // A rejected Plan cannot acquire another validation owner.
        const { requestValidation } = await import("@/server/engine/validation");
        await expect(requestValidation(db, { taskId: s.taskId, kind: "plan" })).rejects.toThrow(
          /not pending/,
        );

        expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("rejected");
        expect(await readTaskStatus(db, (await loadTask(db, s.taskId))?.id)).toBe("planning");
        expect(
          (
            await db
              .select()
              .from(userNotifications)
              .where(
                and(
                  eq(userNotifications.taskId, s.taskId),
                  eq(userNotifications.category, "planApproval"),
                  eq(userNotifications.state, "pending"),
                ),
              )
          ).length,
        ).toBe(0);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ——————————————————————————— approvePlan validation gate ———————————————— */

describe("approvePlan validation gate", () => {
  it("approves against the exact live round by cancelling it atomically", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      const running = (await validationsOfKind(db, s.taskId, "plan"))[0];
      if (!running?.assignmentTodoId || !s.worker) {
        throw new Error("expected running plan validation");
      }
      const action = await explicitPlanApprovalCredentials(db, s.taskId);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      if (!running.roundId) throw new Error("expected validation round");

      const approval = await caller.approvePlan({
        projectId: s.projectId,
        taskId: s.taskId,
        validationRoundId: running.roundId,
        ...action,
      });
      expect(approval).toMatchObject({
        ok: true,
        commandOutcome: { kind: "approvePlan", replayed: false, state: "accepted" },
      });
      expect(approval.commandOutcome.eventId).toBeTypeOf("string");
      expect(approval.commandOutcome.committedVersion).toBeTypeOf("number");
      await expect(
        completeValidationPass(db, {
          validationId: running.id,
          todoId: running.assignmentTodoId,
          summary: "Late completion.",
          senderAgentId: s.worker.id,
          senderWire: s.worker.wireName,
          commandId: `late-completion:${running.id}`,
        }),
      ).rejects.toThrow(/already cancelled|no longer open/);
      const [stored] = await db.select().from(validations).where(eq(validations.id, running.id));
      expect(stored).toMatchObject({
        status: "cancelled",
      });
      expect((await latestPlan(db, s.taskId))?.approvalStatus).toBe("approved");
      const state = await resolveTaskState(db, s.taskId);
      expect(state?.activePlanValidationRoundId).toBeNull();
      const coordinatorInputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(
        coordinatorInputs.filter((input) => input.payload.includes("Plan approved")),
      ).toHaveLength(1);
      expect(
        coordinatorInputs.filter(
          (input) =>
            input.notificationId === `validation-round:${running.roundId}:cancellation-settlement`,
        ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ————————————————————— recycling validator at admission ————————————————— */

describe("plan gate against a recycling validator", () => {
  it("defers the gated pass, cancels it with the superseded plan, and runs the replacement on a fresh instance", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await setEffort(db, s.taskId, "light");
      if (!s.worker) throw new Error("expected worker");
      const validatorId = s.worker.id;
      const armed = {
        validatorRecycleToken: `validator:${String(validatorId)}:recycle:0`,
        validatorRecycleStopConfirmedAt: null,
      };
      await db.update(agents).set(armed).where(eq(agents.id, validatorId));

      const first = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
      const [deferred] = await validationsOfKind(db, s.taskId, "plan");
      expect(deferred).toMatchObject({ status: "queued", validatorExecutionGeneration: 0 });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation:${String(deferred?.id)}:assignment`),
          ),
      ).toHaveLength(0);

      // The resubmission supersedes the plan. A deferred pass is as live as a
      // running one here: left behind it would hold the round open and refuse
      // the replacement's admission.
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 2", {
        currentPlanId: first.planId,
      });
      const passes = await validationsOfKind(db, s.taskId, "plan");
      expect(passes.find((pass) => pass.id === deferred?.id)?.status).toBe("cancelled");
      const replacement = passes.find((pass) => pass.id !== deferred?.id);
      expect(replacement).toMatchObject({ status: "running" });
      const [fresh] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, replacement?.validatorAgentId ?? -1));
      expect(fresh).toMatchObject({ roleId: s.workerRoleId, instanceIndex: 2 });
      expect(fresh?.id).not.toBe(validatorId);
      expect((await db.select().from(agents).where(eq(agents.id, validatorId)))[0]).toMatchObject(
        armed,
      );
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(
              pendingAgentInputs.notificationId,
              `validation:${String(replacement?.id)}:assignment`,
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ————————————————— plan supersession on a live validator ————————————————— */

async function connectValidator(db: TestDb, runtimeId: string, activeConnectionSeq = 1) {
  const connectionId = crypto.randomUUID();
  const session = { runtimeId, connectionId, activeConnectionSeq };
  await connectTestRuntime(db, runtimeId, { session });
  runtimeAuthority.current = sessionAuthority(runtimeId, connectionId, activeConnectionSeq);
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  return session;
}

/**
 * A live validator on a connected runtime whose session authority the
 * runtime_stop handler can hold, so the recycle stop confirms through the
 * production handler.
 */
async function liveValidatorOnConnectedRuntime(db: TestDb, s: ScaffoldResult) {
  if (!s.worker) throw new Error("expected worker");
  await makeWorkerValidator(db, s.workerRoleId);
  const [worker] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
  if (!worker?.runtimeId) throw new Error("validator has no runtime");
  await connectValidator(db, worker.runtimeId);
  await db
    .update(agents)
    .set({ pid: 4242, sessionId: "validator-session", sessionStartedAt: new Date(0) })
    .where(eq(agents.id, worker.id));
  await seedAgentLifecycleProjection(db, worker.id);
  return worker;
}

async function assignmentInput(db: TestDb, validationId: string | undefined) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, `validation:${String(validationId)}:assignment`));
}

/** Submit v1, leave its pass running, submit v2: v2 runs on a fresh instance while v1's recycles. */
async function supersedeRunningPlanPass(db: TestDb, s: ScaffoldResult) {
  const validator = await liveValidatorOnConnectedRuntime(db, s);
  await setEffort(db, s.taskId, "light");
  const generation = validator.executionGeneration;

  const first = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 1");
  const [v1] = await validationsOfKind(db, s.taskId, "plan");
  expect(v1).toMatchObject({ status: "running", validatorExecutionGeneration: generation });
  // A Plan pass reviews in the validator's current worktree: no checkout, no head.
  const planCommands = vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map((call) => call[1])
    .filter((command) => "agentId" in command && command.agentId === String(validator.id));
  expect(planCommands.map((command) => command.type)).toContain("SendInput");
  expect(planCommands).not.toContainEqual(expect.objectContaining({ type: "CheckoutReviewHead" }));
  expect(
    planCommands.some(
      (command) => command.type === "SendInput" && command.reviewHeadSha !== undefined,
    ),
  ).toBe(false);

  await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "Phase 2", {
    currentPlanId: first.planId,
  });
  const passes = await validationsOfKind(db, s.taskId, "plan");
  expect(passes.find((pass) => pass.id === v1?.id)?.status).toBe("cancelled");
  const v2 = passes.find((pass) => pass.id !== v1?.id);
  expect(v2).toMatchObject({ status: "running" });
  expect(v2?.validatorAgentId).not.toBe(validator.id);
  expect(await assignmentInput(db, v2?.id)).toHaveLength(1);

  const token = `validator:${String(validator.id)}:recycle:${String(generation)}`;
  const [armed] = await db.select().from(agents).where(eq(agents.id, validator.id));
  expect(armed).toMatchObject({
    validatorRecycleToken: token,
    validatorRecycleStopConfirmedAt: null,
  });
  const stops = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.agentId, String(validator.id)),
      ),
    );
  expect(stops).toHaveLength(1);
  expect(stops[0]).toMatchObject({
    taskId: s.taskId,
    executionGeneration: generation,
    spawnIncarnationId: validator.turnIncarnationId,
  });
  expect(stops[0]?.payload).toMatchObject({ validatorRecycleToken: token });

  const sweep = await runEffectSweep(db, { effectIds: [stops[0]?.id ?? ""], limit: 1 });
  expect(sweep.completed).toBe(1);

  const [confirmed] = await db.select().from(agents).where(eq(agents.id, validator.id));
  expect(confirmed?.executionGeneration).toBe(generation + 1);
  expect(confirmed?.validatorRecycleStopConfirmedAt).toBeInstanceOf(Date);
  return { validator, confirmed };
}

describe("cancelling a round reviewed by a goal-owned validator", () => {
  it("arms the recycle stop on the goal task, and the stop dispatches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      // The scaffold task is the goal and its worker the goal-owned reviewer.
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      const childId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          ...(await fixtureCodePin(db, s.projectId)),
          id: childId,
          projectId: s.projectId,
          number: 1001,
          slug: "reviewed-child",
          title: "Child",
          content: "Child",
          workflowId: s.workflowId,
          createdBy: s.userId,
          goalTaskId: s.taskId,
          parentTaskId: s.taskId,
          deliveryCode: "not_required",
          resultRequirement: "required",
        }),
        commandId: ulid(),
        ingress: "scheduler",
        receipt: { scope: "task", scopeId: childId },
      });
      await installLegacyTaskStatusPreset(db, childId, "planning");
      const child = { ...s, taskId: childId };
      const validator = await liveValidatorOnConnectedRuntime(db, s);
      const generation = validator.executionGeneration;
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        planId,
        taskId: childId,
        content: "Phase 1",
      });
      const round = await seedValidationRound(db, child, {
        target: { targetKind: "plan", planId },
        passes: [
          {
            kind: "plan",
            status: "running",
            requestedRoleId: s.workerRoleId,
            requestedRoleSlug: "validator",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "goalie",
            requesterTaskId: s.taskId,
            requestedByAgentId: s.coordinator.id,
            validatorAgentId: validator.id,
            validatorExecutionGeneration: generation,
          },
        ],
      });

      await cancelRound(db, { roundId: round.roundId, reason: "Review cancelled" });

      const token = `validator:${String(validator.id)}:recycle:${String(generation)}`;
      const [armed] = await db.select().from(agents).where(eq(agents.id, validator.id));
      expect(armed).toMatchObject({
        taskId: s.taskId,
        validatorRecycleToken: token,
        validatorRecycleStopConfirmedAt: null,
      });
      const [goalState] = await db
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      const stops = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.agentId, String(validator.id)),
          ),
        );
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({
        taskId: s.taskId,
        originCycle: goalState?.cycle,
        executionGeneration: generation,
        spawnIncarnationId: validator.turnIncarnationId,
      });
      expect(stops[0]?.payload).toMatchObject({ validatorRecycleToken: token });

      const sweep = await runEffectSweep(db, { effectIds: [stops[0]?.id ?? ""], limit: 1 });
      expect(sweep.completed).toBe(1);
      const [confirmed] = await db.select().from(agents).where(eq(agents.id, validator.id));
      expect(confirmed?.executionGeneration).toBe(generation + 1);
      expect(confirmed?.validatorRecycleStopConfirmedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("plan supersession while its pass runs", () => {
  it("runs the replacement on a fresh instance and recycles the superseded validator with its session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setup(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "idle",
        workerState: "idle",
      });
      const { confirmed } = await supersedeRunningPlanPass(db, s);
      expect(confirmed).toMatchObject({ sessionId: "validator-session" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("deferred solo Result round", () => {
  async function soloTask(db: TestDb) {
    const s = await setup(db, {
      taskStatus: "running",
      coordinatorState: "idle",
      workerState: "idle",
    });
    await makeWorkerValidator(db, s.workerRoleId);
    await setEffort(db, s.taskId, "light");
    return s;
  }

  it("admits the attempt with validation required and no round while the review dream is owed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await soloTask(db);
      const submitted = await submitExactResult(db, s, "deferred-submit", {
        reviewDreamOwed: true,
      });
      expect(submitted.validation).toMatchObject({ required: true, status: "pending" });
      expect(await validationsOfKind(db, s.taskId, "result")).toHaveLength(0);
      const facts = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(facts.some((row) => row.eventType === "ResultReadyForReview")).toBe(false);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "automatic_validation_kick"),
            ),
          ),
      ).toHaveLength(0);
      expect(await taskOwesDeferredResultRound(db, s.taskId)).toBe(true);
      expect(
        await resultAssessmentSafetyBlocker(db, {
          taskId: s.taskId,
          coordinatorAgentId: s.coordinator.id,
          attemptId: submitted.attemptId,
        }),
      ).toBe("coordinator_dream_pending");

      // Automatic acceptance needs a completed validation.
      await spendCoordinatorReviewDream(db, s);
      await maybeAutoAcceptResultAttempt(db, {
        taskId: s.taskId,
        attemptId: submitted.attemptId,
        ingress: "runtime_signal",
      });
      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, submitted.attemptId));
      expect(attempt?.state).toBe("submitted");

      expect(
        await openDeferredResultValidationRound(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
        }),
      ).toBe(true);
      expect(await validationsOfKind(db, s.taskId, "result")).toMatchObject([
        { status: "running", attemptId: submitted.attemptId },
      ]);
      expect(await taskOwesDeferredResultRound(db, s.taskId)).toBe(false);
      expect(
        await openDeferredResultValidationRound(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
        }),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses every manual Result validation while the deferred round is owed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await soloTask(db);
      const submitted = await submitExactResult(db, s, "deferred-manual", {
        reviewDreamOwed: true,
      });
      const credentials = await validationCredentials(db, s.taskId, {
        kind: "result_attempt",
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const manualRequest = {
        projectId: s.projectId,
        taskId: s.taskId,
        kind: "result" as const,
        ...credentials,
      };
      const owed = /waiting for the coordinator's memory review/;
      await expect(caller.requestValidation(manualRequest)).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringMatching(owed) as string,
      });
      // A coordinator-requested round (`openRound`).
      await expect(
        openRound(db, {
          target: {
            kind: "result",
            taskId: s.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
          },
          requester: {
            kind: "coordinator",
            validatorOwnerTaskId: s.taskId,
            requestedByAgentId: s.coordinator.id,
          },
          passes: [{ purpose: "fresh", assignment: "Validate the Result." }],
          commandId: "deferred-manual-coordinator",
        }),
      ).rejects.toThrow(owed);
      // Retry.
      await expect(
        ensureResultAttemptValidation(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
          nextPass: { commandId: "deferred-manual-retry" },
        }),
      ).rejects.toThrow(owed);
      // A validator that cannot run must not record a target-level
      // unavailability on the owed attempt either.
      await db.update(roles).set({ isValidator: false }).where(eq(roles.id, s.workerRoleId));
      await expect(
        caller.requestValidation({
          ...manualRequest,
          commandId: "deferred-manual-unavailable",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringMatching(owed) as string,
      });
      await expect(
        ensureResultAttemptValidation(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
          nextPass: { commandId: "deferred-manual-retry-unavailable" },
        }),
      ).rejects.toThrow(owed);
      await makeWorkerValidator(db, s.workerRoleId);

      const facts = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(facts.some((row) => row.eventType === "ValidationUnavailable")).toBe(false);
      expect(await validationsOfKind(db, s.taskId, "result")).toHaveLength(0);
      expect(await taskOwesDeferredResultRound(db, s.taskId)).toBe(true);

      await spendCoordinatorReviewDream(db, s);
      expect(
        await openDeferredResultValidationRound(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
        }),
      ).toBe(true);
      expect(await validationsOfKind(db, s.taskId, "result")).toMatchObject([
        { status: "running", attemptId: submitted.attemptId, automatic: true },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("opens the round after a reconnect snapshot lands the coordinator idle mid-dream", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await soloTask(db);
      const submitted = await submitExactResult(db, s, "deferred-reconnect", {
        reviewDreamOwed: true,
      });
      const runtimeId = await connectResultProbeRuntime(db, s.coordinator.id);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: TEST_CONNECTION_ID,
          activeConnectionSeq: 0,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH });
      runtimeAuthority.current = sessionAuthority(runtimeId, TEST_CONNECTION_ID, 0);
      // The dream ran and its prompt was consumed; its Idle never landed.
      await db
        .update(agents)
        .set({ state: "working", dreamingRequestedAt: new Date() })
        .where(eq(agents.id, s.coordinator.id));

      await handleRuntimeSignal(
        activeAgentsSignal([
          {
            agentId: String(s.coordinator.id),
            state: "idle",
            pid: 4400,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          },
        ]),
        testSignalContext({
          runtimeId,
          connectionId: TEST_CONNECTION_ID,
          sessionAuthority: runtimeAuthority.current,
          signalId: crypto.randomUUID(),
        }),
      );
      const [coordinator] = await db
        .select({
          dreamingRequestedAt: agents.dreamingRequestedAt,
          lastDreamCompletedAt: agents.lastDreamCompletedAt,
        })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      expect(coordinator?.dreamingRequestedAt).toBeNull();
      expect(coordinator?.lastDreamCompletedAt).toBeInstanceOf(Date);

      await runQuiescenceForTask(db, { taskId: s.taskId });
      expect(await validationsOfKind(db, s.taskId, "result")).toMatchObject([
        { status: "running", attemptId: submitted.attemptId },
      ]);
      expect(await taskOwesDeferredResultRound(db, s.taskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dream spent", "memory off", "workers"] as const)(
    "opens the round at submission with %s",
    async (variant) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await soloTask(db);
        if (variant === "memory off")
          await db
            .update(projects)
            .set({ memoryEnabled: false })
            .where(eq(projects.id, s.projectId));
        if (variant === "workers") {
          const roleId = await addWorkerRole(db, s);
          await db.insert(agents).values({
            taskId: s.taskId,
            roleId,
            wireName: "builder",
            worktreePath: "/test/builder",
            branchName: "builder",
            instanceIndex: 1,
            state: "idle",
            agentConfig: { type: "claude", model: "sonnet" },
          });
        }
        const submitted = await submitExactResult(db, s, `undeferred-${variant}`, {
          reviewDreamOwed: variant !== "dream spent",
        });
        expect(submitted.validation).toMatchObject({ required: true, status: "running" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("records validation unavailable when no pass remains for the deferred round", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await soloTask(db);
      const submitted = await submitExactResult(db, s, "deferred-unavailable", {
        reviewDreamOwed: true,
      });
      await setEffort(db, s.taskId, "off");
      const open = () =>
        openDeferredResultValidationRound(db, {
          taskId: s.taskId,
          attemptId: submitted.attemptId,
        });
      expect(await open()).toBe(true);
      expect(await validationsOfKind(db, s.taskId, "result")).toHaveLength(0);
      const unavailable = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "ValidationUnavailable")));
      expect(unavailable).toHaveLength(1);
      expect(await open()).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["accept", "request changes"] as const)(
    "lets the owner %s a deferred attempt, which then owes no round",
    async (verdict) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await soloTask(db);
        // No pull request is owed, so the publication gate does not hold the plain Accept.
        await updateTaskPolicy(db, s.taskId, { deliveryCode: "not_required" });
        const submitted = await submitExactResult(db, s, `deferred-${verdict}`, {
          reviewDreamOwed: true,
        });
        if (verdict === "accept")
          await acceptResultAttempt(db, {
            taskId: s.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: s.userId },
            decision: "accept",
            commandId: "deferred-owner-accept",
          });
        else
          await requestResultChangesAs(db, {
            taskId: s.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: s.userId },
            feedback: "Change it.",
            commandId: "deferred-owner-changes",
          });
        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(attempt?.state).toBe(verdict === "accept" ? "accepted" : "changes_requested");
        expect(
          await openDeferredResultValidationRound(db, {
            taskId: s.taskId,
            attemptId: submitted.attemptId,
          }),
        ).toBe(false);
        expect(await validationsOfKind(db, s.taskId, "result")).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
