import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { settleLostRuntimeCommands } from "@/server/engine/lost-runtime-commands";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { projects } from "@/server/db/schema";
import { ulid } from "ulid";
import {
  invalidationProgress,
  readInvalidatedSessionOwner,
} from "@/server/engine/agent-execution-repo";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import { connectTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import {
  TEST_STREAM_EPOCH,
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
} from "../helpers/runtime-signal";
/**
 * `invalidateAgentExecutionTargets` — what it GUARANTEES vs what it ATTEMPTS.
 *
 * The attach-a-repository confirmation dialog
 * (`project-settings-repository.tsx`) tells the user what happens to existing
 * agent sessions, so the copy has to match the two very different halves of
 * this function:
 *
 * - DURABLE, unconditional: the fenced `UPDATE ... RETURNING` that flips the
 *   row to `errored` / `execution_repo_invalidated` and bumps
 *   `executionGeneration`. This runs for every matching agent regardless of
 *   runtime state, and it is what makes the session unresumable forever.
 * - BEST EFFORT: `StopAgent` + `RemoveWorktree`. Both are skipped entirely
 *   when `isRuntimeConnected(agent.runtimeId)` is false, and even when the
 *   runtime IS connected both sends end in `.catch(() => undefined)`.
 *
 * So on a disconnected runtime the live process and its worktree survive the
 * call, and whether anything ever cleans them up depends on what the runtime
 * does next. The second describe block walks that: the `ActiveAgents` snapshot
 * a runtime sends right after `Handshake` (`runtime/src/ws_client/mod.rs`) does
 * re-issue teardown on all three reachable shapes — present-at-fenced-generation
 * and absent-from-snapshot (both via `refireExecutionInvalidationFence`), and
 * present-at-stale-generation (via the stale-incarnation branch). A runtime
 * that never reconnects runs none of this at all.
 *
 * This file is the contract the attach confirmation copy is written against.
 * The copy may state the fence as a guarantee; it may not state any guarantee
 * about the teardown, because the runtime may never reconnect.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  agents,
  runtimes,
  taskEffects,
  tasks,
  taskStates,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import type { RuntimeCommandBody, RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";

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
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  isRuntimeConnected,
  authorityForRuntime,
  CommandAckLostError,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import { handleRuntimeSignal } from "@/server/runtime/signals";

const SPAWN_INCARNATION_ID = "00000000-0000-4000-8000-000000000043";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
});

/** Commands actually put on the wire, as `{ type, agentId? }` pairs. */
function sentCommandTypes(): string[] {
  return vi.mocked(sendRuntimeCommand).mock.calls.map((c) => (c[1] as { type: string }).type);
}

/** Every command body sent, in order. */
function sentCommands(): RuntimeCommandBody[] {
  return vi.mocked(sendRuntimeCommand).mock.calls.map((c) => c[1]);
}

function fakeCtx(
  runtimeId: string,
  authority: NonNullable<ReturnType<typeof authorityForRuntime>>,
): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    connectionId: authority.connectionId,
    sessionAuthority: authority,
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called on ActiveAgents");
    },
  });
}

/** Drive the real reconnect reconcile the way the runtime does after Handshake. */
async function reconnectWithSnapshot(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  runtimeId: string,
  snapshot: Extract<RuntimeSignal, { type: "ActiveAgents" }>["agents"],
): Promise<void> {
  const authority = authorityForRuntime(runtimeId);
  if (!authority) throw new Error("missing stub runtime authority");
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
    })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  await handleRuntimeSignal(
    activeAgentsSignal(snapshot, authority.connectionId),
    fakeCtx(runtimeId, authority),
  );
}

async function seedProjectWithOneAgent(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
  const accountId = crypto.randomUUID();
  const { runtimeId } = await createTestRuntime(db, { accountId });
  const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
    executionIdentity: {
      executionGeneration: 0,
      spawnIncarnationId: SPAWN_INCARNATION_ID,
      turnEpoch: 0,
    },
  });
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (!task) throw new Error("task missing");
  const executionRepo: AgentExecutionRepo = {
    kind: "git",
    projectId: task.projectId,
    repoUrl: "https://github.com/o/r",
    effectiveRepoUrl: "https://github.com/o/r",
    verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "123" },
    defaultBranch: "main",
    gitProvider: "github",
    readOnly: false,
  };
  // Only the worker is scoped to the project — the coordinator stays out of
  // the invalidation set so an over-broad sweep would show up as extra sends.
  await db
    .update(agents)
    .set({ executionProjectId: task.projectId, executionRepo, state: "working", pid: 4242 })
    .where(eq(agents.id, workerAgentId));
  return { projectId: task.projectId, runtimeId, workerAgentId, coordinatorAgentId };
}

