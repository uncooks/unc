import { agentDataRemovals } from "@/server/db/schema";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import WebSocket from "../helpers/runtime-test-websocket";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_EXECUTION_IDENTITY,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/**
 * Runtime interruption captures resumeNudgePending. Reconnect reserves the
 * pending Continue in the same commit as the replacement spawn owner, and
 * durable spawn dispatch clears the process flag.
 *
 * Covers:
 * - handleRuntimeSocketClosed sets resumeNudgePending=true only for agents
 *   that were `working`; `idle` agents are unaffected.
 * - resumeInterruptedAgents enqueues a `resume_continue_nudge` pending input
 *   ("continue") for a flagged candidate, and respawnAgent clears the flag.
 * - a resumed candidate whose flag was false gets NO nudge row.
 * - the queued nudge drains as a `SendInput` on the agent's next known-idle
 *   drain and remains until exact turn-start correlation consumes it.
 * - the ActiveAgents present-loop clears a stale flag for a survivor that
 *   reappears in the reconnect snapshot — no resume, no nudge.
 * - the ActiveAgents absent-loop captures the flag defense-in-depth when the
 *   agent never went through handleRuntimeSocketClosed.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq, and, sql } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must } from "../helpers/assert";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  runtimes,
  runtimeStateStreamCursors,
  tasks,
  taskEffects,
  taskStates,
  todos,
  validationRounds,
} from "@/server/db/schema";
import { ulid } from "ulid";
import {
  isRuntimeSessionMarkedReady,
  markRuntimeUnready,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import type { RuntimeCommandBody, RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { TestDb } from "../helpers/db";
import type { SessionAuthority } from "@/server/runtime/session-authority";

const authorities = new Map<string, SessionAuthority>();

// Mirrors resume-interrupted.test.ts: stub dispatch + connection-liveness to
// keep the handler hermetic, but keep sendInputCommand/spawnAgentCommand etc.
// ACTUAL so the outbound command shapes are real and assertable.
vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as lifecycle from "@/server/engine/lifecycle";
import { awaitGateBeforeSettle, makeGate } from "../helpers/db-gate";
import {
  dispatchPendingInputsForAgent,
  ensurePendingInputsDrainable,
} from "@/server/engine/delivery";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { handleRuntimeSocketClosed, handleRuntimeSignal } from "@/server/runtime/signals";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import {
  maybeQueueIncompleteTodosNudge,
  nextStrandedIdleTodosDeadline,
  nudgeStrandedIdleTodosAgent,
  readStrandedIdleTodosCandidates,
} from "@/server/engine/incomplete-todos-nudge";
import { runRuntimeSlotReleasePass } from "@/server/scheduler/tick";
import { probeRuntimeSlotRelease } from "@/server/scheduler/runtime-probes";
import { IDLE_TODOS_NUDGE_GRACE_MS } from "@/lib/nudge-timings";
import { seedSubmittedResult } from "../helpers/result-fixtures";

const { resumeInterruptedAgents } = lifecycle;

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  const authority = authorities.get(runtimeId);
  if (!authority) throw new Error("missing test runtime authority");
  return testSignalContext({
    runtimeId,
    connectionId: authority.connectionId,
    sessionAuthority: authority,
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called on ActiveAgents");
    },
  });
}

function activeAgentsFor(
  runtimeId: string,
  snapshot: Extract<RuntimeSignal, { type: "ActiveAgents" }>["agents"],
  stateSequenceHighWater = 0,
): Extract<RuntimeSignal, { type: "ActiveAgents" }> {
  const authority = authorities.get(runtimeId);
  if (!authority) throw new Error("missing test runtime authority");
  return activeAgentsSignal(snapshot, authority.connectionId, {
    streamEpoch: TEST_STREAM_EPOCH,
    stateSequenceHighWater,
  });
}

async function reconnectRuntime(db: TestDb, runtimeId: string): Promise<void> {
  const authority = registerStubRuntimeSocket(runtimeId);
  authorities.set(runtimeId, authority);
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
}

/**
 * AgentStateChanged unconditionally fires a fire-and-forget `maybeProbeClaudeUsage`
 * after the idle/errored/working branch runs (see runtime/signals.ts). Without
 * draining a tick for it here (mirrors runtime-quota-suppression.test.ts), that
 * orphaned probe can still be mid-flight against the PGlite connection when the
 * test's `finally` calls `destroyTestDatabase` — the probe's query then hangs
 * forever against the now-closed connection instead of rejecting, wedging the
 * whole worker. Only needed after signals that reach the AgentStateChanged case.
 */

/** `SendInput` commands sent for a given agentId, across all sendRuntimeCommand calls. */
function sendInputCommandsFor(
  agentId: number,
): Extract<RuntimeCommandBody, { type: "SendInput" }>[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, cmd]) => cmd)
    .filter(
      (cmd): cmd is Extract<RuntimeCommandBody, { type: "SendInput" }> => cmd.type === "SendInput",
    )
    .filter((cmd) => cmd.agentId === String(agentId));
}

async function pendingNudgeRowsFor(db: TestDb, agentId: number) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        eq(pendingAgentInputs.kind, "resume_continue_nudge"),
      ),
    );
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  authorities.clear();
  vi.clearAllMocks();
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

/**
 * Seed a coordinator/worker pair on a runtime that is `connected` in the DB
 * (required by `resolveTaskRuntime`'s fallback path inside `respawnAgent`,
 * since the task itself is never pinned by `seedWorkflowWithTwoAgents`).
 */
