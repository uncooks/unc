import { fixtureCodePin } from "../helpers/fixtures";
import { mockFixtureGitProbe, seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  TEST_STREAM_EPOCH,
  TEST_CONNECTION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";
/**
 * Regression tests for the quota-exceeded resume-recovery fixes.
 *
 * Traced from a real event log where, after a runtime restart + manual
 * "Continue", a session resume replayed the old quota line and produced a storm
 * of spurious quota_exceeded errors, a double-spawn, and a
 * `SpawnFailed: agent already exists` that orphaned the still-running process.
 *
 * Covers (control-plane only):
 * - respawnAgent live-process guard: never spawn a second process while the
 *   previous one is alive (pid set + runtime connected).
 * - SpawnFailed "already exists": keep the live agent row intact (no orphaning);
 *   other SpawnFailed errors still clobber to errored/pid:null.
 * - Resume warm-up suppression: a quota_exceeded inside the grace window after a
 *   spawn is dropped as a stale replay; outside the window it errors as usual.
 * - AgentSpawned stamps lastSpawnAt.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq, and, sql } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  agents,
  events,
  pendingAgentInputs,
  resultAttempts,
  taskEffects,
  taskResults,
  tasks,
  todos,
  validations,
  runtimes,
} from "@/server/db/schema";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { type RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { taskCreationPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { runRuntimeRetryPass } from "@/server/scheduler/tick";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import { verifyAgentLifecycleProjection } from "@/server/lifecycle/projector";

function legacyIdentifiedRuntimeSignal(signal: object): RuntimeSignal {
  const identified = identifiedRuntimeSignal(signal);
  if ("streamEpoch" in identified) delete identified.streamEpoch;
  if ("stateSequence" in identified) delete identified.stateSequence;
  return identified;
}

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
    sendInputCommand: vi.fn<typeof actual.sendInputCommand>(actual.sendInputCommand),
    interruptAgentCommand: vi.fn(),
    queryClaudeUsageCommand: vi.fn((cwd: string) => ({ type: "QueryClaudeUsage", cwd })),
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn(
      (runtimeId: string) => testSignalContext({ runtimeId }).sessionAuthority,
    ),
  };
});

// The AgentStateChanged handler fires a fire-and-forget Claude usage probe
// (maybeProbeClaudeUsage) that issues a couple of DB reads after the handler
// returns. Let those settle before tearing down pglite so an in-flight query
// doesn't deadlock pglite.close().

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    signalId: crypto.randomUUID(),
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called here");
    },
  });
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

describe("tryAutoRespawn live-process guard", () => {
  it("does NOT auto-spawn a second process when the agent already has a live pid on a connected runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Simulate the flap scenario: row shows errored but the process is alive
      // (pid set, runtime connected) — e.g. a stale quota replay during resume.
      await db
        .update(agents)
        .set({ state: "errored", pid: 77 })
        .where(eq(agents.id, workerAgentId));

      const { tryAutoRespawn } = await import("@/server/engine/lifecycle");
      const commands = await import("@/server/runtime/commands");

      const result = await tryAutoRespawn(db, workerAgentId);

      // Guard refuses the auto-respawn; the row is left untouched.
      expect(result).toEqual({ ok: false, refused: "live_process" });
      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("errored");
      expect(row?.pid).toBe(77);

      // No SpawnAgent command was issued.
      const sent = vi
        .mocked(commands.sendRuntimeCommand)
        .mock.calls.map((c) => (c[1] as { type?: string } | undefined)?.type);
      expect(sent).not.toContain("SpawnAgent");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("SpawnFailed handler", () => {
  it.each(["rebound", "unbound"] as const)(
    "retains and repairs an exact frozen goal-validation reservation with a %s queue",
    async (_queueBinding) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: TEST_CONNECTION_ID,
            activeConnectionSeq: 0,
          })
          .where(eq(runtimes.id, runtimeId));
        await connectTestRuntime(db, runtimeId);
        const {
          accountId: taskAccountId,
          coordinatorAgentId,
          workerAgentId,
          taskId,
          projectId,
          userId,
          workflowId,
        } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        await db
          .update(runtimes)
          .set({ accountId: taskAccountId })
          .where(eq(runtimes.id, runtimeId));
        await seedVerifiedGitAgents(db, { projectId, taskId }, [workerAgentId]);
        await mockFixtureGitProbe();
        await updateTaskPolicy(db, taskId, { kind: "goal" });
        const {} = await createTestRuntime(db, {
          accountId: taskAccountId,
        });

        const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
        if (!worker) throw new Error("worker fixture missing");
        const resultId = crypto.randomUUID();
        const attemptId = crypto.randomUUID();
        const todoId = crypto.randomUUID();
        const validationId = crypto.randomUUID();
        const childTaskId = crypto.randomUUID();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            ...(await fixtureCodePin(db, projectId)),
            id: childTaskId,
            projectId,
            number: 2,
            workflowId,
            slug: "reserved-validation-child",
            title: "Reserved validation child",
            content: "Validate the child",
            createdBy: userId,
            goalTaskId: taskId,
            parentTaskId: taskId,
            relatedTaskId: taskId,
            ...taskCreationPolicy({ product: "code" }),
          }),
          commandId: "reserved-validation-child",
          ingress: "runtime_signal",
          receipt: { scope: "project", scopeId: projectId },
        });
        const [task] = await db
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, taskId));
        if (!task) throw new Error("task fixture missing");
        await db.insert(taskResults).values({
          id: resultId,
          projectId: task.projectId,
          taskId: childTaskId,
          cycle: 1,
          number: 1,
        });
        await db.insert(resultAttempts).values({
          id: attemptId,
          projectId: task.projectId,
          taskId: childTaskId,
          resultId,
          cycle: 1,
          attemptNumber: 1,
          commandId: "reserved-spawn-failure-result",
          summary: "validate",
          requestHash: "a".repeat(64),
          validationRequired: false,
        });
        await db
          .update(taskResults)
          .set({ currentAttemptId: attemptId })
          .where(eq(taskResults.id, resultId));
        await db.insert(todos).values({
          id: todoId,
          taskId: childTaskId,
          seq: 1,
          content: "validate",
          createdByAgentId: coordinatorAgentId,
          kind: "question",
          targetType: "agent",
          targetAgentId: workerAgentId,
        });
        await db.insert(validations).values({
          id: validationId,
          taskId: childTaskId,
          projectId: sql`(SELECT project_id FROM tasks WHERE id = ${taskId})`,
          number: 20001,
          kind: "result",
          status: "running",
          validatorAgentId: workerAgentId,
          validatorExecutionGeneration: worker.executionGeneration,
          assignmentTodoId: todoId,
          attempt: 1,
          automatic: true,
          commitSha: "b".repeat(40),
          reservedRuntimeId: runtimeId,
          requesterKind: "goalie",
          requesterTaskId: taskId,
        });
        await db.insert(pendingAgentInputs).values({
          id: `validation_input_${validationId}`,
          taskId: childTaskId,
          targetAgentId: workerAgentId,
          payload: "validate",
          kind: "question",
          refId: todoId,
          notificationId: `validation-input:${validationId}`,
        });

        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          legacyIdentifiedRuntimeSignal({
            type: "SpawnFailed",
            agentId: String(workerAgentId),
            error: "worktree checkout failed",
          }),
          fakeCtx(runtimeId),
        );
        const [validation] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, validationId));
        const [todo] = await db.select().from(todos).where(eq(todos.id, todoId));
        const waiting = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `validation-input:${validationId}`));
        const repairRequests = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
              eq(
                taskEffects.target,
                `${String(workerAgentId)}:${String(worker.executionGeneration)}`,
              ),
            ),
          );
        expect(validation).toMatchObject({ status: "running", reservedRuntimeId: runtimeId });
        expect(todo?.completed).toBe(false);
        expect(waiting).toHaveLength(1);
        expect(repairRequests).toContainEqual(
          expect.objectContaining({ state: "succeeded", attemptState: "acked" }),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("ignores delayed AgentSpawned and SpawnFailed signals from an old execution generation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 8,
          state: "working",
          pid: 808,
          worktreePath: "/replacement",
        })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "AgentSpawned",
          agentId: String(workerAgentId),
          executionGeneration: 7,
          pid: 707,
          worktreePath: "/old",
        }),
        fakeCtx(runtimeId),
      );
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(workerAgentId),
          executionGeneration: 7,
          error: "delayed old failure",
        }),
        fakeCtx(runtimeId),
      );

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        state: "working",
        pid: 808,
        worktreePath: "/replacement",
        executionGeneration: 8,
      });
      const terminalEvents = (
        await db.select().from(events).where(eq(events.taskId, taskId))
      ).filter(
        (event) =>
          event.eventType === "AgentLifecycleSpawned" ||
          event.eventType === "AgentLifecycleSpawnFailed",
      );
      expect(terminalEvents).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("'already exists' leaves a live agent row intact (no orphaning)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await db
        .update(agents)
        .set({ state: "working", pid: 77 })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = legacyIdentifiedRuntimeSignal({
        type: "SpawnFailed",
        agentId: String(workerAgentId),
        error: `agent already exists: ${String(workerAgentId)}`,
      });
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("working");
      expect(row?.pid).toBe(77);

      // The immutable lifecycle audit records the duplicate, while the owner row stays live.
      const spawnFailedEvents = (
        await db.select().from(events).where(eq(events.taskId, taskId))
      ).filter((e) => e.eventType === "AgentLifecycleSpawnFailed");
      expect(spawnFailedEvents).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("other failures still clobber the row to errored/pid:null", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await db
        .update(agents)
        .set({ state: "working", pid: 77 })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = legacyIdentifiedRuntimeSignal({
        type: "SpawnFailed",
        agentId: String(workerAgentId),
        error: "worktree checkout failed",
      });
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("errored");
      expect(row?.pid).toBeNull();

      // Real failures still surface the SpawnFailed event.
      const spawnFailedEvents = (
        await db.select().from(events).where(eq(events.taskId, taskId))
      ).filter((e) => e.eventType === "AgentLifecycleSpawnFailed");
      expect(spawnFailedEvents).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a genuine spawn failure notifies the coordinator (so it isn't stranded on the assignment)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      // Coordinator is idle + connected (fixture default) → the notification is
      // delivered straight to its PTY via SendInput.

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const commands = await import("@/server/runtime/commands");
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(workerAgentId),
          error: "worktree checkout failed",
        }),
        fakeCtx(runtimeId),
      );
      // The receipt requests the coordinator's drain after commit without waiting for it.
      await flushBackgroundWork();

      // Coordinator was notified via SendInput.
      const inputCalls = vi.mocked(commands.sendInputCommand).mock.calls;
      expect(inputCalls.some((c) => c[0] === String(coordinatorAgentId))).toBe(true);
      const coordCall = inputCalls.find((c) => c[0] === String(coordinatorAgentId));
      expect(coordCall?.[1]).toContain("failed to start");

      // A worker_spawn_failed SystemInput was recorded for the coordinator.
      const systemInputs = (await db.select().from(events).where(eq(events.taskId, taskId)))
        .filter((e) => e.eventType === "SystemInput")
        .map((e) => e.payload as { kind?: string });
      expect(systemInputs.some((p) => p.kind === "worker_spawn_failed")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("the benign 'already exists' duplicate does NOT notify the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId, workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ state: "working", pid: 77 })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const commands = await import("@/server/runtime/commands");
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(workerAgentId),
          error: `agent already exists: ${String(workerAgentId)}`,
        }),
        fakeCtx(runtimeId),
      );

      const inputCalls = vi.mocked(commands.sendInputCommand).mock.calls;
      expect(inputCalls.some((c) => c[0] === String(coordinatorAgentId))).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resume warm-up quota suppression", () => {
  function quotaSignal(agentId: number): RuntimeSignal {
    return legacyIdentifiedRuntimeSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: {
        newState: "errored",
        errorType: "quota_exceeded",
        quotaResetTime: "2026-05-30T12:10:00Z",
      },
    });
  }

  it("drops a quota_exceeded that arrives within the grace window after a spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Just spawned: resume warm-up in progress.
      await db
        .update(agents)
        .set({ state: "working", pid: 77, lastSpawnAt: new Date() })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(quotaSignal(workerAgentId), fakeCtx(runtimeId));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      // Suppressed: state untouched, no reset stamp.
      expect(row?.state).toBe("working");
      expect(row?.retryNotBefore).toBeNull();

      // No AgentStateChanged event recorded for the dropped replay.
      const stateEvents = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.agentId, workerAgentId),
            eq(events.eventType, "AgentLifecycleStateChanged"),
            eq(events.source, "runtime"),
          ),
        );
      expect(stateEvents.length).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a genuine quota_exceeded that arrives outside the grace window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      // Error the coordinator (not a worker) so maybeNotifyCoordinatorForWorkerSignal
      // short-circuits — keeps the assertion focused on the suppression-window
      // logic and avoids fire-and-forget downstream ops racing pglite teardown.
      const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Spawned well in the past — past the warm-up window.
      await db
        .update(agents)
        .set({ state: "working", pid: 77, lastSpawnAt: new Date(Date.now() - 5 * 60 * 1000) })
        .where(eq(agents.id, coordinatorAgentId));
      // Keep the fire-and-forget Claude usage probe gated (recent probe → in
      // cooldown) so it doesn't leave an in-flight pglite query open at teardown.
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtimeId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(quotaSignal(coordinatorAgentId), fakeCtx(runtimeId));
      await flushBackgroundWork();

      const row = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(row?.state).toBe("errored");
      expect(row?.retryNotBefore).toEqual(new Date("2026-05-30T12:10:00Z"));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The window swallows a repaint, and only a repaint.
   *
   * The test above it is the replay case: a screen-classified quota error, no
   * `providerCode`, dropped. This is the same window and the same kind, with the
   * runtime saying where it learned the cap — `quota_live`, meaning the CLI's own
   * rate-limit modal or the session log, neither of which can be a repainted
   * transcript. The screen classifier never sets it.
   *
   * Without that distinction this window ate genuine caps, and it ate them in
   * the case that matters most: an account already at its weekly limit caps
   * every agent it spawns within seconds. A modal-rendered cap dropped here is
   * never re-reported, because answering that modal parks the CLI and a parked
   * CLI emits nothing, so the agent sits idle with an open assignment until a
   * person notices. Nothing here reads row state, deliberately — `respawnAgent`
   * and scheduled retry dispatch both clear the retry columns before the
   * resumed process paints anything.
   */
  it("records a live-evidence quota_exceeded inside the grace window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      // The coordinator, so maybeNotifyCoordinatorForWorkerSignal short-circuits.
      const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Just spawned — the same instant the replay case uses.
      await db
        .update(agents)
        .set({ state: "working", pid: 77, lastSpawnAt: new Date() })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtimeId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(coordinatorAgentId),
          state: {
            newState: "errored",
            errorType: "quota_exceeded",
            quotaResetTime: "2026-05-30T12:10:00Z",
            providerCode: "quota_live",
          },
        }),
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();

      const row = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(row?.state).toBe("errored");
      expect(row?.retryNotBefore).toEqual(new Date("2026-05-30T12:10:00Z"));
      expect(row?.retryReason).toBe("quota_exceeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Codex reports `usageLimitExceeded`, not `quota_live`, and has no screen
   * to re-read. A quota refusal within the startup grace window must park
   * the row rather than trigger another respawn.
   */
  it("records a codex quota_exceeded inside the grace window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      // The coordinator, so maybeNotifyCoordinatorForWorkerSignal short-circuits.
      const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await db
        .update(agents)
        .set({ state: "working", pid: 77, lastSpawnAt: new Date(Date.now() - 2_000) })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtimeId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(coordinatorAgentId),
          state: {
            newState: "errored",
            errorType: "quota_exceeded",
            quotaResetTime: "2026-05-30T14:54:00Z",
            providerCode: "usageLimitExceeded",
            errorMessage:
              "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:54 PM.",
          },
        }),
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();

      const row = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(row?.state).toBe("errored");
      expect(row?.retryNotBefore).toEqual(new Date("2026-05-30T14:54:00Z"));
      expect(row?.retryReason).toBe("quota_exceeded");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The grace window is `quota_exceeded`-shaped and must stay that way.
   *
   * Claude's TUI repaints its transcript on a session resume, so the old "hit
   * your limit" banner is re-read and re-classified — that is the replay this
   * window exists to swallow. Codex and opencode are event-driven: a
   * `serverOverloaded` twenty seconds after a spawn is a live provider refusal
   * with nothing behind it to replay. Widening the window to cover every kind
   * "for symmetry" would drop exactly the errors the retry policy was written
   * to recover from, and it would drop them silently — no row change, no event,
   * nothing for a human to find. So this asserts the opposite of the case above
   * it: same window, same spawn, different kind, and the error lands.
   *
   * The control plane cannot see which adapter produced the frame, so one case
   * covers every adapter; adapter-shape coverage is the Rust unit tests' job.
   */
  it("records an overloaded that arrives inside the same grace window and arms a retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Twenty seconds after the spawn — well inside RESUME_WARMUP_QUOTA_GRACE_MS.
      const lastSpawnAt = new Date(Date.now() - 20_000);
      await db
        .update(agents)
        .set({ state: "working", pid: 77, lastSpawnAt })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtimeId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const before = Date.now();
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(coordinatorAgentId),
          state: {
            newState: "errored",
            errorType: "overloaded",
            providerCode: "serverOverloaded",
            errorMessage: "Selected model is at capacity.",
          },
        }),
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();

      const row = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(row?.state).toBe("errored");
      expect(row?.lastErrorKind).toBe("overloaded");
      // Recorded AND acted on: the first-attempt backoff is thirty seconds.
      expect(row?.retryReason).toBe("overloaded");
      expect(row?.restartAttempts).toBe(1);
      const marker = row?.retryNotBefore?.getTime();
      if (marker === undefined) throw new Error("expected an armed retry marker");
      expect(marker).toBeGreaterThanOrEqual(before + 30_000);
      expect(marker).toBeLessThanOrEqual(Date.now() + 30_000);

      // The suppressed case above records no event at all. This one must.
      const stateEvents = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.agentId, coordinatorAgentId),
            eq(events.eventType, "AgentLifecycleStateChanged"),
            eq(events.source, "runtime"),
          ),
        );
      expect(stateEvents.length).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The runtime publishes the session log's live code for a cap whose
   * screen-read report went out first, because only the control plane knows
   * whether it kept that report. When it did, the live report records its code
   * on the same occurrence and adds no second transcript row. A different
   * reset is a different cap and shows.
   */
  describe("live confirmation of a screen-read cap", () => {
    async function setup() {
      const { db, pglite } = await createTestDatabase();
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, { accountId });
      const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ state: "working", pid: 77, lastSpawnAt: new Date(Date.now() - 5 * 60 * 1000) })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtimeId));
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const send = async (signal: RuntimeSignal) => {
        await handleRuntimeSignal(signal, fakeCtx(runtimeId));
        await flushBackgroundWork();
      };
      const live = (quotaResetTime: string | undefined) =>
        legacyIdentifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(coordinatorAgentId),
          state: {
            newState: "errored",
            errorType: "quota_exceeded",
            ...(quotaResetTime ? { quotaResetTime } : {}),
            providerCode: "quota_live",
            errorMessage: "You've hit your limit",
          },
        });
      const transcriptRows = async () =>
        db
          .select()
          .from(events)
          .where(
            and(eq(events.agentId, coordinatorAgentId), eq(events.eventType, "AgentStateChanged")),
          );
      const agentRow = async () =>
        (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1))[0];
      return { db, pglite, coordinatorAgentId, send, live, transcriptRows, agentRow };
    }

    /**
     * The runtime publishes the session log's live code for a cap whose
     * screen-read report went out first, because only the control plane knows
     * whether it kept that report. When this process's transcript shows it,
     * the live report records its code on the same occurrence and adds no
     * second transcript row.
     */
    it.each([
      ["the same reset", "2026-05-30T12:10:00Z"],
      ["no reset", undefined],
    ])("with %s adds no second transcript row", async (_label, confirmedReset) => {
      const t = await setup();
      try {
        await t.send(quotaSignal(t.coordinatorAgentId));
        const kept = await t.agentRow();
        expect(await t.transcriptRows()).toHaveLength(1);

        await t.send(t.live(confirmedReset));
        const confirmed = await t.agentRow();
        expect(await t.transcriptRows()).toHaveLength(1);
        expect(confirmed?.lastErrorProviderCode).toBe("quota_live");
        expect(confirmed?.lastErrorAt).toEqual(kept?.lastErrorAt);
        expect(confirmed?.retryNotBefore).toEqual(new Date("2026-05-30T12:10:00Z"));
        expect(confirmed?.restartAttempts).toBe(kept?.restartAttempts);
      } finally {
        await destroyTestDatabase(t.pglite);
      }
    });

    /**
     * The rate-limit modal reports the cap live but without a reset; the
     * session log names the reset later. One cap, one row, and the reset arms
     * the retry.
     */
    it("of a modal cap that later learns its reset adds no second transcript row", async () => {
      const t = await setup();
      try {
        await t.send(t.live(undefined));
        expect(await t.transcriptRows()).toHaveLength(1);
        expect((await t.agentRow())?.retryNotBefore).toBeNull();
        await t.send(t.live("2026-05-30T12:10:00Z"));
        expect(await t.transcriptRows()).toHaveLength(1);
        expect((await t.agentRow())?.retryNotBefore).toEqual(new Date("2026-05-30T12:10:00Z"));
        // Once learned, the modal cap's reset tells a later cap apart.
        await t.send(t.live("2026-05-30T17:10:00Z"));
        expect(await t.transcriptRows()).toHaveLength(2);
        expect((await t.agentRow())?.retryNotBefore).toEqual(new Date("2026-05-30T17:10:00Z"));
      } finally {
        await destroyTestDatabase(t.pglite);
      }
    });

    it("with a different reset is a different cap and shows", async () => {
      const t = await setup();
      try {
        await t.send(quotaSignal(t.coordinatorAgentId));
        await t.send(t.live("2026-05-30T17:10:00Z"));
        expect(await t.transcriptRows()).toHaveLength(2);
        expect((await t.agentRow())?.retryNotBefore).toEqual(new Date("2026-05-30T17:10:00Z"));
      } finally {
        await destroyTestDatabase(t.pglite);
      }
    });

    /**
     * A reconnect snapshot can project the screen-read cap onto the row while
     * the runtime still holds it, so no transcript row exists for it. The live
     * report is then the cap's first and only row.
     */
    it("of a cap only a snapshot projected is the cap's transcript row", async () => {
      const t = await setup();
      try {
        await t.db
          .update(agents)
          .set({
            state: "errored",
            lastErrorKind: "quota_exceeded",
            lastErrorProviderCode: null,
            lastErrorAt: new Date(),
            retryNotBefore: new Date("2026-05-30T12:10:00Z"),
            retryReason: "quota_exceeded",
          })
          .where(eq(agents.id, t.coordinatorAgentId));
        await t.send(t.live("2026-05-30T12:10:00Z"));
        expect(await t.transcriptRows()).toHaveLength(1);
        expect((await t.agentRow())?.lastErrorProviderCode).toBe("quota_live");
      } finally {
        await destroyTestDatabase(t.pglite);
      }
    });
  });

  it("AgentSpawned stamps lastSpawnAt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      await db.update(agents).set({ lastSpawnAt: null }).where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = legacyIdentifiedRuntimeSignal({
        type: "AgentSpawned",
        agentId: String(workerAgentId),
        pid: 77,
        worktreePath: "/w",
      });
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.lastSpawnAt).not.toBeNull();
      expect(row?.pid).toBe(77);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("quota retry ownership of Idle", () => {
  for (const state of ["errored", "unknown"] as const) {
    it(`keeps an overdue quota marker on an ${state} row when the provider reports Idle`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const { coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        const resetAt = new Date(Date.now() - 60000);
        await db
          .update(agents)
          .set({
            state,
            pid: 77,
            retryNotBefore: resetAt,
            retryReason: "quota_exceeded",
            lastErrorKind: "quota_exceeded",
            restartAttempts: 2,
          })
          .where(eq(agents.id, coordinatorAgentId));
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          legacyIdentifiedRuntimeSignal({
            type: "AgentStateChanged",
            agentId: String(coordinatorAgentId),
            state: { newState: "idle" },
          }),
          fakeCtx(runtimeId),
        );
        await flushBackgroundWork();
        const [owner] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
        expect(owner).toMatchObject({
          state,
          retryNotBefore: resetAt,
          retryReason: "quota_exceeded",
          lastErrorKind: "quota_exceeded",
          restartAttempts: 2,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }
});

it("keeps a quota-errored coordinator through repeated live Idle snapshots until the scheduler replaces it", async () => {
  const { db, pglite } = await createTestDatabase();
  const startedAt = new Date();
  try {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { sendRuntimeCommand } = await import("@/server/runtime/commands");
    const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
    const fixture = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    const { accountId, taskId, coordinatorAgentId } = fixture;
    await seedVerifiedGitAgents(db, fixture, [coordinatorAgentId]);
    await mockFixtureGitProbe();
    await db
      .update(runtimes)
      .set({
        accountId,
        activeConnectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: 0,
        capabilities: [],
        lastUsageProbeAt: startedAt,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    const agentId = String(coordinatorAgentId);
    const readOwner = async () => {
      const [row] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      if (!row) throw new Error("missing coordinator");
      return row;
    };
    const signal = (payload: object) =>
      handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({ agentId, ...payload }),
        fakeCtx(runtimeId),
      );

    await signal({ type: "AgentSpawned", pid: 77, worktreePath: "/c" });
    await signal({ type: "AgentStateChanged", state: { newState: "working" } });
    const resetAt = new Date(startedAt.getTime() + 60_000);
    await signal({
      type: "AgentStateChanged",
      state: {
        newState: "errored",
        errorType: "quota_exceeded",
        providerCode: "quota_live",
        quotaResetTime: resetAt.toISOString(),
      },
    });
    await flushBackgroundWork();
    const marked = await readOwner();
    expect(marked).toMatchObject({
      state: "errored",
      pid: 77,
      retryNotBefore: resetAt,
      retryReason: "quota_exceeded",
    });
    expect(marked.lastErrorAt).not.toBeNull();

    const snapshot = [{ agentId, state: "idle" as const, pid: 77, worktreePath: "/c" }];
    let previousHead = marked.lastLifecycleEventId;
    // The third observation shares the second's timestamp. With unchanged
    // owner timing it would qualify for the observation-only batch, except
    // that the physical Idle and the logical retry state differ.
    for (const [index, elapsed] of [5_000, 10_000, 10_000].entries()) {
      const observedAt = new Date(startedAt.getTime() + elapsed);
      vi.setSystemTime(observedAt);
      await handleRuntimeSignal(
        activeAgentsSignal(snapshot, TEST_CONNECTION_ID, {
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequenceHighWater: index + 1,
        }),
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();
      const owner = await readOwner();
      expect(owner).toMatchObject({
        state: "errored",
        pid: 77,
        retryNotBefore: resetAt,
        retryReason: "quota_exceeded",
        lastErrorAt: marked.lastErrorAt,
        runtimeObservedState: "idle",
        runtimeObservedAt: observedAt,
      });
      if (!owner.lastLifecycleEventId) throw new Error("missing reconciliation head");
      // A second same-PID observation must commit through full reconciliation,
      // not disappear on rollback or project Idle through the observation-only batch.
      expect(owner.lastLifecycleEventId).not.toBe(previousHead);
      const [head] = await db
        .select()
        .from(events)
        .where(eq(events.id, owner.lastLifecycleEventId));
      expect(head?.payload).toMatchObject({
        type: "AgentLifecycleReconciled",
        state: "errored",
        runtimeObservedState: "idle",
      });
      previousHead = owner.lastLifecycleEventId;
    }
    vi.useRealTimers();
    await db.transaction((tx) => verifyAgentLifecycleProjection(tx, taskId, coordinatorAgentId));

    const pass = (now: Date) =>
      runRuntimeRetryPass({
        db,
        runtimeId,
        now: () => now,
        isRuntimeConnected: (id) => id === runtimeId,
        resumeRetryParked: (db, input) => resumeRetryParkedAgent(db, { ...input, now }),
      });
    const commands = vi.mocked(sendRuntimeCommand);
    commands.mockClear();
    await pass(new Date(resetAt.getTime() - 1));
    expect(commands).not.toHaveBeenCalled();
    await pass(resetAt);
    expect(commands.mock.calls.map(([, command]) => command)).toMatchObject([
      {
        type: "StopAgent",
        agentId,
        reason: "scheduled retry replacement",
        expectedExecutionGeneration: marked.executionGeneration,
        expectedSpawnIncarnationId: marked.turnIncarnationId,
      },
    ]);
    const [stop] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_stop")));
    expect(stop).toMatchObject({ state: "succeeded", attemptState: "acked" });
    expect(await readOwner()).toMatchObject({ pid: 77, retryNotBefore: resetAt });

    await signal({ type: "AgentExited", exitCode: 0, signal: null, exitReason: "stopped" });
    await flushBackgroundWork();
    expect(await readOwner()).toMatchObject({ pid: null, retryNotBefore: resetAt });
    commands.mockClear();
    await pass(resetAt);
    await pass(resetAt);
    expect(commands.mock.calls.map(([, command]) => command)).toMatchObject([
      { type: "SpawnAgent", agentId },
      { type: "SendInput", agentId, text: "continue" },
    ]);
    expect(await readOwner()).toMatchObject({
      retryNotBefore: null,
      executionGeneration: marked.executionGeneration + 1,
    });
  } finally {
    vi.useRealTimers();
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  }
});

it("clears a network retry marker on a Working snapshot so the next Idle snapshot settles", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
    const { accountId, taskId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await db
      .update(runtimes)
      .set({
        accountId,
        activeConnectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: 0,
        lastUsageProbeAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    const identity = { agentId: String(coordinatorAgentId), pid: 77, worktreePath: "/c" };
    const ctx = () => fakeCtx(runtimeId);
    const readOwner = async () =>
      (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)))[0];

    await handleRuntimeSignal(
      legacyIdentifiedRuntimeSignal({ type: "AgentSpawned", ...identity }),
      ctx(),
    );
    await handleRuntimeSignal(
      legacyIdentifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: identity.agentId,
        state: { newState: "errored", errorType: "network" },
      }),
      ctx(),
    );
    await flushBackgroundWork();
    const marked = await readOwner();
    expect(marked).toMatchObject({ state: "errored", pid: identity.pid, retryReason: "network" });
    expect(marked?.retryNotBefore).toBeInstanceOf(Date);

    const observe = async (state: "idle" | "working", sequence: number) => {
      await handleRuntimeSignal(
        activeAgentsSignal([{ ...identity, state }], TEST_CONNECTION_ID, {
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequenceHighWater: sequence,
        }),
        ctx(),
      );
      await flushBackgroundWork();
      return readOwner();
    };

    const working = await observe("working", 1);
    expect.soft(working).toMatchObject({
      state: "working",
      runtimeObservedState: "working",
      pid: identity.pid,
      retryNotBefore: null,
      retryReason: null,
    });
    expect(working?.runningSince).toBeInstanceOf(Date);
    const idle = await observe("idle", 2);
    expect(idle).toMatchObject({
      state: "idle",
      runtimeObservedState: "idle",
      pid: identity.pid,
      retryNotBefore: null,
      retryReason: null,
      runningSince: null,
    });
    expect(idle?.lastLifecycleEventId).not.toBe(working?.lastLifecycleEventId);
    await db.transaction((tx) => verifyAgentLifecycleProjection(tx, taskId, coordinatorAgentId));
  } finally {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  }
});

describe("quota preference retry admission", () => {
  it("rechecks a preference flip after selection for both live and exited processes, including legacy quota markers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projects } = await import("@/server/db/schema");
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const s = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(runtimes)
        .set({
          accountId: s.accountId,
          activeConnectionId: TEST_CONNECTION_ID,
          activeConnectionSeq: 0,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      const due = new Date(Date.now() - 60_000);
      for (const pid of [77, null]) {
        for (const retryReason of ["quota_exceeded", null] as const) {
          await db
            .update(projects)
            .set({ autoResumeOnQuota: true })
            .where(eq(projects.id, s.projectId));
          await db
            .update(agents)
            .set({
              state: "errored",
              pid,
              retryReason,
              retryNotBefore: due,
              errorType: "quota_exceeded",
            })
            .where(eq(agents.id, s.workerAgentId));
          vi.mocked(sendRuntimeCommand).mockClear();
          await resumeRetryParkedAgent(db, {
            agentId: s.workerAgentId,
            testHooks: {
              afterSelection: async () => {
                await db
                  .update(projects)
                  .set({ autoResumeOnQuota: false })
                  .where(eq(projects.id, s.projectId));
              },
            },
          });
          expect(
            vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type),
          ).toEqual([]);
          const [parked] = await db.select().from(agents).where(eq(agents.id, s.workerAgentId));
          expect(parked).toMatchObject({ state: "errored", pid, retryReason, retryNotBefore: due });
        }
      }
      // A provider network retry remains enabled under the same disabled preference.
      await db
        .update(agents)
        .set({
          state: "errored",
          pid: 77,
          retryReason: "network",
          retryNotBefore: due,
          errorType: "network",
        })
        .where(eq(agents.id, s.workerAgentId));
      await resumeRetryParkedAgent(db, { agentId: s.workerAgentId });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toContain(
        "StopAgent",
      );
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a live Claude quota park disabled until re-enabled, then replaces it and sends one continue from the CP", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projects } = await import("@/server/db/schema");
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const s = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await seedVerifiedGitAgents(db, s, [s.workerAgentId]);
      await mockFixtureGitProbe();
      await db
        .update(runtimes)
        .set({
          accountId: s.accountId,
          activeConnectionId: TEST_CONNECTION_ID,
          activeConnectionSeq: 0,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({ state: "working", pid: 77 })
        .where(eq(agents.id, s.workerAgentId));
      await handleRuntimeSignal(
        legacyIdentifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(s.workerAgentId),
          state: {
            newState: "errored",
            errorType: "quota_exceeded",
            quotaResetTime: new Date(Date.now() + 3_600_000).toISOString(),
          },
        }),
        fakeCtx(runtimeId),
      );
      const [reported] = await db.select().from(agents).where(eq(agents.id, s.workerAgentId));
      expect(reported?.retryReason).toBe("quota_exceeded");
      expect(reported?.retryNotBefore).not.toBeNull();
      await db
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, s.projectId));
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() - 60_000) })
        .where(eq(agents.id, s.workerAgentId));
      vi.mocked(sendRuntimeCommand).mockClear();
      await resumeRetryParkedAgent(db, { agentId: s.workerAgentId });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual(
        [],
      );
      await db
        .update(projects)
        .set({ autoResumeOnQuota: true })
        .where(eq(projects.id, s.projectId));
      await resumeRetryParkedAgent(db, { agentId: s.workerAgentId });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "StopAgent",
      ]);
      const [stopping] = await db.select().from(agents).where(eq(agents.id, s.workerAgentId));
      if (!stopping?.lastLifecycleEventId || !stopping.turnIncarnationId)
        throw new Error("missing process identity");
      const previousLifecycleEventId = stopping.lastLifecycleEventId;
      const spawnIncarnationId = stopping.turnIncarnationId;
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: s.workerAgentId,
          dedupeKey: "claude-quota-stop",
          previousLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: s.workerAgentId,
            runtimeId,
            executionGeneration: stopping.executionGeneration,
            spawnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      vi.mocked(sendRuntimeCommand).mockClear();
      await resumeRetryParkedAgent(db, { agentId: s.workerAgentId });
      await resumeRetryParkedAgent(db, { agentId: s.workerAgentId });
      const sent = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
      expect(sent.filter((command) => command.type === "SpawnAgent")).toHaveLength(1);
      expect(sent.filter((command) => command.type === "SendInput")).toMatchObject([
        { type: "SendInput", text: "continue" },
      ]);
      const [resumed] = await db.select().from(agents).where(eq(agents.id, s.workerAgentId));
      expect(resumed?.retryNotBefore).toBeNull();
      expect(resumed?.executionGeneration).toBe(stopping.executionGeneration + 1);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});
