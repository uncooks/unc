import { attachFixtureRepository } from "../helpers/fixtures";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { TEST_CONNECTION_ID, testSignalContext } from "../helpers/runtime-signal";
/**
 * Coverage for the per-model "effort" feature at the handshake
 * layer:
 *
 *  1. A `Handshake` signal carrying `efforts` per model lands intact on
 *     `runtimes.availableAdapters` — including a model reporting `efforts: []`
 *     (no effort setting) — driven through `handleRuntimeSignal` per the
 *     pattern in `tests/runtime/signals.artifact-seq.test.ts`.
 *  2. `reconcileRoleAdapters` (fired only on the first-ever handshake, see
 *     `tests/runtime/handshake-reconcile.test.ts`) drops a role's `effort`
 *     when it's no longer in the matched model's `efforts`, while leaving a
 *     still-valid effort and the adapter+model untouched. The first-ever gate
 *     itself is re-asserted here for effort specifically: a second handshake
 *     must not re-run reconciliation and clobber an out-of-range effort.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { accounts, projects, roles, runtimes } from "@/server/db/schema";
import { isEffortAvailable } from "@/server/runtime/signals/handshake";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { trace } from "@opentelemetry/api";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import type { TestDb } from "../helpers/db";

vi.mock("@/server/engine/user-signals", () => ({
  publishForRuntime: vi.fn().mockResolvedValue(undefined),
  publishRoleChanged: vi.fn().mockResolvedValue(undefined),
  publishCommittedTaskMutation: vi.fn().mockResolvedValue(undefined),
  publishProjectListChanged: vi.fn(),
  hasAnyUserSubscribers: vi.fn(() => false),
}));

function mockWs(): import("ws").WebSocket {
  return {
    close: vi.fn(),
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
  } as unknown as import("ws").WebSocket;
}

function makeSpan() {
  return trace.getTracer("test").startSpan("test");
}

async function seedAccountProjectRole(
  db: TestDb,
  accountId: string,
  opts: { roleAgent: { type: "claude"; model: string; effort?: string } },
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
    agent: opts.roleAgent,
  });
  return { projectId, roleId };
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

describe("Handshake persistence — availableAdapters carries efforts", () => {
  it("persists per-model efforts (including an explicit []) intact on runtimes.availableAdapters", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      await db
        .insert(accounts)
        .values({ id: accountId, slug: `acct-${accountId.slice(0, 8)}`, createdAt: new Date() });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });
      const ctx: RuntimeSignalContext = testSignalContext({
        runtimeId: null,
        ws: mockWs(),
        acceptHandshake: vi.fn(() => true),
      });

      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "1.0.0",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { id: "claude-opus-4-5", efforts: ["low", "medium", "high"] },
                // A model with no effort setting reports an explicit empty array,
                // not an absent field — must round-trip as [] exactly, not undefined.
                { id: "claude-haiku-4-5", efforts: [] },
              ],
            },
          ],
        },
        ctx,
        makeSpan(),
      );

      const row = (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0];
      expect(row?.availableAdapters).toEqual([
        {
          id: "claude",
          name: "Claude",
          models: [
            { id: "claude-opus-4-5", efforts: ["low", "medium", "high"] },
            { id: "claude-haiku-4-5", efforts: [] },
          ],
        },
      ]);
      // The [] must survive as an array, not be coerced to undefined/null.
      const models = row?.availableAdapters[0]?.models ?? [];
      const haiku = models.find((m) => m.id === "claude-haiku-4-5");
      expect(Array.isArray(haiku?.efforts)).toBe(true);
      expect(haiku?.efforts).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a role's effort that is no longer in the model's efforts, preserving adapter+model", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { roleId } = await seedAccountProjectRole(db, accountId, {
        roleAgent: { type: "claude", model: "claude-opus-4-5", effort: "ultra" },
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });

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
            // Same adapter+model still available, but "ultra" is no longer a
            // supported effort — only low/medium/high.
            {
              id: "claude",
              name: "Claude",
              models: [{ id: "claude-opus-4-5", efforts: ["low", "medium", "high"] }],
            },
          ],
        },
        testSignalContext({ runtimeId: null, ws: mockWs(), acceptHandshake: vi.fn(() => true) }),
        span,
      );
      span.end();

      const role = (await db.select().from(roles).where(eq(roles.id, roleId)).limit(1))[0];
      expect(role?.agent.model).toBe("claude-opus-4-5");
      expect(role?.agent.type).toBe("claude");
      expect(role?.agent.effort).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a still-valid effort untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { roleId } = await seedAccountProjectRole(db, accountId, {
        roleAgent: { type: "claude", model: "claude-opus-4-5", effort: "high" },
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });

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
            {
              id: "claude",
              name: "Claude",
              models: [{ id: "claude-opus-4-5", efforts: ["low", "medium", "high"] }],
            },
          ],
        },
        testSignalContext({ runtimeId: null, ws: mockWs(), acceptHandshake: vi.fn(() => true) }),
        span,
      );
      span.end();

      const role = (await db.select().from(roles).where(eq(roles.id, roleId)).limit(1))[0];
      expect(role?.agent.model).toBe("claude-opus-4-5");
      expect(role?.agent.effort).toBe("high");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a role with no effort set stays effort-less after reconciliation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { roleId } = await seedAccountProjectRole(db, accountId, {
        roleAgent: { type: "claude", model: "claude-opus-4-5" },
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });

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
            {
              id: "claude",
              name: "Claude",
              models: [{ id: "claude-opus-4-5", efforts: ["low", "medium", "high"] }],
            },
          ],
        },
        testSignalContext({ runtimeId: null, ws: mockWs(), acceptHandshake: vi.fn(() => true) }),
        span,
      );
      span.end();

      const role = (await db.select().from(roles).where(eq(roles.id, roleId)).limit(1))[0];
      expect(role?.agent.effort).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("second handshake (connectedAt already set) does not re-run reconciliation, even to fix an out-of-range effort", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = ulid();
      const { roleId } = await seedAccountProjectRole(db, accountId, {
        roleAgent: { type: "claude", model: "claude-opus-4-5", effort: "ultra" },
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
        availableAdapters: [],
      });
      // Simulate a prior connection — the first-ever-handshake gate must not fire again.
      await db
        .update(runtimes)
        .set({ connectedAt: new Date("2026-05-01T00:00:00Z") })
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
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [{ id: "claude-opus-4-5", efforts: ["low", "medium", "high"] }],
            },
          ],
        },
        testSignalContext({ runtimeId: null, ws: mockWs(), acceptHandshake: vi.fn(() => true) }),
        span,
      );
      span.end();

      // Gate did not fire: the stale "ultra" effort is left in place.
      const role = (await db.select().from(roles).where(eq(roles.id, roleId)).limit(1))[0];
      expect(role?.agent.effort).toBe("ultra");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("isEffortAvailable", () => {
  it("treats an absent effort as always available (nothing to validate)", () => {
    const available = new Map([["claude", new Map([["opus", new Set(["low"])]])]]);
    expect(isEffortAvailable({ type: "claude", model: "opus" }, available)).toBe(true);
  });

  it("returns false for an effort not in the model's set", () => {
    const available = new Map([["claude", new Map([["opus", new Set(["low"])]])]]);
    expect(isEffortAvailable({ type: "claude", model: "opus", effort: "high" }, available)).toBe(
      false,
    );
  });

  it("returns true for an effort present in the model's set", () => {
    const available = new Map([["claude", new Map([["opus", new Set(["low", "high"])]])]]);
    expect(isEffortAvailable({ type: "claude", model: "opus", effort: "high" }, available)).toBe(
      true,
    );
  });
});
