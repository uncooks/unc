import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import * as pendingOutbox from "@/server/engine/pending-input-outbox";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import * as delivery from "@/server/engine/delivery";
import { updateTaskPolicy } from "../helpers/fixtures";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { type AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  taskEffects,
  taskStates,
  schedulerWakeups,
} from "@/server/db/schema";
import { validatedPendingAgentInput } from "@/lib/pending-agent-input";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import { ensurePendingInputsDrainable } from "@/server/engine/delivery";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  authorityForRuntime: vi.fn(() => null),
  runtimeHasCapability: vi.fn(() => true),
}));

describe("ownerless-pending-input-sweep", () => {
  /**
   * The backstop behind "nothing is queued that nobody owns".
   *
   * The incident: a validation settlement was inserted for a coordinator that a
   * dormancy park had stopped and a fence had kept from coming back. The drain
   * refused the dead target silently, the lost-delivery sweep only revisits rows
   * that were sent, and the task looked alive for good. This sweep gives every
   * such row the owner that brings its target back — and leaves alone the rows
   * whose target was stopped on purpose.
   */

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  /** A running task whose coordinator has no process, stopped the way a dormancy park stops it. */
  async function scaffoldDeadCoordinator(
    db: AppDb,
    options: { stopReason?: string; kind?: "regular" | "collab" } = {},
  ): Promise<ScaffoldResult> {
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        runtimeId: null,
        intentionalStopAt: options.stopReason === undefined ? null : new Date(),
        stopReason: options.stopReason ?? null,
      })
      .where(eq(agents.id, s.coordinator.id));
    if (options.kind) await updateTaskPolicy(db, s.taskId, { kind: options.kind });
    await db.insert(pendingAgentInputs).values(
      validatedPendingAgentInput({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "validator reported on the Result",
        kind: "review_notice",
        notificationId: `sweep-test:${s.taskId}`,
      }),
    );
    return s;
  }

  async function owners(db: AppDb, taskId: string) {
    return db
      .select({ effectKind: taskEffects.effectKind, originKey: taskEffects.originKey })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
      );
  }

  async function reviveRepairs(db: AppDb, taskId: string) {
    const rows = await db
      .select({ originKey: taskEffects.originKey })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "db_repair")));
    return rows.filter((row) => row.originKey.startsWith("conversation_revive:"));
  }

  describe("ownerless pending input sweep", () => {
    it.each(["ownerless sweep", "runtime drain"] as const)(
      "retains a busy target and schedules another %s",
      async (entry) => {
        const { db, pglite } = await createTestDatabase();
        let restore: (() => void) | undefined;
        try {
          const s = await scaffoldDeadCoordinator(db, { stopReason: "user_stop" });
          const { createTestRuntime } = await import("../helpers/runtime-fixtures");
          const { runtimeId } = await createTestRuntime(db, {
            accountId: s.accountId,
          });
          await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
          const drain = vi
            .spyOn(pendingOutbox, "terminallyRemovePendingInput")
            .mockRejectedValue(new TaskTerminalLeaseBusyError(s.taskId));
          const clock = useFakeContentionClock();
          restore = () => {
            drain.mockRestore();
            clock.restore();
          };
          const before = Date.now();
          const result =
            entry === "ownerless sweep"
              ? await sweepOwnerlessPendingInputs(db, { runtimeId })
              : await delivery.drainPendingInputsForRuntime(db, runtimeId);
          expect(result.more).toBe(false);
          expect(drain).toHaveBeenCalledTimes(SHARED_POLICY_ATTEMPTS);
          expect(result.nextDueAt?.getTime()).toBeGreaterThanOrEqual(before + 250);
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId)),
          ).toHaveLength(1);
          restore();
          if (entry === "ownerless sweep") await sweepOwnerlessPendingInputs(db, { runtimeId });
          else await delivery.drainPendingInputsForRuntime(db, runtimeId);
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId)),
          ).toHaveLength(0);
        } finally {
          restore?.();
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("reaches a drainable target after more than one page of retained rows", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const retained = await scaffoldDeadCoordinator(db);
        await db
          .update(agents)
          .set({ retryNotBefore: new Date(Date.now() + 60_000) })
          .where(eq(agents.id, retained.coordinator.id));
        const oldCreatedAt = new Date(Date.now() - 60_000);
        await db
          .update(pendingAgentInputs)
          .set({ createdAt: oldCreatedAt })
          .where(eq(pendingAgentInputs.targetAgentId, retained.coordinator.id));
        await db.insert(pendingAgentInputs).values(
          Array.from({ length: 64 }, (_, index) =>
            validatedPendingAgentInput({
              id: ulid(),
              taskId: retained.taskId,
              targetAgentId: retained.coordinator.id,
              payload: `retained row ${String(index)}`,
              kind: "review_notice" as const,
              notificationId: `sweep-retained:${retained.taskId}:${String(index)}`,
              createdAt: oldCreatedAt,
            }),
          ),
        );
        const drainable = await scaffoldDeadCoordinator(db, { stopReason: "dormancy_park" });

        await sweepOwnerlessPendingInputs(db);

        expect(await owners(db, retained.taskId)).toHaveLength(0);
        expect(await owners(db, drainable.taskId)).toHaveLength(1);
        expect(
          await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, retained.coordinator.id)),
        ).toHaveLength(65);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("arms the spawn owner for a dormancy-parked coordinator whose task resumed", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldDeadCoordinator(db, { stopReason: "dormancy_park" });

        await sweepOwnerlessPendingInputs(db);

        expect(await owners(db, s.taskId)).toHaveLength(1);
        // A second tick adopts the live owner rather than arming a second one.
        await sweepOwnerlessPendingInputs(db);
        expect(await owners(db, s.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("arms the revive repair for a conversation whose coordinator died", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldDeadCoordinator(db, { kind: "collab" });

        await sweepOwnerlessPendingInputs(db);

        expect(await owners(db, s.taskId)).toHaveLength(0);
        expect(await reviveRepairs(db, s.taskId)).toHaveLength(1);
        await sweepOwnerlessPendingInputs(db);
        expect(await reviveRepairs(db, s.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("arms the pending input owner while the coordinator is in assess", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldDeadCoordinator(db);
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "deliverable" })
          .where(eq(taskStates.taskId, s.taskId));

        await sweepOwnerlessPendingInputs(db);

        expect(await owners(db, s.taskId)).toHaveLength(1);
        await sweepOwnerlessPendingInputs(db);
        expect(await owners(db, s.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      { label: "retired", patch: { stopReason: "retired", intentionalStopAt: new Date() } },
      { label: "nudge-looped", patch: { errorType: "nudge_loop" } },
      { label: "quota-delayed", patch: { retryNotBefore: new Date(Date.now() + 60_000) } },
    ])("leaves a $label coordinator to the path that owns it", async ({ patch }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldDeadCoordinator(db);
        await db.update(agents).set(patch).where(eq(agents.id, s.coordinator.id));

        await sweepOwnerlessPendingInputs(db);

        expect(await owners(db, s.taskId)).toHaveLength(0);
        expect(await reviveRepairs(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("closed-target-pending-inputs", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => destroyTestDatabase(pglite));

  /** A processless coordinator on a closed task, holding one notice that arrived after the close. */
  async function closedTarget(outcome: "success" | "abandoned" | "error") {
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    await db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, s.coordinator.id));
    await db
      .update(taskStates)
      .set({ phase: "closed", outcome, closureCause: "user", finishedAt: new Date() })
      .where(eq(taskStates.taskId, s.taskId));
    await db.insert(pendingAgentInputs).values({
      id: `late-notice:${outcome}`,
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      payload: "validation settled",
      kind: "review_notice",
    });
    await db.delete(schedulerWakeups);
    return s;
  }

  describe("pending input for a closed target task", () => {
    it("purges unclaimed input when the task was cancelled and arms no owner", async () => {
      const s = await closedTarget("abandoned");
      expect(await ensurePendingInputsDrainable(db, s.coordinator.id)).toBe("queue");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          ),
      ).toEqual([]);
    });

    it.each(["success", "error"] as const)(
      "keeps input for a task that closed with %s so a reopen still delivers it",
      async (outcome) => {
        const s = await closedTarget(outcome);
        expect(await ensurePendingInputsDrainable(db, s.coordinator.id)).toBe("queue");
        expect(
          (
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id))
          ).map((row) => row.id),
        ).toEqual([`late-notice:${outcome}`]);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
            ),
        ).toEqual([]);
        expect(await db.select().from(schedulerWakeups)).toEqual([]);
      },
    );
  });
});
