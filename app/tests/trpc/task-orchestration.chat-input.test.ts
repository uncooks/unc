import { mcpSubmitPlan } from "@/server/engine/plan";
import { formatTaskRef } from "@/lib/unc-ref";
import { activeTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { seedForgeItemReads } from "../helpers/forge-routing";
import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { userNotifications } from "@/server/db/schema";
import { ackTaskNotifications } from "@/server/notifications/notifications";
import { formatUserMentionLink } from "@/lib/custom-link";
import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { updateTaskPolicy, scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { tryIncrementAndMaybeError } from "@/server/engine/system-input-counter";
import { projectChatAttemptState } from "@/lib/chat-attempt-state";
import { flushBackgroundWork } from "@/server/engine/background";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { actionCredentials } from "../helpers/action-envelope";
import {
  confirmTestAgentDataRemoval,
  connectTestRuntime,
  createTestRuntime,
} from "../helpers/runtime-fixtures";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  agentDataRemovals,
  agents,
  events,
  pendingAgentInputs,
  runtimes,
  taskChannels,
  taskAttachments,
  taskDormantEpisodeOwners,
  taskEffects,
  tasks,
  taskStates,
  todos,
} from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { mcpAskUser } from "@/server/engine/todo-create";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";
import {
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  activeAgentsSignal,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { answerQuestionAsUser, runBrowserQuestionAction } from "@/server/engine/todos";
import { resolveTaskState } from "@/server/task-state/resolve";
import { and, asc, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  claimPendingInputDispatchRow,
  dispatchPendingInputsForAgent,
} from "@/server/engine/delivery";
import {
  advanceDocumentAttachmentAsHuman,
  grantDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { recoverDormantConversationWake } from "@/server/engine/dormancy-wake";
import { recoverSuccessfulFollowupInput } from "@/server/engine/followup-repair";
import { executeSpawnWorker } from "@/server/engine/lifecycle";
import {
  consumeDeliveredInput,
  PENDING_INPUT_CLAIM_TTL_MS,
  PENDING_INPUT_IDLE_GRACE_MS,
  sweepLostPendingInputDeliveries,
  sweepOwnerlessPendingInputs,
} from "@/server/engine/pending-input-outbox";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected, registerStubRuntimeSocket } from "@/server/runtime/connection";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { runDueWorkJobBatch } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { readTaskStatus } from "../helpers/task-lifecycle";
import {
  FIXTURE_GIT_ROUTE,
  mockFixtureGitProbe,
  removeUnverifiedCheckout,
  scaffoldVerifiedGitTask,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
/**
 * Coverage for the task-orchestration chat-input trio: `sendCoordinatorInput`,
 * `answerUserQuestion`, `dismissUserQuestion`. All three share the same
 * completed-task "follow-up" branch (reopen the coordinator via
 * `maybeReopenCoordinatorForFollowup` before delivering) and the same
 * `getProjectForUser` + task-row cross-project NOT_FOUND guard. None of
 * these three had any direct test assertions before this file (per the
 * task-orchestration.ts router audit) — only incidentally exercised for an
 * unrelated bug (nudge_loop recovery) in
 * answer-dismiss-user-question-failed-nudge-loop.test.ts.
 */

// ---------------------------------------------------------------------------
// Module mocks — only exercised by completed-task reopen ("follow-up") tests.
// Every other test in this file leaves runtimeId unset, so these mocks are
// simply never reached (matches the pattern in task.stop-agent.test.ts /
// spawn-coordinator-model-preserve.test.ts).
// ---------------------------------------------------------------------------
/** The coordinator note a chat carries while a Result attempt owns review. */
const RESULT_REVIEW_NOTE_TEXT = "This message did not reopen execution";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) => ({
      runtimeId,
      connectionId: actual.authorityForRuntime(runtimeId)?.connectionId ?? TEST_CONNECTION_ID,
      activeConnectionSeq: actual.authorityForRuntime(runtimeId)?.activeConnectionSeq ?? 1,
      assertHeld: () => Promise.resolve(),
      runFenced: <T>(db: Db, fn: (tx: Db) => Promise<T>) => fn(db),
    })),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (_runtimeId, _command, _timeoutMs, _authority, _commandId, beforeDispatch) => {
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      },
    ),
  };
});

vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return { ...actual, executeSpawnWorker: vi.fn(() => Promise.resolve()) };
});

// Passthrough, so one fold-in test can fail the chat admission after the
// follow-up's close has run in the same transaction.
vi.mock("@/server/engine/pending-input-insert", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/pending-input-insert")>(
    "@/server/engine/pending-input-insert",
  );
  return { ...actual, insertPendingAgentInput: vi.fn(actual.insertPendingAgentInput) };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(
    async (_runtimeId, _command, _timeoutMs, _authority, _commandId, beforeDispatch) => {
      await beforeDispatch?.();
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    },
  );
  vi.mocked(executeSpawnWorker).mockReset();
  vi.mocked(executeSpawnWorker).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;
type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

function buildCtx(db: Db, s: Pick<Scaffold, "userId" | "accountId">, name = "testuser") {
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
        name,
        email: "u@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/** Pin a connected runtime to both the coordinator agent and the task. */
async function pinConnectedRuntime(db: Db, s: Scaffold) {
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, runtimeId, { session: registerStubRuntimeSocket(runtimeId) });
  await db
    .update(agents)
    .set({ runtimeId, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.id, s.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  return runtimeId;
}

async function appendCoordinatorExit(db: Db, s: Scaffold) {
  const [task] = await db
    .select({ runtimeId: tasks.runtimeId })
    .from(tasks)
    .where(eq(tasks.id, s.taskId));
  const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!task?.runtimeId || !owner?.turnIncarnationId || !owner.lastLifecycleEventId) {
    throw new Error("retiring coordinator identity missing");
  }
  const runtimeId = task.runtimeId;
  const spawnIncarnationId = owner.turnIncarnationId;
  return db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: s.taskId,
      agentId: owner.id,
      dedupeKey: `test:composer-retiring-exit:${s.taskId}`,
      previousLifecycleEventId: owner.lastLifecycleEventId,
      source: "runtime",
      payload: {
        type: "AgentLifecycleExited",
        agentId: owner.id,
        runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      },
    }),
  );
}

async function projectCoordinatorReady(db: Db, s: Scaffold) {
  const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!owner?.runtimeId || !owner.turnIncarnationId || !owner.lastLifecycleEventId) {
    throw new Error("replacement coordinator identity missing");
  }
  const runtimeId = owner.runtimeId;
  const spawnIncarnationId = owner.turnIncarnationId;
  const spawned = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: s.taskId,
      agentId: owner.id,
      dedupeKey: `test:composer-replacement-spawned:${s.taskId}`,
      previousLifecycleEventId: owner.lastLifecycleEventId,
      source: "runtime",
      payload: {
        type: "AgentLifecycleSpawned",
        agentId: owner.id,
        runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId,
        pid: 4343,
        turnEpoch: owner.turnEpoch,
      },
    }),
  );
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: s.taskId,
      agentId: owner.id,
      dedupeKey: `test:composer-replacement-idle:${s.taskId}`,
      previousLifecycleEventId: spawned.event.id,
      source: "runtime",
      payload: {
        type: "AgentLifecycleStateChanged",
        agentId: owner.id,
        runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId,
        turnEpoch: owner.turnEpoch,
        state: "idle",
      },
    }),
  );
}

async function parkComposerTask(db: Db, s: Scaffold) {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
  });
  await connectTestRuntime(db, runtimeId, { session: registerStubRuntimeSocket(runtimeId) });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  const [baseline] = await db
    .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
    .from(agents)
    .where(eq(agents.id, s.coordinator.id));
  const requested = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      dedupeKey: `composer-park-spawn:${s.taskId}`,
      previousLifecycleEventId: baseline?.lastLifecycleEventId ?? null,
      source: "system",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      },
    }),
  );
  const spawned = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      dedupeKey: `composer-park-spawned:${s.taskId}`,
      previousLifecycleEventId: requested.event.id,
      source: "runtime",
      payload: {
        type: "AgentLifecycleSpawned",
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        pid: 4242,
        turnEpoch: 0,
      },
    }),
  );
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      dedupeKey: `composer-park-idle:${s.taskId}`,
      previousLifecycleEventId: spawned.event.id,
      source: "runtime",
      payload: {
        type: "AgentLifecycleStateChanged",
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        turnEpoch: 1,
        state: "idle",
      },
    }),
  );
  const anchor = new Date(Date.now() - 60_000);
  await updateTaskPolicy(db, s.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    origin: "channel",
    dormancyStartedAt: anchor,
    dormantReleasedAt: null,
  });
  const owners = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
  const parked = await applyDormancyPark(db, {
    taskId: s.taskId,
    now: new Date(),
    anchor,
    agents: owners,
  });
  if (!parked.parked) throw new Error("composer task did not park");
}

async function setComposerRuntimeStatus(db: Db, s: Scaffold, status: "connected" | "disconnected") {
  const [task] = await db
    .select({ runtimeId: tasks.runtimeId })
    .from(tasks)
    .where(eq(tasks.id, s.taskId));
  if (!task?.runtimeId) throw new Error("composer runtime missing");
  await db.update(runtimes).set({ status }).where(eq(runtimes.id, task.runtimeId));
}

async function seedReadyClosedFollowup(db: Db, withWorker = false) {
  const s = await scaffoldTask(db, {
    taskStatus: "completed",
    coordinatorState: "unknown",
    withWorker,
  });
  await installClosedLifecycleHead(db, s.taskId);
  await seedVerifiedGitCoordinator(db, s);
  await pinConnectedRuntime(db, s);
  const state = await resolveTaskState(db, s.taskId);
  const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (state?.phase !== "closed" || !owner) throw new Error("closed owner missing");
  const [stateRow] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
  if (!stateRow?.lastLifecycleEventId) throw new Error("closed lifecycle head missing");
  await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.taskId, s.taskId));
  await appendCoordinatorExit(db, s);
  return s;
}

async function makeClosedFollowupDispositionReady(db: Db, s: Scaffold) {
  await pinConnectedRuntime(db, s);
  const state = await resolveTaskState(db, s.taskId);
  const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  const [stateRow] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
  if (state?.phase !== "closed" || !owner || !stateRow?.lastLifecycleEventId) {
    throw new Error("closed follow-up owner missing");
  }
  await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.taskId, s.taskId));
  await appendCoordinatorExit(db, s);
}

async function installClosedLifecycleHead(db: Db, taskId: string): Promise<string> {
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
  if (!state?.lastLifecycleEventId) throw new Error("task lifecycle head missing");
  const id = ulid();
  const createdAt = new Date();
  await db.insert(events).values({
    id,
    taskId,
    eventType: "TaskCompleted",
    source: "user",
    payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
    dedupeKey: `test:closed-lifecycle:${taskId}`,
    lifecycleSubjectKind: "task",
    lifecycleTaskId: taskId,
    lifecycleAgentId: null,
    previousLifecycleEventId: state.lastLifecycleEventId,
    createdAt,
  });
  await db
    .update(taskStates)
    .set({
      lastLifecycleEventId: id,
      lastLifecycleSubjectKind: "task",
      phaseChangedAt: createdAt,
    })
    .where(eq(taskStates.taskId, taskId));
  return id;
}

