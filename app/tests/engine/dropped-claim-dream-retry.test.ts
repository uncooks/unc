import { drainTaskQuiescenceJobs } from "@/server/engine/task-quiescence-job";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  runtimes,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  ABANDONED_WORKER_DREAM_GRACE_MS,
  settleAbandonedWorkerDream,
} from "@/server/engine/lifecycle";
import {
  PENDING_INPUT_CLAIM_TTL_MS,
  PENDING_INPUT_IDLE_GRACE_MS,
  sweepLostPendingInputDeliveries,
} from "@/server/engine/pending-input-outbox";
import { armDreamWakeInTransaction } from "@/server/engine/dream-wake";
import { loadResultAssessmentSafetyFacts } from "@/server/engine/results/assessment-safety";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal, handleRuntimeSocketClosed } from "@/server/runtime/signals";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { seedDreamReview } from "../helpers/dream-review";
import { scaffoldTask } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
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

type ReportedAgent = Extract<RuntimeSignal, { type: "ActiveAgents" }>["agents"][number];

/** The control plane loses the socket; no agent process ends. */
async function closeSocket(runtimeId: string) {
  await handleRuntimeSocketClosed(runtimeId, sessionAuthority(runtimeId, TEST_CONNECTION_ID, 0));
}

/** The runtime connects again and reports exactly these processes. */
async function reconnectWith(db: Db, runtimeId: string, reported: ReportedAgent[]) {
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await handleRuntimeSignal(
    activeAgentsSignal(reported),
    testSignalContext({
      runtimeId,
      connectionId: TEST_CONNECTION_ID,
      sessionAuthority: sessionAuthority(runtimeId, TEST_CONNECTION_ID, 0),
      signalId: crypto.randomUUID(),
    }),
  );
}

function reportedCoordinator(
  fixture: Awaited<ReturnType<typeof seedDreamReview>>,
  overrides: Partial<ReportedAgent> = {},
): ReportedAgent {
  return {
    agentId: String(fixture.coordinator.id),
    state: "idle",
    pid: 4400,
    executionGeneration: fixture.coordinator.executionGeneration,
    spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    ...overrides,
  };
}

async function agentRow(db: Db, agentId: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!row) throw new Error("missing agent");
  return row;
}

async function inputIds(db: Db, agentId: number) {
  const rows = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, agentId));
  return rows.map(({ id }) => id).sort();
}

async function suppressedInputs(db: Db, taskId: string) {
  return db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInputSuppressed")));
}

const WORKER_INCARNATION_ID = "00000000-0000-4000-8000-0000000000a1";

/** A review task with one worker process beside its idle coordinator, both on one runtime. */
async function seedReviewWithWorker(db: Db, values: Partial<typeof agents.$inferInsert>) {
  const fixture = await seedDreamReview(db, { workerState: "idle" });
  const workerId = fixture.worker?.id;
  if (workerId === undefined) throw new Error("missing worker");
  await db
    .update(agents)
    .set({ runtimeId: fixture.runtimeId, pid: 4500, turnIncarnationId: WORKER_INCARNATION_ID })
    .where(eq(agents.id, workerId));
  await seedAgentLifecycleProjection(db, workerId);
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
  await db.update(agents).set(values).where(eq(agents.id, workerId));
  const worker = await agentRow(db, workerId);
  const reportedWorker = (overrides: Partial<ReportedAgent> = {}): ReportedAgent => ({
    agentId: String(workerId),
    state: "idle",
    pid: 4500,
    executionGeneration: worker.executionGeneration,
    spawnIncarnationId: WORKER_INCARNATION_ID,
    ...overrides,
  });
  return { fixture, worker, reportedWorker };
}

function dreamGuard(agent: typeof agents.$inferSelect, requestedAt: Date) {
  return {
    kind: "dream" as const,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId ?? "",
    dreamingRequestedAt: requestedAt.toISOString(),
  };
}

