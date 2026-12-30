import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import { markForkSetupFailed } from "@/server/engine/plan";
import { removalHeld } from "@/server/engine/agent-data-removal-dispatch";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { ulid } from "ulid";
import { archiveFailedTaskClosure } from "@/server/engine/archive-failure";
import { runConversationRetention } from "@/server/engine/retention/conversation-retention";
import { conversationRetentionColumns } from "@/server/scheduler/due-work-jobs";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { armForTest, claimRetention } from "../helpers/retention-due-work";
import { prepareRetentionPark, RETENTION_NOW } from "../helpers/task-retention-due-work";
import { updateTaskPolicy } from "../helpers/fixtures";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts,
  agentDataRemovals,
  agents,
  forkSpawnAttempts,
  gitPushRequests,
  artifacts,
  events,
  pendingAgentInputs,
  resultItems,
  runtimes,
  taskEffects,
  taskStates,
  validationRounds,
} from "@/server/db/schema";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { openRound } from "@/server/engine/validation-rounds";
import {
  claimPendingInputDispatchRow,
  dispatchPendingInputsForAgent,
} from "@/server/engine/delivery";
import { initiateCoordinatorDreaming } from "@/server/engine/lifecycle";
import { CLOSURE_REVIEW_DREAM_HOLD_MS } from "@/server/engine/closure-review-dream-config";
import { holdTeardownForClosureReviewDream } from "@/server/engine/closure-review-dream";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { resultAssessmentSafetyMessage } from "@/server/engine/messages/results";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal, handleRuntimeSocketClosed } from "@/server/runtime/signals";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { seedDreamReview as seedReview } from "../helpers/dream-review";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

beforeEach(() => {
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(authorityForRuntime).mockReset();
});

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

async function seedDreamReview(db: Db, options?: Parameters<typeof seedReview>[1]) {
  const fixture = await seedReview(db, options);
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: new Date() })
    .where(eq(runtimes.id, fixture.runtimeId));
  await db.insert(artifacts).values({
    seq: 1,
    id: crypto.randomUUID(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "work",
    refData: { branch: fixture.coordinator.branchName, sha: "a".repeat(40), message: "work" },
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
  });
  await updateTaskPolicy(db, fixture.taskId, { deliveryCode: "not_required" });
  return fixture;
}

type Fixture = Awaited<ReturnType<typeof seedDreamReview>>;

async function openLiveRound(db: Db, fixture: Fixture) {
  const topology = await createValidatorTopology(db, fixture, { count: 1, state: "unknown" });
  const validator = topology.validators[0];
  if (!validator) throw new Error("missing validator");
  return openRound(db, {
    target: {
      kind: "result",
      taskId: fixture.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
    },
    requester: { kind: "system", validatorOwnerTaskId: fixture.taskId },
    passes: [{ roleSlug: validator.roleName, assignment: "Review the Result." }],
  });
}

async function memberAccept(db: Db, fixture: Fixture) {
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId));
  if (!state) throw new Error("missing task state");
  return acceptResultAttempt(db, {
    taskId: fixture.taskId,
    resultId: fixture.resultId,
    attemptId: fixture.attemptId,
    actor: { kind: "user", id: fixture.userId },
    decision: "accept",
    commandId: `member-accept:${fixture.taskId}`,
    expectedRevision: state.lifecycleVersion,
    expectedCycle: state.cycle,
  });
}

async function coordinatorRemoval(db: Db, fixture: Fixture) {
  const row = await removalPending(db, fixture.runtimeId, fixture.coordinator.id);
  if (!row) throw new Error("Missing coordinator removal");
  return row;
}

async function dreamRows(db: Db, fixture: Fixture) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id),
        eq(pendingAgentInputs.kind, "memory_review"),
      ),
    );
}

async function reviewInputs(db: Db, taskId: string) {
  const rows = await db.select().from(events).where(eq(events.taskId, taskId));
  return rows.filter(
    (row) => row.payload.type === "SystemInput" && row.payload.kind === "memory_review",
  );
}