describe("invalidateAgentExecutionTargets — durable fence vs best-effort teardown", () => {
  it("still invalidates the row when the runtime is DISCONNECTED, but sends no StopAgent/RemoveWorktree", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, workerAgentId } = await seedProjectWithOneAgent(db);
      const before = (await db.select().from(agents).where(eq(agents.id, workerAgentId)))[0];
      if (!before) throw new Error("agent missing");

      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      // Durable half: the fence lands unconditionally.
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        state: "errored",
        stopReason: "execution_repo_invalidated",
        errorType: "execution_repo_invalidated",
        pid: null,
      });
      expect(row?.executionGeneration).toBe(before.executionGeneration + 1);
      expect(row?.intentionalStopAt).toBeInstanceOf(Date);

      // Best-effort half: nothing was even attempted. The still-live process
      // and its worktree survive this call — the copy must not claim otherwise.
      expect(sentCommandTypes()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends both StopAgent and RemoveWorktree when the runtime IS connected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);

      registerStubRuntimeSocket(runtimeId);
      const authority = authorityForRuntime(runtimeId);
      if (!authority) throw new Error("missing stub runtime authority");
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: authority.connectionId,
          activeConnectionSeq: authority.activeConnectionSeq,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      vi.mocked(isRuntimeConnected).mockImplementation((id: string) => id === runtimeId);
      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row?.state).toBe("errored");
      expect(row?.stopReason).toBe("execution_repo_invalidated");

      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      for (const call of vi.mocked(sendRuntimeCommand).mock.calls) {
        expect(call[0]).toBe(runtimeId);
      }
      const commandIds = vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[4]);
      const stopCommandId = commandIds[0];
      expect(stopCommandId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(commandIds[1]).toBe(`${String(stopCommandId)}:remove-worktree`);
      expect(commandIds[2]).toBe(`${String(stopCommandId)}:purge-session`);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(workerAgentId)));
      expect(effect).toMatchObject({
        effectKind: "runtime_stop",
        state: "succeeded",
        executionGeneration: 0,
        spawnIncarnationId: SPAWN_INCARNATION_ID,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { label: "coded permission denial", errorCode: "cleanup_permission_denied" as const },
    { label: "uncoded rejection", errorCode: undefined },
  ])("classifies invalidation RemoveWorktree $label durably", async ({ errorCode }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      registerStubRuntimeSocket(runtimeId);
      const authority = authorityForRuntime(runtimeId);
      if (!authority) throw new Error("missing stub runtime authority");
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: authority.connectionId,
          activeConnectionSeq: authority.activeConnectionSeq,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({
          sessionId: "retained-session",
          promptSnapshot: "retained worker prompt",
          promptSnapshotFingerprint: {
            version: 1,
            audience: "worker",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, workerAgentId));
      const [before] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      const diagnostic = "cannot remove /w: uid 999 gid 1000 mode 1775";
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type === "RemoveWorktree") {
          await runSendBoundary(args);
          throw new CommandAckRejectedError(String(args[4]), diagnostic, errorCode);
        }
        return acceptRuntimeCommand(...args);
      });

      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree"]);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(workerAgentId)));
      if (!effect) throw new Error("missing invalidation cleanup effect");
      expect(effect.effectKind).toBe("runtime_stop");
      expect(effect.state).toBe(errorCode ? "dead" : "pending");
      if (errorCode) {
        expect(effect.lastError).toBe(`cleanup_permission_denied: ${diagnostic}`);
      } else {
        expect(effect.retryAttempts).toBe(1);
        expect(effect.retryNotBefore).toBeInstanceOf(Date);
      }
      const [retained] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(retained).toMatchObject({
        worktreePath: before?.worktreePath,
        sessionId: before?.sessionId,
        promptSnapshot: before?.promptSnapshot,
        promptSnapshotFingerprint: before?.promptSnapshotFingerprint,
      });

      vi.mocked(sendRuntimeCommand).mockClear();
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      const sweep = await runEffectSweep(db, {
        effectIds: [effect.id],
        now: new Date(
          Math.max(effect.availableAt.getTime(), effect.retryNotBefore?.getTime() ?? 0) + 1,
        ),
      });
      expect(sweep.claimed).toBe(errorCode ? 0 : 1);
      expect(sentCommandTypes()).toEqual(errorCode ? [] : ["RemoveWorktree", "PurgeAgentSession"]);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled).toMatchObject(
        errorCode
          ? { state: "dead", lastError: `cleanup_permission_denied: ${diagnostic}` }
          : { state: "succeeded", lastError: null },
      );
      const [after] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(after?.worktreePath).toBe(errorCode ? before?.worktreePath : "");
      expect(after?.sessionId).toBe(errorCode ? before?.sessionId : null);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("runs RemoveWorktree and PurgeAgentSession when StopAgent answers unknown agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      registerStubRuntimeSocket(runtimeId);
      const authority = authorityForRuntime(runtimeId);
      if (!authority) throw new Error("missing stub runtime authority");
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: authority.connectionId,
          activeConnectionSeq: authority.activeConnectionSeq,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if ((args[1] as { type: string }).type === "StopAgent") {
          await runSendBoundary(args);
          throw new CommandAckRejectedError(
            String(args[4]),
            `unknown agent: ${String(workerAgentId)}`,
          );
        }
        return acceptRuntimeCommand(...args);
      });

      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(workerAgentId)));
      expect(effect).toMatchObject({ effectKind: "runtime_stop", state: "succeeded" });
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        errorType: "execution_repo_invalidated",
        worktreePath: "",
        sessionId: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms exact cleanup when reconnect proves an acknowledged teardown survived", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      const firstAuthority = registerStubRuntimeSocket(runtimeId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: firstAuthority.connectionId,
          activeConnectionSeq: firstAuthority.activeConnectionSeq,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      const [cleared] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(cleared).toMatchObject({ worktreePath: "", sessionId: null });

      // The ACKs lied about external truth. A replacement socket's first
      // authoritative snapshot proves that the exact old process and its tree
      // still exist. Keep that path projected until the new ordered cleanup
      // has accepted StopAgent, RemoveWorktree, and PurgeAgentSession.
      vi.clearAllMocks();
      const projectedPaths: { command: string; worktreePath: string | undefined }[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        const [owner] = await db
          .select({ worktreePath: agents.worktreePath })
          .from(agents)
          .where(eq(agents.id, workerAgentId));
        projectedPaths.push({
          command: (args[1] as { type: string }).type,
          worktreePath: owner?.worktreePath,
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });
      registerStubRuntimeSocket(runtimeId);
      const survivor = [
        {
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: SPAWN_INCARNATION_ID,
          state: "working" as const,
          pid: 4242,
          worktreePath: "/w-survived",
        },
      ];
      await reconnectWithSnapshot(db, runtimeId, survivor);

      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      expect(projectedPaths).toEqual([
        { command: "StopAgent", worktreePath: "/w-survived" },
        { command: "RemoveWorktree", worktreePath: "/w-survived" },
        { command: "PurgeAgentSession", worktreePath: "/w-survived" },
      ]);
      const reconciliationCommands = sentCommands();
      expect(reconciliationCommands[0]).toMatchObject({
        type: "StopAgent",
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: SPAWN_INCARNATION_ID,
      });
      expect(reconciliationCommands[1]).toMatchObject({
        type: "RemoveWorktree",
        worktreePath: "/w-survived",
        expectedExecutionGeneration: 0,
      });
      // `id` is a ULID, so ordering by it is insertion order. Without the
      // ORDER BY the two rows come back in heap order, which is only
      // insertion order on a never-deleted-from table.
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(workerAgentId)))
        .orderBy(taskEffects.id);
      expect(effects).toHaveLength(2);
      expect(effects.every((effect) => effect.state === "succeeded")).toBe(true);
      expect(JSON.stringify(effects[1]?.payload)).toContain('"worktreePath":"/w-survived"');
      expect(JSON.stringify(effects[1]?.payload)).toContain(
        '"reconciliationWitnessId":"active-agents:',
      );
      const [reconciled] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(reconciled).toMatchObject({
        state: "errored",
        errorType: "execution_repo_invalidated",
        worktreePath: "",
        sessionId: null,
      });

      // Replaying the same authoritative witness reuses its transition/effect.
      vi.clearAllMocks();
      await reconnectWithSnapshot(db, runtimeId, survivor);
      expect(sentCommandTypes()).toEqual([]);
      const [afterReplay] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(afterReplay?.worktreePath).toBe("");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not reconcile a different spawn incarnation from an invalidation witness", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      registerStubRuntimeSocket(runtimeId);
      await reconnectWithSnapshot(db, runtimeId, []);
      await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
      vi.clearAllMocks();

      registerStubRuntimeSocket(runtimeId);
      await reconnectWithSnapshot(db, runtimeId, [
        {
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          state: "working",
          pid: 4242,
          worktreePath: "/replacement",
        },
      ]);

      expect(sentCommandTypes()).toEqual([]);
      const [owner] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(owner).toMatchObject({
        errorType: "execution_repo_invalidated",
        worktreePath: "",
        turnIncarnationId: SPAWN_INCARNATION_ID,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "records ACK loss as ambiguous and never removes or projects cleanup first (distinct checkout %s)",
    async (distinct) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
        registerStubRuntimeSocket(runtimeId);
        const authority = authorityForRuntime(runtimeId);
        if (!authority) throw new Error("missing stub runtime authority");
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: authority.connectionId,
            activeConnectionSeq: authority.activeConnectionSeq,
          })
          .where(eq(runtimes.id, runtimeId));
        await connectTestRuntime(db, runtimeId);
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          throw new CommandAckLostError({
            runtimeId,
            commandId: String(args[4]),
            commandType: "StopAgent",
            dispatchedAt: new Date(),
            message: "socket closed after StopAgent send",
          });
        });

        await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });

        expect(sentCommandTypes()).toEqual(["StopAgent"]);
        const [effect] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.agentId, String(workerAgentId)));
        expect(effect).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });
        const [agent] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
        expect(agent).toMatchObject({
          state: "errored",
          errorType: "execution_repo_invalidated",
          worktreePath: "/w",
        });

        await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
        expect(sentCommandTypes()).toEqual(["StopAgent"]);

        // The ambiguous ACK alone cannot authorize a resend. A later
        // authoritative live witness can, and gets a separate stable command
        // identity rather than mutating the ambiguous attempt.
        registerStubRuntimeSocket(runtimeId);
        await reconnectWithSnapshot(db, runtimeId, [
          {
            agentId: String(workerAgentId),
            executionGeneration: distinct ? 1 : 0,
            spawnIncarnationId: SPAWN_INCARNATION_ID,
            state: "working",
            pid: 4242,
            worktreePath: distinct ? "/w-live" : "/w",
          },
        ]);
        expect(sentCommandTypes()).toEqual([
          "StopAgent",
          "StopAgent",
          "RemoveWorktree",
          ...(distinct ? ["RemoveWorktree"] : []),
          "PurgeAgentSession",
        ]);
        if (distinct) {
          expect(sentCommands().slice(2)).toMatchObject([
            { worktreePath: "/w", expectedExecutionGeneration: 0 },
            { worktreePath: "/w-live", expectedExecutionGeneration: 1 },
            { worktreePath: "/w-live", expectedExecutionGeneration: 1 },
          ]);
        }
        const settledEffects = await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(eq(taskEffects.agentId, String(workerAgentId)));
        expect(settledEffects.map((candidate) => candidate.state).sort()).toEqual([
          "ambiguous",
          "succeeded",
        ]);
        const [reconciled] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
        expect(reconciled).toMatchObject({ worktreePath: "", sessionId: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

/**
 * The retry half. `invalidateAgentExecutionTargets` skipping teardown on a
 * disconnected runtime is only acceptable because the next `ActiveAgents`
 * reconcile re-issues it — the runtime sends that snapshot immediately after
 * `Handshake` on every connect. These tests drive the real
 * `handleRuntimeSignal` (never `refireExecutionInvalidationFence` directly), so
 * they fail if the reconcile stops reaching the refire, not merely if the
 * helper breaks.
 */
describe("ActiveAgents reconnect — when the deferred teardown is retried, and when it never is", () => {
  /** Invalidate with the runtime DOWN, then assert nothing was attempted. */
  async function invalidateWhileDisconnected(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    projectId: string,
  ): Promise<void> {
    vi.mocked(isRuntimeConnected).mockReturnValue(false);
    await invalidateAgentExecutionTargets(db, { executionProjectId: projectId });
    expect(sentCommandTypes()).toEqual([]);
    vi.clearAllMocks();
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
  }

  async function stoppedFixture() {
    const { db, pglite } = await createTestDatabase();
    const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
    await invalidateWhileDisconnected(db, projectId);
    const session = registerStubRuntimeSocket(runtimeId);
    await connectTestRuntime(db, runtimeId, { session });
    await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    const stop = async () => {
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(workerAgentId)));
      if (!effect) throw new Error("Missing stop");
      return effect;
    };
    const again = async () => {
      const effect = await stop();
      return runEffectSweep(db, {
        effectIds: [effect.id],
        now: new Date(
          Math.max(effect.availableAt.getTime(), effect.retryNotBefore?.getTime() ?? 0) + 1,
        ),
      });
    };
    const identity = (executionGeneration: number) => ({
      agentId: workerAgentId,
      runtimeId,
      executionGeneration,
      spawnIncarnationId: SPAWN_INCARNATION_ID,
    });
    const journal = async (payload: AgentLifecycleEventPayload, obsoleteReason?: string) => {
      const [agent] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!agent) throw new Error("Missing agent");
      return db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: agent.taskId,
          agentId: agent.id,
          dedupeKey: ulid(),
          source: "runtime",
          previousLifecycleEventId: agent.lastLifecycleEventId,
          payload,
          preclassifiedObsoleteReason: obsoleteReason ?? "execution_repository_invalidated",
        }),
      );
    };
    const listing = (generation = 1, processAbsent = false) =>
      journal({
        type: "AgentLifecycleReconciled",
        ...identity(generation),
        processAbsent,
        state: "working",
        pid: 4242,
        turnEpoch: 0,
        runtimeObservedState: "working",
        runtimeObservedTurnEpoch: 0,
        runtimeObservedAt: new Date().toISOString(),
      });
    const journalExit = (generation = 0, reason?: string) =>
      journal(
        {
          type: "AgentLifecycleExited",
          ...identity(generation),
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
        reason,
      );
    const exit = async (generation = 0) => {
      const authority = authorityForRuntime(runtimeId);
      if (!authority) throw new Error("Missing fixture authority");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          ...identity(generation),
          agentId: String(workerAgentId),
          type: "AgentExited",
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        { ...fakeCtx(runtimeId, authority), signalId: crypto.randomUUID() },
      );
    };
    return { db, pglite, stop, again, exit, journalExit, listing, workerAgentId, runtimeId };
  }

  type SendArgs = Parameters<typeof sendRuntimeCommand>;
  async function loseAck(args: SendArgs): Promise<never> {
    await runSendBoundary(args);
    throw new CommandAckLostError({
      runtimeId: args[0],
      commandId: String(args[4]),
      commandType: args[1].type,
      dispatchedAt: new Date(),
      message: "lost test ACK",
    });
  }

  it.each([true, false])(
    "finishes invalidation after exact exit (before lost ACK: %s)",
    async (first) => {
      const s = await stoppedFixture();
      try {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          if (first) await s.exit();
          throw new CommandAckLostError({
            runtimeId: args[0],
            commandId: String(args[4]),
            commandType: "StopAgent",
            dispatchedAt: new Date(),
            message: "lost StopAgent ACK",
          });
        });
        await s.again();
        if (!first) {
          expect((await s.stop()).state).toBe("ambiguous");
          await s.exit();
        }
        expect(await s.stop()).toMatchObject({
          state: "pending",
          result: { invalidation: { stopAccepted: true, stopListingId: null } },
        });
        vi.mocked(sendRuntimeCommand).mockImplementation((...args) =>
          args[1].type === "StopAgent" ? loseAck(args) : acceptRuntimeCommand(...args),
        );
        await s.again();
        expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
        expect((await s.stop()).state).toBe("succeeded");
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it.each(["ack", "crash", "process-loss"] as const)(
    "re-arms an unstamped %s only after a newer pathless listing",
    async (failure) => {
      const s = await stoppedFixture();
      try {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          const snapshot = [
            {
              agentId: String(s.workerAgentId),
              executionGeneration: 1,
              spawnIncarnationId: SPAWN_INCARNATION_ID,
              state: "working" as const,
              pid: 4242,
            },
          ];
          registerStubRuntimeSocket(s.runtimeId);
          await reconnectWithSnapshot(s.db, s.runtimeId, snapshot);
          if (failure === "crash") {
            await s.db
              .update(taskEffects)
              .set({ leaseExpiresAt: new Date(0) })
              .where(eq(taskEffects.id, (await s.stop()).id));
            expect(
              await sweepExpiredLeases(s.db, {
                reconciliationProvider: reconcileRuntimeEffectOwner,
              }),
            ).toMatchObject({ rearmed: 1, ambiguous: 0 });
          }
          if (failure === "process-loss") {
            const effect = await s.stop();
            if (effect.dispatchConnectionSeq === null) throw new Error("Missing dispatch epoch");
            await s.db
              .update(taskEffects)
              .set({
                processAbsentAtSeq: effect.dispatchConnectionSeq + 1,
                dispatchInstanceId: "before-restart",
                processAbsentInstanceId: "after-restart",
              })
              .where(eq(taskEffects.id, effect.id));
            expect(await settleLostRuntimeCommands(s.db, { effectId: effect.id, limit: 1 })).toBe(
              1,
            );
          }
          throw new CommandAckLostError({
            runtimeId: args[0],
            commandId: String(args[4]),
            commandType: "StopAgent",
            dispatchedAt: new Date(),
            message: "lost after listing",
          });
        });
        await s.again();
        expect(sentCommandTypes()).toEqual(["StopAgent"]);
        expect((await s.stop()).state).toBe("pending");
        await s.again();
        expect(sentCommands()).toMatchObject([
          { type: "StopAgent", expectedExecutionGeneration: 0 },
          { type: "StopAgent", expectedExecutionGeneration: 1 },
          { type: "RemoveWorktree", expectedExecutionGeneration: 0 },
          { type: "PurgeAgentSession", expectedExecutionGeneration: 0 },
        ]);
        const [initial, repeated] = vi.mocked(sendRuntimeCommand).mock.calls;
        expect(initial?.[4]).not.toBe(repeated?.[4]);
        expect((await s.stop()).state).toBe("succeeded");
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it.each([false, true])(
    "uses a fresh StopAgent but the same Purge after a pathless listing (legacy stamp: %s)",
    async (legacy) => {
      const s = await stoppedFixture();
      try {
        vi.mocked(sendRuntimeCommand).mockImplementation((...args) =>
          args[1].type === "PurgeAgentSession" ? loseAck(args) : acceptRuntimeCommand(...args),
        );
        await s.again();
        expect((await s.stop()).state).toBe("pending");
        if (legacy)
          await s.db
            .update(taskEffects)
            .set({
              result: { invalidation: { stopAccepted: true, dispatchedWitnessId: null } },
            })
            .where(eq(taskEffects.id, (await s.stop()).id));
        const listing = await s.listing();
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(() => {
          throw new CommandNotDispatchedError("test pre-send refusal");
        });
        await s.again();
        expect(sentCommandTypes()).toEqual([
          "StopAgent",
          "RemoveWorktree",
          "PurgeAgentSession",
          "StopAgent",
        ]);
        await s.again();
        const calls = vi.mocked(sendRuntimeCommand).mock.calls;
        expect(calls[3]?.[4]).not.toBe(calls[0]?.[4]);
        expect(calls[3]?.[4]).toContain(listing.event.id);
        expect(calls[4]?.[4]).toBe(calls[3]?.[4]);
        expect(calls[6]?.[4]).toBe(calls[2]?.[4]);
        expect(calls[6]?.[1]).toEqual(calls[2]?.[1]);
        expect((await s.stop()).state).toBe("succeeded");
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it.each([false, true])(
    "uses a superseding-generation exit after a qualified stop loses its ACK (backstop: %s)",
    async (backstop) => {
      const s = await stoppedFixture();
      try {
        const oldExit = await s.journalExit();
        const listing = await s.listing();
        vi.mocked(sendRuntimeCommand).mockImplementation((...args) =>
          args[1].type === "StopAgent" ? loseAck(args) : acceptRuntimeCommand(...args),
        );
        await s.again();
        expect(sentCommands()).toMatchObject([
          { type: "StopAgent", expectedExecutionGeneration: 1 },
        ]);
        const id = (await s.stop()).id;
        expect(await settleLostRuntimeCommands(s.db, { effectId: id, limit: 1 })).toBe(0);
        expect(oldExit.event.id < listing.event.id).toBe(true);
        expect((await s.stop()).state).toBe("ambiguous");
        if (backstop) {
          await s.journalExit(1);
          expect(await settleLostRuntimeCommands(s.db, { limit: 1 })).toBe(1);
        } else {
          await s.exit(1);
        }
        expect(await s.stop()).toMatchObject({
          state: "pending",
          result: { invalidation: { stopAccepted: true, stopListingId: listing.event.id } },
        });
        await s.again();
        expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it.each([false, true])(
    "ignores a replay covered by a listing unless the latest reconciliation reports absence (%s)",
    async (absent) => {
      const s = await stoppedFixture();
      try {
        await s.listing();
        vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) => loseAck(args));
        await s.again();
        if (absent) await s.listing(1, true);
        await s.journalExit(1, "sequence_superseded");
        expect(await settleLostRuntimeCommands(s.db, { limit: 1 })).toBe(absent ? 1 : 0);
        expect((await s.stop()).state).toBe(absent ? "pending" : "ambiguous");
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it.each(["denied", "retry", "exhausted", "stale", "contention"] as const)(
    "applies %s to cleanup without another StopAgent after exit",
    async (mode) => {
      const s = await stoppedFixture();
      try {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) => loseAck(args));
        await s.again();
        await s.exit();
        const stamped = await s.stop();
        expect(stamped).toMatchObject({
          state: "pending",
          result: { invalidation: { stopAccepted: true } },
        });
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          expect(args[1].type).toBe("RemoveWorktree");
          if (mode === "stale") {
            await s.db
              .update(agents)
              .set({ worktreePath: "/different" })
              .where(eq(agents.id, s.workerAgentId));
            return acceptRuntimeCommand(...args);
          }
          if (mode === "contention")
            throw new UnsentDispatchContentionError("test cleanup fence", "55P03");
          await runSendBoundary(args);
          if (mode === "exhausted")
            await s.db
              .update(taskEffects)
              .set({ retryAttempts: 1, retryFirstFailedAt: new Date(0) })
              .where(eq(taskEffects.id, stamped.id));
          throw new CommandAckRejectedError(
            String(args[4]),
            "cleanup refused",
            mode === "denied" ? "cleanup_permission_denied" : undefined,
          );
        });
        await s.again();
        expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree"]);
        const settled = await s.stop();
        expect(settled.state).toBe(
          mode === "denied" || mode === "stale" || mode === "exhausted" ? "dead" : "pending",
        );
        expect(settled.retryAttempts).toBe(mode === "retry" ? 1 : mode === "exhausted" ? 2 : 0);
        if (mode === "exhausted") expect(settled.retryGaveUpAt).toBeInstanceOf(Date);
        if (mode === "contention") expect(settled.attempts).toBe(stamped.attempts);
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it("does not overwrite a newer exact exit proof when the first StopAgent ACK resumes", async () => {
    const s = await stoppedFixture();
    try {
      const wire: string[] = [];
      let newerListingId: string | undefined;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        wire.push(args[1].type);
        if (args[1].type === "StopAgent") {
          newerListingId = (await s.listing()).event.id;
          await s.exit(1);
        }
        return ack;
      });
      await s.again();
      expect(wire).toEqual(["StopAgent"]);
      expect(newerListingId).toBeDefined();
      expect(await s.stop()).toMatchObject({
        state: "pending",
        result: { invalidation: { stopAccepted: true, stopListingId: newerListingId } },
      });
      await s.again();
      expect(wire).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      expect((await s.stop()).state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(s.pglite);
    }
  });

  it.each([
    { changed: false, accepted: true },
    { changed: true, accepted: true },
    { changed: false, accepted: false },
  ])(
    "re-arms a legacy ambiguous stop only at its current worktree (changed: $changed, accepted: $accepted)",
    async ({ changed, accepted }) => {
      const s = await stoppedFixture();
      try {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) => loseAck(args));
        await s.again();
        const effect = await s.stop();
        expect(effect.state).toBe("ambiguous");
        await s.journalExit();
        const { event } = await s.listing();
        await s.db
          .update(taskEffects)
          .set({
            result: {
              invalidation: {
                ...(accepted ? { stopAccepted: true as const } : {}),
                dispatchedWitnessId: null,
              },
            },
          })
          .where(eq(taskEffects.id, effect.id));
        if (changed)
          await s.db
            .update(agents)
            .set({ worktreePath: "/other" })
            .where(eq(agents.id, s.workerAgentId));
        expect(await settleLostRuntimeCommands(s.db, { effectId: effect.id, limit: 1 })).toBe(
          changed ? 0 : 1,
        );
        expect((await s.stop()).state).toBe(changed ? "ambiguous" : "pending");
        if (changed) expect((await s.stop()).updatedAt).toEqual(effect.updatedAt);
        else {
          await s.again();
          expect(sentCommandTypes()).toEqual([
            "StopAgent",
            "StopAgent",
            "RemoveWorktree",
            "PurgeAgentSession",
          ]);
          expect(vi.mocked(sendRuntimeCommand).mock.calls[1]?.[4]).toContain(event.id);
          expect((await s.stop()).state).toBe("succeeded");
        }
      } finally {
        await destroyTestDatabase(s.pglite);
      }
    },
  );

  it("does not re-arm an older ambiguous stop while the successor owns cleanup", async () => {
    const s = await stoppedFixture();
    try {
      vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) => loseAck(args));
      await s.again();
      const old = await s.stop();
      const id = ulid();
      await s.db.insert(taskEffects).values({
        ...old,
        id,
        originKey: `test:${id}`,
        state: "pending",
        attemptState: null,
        dispatchedAt: null,
        ambiguityDetail: null,
        ambiguousAt: null,
        createdAt: new Date(old.createdAt.getTime() + 1),
      });
      await s.exit();
      const [oldRow] = await s.db.select().from(taskEffects).where(eq(taskEffects.id, old.id));
      expect(oldRow).toEqual(old);
      expect(await settleLostRuntimeCommands(s.db, { effectId: old.id, limit: 1 })).toBe(0);
      await runEffectSweep(s.db, { effectIds: [id] });
      expect(sentCommandTypes()).toEqual([
        "StopAgent",
        "StopAgent",
        "RemoveWorktree",
        "PurgeAgentSession",
      ]);
      const [newRow] = await s.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(newRow?.state).toBe("succeeded");
    } finally {
      await destroyTestDatabase(s.pglite);
    }
  });

  it("does not stamp a newly joined witness from a baseline exit", async () => {
    const s = await stoppedFixture();
    try {
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args);
        registerStubRuntimeSocket(s.runtimeId);
        await reconnectWithSnapshot(s.db, s.runtimeId, [
          {
            agentId: String(s.workerAgentId),
            executionGeneration: 1,
            spawnIncarnationId: SPAWN_INCARNATION_ID,
            state: "working",
            pid: 4242,
            worktreePath: "/live",
          },
        ]);
        await s.exit();
        expect(await s.stop()).toMatchObject({
          result: {
            invalidation: { dispatchedWitnessId: null, witness: { worktreePath: "/live" } },
          },
        });
        expect(invalidationProgress(await s.stop())?.stopAccepted).toBeUndefined();
        throw new CommandAckLostError({
          runtimeId: args[0],
          commandId: String(args[4]),
          commandType: "StopAgent",
          dispatchedAt: new Date(),
          message: "baseline ACK lost",
        });
      });
      await s.again();
      expect((await s.stop()).state).toBe("pending");
      await s.again();
      expect(sentCommands().slice(1)).toMatchObject([
        { type: "StopAgent", expectedExecutionGeneration: 1 },
        { type: "RemoveWorktree", worktreePath: "/w" },
        { type: "RemoveWorktree", worktreePath: "/live" },
        { type: "PurgeAgentSession", worktreePath: "/live" },
      ]);
    } finally {
      await destroyTestDatabase(s.pglite);
    }
  });

  it("retries StopAgent + RemoveWorktree when the agent is ABSENT from the reconnect snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      await invalidateWhileDisconnected(db, projectId);

      // The runtime is back, advertising the current capability set.
      registerStubRuntimeSocket(runtimeId);
      // Empty snapshot: the supervisor no longer tracks the agent (e.g. the
      // runtime process itself restarted), but its worktree is still on disk.
      await reconnectWithSnapshot(db, runtimeId, []);

      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      const [stop, remove] = sentCommands();
      expect(stop).toMatchObject({
        type: "StopAgent",
        agentId: String(workerAgentId),
        // The effect owns the exact process that existed before the fence.
        expectedExecutionGeneration: 0,
      });
      expect(remove).toMatchObject({
        type: "RemoveWorktree",
        worktreePath: "/w",
        repoUrl: "https://github.com/o/r",
        expectedAgentId: String(workerAgentId),
        expectedExecutionGeneration: 0,
      });

      // The row stays pinned invalidated — the retry must not resurrect it.
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        state: "errored",
        errorType: "execution_repo_invalidated",
        stopReason: "execution_repo_invalidated",
        pid: null,
      });
      expect(row?.executionGeneration).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses G once for a shared path and resumes an interrupted exact removal on an empty snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      await invalidateWhileDisconnected(db, projectId);
      registerStubRuntimeSocket(runtimeId);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "RemoveWorktree") {
          await runSendBoundary(args);
          throw new CommandAckLostError({
            runtimeId,
            commandId: String(args[4]),
            commandType: command.type,
            dispatchedAt: new Date(),
            message: "disconnected",
          });
        }
        return acceptRuntimeCommand(...args);
      });
      await reconnectWithSnapshot(db, runtimeId, [
        {
          agentId: String(workerAgentId),
          executionGeneration: 1,
          spawnIncarnationId: SPAWN_INCARNATION_ID,
          state: "working",
          pid: 42,
          worktreePath: "/w",
        },
      ]);
      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree"]);
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(workerAgentId)));
      expect(effect).toMatchObject({
        state: "pending",
        result: { invalidation: { stopAccepted: true } },
      });
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      registerStubRuntimeSocket(runtimeId);
      await reconnectWithSnapshot(db, runtimeId, []);
      expect(sentCommandTypes()).toEqual([
        "StopAgent",
        "RemoveWorktree",
        "RemoveWorktree",
        "PurgeAgentSession",
      ]);
      for (const command of sentCommands())
        expect(command).toMatchObject({
          expectedExecutionGeneration: 1,
          expectedSpawnIncarnationId: SPAWN_INCARNATION_ID,
        });
      expect(vi.mocked(sendRuntimeCommand).mock.calls[1]?.[4]).toEqual(
        vi.mocked(sendRuntimeCommand).mock.calls[2]?.[4],
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["before send", "before rejection", "before ACK loss"])(
    "retries a leased stop when reconciliation joins %s",
    async (timing) => {
      const { db, pglite } = await createTestDatabase();
      const dispatch = await import("@/server/task-state/effects/dispatch-policy");
      const { joinInvalidationWitness } = await import("@/server/engine/agent-execution-repo");
      const load = dispatch.loadDispatchEffect;
      const spy = vi.spyOn(dispatch, "loadDispatchEffect");
      try {
        const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
        await invalidateWhileDisconnected(db, projectId);
        registerStubRuntimeSocket(runtimeId);
        const join = async () => {
          await db.transaction(async (tx) => {
            const [current] = await tx
              .select()
              .from(agents)
              .where(eq(agents.id, workerAgentId))
              .for("update");
            if (!current) throw new Error("Missing worker");
            await joinInvalidationWitness(tx, current, {
              eventId: ulid(),
              worktreePath: "/live",
              executionGeneration: 1,
            });
            await tx
              .update(agents)
              .set({ worktreePath: "/live" })
              .where(eq(agents.id, workerAgentId));
          });
        };
        if (timing === "before send") {
          spy.mockImplementationOnce(async (...args) => {
            const leased = await load(...args);
            await join();
            return leased;
          });
        } else {
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
            await runSendBoundary(args);
            await join();
            if (timing === "before rejection")
              throw new CommandAckRejectedError(String(args[4]), "execution generation mismatch");
            throw new CommandAckLostError({
              runtimeId,
              commandId: String(args[4]),
              commandType: args[1].type,
              dispatchedAt: new Date(),
              message: "disconnected",
            });
          });
        }
        await reconnectWithSnapshot(db, runtimeId, []);
        expect(spy).toHaveBeenCalled();
        const [stop] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.agentId, String(workerAgentId)));
        expect(stop).toMatchObject({
          state: "pending",
          result: { invalidation: { witness: { worktreePath: "/live" } } },
        });
        if (!stop) throw new Error("Missing stop");
        if (timing !== "before send")
          expect(sentCommands()).toMatchObject([
            { type: "StopAgent", expectedExecutionGeneration: 0 },
          ]);
        const retry = await runEffectSweep(db, {
          effectIds: [stop.id],
          now: new Date(stop.availableAt.getTime() + 1),
        });
        expect(retry.completed).toBe(1);
        expect(sentCommands().slice(-4)).toMatchObject([
          { type: "StopAgent", expectedExecutionGeneration: 1 },
          { type: "RemoveWorktree", worktreePath: "/w" },
          { type: "RemoveWorktree", worktreePath: "/live" },
          { type: "PurgeAgentSession", worktreePath: "/live" },
        ]);
      } finally {
        spy.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["baseline", "witness"])(
    "recovers an expired lease according to which stop crossed the send fence: %s",
    async (sent) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
        await invalidateWhileDisconnected(db, projectId);
        registerStubRuntimeSocket(runtimeId);
        const live = [
          {
            agentId: String(workerAgentId),
            executionGeneration: 1,
            spawnIncarnationId: SPAWN_INCARNATION_ID,
            state: "working" as const,
            pid: 42,
            worktreePath: "/live",
          },
        ];
        let recovered: Awaited<ReturnType<typeof sweepExpiredLeases>> | undefined;
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          if (sent === "baseline") {
            registerStubRuntimeSocket(runtimeId);
            await reconnectWithSnapshot(db, runtimeId, live);
          }
          await db
            .update(taskEffects)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(taskEffects.agentId, String(workerAgentId)));
          recovered = await sweepExpiredLeases(db, {
            reconciliationProvider: reconcileRuntimeEffectOwner,
          });
          throw new CommandAckRejectedError(String(args[4]), "execution generation mismatch");
        });
        await reconnectWithSnapshot(db, runtimeId, sent === "baseline" ? [] : live);
        expect(sentCommands()).toMatchObject([
          { type: "StopAgent", expectedExecutionGeneration: sent === "baseline" ? 0 : 1 },
        ]);
        const [stop] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.agentId, String(workerAgentId)));
        if (!stop) throw new Error("Missing stop");
        expect(stop).toMatchObject({
          state: sent === "baseline" ? "pending" : "ambiguous",
          result: { invalidation: { witness: { worktreePath: "/live" } } },
        });
        const progress = invalidationProgress(stop);
        expect(progress?.dispatchedWitnessId).toBe(
          sent === "baseline" ? null : progress?.witness?.eventId,
        );
        expect(recovered).toMatchObject({
          succeeded: 0,
          rearmed: sent === "baseline" ? 1 : 0,
          ambiguous: sent === "baseline" ? 0 : 1,
        });
        if (sent === "baseline") {
          const retry = await runEffectSweep(db, {
            effectIds: [stop.id],
            now: new Date(stop.availableAt.getTime() + 1),
          });
          expect(retry.completed).toBe(1);
          expect(sentCommands().slice(1)).toMatchObject([
            { type: "StopAgent", expectedExecutionGeneration: 1 },
            { type: "RemoveWorktree", worktreePath: "/w" },
            { type: "RemoveWorktree", worktreePath: "/live" },
            { type: "PurgeAgentSession", worktreePath: "/live" },
          ]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not credit empty projections for an expired dispatched lease with a live witness", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      await db
        .update(agents)
        .set({ worktreePath: "", sessionId: null })
        .where(eq(agents.id, workerAgentId));
      await invalidateWhileDisconnected(db, projectId);
      const [effect] = await db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(0),
          attemptState: "dispatched",
          dispatchedAt: new Date(0),
          result: {
            invalidation: {
              witness: { eventId: ulid(), executionGeneration: 1, worktreePath: "/live" },
            },
          },
        })
        .where(eq(taskEffects.agentId, String(workerAgentId)))
        .returning();
      if (!effect) throw new Error("Missing stop");
      expect(
        await sweepExpiredLeases(db, { reconciliationProvider: reconcileRuntimeEffectOwner }),
      ).toMatchObject({ succeeded: 0, ambiguous: 1 });
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!row) throw new Error("Missing worker");
      expect(await readInvalidatedSessionOwner(db, row)).toMatchObject({
        settled: false,
        owner: { runtimeId, worktreePath: "/live" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["/w-live", "leased"],
    ["/w-live", "legacy"],
    ["/w-live", "conflict"],
    ["/w-live", "competing-stop"],
    ["/w-live", "missing"],
    ["/w", "fresh"],
    ["/w", "rejected"],
    ["/w", "mixedSuccess"],
    ["/w", "mixedFailure"],
  ] as const)(
    "retries teardown when the agent is PRESENT in the snapshot at the fenced generation (projection %s, %s)",
    async (projection, mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, runtimeId, workerAgentId, coordinatorAgentId } =
          await seedProjectWithOneAgent(db);
        await invalidateWhileDisconnected(db, projectId);

        registerStubRuntimeSocket(runtimeId);
        await db
          .update(agents)
          .set({ worktreePath: projection })
          .where(eq(agents.id, workerAgentId));
        const [agent] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
        if (!agent) throw new Error("missing worker");
        const chain = await readInvalidatedSessionOwner(db, agent);
        if (!chain) throw new Error("missing baseline");
        expect(chain).toMatchObject({
          settled: false,
          owner: {
            worktreePath: "/w",
            executionGeneration: 0,
            spawnIncarnationId: SPAWN_INCARNATION_ID,
          },
        });
        const mixed = mode.startsWith("mixed");
        const legacy = ["legacy", "conflict", "competing-stop", "missing"].includes(mode);
        const owner = legacy
          ? {
              agentId: workerAgentId,
              runtimeId,
              worktreePath: projection,
              repoUrl: chain.owner.repoUrl,
              verifiedOwner:
                mode === "conflict"
                  ? { ...chain.owner.verifiedOwner, repositoryId: "456" }
                  : chain.owner.verifiedOwner,
            }
          : chain.owner;
        const parentEffectId = ulid();
        const cycle = chain.effect.originCycle;
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, agent.taskId));
        if (!state) throw new Error("Missing task state");
        const closed = await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: agent.taskId,
            dedupeKey: `test:purge-close:${agent.taskId}`,
            previousLifecycleEventId: state.lastLifecycleEventId,
            source: "system",
            payload: { type: "TaskCompleted", cycle, cause: "user" },
          }),
        );
        expect(closed.applied).toBe(true);
        await db.insert(taskEffects).values({
          id: parentEffectId,
          taskId: agent.taskId,
          target: agent.taskId,
          effectKind: "task_data_purge",
          originCycle: cycle,
          originKey: `lifecycle:${closed.event.id}`,
          state: "pending",
          payload: {
            sessionOwners: mixed
              ? [
                  {
                    agentId: coordinatorAgentId,
                    runtimeId,
                    repoUrl: null,
                    executionGeneration: 0,
                    spawnIncarnationId: SPAWN_INCARNATION_ID,
                  },
                  owner,
                ]
              : [owner],
          },
        });
        expect(await runEffectSweep(db, { lane: "db", effectIds: [parentEffectId] })).toMatchObject(
          { completed: 1 },
        );
        const [child] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "agent_session_purge"));
        if (!child) throw new Error("missing purge");
        const now = new Date();
        await connectTestRuntime(db, runtimeId, { now });
        if (mixed) {
          const authority = authorityForRuntime(runtimeId);
          if (!authority) throw new Error("Missing session");
          await db
            .update(runtimes)
            .set({
              activeConnectionId: authority.connectionId,
              activeConnectionSeq: authority.activeConnectionSeq,
            })
            .where(eq(runtimes.id, runtimeId));
          // Reveal the committed invalidation between the optimistic read and the send fence.
          await db.update(agents).set({ errorType: null }).where(eq(agents.id, workerAgentId));
          const sent: string[] = [];
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            const command = args[1];
            if (command.type !== "PurgeAgentSession") throw new Error("unexpected command");
            if (command.agentId === String(workerAgentId))
              await db
                .update(agents)
                .set({ errorType: agent.errorType })
                .where(eq(agents.id, workerAgentId));
            const ack = await acceptRuntimeCommand(...args);
            sent.push(command.agentId);
            if (mode === "mixedFailure")
              throw new CommandAckRejectedError(String(args[4]), "session refused");
            return ack;
          });
          await runEffectSweep(db, { lane: "runtime", effectIds: [child.id], now });
          expect(sent).toEqual([String(coordinatorAgentId)]);
          expect(sentCommands()).toHaveLength(2);
          const [batch] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
          expect(batch).toMatchObject({
            state: "pending",
            retryAttempts: mode === "mixedFailure" ? 1 : 0,
          });
          vi.mocked(sendRuntimeCommand).mockClear().mockImplementation(acceptRuntimeCommand);
        } else if (!legacy) {
          expect(
            await runEffectSweep(db, { lane: "runtime", effectIds: [child.id], now }),
          ).toMatchObject({ claimed: 1, completed: 0 });
        }
        const [waiting] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
        expect(waiting?.state).toBe("pending");
        expect(sentCommands()).toHaveLength(0);
        if (!mixed && mode !== "fresh") {
          await db
            .update(taskEffects)
            .set({
              retryAttempts: 1,
              retryFirstFailedAt: now,
              retryLastError: "Session purge unresolved",
              ...(mode === "leased"
                ? {
                    state: "leased" as const,
                    leaseToken: ulid(),
                    leaseExpiresAt: now,
                    attemptState: "claimed" as const,
                  }
                : {}),
            })
            .where(eq(taskEffects.id, child.id));
          resetRuntimeConnectionsForTests();
          registerStubRuntimeSocket(runtimeId);
        }
        if (mode === "rejected")
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            if (args[1].type === "RemoveWorktree") {
              await runSendBoundary(args);
              throw new CommandAckRejectedError(
                String(args[4]),
                "cannot remove",
                "cleanup_permission_denied",
              );
            }
            return acceptRuntimeCommand(...args);
          });
        // A supervisor that already observed the fenced generation (a spawn that
        // raced invalidation and was compensated) still reports the process as
        // alive. The reconcile must tear it down instead of reviving the row.
        await reconnectWithSnapshot(db, runtimeId, [
          {
            agentId: String(workerAgentId),
            executionGeneration: 1,
            spawnIncarnationId: SPAWN_INCARNATION_ID,
            state: "working",
            pid: 4242,
            worktreePath: "/w-live",
          },
        ]);

        if (mode === "rejected") {
          const [stop] = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, chain.effect.id));
          expect(stop?.state).toBe("dead");
          await runEffectSweep(db, {
            lane: "runtime",
            effectIds: [child.id],
            now: new Date(now.getTime() + 60000),
          });
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)))[0]
              ?.retryAttempts,
          ).toBe(2);
          expect(sentCommandTypes()).not.toContain("PurgeAgentSession");
          return;
        }
        expect(sentCommandTypes()).toEqual([
          "StopAgent",
          "RemoveWorktree",
          "RemoveWorktree",
          "PurgeAgentSession",
        ]);
        const [stop, remove, live, purge] = sentCommands();
        expect(stop).toMatchObject({
          expectedExecutionGeneration: 1,
          expectedSpawnIncarnationId: SPAWN_INCARNATION_ID,
        });
        expect(remove).toMatchObject({
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: SPAWN_INCARNATION_ID,
        });
        for (const command of [live, purge])
          expect(command).toMatchObject({
            worktreePath: "/w-live",
            expectedExecutionGeneration: 1,
            expectedSpawnIncarnationId: SPAWN_INCARNATION_ID,
          });
        // The durable effect keeps the path captured by the invalidation winner.
        expect(remove).toMatchObject({ type: "RemoveWorktree", worktreePath: "/w" });
        if (!waiting) throw new Error("Missing waiting child");
        const later = new Date(waiting.availableAt.getTime() + RETRY_GIVE_UP_MS + 1);
        if (mode === "competing-stop") {
          // The address and original stop agree; only this pre-closure incarnation differs.
          await db.insert(taskEffects).values({
            ...chain.effect,
            id: ulid(),
            createdAt: chain.effect.createdAt,
            originKey: "test:competing-stop",
            spawnIncarnationId: crypto.randomUUID(),
            state: "succeeded",
          });
        }
        if (mode === "missing")
          await db.delete(taskEffects).where(eq(taskEffects.id, chain.effect.id));
        if (mode === "leased")
          expect(await sweepExpiredLeases(db, { now: later })).toMatchObject({ rearmed: 1 });
        later.setTime(later.getTime() + 2000);
        await connectTestRuntime(db, runtimeId, { now: later });
        await runEffectSweep(db, { lane: "runtime", effectIds: [child.id], now: later });
        const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
        if (mixed) {
          expect(settled?.state).toBe(mode === "mixedFailure" ? "dead" : "succeeded");
          expect(sentCommands()).toHaveLength(mode === "mixedFailure" ? 4 : 5);
          return;
        }
        const blocked = mode === "conflict" || mode === "competing-stop" || mode === "missing";
        expect(settled?.state).toBe(blocked ? "dead" : "succeeded");
        expect(waiting).toMatchObject({ retryAttempts: 0, retryFirstFailedAt: null });
        expect(sentCommands()).toHaveLength(4);
        await db
          .update(agents)
          .set({
            runtimeId: null,
            worktreePath: "",
            turnIncarnationId: null,
            pid: null,
            sessionId: null,
          })
          .where(eq(agents.id, coordinatorAgentId));
        if (legacy) {
          await db
            .update(projects)
            .set({ taskDataRetentionDays: 1 })
            .where(eq(projects.id, projectId));
          const [claim] = await db
            .update(tasks)
            .set({
              taskDataRetentionDueAt: later,
              taskDataRetentionClaimToken: ulid(),
              taskDataRetentionClaimUntil: new Date(later.getTime() + 60000),
            })
            .where(eq(tasks.id, agent.taskId))
            .returning();
          if (!claim) throw new Error("Missing retention owner");
          const result = await runTaskDataRetention(db, claim, later);
          expect(
            await db.select().from(tasks).where(eq(tasks.id, agent.taskId)),
            JSON.stringify(result),
          ).toHaveLength(blocked ? 1 : 0);
          expect(
            await db.select().from(taskEffects).where(eq(taskEffects.id, parentEffectId)),
          ).toHaveLength(blocked ? 1 : 0);
          expect(sentCommands()).toHaveLength(blocked ? 4 : 5);
          return;
        }
        await cleanupTaskWorktrees(db, agent.taskId, null, { purgeSessions: true });
        expect(sentCommands().at(-1)).toMatchObject({
          type: "PurgeAgentSession",
          worktreePath: "/w-live",
          expectedExecutionGeneration: 1,
        });

        const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
        expect(row).toMatchObject({
          state: "errored",
          errorType: "execution_repo_invalidated",
          pid: null,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("tears the survivor down via the stale-incarnation branch when the snapshot reports the PRE-invalidation generation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      await invalidateWhileDisconnected(db, projectId);

      registerStubRuntimeSocket(runtimeId);
      // The ordinary case: the runtime spawned this agent at generation 0 and
      // never learned about the bump, so it reports 0 while the row is at 1.
      // That takes the stale-generation branch rather than the invalidation
      // refire — a different code path, same outcome for the user.
      await reconnectWithSnapshot(db, runtimeId, [
        {
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: SPAWN_INCARNATION_ID,
          state: "working",
          pid: 4242,
          worktreePath: "/w",
        },
      ]);

      expect(sentCommandTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
      const [stop, remove] = sentCommands();
      expect(stop).toMatchObject({ type: "StopAgent", expectedExecutionGeneration: 0 });
      expect(remove).toMatchObject({ type: "RemoveWorktree", worktreePath: "/w" });

      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({ state: "errored", errorType: "execution_repo_invalidated" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * A live process reporting a spawn incarnation the row has already replaced —
   * the shape a lost or rejected replacement SpawnAgent leaves behind. The
   * execution generation still MATCHES here, so none of the superseded-generation
   * branches above apply.
   *
   * Skipping it silently strands the process: it counts as present, so the
   * absent-from-snapshot loop skips it too, while the row keeps `pid = null` —
   * so the next manual Start skips its stop-first gate and the runtime rejects
   * the spawn with `agent already exists`, permanently.
   */
  it("stops a live process whose spawn incarnation the row has already replaced", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, workerAgentId } = await seedProjectWithOneAgent(db);
      const replacementIncarnation = crypto.randomUUID();
      const abandonedIncarnation = crypto.randomUUID();
      // The replacement was prepared (new incarnation persisted, pid cleared)
      // but its SpawnAgent never took effect on the runtime.
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, turnIncarnationId: replacementIncarnation })
        .where(eq(agents.id, workerAgentId));

      registerStubRuntimeSocket(runtimeId);
      await reconnectWithSnapshot(db, runtimeId, [
        {
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: abandonedIncarnation,
          state: "working",
          pid: 4242,
          worktreePath: "/w",
        },
      ]);

      // Exactly one StopAgent, and no RemoveWorktree: this execution generation
      // is still live and its worktree belongs to the replacement.
      expect(sentCommandTypes()).toEqual(["StopAgent"]);
      expect(sentCommands()[0]).toMatchObject({
        type: "StopAgent",
        agentId: String(workerAgentId),
        keepWorktree: true,
        expectedExecutionGeneration: 0,
      });

      // The replacement's identity is untouched and the worktree survives.
      const [row] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(row).toMatchObject({
        turnIncarnationId: replacementIncarnation,
        worktreePath: "/w",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
