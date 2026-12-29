import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import {
  EXECUTION_NUDGE_KINDS,
  nudgeIdleIsCurrent,
  nudgePhaseAllows,
  planningNudgeDispatchFence,
} from "@/server/engine/planning-nudges";
import { hasPendingStartDemand } from "@/server/engine/spawn-repair";
import { settleExitedIncarnationInputs } from "@/server/engine/pending-input-outbox";
import { tryIncrementAndMaybeError } from "@/server/engine/system-input-counter";
import { agents, events, pendingAgentInputs, taskStates } from "@/server/db/schema";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";

describe("planning nudge eligibility", () => {
  it("holds execution reminders but preserves conversation and recovery", () => {
    for (const kind of EXECUTION_NUDGE_KINDS) expect(nudgePhaseAllows(kind, "plan")).toBe(false);
    expect(nudgePhaseAllows("run_dev_server_nudge", "plan")).toBe(false);
    expect(nudgePhaseAllows("run_dev_server_nudge", "assess")).toBe(true);
    for (const kind of [
      "worker_errored",
      "assignment_finished",
      "question",
      "question_answered",
      "resume_continue_nudge",
      "review_notice",
    ]) {
      expect(nudgePhaseAllows(kind, "plan")).toBe(true);
    }
  });
  it("denies every reminder once the task is closed", () => {
    for (const kind of [...EXECUTION_NUDGE_KINDS, "pre_plan_changes_nudge", "run_dev_server_nudge"])
      expect(nudgePhaseAllows(kind, "closed")).toBe(false);
    expect(nudgePhaseAllows("incomplete_todos_nudge", "closed")).toBe(false);
  });
  it("admits Plan findings while fencing Result findings in planning", async () => {
    expect(nudgePhaseAllows("plan_validation_findings_nudge", "plan")).toBe(true);
    expect(nudgePhaseAllows("result_validation_findings_nudge", "plan")).toBe(false);
    expect(nudgePhaseAllows("result_validation_findings_nudge", "execute")).toBe(true);
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning" });
      const sent: string[] = [];
      await planningNudgeDispatchFence(
        db,
        s.taskId,
        "plan_validation_findings_nudge",
      )(() => {
        sent.push("plan");
      });
      await expect(
        planningNudgeDispatchFence(
          db,
          s.taskId,
          "result_validation_findings_nudge",
        )(() => {
          sent.push("result");
        }),
      ).rejects.toThrow("no longer eligible");
      expect(sent).toEqual(["plan"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits the pre-plan nudge only while planning, and never after a replan", () => {
    expect(nudgePhaseAllows("pre_plan_changes_nudge", "plan")).toBe(true);
    for (const phase of ["setup", "execute", "assess", "closed"]) {
      expect(nudgePhaseAllows("pre_plan_changes_nudge", phase)).toBe(false);
    }
    // A task returned to planning holds execution edits the coordinator was
    // told to keep, so the dirty tree is work, not a pre-approval violation.
    expect(nudgePhaseAllows("pre_plan_changes_nudge", "plan", { afterReplanning: true })).toBe(
      false,
    );
    expect(EXECUTION_NUDGE_KINDS.has("pre_plan_changes_nudge")).toBe(false);
  });
  it("refuses the pre-plan nudge once the approval gate is gone", () => {
    const allow = (opts: Parameters<typeof nudgePhaseAllows>[2]) =>
      nudgePhaseAllows("pre_plan_changes_nudge", "plan", opts);
    // `setRequirePlanApproval` drops the gate without leaving `plan`, and the
    // text already told the agent to wait for an approval.
    expect(allow({ awaitingPlanApproval: false })).toBe(false);
    expect(allow({ awaitingPlanApproval: true })).toBe(true);
  });
  it("refuses the preview nudge once Run dev server is off", () => {
    expect(nudgePhaseAllows("run_dev_server_nudge", "assess", { runDevServer: false })).toBe(false);
    expect(nudgePhaseAllows("run_dev_server_nudge", "assess", { runDevServer: true })).toBe(true);
  });
  it("chases open todos during planning while still holding execution reminders", () => {
    expect(nudgePhaseAllows("incomplete_todos_nudge", "plan")).toBe(true);
    expect(nudgePhaseAllows("unsubmitted_result_nudge", "plan")).toBe(false);
  });
  it("holds dormant todo reminders", () => {
    expect(nudgePhaseAllows("incomplete_todos_nudge", "assess", { assessMode: "dormant" })).toBe(
      false,
    );
    expect(
      nudgePhaseAllows("incomplete_todos_nudge", "assess", { assessMode: "deliverable" }),
    ).toBe(true);
    expect(nudgePhaseAllows("question_answered", "assess", { assessMode: "dormant" })).toBe(true);
  });
  it("rechecks phase at the socket boundary while retaining planning feedback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning" });
      const sent: string[] = [];
      await expect(
        planningNudgeDispatchFence(
          db,
          s.taskId,
          "unsubmitted_result_nudge",
        )(() => {
          sent.push("obsolete");
        }),
      ).rejects.toThrow("no longer eligible");
      await planningNudgeDispatchFence(
        db,
        s.taskId,
        "review_notice",
      )(() => {
        sent.push("planning feedback");
      });
      expect(sent).toEqual(["planning feedback"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("charges a planning todo reminder but not a refused pre-plan reminder", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning" });
      const spend = (kind: "incomplete_todos_nudge" | "pre_plan_changes_nudge") =>
        tryIncrementAndMaybeError(db, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          kind,
          expectedExecutionGeneration: 0,
        });
      expect(await spend("pre_plan_changes_nudge")).toEqual({ allowed: false, errored: false });
      expect(await spend("incomplete_todos_nudge")).toEqual({ allowed: true, errored: false });
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent?.systemInputCount).toBe(1);
      expect(agent?.state).not.toBe("errored");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["TaskReplanningRequested", "TaskFollowupPlanningRequested"] as const)(
    "stops spending budget after %s",
    async (type) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "planning", requirePlanApproval: true });
        const spend = () =>
          tryIncrementAndMaybeError(db, {
            taskId: s.taskId,
            agentId: s.coordinator.id,
            kind: "pre_plan_changes_nudge",
            expectedExecutionGeneration: 0,
          });
        expect(await spend()).toEqual({ allowed: true, errored: false });

        // The marker the replanning flow leaves behind. Chained off whatever the
        // scaffold left as the task's lifecycle head so the successor and
        // baseline constraints both hold.
        const [state] = await db
          .select({ head: taskStates.lastLifecycleEventId })
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        await db.insert(events).values({
          id: ulid(),
          taskId: s.taskId,
          agentId: null,
          eventType: type,
          source: "user",
          payload:
            type === "TaskReplanningRequested"
              ? {
                  type,
                  cycle: 1,
                  planId: ulid(),
                  userId: s.userId,
                  instructions: "Keep useful work",
                }
              : {
                  type,
                  cycle: 1,
                  reopenedEventId: ulid(),
                  userId: s.userId,
                  instructions: "Keep useful work",
                },
          lifecycleSubjectKind: "task",
          lifecycleTaskId: s.taskId,
          lifecycleAgentId: null,
          previousLifecycleEventId: state?.head ?? null,
        });

        expect(await spend()).toEqual({ allowed: false, errored: false });
        await expect(
          planningNudgeDispatchFence(
            db,
            s.taskId,
            "pre_plan_changes_nudge",
          )(() => {
            throw new Error("must not dispatch");
          }),
        ).rejects.toThrow("no longer eligible");
        const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(agent?.systemInputCount).toBe(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("binds an incomplete-todo reminder to the Idle it answers", () => {
    const idle = { executionGeneration: 2, spawnIncarnationId: "inc-a", turnEpoch: 0 };
    const resting = {
      executionGeneration: 2,
      turnIncarnationId: "inc-a",
      observedState: "idle",
      observedIncarnationId: "inc-a",
      observedTurnEpoch: 0,
      turnEpoch: 0,
      processUnconfirmedAt: null,
    };
    expect(nudgeIdleIsCurrent(resting, idle)).toBe(true);
    // A turn the runtime started before the server read this Idle.
    expect(
      nudgeIdleIsCurrent({ ...resting, observedState: "working", observedTurnEpoch: 1 }, idle),
    ).toBe(false);
    expect(nudgeIdleIsCurrent({ ...resting, observedTurnEpoch: 1 }, idle)).toBe(false);
    expect(nudgeIdleIsCurrent({ ...resting, observedState: "unknown" }, idle)).toBe(false);
    // A lost socket erases the observation; the process may still rest on this Idle.
    const disconnected = {
      ...resting,
      observedState: "unknown",
      observedTurnEpoch: null,
      processUnconfirmedAt: new Date(),
    };
    expect(nudgeIdleIsCurrent(disconnected, idle)).toBe(true);
    expect(nudgeIdleIsCurrent(disconnected, { ...idle, turnEpoch: null })).toBe(true);
    expect(nudgeIdleIsCurrent({ ...disconnected, turnEpoch: 1 }, idle)).toBe(false);
    expect(nudgeIdleIsCurrent({ ...disconnected, turnIncarnationId: "inc-b" }, idle)).toBe(false);
    expect(nudgeIdleIsCurrent({ ...disconnected, executionGeneration: 3 }, idle)).toBe(false);
    expect(
      nudgeIdleIsCurrent(
        { ...resting, turnIncarnationId: "inc-b", observedIncarnationId: "inc-b" },
        idle,
      ),
    ).toBe(false);
    expect(nudgeIdleIsCurrent({ ...resting, executionGeneration: 3 }, idle)).toBe(false);
  });

  it("never lets an Idle-bound reminder revive its exited incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "unknown" });
      const agentId = s.coordinator.id;
      await db
        .update(agents)
        .set({ pid: null, turnIncarnationId: "inc-a" })
        .where(eq(agents.id, agentId));
      const bound = ulid();
      await db.insert(pendingAgentInputs).values({
        id: bound,
        taskId: s.taskId,
        targetAgentId: agentId,
        payload: "reminder",
        kind: "incomplete_todos_nudge",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId: crypto.randomUUID(),
        sentSpawnIncarnationId: "inc-a",
        dispatchGuard: {
          kind: "nudge",
          nudgeKind: "incomplete_todos_nudge",
          idle: { executionGeneration: 1, spawnIncarnationId: "inc-a", turnEpoch: 0 },
        },
      });
      // A claim stranded by the crash is start demand only when unbound.
      expect(await hasPendingStartDemand(db, agentId)).toBe(false);
      // A live target still drains an unclaimed bound reminder.
      await db
        .update(pendingAgentInputs)
        .set({ dispatchClaimedAt: null, deliveryAttemptId: null, sentSpawnIncarnationId: null })
        .where(eq(pendingAgentInputs.id, bound));
      await db.update(agents).set({ state: "idle", pid: 4242 }).where(eq(agents.id, agentId));
      expect(await hasPendingStartDemand(db, agentId)).toBe(true);

      const unbound = ulid();
      await db.insert(pendingAgentInputs).values({
        id: unbound,
        taskId: s.taskId,
        targetAgentId: agentId,
        payload: "reminder",
        kind: "incomplete_todos_nudge",
        dispatchGuard: { kind: "nudge", nudgeKind: "incomplete_todos_nudge" },
      });
      expect(
        await db.transaction((tx) => settleExitedIncarnationInputs(tx, agentId, "inc-b")),
      ).toEqual({ startDemand: true, dropped: 0 });
      expect(
        await db.transaction((tx) => settleExitedIncarnationInputs(tx, agentId, "inc-a")),
      ).toEqual({ startDemand: true, dropped: 1 });
      expect(
        (await db.select({ id: pendingAgentInputs.id }).from(pendingAgentInputs)).map(
          (row) => row.id,
        ),
      ).toEqual([unbound]);
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, unbound));
      expect(
        await db.transaction((tx) => settleExitedIncarnationInputs(tx, agentId, "inc-a")),
      ).toEqual({ startDemand: false, dropped: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
