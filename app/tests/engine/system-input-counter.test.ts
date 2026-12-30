import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  rebuildAgentLifecycleProjection,
  verifyAgentLifecycleProjection,
} from "../helpers/lifecycle-projection";
import { maybeNotifyCoordinatorForWorkerSignal } from "@/server/runtime/signals/agent-state";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { eq, and } from "drizzle-orm";
import { ulid } from "ulid";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import {
  NUDGE_LOOP_ERROR_TYPE,
  SYSTEM_INPUT_LOOP_THRESHOLD,
  resetCounterForUserAction,
  resetCounterForUserActionInTransaction,
  tryIncrementAndMaybeError,
} from "@/server/engine/system-input-counter";
import { OwnerContext, lockAgentOwner, lockTaskOwner } from "@/server/task-state/owner-context";
import type { Tx } from "@/server/task-state/tx";
import { tryAutoRespawn } from "@/server/engine/lifecycle";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask } from "../helpers/fixtures";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  resetRuntimeConnectionsForTests();
});

/**
 * Local, safe stand-in for `seedWorkflowWithTwoAgents`
 * (tests/helpers/runtime-fixtures.ts). That helper derives its account slug /
 * user email / project slug from `<id>.slice(0, 8)` — purely the ulid's
 * timestamp-prefix, which empirically only changes every ~4s (it drops the
 * low ~12 bits of the 48-bit ms timestamp). Calling the real helper twice
 * in the same DB within that window — exactly what merging several subcases
 * under one createTestDatabase() does below — collides on
 * `accounts_slug_unique` / `users_email_unique` / `projects_slug_unique`.
 * `scaffoldTask` doesn't have this bug (it disambiguates with a monotonic
 * `scaffoldSeq` counter), so this wraps it to reproduce
 * `seedWorkflowWithTwoAgents`'s exact return shape and default agent states
 * (coordinator "idle", worker "working", task "running") without editing
 * tests/helpers/* (out of scope for this task).
 */
async function seedWorkflowWithTwoAgents(
  db: TestDb,
  opts: { workerRuntimeId: string; coordinatorRuntimeId: string },
): Promise<{
  accountId: string;
  taskId: string;
  coordinatorAgentId: number;
  workerAgentId: number;
  workflowId: string;
}> {
  const s = await scaffoldTask(db, {
    freezeGitExecution: true,
    withRuntime: {
      coordinatorRuntimeId: opts.coordinatorRuntimeId,
      workerRuntimeId: opts.workerRuntimeId,
    },
    coordinatorState: "idle",
  });
  if (!s.worker) throw new Error("expected worker agent");
  return {
    accountId: s.accountId,
    taskId: s.taskId,
    coordinatorAgentId: s.coordinator.id,
    workerAgentId: s.worker.id,
    workflowId: s.workflowId,
  };
}

// Each shared-DB subcase seeds its own account/project/task/agents through
// scaffoldSeq-disambiguated fixtures. Recovery command assertions have separate tests.

