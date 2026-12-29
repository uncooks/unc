import { spendCoordinatorReviewDream, updateTaskPolicy } from "../helpers/fixtures";
import { and, asc, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  events,
  plans,
  resultValidationLinks,
  roles,
  taskFollowupCycleOwners,
  taskStates,
  validations,
} from "@/server/db/schema";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { submitResult } from "@/server/engine/results/service";
import { completeValidationPass, requestValidation } from "@/server/engine/validation";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  runGuardedReopenCommand,
  runGuardedTerminalCommand,
} from "@/server/task-state/terminal-writers";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { validationCredentials } from "../helpers/action-envelope";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";

async function makeValidator(db: TestDb, fixture: ScaffoldResult): Promise<void> {
  await db.update(roles).set({ isValidator: true }).where(eq(roles.id, fixture.workerRoleId));
}

async function seedCommit(db: TestDb, fixture: ScaffoldResult, sha: string): Promise<void> {
  const [coordinator] = await db
    .select({ branchName: agents.branchName })
    .from(agents)
    .where(eq(agents.id, fixture.coordinator.id));
  await db.insert(artifacts).values({
    seq: 1,
    id: ulid(),
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "Marker test head",
    refData: { sha, branch: coordinator?.branchName ?? "main", message: "marker test" },
  });
}

async function completeValidation(
  db: TestDb,
  fixture: ScaffoldResult,
  validationId: string,
): Promise<void> {
  if (!fixture.worker) throw new Error("validator fixture missing");
  const [row] = await db
    .select({ assignmentTodoId: validations.assignmentTodoId })
    .from(validations)
    .where(eq(validations.id, validationId));
  if (!row?.assignmentTodoId) throw new Error("validation assignment missing");
  await completeValidationPass(db, {
    validationId,
    todoId: row.assignmentTodoId,
    summary: "No findings.",
    senderAgentId: fixture.worker.id,
    senderWire: fixture.worker.wireName,
    commandId: `owner-marker-complete:${validationId}`,
  });
}

async function marker(db: TestDb, validationId: string) {
  const [row] = await db
    .select({ status: validations.status })
    .from(validations)
    .where(eq(validations.id, validationId));
  return row;
}

