import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  events,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_MANAGER,
  memoryChangelog,
  memoryKinds,
  memories,
  projects,
  todos,
  validationRounds,
  workflowRoles,
  pendingAgentInputs,
  validationFindings,
  validations,
  plans,
  resultAttempts,
  resultItems,
  runtimes,
  taskPlanCycleClaims,
  taskResults,
} from "@/server/db/schema";
import { failRunningValidationsForAgent, planPassesForTarget } from "@/server/engine/validation";
import { openPlannedReverification } from "../helpers/planned-reverification";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createValidatorTopology, scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { ulid } from "ulid";
import { formatValidationRef } from "@/lib/unc-ref";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { buildFrozenResultValidationContent } from "@/server/engine/results/validation-content";
import { openSoloMemoryReverificationRound } from "@/server/engine/results/validation";
import { loadPendingValidationMemoryChanges } from "@/server/engine/memory/changelog-lines";
import { validationAssignment } from "@/server/engine/validation-assignment";
import type { AppDb } from "@/server/db/client";

describe("result-validation-availability", () => {
  describe("Result validation availability", () => {
    it("reuses the reporting validator session for a repair pass", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "working",
        });
        const topology = await createValidatorTopology(db, scaffold, {
          count: 2,
          defaultIndex: 0,
          sessionIds: ["default-session", "reporter-session"],
        });
        const result = await seedSubmittedResultV2(db, scaffold.taskId, { attemptNumber: 2 });
        const reporter = topology.validators[1];
        if (!reporter) throw new Error("reporter fixture missing");
        const old = await seedValidationRound(db, scaffold, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptIds[0] ?? result.attemptId,
          },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: reporter.agent.id,
              requestedRoleId: reporter.roleId,
              requestedRoleSlug: reporter.roleName,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "system",
            },
          ],
        });
        await seedValidationFinding(db, scaffold, {
          validationId: old.passes[0]?.id ?? "",
          decision: "fix",
          decisionStatus: "resolved",
        });
        const target = {
          kind: "result" as const,
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        };
        const passes = await planPassesForTarget(db, target);
        expect(passes).toMatchObject([{ purpose: "reverify" }]);
        const scheduled = await openPlannedReverification(db, {
          target,
          commandId: "reverify-reporter",
        });
        expect(scheduled?.validations).toMatchObject([{ validatorAgentId: reporter.agent.id }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("plans no pass and requires no validation on a legacy Manager task with joined validators", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "working",
        });
        const topology = await createValidatorTopology(db, scaffold, {
          count: 2,
          defaultIndex: 0,
          sessionIds: ["default-session", "reporter-session"],
        });
        const result = await seedSubmittedResultV2(db, scaffold.taskId, { attemptNumber: 2 });
        const reporter = topology.validators[1];
        if (!reporter) throw new Error("reporter fixture missing");
        const old = await seedValidationRound(db, scaffold, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptIds[0] ?? result.attemptId,
          },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: reporter.agent.id,
              requestedRoleId: reporter.roleId,
              requestedRoleSlug: reporter.roleName,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "system",
            },
          ],
        });
        await seedValidationFinding(db, scaffold, {
          validationId: old.passes[0]?.id ?? "",
          decision: "fix",
          decisionStatus: "resolved",
        });
        const target = {
          kind: "result" as const,
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        };
        expect((await planPassesForTarget(db, target)).length).toBeGreaterThan(0);
        const workflowId = await db.transaction(async (tx) => {
          await setProjectManagerRole(tx, scaffold.projectId, scaffold.coordinatorRoleId);
          return seedManagerWorkflow(tx, scaffold.projectId);
        });
        await updateTaskPolicy(db, scaffold.taskId, {
          kind: "manager",
          workflowId,
          validationEffort: "full",
        });
        const agentsBefore = await db.select({ id: agents.id }).from(agents);
        const passesBefore = await db.select({ id: validations.id }).from(validations);
        expect(await planPassesForTarget(db, target)).toEqual([]);
        expect(
          await openPlannedReverification(db, { target, commandId: "manager-reverify" }),
        ).toBeNull();
        expect(await resolveResultPolicy(db, scaffold.taskId)).toMatchObject({
          validationRequired: false,
          validationDispatchable: false,
        });
        expect(await db.select({ id: agents.id }).from(agents)).toEqual(agentsBefore);
        expect(await db.select({ id: validations.id }).from(validations)).toEqual(passesBefore);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("assigns an errored reporter's finding to a fresh instance of its role and loss spends no budget", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "working",
        });
        const topology = await createValidatorTopology(db, scaffold, {
          count: 2,
          defaultIndex: 0,
          sessionIds: ["default-session", null],
        });
        const defaultValidator = topology.validators[0];
        const lostReporter = topology.validators[1];
        if (!defaultValidator || !lostReporter) throw new Error("validator fixture missing");
        const result = await seedSubmittedResultV2(db, scaffold.taskId, { attemptNumber: 2 });
        const old = await seedValidationRound(db, scaffold, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptIds[0] ?? result.attemptId,
          },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: lostReporter.agent.id,
              requestedRoleId: lostReporter.roleId,
              requestedRoleSlug: lostReporter.roleName,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "system",
              requestedByAgentId: scaffold.coordinator.id,
            },
          ],
        });
        const finding = await seedValidationFinding(db, scaffold, {
          validationId: old.passes[0]?.id ?? "",
          decision: "fix",
          decisionStatus: "resolved",
        });
        const target = {
          kind: "result" as const,
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        };
        await db
          .update(agents)
          .set({ state: "errored" })
          .where(eq(agents.id, lostReporter.agent.id));
        // An asleep runtime is placeable, so the replacement instance is born on it.
        const { runtimeId } = await createTestRuntime(db, {
          accountId: scaffold.accountId,
        });
        await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
        const scheduled = await openPlannedReverification(db, {
          target,
          commandId: "lost-reporter",
        });
        const replacementId = scheduled?.validations[0]?.validatorAgentId ?? -1;
        expect(replacementId).not.toBe(lostReporter.agent.id);
        expect(replacementId).not.toBe(defaultValidator.agent.id);
        const [replacement] = await db.select().from(agents).where(eq(agents.id, replacementId));
        expect(replacement).toMatchObject({ roleId: lostReporter.roleId, instanceIndex: 2 });
        const validationId = scheduled?.validations[0]?.validationId;
        if (!validationId || !replacement) throw new Error("re-verification was not scheduled");
        await failRunningValidationsForAgent(db, replacement.id, replacement.executionGeneration);
        const [pass] = await db.select().from(validations).where(eq(validations.id, validationId));
        expect(pass).toMatchObject({
          status: "unavailable",
          purpose: "reverify",
          isReverification: true,
        });
        expect(pass?.unavailableNoticeEnqueuedAt).toBeInstanceOf(Date);
        const marker = pass?.unavailableNoticeEnqueuedAt;
        const notificationId = `validation:${validationId}:unavailable`;
        const deliveryAttemptId = "00000000-0000-4000-8000-000000000807";
        const spawnIncarnationId = "00000000-0000-4000-8000-000000000808";
        const claimed = await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: spawnIncarnationId,
          })
          .where(eq(pendingAgentInputs.notificationId, notificationId))
          .returning({ id: pendingAgentInputs.id });
        expect(claimed).toHaveLength(1);
        await expect(
          consumeDeliveredInput(db, {
            agentId: scaffold.coordinator.id,
            executionGeneration: 0,
            spawnIncarnationId,
            deliveryAttemptId,
          }),
        ).resolves.toBe(true);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.notificationId, notificationId)),
        ).toHaveLength(0);
        const [consumedPass] = await db
          .select({ unavailableNoticeEnqueuedAt: validations.unavailableNoticeEnqueuedAt })
          .from(validations)
          .where(eq(validations.id, validationId));
        expect(consumedPass?.unavailableNoticeEnqueuedAt).toEqual(marker);
        const [openFinding] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, finding.findingId));
        expect(openFinding).toMatchObject({ status: "open", reverifyValidationId: validationId });
        const completedFresh = await db
          .select()
          .from(validations)
          .where(
            and(
              eq(validations.taskId, scaffold.taskId),
              eq(validations.status, "completed"),
              eq(validations.purpose, "fresh"),
            ),
          );
        expect(completedFresh).toHaveLength(1);
        // Every delivery the loss produces is prose an agent reads, so each has
        // its own transcript row.
        const notices = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SystemInput")))
          .orderBy(events.id);
        expect(
          notices.map((row) =>
            row.payload.type === "SystemInput" ? row.payload.kind : row.eventType,
          ),
        ).toEqual(["validation_assignment", "validation_settlement", "validation_notice"]);
        const reassignment = notices[0];
        if (reassignment?.payload.type !== "SystemInput") throw new Error("expected a SystemInput");
        expect(reassignment.payload.text).toContain("Perform re-verification");
        expect(reassignment.agentId).toBe(replacement.id);
        expect(notices[1]?.agentId).toBe(scaffold.coordinator.id);
        expect(notices[2]?.agentId).toBe(scaffold.coordinator.id);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("result-validation-content", () => {
  async function seedAttemptWithItem(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
    projectId: string,
    displayMetadata: Record<string, string> = {},
  ) {
    const resultId = `result-${taskId}`;
    const attemptId = `attempt-${taskId}`;
    await db.insert(taskResults).values({
      id: resultId,
      projectId,
      taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId: 1,
      commandId: `command-${taskId}`,
      summary: "A large body that must not cross the assignment boundary",
      requestHash: "a".repeat(64),
      validationRequired: false,
    });
    await db.insert(resultItems).values({
      id: `item-${taskId}`,
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Review artifact",
      displayMetadata,
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/result/coordinator",
      snapshotHeadSha: "1".repeat(40),
      snapshotProvider: "github",
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));
    return attemptId;
  }

  describe("refs-only Result validation content", () => {
    it("contains identity, task, attempt and item refs without submitted bodies", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false, taskNumber: 2130 });
        const attemptId = await seedAttemptWithItem(db, scaffold.taskId, scaffold.projectId, {
          body: "secret submitted body",
        });
        const content = await buildFrozenResultValidationContent(db, {
          taskId: scaffold.taskId,
          attemptId,
        });
        expect(content).toContain(`task: unc://${scaffold.projectSlug}/task/2130`);
        expect(content).toContain(`unc://${scaffold.projectSlug}/result/1-1`);
        expect(content).toContain(
          `- unc://${scaffold.projectSlug}/result/1-1/1 (repository_snapshot) Review artifact`,
        );
        expect(content).not.toContain('"ref":');
        expect(content).not.toContain("secret submitted body");
        expect(content).not.toContain("A large body that must not cross");
        expect(content).not.toContain("BEGIN_BASE64");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("lists primary items only, not the branch's commits", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false, taskNumber: 2132 });
        const attemptId = await seedAttemptWithItem(db, scaffold.taskId, scaffold.projectId);
        // Everything a branch drags in — every commit and merge — is registered
        // at `supporting`, which is what buried the primaries. Seeded as `task`
        // items here because an `artifact` row needs a real artifact to point at,
        // and the filter under test reads `role`, never the type.
        await db.insert(resultItems).values(
          Array.from({ length: 40 }, (_, index) => ({
            id: `supporting-${String(index)}`,
            projectId: scaffold.projectId,
            attemptId,
            position: index + 1,
            registeredType: "task" as const,
            role: "supporting" as const,
            title: `Merge branch 'feature-${String(index)}' into coordinator`,
            displayMetadata: {},
            directTaskId: scaffold.taskId,
          })),
        );

        const content = await buildFrozenResultValidationContent(db, {
          taskId: scaffold.taskId,
          attemptId,
        });

        expect(content).toContain("(repository_snapshot) Review artifact");
        expect(content).not.toContain("Merge branch");
        expect(content.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("names approved plans by each cycle's plan claim number", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false, taskNumber: 2134 });
        const attemptId = await seedAttemptWithItem(db, scaffold.taskId, scaffold.projectId);
        // A reopened task: two cycles, two claims, and the same revision number
        // approved in both, so a join on taskId alone would duplicate refs.
        await ensureTaskPlanCycleClaimTx(db, scaffold.taskId, 1);
        await ensureTaskPlanCycleClaimTx(db, scaffold.taskId, 2);
        const claims = await db
          .select({ cycle: taskPlanCycleClaims.cycle, number: taskPlanCycleClaims.number })
          .from(taskPlanCycleClaims)
          .where(eq(taskPlanCycleClaims.taskId, scaffold.taskId))
          .orderBy(taskPlanCycleClaims.cycle);
        expect(claims).toHaveLength(2);
        for (const claim of claims) {
          expect(claim.number).not.toBe(2134);
          await db.insert(plans).values({
            id: ulid(),
            taskId: scaffold.taskId,
            content: `# Plan cycle ${String(claim.cycle)}`,
            approvalStatus: "approved",
            cycle: claim.cycle,
            revision: 2,
            isCurrent: claim.cycle === 2,
          });
        }

        const content = await buildFrozenResultValidationContent(db, {
          taskId: scaffold.taskId,
          attemptId,
        });

        const approvedLine = content.split("\n").find((line) => line.startsWith("approved plans:"));
        const refs = approvedLine?.slice("approved plans:".length).trim().split(/,\s*/) ?? [];
        expect(refs.toSorted()).toEqual(
          claims
            .map((claim) => `unc://${scaffold.projectSlug}/plan/${String(claim.number)}-2`)
            .toSorted(),
        );
        expect(content).not.toContain(`/plan/2134-`);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("stays small when display metadata is large", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false, taskNumber: 2131 });
        const attemptId = await seedAttemptWithItem(db, scaffold.taskId, scaffold.projectId, {
          large: "x".repeat(200_000),
        });
        const content = await buildFrozenResultValidationContent(db, {
          taskId: scaffold.taskId,
          attemptId,
        });
        expect(Buffer.byteLength(content, "utf8")).toBeLessThan(2_000);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses validation when a required document source is unavailable", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false, taskNumber: 2133 });
        const attemptId = await seedAttemptWithItem(db, scaffold.taskId, scaffold.projectId);
        await db.insert(resultItems).values({
          id: `unavailable-item-${scaffold.taskId}`,
          projectId: scaffold.projectId,
          attemptId,
          position: 1,
          registeredType: "document_revision",
          role: "primary",
          title: "Deleted source revision",
          displayMetadata: {
            ref: `unc://${scaffold.projectSlug}/document/9-1`,
            contentHash: `sha256:${"9".repeat(64)}`,
          },
        });

        await expect(
          buildFrozenResultValidationContent(db, {
            taskId: scaffold.taskId,
            attemptId,
          }),
        ).rejects.toThrow("Result contains a required document source that is unavailable");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("solo task memory review", () => {
    /** An approved cycle-1 plan the task's plan passes can target. */
    async function seedApprovedPlan(db: AppDb, taskId: string) {
      const planId = ulid();
      await ensureTaskPlanCycleClaimTx(db, taskId, 1);
      await db.insert(plans).values({
        id: planId,
        taskId,
        content: "# Plan",
        approvalStatus: "approved",
        cycle: 1,
        revision: 1,
        isCurrent: true,
      });
      return planId;
    }

    /** The settled round the task's validator last finished reviews a plan or a Result. */
    async function soloMemoryTask(
      db: AppDb,
      taskNumber: number,
      reviewedKind: "plan" | "result" = "result",
      requesterKind: "system" | "goalie" = "system",
    ) {
      const scaffold = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "working",
        withWorker: false,
        taskNumber,
      });
      // A coordinator plus validators only: the task is solo.
      await db
        .delete(workflowRoles)
        .where(
          and(
            eq(workflowRoles.workflowId, scaffold.workflowId),
            eq(workflowRoles.roleId, scaffold.workerRoleId),
          ),
        );
      const topology = await createValidatorTopology(db, scaffold, {
        count: 1,
        defaultIndex: 0,
        sessionIds: ["reviewer-session"],
      });
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("reviewer fixture missing");
      // A plan-only review history precedes the first Result attempt.
      const result = await seedSubmittedResultV2(db, scaffold.taskId, {
        attemptNumber: reviewedKind === "plan" ? 1 : 2,
      });
      const planId = reviewedKind === "plan" ? await seedApprovedPlan(db, scaffold.taskId) : null;
      const round = await seedValidationRound(db, scaffold, {
        target: planId
          ? { targetKind: "plan", planId }
          : {
              targetKind: "result",
              resultId: result.resultId,
              attemptId: result.attemptIds[0] ?? result.attemptId,
            },
        status: "settled",
        passes: [
          {
            kind: reviewedKind,
            status: "completed",
            validatorAgentId: reviewer.agent.id,
            requestedRoleId: reviewer.roleId,
            requestedRoleSlug: reviewer.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind,
          },
        ],
      });
      const reviewedId = round.passes[0]?.id ?? "";
      const [reviewed] = await db
        .select({ createdAt: validations.createdAt })
        .from(validations)
        .where(eq(validations.id, reviewedId));
      if (!reviewed) throw new Error("reviewed pass missing");
      const target = {
        kind: "result" as const,
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };
      const kindId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: scaffold.projectId, name: "note", description: "Notes" });
      let seq = 0;
      const change = async (input: {
        description: string;
        offsetMs: number;
        agentId?: number;
        action?: "memory-created" | "memory-deleted";
        visibility?: number;
      }) => {
        seq += 1;
        const deleted = input.action === "memory-deleted";
        const visibility = input.visibility ?? MEMORY_VISIBILITY_ALL;
        // A live row carries a created memory's audience; a delete records it in its diff.
        let memoryId: string | null = null;
        if (!deleted) {
          memoryId = ulid();
          await db.insert(memories).values({
            id: memoryId,
            projectId: scaffold.projectId,
            seq,
            kindId,
            description: input.description,
            content: "body",
            visibility,
          });
        }
        await db.insert(memoryChangelog).values({
          id: ulid(),
          projectId: scaffold.projectId,
          seq,
          taskId: scaffold.taskId,
          agentId: input.agentId ?? scaffold.coordinator.id,
          action: input.action ?? "memory-created",
          status: "applied",
          memoryId,
          diff: {
            type: "memory",
            ...(deleted ? { visibility } : {}),
            description: deleted
              ? { old: input.description, new: null }
              : { old: null, new: input.description },
            content: deleted ? { old: "body", new: null } : { old: null, new: "body" },
          },
          rationale: "record",
          createdAt: new Date(reviewed.createdAt.getTime() + input.offsetMs),
        });
      };
      return {
        scaffold,
        reviewer,
        reviewedId,
        reviewedAt: reviewed.createdAt,
        target,
        change,
        roundId: ulid(),
      };
    }

    const PLAN_MEMORY_SCOPE = "Do not audit existing memories during plan validation.";

    it("lists completed passes of previous rounds, including legacy passes, in number order", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, reviewer, target, reviewedId } = await soloMemoryTask(db, 2146);
        const priorPass = {
          kind: "result" as const,
          status: "completed" as const,
          requestedRoleId: reviewer.roleId,
          requestedRoleSlug: reviewer.roleName,
          purpose: "fresh" as const,
          isReverification: false,
          requesterKind: "system" as const,
          validatorAgentId: reviewer.agent.id,
        };
        const roundTarget = {
          targetKind: "result" as const,
          resultId: target.resultId,
          attemptId: target.attemptId,
        };
        const previous = await seedValidationRound(db, scaffold, {
          target: roundTarget,
          status: "settled",
          passes: [priorPass, { ...priorPass, status: "errored" }],
        });
        const legacy = previous.passes[0];
        if (!legacy) throw new Error("legacy pass missing");
        await db.update(validations).set({ roundId: null }).where(eq(validations.id, legacy.id));
        const current = await seedValidationRound(db, scaffold, {
          target: roundTarget,
          status: "running",
          passes: [priorPass],
        });
        const [first] = await db
          .select({ number: validations.number })
          .from(validations)
          .where(eq(validations.id, reviewedId));
        if (!first) throw new Error("prior pass missing");
        const assignment = await validationAssignment(db, target, current.roundId, "Review body.");
        expect(assignment.split("\n")[2]).toBe(
          `Previous validations: ${formatValidationRef(scaffold.projectSlug, first.number)}, ${formatValidationRef(scaffold.projectSlug, legacy.number)}`,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("lists only the coordinator's memory changes since the last reviewed round", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { target, change, reviewer, roundId } = await soloMemoryTask(db, 2140);
        await change({ description: "Already reviewed fact", offsetMs: -1_000 });
        await change({ description: "Fresh fact", offsetMs: 1_000 });
        await change({
          description: "Obsolete fact",
          offsetMs: 2_000,
          action: "memory-deleted",
        });
        await change({
          description: "Validator note",
          offsetMs: 3_000,
          agentId: reviewer.agent.id,
        });

        const assignment = await validationAssignment(db, target, roundId, "Review body.");

        expect(assignment.split("\n")).toContain("Review memory changes since the last review:");
        expect(assignment).toContain("created: Fresh fact");
        expect(assignment).toContain("deleted: Obsolete fact");
        expect(assignment).toContain("memory_changelog");
        expect(assignment).not.toContain("Already reviewed fact");
        expect(assignment).not.toContain("Validator note");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("lists the task audience's changes in full and others id-only", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { target, change, roundId } = await soloMemoryTask(db, 2144);
        const coordinatorAndManager = 6;
        await change({
          description: "Coordinator live fact",
          offsetMs: 1_000,
          visibility: coordinatorAndManager,
        });
        await change({
          description: "Coordinator deleted fact",
          offsetMs: 2_000,
          action: "memory-deleted",
          visibility: coordinatorAndManager,
        });
        await change({
          description: "Restricted manager fact",
          offsetMs: 3_000,
          visibility: MEMORY_VISIBILITY_MANAGER,
        });

        const assignment = await validationAssignment(db, target, roundId, "Review body.");
        expect(assignment).toContain("created: Coordinator live fact");
        expect(assignment).toContain("deleted: Coordinator deleted fact");
        expect(assignment).toContain("- [3] [applied] created: not visible to validators");
        expect(assignment).not.toContain("Restricted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("gives a goal-owned pass on the task no memory review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { target, change, roundId } = await soloMemoryTask(db, 2145);
        await change({ description: "Fresh fact", offsetMs: 1_000 });
        const goalOwned = await validationAssignment(db, target, roundId, "Review body.", ulid());
        expect(goalOwned).not.toContain("Review memory changes since the last review:");
        expect(await validationAssignment(db, target, roundId, "Review body.")).toContain(
          "created: Fresh fact",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves the assignment unchanged with nothing to list, memory off, or workers", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, target, change, roundId } = await soloMemoryTask(db, 2141);
        const plain = await validationAssignment(db, target, roundId, "Review body.");
        expect(plain.endsWith("\n\nReview body.")).toBe(true);
        expect(plain).not.toContain("Review memory changes since the last review:");

        await change({ description: "Fresh fact", offsetMs: 1_000 });
        await db
          .update(projects)
          .set({ memoryEnabled: false })
          .where(eq(projects.id, scaffold.projectId));
        expect(await validationAssignment(db, target, roundId, "Review body.")).toBe(plain);

        await db
          .update(projects)
          .set({ memoryEnabled: true })
          .where(eq(projects.id, scaffold.projectId));
        await db
          .insert(workflowRoles)
          .values({ workflowId: scaffold.workflowId, roleId: scaffold.workerRoleId });
        // Declarations alone do not change the task's memory-review audience.
        await db.insert(agents).values({
          taskId: scaffold.taskId,
          roleId: scaffold.workerRoleId,
          wireName: "dev",
          state: "idle",
          stoppedAt: new Date(),
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/dev",
          branchName: "dev",
        });
        expect(await validationAssignment(db, target, roundId, "Review body.")).toBe(plain);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("gives a plan pass the scope line and no memory review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, target, change, roundId } = await soloMemoryTask(db, 2147);
        await change({ description: "Fresh fact", offsetMs: 1_000 });
        const planId = await seedApprovedPlan(db, scaffold.taskId);

        const plan = await validationAssignment(
          db,
          { kind: "plan", taskId: scaffold.taskId, planId },
          roundId,
          "Review body.",
        );
        expect(plan).not.toContain("Review memory changes since the last review:");
        expect(plan).not.toContain("Fresh fact");
        expect(plan.endsWith(`\n\nReview body.\n\n${PLAN_MEMORY_SCOPE}`)).toBe(true);

        const result = await validationAssignment(db, target, roundId, "Review body.");
        expect(result).toContain("created: Fresh fact");
        expect(result).not.toContain(PLAN_MEMORY_SCOPE);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps settled plan passes out of the reviewed window", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, reviewer, reviewedAt, target, change, roundId } = await soloMemoryTask(
          db,
          2148,
        );
        await change({ description: "Fresh fact", offsetMs: 1_000 });
        const planId = await seedApprovedPlan(db, scaffold.taskId);
        const planRound = await seedValidationRound(db, scaffold, {
          target: { targetKind: "plan", planId },
          status: "settled",
          passes: [
            {
              kind: "plan",
              status: "completed",
              validatorAgentId: reviewer.agent.id,
              requestedRoleId: reviewer.roleId,
              requestedRoleSlug: reviewer.roleName,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "system",
            },
          ],
        });
        // The plan pass starts after the change, so it would hide it as a cutoff.
        await db
          .update(validations)
          .set({ createdAt: new Date(reviewedAt.getTime() + 2_000) })
          .where(eq(validations.id, planRound.passes[0]?.id ?? ""));

        expect(await validationAssignment(db, target, roundId, "Review body.")).toContain(
          "created: Fresh fact",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("re-verifies memory from a plan-only review history", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, target, change, reviewedId } = await soloMemoryTask(db, 2149, "plan");
        // Written before the only reviewed pass, a plan pass that never reviews memory.
        await change({ description: "Early fact", offsetMs: -1_000 });

        expect(await planPassesForTarget(db, target)).toMatchObject([
          { purpose: "reverify", reverifyValidationId: reviewedId },
        ]);
        expect(
          await openSoloMemoryReverificationRound(db, {
            taskId: scaffold.taskId,
            attemptId: target.attemptId,
          }),
        ).toBe(true);
        const [pass] = await db
          .select({ assignmentTodoId: validations.assignmentTodoId })
          .from(validations)
          .where(eq(validations.attemptId, target.attemptId));
        const [todo] = await db
          .select({ content: todos.content })
          .from(todos)
          .where(eq(todos.id, pass?.assignmentTodoId ?? ""));
        expect(todo?.content).toContain(
          "task memory has pending changes no Result review has covered",
        );
        expect(todo?.content).toContain("created: Early fact");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("re-verifies changed memory on the last reviewer when nothing else needs review", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, target, change, reviewedId } = await soloMemoryTask(db, 2142);
        expect(await planPassesForTarget(db, target)).toEqual([]);

        await change({ description: "Fresh fact", offsetMs: 1_000 });
        const passes = await planPassesForTarget(db, target);
        expect(passes).toMatchObject([
          { purpose: "reverify", reverifyValidationId: reviewedId, lineageRootFindingIds: [] },
        ]);
        expect(passes[0]?.assignment).toContain("Re-verify memory");

        await db
          .insert(workflowRoles)
          .values({ workflowId: scaffold.workflowId, roleId: scaffold.workerRoleId });
        // Declarations alone do not change the task's memory-review audience.
        await db.insert(agents).values({
          taskId: scaffold.taskId,
          roleId: scaffold.workerRoleId,
          wireName: "dev",
          state: "idle",
          stoppedAt: new Date(),
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/dev",
          branchName: "dev",
        });
        expect(await planPassesForTarget(db, target)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("counts a goalie-requested pass on the task's own validator as reviewed memory", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, target, change, reviewer, reviewedId } = await soloMemoryTask(
          db,
          2150,
          "result",
          "goalie",
        );
        const open = () =>
          openSoloMemoryReverificationRound(db, {
            taskId: scaffold.taskId,
            attemptId: target.attemptId,
          });
        // Listed to the goalie-requested pass: it reviewed this change.
        await change({ description: "Reviewed fact", offsetMs: -1_000 });
        expect(await loadPendingValidationMemoryChanges(db, scaffold.taskId)).toMatchObject({
          lines: [],
          cutoff: { validationId: reviewedId },
          reviewer: { validationId: reviewedId },
        });
        expect(await open()).toBe(false);

        await change({ description: "Later fact", offsetMs: 1_000 });
        const pending = await loadPendingValidationMemoryChanges(db, scaffold.taskId);
        expect(pending.lines.join("\n")).toContain("Later fact");
        expect(pending.lines.join("\n")).not.toContain("Reviewed fact");
        expect(await open()).toBe(true);
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.attemptId, target.attemptId));
        expect(pass).toMatchObject({
          purpose: "reverify",
          validatorAgentId: reviewer.agent.id,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("opens one memory re-verification round per batch of changes", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold, target, change, reviewer } = await soloMemoryTask(db, 2143);
        const open = () =>
          openSoloMemoryReverificationRound(db, {
            taskId: scaffold.taskId,
            attemptId: target.attemptId,
          });
        expect(await open()).toBe(false);

        await change({ description: "Dream fact", offsetMs: 1_000 });
        expect(await open()).toBe(true);
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.attemptId, target.attemptId));
        expect(pass).toMatchObject({
          purpose: "reverify",
          validatorAgentId: reviewer.agent.id,
        });
        const [todo] = await db
          .select({ content: todos.content })
          .from(todos)
          .where(eq(todos.id, pass?.assignmentTodoId ?? ""));
        expect(todo?.content).toContain("created: Dream fact");
        // The live round owns the attempt.
        expect(await open()).toBe(false);

        // A cancelled round is not reopened for the same changes.
        await db
          .update(validations)
          .set({ status: "cancelled" })
          .where(eq(validations.id, pass?.id ?? ""));
        await db
          .update(validationRounds)
          .set({ status: "cancelled" })
          .where(eq(validationRounds.id, pass?.roundId ?? ""));
        expect(await open()).toBe(false);

        await change({ description: "Later fact", offsetMs: 2_000 });
        expect(await open()).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