/** The runtime socket's drain, which tests cannot open. */
async function drainCoordinator(db: Db, fixture: Fixture) {
  await dispatchPendingInputsForAgent(db, fixture.coordinator.id, {
    permitSocketAuthorityFallback: true,
  });
}

function sentDeliveries(): string[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.flatMap(([, command]) =>
      command.type === "SendInput" && command.deliveryAttemptId ? [command.deliveryAttemptId] : [],
    );
}

/** Attempts whose send boundary admitted and dispatched them. */
function dispatchedDeliveries(): string[] {
  const { calls, settledResults } = vi.mocked(sendRuntimeCommand).mock;
  return calls.flatMap(([, command], index) =>
    command.type === "SendInput" &&
    command.deliveryAttemptId &&
    settledResults[index]?.type === "fulfilled"
      ? [command.deliveryAttemptId]
      : [],
  );
}

async function coordinatorState(
  fixture: Fixture,
  state: "working" | "idle",
  startedDeliveryId?: string,
) {
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentStateChanged",
      agentId: String(fixture.coordinator.id),
      state: { newState: state },
      ...(startedDeliveryId === undefined ? {} : { startedDeliveryId }),
    }),
    testSignalContext({ runtimeId: fixture.runtimeId, signalId: crypto.randomUUID() }),
  );
}

const WORKER_INCARNATION_ID = "00000000-0000-4000-8000-0000000000a1";

/** Put the scaffold worker on the coordinator's runtime with a live process. */
async function startWorker(
  db: Db,
  fixture: Fixture,
  values: Partial<typeof agents.$inferInsert> = {},
) {
  const workerId = fixture.worker?.id;
  if (workerId === undefined) throw new Error("missing worker");
  await db
    .update(agents)
    .set({ runtimeId: fixture.runtimeId, pid: 4500, turnIncarnationId: WORKER_INCARNATION_ID })
    .where(eq(agents.id, workerId));
  await seedAgentLifecycleProjection(db, workerId);
  if (Object.keys(values).length > 0)
    await db.update(agents).set(values).where(eq(agents.id, workerId));
  return workerId;
}

/** A control-plane restart: the socket closes and the same processes report idle again. */
async function reconnectIdle(db: Db, fixture: Fixture, workerId?: number) {
  const authority = sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0);
  await handleRuntimeSocketClosed(fixture.runtimeId, authority);
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, fixture.runtimeId));
  const [coordinator] = await db
    .select({ worktreePath: agents.worktreePath })
    .from(agents)
    .where(eq(agents.id, fixture.coordinator.id));
  runtimeCommand.mockClear();
  await handleRuntimeSignal(
    activeAgentsSignal([
      {
        agentId: String(fixture.coordinator.id),
        worktreePath: coordinator?.worktreePath,
        state: "idle",
        pid: 4400,
        executionGeneration: fixture.coordinator.executionGeneration,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      },
      ...(workerId === undefined
        ? []
        : [
            {
              agentId: String(workerId),
              state: "idle" as const,
              pid: 4500,
              spawnIncarnationId: WORKER_INCARNATION_ID,
            },
          ]),
    ]),
    testSignalContext({
      runtimeId: fixture.runtimeId,
      connectionId: TEST_CONNECTION_ID,
      sessionAuthority: authority,
      signalId: crypto.randomUUID(),
    }),
  );
}

function stoppedAgents(): string[] {
  return runtimeCommand.mock.calls.flatMap(([, command]) =>
    command.type === "StopAgent" ? [command.agentId] : [],
  );
}