describe("task-state owner markers", () => {
  it("moves the current marker when a coordinator replaces a Plan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const session = buildMcpSession(fixture, "coordinator", {
        requirePlanApproval: true,
      });
      const first = await mcpSubmitPlan(db, session, "First marker Plan", {
        commandId: "marker-plan-first",
        currentPlanId: null,
      });
      const second = await mcpSubmitPlan(db, session, "Replacement marker Plan", {
        commandId: "marker-plan-second",
        currentPlanId: first.planId,
      });

      const rows = await db
        .select({ id: plans.id, approvalStatus: plans.approvalStatus, isCurrent: plans.isCurrent })
        .from(plans)
        .where(eq(plans.taskId, fixture.taskId));
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: first.planId, approvalStatus: "rejected", isCurrent: false },
          { id: second.planId, approvalStatus: "pending", isCurrent: true },
        ]),
      );
      await expect(
        db.update(plans).set({ isCurrent: true }).where(eq(plans.id, first.planId)),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  for (const kind of ["plan", "result"] as const) {
    it(`sets and clears the active marker for a ${kind} validation`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, {
          freezeGitExecution: true,
          taskStatus: kind === "plan" ? "planning" : "running",
          requirePlanApproval: kind === "plan",
        });
        await makeValidator(db, fixture);
        if (kind === "plan") {
          await mcpSubmitPlan(
            db,
            buildMcpSession(fixture, "coordinator", { requirePlanApproval: true }),
            "Plan validation marker",
            { commandId: "marker-plan-validation", currentPlanId: null },
          );
        }
        const result = kind === "result" ? await seedSubmittedResultV2(db, fixture.taskId) : null;

        const requested = await requestValidation(db, {
          taskId: fixture.taskId,
          kind,
          ...(result
            ? {
                ingress: "browser" as const,
                renderedRequest: (
                  await validationCredentials(db, fixture.taskId, {
                    kind: "result_attempt",
                    resultId: result.resultId,
                    attemptId: result.attemptId,
                  })
                ).request,
                participantUserId: fixture.userId,
                requesterUserId: fixture.userId,
              }
            : {}),
        });
        expect(await marker(db, requested.validationId)).toEqual({
          status: "running",
        });

        await completeValidation(db, fixture, requested.validationId);
        expect(await marker(db, requested.validationId)).toEqual({
          status: "completed",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }

  it("marks a Result validation until its exact validation completes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "working",
        workerState: "working",
      });
      await makeValidator(db, fixture);
      await updateTaskPolicy(db, fixture.taskId, {
        validationEffort: "light",
        deliveryCode: "required",
      });
      const { createTestRuntime, connectTestRuntime } = await import("../helpers/runtime-fixtures");
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      await connectTestRuntime(db, runtimeId);
      await db.update(agents).set({ runtimeId }).where(eq(agents.taskId, fixture.taskId));
      const { connectResultProbeRuntime } = await import("../helpers/result-probe-runtime");
      await connectResultProbeRuntime(db, fixture.coordinator.id);
      await seedCommit(db, fixture, "b".repeat(40));
      await spendCoordinatorReviewDream(db, fixture);

      const result = await submitResult(
        db,
        {
          taskId: fixture.taskId,
          projectId: fixture.projectId,
          coordinatorAgentId: fixture.coordinator.id,
          executionGeneration: 0,
        },
        { commandId: "marker-result-validation", summary: "Validate this Result", include: [] },
      );
      const [link] = await db
        .select({ validationId: resultValidationLinks.validationId })
        .from(resultValidationLinks)
        .where(eq(resultValidationLinks.attemptId, result.attemptId));
      if (!link) throw new Error("Result validation link missing");
      expect(await marker(db, link.validationId)).toEqual({ status: "running" });

      await completeValidation(db, fixture, link.validationId);
      expect(await marker(db, link.validationId)).toEqual({
        status: "completed",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("requires an exact Result attempt before opening a Result validation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "working",
        workerState: "working",
      });
      await makeValidator(db, fixture);
      await seedCommit(db, fixture, "c".repeat(40));
      await expect(
        requestValidation(db, { taskId: fixture.taskId, kind: "result" }),
      ).rejects.toThrow(/exact Result attempt/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["overloaded", "quota_exceeded", null] as const)(
    "clears the %s retry marker at close even without a cleanup owner",
    async (retryReason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, {
          freezeGitExecution: true,
          taskStatus: "running",
          coordinatorState: "unknown",
          withWorker: false,
        });
        await db
          .update(agents)
          .set({
            pid: null,
            runtimeId: null,
            worktreePath: "",
            retryNotBefore: new Date("2030-01-01T00:00:00Z"),
            retryReason,
          })
          .where(eq(agents.id, fixture.coordinator.id));
        const state = await resolveTaskState(db, fixture.taskId);
        if (!state) throw new Error("Missing task state");
        const result = await runGuardedTerminalCommand(db, {
          taskId: fixture.taskId,
          commandId: "close-parked-agent",
          expectedRevision: state.revision,
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: {
            type: "close",
            fromPhase: "execute",
            closure: { outcome: "success", cause: "user" },
          },
        });
        expect(result.state.phase).toBe("closed");
        const [agent] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
        expect(agent).toMatchObject({ state: "unknown", retryNotBefore: null, retryReason: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("clears a stale active validation when an error task reopens", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const state = await resolveTaskState(db, fixture.taskId);
      if (!state) throw new Error("stale validation fixture state missing");
      const closed = await runGuardedTerminalCommand(db, {
        taskId: fixture.taskId,
        commandId: "stale-validation-close",
        expectedRevision: state.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "error", cause: "agent_exit" },
        },
        failureReason: "retry",
      });
      const [storedClosed] = await db
        .select({ revision: taskStates.lifecycleVersion })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId))
        .limit(1);
      expect(storedClosed?.revision).toBe(closed.revision);
      await db.insert(validations).values({
        id: "stale-active-validation",
        taskId: fixture.taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
        number: 20001,
        kind: "result",
        status: "running",
        automatic: false,
      });

      const reopened = await runGuardedReopenCommand(db, {
        taskId: fixture.taskId,
        terminalEventId: closed.eventId,
        commandId: "stale-validation-reopen",
        expectedRevision: closed.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
      const [storedReopened] = await db
        .select({ revision: taskStates.lifecycleVersion })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId))
        .limit(1);
      expect(storedReopened?.revision).toBe(reopened.revision);

      expect(await marker(db, "stale-active-validation")).toEqual({
        status: "running",
      });
      expect(
        (await resolveTaskState(db, fixture.taskId))?.activeResultValidationRoundId,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves a success owner and excludes an error retry across obsolete terminal facts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const success = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      const failed = await scaffoldTask(db, {
        freezeGitExecution: true,
        coordinatorState: "unknown",
        workerState: "unknown",
      });
      const successState = await resolveTaskState(db, success.taskId);
      const failedState = await resolveTaskState(db, failed.taskId);
      if (!successState || !failedState) throw new Error("reopen fixture state missing");
      const closed = await runGuardedTerminalCommand(db, {
        taskId: success.taskId,
        commandId: "marker-success-close",
        expectedRevision: successState.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "success", cause: "user" },
        },
      });
      const errored = await runGuardedTerminalCommand(db, {
        taskId: failed.taskId,
        commandId: "marker-error-close",
        expectedRevision: failedState.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "error", cause: "agent_exit" },
        },
        failureReason: "validator crashed",
      });

      const obsoleteFailure = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: success.taskId,
          dedupeKey: "marker-success-obsolete-failure",
          previousLifecycleEventId: closed.eventId,
          source: "system",
          payload: { type: "TaskFailed", cycle: 1, cause: "agent_exit" },
        }),
      );
      const obsoleteSuccess = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: failed.taskId,
          dedupeKey: "marker-error-obsolete-success",
          previousLifecycleEventId: errored.eventId,
          source: "system",
          payload: { type: "TaskCompleted", cycle: 1, cause: "user" },
        }),
      );
      expect(obsoleteFailure.applied).toBe(false);
      expect(obsoleteSuccess.applied).toBe(false);

      const successInput = {
        taskId: success.taskId,
        terminalEventId: closed.eventId,
        commandId: "marker-success-reopen",
        expectedRevision: closed.revision,
        ingress: "browser" as const,
        actionOwner: { ownerKind: "task" as const, ownerId: null },
        proposal: { type: "success_followup" as const, toPhase: "execute" as const },
        followupOwner: {
          agentId: success.coordinator.id,
          executionGeneration: 0,
          branchName: "",
        },
      };
      await runGuardedReopenCommand(db, successInput);
      await runGuardedReopenCommand(db, successInput);
      await runGuardedReopenCommand(db, {
        taskId: failed.taskId,
        terminalEventId: errored.eventId,
        commandId: "marker-error-reopen",
        expectedRevision: errored.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });

      const owners = await db
        .select({ taskId: taskFollowupCycleOwners.taskId })
        .from(taskFollowupCycleOwners)
        .orderBy(asc(taskFollowupCycleOwners.taskId));
      expect(owners).toEqual([{ taskId: success.taskId }]);
      expect(
        await db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, failed.taskId),
              eq(events.dedupeKey, "marker-error-obsolete-success"),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { answerResultProbe } = await import("../helpers/result-probe-runtime");
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(answerResultProbe(actual.sendRuntimeCommand)),
  };
});
