import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { type TestDb, createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { signUpAndCreateOrganization, scaffoldTask } from "../helpers/fixtures";
import {
  taskStates,
  tasks,
  agents,
  artifacts,
  events,
  members,
  taskEffects,
  todos,
  users,
  validations,
} from "@/server/db/schema";
import {
  installLegacyTaskStatusPreset,
  type NonCreatedTaskStatus,
} from "../helpers/task-state-preset";
import { ulid } from "ulid";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { taskRouter } from "@/server/trpc/routers/task";
import { taskStateToRow } from "@/server/task-state/row";
import { baseState } from "../lib/task-state/fixtures/state";
import { registerTaskCardDelete } from "@/server/task-state/card-cursor";

function ctxFor(db: TestDb, userId: string, accountId: string) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describe("task.list-archived", () => {
  async function adminCaller(db: TestDb) {
    const auth = await getAuth();
    const { headers, organizationId } = await signUpAndCreateOrganization({
      auth,
      email: "admin@example.com",
      password: "password12345",
      handle: "admin",
      organizationHandle: "test-org",
    });
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    return { caller: appRouter.createCaller(ctx), organizationId };
  }

  it("keeps visibility, order and live card fields across active, related and archived tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { taskNumber: 1, taskSlug: "slot-waiting" });
      const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
      const viewerId = ulid();
      await db
        .insert(users)
        .values({ id: viewerId, name: "viewer", email: `${viewerId}@test.local` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: f.accountId,
        userId: viewerId,
        role: "member",
        createdAt: new Date(),
      });
      const create = async (
        number: number,
        status: NonCreatedTaskStatus,
        fields: Partial<typeof tasks.$inferInsert> = {},
      ) => {
        const id = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id,
            projectId: f.projectId,
            number,
            workflowId: f.workflowId,
            slug: `task-${String(number)}`,
            title: `Task ${String(number)}`,
            content: "c",
            createdBy: f.userId,
            ...fields,
          }),
          commandId: `list-population:${String(number)}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: f.projectId },
        });
        await installLegacyTaskStatusPreset(db, id, status);
        return id;
      };
      const related = await create(2, "completed");
      const archived = await create(3, "completed");
      const cancelled = await create(4, "cancelled");
      await create(5, "running", { relatedTaskId: related });
      const paused = await create(6, "running");
      const manager = await create(7, "running", { kind: "manager" });
      await create(8, "running");
      for (const [index, id] of [archived, cancelled, related].entries())
        await db
          .update(taskStates)
          .set({ finishedAt: new Date(Date.UTC(2026, 0, 10 - index)) })
          .where(eq(taskStates.taskId, id));

      // Both agents hold the same waiting start; only the pause hides the second.
      const waitForSlot = async (taskId: string, agentId: number) => {
        const incarnation = crypto.randomUUID();
        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: incarnation, state: "unknown", pid: null })
          .where(eq(agents.id, agentId));
        await db.insert(taskEffects).values({
          id: ulid(),
          taskId,
          effectKind: "runtime_spawn",
          target: String(agentId),
          state: "pending",
          originCycle: 1,
          runtimeId,
          agentId: String(agentId),
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          capacityWaitingSince: new Date(),
        });
      };
      await waitForSlot(f.taskId, f.coordinator.id);
      const [pausedAgent] = await db
        .insert(agents)
        .values({
          taskId: paused,
          roleId: f.coordinatorRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "coordinator",
        })
        .returning({ id: agents.id });
      await waitForSlot(paused, must(pausedAgent, "paused agent").id);
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: f.userId })
        .where(eq(taskStates.taskId, paused));

      const kinds: ("regular" | "goal" | "collab" | "manager")[] = [
        "regular",
        "goal",
        "collab",
        "manager",
      ];
      const input = { projectId: f.projectId, kinds };
      const owner = taskRouter.createCaller(ctxFor(db, f.userId, f.accountId));
      const viewer = taskRouter.createCaller(ctxFor(db, viewerId, f.accountId));
      const numbers = (cards: readonly { number: number }[]) => cards.map((card) => card.number);

      const cards = await owner.list(input);
      expect(numbers(cards)).toEqual([8, 7, 6, 5, 2, 1]);
      expect(numbers(await viewer.list(input))).toEqual([8, 6, 5, 2, 1]);
      expect(numbers(await owner.list({ ...input, includeArchived: true }))).toEqual([
        8, 7, 6, 5, 4, 3, 2, 1,
      ]);
      // Newest finish first, whichever read holds the snapshot.
      for (const tasksPaneOnly of [false, true])
        expect(numbers(await owner.listDone({ ...input, tasksPaneOnly }))).toEqual([3, 4, 2]);

      const waiting = cards.filter((card) => card.agentSlotWaiting).map((card) => card.id);
      expect(waiting).toEqual([f.taskId]);
      for (const card of cards)
        expect(card).toEqual(await owner.entity({ projectId: f.projectId, id: card.id }));
      expect(await viewer.entity({ projectId: f.projectId, id: manager })).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * task.list excludes archived tasks (completed/cancelled) by default — the
   * sidebar only renders them behind a toggle, so loading them on every fetch
   * needlessly bloats the response. A `failed` (errored) task is returned until
   * the user presses Archive on it, which stamps `errorArchivedAt`; from then on
   * it is archived like any other closed task, so failures are hidden by a person
   * and never by a timer. `includeArchived: true` opts the archived tasks back
   * in. State filters apply to the resident entities on the client.
   */
  describe("task.list — includeArchived filtering", () => {
    it("hides archived tasks by default, always shows failed, and returns archived when opted in", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller(db);

        const project = must(
          await caller.projectRemotes.createForAccount({
            accountId: organizationId,
            slug: "p-arch",
          }),
          "project",
        );

        const role = must(
          await caller.role.create({
            projectId: project.id,
            name: "coordinator",
            description: "c",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          }),
          "role",
        );

        const workflow = must(
          await caller.workflow.create({
            projectId: project.id,
            name: "W",
            coordinatorRoleId: role.id,
            roleIds: [],
          }),
          "workflow",
        );

        const mk = async (slug: string, status: NonCreatedTaskStatus) => {
          const task = must(
            await caller.task.create({
              projectId: project.id,
              workflowId: workflow.id,
              slug,
              title: slug,
              content: "c",
            }),
            slug,
          );
          await installLegacyTaskStatusPreset(db, task.id, status);
          return task;
        };
        const active = await mk("active", "planning");
        const done = await mk("done", "completed");
        const cancelled = await mk("cancelled", "cancelled");
        const failed = await mk("failed", "failed");

        const defaultList = await caller.task.list({ projectId: project.id });
        const defaultIds = new Set(defaultList.map((t) => t.id));
        expect(defaultIds.has(active.id)).toBe(true);
        expect(defaultIds.has(done.id)).toBe(false);
        expect(defaultIds.has(cancelled.id)).toBe(false);
        // An unarchived failure is always visible by default.
        expect(defaultIds.has(failed.id)).toBe(true);

        const withArchived = await caller.task.list({
          projectId: project.id,
          includeArchived: true,
        });
        const archivedIds = new Set(withArchived.map((t) => t.id));
        expect(archivedIds.has(active.id)).toBe(true);
        expect(archivedIds.has(done.id)).toBe(true);
        expect(archivedIds.has(cancelled.id)).toBe(true);
        expect(archivedIds.has(failed.id)).toBe(true);

        // The unbounded interactive list rejects server-side state filters. Its
        // resident entities carry the fields needed for client-side filtering.
        await expect(
          caller.task.list({
            projectId: project.id,
            state: { phase: ["closed"], outcome: ["success"] },
          } as never),
        ).rejects.toThrow(/Unrecognized key/);
        expect(
          withArchived
            .filter((task) => task.phase === "closed" && task.outcome === "success")
            .map((task) => task.id),
        ).toEqual([done.id]);

        // Archiving the failure folds it in with the rest of the done tasks.
        await db.update(tasks).set({ errorArchivedAt: new Date() }).where(eq(tasks.id, failed.id));
        const afterArchive = await caller.task.list({ projectId: project.id });
        expect(new Set(afterArchive.map((t) => t.id)).has(failed.id)).toBe(false);
        const afterArchiveOptedIn = await caller.task.list({
          projectId: project.id,
          includeArchived: true,
        });
        expect(new Set(afterArchiveOptedIn.map((t) => t.id)).has(failed.id)).toBe(true);
        await db.update(tasks).set({ errorArchivedAt: null }).where(eq(tasks.id, failed.id));

        // A terminal task referenced as another visible task's relatedTaskId is
        // still returned by default, so the sidebar's "→#N" chip survives.
        const child = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "child",
            title: "Child",
            content: "c",
            relatedTaskId: done.id,
          }),
          "child",
        );
        await installLegacyTaskStatusPreset(db, child.id, "planning");
        const withRelated = await caller.task.list({ projectId: project.id });
        const relatedIds = new Set(withRelated.map((t) => t.id));
        expect(relatedIds.has(child.id)).toBe(true);
        // `done` is terminal but referenced by the non-archived `child`.
        expect(relatedIds.has(done.id)).toBe(true);

        const missing = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "missing-state",
            title: "Missing state",
            content: "c",
          }),
          "missing state task",
        );
        await db.delete(taskStates).where(eq(taskStates.taskId, missing.id));

        await expect(caller.task.list({ projectId: project.id })).rejects.toThrow(
          `task ${missing.id} has missing authoritative task state`,
        );
        await expect(caller.task.listDone({ projectId: project.id })).rejects.toThrow(
          `task ${missing.id} has missing authoritative task state`,
        );
        await expect(caller.task.countDone({ projectId: project.id })).rejects.toThrow(
          `task ${missing.id} has missing authoritative task state`,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("task.list-attention", () => {
  /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any */

  async function adminCaller(db: TestDb) {
    const auth = await getAuth();
    const { headers, organizationId } = await signUpAndCreateOrganization({
      auth,
      email: "admin@example.com",
      password: "password12345",
      handle: "admin",
      organizationHandle: "test-org",
    });
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    return { caller: appRouter.createCaller(ctx), organizationId };
  }

  /**
   * task.list returns three attention flags per row that drive the pulsing dot
   * in the left sidebar. The original `hasPendingPlan` flag was broken on main
   * because the EXISTS subquery used Drizzle's `${col}` interpolation, which
   * emits unqualified identifiers — inside the subquery scoped to `plans`, the
   * outer `tasks.id` was resolving to `plans.id` (the ULID PK), so the
   * correlation collapsed to `plans.task_id = plans.id` and never matched. This
   * suite seeds each attention case directly and asserts the flags are correct.
   */
  describe("task.list — attention flags (hasPendingPlan / hasPendingUserQuestion / hasAgentAskingUser)", () => {
    it("returns the right attention flags for every seeded case", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller(db);

        const project = must(
          await caller.projectRemotes.createForAccount({
            accountId: organizationId,
            slug: "p-attn",
          }),
          "project",
        );

        const role = must(
          await caller.role.create({
            projectId: project.id,
            name: "coordinator",
            description: "c",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          }),
          "role",
        );

        const workflow = must(
          await caller.workflow.create({
            projectId: project.id,
            name: "W",
            coordinatorRoleId: role.id,
            roleIds: [],
          }),
          "workflow",
        );

        // ---- Task A: pending plan ------------------------------------------------
        const taskA = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "task-a",
            title: "A",
            content: "c",
            requirePlanApproval: true,
          }),
          "taskA",
        );
        await installLegacyTaskStatusPreset(db, taskA.id, "planning");
        await installExactCurrentPlanSnapshot(db, {
          planId: ulid(),
          taskId: taskA.id,
          content: "draft plan",
        });

        // ---- Task B: open user-target question todo ------------------------------
        const taskB = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "task-b",
            title: "B",
            content: "c",
          }),
          "taskB",
        );
        const questionBId = ulid();
        await db.insert(todos).values({
          id: questionBId,
          taskId: taskB.id,
          seq: 1,
          kind: "question",
          targetType: "user",
          targetUser: "someone",
          targetAgentId: null,
          content: "?",
          completed: false,
          createdAt: new Date(),
        });

        // ---- Task C: agent in working state, latest activity is asking_user ----
        const taskC = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "task-c",
            title: "C",
            content: "c",
          }),
          "taskC",
        );
        const [agentC] = await db
          .insert(agents)
          .values({
            taskId: taskC.id,
            runtimeId: null,
            roleId: role.id,
            state: "working",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "/wc",
            branchName: "bc",
            wireName: "coordinator",
            instanceIndex: 1,
          })
          .returning();
        if (!agentC) throw new Error("agentC");
        const questionCId = ulid();
        await db.insert(todos).values({
          id: questionCId,
          taskId: taskC.id,
          seq: 1,
          kind: "question",
          targetType: "user",
          targetUser: "coordinator",
          targetAgentId: null,
          content: "?",
          completed: false,
          createdAt: new Date(),
        });
        await db.insert(events).values({
          id: ulid(),
          taskId: taskC.id,
          agentId: agentC.id,
          eventType: "AgentStateChanged",
          source: "runtime",
          payload: {
            type: "AgentStateChanged",
            agentId: String(agentC.id),
            newState: "working",
            activityType: "asking_user",
            activityDetail: "[]",
          } as any,
          createdAt: new Date(Date.now() - 1000),
        });

        // ---- Task D: had asking_user, then a newer state with tool_call -------
        const taskD = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "task-d",
            title: "D",
            content: "c",
          }),
          "taskD",
        );
        const [agentD] = await db
          .insert(agents)
          .values({
            taskId: taskD.id,
            runtimeId: null,
            roleId: role.id,
            state: "working",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "/wd",
            branchName: "bd",
            wireName: "coordinator",
            instanceIndex: 1,
          })
          .returning();
        if (!agentD) throw new Error("agentD");
        await db.insert(events).values([
          {
            id: ulid(),
            taskId: taskD.id,
            agentId: agentD.id,
            eventType: "AgentStateChanged",
            source: "runtime",
            payload: {
              type: "AgentStateChanged",
              agentId: String(agentD.id),
              newState: "working",
              activityType: "asking_user",
              activityDetail: "[]",
            } as any,
            createdAt: new Date(Date.now() - 2000),
          },
          {
            id: ulid(),
            taskId: taskD.id,
            agentId: agentD.id,
            eventType: "AgentStateChanged",
            source: "runtime",
            payload: {
              type: "AgentStateChanged",
              agentId: String(agentD.id),
              newState: "working",
              activityType: "tool_call",
              activityDetail: "Read",
            } as any,
            createdAt: new Date(),
          },
        ]);

        // ---- Task E: nothing seeded — all flags false -------------------------
        const taskE = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "task-e",
            title: "E",
            content: "c",
          }),
          "taskE",
        );

        // ---- Task F: pending plan STILL under validation (validator path) ------
        // A `pending` plan with a `running` plan-validation is not the user's cue
        // to act — the dot must read active, not the amber pending ping.
        const taskF = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "task-f",
            title: "F",
            content: "c",
            requirePlanApproval: true,
          }),
          "taskF",
        );
        await installLegacyTaskStatusPreset(db, taskF.id, "planning");
        const planFId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          planId: planFId,
          taskId: taskF.id,
          content: "draft plan",
        });
        const valFId = ulid();
        await db.insert(validations).values({
          id: valFId,
          taskId: taskF.id,
          projectId: sql`(SELECT project_id FROM tasks WHERE id = ${taskF.id})`,
          number: 20001,
          planId: planFId,
          kind: "plan",
          status: "running",
          createdAt: new Date(),
        });
        await db
          .update(taskStates)
          .set({ planGate: "authoring" })
          .where(eq(taskStates.taskId, taskF.id));

        const list = await caller.task.list({ projectId: project.id });
        const byId = new Map(list.map((t) => [t.id, t]));

        const a = must(byId.get(taskA.id), "row A");
        expect(a.planGate).toBe("awaiting_user");
        expect(a.openUserQuestion).toBe(false);

        const b = must(byId.get(taskB.id), "row B");
        expect(b.planGate).not.toBe("awaiting_user");
        expect(b.openUserQuestion).toBe(true);

        const c = must(byId.get(taskC.id), "row C");
        expect(c.planGate).not.toBe("awaiting_user");
        expect(c.openUserQuestion).toBe(true);

        const d = must(byId.get(taskD.id), "row D");
        expect(d.planGate).not.toBe("awaiting_user");
        expect(d.openUserQuestion).toBe(false);
        // Latest AgentStateChanged is tool_call, so asking_user must be false.
        expect(d.openUserQuestion).toBe(false);

        const e = must(byId.get(taskE.id), "row E");
        expect(e.planGate).not.toBe("awaiting_user");
        expect(e.openUserQuestion).toBe(false);

        // The task-link drawer reads task.get rather than task.list. Its detail
        // projection must carry the exact same canonical attention flags.
        await expect(
          caller.task.get({ projectId: project.id, id: taskA.id }),
        ).resolves.toMatchObject({
          state: { attention: [] },
        });
        await expect(
          caller.task.get({ projectId: project.id, id: taskB.id }),
        ).resolves.toMatchObject({
          state: { attention: ["user_question"] },
        });
        await expect(
          caller.task.get({ projectId: project.id, id: taskC.id }),
        ).resolves.toMatchObject({
          state: { attention: ["user_question"] },
        });

        // F: pending plan under a running validation → NOT pending-for-user yet.
        const f = must(byId.get(taskF.id), "row F");
        expect(f.planGate).not.toBe("awaiting_user");

        // Once the plan-validation completes, the same pending plan flips to the
        // amber pending state — now it IS the user's cue to approve.
        await db
          .update(validations)
          .set({ status: "completed", completedAt: new Date() })
          .where(eq(validations.id, valFId));
        await db
          .update(taskStates)
          .set({ planGate: "awaiting_user" })
          .where(eq(taskStates.taskId, taskF.id));
        const list2 = await caller.task.list({ projectId: project.id });
        const f2 = must(
          new Map(list2.map((t) => [t.id, t])).get(taskF.id),
          "row F after validation",
        );
        expect(f2.planGate).toBe("awaiting_user");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  /**
   * task.list also returns `ciRunning` (PR artifact has an in-progress CI signal)
   * and `dreaming` (some agent on the task is mid-dream). These drive the amber
   * and green dot glows in the left sidebar.
   */
  describe("task.list — ciRunning / dreaming flags", () => {
    it("returns the right ciRunning / dreaming flags for every seeded case", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller(db);

        const project = must(
          await caller.projectRemotes.createForAccount({
            accountId: organizationId,
            slug: "p-ci",
          }),
          "project",
        );

        const role = must(
          await caller.role.create({
            projectId: project.id,
            name: "coordinator",
            description: "c",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          }),
          "role",
        );

        const workflow = must(
          await caller.workflow.create({
            projectId: project.id,
            name: "W",
            coordinatorRoleId: role.id,
            roleIds: [],
          }),
          "workflow",
        );

        async function seedAgent(taskId: string, over: Partial<typeof agents.$inferInsert> = {}) {
          const [agent] = await db
            .insert(agents)
            .values({
              taskId,
              runtimeId: null,
              roleId: role.id,
              state: "working",
              agentConfig: { type: "claude", model: "sonnet" },
              worktreePath: "/w",
              branchName: "b",
              wireName: "coordinator",
              instanceIndex: 1,
              ...over,
            })
            .returning();
          if (!agent) throw new Error("agent");
          return agent;
        }

        async function seedPr(taskId: string, agentId: number, refData: Record<string, string>) {
          await db.insert(artifacts).values({
            seq: 2,
            id: ulid(),
            taskId,
            agentId,
            type: "pr",
            title: "PR",
            refData,
            prNumber: 1,
            prUrl: "https://github.com/o/r/pull/1",
            createdAt: new Date(),
          });
        }

        // ---- Task A: PR with a running CI check -> ciRunning true ---------------
        const taskA = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "ci-a",
            title: "A",
            content: "c",
          }),
          "taskA",
        );
        await installLegacyTaskStatusPreset(db, taskA.id, "review");
        const agentA = await seedAgent(taskA.id);
        await seedPr(taskA.id, agentA.id, { ci_tests: "running" });

        // ---- Task B: PR with mergeability checking -> ciRunning true ------------
        const taskB = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "ci-b",
            title: "B",
            content: "c",
          }),
          "taskB",
        );
        await installLegacyTaskStatusPreset(db, taskB.id, "review");
        const agentB = await seedAgent(taskB.id);
        await seedPr(taskB.id, agentB.id, { merge_conflict: "checking" });

        // ---- Task C: PR with all checks settled -> ciRunning false -------------
        const taskC = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "ci-c",
            title: "C",
            content: "c",
          }),
          "taskC",
        );
        await installLegacyTaskStatusPreset(db, taskC.id, "review");
        const agentC = await seedAgent(taskC.id);
        await seedPr(taskC.id, agentC.id, { ci_tests: "success", ci_lint: "failure" });

        // ---- Task D: agent mid-dream -> dreaming true --------------------------
        const taskD = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "ci-d",
            title: "D",
            content: "c",
          }),
          "taskD",
        );
        await installLegacyTaskStatusPreset(db, taskD.id, "review");
        await seedAgent(taskD.id, { state: "dreaming", dreamingRequestedAt: new Date() });

        // ---- Task E: nothing seeded -> both false -----------------------------
        const taskE = must(
          await caller.task.create({
            projectId: project.id,
            workflowId: workflow.id,
            slug: "ci-e",
            title: "E",
            content: "c",
          }),
          "taskE",
        );

        const list = await caller.task.list({ projectId: project.id });
        const byId = new Map(list.map((t) => [t.id, t]));

        const a = must(byId.get(taskA.id), "row A");
        expect(a.ciRunning).toBe(true);
        expect(a.agentDreaming).toBe(false);

        const b = must(byId.get(taskB.id), "row B");
        expect(b.ciRunning).toBe(true);

        const c = must(byId.get(taskC.id), "row C");
        expect(c.ciRunning).toBe(false);

        const d = must(byId.get(taskD.id), "row D");
        expect(d.agentDreaming).toBe(true);
        expect(d.ciRunning).toBe(false);

        const e = must(byId.get(taskE.id), "row E");
        expect(e.ciRunning).toBe(false);
        expect(e.agentDreaming).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("task.list-since", () => {
  /**
   * Tests for the durable `task.listCardChanges` reconnect journal. The old
   * timestamp-based `task.list({ since })` path is intentionally gone. Card
   * cursor pagination is bounded, durable, and independent of `updatedAt`.
   */

  describe("task.listCardChanges", () => {
    it("rejects the removed timestamp cursor on the strict task.list input", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running" });
        const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
        const legacyInput = { projectId: s.projectId, since: new Date(0) };
        await expect(caller.list(legacyInput)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("paginates at the hard cap and holds one through cursor across concurrent changes", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
        const rows = Array.from({ length: 259 }, (_, index) => ({
          id: crypto.randomUUID(),
          projectId: s.projectId,
          number: index + 2,
          workflowId: s.workflowId,
          slug: `cursor-${String(index + 2)}`,
          title: `cursor ${String(index + 2)}`,
          content: "c",
          status: "running" as const,
          requirePlanApproval: false,
          createdBy: s.userId,
          cardChangeSeq: index + 2,
        }));
        await db.update(tasks).set({ cardChangeSeq: 1 }).where(eq(tasks.id, s.taskId));
        await db.insert(tasks).values(rows.map((row) => withTaskExecutionPolicy(row)));
        await seedTaskOwners(db);
        const baselines = rows.map((row) => ({ row, eventId: ulid() }));
        await db.insert(events).values(
          baselines.map(({ row, eventId }) => ({
            id: eventId,
            taskId: row.id,
            eventType: "TaskCreated" as const,
            source: "system" as const,
            payload: { type: "TaskCreated" as const, cycle: 1 },
            dedupeKey: `cursor-fixture:${row.id}`,
            lifecycleSubjectKind: "task" as const,
            lifecycleTaskId: row.id,
          })),
        );
        await db
          .insert(taskStates)
          .values(
            baselines.map(({ row, eventId }) =>
              taskStateToRow(row.id, baseState({ transitionId: eventId })),
            ),
          );
        await db.execute(sql`INSERT INTO project_task_card_counters (project_id, seq)
        VALUES (${s.projectId}, 260)
        ON CONFLICT (project_id) DO UPDATE SET seq = 260`);

        const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
        const first = await caller.listCardChanges({ projectId: s.projectId, afterCursor: 0 });
        expect(first.items).toHaveLength(128);
        expect(first.items.map((item) => item.version)).toEqual(
          Array.from({ length: 128 }, (_, index) => index + 1),
        );
        expect(first).toMatchObject({ nextCursor: 128, throughCursor: 260, hasMore: true });

        // This mutation lands after the first page captured 260. It must not move
        // the end of the in-progress scan.
        await db.update(tasks).set({ cardChangeSeq: 261 }).where(eq(tasks.id, s.taskId));
        await db.execute(
          sql`UPDATE project_task_card_counters SET seq = 261 WHERE project_id = ${s.projectId}`,
        );

        const second = await caller.listCardChanges({
          projectId: s.projectId,
          afterCursor: first.nextCursor,
          throughCursor: first.throughCursor,
        });
        const third = await caller.listCardChanges({
          projectId: s.projectId,
          afterCursor: second.nextCursor,
          throughCursor: first.throughCursor,
        });
        expect(second.items).toHaveLength(128);
        expect(second.nextCursor).toBe(256);
        expect(third.items.map((item) => item.version)).toEqual([257, 258, 259, 260]);
        expect(third).toMatchObject({ nextCursor: 260, throughCursor: 260, hasMore: false });

        const nextPass = await caller.listCardChanges({ projectId: s.projectId, afterCursor: 260 });
        expect(nextPass.items.map((item) => item.version)).toEqual([261]);
        expect(nextPass).toMatchObject({ nextCursor: 261, throughCursor: 261, hasMore: false });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("advances an empty page to the captured high-water", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running" });
        await db.execute(sql`INSERT INTO project_task_card_counters (project_id, seq)
        VALUES (${s.projectId}, 99)
        ON CONFLICT (project_id) DO UPDATE SET seq = 99`);
        const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
        const page = await caller.listCardChanges({ projectId: s.projectId, afterCursor: 40 });
        expect(page).toEqual({
          items: [],
          deletedItems: [],
          nextCursor: 99,
          throughCursor: 99,
          hasMore: false,
          resync: false,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("signals resync below the journal floor and refuses callers that cannot resync", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running" });
        await db.execute(sql`INSERT INTO project_task_card_counters (project_id, seq, journal_floor_seq)
        VALUES (${s.projectId}, 99, 50)
        ON CONFLICT (project_id) DO UPDATE SET seq = 99, journal_floor_seq = 50`);
        const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));

        await expect(
          caller.listCardChanges({ projectId: s.projectId, afterCursor: 49, resyncCapable: true }),
        ).resolves.toMatchObject({ resync: true, nextCursor: 99, hasMore: false });
        await expect(
          caller.listCardChanges({ projectId: s.projectId, afterCursor: 49 }),
        ).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: "card cursor below journal floor",
        });
        await expect(
          caller.listCardChanges({ projectId: s.projectId, afterCursor: 50 }),
        ).resolves.toMatchObject({ resync: false, nextCursor: 99 });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([false, true])("hard deletion recovery, private=%s", async (privateDelete) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "completed" });
        const [before] = await db
          .select({ seq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, s.taskId))
          .limit(1);
        await db.transaction(async (tx) => {
          await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, s.taskId)).for("update");
          registerTaskCardDelete(tx, { projectId: s.projectId, taskId: s.taskId, privateDelete });
          await tx.delete(tasks).where(eq(tasks.id, s.taskId));
        });

        const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
        const page = await caller.listCardChanges({
          projectId: s.projectId,
          afterCursor: before?.seq ?? 0,
          resyncCapable: true,
        });
        expect(page.items).toEqual([]);
        expect(page.deletedItems).toEqual(
          privateDelete ? [] : [{ taskId: s.taskId, cardChangeSeq: page.throughCursor }],
        );
        expect(page.resync).toBe(privateDelete);
        expect(page).toMatchObject({ nextCursor: page.throughCursor, hasMore: false });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