describe("a control-plane disconnect keeps queued system inputs", () => {
  it("delivers a coordinator review that was queued before the disconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedSentReviewDream(db);
      const { fixture } = seeded;
      const coordinatorId = fixture.coordinator.id;
      await db
        .update(pendingAgentInputs)
        .set({ dispatchClaimedAt: null, deliveryAttemptId: null, sentSpawnIncarnationId: null })
        .where(eq(pendingAgentInputs.id, seeded.promptId));

      await closeSocket(fixture.runtimeId);
      expect(await agentRow(db, coordinatorId)).toMatchObject({
        state: "unknown",
        pid: null,
        dreamingRequestedAt: seeded.requestedAt,
      });
      expect(await inputIds(db, coordinatorId)).toEqual([seeded.promptId]);

      vi.mocked(sendRuntimeCommand).mockClear();
      await reconnectWith(db, fixture.runtimeId, [reportedCoordinator(fixture)]);
      await dispatchPendingInputsForAgent(db, coordinatorId, {
        permitSocketAuthorityFallback: true,
      });

      const [prompt] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, seeded.promptId));
      expect(prompt?.deliveryAttemptId).not.toBeNull();
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toContainEqual(
        expect.objectContaining({
          type: "SendInput",
          deliveryAttemptId: prompt?.deliveryAttemptId,
        }),
      );
      expect(await dreamRequestedAt(db, coordinatorId)).toEqual(seeded.requestedAt);
      expect(await suppressedInputs(db, fixture.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("completes a coordinator review that was running at the disconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedSentReviewDream(db);
      const { fixture } = seeded;
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, seeded.promptId));

      await closeSocket(fixture.runtimeId);
      await reconnectWith(db, fixture.runtimeId, [reportedCoordinator(fixture)]);

      const after = await agentRow(db, fixture.coordinator.id);
      expect(after.dreamingRequestedAt).toBeNull();
      expect(after.lastDreamCompletedAt?.getTime()).toBeGreaterThanOrEqual(
        seeded.requestedAt?.getTime() ?? Infinity,
      );
      expect(await inputIds(db, fixture.coordinator.id)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a finished worker shutdown review to the abandoned-review sweep", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const requestedAt = new Date(Date.now() - 1_000);
      const { fixture, worker, reportedWorker } = await seedReviewWithWorker(db, {
        shutdownRequestedAt: requestedAt,
        dreamingRequestedAt: requestedAt,
      });

      await closeSocket(fixture.runtimeId);
      await reconnectWith(db, fixture.runtimeId, [reportedCoordinator(fixture), reportedWorker()]);
      const back = await agentRow(db, worker.id);
      expect(back).toMatchObject({
        state: "idle",
        dreamingRequestedAt: requestedAt,
        shutdownRequestedAt: requestedAt,
      });

      expect(
        await settleAbandonedWorkerDream(db, back, {
          now: new Date(requestedAt.getTime() + ABANDONED_WORKER_DREAM_GRACE_MS),
        }),
      ).toBe(true);
      const settled = await agentRow(db, worker.id);
      expect(settled.dreamingRequestedAt).toBeNull();
      expect(settled.lastDreamCompletedAt).toBeInstanceOf(Date);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.agentId, String(worker.id)),
              eq(taskEffects.effectKind, "runtime_stop"),
            ),
          ),
      ).toHaveLength(1);
      expect(await inputIds(db, worker.id)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps every input queued for a worker in its shutdown review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const requestedAt = new Date(Date.now() - 1_000);
      const { fixture, worker, reportedWorker } = await seedReviewWithWorker(db, {
        shutdownRequestedAt: requestedAt,
        dreamingRequestedAt: requestedAt,
      });
      const review = ulid();
      const other = ulid();
      await db.insert(pendingAgentInputs).values([
        {
          id: review,
          taskId: fixture.taskId,
          targetAgentId: worker.id,
          kind: "memory_review",
          payload: "Session ending.",
          dispatchGuard: dreamGuard(worker, requestedAt),
        },
        {
          id: other,
          taskId: fixture.taskId,
          targetAgentId: worker.id,
          kind: "review_notice",
          payload: "A notice queued behind the review",
        },
      ]);

      await closeSocket(fixture.runtimeId);
      expect(await inputIds(db, worker.id)).toEqual([review, other].sort());
      await reconnectWith(db, fixture.runtimeId, [reportedCoordinator(fixture), reportedWorker()]);

      expect(await agentRow(db, worker.id)).toMatchObject({
        shutdownRequestedAt: requestedAt,
        dreamingRequestedAt: requestedAt,
      });
      expect(await inputIds(db, worker.id)).toEqual([review, other].sort());
      expect(await suppressedInputs(db, fixture.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a worker's place in the stop queue", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const queuedAt = new Date(Date.now() - 1_000);
      const { fixture, worker, reportedWorker } = await seedReviewWithWorker(db, {
        dreamingQueuedAt: queuedAt,
      });

      await closeSocket(fixture.runtimeId);
      expect((await agentRow(db, worker.id)).dreamingQueuedAt).toEqual(queuedAt);
      await reconnectWith(db, fixture.runtimeId, [reportedCoordinator(fixture), reportedWorker()]);
      expect(await agentRow(db, worker.id)).toMatchObject({
        state: "idle",
        dreamingQueuedAt: queuedAt,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["absent", "errored"] as const)(
    "releases a worker review and resumes assessment when the snapshot reports it %s",
    async (report) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const requestedAt = new Date(Date.now() - 1_000);
        const { fixture, worker, reportedWorker } = await seedReviewWithWorker(db, {
          shutdownRequestedAt: requestedAt,
          dreamingRequestedAt: requestedAt,
        });
        await closeSocket(fixture.runtimeId);
        // Assessment looks once while the worker is unconfirmed and spends its demand.
        await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, fixture.taskId));

        await reconnectWith(db, fixture.runtimeId, [
          reportedCoordinator(fixture),
          ...(report === "errored"
            ? [reportedWorker({ state: "errored", errorType: "network_error" })]
            : []),
        ]);

        expect(await agentRow(db, worker.id)).toMatchObject({
          dreamingRequestedAt: null,
          lastDreamCompletedAt: null,
        });
        const [task] = await db
          .select({ due: tasks.quiescenceDueAt })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId));
        expect(task?.due).toBeInstanceOf(Date);
        await drainTaskQuiescenceJobs(db, { taskId: fixture.taskId });
        expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeInstanceOf(Date);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["snapshot", "live signal"] as const)(
    "keeps the queued stop of a worker whose %s reports a user-action error out of assessment until it recovers",
    async (route) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const queuedAt = new Date(Date.now() - 1_000);
        const { fixture, worker, reportedWorker } = await seedReviewWithWorker(db, {
          state: "working",
          dreamingQueuedAt: queuedAt,
        });
        await armDreamWakeInTransaction(db, fixture.taskId, {
          mode: "worker_shutdown",
          agentId: worker.id,
          executionGeneration: worker.executionGeneration,
          witness: queuedAt.toISOString(),
        });
        const pendingWorkerDream = async () =>
          (await loadResultAssessmentSafetyFacts(db, fixture.taskId, fixture.coordinator.id))
            .pendingWorkerDream;
        if (route === "snapshot") await closeSocket(fixture.runtimeId);
        expect(await pendingWorkerDream()).toBe(true);
        await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, fixture.taskId));

        if (route === "snapshot")
          await reconnectWith(db, fixture.runtimeId, [
            reportedCoordinator(fixture),
            reportedWorker({ state: "errored", errorType: "auth_failure" }),
          ]);
        else
          await handleRuntimeSignal(
            {
              type: "AgentStateChanged",
              agentId: String(worker.id),
              executionGeneration: worker.executionGeneration,
              spawnIncarnationId: WORKER_INCARNATION_ID,
              turnEpoch: worker.turnEpoch,
              state: { newState: "errored", errorType: "auth_failure" },
            },
            testSignalContext({
              runtimeId: fixture.runtimeId,
              connectionId: TEST_CONNECTION_ID,
              sessionAuthority: sessionAuthority(fixture.runtimeId, TEST_CONNECTION_ID, 0),
              signalId: crypto.randomUUID(),
            }),
          );

        expect(await agentRow(db, worker.id)).toMatchObject({
          state: "errored",
          retryNotBefore: null,
          dreamingQueuedAt: queuedAt,
        });
        expect(await pendingWorkerDream()).toBe(false);
        const [task] = await db
          .select({ due: tasks.quiescenceDueAt })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId));
        expect(task?.due).toBeInstanceOf(Date);
        await drainTaskQuiescenceJobs(db, { taskId: fixture.taskId });
        expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeInstanceOf(Date);

        await db.update(agents).set({ state: "working" }).where(eq(agents.id, worker.id));
        expect(await pendingWorkerDream()).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("resumes assessment when a queued worker reconnects idle under a quota park nobody will resume", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const queuedAt = new Date(Date.now() - 1_000);
      const { fixture, worker, reportedWorker } = await seedReviewWithWorker(db, {
        state: "errored",
        dreamingQueuedAt: queuedAt,
        retryNotBefore: new Date(Date.now() + 60_000),
        retryReason: "quota_exceeded",
        lastErrorAt: queuedAt,
        lastErrorKind: "quota_exceeded",
      });
      await db
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, fixture.projectId));
      await armDreamWakeInTransaction(db, fixture.taskId, {
        mode: "worker_shutdown",
        agentId: worker.id,
        executionGeneration: worker.executionGeneration,
        witness: queuedAt.toISOString(),
      });
      await closeSocket(fixture.runtimeId);
      await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, fixture.taskId));

      await reconnectWith(db, fixture.runtimeId, [
        reportedCoordinator(fixture),
        reportedWorker({ turnEpoch: worker.turnEpoch }),
      ]);

      expect(await agentRow(db, worker.id)).toMatchObject({
        state: "unknown",
        pid: 4500,
        dreamingQueuedAt: queuedAt,
      });
      expect(
        (await loadResultAssessmentSafetyFacts(db, fixture.taskId, fixture.coordinator.id))
          .pendingWorkerDream,
      ).toBe(false);
      await drainTaskQuiescenceJobs(db, { taskId: fixture.taskId });
      expect(await dreamRequestedAt(db, fixture.coordinator.id)).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for an errored worker's queued stop only while something will retry it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const queuedAt = new Date(Date.now() - 1_000);
      const { fixture, worker } = await seedReviewWithWorker(db, { dreamingQueuedAt: queuedAt });
      await armDreamWakeInTransaction(db, fixture.taskId, {
        mode: "worker_shutdown",
        agentId: worker.id,
        executionGeneration: worker.executionGeneration,
        witness: queuedAt.toISOString(),
      });
      const pendingWhen = async (
        values: Partial<typeof agents.$inferInsert>,
        autoResumeOnQuota = true,
      ) => {
        await db
          .update(projects)
          .set({ autoResumeOnQuota })
          .where(eq(projects.id, fixture.projectId));
        await db
          .update(agents)
          .set({ state: "errored", pid: 4500, retryNotBefore: null, retryReason: null, ...values })
          .where(eq(agents.id, worker.id));
        return (await loadResultAssessmentSafetyFacts(db, fixture.taskId, fixture.coordinator.id))
          .pendingWorkerDream;
      };
      const retryNotBefore = new Date(Date.now() + 60_000);
      const quota = { retryNotBefore, retryReason: "quota_exceeded" as const };

      expect(await pendingWhen({})).toBe(false);
      expect(await pendingWhen({ retryNotBefore, retryReason: "network" as const })).toBe(true);
      expect(await pendingWhen(quota)).toBe(true);
      expect(await pendingWhen(quota, false)).toBe(false);
      // The wake itself is starting this process.
      expect(await pendingWhen({ pid: null })).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { name: "a queued live worker", rested: false },
    { name: "a queued idle-rested worker", rested: true },
  ])("settles the stop queue of $name that the snapshot omits", async ({ rested }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const queuedAt = new Date(Date.now() - 1_000);
      const { fixture, worker } = await seedReviewWithWorker(db, {
        dreamingQueuedAt: queuedAt,
        ...(rested ? { stopReason: "idle_ttl", intentionalStopAt: queuedAt } : {}),
      });
      await closeSocket(fixture.runtimeId);
      await reconnectWith(db, fixture.runtimeId, [reportedCoordinator(fixture)]);
      expect((await agentRow(db, worker.id)).dreamingQueuedAt).toEqual(rested ? queuedAt : null);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["present", "absent"] as const)(
    "settles a reminder bound to the interrupted Idle when the process is %s",
    async (report) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        const agentId = fixture.coordinator.id;
        await db
          .update(agents)
          .set({
            runtimeObservedState: "idle",
            runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            runtimeObservedTurnEpoch: 0,
          })
          .where(eq(agents.id, agentId));
        const reminder = ulid();
        await db.insert(pendingAgentInputs).values({
          id: reminder,
          taskId: fixture.taskId,
          targetAgentId: agentId,
          kind: "run_dev_server_nudge",
          payload: "reminder",
          dispatchGuard: {
            kind: "nudge",
            nudgeKind: "run_dev_server_nudge",
            idle: {
              executionGeneration: fixture.coordinator.executionGeneration,
              spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
              turnEpoch: 0,
            },
          },
        });
        await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, fixture.taskId));

        await closeSocket(fixture.runtimeId);
        await dispatchPendingInputsForAgent(db, agentId);
        expect(await inputIds(db, agentId)).toEqual([reminder]);

        await reconnectWith(
          db,
          fixture.runtimeId,
          report === "present" ? [reportedCoordinator(fixture, { turnEpoch: 0 })] : [],
        );
        const left = await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, reminder));
        expect(left).toEqual(report === "present" ? [{ id: reminder }] : []);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
