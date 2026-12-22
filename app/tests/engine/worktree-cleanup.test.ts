import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/command-timeouts";
import { attachFixtureRepository } from "../helpers/fixtures";
import { reclaimStoredFiles, storeTestBlob, storedBlobExists } from "../helpers/upload-storage";
import { resetServerEnvCache } from "@/env/server";
import os from "node:os";
import { seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { and, eq, sql } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, type ScaffoldOpts } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  agents,
  projects,
  events,
  runtimes,
  taskEffects,
  taskStates,
  uploads,
} from "@/server/db/schema";
import { ulid } from "ulid";
import { CommandAckLostError, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  effectLeaseRemainingMs,
  effectRetryClock,
  shortenEffectLease,
} from "../helpers/effect-retry-clock";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { cleanupTaskWorktreeEffect, cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { sweepWorktrees } from "@/server/engine/worktree-sweep";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { repairRecycleWedgedCleanups } from "@/server/engine/recycle-wedged-cleanup-repair";

/** Ack every StopAgent the way a runtime does when a later execution of the
 * agent holds the stopped execution's worktree. */
function ackStopAsReplacementOwned(): void {
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const ack = await acceptRuntimeCommand(...args);
    return args[1].type === "StopAgent"
      ? { ...ack, result: { worktree: "replacementOwned" } }
      : ack;
  });
}

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

type SendArgs = Parameters<typeof sendRuntimeCommand>;

async function observeFencedWrite(
  args: SendArgs,
  policy: "worktree-stop" | "session-purge",
  record: (commandId: string) => void,
) {
  const commandId = args[4];
  if (!commandId || args[6]?.policy?.kind !== policy)
    throw new Error("Missing dispatch policy or command ID");
  let writes = 0;
  await runSendBoundary(args, () => {
    writes++;
    record(commandId);
  });
  if (writes !== 1) throw new Error("Expected one fenced write");
  return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId, accepted: true } as const;
}

async function cleanupFixture(
  db: Parameters<typeof scaffoldTask>[0],
  opts: ScaffoldOpts,
  online = true,
) {
  const { runtimeId } = await createTestRuntime(db, { accountId: ulid() });
  const s = await scaffoldTask(db, {
    ...opts,
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
  });
  await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
  if (online) await connectTestRuntime(db, runtimeId);
  return { s, runtimeId };
}

