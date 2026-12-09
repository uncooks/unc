import { mcpSetCollabProgress } from "@/server/engine/collab-child-tools";
import { buildMcpSession, childStatusEffects } from "../helpers/fixtures";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { insertCreatedDraft, scaffoldLinkedCollabChild } from "../helpers/dev-task";
import { findDescendantTaskOwners, isGoalOwnedDescendant } from "@/server/engine/goal-ownership";
import { pendingAgentInputs } from "@/server/db/schema";
import { deliverChildStatusNotice } from "@/server/engine/child-status-notice";
import { formatTaskRef } from "@/lib/unc-ref";
import { createValidatorTopology, updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
/** Goal terminal cascade integration coverage, including descendant ownership and replay. */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { memoryKinds, events, tasks, taskEffects } from "@/server/db/schema";
import { cascadeGoalTerminal } from "@/server/engine/goal-terminal-cascade";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { agents } from "@/server/db/schema";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { resolveTaskState } from "@/server/task-state/resolve";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";

import { loadGoalBacklog, loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import { openRound, armValidatorRecycleStops } from "@/server/engine/validation-rounds";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { validations, todos } from "@/server/db/schema";
import { readTaskStatus } from "../helpers/task-lifecycle";

vi.mock("@/server/runtime/connection", async (orig) => ({
  ...(await orig<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (orig) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await orig<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (_runtimeId, _command, _timeoutMs, _authority, commandId, beforeDispatch) => {
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? "test",
          accepted: true,
        };
      },
    ),
  };
});
// Spy-wrapped but REAL by default (`mockImplementation` in one cascade test uses it
// as an interleaving seam — the cascade awaits it per child).
vi.mock("@/server/engine/worktree-cleanup", async (orig) => {
  const actual = await orig<typeof import("@/server/engine/worktree-cleanup")>();
  return { ...actual, cleanupTaskWorktrees: vi.fn(actual.cleanupTaskWorktrees) };
});

const cleanupTaskWorktreesMock = vi.mocked(cleanupTaskWorktrees);
beforeEach(async () => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import("@/server/engine/worktree-cleanup")>(
    "@/server/engine/worktree-cleanup",
  );
  cleanupTaskWorktreesMock.mockImplementation(actual.cleanupTaskWorktrees);
});

/**
 * Scaffold a `kind='goal'` task with its goalie coordinator. When `connected`
 * (default), a real runtime row is created and pinned on the goalie agent so
 * `getCoordinatorAgentForTask` + the mocked `isRuntimeConnected` treat it as
 * online; otherwise the goalie's runtimeId stays null (offline).
 */
async function setupGoal(
  db: TestDb,
  opts?: {
    connected?: boolean;
    accountId?: string;
    userId?: string;
    taskNumber?: number;
    taskSlug?: string;
    taskStatus?: "created" | "planning" | "running";
  },
): Promise<{ goal: ScaffoldResult; kindId: string }> {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: opts?.taskNumber ?? 1,
    taskSlug: opts?.taskSlug ?? "goal-1",
    coordinatorState: "idle",
    accountId: opts?.accountId,
    userId: opts?.userId,
    taskStatus: opts?.taskStatus ?? "running",
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });

  if (opts?.connected ?? true) {
    const { runtimeId } = await createTestRuntime(db, {
      accountId: goal.accountId,
    });
    await connectTestRuntime(db, runtimeId);
    await db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: 0,
        turnIncarnationId: "00000000-0000-4000-8000-000000000101",
      })
      .where(eq(agents.id, goal.coordinator.id));
  }

  const kindId = ulid();
  await db.insert(memoryKinds).values({
    id: kindId,
    projectId: goal.projectId,
    name: "general",
    description: "General",
  });
  return { goal, kindId };
}

