import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { reviveFailedTaskInTransaction } from "@/server/engine/review";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { retireAgent } from "@/server/engine/agent-retire";
import { runtimeReservationCountSql } from "@/server/task-state/runtime-capacity";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import * as validationModule from "@/server/engine/validation";
import { events } from "@/server/db/schema";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { randomUUID } from "node:crypto";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import * as lifecycle from "@/server/engine/lifecycle";
import { requestGoalPlanValidation } from "@/server/engine/goal-plan-validation";
import { isGoalBackedReviewPass } from "@/server/engine/goal-review-pass";
import {
  goalPlanValidationRequestSchema,
  goalPlanValidationRequestFromSnapshot,
} from "@/lib/task-state/validation-request";
import { updateTaskPolicy } from "../helpers/fixtures";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { ulid } from "ulid";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  agents,
  pendingAgentInputs,
  plans,
  resultAttempts,
  roles,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskResults,
  tasks,
  todos,
  findingDecisions,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  openRound,
  promoteDeferredValidationPasses,
  settleRoundIfTerminal,
  sweepDeferredValidationAdmissions,
} from "@/server/engine/validation-rounds";
import { liveGoalAgentIds } from "@/server/engine/goal-validator-instances";
import {
  completeValidationPass,
  failRunningValidationsForAgent,
  planPassesForTarget,
} from "@/server/engine/validation";
import { openPlannedReverification } from "../helpers/planned-reverification";
import { mcpFindingDecision, mcpRequestValidation } from "@/server/engine/goal-tools";
import { mcpStopAgent, mcpSubmitPlan } from "@/server/engine/plan";
import { decideFinding, updateFinding, validationTargetGateState } from "@/server/engine/findings";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  decideOpenFindingsAsCoordinator,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";
import { formatResultAttemptRef, formatValidationFindingRef } from "@/lib/unc-ref";

const dispatchFault = vi.hoisted(() => ({ agentId: null as number | null }));
vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  return {
    ...actual,
    dispatchPendingInputsForAgent: (
      ...args: Parameters<typeof actual.dispatchPendingInputsForAgent>
    ) => {
      if (dispatchFault.agentId !== null && args[1] === dispatchFault.agentId)
        return Promise.reject(new Error("dispatch down"));
      return actual.dispatchPendingInputsForAgent(...args);
    },
  };
});

async function fixture(db: TestDb, plan = false) {
  const goal = await scaffoldTask(db, { taskNumber: 1, taskSlug: "goal", withWorker: false });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    taskNumber: 2,
    taskSlug: "child",
    withWorker: false,
    taskStatus: plan ? "planning" : "running",
    requirePlanApproval: plan,
  });
  await updateTaskPolicy(db, child.taskId, {
    projectId: goal.projectId,
    goalTaskId: goal.taskId,
    relatedTaskId: goal.taskId,
    validationEffort: "off",
  });
  child.projectId = goal.projectId;
  const topology = await createValidatorTopology(db, goal, {
    freezeExecution: true,
    count: 2,
    defaultIndex: 0,
    sessionIds: ["GVA", "GVB"],
  });
  const a = topology.validators[0];
  const b = topology.validators[1];
  if (!a || !b) throw new Error("missing reviewers");
  await db
    .update(agents)
    .set({ roleId: a.roleId, instanceIndex: 2 })
    .where(eq(agents.id, b.agent.id));
  const requester = {
    kind: "goalie" as const,
    validatorOwnerTaskId: goal.taskId,
    requestedByAgentId: goal.coordinator.id,
    requesterTaskId: goal.taskId,
  };
  const session = buildMcpSession(goal, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: goal.taskId,
  });
  return { goal, child, a, b, requester, session };
}

