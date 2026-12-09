import { childTransitionCompanion } from "@/server/engine/child-transition";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  taskChildAdmissions,
  taskEffects,
  events,
  pendingAgentInputs,
  userNotifications,
} from "@/server/db/schema";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { archiveFailedTaskClosure } from "@/server/engine/archive-failure";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { resolveTaskState } from "@/server/task-state/resolve";
import { flushBackgroundWork } from "@/server/engine/background";
import { formatChildClosedNotice } from "@/server/engine/messages";
import { subjectHolds } from "@/server/notifications/notifications";
import { childFailedSubjectRef } from "@/lib/notifications";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { formatTaskRef } from "@/lib/unc-ref";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import { projectHandoffEvents } from "@/server/engine/handoff-authority";
import { readUiCatchUpEvents } from "@/server/ui/catch-up";
import { taskRouter } from "@/server/trpc/routers/task";
import { readFileSync } from "node:fs";
import { and, sql } from "drizzle-orm";
import { isGoalOwnedDescendant } from "@/server/engine/goal-ownership";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import { loadParentContext } from "@/server/engine/task-parent";
import { resolveChildRouting } from "@/server/engine/child-routing";
import { armChildStatusNotice } from "@/server/engine/child-status-notice";
import { childStatusEffects, seedTaskOwners } from "../helpers/fixtures";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { type WebSocket } from "ws";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  tasks,
  taskParticipants,
  agents,
  projects,
  workflows,
  type AgentState,
} from "@/server/db/schema";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { must } from "../helpers/assert";
import { observeCreation } from "../helpers/creation-publication";
import { scaffoldCollabChildAdmission } from "../helpers/fixtures";
import type { UserSignal } from "@/lib/user-event-wire";
import type { TRPCContext } from "@/server/trpc/init";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";
import {
  resolveGoalChildren,
  resolveTaskChildren,
  resolveGoalChildExecution,
  resolveTaskCard,
  resolveTaskSnapshot,
  resolveAllWorkflows,
} from "@/server/engine/task-views";

