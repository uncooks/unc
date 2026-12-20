import { drainTaskQuiescenceJobs } from "@/server/engine/task-quiescence-job";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, artifacts, pendingAgentInputs, runtimes, tasks } from "@/server/db/schema";
import {
  PENDING_INPUT_CLAIM_TTL_MS,
  PENDING_INPUT_IDLE_GRACE_MS,
  sweepLostPendingInputDeliveries,
} from "@/server/engine/pending-input-outbox";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { seedDreamReview } from "../helpers/dream-review";
import { scaffoldTask } from "../helpers/fixtures";
import {
  activeAgentsSignal,
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  authorityForRuntime: vi.fn(() => null),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      (await import("../helpers/runtime-command-mocks")).acceptRuntimeCommand,
    ),
  };
});

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
});
afterEach(() => {
  vi.mocked(authorityForRuntime).mockReturnValue(null);
});

/**
 * A coordinator at deliverable review whose memory dream is held only by one
 * claimed input. The claim belongs to another task's row but targets this
 * coordinator, so a retry keyed on the row's task would miss the dream.
 */
async function seedHeldReviewDream(db: Db, claimAgeMs = 0) {
  const fixture = await seedDreamReview(db);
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
  const source = await scaffoldTask(db, {
    accountId: fixture.accountId,
    userId: fixture.userId,
    withWorker: false,
    taskStatus: "running",
    taskNumber: 3301,
    taskSlug: "dropped-claim-source",
  });
  const deliveryAttemptId = crypto.randomUUID();
  const pendingId = ulid();
  await db.insert(pendingAgentInputs).values({
    id: pendingId,
    taskId: source.taskId,
    targetAgentId: fixture.coordinator.id,
    kind: "review_notice",
    payload: "A validator assigned from another task is unavailable",
    notificationId: `validation:${ulid()}:unavailable`,
    dispatchClaimedAt: new Date(Date.now() - claimAgeMs),
    deliveryAttemptId,
    sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
  });
  expect(source.taskId).not.toBe(fixture.taskId);

  // Idle demand is processed while the claim is still in flight.
  await armTaskQuiescence(db, fixture.taskId);
  expect(await drainTaskQuiescenceJobs(db, { taskId: fixture.taskId })).toMatchObject({
    claimed: 1,
    failed: 0,
  });
  expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeNull();
  return { fixture, source, deliveryAttemptId, pendingId };
}

async function dreamRequestedAt(db: Db, agentId: number) {
  const [row] = await db
    .select({ dreamingRequestedAt: agents.dreamingRequestedAt })
    .from(agents)
    .where(eq(agents.id, agentId));
  return row?.dreamingRequestedAt ?? null;
}

async function expectClaimGoneAndDreamClaimed(
  db: Db,
  seeded: Awaited<ReturnType<typeof seedHeldReviewDream>>,
) {
  expect(
    await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, seeded.pendingId)),
  ).toEqual([]);
  expect(await dreamRequestedAt(db, seeded.fixture.coordinator.id)).toBeNull();
  await drainTaskQuiescenceJobs(db, { taskId: seeded.fixture.taskId });
  expect(await dreamRequestedAt(db, seeded.fixture.coordinator.id)).toBeInstanceOf(Date);
}