describe("member accept while a worker review is interrupted by a disconnect", () => {
  it.each([
    { name: "a running review", marker: "dreamingRequestedAt" },
    { name: "a queued stop", marker: "dreamingQueuedAt" },
    { name: "no review", marker: null },
  ] as const)("with $name", async ({ marker }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db, { workerState: "idle" });
      const at = new Date(Date.now() - 1_000);
      await startWorker(db, fixture, {
        ...(marker === null ? {} : { [marker]: at }),
        ...(marker === "dreamingRequestedAt" ? { shutdownRequestedAt: at } : {}),
      });
      await handleRuntimeSocketClosed(
        fixture.runtimeId,
        sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
      );

      const accepted = memberAccept(db, fixture);
      if (marker === null) await accepted;
      else await expect(accepted).rejects.toThrow();
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(state?.phase).toBe(marker === null ? "closed" : "assess");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

type Teardown = "checkout" | "kept scratch";

/** Give the coordinator a scratch workspace, which a successful close keeps and only stops. */
async function useWorkspace(db: Db, fixture: Fixture, teardown: Teardown) {
  if (teardown === "checkout") return;
  await db
    .update(agents)
    .set({
      worktreePath: "/scratch",
      executionRepo: { kind: "scratch", projectId: fixture.projectId, readOnly: false },
    })
    .where(eq(agents.id, fixture.coordinator.id));
}

async function scratchStop(db: Db, fixture: Fixture) {
  const [stop] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, fixture.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.target, String(fixture.coordinator.id)),
      ),
    );
  if (!stop) throw new Error("Missing scratch stop");
  return stop;
}

/** The teardown was requested a full hold ago. */
async function expireTeardown(db: Db, fixture: Fixture, teardown: Teardown) {
  const createdAt = new Date(Date.now() - CLOSURE_REVIEW_DREAM_HOLD_MS);
  if (teardown === "checkout")
    await db
      .update(agentDataRemovals)
      .set({ createdAt })
      .where(eq(agentDataRemovals.id, (await coordinatorRemoval(db, fixture)).id));
  else
    await db
      .update(taskEffects)
      .set({ createdAt })
      .where(eq(taskEffects.id, (await scratchStop(db, fixture)).id));
}

async function teardownHeld(db: Db, fixture: Fixture, teardown: Teardown) {
  return teardown === "checkout"
    ? removalHeld(db, await coordinatorRemoval(db, fixture))
    : (await holdTeardownForClosureReviewDream(db, await scratchStop(db, fixture))) !== null;
}