describe("goal-children-push", () => {
  /**
   * A child membership mutation versions both the child and its owning goal.
   * The parent frame invalidates its action envelope without shipping a full
   * task snapshot.
   */

  class MockWebSocket {
    readyState = 1;
    sentMessages: string[] = [];
    send(data: string): void {
      this.sentMessages.push(data);
    }
  }
  function asWs(m: MockWebSocket): WebSocket {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
    return m as unknown as WebSocket;
  }

  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  function taskEntityFrames(ws: MockWebSocket): { taskId: string; actions: string[] }[] {
    return ws.sentMessages
      .map((m) => JSON.parse(m) as { type?: string; taskId?: string; actions?: string[] })
      .filter((m) => m.type === "TaskEntityChanged")
      .map((m) => ({
        taskId: String(m.taskId),
        actions: m.actions ?? [],
      }));
  }

  /** A goal task + one child task pointing at it via `tasks.goalTaskId`. */
  async function seedGoalWithChild(db: TestDb): Promise<{
    projectId: string;
    accountId: string;
    userId: string;
    membershipId: string;
    goalId: string;
    childId: string;
  }> {
    const s = await scaffoldTask(db);
    const goalId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: s.projectId,
        number: 100,
        kind: "goal",
        slug: "goal-1",
        title: "Goal",
        content: "",
        brief: "grow",
        requirePlanApproval: false,
        createdBy: s.userId,

        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `test:goal-children-push:${goalId}`,
      ingress: "browser",

      receipt: { scope: "project", scopeId: s.projectId },
    });
    const childId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: childId,
        projectId: s.projectId,
        number: 101,
        kind: "regular",
        goalTaskId: goalId,
        parentTaskId: goalId,
        slug: "child-1",
        title: "Child",
        content: "",
        brief: "",
        requirePlanApproval: false,
        createdBy: s.userId,

        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `test:goal-children-push:${childId}`,
      ingress: "browser",

      receipt: { scope: "project", scopeId: s.projectId },
    });
    return {
      projectId: s.projectId,
      accountId: s.accountId,
      userId: s.userId,
      membershipId: s.membershipId,
      goalId,
      childId,
    };
  }

  it("backfills orchestration parents without changing goal identity or management", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { childId, goalId } = await seedGoalWithChild(db);
      await db.update(tasks).set({ parentTaskId: null }).where(eq(tasks.id, childId));
      const migration = readFileSync(
        new URL(
          "../../drizzle/migrations/20261118050831_backfill_child_parents/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await db.execute(sql.raw(migration));
      const [child] = await db.select().from(tasks).where(eq(tasks.id, childId));
      expect(child).toMatchObject({ parentTaskId: goalId, goalTaskId: goalId, userManaged: false });
      await db.delete(tasks).where(eq(tasks.id, goalId));
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, childId)))[0]?.parentTaskId,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses orchestration parents and stops ownership at nested goals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { childId, goalId } = await seedGoalWithChild(db);
      const [child] = await db.select().from(tasks).where(eq(tasks.id, childId));
      if (!child) throw new Error("child missing");
      const nestedId = ulid();
      const grandchildId = ulid();
      const residueId = ulid();
      const foreignParentId = ulid();
      for (const [id, number, kind, parentTaskId, relatedTaskId] of [
        [nestedId, 102, "goal", goalId, null],
        [grandchildId, 103, "regular", nestedId, null],
        [residueId, 104, "regular", null, childId],
        [foreignParentId, 105, "regular", nestedId, childId],
      ] as const) {
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id,
            projectId: child.projectId,
            number,
            kind,
            parentTaskId,
            relatedTaskId,
            slug: `owned-${number}`,
            title: `Owned ${number}`,
            content: "",
            brief: "",
            createdBy: child.createdBy,
            requirePlanApproval: false,
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:nested-ownership:${id}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: child.projectId },
        });
      }
      expect(await isGoalOwnedDescendant(db, child.projectId, goalId, nestedId)).toBe(true);
      expect(await isGoalOwnedDescendant(db, child.projectId, goalId, grandchildId)).toBe(false);
      expect(await isGoalOwnedDescendant(db, child.projectId, nestedId, grandchildId)).toBe(true);
      expect(await isGoalOwnedDescendant(db, child.projectId, goalId, residueId)).toBe(true);
      expect(await isGoalOwnedDescendant(db, child.projectId, goalId, foreignParentId)).toBe(false);
      expect(await loadGoalCompletionBlockers(db, child.projectId, goalId)).toEqual([
        expect.objectContaining({ id: childId, isChild: true }),
        expect.objectContaining({ id: nestedId, isChild: true }),
        expect.objectContaining({ id: residueId, isChild: false }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("routes member-managed children separately and arms one durable status marker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { childId, goalId } = await seedGoalWithChild(db);
      const [child] = await db.select().from(tasks).where(eq(tasks.id, childId));
      if (!child) throw new Error("child missing");
      const parent = await loadParentContext(db, child);
      expect(parent).toMatchObject({
        parentTaskId: goalId,
        parentKind: "goal",
        userManaged: false,
      });
      expect(resolveChildRouting(parent)).toEqual({
        contentRecipient: "parent",
        planApprovalOwner: "parent",
        parentStatusNotices: false,
        approvalRequiredBeforeParentAccept: false,
      });
      await db.transaction(async (tx) => {
        expect(
          await armChildStatusNotice(tx, {
            childId,
            status: "member_approved",
            discriminator: "attempt-1",
          }),
        ).toBe(false);
      });
      await db.update(tasks).set({ userManaged: true }).where(eq(tasks.id, childId));
      const memberContext = await loadParentContext(db, { ...child, userManaged: true });
      expect(resolveChildRouting(memberContext)).toEqual({
        contentRecipient: "members",
        planApprovalOwner: "user",
        parentStatusNotices: true,
        approvalRequiredBeforeParentAccept: true,
      });
      expect(
        resolveChildRouting(memberContext && { ...memberContext, requirePlanApproval: false })
          .planApprovalOwner,
      ).toBe("automatic");
      expect(resolveChildRouting(null).contentRecipient).toBe("members");
      await db.transaction(async (tx) => {
        expect(
          await armChildStatusNotice(tx, {
            childId,
            status: "member_approved",
            discriminator: "attempt-1",
          }),
        ).toBe(true);
        expect(
          await armChildStatusNotice(tx, {
            childId,
            status: "member_approved",
            discriminator: "attempt-1",
          }),
        ).toBe(false);
      });
      expect(await childStatusEffects(db, childId)).toEqual([
        expect.objectContaining({
          status: "member_approved",
          discriminator: "attempt-1",
          parentTaskId: goalId,
        }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("publishCommittedTaskMutationWithoutPreImage — parent-goal children push", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      resetUiHubForTests();
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      resetUiHubForTests();
      await destroyTestDatabase(pglite);
    });

    it("versions the owning goal when a child's task membership can change", async () => {
      const { goalId, childId, projectId, accountId, userId, membershipId } =
        await seedGoalWithChild(db);

      for (const taskId of [goalId, childId]) {
        expect(
          await db
            .select({ userId: taskParticipants.userId, role: taskParticipants.role })
            .from(taskParticipants)
            .where(eq(taskParticipants.taskId, taskId)),
        ).toEqual([{ userId, role: "owner" }]);
      }

      // The goal page has a viewer; nobody is viewing the child.
      const goalWs = new MockWebSocket();
      registerUiTaskSubscriber(goalId, asWs(goalWs), "verbose", {
        membershipId,
        accountId,
        userId,
        projectId,
      });

      // Postcommit publication consumes cursors committed by the owner transaction.
      await db.transaction(async (tx) => {
        for (const taskId of [goalId, childId].sort()) {
          const target = await lockTaskCardMutation(tx, { projectId, taskId, writerKind: "task" });
          await recordTaskCardUpsert(tx, target);
        }
      });
      // A child `taskChanged` → slice "task" → parent-goal fan-out.
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: childId,
        signals: [{ tag: "taskChanged" }],
      });

      await wait(300);

      const frames = taskEntityFrames(goalWs);
      const goalFrame = frames.find((f) => f.taskId === goalId);
      expect(goalFrame).toBeDefined();
      expect(goalFrame?.actions).toEqual(["task.actions"]);
    });

    it("does NOT push to the parent goal for a slice that can't affect the child list (e.g. todos)", async () => {
      const { goalId, childId, projectId, accountId, userId, membershipId } =
        await seedGoalWithChild(db);

      const goalWs = new MockWebSocket();
      registerUiTaskSubscriber(goalId, asWs(goalWs), "verbose", {
        membershipId,
        accountId,
        userId,
        projectId,
      });

      // todoChanged → slice "todos" only; not task/agents/artifacts → no goal push.
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: childId,
        signals: [{ tag: "todoChanged" }],
      });

      await wait(300);
      expect(taskEntityFrames(goalWs)).toHaveLength(0);
    });

    it("does not publish a foreign legacy child into the goal project's live patch", async () => {
      const { goalId, projectId, accountId, userId, membershipId } = await seedGoalWithChild(db);
      const foreign = await scaffoldTask(db, { taskNumber: 901 });
      await updateTaskPolicy(db, foreign.taskId, { goalTaskId: goalId });
      const goalWs = new MockWebSocket();
      registerUiTaskSubscriber(goalId, asWs(goalWs), "verbose", {
        membershipId,
        accountId,
        userId,
        projectId,
      });

      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: foreign.taskId,
        signals: [{ tag: "taskChanged" }],
      });
      await wait(300);

      expect(taskEntityFrames(goalWs)).toHaveLength(0);
    });

    it("does not push a parent frame for a regular (non-child) task change", async () => {
      const s = await scaffoldTask(db);
      // Register a viewer on some unrelated goal-less task to keep the hub non-empty.
      const goalId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: goalId,
          projectId: s.projectId,
          number: 100,
          kind: "goal",
          slug: "goal-x",
          title: "Goal",
          content: "",
          brief: "",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      const goalWs = new MockWebSocket();
      registerUiTaskSubscriber(goalId, asWs(goalWs), "verbose", {
        membershipId: s.membershipId,
        accountId: s.accountId,
        userId: s.userId,
        projectId: s.projectId,
      });

      // scaffold's plain task has goalTaskId=null → no parent to push to.
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: s.taskId,
        signals: [{ tag: "taskChanged" }],
      });

      await wait(300);
      // The goal viewer must not receive a frame from an unrelated task's change.
      expect(taskEntityFrames(goalWs).find((f) => f.taskId === goalId)).toBeUndefined();
    });
  });
});