describe("a removed in-flight claim retries the held review dream", () => {
  it("after an InputDeliveryDropped receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedHeldReviewDream(db);
      const { fixture } = seeded;

      await handleRuntimeSignal(
        {
          type: "InputDeliveryDropped",
          agentId: String(fixture.coordinator.id),
          executionGeneration: fixture.coordinator.executionGeneration,
          spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          deliveryAttemptIds: [seeded.deliveryAttemptId],
        },
        testSignalContext({ runtimeId: fixture.runtimeId, signalId: crypto.randomUUID() }),
      );

      await expectClaimGoneAndDreamClaimed(db, seeded);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("after an ActiveAgents snapshot reports the claim dropped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedHeldReviewDream(db);
      const { fixture } = seeded;

      await handleRuntimeSignal(
        activeAgentsSignal([
          {
            agentId: String(fixture.coordinator.id),
            state: "idle",
            pid: 4400,
            executionGeneration: fixture.coordinator.executionGeneration,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            deliveryDispositions: [{ id: seeded.deliveryAttemptId, disposition: "dropped" }],
          },
        ]),
        testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: TEST_CONNECTION_ID,
          sessionAuthority: sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
          signalId: crypto.randomUUID(),
        }),
      );

      await expectClaimGoneAndDreamClaimed(db, seeded);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("after the claim TTL sweep forgets the claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedHeldReviewDream(db, PENDING_INPUT_CLAIM_TTL_MS + 60_000);
      const { fixture } = seeded;
      await db
        .update(agents)
        .set({
          runtimeObservedState: "idle",
          runtimeObservedAt: new Date(Date.now() - PENDING_INPUT_IDLE_GRACE_MS - 60_000),
          runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .where(eq(agents.id, fixture.coordinator.id));
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
      );

      await sweepLostPendingInputDeliveries(db);

      await expectClaimGoneAndDreamClaimed(db, seeded);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ActiveAgents dropped-claim durable demand", () => {
  it("arms the coordinator task rather than the input's source and leaves dreaming to the job", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedHeldReviewDream(db);
      const { fixture } = seeded;
      await handleRuntimeSignal(
        activeAgentsSignal([
          {
            agentId: String(fixture.coordinator.id),
            state: "idle",
            pid: 4400,
            executionGeneration: fixture.coordinator.executionGeneration,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            deliveryDispositions: [{ id: seeded.deliveryAttemptId, disposition: "dropped" }],
          },
        ]),
        testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: TEST_CONNECTION_ID,
          sessionAuthority: sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
          signalId: crypto.randomUUID(),
        }),
      );
      expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeNull();
      const [target] = await db
        .select({ due: tasks.quiescenceDueAt })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      const [source] = await db
        .select({ due: tasks.quiescenceDueAt })
        .from(tasks)
        .where(eq(tasks.id, seeded.source.taskId));
      expect(target?.due).toBeInstanceOf(Date);
      expect(source?.due).toBeNull();
      await drainTaskQuiescenceJobs(db, { taskId: fixture.taskId });
      expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back claim removal when durable demand cannot commit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedHeldReviewDream(db);
      const { fixture } = seeded;
      await pglite.exec(`
        CREATE FUNCTION reject_snapshot_quiescence() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'snapshot quiescence refused'; END; $$;
        CREATE TRIGGER reject_snapshot_quiescence BEFORE UPDATE OF quiescence_due_at ON tasks
          FOR EACH ROW WHEN (NEW.quiescence_due_at IS NOT NULL)
          EXECUTE FUNCTION reject_snapshot_quiescence();
      `);
      await expect(
        handleRuntimeSignal(
          activeAgentsSignal([
            {
              agentId: String(fixture.coordinator.id),
              state: "idle",
              pid: 4400,
              executionGeneration: fixture.coordinator.executionGeneration,
              spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              deliveryDispositions: [{ id: seeded.deliveryAttemptId, disposition: "dropped" }],
            },
          ]),
          testSignalContext({
            runtimeId: fixture.runtimeId,
            connectionId: TEST_CONNECTION_ID,
            sessionAuthority: sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
            signalId: crypto.randomUUID(),
          }),
        ),
      ).rejects.toThrow();
      const [pending] = await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, seeded.pendingId));
      expect(pending?.id).toBe(seeded.pendingId);
      const [target] = await db
        .select({ due: tasks.quiescenceDueAt })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      expect(target?.due).toBeNull();
      expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeNull();
    } finally {
      await pglite.exec(`
        DROP TRIGGER IF EXISTS reject_snapshot_quiescence ON tasks;
        DROP FUNCTION IF EXISTS reject_snapshot_quiescence();
      `);
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * A coordinator whose review dream is claimed and its prompt sent, so a
 * reconnect snapshot can report the prompt's disposition.
 */
async function seedSentReviewDream(db: Db) {
  const fixture = await seedDreamReview(db);
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: new Date() })
    .where(eq(runtimes.id, fixture.runtimeId));
  await db.insert(artifacts).values({
    seq: 2,
    id: crypto.randomUUID(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "work",
    refData: { branch: fixture.coordinator.branchName, sha: "a".repeat(40), message: "work" },
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
  });
  await armTaskQuiescence(db, fixture.taskId);
  await drainTaskQuiescenceJobs(db, { taskId: fixture.taskId });
  const requestedAt = await dreamRequestedAt(db, fixture.coordinator.id);
  expect(requestedAt).toBeInstanceOf(Date);
  const [prompt] = await db
    .select({ id: pendingAgentInputs.id, deliveryAttemptId: pendingAgentInputs.deliveryAttemptId })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id),
        eq(pendingAgentInputs.kind, "memory_review"),
      ),
    );
  if (!prompt) throw new Error("missing dream prompt");
  const deliveryAttemptId = prompt.deliveryAttemptId ?? crypto.randomUUID();
  await db
    .update(pendingAgentInputs)
    .set({
      dispatchClaimedAt: new Date(),
      deliveryAttemptId,
      sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    })
    .where(eq(pendingAgentInputs.id, prompt.id));
  await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, fixture.taskId));
  const [before] = await db
    .select({ lastDreamCompletedAt: agents.lastDreamCompletedAt })
    .from(agents)
    .where(eq(agents.id, fixture.coordinator.id));
  return {
    fixture,
    requestedAt,
    promptId: prompt.id,
    deliveryAttemptId,
    lastDreamCompletedAt: before?.lastDreamCompletedAt ?? null,
  };
}