describe("goal reviewer isolation and repair availability", () => {
  it("uses distinct same-role reviewers for separate children and refuses a third assignment that cannot mint an instance without writes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const other = await scaffoldTask(db, {
        accountId: f.goal.accountId,
        userId: f.goal.userId,
        taskNumber: 3,
        taskSlug: "other",
      });
      await updateTaskPolicy(db, other.taskId, {
        projectId: f.goal.projectId,
        goalTaskId: f.goal.taskId,
      });
      const one = await seedSubmittedResultV2(db, f.child.taskId);
      const two = await seedSubmittedResultV2(db, other.taskId);
      const first = await openRound(db, {
        target: { kind: "result", taskId: f.child.taskId, ...one },
        requester: f.requester,
        passes: [{ assignment: "C1" }],
      });
      const second = await openRound(db, {
        target: { kind: "result", taskId: other.taskId, ...two },
        requester: f.requester,
        passes: [{ assignment: "C2" }],
      });
      expect(first.validations[0]?.validatorAgentId).toBe(f.a.agent.id);
      expect(second.validations[0]?.validatorAgentId).toBe(f.b.agent.id);
      const rows = await db.select().from(validations);
      expect(rows.every((pass) => pass.reservedRuntimeId === null)).toBe(true);
      await settleRoundIfTerminal(db, {
        validationId: first.validations[0]?.validationId ?? "",
        status: "completed",
      });
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, f.a.agent.id));
      const before = await db.select().from(validationRounds);
      await expect(
        openRound(db, {
          target: { kind: "result", taskId: f.child.taskId, ...one },
          requester: f.requester,
          passes: [{ assignment: "Cannot run" }],
        }),
      ).rejects.toThrow(/No connected runtime/);
      expect(await db.select().from(validationRounds)).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["fix", "answer"] as const)(
    "re-verifies %s obligations by their reach, including two original agents of one role",
    async (decision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        await createValidatorTopology(db, f.child, { freezeExecution: true, count: 1 });
        const result = await seedSubmittedResultV2(db, f.child.taskId, { attemptNumber: 2 });
        const old = await seedValidationRound(db, f.child, {
          target: { targetKind: "result", ...result },
          status: "settled",
          passes: [f.a, f.b].map((member) => ({
            kind: "result",
            status: "completed",
            validatorAgentId: member.agent.id,
            requestedRoleId: f.a.roleId,
            requestedRoleSlug: f.a.roleName,
            requesterKind: "goalie",
            requesterTaskId: f.goal.taskId,
            requestedByAgentId: f.goal.coordinator.id,
            purpose: "fresh",
            isReverification: false,
          })),
        });
        for (const pass of old.passes)
          for (const severity of ["MINOR", "MAJOR", "BLOCKER"] as const)
            await seedValidationFinding(db, f.child, {
              validationId: pass.id,
              severity,
              decision,
              decisionStatus: "resolved",
            });
        const target = { kind: "result" as const, taskId: f.child.taskId, ...result };
        await db
          .update(tasks)
          .set({ validationEffort: "light" })
          .where(eq(tasks.id, f.child.taskId));
        await db
          .update(validations)
          .set({ purpose: "reverify", isReverification: true })
          .where(eq(validations.roundId, old.roundId));
        const planned = await planPassesForTarget(db, target);
        const goalChecks = planned.filter((pass) => pass.requester.kind === "goalie");
        expect(goalChecks).toHaveLength(2);
        expect(goalChecks.map((pass) => pass.reverifyValidationId)).toEqual(
          old.passes.map((pass) => pass.id),
        );
        // An owner's answer re-verifies at any severity: the owner asked for
        // the work, so its MINOR is checked too. A plain repair stays severe-only.
        const reach = decision === "answer" ? 3 : 2;
        expect(goalChecks.every((pass) => pass.lineageRootFindingIds.length === reach)).toBe(true);
        await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, f.child.taskId));
        const opened = await openPlannedReverification(db, {
          target,
          commandId: "two-originals",
        });
        expect(opened?.validations).toHaveLength(2);
        expect(opened?.validations.every((pass) => pass.status === "running")).toBe(true);
        const minor = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.severity, "MINOR"));
        expect(minor.every((finding) => finding.reverifyValidationId === null)).toBe(
          decision === "fix",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["fix", "answer"] as const)(
    "keeps the validation gate closed across attempts for an open %s goal repair despite a clean review",
    async (decision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        const result = await seedSubmittedResultV2(db, f.child.taskId, { attemptNumber: 2 });
        const pass = {
          kind: "result" as const,
          status: "completed" as const,
          validatorAgentId: f.a.agent.id,
          requestedRoleId: f.a.roleId,
          requestedRoleSlug: f.a.roleName,
          requesterKind: "goalie" as const,
          requesterTaskId: f.goal.taskId,
          purpose: "fresh" as const,
          isReverification: false,
        };
        const old = await seedValidationRound(db, f.child, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptIds[0] ?? result.attemptId,
          },
          status: "settled",
          passes: [pass],
        });
        const finding = await seedValidationFinding(db, f.child, {
          validationId: old.passes[0]?.id ?? "",
          severity: "BLOCKER",
          decision,
          decisionStatus: "resolved",
        });
        const current = await seedValidationRound(db, f.child, {
          target: { targetKind: "result", ...result },
          status: "settled",
          passes: [{ ...pass, validatorAgentId: f.b.agent.id }],
        });
        const gate = () =>
          validationTargetGateState(db, {
            taskId: f.child.taskId,
            roundId: current.roundId,
            target: { targetKind: "result", attemptId: result.attemptId },
          });
        expect((await gate()).refusalCode).toBe("blocking_findings");
        await decideFinding(db, {
          findingId: finding.findingId,
          commandId: "reject-original-repair",
          actor: { kind: "user", userId: f.goal.userId },
          decision: "reject",
          comment: "Accept the remaining limitation",
        });
        expect((await gate()).refusalCode).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["errored", "lost_after_dispatch"])(
    "preserves a submitted Result after %s and recovers only its original reviewer",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        const result = await seedSubmittedResultV2(db, f.child.taskId, { attemptNumber: 2 });
        const old = await seedValidationRound(db, f.child, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptIds[0] ?? result.attemptId,
          },
          status: "settled",
          passes: [f.a, f.b].map((member) => ({
            kind: "result",
            status: "completed",
            validatorAgentId: member.agent.id,
            requestedRoleId: f.a.roleId,
            requestedRoleSlug: f.a.roleName,
            requesterKind: "goalie",
            requesterTaskId: f.goal.taskId,
            requestedByAgentId: f.goal.coordinator.id,
            purpose: "fresh",
            isReverification: false,
          })),
        });
        for (const pass of old.passes)
          await seedValidationFinding(db, f.child, {
            validationId: pass.id,
            severity: "MAJOR",
            decision: "answer",
            decisionStatus: "resolved",
          });
        if (failure === "errored")
          await db.update(agents).set({ state: "errored" }).where(eq(agents.id, f.a.agent.id));
        const target = { kind: "result" as const, taskId: f.child.taskId, ...result };
        const opened = await openPlannedReverification(db, {
          target,
          commandId: "unavailable-original",
        });
        if (failure === "lost_after_dispatch") {
          await db.update(agents).set({ state: "errored" }).where(eq(agents.id, f.a.agent.id));
          await failRunningValidationsForAgent(db, f.a.agent.id, f.a.agent.executionGeneration);
        }
        const [unavailable] = await db
          .select()
          .from(validations)
          .where(
            and(
              eq(validations.roundId, opened?.roundId ?? ""),
              eq(validations.validatorAgentId, f.a.agent.id),
            ),
          );
        expect(unavailable).toMatchObject({
          status: "unavailable",
          validatorAgentId: f.a.agent.id,
        });
        if (failure === "errored") expect(unavailable?.assignmentTodoId).toBeNull();
        const healthy = opened?.validations.find((pass) => pass.validatorAgentId === f.b.agent.id);
        if (healthy?.status !== "running" || !opened) throw new Error("missing healthy sibling");
        const [finding] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.reverifyValidationId, healthy.validationId));
        if (!finding) throw new Error("missing sibling finding");
        await updateFinding(db, {
          findingId: finding.id,
          callerAgentId: f.b.agent.id,
          commandId: "healthy-fixed",
          outcome: "resolved",
        });
        await completeValidationPass(db, {
          validationId: healthy.validationId,
          todoId: healthy.todoId,
          senderAgentId: f.b.agent.id,
          senderWire: f.b.agent.wireName,
          commandId: "healthy-done",
          summary: "Verified",
        });
        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId))
          )[0],
        ).toMatchObject({ state: "submitted", validationStanding: "unavailable" });
        expect(await readTaskLifecycleState(db, f.child.taskId)).toMatchObject({
          phase: "assess",
        });
        expect(
          (
            await validationTargetGateState(db, {
              taskId: f.child.taskId,
              roundId: opened.roundId,
              target: { targetKind: "result", attemptId: result.attemptId },
            })
          ).blockingFindings,
        ).toHaveLength(1);
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
          );
        expect(notices).toHaveLength(1);
        expect(notices[0]?.payload).toContain("unavailable");
        const milestones = await db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(eq(events.taskId, f.goal.taskId), eq(events.eventType, "ChildTaskTransition")),
          );
        expect(milestones.map((row) => row.payload)).toContainEqual({
          type: "ChildTaskTransition",
          childTaskId: f.child.taskId,
          transition: "validation_stopped",
        });

        await db.update(agents).set({ state: "idle" }).where(eq(agents.id, f.a.agent.id));
        const [resultRow] = await db
          .select()
          .from(taskResults)
          .where(eq(taskResults.id, result.resultId));
        if (!resultRow) throw new Error("missing result");
        const retry = await mcpRequestValidation(
          db,
          f.session,
          {
            ref: formatResultAttemptRef(f.goal.projectSlug, resultRow.number, 2),
            validations: [{ role: f.a.roleName, assignment: "Retry original reviewer" }],
          },
          { commandId: "retry" },
        );
        const passes = await db
          .select()
          .from(validations)
          .where(eq(validations.roundId, retry.round_id));
        expect(passes).toHaveLength(1);
        expect(passes[0]).toMatchObject({
          validatorAgentId: f.a.agent.id,
          attemptId: result.attemptId,
          status: "running",
          purpose: "reverify",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["errored", "missing", "recovery", "capacity"])(
    "commits a repaired Plan with original reviewer availability: %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      const send = checkedSpyOn(
        await import("@/server/runtime/commands"),
        "sendRuntimeCommand",
      ).mockImplementation(acceptRuntimeCommand);
      try {
        const f = await fixture(db, true);
        const session = buildMcpSession(f.child, "coordinator", { requirePlanApproval: true });
        const first = await mcpSubmitPlan(db, session, "Initial plan", {
          commandId: "plan-one",
          currentPlanId: null,
        });
        const old = await seedValidationRound(db, f.child, {
          target: { targetKind: "plan", planId: first.planId },
          status: "settled",
          passes: [
            {
              kind: "plan",
              status: "completed",
              validatorAgentId: f.a.agent.id,
              requestedRoleId: f.a.roleId,
              requestedRoleSlug: f.a.roleName,
              requesterKind: "goalie",
              requesterTaskId: f.goal.taskId,
              requestedByAgentId: f.goal.coordinator.id,
              purpose: "fresh",
              isReverification: false,
            },
          ],
        });
        const finding = await seedValidationFinding(db, f.child, {
          validationId: old.passes[0]?.id ?? "",
          severity: "BLOCKER",
          decision: "fix",
          decisionStatus: "resolved",
        });
        if (failure === "missing")
          await db
            .update(validations)
            .set({ validatorAgentId: null })
            .where(eq(validations.id, old.passes[0]?.id ?? ""));
        else if (failure === "capacity") {
          const runtimeId = ulid();
          await db.insert(runtimes).values({
            id: runtimeId,
            accountId: f.goal.accountId,
            assigneeUserId: f.goal.userId,
            name: "full",
            apiKeyHash: "test",
            status: "connected",
            maxAgents: 1,
          });
          await connectTestRuntime(db, runtimeId);
          const [goalie] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, f.goal.coordinator.id));
          if (!goalie) throw new Error("goalie missing");
          const identity = {
            agentId: goalie.id,
            runtimeId,
            executionGeneration: goalie.executionGeneration + 1,
            spawnIncarnationId: crypto.randomUUID(),
          };
          await db.transaction(async (tx) => {
            const requested = await appendAndProjectAgentLifecycle(tx, {
              taskId: f.goal.taskId,
              agentId: goalie.id,
              previousLifecycleEventId: goalie.lastLifecycleEventId,
              dedupeKey: `capacity-goalie-request:${identity.spawnIncarnationId}`,
              source: "system",
              payload: { type: "AgentLifecycleSpawnRequested", ...identity },
            });
            await appendAndProjectAgentLifecycle(tx, {
              taskId: f.goal.taskId,
              agentId: goalie.id,
              previousLifecycleEventId: requested.event.id,
              dedupeKey: `capacity-goalie-spawned:${identity.spawnIncarnationId}`,
              source: "runtime",
              payload: { type: "AgentLifecycleSpawned", ...identity, pid: 4343, turnEpoch: 0 },
            });
          });
          expect((await db.select().from(agents).where(eq(agents.id, goalie.id)))[0]).toMatchObject(
            { runtimeId, pid: 4343, state: "working" },
          );
          await db
            .update(agents)
            .set({ runtimeId, state: "unknown" })
            .where(eq(agents.id, f.a.agent.id));
        } else
          await db
            .update(agents)
            .set(failure === "errored" ? { state: "errored" } : { errorType: "nudge_loop" })
            .where(eq(agents.id, f.a.agent.id));

        await decideOpenFindingsAsCoordinator(db, {
          taskId: f.child.taskId,
          kind: "plan",
          coordinatorAgentId: session.agentId,
        });
        const repaired = await mcpSubmitPlan(db, session, "Repaired plan", {
          commandId: "plan-two",
          currentPlanId: first.planId,
        });
        expect(
          (
            await db
              .select()
              .from(plans)
              .where(and(eq(plans.taskId, f.child.taskId), eq(plans.isCurrent, true)))
          )[0],
        ).toMatchObject({ id: repaired.planId, approvalStatus: "pending" });
        if (failure === "capacity") {
          const rounds = await db
            .select()
            .from(validationRounds)
            .where(
              and(
                eq(validationRounds.taskId, f.child.taskId),
                eq(validationRounds.status, "running"),
              ),
            );
          expect(rounds).toHaveLength(1);
          const [pass] = await db
            .select()
            .from(validations)
            .where(
              and(eq(validations.planId, repaired.planId), eq(validations.purpose, "reverify")),
            );
          expect(pass).toMatchObject({
            status: "queued",
            validatorAgentId: f.a.agent.id,
            roundId: rounds[0]?.id,
            reservedRuntimeId: null,
          });
          expect(pass?.assignmentTodoId).not.toBeNull();
          expect(
            await db
              .select()
              .from(todos)
              .where(
                and(eq(todos.taskId, f.child.taskId), eq(todos.id, pass?.assignmentTodoId ?? "")),
              ),
          ).toMatchObject([{ targetAgentId: f.a.agent.id, completed: false }]);
          expect(await readTaskLifecycleState(db, f.child.taskId)).toMatchObject({
            phase: "plan",
            planGate: "validating",
          });
          expect(send).not.toHaveBeenCalled();
          expect((await promoteDeferredValidationPasses(db, f.a.agent.id)).promoted).toEqual([]);
          expect(
            (
              await db
                .select()
                .from(validations)
                .where(eq(validations.id, pass?.id ?? ""))
            )[0]?.status,
          ).toBe("queued");
          return;
        }
        expect(
          await db
            .select()
            .from(validationRounds)
            .where(
              and(
                eq(validationRounds.taskId, f.child.taskId),
                eq(validationRounds.status, "running"),
              ),
            ),
        ).toHaveLength(0);
        const state = await readTaskLifecycleState(db, f.child.taskId);
        expect(state).toMatchObject({
          phase: "plan",
          planGate: "awaiting_user",
        });
        const [pass] = await db
          .select()
          .from(validations)
          .where(and(eq(validations.planId, repaired.planId), eq(validations.purpose, "reverify")));
        expect(pass).toMatchObject({
          status: "unavailable",
          assignmentTodoId: null,
          validatorAgentId: failure === "missing" ? null : f.a.agent.id,
        });
        expect(
          await db
            .select()
            .from(todos)
            .where(and(eq(todos.taskId, f.child.taskId), eq(todos.targetAgentId, f.a.agent.id))),
        ).toHaveLength(0);
        if (!pass?.roundId) throw new Error("missing unavailable round");
        const gate = await validationTargetGateState(db, {
          taskId: f.child.taskId,
          roundId: pass.roundId,
          target: { targetKind: "plan", planId: repaired.planId },
        });
        expect(gate.blockingFindings).toHaveLength(1);
        await decideFinding(db, {
          findingId: finding.findingId,
          commandId: `reject-${failure}`,
          actor: { kind: "user", userId: f.goal.userId },
          decision: "reject",
          comment: "Accept this repair without the unavailable reviewer",
        });
        expect(
          (
            await validationTargetGateState(db, {
              taskId: f.child.taskId,
              roundId: pass.roundId,
              target: { targetKind: "plan", planId: repaired.planId },
            })
          ).blockingFindings,
        ).toHaveLength(0);
      } finally {
        send.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("keeps resolved MINOR findings advisory and only gates on a pending decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const result = await seedSubmittedResultV2(db, f.child.taskId);
      const old = await seedValidationRound(db, f.child, {
        target: { targetKind: "result", ...result },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: f.a.agent.id,
            requestedRoleId: f.a.roleId,
            requestedRoleSlug: f.a.roleName,
            requesterKind: "goalie",
            requesterTaskId: f.goal.taskId,
            purpose: "fresh",
            isReverification: false,
          },
        ],
      });
      const finding = await seedValidationFinding(db, f.child, {
        validationId: old.passes[0]?.id ?? "",
        severity: "MINOR",
        decision: "fixed",
        decisionStatus: "resolved",
      });
      const target = { kind: "result" as const, taskId: f.child.taskId, ...result };
      expect(await planPassesForTarget(db, target)).toHaveLength(0);
      const gate = () =>
        validationTargetGateState(db, {
          taskId: f.child.taskId,
          roundId: old.roundId,
          target: { targetKind: "result", attemptId: result.attemptId },
        });
      expect((await gate()).open).toBe(true);
      await db
        .update(validationFindings)
        .set({ decisionStatus: "pending" })
        .where(eq(validationFindings.id, finding.findingId));
      expect((await gate()).refusalCode).toBe("pending_decisions");
      // A MINOR dispute is between the coordinator and the validator, and it
      // is below the severity the gate blocks on, so acceptance reopens.
      await db
        .update(validationFindings)
        .set({ decisionStatus: "resolved", decision: "wont_fix" })
        .where(eq(validationFindings.id, finding.findingId));
      expect((await gate()).refusalCode).toBeNull();
      expect(await planPassesForTarget(db, target)).toHaveLength(0);
      // An owner answer is work the owner asked for: it re-verifies whatever
      // its severity.
      await db
        .update(validationFindings)
        .set({ decisionStatus: "resolved", decision: "answer" })
        .where(eq(validationFindings.id, finding.findingId));
      expect(await planPassesForTarget(db, target)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

type GoalFixture = Awaited<ReturnType<typeof fixture>>;
type Reviewer = GoalFixture["a"];

async function goalChild(db: TestDb, f: GoalFixture, taskNumber: number) {
  const child = await scaffoldTask(db, {
    accountId: f.goal.accountId,
    userId: f.goal.userId,
    taskNumber,
    taskSlug: `child-${String(taskNumber)}`,
    withWorker: false,
  });
  await updateTaskPolicy(db, child.taskId, {
    projectId: f.goal.projectId,
    goalTaskId: f.goal.taskId,
    relatedTaskId: f.goal.taskId,
    validationEffort: "off",
  });
  child.projectId = f.goal.projectId;
  return child;
}

/** Put reviewer A on a running goalie pass for another child. */
async function occupyReviewer(db: TestDb, f: GoalFixture) {
  const other = await goalChild(db, f, 3);
  const result = await seedSubmittedResultV2(db, other.taskId);
  const opened = await openRound(db, {
    target: { kind: "result", taskId: other.taskId, ...result },
    requester: f.requester,
    passes: [{ assignment: "Other child review" }],
  });
  const pass = opened.validations[0];
  if (pass?.status !== "running") throw new Error("busy pass did not start");
  expect(pass.validatorAgentId).toBe(f.a.agent.id);
  return pass;
}

/** A settled goalie review of the child by `members`, repaired, then re-verified. */
async function requestRepair(db: TestDb, f: GoalFixture, members: Reviewer[]) {
  const result = await seedSubmittedResultV2(db, f.child.taskId, { attemptNumber: 2 });
  const old = await seedValidationRound(db, f.child, {
    target: {
      targetKind: "result",
      resultId: result.resultId,
      attemptId: result.attemptIds[0] ?? result.attemptId,
    },
    status: "settled",
    passes: members.map((member) => ({
      kind: "result",
      status: "completed",
      validatorAgentId: member.agent.id,
      requestedRoleId: f.a.roleId,
      requestedRoleSlug: f.a.roleName,
      requesterKind: "goalie",
      requesterTaskId: f.goal.taskId,
      requestedByAgentId: f.goal.coordinator.id,
      purpose: "fresh",
      isReverification: false,
    })),
  });
  for (const pass of old.passes)
    await seedValidationFinding(db, f.child, {
      validationId: pass.id,
      severity: "MAJOR",
      decision: "answer",
      decisionStatus: "resolved",
    });
  const opened = await openPlannedReverification(db, {
    target: { kind: "result", taskId: f.child.taskId, ...result },
    commandId: "repair",
  });
  if (!opened) throw new Error("repair round did not open");
  const passes = await db.select().from(validations).where(eq(validations.roundId, opened.roundId));
  const repair = passes.find((pass) => pass.validatorAgentId === f.a.agent.id);
  if (!repair) throw new Error("repair pass missing");
  return { roundId: opened.roundId, passes, repair };
}

async function passRow(db: TestDb, id: string) {
  const [row] = await db.select().from(validations).where(eq(validations.id, id));
  return row;
}

async function assignmentInputs(db: TestDb, validationId: string) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.id, `validation:${validationId}:assignment`));
}