describe("goal-children-views", () => {
  /**
   * Goals B5 (Step S read-side) — view resolvers that back the goal right-panel
   * and the goal-aware left-nav card:
   *  - `resolveGoalChildren` returns the `taskCardSelect` rows whose
   *    `tasks.goalTaskId` points at the goal, ordered by number, and is empty for
   *    a task that owns no children.
   *  - membership lives in `task.childrenSlice` alone. `task.snapshot` carries
   *    no child list: a frame can refetch a query, and that is the query the
   *    client renders the list from.
   *  - `resolveGoalChildExecution` folds the running time of every CHILD task's
   *    agents into one row — the goal's own agents excluded (the Agents list
   *    already sums those), open `working` intervals kept separate so the client
   *    keeps ticking them.
   *  - `taskCardSelect` carries `kind` + `goalTaskId` — `goalTaskId` is populated
   *    for a goal-owned child through its task relation and null
   *    otherwise.
   *  - `resolveAllWorkflows` returns BOTH kinds each with `isGoalWorkflow` +
   *    `description` (feeds the setup snapshot's `workflowList`).
   */

  /** Insert a bare task row under an existing project. */
  async function insertTask(
    db: TestDb,
    opts: {
      projectId: string;
      userId: string;
      number: number;
      kind?: "regular" | "goal";
      goalTaskId?: string | null;
      parentTaskId?: string | null;

      workflowId?: string | null;
      status?: string;
      slug?: string;
    },
  ): Promise<string> {
    const id = ulid();
    const task = withTaskExecutionPolicy({
      id,
      projectId: opts.projectId,
      number: opts.number,
      kind: opts.kind ?? "regular",
      goalTaskId: opts.goalTaskId ?? null,
      parentTaskId: opts.parentTaskId ?? opts.goalTaskId ?? null,

      workflowId: opts.workflowId ?? null,
      slug: opts.slug ?? `t-${String(opts.number)}`,
      title: `T${String(opts.number)}`,
      content: "",
      brief: "",
      requirePlanApproval: false,
      createdBy: opts.userId,
      deliveryCode: "required",
      resultRequirement: "required",
    }) satisfies typeof tasks.$inferInsert;
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy(task),
      commandId: `test:goal-children-view:${id}`,
      ingress: "browser",

      receipt: { scope: "project", scopeId: task.projectId },
    });
    return id;
  }

  /** Insert a bare agent row on a task, with an explicit running-time accumulator. */
  async function insertAgent(
    db: TestDb,
    opts: {
      taskId: string;
      roleId: string;
      state?: AgentState;
      runningMs?: number;
      runningSince?: Date | null;
    },
  ): Promise<void> {
    await db.insert(agents).values({
      taskId: opts.taskId,
      roleId: opts.roleId,
      state: opts.state ?? "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: "",
      wireName: `a-${ulid()}`,
      instanceIndex: 1,
      runningMs: opts.runningMs ?? 0,
      runningSince: opts.runningSince ?? null,
    });
  }

  describe("resolveGoalChildren / goalChildren snapshot slice", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    it("returns children by goalTaskId ordered by number, empty when none", async () => {
      // scaffoldTask seeds project + a regular task (number 1).
      const s = await scaffoldTask(db);

      const goalId = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 10,
        kind: "goal",
      });
      // Children created out of number order — resolver must sort ascending.
      const childB = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 12,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });
      const childA = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 11,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });

      const children = await resolveGoalChildren(db, goalId);
      expect(children.map((c) => c.id)).toEqual([childA, childB]);
      // Card shape carries the new fields.
      expect(children[0]).toHaveProperty("kind", "regular");
      expect(children[0]).toHaveProperty("goalTaskId");

      // A goal with no children → empty. Also a regular task owns no children.
      const lonelyGoal = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 20,
        kind: "goal",
      });
      expect(await resolveGoalChildren(db, lonelyGoal)).toEqual([]);
      expect(await resolveGoalChildren(db, s.taskId)).toEqual([]);
    });

    it("keeps a same-id child from another project out of the list", async () => {
      const s = await scaffoldTask(db);

      const goalId = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 10,
        kind: "goal",
        workflowId: s.workflowId,
      });
      const childA = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 11,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });
      const childB = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 12,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });
      // A task in a different project pointed at this goal: the resolver scopes
      // children to the goal's own project, so it never appears.
      const foreign = await scaffoldTask(db, { taskNumber: 90 });
      await updateTaskPolicy(db, foreign.taskId, { goalTaskId: goalId });

      const children = await resolveGoalChildren(db, goalId);
      expect(children.map((child) => child.id)).toEqual([childA, childB]);
    });

    it("sums child-task agent running time, keeping open intervals separate", async () => {
      const s = await scaffoldTask(db);
      const project = must(
        (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0],
        "project",
      );

      const goalId = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 10,
        kind: "goal",
        workflowId: s.workflowId,
      });
      const childA = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 11,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });
      const childB = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 12,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });

      const since = new Date(Date.now() - 60_000);
      // Two settled child agents plus one still `working` — and one agent on the
      // GOAL itself, which the roll-up must NOT count (the Agents list already
      // sums those, so counting them here would double them).
      await insertAgent(db, { taskId: childA, roleId: s.workerRoleId, runningMs: 1_000 });
      await insertAgent(db, { taskId: childB, roleId: s.workerRoleId, runningMs: 2_000 });
      await insertAgent(db, {
        taskId: childB,
        roleId: s.workerRoleId,
        state: "working",
        runningMs: 500,
        runningSince: since,
      });
      await insertAgent(db, { taskId: goalId, roleId: s.coordinatorRoleId, runningMs: 9_999 });

      const exec = await resolveGoalChildExecution(db, goalId);
      expect(exec.runningMs).toBe(3_500);
      expect(exec.openSince.map((d) => d.getTime())).toEqual([since.getTime()]);

      // A goal with no children, and a regular task, both fold to nothing.
      const lonelyGoal = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 20,
        kind: "goal",
      });
      expect(await resolveGoalChildExecution(db, lonelyGoal)).toEqual({
        runningMs: 0,
        openSince: [],
      });
      expect(await resolveGoalChildExecution(db, s.taskId)).toEqual({
        runningMs: 0,
        openSince: [],
      });

      // The static snapshot leaves goal execution to the agent slice.
      const goalRow = must(
        (await db.select().from(tasks).where(eq(tasks.id, goalId)))[0],
        "goal row",
      );
      const goalSnap = await resolveTaskSnapshot(db, project, goalRow, s.userId);
      expect(goalSnap).not.toHaveProperty("goalChildExecution");

      const regRow = must(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0],
        "reg row",
      );
      const regSnap = await resolveTaskSnapshot(db, project, regRow, s.userId);
      expect(regSnap).not.toHaveProperty("goalChildExecution");
    });
  });

  describe("taskCardSelect — kind + goalTaskId", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    it("populates goalTaskId for an owned child, null otherwise; kind is carried", async () => {
      const s = await scaffoldTask(db);

      const goalId = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 10,
        kind: "goal",
      });
      // A child owned by the goal.
      const childId = await insertTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        number: 11,
        goalTaskId: goalId,
        parentTaskId: goalId,
      });

      const childCard = await resolveTaskCard(db, childId);
      expect(childCard?.kind).toBe("regular");
      expect(childCard?.goalTaskId).toBe(goalId);

      // A top-level goal has no parent goal, so its card's goalTaskId is null.
      const goalCard = await resolveTaskCard(db, goalId);
      expect(goalCard?.kind).toBe("goal");
      expect(goalCard?.goalTaskId).toBeNull();

      // The scaffold's plain task has no goal owner.
      const regCard = await resolveTaskCard(db, s.taskId);
      expect(regCard?.goalTaskId).toBeNull();

      // A preexisting cross-project queue id is not a visible membership.
      await scaffoldTask(db);

      const isolated = await resolveTaskCard(db, s.taskId);
      expect(isolated).not.toHaveProperty("queueId");
      expect(isolated).not.toHaveProperty("queueName");
      expect(isolated?.goalTaskId).toBeNull();
    });
  });

  describe("resolveAllWorkflows", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    it("returns BOTH kinds with isGoalWorkflow + description", async () => {
      // scaffoldTask seeds one regular workflow "W".
      const s = await scaffoldTask(db);
      const goalWorkflowId = ulid();
      await db.insert(workflows).values({
        id: goalWorkflowId,
        projectId: s.projectId,
        name: "Goal",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: true,
        description: "Goalie workflow",
      });

      const all = await resolveAllWorkflows(db, s.projectId);
      const byId = new Map(all.map((w) => [w.id, w]));
      expect(byId.get(s.workflowId)).toMatchObject({ name: "W", isGoalWorkflow: false });
      expect(byId.get(goalWorkflowId)).toMatchObject({
        name: "Goal",
        isGoalWorkflow: true,
        description: "Goalie workflow",
      });
      // Contrast with the kind-filtered resolveWorkflowList: resolveAllWorkflows
      // never filters by kind.
      expect(all).toHaveLength(2);
    });

    it("excludes soft-deleted workflows", async () => {
      const s = await scaffoldTask(db);
      const deletedId = ulid();
      await db.insert(workflows).values({
        id: deletedId,
        projectId: s.projectId,
        name: "Gone",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: true,
        deletedAt: new Date(),
      });
      const all = await resolveAllWorkflows(db, s.projectId);
      expect(all.some((w) => w.id === deletedId)).toBe(false);
    });
  });
});