async function reconnectIdle(
  seeded: Awaited<ReturnType<typeof seedSentReviewDream>>,
  disposition?: "started" | "dropped",
) {
  const { fixture } = seeded;
  await handleRuntimeSignal(
    activeAgentsSignal([
      {
        agentId: String(fixture.coordinator.id),
        state: "idle",
        pid: 4400,
        executionGeneration: fixture.coordinator.executionGeneration,
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        ...(disposition
          ? { deliveryDispositions: [{ id: seeded.deliveryAttemptId, disposition }] }
          : {}),
      },
    ]),
    testSignalContext({
      runtimeId: fixture.runtimeId,
      connectionId: TEST_CONNECTION_ID,
      sessionAuthority: sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
      signalId: crypto.randomUUID(),
    }),
  );
}

async function dreamColumns(db: Db, agentId: number, taskId: string) {
  const [agent] = await db
    .select({
      dreamingRequestedAt: agents.dreamingRequestedAt,
      lastDreamCompletedAt: agents.lastDreamCompletedAt,
      state: agents.state,
    })
    .from(agents)
    .where(eq(agents.id, agentId));
  const [task] = await db
    .select({ due: tasks.quiescenceDueAt })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return { ...agent, quiescenceDueAt: task?.due ?? null };
}

describe("ActiveAgents idle snapshot and an in-flight review dream", () => {
  it("records completion of a consumed dream whose Idle the snapshot supersedes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedSentReviewDream(db);
      const { fixture } = seeded;

      await reconnectIdle(seeded, "started");

      const after = await dreamColumns(db, fixture.coordinator.id, fixture.taskId);
      expect(after.state).toBe("idle");
      expect(after.dreamingRequestedAt).toBeNull();
      expect(after.lastDreamCompletedAt).toBeInstanceOf(Date);
      expect(after.lastDreamCompletedAt?.getTime()).toBeGreaterThanOrEqual(
        seeded.requestedAt?.getTime() ?? Infinity,
      );
      expect(after.quiescenceDueAt).toBeInstanceOf(Date);
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, seeded.promptId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the request while the dream prompt is still outstanding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedSentReviewDream(db);
      const { fixture } = seeded;

      await reconnectIdle(seeded);

      const after = await dreamColumns(db, fixture.coordinator.id, fixture.taskId);
      expect(after.dreamingRequestedAt).toEqual(seeded.requestedAt);
      expect(after.lastDreamCompletedAt).toEqual(seeded.lastDreamCompletedAt);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("releases a dropped dream prompt's request without recording completion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedSentReviewDream(db);
      const { fixture } = seeded;

      await reconnectIdle(seeded, "dropped");

      const after = await dreamColumns(db, fixture.coordinator.id, fixture.taskId);
      expect(after.state).toBe("idle");
      expect(after.dreamingRequestedAt).toBeNull();
      expect(after.lastDreamCompletedAt).toEqual(seeded.lastDreamCompletedAt);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
