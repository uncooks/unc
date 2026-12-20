import { attachFixtureRepository } from "../helpers/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { trace } from "@opentelemetry/api";
import { accounts, projects, roles, runtimes } from "@/server/db/schema";
import { setTestDb } from "@/server/db/client";
import {
  publishCommittedTaskMutationWithoutPreImage,
  publishForRuntime,
} from "@/server/engine/user-signals";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSocketClosed } from "@/server/runtime/signals";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { publishRuntimeLifecycleIntents } from "@/server/runtime/signals/lifecycle";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { waitFor } from "../helpers/assert";
import { makeGate, pauseBeforeFirstTransaction } from "../helpers/db-gate";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { testSignalContext, TEST_RUNTIME_INSTANCE_ID } from "../helpers/runtime-signal";

vi.mock("@/server/engine/user-signals", () => ({
  getProjectAndAccountForTask: vi.fn().mockResolvedValue(null),
  publishCommittedTaskMutationWithoutPreImage: vi.fn().mockResolvedValue(undefined),
  publishDocumentChanged: vi.fn().mockResolvedValue(undefined),
  publishForRuntime: vi.fn().mockResolvedValue(undefined),
  publishProjectListChanged: vi.fn().mockResolvedValue(undefined),
  publishQueueChanged: vi.fn().mockResolvedValue(undefined),
  publishQueueChangedInTransaction: vi.fn().mockResolvedValue(undefined),
  publishRoleChanged: vi.fn().mockResolvedValue(undefined),
}));

const CLAUDE_OPUS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];

const publishForRuntimeMock = vi.mocked(publishForRuntime);
const publishCommittedTaskMutationMock = vi.mocked(publishCommittedTaskMutationWithoutPreImage);

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSpan() {
  return trace.getTracer("test").startSpan("test");
}

function handshakePayload(runtimeId: string, apiKey: string, connectionId: string) {
  return {
    type: "Handshake" as const,
    store: { encrypted: false, tokenKid: null },
    instanceId: TEST_RUNTIME_INSTANCE_ID,
    connectionId,
    runtimeId,
    apiKey,
    version: "0.0.0-test",
    availableAdapters: CLAUDE_OPUS,
  };
}

function handshakeContext() {
  return testSignalContext({ runtimeId: null, acceptHandshake: vi.fn(() => true) });
}

async function seedFirstHandshakeFixture(db: TestDb) {
  const accountId = ulid();
  await db.insert(accounts).values({
    id: accountId,
    slug: `publication-${accountId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `publication-${projectId.slice(0, 8)}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: projectId },
    { repoUrl: "https://github.com/example/repo", defaultBranch: "main", forgeRepoId: "123" },
  );
  await db.insert(roles).values({
    id: ulid(),
    projectId,
    name: "Coordinator",
    description: "test",
    systemPrompt: "test",
    agent: { type: "claude", model: "unavailable" },
  });
  return createTestRuntime(db, {
    accountId: accountId,
    availableAdapters: CLAUDE_OPUS,
  });
}

describe("runtime-changed publication session authority", () => {
  it("publishes a committed lifecycle view even after its session loses authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await publishRuntimeLifecycleIntents(
        db,
        [
          {
            event: { id: "event-1" } as never,
            subjectKind: "agent",
            taskId: "task-1",
            agentId: 1,
            taskViewsChanged: true,
          },
        ],
        sessionAuthority("runtime-moved", "connection-old", 1),
      );

      expect(publishCommittedTaskMutationMock).toHaveBeenCalledOnce();
      expect(publishCommittedTaskMutationMock).toHaveBeenCalledWith(db, {
        taskId: "task-1",
        signals: [{ tag: "taskStateChanged" }, { tag: "agentChanged" }],
        slices: ["taskState", "agents", "results"],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes only B when B replaces A before A's role reconciliation transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, apiKey } = await seedFirstHandshakeFixture(db);
      const connectionA = crypto.randomUUID();
      const connectionB = crypto.randomUUID();
      const gate = makeGate();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      // Fence post-install role work through the main pool seam.
      setTestDb(pauseBeforeFirstTransaction(db, gate));
      const handshakeA = handleHandshakeSignal(
        db,
        handshakePayload(runtimeId, apiKey, connectionA),
        handshakeContext(),
        makeSpan(),
      );

      await waitFor(() => gate.wasReached(), {
        timeout: 2_000,
        message: "role reconciliation never reached its fenced transaction",
      });
      setTestDb(db);
      await handleHandshakeSignal(
        db,
        handshakePayload(runtimeId, apiKey, connectionB),
        handshakeContext(),
        makeSpan(),
      );
      gate.release();
      await handshakeA;

      expect(gate.wasReached()).toBe(true);
      expect(publishForRuntimeMock).toHaveBeenCalledTimes(1);
      expect(publishForRuntimeMock).toHaveBeenCalledWith(db, runtimeId);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipping runtime-changed"));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes an authoritative handshake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, apiKey } = await seedFirstHandshakeFixture(db);

      await handleHandshakeSignal(
        db,
        handshakePayload(runtimeId, apiKey, crypto.randomUUID()),
        handshakeContext(),
        makeSpan(),
      );

      expect(publishForRuntimeMock).toHaveBeenCalledTimes(1);
      expect(publishForRuntimeMock).toHaveBeenCalledWith(db, runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not publish when replacement lands immediately before disconnect update", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await seedFirstHandshakeFixture(db);
      const connectionA = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: connectionA,
          activeConnectionSeq: 0,
          connectedAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      const gate = makeGate();
      setTestDb(pauseBeforeFirstTransaction(db, gate, { skip: 2 }));

      const closing = handleRuntimeSocketClosed(
        runtimeId,
        sessionAuthority(runtimeId, connectionA, 0),
      );
      await waitFor(() => gate.wasReached(), {
        timeout: 2_000,
        message: "disconnect cleanup never reached its final clear transaction",
      });
      setTestDb(db);
      await db
        .update(runtimes)
        .set({ status: "connected", activeConnectionId: crypto.randomUUID() })
        .where(eq(runtimes.id, runtimeId));
      gate.release();
      await closing;

      expect(gate.wasReached()).toBe(true);
      expect(publishForRuntimeMock.mock.calls.length).toBe(0);
    } finally {
      setTestDb(db);
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes an authoritative close", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await seedFirstHandshakeFixture(db);
      const connectionId = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: connectionId,
          activeConnectionSeq: 0,
          connectedAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));

      await handleRuntimeSocketClosed(runtimeId, sessionAuthority(runtimeId, connectionId, 0));

      expect(publishForRuntimeMock).toHaveBeenCalledTimes(1);
      expect(publishForRuntimeMock).toHaveBeenCalledWith(db, runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