async function appendObsoleteClosedFact(db: Db, taskId: string): Promise<string> {
  const state = await resolveTaskState(db, taskId);
  const [projection] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
  if (state?.phase !== "closed" || !projection?.lastLifecycleEventId) {
    throw new Error("closed lifecycle projection missing");
  }
  const result = await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:obsolete-closed-fact:${taskId}`,
      previousLifecycleEventId: projection.lastLifecycleEventId,
      source: "system",
      payload: { type: "TaskFailed", cycle: state.cycle, cause: "agent_exit" },
      lockOwners: () =>
        Promise.resolve({
          currentPlanId: state.currentPlanId,
          activePlanValidationRoundId: state.activePlanValidationRoundId,
          currentResultId: null,
          currentResultAttemptId:
            state.deliverableReviewOwner?.kind === "result_attempt"
              ? state.deliverableReviewOwner.id
              : null,
          activeResultValidationRoundId: state.activeResultValidationRoundId,
          currentRepositoryHead: null,
        }),
    }),
  );
  expect(result.applied).toBe(false);
  return result.event.id;
}

async function seedPendingQuestion(db: Db, s: Scaffold, question = "continue?") {
  const coordSession = buildMcpSession(s, "coordinator");
  const ask = await mcpAskUser(db, coordSession, {
    user: "testuser",
    questions: [{ content: question, choices: ["yes", "no"] }],
  });
  const state = await resolveTaskState(db, s.taskId);
  if (state === null) throw new Error("task state missing");
  const answerAction = state.availableActions.find(
    (action) => action.kind === "answer_question" && action.ownerId === ask.todoId,
  );
  const dismissAction = state.availableActions.find(
    (action) => action.kind === "dismiss_question" && action.ownerId === ask.todoId,
  );
  if (answerAction === undefined || dismissAction === undefined) {
    throw new Error("question actions missing");
  }
  return {
    ...ask,
    internalAnswerAction: answerAction,
    answerAction: toTaskAvailableAction(answerAction),
    dismissAction: toTaskAvailableAction(dismissAction),
  };
}

// ---------------------------------------------------------------------------
// sendCoordinatorInput
// ---------------------------------------------------------------------------

function expectAttachmentNotice(text: string | undefined, channelId: string) {
  expect(text).toContain("## Channel attached");
  expect(text).toContain(channelId);
}

it.each(["still stopped", "manually restarted"] as const)(
  "routes chat retry when the coordinator is %s",
  async (condition) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "idle",
        withWorker: false,
      });
      await pinConnectedRuntime(db, seeded);
      const scope = { projectId: seeded.projectId, taskId: seeded.taskId };
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, seeded));
      await caller.stopAgent({ ...scope, agentId: seeded.coordinator.id, commandId: ulid() });
      await flushBackgroundWork();
      await appendCoordinatorExit(db, seeded);
      vi.mocked(sendRuntimeCommand).mockClear();
      vi.mocked(executeSpawnWorker).mockClear();
      const text = "Fresh message after stop";
      await caller.sendCoordinatorInput({ ...scope, commandId: ulid(), text });
      await flushBackgroundWork();
      const [chat] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "UserChat")));
      if (!chat) throw new Error("Stopped coordinator chat missing");
      const chatState = async () => {
        const history = await db.select().from(events).where(eq(events.taskId, seeded.taskId));
        return projectChatAttemptState(
          chat.id,
          history.flatMap((event) => {
            const wire = uiEventWireFromRowOrNull(event);
            return wire ? [wire] : [];
          }),
        );
      };
      expect(await chatState()).toMatchObject({
        deliveryFailure: { cause: "stopped", attemptId: chat.id },
      });
      const [stopped] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
      expect(stopped?.intentionalStopAt).not.toBeNull();
      expect(stopped?.stopReason).toBe("user_stop");
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      if (condition === "manually restarted") {
        await caller.respawnAgent({ ...scope, agentId: seeded.coordinator.id, commandId: ulid() });
        await flushBackgroundWork();
        await projectCoordinatorReady(db, seeded);
        const [restarted] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, seeded.coordinator.id));
        expect(restarted).toMatchObject({
          intentionalStopAt: null,
          stopReason: null,
          shutdownRequestedAt: null,
        });
        vi.mocked(sendRuntimeCommand).mockClear();
      }
      const retry = { ...scope, eventId: chat.id, commandId: ulid() };
      await expect(caller.retryChatDelivery(retry)).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();
      const pending = await db.select().from(pendingAgentInputs);
      if (condition === "still stopped") {
        expect(pending).toHaveLength(0);
        expect(await chatState()).toMatchObject({
          deliveryFailure: { cause: "stopped", attemptId: retry.commandId },
        });
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
        expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
      } else {
        const inputs = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter((call) => call[1].type === "SendInput");
        expect(inputs).toHaveLength(1);
        const command = inputs[0]?.[1];
        if (command?.type !== "SendInput") throw new Error("Chat retry input command missing");
        expect(command.text).toContain(text);
        expect(pending).toHaveLength(1);
        const input = pending[0];
        if (!input?.deliveryAttemptId || !input.sentSpawnIncarnationId) {
          throw new Error("Chat retry delivery identity missing");
        }
        expect(input.chatOrigin).toMatchObject({
          userChatEventId: chat.id,
          attemptId: retry.commandId,
          recipient: null,
        });
        const [recipient] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, seeded.coordinator.id));
        if (!recipient) throw new Error("Chat retry recipient missing");
        await expect(
          consumeDeliveredInput(db, {
            agentId: seeded.coordinator.id,
            executionGeneration: recipient.executionGeneration,
            spawnIncarnationId: input.sentSpawnIncarnationId,
            deliveryAttemptId: input.deliveryAttemptId,
          }),
        ).resolves.toBe(true);
        const delivered = await chatState();
        expect(delivered.deliveryFailure).toBeUndefined();
        expect(delivered.deliveredAt).toBeDefined();
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      }
      const calls = vi.mocked(sendRuntimeCommand).mock.calls.length;
      await expect(caller.retryChatDelivery(retry)).resolves.toMatchObject({
        commandOutcome: { state: "accepted", replayed: true },
      });
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(calls);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      const retries = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, seeded.taskId), eq(events.eventType, "UserChatDeliveryRetried")),
        );
      expect(retries).toHaveLength(1);
      const history = await db.select().from(events).where(eq(events.taskId, seeded.taskId));
      expect(history.filter((event) => event.eventType === "UserChat")).toHaveLength(1);
      const terminalType =
        condition === "still stopped" ? "UserChatDeliveryFailed" : "UserChatAttemptDelivered";
      expect(
        history.filter(
          (event) =>
            event.payload.type === terminalType &&
            "attemptId" in event.payload &&
            event.payload.attemptId === retry.commandId,
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

describe("sendCoordinatorInput", () => {
  for (const stopState of ["pending", "succeeded"] as const) {
    it(`wakes for composer input whether the dormant stop is ${stopState}`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "idle",
          withWorker: false,
        });
        await parkComposerTask(db, s);
        await db
          .update(taskEffects)
          .set({ state: stopState })
          .where(eq(taskEffects.effectKind, "runtime_stop"));
        const [before] = await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, s.taskId));
        await db
          .update(agents)
          .set({
            systemInputCount: 9,
            restartAttempts: 2,
            ...(stopState === "succeeded"
              ? { state: "errored" as const, errorType: "nudge_loop", pid: null }
              : {}),
          })
          .where(eq(agents.id, s.coordinator.id));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.sendCoordinatorInput({
            commandId: ulid(),
            projectId: s.projectId,
            taskId: s.taskId,
            text: `wake through ${stopState} stop`,
          }),
        ).resolves.toMatchObject({ ok: true, delivered: false });
        await flushBackgroundWork();

        const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        const [pending] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        const [after] = await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, s.taskId));
        // The wake's input waits unclaimed for the successor's AgentSpawned.
        expect(pending?.payload).toContain(`wake through ${stopState} stop`);
        expect(pending).toMatchObject({ dispatchClaimedAt: null, sentSpawnIncarnationId: null });
        expect(owner?.runtimeSpawnAcceptedIncarnationId).toBe(owner?.turnIncarnationId);
        expect(owner).toMatchObject({ systemInputCount: 0, restartAttempts: 0 });
        const repairs = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "db_repair"));
        expect(repairs).toHaveLength(1);
        // Input hands an unsettled park stop off, so either stop state lets the
        // wake repair install a new reservation. Its accepted ACK does not admit
        // input: that waits for AgentSpawned.
        expect(after?.cardChangeSeq).toBe((before?.cardChangeSeq ?? 0) + 3);
        expect(repairs[0]?.state).toBe("succeeded");
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual(
          ["SpawnAgent"],
        );
        expect(owner).toMatchObject({ state: "unknown", errorType: null });
        await expect(
          db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, s.coordinator.id)),
        ).resolves.toBeUndefined();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }

  it("keeps a cancelled dormant admission from authorizing its deferred wake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      await parkComposerTask(db, s);

      // With no connected runtime the request's own wake attempt backs off,
      // so the cancel lands before any wake.
      await setComposerRuntimeStatus(db, s, "disconnected");
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "cancel before the deferred wake runs",
      });
      await flushBackgroundWork();
      const [chat] = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "UserChat",
      );
      if (!chat) throw new Error("composer event missing");
      await caller.cancelPendingChatInput({
        projectId: s.projectId,
        taskId: s.taskId,
        eventId: chat.id,
      });
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.effectKind, "runtime_stop"));
      await db
        .update(agents)
        .set({ state: "errored", pid: null })
        .where(eq(agents.id, s.coordinator.id));
      await setComposerRuntimeStatus(db, s, "connected");

      const [repair] = await db
        .select({
          payload: taskEffects.payload,
          requiresPendingInput: taskEffects.conversationWakeRequiresPendingInput,
        })
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "db_repair")));
      const repairKey =
        typeof repair?.payload === "object" &&
        repair.payload !== null &&
        "repairKey" in repair.payload &&
        typeof repair.payload.repairKey === "string"
          ? repair.payload.repairKey
          : null;
      if (repairKey === null || repair === undefined) {
        throw new Error("conversation wake repair missing");
      }
      expect(repair.requiresPendingInput).toBe(true);
      await expect(
        recoverDormantConversationWake(db, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          repairKey,
        }),
      ).resolves.toBe("retryable_inadmissible");
      await expect(resolveTaskState(db, s.taskId)).resolves.toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not reinterpret dormant current-cycle input as a later follow-up", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      await parkComposerTask(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "belongs to the dormant cycle",
      };
      // With no connected runtime the input stays held in the dormant cycle.
      await setComposerRuntimeStatus(db, s, "disconnected");
      await caller.sendCoordinatorInput(input);
      await flushBackgroundWork();
      const [held] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "agent",
        commandId: `test:complete-after-dormant-input:${s.taskId}`,
        ingress: "scheduler",
      });
      const [retiring] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!retiring?.runtimeId || !retiring.turnIncarnationId || !retiring.lastLifecycleEventId) {
        throw new Error("retiring coordinator witness missing");
      }
      const retiringRuntimeId = retiring.runtimeId;
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: retiring.id,
          dedupeKey: `test:current-cycle-composer-exit:${s.taskId}`,
          previousLifecycleEventId: retiring.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: retiring.id,
            runtimeId: retiringRuntimeId,
            executionGeneration: retiring.executionGeneration,
            spawnIncarnationId: retiring.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );

      if (!held?.triggeringEventId) throw new Error("missing dormant input event");
      await recoverSuccessfulFollowupInput(db, held.triggeringEventId);
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (event) => event.eventType === "TaskReopened",
        ),
      ).toHaveLength(0);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
          (effect) => effect.effectKind === "runtime_wake",
        ),
      ).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, held.id)),
      ).toHaveLength(0);
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: true,
      });
      await flushBackgroundWork();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps composer input durable when the dormant episode owner is corrupt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      await parkComposerTask(db, s);
      await db
        .update(agents)
        .set({ systemInputCount: 9, restartAttempts: 2 })
        .where(eq(agents.id, s.coordinator.id));
      await db
        .delete(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, s.taskId));
      const [before] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "reject corrupt wake",
        }),
      ).resolves.toMatchObject({
        ok: true,
        commandOutcome: { state: "accepted" },
      });
      await flushBackgroundWork();

      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      const [after] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      // The input and its user-action reset commit; only the post-commit wake
      // fails, and it retries once the episode owner is rebuilt.
      expect(owner).toMatchObject({ systemInputCount: 0, restartAttempts: 0 });
      expect(after?.cardChangeSeq).toBeGreaterThan(before?.cardChangeSeq ?? 0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual([expect.objectContaining({ dispatchClaimedAt: null })]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays one queued composer command without duplicating its UserChat or pending input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "queue exactly once",
      };
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();

      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (event) => event.eventType === "UserChat",
        ),
      ).toHaveLength(1);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns the stored live-delivery outcome after response loss", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "the first response was lost",
      };
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
        commandOutcome: { replayed: false },
      });
      await flushBackgroundWork();
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
        commandOutcome: { replayed: true },
      });
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const [claimed] = await db.select().from(pendingAgentInputs);
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a cancelled command without recreating its pending row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "cancel this queued message",
      };
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      const [chat] = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "UserChat",
      );
      if (!chat) throw new Error("composer event missing");

      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: chat.id,
        }),
      ).resolves.toMatchObject({ ok: true, alreadyDelivered: false });
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: true,
      });
      await flushBackgroundWork();
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not resend an ambiguous runtime response in the same spawn incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);
      const deliveryIds: string[] = [];
      vi.mocked(sendRuntimeCommand)
        .mockImplementationOnce(
          async (runtimeId, command, _timeout, _authority, commandId, beforeDispatch) => {
            await beforeDispatch?.();
            if (command.type === "SendInput" && command.deliveryAttemptId) {
              deliveryIds.push(command.deliveryAttemptId);
            }
            throw new CommandAckTimeoutError({
              runtimeId,
              commandId: commandId ?? "lost-response",
              commandType: command.type,
              dispatchedAt: new Date(),
              timeoutMs: 1,
            });
          },
        )
        .mockImplementationOnce(
          async (_runtimeId, command, _timeout, _authority, _commandId, beforeDispatch) => {
            await beforeDispatch?.();
            if (command.type === "SendInput" && command.deliveryAttemptId) {
              deliveryIds.push(command.deliveryAttemptId);
            }
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: "retry",
              accepted: true,
            };
          },
        );
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "retry the same runtime delivery",
      };
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      expect(deliveryIds).toHaveLength(1);
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(claimed?.deliveryAttemptId).toBe(deliveryIds[0]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not dispatch an exact composer replay while the first delivery is pending", async () => {
    const { db, pglite } = await createTestDatabase();
    let releaseDelivery: (() => void) | undefined;
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);
      let reportStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        reportStarted = resolve;
      });
      const release = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(
        async (_runtimeId, _command, _timeout, _authority, _commandId, beforeDispatch) => {
          await beforeDispatch?.();
          reportStarted?.();
          await release;
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "test",
            accepted: true,
          };
        },
      );
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "pending once",
      };
      const first = caller.sendCoordinatorInput(input);
      await expect(first).resolves.toMatchObject({ commandOutcome: { state: "accepted" } });
      await started;
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const [claimed] = await db.select().from(pendingAgentInputs);
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      releaseDelivery?.();
      await expect(first).resolves.toMatchObject({ ok: true, delivered: false });
    } finally {
      releaseDelivery?.();
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses conflicting composer payload reuse", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const commandId = ulid();
      const base = { commandId, projectId: s.projectId, taskId: s.taskId };
      await caller.sendCoordinatorInput({ ...base, text: "first payload" });
      await flushBackgroundWork();
      await expect(
        caller.sendCoordinatorInput({ ...base, text: "conflicting payload" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (event) => event.eventType === "UserChat",
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reopens a failed task before queuing the message so it is not dropped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "failed",
        coordinatorState: "idle",
        withWorker: false,
      });
      await pinConnectedRuntime(db, s);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "pick this back up",
        }),
      ).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).not.toBe("failed");
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (event) => event.eventType === "UserChat",
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delivers live when the coordinator is idle on a connected runtime, and records the raw UserChat event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const res = await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "what's next",
      });
      await flushBackgroundWork();
      expect(res).toMatchObject({ ok: true, delivered: false });

      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.dispatchClaimedAt).toBeInstanceOf(Date);

      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const chat = evRows.find((e) => e.eventType === "UserChat");
      expect(chat).toBeDefined();
      expect(chat?.agentId).toBe(s.coordinator.id);
      expect((chat?.payload as { text?: string }).text).toBe("what's next");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("revives a failed breaker task through composer input and journals UserReset", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      for (let n = 0; n < 15; n++) {
        await tryIncrementAndMaybeError(db, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          expectedExecutionGeneration: 0,
          kind: "worker_errored",
        });
      }
      await claimTaskCloseTransition(db, s.taskId, {
        status: "failed",
        cause: "agent_exit",
        commandId: "test:breaker-exit",
        ingress: "scheduler",
      });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "try again",
      });
      await flushBackgroundWork();
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(owner).toMatchObject({
        state: "unknown",
        errorType: null,
        systemInputCount: 0,
        restartAttempts: 0,
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, s.coordinator.id));
      const history = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(history.filter((event) => event.eventType === "AgentLifecycleUserReset")).toHaveLength(
        1,
      );
      expect(history.filter((event) => event.eventType === "UserChat")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["the task's repository", "another repository"] as const)(
    "revives an open conversation whose unverified checkout was removed only with proof: %s",
    async (saved) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const matches = saved === "the task's repository";
        const s = await scaffoldVerifiedGitTask(db, {
          withWorker: false,
          coordinatorState: "unknown",
        });
        await updateTaskPolicy(db, s.taskId, { kind: "collab" });
        await mockFixtureGitProbe();
        const runtimeId = await pinConnectedRuntime(db, s);
        const checkout = (repoUrl?: string) =>
          removeUnverifiedCheckout(db, {
            agentId: s.coordinator.id,
            projectId: s.projectId,
            sessionId: "saved-session",
            repoUrl,
          });
        await checkout(matches ? undefined : "https://github.com/o/other");
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const say = async (text: string) => {
          await caller.sendCoordinatorInput({
            commandId: ulid(),
            projectId: s.projectId,
            taskId: s.taskId,
            text,
          });
          await flushBackgroundWork();
        };
        const coordinator = async () => {
          const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
          if (!row) throw new Error("coordinator missing");
          return row;
        };
        const starts = () =>
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.flatMap(([, command]) => (command.type === "SpawnAgent" ? [command] : []));
        const expectStarted = async (texts: string[]) => {
          expect(starts()).toMatchObject([
            {
              agentId: String(s.coordinator.id),
              sessionId: "saved-session",
              gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl },
            },
          ]);
          const started = await coordinator();
          expect(started).toMatchObject({
            errorType: null,
            executionRepo: { verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner },
          });
          await projectCoordinatorReady(db, s);
          await dispatchPendingInputsForAgent(db, s.coordinator.id);
          const delivered = vi
            .mocked(sendRuntimeCommand)
            .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command] : []));
          for (const text of texts) expect(JSON.stringify(delivered)).toContain(text);
        };

        await say("keep going");
        if (matches) {
          await expectStarted(["keep going"]);
          return;
        }
        const expectStopped = async () => {
          expect(starts()).toEqual([]);
          expect(await coordinator()).toMatchObject({
            state: "errored",
            errorType: "spawn_failed",
            lastErrorMessage: "The agent cannot start: its repository could not be verified",
            sessionId: "saved-session",
          });
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId)),
          ).toMatchObject([{ dispatchClaimedAt: null }]);
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
              ({ state }) => state === "pending" || state === "leased" || state === "ambiguous",
            ),
          ).toEqual([]);
        };
        await expectStopped();
        const shown = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          ({ eventType }) => eventType === "AgentStateChanged",
        );
        expect(shown.at(-1)?.payload).toMatchObject({
          state: { newState: "errored", errorType: "spawn_failed" },
        });
        await sweepOwnerlessPendingInputs(db, { runtimeId });
        await flushBackgroundWork();
        await expectStopped();

        await checkout();
        await say("the repository is fixed");
        await expectStarted(["keep going", "the repository is fixed"]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("queues when the working coordinator has no runtime, and clears nudge_loop as a user action", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Default scaffold coordinatorState is "working", but no runtime is pinned.
      const s = await scaffoldTask(db, { withWorker: false });
      await db
        .update(agents)
        .set({ errorType: "nudge_loop" })
        .where(eq(agents.id, s.coordinator.id));

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const res = await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "keep going",
      });
      await flushBackgroundWork();
      expect(res).toMatchObject({ ok: true, delivered: false });

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toMatch(
        /^Message from user_testuser via unc UI at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z:$/m,
      );
      expect(pending[0]?.payload).toContain(":\nkeep going");
      // Outside Result review the coordinator gets no review note.
      expect(pending[0]?.payload).not.toContain(RESULT_REVIEW_NOTE_TEXT);
      expect(pending[0]?.payload).not.toContain("## Channel attached");

      // resetCounterForUserAction ran before delivery — nudge_loop cleared.
      const coordRow = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(coordRow?.errorType).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records task chat without attaching a channel", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await taskOrchestrationRouter.createCaller(buildCtx(db, s)).sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "one",
      });
      await flushBackgroundWork();
      expect(
        await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId)),
      ).toHaveLength(0);
      const chats = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (event) => event.eventType === "UserChat",
      );
      expect(chats).toHaveLength(1);
      expect(chats[0]?.channelId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to claim a composer command without a coordinator owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      await db
        .update(agents)
        .set({ wireName: "former-coordinator" })
        .where(eq(agents.id, s.coordinator.id));

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "hello?",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("repairs an admitted closed-success chat with its forge attachment notice after interrupted delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    let restoreForgeRead: (() => void) | undefined;
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "completed",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await installClosedLifecycleHead(db, s.taskId);
      const forge = await seedForgeItemReads(db, s);
      restoreForgeRead = forge.restore;
      await seedVerifiedGitCoordinator(db, s, {
        repoUrl: forge.repoUrl,
        verifiedOwner: {
          provider: "github",
          forgeOrigin: new URL(forge.repoUrl).origin,
          repositoryId: forge.intent(13).repoId,
        },
      });
      await db
        .update(agents)
        .set({ systemInputCount: 9, restartAttempts: 3 })
        .where(eq(agents.id, s.coordinator.id));
      // No runtime pinned, none in the DB at all — resolveTaskRuntime throws.

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "still there?",
          channelRefs: [forge.intent(13)],
        }),
      ).resolves.toMatchObject({ ok: true, delivered: false });
      await flushBackgroundWork();

      // Task must remain completed — the failed reopen must not have partially applied.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("completed");
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
      ).toMatchObject({ systemInputCount: 9, restartAttempts: 3 });
      const [source] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      const [attached] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, s.taskId));
      if (!attached) throw new Error("missing channel from admitted chat");
      expect(source?.payload).toMatchObject({ attachedChannelIds: [attached.id] });
      expect(source?.payload).toMatchObject({
        type: "UserChat",
        followupIntent: { kind: "closed_success_followup", cycle: 1 },
      });
      expect(source?.followupInputEnqueuedAt).toBeNull();

      const runtimeId = await pinConnectedRuntime(db, s);
      if (!source) throw new Error("intent owner missing");
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.taskId, s.taskId));
      await db.insert(agentDataRemovals).values({
        runtimeId,
        agentId: s.coordinator.id,
        scope: "checkout",
      });
      await expect(recoverSuccessfulFollowupInput(db, source.id)).resolves.toEqual({
        next: expect.any(Date) as Date,
      });
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      await confirmTestAgentDataRemoval(db, runtimeId, s.coordinator.id);
      await expect(recoverSuccessfulFollowupInput(db, source.id)).resolves.toBe("recovered");
      expect(await readTaskStatus(db, s.taskId)).toBe("running");
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
      ).toMatchObject({ systemInputCount: 0, restartAttempts: 0 });
      const [repaired] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.triggeringEventId, source.id));
      expect(repaired).toMatchObject({
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
        sentSpawnIncarnationId: null,
      });
      expect(repaired?.payload).toContain("## Follow-up");
      expect(repaired?.payload).toContain("still there?");
      expectAttachmentNotice(repaired?.payload, attached.id);
      expect(forge.read).toHaveBeenCalledTimes(1);
      const [claimedSource] = await db
        .select({ followupInputEnqueuedAt: events.followupInputEnqueuedAt })
        .from(events)
        .where(eq(events.id, source.id));
      expect(claimedSource?.followupInputEnqueuedAt).toBeInstanceOf(Date);
    } finally {
      restoreForgeRead?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("ends the follow-up recovery retry episode while waiting for checkout removal", async () => {
    const { db, pglite } = await createTestDatabase();
    let unregister: (() => void) | undefined;
    try {
      const s = await scaffoldVerifiedGitTask(db, {
        taskStatus: "completed",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await installClosedLifecycleHead(db, s.taskId);
      const runtimeId = await pinConnectedRuntime(db, s);
      await db.insert(agentDataRemovals).values({
        runtimeId,
        agentId: s.coordinator.id,
        scope: "checkout",
      });
      const now = new Date("2030-01-01T00:00:00Z");
      const sourceId = ulid();
      await db.insert(events).values({
        id: sourceId,
        taskId: s.taskId,
        eventType: "UserChat",
        source: "user",
        payload: {
          type: "UserChat",
          userId: s.userId,
          text: "Continue after checkout removal",
          followupIntent: { kind: "closed_success_followup", cycle: 1 },
        },
        followupRepairAt: now,
        followupRetryAttempts: 2,
        followupRetryFirstFailedAt: new Date(now.getTime() - 10 * 60_000),
        followupRetryLastError: "no_progress",
        followupRetryNotBefore: now,
      });

      unregister = registerSchedulerDueWorkJobs(db);
      const recover = () => runDueWorkJobBatch(db, "followup-recovery", { now, limit: 1 });
      expect(await recover()).toMatchObject({ claimed: 1, failed: 0 });
      const [source] = await db.select().from(events).where(eq(events.id, sourceId));
      expect(source).toMatchObject({
        followupRetryAttempts: 0,
        followupRetryFirstFailedAt: null,
        followupRetryLastError: null,
        followupRetryNotBefore: null,
        followupInputEnqueuedAt: null,
      });
      expect(source?.followupRepairAt?.getTime()).toBeGreaterThan(now.getTime());
      expect(await recover()).toMatchObject({ claimed: 0, failed: 0 });
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
    } finally {
      unregister?.();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["consumption", "consumed"],
    ["TTL", "ttl"],
  ] as const)(
    "does not recreate an authorized losing follow-up after %s removal",
    async (_label, removalReason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          freezeGitExecution: true,
          taskStatus: "completed",
          coordinatorState: "unknown",
          withWorker: false,
        });
        await installClosedLifecycleHead(db, s.taskId);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const results = await Promise.all(
          ["first closed-cycle source", "second closed-cycle source"].map((text) =>
            caller.sendCoordinatorInput({
              commandId: ulid(),
              projectId: s.projectId,
              taskId: s.taskId,
              text,
            }),
          ),
        );
        expect(results).toMatchObject([
          { ok: true, delivered: false },
          { ok: true, delivered: false },
        ]);
        const sources = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")))
          .orderBy(events.createdAt, events.id);
        expect(sources).toHaveLength(2);
        expect(sources.every((source) => source.followupInputEnqueuedAt === null)).toBe(true);
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);

        await makeClosedFollowupDispositionReady(db, s);
        for (const source of sources) await recoverSuccessfulFollowupInput(db, source.id);

        const [reopened] = await db
          .select({ dedupeKey: events.dedupeKey })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskReopened")));
        const winner = sources.find(
          (source) => reopened?.dedupeKey === `successful-followup:input:${source.id}`,
        );
        const loser = sources.find((source) => source.id !== winner?.id);
        if (!winner || !loser) throw new Error("follow-up winner and loser missing");
        const rows = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(rows.map((row) => row.triggeringEventId).sort()).toEqual(
          [winner.id, loser.id].sort(),
        );
        const winnerRow = rows.find((row) => row.triggeringEventId === winner.id);
        const loserRow = rows.find((row) => row.triggeringEventId === loser.id);
        if (!winnerRow || !loserRow) throw new Error("follow-up input pair missing");
        const [currentOwner] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, loserRow.targetAgentId));
        if (!currentOwner?.turnIncarnationId) throw new Error("follow-up owner identity missing");
        const winnerDeliveryAttemptId = crypto.randomUUID();
        await claimPendingInputDispatchRow(db, {
          id: winnerRow.id,
          deliveryAttemptId: winnerDeliveryAttemptId,
          executionGeneration: currentOwner.executionGeneration,
          spawnIncarnationId: currentOwner.turnIncarnationId,
        });
        await expect(
          consumeDeliveredInput(db, {
            agentId: currentOwner.id,
            executionGeneration: currentOwner.executionGeneration,
            spawnIncarnationId: currentOwner.turnIncarnationId,
            deliveryAttemptId: winnerDeliveryAttemptId,
          }),
        ).resolves.toBe(true);
        const deliveryAttemptId = crypto.randomUUID();
        await expect(
          claimPendingInputDispatchRow(db, {
            id: loserRow.id,
            deliveryAttemptId,
            executionGeneration: currentOwner.executionGeneration,
            spawnIncarnationId: currentOwner.turnIncarnationId,
          }),
        ).resolves.toMatchObject({ id: loserRow.id });
        if (removalReason === "consumed") {
          await expect(
            consumeDeliveredInput(db, {
              agentId: currentOwner.id,
              executionGeneration: currentOwner.executionGeneration,
              spawnIncarnationId: currentOwner.turnIncarnationId,
              deliveryAttemptId,
            }),
          ).resolves.toBe(true);
        } else {
          const now = Date.now();
          await db
            .update(pendingAgentInputs)
            .set({ dispatchClaimedAt: new Date(now - PENDING_INPUT_CLAIM_TTL_MS - 1) })
            .where(eq(pendingAgentInputs.id, loserRow.id));
          await db
            .update(agents)
            .set({
              pid: 4242,
              runtimeObservedState: "idle",
              runtimeObservedAt: new Date(now - PENDING_INPUT_IDLE_GRACE_MS - 1),
              runtimeObservedSpawnIncarnationId: currentOwner.turnIncarnationId,
            })
            .where(eq(agents.id, currentOwner.id));
          await sweepLostPendingInputDeliveries(db);
        }

        for (let replay = 0; replay < 3; replay++) {
          for (const source of sources) await recoverSuccessfulFollowupInput(db, source.id);
        }

        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.triggeringEventId, loser.id)),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.triggeringEventId, winner.id)),
        ).toHaveLength(0);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(0);
        const markedSources = await db
          .select({ id: events.id, followupInputEnqueuedAt: events.followupInputEnqueuedAt })
          .from(events)
          .where(sql`${events.id} in (${winner.id}, ${loser.id})`);
        expect(markedSources).toHaveLength(2);
        expect(
          markedSources.every((source) => source.followupInputEnqueuedAt instanceof Date),
        ).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("waits for removal even when the retiring incarnation has a succeeded stop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "completed",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const closedEventId = await installClosedLifecycleHead(db, s.taskId);
      await appendObsoleteClosedFact(db, s.taskId);
      const runtimeId = await pinConnectedRuntime(db, s);
      await db
        .update(agents)
        .set({ state: "working", pid: 4242 })
        .where(eq(agents.id, s.coordinator.id));
      const state = await resolveTaskState(db, s.taskId);
      const [taskState] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      const [retiring] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (
        state?.phase !== "closed" ||
        !taskState?.lastLifecycleEventId ||
        !retiring?.turnIncarnationId ||
        !retiring.lastLifecycleEventId
      ) {
        throw new Error("retiring owner missing");
      }
      await db
        .insert(agentDataRemovals)
        .values({ runtimeId, agentId: retiring.id, scope: "checkout" });
      await db.insert(taskEffects).values({
        id: ulid(),
        originKey: `lifecycle:${closedEventId}`,
        taskId: s.taskId,
        effectKind: "runtime_stop",
        target: String(retiring.id),
        state: "succeeded",
        runtimeId,
        agentId: String(retiring.id),
        executionGeneration: retiring.executionGeneration,
        spawnIncarnationId: retiring.turnIncarnationId,
        originCycle: state.cycle,
        payload: { reason: "completed" },
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "follow up after stop acceptance",
      };
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      const [source] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
      expect(source?.payload).toMatchObject({
        type: "UserChat",
        followupIntent: { kind: "closed_success_followup", cycle: 1 },
      });
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);

      await confirmTestAgentDataRemoval(db, runtimeId, retiring.id);
      if (!source) throw new Error("follow-up intent missing");
      await recoverSuccessfulFollowupInput(db, source.id);
      expect(await readTaskStatus(db, s.taskId)).toBe("running");
      const [replacement] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      expect(wake).toMatchObject({ state: "pending" });
      expect(wake?.originKey).toMatch(/^lifecycle:/);
      expect(replacement).toMatchObject({
        executionGeneration: retiring.executionGeneration + 1,
        turnIncarnationId: wake?.spawnIncarnationId,
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.triggeringEventId, source.id)),
      ).toEqual([
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        }),
      ]);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      if (
        !replacement?.runtimeId ||
        !replacement.turnIncarnationId ||
        !replacement.lastLifecycleEventId
      ) {
        throw new Error("replacement process owner missing");
      }
      const replacementRuntimeId = replacement.runtimeId;
      const replacementIncarnation = replacement.turnIncarnationId;
      const spawned = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: replacement.id,
          dedupeKey: `test:followup-replacement-spawned:${s.taskId}`,
          previousLifecycleEventId: replacement.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: replacement.id,
            runtimeId: replacementRuntimeId,
            executionGeneration: replacement.executionGeneration,
            spawnIncarnationId: replacementIncarnation,
            pid: 4343,
            turnEpoch: replacement.turnEpoch,
          },
        }),
      );
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: replacement.id,
          dedupeKey: `test:followup-replacement-idle:${s.taskId}`,
          previousLifecycleEventId: spawned.event.id,
          source: "runtime",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId: replacement.id,
            runtimeId: replacementRuntimeId,
            executionGeneration: replacement.executionGeneration,
            spawnIncarnationId: replacementIncarnation,
            turnEpoch: replacement.turnEpoch,
            state: "idle",
          },
        }),
      );
      // The durable delivery drains when the replacement becomes idle. A replay performs no dispatch.
      await (
        await import("@/server/engine/delivery")
      ).dispatchPendingInputsForAgent(db, replacement.id);
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
        commandOutcome: { replayed: true },
      });
      await flushBackgroundWork();
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.triggeringEventId, source.id));
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      await recoverSuccessfulFollowupInput(db, source.id);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
          (effect) => effect.effectKind === "runtime_wake",
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["regular", "manager"] as const)(
    "reopens a closed-success %s task for coordinator-addressed input mentioning a worker",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await seedReadyClosedFollowup(db, true);
        if (kind === "manager") {
          const workflowId = await db.transaction(async (tx) => {
            await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
            return seedManagerWorkflow(tx, s.projectId);
          });
          await updateTaskPolicy(db, s.taskId, {
            kind,
            workflowId,
            deliveryCode: "required",
            resultRequirement: "optional",
          });
        }
        const [beforeOwner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        const [beforeTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        if (!s.worker || !closed?.lastLifecycleEventId) throw new Error("closed worker missing");
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const response = await caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "[@coordinator](agent://coordinator) please review [@worker](agent://worker) work",
        });
        expect(response.commandOutcome.state).toBe("accepted");
        await flushBackgroundWork();
        expect(await readTaskStatus(db, s.taskId)).toBe("running");
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(state?.cycle).toBe(2);
        if (kind === "manager") {
          const [fresh] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
          expect(fresh?.branchName).not.toBe(beforeOwner?.branchName);
          expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.runtimeId).toBe(
            beforeTask?.runtimeId,
          );
        }
        expect(await db.select().from(todos).where(eq(todos.kind, "assignment"))).toHaveLength(0);
        const [chat] = await db
          .select()
          .from(events)
          .where(eq(events.id, response.commandOutcome.eventId ?? ""));
        expect(chat?.followupInputEnqueuedAt).toBeInstanceOf(Date);
        expect(chat?.payload).toMatchObject({
          type: "UserChat",
          followupIntent: { kind: "closed_success_followup", cycle: 1 },
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reopens a composite closed-success task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldVerifiedGitTask(db, {
        taskStatus: "completed",
        coordinatorState: "unknown",
        withWorker: false,
      });
      await installClosedLifecycleHead(db, s.taskId);
      const runtimeId = await pinConnectedRuntime(db, s);
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.taskId, s.taskId));
      await db.insert(agentDataRemovals).values({
        runtimeId,
        agentId: s.coordinator.id,
        scope: "checkout",
      });
      const actor = { projectId: s.projectId, userId: s.userId };
      const document = await createDocumentAsHuman(db, actor, {
        placement: "library",
        title: "Composer follow-up context",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Revision one",
        rationale: "Create composer follow-up context.",
      });
      const grant = await grantDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const current = await saveDocumentAsHuman(db, actor, {
        documentId: document.id,
        version: document.version,
        title: document.title,
        kind: document.kind,
        body: "# Revision two",
        rationale: "Approve context before the composer follow-up.",
      });
      const [beforeCard] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const commandId = ulid();
      const res = await caller.sendCoordinatorInput({
        commandId,
        projectId: s.projectId,
        taskId: s.taskId,
        text: "one more thing",
      });
      await flushBackgroundWork();
      expect(res).toMatchObject({ ok: true, delivered: false });
      const [queuedCard] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      expect(queuedCard?.cardChangeSeq).toBe((beforeCard?.cardChangeSeq ?? 0) + 1);

      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (event) => event.eventType === "TaskReopened",
        ),
      ).toHaveLength(0);
      await confirmTestAgentDataRemoval(db, runtimeId, s.coordinator.id);
      const [removedCard] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      const [event] = await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
      if (!event) throw new Error("follow-up intent missing");
      await recoverSuccessfulFollowupInput(db, event.id);

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
      // Reopening changes the lifecycle projection and advances the attached
      // document grant to the revision frozen into the follow-up input.
      expect(taskRow?.cardChangeSeq).toBe((removedCard?.cardChangeSeq ?? 0) + 2);

      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      expect(wake).toMatchObject({
        state: "pending",
        attempts: 0,
      });
      expect(wake?.originKey).toMatch(/^lifecycle:/);

      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      const followupInputs = pending.filter((input) =>
        input.notificationId?.startsWith("successful-followup-chat:"),
      );
      expect(followupInputs).toEqual([
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
          documentManifest: [
            expect.objectContaining({
              documentId: document.id,
              revisionId: current.revision.id,
              ref: current.resultRef,
            }),
          ],
        }),
      ]);
      expect(
        pending.filter((input) => input.notificationId?.startsWith("document-attachment:")),
      ).toEqual([
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
          documentManifest: [
            expect.objectContaining({
              documentId: document.id,
              revisionId: current.revision.id,
              ref: current.resultRef,
            }),
          ],
        }),
      ]);
      const followupInput = followupInputs[0];
      expect(followupInput?.payload).toContain(current.resultRef);
      const [advancedAttachment] = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.id, grant.attachment.id));
      expect(advancedAttachment?.consumedRevisionId).toBe(current.revision.id);

      const newer = await saveDocumentAsHuman(db, actor, {
        documentId: document.id,
        version: current.version,
        title: current.title,
        kind: current.kind,
        body: "# Revision three",
        rationale: "Advance after the composer input is frozen.",
      });
      await advanceDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: document.id,
        revisionId: newer.revision.id,
        expectedConsumedRevisionId: current.revision.id,
      });
      const [stillFrozen] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, followupInput?.id ?? ""));
      expect(stillFrozen?.documentManifest).toEqual(followupInput?.documentManifest);
      expect(stillFrozen?.payload).toBe(followupInput?.payload);
      expect(stillFrozen?.payload).not.toContain(newer.resultRef);
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toEqual([]);

      const [reopenedOwner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (
        !reopenedOwner?.runtimeId ||
        !reopenedOwner.turnIncarnationId ||
        !wake ||
        wake.executionGeneration === null ||
        wake.spawnIncarnationId === null
      ) {
        throw new Error("replacement wake owner missing");
      }
      const relativePath = stillFrozen?.documentManifest?.[0]?.relativePath;
      if (!relativePath) throw new Error("frozen composer document path missing");
      vi.mocked(sendRuntimeCommand).mockImplementation(
        async (_runtimeId, _command, _timeout, _authority, _commandId, beforeDispatch) => {
          await beforeDispatch?.();
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "composer-document-input",
            accepted: true,
          };
        },
      );
      await projectCoordinatorReady(db, s);
      await (
        await import("@/server/engine/delivery")
      ).dispatchPendingInputsForAgent(db, s.coordinator.id);
      await expect(
        caller.sendCoordinatorInput({
          commandId,
          projectId: s.projectId,
          taskId: s.taskId,
          text: "one more thing",
        }),
      ).resolves.toMatchObject({ ok: true, delivered: false, commandOutcome: { replayed: true } });
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "SendInput",
        "SendInput",
      ]);
      const remainingInputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(remainingInputs).toHaveLength(2);
      expect(
        remainingInputs.find((input) => input.notificationId?.startsWith("document-attachment:")),
      ).toMatchObject({
        kind: "document_attachment_notice",
        documentManifest: [
          expect.objectContaining({
            documentId: document.id,
            revisionId: current.revision.id,
          }),
        ],
      });
      expect(
        remainingInputs.find((input) =>
          input.notificationId?.startsWith("successful-followup-chat:"),
        )?.dispatchClaimedAt,
      ).toBeInstanceOf(Date);

      // But the UserChat transcript event keeps the RAW text — no header noise.
      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const chat = evRows.find((e) => e.eventType === "UserChat");
      expect((chat?.payload as { text?: string }).text).toBe("one more thing");
      expect((chat?.payload as { userId?: string }).userId).toBe(s.userId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not resend an atomically reopened follow-up while its claim is ambiguous", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedReadyClosedFollowup(db);
      const deliveryIds: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(
        async (runtimeId, command, _timeout, _authority, commandId, beforeDispatch) => {
          await beforeDispatch?.();
          if (command.type === "SendInput" && command.deliveryAttemptId) {
            deliveryIds.push(command.deliveryAttemptId);
          }
          throw new CommandAckTimeoutError({
            runtimeId,
            commandId: commandId ?? "lost-followup-response",
            commandType: command.type,
            dispatchedAt: new Date(),
            timeoutMs: 1,
          });
        },
      );
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "retry this follow-up",
      };

      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "execute",
        cycle: 2,
        mode: ["followup"],
      });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual([expect.objectContaining({ dispatchClaimedAt: null })]);
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toEqual([]);
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        );
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!owner?.runtimeId || !wake?.spawnIncarnationId || wake.executionGeneration === null) {
        throw new Error("follow-up wake owner missing");
      }
      await projectCoordinatorReady(db, s);
      await dispatchPendingInputsForAgent(db, s.coordinator.id);
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        ok: true,
        delivered: false,
      });
      await flushBackgroundWork();
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      const taskEvents = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(taskEvents.filter((event) => event.eventType === "UserChat")).toHaveLength(1);
      expect(taskEvents.filter((event) => event.eventType === "TaskReopened")).toHaveLength(1);
      expect(deliveryIds).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not couple composer delivery to inline replacement spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedReadyClosedFollowup(db);
      vi.mocked(executeSpawnWorker).mockRejectedValue(new Error("replacement unavailable"));

      const result = await taskOrchestrationRouter
        .createCaller(buildCtx(db, s))
        .sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "deliver after repair",
        });

      await flushBackgroundWork();
      expect(result).toMatchObject({ ok: true, delivered: false });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "execute",
        cycle: 2,
        mode: ["followup"],
      });
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual([
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        }),
      ]);
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        )
        .limit(1);
      expect(wake).toMatchObject({ state: "pending", attempts: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not route agent-already-exists through inline SpawnAgent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedReadyClosedFollowup(db);
      vi.mocked(executeSpawnWorker).mockRejectedValue(new Error("agent already exists"));

      await expect(
        taskOrchestrationRouter.createCaller(buildCtx(db, s)).sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "do not lose this",
        }),
      ).resolves.toMatchObject({ ok: true, delivered: false });
      await flushBackgroundWork();
      const [owner] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(owner).toMatchObject({ executionGeneration: 1, state: "unknown" });
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual([
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        }),
      ]);
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          sql`${taskEffects.taskId} = ${s.taskId} and ${taskEffects.effectKind} = 'runtime_wake'`,
        )
        .limit(1);
      expect(wake).toMatchObject({ state: "pending", attempts: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a taskId belonging to a different project with NOT_FOUND, even though the caller is a legitimate member of their own project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: other.taskId,
          text: "hi",
        }),
      ).rejects.toThrow(/Task not found/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ---------------------------------------------------------------------------
// answerUserQuestion
// ---------------------------------------------------------------------------

describe("sendCoordinatorInput forge channelRefs", () => {
  async function setup(db: Db, s: Scaffold) {
    const forge = await seedForgeItemReads(db, s);
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
    const scope = { projectId: s.projectId, taskId: s.taskId };
    const input = {
      ...scope,
      commandId: ulid(),
      text: "Read the selected thread.",
      channelRefs: [forge.intent(13)],
    };
    const channels = () => db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId));
    const history = () => db.select().from(events).where(eq(events.taskId, s.taskId));
    const chats = async () => (await history()).filter((event) => event.eventType === "UserChat");
    const pending = () =>
      db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId));
    return { forge, caller, input, channels, history, chats, pending };
  }

  it("commits the selected channel and sends its UUID in the active input, replaying only an identical command", async () => {
    const { db, pglite } = await createTestDatabase();
    let restore: (() => void) | undefined;
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);
      const f = await setup(db, s);
      restore = f.forge.restore;
      await expect(f.caller.sendCoordinatorInput(f.input)).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();
      const rows = await f.channels();
      expect(rows).toHaveLength(1);
      const [channel] = rows;
      if (!channel) throw new Error("manual channel missing");
      expect(channel).toMatchObject({
        attachedByUserId: s.userId,
        manual: true,
        coordinates: { number: 13 },
      });
      const [chat] = await f.chats();
      expect(chat?.payload).toMatchObject({
        type: "UserChat",
        text: f.input.text,
        attachedChannelIds: [channel.id],
      });
      if (chat?.payload.type !== "UserChat") throw new Error("admitted chat missing");
      expectAttachmentNotice(chat.payload.channelAttachmentNotice, channel.id);
      const sent = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command.text] : []));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(f.input.text);
      expectAttachmentNotice(sent[0], channel.id);
      expect(await f.caller.sendCoordinatorInput(f.input)).toMatchObject({
        ok: true,
        commandOutcome: { replayed: true, eventId: chat.id },
      });
      await expect(
        f.caller.sendCoordinatorInput({
          ...f.input,
          channelRefs: [f.forge.intent(14)],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await flushBackgroundWork();
      expect(await f.channels()).toHaveLength(1);
      expect(await f.chats()).toHaveLength(1);
      expect(f.forge.read).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    } finally {
      restore?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("retries a failed first forge chat dispatch with the original attachment notice", async () => {
    const { db, pglite } = await createTestDatabase();
    let restore: (() => void) | undefined;
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);
      const f = await setup(db, s);
      restore = f.forge.restore;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(
        async (runtimeId, command, _timeout, _authority, commandId, beforeDispatch) => {
          await beforeDispatch?.();
          expect(command.type).toBe("SendInput");
          throw new CommandAckTimeoutError({
            runtimeId,
            commandId: commandId ?? "lost-forge-chat",
            commandType: command.type,
            dispatchedAt: new Date(),
            timeoutMs: 1,
          });
        },
      );
      await f.caller.sendCoordinatorInput(f.input);
      await flushBackgroundWork();
      const [channel] = await f.channels();
      const [chat] = await f.chats();
      const [first] = await f.pending();
      if (!channel || !chat || !first?.dispatchClaimedAt || !first.sentSpawnIncarnationId)
        throw new Error("missing first dispatch claim or forge attachment");
      expect(first.triggeringEventId).toBe(chat.id);
      expectAttachmentNotice(first.payload, channel.id);
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const firstClaim = first.dispatchClaimedAt.getTime();
      await db
        .update(agents)
        .set({
          pid: 4242,
          runtimeObservedState: "idle",
          runtimeObservedAt: first.dispatchClaimedAt,
          runtimeObservedSpawnIncarnationId: first.sentSpawnIncarnationId,
        })
        .where(eq(agents.id, s.coordinator.id));
      await sweepLostPendingInputDeliveries(db, {
        now: new Date(
          firstClaim + Math.max(PENDING_INPUT_CLAIM_TTL_MS, PENDING_INPUT_IDLE_GRACE_MS) + 1,
        ),
      });
      expect(await f.pending()).toEqual([]);
      expect(
        (await f.history()).find((event) => event.eventType === "UserChatDeliveryFailed")?.payload,
      ).toMatchObject({ type: "UserChatDeliveryFailed", triggeringEventId: chat.id, cause: "ttl" });

      const commandId = ulid();
      await expect(
        f.caller.retryChatDelivery({
          taskId: s.taskId,
          projectId: s.projectId,
          eventId: chat.id,
          commandId,
        }),
      ).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();
      const sent = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command] : []));
      expect(sent).toHaveLength(2);
      const retry = sent[1];
      if (!retry?.deliveryAttemptId) throw new Error("missing retry send");
      expect(retry.deliveryAttemptId).not.toBe(first.deliveryAttemptId);
      expect(retry.text).toBe(sent[0]?.text);
      expectAttachmentNotice(retry.text, channel.id);
      const [retried] = await f.pending();
      expect(retried?.chatOrigin).toMatchObject({ userChatEventId: chat.id, attemptId: commandId });
      await expect(
        consumeDeliveredInput(db, {
          agentId: s.coordinator.id,
          executionGeneration: retry.expectedExecutionGeneration,
          spawnIncarnationId: retry.expectedSpawnIncarnationId,
          deliveryAttemptId: retry.deliveryAttemptId,
        }),
      ).resolves.toBe(true);
      expect(
        (await f.history()).find((event) => event.eventType === "UserChatAttemptDelivered")
          ?.payload,
      ).toMatchObject({
        type: "UserChatAttemptDelivered",
        triggeringEventId: chat.id,
        attemptId: commandId,
      });
      expect(await f.channels()).toHaveLength(1);
      expect(await f.chats()).toHaveLength(1);
    } finally {
      restore?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("attaches a checked channel on a closed-success follow-up and reopens the task", async () => {
    const { db, pglite } = await createTestDatabase();
    let restore: (() => void) | undefined;
    try {
      const s = await seedReadyClosedFollowup(db);
      const f = await setup(db, s);
      restore = f.forge.restore;
      await expect(f.caller.sendCoordinatorInput(f.input)).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();
      const [channel] = await f.channels();
      if (!channel) throw new Error("channel missing from closed-success follow-up");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute", cycle: 2 });
      const [chat] = await f.chats();
      expect(chat?.payload).toMatchObject({
        type: "UserChat",
        attachedChannelIds: [channel.id],
        followupIntent: { kind: "closed_success_followup", cycle: 1 },
      });
      expect(chat?.followupInputEnqueuedAt).toBeInstanceOf(Date);
      const inputs = await f.pending();
      expectAttachmentNotice(
        inputs.find((row) => row.triggeringEventId === chat?.id)?.payload,
        channel.id,
      );
    } finally {
      restore?.();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "pinned repository is retiring",
    "cancelled without recovery",
    "closed worker-only",
  ] as const)(
    "refuses a forge pill without admitting chat or attachment when %s",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      let restore: (() => void) | undefined;
      try {
        const s = await scaffoldTask(db, {
          taskStatus:
            scenario === "cancelled without recovery"
              ? "cancelled"
              : scenario === "closed worker-only"
                ? "completed"
                : "running",
          withWorker: scenario === "closed worker-only",
        });
        const f = await setup(db, s);
        restore = f.forge.restore;
        let expected = "task_terminal";
        if (scenario === "pinned repository is retiring") {
          const { retireProjectRemote } = await import("@/server/git/project-remotes");
          await db.transaction((tx) => retireProjectRemote(tx, f.forge.remote, "retiring"));
          expected = "channel_attachment_target_changed";
        }
        await expect(
          f.caller.sendCoordinatorInput({
            ...f.input,
            text:
              scenario === "closed worker-only" ? "[@worker](agent://worker) review" : f.input.text,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT", message: expected });
        expect(await f.channels()).toEqual([]);
        expect(await f.chats()).toEqual([]);
        expect(await f.pending()).toEqual([]);
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      } finally {
        restore?.();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("attaches a worker-only forge pill but keeps coordinator delivery to a separate notice", async () => {
    const { db, pglite } = await createTestDatabase();
    let restore: (() => void) | undefined;
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const f = await setup(db, s);
      restore = f.forge.restore;
      if (!s.worker) throw new Error("worker fixture missing");
      const text = "[@worker](agent://worker) private worker instruction";
      await expect(f.caller.sendCoordinatorInput({ ...f.input, text })).resolves.toMatchObject({
        ok: true,
      });
      await flushBackgroundWork();
      const [channel] = await f.channels();
      if (!channel) throw new Error("missing worker-message attachment");
      const [chat] = await f.chats();
      expect(chat?.payload).toMatchObject({
        type: "UserChat",
        text,
        attachedChannelIds: [channel.id],
      });
      const coordinatorInputs = (await f.pending()).filter(
        (row) => row.targetAgentId === s.coordinator.id,
      );
      const attachmentNotices = coordinatorInputs.filter(
        (row) => row.notificationId === `channel-attached:${channel.id}`,
      );
      expect(attachmentNotices).toHaveLength(1);
      expectAttachmentNotice(attachmentNotices[0]?.payload, channel.id);
      expect(attachmentNotices[0]?.payload).not.toContain("private worker instruction");
      // A routed-mention summary is part of the normal worker-only path.
      expect(coordinatorInputs.map((row) => row.kind).sort()).toEqual([
        "channel_attached_notice",
        "chat_mention_notice",
      ]);
      const notice = (await f.history()).find(
        (event) => event.dedupeKey === `channel-attached:${channel.id}`,
      );
      expect(notice).toMatchObject({
        agentId: s.coordinator.id,
        payload: { type: "SystemInput", kind: "channel_attached_notice" },
      });
      const routing = (await f.history()).find((event) => event.eventType === "UserChatRouted");
      expect(routing?.payload).toMatchObject({
        type: "UserChatRouted",
        triggeringEventId: chat?.id,
        recipients: [{ agentId: s.worker.id }, { agentId: s.coordinator.id }],
        failures: [],
      });
    } finally {
      restore?.();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("answerUserQuestion", () => {
  it("completes the pending question todo and delivers the answer to the asking coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      const renderedState = await resolveTaskState(db, s.taskId);
      if (!renderedState) throw new Error("task state missing");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const res = await caller.answerUserQuestion({
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId: crypto.randomUUID(),
        action: ask.answerAction,
        answers: ["yes"],
      });
      await flushBackgroundWork();
      expect(res).toMatchObject({ ok: true, commandOutcome: { settleBy: "event" } });
      const [drawn] = await db
        .select()
        .from(events)
        .where(eq(events.id, res.commandOutcome.eventId ?? ""));
      expect(drawn?.payload).toMatchObject({
        type: "SystemInput",
        kind: "question_answered",
        commandId: res.commandOutcome.commandId,
      });

      const todoRow = (await db.select().from(todos).where(eq(todos.id, ask.todoId)).limit(1))[0];
      expect(todoRow?.completed).toBe(true);
      expect(todoRow?.resolution).toContain("yes");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets a chat message stand in for the notice of the documents it cites readably", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const cited = await citableDocument(db, s);
      const picked = await citableDocument(db, s);
      const quoted = await citableDocument(db, s);
      await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: `Review [the spec](${cited.wire}) against \`${quoted.wire}\`.`,
        documentRefs: [cited.wire, picked.wire],
      });
      await flushBackgroundWork();

      // Code never grants, so only the cited and the picked document are attached.
      expect((await attachedDocumentIds(db, s.taskId)).sort()).toEqual(
        [cited.id, picked.id].sort(),
      );
      const notices = (
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")))
      )
        .map((event) => event.payload as { kind: string; text: string })
        .filter((payload) => payload.kind === "document_attachment_notice");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).not.toContain(cited.resultRef);
      expect(notices[0]?.text).toContain(`read ${picked.resultRef} for the attached document`);

      const queued = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId))
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
      expect(queued.map((row) => row.kind)).toEqual(["user_chat", "document_attachment_notice"]);
      expect(queued[0]?.payload).toContain(`[the spec](${cited.wire})`);
      expect(queued[0]?.coveredAttachmentNotices).toEqual([
        expect.objectContaining({ revisionId: cited.revision.id }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("restores the notice a discarded chat message stood in for", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const cited = await citableDocument(db, s);
      await caller.sendCoordinatorInput({
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: `Review ${cited.wire}`,
      });
      await flushBackgroundWork();
      const [chat] = await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
      if (!chat) throw new Error("chat event missing");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "document_attachment_notice")),
      ).toEqual([]);

      await caller.cancelPendingChatInput({
        taskId: s.taskId,
        projectId: s.projectId,
        eventId: chat.id,
      });
      await flushBackgroundWork();

      const queued = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(queued.map((row) => row.kind)).toEqual(["document_attachment_notice"]);
      expect(queued[0]?.payload).toContain(`[document attached] \`${cited.resultRef}\``);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["InputDeliveryDropped", "ActiveAgents"] as const)(
    "restores the notice a chat message stood in for when %s reports it dropped",
    async (receipt) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const cited = await citableDocument(db, s);
        await caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: `Review ${cited.wire}`,
        });
        await flushBackgroundWork();
        const runtimeId = await pinConnectedRuntime(db, s);
        const [session] = await db
          .select({
            activeConnectionId: runtimes.activeConnectionId,
            activeConnectionSeq: runtimes.activeConnectionSeq,
          })
          .from(runtimes)
          .where(eq(runtimes.id, runtimeId));
        if (!session?.activeConnectionId || session.activeConnectionSeq === null)
          throw new Error("runtime session missing");
        const deliveryAttemptId = crypto.randomUUID();
        const [chat] = await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          })
          .where(eq(pendingAgentInputs.taskId, s.taskId))
          .returning();
        expect(chat?.kind).toBe("user_chat");
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        if (!coordinator) throw new Error("coordinator missing");

        await handleRuntimeSignal(
          receipt === "InputDeliveryDropped"
            ? {
                type: "InputDeliveryDropped",
                agentId: String(coordinator.id),
                executionGeneration: coordinator.executionGeneration,
                spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
                deliveryAttemptIds: [deliveryAttemptId],
              }
            : activeAgentsSignal(
                [
                  {
                    agentId: String(coordinator.id),
                    state: "idle",
                    pid: 4400,
                    executionGeneration: coordinator.executionGeneration,
                    spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
                    deliveryDispositions: [{ id: deliveryAttemptId, disposition: "dropped" }],
                  },
                ],
                session.activeConnectionId,
              ),
          testSignalContext({
            runtimeId,
            connectionId: session.activeConnectionId,
            sessionAuthority: sessionAuthority(
              runtimeId,
              session.activeConnectionId,
              session.activeConnectionSeq,
            ),
            signalId: testSignalId(301),
          }),
        );
        await flushBackgroundWork();

        const queued = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(queued.map((row) => row.kind)).toEqual(["document_attachment_notice"]);
        expect(queued[0]?.payload).toContain(`[document attached] \`${cited.resultRef}\``);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("grants the documents a browser answer or dismissal cites", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const answered = await citableDocument(db, s);
      const answer = await seedPendingQuestion(db, s, "first?");
      await caller.answerUserQuestion({
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: answer.id,
        commandId: crypto.randomUUID(),
        action: answer.answerAction,
        answers: [`Use ${answered.wire}`],
      });
      expect(await attachedDocumentIds(db, s.taskId)).toEqual([answered.id]);

      const dismissed = await citableDocument(db, s);
      const dismiss = await seedPendingQuestion(db, s, "second?");
      await caller.dismissUserQuestion({
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: dismiss.id,
        commandId: crypto.randomUUID(),
        action: dismiss.dismissAction,
        message: `Covered by ${dismissed.wire}`,
      });
      await flushBackgroundWork();
      expect((await attachedDocumentIds(db, s.taskId)).sort()).toEqual(
        [answered.id, dismissed.id].sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a todoSeq that does not match the rendered action owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.answerUserQuestion({
          projectId: s.projectId,
          taskId: s.taskId,
          todoSeq: 999,
          commandId: crypto.randomUUID(),
          action: {
            kind: "answer_question",
            ownerKind: "todo",
            ownerId: "missing-todo",
          },
          answers: ["yes"],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an empty answers array before touching the DB (zod)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const ask = await seedPendingQuestion(db, s);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.answerUserQuestion({
          projectId: s.projectId,
          taskId: s.taskId,
          todoSeq: ask.id,
          commandId: crypto.randomUUID(),
          action: ask.answerAction,
          answers: [],
        }),
      ).rejects.toThrow();

      // Untouched — validation failed before the resolver ran.
      const todoRow = (await db.select().from(todos).where(eq(todos.id, ask.todoId)).limit(1))[0];
      expect(todoRow?.completed).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects mismatched owners without changing inputs, events, todos, or state", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const stale = await seedPendingQuestion(db, s, "first?");
      const current = await seedPendingQuestion(db, s, "second?");
      const before = {
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId)),
        events: await db.select().from(events).where(eq(events.taskId, s.taskId)),
        todos: await db.select().from(todos).where(eq(todos.taskId, s.taskId)),
        state: await resolveTaskState(db, s.taskId),
      };

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.answerUserQuestion({
          projectId: s.projectId,
          taskId: s.taskId,
          todoSeq: stale.id,
          commandId: crypto.randomUUID(),
          action: current.answerAction,
          answers: ["wrong owner"],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual(before.inputs);
      expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(
        before.events,
      );
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toEqual(before.todos);
      expect(await resolveTaskState(db, s.taskId)).toEqual(before.state);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("loses cleanly when the rendered todo owner retires after validation but before claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "planning" });
      const ask = await seedPendingQuestion(db, s);
      const commandId = crypto.randomUUID();
      let retiredState: Awaited<ReturnType<typeof resolveTaskState>> | undefined;

      await expect(
        runBrowserQuestionAction(
          db,
          {
            taskId: s.taskId,
            todoSeq: ask.id,
            command: { commandId, action: ask.internalAnswerAction },
            afterValidationBeforeClaim: async () => {
              await mcpSubmitPlan(
                db,
                buildMcpSession(s, "coordinator"),
                "Plan superseding question",
              );
              retiredState = await resolveTaskState(db, s.taskId);
            },
          },
          (browserAction) =>
            answerQuestionAsUser(db, {
              todoSeq: ask.id,
              answers: ["late"],
              userWire: "user_testuser",
              userId: s.userId,
              taskId: s.taskId,
              browserAction: {
                ...browserAction,
                command: { commandId, action: ask.internalAnswerAction },
              },
            }),
        ),
      ).rejects.toThrow(/is already answered or dismissed/);

      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `browser-question:${commandId}`)),
      ).toEqual([]);
      const browserEvents = (
        await db.select().from(events).where(eq(events.taskId, s.taskId))
      ).filter(
        (event) =>
          event.eventType === "SystemInput" &&
          (event.payload as { kind?: string }).kind === "question_answered",
      );
      expect(browserEvents).toEqual([]);
      expect(await resolveTaskState(db, s.taskId)).toEqual(retiredState);
      const [todo] = await db.select().from(todos).where(eq(todos.id, ask.todoId)).limit(1);
      expect(todo).toMatchObject({ completed: true, resolution: "[superseded by submit_plan]" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("serializes concurrent clicks so the stale loser delivers nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const results = await Promise.allSettled(
        ["one", "two"].map((answer) =>
          caller.answerUserQuestion({
            projectId: s.projectId,
            taskId: s.taskId,
            todoSeq: ask.id,
            commandId: crypto.randomUUID(),
            action: ask.answerAction,
            answers: [answer],
          }),
        ),
      );

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected).toMatchObject({ reason: { code: "CONFLICT" } });
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(inputs).toHaveLength(1);
      const answerEvents = (
        await db.select().from(events).where(eq(events.taskId, s.taskId))
      ).filter(
        (event) =>
          event.eventType === "SystemInput" &&
          (event.payload as { kind?: string }).kind === "question_answered",
      );
      expect(answerEvents).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays the same browser command without delivering the answer twice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const commandId = crypto.randomUUID();
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId,
        action: ask.answerAction,
        answers: ["yes"],
      };
      await caller.answerUserQuestion(input);
      await flushBackgroundWork();
      const afterFirst = {
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId)),
        events: await db.select().from(events).where(eq(events.taskId, s.taskId)),
      };

      await expect(caller.answerUserQuestion(input)).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual(afterFirst.inputs);
      expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(
        afterFirst.events,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a late answer is rejected before reopening a completed task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "agent",
        commandId: `test:close:${s.taskId}`,
        ingress: "scheduler",
      });
      await pinConnectedRuntime(db, s);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.answerUserQuestion({
          projectId: s.projectId,
          taskId: s.taskId,
          todoSeq: ask.id,
          commandId: crypto.randomUUID(),
          action: ask.answerAction,
          answers: ["yes"],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("completed");
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a taskId belonging to a different project with NOT_FOUND", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.answerUserQuestion({
          projectId: s.projectId,
          taskId: other.taskId,
          todoSeq: 1,
          commandId: crypto.randomUUID(),
          action: {
            kind: "answer_question",
            ownerKind: "todo",
            ownerId: "missing-todo",
          },
          answers: ["x"],
        }),
      ).rejects.toThrow(/Task not found/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// ---------------------------------------------------------------------------
// dismissUserQuestion
// ---------------------------------------------------------------------------

describe("dismissUserQuestion", () => {
  it("completes the todo with a dismissal message delivered to the asking coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const ask = await seedPendingQuestion(db, s);

      const peerId = await createParticipationPeer(db, s.accountId);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, { ...s, userId: peerId }));
      const res = await caller.dismissUserQuestion({
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId: crypto.randomUUID(),
        action: ask.dismissAction,
        message: "not relevant anymore",
      });
      await flushBackgroundWork();
      expect(res).toMatchObject({ ok: true });
      await expectTaskParticipation(db, s.taskId, s.userId, [peerId]);

      const todoRow = (await db.select().from(todos).where(eq(todos.id, ask.todoId)).limit(1))[0];
      expect(todoRow?.completed).toBe(true);
      expect(todoRow?.resolution).toContain("not relevant anymore");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("serializes concurrent dismissals so the stale loser delivers nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const results = await Promise.allSettled(
        ["one", "two"].map((message) =>
          caller.dismissUserQuestion({
            projectId: s.projectId,
            taskId: s.taskId,
            todoSeq: ask.id,
            commandId: crypto.randomUUID(),
            action: ask.dismissAction,
            message,
          }),
        ),
      );

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { code: "CONFLICT" },
      });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
      const answerEvents = (
        await db.select().from(events).where(eq(events.taskId, s.taskId))
      ).filter(
        (event) =>
          event.eventType === "SystemInput" &&
          (event.payload as { kind?: string }).kind === "question_answered",
      );
      expect(answerEvents).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a second dismissal with a new command identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.dismissUserQuestion({
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId: crypto.randomUUID(),
        action: ask.dismissAction,
        message: "first",
      });
      await flushBackgroundWork();
      await expect(
        caller.dismissUserQuestion({
          projectId: s.projectId,
          taskId: s.taskId,
          todoSeq: ask.id,
          commandId: crypto.randomUUID(),
          action: ask.dismissAction,
          message: "too late",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays the same dismissal command without reserving a second delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const commandId = crypto.randomUUID();
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId,
        action: ask.dismissAction,
        message: "skip",
      };
      await caller.dismissUserQuestion(input);
      await flushBackgroundWork();
      const afterFirst = {
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId)),
        events: await db.select().from(events).where(eq(events.taskId, s.taskId)),
        state: await resolveTaskState(db, s.taskId),
      };

      await expect(caller.dismissUserQuestion(input)).resolves.toMatchObject({ ok: true });
      await flushBackgroundWork();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toEqual(afterFirst.inputs);
      expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(
        afterFirst.events,
      );
      expect(await resolveTaskState(db, s.taskId)).toEqual(afterFirst.state);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a late dismissal is rejected before reopening a completed task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "agent",
        commandId: `test:close:${s.taskId}`,
        ingress: "scheduler",
      });
      await pinConnectedRuntime(db, s);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.dismissUserQuestion({
          projectId: s.projectId,
          taskId: s.taskId,
          todoSeq: ask.id,
          commandId: crypto.randomUUID(),
          action: ask.dismissAction,
          message: "skip it",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("completed");
      expect(vi.mocked(executeSpawnWorker)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a taskId belonging to a different project with NOT_FOUND", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.dismissUserQuestion({
          projectId: s.projectId,
          taskId: other.taskId,
          todoSeq: 1,
          commandId: crypto.randomUUID(),
          action: {
            kind: "dismiss_question",
            ownerKind: "todo",
            ownerId: "missing-todo",
          },
          message: "x",
        }),
      ).rejects.toThrow(/Task not found/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("browser admission with held runtime ACK", () => {
  it.each(["chat", "answer", "dismiss", "stop", "approve", "reject", "respawn"] as const)(
    "returns %s admission before runtime ACK",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      const gate = Promise.withResolvers<undefined>();
      const started = Promise.withResolvers<undefined>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const isPlan = kind === "approve" || kind === "reject";
        const s = await scaffoldTask(db, {
          coordinatorState: kind === "respawn" ? "errored" : "idle",
          withWorker: false,
          freezeGitExecution: kind === "respawn",
          taskStatus: isPlan ? "planning" : "running",
          requirePlanApproval: isPlan,
        });
        if (isPlan)
          await installExactCurrentPlanSnapshot(db, {
            taskId: s.taskId,
            planId: ulid(),
            content: "Do the requested work",
          });
        await pinConnectedRuntime(db, s);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const { runSendBoundary } = await import("../helpers/runtime-command-mocks");
          await runSendBoundary(args);
          started.resolve(undefined);
          await gate.promise;
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "test",
            accepted: true,
          };
        });
        const common = { projectId: s.projectId, taskId: s.taskId, commandId: crypto.randomUUID() };
        const ask =
          kind === "answer" || kind === "dismiss" ? await seedPendingQuestion(db, s) : null;
        const mutation =
          kind === "approve"
            ? caller.approvePlan({
                ...common,
                ...(await actionCredentials(db, s.taskId, "approve_plan")),
              })
            : kind === "reject"
              ? caller.rejectPlan({
                  ...common,
                  comments: [{ quote: "", body: "Revise the plan" }],
                  ...(await actionCredentials(db, s.taskId, "reject_plan")),
                })
              : kind === "respawn"
                ? caller.respawnAgent({ ...common, agentId: s.coordinator.id })
                : kind === "chat"
                  ? caller.sendCoordinatorInput({ ...common, text: "held chat" })
                  : kind === "stop"
                    ? caller.stopAgent({ ...common, agentId: s.coordinator.id })
                    : kind === "answer" && ask
                      ? caller.answerUserQuestion({
                          ...common,
                          todoSeq: ask.id,
                          action: ask.answerAction,
                          answers: ["yes"],
                        })
                      : ask
                        ? caller.dismissUserQuestion({
                            ...common,
                            todoSeq: ask.id,
                            action: ask.dismissAction,
                            message: "dismissed",
                          })
                        : Promise.reject(new Error("question fixture missing"));
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("procedure waited for runtime ACK"));
          }, 2000);
        });
        const response = await Promise.race([mutation, timeout]);
        expect(response.commandOutcome).toMatchObject({ state: "accepted", replayed: false });
        await started.promise;
        expect(sendRuntimeCommand).toHaveBeenCalled();
      } finally {
        if (timer) clearTimeout(timer);
        gate.resolve(undefined);
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

it.each(["answer", "dismiss"] as const)(
  "recovers admitted question %s delivery without its background kick",
  async (decision) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await pinConnectedRuntime(db, s);
      const ask = await seedPendingQuestion(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const command = {
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId: ulid(),
      };
      const { deferredPostCommitWork } =
        await import("@/server/task-state/effects/deferred-dispatch");
      await deferredPostCommitWork.run([], () =>
        decision === "answer"
          ? caller.answerUserQuestion({ ...command, action: ask.answerAction, answers: ["yes"] })
          : caller.dismissUserQuestion({ ...command, action: ask.dismissAction, message: "skip" }),
      );
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
      expect((await resolveTaskState(db, s.taskId))?.phase).toBe("execute");
      const { dispatchPendingInputsForAgent } = await import("@/server/engine/delivery");
      await dispatchPendingInputsForAgent(db, s.coordinator.id);
      expect(sendRuntimeCommand).toHaveBeenCalled();
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  },
);

it.each(["answer", "dismiss"] as const)(
  "settles browser %s without an asker through the slice",
  async (decision) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const ask = await seedPendingQuestion(db, s);
      await db.update(todos).set({ createdByAgentId: null }).where(eq(todos.id, ask.todoId));
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const command = {
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: ask.id,
        commandId: ulid(),
      };
      const run = () =>
        decision === "answer"
          ? caller.answerUserQuestion({ ...command, action: ask.answerAction, answers: ["yes"] })
          : caller.dismissUserQuestion({ ...command, action: ask.dismissAction, message: "skip" });
      expect(await run()).toMatchObject({ commandOutcome: { settleBy: "slice", replayed: false } });
      expect(await run()).toMatchObject({ commandOutcome: { settleBy: "slice", replayed: true } });
      const [admission] = await db
        .select()
        .from(events)
        .where(eq(events.dedupeKey, `browser-question:${command.commandId}`));
      expect(admission?.payload).toMatchObject({
        type: "UserQuestionDecisionAdmitted",
        drawn: false,
      });
      const drawn = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
      expect(drawn).toEqual([]);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  },
);

