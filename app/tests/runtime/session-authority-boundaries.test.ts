import {
  seedVerifiedGitAgents,
  seedVerifiedGitTaskAgents,
  mockFixtureGitProbe,
} from "../helpers/verified-git-execution";
import { updateTaskPolicy } from "../helpers/fixtures";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { type RawData as WsRawData } from "ws";
import { beforeEach, describe, expect, it } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pollGuardrailEpisodes,
  roles,
  runtimes,
  pendingAgentInputs,
  validations,
  plans,
  taskStates,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import {
  resetRuntimeConnectionsForTests,
  type RuntimeSignalContext,
  authorityForRuntime,
  localReadySessions,
} from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSocketClosed, handleRuntimeSignal } from "@/server/runtime/signals";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { dispatchNextWorkerDreamWithRuntimeAuthority } from "@/server/engine/lifecycle";
import { endActivePollGuardrailEpisode } from "@/server/engine/poll-guardrails";
import { setTestDb } from "@/server/db/client";
import { trace } from "@opentelemetry/api";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must, waitFor } from "../helpers/assert";
import {
  createTestRuntime,
  seedWorkflowWithTwoAgents,
  connectTestRuntime,
} from "../helpers/runtime-fixtures";
import {
  signalEnvelope,
  testSignalContext,
  TEST_RUNTIME_INSTANCE_ID,
  identifiedRuntimeSignal,
  TEST_EXECUTION_IDENTITY,
  TEST_STREAM_EPOCH,
  testSignalId,
} from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import {
  makeGate,
  pauseBeforeFirstTransaction,
  type Gate,
  awaitGateBeforeSettle,
} from "../helpers/db-gate";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { claimEffects } from "@/server/task-state/effects/claim";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { handleRuntimeSpawnEffect } from "@/server/task-state/effects/runtime-spawn";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { flushBackgroundWork } from "@/server/engine/background";
import { failRunningValidationsForAgent } from "@/server/engine/validation";
import { mcpSubmitPlan, recordPlanApproval, releaseApprovedPlan } from "@/server/engine/plan";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import {
  buildMcpSession,
  mcpTaskState,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { readTaskStatus } from "../helpers/task-lifecycle";

describe("session-authority-windows", () => {
  /**
   * Replacement-during-await coverage for the four session-authority windows
   * fenced via `app/src/server/runtime/session-authority.ts`:
   *
   *   1. handshake role reconciliation (`reconcileRoleAdapters`)
   *   2. exact reconnect reservation and physical child launch: replacement
   *      before the handler and after its dispatch mark, without stale compensation
   *   3. downstream effects after an agent update (poll guardrails, dormancy
   *      wake, pending-input drain + SendInput)
   *   4. close/disconnect cleanup (`handleRuntimeSocketClosed`)
   *
   * Adversarial cases replace authority before the relevant transaction or at
   * its explicit postcommit/pre-send gate (`tests/helpers/db-gate.ts`), then
   * assert zero stale physical effects. Each window also
   * has a happy-path twin — a fence that refused everything would pass all the
   * adversarial cases and be worthless, so the twins are the real guard.
   *
   * Contexts pin `isSessionAuthoritative: () => true` so the in-memory early-out
   * cannot stand in for a missing durable fence.
   *
   * ## What this proves, and what it does not
   *
   * PGlite is one backend behind one connection and serializes transactions, so
   * these are **superseded-before-transaction re-read** proofs, not lock proofs.
   * No assertion here claims one transaction blocked another. The `FOR SHARE`
   * in `assertHeld` is exercised only as a re-read; proving it holds the
   * authority row against a concurrent replacement needs real Postgres — see
   * `tests/integrations/slack-lifecycle-lock.postgres.test.ts` for the opt-in
   * lane that would host it. Pause points are deliberately outside open
   * transactions, since pausing inside one deadlocks the single connection.
   */

  beforeEach(() => {
    resetRuntimeConnectionsForTests();
    process.env.VITEST = "true";
    process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
    process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  });

  const CLAUDE_OPUS = [
    { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
  ];

  function makeSpan() {
    return trace.getTracer("test").startSpan("test");
  }

  // ---------------------------------------------------------------------------
  // Real sockets — a stub never populates connectionIdBySocket, so every
  // expectedConnectionId comparison would fail and dispatch assertions would pass
  // vacuously. These tests observe frames that actually reached the wire.
  // ---------------------------------------------------------------------------

  interface LiveSocket {
    ws: WebSocket;
    connectionId: string;
    commands: { type: string; agentId?: string; text?: string }[];
  }

  async function connectSession(
    port: number,
    runtimeId: string,
    apiKey: string,
    reportSpawned = false,
  ): Promise<LiveSocket> {
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    let stateSequence = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    const commands: { type: string; agentId?: string; text?: string }[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    ws.on("message", (raw: WsRawData) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return;
      const command = parsed.data.command as { type: string; agentId?: string; text?: string };
      commands.push({
        type: command.type,
        ...(command.agentId ? { agentId: command.agentId } : {}),
        ...(command.text ? { text: command.text } : {}),
      });
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
      if (reportSpawned && parsed.data.command.type === "SpawnAgent") {
        const spawn = parsed.data.command;
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "AgentSpawned",
              agentId: spawn.agentId,
              executionGeneration: spawn.executionGeneration,
              spawnIncarnationId: spawn.spawnIncarnationId,
              turnEpoch: 0,
              pid: 4321,
              streamEpoch,
              stateSequence: ++stateSequence,
            }),
          ),
        );
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "AgentStateChanged",
              agentId: spawn.agentId,
              executionGeneration: spawn.executionGeneration,
              spawnIncarnationId: spawn.spawnIncarnationId,
              turnEpoch: 0,
              state: { newState: "working" },
              streamEpoch,
              stateSequence: ++stateSequence,
            }),
          ),
        );
      }
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          connectionId,
          runtimeId,
          apiKey,
          version: "test",
          capabilities: [],
          // Must advertise the model the seeded agents use, or respawn refuses
          // before any dispatch happens and the test proves nothing.
          availableAdapters: CLAUDE_OPUS,
        }),
      ),
    );
    if (reportSpawned) {
      await ws.waitForAdmission();
      const order = { streamEpoch, stateSequenceHighWater: 0 };
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "ActiveAgents",
            connectionId,
            ...order,
            snapshotDigest: activeAgentsSnapshotDigest([], order),
            agents: [],
          }),
        ),
      );
      await ws.waitForReady();
      expect(localReadySessions()).toContainEqual({
        runtimeId,
        connectionId,
        activeConnectionSeq: 1,
      });
    }
    return { ws, connectionId, commands };
  }

  async function waitForAuthority(db: TestDb, runtimeId: string, connectionId: string) {
    await waitFor(
      async () =>
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
          ?.activeConnectionId === connectionId,
      { message: `runtime never took authority for ${connectionId}` },
    );
  }

  /** Hand authority to a different session without opening a socket for it. */
  async function giveAuthorityToReplacement(db: TestDb, runtimeId: string): Promise<string> {
    const replacement = crypto.randomUUID();
    await db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: replacement })
      .where(eq(runtimes.id, runtimeId));
    return replacement;
  }

  async function seedRuntimeAndWorkflow(db: TestDb) {
    const accountId = crypto.randomUUID();
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: accountId,
      availableAdapters: CLAUDE_OPUS,
    });
    const seeded = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await db
      .update(runtimes)
      .set({ accountId: seeded.accountId })
      .where(eq(runtimes.id, runtimeId));
    return { runtimeId, apiKey, ...seeded };
  }

  /** Mark this runtime the live session and return its authority token. */
  async function takeAuthority(db: TestDb, runtimeId: string) {
    const connectionId = crypto.randomUUID();
    await db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: connectionId, activeConnectionSeq: 0 })
      .where(eq(runtimes.id, runtimeId));
    return { connectionId, authority: sessionAuthority(runtimeId, connectionId, 0) };
  }

  function ctxFor(runtimeId: string, connectionId: string): RuntimeSignalContext {
    return testSignalContext({
      runtimeId,
      connectionId,
      sessionAuthority: sessionAuthority(runtimeId, connectionId, 0),
      isSessionAuthoritative: () => true,
    });
  }

  // ===========================================================================
  // Window 1 — handshake role reconciliation
  // ===========================================================================

  /**
   * `reconcileRoleAdapters` only runs on the first-ever handshake globally
   * (`connectedAt IS NULL` everywhere), so these seed a pristine runtime and a
   * role whose configured model the handshake will not advertise.
   */
  async function seedFirstHandshakeFixture(db: TestDb) {
    const seeded = await seedRuntimeAndWorkflow(db);
    await db
      .update(runtimes)
      .set({ connectedAt: null, status: "disconnected", activeConnectionId: null })
      .where(eq(runtimes.id, seeded.runtimeId));
    // Every seeded role is claude/sonnet; the handshake advertises only opus, so
    // reconciliation must rewrite each role's model.
    const roleRows = await db.select({ id: roles.id, agent: roles.agent }).from(roles);
    return { ...seeded, roleRows };
  }

  function handshakePayload(runtimeId: string, apiKey: string, connectionId: string) {
    return {
      type: "Handshake" as const,
      store: { encrypted: false, tokenKid: null },
      instanceId: TEST_RUNTIME_INSTANCE_ID,
      connectionId,
      runtimeId,
      apiKey,
      version: "test",
      capabilities: [],
      availableAdapters: CLAUDE_OPUS,
    };
  }

  describe("window 1 — handshake role reconciliation", () => {
    it("changes no role when replacement wins before the reconciliation transaction", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId, apiKey, roleRows } = await seedFirstHandshakeFixture(db);
        const connectionId = crypto.randomUUID();
        const gate = makeGate();

        // Post-install role work uses the main getter, not the admission handle.
        setTestDb(pauseBeforeFirstTransaction(db, gate));
        const handshake = handleHandshakeSignal(
          db,
          handshakePayload(runtimeId, apiKey, connectionId),
          ctxFor(runtimeId, connectionId),
          makeSpan(),
        );

        await waitFor(() => gate.wasReached(), {
          timeout: 2_000,
          message: "role reconciliation never reached its fenced transaction",
        });
        setTestDb(db);
        await giveAuthorityToReplacement(db, runtimeId);
        gate.release();
        await handshake;

        expect(gate.wasReached()).toBe(true);
        const after = await db.select({ id: roles.id, agent: roles.agent }).from(roles);
        expect(after).toEqual(roleRows);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("reconciles roles normally while the handshaking session keeps authority", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId, apiKey } = await seedFirstHandshakeFixture(db);
        const connectionId = crypto.randomUUID();

        await handleHandshakeSignal(
          db,
          handshakePayload(runtimeId, apiKey, connectionId),
          ctxFor(runtimeId, connectionId),
          makeSpan(),
        );

        const after = await db.select({ agent: roles.agent }).from(roles);
        expect(after.length).toBeGreaterThan(0);
        for (const row of after) expect(row.agent.model).toBe("opus");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  // ===========================================================================
  // Window 2 — auto-resume after the restart claim
  // ===========================================================================

  async function makeResumable(
    db: TestDb,
    fixture: Awaited<ReturnType<typeof seedRuntimeAndWorkflow>>,
  ) {
    const agentId = fixture.workerAgentId;
    await seedVerifiedGitAgents(db, fixture, [agentId]);
    await mockFixtureGitProbe();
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
        sessionId: "sess-window-2",
      })
      .where(eq(agents.id, agentId));
  }

  describe("window 2 — auto-resume after the restart claim", () => {
    // The request reserves identity; the claimed child owns physical launch and socket fencing.
    async function claimedReconnect(db: TestDb, port: number) {
      const fixture = await seedRuntimeAndWorkflow(db);
      const { runtimeId, apiKey, workerAgentId } = fixture;
      await makeResumable(db, fixture);
      const session = await connectSession(port, runtimeId, apiKey);
      await session.ws.waitForAdmission();
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!agent) throw new Error("worker missing");
      const parent = await armAgentSpawnRepairInTransaction(db, {
        taskId: agent.taskId,
        agentId: workerAgentId,
        executionGeneration: agent.executionGeneration,
        purpose: "runtime_reconnect",
        restartBudget: "none",
      });
      if (!parent) throw new Error("reconnect request missing");
      await runEffectSweep(db, {
        effectIds: [parent.effectId],
        kinds: ["agent_spawn_request"],
        limit: 1,
      });
      const owners = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, agent.taskId));
      const request = owners.find((row) => row.id === parent.effectId);
      const children = owners.filter((row) => row.effectKind === "runtime_spawn");
      expect(request).toMatchObject({ state: "succeeded", attemptState: "acked" });
      expect(children).toHaveLength(1);
      const child = children[0];
      if (!child) throw new Error("spawn child missing");
      expect(request?.result).toMatchObject({ childEffectId: child.id });
      expect(child).toMatchObject({
        state: "pending",
        attempts: 0,
        agentId: String(workerAgentId),
        executionGeneration: agent.executionGeneration,
      });
      const [reserved] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(reserved).toMatchObject({
        state: "unknown",
        pid: null,
        turnIncarnationId: child.spawnIncarnationId,
      });
      const order = { streamEpoch: crypto.randomUUID(), stateSequenceHighWater: 0 };
      session.ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "ActiveAgents",
            connectionId: session.connectionId,
            ...order,
            snapshotDigest: activeAgentsSnapshotDigest([], order),
            agents: [],
          }),
        ),
      );
      await session.ws.waitForReady();
      expect(localReadySessions()).toContainEqual({
        runtimeId,
        connectionId: session.connectionId,
        activeConnectionSeq: 1,
      });
      const [claimed] = await claimEffects(db, {
        effectIds: [child.id],
        kinds: ["runtime_spawn"],
        limit: 1,
      });
      if (!claimed) throw new Error("exact child was not claimable");
      expect(session.commands.filter((command) => command.type === "SpawnAgent")).toHaveLength(0);
      return { runtimeId, workerAgentId, session, request, child: claimed, reserved };
    }

    it.each(["before handler (durable/local mismatch)", "after dispatch mark"] as const)(
      "fences exact reserved reconnect launch: %s",
      async (cut) => {
        const { db, pglite } = await createTestDatabase();
        const { port, close } = await startRuntimeWsTestServer();
        try {
          const f = await claimedReconnect(db, port);
          if (cut !== "after dispatch mark") await giveAuthorityToReplacement(db, f.runtimeId);
          let classified: Awaited<ReturnType<typeof handleRuntimeSpawnEffect>> | undefined;
          const gate = makeGate();
          const dispatch = runEffectSweep(db, {
            claimedEffects: [f.child],
            handlers: {
              ...EFFECT_HANDLERS,
              runtime_spawn: async (effect, context) => {
                classified = await handleRuntimeSpawnEffect(db, effect, context);
                return classified;
              },
            },
            ...(cut === "after dispatch mark"
              ? {
                  afterRuntimeDispatchMarked: async () => {
                    gate.arrive();
                    await gate.released;
                  },
                }
              : {}),
          });
          if (cut === "after dispatch mark") {
            await awaitGateBeforeSettle(gate, dispatch, "exact child dispatch marker");
            await giveAuthorityToReplacement(db, f.runtimeId);
            gate.release();
          }
          await dispatch;
          expect(classified).toMatchObject({ outcome: "retryable" });
          const [after] = await db.select().from(agents).where(eq(agents.id, f.workerAgentId));
          expect(after).toMatchObject({
            state: "unknown",
            pid: null,
            errorType: null,
            executionGeneration: f.child.executionGeneration,
            turnIncarnationId: f.child.spawnIncarnationId,
          });
          if (cut !== "after dispatch mark")
            expect(after?.promptSnapshot).toBe(f.reserved?.promptSnapshot);
          expect(
            f.session.commands.filter((command) => command.type === "SpawnAgent"),
          ).toHaveLength(0);
          const owners = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, f.child.taskId));
          expect(
            owners.filter((owner) => owner.effectKind === "runtime_spawn").map((owner) => owner.id),
          ).toEqual([f.child.id]);
          expect(owners.find((owner) => owner.id === f.child.id)).toMatchObject({
            state: "pending",
            retryAttempts: 1,
            executionGeneration: f.child.executionGeneration,
            spawnIncarnationId: f.child.spawnIncarnationId,
          });
          f.session.ws.terminate();
        } finally {
          await close();
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("respawns and dispatches SpawnAgent while the session keeps authority", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      try {
        const fixture = await seedRuntimeAndWorkflow(db);
        const { runtimeId, apiKey, workerAgentId } = fixture;
        await makeResumable(db, fixture);
        const session = await connectSession(port, runtimeId, apiKey, true);
        await waitForAuthority(db, runtimeId, session.connectionId);
        // Reconciliation alone must arm the recovery; drain only its durable work.
        await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
        await runEffectSweep(db, { kinds: ["runtime_spawn"], runtimeId });
        await waitFor(
          () =>
            session.commands.some(
              (c) => c.type === "SpawnAgent" && c.agentId === String(workerAgentId),
            ),
          {
            message: "SpawnAgent never reached the socket",
          },
        );
        await expect
          .poll(async () => {
            const [after] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
            return after?.state;
          })
          .toBe("working");
        expect(
          session.commands.filter(
            (command) => command.type === "SpawnAgent" && command.agentId === String(workerAgentId),
          ),
        ).toHaveLength(1);
        const [spawned] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
        expect(spawned?.pid).toBe(4321);
        session.ws.terminate();
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });

  // ===========================================================================
  // Window 3 — downstream effects after an agent update
  // ===========================================================================

  async function seedOpenGuardrailEpisode(db: TestDb, agentId: number, taskId: string) {
    const id = ulid();
    const now = new Date();
    await db.insert(pollGuardrailEpisodes).values({
      id,
      agentId,
      taskId,
      audience: "worker",
      turnIncarnationId: ulid(),
      turnEpoch: 1,
      settingsSnapshot: {
        version: 1,
        revision: 0,
        mode: "nudge_then_interrupt",
        audienceMask: 63,
        windowMs: 60_000,
        nudgeThreshold: 6,
        interruptThreshold: 8,
        interruptDelayMs: 500,
      },
      firstPollAt: now,
      lastPollAt: now,
      consecutivePolls: 1,
      actions: {},
    });
    return id;
  }

  describe("window 3 — downstream effects after an agent update", () => {
    it("ends no guardrail episode when replacement wins before the fenced update", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId, workerAgentId, taskId } = await seedRuntimeAndWorkflow(db);
        const { authority } = await takeAuthority(db, runtimeId);
        const episodeId = await seedOpenGuardrailEpisode(db, workerAgentId, taskId);

        const gate = makeGate();
        const ending = endActivePollGuardrailEpisode(
          pauseBeforeFirstTransaction(db, gate),
          workerAgentId,
          "agent_stopped",
          authority,
        );

        await waitFor(() => gate.wasReached(), {
          timeout: 2_000,
          message: "guardrail completion never reached its fenced transaction",
        });
        await giveAuthorityToReplacement(db, runtimeId);
        gate.release();
        await ending;

        expect(gate.wasReached()).toBe(true);
        const row = must(
          (
            await db
              .select()
              .from(pollGuardrailEpisodes)
              .where(eq(pollGuardrailEpisodes.id, episodeId))
              .limit(1)
          )[0],
          "episode",
        );
        expect(row.endedAt).toBeNull();
        expect(row.endReason).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("ends the guardrail episode while the session keeps authority", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { runtimeId, workerAgentId, taskId } = await seedRuntimeAndWorkflow(db);
        const { authority } = await takeAuthority(db, runtimeId);
        const episodeId = await seedOpenGuardrailEpisode(db, workerAgentId, taskId);

        await endActivePollGuardrailEpisode(db, workerAgentId, "agent_stopped", authority);

        const row = must(
          (
            await db
              .select()
              .from(pollGuardrailEpisodes)
              .where(eq(pollGuardrailEpisodes.id, episodeId))
              .limit(1)
          )[0],
          "episode",
        );
        expect(row.endedAt).not.toBeNull();
        expect(row.endReason).toBe("agent_stopped");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    /** Create a lifecycle-owned dormant episode with no live process left to stop. */
  });

  // ===========================================================================
  // Window 4 — close/disconnect cleanup
  // ===========================================================================

  /**
   * The regression this pins: A's close handler must not tear down state that
   * B — a fully handshaked replacement — now owns. Two gates, because the
   * handler's `agents` writes come first and its `runtimes` write comes last.
   */
  describe("window 4 — close/disconnect cleanup", () => {
    async function closeFixture(db: TestDb, port: number) {
      const { runtimeId, apiKey, workerAgentId, taskId } = await seedRuntimeAndWorkflow(db);
      await db
        .update(agents)
        .set({ state: "working", pid: 4242 })
        .where(eq(agents.id, workerAgentId));
      const sessionA = await connectSession(port, runtimeId, apiKey);
      await waitForAuthority(db, runtimeId, sessionA.connectionId);
      return { runtimeId, apiKey, workerAgentId, taskId, sessionA };
    }

    it("parks no agent, appends no event and dispatches no dream after B wins before the park", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      const peers: WebSocket[] = [];
      try {
        const { runtimeId, apiKey, workerAgentId, taskId, sessionA } = await closeFixture(db, port);
        peers.push(sessionA.ws);
        const before = must(
          (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
          "worker",
        );

        const gate: Gate = makeGate();
        // Close cleanup first fences its in-memory effects and live-agent read;
        // pause before the first owner-row park transaction.
        setTestDb(pauseBeforeFirstTransaction(db, gate, { skip: 2 }));
        const cleanup = handleRuntimeSocketClosed(
          runtimeId,
          sessionAuthority(runtimeId, sessionA.connectionId, 1),
        );

        await waitFor(() => gate.wasReached(), {
          timeout: 2_000,
          message: "close cleanup never reached its agent-park transaction",
        });
        setTestDb(db);
        const sessionB = await connectSession(port, runtimeId, apiKey);
        peers.push(sessionB.ws);
        await waitForAuthority(db, runtimeId, sessionB.connectionId);
        gate.release();
        await cleanup;

        expect(gate.wasReached()).toBe(true);
        const after = must(
          (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
          "worker",
        );
        expect(after.state).toBe(before.state);
        expect(after.pid).toBe(before.pid);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, taskId), eq(events.eventType, "AgentLifecycleDisconnected")),
            ),
        ).toHaveLength(0);
        sessionA.ws.terminate();
        sessionB.ws.terminate();
      } finally {
        setTestDb(db);
        for (const peer of peers) peer.terminate();
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves the runtime connected under B's connection id", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      const peers: WebSocket[] = [];
      try {
        // No agents: after the in-memory-effects and live-agent-read fences, the
        // third transaction is exactly the final runtime clear under test.
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
          availableAdapters: CLAUDE_OPUS,
        });
        const sessionA = await connectSession(port, runtimeId, apiKey);
        await waitForAuthority(db, runtimeId, sessionA.connectionId);
        peers.push(sessionA.ws);

        const gate: Gate = makeGate();
        setTestDb(pauseBeforeFirstTransaction(db, gate, { skip: 2 }));
        const cleanup = handleRuntimeSocketClosed(
          runtimeId,
          sessionAuthority(runtimeId, sessionA.connectionId, 1),
        );

        await waitFor(() => gate.wasReached(), {
          timeout: 2_000,
          message: "close cleanup never reached its final runtime-clear transaction",
        });
        setTestDb(db);
        const sessionB = await connectSession(port, runtimeId, apiKey);
        peers.push(sessionB.ws);
        await waitForAuthority(db, runtimeId, sessionB.connectionId);
        gate.release();
        await cleanup;

        expect(gate.wasReached()).toBe(true);
        const row = must(
          (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
          "runtime",
        );
        // A's disconnect write must not have cleared B's live session.
        expect(row.status).toBe("connected");
        expect(row.activeConnectionId).toBe(sessionB.connectionId);
        sessionA.ws.terminate();
        sessionB.ws.terminate();
      } finally {
        setTestDb(db);
        for (const peer of peers) peer.terminate();
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("parks agents, appends the event and disconnects the runtime when authority is still held", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      try {
        const { runtimeId, workerAgentId, taskId, sessionA } = await closeFixture(db, port);

        await handleRuntimeSocketClosed(
          runtimeId,
          sessionAuthority(runtimeId, sessionA.connectionId, 1),
        );

        const after = must(
          (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0],
          "worker",
        );
        expect(after.state).toBe("unknown");
        expect(after.pid).toBeNull();
        expect(after.resumeNudgePending).toBe(true);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, taskId), eq(events.eventType, "AgentLifecycleDisconnected")),
            ),
        ).not.toHaveLength(0);
        const row = must(
          (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0],
          "runtime",
        );
        expect(row.status).toBe("disconnected");
        expect(row.activeConnectionId).toBeNull();
        sessionA.ws.terminate();
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("session-authority-signal-boundaries", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
    resetRuntimeConnectionsForTests();
  });

  const CLAUDE_OPUS = [
    { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
  ];

  async function installAuthority(db: TestDb, runtimeId: string, signalSequence: number) {
    const connectionId = crypto.randomUUID();
    await db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: connectionId, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    return {
      connectionId,
      ctx: testSignalContext({
        runtimeId,
        connectionId,
        sessionAuthority: sessionAuthority(runtimeId, connectionId, 1),
        signalId: testSignalId(signalSequence),
        // Correctness must come from the durable boundary, not this promptness hint.
        isSessionAuthoritative: () => true,
      }),
    };
  }

  async function runInputSentScenario(takeOver: boolean, afterCommit = false) {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
        executionIdentity: TEST_EXECUTION_IDENTITY,
      });
      const { connectionId, ctx } = await installAuthority(db, runtimeId, takeOver ? 301 : 302);
      const triggeringEventId = ulid();
      await db.insert(events).values({
        id: triggeringEventId,
        taskId,
        agentId: coordinatorAgentId,
        eventType: "UserChat",
        source: "user",
        payload: {
          type: "UserChat",
          userId: "test-user",
          text: "please acknowledge this",
        },
      });
      const pendingInputId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingInputId,
        taskId,
        targetAgentId: coordinatorAgentId,
        payload: "please acknowledge this",
        kind: "review_notice",
        triggeringEventId,
      });

      const signal = identifiedRuntimeSignal({
        type: "InputSent" as const,
        agentId: String(coordinatorAgentId),
        executionGeneration: 0,
        text: "please acknowledge this",
        timestamp: new Date().toISOString(),
        triggeringEventId,
      });

      if (takeOver) {
        const gate = makeGate();
        // Receipt, InputSent event and acknowledgement projections share one
        // authority transaction. Supersede before that transaction acquires its gate.
        setTestDb(pauseBeforeFirstTransaction(db, gate));
        const handling = handleRuntimeSignal(signal, ctx);
        await waitFor(() => gate.wasReached(), {
          timeout: 2_000,
          message: "InputSent never reached its receipt authority boundary",
        });
        setTestDb(db);
        await db
          .update(runtimes)
          .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
          .where(and(eq(runtimes.id, runtimeId), eq(runtimes.activeConnectionId, connectionId)));
        gate.release();
        await handling;
      } else {
        const outcome = await handleRuntimeSignal(signal, {
          ...ctx,
          deferReceiptEffects: afterCommit,
        });
        if (afterCommit) {
          expect(outcome.ack).toBe("completed");
          expect(outcome.ackAt).toBe("commit");
          await db
            .update(runtimes)
            .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
            .where(eq(runtimes.id, runtimeId));
          await outcome.effects?.();
        }
      }

      const accepted = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.eventType, "InputSent")));
      return { accepted };
    } finally {
      setTestDb(db);
      await destroyTestDatabase(pglite);
    }
  }

  interface LiveRuntime {
    ws: WebSocket;
    connectionId: string;
    commands: string[];
  }

  async function connectRuntime(
    port: number,
    runtimeId: string,
    apiKey: string,
  ): Promise<LiveRuntime> {
    const connectionId = crypto.randomUUID();
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    const commands: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (raw: WsRawData) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return;
      commands.push(parsed.data.command.type);
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          connectionId,
          runtimeId,
          apiKey,
          version: "test",
          availableAdapters: CLAUDE_OPUS,
          capabilities: [],
        }),
      ),
    );
    return { ws, connectionId, commands };
  }

  async function waitForAuthority(db: TestDb, runtimeId: string, connectionId: string) {
    await waitFor(
      async () =>
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
          ?.activeConnectionId === connectionId,
      { timeout: 2_000, message: `runtime never installed authority ${connectionId}` },
    );
  }

  async function runAgentExitedScenario(takeOver: boolean) {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    try {
      const ownerId = crypto.randomUUID();
      const runtimeA = await createTestRuntime(db, {
        accountId: ownerId,
        availableAdapters: CLAUDE_OPUS,
      });
      const runtimeB = await createTestRuntime(db, {
        accountId: ownerId,
        availableAdapters: CLAUDE_OPUS,
      });
      const { coordinatorAgentId, workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        coordinatorRuntimeId: runtimeA.runtimeId,
        workerRuntimeId: runtimeB.runtimeId,
        executionIdentity: TEST_EXECUTION_IDENTITY,
      });
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(agents)
        .set({ state: "idle", pid: 4321, dreamingQueuedAt: new Date() })
        .where(eq(agents.id, workerAgentId));
      const validationId = crypto.randomUUID();
      await db.insert(validations).values({
        id: validationId,
        taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${taskId})`,
        number: 20001,
        kind: "result",
        status: "running",
        validatorAgentId: coordinatorAgentId,
        validatorExecutionGeneration: 0,
      });
      const sessionA = await connectRuntime(port, runtimeA.runtimeId, runtimeA.apiKey);
      const sessionB = await connectRuntime(port, runtimeB.runtimeId, runtimeB.apiKey);
      peers.push(sessionA.ws, sessionB.ws);
      await waitForAuthority(db, runtimeA.runtimeId, sessionA.connectionId);
      await waitForAuthority(db, runtimeB.runtimeId, sessionB.connectionId);
      await connectTestRuntime(db, runtimeB.runtimeId);
      await setRuntimeStateStream(db, runtimeA.runtimeId, {
        epoch: TEST_STREAM_EPOCH,
        sequence: 0,
      });

      const ctx = testSignalContext({
        runtimeId: runtimeA.runtimeId,
        connectionId: sessionA.connectionId,
        sessionAuthority: sessionAuthority(runtimeA.runtimeId, sessionA.connectionId, 1),
        signalId: testSignalId(takeOver ? 303 : 304),
        isSessionAuthoritative: () => true,
      });
      const signal = identifiedRuntimeSignal({
        type: "AgentExited" as const,
        agentId: String(coordinatorAgentId),
        executionGeneration: 0,
        exitCode: 0,
        signal: null,
        exitReason: "stopped" as const,
      });

      if (takeOver) {
        const gate = makeGate();
        // Pause before the ordered receipt and owner transaction begins. A
        // takeover before admission makes the complete signal inert.
        setTestDb(pauseBeforeFirstTransaction(db, gate));
        const handling = handleRuntimeSignal(signal, ctx);
        await waitFor(() => gate.wasReached(), {
          timeout: 2_000,
          message: "AgentExited never reached its durable authority boundary",
        });
        setTestDb(db);
        await db
          .update(runtimes)
          .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
          .where(eq(runtimes.id, runtimeA.runtimeId));
        gate.release();
        await handling;
      } else {
        await handleRuntimeSignal(signal, ctx);
        await runEffectSweep(db, { kinds: ["db_repair"] });
        await drainPendingInputsForRuntime(db, runtimeB.runtimeId);
        await waitFor(() => sessionB.commands.includes("SendInput"), {
          timeout: 2_000,
          message: "queued dream never reached its target runtime",
        });
      }

      const [validation] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, validationId));
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      return { validation, worker, targetCommands: sessionB.commands };
    } finally {
      setTestDb(db);
      for (const peer of peers) peer.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  }

  describe("runtime signal downstream authority boundaries", () => {
    it("makes superseded InputSent acknowledgements inert and preserves the happy path", async () => {
      const superseded = await runInputSentScenario(true);
      expect(superseded.accepted).toHaveLength(0);

      // Happy-path twin: the same receipt must still acknowledge both projections.
      const authoritative = await runInputSentScenario(false);
      expect(authoritative.accepted).toHaveLength(1);

      // Takeover after receipt commit cannot revoke acknowledgements already
      // committed with the InputSent event, even if publication runs later.
      const committed = await runInputSentScenario(false, true);
      expect(committed.accepted).toHaveLength(1);
    });

    it("makes superseded AgentExited downstream work inert and preserves the happy path", async () => {
      const superseded = await runAgentExitedScenario(true);
      expect(superseded.validation?.status).toBe("running");
      expect(superseded.worker?.dreamingQueuedAt).toBeInstanceOf(Date);
      expect(superseded.worker?.dreamingRequestedAt).toBeNull();
      expect(superseded.targetCommands).not.toContain("SendInput");

      // Happy-path twin: validation recovery runs, and target-runtime authority
      // claims and dispatches the queued dream.
      const authoritative = await runAgentExitedScenario(false);
      expect(authoritative.validation?.status).toBe("errored");
      expect(authoritative.worker?.dreamingQueuedAt).toBeNull();
      expect(authoritative.worker?.dreamingRequestedAt).toBeInstanceOf(Date);
      expect(authoritative.targetCommands).toContain("SendInput");
    });
  });
});

describe("session-authority-post-boundary-tails", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
    resetRuntimeConnectionsForTests();
  });

  const CLAUDE_OPUS = [
    { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
  ];
  const COORDINATOR_INCARNATION_ID = "00000000-0000-4000-8000-000000000071";
  const WORKER_INCARNATION_ID = "00000000-0000-4000-8000-000000000072";

  type TwoAgentScaffold = ScaffoldResult & {
    coordinatorAgentId: number;
    workerAgentId: number;
  };

  async function scaffoldPlanningWorkflow(
    db: TestDb,
    opts: {
      coordinatorRuntimeId: string;
      workerRuntimeId: string;
      requirePlanApproval?: boolean;
    },
  ): Promise<TwoAgentScaffold> {
    const scaffold = await scaffoldTask(db, {
      taskStatus: "planning",
      requirePlanApproval: opts.requirePlanApproval ?? false,
      coordinatorState: "idle",
      workerState: "idle",
      withRuntime: {
        coordinatorRuntimeId: opts.coordinatorRuntimeId,
        workerRuntimeId: opts.workerRuntimeId,
      },
    });
    await seedVerifiedGitTaskAgents(db, scaffold);
    if (!scaffold.worker) throw new Error("expected worker");
    await db
      .update(agents)
      .set({
        pid: 1234,
        executionGeneration: 0,
        turnIncarnationId: COORDINATOR_INCARNATION_ID,
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    await db
      .update(agents)
      .set({ pid: 1235, executionGeneration: 0, turnIncarnationId: WORKER_INCARNATION_ID })
      .where(eq(agents.id, scaffold.worker.id));
    return {
      ...scaffold,
      coordinatorAgentId: scaffold.coordinator.id,
      workerAgentId: scaffold.worker.id,
    };
  }

  async function installHeldPlanValidation(
    db: TestDb,
    scaffold: TwoAgentScaffold,
  ): Promise<{ planId: string; validationId: string }> {
    await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
    await updateTaskPolicy(db, scaffold.taskId, {
      validationEffort: "light",
      requirePlanApproval: false,
    });
    const plan = await mcpSubmitPlan(
      db,
      buildMcpSession(scaffold, "coordinator", {
        taskState: mcpTaskState("planning"),
        validationEffort: "light",
      }),
      "held plan",
    );
    // The submission's own gate pass IS the held one. A validator agent admits a
    // single pass at a time, so asking for a second here is refused outright.
    const [validation] = await db
      .select({ id: validations.id })
      .from(validations)
      .where(
        and(
          eq(validations.taskId, scaffold.taskId),
          eq(validations.kind, "plan"),
          eq(validations.status, "running"),
        ),
      )
      .limit(1);
    return {
      planId: plan.planId,
      validationId: must(validation, "running plan validation").id,
    };
  }

  async function replaceAuthority(db: TestDb, runtimeId: string): Promise<string> {
    const connectionId = crypto.randomUUID();
    await db
      .update(runtimes)
      .set({ activeConnectionId: connectionId, activeConnectionSeq: 2 })
      .where(eq(runtimes.id, runtimeId));
    return connectionId;
  }

  interface RuntimePeer {
    ws: WebSocket;
    connectionId: string;
    activate?: () => Promise<void>;
    commands: { type: string; agentId?: string; deliveryAttemptId?: string; text?: string }[];
  }

  async function connectRuntime(
    port: number,
    runtimeId: string,
    apiKey: string,
    live?: {
      scaffold: TwoAgentScaffold;
      role: "worker" | "coordinator";
      streamEpoch?: string;
      deferSnapshot?: boolean;
    },
  ): Promise<RuntimePeer> {
    const connectionId = crypto.randomUUID();
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    const commands: RuntimePeer["commands"] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (raw: WsRawData) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return;
      const command = parsed.data.command as {
        type: string;
        agentId?: string;
        deliveryAttemptId?: string;
        text?: string;
      };
      commands.push({
        type: command.type,
        ...(command.agentId ? { agentId: command.agentId } : {}),
        ...(command.deliveryAttemptId ? { deliveryAttemptId: command.deliveryAttemptId } : {}),
        ...(command.text === undefined ? {} : { text: command.text }),
      });
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          connectionId,
          runtimeId,
          apiKey,
          version: "test",
          availableAdapters: CLAUDE_OPUS,
          capabilities: [],
        }),
      ),
    );
    let activate: RuntimePeer["activate"];
    if (live) {
      await ws.waitForAdmission();
      const worker = live.role === "worker";
      const snapshot = [
        {
          agentId: String(worker ? live.scaffold.workerAgentId : live.scaffold.coordinatorAgentId),
          executionGeneration: 0,
          spawnIncarnationId: worker ? WORKER_INCARNATION_ID : COORDINATOR_INCARNATION_ID,
          turnEpoch: 0,
          state: "idle" as const,
          pid: worker ? 1235 : 1234,
          worktreePath: worker ? "/w2" : "/w1",
        },
      ];
      const order = {
        streamEpoch: live.streamEpoch ?? crypto.randomUUID(),
        stateSequenceHighWater: 0,
      };
      activate = async () => {
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "ActiveAgents",
              connectionId,
              ...order,
              snapshotDigest: activeAgentsSnapshotDigest(snapshot, order),
              agents: snapshot,
            }),
          ),
        );
        await ws.waitForReady();
      };
      if (!live.deferSnapshot) await activate();
    }
    return { ws, connectionId, commands, ...(activate ? { activate } : {}) };
  }

  async function waitForAuthority(db: TestDb, runtimeId: string, connectionId: string) {
    await waitFor(
      async () =>
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0]
          ?.activeConnectionId === connectionId,
      { timeout: 2_000, message: `runtime never installed ${connectionId}` },
    );
  }

  async function terminatePeers(peers: WebSocket[]) {
    for (const peer of peers) peer.terminate();
    await waitFor(() => peers.every((peer) => peer.readyState === WebSocket.CLOSED), {
      timeout: 2_000,
      message: "runtime peers did not terminate",
    });
  }

  async function validationScenario(mode: "trigger-replaced" | "live" | "target-unavailable") {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    try {
      const ownerId = crypto.randomUUID();
      const runtimeA = await createTestRuntime(db, {
        accountId: ownerId,
        availableAdapters: CLAUDE_OPUS,
      });
      const runtimeB = await createTestRuntime(db, {
        accountId: ownerId,
        availableAdapters: CLAUDE_OPUS,
      });
      const seeded = await scaffoldPlanningWorkflow(db, {
        workerRuntimeId: runtimeA.runtimeId,
        coordinatorRuntimeId: runtimeB.runtimeId,
      });
      await db
        .update(runtimes)
        .set({ accountId: seeded.accountId })
        .where(eq(runtimes.accountId, ownerId));
      const baseline = new Date("2020-01-01T00:00:00.000Z");
      await db.update(tasks).set({ updatedAt: baseline }).where(eq(tasks.id, seeded.taskId));
      const sessionA = await connectRuntime(port, runtimeA.runtimeId, runtimeA.apiKey, {
        scaffold: seeded,
        role: "worker",
      });
      peers.push(sessionA.ws);
      await waitForAuthority(db, runtimeA.runtimeId, sessionA.connectionId);
      const sessionB =
        mode === "target-unavailable"
          ? null
          : await connectRuntime(port, runtimeB.runtimeId, runtimeB.apiKey, {
              scaffold: seeded,
              role: "coordinator",
            });
      if (sessionB) {
        peers.push(sessionB.ws);
        await waitForAuthority(db, runtimeB.runtimeId, sessionB.connectionId);
      }
      const { planId, validationId } = await installHeldPlanValidation(db, seeded);
      // The validator's assignment drains to runtime A after the submission
      // commits; let it land before counting the validation tail's sends.
      await waitFor(
        () =>
          sessionA.commands.some(
            (command) =>
              command.type === "SendInput" && command.agentId === String(seeded.workerAgentId),
          ),
        { timeout: 2_000, message: "validator assignment never reached runtime A" },
      );
      sessionA.commands.length = 0;
      if (sessionB) sessionB.commands.length = 0;
      const authority = sessionAuthority(runtimeA.runtimeId, sessionA.connectionId, 1);

      if (mode === "trigger-replaced") {
        const gate = makeGate();
        const failure = failRunningValidationsForAgent(
          db,
          seeded.workerAgentId,
          0,
          authority,
          false,
          undefined,
          undefined,
          {
            afterLifecycleCommit: async () => {
              gate.arrive();
              await gate.released;
            },
          },
        );
        await awaitGateBeforeSettle(
          gate,
          failure,
          "validation tail never reached its post-write authority boundary",
        );
        const replacementConnectionId = await replaceAuthority(db, runtimeA.runtimeId);
        gate.release();
        await failure;
        // The notice's frame is written; its ACK settles outside the pass.
        await flushBackgroundWork();
        const [staleValidation] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, validationId));
        const staleEvents = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ValidationErrored")));
        const [staleTask] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
        const [staleState] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, seeded.taskId));
        const [stalePlan] = await db.select().from(plans).where(eq(plans.id, planId));
        const staleRuntimeBCommands = [...(sessionB?.commands ?? [])];
        await failRunningValidationsForAgent(
          db,
          seeded.workerAgentId,
          0,
          sessionAuthority(runtimeA.runtimeId, replacementConnectionId, 2),
        );
        return {
          staleValidation,
          staleEvents,
          staleTask,
          staleState,
          stalePlan,
          staleRuntimeBCommands,
          coordinatorAgentId: seeded.coordinatorAgentId,
          validation: (
            await db.select().from(validations).where(eq(validations.id, validationId))
          )[0],
          validationEvents: await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ValidationErrored")),
            ),
          task: (await db.select().from(tasks).where(eq(tasks.id, seeded.taskId)))[0],
          taskStatus: await readTaskStatus(db, seeded.taskId),
          plan: (await db.select().from(plans).where(eq(plans.id, planId)))[0],
          runtimeACommands: sessionA.commands,
          runtimeBCommands: sessionB?.commands ?? [],
          queued: await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, seeded.coordinatorAgentId)),
          baseline,
        };
      } else {
        await failRunningValidationsForAgent(db, seeded.workerAgentId, 0, authority);
        await flushBackgroundWork();
      }

      const [validation] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, validationId));
      const validationEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ValidationErrored")));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      const [plan] = await db.select().from(plans).where(eq(plans.id, planId));
      const queued = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, seeded.coordinatorAgentId));
      return {
        staleValidation: undefined,
        staleEvents: undefined,
        staleTask: undefined,
        staleState: undefined,
        stalePlan: undefined,
        staleRuntimeBCommands: undefined,
        coordinatorAgentId: seeded.coordinatorAgentId,
        validation,
        validationEvents,
        task,
        taskStatus: await readTaskStatus(db, task?.id),
        plan,
        runtimeACommands: sessionA.commands,
        runtimeBCommands: sessionB?.commands ?? [],
        queued,
        baseline,
      };
    } finally {
      await terminatePeers(peers);
      await close();
      await destroyTestDatabase(pglite);
    }
  }

  async function planGatePublicationScenario(replaced: boolean) {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    let unsubscribe: () => void = () => undefined;
    try {
      const runtime = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: CLAUDE_OPUS,
      });
      const seeded = await scaffoldPlanningWorkflow(db, {
        workerRuntimeId: runtime.runtimeId,
        coordinatorRuntimeId: runtime.runtimeId,
        requirePlanApproval: true,
      });
      await db
        .update(runtimes)
        .set({ accountId: seeded.accountId })
        .where(eq(runtimes.id, runtime.runtimeId));
      const session = await connectRuntime(port, runtime.runtimeId, runtime.apiKey);
      peers.push(session.ws);
      await waitForAuthority(db, runtime.runtimeId, session.connectionId);
      const plan = await mcpSubmitPlan(
        db,
        buildMcpSession(seeded, "coordinator", {
          taskState: mcpTaskState("planning"),
          requirePlanApproval: true,
        }),
        "approved plan",
      );
      await recordPlanApproval(db, {
        taskId: seeded.taskId,
        planId: plan.planId,
        userId: seeded.userId,
      });
      session.commands.length = 0;
      const frames: string[] = [];
      const ui = {
        readyState: WebSocket.OPEN,
        send(data: string) {
          frames.push(data);
        },
      } as WebSocket;
      unsubscribe = registerUiTaskSubscriber(seeded.taskId, ui, "verbose", {
        membershipId: seeded.membershipId,
        accountId: seeded.accountId,
        userId: seeded.userId,
        projectId: seeded.projectId,
      });

      const gate = makeGate();
      // The release commit publishes before it returns; the next transaction
      // on this handle is the approval's background delivery.
      const gated = pauseBeforeFirstTransaction(db, gate, { armWhen: () => frames.length > 0 });
      const release = releaseApprovedPlan(gated, { taskId: seeded.taskId });
      await awaitGateBeforeSettle(
        gate,
        release.then(() => flushBackgroundWork()),
        "plan release never reached its background delivery",
      );
      const [afterRelease] = await db
        .select({ updatedAt: tasks.updatedAt })
        .from(tasks)
        .where(eq(tasks.id, seeded.taskId));
      const framesAtRelease = frames.length;
      if (replaced) await replaceAuthority(db, runtime.runtimeId);
      gate.release();
      await release;
      await flushBackgroundWork();

      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      const deliveredInputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, seeded.taskId),
            eq(pendingAgentInputs.notificationId, `plan-approval:${plan.planId}`),
          ),
        );
      return {
        task,
        deliveredInputs,
        frames,
        framesAtRelease,
        releasedUpdatedAt: must(afterRelease, "task after release").updatedAt,
      };
    } finally {
      unsubscribe();
      await terminatePeers(peers);
      await close();
      await destroyTestDatabase(pglite);
    }
  }

  async function dreamScenario(replaced: boolean) {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    const peers: WebSocket[] = [];
    let unsubscribe: () => void = () => undefined;
    try {
      const ownerId = crypto.randomUUID();
      const runtimeA = await createTestRuntime(db, {
        accountId: ownerId,
        availableAdapters: CLAUDE_OPUS,
      });
      const runtimeB = await createTestRuntime(db, {
        accountId: ownerId,
        availableAdapters: CLAUDE_OPUS,
      });
      const seeded = await seedWorkflowWithTwoAgents(db, {
        coordinatorRuntimeId: runtimeA.runtimeId,
        workerRuntimeId: runtimeB.runtimeId,
      });
      await db
        .update(runtimes)
        .set({ accountId: seeded.accountId })
        .where(eq(runtimes.accountId, ownerId));
      const queuedAt = new Date("2024-01-01T00:00:00.000Z");
      const baseline = new Date("2020-01-01T00:00:00.000Z");
      await db
        .update(agents)
        .set({
          state: "unknown",
          dreamingQueuedAt: null,
          dreamingRequestedAt: null,
          shutdownRequestedAt: null,
        })
        .where(eq(agents.id, seeded.coordinatorAgentId));
      await db
        .update(agents)
        .set({ state: "working", pid: 2222, dreamingQueuedAt: queuedAt })
        .where(eq(agents.id, seeded.workerAgentId));
      await db.update(tasks).set({ updatedAt: baseline }).where(eq(tasks.id, seeded.taskId));

      const sessionA = await connectRuntime(port, runtimeA.runtimeId, runtimeA.apiKey);
      const sessionB = await connectRuntime(port, runtimeB.runtimeId, runtimeB.apiKey);
      peers.push(sessionA.ws, sessionB.ws);
      await waitForAuthority(db, runtimeA.runtimeId, sessionA.connectionId);
      await waitForAuthority(db, runtimeB.runtimeId, sessionB.connectionId);
      const frames: string[] = [];
      const ui = {
        readyState: WebSocket.OPEN,
        send(data: string) {
          frames.push(data);
        },
      } as WebSocket;
      unsubscribe = registerUiTaskSubscriber(seeded.taskId, ui, "verbose", {
        membershipId: seeded.membershipId,
        accountId: seeded.accountId,
        userId: seeded.userId,
        projectId: seeded.projectId,
      });
      const triggerAuthority = sessionAuthority(runtimeA.runtimeId, sessionA.connectionId, 1);

      if (replaced) {
        const gate = makeGate();
        const dispatch = dispatchNextWorkerDreamWithRuntimeAuthority(
          pauseBeforeFirstTransaction(db, gate, { skip: 2 }),
          seeded.taskId,
          triggerAuthority,
        );
        await awaitGateBeforeSettle(
          gate,
          dispatch,
          "dream publication never reached its post-insert authority boundary",
        );
        const replacementB = await connectRuntime(port, runtimeB.runtimeId, runtimeB.apiKey);
        peers.push(replacementB.ws);
        await waitForAuthority(db, runtimeB.runtimeId, replacementB.connectionId);
        gate.release();
        await dispatch;
      } else {
        await dispatchNextWorkerDreamWithRuntimeAuthority(db, seeded.taskId, triggerAuthority);
        await drainPendingInputsForRuntime(db, runtimeB.runtimeId);
        await waitFor(() => sessionB.commands.some((command) => command.type === "SendInput"), {
          timeout: 2_000,
          message: "runtime B never received the dream prompt",
        });
      }

      const [worker] = await db.select().from(agents).where(eq(agents.id, seeded.workerAgentId));
      const dreamEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "AgentDreamingStarted")));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, seeded.workerAgentId));
      return {
        worker,
        dreamEvents,
        pending,
        task,
        frames,
        commands: [...sessionB.commands],
        baseline,

        targetAuthority: authorityForRuntime(runtimeB.runtimeId),
      };
    } finally {
      unsubscribe();
      await terminatePeers(peers);
      await close();
      await destroyTestDatabase(pglite);
    }
  }

  describe("post-boundary runtime authority tails", () => {
    it("fences Plan validator-loss tails and dispatches split-runtime recovery to coordinator runtime B", async () => {
      const stale = await validationScenario("trigger-replaced");
      expect(stale.staleValidation?.status).toBe("unavailable");
      expect(stale.staleEvents).toHaveLength(1);
      expect(stale.staleState).toMatchObject({ phase: "plan", outcome: null });
      expect(stale.stalePlan?.approvalStatus).toBe("pending");
      // The settlement commits before the trigger's authority boundary, so its
      // notice reaches the coordinator on runtime B; the fenced tail adds nothing.
      expect(stale.staleRuntimeBCommands).toEqual([
        expect.objectContaining({ type: "SendInput", agentId: String(stale.coordinatorAgentId) }),
      ]);
      expect(stale.runtimeACommands.some((command) => command.type === "SendInput")).toBe(false);
      expect(stale.validationEvents).toHaveLength(1);
      expect(stale.taskStatus).toBe("planning");
      expect(stale.plan?.approvalStatus).toBe("pending");
      expect(stale.runtimeBCommands).toEqual(stale.staleRuntimeBCommands);
      expect(stale.queued).toEqual([
        expect.objectContaining({
          notificationId: `validation-round:${stale.validation?.roundId}:settlement`,
          deliveryAttemptId: stale.staleRuntimeBCommands?.[0]?.deliveryAttemptId,
        }),
      ]);

      const live = await validationScenario("live");
      expect(live.validation?.status).toBe("unavailable");
      expect(live.validationEvents).toHaveLength(1);
      expect(live.task?.updatedAt.getTime()).toBeGreaterThan(live.baseline.getTime());
      expect(live.taskStatus).toBe("planning");
      expect(live.plan?.approvalStatus).toBe("pending");
      expect(live.runtimeACommands.some((command) => command.type === "SendInput")).toBe(false);
      expect(live.runtimeBCommands).toEqual([
        expect.objectContaining({ type: "SendInput", agentId: String(live.coordinatorAgentId) }),
      ]);
      expect(live.queued).toEqual([
        expect.objectContaining({
          notificationId: `validation-round:${live.validation?.roundId}:settlement`,
          deliveryAttemptId: live.runtimeBCommands[0]?.deliveryAttemptId,
        }),
      ]);

      const unavailable = await validationScenario("target-unavailable");
      expect(unavailable.validation?.status).toBe("unavailable");
      expect(unavailable.taskStatus).toBe("planning");
      expect(unavailable.plan?.approvalStatus).toBe("pending");
      expect(unavailable.runtimeACommands.some((command) => command.type === "SendInput")).toBe(
        false,
      );
      expect(unavailable.runtimeBCommands).toHaveLength(0);
      expect(unavailable.queued).toEqual([
        expect.objectContaining({
          notificationId: `validation-round:${unavailable.validation?.roundId}:settlement`,
        }),
      ]);
    });

    it("delivers the committed Plan approval wake exactly once to the replacement coordinator session", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      const peers: WebSocket[] = [];
      const gate = makeGate();
      let releaseAndDrain: Promise<void> | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        const ownerId = crypto.randomUUID();
        const runtimeA = await createTestRuntime(db, {
          accountId: ownerId,
          availableAdapters: CLAUDE_OPUS,
        });
        const runtimeB = await createTestRuntime(db, {
          accountId: ownerId,
          availableAdapters: CLAUDE_OPUS,
        });
        const seeded = await scaffoldPlanningWorkflow(db, {
          workerRuntimeId: runtimeA.runtimeId,
          coordinatorRuntimeId: runtimeB.runtimeId,
          requirePlanApproval: true,
        });
        await db
          .update(runtimes)
          .set({ accountId: seeded.accountId })
          .where(eq(runtimes.accountId, ownerId));
        const sessionA = await connectRuntime(port, runtimeA.runtimeId, runtimeA.apiKey, {
          scaffold: seeded,
          role: "worker",
        });
        const coordinatorProcess = {
          scaffold: seeded,
          role: "coordinator",
          streamEpoch: crypto.randomUUID(),
        } as const;
        const oldB = await connectRuntime(
          port,
          runtimeB.runtimeId,
          runtimeB.apiKey,
          coordinatorProcess,
        );
        peers.push(sessionA.ws, oldB.ws);
        await waitForAuthority(db, runtimeA.runtimeId, sessionA.connectionId);
        await waitForAuthority(db, runtimeB.runtimeId, oldB.connectionId);
        const plan = await mcpSubmitPlan(
          db,
          buildMcpSession(seeded, "coordinator", {
            taskState: mcpTaskState("planning"),
            requirePlanApproval: true,
          }),
          "held plan",
        );
        const planId = plan.planId;
        await recordPlanApproval(db, {
          taskId: seeded.taskId,
          planId,
          userId: seeded.userId,
        });
        sessionA.commands.length = 0;
        oldB.commands.length = 0;

        const frames: string[] = [];
        const ui = {
          readyState: WebSocket.OPEN,
          send(data: string) {
            frames.push(data);
          },
        } as WebSocket;
        unsubscribe = registerUiTaskSubscriber(seeded.taskId, ui, "verbose", {
          membershipId: seeded.membershipId,
          accountId: seeded.accountId,
          userId: seeded.userId,
          projectId: seeded.projectId,
        });
        // Pause the release's background dispatch after the release commit publishes.
        const gated = pauseBeforeFirstTransaction(db, gate, { armWhen: () => frames.length > 0 });
        releaseAndDrain = releaseApprovedPlan(gated, { taskId: seeded.taskId }).then(() =>
          flushBackgroundWork(),
        );
        await awaitGateBeforeSettle(gate, releaseAndDrain, "release did not reach its wake drain");
        const approvalInputs = () =>
          db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, seeded.coordinatorAgentId),
                eq(pendingAgentInputs.notificationId, `plan-approval:${planId}`),
              ),
            );
        expect(await readTaskStatus(db, seeded.taskId)).toBe("running");
        const reserved = await approvalInputs();
        expect(reserved).toHaveLength(1);
        const wake = must(reserved[0], "committed approval input");
        expect(wake).toMatchObject({ dispatchClaimedAt: null, deliveryAttemptId: null });
        expect(oldB.commands.filter((command) => command.type === "SendInput")).toHaveLength(0);

        const newB = await connectRuntime(port, runtimeB.runtimeId, runtimeB.apiKey, {
          ...coordinatorProcess,
          deferSnapshot: true,
        });
        peers.push(newB.ws);
        await waitForAuthority(db, runtimeB.runtimeId, newB.connectionId);
        expect(newB.connectionId).not.toBe(oldB.connectionId);
        expect(await approvalInputs()).toEqual([wake]);
        gate.release();
        await releaseAndDrain;
        await waitFor(() => newB.commands.some((command) => command.type === "SendInput"), {
          timeout: 2_000,
          message: "replacement B session never received the reserved approved-plan wake",
        });

        // The replacement's snapshot and another drain must not resend the claimed row.
        await must(newB.activate, "replacement snapshot")();
        await drainPendingInputsForRuntime(db, runtimeB.runtimeId);
        await flushBackgroundWork();
        const sends = newB.commands.filter((command) => command.type === "SendInput");
        expect(oldB.commands.filter((command) => command.type === "SendInput")).toHaveLength(0);
        expect(sessionA.commands.filter((command) => command.type === "SendInput")).toHaveLength(0);
        expect(sends).toHaveLength(1);
        const delivered = await approvalInputs();
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({
          id: wake.id,
          notificationId: wake.notificationId,
          payload: wake.payload,
          deliveryAttemptId: sends[0]?.deliveryAttemptId,
        });
        expect(delivered[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
        expect(sends[0]).toMatchObject({
          agentId: String(seeded.coordinatorAgentId),
          text: wake.payload,
        });
        expect(typeof sends[0]?.deliveryAttemptId).toBe("string");
      } finally {
        gate.release();
        await releaseAndDrain?.catch(() => undefined);
        unsubscribe?.();
        await terminatePeers(peers);
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    // Authority gates the durable writes, not publication of a committed fact.
    it("publishes the committed plan release and fences only its background delivery", async () => {
      const stale = await planGatePublicationScenario(true);
      expect(stale.deliveredInputs).toHaveLength(1);
      expect(stale.deliveredInputs[0]?.dispatchClaimedAt).toBeNull();
      expect(stale.framesAtRelease).toBeGreaterThan(0);
      expect(stale.task?.updatedAt.getTime()).toBe(stale.releasedUpdatedAt.getTime());

      const live = await planGatePublicationScenario(false);
      expect(live.deliveredInputs).toHaveLength(1);
      expect(live.deliveredInputs[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(live.framesAtRelease).toBeGreaterThan(0);
      expect(live.task?.updatedAt.getTime()).toBe(live.releasedUpdatedAt.getTime());
    });

    it("keeps B's dream retryable when B is replaced after event insert and publishes while live", async () => {
      const stale = await dreamScenario(true);
      expect(stale.dreamEvents).toHaveLength(1);
      expect(stale.frames.some((frame) => frame.includes("AgentDreamingStarted"))).toBe(false);
      expect(stale.task?.updatedAt.getTime()).toBe(stale.baseline.getTime());
      expect(stale.worker?.dreamingQueuedAt).toBeNull();
      expect(stale.worker?.dreamingRequestedAt).toBeInstanceOf(Date);
      expect(stale.worker?.shutdownRequestedAt).toBeInstanceOf(Date);
      expect(stale.pending).toMatchObject({
        dispatchClaimedAt: null,
        dispatchGuard: { kind: "dream" },
      });
      expect(
        stale.pending?.dispatchGuard?.kind === "dream"
          ? stale.pending.dispatchGuard.dreamingRequestedAt
          : null,
      ).toBe(stale.worker?.dreamingRequestedAt?.toISOString());
      expect(stale.commands.some((command) => command.type === "SendInput")).toBe(false);

      const live = await dreamScenario(false);
      expect(live.dreamEvents).toHaveLength(1);
      expect(live.frames.some((frame) => frame.includes("AgentDreamingStarted"))).toBe(true);
      expect(live.task?.updatedAt.getTime()).toBe(live.baseline.getTime());
      expect(live.worker?.dreamingQueuedAt).toBeNull();
      expect(live.worker?.dreamingRequestedAt).toBeInstanceOf(Date);
      expect(live.worker?.shutdownRequestedAt).toBeInstanceOf(Date);
      expect(live.commands.some((command) => command.type === "SendInput")).toBe(true);
      expect(live.pending?.dispatchClaimedAt).toBeInstanceOf(Date);
    });
  });
});
