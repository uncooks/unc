import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, pendingAgentInputs, runtimes, tasks } from "@/server/db/schema";
import {
  PENDING_INPUT_CLAIM_TTL_MS,
  PENDING_INPUT_IDLE_GRACE_MS,
  sweepLostPendingInputDeliveries,
} from "@/server/engine/pending-input-outbox";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_CONNECTION_ID, TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  authorityForRuntime: vi.fn(() => null),
}));

import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(authorityForRuntime).mockReturnValue(null);
});

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

async function seedCrossTaskClaim(db: Db) {
  const source = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: "running",
    taskNumber: 3201,
    taskSlug: "ttl-source",
  });
  const target = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: "running",
    taskNumber: 3202,
    taskSlug: "ttl-target",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: target.accountId,
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 1,
    })
    .where(eq(runtimes.id, runtimeId));
  const now = Date.now();
  const dispatchClaimedAt = new Date(now - PENDING_INPUT_CLAIM_TTL_MS - 60_000);
  const runtimeObservedAt = new Date(now - PENDING_INPUT_IDLE_GRACE_MS - 60_000);
  await db
    .update(agents)
    .set({
      state: "idle",
      runtimeId,
      pid: 4242,
      turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      runtimeObservedState: "idle",
      runtimeObservedAt,
      runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    })
    .where(eq(agents.id, target.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, target.taskId));
  const id = ulid();
  const deliveryAttemptId = crypto.randomUUID();
  await db.insert(pendingAgentInputs).values({
    id,
    taskId: source.taskId,
    targetAgentId: target.coordinator.id,
    payload: "A validator assigned from another task is unavailable",
    kind: "review_notice",
    notificationId: `validation:${ulid()}:unavailable`,
    dispatchClaimedAt,
    deliveryAttemptId,
    sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    createdAt: new Date(now - 2 * PENDING_INPUT_CLAIM_TTL_MS),
  });
  return {
    id,
    source,
    target,
    runtimeId,
    dispatchClaimedAt,
    runtimeObservedAt,
  };
}

async function expectClaimPresent(db: Db, id: string): Promise<void> {
  expect(
    await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, id)),
  ).toEqual([{ id }]);
}

describe("pending input claim TTL sweep", () => {
  it("collects an expired cross-task delivery from the target agent's own task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedCrossTaskClaim(db);
      expect(seeded.source.taskId).not.toBe(seeded.target.taskId);
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(seeded.runtimeId, TEST_CONNECTION_ID, 1),
      );

      await sweepLostPendingInputDeliveries(db);

      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, seeded.id)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains a cross-task claim until every age, owner, session, and idle guard holds", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seedCrossTaskClaim(db);
      const authority = sessionAuthority(seeded.runtimeId, TEST_CONNECTION_ID, 1);
      vi.mocked(authorityForRuntime).mockReturnValue(authority);

      await db
        .update(pendingAgentInputs)
        .set({ dispatchClaimedAt: new Date() })
        .where(eq(pendingAgentInputs.id, seeded.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db
        .update(pendingAgentInputs)
        .set({ dispatchClaimedAt: seeded.dispatchClaimedAt })
        .where(eq(pendingAgentInputs.id, seeded.id));

      await db.update(agents).set({ pid: null }).where(eq(agents.id, seeded.target.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, seeded.target.coordinator.id));

      await db
        .update(agents)
        .set({ runtimeId: null })
        .where(eq(agents.id, seeded.target.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db
        .update(agents)
        .set({ runtimeId: seeded.runtimeId })
        .where(eq(agents.id, seeded.target.coordinator.id));

      await db
        .update(agents)
        .set({ runtimeObservedState: "working" })
        .where(eq(agents.id, seeded.target.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db
        .update(agents)
        .set({ runtimeObservedState: "idle" })
        .where(eq(agents.id, seeded.target.coordinator.id));

      await db
        .update(agents)
        .set({ runtimeObservedAt: new Date() })
        .where(eq(agents.id, seeded.target.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db
        .update(agents)
        .set({ runtimeObservedAt: seeded.runtimeObservedAt })
        .where(eq(agents.id, seeded.target.coordinator.id));

      await db
        .update(agents)
        .set({ runtimeObservedSpawnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, seeded.target.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db
        .update(agents)
        .set({ runtimeObservedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, seeded.target.coordinator.id));

      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, seeded.target.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      await db
        .update(agents)
        .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
        .where(eq(agents.id, seeded.target.coordinator.id));

      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      vi.mocked(authorityForRuntime).mockReturnValue(null);
      await sweepLostPendingInputDeliveries(db);
      await expectClaimPresent(db, seeded.id);
      vi.mocked(authorityForRuntime).mockReturnValue(authority);

      await sweepLostPendingInputDeliveries(db);
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, seeded.id)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
