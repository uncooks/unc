import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  agents,
  plans,
  tasks,
  ownerNotificationIntents,
  pendingAgentInputs,
  roles,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { resolveValidationState } from "@/server/engine/task-views";
import * as lifecycle from "@/server/engine/lifecycle";
import { requestValidation } from "@/server/engine/validation";
import { resolveBrowserValidationGate } from "@/server/engine/browser-validation-gate";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy, createValidatorTopology } from "../helpers/fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.spyOn(lifecycle, "assertForkConfigAvailable").mockResolvedValue(undefined);
});

afterEach(() => vi.restoreAllMocks());

type Database = Awaited<ReturnType<typeof createTestDatabase>>;
type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function ctx(db: Database["db"], scaffold: Scaffold) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "plan-validation-decision-test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function fixture(db: Database["db"]) {
  const scaffold = await scaffoldTask(db, {
    taskStatus: "planning",
    requirePlanApproval: true,
    coordinatorState: "unknown",
  });
  if (!scaffold.worker) throw new Error("validator worker missing");
  await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
  const planId = ulid();
  await installExactCurrentPlanSnapshot(db, {
    planId,
    taskId: scaffold.taskId,
    content: "Plan with a live validation round.",
  });
  const historical = await seedValidationRound(db, scaffold, {
    target: { targetKind: "plan", planId },
    status: "settled",
    passes: [
      {
        kind: "plan",
        status: "completed",
        validatorAgentId: scaffold.worker.id,
        requestedRoleId: scaffold.workerRoleId,
        requestedRoleSlug: "validator",
        purpose: "fresh",
        isReverification: false,
        requesterKind: "system",
      },
    ],
  });
  const historicalPass = historical.passes[0];
  if (!historicalPass) throw new Error("historical pass missing");
  const requested = await requestValidation(db, { taskId: scaffold.taskId, kind: "plan" });
  const [livePass] = await db
    .select()
    .from(validations)
    .where(eq(validations.id, requested.validationId))
    .limit(1);
  if (!livePass?.roundId) throw new Error("live round missing");
  return {
    scaffold,
    planId,
    livePass: { ...livePass, roundId: livePass.roundId },
    historicalPass,
  };
}

async function pendingFinding(
  db: Database["db"],
  value: Awaited<ReturnType<typeof fixture>>,
  input: { validationId: string; title: string; reverifyValidationId?: string },
) {
  const seeded = await seedValidationFinding(db, value.scaffold, {
    validationId: input.validationId,
    reverifyValidationId: input.reverifyValidationId,
    title: input.title,
    decisionStatus: "pending",
    decisions: [
      {
        decision: "needs_decision",
        actorKind: "validator",
        actorAgentId: value.scaffold.worker?.id,
        comment: "Owner decision required.",
      },
    ],
  });
  const decisionId = seeded.decisionIds[0];
  if (!decisionId) throw new Error("finding decision missing");
  const payload = {
    projectId: value.scaffold.projectId,
    taskId: value.scaffold.taskId,
    findingId: seeded.findingId,
    decisionId,
    decision: "needs_decision" as const,
    actorAgentId: value.scaffold.coordinator.id,
  };
  await db.insert(ownerNotificationIntents).values({
    id: ulid(),
    ...payload,
    payload,
  });
  await db.insert(pendingAgentInputs).values({
    id: ulid(),
    taskId: value.scaffold.taskId,
    targetAgentId: value.scaffold.coordinator.id,
    payload: `Decide ${seeded.findingId}`,
    kind: "review_notice",
    refId: `finding-decision:${decisionId}`,
    notificationId: `finding-decision:${decisionId}`,
  });
  return { ...seeded, decisionId };
}

