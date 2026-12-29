import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { handleTaskQuiescence } from "@/server/engine/review";
import { mcpSubmitPlan, recordPlanApproval, releaseApprovedPlan } from "@/server/engine/plan";
import { requestTaskReplanning } from "@/server/engine/replanning";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * The findings reminder must stay quiet while recently assigned repairs
 * are still in flight.
 *
 * Driven through the helper export with the runtime connection and
 * `sendRuntimeCommand` mocked, the way `quiescence-nudges.test.ts` does it, so
 * the helper runs end to end and its `SystemInput` rows are observable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  findingDecisions,
  pendingAgentInputs,
  plans,
  resultAttempts,
  taskResults,
  tasks,
  todos,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { resolveTaskState } from "@/server/task-state/resolve";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  updateTaskPolicy,
} from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedSubmittedResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  reopenFindingWithOwnerComment,
  seedDeliveredResultValidationRound,
  seedReportedFinding,
  seedSettledRoundFinding,
  seedValidationFinding,
  type DeliveredValidationRoundFixture,
  type SeedValidationFindingInput,
} from "../helpers/validation-v2-schema";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn(() => null),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { maybeFireUnaddressedValidationFindingsNudge } from "@/server/engine/quiescence-nudges";

beforeEach(() => {
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(authorityForRuntime).mockReturnValue(null);
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

const MINUTE = 60_000;

type RoundFixture = DeliveredValidationRoundFixture;

const seedDeliveredRound = (db: TestDb, passes = 1): Promise<RoundFixture> =>
  seedDeliveredResultValidationRound(db, { passes });

const seedOpenFinding = (
  db: TestDb,
  fixture: RoundFixture,
  over: Partial<SeedValidationFindingInput> = {},
): Promise<string> => seedReportedFinding(db, fixture, over);

/** An assignment the coordinator handed to its worker, open unless finished. */
async function seedAssignment(
  db: TestDb,
  fixture: RoundFixture,
  opts: { seq: number; createdAt: Date; content?: string },
): Promise<string> {
  const worker = fixture.scaffold.worker;
  if (!worker) throw new Error("worker fixture missing");
  const id = ulid();
  await db.insert(todos).values({
    id,
    taskId: fixture.scaffold.taskId,
    seq: opts.seq,
    content: opts.content ?? "Fix finding 1",
    createdByAgentId: fixture.coordinator.id,
    kind: "assignment",
    targetType: "agent",
    targetAgentId: worker.id,
    createdAt: opts.createdAt,
  });
  return id;
}

async function finishAssignment(db: TestDb, todoId: string): Promise<void> {
  await db
    .update(todos)
    .set({ completed: true, completedAt: new Date(), resolution: "done" })
    .where(eq(todos.id, todoId));
}

function findNudges(db: TestDb, taskId: string): Promise<{ id: string }[]> {
  return db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "SystemInput"),
        sql`${events.payload}->>'kind' IN ('plan_validation_findings_nudge', 'result_validation_findings_nudge')`,
      ),
    );
}