/** A child task owned through `goalTaskId` (the goal's by default). */
let childSeq = 200;
async function insertGoalChild(
  db: TestDb,
  goal: ScaffoldResult,
  opts: { status: LegacyTaskStatus; goalTaskId?: string },
): Promise<string> {
  const id = ulid();
  const n = ++childSeq;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: goal.projectId,
      number: n,
      slug: `child-${String(n)}`,
      title: "child",
      content: "child",
      kind: "regular",
      goalTaskId: opts.goalTaskId ?? goal.taskId,
      parentTaskId: opts.goalTaskId ?? goal.taskId,
      createdBy: goal.userId,
      workflowId: goal.workflowId,

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:goal-child:${id}`,
    ingress: "scheduler",

    receipt: { scope: "project", scopeId: goal.projectId },
  });
  if (opts.status !== "created") {
    await installLegacyTaskStatusPreset(db, id, opts.status);
  }

  return id;
}

async function loadTask(db: TestDb, id: string): Promise<typeof tasks.$inferSelect> {
  const [t] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
  if (!t) throw new Error(`task ${id} not found`);
  return t;
}

describe("goal terminal cascade", () => {
  it.each(["cleanup-first", "cascade-first", "active-owner", "pre-armed"] as const)(
    "preserves Result reviewer teardown ownership: %s",
    async (order) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal } = await setupGoal(db);
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, goal.coordinator.id));
        if (!coordinator?.runtimeId) throw new Error("goal runtime missing");
        const topology = await createValidatorTopology(db, goal, {
          count: 1,
          runtimeIds: [coordinator.runtimeId],
          executionGenerations: [7],
          state: "idle",
        });
        const reviewer = topology.validators[0];
        if (!reviewer) throw new Error("reviewer missing");
        await db
          .update(agents)
          .set({
            pid: 1234,
            turnIncarnationId: "00000000-0000-4000-8000-000000000102",
          })
          .where(eq(agents.id, reviewer.agent.id));
        const child = await scaffoldTask(db, {
          accountId: goal.accountId,
          userId: goal.userId,
          taskNumber: 2,
          taskSlug: "result-child",
          withWorker: false,
          taskStatus: "running",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        });
        const childId = child.taskId;
        const result = await seedSubmittedResultV2(db, childId);
        const round = await openRound(db, {
          target: { kind: "result", taskId: childId, ...result },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: goal.taskId,
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
          },
          passes: [{ assignment: "Review child Result" }],
        });
        expect(round.validations[0]).toMatchObject({
          status: "running",
          validatorAgentId: reviewer.agent.id,
        });
        const [frozen] = await db.select().from(agents).where(eq(agents.id, reviewer.agent.id));
        if (!frozen?.runtimeId || !frozen.turnIncarnationId)
          throw new Error("reviewer identity missing");
        const frozenRuntimeId = frozen.runtimeId;
        const frozenIncarnationId = frozen.turnIncarnationId;
        const close = (taskId: string, fromPhase: "execute" | "assess") => ({
          taskId,
          commandId: `cancel:${taskId}`,
          ingress: "browser" as const,
          actionOwner: { ownerKind: "task" as const, ownerId: null },
          proposal: {
            type: "close" as const,
            fromPhase,
            closure: { outcome: "abandoned" as const, cause: "user" as const },
          },
        });
        const goalEffects = () =>
          db.select().from(taskEffects).where(eq(taskEffects.taskId, goal.taskId));
        const clean = async () => {
          const effects = (await goalEffects()).filter(
            (effect) => effect.effectKind === "worktree_cleanup",
          );
          expect(effects.some((effect) => effect.target === String(frozen.id))).toBe(true);
          await runEffectSweep(db, { effectIds: effects.map((effect) => effect.id), limit: 128 });
          expect(
            (await goalEffects())
              .filter((effect) => effect.effectKind === "worktree_cleanup")
              .every((effect) => effect.state === "succeeded"),
          ).toBe(true);
        };
        if (order === "active-owner" || order === "pre-armed") {
          await runGuardedTerminalCommand(db, {
            ...close(childId, "assess"),
            beforeTaskLock: async (tx) => {
              await acquireGoalChildEntry(tx, childId, goal.taskId);
            },
          });
          if (order === "pre-armed")
            await db.transaction((tx) =>
              runGuardedTerminalCommand(tx, close(goal.taskId, "execute")),
            );
        } else {
          // Keep eager postcommit cascade out of the ordering seam. Both the
          // terminal writer and the subsequent leased cascade are production paths.
          await db.transaction((tx) =>
            runGuardedTerminalCommand(tx, close(goal.taskId, "execute")),
          );
          if (order === "cleanup-first") await clean();
          const cascade = (await goalEffects()).find(
            (effect) => effect.effectKind === "goal_cascade",
          );
          if (!cascade) throw new Error("goal cascade missing");
          await runEffectSweep(db, { effectIds: [cascade.id], limit: 1 });
          expect((await goalEffects()).find((effect) => effect.id === cascade.id)?.state).toBe(
            "succeeded",
          );
        }
        expect(await resolveTaskState(db, childId)).toMatchObject({
          phase: "closed",
          outcome: "abandoned",
        });
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, round.validations[0]?.validationId ?? "missing"));
        expect(pass?.status).toBe("cancelled");
        const [assignment] = await db
          .select()
          .from(todos)
          .where(eq(todos.id, pass?.assignmentTodoId ?? "missing"));
        expect(assignment?.completed).toBe(true);
        const stops = (await goalEffects()).filter(
          (effect) => effect.effectKind === "runtime_stop",
        );
        if (order === "active-owner" || order === "pre-armed") {
          expect(stops).toHaveLength(1);
          await runEffectSweep(db, { effectIds: stops.map((effect) => effect.id), limit: 1 });
          expect((await db.select().from(agents).where(eq(agents.id, frozen.id)))[0]).toMatchObject(
            {
              executionGeneration: frozen.executionGeneration + (order === "active-owner" ? 1 : 0),
            },
          );
          expect((await goalEffects()).find((effect) => effect.id === stops[0]?.id)?.state).toBe(
            "succeeded",
          );
          if (order === "pre-armed") await clean();
        } else {
          expect(stops).toEqual([]);
          expect((await db.select().from(agents).where(eq(agents.id, frozen.id)))[0]).toMatchObject(
            {
              executionGeneration: frozen.executionGeneration,
              turnIncarnationId: frozen.turnIncarnationId,
              validatorRecycleToken: null,
            },
          );
          expect(
            await db.transaction((tx) =>
              armValidatorRecycleStops(tx, {
                reason: "late Plan cancellation",
                stops: [
                  {
                    roundId: round.roundId,
                    validator: {
                      ...frozen,
                      runtimeId: frozenRuntimeId,
                      turnIncarnationId: frozenIncarnationId,
                    },
                  },
                ],
              }),
            ),
          ).toEqual([]);
          if (order === "cascade-first") await clean();
          expect(
            (await db.select().from(agents).where(eq(agents.id, frozen.id)))[0]?.worktreePath,
          ).toBe("");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  describe("cascadeGoalTerminal", () => {
    it.each([
      { closure: { outcome: "success", cause: "user" }, reason: "completed", ingress: "browser" },
      {
        closure: { outcome: "success", cause: "pr_merged" },
        reason: "completed",
        ingress: "git_webhook",
      },
      { closure: { outcome: "abandoned", cause: "user" }, reason: "cancelled", ingress: "browser" },
      { closure: { outcome: "error", cause: "runtime" }, reason: "failed", ingress: "scheduler" },
    ] as const)("arms one lifecycle cascade for $ingress $reason", async (closure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal } = await setupGoal(db, { connected: false });

        const child = await insertGoalChild(db, goal, { status: "created" });
        const command = {
          taskId: goal.taskId,
          commandId: `goal-terminal:${closure.closure.outcome}:${closure.closure.cause}`,
          ingress: closure.ingress,
          actionOwner: { ownerKind: "task" as const, ownerId: null },
          proposal: {
            type: "close" as const,
            fromPhase: "execute" as const,
            closure: closure.closure,
          },
          // Callers cannot double-arm or override the lifecycle-owned cascade.
          effects: [
            {
              kind: "goal_cascade" as const,
              target: goal.taskId,
              payload: { goalId: goal.taskId, reason: "failed" as const },
            },
          ],
        };
        await runGuardedTerminalCommand(db, command);
        await runGuardedTerminalCommand(db, command);
        const cascades = await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, goal.taskId), eq(taskEffects.effectKind, "goal_cascade")),
          );
        expect(cascades).toHaveLength(1);
        expect(cascades[0]?.originKey).toMatch(/^lifecycle:/);
        expect(cascades[0]).toMatchObject({
          state: "succeeded",
          payload: { goalId: goal.taskId, reason: closure.reason },
        });
        expect(await readTaskStatus(db, child)).toBe("cancelled");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["completed", "cancelled"] as const)(
      "preserves promoted backlog subtrees on goal %s",
      async (reason) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal } = await setupGoal(db, { connected: false });

          const child = await insertGoalChild(db, goal, { status: "running" });
          await db.update(tasks).set({ relatedTaskId: goal.taskId }).where(eq(tasks.id, child));
          const leftover = await insertGoalChild(db, goal, { status: "created" });
          await updateTaskPolicy(db, leftover, { goalTaskId: null, relatedTaskId: child });
          const descendant = await insertGoalChild(db, goal, { status: "created" });
          await updateTaskPolicy(db, descendant, { goalTaskId: null, relatedTaskId: leftover });

          await claimTaskCloseTransition(db, child, {
            status: "completed",
            cause: "user",
            commandId: `test:finish-child:${reason}`,
            ingress: "browser",
          });
          await db
            .update(tasks)
            .set({ promotedToBacklogAt: new Date() })
            .where(eq(tasks.id, leftover));

          const membership = await loadTask(db, leftover);
          expect(await loadGoalCompletionBlockers(db, goal.projectId, goal.taskId)).toEqual([]);
          await claimTaskCloseTransition(db, goal.taskId, {
            status: reason,
            cause: "user",
            commandId: `test:promoted-backlog:${reason}`,
            ingress: "browser",
          });
          for (const id of [leftover, descendant]) {
            expect(await readTaskStatus(db, id)).toBe("created");
          }
          expect(await loadTask(db, leftover)).toMatchObject({
            dormantReleasedAt: membership.dormantReleasedAt,
            goalTaskId: null,
            relatedTaskId: child,
            promotedToBacklogAt: membership.promotedToBacklogAt,
          });
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("keeps related backlog siblings owned through cancellation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal } = await setupGoal(db, { connected: false });

        const child = await insertGoalChild(db, goal, { status: "completed" });
        const firstBacklog = await insertGoalChild(db, goal, { status: "created" });
        const secondBacklog = await insertGoalChild(db, goal, { status: "created" });
        await db
          .update(tasks)
          .set({ goalTaskId: null, parentTaskId: null, relatedTaskId: child })
          .where(inArray(tasks.id, [firstBacklog, secondBacklog]));
        expect(await loadGoalCompletionBlockers(db, goal.projectId, goal.taskId)).toEqual(
          await Promise.all(
            [firstBacklog, secondBacklog].map(async (id) => ({
              id,
              number: (await loadTask(db, id)).number,
              phase: "setup",
              isChild: false,
            })),
          ),
        );
        await claimTaskCloseTransition(db, goal.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: "test:owned-backlog",
          ingress: "browser",
        });
        for (const id of [firstBacklog, secondBacklog]) {
          expect(await readTaskStatus(db, id)).toBe("cancelled");
          expect(await loadTask(db, id)).toMatchObject({
            goalTaskId: null,
            relatedTaskId: child,
            promotedToBacklogAt: null,
          });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("lists untriaged related backlog through archived ancestors", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal } = await setupGoal(db, { connected: false });

        // goal → C (completed child) → B (completed follow-up) → U (setup).
        const c = await insertGoalChild(db, goal, { status: "completed" });
        const b = await insertGoalChild(db, goal, { status: "completed" });
        const u = await insertGoalChild(db, goal, { status: "created" });
        // Related backlog with a nested task beneath it.
        const q = await insertGoalChild(db, goal, { status: "created" });
        const w = await insertGoalChild(db, goal, { status: "created" });
        // Promoted branch: it and its subtree belong to the user.
        const f = await insertGoalChild(db, goal, { status: "created" });
        const x = await insertGoalChild(db, goal, { status: "created" });
        // Promoted: it and its subtree are the user's.
        const p = await insertGoalChild(db, goal, { status: "created" });
        const y = await insertGoalChild(db, goal, { status: "created" });
        // Started: no longer a triage candidate.
        const started = await insertGoalChild(db, goal, { status: "running" });
        // A direct child is the goal's own work, never backlog.
        const direct = await insertGoalChild(db, goal, { status: "created" });
        const parentOf: [string, string][] = [
          [b, c],
          [u, b],
          [q, c],
          [w, q],
          [f, c],
          [x, f],
          [p, c],
          [y, p],
          [started, c],
        ];
        for (const [id, parent] of parentOf) {
          await updateTaskPolicy(db, id, { goalTaskId: null, relatedTaskId: parent });
        }
        await db
          .update(tasks)
          .set({ relatedTaskId: goal.taskId })
          .where(inArray(tasks.id, [c, direct]));
        await db
          .update(tasks)
          .set({ promotedToBacklogAt: new Date() })
          .where(inArray(tasks.id, [p, f]));

        const backlog = await loadGoalBacklog(db, goal.projectId);
        expect(backlog).toEqual([
          { taskId: u, ownerTaskId: goal.taskId, ownerDepth: 3, parentTaskId: b },
          { taskId: q, ownerTaskId: goal.taskId, ownerDepth: 2, parentTaskId: c },
          { taskId: w, ownerTaskId: goal.taskId, ownerDepth: 3, parentTaskId: q },
        ]);

        // A closed goal owns no backlog.
        await claimTaskCloseTransition(db, goal.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: "test:backlog-closed-goal",
          ingress: "browser",
        });
        expect(await loadGoalBacklog(db, goal.projectId)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps direct children goal-owned when also related to the goal", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal } = await setupGoal(db, { connected: false });

        const child = await insertGoalChild(db, goal, { status: "created" });
        await db.update(tasks).set({ relatedTaskId: goal.taskId }).where(eq(tasks.id, child));

        await loadTask(db, child);
        expect(await loadGoalCompletionBlockers(db, goal.projectId, goal.taskId)).toEqual([
          { id: child, number: (await loadTask(db, child)).number, phase: "setup", isChild: true },
        ]);
        await claimTaskCloseTransition(db, goal.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: "test:historical-direct-child",
          ingress: "browser",
        });
        expect(await readTaskStatus(db, child)).toBe("cancelled");
        expect(await loadTask(db, child)).toMatchObject({
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
          promotedToBacklogAt: null,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["effect_callback", "scheduler"] as const)(
      "rechecks promotion after cascade selection through %s",
      async (ingress) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal } = await setupGoal(db, { connected: false });

          const first = await insertGoalChild(db, goal, { status: "created" });
          const leftover = await insertGoalChild(db, goal, { status: "created" });
          const descendant = await insertGoalChild(db, goal, { status: "created" });
          await updateTaskPolicy(db, leftover, { goalTaskId: null, relatedTaskId: first });
          await updateTaskPolicy(db, descendant, { goalTaskId: null, relatedTaskId: leftover });

          // A transaction caller leaves the durable cascade for its dispatcher.
          await db.transaction(async (tx) => {
            await claimTaskCloseTransition(tx, goal.taskId, {
              status: "cancelled",
              cause: "user",
              commandId: `test:late-schedule:${ingress}`,
              ingress: "browser",
            });
          });
          const [effect] = await db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: "scheduled-test",
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(
              and(eq(taskEffects.taskId, goal.taskId), eq(taskEffects.effectKind, "goal_cascade")),
            )
            .returning();
          if (!effect) throw new Error("cascade effect missing");
          const evidence = {
            kind: "effect_callback" as const,
            effectId: effect.id,
            leaseToken: "scheduled-test",
          };
          const cleaned: string[] = [];
          cleanupTaskWorktreesMock.mockImplementation(async (_db, taskId) => {
            cleaned.push(taskId);
            if (taskId === first) {
              await db
                .update(tasks)
                .set({ promotedToBacklogAt: new Date() })
                .where(eq(tasks.id, leftover));
            }
          });
          await cascadeGoalTerminal(
            db,
            { id: goal.taskId },
            null,
            "cancelled",
            `test:cascade:${ingress}`,
            ingress === "effect_callback" ? evidence : undefined,
          );
          expect(cleaned).toEqual([first]);
          expect(await readTaskStatus(db, first)).toBe("cancelled");
          const membership = await loadTask(db, leftover);

          expect(await loadGoalCompletionBlockers(db, goal.projectId, goal.taskId)).toEqual([]);
          // Naming the released task or its descendant directly cannot bypass ownership.
          for (const id of [leftover, descendant]) {
            expect(await readTaskStatus(db, id)).toBe("created");
            await expect(
              claimTaskCloseTransition(db, id, {
                status: "cancelled",
                cause: "goal_cascade",
                commandId: `test:foreign-direct:${ingress}:${id}`,
                ingress: "effect_callback",
                terminalEvidence: evidence,
              }),
            ).rejects.toThrow("exact leased goal-cascade owner");
          }
          expect(await loadTask(db, leftover)).toMatchObject({
            dormantReleasedAt: membership.dormantReleasedAt,
            goalTaskId: null,
            relatedTaskId: first,
            promotedToBacklogAt: membership.promotedToBacklogAt,
          });
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each(["completed", "cancelled"] as const)(
      "preserves promoted subtrees on goal %s and refuses effect closure across promotion",
      async (reason) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { goal } = await setupGoal(db, { connected: false });

          const ordinary = await insertGoalChild(db, goal, { status: "created" });
          const promoted = await insertGoalChild(db, goal, { status: "created" });
          const descendant = await insertGoalChild(db, goal, { status: "created" });
          await db.update(tasks).set({ relatedTaskId: goal.taskId }).where(eq(tasks.id, ordinary));
          await updateTaskPolicy(db, promoted, {
            goalTaskId: null,
            relatedTaskId: goal.taskId,
            promotedToBacklogAt: new Date(),
          });
          await updateTaskPolicy(db, descendant, { goalTaskId: null, relatedTaskId: promoted });
          await claimTaskCloseTransition(db, goal.taskId, {
            status: reason,
            cause: "user",
            commandId: `test:close-goal:${reason}`,
            ingress: "scheduler",
          });
          await cascadeGoalTerminal(db, { id: goal.taskId }, null, reason);
          expect(await readTaskStatus(db, ordinary)).toBe("cancelled");
          for (const id of [promoted, descendant])
            expect(await readTaskStatus(db, id)).toBe("created");

          // A leased cascade cannot bypass the traversal boundary by naming a task directly.
          const effectId = ulid();
          await db.insert(taskEffects).values({
            id: effectId,
            taskId: goal.taskId,
            effectKind: "goal_cascade",
            target: goal.taskId,
            originCycle: 1,
            state: "leased",
            leaseToken: "promotion-test",
            leaseExpiresAt: new Date(Date.now() + 60_000),
          });
          for (const id of [promoted, descendant]) {
            await expect(
              claimTaskCloseTransition(db, id, {
                status: "cancelled",
                cause: "goal_cascade",
                commandId: `test:refuse-cascade:${id}`,
                ingress: "effect_callback",
                terminalEvidence: {
                  kind: "effect_callback",
                  effectId,
                  leaseToken: "promotion-test",
                },
              }),
            ).rejects.toThrow("exact leased goal-cascade owner");
            expect(await readTaskStatus(db, id)).toBe("created");
          }
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    // separate DB: this test permanently overrides cleanupTaskWorktreesMock's
    // implementation (to observe teardown interleaving) for the rest of its
    // own run. That override must not leak into any other subcase, so it
    // can't share a DB/it() with the merged group above.
    //
    // The snapshot of children can go stale while the loop awaits per-child runtime
    // teardown (a 30s command timeout each) — and the goalie is still alive, free to
    // land a merged child as `completed` in that window. The flip is conditional so
    // it can't clobber that.
    it("does not clobber a child that reached a terminal status mid-cascade", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal } = await setupGoal(db, { connected: false });

        const slow = await insertGoalChild(db, goal, {
          status: "running",
        });
        const raced = await insertGoalChild(db, goal, {
          status: "review",
        });

        // Simulate the goalie completing `raced` (with its merge sha) while the
        // cascade is inside the OTHER child's teardown — i.e. after the snapshot,
        // before the loop reaches `raced`. Keyed on the taskId, and the cascade
        // orders children by creation, so `slow` (inserted first) is always torn
        // down first — the `torndown` assertion below pins that, since the whole
        // scenario is vacuous if `raced` were processed first.
        const torndown: string[] = [];
        cleanupTaskWorktreesMock.mockImplementation(async (_db, taskId) => {
          torndown.push(taskId);
          if (taskId !== slow) return;
          const state = await resolveTaskState(db, raced);
          if (state === null) throw new Error("raced task state missing");
          await claimTaskCloseTransition(db, raced, {
            status: "completed",
            cause: "pr_merged",
            commandId: `test:goal-cascade-terminal-race:${raced}`,
            ingress: "browser",
            expectedRevision: state.revision,
            eagerDevNotification: false,
          });
        });

        await cascadeGoalTerminal(db, { id: goal.taskId }, "https://github.com/o/r", "cancelled");

        // The interleaving actually happened in the intended order.
        expect(torndown[0]).toBe(slow);
        expect(await readTaskStatus(db, (await loadTask(db, slow)).id)).toBe("cancelled");
        // The child keeps its completion.
        const r = await loadTask(db, raced);
        expect(await readTaskStatus(db, r.id)).toBe("completed");
        // No cancel event fabricated for it.
        const racedEvents = await db.select().from(events).where(eq(events.taskId, raced));
        expect(racedEvents.some((event) => event.eventType === "TaskCancelled")).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("collab linked-child lifecycle", () => {
  it("owns create_task drafts under its children until they start or are promoted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldLinkedCollabChild(db);
      const owner = f.parent.taskId;
      const draft = await insertCreatedDraft(db, {
        projectId: f.child.projectId,
        creatorTaskId: f.child.taskId,
        userId: f.parent.userId,
        number: 500,
      });
      const collabDraft = await insertCreatedDraft(db, {
        projectId: f.child.projectId,
        creatorTaskId: f.child.taskId,
        userId: f.parent.userId,
        number: 501,
        kind: "collab",
      });
      // The collab's own follow-up is not its work.
      const own = await insertCreatedDraft(db, {
        projectId: f.parent.projectId,
        creatorTaskId: owner,
        userId: f.parent.userId,
        number: 502,
      });
      // Duplicate-shaped: the creator's receipt scope and a spoofed command id,
      // but a user-sourced TaskCreated.
      const clone = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: clone,
          projectId: f.child.projectId,
          number: 503,
          kind: "regular",
          slug: "clone",
          title: "clone",
          content: "c",
          relatedTaskId: f.child.taskId,
          createdBy: f.parent.userId,
        }),
        commandId: `mcp:create_task:${clone}`,
        ingress: "browser",
        receipt: { scope: "task", scopeId: f.child.taskId },
      });
      const owned = (id: string) => isGoalOwnedDescendant(db, f.parent.projectId, owner, id);
      expect(await owned(draft)).toBe(true);
      expect(await owned(collabDraft)).toBe(true);
      expect(await owned(own)).toBe(false);
      expect(await owned(clone)).toBe(false);

      expect(await loadGoalBacklog(db, f.child.projectId)).toEqual([
        { taskId: draft, ownerTaskId: owner, ownerDepth: 2, parentTaskId: f.child.taskId },
        { taskId: collabDraft, ownerTaskId: owner, ownerDepth: 2, parentTaskId: f.child.taskId },
      ]);
      const blockers = async () =>
        (await loadGoalCompletionBlockers(db, f.parent.projectId, owner)).map((row) => row.id);
      expect(await blockers()).toEqual(expect.arrayContaining([draft, collabDraft]));
      expect(await blockers()).not.toContain(clone);
      expect(await blockers()).not.toContain(own);

      // A started draft stays owned but no longer blocks; a promoted one leaves.
      await installLegacyTaskStatusPreset(db, draft, "running");
      expect(await owned(draft)).toBe(true);
      expect(await blockers()).not.toContain(draft);
      await db
        .update(tasks)
        .set({ promotedToBacklogAt: new Date() })
        .where(eq(tasks.id, collabDraft));
      expect(await owned(collabDraft)).toBe(false);
      expect(await loadGoalBacklog(db, f.child.projectId)).toEqual([]);

      // The collab's cascade reaches the started draft.
      await claimTaskCloseTransition(db, owner, {
        status: "cancelled",
        cause: "user",
        commandId: "collab:cancel-drafts",
        ingress: "browser",
      });
      expect(await readTaskStatus(db, draft)).toBe("cancelled");
      expect(await readTaskStatus(db, collabDraft)).toBe("created");
      expect(await readTaskStatus(db, clone)).toBe("created");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stops a collab root at a nested collab, which owns its children's drafts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const outer = await scaffoldTask(db, { withWorker: false, taskNumber: 600 });
      await updateTaskPolicy(db, outer.taskId, { kind: "collab" });
      const inner = await scaffoldTask(db, {
        accountId: outer.accountId,
        userId: outer.userId,
        withWorker: false,
        taskNumber: 601,
      });
      await updateTaskPolicy(db, inner.taskId, { kind: "collab", projectId: outer.projectId });
      await db.update(tasks).set({ parentTaskId: outer.taskId }).where(eq(tasks.id, inner.taskId));
      const child = await scaffoldTask(db, {
        accountId: outer.accountId,
        userId: outer.userId,
        withWorker: false,
        taskNumber: 602,
      });
      await updateTaskPolicy(db, child.taskId, { projectId: outer.projectId });
      await db.update(tasks).set({ parentTaskId: inner.taskId }).where(eq(tasks.id, child.taskId));
      const innerFollowUp = await insertCreatedDraft(db, {
        projectId: outer.projectId,
        creatorTaskId: inner.taskId,
        userId: outer.userId,
        number: 603,
      });
      const childDraft = await insertCreatedDraft(db, {
        projectId: outer.projectId,
        creatorTaskId: child.taskId,
        userId: outer.userId,
        number: 604,
      });
      const ownedBy = (root: string, id: string) =>
        isGoalOwnedDescendant(db, outer.projectId, root, id);
      expect(await ownedBy(outer.taskId, inner.taskId)).toBe(true);
      expect(await ownedBy(outer.taskId, innerFollowUp)).toBe(false);
      expect(await ownedBy(outer.taskId, childDraft)).toBe(false);
      expect(await ownedBy(inner.taskId, innerFollowUp)).toBe(false);
      expect(await ownedBy(inner.taskId, childDraft)).toBe(true);
      expect(await findDescendantTaskOwners(db, childDraft)).toEqual([
        { id: inner.taskId, kind: "collab", projectId: outer.projectId },
      ]);
      expect(await findDescendantTaskOwners(db, innerFollowUp)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps goal ownership through a nested collab's drafts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal } = await setupGoal(db, { connected: false });
      const collab = await insertGoalChild(db, goal, { status: "running" });
      await updateTaskPolicy(db, collab, { kind: "collab" });
      const child = await insertGoalChild(db, goal, { status: "running", goalTaskId: collab });
      const draft = await insertCreatedDraft(db, {
        projectId: goal.projectId,
        creatorTaskId: child,
        userId: goal.userId,
        number: 700,
      });
      // Goal → collab → its own follow-up: goal roots walk past a nested collab.
      const followUp = await insertCreatedDraft(db, {
        projectId: goal.projectId,
        creatorTaskId: collab,
        userId: goal.userId,
        number: 701,
      });
      expect(await findDescendantTaskOwners(db, draft)).toEqual([
        { id: goal.taskId, kind: "goal", projectId: goal.projectId },
        { id: collab, kind: "collab", projectId: goal.projectId },
      ]);
      expect(await findDescendantTaskOwners(db, followUp)).toEqual([
        { id: goal.taskId, kind: "goal", projectId: goal.projectId },
      ]);
      expect(
        (await loadGoalCompletionBlockers(db, goal.projectId, goal.taskId)).map((row) => row.id),
      ).toEqual(expect.arrayContaining([draft, followUp]));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a linked child as blocking without link or membership locks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldLinkedCollabChild(db);
      await db.update(tasks).set({ parentTaskId: null }).where(eq(tasks.id, f.child.taskId));
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.parent.taskId))
          .for(TASK_ROW_LOCK);
        // Publish the direct-child edge under its parent owner.
        await tx
          .update(tasks)
          .set({ parentTaskId: f.parent.taskId })
          .where(eq(tasks.id, f.child.taskId));
        const afterOwner = observed.queries.length;
        expect(
          (await loadGoalCompletionBlockers(tx, f.parent.projectId, f.parent.taskId)).map(
            (row) => row.id,
          ),
        ).toEqual([f.child.taskId]);
        expect(
          observed.queries
            .slice(afterOwner)
            .some(
              (query) =>
                query.sql.includes("for share") &&
                (query.sql.includes('"project_links"') || query.sql.includes('"members"')),
            ),
        ).toBe(false);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["cancelled", "failed"] as const)(
    "cascades %s into a linked nested goal and its children but not related-only residue",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldLinkedCollabChild(db);
        await updateTaskPolicy(db, f.child.taskId, { kind: "goal" });
        const grandchild = await insertGoalChild(db, f.child, { status: "running" });
        await expect(
          mcpSetCollabProgress(
            db,
            buildMcpSession(f.parent, "coordinator", { taskKind: "collab", childParent: "collab" }),
            { pct: 100, note: "Ready" },
            { commandId: `blocked-before-${status}` },
          ),
        ).rejects.toThrow(/active|unfinished|children/);
        expect(await readTaskStatus(db, f.parent.taskId)).toBe("running");
        const residue = await scaffoldTask(db, {
          accountId: f.parent.accountId,
          userId: f.parent.userId,
          withWorker: false,
        });
        await db
          .update(tasks)
          .set({ relatedTaskId: f.child.taskId })
          .where(eq(tasks.id, residue.taskId));
        await claimTaskCloseTransition(
          db,
          f.parent.taskId,
          status === "cancelled"
            ? {
                status: "cancelled",
                cause: "user",
                commandId: "collab:cancel",
                ingress: "browser",
              }
            : {
                status: "failed",
                cause: "runtime",
                commandId: "collab:fail",
                ingress: "scheduler",
              },
        );
        expect(await readTaskStatus(db, f.child.taskId)).toBe("cancelled");
        expect(await readTaskStatus(db, grandchild)).toBe("cancelled");
        expect(await readTaskStatus(db, residue.taskId)).toBe("running");
        const effects = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.parent.taskId),
              eq(taskEffects.effectKind, "goal_cascade"),
            ),
          );
        expect(effects).toHaveLength(1);
        expect(effects[0]?.state).toBe("succeeded");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("materializes cross-project member-managed status", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldLinkedCollabChild(db);
      await db.update(tasks).set({ userManaged: true }).where(eq(tasks.id, f.child.taskId));
      await claimTaskCloseTransition(db, f.child.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `linked-status-close:${f.child.taskId}`,
        ingress: "browser",
      });
      const [status] = await childStatusEffects(db, f.child.taskId);
      if (!status) throw new Error("status effect missing");
      expect(status.status).toBe("closed");
      await deliverChildStatusNotice(db, status.effect, `closed:${String(status.discriminator)}`);
      const [pending] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, f.parent.taskId),
            eq(pendingAgentInputs.kind, "child_status_notice"),
          ),
        );
      expect(pending?.notificationId).toBe(`child-admission:${f.admission.id}:${status.refId}`);
      expect(pending?.payload).toBe(
        `cancelled ${formatTaskRef(f.child.projectSlug, f.child.taskNumber)}`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