it.each([false, true])(
  "retries the same offline cleanup after reconnect (verified Git: %s)",
  async (verified) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, runtimeId } = await cleanupFixture(db, { withWorker: false }, false);
      if (verified) await seedVerifiedGitCoordinator(db, s);
      const agentId = s.coordinator.id;
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ pid: 4242, turnIncarnationId: incarnation })
        .where(eq(agents.id, agentId));
      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        eagerDevNotification: false,
      });
      const cleanups = () =>
        db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "worktree_cleanup")),
          );
      const [effect] = await cleanups();
      if (!effect) throw new Error("Missing cleanup");
      expect(effect.state).toBe("pending");
      await cleanupTaskWorktrees(db, s.taskId, FIXTURE_GIT_ROUTE.repoUrl);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(await cleanups()).toEqual([effect]);
      const owner = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0];
      expect(await owner()).toMatchObject({
        runtimeId,
        executionGeneration: 0,
        turnIncarnationId: incarnation,
        state: "working",
        pid: 4242,
        worktreePath: "/w1",
      });
      if (verified) {
        await db
          .update(taskEffects)
          .set({
            payload: sql`${taskEffects.payload} || '{"purgeSessions":true}'::jsonb`,
          })
          .where(eq(taskEffects.id, effect.id));
      }
      const session = await connectTestRuntime(db, runtimeId);
      const writes: SendArgs[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        // Model a slow preparation, and a StopAgent ACK that consumed the first extension.
        await shortenEffectLease(db, effect.id);
        const ack = await observeFencedWrite(args, "worktree-stop", () => {
          writes.push(args);
        });
        expect(await effectLeaseRemainingMs(db, effect.id)).toBeGreaterThan(
          (args[2] ?? DEFAULT_COMMAND_TIMEOUT_MS) + 2_000,
        );
        return ack;
      });
      await runEffectSweep(db, {
        lane: "runtime",
        runtimeId,
        localSessions: [session],
        kinds: ["worktree_cleanup"],
      });
      expect(await cleanups()).toEqual([
        expect.objectContaining({ id: effect.id, state: "succeeded" }),
      ]);
      const identity = { expectedExecutionGeneration: 0, expectedSpawnIncarnationId: incarnation };
      for (const [target, , , authority, , , fence] of writes) {
        expect(target).toBe(runtimeId);
        expect(authority).toMatchObject(session);
        expect(fence?.policy?.args).toMatchObject({
          taskId: s.taskId,
          agentId,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          worktreePath: "/w1",
          repository: verified ? FIXTURE_GIT_ROUTE : null,
          lease: { effectId: effect.id },
        });
      }
      const commands = writes.map(([, command]) => command);
      expect(commands).toHaveLength(verified ? 3 : 1);
      expect(commands[0]).toMatchObject({
        type: "StopAgent",
        agentId: String(agentId),
        keepWorktree: verified,
        ...identity,
      });
      if (verified) {
        expect(commands[1]).toMatchObject({
          type: "RemoveWorktree",
          expectedAgentId: String(agentId),
          worktreePath: "/w1",
          ...identity,
          ...FIXTURE_GIT_ROUTE,
        });
        expect(commands[2]).toMatchObject({
          type: "PurgeAgentSession",
          agentId: String(agentId),
          worktreePath: "/w1",
          ...identity,
          ...FIXTURE_GIT_ROUTE,
        });
      }
      expect(await owner()).toMatchObject({ state: "unknown", pid: null, worktreePath: "" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

describe("cleanupTaskWorktrees: blanks worktreePath so the /usage probe can't get a dead cwd", () => {
  it("clears worktreePath for every agent — both the live-stop and dead-remove branches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Coordinator is live (working) → StopAgent(keepWorktree:false); worker is
      // already down (unknown) with a worktree → RemoveWorktree. Both branches
      // must end with worktreePath === "".
      const { s } = await cleanupFixture(db, {
        withWorker: true,
        coordinatorState: "working",
        workerState: "unknown",
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));

      await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r");

      const rows = await db
        .select({ id: agents.id, worktreePath: agents.worktreePath, state: agents.state })
        .from(agents)
        .where(eq(agents.taskId, s.taskId));
      expect(rows.length).toBe(2);
      for (const r of rows) {
        expect(r.worktreePath).toBe("");
        expect(r.state).toBe("unknown");
      }

      // The RemoveWorktree for the dead worker must still carry its ORIGINAL path
      // (read from the in-memory row before the DB was blanked).
      const sendMock = vi.mocked(sendRuntimeCommand);
      const stop = sendMock.mock.calls.find(([, c]) => c.type === "StopAgent");
      expect(stop?.[1]).toMatchObject({
        type: "StopAgent",
        keepWorktree: false,
        expectedExecutionGeneration: 0,
      });
      const remove = sendMock.mock.calls.find(([, c]) => c.type === "RemoveWorktree");
      expect(remove?.[1]).toMatchObject({
        type: "RemoveWorktree",
        worktreePath: "/w2",
        expectedAgentId: String(s.worker?.id),
        expectedExecutionGeneration: 0,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("cleanupTaskWorktrees: a replacement execution keeps its tree", () => {
  async function liveCoordinator() {
    const { db, pglite } = await createTestDatabase();
    const { s } = await cleanupFixture(db, {
      withWorker: false,
      coordinatorState: "working",
    });
    await db
      .update(agents)
      .set({ turnIncarnationId: crypto.randomUUID(), worktreePath: "/w1" })
      .where(eq(agents.id, s.coordinator.id));
    return { db, pglite, s };
  }

  it("keeps the row and skips the session purge when the stop reports replacementOwned", async () => {
    const { db, pglite, s } = await liveCoordinator();
    try {
      ackStopAsReplacementOwned();
      await expect(
        cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r", {
          purgeSessions: true,
        }),
      ).rejects.toThrow("unresolved");

      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(row?.worktreePath).toBe("/w1");
      expect(row?.state).toBe("working");
      const types = vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type);
      expect(types).toContain("StopAgent");
      expect(types).not.toContain("PurgeAgentSession");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not blank a row whose spawn incarnation changed during the stop", async () => {
    const { db, pglite, s } = await liveCoordinator();
    try {
      const respawned = crypto.randomUUID();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "StopAgent") {
          // An ordinary respawn lands while the stop is in flight: same
          // generation, new incarnation.
          await db
            .update(agents)
            .set({ turnIncarnationId: respawned })
            .where(eq(agents.id, s.coordinator.id));
        }
        return ack;
      });
      await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r");

      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(row?.turnIncarnationId).toBe(respawned);
      expect(row?.worktreePath).toBe("/w1");
      expect(row?.state).toBe("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("cleanupTaskWorktrees: per-agent immutable execution repository", () => {
  it("removes worktrees and purges transcripts against each agent snapshot, not the host task repo", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await cleanupFixture(db, {
        withWorker: true,
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      if (!s.worker) throw new Error("worker missing");
      const workerId = s.worker.id;
      const targetId = ulid();
      await db.insert(projects).values({
        id: targetId,
        accountId: s.accountId,
        slug: "cleanup-target",
      });
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: targetId },
        {
          repoUrl: "https://github.com/target/cleanup",
          defaultBranch: "target-main",
          forgeRepoId: "123",
        },
      );
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: targetId,
        plaintext: "target-token",
      });
      // The test commit must compile/run before the production migration exists.
      // IF NOT EXISTS makes the same setup harmless once the real columns land.
      await db.execute(sql`alter table agents add column if not exists execution_repo jsonb`);
      await db.execute(sql`alter table agents add column if not exists execution_project_id text`);
      await db.execute(sql`
        update agents
        set execution_repo = ${JSON.stringify({
          kind: "git",
          projectId: targetId,
          repoUrl: "https://github.com/target/cleanup",
          defaultBranch: "target-main",
          gitProvider: "github",
          readOnly: true,
        })}::jsonb,
        execution_project_id = ${targetId}
        where id = ${s.worker.id}
      `);
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));

      await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r", { purgeSessions: true });

      const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
      const hostRemove = commands.find(
        (command) => command.type === "RemoveWorktree" && command.worktreePath === "/w1",
      );
      const targetRemove = commands.find(
        (command) => command.type === "RemoveWorktree" && command.worktreePath === "/w2",
      );
      expect(hostRemove).toBeDefined();
      expect(targetRemove).toBeDefined();
      expect(hostRemove).not.toHaveProperty("repoUrl");
      expect(targetRemove).not.toHaveProperty("repoUrl");

      const hostPurge = commands.find(
        (command) =>
          command.type === "PurgeAgentSession" && command.agentId === String(s.coordinator.id),
      );
      const targetPurge = commands.find(
        (command) => command.type === "PurgeAgentSession" && command.agentId === String(workerId),
      );
      expect(hostPurge).toMatchObject({
        taskId: s.taskId,
        worktreePath: "/w1",
        expectedExecutionGeneration: 0,
      });
      expect(hostPurge).not.toHaveProperty("repoUrl");
      expect(targetPurge).toMatchObject({
        taskId: s.taskId,
        expectedExecutionGeneration: 0,
        worktreePath: "/w2",
        repoUrl: "https://github.com/target/cleanup",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("permanent session retirement", () => {
  it("replays the original invalidated execution despite the superseding projection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, runtimeId } = await cleanupFixture(db, {
        withWorker: false,
        coordinatorState: "errored",
      });
      const agentId = String(s.coordinator.id);
      const incarnation = crypto.randomUUID();
      const path = "/repo/worktrees/legacy/1";
      const repoUrl = "https://github.com/org/original";
      await db
        .update(agents)
        .set({
          executionGeneration: 3,
          turnIncarnationId: incarnation,
          errorType: "execution_repo_invalidated",
          worktreePath: "",
          sessionId: null,
        })
        .where(eq(agents.id, s.coordinator.id));
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      if (!state) throw new Error("Missing task state");
      const [effect] = await db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: s.taskId,
          target: agentId,
          effectKind: "runtime_stop",
          state: "succeeded",
          originCycle: state.cycle,
          runtimeId,
          agentId,
          executionGeneration: 2,
          spawnIncarnationId: incarnation,
          payload: {
            reason: "execution scope invalidated",
            executionInvalidationCleanup: {
              supersedingExecutionGeneration: 3,
              worktreePath: path,
              repoUrl,
              purgeSession: true,
            },
          },
        })
        .returning();
      if (!effect) throw new Error("Missing invalidation effect");
      const send = vi.mocked(sendRuntimeCommand);
      const deletion = () => cleanupTaskWorktrees(db, s.taskId, null, { purgeSessions: true });
      await deletion();
      await deletion();
      expect(send.mock.calls.map((call) => call[1])).toEqual(
        Array(2).fill({
          type: "PurgeAgentSession",
          agentId,
          taskId: s.taskId,
          repoUrl,
          worktreePath: path,
          expectedExecutionGeneration: 2,
          expectedSpawnIncarnationId: incarnation,
        }),
      );
      expect(send.mock.calls[0]?.[4]).toBe(send.mock.calls[1]?.[4]);
      expect(send.mock.calls[0]?.[6]?.policy?.kind).toBe("invalidated-session-purge");
      await db.delete(taskEffects).where(eq(taskEffects.id, effect.id));
      send.mockClear();
      await expect(deletion()).rejects.toThrow("unresolved");
      expect(send).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the frozen closure address after path clearing and refuses a replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, runtimeId } = await cleanupFixture(db, {
        withWorker: false,
        coordinatorState: "unknown",
      });
      const repoUrl = "https://github.com/org/shared-route";
      const verifiedOwner = {
        provider: "github" as const,
        forgeOrigin: "https://github.com",
        repositoryId: "44",
      };
      const spawnIncarnationId = crypto.randomUUID();
      const sessionOwner = {
        runtimeId,
        agentId: s.coordinator.id,
        executionGeneration: 5,
        spawnIncarnationId,
        repoUrl,
        verifiedOwner,
        worktreePath: "/repos/worktrees/historical/1",
      };
      await db
        .update(agents)
        .set({
          executionGeneration: 5,
          turnIncarnationId: spawnIncarnationId,
          worktreePath: "",
          sessionId: null,
          executionRepo: {
            kind: "git",
            projectId: s.projectId,
            readOnly: false,
            gitProvider: "github",
            defaultBranch: "main",
            repoUrl,
            effectiveRepoUrl: repoUrl,
            verifiedOwner,
          },
        })
        .where(eq(agents.id, s.coordinator.id));
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      if (!state) throw new Error("Missing task state");
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: s.taskId,
        target: s.taskId,
        effectKind: "task_data_purge",
        originCycle: state.cycle,
        state: "succeeded",
        payload: { sessionOwners: [sessionOwner] },
      });
      const send = vi.mocked(sendRuntimeCommand);
      const deletion = () => cleanupTaskWorktrees(db, s.taskId, null, { purgeSessions: true });
      await deletion();
      expect(send.mock.calls.map((call) => call[1])).toEqual([
        {
          type: "PurgeAgentSession",
          agentId: String(s.coordinator.id),
          taskId: s.taskId,
          expectedExecutionGeneration: 5,
          expectedSpawnIncarnationId: spawnIncarnationId,
          worktreePath: sessionOwner.worktreePath,
          repoUrl,
          verifiedOwner,
        },
      ]);

      // A new execution of the same route must not inherit the original purge.
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));
      send.mockClear();
      await expect(deletion()).rejects.toThrow("unresolved");
      expect(send).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps batch ids stable and continues after one local runtime refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, runtimeId } = await cleanupFixture(db, {
        taskStatus: "completed",
        withWorker: true,
      });
      if (!s.worker) throw new Error("Missing worker");
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      if (!state) throw new Error("Missing task state");
      const sessions = [s.coordinator.id, s.worker.id].map((agentId, index) => ({
        agentId,
        repoUrl: null,
        executionGeneration: 8 + index,
        spawnIncarnationId: crypto.randomUUID(),
      }));
      const [closure] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskCompleted")));
      if (!closure) throw new Error("Missing closure");
      const [parent] = preallocateEffectIntents([
        {
          kind: "task_data_purge",
          target: s.taskId,
          payload: { sessionOwners: sessions.map((session) => ({ ...session, runtimeId })) },
        },
      ]);
      if (!parent) throw new Error("Missing parent");
      await db.transaction((tx) =>
        armLifecycleEffects(
          tx,
          { taskId: s.taskId, lifecycleEventId: closure.id, originCycle: state.cycle },
          [parent],
        ),
      );
      await runEffectSweep(db, { lane: "db", effectIds: [parent.id] });
      const [child] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "agent_session_purge")),
        );
      if (!child) throw new Error("Missing purge child");
      const writes: {
        command: Parameters<typeof sendRuntimeCommand>[1];
        id: string;
      }[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await shortenEffectLease(db, child.id);
        const ack = await observeFencedWrite(args, "session-purge", (id) => {
          writes.push({ command: args[1], id });
        });
        expect(await effectLeaseRemainingMs(db, child.id)).toBeGreaterThan(
          (args[2] ?? DEFAULT_COMMAND_TIMEOUT_MS) + 2_000,
        );
        if (writes.length === 1)
          throw new CommandAckRejectedError(
            ack.commandId,
            "Pinned session is temporarily unavailable",
          );
        return ack;
      });
      const sweep = async () => {
        const effectIds = [child.id];
        await runEffectSweep(db, {
          lane: "runtime",
          runtimeId,
          effectIds,
          now: await effectRetryClock(db, { effectIds }),
        });
        const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
        return row;
      };
      expect(await sweep()).toMatchObject({ state: "pending", attempts: 1 });
      const firstPass = [...writes];
      expect(firstPass).toHaveLength(2);
      expect(firstPass.map(({ command }) => command)).toEqual(
        sessions.map((session) => ({
          type: "PurgeAgentSession",
          taskId: s.taskId,
          agentId: String(session.agentId),
          expectedExecutionGeneration: session.executionGeneration,
          expectedSpawnIncarnationId: session.spawnIncarnationId,
        })),
      );
      expect(firstPass.map((w) => w.id)).toEqual([expect.any(String), expect.any(String)]);
      expect(firstPass[0]?.id).not.toBe(firstPass[1]?.id);
      expect(await sweep()).toMatchObject({ state: "succeeded", attempts: 2 });
      expect(writes.slice(2)).toEqual(firstPass);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("cleanupTaskWorktrees: upload retention", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-worktree-cleanup-"));
    process.env.UPLOADS_DIR = testDir;
    resetServerEnvCache();
  });

  afterEach(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true });
    }
    delete process.env.UPLOADS_DIR;
    resetServerEnvCache();
  });

  async function seedUpload(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    s: { projectId: string; taskId: string; userId: string },
  ) {
    const uploadId = crypto.randomUUID();
    const blobId = await storeTestBlob(db, "PDF");
    await db.insert(uploads).values({
      id: uploadId,
      projectId: s.projectId,
      taskId: s.taskId,
      uploadedBy: s.userId,
      filename: "spec.pdf",
      blobId,
      sizeBytes: 3,
      mimeType: "application/pdf",
    });
    return { uploadId, blobId };
  }

  it("preserves the task's upload rows and files on terminal cleanup", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await cleanupFixture(db, {
        withWorker: false,
        taskSlug: "task-1",
        taskNumber: 1,
      });
      const { uploadId, blobId } = await seedUpload(db, s);

      await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r");

      // Row + file survive.
      const rows = await db.select().from(uploads).where(eq(uploads.taskId, s.taskId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(uploadId);
      expect(await storedBlobExists(db, blobId)).toBe(true);

      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.some(([, command]) =>
            Object.prototype.hasOwnProperty.call(command, "taskTmpDir"),
          ),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("deletes the task's upload rows + files when deleteAllUploads is set (hard delete)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await cleanupFixture(db, {
        withWorker: false,
        taskSlug: "task-1",
        taskNumber: 1,
      });
      const { blobId } = await seedUpload(db, s);

      await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r", {
        deleteAllUploads: true,
      });

      const rows = await db.select().from(uploads).where(eq(uploads.taskId, s.taskId));
      expect(rows).toHaveLength(0);
      expect(await storedBlobExists(db, blobId)).toBe(true);
      await reclaimStoredFiles(db);
      expect(await storedBlobExists(db, blobId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * The effect never cleans a tree in place any more.
 *
 * It is armed only by a closure that means to reclaim the directory, so the
 * project cleanup command has nothing to shrink here — a failed close arms
 * `runtime_stop` instead and leaves the tree, the uploads and the task tmp dir
 * exactly as the agent left them. The cleanup command on a retired
 * agent's workspace lives on in the retention sweep.
 */
describe("cleanupTaskWorktreeEffect: reclaims, never cleans in place", () => {
  const OWNER = {
    effectId: "01JEFFECT0000000000000000A",
    worktreePath: "/w1",
  };

  async function reclaimFixture(opts: { agentLive: boolean }) {
    const { db, pglite } = await createTestDatabase();
    const { s, runtimeId } = await cleanupFixture(db, {
      withWorker: false,
    });
    // Configured on purpose: a project WITH a cleanup command must still see no
    // CleanWorktree from this path.
    await db
      .update(projects)
      .set({ cleanupCommand: "cargo clean" })
      .where(eq(projects.id, s.projectId));
    const incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        turnIncarnationId: incarnation,
        worktreePath: "/w1",
        state: opts.agentLive ? "working" : "unknown",
        pid: opts.agentLive ? 4242 : null,
      })
      .where(eq(agents.id, s.coordinator.id));
    return { db, pglite, s, runtimeId, incarnation };
  }

  const sentTypes = () => vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type);

  it("retries a lost ACK with the same qualified receipt and never purges after a store refusal", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: true });
    try {
      const repository = {
        repoUrl: "https://www.github.com/o/retained",
        verifiedOwner: {
          provider: "github" as const,
          forgeOrigin: "https://github.com",
          repositoryId: "27",
        },
      };
      const worktreePath = `/repos/worktrees/frozen-store/${String(s.coordinator.id)}`;
      await db
        .update(agents)
        .set({
          sessionId: "session-S",
          worktreePath,
          executionRepo: {
            kind: "git",
            projectId: s.projectId,
            repoUrl: "https://github.com/o/retained",
            effectiveRepoUrl: repository.repoUrl,
            verifiedOwner: repository.verifiedOwner,
            gitProvider: "github",
            defaultBranch: "main",
            readOnly: false,
          },
        })
        .where(eq(agents.id, s.coordinator.id));
      const input = {
        ...OWNER,
        agentId: s.coordinator.id,
        taskId: s.taskId,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        worktreePath,
        repository,
        purgeSessions: true,
      };
      let failure: "lost" | "refused" | undefined = "lost";
      const send = vi.mocked(sendRuntimeCommand);
      send.mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        const command = args[1];
        if (command.type === "RemoveWorktree" && failure) {
          const commandId = args[4];
          if (!commandId) throw new Error("Missing removal command ID");
          if (failure === "refused")
            throw new CommandAckRejectedError(commandId, "replacement store");
          throw new CommandAckLostError({
            runtimeId,
            commandId,
            commandType: command.type,
            dispatchedAt: new Date(),
            message: "ACK lost after removal",
          });
        }
        return ack;
      });
      await expect(cleanupTaskWorktreeEffect(db, input)).rejects.toThrow("ACK lost");
      expect(sentTypes()).toEqual(["StopAgent", "RemoveWorktree"]);
      expect(send.mock.calls[0]?.[1]).toMatchObject({ keepWorktree: true });
      const original = send.mock.calls[1];
      expect(original?.[1]).toMatchObject({ ...repository, worktreePath });

      send.mockClear();
      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...input,
          repository: {
            ...repository,
            verifiedOwner: { ...repository.verifiedOwner, repositoryId: "28" },
          },
        }),
      ).resolves.toEqual({ outcome: "unrecoverable", code: "source_cleanup_owner_changed" });
      expect(send).not.toHaveBeenCalled();

      failure = "refused";
      send.mockClear();
      await expect(cleanupTaskWorktreeEffect(db, input)).rejects.toThrow("replacement store");
      expect(sentTypes()).toEqual(["StopAgent", "RemoveWorktree"]);
      expect(send.mock.calls[1]?.[1]).toEqual(original?.[1]);
      expect(send.mock.calls[1]?.[4]).toEqual(original?.[4]);
      const [retained] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(retained).toMatchObject({ worktreePath, sessionId: "session-S", state: "working" });

      failure = undefined;
      send.mockClear();
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({ outcome: "removed" });
      expect(sentTypes()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the future cleanup token when a workspace disappears before closure", async () => {
    const { db, pglite, s, runtimeId } = await reclaimFixture({ agentLive: false });
    try {
      const worktreePath = `/repos/worktrees/repo/${String(s.coordinator.id)}`;
      await db.update(agents).set({ worktreePath }).where(eq(agents.id, s.coordinator.id));
      let artifactsPresent = true;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "ListRetainedMetadata")
          return {
            ...(await acceptRuntimeCommand(...args)),
            result: { entries: [], nextCursor: null },
          };
        if (command.type === "ListWorktrees") {
          return {
            ...(await acceptRuntimeCommand(...args)),
            result: {
              entries: [],
              unparsed: [],
              nextCursor: null,
              ...(command.checkPaths
                ? { missingPaths: [worktreePath], artifactFreePaths: [] }
                : {}),
            },
          };
        }
        if (command.type === "RemoveWorktree") artifactsPresent = false;
        return acceptRuntimeCommand(...args);
      });
      expect((await sweepWorktrees(db, { runtimeId })).staleRefsCleared).toBe(0);
      expect(artifactsPresent).toBe(true);
      const [retained] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(retained?.worktreePath).toBe(worktreePath);
      const preClose = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "worktree_cleanup")),
        );
      expect(preClose).toEqual([]);

      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        eagerDevNotification: false,
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "worktree_cleanup")),
        );
      if (!effect) throw new Error("Missing terminal cleanup effect");
      const payload = EFFECT_INTENT_SPECS.worktree_cleanup.payloadSchema.parse(effect.payload);
      expect(payload.worktreePath).toBe(worktreePath);
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...payload,
          effectId: effect.id,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          originCycle: effect.originCycle,
        }),
      ).resolves.toEqual({ outcome: "removed" });
      expect(sentTypes()).toEqual(["RemoveWorktree"]);
      expect(artifactsPresent).toBe(false);
      const [cleared] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(cleared?.worktreePath).toBe("");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves a partial cleanup retry when the worktree directory disappears", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: false });
    try {
      const worktreePath = `/repos/worktrees/repo/${String(s.coordinator.id)}`;
      const input = {
        effectId: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        worktreePath,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        purgeSessions: true,
      };
      await db.update(agents).set({ worktreePath }).where(eq(agents.id, s.coordinator.id));
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, s.taskId));
      const [state] = await db
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      if (!state) throw new Error("Missing task state");
      await db.insert(taskEffects).values({
        id: input.effectId,
        taskId: s.taskId,
        effectKind: "worktree_cleanup",
        target: String(input.agentId),
        originCycle: state.cycle,
        payload: {
          worktreePath,
          runtimeId,
          executionGeneration: input.executionGeneration,
          spawnIncarnationId: incarnation,
          purgeSessions: true,
        },
      });
      let directoryPresent = true;
      let artifactsPresent = true;
      const send = vi.mocked(sendRuntimeCommand);
      send.mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "RemoveWorktree") {
          await acceptRuntimeCommand(...args);
          directoryPresent = false;
          throw new CommandAckRejectedError("remove", "artifact removal failed");
        }
        return acceptRuntimeCommand(...args);
      });
      await expect(cleanupTaskWorktreeEffect(db, input)).rejects.toThrow("artifact removal failed");
      expect(directoryPresent).toBe(false);
      expect(artifactsPresent).toBe(true);
      await db
        .update(taskEffects)
        .set({
          state: "pending",
          attempts: 1,
          retryNotBefore: new Date(Date.now() + 60_000),
        })
        .where(eq(taskEffects.id, input.effectId));

      send.mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type === "ListRetainedMetadata")
          return {
            ...(await acceptRuntimeCommand(...args)),
            result: { entries: [], nextCursor: null },
          };
        if (command.type === "ListWorktrees") {
          const result = {
            entries: [],
            unparsed: [],
            nextCursor: null,
            ...(command.checkPaths
              ? { missingPaths: directoryPresent ? [] : [worktreePath], artifactFreePaths: [] }
              : {}),
          };
          return { ...(await acceptRuntimeCommand(...args)), result };
        }
        if (command.type === "RemoveWorktree") artifactsPresent = false;
        return acceptRuntimeCommand(...args);
      });
      expect((await sweepWorktrees(db, { runtimeId })).staleRefsCleared).toBe(0);
      const [retained] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(retained?.worktreePath).toBe(worktreePath);

      send.mockClear();
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({ outcome: "removed" });
      expect(sentTypes()).toEqual(["RemoveWorktree", "PurgeAgentSession"]);
      expect(artifactsPresent).toBe(false);
      const [cleared] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(cleared?.worktreePath).toBe("");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stops a live owner with keepWorktree false and cleans nothing in place", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: true });
    try {
      await cleanupTaskWorktreeEffect(db, {
        ...OWNER,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      });

      const stop = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, c]) => c)
        .find((c) => c.type === "StopAgent");
      expect(stop).toMatchObject({ keepWorktree: false });
      expect(sentTypes()).not.toContain("CleanWorktree");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the replacement's path, state and session when the stop reports replacementOwned", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: true });
    try {
      ackStopAsReplacementOwned();
      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...OWNER,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          purgeSessions: true,
        }),
      ).resolves.toEqual({ outcome: "unrecoverable", code: "source_cleanup_owner_changed" });

      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(row?.worktreePath).toBe("/w1");
      expect(row?.state).toBe("working");
      expect(row?.pid).toBe(4242);
      expect(sentTypes()).toEqual(["StopAgent"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("removes an exited owner's tree and blanks the path", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: false });
    try {
      const input = {
        ...OWNER,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      };
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({ outcome: "removed" });

      const types = sentTypes();
      expect(types).toContain("RemoveWorktree");
      expect(types).not.toContain("CleanWorktree");
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
      expect(row?.worktreePath).toBe("");
      expect(row?.workspaceCleanedAt).toBeNull();

      const commandCount = vi.mocked(sendRuntimeCommand).mock.calls.length;
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({
        outcome: "already_removed",
      });
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(commandCount);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recognizes equivalent eager cleanup during its stop acknowledgement", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: true });
    try {
      let eagerCleanupRan = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (!eagerCleanupRan && args[1].type === "StopAgent") {
          eagerCleanupRan = true;
          await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r");
        }
        return ack;
      });

      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...OWNER,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        }),
      ).resolves.toEqual({ outcome: "already_removed" });
      expect(eagerCleanupRan).toBe(true);
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(row).toMatchObject({ worktreePath: "", state: "unknown", pid: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["path", "generation", "incarnation"])(
    "refuses a changed %s owner during its stop acknowledgement",
    async (changed) => {
      const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: true });
      try {
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          await db
            .update(agents)
            .set({
              worktreePath: changed === "path" ? "/replacement" : "",
              ...(changed === "generation" ? { executionGeneration: 1 } : {}),
              ...(changed === "incarnation" ? { turnIncarnationId: crypto.randomUUID() } : {}),
            })
            .where(eq(agents.id, s.coordinator.id));
          return ack;
        });
        await expect(
          cleanupTaskWorktreeEffect(db, {
            ...OWNER,
            taskId: s.taskId,
            agentId: s.coordinator.id,
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
          }),
        ).resolves.toEqual({ outcome: "unrecoverable", code: "source_cleanup_owner_changed" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("treats an already-empty frozen path as removed without a RemoveWorktree command", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: false });
    try {
      await db.update(agents).set({ worktreePath: "" }).where(eq(agents.id, s.coordinator.id));
      const input = {
        ...OWNER,
        worktreePath: "",
        taskId: s.taskId,
        agentId: s.coordinator.id,
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      };

      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({ outcome: "removed" });
      expect(sentTypes()).not.toContain("RemoveWorktree");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /** An errored row whose process the runtime lost: the stop is still sent. */
  async function erroredOwnerFixture(stopRejection: (agentId: number) => string) {
    const fixture = await reclaimFixture({ agentLive: true });
    await fixture.db
      .update(agents)
      .set({ state: "errored", pid: null })
      .where(eq(agents.id, fixture.s.coordinator.id));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "StopAgent") {
        throw new CommandAckRejectedError("stop", stopRejection(fixture.s.coordinator.id));
      }
      return ack;
    });
    return fixture;
  }

  it.each([
    { label: "a populated", worktreePath: "/w1", commands: ["StopAgent", "RemoveWorktree"] },
    { label: "an empty", worktreePath: "", commands: ["StopAgent"] },
  ])(
    "reclaims $label path after the runtime disclaims the stopped agent as unknown",
    async ({ worktreePath, commands }) => {
      const { db, pglite, s, runtimeId, incarnation } = await erroredOwnerFixture(
        (agentId) => `unknown agent: ${String(agentId)}`,
      );
      try {
        await db.update(agents).set({ worktreePath }).where(eq(agents.id, s.coordinator.id));
        await expect(
          cleanupTaskWorktreeEffect(db, {
            ...OWNER,
            worktreePath,
            taskId: s.taskId,
            agentId: s.coordinator.id,
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
          }),
        ).resolves.toEqual({ outcome: "removed" });

        expect(sentTypes()).toEqual(commands);
        const remove = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map(([, c]) => c)
          .find((c) => c.type === "RemoveWorktree");
        if (worktreePath) {
          expect(remove).toMatchObject({
            worktreePath,
            expectedAgentId: String(s.coordinator.id),
            expectedExecutionGeneration: 0,
            expectedSpawnIncarnationId: incarnation,
          });
        }
        const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(row).toMatchObject({ worktreePath: "", state: "unknown", pid: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    (agentId: number) =>
      `spawn incarnation mismatch for agent ${String(agentId)}: expected Some(..), found Some(..)`,
    () => "unknown agent: 999999",
  ])("keeps the exact owner when the stop is rejected otherwise (%#)", async (rejection) => {
    const { db, pglite, s, runtimeId, incarnation } = await erroredOwnerFixture(rejection);
    try {
      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...OWNER,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        }),
      ).rejects.toBeInstanceOf(CommandAckRejectedError);

      expect(sentTypes()).toEqual(["StopAgent"]);
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(row).toMatchObject({ worktreePath: "/w1", state: "errored" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  const DENIAL =
    'unlink ".s.PGSQL.5432.lock" denied: containing directory is uid 999 gid 1000 mode 1775';

  it.each([
    { label: "RemoveWorktree", agentLive: false, commands: ["RemoveWorktree"] },
    { label: "StopAgent", agentLive: true, commands: ["StopAgent"] },
  ])(
    "ends permanently when $label is rejected as cleanup_permission_denied",
    async ({ label, agentLive, commands }) => {
      const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === label) {
          throw new CommandAckRejectedError("cmd", DENIAL, "cleanup_permission_denied");
        }
        return ack;
      });
      try {
        await expect(
          cleanupTaskWorktreeEffect(db, {
            ...OWNER,
            taskId: s.taskId,
            agentId: s.coordinator.id,
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
          }),
        ).resolves.toEqual({
          outcome: "unrecoverable",
          code: "cleanup_permission_denied",
          detail: DENIAL,
        });
        expect(sentTypes()).toEqual(commands);
        const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(row?.worktreePath).toBe("/w1");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps an uncoded RemoveWorktree rejection retryable", async () => {
    const { db, pglite, s, runtimeId, incarnation } = await reclaimFixture({ agentLive: false });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "RemoveWorktree") throw new CommandAckRejectedError("cmd", DENIAL);
      return ack;
    });
    try {
      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...OWNER,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        }),
      ).rejects.toBeInstanceOf(CommandAckRejectedError);
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(row?.worktreePath).toBe("/w1");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("closed-owner validator recycle successor", () => {
  /**
   * A closed task whose agent a validator recycle, confirmed after the close,
   * advanced from generation 0 to 1 under the same runtime and incarnation.
   */
  async function recycledClosedOwner(opts: { path?: string } = {}) {
    const { db, pglite } = await createTestDatabase();
    const { s, runtimeId } = await cleanupFixture(db, {
      withWorker: false,
    });
    const incarnation = crypto.randomUUID();
    const agentId = s.coordinator.id;
    await db
      .update(agents)
      .set({
        turnIncarnationId: incarnation,
        worktreePath: opts.path ?? "/w1",
        state: "unknown",
        pid: null,
        executionGeneration: 1,
        validatorRecycleToken: `validator:${String(agentId)}:recycle:0`,
        validatorRecycleStopConfirmedAt: new Date(),
      })
      .where(eq(agents.id, agentId));
    await db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: new Date() })
      .where(eq(taskStates.taskId, s.taskId));
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    const cycle = state?.cycle ?? 1;
    const input = {
      effectId: ulid(),
      taskId: s.taskId,
      agentId,
      worktreePath: "/w1",
      runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      originCycle: cycle,
    };
    const armDeadCleanup = async (overrides: { lastError?: string } = {}) => {
      const id = ulid();
      await db.insert(taskEffects).values({
        id,
        taskId: s.taskId,
        effectKind: "worktree_cleanup",
        target: String(agentId),
        state: "dead",
        originCycle: cycle,
        lastError: overrides.lastError ?? "source_cleanup_owner_changed",
        attempts: 1,
        payload: {
          worktreePath: "/w1",
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        },
      });
      return id;
    };
    return { db, pglite, s, runtimeId, incarnation, input, cycle, armDeadCleanup };
  }

  const sentTypes = () => vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c.type);

  it("removes the frozen tree as the recycle-confirmed owner", async () => {
    const { db, pglite, s, input } = await recycledClosedOwner();
    try {
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({ outcome: "removed" });
      const remove = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, c]) => c)
        .find((c) => c.type === "RemoveWorktree");
      expect(remove).toMatchObject({ expectedExecutionGeneration: 1 });
      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(row).toMatchObject({ worktreePath: "", executionGeneration: 1 });
      // A replay after the path CAS is the same receipt.
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({
        outcome: "already_removed",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("treats a sweeper-cleared path as already removed", async () => {
    const { db, pglite, input } = await recycledClosedOwner({ path: "" });
    try {
      await expect(cleanupTaskWorktreeEffect(db, input)).resolves.toEqual({
        outcome: "already_removed",
      });
      expect(sentTypes()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["the task is open", "open"],
    ["the cycle differs", "cycle"],
    ["the recycle is unconfirmed", "unconfirmed"],
    ["the incarnation changed", "incarnation"],
    ["the generation moved twice", "generation"],
  ] as const)("keeps owner_changed when %s", async (_label, variant) => {
    const { db, pglite, s, input } = await recycledClosedOwner();
    try {
      if (variant === "open")
        await db
          .update(taskStates)
          .set({ phase: "execute", outcome: null, closureCause: null, finishedAt: null })
          .where(eq(taskStates.taskId, s.taskId));
      if (variant === "unconfirmed")
        await db
          .update(agents)
          .set({ validatorRecycleStopConfirmedAt: null })
          .where(eq(agents.id, s.coordinator.id));
      if (variant === "incarnation")
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, s.coordinator.id));
      if (variant === "generation")
        await db
          .update(agents)
          .set({ executionGeneration: 2 })
          .where(eq(agents.id, s.coordinator.id));
      await expect(
        cleanupTaskWorktreeEffect(db, {
          ...input,
          originCycle: variant === "cycle" ? input.originCycle + 1 : input.originCycle,
        }),
      ).resolves.toEqual({ outcome: "unrecoverable", code: "source_cleanup_owner_changed" });
      expect(sentTypes()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms only wedged closure cleanups, once", async () => {
    const { db, pglite, armDeadCleanup } = await recycledClosedOwner();
    try {
      const wedged = await armDeadCleanup();
      const other = await armDeadCleanup({ lastError: "source_runtime_deleted" });
      await expect(repairRecycleWedgedCleanups(db)).resolves.toBe(1);
      const rows = await db.select().from(taskEffects);
      expect(rows.find((row) => row.id === wedged)).toMatchObject({
        state: "pending",
        lastError: null,
        attempts: 0,
      });
      expect(rows.find((row) => row.id === other)).toMatchObject({ state: "dead" });
      await expect(repairRecycleWedgedCleanups(db)).resolves.toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms a cleanup whose tree a sweeper already cleared", async () => {
    const { db, pglite, armDeadCleanup } = await recycledClosedOwner({ path: "" });
    try {
      const wedged = await armDeadCleanup();
      await expect(repairRecycleWedgedCleanups(db)).resolves.toBe(1);
      const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, wedged));
      expect(row?.state).toBe("pending");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes nothing when the scanned row changed before the re-arm", async () => {
    const { db, pglite, armDeadCleanup } = await recycledClosedOwner();
    try {
      const wedged = await armDeadCleanup();
      // A contender re-armed and a worker settled the row again between this
      // scan and its lock: the CAS token no longer matches.
      const original = db.transaction.bind(db);
      let raced = false;
      vi.spyOn(db, "transaction").mockImplementation(async (fn, config) => {
        if (!raced) {
          raced = true;
          await db
            .update(taskEffects)
            .set({ updatedAt: new Date(Date.now() + 1000) })
            .where(eq(taskEffects.id, wedged));
        }
        return original(fn, config);
      });
      await expect(repairRecycleWedgedCleanups(db)).resolves.toBe(0);
      const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, wedged));
      expect(row?.state).toBe("dead");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("terminal cleanup keeps the coordinator's stop record", () => {
  const at = new Date("2026-10-16T02:55:00.000Z");
  const cases = [
    {
      label: "a completed shutdown",
      markers: { shutdownRequestedAt: at },
      shutdownRequestedAt: at,
    },
    {
      label: "a shutdown interrupted mid-dream",
      markers: { shutdownRequestedAt: at, dreamingRequestedAt: new Date(at.getTime() + 1_000) },
      shutdownRequestedAt: at,
    },
    {
      label: "a stop still waiting in the dream queue",
      markers: { dreamingQueuedAt: at },
      shutdownRequestedAt: at,
    },
    {
      label: "a dormancy dreamer that was never stopped",
      markers: { dreamingRequestedAt: at },
      shutdownRequestedAt: null,
    },
  ] as const;

  it.each(
    cases.flatMap((c) => [
      { ...c, path: "effect" as const },
      { ...c, path: "eager" as const },
    ]),
  )("$path path, $label", async ({ markers, shutdownRequestedAt, path }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, runtimeId } = await cleanupFixture(db, {
        withWorker: true,
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      if (!s.worker) throw new Error("missing worker");
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnation, pid: null, ...markers })
        .where(eq(agents.id, s.worker.id));

      if (path === "effect") {
        await expect(
          cleanupTaskWorktreeEffect(db, {
            effectId: ulid(),
            taskId: s.taskId,
            agentId: s.worker.id,
            worktreePath: "/w2",
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
          }),
        ).resolves.toEqual({ outcome: "removed" });
      } else {
        await cleanupTaskWorktrees(db, s.taskId, "https://github.com/o/r");
      }

      const [row] = await db.select().from(agents).where(eq(agents.id, s.worker.id));
      expect(row).toMatchObject({
        state: "unknown",
        worktreePath: "",
        shutdownRequestedAt,
        dreamingRequestedAt: null,
        dreamingQueuedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