describe("maybeFireUnaddressedValidationFindingsNudge", () => {
  it.each([
    ["plan", false, "MAJOR"],
    ["result", false, "MAJOR"],
    ["plan", true, "MAJOR"],
    ["result", true, "MAJOR"],
    ["plan", false, "MINOR"],
    ["result", false, "MINOR"],
    ["plan", true, "MINOR"],
  ] as const)(
    "delivers the %s reminder once to an idle coordinator without interrupting (retained: %s, %s)",
    async (kind, retained, severity) => {
      const { db, pglite } = await createTestDatabase();
      try {
        let fixture: RoundFixture;
        if (kind === "result") {
          fixture = await seedDeliveredRound(db);
          await seedOpenFinding(db, fixture, { severity });
        } else {
          const scaffold = await scaffoldTask(db, {
            freezeGitExecution: true,
            taskStatus: "planning",
            coordinatorState: "idle",
          });
          const topology = await createValidatorTopology(db, scaffold, {
            freezeExecution: true,
            count: 1,
          });
          const validator = topology.validators[0];
          if (!validator) throw new Error("validator missing");
          const planId = ulid();
          await installExactCurrentPlanSnapshot(db, {
            taskId: scaffold.taskId,
            planId,
            content: "Repair the retry loop",
          });
          const opened = await openRound(db, {
            target: { kind: "plan", taskId: scaffold.taskId, planId },
            requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
            passes: [{ roleSlug: validator.roleName, assignment: "Review the Plan" }],
          });
          const passId = opened.validations[0]?.validationId;
          if (!passId) throw new Error("validation pass missing");
          await seedValidationFinding(db, scaffold, { validationId: passId, severity });
          await settleRoundIfTerminal(db, {
            validationId: passId,
            status: "completed",
            summary: "Retry loop is unbounded",
          });
          expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({ phase: "plan" });
          const [plan] = await db.select().from(plans).where(eq(plans.id, planId));
          expect(plan?.approvalStatus).toBe("rejected");
          // The coordinator has read the full failed settlement before it idles.
          await db
            .delete(pendingAgentInputs)
            .where(
              eq(
                pendingAgentInputs.notificationId,
                `validation-round:${opened.roundId}:settlement`,
              ),
            );
          const runtime = await createTestRuntime(db, {
            accountId: scaffold.accountId,
          });
          await connectTestRuntime(db, runtime.runtimeId);
          await db
            .update(agents)
            .set({ runtimeId: runtime.runtimeId })
            .where(eq(agents.id, scaffold.coordinator.id));
          const [coordinator] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, scaffold.coordinator.id));
          if (!coordinator) throw new Error("coordinator missing");
          fixture = {
            scaffold,
            roundId: opened.roundId,
            passIds: [passId],
            validatorAgentId: validator.agent.id,
            coordinator,
            reportedAt: new Date(),
            settledAt: new Date(),
          };
        }
        await db
          .update(agents)
          .set({
            state: "idle",
            pid: 42,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
          })
          .where(eq(agents.id, fixture.coordinator.id));
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, fixture.coordinator.id));
        if (!coordinator) throw new Error("coordinator missing");
        const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
          "@/server/runtime/connection",
        );
        vi.mocked(authorityForRuntime).mockImplementation(
          currentRuntimeConnectionMock(actual).authorityForRuntime,
        );
        vi.mocked(sendRuntimeCommand).mockClear();
        const delivered: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          delivered.push(args[1].type);
          return ack;
        });

        if (retained) {
          await updateTaskPolicy(db, fixture.scaffold.taskId, { kind: "collab" });
          await handleTaskQuiescence(db, fixture.scaffold.taskId);
        } else {
          expect(
            await maybeFireUnaddressedValidationFindingsNudge(
              db,
              fixture.scaffold.taskId,
              coordinator,
            ),
          ).toBe(true);
        }
        expect(delivered).toEqual(["SendInput"]);
        const [pending] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coordinator.id));
        expect(pending).toMatchObject({
          kind:
            kind === "plan" ? "plan_validation_findings_nudge" : "result_validation_findings_nudge",
          dispatchGuard: {
            kind: "nudge",
            nudgeKind:
              kind === "plan"
                ? "plan_validation_findings_nudge"
                : "result_validation_findings_nudge",
          },
        });
        expect(pending?.dispatchClaimedAt).toBeInstanceOf(Date);
        expect(
          await maybeFireUnaddressedValidationFindingsNudge(
            db,
            fixture.scaffold.taskId,
            coordinator,
          ),
        ).toBe(false);
        await dispatchPendingInputsForAgent(db, coordinator.id);
        expect(delivered).toEqual(["SendInput"]);
        const emitted = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, fixture.scaffold.taskId),
              eq(events.eventType, "SystemInput"),
              sql`${events.payload}->>'kind' = ${kind === "plan" ? "plan_validation_findings_nudge" : "result_validation_findings_nudge"}`,
            ),
          );
        expect(emitted).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    ["result", false],
    ["plan", false],
    ["result", true],
  ] as const)(
    "reminds a clean replacement %s round of the earlier finding an owner comment reopened (retained: %s)",
    async (kind, retained) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          freezeGitExecution: true,
          taskStatus: kind === "plan" ? "planning" : "running",
          requirePlanApproval: true,
          coordinatorState: "idle",
        });
        let earlier: Awaited<ReturnType<typeof seedSettledRoundFinding>>;
        let target: Parameters<typeof openRound>[1]["target"];
        if (kind === "result") {
          const result = await seedSubmittedResultV2(db, s.taskId, { attemptNumber: 2 });
          const attemptOne = result.attemptIds[0];
          if (!attemptOne || attemptOne === result.attemptId) throw new Error("attempt 1 missing");
          earlier = await seedSettledRoundFinding(db, s, {
            target: { targetKind: "result", resultId: result.resultId, attemptId: attemptOne },
            severity: "MINOR",
          });
          target = {
            kind: "result",
            taskId: s.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          };
        } else {
          const planOne = ulid();
          await installExactCurrentPlanSnapshot(db, {
            taskId: s.taskId,
            planId: planOne,
            content: "Plan one",
          });
          earlier = await seedSettledRoundFinding(db, s, {
            target: { targetKind: "plan", planId: planOne },
            severity: "MAJOR",
          });
          await db
            .update(plans)
            .set({ isCurrent: false, approvalStatus: "rejected" })
            .where(eq(plans.id, planOne));
          const planTwo = ulid();
          await installExactCurrentPlanSnapshot(db, {
            taskId: s.taskId,
            planId: planTwo,
            content: "Plan two",
          });
          target = { kind: "plan", taskId: s.taskId, planId: planTwo };
        }
        await reopenFindingWithOwnerComment(db, s, earlier.findingId, "fixed");
        const runtime = await createTestRuntime(db, { accountId: s.accountId });
        await connectTestRuntime(db, runtime.runtimeId);
        await db
          .update(agents)
          .set({
            runtimeId: runtime.runtimeId,
            state: "idle",
            pid: 42,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
          })
          .where(eq(agents.id, s.coordinator.id));
        if (retained) await updateTaskPolicy(db, s.taskId, { kind: "collab" });
        const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
          "@/server/runtime/connection",
        );
        vi.mocked(authorityForRuntime).mockImplementation(
          currentRuntimeConnectionMock(actual).authorityForRuntime,
        );
        const quiesce = async () => {
          const [coordinator] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, s.coordinator.id));
          if (!coordinator) throw new Error("coordinator missing");
          if (retained) await handleTaskQuiescence(db, s.taskId);
          else await maybeFireUnaddressedValidationFindingsNudge(db, s.taskId, coordinator);
        };

        const opened = await openRound(db, {
          target,
          requester: { kind: "system", validatorOwnerTaskId: s.taskId },
          passes: [{ roleSlug: earlier.validator.roleName, assignment: "Review the replacement" }],
        });
        const passId = opened.validations[0]?.validationId;
        if (!passId) throw new Error("validation pass missing");
        await quiesce();
        expect(await findNudges(db, s.taskId)).toEqual([]);

        await settleRoundIfTerminal(db, {
          validationId: passId,
          status: "completed",
          summary: "Clean",
        });
        if (kind === "plan") {
          const [plan] = await db
            .select({ approvalStatus: plans.approvalStatus })
            .from(plans)
            .where(eq(plans.id, target.kind === "plan" ? target.planId : ""));
          expect(plan?.approvalStatus).toBe("rejected");
        } else {
          const [attempt] = await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, target.kind === "result" ? target.attemptId : ""));
          expect(attempt?.state).toBe("changes_requested");
        }
        // The settlement is still owed to the coordinator: no reminder jumps it.
        await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.coordinator.id));
        await quiesce();
        expect(await findNudges(db, s.taskId)).toEqual([]);

        await db
          .delete(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
          );
        await quiesce();
        const reminders = await db
          .select({ dedupeKey: events.dedupeKey, payload: events.payload })
          .from(events)
          .where(
            and(
              eq(events.taskId, s.taskId),
              eq(events.eventType, "SystemInput"),
              sql`${events.payload}->>'kind' IN ('plan_validation_findings_nudge', 'result_validation_findings_nudge')`,
            ),
          );
        expect(reminders).toEqual([
          expect.objectContaining({
            dedupeKey: `validation-findings-nudge:${opened.roundId}`,
          }),
        ]);
        expect(JSON.stringify(reminders[0]?.payload)).toContain(earlier.ref);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "still reminds about the unchanged Result after a replacement Plan passes (retained: %s)",
    async (retained) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          freezeGitExecution: true,
          taskStatus: "planning",
          coordinatorState: "working",
          requirePlanApproval: true,
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await connectTestRuntime(db, runtimeId);
        await db.update(tasks).set({ validationEffort: "off" }).where(eq(tasks.id, s.taskId));
        if (retained) {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
          if (!task) throw new Error("task missing");
          await updateTaskPolicy(db, s.taskId, {
            kind: "collab",
            executionPolicy: { ...task.executionPolicy, retention: "conversation" },
          });
        }
        const {
          validators: [validator],
        } = await createValidatorTopology(db, s, { freezeExecution: true, count: 1 });
        if (!validator) throw new Error("validator missing");
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: s.taskId,
          planId,
          content: "Original Plan",
          approvalStatus: "approved",
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        const { resultId, attemptId } = await seedSubmittedResult(db, s.taskId, "First Result");
        const requester = { kind: "system", validatorOwnerTaskId: s.taskId } as const;
        const resultRound = await openRound(db, {
          target: { kind: "result", taskId: s.taskId, resultId, attemptId },
          requester,
          passes: [{ roleSlug: validator.roleName, assignment: "Review the Result" }],
        });
        const resultPassId = resultRound.validations[0]?.validationId;
        if (!resultPassId) throw new Error("Result validation pass missing");
        const { findingId } = await seedValidationFinding(db, s, {
          validationId: resultPassId,
          severity: "MAJOR",
        });
        await settleRoundIfTerminal(db, {
          validationId: resultPassId,
          status: "completed",
          summary: "Retry loop is unbounded",
        });

        await requestTaskReplanning(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          userId: s.userId,
          commandId: ulid(),
          planId,
          instructions: "Revise the Plan before fixing the Result.",
        });
        const { planId: replacementId } = await mcpSubmitPlan(
          db,
          buildMcpSession(s, "coordinator"),
          "Replacement Plan",
          { currentPlanId: planId },
        );
        const planRound = await openRound(db, {
          target: { kind: "plan", taskId: s.taskId, planId: replacementId },
          requester,
          passes: [{ roleSlug: validator.roleName, assignment: "Review the replacement Plan" }],
        });
        const planPassId = planRound.validations[0]?.validationId;
        if (!planPassId) throw new Error("Plan validation pass missing");
        await settleRoundIfTerminal(db, {
          validationId: planPassId,
          status: "completed",
          summary: "No findings",
        });
        await recordPlanApproval(db, { taskId: s.taskId, userId: s.userId, planId: replacementId });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
        const [result] = await db.select().from(taskResults).where(eq(taskResults.id, resultId));
        expect(result).toMatchObject({ state: "open", currentAttemptId: attemptId });
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, attemptId));
        expect(attempt?.state).toBe("changes_requested");
        const [finding] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, findingId));
        expect(finding?.status).toBe("open");

        // The coordinator has read the original settlement, replanning and release inputs.
        await db
          .delete(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
        await db
          .update(agents)
          .set({
            runtimeId,
            state: "idle",
            pid: 42,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
          })
          .where(eq(agents.id, s.coordinator.id));
        const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
          "@/server/runtime/connection",
        );
        vi.mocked(authorityForRuntime).mockImplementation(
          currentRuntimeConnectionMock(actual).authorityForRuntime,
        );
        vi.mocked(sendRuntimeCommand).mockClear();

        await handleTaskQuiescence(db, s.taskId, { propagateErrors: true });
        await handleTaskQuiescence(db, s.taskId, { propagateErrors: true });
        const notices = await findNudges(db, s.taskId);
        expect(notices).toHaveLength(1);
        const [notice] = await db
          .select()
          .from(events)
          .where(eq(events.id, notices[0]?.id ?? ""));
        expect(notice?.payload).toMatchObject({ kind: "result_validation_findings_nudge" });
        const deliveries = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "SendInput" && command.triggeringEventId === notice?.id,
          );
        expect(deliveries).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reads settlement materialization from notice_sent_at", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      await seedOpenFinding(db, fixture);
      await db
        .update(validationRounds)
        .set({ noticeSentAt: null })
        .where(eq(validationRounds.id, fixture.roundId));
      await expect(
        maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).resolves.toBe(false);

      await db
        .update(validationRounds)
        .set({ noticeSentAt: fixture.settledAt })
        .where(eq(validationRounds.id, fixture.roundId));
      await expect(
        maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).resolves.toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for the full settlement input before sending the reminder", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      await seedOpenFinding(db, fixture);
      const notificationId = `validation-round:${fixture.roundId}:settlement`;
      const deliveryOwnerTaskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `fixture:goal-owner:${deliveryOwnerTaskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: fixture.scaffold.projectId },
        task: withTaskExecutionPolicy({
          id: deliveryOwnerTaskId,
          projectId: fixture.scaffold.projectId,
          number: fixture.scaffold.taskNumber + 1,
          workflowId: fixture.scaffold.workflowId,
          slug: "goal-owner",
          title: "Goal owner",
          content: "Goal owner",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: fixture.scaffold.userId,
        }),
      });
      const [deliveryOwner] = await db
        .insert(agents)
        .values({
          taskId: deliveryOwnerTaskId,
          roleId: fixture.scaffold.coordinatorRoleId,
          state: "idle",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/goal-owner",
          branchName: "unc/goal-owner",
          wireName: "goalie",
          instanceIndex: 1,
        })
        .returning({ id: agents.id });
      if (!deliveryOwner) throw new Error("delivery owner missing");
      await db.insert(pendingAgentInputs).values({
        id: notificationId,
        taskId: deliveryOwnerTaskId,
        targetAgentId: deliveryOwner.id,
        payload: "full finding details",
        kind: "result_validation_findings_nudge",
        notificationId,
      });

      await expect(
        maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).resolves.toBe(false);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();

      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, notificationId));
      await expect(
        maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).resolves.toBe(true);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(1);
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds the reminder while delegated repairs are outstanding, then delivers it once they finish", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      await seedOpenFinding(db, fixture);
      // Two assignments are handed out seconds after the
      // findings arrived, both still open.
      const first = await seedAssignment(db, fixture, {
        seq: 10,
        createdAt: new Date(fixture.settledAt.getTime() + 8_000),
      });
      const second = await seedAssignment(db, fixture, {
        seq: 11,
        createdAt: new Date(fixture.settledAt.getTime() + 9_000),
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();

      await finishAssignment(db, first);
      // One still open is still a wait.
      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);

      await finishAssignment(db, second);
      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(true);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(1);

      // The round is reminded once, not once per pass of the scheduler.
      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds for a repair delegated before the round settled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db, 2);
      // Pass 1 reported; pass 2 was still running, so the round settled later.
      await seedOpenFinding(db, fixture);
      await seedAssignment(db, fixture, {
        seq: 10,
        createdAt: new Date(fixture.reportedAt.getTime() + 30_000),
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fires despite an assignment that predates the findings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      await seedOpenFinding(db, fixture);
      await seedAssignment(db, fixture, {
        seq: 3,
        createdAt: new Date(fixture.reportedAt.getTime() - MINUTE),
        content: "Write the parser",
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defers for an unrelated assignment in the repair window and delivers once it completes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      await seedOpenFinding(db, fixture);
      // Nothing links an assignment to a finding, so this one reads as a repair.
      // The reminder is deferred, never dropped — that is the accepted trade.
      const unrelated = await seedAssignment(db, fixture, {
        seq: 4,
        createdAt: new Date(fixture.settledAt.getTime() + MINUTE),
        content: "Update the changelog",
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);

      await finishAssignment(db, unrelated);
      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "stays quiet for a goalie-requested round (retained: %s)",
    async (retained) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDeliveredRound(db);
        if (retained) await updateTaskPolicy(db, fixture.scaffold.taskId, { kind: "collab" });
        const run = async () => {
          if (retained) await handleTaskQuiescence(db, fixture.scaffold.taskId);
          else
            await maybeFireUnaddressedValidationFindingsNudge(
              db,
              fixture.scaffold.taskId,
              fixture.coordinator,
            );
        };
        // Only the validator's own suggestion: no owner holds it, so on a round
        // the coordinator requested it would be actionable.
        await seedOpenFinding(db, fixture, {
          title: "Scope question",
          decisionStatus: "suggested",
          proposal: "Widen the guard to cover goals",
          decisions: [
            {
              decision: "needs_decision",
              actorKind: "validator",
              actorAgentId: fixture.validatorAgentId,
              comment: "Widen the guard to cover goals",
            },
          ],
        });
        await db
          .update(validations)
          .set({ requesterKind: "goalie" })
          .where(eq(validations.roundId, fixture.roundId));

        await run();
        expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(0);

        // The same round requested for the task itself reaches its coordinator.
        await db
          .update(validations)
          .set({ requesterKind: "system" })
          .where(eq(validations.roundId, fixture.roundId));
        await run();
        expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("stays quiet while every open finding waits on the owner, and speaks up once one is resolved", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      const escalated = await seedOpenFinding(db, fixture, {
        title: "Scope question",
        decisionStatus: "pending",
        proposal: "Widen the guard to cover goals",
        decisions: [
          {
            decision: "needs_decision",
            actorKind: "coordinator",
            actorAgentId: fixture.coordinator.id,
            comment: "Widen the guard to cover goals",
          },
        ],
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(0);

      // The owner approves the change: the coordinator owns the work again.
      await db.insert(findingDecisions).values({
        id: ulid(),
        findingId: escalated,
        projectId: fixture.scaffold.projectId,
        seq: 2,
        decision: "answer",
        actorKind: "user",
        actorUserId: fixture.scaffold.userId,
        authorizedChange: "Widen the guard to cover goals",
      });
      await db
        .update(validationFindings)
        .set({
          decision: "answer",
          decisionStatus: "resolved",
          authorizedChange: "Widen the guard to cover goals",
        })
        .where(eq(validationFindings.id, escalated));

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fires for an open successor whose superseded root carries a dispute its ended re-verification still found, once resubmission is owed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db, 2);
      const [firstPass, reverifyPass] = fixture.passIds;
      if (!firstPass || !reverifyPass) throw new Error("pass fixtures missing");
      // The dispute is recorded on the lineage root, which re-verification then
      // closed as superseded. The live row is the successor. Reading status off
      // the root would drop the lineage; with the re-verification over, nothing
      // reviews the dispute before the coordinator resubmits — but only once the
      // Result was sent back; while it awaits review there is nothing to do.
      const root = await seedValidationFinding(db, fixture.scaffold, {
        validationId: firstPass,
        title: "Race in the claim",
        status: "closed",
        closedReason: "superseded",
        decision: "wont_fix",
        decisionStatus: "resolved",
        reverifyValidationId: reverifyPass,
        decisions: [
          {
            decision: "wont_fix",
            actorKind: "coordinator",
            actorAgentId: fixture.coordinator.id,
            comment: "The claim is already fenced by the task row",
          },
        ],
      });
      await seedOpenFinding(db, fixture, {
        validationId: reverifyPass,
        title: "Race in the claim",
        supersedesFindingId: root.findingId,
        lineageRootFindingId: root.findingId,
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(false);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(0);

      const [result] = await db
        .select({ attemptId: taskResults.currentAttemptId })
        .from(taskResults)
        .where(eq(taskResults.taskId, fixture.scaffold.taskId));
      if (!result?.attemptId) throw new Error("result attempt missing");
      await db
        .update(resultAttempts)
        .set({ state: "changes_requested" })
        .where(eq(resultAttempts.id, result.attemptId));

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(true);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fires when one finding waits on the owner and another is the coordinator's to fix", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      await seedOpenFinding(db, fixture, {
        title: "Scope question",
        decisionStatus: "pending",
        decisions: [
          {
            decision: "needs_decision",
            actorKind: "validator",
            actorAgentId: fixture.validatorAgentId,
          },
        ],
      });
      await seedOpenFinding(db, fixture, { title: "Missing regression test" });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(
          db,
          fixture.scaffold.taskId,
          fixture.coordinator,
        ),
      ).toBe(true);
      expect(await findNudges(db, fixture.scaffold.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * A replacement goal child: its own task and idle coordinator, with a finding
 * from the task it replaced carried onto it. It owns no validation round, so
 * nothing on the round path can speak for it.
 */
async function seedCarryingChild(
  db: TestDb,
  fixture: RoundFixture,
  findingId: string,
): Promise<{ taskId: string; coordinator: typeof agents.$inferSelect }> {
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    commandId: `fixture:carrying-child:${taskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: fixture.scaffold.projectId },
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId: fixture.scaffold.projectId,
      number: fixture.scaffold.taskNumber + 7,
      workflowId: fixture.scaffold.workflowId,
      slug: "carrying-child",
      title: "Replacement child",
      content: "Redo the work",
      deliveryCode: "required",
      resultRequirement: "required",
      createdBy: fixture.scaffold.userId,
    }),
  });
  await installLegacyTaskStatusPreset(db, taskId, "running");
  const [inserted] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId: fixture.coordinator.runtimeId,
      roleId: fixture.scaffold.coordinatorRoleId,
      state: "idle",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/carrying-child",
      branchName: "unc/carrying-child",
      wireName: "coordinator",
      instanceIndex: 1,
    })
    .returning();
  if (!inserted) throw new Error("child coordinator missing");
  await db
    .update(validationFindings)
    .set({ carriedToTaskId: taskId })
    .where(eq(validationFindings.id, findingId));
  return { taskId, coordinator: inserted };
}