describe("collab children", () => {
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let db: TestDb;

  beforeEach(async () => {
    resetUiHubForTests();
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    resetUiHubForTests();
    await destroyTestDatabase(pglite);
  });

  function browserContext(userId: string): TRPCContext {
    const now = new Date();
    return {
      db,
      session: {
        session: {
          id: `children-${userId}`,
          userId,
          expiresAt: new Date(now.getTime() + 60_000),
          token: "children-test",
          createdAt: now,
          updatedAt: now,
        },
        user: {
          id: userId,
          name: "Reader",
          email: `${userId}@example.test`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    };
  }

  /** A collab parent with a same-project child and a user-managed linked child. */
  async function collabWithChildren() {
    const f = await scaffoldCollabChildAdmission(db, true);
    await db
      .update(tasks)
      .set({ title: "Linked secret title" })
      .where(eq(tasks.id, f.child.taskId));
    const localChildId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: localChildId,
        projectId: f.parent.projectId,
        number: 50,
        kind: "regular",
        parentTaskId: f.parent.taskId,
        slug: "local-child",
        title: "Local child",
        content: "",
        brief: "",
        requirePlanApproval: false,
        createdBy: f.parent.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `test:collab-children:${localChildId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: f.parent.projectId },
    });
    const parent = { id: f.parent.taskId, projectId: f.parent.projectId, kind: "collab" as const };
    return { ...f, localChildId, parentRef: parent };
  }

  function childrenFrame(signals: readonly UserSignal[], parentId: string) {
    return signals.find(
      (signal) =>
        signal.type === "TaskEntityChanged" &&
        signal.taskId === parentId &&
        signal.lazySlices.includes("children"),
    );
  }

  it("publishes a linked child's closed notice row once and redacts it after tombstoning", async () => {
    const f = await collabWithChildren();
    const socket = {
      readyState: 1,
      messages: [] as string[],
      send(data: string) {
        this.messages.push(data);
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
    registerUiTaskSubscriber(f.parent.taskId, socket as unknown as WebSocket, "concise", {
      accountId: f.parent.accountId,
      membershipId: f.parent.membershipId,
      projectId: f.parent.projectId,
      userId: f.parent.userId,
    });
    await claimTaskCloseTransition(db, f.child.taskId, {
      status: "failed",
      cause: "agent_exit",
      commandId: `test:linked-failure:${f.child.taskId}`,
      ingress: "scheduler",
    });
    const [effect] = await childStatusEffects(db, f.child.taskId);
    expect(effect).toMatchObject({ status: "closed", parentTaskId: f.parent.taskId });
    await runSocketFreeEffects(db, { limit: 20 });
    await runSocketFreeEffects(db, { limit: 20 });
    const history = (
      await db.select().from(events).where(eq(events.taskId, f.parent.taskId))
    ).filter((row) => row.eventType === "ChildTaskTransition");
    expect(history).toHaveLength(1);
    expect(
      socket.messages.filter(
        (data) => data.includes('"transition":"failed"') && data.includes(f.child.taskId),
      ),
    ).toHaveLength(1);
    expect(history[0]?.dedupeKey).toMatch(/^child-admission:/);
    expect((await projectHandoffEvents(db, history, "outside-viewer"))[0]?.payload).toEqual({
      type: "ChildTaskTransition",
      childTaskId: null,
      transition: "failed",
    });

    expect((await projectHandoffEvents(db, history, f.parent.userId))[0]?.payload).toEqual({
      type: "ChildTaskTransition",
      childTaskId: f.child.taskId,
      transition: "failed",
    });
    await db
      .update(taskChildAdmissions)
      .set({ childTaskId: null })
      .where(eq(taskChildAdmissions.childTaskIdentity, f.child.taskId));
    const redacted = {
      type: "ChildTaskTransition",
      childTaskId: null,
      transition: "failed",
    };
    expect((await projectHandoffEvents(db, history, f.parent.userId))[0]?.payload).toEqual(
      redacted,
    );
    const catchUp = await readUiCatchUpEvents(db, {
      taskId: f.parent.taskId,
      after: null,
      verbosity: "concise",
      viewerUserId: f.parent.userId,
    });
    expect(catchUp.rows.find((row) => row.id === history[0]?.id)?.payload).toEqual(redacted);
    const previous = await taskRouter
      .createCaller(browserContext(f.parent.userId))
      .loadPreviousSession({
        projectId: f.parent.projectId,
        taskId: f.parent.taskId,
        beforeEventId: ulid(Date.now() + 1000),
        verbose: false,
      });
    expect(previous.find((row) => row.id === history[0]?.id)?.payload).toEqual(redacted);
  });

  it("publishes a companion only when a pending input is newly admitted", async () => {
    const f = await collabWithChildren();
    const socket = {
      readyState: 1,
      messages: [] as string[],
      send(data: string) {
        this.messages.push(data);
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
    registerUiTaskSubscriber(f.parent.taskId, socket as unknown as WebSocket, "concise", {
      accountId: f.parent.accountId,
      membershipId: f.parent.membershipId,
      projectId: f.parent.projectId,
      userId: f.parent.userId,
    });
    const [coordinator] = await db.select().from(agents).where(eq(agents.taskId, f.parent.taskId));
    const opts = {
      taskId: f.parent.taskId,
      targetAgentId: must(coordinator, "collab coordinator").id,
      kind: "goal_relation_notice" as const,
      payload: "New backlog task",
      forceQueue: true,
      interruptAfterInput: false,
      notificationId: "test:pending-companion",
      companionTranscriptEvent: childTransitionCompanion(f.localChildId, "test:pending-companion", {
        transition: "backlog_added",
      }),
    };
    await deliverOrQueueToAgent(db, {
      ...opts,
      notificationId: "test:refused-companion",
      companionTranscriptEvent: childTransitionCompanion(f.localChildId, "test:refused-companion", {
        transition: "asked_question",
      }),
      reservePendingInputProduction: () => Promise.resolve(false),
    });
    await deliverOrQueueToAgent(db, opts);
    await deliverOrQueueToAgent(db, opts);
    const history = (
      await db.select().from(events).where(eq(events.taskId, f.parent.taskId))
    ).filter((row) => row.eventType === "ChildTaskTransition");
    expect(history.map((row) => row.payload)).toEqual([
      { type: "ChildTaskTransition", childTaskId: f.localChildId, transition: "backlog_added" },
    ]);
    expect(
      socket.messages.filter((data) => data.includes('"eventType":"ChildTaskTransition"')),
    ).toHaveLength(1);
    expect(socket.messages.some((data) => data.includes('"kind":"goal_relation_notice"'))).toBe(
      false,
    );
  });

  it("writes rows only for admitted closed notices, never after reparenting, tombstoning, or a reopen", async () => {
    const f = await collabWithChildren();
    const removedChildId = f.localChildId;
    const other = await collabWithChildren();
    for (const childId of [removedChildId, other.localChildId])
      await installLegacyTaskStatusPreset(db, childId, "running");
    for (const childId of [removedChildId, f.child.taskId, other.localChildId])
      await claimTaskCloseTransition(db, childId, {
        status: "failed",
        cause: "agent_exit",
        commandId: `test:failure:${childId}`,
        ingress: "scheduler",
      });
    await db.update(tasks).set({ parentTaskId: null }).where(eq(tasks.id, removedChildId));
    await db
      .update(taskChildAdmissions)
      .set({ childTaskId: null })
      .where(eq(taskChildAdmissions.childTaskIdentity, f.child.taskId));
    await runSocketFreeEffects(db, { limit: 20 });
    const transitionRows = async () =>
      (await db.select().from(events).where(eq(events.eventType, "ChildTaskTransition"))).map(
        ({ taskId, payload }) => ({ taskId, payload }),
      );
    const delivered = [
      {
        taskId: other.parent.taskId,
        payload: {
          type: "ChildTaskTransition",
          childTaskId: other.localChildId,
          transition: "failed",
        },
      },
    ];
    expect(await transitionRows()).toEqual(delivered);
    expect(
      (
        await db
          .select({ taskId: pendingAgentInputs.taskId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "child_status_notice"))
      ).map(({ taskId }) => taskId),
    ).toEqual([other.parent.taskId]);

    // The reopen is a lifecycle transition only: it admits no input and writes no row.
    const closed = must(await resolveTaskState(db, other.localChildId), "closed child");
    await runGuardedReopenCommand(db, {
      taskId: other.localChildId,
      terminalEventId: must(closed.transitionId, "terminal event"),
      commandId: `test:reopen:${other.localChildId}`,
      expectedRevision: closed.revision,
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: { type: "retry_error", toPhase: "execute" },
    });
    await runSocketFreeEffects(db, { limit: 20 });
    expect(await transitionRows()).toEqual(delivered);
  });

  it("lists same-project and admitted linked children with the linked projects", async () => {
    const f = await collabWithChildren();
    // A task naming the parent from a project the parent was never admitted into.
    const stray = await scaffoldTask(db, {
      accountId: f.parent.accountId,
      userId: f.parent.userId,
      withWorker: false,
    });
    await db.update(tasks).set({ parentTaskId: f.parent.taskId }).where(eq(tasks.id, stray.taskId));

    const children = await resolveTaskChildren(db, f.parentRef, f.parent.userId);
    expect(children.taskEntities.map((child) => child.id).sort()).toEqual(
      [f.localChildId, f.child.taskId].sort(),
    );
    expect(
      children.taskEntities.map((child) => [child.id, child.userManaged, child.projectId]),
    ).toEqual(
      expect.arrayContaining([
        [f.child.taskId, true, f.child.projectId],
        [f.localChildId, false, f.parent.projectId],
      ]),
    );
    expect(children.childProjects).toEqual([{ id: f.child.projectId, slug: f.child.projectSlug }]);

    const slice = await taskHeavySlicesRouter
      .createCaller(browserContext(f.parent.userId))
      .childrenSlice({ projectId: f.parent.projectId, taskId: f.parent.taskId });
    expect(slice.taskEntities.map((child) => child.id).sort()).toEqual(
      [f.localChildId, f.child.taskId].sort(),
    );
    expect(slice.childProjects).toEqual(children.childProjects);

    // Only goal and collab parents own a Children list.
    expect(
      await resolveTaskChildren(db, { ...f.parentRef, kind: "regular" }, f.parent.userId),
    ).toEqual({ taskEntities: [], childProjects: [] });
    // A viewer outside the account sees none of them.
    const outsider = await scaffoldTask(db, { withWorker: false });
    expect((await resolveTaskChildren(db, f.parentRef, outsider.userId)).taskEntities).toEqual([]);
  });

  it("settles a linked child's change into its cross-project collab parent", async () => {
    const f = await collabWithChildren();
    const observed = observeCreation(f.parent);

    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: f.child.taskId,
      signals: [{ tag: "taskChanged" }],
    });

    expect(childrenFrame(observed.signals, f.parent.taskId)).toBeDefined();
  });
});

describe("closed child notices to the parent coordinator", () => {
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let db: TestDb;

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  });

  type Route = "goal" | "collab" | "collab_member";

  /** A running parent with a running same-project child; member-routed when `collab_member`. */
  async function parentWithChild(route: Route = "goal", status: "created" | "running" = "running") {
    const parent = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "parent",
      coordinatorState: "working",
    });
    await updateTaskPolicy(db, parent.taskId, { kind: route === "goal" ? "goal" : "collab" });
    const child = await scaffoldTask(db, {
      accountId: parent.accountId,
      userId: parent.userId,
      withWorker: false,
      taskNumber: 2,
      taskSlug: "child",
      taskStatus: status,
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: parent.projectId,
      parentTaskId: parent.taskId,
      ...(route === "goal" ? { goalTaskId: parent.taskId, relatedTaskId: parent.taskId } : {}),
      userManaged: route === "collab_member",
    });
    return { parent, child, ref: formatTaskRef(parent.projectSlug, 2) };
  }

  const close = (childId: string, outcome: "completed" | "cancelled" | "failed") =>
    outcome === "failed"
      ? claimTaskCloseTransition(db, childId, {
          status: "failed",
          cause: "agent_exit",
          commandId: ulid(),
          ingress: "scheduler",
        })
      : outcome === "cancelled"
        ? claimTaskCloseTransition(db, childId, {
            status: "cancelled",
            cause: "user",
            commandId: ulid(),
            ingress: "browser",
          })
        : claimTaskCloseTransition(db, childId, {
            status: "completed",
            cause: "pr_merged",
            commandId: ulid(),
            ingress: "git_webhook",
            providerOccurredAt: new Date(),
          });

  /** The one `closed` notice the child's terminal transaction armed. */
  async function closedNotice(childId: string) {
    const notices = (await childStatusEffects(db, childId)).filter(
      (row) => row.status === "closed",
    );
    expect(notices).toHaveLength(1);
    return must(notices[0], "closed notice was not armed");
  }

  const deliver = (notice: { effect: TaskEffectRow }) =>
    EFFECT_HANDLERS.db_repair(notice.effect, { db });

  async function noticeInputs(parentTaskId: string) {
    return db
      .select({ refId: pendingAgentInputs.refId, payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, parentTaskId),
          eq(pendingAgentInputs.kind, "child_status_notice"),
        ),
      );
  }

  async function transitionPayloads(parentTaskId: string) {
    return (
      await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, parentTaskId), eq(events.eventType, "ChildTaskTransition")))
    ).map((row) => row.payload);
  }

  async function failedPushes(parentTaskId: string, childId: string) {
    return db
      .select()
      .from(userNotifications)
      .where(
        and(
          eq(userNotifications.taskId, parentTaskId),
          eq(userNotifications.subjectRef, childFailedSubjectRef(childId)),
        ),
      );
  }

  const archive = (child: ScaffoldResult, parent: ScaffoldResult) =>
    archiveFailedTaskClosure(db, {
      taskId: child.taskId,
      projectId: parent.projectId,
      repoUrl: null,
      commandId: ulid(),
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
    });

  it.each(["goal", "collab"] as const)(
    "tells a %s coordinator its parent-routed child's coordinator was lost, once, with recovery and one chat row",
    async (route) => {
      const { parent, child, ref } = await parentWithChild(route);
      await close(child.taskId, "failed");
      const notice = await closedNotice(child.taskId);
      expect(notice.parentTaskId).toBe(parent.taskId);
      expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
      expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
      expect(await noticeInputs(parent.taskId)).toEqual([
        {
          refId: notice.refId,
          payload: formatChildClosedNotice({
            projectSlug: parent.projectSlug,
            childNumber: 2,
            outcome: "failed",
            recovery: route,
          }),
        },
      ]);
      expect((await noticeInputs(parent.taskId))[0]?.payload).toMatch(
        new RegExp(`^failed ${ref}\\nRead the child with \`read\``),
      );
      expect(await transitionPayloads(parent.taskId)).toEqual([
        { type: "ChildTaskTransition", childTaskId: child.taskId, transition: "failed" },
      ]);
      expect(await failedPushes(parent.taskId, child.taskId)).toEqual([]);
    },
  );

  it("gives a failed child whose close reclaims its worktrees only the plain closed line", async () => {
    const { parent, child, ref } = await parentWithChild("goal");
    const { runtimeId } = await createTestRuntime(db, { accountId: parent.accountId });
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, child.taskId));
    await db.update(agents).set({ runtimeId }).where(eq(agents.taskId, child.taskId));
    await claimTaskCloseTransition(db, child.taskId, {
      status: "failed",
      cause: "runtime",
      commandId: ulid(),
      ingress: "scheduler",
      reclaimWorktreesOnFailure: true,
    });
    const notice = await closedNotice(child.taskId);
    expect(notice.effect.payload).toMatchObject({ childClosedWorktreesReclaimed: true });
    expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
    expect(await noticeInputs(parent.taskId)).toEqual([
      { refId: notice.refId, payload: `failed ${ref}` },
    ]);
    expect(await transitionPayloads(parent.taskId)).toEqual([
      { type: "ChildTaskTransition", childTaskId: child.taskId, transition: "failed" },
    ]);
  });

  it("gives a member-routed failed child only the plain closed line", async () => {
    const { parent, child, ref } = await parentWithChild("collab_member");
    await close(child.taskId, "failed");
    expect(await deliver(await closedNotice(child.taskId))).toMatchObject({
      outcome: "succeeded",
    });
    expect((await noticeInputs(parent.taskId)).map((row) => row.payload)).toEqual([
      `failed ${ref}`,
    ]);
    expect(await transitionPayloads(parent.taskId)).toEqual([
      { type: "ChildTaskTransition", childTaskId: child.taskId, transition: "failed" },
    ]);
  });

  it.each(["completed", "cancelled"] as const)(
    "tells the goalie a parent-routed child %s",
    async (outcome) => {
      const { parent, child, ref } = await parentWithChild("goal");
      await close(child.taskId, outcome);
      expect(await deliver(await closedNotice(child.taskId))).toMatchObject({
        outcome: "succeeded",
      });
      expect((await noticeInputs(parent.taskId)).map((row) => row.payload)).toEqual([
        `${outcome} ${ref}`,
      ]);
      expect(await transitionPayloads(parent.taskId)).toEqual([
        { type: "ChildTaskTransition", childTaskId: child.taskId, transition: outcome },
      ]);
    },
  );

  it("maps a recorded TaskFailed with an unknown closure cause to failed", async () => {
    const { parent, child, ref } = await parentWithChild("goal");
    await close(child.taskId, "failed");
    const notice = await closedNotice(child.taskId);
    // Writers refuse an unknown cause; a recorded legacy event can still carry one.
    await db
      .update(events)
      .set({ payload: sql`jsonb_set(${events.payload}, '{cause}', '"unknown"')` })
      .where(eq(events.id, must(notice.discriminator, "terminal event id")));
    expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
    expect((await noticeInputs(parent.taskId))[0]?.payload).toMatch(
      new RegExp(`^failed ${ref}\\n`),
    );
  });

  it("drops a failed notice for a child retired before delivery", async () => {
    const { parent, child } = await parentWithChild("goal");
    await close(child.taskId, "failed");
    const notice = await closedNotice(child.taskId);
    expect(await archive(child, parent)).toEqual({ outcome: "archived" });
    expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, notice.effect.id)))[0]?.result,
    ).toEqual({ childStatusNoticeDropped: { refId: notice.refId, reason: "superseded" } });
    expect(await noticeInputs(parent.taskId)).toEqual([]);
    expect(await transitionPayloads(parent.taskId)).toEqual([]);
    expect(await failedPushes(parent.taskId, child.taskId)).toEqual([]);
  });

  it("gives a reopened child that fails again its own notice in the new cycle", async () => {
    const { parent, child } = await parentWithChild("goal");
    await close(child.taskId, "failed");
    const first = await closedNotice(child.taskId);
    await deliver(first);
    const state = must(await resolveTaskState(db, child.taskId), "closed child");
    await runGuardedReopenCommand(db, {
      taskId: child.taskId,
      terminalEventId: must(state.transitionId, "terminal event"),
      commandId: ulid(),
      expectedRevision: state.revision,
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: { type: "retry_error", toPhase: "execute" },
    });
    await close(child.taskId, "failed");
    const second = (await childStatusEffects(db, child.taskId)).find(
      (row) => row.status === "closed" && row.refId !== first.refId,
    );
    if (!second) throw new Error("second closed notice was not armed");
    await deliver(second);
    await deliver(second);
    expect((await noticeInputs(parent.taskId)).map((row) => row.refId).sort()).toEqual(
      [first.refId, second.refId].sort(),
    );
    expect(await transitionPayloads(parent.taskId)).toEqual([
      { type: "ChildTaskTransition", childTaskId: child.taskId, transition: "failed" },
      { type: "ChildTaskTransition", childTaskId: child.taskId, transition: "failed" },
    ]);
  });

  it.each(["no coordinator", "retired coordinator", "member-stopped coordinator"] as const)(
    "pushes the goal owner once for a failed child with %s, and resolves it when the child stops being red",
    async (absence) => {
      const { parent, child } = await parentWithChild("goal");
      await db
        .update(agents)
        .set(
          absence === "no coordinator"
            ? { wireName: `retired-coordinator-${String(parent.coordinator.id)}` }
            : {
                state: "idle",
                pid: null,
                intentionalStopAt: new Date(),
                stopReason: absence === "retired coordinator" ? RETIRED_STOP_REASON : "user_stop",
              },
        )
        .where(eq(agents.id, parent.coordinator.id));
      await close(child.taskId, "failed");
      const notice = await closedNotice(child.taskId);
      expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
      expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
      expect(await failedPushes(parent.taskId, child.taskId)).toMatchObject([
        { userId: parent.userId, category: "goalInput", state: "pending" },
      ]);
      expect(await noticeInputs(parent.taskId)).toEqual([]);
      expect(await transitionPayloads(parent.taskId)).toEqual([]);
      const ref = childFailedSubjectRef(child.taskId);
      expect(await subjectHolds(db, ref, undefined, parent.taskId)).toBe(true);

      expect(await archive(child, parent)).toEqual({ outcome: "archived" });
      expect(await subjectHolds(db, ref, undefined, parent.taskId)).toBe(false);
      expect(await failedPushes(parent.taskId, child.taskId)).toMatchObject([
        { state: "resolved" },
      ]);
    },
  );

  it("never pushes the owner for a member-routed failed child whose parent coordinator retired", async () => {
    const { parent, child } = await parentWithChild("collab_member");
    await db
      .update(agents)
      .set({
        state: "idle",
        pid: null,
        intentionalStopAt: new Date(),
        stopReason: RETIRED_STOP_REASON,
      })
      .where(eq(agents.id, parent.coordinator.id));
    await close(child.taskId, "failed");
    const notice = await closedNotice(child.taskId);
    expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, notice.effect.id)))[0]?.result,
    ).toEqual({
      childStatusNoticeDropped: { refId: notice.refId, reason: "recipient_unavailable" },
    });
    expect(await failedPushes(parent.taskId, child.taskId)).toEqual([]);
    expect(await noticeInputs(parent.taskId)).toEqual([]);
  });

  it("keeps a failed notice retryable while the parent coordinator is starting", async () => {
    const { parent, child } = await parentWithChild("goal");
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: parent.taskId,
      effectKind: "agent_spawn_request",
      target: `${String(parent.coordinator.id)}:0`,
      originCycle: 1,
      payload: { restartBudget: "charge" },
    });
    await db.update(agents).set({ pid: null }).where(eq(agents.id, parent.coordinator.id));
    await close(child.taskId, "failed");
    expect(await deliver(await closedNotice(child.taskId))).toEqual({
      outcome: "retryable",
      error: "parent coordinator is starting",
    });
    expect(await failedPushes(parent.taskId, child.taskId)).toEqual([]);
    expect(await noticeInputs(parent.taskId)).toEqual([]);
  });

  it.each(["completed", "failed"] as const)(
    "holds a %s notice for a user-stopped coordinator whose admitted Start has not converted",
    async (outcome) => {
      const { parent, child, ref } = await parentWithChild("goal");
      await db
        .update(agents)
        .set({ state: "idle", pid: null, intentionalStopAt: new Date(), stopReason: "user_stop" })
        .where(eq(agents.id, parent.coordinator.id));
      await db.insert(taskEffects).values({
        id: ulid(),
        taskId: parent.taskId,
        effectKind: "agent_spawn_request",
        target: `${String(parent.coordinator.id)}:0`,
        originCycle: 1,
        payload: { restartBudget: "manual_reset" },
      });
      await close(child.taskId, outcome);
      const notice = await closedNotice(child.taskId);
      expect(await deliver(notice)).toEqual({
        outcome: "retryable",
        error: "parent coordinator is starting",
      });
      expect(await failedPushes(parent.taskId, child.taskId)).toEqual([]);
      expect(await noticeInputs(parent.taskId)).toEqual([]);

      // The Start converts: the stop marker clears and the coordinator runs.
      await db
        .update(agents)
        .set({ state: "idle", pid: 4242, intentionalStopAt: null, stopReason: null })
        .where(eq(agents.id, parent.coordinator.id));
      expect(await deliver(notice)).toMatchObject({ outcome: "succeeded" });
      expect((await noticeInputs(parent.taskId)).map((row) => row.payload)).toEqual([
        expect.stringMatching(new RegExp(`^${outcome} ${ref}`)),
      ]);
      expect(await transitionPayloads(parent.taskId)).toHaveLength(1);
      expect(await failedPushes(parent.taskId, child.taskId)).toEqual([]);
    },
  );

  it("writes no chat row and arms no notice for a child's start or Result submission", async () => {
    const { parent, child } = await parentWithChild("goal", "created");
    const setup = must(await readTaskLifecycleState(db, child.taskId), "setup child");
    expect(setup.phase).toBe("setup");
    await db.transaction(async (tx) => {
      await appendAndProjectTaskLifecycle(tx, {
        taskId: child.taskId,
        previousLifecycleEventId: setup.transitionId,
        dedupeKey: `test:start:${child.taskId}`,
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: setup.cycle, planId: null },
      });
    });
    expect((await readTaskLifecycleState(db, child.taskId))?.phase).toBe("execute");
    await seedSubmittedResult(db, child.taskId, "Child Result");
    await runSocketFreeEffects(db, { limit: 20 });
    expect(await childStatusEffects(db, child.taskId)).toEqual([]);
    expect(await transitionPayloads(parent.taskId)).toEqual([]);
    expect(await noticeInputs(parent.taskId)).toEqual([]);
  });
});