describe("composer task citations", () => {
  it.each(["coordinator", "worker", "people", "reopen"] as const)(
    "pins only accessible authored refs for %s chat and does not backfill on replay",
    async (surface) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s =
          surface === "reopen"
            ? await seedReadyClosedFollowup(db)
            : await scaffoldTask(db, { withWorker: surface === "worker" });
        const source = await scaffoldTask(db, {
          accountId: s.accountId,
          userId: s.userId,
          withWorker: false,
        });
        const inert = await scaffoldTask(db, {
          accountId: s.accountId,
          userId: s.userId,
          withWorker: false,
        });
        const outside = await scaffoldTask(db, { withWorker: false });
        const futureNumber = inert.taskNumber + 100;
        const mention =
          surface === "worker"
            ? "[@worker](agent://worker) "
            : surface === "people"
              ? `[Peer](${formatUserMentionLink(await createParticipationPeer(db, s.accountId))}) `
              : "";
        const input = {
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: [
            `${mention}See ${formatTaskRef(source.projectSlug, source.taskNumber)}.`,
            `Future: ${formatTaskRef(inert.projectSlug, futureNumber)}.`,
            `In another account: ${formatTaskRef(outside.projectSlug, outside.taskNumber)}.`,
            `In code: \`${formatTaskRef(inert.projectSlug, inert.taskNumber)}\`.`,
            "",
            `> Quoted: ${formatTaskRef(inert.projectSlug, inert.taskNumber)}`,
          ].join("\n"),
        };
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const activePins = () =>
          db
            .select({
              kind: taskAttachments.kind,
              sourceProjectId: taskAttachments.sourceProjectId,
              retentionSourceTaskId: taskAttachments.retentionSourceTaskId,
              setup: taskAttachments.setup,
              independent: taskAttachments.independent,
            })
            .from(taskAttachments)
            .where(
              and(eq(taskAttachments.taskId, s.taskId), activeTaskAttachmentSql(taskAttachments)),
            );
        const expected = [
          {
            kind: "task",
            sourceProjectId: source.projectId,
            retentionSourceTaskId: source.taskId,
            setup: false,
            independent: true,
          },
        ];
        await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({ ok: true });
        await flushBackgroundWork();
        expect(await activePins()).toEqual(expected);
        if (surface === "reopen") expect(await readTaskStatus(db, s.taskId)).toBe("running");

        await db.update(tasks).set({ number: futureNumber }).where(eq(tasks.id, inert.taskId));
        await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
          commandOutcome: { replayed: true },
        });
        expect(await activePins()).toEqual(expected);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("sendCoordinatorInput fold-in", () => {
  async function insertFollowUp(db: Db, s: Scaffold, relatedTaskId: string | null = s.taskId) {
    const id = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id,
        projectId: s.projectId,
        workflowId: s.workflowId,
        number: 900,
        relatedTaskId,
        slug: "follow-up",
        title: "Follow-up",
        content: "Follow-up work",
        createdBy: s.userId,
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: true,
      }),
      commandId: ulid(),
      ingress: "mcp_agent",
      receipt: { scope: "task", scopeId: s.taskId },
    });
    return id;
  }

  async function phaseOf(db: Db, taskId: string) {
    const [row] = await db
      .select({ phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId));
    return row;
  }

  async function userChats(db: Db, taskId: string) {
    return db
      .select({ payload: events.payload, channelId: events.channelId })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserChat")));
  }

  async function foldInCloses(db: Db, taskId: string, commandId: string) {
    return db
      .select({ eventType: events.eventType })
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          eq(events.dedupeKey, `task-lifecycle-command:fold-in:${commandId}`),
        ),
      );
  }

  it("closes the follow-up and admits the chat input in one commit, and replays once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      const followUpId = await insertFollowUp(db, s);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        commandId: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        text: "Fold it in",
        foldInTaskId: followUpId,
      };
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({ ok: true });
      await expect(caller.sendCoordinatorInput(input)).resolves.toMatchObject({
        commandOutcome: { replayed: true },
      });
      await flushBackgroundWork();

      expect(await phaseOf(db, followUpId)).toEqual({ phase: "closed", outcome: "abandoned" });
      expect(await foldInCloses(db, followUpId, input.commandId)).toEqual([
        { eventType: "TaskCancelled" },
      ]);
      const chats = await userChats(db, s.taskId);
      expect(chats).toHaveLength(1);
      expect(chats[0]?.payload).toMatchObject({ type: "UserChat", text: "Fold it in" });
      expect(chats[0]?.channelId).toBeNull();
      const pending = await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls the follow-up's close back when the chat admission fails after it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      const followUpId = await insertFollowUp(db, s);
      const source = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
      const text = `Fold it in with ${formatTaskRef(source.projectSlug, source.taskNumber)}.`;
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const commandId = ulid();
      vi.mocked(insertPendingAgentInput).mockRejectedValueOnce(new Error("admission failed"));
      await expect(
        caller.sendCoordinatorInput({
          commandId,
          projectId: s.projectId,
          taskId: s.taskId,
          text,
          foldInTaskId: followUpId,
        }),
      ).rejects.toThrow("admission failed");

      expect(await phaseOf(db, followUpId)).toEqual({ phase: "setup", outcome: null });
      expect(await foldInCloses(db, followUpId, commandId)).toEqual([]);
      expect(await userChats(db, s.taskId)).toEqual([]);
      expect(await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId))).toEqual(
        [],
      );

      const pins = () =>
        db.select().from(taskAttachments).where(eq(taskAttachments.taskId, s.taskId));
      expect(await pins()).toEqual([]);

      // Nothing was half-applied, so a fresh click goes through.
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text,
          foldInTaskId: followUpId,
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(await phaseOf(db, followUpId)).toEqual({ phase: "closed", outcome: "abandoned" });
      expect(await userChats(db, s.taskId)).toHaveLength(1);
      expect(await pins()).toEqual([
        expect.objectContaining({ retentionSourceTaskId: source.taskId, independent: true }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a started follow-up and leaves both tasks untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      const followUpId = await insertFollowUp(db, s);
      await installLegacyTaskStatusPreset(db, followUpId, "running");
      const before = await phaseOf(db, followUpId);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "Fold it in",
          foldInTaskId: followUpId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await phaseOf(db, followUpId)).toEqual(before);
      expect(await userChats(db, s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a task that is not a follow-up of the parent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      const unrelatedId = await insertFollowUp(db, s, null);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: "Fold it in",
          foldInTaskId: unrelatedId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await phaseOf(db, unrelatedId)).toEqual({ phase: "setup", outcome: null });
      expect(await userChats(db, s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("authored chat and question mention admission", () => {
  it.each(["chat", "freeform answer", "selected choice"] as const)(
    "enrolls a human on %s while only authored text pings, not replay",
    async (surface) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
        const peerId = await createParticipationPeer(db, s.accountId);
        const actor = taskOrchestrationRouter.createCaller(buildCtx(db, { ...s, userId: peerId }));
        const choice = `[Owner](${formatUserMentionLink(s.userId)})`;
        const text = surface === "selected choice" ? choice : `Please check ${choice}.`;
        let send: () => Promise<void>;
        if (surface === "chat") {
          const request = { projectId: s.projectId, taskId: s.taskId, commandId: ulid(), text };
          send = async () => {
            await actor.sendCoordinatorInput(request);
          };
        } else {
          const ask = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
            user: "testuser",
            questions: [{ content: "Who should check?", choices: [choice, "Nobody"] }],
          });
          const state = await resolveTaskState(db, s.taskId);
          const action = state?.availableActions.find(
            (a) => a.kind === "answer_question" && a.ownerId === ask.todoId,
          );
          if (!action) throw new Error("answer action missing");
          const request = {
            projectId: s.projectId,
            taskId: s.taskId,
            todoSeq: ask.id,
            commandId: ulid(),
            action: toTaskAvailableAction(action),
            answers: [text],
          };
          send = async () => {
            await actor.answerUserQuestion(request);
          };
        }
        await send();
        await flushBackgroundWork();
        await expectTaskParticipation(db, s.taskId, s.userId, [peerId]);
        const mentions = () =>
          db.select().from(userNotifications).where(eq(userNotifications.category, "mentioned"));
        if (surface === "selected choice") expect(await mentions()).toEqual([]);
        else
          expect(await mentions()).toEqual([
            expect.objectContaining({ userId: s.userId, severity: "amber", state: "pending" }),
          ]);
        await db.transaction((tx) => ackTaskNotifications(tx, s.userId, s.taskId));
        await send();
        if (surface !== "selected choice")
          expect(await mentions()).toEqual([expect.objectContaining({ state: "acked" })]);
        else expect(await mentions()).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("people-addressed chat", () => {
  async function chatEvent(db: Db, eventId: string | undefined) {
    const [row] = await db
      .select()
      .from(events)
      .where(eq(events.id, eventId ?? ""));
    if (!row) throw new Error("chat event missing");
    return row;
  }

  it.each(["member", "former member"] as const)(
    "records a %s pill without agent delivery and settles its attempt",
    async (target) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
        const peerId =
          target === "member" ? await createParticipationPeer(db, s.accountId) : ulid();
        const response = await taskOrchestrationRouter
          .createCaller(buildCtx(db, s))
          .sendCoordinatorInput({
            commandId: ulid(),
            projectId: s.projectId,
            taskId: s.taskId,
            text: `[Peer](${formatUserMentionLink(peerId)}) can you take a look?`,
          });
        expect(response).toMatchObject({ ok: true, delivered: false });
        await flushBackgroundWork();
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toHaveLength(0);
        const chat = await chatEvent(db, response.commandOutcome.eventId);
        expect(chat).toMatchObject({ agentId: null, channelId: null });
        expect(chat.payload).toMatchObject({ type: "UserChat", audience: "people" });
        expect(chat.payload).not.toHaveProperty("followupIntent");
        const wire = uiEventWireFromRowOrNull(chat);
        if (!wire) throw new Error("chat wire missing");
        expect(wire.payload).toMatchObject({ audience: "people" });
        expect(projectChatAttemptState(chat.id, [wire]).deliveredAt).toBe(wire.createdAt);
        const pings = await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.category, "mentioned"));
        expect(pings.map((row) => row.userId)).toEqual(target === "member" ? [peerId] : []);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("leaves a closed-success task closed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedReadyClosedFollowup(db);
      const peerId = await createParticipationPeer(db, s.accountId);
      const response = await taskOrchestrationRouter
        .createCaller(buildCtx(db, s))
        .sendCoordinatorInput({
          commandId: ulid(),
          projectId: s.projectId,
          taskId: s.taskId,
          text: `Thanks [Peer](${formatUserMentionLink(peerId)})`,
        });
      expect(response).toMatchObject({ ok: true, delivered: false });
      await flushBackgroundWork();
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      expect((await chatEvent(db, response.commandOutcome.eventId)).followupInputEnqueuedAt).toBe(
        null,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["self pill", "agent and user pills"] as const)(
    "delivers a %s message to the agent",
    async (shape) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
        const peerId = await createParticipationPeer(db, s.accountId);
        const text =
          shape === "self pill"
            ? `Note to [Me](${formatUserMentionLink(s.userId)})`
            : `[@coordinator](agent://coordinator) ask [Peer](${formatUserMentionLink(peerId)})`;
        const response = await taskOrchestrationRouter
          .createCaller(buildCtx(db, s))
          .sendCoordinatorInput({
            commandId: ulid(),
            projectId: s.projectId,
            taskId: s.taskId,
            text,
          });
        await flushBackgroundWork();
        const chat = await chatEvent(db, response.commandOutcome.eventId);
        expect(chat.payload).not.toHaveProperty("audience");
        expect(chat.agentId).toBe(s.coordinator.id);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