async function setupConnectedRuntime(db: TestDb) {
  const accountId = crypto.randomUUID();
  const { runtimeId } = await createTestRuntime(db, { accountId: accountId });
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  const authority = registerStubRuntimeSocket(runtimeId);
  authorities.set(runtimeId, authority);
  const fixture = await seedWorkflowWithTwoAgents(db, {
    freezeGitExecution: true,
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
    executionIdentity: TEST_EXECUTION_IDENTITY,
  });
  // Own the runtime by the task's own account so the account-scoped
  // resolveTaskRuntime fallback (inside respawnAgent) can select it.
  await db
    .update(runtimes)
    .set({
      accountId: fixture.accountId,
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId, { session: authority });
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  return { runtimeId, ...fixture };
}

describe("handleRuntimeSocketClosed — resumeNudgePending capture", () => {
  it("flags a `working` agent unknown + resumeNudgePending=true", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      await handleRuntimeSocketClosed(runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.resumeNudgePending).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT flag an `idle` agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      await db.update(agents).set({ state: "idle" }).where(eq(agents.id, workerAgentId));

      await handleRuntimeSocketClosed(runtimeId);

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.resumeNudgePending).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("handleRuntimeSocketClosed — RuntimeDisconnected event scoping", () => {
  async function runtimeDisconnectedEventsFor(db: TestDb, agentId: number) {
    return db
      .select()
      .from(events)
      .where(and(eq(events.agentId, agentId), eq(events.eventType, "AgentLifecycleDisconnected")));
  }

  it("emits RuntimeDisconnected only for live agents, not already-`unknown` ones", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, coordinatorAgentId, workerAgentId } = await setupConnectedRuntime(db);
      // Coordinator is live (working); worker is already parked `unknown`
      // (as a terminal task's agents are after removal settlement).
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinatorAgentId));
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, workerAgentId));

      await handleRuntimeSocketClosed(runtimeId);

      // Live agent: parked unknown + got the RuntimeDisconnected event.
      const coordRow = (
        await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
      )[0];
      expect(coordRow?.state).toBe("unknown");
      expect(await runtimeDisconnectedEventsFor(db, coordinatorAgentId)).toHaveLength(1);

      // Already-unknown agent: NO spurious "Runtime disconnected" error.
      expect(await runtimeDisconnectedEventsFor(db, workerAgentId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resumeInterruptedAgents — resume-continue nudge enqueue", () => {
  it.each(["Start", "message"] as const)(
    "caps a reconnect crash loop with queued continue and recovers on %s",
    async (action) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId, workerAgentId, coordinatorAgentId, taskId } =
          await setupConnectedRuntime(db);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        if (!task) throw new Error("missing task");
        await db
          .update(runtimes)
          .set({ lastUsageProbeAt: new Date() })
          .where(eq(runtimes.id, runtimeId));
        await db
          .update(agents)
          .set({
            state: "working",
            pid: 101,
            sessionId: "validator-crash-loop",
            autoStartCount: 27,
          })
          .where(eq(agents.id, workerAgentId));
        await db
          .update(agents)
          .set({ state: "working", pid: 100 })
          .where(eq(agents.id, coordinatorAgentId));
        const readWorker = async () =>
          must(
            (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0],
            "worker missing",
          );
        const readWorkerStarts = async () =>
          (
            await db
              .select()
              .from(taskEffects)
              .where(eq(taskEffects.agentId, String(workerAgentId)))
          ).filter(
            (effect) =>
              effect.effectKind === "agent_spawn_request" || effect.effectKind === "runtime_spawn",
          );
        const notices = async (kind: "worker_exited" | "worker_errored") =>
          db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, coordinatorAgentId),
                eq(pendingAgentInputs.kind, kind),
              ),
            );
        const starts: RuntimeCommandBody[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args);
          if (args[1].type === "SpawnAgent" && args[1].agentId === String(workerAgentId))
            starts.push(args[1]);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: String(args[4]),
            accepted: true,
          };
        });
        const signal = async (
          event: object,
          owner = undefined as Awaited<ReturnType<typeof readWorker>> | undefined,
        ) => {
          const agent = owner ?? (await readWorker());
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              agentId: String(workerAgentId),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
              turnEpoch: agent.turnEpoch,
              ...event,
            }),
            { ...fakeCtx(runtimeId), signalId: ulid() },
          );
          await flushBackgroundWork();
        };
        const sweep = async () => {
          for (const kind of ["db_repair", "agent_spawn_request", "runtime_spawn"] as const) {
            await runEffectSweep(db, { kinds: [kind] });
            await flushBackgroundWork();
          }
        };
        const drain = async () => {
          await ensurePendingInputsDrainable(db, workerAgentId);
          await flushBackgroundWork();
          await sweep();
        };
        await handleRuntimeSocketClosed(runtimeId, authorities.get(runtimeId));
        await reconnectRuntime(db, runtimeId);
        // Keep notices pending at the coordinator while each worker process crashes.
        await db
          .update(agents)
          .set({ state: "working", pid: 100, resumeNudgePending: false })
          .where(eq(agents.id, coordinatorAgentId));
        await resumeInterruptedAgents(db, { runtimeId, authority: authorities.get(runtimeId) });
        await flushBackgroundWork();
        await sweep();
        const nudge = must(
          (await pendingNudgeRowsFor(db, workerAgentId))[0],
          "queued continue missing",
        );
        expect(nudge.payload).toBe("continue");
        let crashed: Awaited<ReturnType<typeof readWorker>> | undefined;
        for (let launch = 1; launch <= 3; launch++) {
          if (launch > 1) await drain();
          expect(starts).toHaveLength(launch);
          expect(await readWorker()).toMatchObject({
            autoStartCount: 27 + launch,
            errorType: null,
          });
          await signal({ type: "AgentSpawned", pid: 200 + launch });
          crashed = await readWorker();
          await signal(
            { type: "AgentExited", exitCode: 1, signal: null, exitReason: "error" },
            crashed,
          );
          await sweep();
          expect(await notices("worker_exited")).toHaveLength(launch);
        }
        await drain();
        expect(starts).toHaveLength(3);
        expect(await readWorker()).toMatchObject({
          state: "errored",
          pid: null,
          errorType: "restart_loop",
          autoStartCount: AUTO_START_MAX,
        });
        const exhaustionNotices = await notices("worker_errored");
        expect(exhaustionNotices).toHaveLength(1);
        expect(exhaustionNotices[0]?.notificationId).toMatch(/^restart_loop:/);
        const startsAtFence = await readWorkerStarts();
        expect(
          startsAtFence.filter(
            (effect) => effect.state === "dead" && effect.lastError?.includes("AutoRespawnRefused"),
          ),
        ).toHaveLength(1);
        await signal(
          { type: "AgentExited", exitCode: 1, signal: null, exitReason: "error" },
          crashed,
        );
        await signal({ type: "AgentStateChanged", state: { newState: "working" } });
        await signal({ type: "AgentStateChanged", state: { newState: "idle" } });
        const fenced = await readWorker();
        await reconnectRuntime(db, runtimeId);
        await handleRuntimeSignal(
          activeAgentsFor(runtimeId, [
            {
              agentId: String(workerAgentId),
              executionGeneration: fenced.executionGeneration,
              spawnIncarnationId: fenced.turnIncarnationId ?? "",
              state: "working",
              pid: 404,
              worktreePath: "/retained",
            },
            {
              agentId: String(coordinatorAgentId),
              state: "working",
              pid: 100,
              worktreePath: "/coordinator",
            },
          ]),
          fakeCtx(runtimeId),
        );
        await flushBackgroundWork();
        await drain();
        await drain();
        expect(await readWorker()).toMatchObject({
          state: "errored",
          errorType: "restart_loop",
          autoStartCount: AUTO_START_MAX,
        });
        expect(await readWorkerStarts()).toEqual(startsAtFence);
        expect(await pendingNudgeRowsFor(db, workerAgentId)).toMatchObject([
          { id: nudge.id, dispatchClaimedAt: null },
        ]);
        expect(await notices("worker_exited")).toHaveLength(3);
        expect(await notices("worker_errored")).toHaveLength(1);

        if (action === "Start") {
          const admitted = await requestBrowserAgentRespawn(db, {
            projectId: task.projectId,
            taskId,
            agentId: workerAgentId,
            commandId: ulid(),
            userId: task.createdBy,
          });
          expect(admitted).toMatchObject({ ok: true });
        } else {
          // The same reset the composer applies transactionally; the authenticated
          // user-message ingress has its own stop-before-start regression.
          await resetCounterForUserAction(db, workerAgentId);
        }
        expect(await readWorker()).toMatchObject({ errorType: null, autoStartCount: 0 });
        await drain();
        expect(starts).toHaveLength(4);
        expect(sendInputCommandsFor(workerAgentId)).toHaveLength(0);
        await signal({ type: "AgentSpawned", pid: 515 });
        await signal({ type: "AgentStateChanged", state: { newState: "idle" }, turnEpoch: 0 });
        const continued = must(
          sendInputCommandsFor(workerAgentId)[0],
          "replacement continue missing",
        );
        expect(continued).toMatchObject({
          text: "continue",
          expectedSpawnIncarnationId: (await readWorker()).turnIncarnationId,
        });
        await signal({
          type: "AgentStateChanged",
          state: { newState: "working" },
          startedDeliveryId: continued.deliveryAttemptId,
        });
        expect(await pendingNudgeRowsFor(db, workerAgentId)).toHaveLength(0);
      } finally {
        vi.mocked(sendRuntimeCommand).mockReset();
        const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("enqueues a resume_continue_nudge('continue') for a flagged candidate and clears the flag", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);

      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          errorType: null,
          intentionalStopAt: null,
          stopReason: null,
          shutdownRequestedAt: null,
          dreamingRequestedAt: null,
          retryNotBefore: null,
          sessionId: "sess-nudge-1",
          resumeNudgePending: true,
        })
        .where(eq(agents.id, workerAgentId));

      await resumeInterruptedAgents(db, { runtimeId });

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.agentId, String(workerAgentId)),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          ),
      ).toHaveLength(1);
      // The durable send clears the process flag.
      expect(row?.resumeNudgePending).toBe(false);

      const nudgeRows = await pendingNudgeRowsFor(db, workerAgentId);
      expect(nudgeRows).toHaveLength(1);
      expect(nudgeRows[0]?.payload).toBe("continue");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not arm or enqueue under a taken-over reconnect session with an unchanged agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, coordinatorAgentId, taskId } = await setupConnectedRuntime(db);
      const reconnectAuthority = must(authorities.get(runtimeId), "missing runtime authority");
      const [interrupted] = await db
        .update(agents)
        .set({ state: "unknown", pid: null, sessionId: "reconnect", resumeNudgePending: true })
        .where(eq(agents.id, coordinatorAgentId))
        .returning();
      let tookOver = false;
      await resumeInterruptedAgents(db, {
        runtimeId,
        authority: {
          ...reconnectAuthority,
          async runFenced(root, write) {
            await reconnectRuntime(db, runtimeId);
            tookOver = true;
            return reconnectAuthority.runFenced(root, write);
          },
        },
      });
      expect(tookOver).toBe(true);
      await expect(
        resumeInterruptedAgents(db, { runtimeId, authority: reconnectAuthority }),
      ).rejects.toMatchObject({ name: "SessionSupersededError" });
      expect((await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)))[0]).toEqual(
        interrupted,
      );
      expect(await pendingNudgeRowsFor(db, coordinatorAgentId)).toHaveLength(0);
      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId)),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes the committed Continue transcript after a reconnect takeover", async () => {
    const { db, pglite } = await createTestDatabase();
    let unsubscribe: (() => void) | undefined;
    try {
      const fixture = await setupConnectedRuntime(db);
      const { runtimeId, coordinatorAgentId, taskId } = fixture;
      const authority = must(authorities.get(runtimeId), "missing runtime authority");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, sessionId: "reconnect", resumeNudgePending: true })
        .where(eq(agents.id, coordinatorAgentId));

      const frames: string[] = [];
      const ws = {
        readyState: WebSocket.OPEN,
        send(text: string) {
          frames.push(text);
        },
      } as WebSocket;
      unsubscribe = registerUiTaskSubscriber(taskId, ws, "verbose", fixture);
      const eventId = await withDeferredSpawnDispatch(db, async () => {
        await resumeInterruptedAgents(db, { runtimeId, authority });
        expect(await pendingNudgeRowsFor(db, coordinatorAgentId)).toHaveLength(1);
        const transcript = await db.select().from(events).where(eq(events.taskId, taskId));
        const event = must(
          transcript.find(
            (row) =>
              row.payload.type === "SystemInput" && row.payload.kind === "resume_continue_nudge",
          ),
          "Continue transcript must commit before publication",
        );
        expect(frames.some((frame) => frame.includes(event.id))).toBe(false);
        await reconnectRuntime(db, runtimeId);
        expect(await authority.runFenced(db, () => Promise.resolve(true))).toBeUndefined();
        return event.id;
      });
      const continueFrames = frames.filter(
        (frame) => frame.includes(eventId) && frame.includes("resume_continue_nudge"),
      );
      expect(continueFrames).toHaveLength(1);
    } finally {
      unsubscribe?.();
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT enqueue a nudge for a resumed candidate whose resumeNudgePending was false", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);

      await db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          errorType: null,
          intentionalStopAt: null,
          stopReason: null,
          shutdownRequestedAt: null,
          dreamingRequestedAt: null,
          retryNotBefore: null,
          sessionId: "sess-nudge-2",
          resumeNudgePending: false,
        })
        .where(eq(agents.id, workerAgentId));

      await resumeInterruptedAgents(db, { runtimeId });

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      // Process state remains unknown until exact runtime evidence arrives.
      expect(row?.state).toBe("unknown");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.agentId, String(workerAgentId)),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          ),
      ).toHaveLength(1);
      expect(row?.resumeNudgePending).toBe(false);

      const nudgeRows = await pendingNudgeRowsFor(db, workerAgentId);
      expect(nudgeRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resume-continue nudge after a later stopped error", () => {
  it("consumes a crash continuation before an auth error and graceful restart", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, coordinatorAgentId, workerAgentId, taskId } =
        await setupConnectedRuntime(db);
      await db
        .update(taskStates)
        .set({ phase: "plan", planGate: "authoring" })
        .where(eq(taskStates.taskId, taskId));
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, sessionId: null })
        .where(eq(agents.id, workerAgentId));
      await db
        .update(agents)
        .set({ state: "working", pid: 101, sessionId: "crash-resume-session" })
        .where(eq(agents.id, coordinatorAgentId));
      const owner = async () => {
        const [row] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
        if (!row) throw new Error("Coordinator missing");
        return row;
      };
      const emit = async (signal: object) => {
        const current = await owner();
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            agentId: String(coordinatorAgentId),
            executionGeneration: current.executionGeneration,
            spawnIncarnationId: current.turnIncarnationId,
            ...signal,
          }),
          { ...fakeCtx(runtimeId), signalId: crypto.randomUUID() },
        );
        await flushBackgroundWork();
      };
      await handleRuntimeSocketClosed(runtimeId, authorities.get(runtimeId));
      expect((await owner()).resumeNudgePending).toBe(true);
      await reconnectRuntime(db, runtimeId);
      const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
      let atSpawn: { pending: string[]; notes: number } | undefined;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "SpawnAgent" && args[1].agentId === String(coordinatorAgentId)) {
          const pending = await pendingNudgeRowsFor(db, coordinatorAgentId);
          const transcript = await db.select().from(events).where(eq(events.taskId, taskId));
          atSpawn = {
            pending: pending.map((input) => input.payload),
            notes: transcript.filter(
              (event) =>
                event.payload.type === "SystemInput" &&
                event.payload.kind === "resume_continue_nudge",
            ).length,
          };
        }
        return ack;
      });
      try {
        await handleRuntimeSignal(activeAgentsFor(runtimeId, []), fakeCtx(runtimeId));
        await flushBackgroundWork();
      } finally {
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      }
      expect(atSpawn).toEqual({ pending: ["continue"], notes: 1 });
      await emit({ type: "AgentSpawned", pid: 202 });
      await emit({ type: "AgentStateChanged", state: { newState: "idle" } });
      const firstSends = sendInputCommandsFor(coordinatorAgentId);
      expect(firstSends).toHaveLength(1);
      expect(firstSends[0]?.text).toBe("continue");
      const deliveryAttemptId = firstSends[0]?.deliveryAttemptId;
      if (!deliveryAttemptId) throw new Error("Continue delivery identity missing");
      await emit({
        type: "AgentStateChanged",
        state: { newState: "working" },
        startedDeliveryId: deliveryAttemptId,
      });
      expect(await pendingNudgeRowsFor(db, coordinatorAgentId)).toHaveLength(0);
      const afterCrashRecovery = await owner();
      await emit({
        type: "AgentStateChanged",
        state: { newState: "errored", errorType: "auth_failure" },
      });
      expect(await owner()).toMatchObject({ state: "errored", pid: 202, retryNotBefore: null });
      await emit({ type: "AgentExited", exitCode: 0, signal: null, exitReason: "stopped" });
      const afterStoppedExit = await owner();
      await handleRuntimeSocketClosed(runtimeId, authorities.get(runtimeId));
      await reconnectRuntime(db, runtimeId);
      await resumeInterruptedAgents(db, { runtimeId, authority: authorities.get(runtimeId) });
      await emit({ type: "AgentSpawned", pid: 303 });
      await emit({ type: "AgentStateChanged", state: { newState: "idle" } });
      expect(afterCrashRecovery.resumeNudgePending).toBe(false);
      expect(afterStoppedExit).toMatchObject({
        state: "unknown",
        pid: null,
        resumeNudgePending: false,
      });
      expect((await owner()).resumeNudgePending).toBe(false);
      expect(await pendingNudgeRowsFor(db, coordinatorAgentId)).toHaveLength(0);
      expect(sendInputCommandsFor(coordinatorAgentId)).toHaveLength(1);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "SpawnAgent" && command.agentId === String(coordinatorAgentId),
          ),
      ).toHaveLength(2);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resume-continue nudge — drain on idle", () => {
  it("retains a drained 'continue' until its exact delivery attempt starts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);

      // Simulate the post-respawn state left by resumeInterruptedAgents:
      // agent is `working` (mid-resume) with a queued resume_continue_nudge.
      await db
        .update(agents)
        .set({ state: "working", runtimeId })
        .where(eq(agents.id, workerAgentId));
      await db.insert(pendingAgentInputs).values({
        id: "pai-nudge-drain-1",
        taskId,
        targetAgentId: workerAgentId,
        payload: "continue",
        kind: "resume_continue_nudge",
      });

      const drained = await dispatchPendingInputsForAgent(db, workerAgentId);
      expect(drained).toBe("sent");

      const sends = sendInputCommandsFor(workerAgentId);
      expect(sends).toHaveLength(1);
      expect(sends[0]?.text).toBe("continue");
      expect(sends[0]?.expectedExecutionGeneration).toBe(
        TEST_EXECUTION_IDENTITY.executionGeneration,
      );
      const directDeliveryAttemptId = sends[0]?.deliveryAttemptId;
      if (!directDeliveryAttemptId) throw new Error("SendInput omitted deliveryAttemptId");

      const [delivered] = await pendingNudgeRowsFor(db, workerAgentId);
      expect(delivered?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(delivered?.deliveryAttemptId).toBe(directDeliveryAttemptId);
      expect(
        await consumeDeliveredInput(db, {
          agentId: workerAgentId,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          deliveryAttemptId: directDeliveryAttemptId,
        }),
      ).toBe(true);
      expect(await pendingNudgeRowsFor(db, workerAgentId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("end-to-end: AgentStateChanged->idle drains the queued nudge via the signal handler", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);

      await db
        .update(agents)
        .set({ state: "working", runtimeId })
        .where(eq(agents.id, workerAgentId));
      await db.insert(pendingAgentInputs).values({
        id: "pai-nudge-drain-2",
        taskId,
        targetAgentId: workerAgentId,
        payload: "continue",
        kind: "resume_continue_nudge",
      });

      const idleSignal = identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "idle" },
      });
      await handleRuntimeSignal(idleSignal, fakeCtx(runtimeId));
      await flushBackgroundWork();

      const sends = sendInputCommandsFor(workerAgentId);
      expect(sends).toHaveLength(1);
      expect(sends[0]?.text).toBe("continue");
      expect(sends[0]?.expectedExecutionGeneration).toBe(
        TEST_EXECUTION_IDENTITY.executionGeneration,
      );
      const deliveryAttemptId = sends[0]?.deliveryAttemptId;
      if (!deliveryAttemptId) throw new Error("SendInput omitted deliveryAttemptId");

      const pending = await pendingNudgeRowsFor(db, workerAgentId);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(pending[0]?.deliveryAttemptId).toBe(deliveryAttemptId);
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "working" },
          startedDeliveryId: deliveryAttemptId,
        }),
        { ...fakeCtx(runtimeId), signalId: crypto.randomUUID() },
      );
      expect(await pendingNudgeRowsFor(db, workerAgentId)).toHaveLength(0);

      // Drained inputs keep the agent "working" in DB (per dispatchPendingInputsForAgent
      // contract) — the idle handler does not overwrite state when drained=true.
      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents present-loop — transient reconnect clears stale flag", () => {
  it("ignores a session replaced after the snapshot commits but before resume admission", async () => {
    const { db, pglite } = await createTestDatabase();
    const gate = makeGate();
    const resume = lifecycle.resumeInterruptedAgents;
    const beforeResume = vi
      .spyOn(lifecycle, "resumeInterruptedAgents")
      .mockImplementation(async (root, input) => {
        gate.arrive();
        await gate.released;
        await resume(root, input);
      });
    let handling: ReturnType<typeof handleRuntimeSignal> | undefined;
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      const old = must(authorities.get(runtimeId), "old runtime authority");
      markRuntimeUnready(runtimeId, old.connectionId, old.activeConnectionSeq);
      await db
        .update(agents)
        .set({ state: "working", sessionId: "interrupted" })
        .where(eq(agents.id, workerAgentId));

      const highWater = 1;
      const snapshot = activeAgentsFor(runtimeId, [], highWater);
      handling = handleRuntimeSignal(snapshot, {
        ...fakeCtx(runtimeId),
        isSocketValid: () => true,
      });
      await awaitGateBeforeSettle(gate, handling, "snapshot did not reach reconnect resume");

      const [cursor] = await db
        .select()
        .from(runtimeStateStreamCursors)
        .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
      expect(cursor).toMatchObject({ epoch: TEST_STREAM_EPOCH, sequence: highWater });
      const [parked] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(parked).toMatchObject({ state: "unknown", resumeNudgePending: true });
      expect(isRuntimeSessionMarkedReady(old)).toBe(false);

      await reconnectRuntime(db, runtimeId);
      const replacement = must(authorities.get(runtimeId), "replacement runtime authority");
      expect(replacement.connectionId).not.toBe(old.connectionId);
      const [before] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(before?.activeConnectionId).toBe(replacement.connectionId);
      gate.release();
      await expect(handling).resolves.toMatchObject({
        snapshotAdmission: { accepted: false },
      });

      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, cmd]) => cmd.type === "SpawnAgent"),
      ).toHaveLength(0);
      expect(isRuntimeSessionMarkedReady(old)).toBe(false);
      const [after] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(after?.worktreeSweepDueAt).toEqual(before?.worktreeSweepDueAt);
    } finally {
      gate.release();
      await handling?.catch(() => undefined);
      beforeResume.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("a working agent that gets flagged on socket-close is restored + unflagged when it reappears in the reconnect snapshot, without a nudge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      await db
        .update(agents)
        .set({ state: "working", sessionId: "sess-transient" })
        .where(eq(agents.id, workerAgentId));

      // Runtime socket drops — flag captured, state parked unknown.
      await handleRuntimeSocketClosed(runtimeId);
      const parked = (
        await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
      )[0];
      expect(parked?.state).toBe("unknown");
      expect(parked?.resumeNudgePending).toBe(true);
      await reconnectRuntime(db, runtimeId);

      // Reconnect: runtime's snapshot reports the agent still alive (a
      // transient WS flap, not a real crash/redeploy).
      const signal: RuntimeSignal = activeAgentsFor(runtimeId, [
        { agentId: String(workerAgentId), state: "working", pid: 99, worktreePath: "/w" },
      ]);
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("working");
      expect(row?.pid).toBe(99);
      expect(row?.resumeNudgePending).toBe(false);

      // No respawn, no nudge — the survivor never matched resumeInterruptedAgents'
      // state='unknown' predicate by the time it ran.
      const nudgeRows = await pendingNudgeRowsFor(db, workerAgentId);
      expect(nudgeRows).toHaveLength(0);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map(([, cmd]) => cmd)
          .filter(
            (cmd): cmd is Extract<RuntimeCommandBody, { type: "SpawnAgent" }> =>
              cmd.type === "SpawnAgent",
          )
          .filter((cmd) => cmd.agentId === String(workerAgentId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("unobserved Idle — stranded incomplete-todos reminder and snapshot quiescence", () => {
  async function addOpenTodo(db: TestDb, taskId: string, agentId: number) {
    await db.insert(todos).values({
      id: ulid(),
      taskId,
      seq: Math.floor(Math.random() * 1_000_000),
      content: "Finish the validation",
      createdByAgentId: agentId,
      kind: "todo",
      targetType: "agent",
      targetAgentId: agentId,
    });
  }

  async function reminderRows(db: TestDb, agentId: number) {
    return db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, agentId),
          eq(pendingAgentInputs.kind, "incomplete_todos_nudge"),
        ),
      );
  }

  async function agentRow(db: TestDb, agentId: number) {
    return must(
      (await db.select().from(agents).where(eq(agents.id, agentId)).limit(1))[0],
      "agent row",
    );
  }

  async function quiescenceDue(db: TestDb, taskId: string) {
    const [row] = await db
      .select({ due: tasks.quiescenceDueAt })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    return row?.due ?? null;
  }

  /** One slot-release pass at `now`, gated by its own probe like production. */
  async function slotReleasePass(db: TestDb, runtimeId: string, now: Date) {
    const probe = await probeRuntimeSlotRelease({ db, runtimeId, now }, null);
    // The probe's shared candidate CTE agrees with the scan and deadline statements.
    expect({
      strandedIdleTodos: probe.strandedIdleTodos,
      strandedIdleTodosAt: probe.strandedIdleTodosAt,
    }).toEqual({
      strandedIdleTodos:
        (await readStrandedIdleTodosCandidates(db, { after: null, now, runtimeId, limit: 1 }))
          .length > 0,
      strandedIdleTodosAt: await nextStrandedIdleTodosDeadline(db, runtimeId, now),
    });
    await runRuntimeSlotReleasePass(
      {
        db,
        runtimeId,
        now: () => now,
        resumeRetryParked: () => Promise.resolve(),
        isRuntimeConnected: () => true,
        nudgeStrandedIdleTodos: async (scanDb, input) => {
          await nudgeStrandedIdleTodosAgent(scanDb, input.agentId);
        },
      },
      probe,
    );
    return probe;
  }

  const afterGrace = () => new Date(Date.now() + IDLE_TODOS_NUDGE_GRACE_MS + 1_000);

  /** Mark the worker's current turn observed idle long enough ago to be past the grace. */
  async function observeIdle(db: TestDb, agentId: number, turnEpoch: number) {
    await db
      .update(agents)
      .set({
        state: "idle",
        pid: 99,
        turnEpoch,
        runtimeObservedState: "idle",
        runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        runtimeObservedTurnEpoch: turnEpoch,
        runtimeObservedAt: new Date(Date.now() - IDLE_TODOS_NUDGE_GRACE_MS - 5_000),
      })
      .where(eq(agents.id, agentId));
  }

  it("reminds a validator-like agent whose turn ended during the outage once the grace passes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      await handleRuntimeSocketClosed(runtimeId);
      expect((await agentRow(db, workerAgentId)).resumeNudgePending).toBe(true);
      await reconnectRuntime(db, runtimeId);
      await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, taskId));

      // The runtime reports the turn already over; its Idle sits behind this
      // snapshot's high-water and will be declined as superseded.
      await handleRuntimeSignal(
        activeAgentsFor(runtimeId, [
          {
            agentId: String(workerAgentId),
            state: "idle",
            pid: 99,
            worktreePath: "/w",
            turnEpoch: 1,
          },
        ]),
        fakeCtx(runtimeId),
      );
      expect(await quiescenceDue(db, taskId)).not.toBeNull();

      // Inside the grace the live path still owns it: no reminder, a deadline.
      const early = await slotReleasePass(db, runtimeId, new Date());
      expect(early.strandedIdleTodos).toBe(false);
      expect(await reminderRows(db, workerAgentId)).toHaveLength(0);
      expect(await nextStrandedIdleTodosDeadline(db, runtimeId, new Date())).not.toBeNull();

      const probe = await slotReleasePass(db, runtimeId, afterGrace());
      expect(probe.strandedIdleTodos).toBe(true);
      const rows = await reminderRows(db, workerAgentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.dispatchGuard).toMatchObject({
        kind: "nudge",
        nudgeKind: "incomplete_todos_nudge",
        idle: {
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 1,
        },
      });
      const settled = await agentRow(db, workerAgentId);
      expect(settled.idleTodosNudgeKey).toBe(`0:${TEST_SPAWN_INCARNATION_ID}:1`);
      expect(settled.systemInputCount).toBe(1);

      // Settled once: later passes neither queue nor charge again.
      await slotReleasePass(db, runtimeId, afterGrace());
      expect(await reminderRows(db, workerAgentId)).toHaveLength(1);
      expect((await agentRow(db, workerAgentId)).systemInputCount).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reminds after a snapshot idle with no socket-close handling (app died while the agent worked)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await db
        .update(agents)
        .set({ state: "working", runtimeObservedState: "working" })
        .where(eq(agents.id, workerAgentId));
      await reconnectRuntime(db, runtimeId);
      await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, taskId));

      await handleRuntimeSignal(
        activeAgentsFor(runtimeId, [
          {
            agentId: String(workerAgentId),
            state: "idle",
            pid: 99,
            worktreePath: "/w",
            turnEpoch: 1,
          },
        ]),
        fakeCtx(runtimeId),
      );
      expect(await quiescenceDue(db, taskId)).not.toBeNull();
      await slotReleasePass(db, runtimeId, afterGrace());
      expect(await reminderRows(db, workerAgentId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("arms quiescence and reminds for an idle → idle turn that ran entirely during the outage, but not for a same-epoch reconnect", async () => {
    for (const reportedEpoch of [1, 0]) {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
        await addOpenTodo(db, taskId, workerAgentId);
        await observeIdle(db, workerAgentId, 0);
        // The live Idle at epoch 0 was settled before the outage.
        await db
          .update(agents)
          .set({ idleTodosNudgeKey: `0:${TEST_SPAWN_INCARNATION_ID}:0` })
          .where(eq(agents.id, workerAgentId));

        await handleRuntimeSocketClosed(runtimeId);
        expect((await agentRow(db, workerAgentId)).resumeNudgePending).toBe(false);
        await reconnectRuntime(db, runtimeId);
        await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, taskId));

        await handleRuntimeSignal(
          activeAgentsFor(runtimeId, [
            {
              agentId: String(workerAgentId),
              state: "idle",
              pid: 99,
              worktreePath: "/w",
              turnEpoch: reportedEpoch,
            },
          ]),
          fakeCtx(runtimeId),
        );
        await slotReleasePass(db, runtimeId, afterGrace());
        if (reportedEpoch === 1) {
          expect(await quiescenceDue(db, taskId)).not.toBeNull();
          expect(await reminderRows(db, workerAgentId)).toHaveLength(1);
        } else {
          expect(await quiescenceDue(db, taskId)).toBeNull();
          expect(await reminderRows(db, workerAgentId)).toHaveLength(0);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("settles an Idle whose live postcommit never ran, and only after a transient pending input clears", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      // The Idle projection committed; the in-memory reminder decision was lost.
      await observeIdle(db, workerAgentId, 2);
      const inputId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: inputId,
        taskId,
        targetAgentId: workerAgentId,
        payload: "queued notice",
        kind: "review_notice",
      });

      const blocked = await slotReleasePass(db, runtimeId, afterGrace());
      expect(blocked.strandedIdleTodos).toBe(false);
      expect(await reminderRows(db, workerAgentId)).toHaveLength(0);
      expect((await agentRow(db, workerAgentId)).idleTodosNudgeKey).toBeNull();

      // The input went away without starting a turn: nothing else drives the agent.
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId));
      await slotReleasePass(db, runtimeId, afterGrace());
      expect(await reminderRows(db, workerAgentId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never offers an agent that is waiting on a reply it asked for", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, coordinatorAgentId, workerAgentId, taskId } =
        await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await db.insert(todos).values({
        id: ulid(),
        taskId,
        seq: 999_999,
        content: "Which branch?",
        createdByAgentId: workerAgentId,
        kind: "question",
        targetType: "agent",
        targetAgentId: coordinatorAgentId,
      });
      await observeIdle(db, workerAgentId, 1);
      await slotReleasePass(db, runtimeId, afterGrace());
      expect(await reminderRows(db, workerAgentId)).toHaveLength(0);
      expect((await agentRow(db, workerAgentId)).idleTodosNudgeKey).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("charges the loop budget once per Idle, defers while paused, and rolls charge and marker back with a failed insert", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await observeIdle(db, workerAgentId, 3);
      const worker = await agentRow(db, workerAgentId);
      const input = {
        agent: worker,
        idle: {
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          turnEpoch: 3,
        },
      };

      // The reminder insert fails after the counter charge and the marker
      // stamp ran in its transaction.
      await pglite.exec(`
        CREATE FUNCTION reject_incomplete_todos_nudge() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected reminder insert failure'; END; $$;
        CREATE TRIGGER reject_incomplete_todos_nudge BEFORE INSERT ON pending_agent_inputs
          FOR EACH ROW WHEN (NEW.kind = 'incomplete_todos_nudge')
          EXECUTE FUNCTION reject_incomplete_todos_nudge();
      `);
      await expect(maybeQueueIncompleteTodosNudge(db, input)).rejects.toMatchObject({
        cause: { message: "injected reminder insert failure" },
      });
      const rolledBack = await agentRow(db, workerAgentId);
      expect(rolledBack.systemInputCount).toBe(worker.systemInputCount);
      expect(rolledBack.idleTodosNudgeKey).toBeNull();
      await pglite.exec(
        "DROP TRIGGER reject_incomplete_todos_nudge ON pending_agent_inputs; DROP FUNCTION reject_incomplete_todos_nudge();",
      );

      // A paused task leaves the Idle unsettled for the sweep after resume.
      const [owner] = await db
        .select({ by: tasks.createdBy })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: must(owner, "task").by })
        .where(eq(taskStates.taskId, taskId));
      expect(await maybeQueueIncompleteTodosNudge(db, input)).toBe("deferred");
      const paused = await agentRow(db, workerAgentId);
      expect(paused.systemInputCount).toBe(worker.systemInputCount);
      expect(paused.idleTodosNudgeKey).toBeNull();
      await db
        .update(taskStates)
        .set({ pausedAt: null, pausedBy: null })
        .where(eq(taskStates.taskId, taskId));

      expect(await maybeQueueIncompleteTodosNudge(db, input)).toBe("queued");
      // The queued reminder itself defers a repeat until it is consumed.
      expect(await maybeQueueIncompleteTodosNudge(db, input)).toBe("deferred");
      await db
        .delete(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, workerAgentId));
      expect(await maybeQueueIncompleteTodosNudge(db, input)).toBe("held");
      expect(await reminderRows(db, workerAgentId)).toHaveLength(0);
      expect((await agentRow(db, workerAgentId)).systemInputCount).toBe(
        worker.systemInputCount + 1,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  /** Leave the worker idle-rested (`idle_ttl` stop, process gone) after its turn `turnEpoch`. */
  async function restAfterIdle(db: TestDb, agentId: number, turnEpoch: number) {
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        turnEpoch,
        sessionId: "rested-session",
        intentionalStopAt: new Date(Date.now() - 60_000),
        stopReason: "idle_ttl",
        runtimeObservedState: "unknown",
        runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        runtimeObservedTurnEpoch: null,
        runtimeObservedAt: new Date(Date.now() - IDLE_TODOS_NUDGE_GRACE_MS - 5_000),
      })
      .where(eq(agents.id, agentId));
  }

  async function spawnOwners(db: TestDb, agentId: number) {
    return (
      await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(agentId)))
    ).filter((effect) => ["agent_spawn_request", "runtime_spawn"].includes(effect.effectKind));
  }

  it("wakes an idle-rested agent whose last Idle was never settled with one unbound reminder", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await restAfterIdle(db, workerAgentId, 4);
      const before = await agentRow(db, workerAgentId);

      const probe = await slotReleasePass(db, runtimeId, afterGrace());
      expect(probe.strandedIdleTodos).toBe(true);
      const rows = await reminderRows(db, workerAgentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.dispatchGuard).toMatchObject({
        kind: "nudge",
        nudgeKind: "incomplete_todos_nudge",
      });
      expect(rows[0]?.dispatchGuard).not.toHaveProperty("idle");
      const settled = await agentRow(db, workerAgentId);
      expect(settled.idleTodosNudgeKey).toBe(`0:${before.turnIncarnationId ?? ""}:4`);
      expect(settled.systemInputCount).toBe(before.systemInputCount + 1);
      // The free rest wake hands off the stop and starts a successor; the
      // reminder stays unclaimed until that successor's AgentSpawned commits.
      expect(settled).toMatchObject({ intentionalStopAt: null, stopReason: null });
      expect(settled.turnIncarnationId).not.toBe(before.turnIncarnationId);
      expect(rows[0]).toMatchObject({ sentSpawnIncarnationId: null, dispatchClaimedAt: null });
      expect((await spawnOwners(db, workerAgentId)).map((e) => e.effectKind)).toEqual([
        "runtime_spawn",
      ]);

      await slotReleasePass(db, runtimeId, afterGrace());
      expect(await reminderRows(db, workerAgentId)).toHaveLength(1);
      expect((await agentRow(db, workerAgentId)).systemInputCount).toBe(
        before.systemInputCount + 1,
      );
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a rested agent alone once its last Idle is settled or while its task is dormant", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await restAfterIdle(db, workerAgentId, 2);
      const rested = await agentRow(db, workerAgentId);
      await db
        .update(agents)
        .set({ idleTodosNudgeKey: `0:${rested.turnIncarnationId ?? ""}:2` })
        .where(eq(agents.id, workerAgentId));
      const settled = await slotReleasePass(db, runtimeId, afterGrace());
      expect(settled.strandedIdleTodos).toBe(false);
      expect(await reminderRows(db, workerAgentId)).toHaveLength(0);

      await db.update(agents).set({ idleTodosNudgeKey: null }).where(eq(agents.id, workerAgentId));
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "dormant" })
        .where(eq(taskStates.taskId, taskId));
      const dormant = await slotReleasePass(db, runtimeId, afterGrace());
      expect(dormant.strandedIdleTodos).toBe(false);
      expect(await reminderRows(db, workerAgentId)).toHaveLength(0);
      expect(await spawnOwners(db, workerAgentId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reminds an idle agent the runtime restart killed once auto-resume respawns it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, workerAgentId);
      await db
        .update(agents)
        .set({ state: "idle", pid: 99, sessionId: "restart-session" })
        .where(eq(agents.id, workerAgentId));
      const emit = async (signal: object) => {
        const current = await agentRow(db, workerAgentId);
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            agentId: String(workerAgentId),
            executionGeneration: current.executionGeneration,
            spawnIncarnationId: current.turnIncarnationId,
            ...signal,
          }),
          { ...fakeCtx(runtimeId), signalId: crypto.randomUUID() },
        );
        await flushBackgroundWork();
      };

      await handleRuntimeSocketClosed(runtimeId, authorities.get(runtimeId));
      await reconnectRuntime(db, runtimeId);
      // The restarted runtime has no process for the worker.
      await handleRuntimeSignal(activeAgentsFor(runtimeId, []), fakeCtx(runtimeId));
      expect((await agentRow(db, workerAgentId)).state).toBe("unknown");

      await resumeInterruptedAgents(db, { runtimeId, authority: authorities.get(runtimeId) });
      const respawned = await agentRow(db, workerAgentId);
      expect(respawned.turnIncarnationId).not.toBe(TEST_SPAWN_INCARNATION_ID);
      await emit({ type: "AgentSpawned", pid: 202 });
      await emit({ type: "AgentStateChanged", state: { newState: "idle" }, turnEpoch: 0 });

      const reminders = (
        await db.select().from(events).where(eq(events.agentId, workerAgentId))
      ).filter(
        (event) =>
          event.payload.type === "SystemInput" && event.payload.kind === "incomplete_todos_nudge",
      );
      expect(reminders).toHaveLength(1);
      expect((await agentRow(db, workerAgentId)).idleTodosNudgeKey).toBe(
        `0:${respawned.turnIncarnationId ?? ""}:0`,
      );
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
  /** The coordinator's live reminder decision for its Idle at `turnEpoch`. */
  async function liveCoordinatorReminder(
    db: TestDb,
    coordinatorAgentId: number,
    turnEpoch: number,
  ) {
    return maybeQueueIncompleteTodosNudge(db, {
      agent: await agentRow(db, coordinatorAgentId),
      idle: { executionGeneration: 0, spawnIncarnationId: TEST_SPAWN_INCARNATION_ID, turnEpoch },
    });
  }

  async function setWorker(
    db: TestDb,
    workerAgentId: number,
    set: Partial<typeof agents.$inferInsert>,
  ) {
    await db.update(agents).set(set).where(eq(agents.id, workerAgentId));
  }

  async function clearReminders(db: TestDb, agentId: number) {
    await db
      .delete(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, agentId),
          eq(pendingAgentInputs.kind, "incomplete_todos_nudge"),
        ),
      );
  }

  it("defers a coordinator's reminder through worker memory review and shutdown, then reminds (hub task 5)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, coordinatorAgentId, workerAgentId, taskId } =
        await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, coordinatorAgentId);
      const before = await agentRow(db, coordinatorAgentId);
      const expectWaiting = async (turnEpoch: number) => {
        await observeIdle(db, coordinatorAgentId, turnEpoch);
        expect(await liveCoordinatorReminder(db, coordinatorAgentId, turnEpoch)).toBe("deferred");
        expect((await slotReleasePass(db, runtimeId, afterGrace())).strandedIdleTodos).toBe(false);
        expect(await reminderRows(db, coordinatorAgentId)).toHaveLength(0);
        const row = await agentRow(db, coordinatorAgentId);
        expect(row.idleTodosNudgeKey).toBeNull();
        expect(row.systemInputCount).toBe(before.systemInputCount);
      };

      // stop_agent queued the worker's review.
      await setWorker(db, workerAgentId, { state: "idle", pid: 100, dreamingQueuedAt: new Date() });
      await expectWaiting(1);
      // The review runs: every coordinator Idle during it carries a new key.
      await setWorker(db, workerAgentId, {
        state: "working",
        dreamingQueuedAt: null,
        dreamingRequestedAt: new Date(),
        shutdownRequestedAt: new Date(),
      });
      await expectWaiting(2);
      await expectWaiting(3);
      // The review Idle cleared the marker and sent StopAgent; the process
      // has not exited yet.
      await setWorker(db, workerAgentId, {
        state: "idle",
        dreamingRequestedAt: null,
        lastDreamCompletedAt: new Date(),
      });
      await expectWaiting(4);

      // The worker exited: the scan settles the Idle the live path deferred.
      await setWorker(db, workerAgentId, { state: "unknown", pid: null });
      expect((await slotReleasePass(db, runtimeId, afterGrace())).strandedIdleTodos).toBe(true);
      expect(await reminderRows(db, coordinatorAgentId)).toHaveLength(1);
      expect((await agentRow(db, coordinatorAgentId)).idleTodosNudgeKey).toBe(
        `0:${TEST_SPAWN_INCARNATION_ID}:4`,
      );
      // And the live path reminds on the next Idle.
      await clearReminders(db, coordinatorAgentId);
      await observeIdle(db, coordinatorAgentId, 5);
      expect(await liveCoordinatorReminder(db, coordinatorAgentId, 5)).toBe("queued");
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("defers a coordinator's reminder while its own review dream is claimable in the deliverable review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, coordinatorAgentId, workerAgentId, taskId } =
        await setupConnectedRuntime(db);
      await addOpenTodo(db, taskId, coordinatorAgentId);
      const [task] = await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      const projectId = must(task, "task").projectId;
      await db.insert(artifacts).values({
        seq: 1000,
        id: ulid(),
        taskId,
        projectId,
        agentId: coordinatorAgentId,
        type: "commit",
        refData: { sha: "a".repeat(40), branch: "main" },
      });
      const submitted = await seedSubmittedResult(db, taskId, "Deliverable ready.");
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0],
      ).toMatchObject({ phase: "assess", assessMode: "deliverable" });
      // A live worker nobody stopped holds the review: the coordinator must act.
      await setWorker(db, workerAgentId, { state: "idle", pid: 100 });
      await observeIdle(db, coordinatorAgentId, 1);
      expect(await liveCoordinatorReminder(db, coordinatorAgentId, 1)).toBe("queued");
      await clearReminders(db, coordinatorAgentId);

      await setWorker(db, workerAgentId, { state: "unknown", pid: null });
      await observeIdle(db, coordinatorAgentId, 2);
      expect(await liveCoordinatorReminder(db, coordinatorAgentId, 2)).toBe("deferred");
      expect((await slotReleasePass(db, runtimeId, afterGrace())).strandedIdleTodos).toBe(false);
      expect(await reminderRows(db, coordinatorAgentId)).toHaveLength(0);

      // A running Result round holds the dream, so the reminder is not held for it.
      const roundId = ulid();
      await db.insert(validationRounds).values({
        id: roundId,
        projectId,
        taskId,
        targetKind: "result",
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        status: "running",
      });
      expect((await slotReleasePass(db, runtimeId, afterGrace())).strandedIdleTodos).toBe(true);
      expect(await reminderRows(db, coordinatorAgentId)).toHaveLength(1);
      await clearReminders(db, coordinatorAgentId);
      await db.delete(validationRounds).where(eq(validationRounds.id, roundId));

      // Quiescence never starts a conversation-retained task's review, so its
      // coordinator is reminded.
      const [policy] = await db
        .select({ retention: sql<string>`${tasks.executionPolicy}->>'retention'` })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      const originalRetention = must(policy, "policy").retention;
      const retention = (value: string) =>
        db
          .update(tasks)
          .set({
            executionPolicy: sql`jsonb_set(${tasks.executionPolicy}, '{retention}', ${JSON.stringify(value)}::jsonb)`,
          })
          .where(eq(tasks.id, taskId));
      expect(originalRetention).not.toBe("conversation");
      await observeIdle(db, coordinatorAgentId, 3);
      await retention("conversation");
      expect((await slotReleasePass(db, runtimeId, afterGrace())).strandedIdleTodos).toBe(true);
      expect(await reminderRows(db, coordinatorAgentId)).toHaveLength(1);
      await clearReminders(db, coordinatorAgentId);
      await retention(originalRetention);

      // The review is spent: the next Idle is reminded.
      await observeIdle(db, coordinatorAgentId, 4);
      expect(await liveCoordinatorReminder(db, coordinatorAgentId, 4)).toBe("deferred");
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, coordinatorAgentId));
      expect(await liveCoordinatorReminder(db, coordinatorAgentId, 4)).toBe("queued");
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("execution repository invalidation — socket-drop/reconnect fence", () => {
  it("keeps the invalidation removal through socket close and a live reconnect report", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      const [task] = await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      if (!task) throw new Error("task missing");
      await db
        .update(agents)
        .set({
          state: "working",
          pid: 4321,
          worktreePath: "/old/execution-worktree",
          executionProjectId: task.projectId,
          executionRepo: {
            kind: "git",
            projectId: task.projectId,
            repoUrl: "https://github.com/o/r",
            effectiveRepoUrl: "https://github.com/o/r",
            verifiedOwner: {
              provider: "github",
              forgeOrigin: "https://github.com",
              repositoryId: "123",
            },
            defaultBranch: "main",
            gitProvider: "github",
            readOnly: false,
          },
        })
        .where(eq(agents.id, workerAgentId));

      await invalidateAgentExecutionTargets(db, { executionProjectId: task.projectId });
      vi.mocked(sendRuntimeCommand).mockClear();

      // Exercise socket-close from a transient non-errored state too: the
      // durable marker, not the current state value, owns the fence.
      await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, workerAgentId));
      await handleRuntimeSocketClosed(runtimeId);
      const parked = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(parked).toMatchObject({
        state: "errored",
        pid: null,
        errorType: "execution_repo_invalidated",
        stopReason: "execution_repo_invalidated",
      });

      await reconnectRuntime(db, runtimeId);

      // A reconnect cannot adopt a process fenced by repository invalidation.
      await handleRuntimeSignal(
        activeAgentsFor(
          runtimeId,
          [
            {
              agentId: String(workerAgentId),
              state: "working",
              pid: 99,
              worktreePath: "/runtime-still-live-worktree",
            },
          ],
          1,
        ),
        fakeCtx(runtimeId),
      );

      // A buffered state signal covered by the snapshot high-water loses.
      await handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "working" },
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
        },
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();
      expect((await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0]).toMatchObject(
        {
          state: "errored",
          errorType: "execution_repo_invalidated",
        },
      );
      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      expect(row).toMatchObject({
        state: "errored",
        pid: null,
        errorType: "execution_repo_invalidated",
        stopReason: "execution_repo_invalidated",
      });
      expect(row?.worktreePath).toBe("/old/execution-worktree");
      expect(
        await db
          .select()
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.agentId, workerAgentId)),
      ).toMatchObject([{ runtimeId, scope: "agent" }]);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "StopAgent" ||
              command.type === "RemoveCheckout" ||
              command.type === "RemoveAgent" ||
              command.type === "SpawnAgent",
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not admit an older state signal without the repository-invalidation marker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      await db
        .update(agents)
        .set({
          executionGeneration: 2,
          state: "idle",
          pid: 777,
          errorType: null,
        })
        .where(eq(agents.id, workerAgentId));
      vi.mocked(sendRuntimeCommand).mockClear();

      await handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "working" },
        },
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();

      expect((await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0]).toMatchObject(
        { state: "idle", pid: 777, errorType: null },
      );
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not treat a newer-generation state signal as stoppable liveness evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      await db
        .update(agents)
        .set({
          executionGeneration: 1,
          state: "errored",
          pid: null,
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
        })
        .where(eq(agents.id, workerAgentId));
      vi.mocked(sendRuntimeCommand).mockClear();

      await handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          executionGeneration: 2,
          spawnIncarnationId: crypto.randomUUID(),
          state: { newState: "working" },
        },
        fakeCtx(runtimeId),
      );
      await flushBackgroundWork();

      expect((await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0]).toMatchObject(
        {
          executionGeneration: 1,
          state: "errored",
          pid: null,
          errorType: "execution_repo_invalidated",
        },
      );
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents absent-loop — defense-in-depth flag capture", () => {
  it("flags a `working` agent unknown+resumeNudgePending=true when it's simply absent from the reconnect snapshot (no prior socket-close)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await setupConnectedRuntime(db);
      // Still `working` — never went through handleRuntimeSocketClosed. No
      // sessionId (seedWorkflowWithTwoAgents leaves it NULL), so this row
      // can't be picked up as a resume candidate by the resumeInterruptedAgents
      // call this same handler makes afterward — isolates the absent-loop
      // flag-capture assertion from the respawn/nudge behavior (covered above).
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, workerAgentId));

      const signal: RuntimeSignal = activeAgentsFor(runtimeId, []);
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.state).toBe("unknown");
      expect(row?.resumeNudgePending).toBe(true);

      // Not a resume candidate (no sessionId) — no spawn, no nudge attempted.
      const nudgeRows = await pendingNudgeRowsFor(db, workerAgentId);
      expect(nudgeRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("validation input turn-start consumption", () => {
  it("deletes the exact claimed assignment through the runtime signal handler", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId, taskId } = await setupConnectedRuntime(db);
      const deliveryAttemptId = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id: "validation:signal-witness:assignment",
        taskId,
        targetAgentId: workerAgentId,
        notificationId: "validation:signal-witness:assignment",
        kind: "question",
        payload: "Review the plan",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      });
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "working" },
          startedDeliveryId: deliveryAttemptId,
        }),
        { ...fakeCtx(runtimeId), signalId: crypto.randomUUID() },
      );
      await flushBackgroundWork();
      const [row] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, "validation:signal-witness:assignment"));
      expect(row).toBeUndefined();
      expect(sendInputCommandsFor(workerAgentId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
