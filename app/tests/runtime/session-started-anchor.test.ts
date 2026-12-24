import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { TEST_SPAWN_INCARNATION_ID, testSignalContext } from "../helpers/runtime-signal";
/**
 * `agents.sessionStartedAt` — when the CURRENT context began.
 *
 * The validator context budget (`maybeRecycleValidator`) counts completed todos
 * from this anchor. It used to count from `lastSpawnAt`, which the
 * `AgentSpawned` handler moves on every process start including a `--resume`
 * that reattaches to the same CLI session with all of its context. Validators
 * idle out between passes and are respawned per delivery, so the window was
 * almost always empty and the budget never bound anything.
 *
 * Hence the rule under test: the same session id must NOT move the anchor, a
 * different one must, and an agent that was already mid-session when the column
 * shipped must get one on its next signal rather than living on the fallback.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { agents } from "@/server/db/schema";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    signalId: crypto.randomUUID(),
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called here");
    },
  });
}

function sessionStarted(
  agentId: number,
  sessionId: string,
  overrides: Partial<Extract<RuntimeSignal, { type: "SessionStarted" }>> = {},
): RuntimeSignal {
  return {
    type: "SessionStarted",
    agentId: String(agentId),
    executionGeneration: 0,
    spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    sessionId,
    resumable: true,
    ...overrides,
  };
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

describe("SessionStarted → sessionStartedAt", () => {
  it("establishes, promotes, never downgrades, and only replaces provisional history", async () => {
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
      await db
        .update(agents)
        .set({ sessionId: null, sessionStartedAt: null })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const read = async () =>
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];

      await handleRuntimeSignal(
        sessionStarted(workerAgentId, "sess-1", { resumable: false }),
        fakeCtx(runtimeId),
      );
      const first = await read();
      expect(first?.sessionId).toBe("sess-1");
      expect(first?.sessionProvisional).toBe(true);
      expect(first?.sessionStartedAt).toBeInstanceOf(Date);

      await handleRuntimeSignal(sessionStarted(workerAgentId, "sess-1"), fakeCtx(runtimeId));
      expect((await read())?.sessionProvisional).toBe(false);
      expect((await read())?.sessionStartedAt?.getTime()).toBe(first?.sessionStartedAt?.getTime());

      await handleRuntimeSignal(
        sessionStarted(workerAgentId, "sess-1", { resumable: false }),
        fakeCtx(runtimeId),
      );
      expect((await read())?.sessionProvisional).toBe(false);

      await handleRuntimeSignal(
        sessionStarted(workerAgentId, "sess-rejected", {
          resumable: false,
          replacesSessionId: "sess-1",
        }),
        fakeCtx(runtimeId),
      );
      expect((await read())?.sessionId).toBe("sess-1");

      await db
        .update(agents)
        .set({
          sessionId: "sess-provisional",
          sessionProvisional: true,
          promptSnapshot: "same initial prompt",
          promptSnapshotFingerprint: {
            version: 1,
            audience: "worker",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, workerAgentId));
      await handleRuntimeSignal(
        sessionStarted(workerAgentId, "stale-replacement", {
          spawnIncarnationId: crypto.randomUUID(),
          resumable: false,
          replacesSessionId: "sess-provisional",
        }),
        fakeCtx(runtimeId),
      );
      expect((await read())?.sessionId).toBe("sess-provisional");
      await handleRuntimeSignal(
        sessionStarted(workerAgentId, "sess-2", {
          resumable: false,
          replacesSessionId: "sess-provisional",
        }),
        fakeCtx(runtimeId),
      );
      const second = await read();
      expect(second?.sessionId).toBe("sess-2");
      expect(second?.sessionProvisional).toBe(true);
      expect(second?.promptSnapshot).toBe("same initial prompt");
      expect(second?.sessionStartedAt?.getTime()).toBeGreaterThanOrEqual(
        first?.sessionStartedAt?.getTime() ?? 0,
      );
      expect(second?.sessionStartedAt?.getTime()).not.toBe(first?.sessionStartedAt?.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("promotes the retained checkout session without restoring the ended run", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, { accountId });
      const { workerAgentId: agentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await db
        .update(agents)
        .set({
          sessionId: null,
          sessionProvisional: false,
          pid: 432,
          state: "working",
        })
        .where(eq(agents.id, agentId));
      await handleRuntimeSignal(
        sessionStarted(agentId, "provisional", { resumable: false }),
        fakeCtx(runtimeId),
      );
      await db.transaction((tx) =>
        requestAgentDataRemoval(tx, [{ runtimeId, agentId, scope: "checkout" }]),
      );
      const row = await removalPending(db, runtimeId, agentId);
      if (!row) throw new Error("Missing removal");
      await settleAgentDataRemoval(db, row, {
        done: true,
        session: {
          id: "ack-session",
          replaces: "provisional",
          resumable: false,
        },
      });
      const read = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0];
      const reset = await read();
      expect(reset).toMatchObject({
        sessionId: "ack-session",
        sessionProvisional: true,
        turnIncarnationId: null,
        pid: null,
        runtimeSpawnTerminalIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });
      await handleRuntimeSignal(
        sessionStarted(agentId, "late-session", { replacesSessionId: "ack-session" }),
        fakeCtx(runtimeId),
      );
      const promote = (sessionId: string) =>
        handleRuntimeSignal(
          {
            type: "SessionResumable",
            agentId: String(agentId),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            sessionId,
          },
          fakeCtx(runtimeId),
        );
      await promote("another-session");
      expect((await read())?.sessionProvisional).toBe(true);
      await promote("ack-session");
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(agentId),
          executionGeneration: 0,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          pid: 433,
          turnEpoch: 0,
        },
        fakeCtx(runtimeId),
      );
      expect(await read()).toMatchObject({
        sessionId: reset?.sessionId,
        sessionProvisional: false,
        sessionStartedAt: reset?.sessionStartedAt,
        turnIncarnationId: null,
        pid: null,
        state: "unknown",
        runtimeSpawnTerminalIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("promotes a matching session across incarnations and rejects wrong authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { runtimeId: otherRuntimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ sessionId: "sess-live", sessionProvisional: true, sessionStartedAt: new Date() })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        {
          type: "SessionResumable",
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          sessionId: "wrong-session",
        },
        fakeCtx(runtimeId),
      );
      expect(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0]
          ?.sessionProvisional,
      ).toBe(true);

      await handleRuntimeSignal(
        {
          type: "SessionResumable",
          agentId: String(workerAgentId),
          executionGeneration: 1,
          spawnIncarnationId: crypto.randomUUID(),
          sessionId: "sess-live",
        },
        fakeCtx(runtimeId),
      );
      await handleRuntimeSignal(
        {
          type: "SessionResumable",
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          sessionId: "sess-live",
        },
        fakeCtx(otherRuntimeId),
      );
      expect(
        (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0]
          ?.sessionProvisional,
      ).toBe(true);

      await handleRuntimeSignal(
        {
          type: "SessionResumable",
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          sessionId: "sess-live",
        },
        fakeCtx(runtimeId),
      );

      const row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row?.sessionId).toBe("sess-live");
      expect(row?.sessionProvisional).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects old-incarnation SessionStarted establishment while allowing resumability promotion", async () => {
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
      await db
        .update(agents)
        .set({ sessionId: null, sessionProvisional: false, sessionStartedAt: null })
        .where(eq(agents.id, workerAgentId));

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        sessionStarted(workerAgentId, "stale-establishment", {
          spawnIncarnationId: crypto.randomUUID(),
          resumable: false,
        }),
        fakeCtx(runtimeId),
      );
      let row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row).toMatchObject({
        sessionId: null,
        sessionProvisional: false,
        sessionStartedAt: null,
      });

      await db
        .update(agents)
        .set({ sessionId: "live-provisional", sessionProvisional: true })
        .where(eq(agents.id, workerAgentId));
      await handleRuntimeSignal(
        {
          type: "SessionResumable",
          agentId: String(workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          sessionId: "live-provisional",
        },
        fakeCtx(runtimeId),
      );
      row = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
      expect(row).toMatchObject({
        sessionId: "live-provisional",
        sessionProvisional: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