describe("goal repairs wait for their original reviewer", () => {
  it("queues the repair behind the reviewer's running pass and runs the sibling", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await occupyReviewer(db, f);
      const { roundId, passes, repair } = await requestRepair(db, f, [f.a, f.b]);
      expect(repair).toMatchObject({
        status: "queued",
        purpose: "reverify",
        validatorExecutionGeneration: 0,
        reservedRuntimeId: null,
      });
      const [todo] = await db
        .select()
        .from(todos)
        .where(eq(todos.id, repair.assignmentTodoId ?? ""));
      expect(todo).toMatchObject({ targetAgentId: f.a.agent.id, completed: false });
      expect(await assignmentInputs(db, repair.id)).toHaveLength(0);
      expect(passes.find((pass) => pass.validatorAgentId === f.b.agent.id)?.status).toBe("running");
      expect(passes.some((pass) => pass.status === "unavailable")).toBe(false);
      const [round] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, roundId));
      expect(round?.status).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts the queued repair when the reviewer completes its running pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const busy = await occupyReviewer(db, f);
      const { repair } = await requestRepair(db, f, [f.a]);
      await completeValidationPass(db, {
        validationId: busy.validationId,
        todoId: busy.todoId,
        senderAgentId: f.a.agent.id,
        senderWire: f.a.agent.wireName,
        commandId: "busy-done",
        summary: "Other child verified",
      });
      expect(await passRow(db, repair.id)).toMatchObject({
        status: "running",
        validatorExecutionGeneration: f.a.agent.executionGeneration,
      });
      const inputs = await assignmentInputs(db, repair.id);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.targetAgentId).toBe(f.a.agent.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles the queued repair unavailable when its reviewer is lost", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await occupyReviewer(db, f);
      const { roundId, repair } = await requestRepair(db, f, [f.a]);
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, f.a.agent.id));
      await failRunningValidationsForAgent(db, f.a.agent.id, f.a.agent.executionGeneration);
      await sweepDeferredValidationAdmissions(db);
      expect(await passRow(db, repair.id)).toMatchObject({
        status: "unavailable",
        unavailableCode: "validator_session_lost",
      });
      const [round] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, roundId));
      expect(round).toMatchObject({
        status: "cancelled",
        settlementReason: "original reviewers unavailable; repair findings remain open",
      });
      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `validation-round:${roundId}:settlement`));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.payload).toContain("unavailable");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues the repair while the reviewer's recycle stop is armed and runs it after confirmation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db
        .update(agents)
        .set({ validatorRecycleToken: "recycle", validatorRecycleStopConfirmedAt: null })
        .where(eq(agents.id, f.a.agent.id));
      const { repair } = await requestRepair(db, f, [f.a]);
      expect(repair.status).toBe("queued");
      expect((await promoteDeferredValidationPasses(db, f.a.agent.id)).promoted).toEqual([]);
      await db
        .update(agents)
        .set({ validatorRecycleStopConfirmedAt: new Date() })
        .where(eq(agents.id, f.a.agent.id));
      expect((await promoteDeferredValidationPasses(db, f.a.agent.id)).promoted).toEqual([
        repair.id,
      ]);
      expect((await passRow(db, repair.id))?.status).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("revives a recycled reviewer only once a goal slot frees", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, f.a.agent.id));
      const extra = await db
        .insert(agents)
        .values(
          [3, 4].map((index) => ({
            taskId: f.goal.taskId,
            roleId: f.a.roleId,
            state: "working" as const,
            agentConfig: { type: "claude" as const, model: "opus" },
            worktreePath: `/validator/extra_${String(index)}`,
            branchName: `unc/${f.goal.taskId}/extra_${String(index)}`,
            wireName: `extra_${String(index)}`,
            instanceIndex: index,
          })),
        )
        .returning();
      const live = async () => (await liveGoalAgentIds(db, f.goal.taskId)).length;
      expect(await live()).toBe(4);
      const { repair } = await requestRepair(db, f, [f.a]);
      expect(repair.status).toBe("queued");
      expect(await live()).toBe(4);
      await sweepDeferredValidationAdmissions(db);
      expect((await passRow(db, repair.id))?.status).toBe("queued");
      expect(await live()).toBe(4);
      await db
        .update(agents)
        .set({ shutdownRequestedAt: new Date() })
        .where(eq(agents.id, extra[0]?.id ?? 0));
      await sweepDeferredValidationAdmissions(db);
      expect((await passRow(db, repair.id))?.status).toBe("running");
      expect(await live()).toBeLessThanOrEqual(4);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the goalie's slot while the goalie is down, so a revival cannot take it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, f.a.agent.id));
      await db.insert(agents).values(
        [3, 4].map((index) => ({
          taskId: f.goal.taskId,
          roleId: f.a.roleId,
          state: "working" as const,
          agentConfig: { type: "claude" as const, model: "opus" },
          worktreePath: `/validator/extra_${String(index)}`,
          branchName: `unc/${f.goal.taskId}/extra_${String(index)}`,
          wireName: `extra_${String(index)}`,
          instanceIndex: index,
        })),
      );
      const { repair } = await requestRepair(db, f, [f.a]);
      expect(repair.status).toBe("queued");
      // The goalie errors with no spawn pending; its restart checks no cap.
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, f.goal.coordinator.id));
      await sweepDeferredValidationAdmissions(db);
      expect((await passRow(db, repair.id))?.status).toBe("queued");
      const held = await liveGoalAgentIds(db, f.goal.taskId);
      expect(held).toContain(f.goal.coordinator.id);
      expect(held).toHaveLength(4);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("completes the pass when the post-completion promotion dispatch fails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const busy = await occupyReviewer(db, f);
      const { repair } = await requestRepair(db, f, [f.a]);
      dispatchFault.agentId = f.a.agent.id;
      try {
        const done = await completeValidationPass(db, {
          validationId: busy.validationId,
          todoId: busy.todoId,
          senderAgentId: f.a.agent.id,
          senderWire: f.a.agent.wireName,
          commandId: "busy-done",
          summary: "Other child verified",
        });
        expect(done.validationId).toBe(busy.validationId);
      } finally {
        dispatchFault.agentId = null;
      }
      expect((await passRow(db, busy.validationId))?.status).toBe("completed");
      expect((await passRow(db, repair.id))?.status).toBe("running");
      expect(await assignmentInputs(db, repair.id)).toHaveLength(1);
      await sweepDeferredValidationAdmissions(db);
      expect((await passRow(db, repair.id))?.status).toBe("running");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manual own-goal pending Plan validation", () => {
  it("builds a role witness without an existing validator process", () => {
    const request = goalPlanValidationRequestFromSnapshot({
      planId: "p",
      coordinatorRoleId: "coord",
      validatorRoleId: "review",
      agents: [
        { id: 1, roleId: "former-coord", wireName: "coordinator", executionGeneration: 2 },
        { id: 2, roleId: "coord", wireName: "worker", executionGeneration: 9 },
      ],
    });
    expect(request).toEqual({
      kind: "goal_plan",
      target: { kind: "plan", planId: "p" },
      coordinator: { id: 1, executionGeneration: 2 },
      validatorRoleId: "review",
    });
    expect(goalPlanValidationRequestSchema.safeParse(request).success).toBe(true);
    expect(isGoalBackedReviewPass({ requesterKind: "user", taskId: "goal" }, "goal")).toBe(true);
    expect(isGoalBackedReviewPass({ requesterKind: "user", taskId: "regular" }, "regular")).toBe(
      false,
    );
  });
  it.each(["goalie", "browser"] as const)(
    "admits %s requests on the never-reviewed goal reviewer with no automatic gate",
    async (origin) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await scaffoldTask(db, {
          taskNumber: 1,
          taskSlug: "goal",
          taskStatus: "planning",
          requirePlanApproval: true,
          withWorker: false,
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal", validationEffort: "off" });
        const topology = await createValidatorTopology(db, goal, {
          freezeExecution: true,
          count: 1,
          defaultIndex: 0,
        });
        const reviewer = topology.validators[0];
        if (!reviewer) throw new Error("missing reviewer");
        const session = buildMcpSession(goal, "coordinator", {
          taskKind: "goal",
          isGoalie: true,
          scopeTaskId: goal.taskId,
        });
        const submitted = await mcpSubmitPlan(db, session, "Goal plan", {
          commandId: "own-plan",
          currentPlanId: null,
        });
        expect(
          await db.select().from(validationRounds).where(eq(validationRounds.taskId, goal.taskId)),
        ).toHaveLength(0);
        const authority = {
          origin,
          goalTaskId: goal.taskId,
          planId: submitted.planId,
          coordinator: {
            id: goal.coordinator.id,
            executionGeneration: session.executionGeneration,
          },
          ...(origin === "browser" ? { validatorRoleId: reviewer.roleId } : {}),
        };
        vi.spyOn(lifecycle, "assertForkConfigAvailable").mockResolvedValue(undefined);
        const result =
          origin === "goalie"
            ? await mcpRequestValidation(
                db,
                session,
                {
                  ref: await formatPlanRevisionRefById(db, {
                    projectId: goal.projectId,
                    projectSlug: session.projectSlug,
                    taskId: goal.taskId,
                    planId: submitted.planId,
                  }),
                  assignment: "Review scope and risks",
                },
                { commandId: "own-review" },
              ).then((opened) => ({ roundId: opened.round_id, deduped: false }))
            : await requestGoalPlanValidation(db, {
                authority,
                commandId: "own-review",
                requesterUserId: goal.userId,
                passes: [{ assignment: "Review scope and risks" }],
              });
        expect(result.deduped).toBe(false);
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.roundId, result.roundId));
        expect(pass).toMatchObject({
          taskId: goal.taskId,
          planId: submitted.planId,
          automatic: false,
          requesterKind: origin === "browser" ? "user" : "goalie",
        });
        expect(pass?.validatorAgentId).toBe(reviewer.agent.id);
        const retry = await requestGoalPlanValidation(db, {
          authority,
          commandId: "own-review",
          requesterUserId: origin === "browser" ? goal.userId : undefined,
          passes: [{ assignment: "Review scope and risks" }],
        });
        expect(retry.deduped).toBe(true);
        if (!pass?.validatorAgentId || !pass.assignmentTodoId)
          throw new Error("missing validator assignment");
        const [validator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, pass.validatorAgentId));
        if (!validator) throw new Error("missing validator");
        const runtimeId = ulid();
        await db.insert(runtimes).values({
          id: runtimeId,
          accountId: goal.accountId,
          assigneeUserId: goal.userId,
          name: "review runtime",
          apiKeyHash: "test",
          status: "disconnected",
        });
        await db
          .update(agents)
          .set({
            runtimeId,
            turnIncarnationId: randomUUID(),
            pid: 42,
            state: "idle",
            worktreePath: "/tmp/goal-review",
          })
          .where(eq(agents.id, validator.id));
        // The reviewer consumed its spawn before reporting a verdict.
        await db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(
            and(
              eq(taskEffects.taskId, goal.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
              eq(
                taskEffects.target,
                `${String(validator.id)}:${String(validator.executionGeneration)}`,
              ),
            ),
          );

        await completeValidationPass(db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: "Plan reviewed",
          senderAgentId: validator.id,
          senderWire: validator.wireName,
          commandId: "own-review-finish",
        });
        expect(await readTaskLifecycleState(db, goal.taskId)).toMatchObject({
          phase: "plan",
          planGate: "awaiting_user",
        });
        expect(await liveGoalAgentIds(db, goal.taskId)).not.toContain(validator.id);
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, `validation-round:${result.roundId}:settlement`));
        expect(notices).toHaveLength(1);
        expect(notices[0]?.targetAgentId).toBe(goal.coordinator.id);
        expect(notices[0]?.payload).toContain(
          "The goal Plan stays pending for the user's approval.",
        );
        expect(notices[0]?.payload).not.toContain("request_changes");
        const second = await requestGoalPlanValidation(db, {
          authority,
          commandId: "second-own-review",
          requesterUserId: origin === "browser" ? goal.userId : undefined,
          passes: [{ assignment: "Review again" }],
        });
        expect(second.roundId).not.toBe(result.roundId);
        await settleRoundIfTerminal(db, {
          validationId: second.validationId,
          status: "errored",
          summary: "reviewer failed",
        });
        expect(await readTaskLifecycleState(db, goal.taskId)).toMatchObject({ phase: "plan" });
        const third = await requestGoalPlanValidation(db, {
          authority,
          commandId: "third-own-review",
          requesterUserId: origin === "browser" ? goal.userId : undefined,
          passes: [{ assignment: "Review once more" }],
        });
        await settleRoundIfTerminal(db, {
          validationId: third.validationId,
          status: "cancelled",
          summary: "member cancelled",
        });
        expect(await readTaskLifecycleState(db, goal.taskId)).toMatchObject({ phase: "plan" });
        const count = (
          await db.select().from(validationRounds).where(eq(validationRounds.taskId, goal.taskId))
        ).length;
        const revised = await mcpSubmitPlan(db, session, "Revised goal plan", {
          commandId: "own-plan-revised",
          currentPlanId: submitted.planId,
        });
        expect(revised.approval_status).toBe("pending");
        expect(
          await db.select().from(validationRounds).where(eq(validationRounds.taskId, goal.taskId)),
        ).toHaveLength(count);

        await expect(
          requestGoalPlanValidation(db, {
            authority: {
              ...authority,
              planId: revised.planId,
              coordinator: { ...authority.coordinator, executionGeneration: 999 },
            },
            commandId: "stale-review",
            requesterUserId: origin === "browser" ? goal.userId : undefined,
            passes: [{ assignment: "Review" }],
          }),
        ).rejects.toThrow("stale");
      } finally {
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

it("lets the goalie triage its own Plan findings and resubmit", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const goal = await scaffoldTask(db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      withWorker: false,
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal", validationEffort: "off" });
    const topology = await createValidatorTopology(db, goal, {
      freezeExecution: true,
      count: 1,
      defaultIndex: 0,
    });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("missing reviewer");
    const session = buildMcpSession(goal, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: goal.taskId,
    });
    const submitted = await mcpSubmitPlan(db, session, "Goal plan", {
      commandId: "triage-goal-plan",
      currentPlanId: null,
    });
    const round = await seedValidationRound(db, goal, {
      target: { targetKind: "plan", planId: submitted.planId },
      status: "settled",
      passes: [
        {
          kind: "plan",
          status: "completed",
          purpose: "fresh",
          isReverification: false,
          validatorAgentId: reviewer.agent.id,
          requestedRoleId: reviewer.roleId,
          requestedRoleSlug: reviewer.roleName,
          requesterKind: "goalie",
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        },
      ],
    });
    const pass = round.passes[0];
    if (!pass) throw new Error("missing own Plan pass");
    const { findingId } = await seedValidationFinding(db, goal, {
      validationId: pass.id,
      severity: "MINOR",
      decision: "fix",
    });
    const ref = formatValidationFindingRef(goal.projectSlug, pass.number, 1);
    const revise = () =>
      mcpSubmitPlan(db, session, "Revised goal plan", {
        commandId: "triage-goal-plan-revised",
        currentPlanId: submitted.planId,
      });

    await expect(revise()).rejects.toThrow(`submit_plan_undecided_findings:${ref}`);
    await expect(
      mcpFindingDecision(
        db,
        session,
        { ref, decision: "answer", answer: "Keep it" },
        { commandId: "own-answer" },
      ),
    ).rejects.toThrow("own goal Plan: record fixed, wont_fix or needs_decision");
    await expect(
      mcpFindingDecision(
        db,
        session,
        { ref, decision: "wont_fix" },
        { commandId: "own-wont-fix-bare" },
      ),
    ).rejects.toThrow("wont_fix requires text");

    const decided = await mcpFindingDecision(
      db,
      session,
      { ref, decision: "fixed", comment: "The revision covers it." },
      { commandId: "own-fixed" },
    );
    expect(decided).toEqual({ ok: true, validationId: pass.id, ownGoalFinding: true });
    expect(
      await db.select().from(findingDecisions).where(eq(findingDecisions.findingId, findingId)),
    ).toMatchObject([
      { decision: "fixed", actorKind: "coordinator", actorAgentId: goal.coordinator.id },
    ]);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, "finding-decision:own-fixed")),
    ).toHaveLength(0);
    expect((await revise()).approval_status).toBe("pending");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("queues a browser own-goal Plan repair on its original recycling reviewer", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const goal = await scaffoldTask(db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      withWorker: false,
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal", validationEffort: "off" });
    const topology = await createValidatorTopology(db, goal, {
      freezeExecution: true,
      count: 1,
      defaultIndex: 0,
      sessionIds: ["OWN-ORIGINAL"],
    });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("missing reviewer");
    const session = buildMcpSession(goal, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: goal.taskId,
    });
    const submitted = await mcpSubmitPlan(db, session, "Goal plan", {
      commandId: "repair-goal-plan",
      currentPlanId: null,
    });
    const old = await seedValidationRound(db, goal, {
      target: { targetKind: "plan", planId: submitted.planId },
      status: "settled",
      passes: [
        {
          kind: "plan",
          status: "completed",
          purpose: "fresh",
          isReverification: false,
          validatorAgentId: reviewer.agent.id,
          requestedRoleId: reviewer.roleId,
          requestedRoleSlug: reviewer.roleName,
          requesterKind: "user",
          requesterUserId: goal.userId,
          requesterTaskId: goal.taskId,
        },
      ],
    });
    const source = old.passes[0];
    if (!source) throw new Error("missing source pass");
    await seedValidationFinding(db, goal, {
      validationId: source.id,
      severity: "MAJOR",
      decision: "fix",
      decisionStatus: "resolved",
    });
    await db
      .update(agents)
      .set({ validatorRecycleToken: "own-original-stop", validatorRecycleStopConfirmedAt: null })
      .where(eq(agents.id, reviewer.agent.id));
    const opened = await requestGoalPlanValidation(db, {
      authority: {
        origin: "browser",
        goalTaskId: goal.taskId,
        planId: submitted.planId,
        coordinator: { id: goal.coordinator.id, executionGeneration: session.executionGeneration },
        validatorRoleId: reviewer.roleId,
      },
      requesterUserId: goal.userId,
      commandId: "own-original-repair",
      passes: [{ assignment: "Verify the repair" }],
    });
    const [repair] = await db
      .select()
      .from(validations)
      .where(eq(validations.id, opened.validationId));
    expect(repair).toMatchObject({
      status: "queued",
      purpose: "reverify",
      validatorAgentId: reviewer.agent.id,
      requesterKind: "user",
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("durable loss of a borrowed reviewer", () => {
  async function reservedPass(db: TestDb, kind: "plan" | "result") {
    const f = await fixture(db, kind === "plan");
    const target =
      kind === "plan"
        ? {
            kind: "plan" as const,
            taskId: f.child.taskId,
            planId: (
              await mcpSubmitPlan(
                db,
                buildMcpSession(f.child, "coordinator", { requirePlanApproval: true }),
                "Plan to review",
                { commandId: "loss-plan", currentPlanId: null },
              )
            ).planId,
          }
        : {
            kind: "result" as const,
            taskId: f.child.taskId,
            ...(await seedSubmittedResultV2(db, f.child.taskId)),
          };
    const round = await openRound(db, {
      target,
      requester: f.requester,
      passes: [{ assignment: "Review" }],
    });
    const pass = round.validations[0];
    if (!pass) throw new Error("missing borrowed pass");
    expect(pass.status).toBe("running");
    expect(pass.validatorAgentId).toBe(f.a.agent.id);
    const { runtimeId } = await createTestRuntime(db, { accountId: f.goal.accountId });
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, f.a.agent.id));
    await db
      .update(validations)
      .set({ reservedRuntimeId: runtimeId })
      .where(eq(validations.id, pass.validationId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.a.agent.id));
    if (!agent) throw new Error("missing reviewer");
    return { ...f, agent, runtimeId, passId: pass.validationId, roundId: round.roundId };
  }

  async function reservationCount(db: TestDb, runtimeId: string) {
    return (
      await db.execute<{ count: number }>(
        sql`SELECT ${runtimeReservationCountSql({ runtimeId, dbNow: new Date() })} AS count`,
      )
    ).rows[0]?.count;
  }

  async function retirementRepairs(db: TestDb, taskId: string) {
    return (await db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId))).filter(
      (effect) => effect.originKey.startsWith("validator_restart_loss:retire:"),
    );
  }

  it.each(["plan", "result"] as const)(
    "clears and wakes the runtime reservation on %s loss",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await reservedPass(db, kind);
        expect(await reservationCount(db, f.runtimeId)).toBe(1);
        await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.runtimeId));
        await failRunningValidationsForAgent(db, f.agent.id, f.agent.executionGeneration);
        expect(await passRow(db, f.passId)).toMatchObject({
          status: kind === "plan" ? "unavailable" : "errored",
          reservedRuntimeId: null,
        });
        expect((await passRow(db, f.passId))?.completedAt).toBeInstanceOf(Date);
        expect(await reservationCount(db, f.runtimeId)).toBe(0);
        expect(
          await db
            .select()
            .from(schedulerWakeups)
            .where(eq(schedulerWakeups.runtimeId, f.runtimeId)),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    "permanent refusal",
    "closed with PID",
    "closed without PID",
    "direct stop ACK loss",
  ] as const)(
    "retries only the captured pass after a same-generation Start: %s",
    async (producer) => {
      const { db, pglite } = await createTestDatabase();
      const loss = vi.spyOn(validationModule, "failRunningValidationsForAgent");
      const send = checkedSpyOn(
        await import("@/server/runtime/commands"),
        "sendRuntimeCommand",
      ).mockImplementation(acceptRuntimeCommand);
      try {
        const f = await reservedPass(db, "plan");
        await connectTestRuntime(db, f.runtimeId);
        const direct = producer === "direct stop ACK loss";
        const closed = producer.startsWith("closed");
        if (closed) {
          await db.transaction((tx) =>
            runGuardedTerminalCommand(tx, {
              taskId: f.goal.taskId,
              commandId: "close-before-drop",
              ingress: "scheduler",
              actionOwner: { ownerKind: "task", ownerId: null },
              proposal: {
                type: "close",
                fromPhase: "execute",
                closure: { outcome: "error", cause: "runtime" },
              },
            }),
          );
        }
        await db
          .update(agents)
          .set({
            validatorRecycleToken: null,
            intentionalStopAt: null,
            shutdownRequestedAt: null,
            state: direct ? "working" : "errored",
            errorType: producer === "permanent refusal" ? "nudge_loop" : null,
            retryNotBefore: direct ? null : new Date(0),
            pid: producer === "closed without PID" ? null : 123,
          })
          .where(eq(agents.id, f.agent.id));
        if (closed) expect((await readTaskLifecycleState(db, f.goal.taskId))?.phase).toBe("closed");
        const nextId = ulid();
        loss.mockImplementationOnce(async () => {
          // The process has exited. Start revives an error-closed owner and commits
          // before the loss retry; hold its separate runtime dispatch.
          await db
            .update(agents)
            .set({ state: "unknown", pid: null })
            .where(eq(agents.id, f.agent.id));
          await deferredPostCommitWork.run([], () =>
            requestBrowserAgentRespawn(db, {
              projectId: f.goal.projectId,
              taskId: f.goal.taskId,
              agentId: f.agent.id,
              userId: f.goal.userId,
              commandId: "successor-start",
            }),
          );
          const [successor] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
          expect(successor?.executionGeneration).toBe(f.agent.executionGeneration);
          await db.insert(validations).values({
            id: nextId,
            projectId: f.goal.projectId,
            taskId: f.goal.taskId,
            number: 9001,
            kind: "result",
            status: "running",
            validatorAgentId: f.agent.id,
            validatorExecutionGeneration: f.agent.executionGeneration,
          });
          throw new Error("transient loss settlement failure");
        });
        if (direct) {
          send.mockRejectedValueOnce(new Error("stop ACK lost"));
          await expect(mcpStopAgent(db, f.session, f.agent.wireName)).rejects.toThrow(
            "stop ACK lost",
          );
        } else {
          await resumeRetryParkedAgent(db, { agentId: f.agent.id });
        }
        const prefix = direct ? "direct-stop:" : "retry-drop:";
        const repair = (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.goal.taskId))
        ).find((row) => row.originKey.startsWith(`validator_restart_loss:${prefix}`));
        expect(repair).toMatchObject({
          state: "pending",
          payload: { validatorRestartLoss: { validationIds: [f.passId] } },
        });
        if (!repair) throw new Error("expected captured loss");
        expect(loss).toHaveBeenCalledTimes(1);
        await runEffectSweep(db, {
          effectIds: [repair.id],
          limit: 1,
          now: await effectRetryClock(db, { effectIds: [repair.id] }),
        });
        expect(await passRow(db, f.passId)).toMatchObject({ status: "unavailable" });
        expect(await passRow(db, nextId)).toMatchObject({ status: "running" });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id)))[0]?.state,
        ).toBe("succeeded");
      } finally {
        send.mockRestore();
        loss.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retries the exact retirement capture after a failed first dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    const loss = vi
      .spyOn(validationModule, "failRunningValidationsForAgent")
      .mockRejectedValueOnce(new Error("loss repair temporarily unavailable"));
    try {
      const f = await reservedPass(db, "plan");
      expect(await reservationCount(db, f.runtimeId)).toBe(1);
      await retireAgent(db, f.agent, { reason: "retire reviewer", source: "system" });
      const repairs = await retirementRepairs(db, f.goal.taskId);
      expect(repairs).toHaveLength(1);
      const [repair] = repairs;
      if (!repair) throw new Error("missing retirement repair");
      expect(repair).toMatchObject({
        state: "pending",
        payload: {
          validatorRestartLoss: {
            mode: "retirement",
            validationIds: [f.passId],
            witness: {
              runtimeId: f.agent.runtimeId,
              spawnIncarnationId: f.agent.turnIncarnationId,
            },
          },
        },
      });
      expect(await passRow(db, f.passId)).toMatchObject({
        status: "running",
        reservedRuntimeId: f.runtimeId,
      });
      expect(await reservationCount(db, f.runtimeId)).toBe(1);
      await runEffectSweep(db, {
        effectIds: [repair.id],
        limit: 1,
        now: await effectRetryClock(db, { effectIds: [repair.id] }),
      });
      expect(await passRow(db, f.passId)).toMatchObject({
        status: "unavailable",
        reservedRuntimeId: null,
      });
      expect(await reservationCount(db, f.runtimeId)).toBe(0);
      expect(await retirementRepairs(db, f.goal.taskId)).toMatchObject([
        { id: repair.id, state: "succeeded", payload: repair.payload },
      ]);
      expect(
        (await db.select().from(validationRounds).where(eq(validationRounds.id, f.roundId)))[0]
          ?.status,
      ).not.toBe("running");
    } finally {
      loss.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("persists an empty retirement witness and settles it without a loss scan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.a.agent.id));
      if (!agent) throw new Error("missing reviewer");
      await retireAgent(db, agent, { reason: "retire reviewer", source: "system" });
      expect(await retirementRepairs(db, f.goal.taskId)).toMatchObject([
        {
          state: "succeeded",
          payload: {
            validatorRestartLoss: {
              mode: "retirement",
              validationIds: [],
              witness: { runtimeId: agent.runtimeId, spawnIncarnationId: agent.turnIncarnationId },
            },
          },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retires a non-validator without a retirement loss witness", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.goal.coordinator.id));
      if (!agent) throw new Error("missing coordinator");
      await retireAgent(db, agent, { reason: "retire coordinator", source: "system" });
      expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]).toMatchObject({
        state: "unknown",
        pid: null,
        stopReason: "retired",
      });
      expect(await retirementRepairs(db, f.goal.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a retired reviewer's reserved pass after its role is unmarked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await reservedPass(db, "plan");
      expect(await reservationCount(db, f.runtimeId)).toBe(1);
      await db.update(roles).set({ isValidator: false }).where(eq(roles.id, f.agent.roleId));
      await retireAgent(db, f.agent, { reason: "retire reviewer", source: "system" });
      expect(await retirementRepairs(db, f.goal.taskId)).toMatchObject([
        {
          state: "succeeded",
          payload: {
            validatorRestartLoss: {
              mode: "retirement",
              validationIds: [f.passId],
              witness: {
                runtimeId: f.agent.runtimeId,
                spawnIncarnationId: f.agent.turnIncarnationId,
              },
            },
          },
        },
      ]);
      expect(await passRow(db, f.passId)).toMatchObject({
        status: "unavailable",
        reservedRuntimeId: null,
      });
      expect(await reservationCount(db, f.runtimeId)).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles an exact retirement capture after the goal closes and reopens", async () => {
    const { db, pglite } = await createTestDatabase();
    const loss = vi
      .spyOn(validationModule, "failRunningValidationsForAgent")
      .mockRejectedValueOnce(new Error("defer retirement loss"));
    try {
      const f = await reservedPass(db, "plan");
      await retireAgent(db, f.agent, { reason: "retire reviewer", source: "system" });
      const [repair] = await retirementRepairs(db, f.goal.taskId);
      if (!repair) throw new Error("retirement capture missing");
      expect(repair.state).toBe("pending");
      await db.transaction(async (tx) => {
        await runGuardedTerminalCommand(tx, {
          taskId: f.goal.taskId,
          commandId: "retirement-owner-error",
          ingress: "scheduler",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: {
            type: "close",
            fromPhase: "execute",
            closure: { outcome: "error", cause: "runtime" },
          },
        });
      });
      await db.transaction(async (tx) => {
        const [goal] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, f.goal.taskId))
          .for("update");
        if (!goal) throw new Error("missing goal");
        expect(
          await reviveFailedTaskInTransaction(tx, goal, { userId: f.goal.userId, source: "user" }),
        ).toBe("reopened");
      });
      expect((await readTaskLifecycleState(db, f.goal.taskId))?.cycle).toBe(repair.originCycle + 1);
      expect(await passRow(db, f.passId)).toMatchObject({ status: "running" });
      await runEffectSweep(db, {
        effectIds: [repair.id],
        limit: 1,
        now: await effectRetryClock(db, { effectIds: [repair.id] }),
      });
      expect(await passRow(db, f.passId)).toMatchObject({
        status: "unavailable",
        reservedRuntimeId: null,
      });
      expect(await reservationCount(db, f.runtimeId)).toBe(0);
      expect(await retirementRepairs(db, f.goal.taskId)).toMatchObject([
        { id: repair.id, state: "succeeded", payload: repair.payload },
      ]);
    } finally {
      loss.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls the retirement witness back with its agent claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await reservedPass(db, "result");
      let inspected = false;
      const rolledBack = rollbackBeforeCommit(db, async (tx) => {
        const rows = await tx
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, f.goal.taskId));
        const witness = rows.find((effect) =>
          effect.originKey.startsWith("validator_restart_loss:retire:"),
        );
        if (!witness) return false;
        inspected = true;
        expect(witness.payload).toMatchObject({
          validatorRestartLoss: { validationIds: [f.passId] },
        });
        expect(
          (await tx.select().from(agents).where(eq(agents.id, f.agent.id)))[0]?.intentionalStopAt,
        ).toBeInstanceOf(Date);
        return true;
      });
      await expect(
        retireAgent(rolledBack, f.agent, { reason: "retire reviewer", source: "system" }),
      ).rejects.toThrow("producer rollback");
      expect(inspected).toBe(true);
      expect(await retirementRepairs(db, f.goal.taskId)).toHaveLength(0);
      expect(
        (await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0]?.intentionalStopAt,
      ).toEqual(f.agent.intentionalStopAt);
      expect(await passRow(db, f.passId)).toMatchObject({
        status: "running",
        reservedRuntimeId: f.runtimeId,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