describe("system-input loop circuit breaker", () => {
  it("does not charge or trip the nudge budget while paused", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await db.update(agents).set({ systemInputCount: 14 }).where(eq(agents.id, s.coordinator.id));
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: s.userId })
        .where(eq(taskStates.taskId, s.taskId));
      const id = ulid();
      await db.insert(pendingAgentInputs).values({
        id,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        kind: "review_notice",
        payload: "owed",
      });
      const facts = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        await tryIncrementAndMaybeError(db, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          kind: "incomplete_todos_nudge",
          expectedExecutionGeneration: 0,
        }),
      ).toEqual({ allowed: false, errored: false });
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
      ).toMatchObject({ state: "idle", systemInputCount: 14 });
      expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(facts);
      expect(
        (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id)))[0]
          ?.payload,
      ).toBe("owed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("journals one threshold claim, preserves runtime observations, and clears provider detail", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        coordinatorState: "working",
      });
      const worker = s.worker;
      if (!worker) throw new Error("missing worker");
      await db.transaction((tx) => rebuildAgentLifecycleProjection(tx, s.taskId, worker.id));
      const [before] = await db.select().from(agents).where(eq(agents.id, worker.id));
      if (!before) throw new Error("missing worker");
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: worker.id,
          previousLifecycleEventId: before.lastLifecycleEventId,
          dedupeKey: "breaker-observed-working",
          source: "runtime",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId: worker.id,
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: null,
            turnEpoch: 2,
            state: "working",
          },
        }),
      );
      await db
        .update(agents)
        .set({
          systemInputCount: 14,
          lastErrorKind: "network",
          lastErrorMessage: "private provider prose",
          lastErrorProviderCode: "E_NETWORK",
          retryReason: "network",
          retryNotBefore: new Date(Date.now() + 60000),
        })
        .where(eq(agents.id, worker.id));
      const [observed] = await db.select().from(agents).where(eq(agents.id, worker.id));
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          tryIncrementAndMaybeError(db, {
            taskId: s.taskId,
            agentId: worker.id,
            kind: "incomplete_todos_nudge",
            expectedExecutionGeneration: 0,
          }),
        ),
      );
      expect(results.filter((result) => result.allowed)).toHaveLength(1);
      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after).toMatchObject({
        state: "errored",
        errorType: "nudge_loop",
        systemInputCount: 15,
        lastErrorKind: null,
        lastErrorMessage: null,
        lastErrorProviderCode: null,
        retryReason: null,
        retryNotBefore: null,
        runtimeObservedState: observed?.runtimeObservedState,
        runtimeObservedAt: observed?.runtimeObservedAt,
        runtimeObservedSpawnIncarnationId: observed?.runtimeObservedSpawnIncarnationId,
        runtimeObservedTurnEpoch: observed?.runtimeObservedTurnEpoch,
      });
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, s.taskId, worker.id));
      const history = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        history.filter(
          (event) =>
            event.payload.type === "AgentLifecycleStateChanged" &&
            event.payload.stateSource === "control_plane",
        ),
      ).toHaveLength(1);
      await maybeNotifyCoordinatorForWorkerSignal(
        {
          type: "AgentStateChanged",
          agentId: String(worker.id),
          state: { newState: "errored", errorType: "private provider prose" },
        },
        undefined,
        db,
      );
      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.kind, "worker_errored"));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.payload).toContain("Stuck in a loop");
      expect(notices[0]?.payload).not.toContain("private provider prose");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not spend loop budget or purge promoted and specific lifecycle kinds", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { coordinatorState: "idle" });
      const taskId = scaffold.taskId;
      const coordinatorAgentId = scaffold.coordinator.id;
      const kinds = [
        "integration_delivery",
        "result_invalidated_notice",
        "chat_mention_notice",
        "colleague_joined_notice",
        "todo_cancelled_notice",
        "goal_replacement_notice",
        "goal_relation_notice",
        "goal_feedback_notice",
        "review_notice",
        "document_repair_notice",
        "replanning_notice",
        "user_chat",
        "handoff_return_notice",
        "memory_repair_notice",
        "document_attachment_notice",
        "document_comments",
        "plan_comments",
        "wireframe_comments",
        "code_comments",
        "git_sync_request",
        "finding_notice",
        "validation_notice",
        "git_push_request",
        "fork_failure_notice",
        "merge_conflict_notice",
        "channel_routing_notice",
        "channel_attached_notice",
        "plan_validation_findings_nudge",
        "result_validation_findings_nudge",
        "unsubmitted_result_nudge",
        "ci_failure_unfixed_nudge",
        "long_idle_workers_nudge",
        "stale_blocker_nudge",
        "worker_work_unintegrated_nudge",
        "workers_idle_unstopped_nudge",
        "goal_idle_nudge",
        "goal_pending_decision_nudge",
        "run_dev_server_nudge",
        "validation_settlement",
        "plan_verdict",
        "task_assignment",
      ] as const;
      await db.insert(pendingAgentInputs).values(
        kinds.map((kind) => ({
          id: ulid(),
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: `payload-${kind}`,
          kind,
        })),
      );
      for (const kind of kinds) {
        expect(
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            kind,
            expectedExecutionGeneration: 0,
          }),
          kind,
        ).toEqual({ allowed: true, errored: false });
      }
      const [agent] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
      expect(agent).toMatchObject({ systemInputCount: 0, state: "idle", errorType: null });
      await db.transaction(async (tx) => {
        const owners = OwnerContext.open(tx);
        await lockTaskOwner(tx, owners, taskId, "no_key_update");
        const locked = await lockAgentOwner(tx, owners, coordinatorAgentId, "update");
        if (!locked) throw new Error("Expected the coordinator");
        await resetCounterForUserActionInTransaction(tx, locked, { owners });
      });
      const remaining = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
      expect(remaining.map((row) => row.kind).sort()).toEqual([...kinds].sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("breaker threshold + counting semantics: mixed counted kinds trip it, non-counted kinds never do, and concurrent racers cross it exactly once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // ── sub-case: THRESHOLD mixed counted kinds → agent errored with nudge_loop, no further increments
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Every counted kind that a non-planning phase actually admits.
        // `pre_plan_changes_nudge` is counted but `nudgePhaseAllows` refuses it
        // outright, so it can never spend budget here.
        const cycle = [
          "incomplete_todos_nudge",
          "worker_errored",
          "incomplete_todos_nudge",
        ] as const;

        const results: { allowed: boolean; errored: boolean }[] = [];
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
          const kind = cycle[i % cycle.length] ?? cycle[0];
          results.push(
            await tryIncrementAndMaybeError(db, {
              taskId,
              agentId: coordinatorAgentId,
              kind,
              expectedExecutionGeneration: 0,
            }),
          );
        }

        // All but the last are allowed and not errored
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD - 1; i++) {
          expect(results[i]).toEqual({ allowed: true, errored: false });
        }
        // Final dispatch trips the breaker — allowed but errored, caller MUST skip the actual send
        expect(results[SYSTEM_INPUT_LOOP_THRESHOLD - 1]).toEqual({ allowed: true, errored: true });

        const ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.state).toBe("errored");
        expect(ag?.errorType).toBe(NUDGE_LOOP_ERROR_TYPE);
        expect(ag?.systemInputCount).toBe(SYSTEM_INPUT_LOOP_THRESHOLD);

        // 6th attempt is blocked silently
        const after = await tryIncrementAndMaybeError(db, {
          taskId,
          agentId: coordinatorAgentId,
          expectedExecutionGeneration: 0,
          kind: "incomplete_todos_nudge",
        });
        expect(after).toEqual({ allowed: false, errored: true });

        // Synthetic AgentStateChanged event was appended
        const stateEvents = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, taskId),
              eq(events.eventType, "AgentStateChanged"),
              eq(events.source, "system"),
            ),
          );
        expect(stateEvents.length).toBeGreaterThanOrEqual(1);
        const last = stateEvents[stateEvents.length - 1];
        expect(last?.payload).toMatchObject({
          type: "AgentStateChanged",
          state: { newState: "errored", errorType: "nudge_loop" },
        });
      }

      // ── sub-case: non-counted kinds do NOT increment the counter
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        for (let i = 0; i < 10; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: i % 2 === 0 ? "assignment" : "memory_review",
          });
        }
        const ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.systemInputCount).toBe(0);
        expect(ag?.state).toBe("idle");
        expect(ag?.errorType).toBeNull();
      }

      // ── sub-case: routine worker lifecycle (worker_exited) never trips the breaker
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Far more than THRESHOLD worker exit notifications: a long-running
        // coordinator on a large multi-worker task must never be falsely errored.
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD * 3; i++) {
          const gate = await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "worker_exited",
          });
          expect(gate).toEqual({ allowed: true, errored: false });
        }
        const ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.systemInputCount).toBe(0);
        expect(ag?.state).toBe("idle");
        expect(ag?.errorType).toBeNull();
      }

      // ── sub-case: worker erroring via nudge_loop does not double-error (already-errored guard)
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Move worker to idle so it can be incremented on
        await db.update(agents).set({ state: "idle" }).where(eq(agents.id, workerAgentId));

        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: workerAgentId,
            expectedExecutionGeneration: 0,
            kind: "incomplete_todos_nudge",
          });
        }

        const w = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
        expect(w?.state).toBe("errored");
        expect(w?.errorType).toBe(NUDGE_LOOP_ERROR_TYPE);
        expect(w?.systemInputCount).toBe(SYSTEM_INPUT_LOOP_THRESHOLD);

        // Subsequent counted dispatch returns silently
        const after = await tryIncrementAndMaybeError(db, {
          taskId,
          agentId: workerAgentId,
          expectedExecutionGeneration: 0,
          kind: "worker_errored",
        });
        expect(after).toEqual({ allowed: false, errored: true });

        // Counter unchanged (no further increments)
        const w2 = (await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1))[0];
        expect(w2?.systemInputCount).toBe(SYSTEM_INPUT_LOOP_THRESHOLD);
      }

      // ── NOT a concurrency proof: PGlite runs one WASM backend behind one
      // connection with an exclusive mutex around query()/transaction(), so
      // these six "racers" execute strictly one after another and the gate's
      // WHERE clause is never contended. Kept because it pins the counter cap
      // and the one-synthetic-event outcome; genuine race coverage belongs in
      // the `*.postgres.test.ts` lane.
      // ── sub-case: concurrent dispatches that race past threshold cannot both transition (one synthetic event only)
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Pre-bump to threshold-1 so the next dispatch hits the boundary.
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD - 1; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "worker_errored",
          });
        }

        // Fire many concurrent boundary dispatches.
        const racers = Array.from({ length: 6 }, () =>
          tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "worker_errored",
          }),
        );
        const results = await Promise.all(racers);
        const erroredAndAllowed = results.filter((r) => r.allowed && r.errored);
        // Exactly one caller crossed the threshold.
        expect(erroredAndAllowed.length).toBe(1);

        // Counter capped at THRESHOLD (the gate WHERE clause prevents overshoot).
        const ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.systemInputCount).toBe(SYSTEM_INPUT_LOOP_THRESHOLD);
        expect(ag?.state).toBe("errored");

        // Exactly one synthetic AgentStateChanged event from the breaker.
        const stateEvents = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, taskId),
              eq(events.eventType, "AgentStateChanged"),
              eq(events.source, "system"),
            ),
          );
        expect(stateEvents.length).toBe(1);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("user reset: clears counter, recovers/preserves state+errorType per case, and purges leftover pending rows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // ── sub-case: user reset clears counter and recovers nudge_loop errored agent to unknown
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Trip the breaker
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "incomplete_todos_nudge",
          });
        }

        let ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.state).toBe("errored");
        expect(ag?.errorType).toBe(NUDGE_LOOP_ERROR_TYPE);

        // User action — reset
        await resetCounterForUserAction(db, coordinatorAgentId);

        ag = (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1))[0];
        expect(ag?.systemInputCount).toBe(0);
        expect(ag?.state).toBe("unknown");
        expect(ag?.errorType).toBeNull();

        // A subsequent counted dispatch should be allowed again (counter from 0)
        const next = await tryIncrementAndMaybeError(db, {
          taskId,
          agentId: coordinatorAgentId,
          expectedExecutionGeneration: 0,
          kind: "incomplete_todos_nudge",
        });
        expect(next).toEqual({ allowed: true, errored: false });
      }

      // ── sub-case: user reset clears errorType when AgentExited drifted state to 'unknown' before reset
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "incomplete_todos_nudge",
          });
        }

        // An `unknown` row still carrying 'nudge_loop'. The exit handler keeps a
        // tripped breaker `errored`, but existing rows can hold this shape.
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, coordinatorAgentId));

        let ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.state).toBe("unknown");
        expect(ag?.errorType).toBe(NUDGE_LOOP_ERROR_TYPE);

        // User action — reset must clear the fossilised errorType so the
        // signals.ts nudge_loop guard stops re-killing every respawn.
        await resetCounterForUserAction(db, coordinatorAgentId);

        ag = (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1))[0];
        expect(ag?.systemInputCount).toBe(0);
        expect(ag?.state).toBe("unknown");
        expect(ag?.errorType).toBeNull();
      }

      // ── sub-case: user reset on a non-nudge-loop agent only zeros the counter (state preserved)
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        void taskId;

        // Bump counter without tripping breaker
        await tryIncrementAndMaybeError(db, {
          taskId,
          agentId: coordinatorAgentId,
          expectedExecutionGeneration: 0,
          kind: "worker_errored",
        });
        await tryIncrementAndMaybeError(db, {
          taskId,
          agentId: coordinatorAgentId,
          expectedExecutionGeneration: 0,
          kind: "worker_errored",
        });

        let ag = (
          await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1)
        )[0];
        expect(ag?.systemInputCount).toBe(2);
        expect(ag?.state).toBe("idle");

        await resetCounterForUserAction(db, coordinatorAgentId);

        ag = (await db.select().from(agents).where(eq(agents.id, coordinatorAgentId)).limit(1))[0];
        expect(ag?.systemInputCount).toBe(0);
        expect(ag?.state).toBe("idle"); // unchanged
        expect(ag?.errorType).toBeNull();
      }

      // ── sub-case: user reset purges any leftover counted pending rows
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: "stale worker idle",
          kind: "worker_errored",
        });

        await resetCounterForUserAction(db, coordinatorAgentId);

        const remaining = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
        expect(remaining.length).toBe(0);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("user reset leaves the held agent owner at the reset projection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const FIELDS = ["state", "errorType", "lastLifecycleEventId", "systemInputCount"] as const;
      const resetInOwnerContext = (taskId: string, agentId: number) =>
        db.transaction(async (raw) => {
          const tx = raw as Tx;
          const owners = OwnerContext.open(tx);
          await lockTaskOwner(tx, owners, taskId, "no_key_update");
          const locked = await lockAgentOwner(tx, owners, agentId, "update");
          if (!locked) throw new Error("expected the agent");
          await resetCounterForUserActionInTransaction(tx, locked, { owners });
          const [stored] = await tx
            .select({
              state: agents.state,
              errorType: agents.errorType,
              lastLifecycleEventId: agents.lastLifecycleEventId,
              systemInputCount: agents.systemInputCount,
            })
            .from(agents)
            .where(eq(agents.id, agentId));
          const held = owners.held(tx, "agent", agentId, { lock: "update", fields: [...FIELDS] });
          return { locked, stored, held };
        });

      for (const drifted of [false, true]) {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "incomplete_todos_nudge",
          });
        }
        // The breaker's stop landed first: `unknown` with the nudge_loop error kept.
        if (drifted)
          await db
            .update(agents)
            .set({ state: "unknown" })
            .where(eq(agents.id, coordinatorAgentId));

        const { locked, stored, held } = await resetInOwnerContext(taskId, coordinatorAgentId);
        expect(locked.errorType).toBe(NUDGE_LOOP_ERROR_TYPE);
        expect(stored).toMatchObject({ state: "unknown", errorType: null, systemInputCount: 0 });
        if (!drifted) expect(stored?.lastLifecycleEventId).not.toBe(locked.lastLifecycleEventId);
        // The held entry carries the reset projection, never the pre-reset fields.
        expect(held).toMatchObject(stored ?? {});
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pending-input purge + delivery gating: threshold purge, user-action reset selectivity, and deliverOrQueueToAgent on an errored target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // ── sub-case: error transition purges counted pending rows; non-counted preserved
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Pre-seed pending rows: 2 counted (worker_errored) + 1 non-counted (assignment)
        await db.insert(pendingAgentInputs).values([
          {
            id: ulid(),
            taskId,
            targetAgentId: coordinatorAgentId,
            payload: "worker idle",
            kind: "worker_errored",
          },
          {
            id: ulid(),
            taskId,
            targetAgentId: coordinatorAgentId,
            payload: "worker errored",
            kind: "worker_errored",
          },
          {
            id: ulid(),
            taskId,
            targetAgentId: coordinatorAgentId,
            payload: "assignment text",
            kind: "assignment",
          },
        ]);

        // Trip the breaker (15 counted dispatches; helper purges on the threshold)
        for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
          await tryIncrementAndMaybeError(db, {
            taskId,
            agentId: coordinatorAgentId,
            expectedExecutionGeneration: 0,
            kind: "worker_errored",
          });
        }

        const remaining = await db
          .select({ kind: pendingAgentInputs.kind })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
        expect(remaining.map((r) => r.kind).sort()).toEqual(["assignment"]);
      }

      // ── sub-case: user-action reset only purges counted kinds
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Worker exit notices are not counted-pending kinds, so the purge
        // must leave them in place alongside the genuinely non-counted kinds.
        const kinds = [
          "worker_errored",
          "worker_exited",
          "assignment",
          "blocker",
          "assignment_finished",
          "review_notice",
        ] as const;
        await db.insert(pendingAgentInputs).values(
          kinds.map((k) => ({
            id: ulid(),
            taskId,
            targetAgentId: coordinatorAgentId,
            payload: `payload-${k}`,
            kind: k,
          })),
        );

        await db.transaction(async (tx) => {
          const owners = OwnerContext.open(tx);
          await lockTaskOwner(tx, owners, taskId, "no_key_update");
          const locked = await lockAgentOwner(tx, owners, coordinatorAgentId, "update");
          if (!locked) throw new Error("Expected the coordinator");
          await resetCounterForUserActionInTransaction(tx, locked, { owners });
        });

        const remaining = await db
          .select({ kind: pendingAgentInputs.kind })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
        expect(remaining.map((r) => r.kind).sort()).toEqual([
          "assignment",
          "assignment_finished",
          "blocker",
          "review_notice",
          "worker_exited",
        ]);
      }

      // ── sub-case: deliverOrQueueToAgent: errored target with counted kind returns silently (no insert, no throw)
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        // Mark coordinator errored (any reason — the gate short-circuits regardless of errorType for counted kinds)
        await db
          .update(agents)
          .set({ state: "errored", errorType: "quota_exceeded" })
          .where(eq(agents.id, coordinatorAgentId));

        // Counted kind dispatch should NOT throw and NOT insert
        const out = await deliverOrQueueToAgent(db, {
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: "worker idle line",
          interruptAfterInput: false,
          kind: "worker_errored",
        });
        expect(out).toEqual({ outcome: "dropped", cause: "loop_breaker" });

        const inserted = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
        expect(inserted.length).toBe(0);
      }

      // ── sub-case: deliverOrQueueToAgent: errored target with non-counted kind queues behind a durable spawn claim
      {
        const accountId = crypto.randomUUID();
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        const { coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
          workerRuntimeId: runtimeId,
          coordinatorRuntimeId: runtimeId,
        });

        await db
          .update(agents)
          .set({ state: "errored", errorType: null })
          .where(eq(agents.id, coordinatorAgentId));

        // Non-counted kinds for errored agents no longer throw — they queue and
        // arm the durable claim that owns the respawn.
        const result = await deliverOrQueueToAgent(db, {
          taskId,
          targetAgentId: coordinatorAgentId,
          payload: "assignment line",
          interruptAfterInput: false,
          kind: "assignment",
        });
        expect(result).toEqual({ outcome: "queued" });

        // Pending row should have been inserted with kind "assignment"
        // ("assignment" is in pendingInputKindsSet so it maps directly).
        const inserted = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId));
        expect(inserted.length).toBe(1);
        expect(inserted[0]?.kind).toBe("assignment");

        // No runtime is reachable here, so the claim defers instead of burning a
        // restart attempt, and the queued row keeps an owner that will retry.
        const armed = await db
          .select({ effectKind: taskEffects.effectKind, state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
          );
        expect(armed).toHaveLength(1);
        expect(armed[0]?.state).toBe("pending");
        const agentRow = await db
          .select({ restartAttempts: agents.restartAttempts })
          .from(agents)
          .where(eq(agents.id, coordinatorAgentId))
          .limit(1);
        expect(agentRow[0]?.restartAttempts).toBe(0);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("resetCounterForUserAction — auto-respawn cap reset", () => {
    it("zeros the respawn cap on reset (non-nudge_loop preserves state, nudge_loop clears it, healthy agent is a no-op) without changing process observations", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // ── sub-case: resets the provider streak and lifetime budget for non-nudge_loop errored agent
        {
          const accountId = crypto.randomUUID();
          const { runtimeId } = await createTestRuntime(db, {
            accountId,
          });
          const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
            workerRuntimeId: runtimeId,
            coordinatorRuntimeId: runtimeId,
          });

          // Seed agent with exhausted cap + non-nudge_loop errorType
          await db
            .update(agents)
            .set({
              state: "errored",
              errorType: "quota_exceeded",
              restartAttempts: 3,
              autoStartCount: 14,
              systemInputCount: 5,
            })
            .where(eq(agents.id, workerAgentId));

          await resetCounterForUserAction(db, workerAgentId);

          const row = (
            await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
          )[0];
          expect(row?.systemInputCount).toBe(0);
          expect(row?.restartAttempts).toBe(0);
          expect(row?.autoStartCount).toBe(0);
          // State and errorType left intact (not nudge_loop)
          expect(row?.state).toBe("errored");
          expect(row?.errorType).toBe("quota_exceeded");
        }

        // ── sub-case: resets cap and clears state/errorType for nudge_loop errored agent
        {
          const accountId = crypto.randomUUID();
          const { runtimeId } = await createTestRuntime(db, {
            accountId,
          });
          const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
            workerRuntimeId: runtimeId,
            coordinatorRuntimeId: runtimeId,
          });

          await db
            .update(agents)
            .set({
              state: "errored",
              errorType: NUDGE_LOOP_ERROR_TYPE,
              restartAttempts: 2,
              autoStartCount: 14,
              systemInputCount: SYSTEM_INPUT_LOOP_THRESHOLD,
              pid: 9999,
            })
            .where(eq(agents.id, workerAgentId));

          await resetCounterForUserAction(db, workerAgentId);

          const row = (
            await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
          )[0];
          expect(row?.systemInputCount).toBe(0);
          expect(row?.restartAttempts).toBe(0);
          expect(row?.autoStartCount).toBe(0);
          // nudge_loop errored → state cleared to unknown
          expect(row?.state).toBe("unknown");
          expect(row?.errorType).toBeNull();
          expect(row?.pid).toBeNull();
        }

        // ── sub-case: idempotent on a healthy agent — no spurious state changes
        {
          const accountId = crypto.randomUUID();
          const { runtimeId } = await createTestRuntime(db, {
            accountId,
          });
          const { workerAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
            workerRuntimeId: runtimeId,
            coordinatorRuntimeId: runtimeId,
          });

          // Agent is healthy (state=working, no errorType, cap already 0)
          const beforeEvents = await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentStateChanged")));

          await resetCounterForUserAction(db, workerAgentId);

          const row = (
            await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
          )[0];
          expect(row?.systemInputCount).toBe(0);
          expect(row?.restartAttempts).toBe(0);
          expect(row?.autoStartCount).toBe(0);
          // state/errorType untouched
          expect(row?.state).toBe("working");
          expect(row?.errorType).toBeNull();

          // No new AgentStateChanged events emitted
          const afterEvents = await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentStateChanged")));
          expect(afterEvents.length).toBe(beforeEvents.length);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["errored", "unknown"] as const)(
      "keeps %s restart accounting durable through user reset",
      async (state) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const acceptedSpawns: Parameters<typeof sendRuntimeCommand>[1][] = [];
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            const ack = await acceptRuntimeCommand(...args);
            if (args[1].type === "SpawnAgent") acceptedSpawns.push(args[1]);
            return ack;
          });
          const { runtimeId } = await createTestRuntime(db, {
            accountId: crypto.randomUUID(),
          });
          const { workerAgentId, accountId, taskId } = await seedWorkflowWithTwoAgents(db, {
            workerRuntimeId: runtimeId,
            coordinatorRuntimeId: runtimeId,
          });
          await db.update(runtimes).set({ accountId }).where(eq(runtimes.id, runtimeId));
          await connectTestRuntime(db, runtimeId);
          await db
            .update(agents)
            .set({
              state,
              pid: null,
              autoStartCount: AUTO_START_MAX,
            })
            .where(eq(agents.id, workerAgentId));
          const readWorker = async () => {
            const [agent] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
            if (!agent) throw new Error("missing recovery worker");
            return agent;
          };
          const readEffects = () =>
            db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId));
          // Acceptance arms a durable owner; the charged send fence enforces the cap.
          expect(await tryAutoRespawn(db, workerAgentId)).toEqual({ ok: true });
          await flushBackgroundWork();
          const effects = await readEffects();
          const requests = effects.filter((effect) => effect.effectKind === "agent_spawn_request");
          const children = effects.filter((effect) => effect.effectKind === "runtime_spawn");
          expect(requests).toHaveLength(1);
          expect(requests[0]?.payload).toMatchObject({ restartBudget: "charge" });
          expect(children).toHaveLength(1);
          expect(await readWorker()).toMatchObject({
            autoStartCount: AUTO_START_MAX,
            errorType: "restart_loop",
          });
          // A pre-send refusal is never a wire dispatch.
          expect(children[0]).toMatchObject({ state: "dead", autoStartChargedAt: null });
          expect(children[0]?.lastError).toContain("restart budget is exhausted");
          expect(acceptedSpawns).toHaveLength(0);

          await resetCounterForUserAction(db, workerAgentId);
          expect(await readWorker()).toMatchObject({
            restartAttempts: 0,
            autoStartCount: 0,
            errorType: null,
          });
          expect(await tryAutoRespawn(db, workerAgentId)).toEqual({ ok: true });
          await flushBackgroundWork();
          const attempts = (await readEffects()).filter(
            (effect) => effect.effectKind === "runtime_spawn",
          );
          expect(attempts).toHaveLength(2);
          expect(attempts.filter((effect) => effect.state === "ambiguous")).toHaveLength(1);
          expect(attempts.filter((effect) => effect.autoStartChargedAt !== null)).toHaveLength(1);
          expect(await readWorker()).toMatchObject({
            restartAttempts: 0,
            autoStartCount: 1,
            errorType: null,
          });
          expect(acceptedSpawns).toHaveLength(1);
        } finally {
          await flushBackgroundWork();
          await destroyTestDatabase(pglite);
        }
      },
    );
  });
});
