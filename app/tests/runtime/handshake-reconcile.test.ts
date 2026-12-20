import { attachFixtureRepository } from "../helpers/fixtures";
import { runRuntimeReconciliationFollowups } from "@/server/task-state/seams/runtime-reconciliation";
import { waitFor } from "../helpers/assert";
import { makeGate } from "../helpers/db-gate";
import { TEST_CONNECTION_ID, testSignalContext } from "../helpers/runtime-signal";
/**
 * Tests for the adapter-reconciliation gate in handleHandshakeSignal.
 *
 * The gate uses `WHERE connectedAt IS NOT NULL` to decide whether this is the
 * first-ever handshake. `handleRuntimeSocketClosed` must NOT clear connectedAt
 * on disconnect — otherwise the gate re-fires on every redeploy, overwriting
 * role models whenever the reconnecting runtime has a narrower availableAdapters
 * list (the bug that swapped coordinator models across redeployments).
 *
 * Covers:
 * - First-ever install: no connectedAt anywhere → reconcile fires, unavailable
 *   model in a role gets rewritten.
 * - Post-redeploy reconnect: runtime has a prior connectedAt (gate sees it) →
 *   reconcile does NOT fire, role model is unchanged even though it isn't in the
 *   new availableAdapters list.
 * - Disconnect-doesn't-clear: after handleRuntimeSocketClosed, connectedAt is
 *   preserved and only status flips to 'disconnected'.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { WebSocket } from "ws";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { accounts, projects, roles, runtimes } from "@/server/db/schema";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { handleRuntimeSocketClosed } from "@/server/runtime/signals";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { trace } from "@opentelemetry/api";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { TestDb } from "../helpers/db";

const signalMocks = vi.hoisted(() => ({
  afterRoleChanged: null as null | ((projectId: string) => Promise<void>),
  publishRoleChanged: vi.fn(async (_db: object, projectId: string) => {
    await signalMocks.afterRoleChanged?.(projectId);
  }),
}));

vi.mock("@/server/engine/user-signals", () => ({
  publishForRuntime: vi.fn().mockResolvedValue(undefined),
  publishRoleChanged: signalMocks.publishRoleChanged,
  publishCommittedTaskMutation: vi.fn().mockResolvedValue(undefined),
  publishProjectListChanged: vi.fn(),
  hasAnyUserSubscribers: vi.fn(() => false),
}));

function fakeCtx(): RuntimeSignalContext {
  // Pre-handshake shape (runtimeId still null), with a spy that COMMITS —
  // a falsy return would make the handshake path skip registration.
  return testSignalContext({ runtimeId: null, acceptHandshake: vi.fn(() => true) });
}

function makeSpan() {
  return trace.getTracer("test").startSpan("test");
}

/** Seed a minimal account → project → role chain for reconciliation tests. */
async function seedAccountProjectRole(
  db: TestDb,
  accountId: string,
  opts: { roleModel: string },
): Promise<{ projectId: string; roleId: string }> {
  await db.insert(accounts).values({
    id: accountId,
    slug: `acct-${accountId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: projectId },
    { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
  );
  const roleId = ulid();
  await db.insert(roles).values({
    id: roleId,
    projectId,
    name: "Coordinator",
    description: "test",
    systemPrompt: "test",
    agent: { type: "claude", model: opts.roleModel },
  });
  return { projectId, roleId };
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  signalMocks.afterRoleChanged = null;
  vi.clearAllMocks();
});

describe("adapter reconciliation gate — first-ever handshake", () => {
  it("reconciles role adapters on first-ever handshake when no connectedAt exists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { roleId } = await seedAccountProjectRole(db, accountId, {
        roleModel: "claude-opus-4-5",
      });
      // Runtime starts with connectedAt = null (default from createTestRuntime)
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });

      const before = (
        await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1)
      )[0];
      expect(before?.connectedAt).toBeNull();

      const span = makeSpan();
      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "0.0.0-test",
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "claude-sonnet-4-5" }] },
          ],
        },
        fakeCtx(),
        span,
      );
      span.end();

      // reconcile fired — model updated from opus to sonnet
      const role = (await db.select().from(roles).where(eq(roles.id, roleId)).limit(1))[0];
      expect(role?.agent.model).toBe("claude-sonnet-4-5");

      // connectedAt is now set
      const after = (
        await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1)
      )[0];
      expect(after?.connectedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes a committed role before authority loss stops the next role", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { projectId, roleId: roleAId } = await seedAccountProjectRole(db, accountId, {
        roleModel: "claude-opus-4-5",
      });
      const roleBId = ulid();
      await db.insert(roles).values({
        id: roleBId,
        projectId,
        name: "Worker",
        description: "test",
        systemPrompt: "test",
        agent: { type: "claude", model: "claude-opus-4-5" },
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });
      signalMocks.afterRoleChanged = async () => {
        signalMocks.afterRoleChanged = null;
        await db
          .update(runtimes)
          .set({ activeConnectionId: "replacement", activeConnectionSeq: 2 })
          .where(eq(runtimes.id, runtimeId));
      };

      const span = makeSpan();
      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "0.0.0-test",
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "claude-sonnet-4-5" }] },
          ],
        },
        fakeCtx(),
        span,
      );
      span.end();

      const [roleA, roleB] = await Promise.all([
        db.select().from(roles).where(eq(roles.id, roleAId)).limit(1),
        db.select().from(roles).where(eq(roles.id, roleBId)).limit(1),
      ]);
      expect(roleA[0]?.agent.model).toBe("claude-sonnet-4-5");
      expect(roleB[0]?.agent.model).toBe("claude-opus-4-5");
      expect(signalMocks.publishRoleChanged).toHaveBeenCalledOnce();
      expect(signalMocks.publishRoleChanged).toHaveBeenCalledWith(db, projectId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("adapter reconciliation gate — post-redeploy reconnect", () => {
  it("does NOT reconcile role adapters when a prior connectedAt already exists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { roleId } = await seedAccountProjectRole(db, accountId, {
        roleModel: "claude-opus-4-5",
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });

      // Simulate prior connection: set connectedAt to a past timestamp.
      // This is what the fix preserves across disconnect/reconnect cycles.
      const priorConnectedAt = new Date("2026-05-01T00:00:00Z");
      await db
        .update(runtimes)
        .set({ connectedAt: priorConnectedAt })
        .where(eq(runtimes.id, runtimeId));

      const span = makeSpan();
      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "0.0.0-test",
          // sonnet only — opus (the role's model) is absent
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "claude-sonnet-4-5" }] },
          ],
        },
        fakeCtx(),
        span,
      );
      span.end();

      // reconcile must NOT have fired — role model stays at opus
      const role = (await db.select().from(roles).where(eq(roles.id, roleId)).limit(1))[0];
      expect(role?.agent.model).toBe("claude-opus-4-5");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("handleRuntimeSocketClosed — connectedAt preservation", () => {
  it("keeps connectedAt set after disconnect; only status changes to disconnected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await db.insert(accounts).values({
        id: accountId,
        slug: `acct-${accountId.slice(0, 8)}`,
        createdAt: new Date(),
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });

      const connectedAt = new Date("2026-05-25T10:00:00Z");
      await db
        .update(runtimes)
        .set({ status: "connected", connectedAt })
        .where(eq(runtimes.id, runtimeId));

      await handleRuntimeSocketClosed(runtimeId);

      const after = (
        await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1)
      )[0];
      expect(after?.status).toBe("disconnected");
      // connectedAt MUST be preserved — this is the fix for the redeploy bug
      expect(after?.connectedAt).toEqual(connectedAt);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents tail grouping", () => {
  it("preserves task callback order and bounds unrelated task concurrency to four", async () => {
    const held = makeGate();
    const started: number[] = [];
    const completed: number[] = [];
    const work = runRuntimeReconciliationFollowups(
      Array.from({ length: 7 }, (_, index) => ({
        taskId: `task-${String(index)}`,
        run: async () => {
          started.push(index);
          await held.released;
          completed.push(index);
        },
      })),
    );
    await waitFor(() => started.length === 4);
    expect(started).toEqual([0, 1, 2, 3]);
    held.release();
    await work;
    expect(completed).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("contains a task-tail failure and waits for unrelated callbacks", async () => {
    const held = makeGate();
    let settled = false;
    const order: string[] = [];
    const work = runRuntimeReconciliationFollowups([
      {
        taskId: "a",
        run: async () => {
          order.push("a1");
          await held.released;
        },
      },
      {
        taskId: "a",
        run: () => {
          order.push("a2");
          return Promise.resolve();
        },
      },
      { taskId: "b", run: () => Promise.reject(new Error("repair failed")) },
      {
        taskId: "b",
        run: () => {
          order.push("b2");
          return Promise.resolve();
        },
      },
      {
        taskId: "c",
        run: () => {
          order.push("c1");
          return Promise.resolve();
        },
      },
    ]);
    const checked = work.finally(() => {
      settled = true;
    });
    await waitFor(() => order.includes("a1"));
    expect(settled).toBe(false);
    held.release();
    await checked;
    expect(order).toEqual(["a1", "c1", "a2"]);
  });
});

describe("asleep runtime across connection loss", () => {
  it.each(["idle", "queued"] as const)(
    "keeps %s on socket close and abandoned takeover; an installed handshake restores connected",
    async (asleep) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `acct-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId,
        });
        const statusOf = async () =>
          (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]?.status;
        const handshake = (ctx: RuntimeSignalContext) => {
          const span = makeSpan();
          return handleHandshakeSignal(
            db,
            {
              connectionId: TEST_CONNECTION_ID,
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              runtimeId,
              apiKey,
              version: "0.0.0-test",
              availableAdapters: [],
            },
            ctx,
            span,
          ).finally(() => {
            span.end();
          });
        };

        await db.update(runtimes).set({ status: asleep }).where(eq(runtimes.id, runtimeId));
        await handleRuntimeSocketClosed(runtimeId);
        expect(await statusOf()).toBe(asleep);

        // A started process whose takeover is abandoned before install gets back
        // exactly the asleep status it overwrote.
        const close = vi.fn();
        await handshake(
          testSignalContext({
            runtimeId: null,
            ws: { close } as Partial<WebSocket> as WebSocket,
            acceptHandshake: vi.fn(() => false),
          }),
        );
        expect(close).toHaveBeenCalledWith(1008, "admission_failed");
        expect(await statusOf()).toBe(asleep);

        resetRuntimeConnectionsForTests();
        await handshake(fakeCtx());
        expect(await statusOf()).toBe("connected");

        // Losing a connected session is a disconnect, not a return to sleep.
        await handleRuntimeSocketClosed(runtimeId);
        expect(await statusOf()).toBe("disconnected");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