describe("a closed task's coordinator review across a control-plane restart", () => {
  it.each(["checkout", "kept scratch"] as const)(
    "keeps the coordinator, delivers the review, then tears down its %s",
    async (teardown) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db, { workerState: "unknown" });
        await useWorkspace(db, fixture, teardown);
        await initiateCoordinatorDreaming(db, fixture.coordinator);
        await memberAccept(db, fixture);
        const workerId = await startWorker(db, fixture, { state: "idle" });

        await reconnectIdle(db, fixture, workerId);

        expect(stoppedAgents()).toEqual([String(workerId)]);
        expect(await teardownHeld(db, fixture, teardown)).toBe(true);
        await drainCoordinator(db, fixture);
        const [sent] = await dreamRows(db, fixture);
        if (!sent?.deliveryAttemptId) throw new Error("kept dream prompt was not dispatched");
        expect(dispatchedDeliveries()).toContain(sent.deliveryAttemptId);

        await coordinatorState(fixture, "working", sent.deliveryAttemptId);
        await coordinatorState(fixture, "idle");
        const [dreamed] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, fixture.coordinator.id));
        expect(dreamed?.lastDreamCompletedAt).toBeInstanceOf(Date);
        expect(await teardownHeld(db, fixture, teardown)).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["checkout", "kept scratch"] as const)(
    "does not send the review when the %s hold expires between the claim and the send",
    async (teardown) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        await useWorkspace(db, fixture, teardown);
        await initiateCoordinatorDreaming(db, fixture.coordinator);
        await memberAccept(db, fixture);
        let attempts = 0;
        runtimeCommand.mockImplementation(async (...args) => {
          if (args[1].type === "SendInput") {
            attempts += 1;
            await expireTeardown(db, fixture, teardown);
          }
          return acceptRuntimeCommand(...args);
        });

        await reconnectIdle(db, fixture);
        await drainCoordinator(db, fixture);

        expect(attempts).toBeGreaterThan(0);
        expect(stoppedAgents()).toEqual([]);
        expect(await teardownHeld(db, fixture, teardown)).toBe(false);
        expect(dispatchedDeliveries()).toEqual([]);
        expect(await dreamRows(db, fixture)).toMatchObject([{ deliveryAttemptId: null }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { teardown: "checkout", reason: "no review marker" },
    { teardown: "checkout", reason: "past the teardown deadline" },
    { teardown: "kept scratch", reason: "no review marker" },
    { teardown: "kept scratch", reason: "past the teardown deadline" },
    { teardown: "kept scratch", reason: "a stop already sent" },
  ] as const)("stops the coordinator with $reason ($teardown)", async ({ teardown, reason }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await useWorkspace(db, fixture, teardown);
      if (reason !== "no review marker") await initiateCoordinatorDreaming(db, fixture.coordinator);
      await memberAccept(db, fixture);
      if (reason === "past the teardown deadline") await expireTeardown(db, fixture, teardown);
      else if (reason === "a stop already sent")
        await db
          .update(taskEffects)
          .set({ state: "ambiguous", attemptState: "dispatched", dispatchedAt: new Date() })
          .where(eq(taskEffects.id, (await scratchStop(db, fixture)).id));

      await reconnectIdle(db, fixture);

      expect(stoppedAgents()).toEqual([String(fixture.coordinator.id)]);
      expect(dispatchedDeliveries()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("member accept before the coordinator review dream", () => {
  it("accepts and tears down a goal without owing a review dream", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);
      await db.insert(resultItems).values({
        id: crypto.randomUUID(),
        projectId: fixture.projectId,
        attemptId: fixture.attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "Goal repository changes",
        snapshotSourceTaskId: fixture.taskId,
        snapshotBranch: fixture.coordinator.branchName,
        snapshotHeadSha: "a".repeat(40),
        snapshotProvider: "github",
        displayMetadata: {},
      });
      await memberAccept(db, fixture);
      const teardown = await coordinatorRemoval(db, fixture);
      expect(await removalHeld(db, teardown)).toBe(false);
      expect(await dreamRows(db, fixture)).toHaveLength(0);
      const [goalie] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(goalie?.lastDreamCompletedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes over a live round, holds the coordinator teardown, and delivers the dream on the closed task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      const round = await openLiveRound(db, fixture);
      await memberAccept(db, fixture);

      const [closed] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(closed).toMatchObject({ phase: "closed", outcome: "success" });
      const [cancelled] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, round.roundId));
      expect(cancelled?.status).toBe("cancelled");

      const teardown = await coordinatorRemoval(db, fixture);
      expect(await removalHeld(db, teardown)).toBe(true);

      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
      // The closed-task dream prompt passes both delivery fences.
      await drainCoordinator(db, fixture);
      const [dream] = await dreamRows(db, fixture);
      if (!dream?.deliveryAttemptId) throw new Error("dream prompt was not dispatched");
      expect(sentDeliveries()).toContain(dream.deliveryAttemptId);

      await coordinatorState(fixture, "working", dream.deliveryAttemptId);
      await coordinatorState(fixture, "idle");
      const [dreamed] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(dreamed?.lastDreamCompletedAt).toBeInstanceOf(Date);
      expect(await removalHeld(db, teardown)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("tears down once the hold deadline passes or when the coordinator is dead", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await memberAccept(db, fixture);
      const teardown = await coordinatorRemoval(db, fixture);

      const expired = new Date(teardown.createdAt.getTime() + CLOSURE_REVIEW_DREAM_HOLD_MS);
      expect(await removalHeld(db, teardown, expired)).toBe(false);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);

      await db.update(agents).set({ pid: null }).where(eq(agents.id, fixture.coordinator.id));
      expect(await removalHeld(db, teardown)).toBe(false);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an unsent dream prompt claimed before the accept and the hold delivers it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      const [claimed] = await dreamRows(db, fixture);
      expect(claimed?.deliveryAttemptId).toBeNull();

      await memberAccept(db, fixture);
      const [closed] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      const [kept] = await dreamRows(db, fixture);
      expect(kept?.id).toBe(claimed?.id);
      expect(kept?.dispatchGuard).toMatchObject({
        kind: "dream",
        phaseChangedAt: closed?.phaseChangedAt.toISOString(),
      });

      expect(await removalHeld(db, await coordinatorRemoval(db, fixture))).toBe(true);
      await drainCoordinator(db, fixture);
      const [sent] = await dreamRows(db, fixture);
      if (!sent?.deliveryAttemptId) throw new Error("kept dream prompt was not dispatched");
      expect(sentDeliveries()).toContain(sent.deliveryAttemptId);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delivers the kept dream prompt through the teardown hold and leaves late closed-task input queued", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      await memberAccept(db, fixture);
      // A notice that lands after a success close waits for a reopen.
      await db.insert(pendingAgentInputs).values({
        id: "stale-after-close",
        taskId: fixture.taskId,
        targetAgentId: fixture.coordinator.id,
        payload: "late notice",
        kind: "review_notice",
      });

      // The teardown hold runs on the replica that owns the runtime socket.
      vi.mocked(authorityForRuntime).mockImplementation((runtimeId) =>
        sessionAuthority(runtimeId, TEST_CONNECTION_ID, 0),
      );
      const teardown = await coordinatorRemoval(db, fixture);
      expect(await removalHeld(db, teardown)).toBe(true);

      const rows = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id));
      expect(rows.find((row) => row.id === "stale-after-close")).toMatchObject({
        kind: "review_notice",
        deliveryAttemptId: null,
      });
      const sent = rows.find((row) => row.kind === "memory_review");
      if (!sent?.deliveryAttemptId) throw new Error("kept dream prompt was not dispatched");
      expect(sentDeliveries()).toContain(sent.deliveryAttemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a dispatch-claimed dream prompt's delivery attempt across closure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      const [claimed] = await dreamRows(db, fixture);
      if (!claimed || !fixture.coordinator.turnIncarnationId) throw new Error("dream row missing");
      const deliveryAttemptId = crypto.randomUUID();
      await claimPendingInputDispatchRow(db, {
        id: claimed.id,
        deliveryAttemptId,
        executionGeneration: fixture.coordinator.executionGeneration,
        spawnIncarnationId: fixture.coordinator.turnIncarnationId,
      });
      await memberAccept(db, fixture);
      expect(await dreamRows(db, fixture)).toEqual([
        expect.objectContaining({ id: claimed.id, deliveryAttemptId }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends a dream prompt read before a member accept that commits mid-dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      const [queued] = await dreamRows(db, fixture);
      if (!queued) throw new Error("dream row missing");

      // Commit the accept right before dispatch evaluates the dream guard, so
      // the dispatcher holds the pre-closure row while the task closes.
      const select = db.select.bind(db);
      let accepted = false;
      const spy = vi
        .spyOn(db, "select")
        .mockImplementation((fields?: Parameters<typeof select>[0]) => {
          const builder = fields === undefined ? select() : select(fields);
          if (accepted || fields?.agent !== agents || fields.state !== taskStates) return builder;
          accepted = true;
          spy.mockRestore();
          const from = builder.from.bind(builder);
          return Object.assign(builder, {
            from: (...args: Parameters<typeof from>) => {
              const query = from(...args);
              const then = query.then.bind(query);
              return Object.assign(query, {
                then: (...handlers: Parameters<typeof then>) =>
                  memberAccept(db, fixture).then(() => then(...handlers)),
              });
            },
          });
        });

      await drainCoordinator(db, fixture);
      expect(accepted).toBe(true);
      const [closed] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(closed?.phase).toBe("closed");
      const [sent] = await dreamRows(db, fixture);
      expect(sent?.id).toBe(queued.id);
      if (!sent?.deliveryAttemptId) throw new Error("dream prompt was not dispatched");
      // The rebound guard moves the head under the admission locks: the
      // attempt prepared from the pre-closure row is refused before dispatch
      // and the row is re-prepared, so exactly one attempt reaches the socket.
      expect(dispatchedDeliveries()).toEqual([sent.deliveryAttemptId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("removes the dream prompt when the task is cancelled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      expect(await dreamRows(db, fixture)).toHaveLength(1);
      await claimTaskCloseTransition(db, fixture.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `cancel:${fixture.taskId}`,
        ingress: "scheduler",
      });
      expect(await dreamRows(db, fixture)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still refuses a goalie accept while the child coordinator owes its dream", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      const goal = await scaffoldTask(db, {
        accountId: fixture.accountId,
        userId: fixture.userId,
        withWorker: false,
        taskNumber: 9,
        taskSlug: "goal",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: fixture.projectId });
      await updateTaskPolicy(db, fixture.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      await expect(
        acceptResultAttempt(db, {
          taskId: fixture.taskId,
          resultId: fixture.resultId,
          attemptId: fixture.attemptId,
          actor: { kind: "agent", id: goal.coordinator.id },
          decision: "accept",
          commandId: `goalie-accept:${fixture.taskId}`,
          goalAcceptance: {
            goalTaskId: goal.taskId,
            goalieProcess: { executionGeneration: 0, spawnIncarnationId: null },
            acceptedHeadSha: "b".repeat(40),
            mergeSha: "c".repeat(40),
            branchFence: {
              taskId: fixture.taskId,
              coordinatorAgentId: fixture.coordinator.id,
              executionGeneration: 0,
              branch: fixture.coordinator.branchName,
              headSha: "b".repeat(40),
              revision: 0,
              freezeToken: crypto.randomUUID(),
            },
          },
        }),
      ).rejects.toThrow(resultAssessmentSafetyMessage("coordinator_dream_pending"));
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(state?.phase).toBe("assess");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("agent data removal events and holds", () => {
  it.each([
    { event: "task succeeds", trigger: "success", coordinator: "checkout", worker: "checkout" },
    { event: "task is abandoned", trigger: "abandon", coordinator: "checkout", worker: "checkout" },
    {
      event: "task fails before work began",
      trigger: "never_started",
      coordinator: "checkout",
      worker: "checkout",
    },
    {
      event: "failed task is archived",
      trigger: "archive",
      coordinator: "checkout",
      worker: "checkout",
    },
    { event: "conversation expires", trigger: "expire", coordinator: "agent", worker: "agent" },
    { event: "task fails after work began", trigger: "fail", coordinator: null, worker: null },
    {
      event: "successful task keeps coordinator scratch",
      trigger: "keep_scratch",
      coordinator: null,
      worker: "checkout",
    },
  ] as const)("event: $event", async ({ trigger, coordinator, worker: expectedWorker }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        withWorker: true,
        taskStatus: trigger === "archive" ? "failed" : "running",
        coordinatorState: "idle",
        workerState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      const { worker } = fixture;
      if (!worker) throw new Error("Missing worker");
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId, worktreePath: "" })
        .where(eq(agents.taskId, fixture.taskId));
      if (trigger === "fail" || trigger === "keep_scratch") {
        await db
          .update(agents)
          .set({
            turnIncarnationId: incarnation,
            pid: 123,
            worktreePath: "/checkout",
            ...(trigger === "keep_scratch"
              ? {
                  executionRepo: {
                    kind: "scratch",
                    projectId: fixture.projectId,
                    readOnly: false,
                  } as const,
                }
              : {}),
          })
          .where(eq(agents.id, fixture.coordinator.id));
      }

      if (trigger === "archive") {
        expect(
          await archiveFailedTaskClosure(db, {
            taskId: fixture.taskId,
            projectId: fixture.projectId,
            commandId: "archive",
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
          }),
        ).toEqual({ outcome: "archived" });
      } else if (trigger === "expire") {
        const park = await prepareRetentionPark(db, fixture);
        expect(await applyDormancyPark(db, park)).toMatchObject({ parked: true });
        await armForTest(db, conversationRetentionColumns, fixture.taskId);
        const claim = await claimRetention(db, conversationRetentionColumns, fixture.taskId);
        expect(await runConversationRetention(db, claim, RETENTION_NOW)).toBeNull();
      } else {
        const common = {
          commandId: "close",
          ingress: "browser",
          eagerDevNotification: false,
        } as const;
        const transition =
          trigger === "never_started" || trigger === "fail"
            ? ({
                status: "failed",
                cause: "runtime",
                reclaimWorktreesOnFailure: trigger === "never_started",
              } as const)
            : trigger === "abandon"
              ? ({ status: "cancelled", cause: "user" } as const)
              : ({ status: "completed", cause: "user" } as const);
        expect(
          await claimTaskCloseTransition(db, fixture.taskId, { ...common, ...transition }),
        ).not.toBeNull();
      }

      const rows = await db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.runtimeId, runtimeId))
        .orderBy(agentDataRemovals.agentId);
      expect(rows.map(({ agentId, scope }) => [agentId, scope])).toEqual(
        [
          [fixture.coordinator.id, coordinator],
          [worker.id, expectedWorker],
        ].flatMap(([id, scope]) => (scope === null ? [] : [[id, scope]])),
      );
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, fixture.taskId));
      const stops = effects.filter((effect) => effect.effectKind === "runtime_stop");
      if (trigger === "fail" || trigger === "keep_scratch") {
        expect(stops).toMatchObject([
          { target: String(fixture.coordinator.id), spawnIncarnationId: incarnation },
        ]);
      } else {
        expect(stops).toEqual([]);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { event: "repository change invalidates an agent", trigger: "invalidate" },
    { event: "a fork fails permanently", trigger: "failed_fork" },
  ] as const)("event: $event", async ({ trigger }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        withWorker: true,
        taskStatus: "running",
        workerState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      if (!fixture.worker) throw new Error("Missing worker");
      const agentId = fixture.worker.id;
      await db.update(agents).set({ runtimeId }).where(eq(agents.taskId, fixture.taskId));
      if (trigger === "invalidate") {
        await db
          .update(agents)
          .set({
            executionProjectId: fixture.projectId,
            executionRepo: {
              kind: "git",
              projectId: fixture.projectId,
              repoUrl: "https://github.com/o/r",
              defaultBranch: "main",
              gitProvider: "github",
              readOnly: false,
            },
          })
          .where(eq(agents.id, agentId));
        await invalidateAgentExecutionTargets(db, { executionProjectId: fixture.projectId });
      } else {
        await markForkSetupFailed(db, fixture.taskId, agentId);
      }
      expect(await db.select().from(agentDataRemovals)).toMatchObject([
        { agentId, runtimeId, scope: "agent" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.todo("event: task is deleted");
  it.todo("event: project is deleted");
  it.todo("event: account is deleted");

  it("hold: closing review dream only holds checkout removal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      await memberAccept(db, fixture);
      const agentId = fixture.coordinator.id;
      const runtimeId = fixture.runtimeId;
      const row = await removalPending(db, runtimeId, agentId);
      if (!row) throw new Error("Missing checkout removal");
      expect(await removalHeld(db, row, row.createdAt)).toBe(true);
      expect(await removalHeld(db, { ...row, scope: "agent" }, row.createdAt)).toBe(false);
      const expired = new Date(row.createdAt.getTime() + CLOSURE_REVIEW_DREAM_HOLD_MS);
      expect(await removalHeld(db, row, expired)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["recent waiting or running source fork", "sent push using the exact checkout"])(
    "hold: %s",
    async (hold) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: true });
        const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
        const agentId = fixture.coordinator.id;
        const worker = fixture.worker;
        if (!worker) throw new Error("Missing fork target");
        const incarnation = crypto.randomUUID();
        const path = "/exact-checkout";
        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: incarnation, worktreePath: path })
          .where(eq(agents.id, agentId));
        await db.transaction((tx) =>
          requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "agent" }]),
        );
        const row = await removalPending(db, runtimeId, agentId);
        if (!row) throw new Error("Missing removal");
        const createdAt = row.createdAt;
        const at = (delta: number) => new Date(createdAt.getTime() + delta);
        if (hold === "recent waiting or running source fork") {
          const attemptId = crypto.randomUUID();
          await db.insert(forkSpawnAttempts).values({
            attemptId,
            rootAttemptId: attemptId,
            demandOrderId: attemptId,
            taskId: fixture.taskId,
            agentId: worker.id,
            runtimeId,
            generation: 0,
            incarnation: crypto.randomUUID(),
            runtimeCommandId: crypto.randomUUID(),
            sourceAgentId: agentId,
            sourceSessionId: "source",
            state: "waiting_slot",
            createdAt,
            repoExpiries: [],
          });
          const quarterHour = 15 * 60_000;
          for (const state of ["waiting_slot", "dispatching", "reissue_pending"] as const) {
            await db
              .update(forkSpawnAttempts)
              .set({ state })
              .where(eq(forkSpawnAttempts.attemptId, attemptId));
            expect(await removalHeld(db, row, at(quarterHour - 1))).toBe(true);
            expect(await removalHeld(db, row, at(quarterHour))).toBe(false);
          }
          await db
            .update(forkSpawnAttempts)
            .set({ state: "captured" })
            .where(eq(forkSpawnAttempts.attemptId, attemptId));
          expect(await removalHeld(db, row, at(1))).toBe(false);
          return;
        }
        const pushId = ulid();
        await db.insert(gitPushRequests).values({
          id: pushId,
          taskId: fixture.taskId,
          projectId: fixture.projectId,
          runtimeId,
          coordinatorAgentId: agentId,
          repoUrl: "https://github.com/example/repo",
          gitProvider: "github",
          defaultBranch: "main",
          branch: "work",
          origin: "manual",
          timeoutSeconds: 30,
          deadlineAt: at(30_000),
          createdAt,
        });
        await db.execute(
          sql`UPDATE git_push_requests SET credential_fence = ${JSON.stringify({
            checkout: {
              worktreePath: path,
              expectedExecutionGeneration: 0,
              expectedSpawnIncarnationId: incarnation,
            },
          })}::jsonb WHERE id = ${pushId}`,
        );
        expect(await removalHeld(db, row, at(1))).toBe(false);
        await db
          .update(gitPushRequests)
          .set({ sendAttempts: 1 })
          .where(eq(gitPushRequests.id, pushId));
        expect(await removalHeld(db, row, at(1))).toBe(false);
        await db
          .update(gitPushRequests)
          .set({ dispatchInstanceId: crypto.randomUUID() })
          .where(eq(gitPushRequests.id, pushId));
        expect(await removalHeld(db, row, at(29_999))).toBe(true);
        expect(await removalHeld(db, row, at(30_000))).toBe(false);
        await db
          .update(agents)
          .set({ worktreePath: "/another-checkout" })
          .where(eq(agents.id, agentId));
        expect(await removalHeld(db, row, at(100))).toBe(false);
        await db.update(agents).set({ worktreePath: path }).where(eq(agents.id, agentId));
        await db
          .update(accounts)
          .set({ deletionStartedAt: at(100) })
          .where(eq(accounts.id, fixture.accountId));
        expect(await removalHeld(db, row, at(100))).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