describe("maybeFireUnaddressedValidationFindingsNudge — carried findings", () => {
  it("keeps carried-only findings quiet in a retained collaboration", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedDeliveredRound(db);
      const finding = await seedOpenFinding(db, f);
      const child = await seedCarryingChild(db, f, finding);
      await updateTaskPolicy(db, child.taskId, { kind: "collab" });
      await handleTaskQuiescence(db, child.taskId);
      expect(await findNudges(db, child.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("speaks for a replacement child that owns no round of its own", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      const findingId = await seedOpenFinding(db, fixture);
      const child = await seedCarryingChild(db, fixture, findingId);

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(db, child.taskId, child.coordinator),
      ).toBe(true);
      expect(await findNudges(db, child.taskId)).toHaveLength(1);

      // The dedupe key is keyed on the newest carried finding, so quiescence
      // firing again over the same set adds nothing.
      expect(
        await maybeFireUnaddressedValidationFindingsNudge(db, child.taskId, child.coordinator),
      ).toBe(false);
      expect(await findNudges(db, child.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("goes quiet once the child's coordinator has decided the carried finding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      const findingId = await seedOpenFinding(db, fixture);
      const child = await seedCarryingChild(db, fixture, findingId);
      await db.insert(findingDecisions).values({
        id: ulid(),
        findingId,
        projectId: fixture.scaffold.projectId,
        seq: 1,
        decision: "fixed",
        actorKind: "coordinator",
        actorAgentId: child.coordinator.id,
        comment: "repaired in the replacement",
      });

      expect(
        await maybeFireUnaddressedValidationFindingsNudge(db, child.taskId, child.coordinator),
      ).toBe(false);
      expect(await findNudges(db, child.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["manager", "provider", "retained_regular"] as const)(
    "keeps actionable findings quiet on a %s conversation",
    async (shape) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedDeliveredRound(db);
        await seedOpenFinding(db, f);
        if (shape === "manager") {
          await updateTaskPolicy(db, f.scaffold.taskId, { kind: "manager" });
        } else if (shape === "provider") {
          await updateTaskPolicy(db, f.scaffold.taskId, { integrationOriginChannelKey: "fixture" });
        } else {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, f.scaffold.taskId));
          if (!task) throw new Error("missing retained task");
          await updateTaskPolicy(db, f.scaffold.taskId, {
            executionPolicy: { ...task.executionPolicy, retention: "conversation" },
          });
        }
        await handleTaskQuiescence(db, f.scaffold.taskId);
        expect(await findNudges(db, f.scaffold.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["attempt", "finding", "escalation"] as const)(
    "drops a queued reminder after a change to its %s",
    async (obsolete) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedDeliveredRound(db);
        const findingId = await seedOpenFinding(db, f);
        await updateTaskPolicy(db, f.scaffold.taskId, { kind: "collab" });
        vi.mocked(sendRuntimeCommand).mockRejectedValue(
          new CommandNotDispatchedError("runtime gone"),
        );
        await handleTaskQuiescence(db, f.scaffold.taskId);
        const [queued] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
        expect(queued?.dispatchGuard).toMatchObject({
          kind: "nudge",
          owner: { type: "result_round", roundId: f.roundId },
        });
        if (!queued) throw new Error("missing reminder");
        if (obsolete === "attempt") {
          await db
            .update(taskResults)
            .set({ currentAttemptId: null })
            .where(eq(taskResults.taskId, f.scaffold.taskId));
        } else {
          await db
            .update(validationFindings)
            .set(obsolete === "finding" ? { status: "closed" } : { decisionStatus: "pending" })
            .where(eq(validationFindings.id, findingId));
        }
        const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
          "@/server/runtime/connection",
        );
        vi.mocked(authorityForRuntime).mockImplementation(
          currentRuntimeConnectionMock(actual).authorityForRuntime,
        );
        vi.mocked(sendRuntimeCommand).mockClear();
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
        await dispatchPendingInputsForAgent(db, f.coordinator.id);
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, queued.id)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("leaves the reminder queued on both paths when the runtime drops mid-send", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeliveredRound(db);
      const findingId = await seedOpenFinding(db, fixture);
      const child = await seedCarryingChild(db, fixture, findingId);
      // The round path keeps a finding of its own, so both paths have work.
      await seedOpenFinding(db, fixture, { title: "Second finding" });
      vi.mocked(sendRuntimeCommand).mockRejectedValue(new Error("runtime gone"));

      for (const target of [
        { taskId: child.taskId, coordinator: child.coordinator },
        { taskId: fixture.scaffold.taskId, coordinator: fixture.coordinator },
      ]) {
        // A send that throws is not a miss: the reminder is recorded and owned
        // by the outbox.
        expect(
          await maybeFireUnaddressedValidationFindingsNudge(db, target.taskId, target.coordinator),
        ).toBe(true);
        expect(await findNudges(db, target.taskId)).toHaveLength(1);
        const queued = await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, target.coordinator.id));
        expect(queued).toHaveLength(1);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