describe("Plan decisions with a live exact validation round", () => {
  it("rejects the Plan, closes exact and reverify-linked owners, and preserves outside findings", async () => {
    const database = await createTestDatabase();
    try {
      const value = await fixture(database.db);
      const direct = await pendingFinding(database.db, value, {
        validationId: value.livePass.id,
        title: "Direct live finding",
      });
      const reverify = await pendingFinding(database.db, value, {
        validationId: value.historicalPass.id,
        reverifyValidationId: value.livePass.id,
        title: "Finding linked to the live reverify pass",
      });
      const outside = await pendingFinding(database.db, value, {
        validationId: value.historicalPass.id,
        title: "Outside finding remains owned",
      });
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, value.scaffold));
      // The outside decision closes the approval gate. The browser still gets the
      // exact Reject owner, because a rejection has no findings gate.
      expect(
        await resolveBrowserValidationGate(database.db, {
          taskId: value.scaffold.taskId,
          target: { targetKind: "plan", planId: value.planId },
        }),
      ).toMatchObject({
        postCancellation: {
          open: false,
          refusalCode: "pending_decisions",
          availableActions: [{ kind: "reject_plan", ownerKind: "plan", ownerId: value.planId }],
        },
      });

      await expect(
        caller.rejectPlan({
          projectId: value.scaffold.projectId,
          taskId: value.scaffold.taskId,
          feedback: "Reject with a stale validation witness.",
          action: {
            kind: "reject_plan",
            ownerKind: "plan",
            ownerId: value.planId,
          },
          commandId: ulid(),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      await expect(
        caller.rejectPlan({
          projectId: value.scaffold.projectId,
          taskId: value.scaffold.taskId,
          feedback: "Reject despite the unfinished validation.",
          validationRoundId: value.livePass.roundId,
          action: {
            kind: "reject_plan",
            ownerKind: "plan",
            ownerId: value.planId,
          },
          commandId: ulid(),
        }),
      ).resolves.toEqual({
        ok: true,
        commandOutcome: {
          commandId: expect.any(String) as string,
          kind: "rejectPlan",
          settleBy: "event",
          replayed: false,
          state: "accepted",
          eventId: expect.any(String) as string,
          committedVersion: expect.any(Number) as number,
        },
      });

      const findings = await database.db
        .select()
        .from(validationFindings)
        .where(
          inArray(validationFindings.id, [direct.findingId, reverify.findingId, outside.findingId]),
        );
      expect(findings.find((finding) => finding.id === direct.findingId)).toMatchObject({
        status: "closed",
        closedReason: "cancelled",
        decisionStatus: "resolved",
      });
      expect(findings.find((finding) => finding.id === reverify.findingId)).toMatchObject({
        status: "closed",
        closedReason: "cancelled",
        decisionStatus: "resolved",
      });
      expect(findings.find((finding) => finding.id === outside.findingId)).toMatchObject({
        status: "open",
        decisionStatus: "pending",
      });
      expect(
        await database.db
          .select()
          .from(pendingAgentInputs)
          .where(
            inArray(pendingAgentInputs.notificationId, [
              `finding-decision:${direct.decisionId}`,
              `finding-decision:${reverify.decisionId}`,
            ]),
          ),
      ).toHaveLength(0);
      expect(
        await database.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `finding-decision:${outside.decisionId}`)),
      ).toHaveLength(1);
      expect(
        await database.db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(
              pendingAgentInputs.notificationId,
              `validation-round:${value.livePass.roundId}:cancellation-settlement`,
            ),
          ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("reports the post-cancellation refusal and rolls approval back when an outside blocker remains", async () => {
    const database = await createTestDatabase();
    try {
      const value = await fixture(database.db);
      await pendingFinding(database.db, value, {
        validationId: value.livePass.id,
        title: "Finding cancellation would close",
      });
      const outside = await pendingFinding(database.db, value, {
        validationId: value.historicalPass.id,
        title: "Outside finding blocks approval",
      });
      const caller = taskOrchestrationRouter.createCaller(ctx(database.db, value.scaffold));

      const gate = await resolveBrowserValidationGate(database.db, {
        taskId: value.scaffold.taskId,
        target: { targetKind: "plan", planId: value.planId },
      });
      expect(gate).toMatchObject({
        roundId: value.livePass.roundId,
        open: false,
        postCancellation: {
          roundId: value.livePass.roundId,
          open: false,
          refusalCode: "pending_decisions",
          // Rejection has no findings gate, so it stays available for the live round.
          availableActions: [{ kind: "reject_plan", ownerKind: "plan", ownerId: value.planId }],
        },
      });

      await expect(
        caller.approvePlan({
          projectId: value.scaffold.projectId,
          taskId: value.scaffold.taskId,
          validationRoundId: value.livePass.roundId,
          action: {
            kind: "approve_plan",
            ownerKind: "plan",
            ownerId: value.planId,
          },
          commandId: ulid(),
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "Resolve the pending finding decisions before you can approve this plan.",
      });
      expect(
        (
          await database.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.livePass.roundId))
        )[0]?.status,
      ).toBe("running");
      expect(
        (
          await database.db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, outside.findingId))
        )[0]?.status,
      ).toBe("open");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });
});

describe("browser own-goal Plan validation", () => {
  async function goalFixture(db: Database["db"]) {
    const goal = await scaffoldTask(db, {
      taskStatus: "planning",
      requirePlanApproval: true,
      withWorker: false,
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal", validationEffort: "off" });
    const topology = await createValidatorTopology(db, goal, { count: 2, defaultIndex: 0 });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("missing default reviewer");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(db, {
      taskId: goal.taskId,
      planId,
      content: "Goal Plan",
    });
    const request = {
      kind: "goal_plan" as const,
      target: { kind: "plan" as const, planId },
      coordinator: { id: goal.coordinator.id, executionGeneration: 0 },
      validatorRoleId: reviewer.roleId,
    };
    const input = {
      projectId: goal.projectId,
      taskId: goal.taskId,
      kind: "plan" as const,
      commandId: ulid(),
      request,
    };
    return {
      goal,
      planId,
      input,
      topology,
      caller: taskOrchestrationRouter.createCaller(ctx(db, goal)),
    };
  }

  it("admits effort-off manual review, records user audit and replays the exact command", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await goalFixture(db);
      const [goalRow] = await db.select().from(tasks).where(eq(tasks.id, f.goal.taskId));
      if (!goalRow) throw new Error("missing goal row");
      expect(await resolveValidationState(db, goalRow)).toMatchObject({
        hasValidator: false,
        defaultValidatorRoleId: null,
        goalPlanValidatorRoleId: f.input.request.validatorRoleId,
      });
      const opened = await f.caller.requestValidation(f.input);
      expect(opened).toMatchObject({ ok: true, deduped: false });
      expect(await f.caller.requestValidation(f.input)).toMatchObject({
        validationId: opened.validationId,
        deduped: true,
      });
      await expect(
        f.caller.requestValidation({
          ...f.input,
          request: {
            ...f.input.request,
            validatorRoleId: f.topology.validators[1]?.roleId ?? "other-role",
          },
        }),
      ).rejects.toThrow("validation command identity conflicts");
      const [pass] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, opened.validationId));
      expect(pass).toMatchObject({
        requesterKind: "user",
        requesterUserId: f.goal.userId,
        requesterTaskId: f.goal.taskId,
        requestedByAgentId: null,
        automatic: false,
        planId: f.planId,
        requestedRoleId: f.input.request.validatorRoleId,
      });
      expect(
        await db.select().from(validationRounds).where(eq(validationRounds.taskId, f.goal.taskId)),
      ).toHaveLength(1);
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, f.goal.taskId)))[0]?.validationEffort,
      ).toBe("off");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["generation", "role", "approved", "superseded", "result", "regular witness"])(
    "refuses %s without provisioning or round writes",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await goalFixture(db);
        if (change === "generation")
          await db
            .update(agents)
            .set({ executionGeneration: 1 })
            .where(eq(agents.id, f.goal.coordinator.id));
        if (change === "role")
          f.input.request.validatorRoleId = f.topology.validators[1]?.roleId ?? "missing";
        if (change === "approved")
          await db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, f.planId));
        if (change === "superseded")
          await db.update(plans).set({ isCurrent: false }).where(eq(plans.id, f.planId));
        const before = await db.select().from(agents).where(eq(agents.taskId, f.goal.taskId));
        const input =
          change === "result"
            ? { ...f.input, kind: "result" as const }
            : change === "regular witness"
              ? {
                  ...f.input,
                  request: {
                    target: f.input.request.target,
                    coordinator: f.input.request.coordinator,
                    validatorRoleId: before[1]?.roleId ?? "missing-role",
                  },
                }
              : f.input;
        await expect(f.caller.requestValidation(input)).rejects.toThrow(
          change === "generation"
            ? "rendered goal Plan authority is stale"
            : change === "role"
              ? "rendered goal validator role is stale"
              : change === "result" || change === "regular witness"
                ? "exact pending Plan witness"
                : "current and pending",
        );
        expect(
          await db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.taskId, f.goal.taskId)),
        ).toEqual([]);
        expect(
          await db.select().from(validations).where(eq(validations.taskId, f.goal.taskId)),
        ).toEqual([]);
        expect(await db.select().from(agents).where(eq(agents.taskId, f.goal.taskId))).toEqual(
          before,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
