import { appRouter } from "@/server/trpc/router";
import { insertProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { workflowRouter } from "@/server/trpc/routers/workflow";
import { countChildPoliciesBlockingWorkflowKindChange } from "@/server/engine/workflow-kind";
import { listLinkedDevTargets } from "@/server/engine/linked-dev-targets";
import { buildMcpSession } from "../helpers/fixtures";
import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { taskRouter } from "@/server/trpc/routers/task";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { makeWorkerValidator, updateTaskPolicy } from "../helpers/fixtures";
/**
 * Coverage for the task-orchestration "settings" mutation cluster:
 * `setWorkflowId`, `setRequirePlanApproval`, `setRunDevServer`,
 * `setWorkerAgentOverrides`.
 *
 * All four share the same shape: getProjectForUser → fetch task → projectId
 * match (else NOT_FOUND) → update → publish signal. No runtime/agent
 * machinery involved. This harness uses the same context pattern as
 * tests/engine/plan-approval.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  projectLinks,
  projects,
  taskStates,
  tasks,
  workflows,
  roles,
  workflowRoles,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";

beforeEach(() => {
  process.env.VITEST = "true";
});

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function buildCtx(db: Awaited<ReturnType<typeof createTestDatabase>>["db"], s: Scaffold) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function taskRow(db: Awaited<ReturnType<typeof createTestDatabase>>["db"], taskId: string) {
  const rows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return rows[0];
}

describe("task-orchestration settings mutations", () => {
  describe("setWorkflowId", () => {
    it("uses live composite state rather than the legacy status when repointing", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const otherWorkflowId = ulid();
        await db.insert(workflows).values({
          id: otherWorkflowId,
          projectId: s.projectId,
          name: "Other",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: false,
        });

        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await caller.setWorkflowId({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: otherWorkflowId,
        });

        const row = await taskRow(db, s.taskId);
        expect(row?.workflowId).toBe(otherWorkflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("allows clearing a standard task's workflowId to null", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await caller.setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: null });

        const row = await taskRow(db, s.taskId);
        expect(row?.workflowId).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a non-existent or archived workflowId with BAD_REQUEST, leaving workflowId untouched", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const originalWorkflowId = (await taskRow(db, s.taskId))?.workflowId;

        // Non-existent workflow id.
        await expect(
          caller.setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: ulid() }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        // Archived (deletedAt set) workflow in the same project.
        const archivedWorkflowId = ulid();
        await db.insert(workflows).values({
          id: archivedWorkflowId,
          projectId: s.projectId,
          name: "Archived",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: false,
          deletedAt: new Date(),
        });
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: archivedWorkflowId,
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const row = await taskRow(db, s.taskId);
        expect(row?.workflowId).toBe(originalWorkflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects pointing a goal task at a non-goal workflow, and a regular task at a goal workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const nonGoalWorkflowId = (await taskRow(db, s.taskId))?.workflowId;
        expect(nonGoalWorkflowId).toBeTruthy();

        const goalWorkflowId = ulid();
        await db.insert(workflows).values({
          id: goalWorkflowId,
          projectId: s.projectId,
          name: "Goal WF",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: true,
        });

        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const originalWorkflowId = must(nonGoalWorkflowId, "nonGoalWorkflowId");

        // Regular task (default kind) pointed at a goal workflow.
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: goalWorkflowId,
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: goalWorkflowId,
          }),
        ).rejects.toThrow('A regular task cannot use goal workflow "Goal WF"');

        // Flip the task to kind='goal' and point it at the non-goal workflow.
        await updateTaskPolicy(db, s.taskId, { kind: "goal" });
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: originalWorkflowId,
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: originalWorkflowId,
          }),
        ).rejects.toThrow(/^A goal task cannot use regular workflow /);

        // Neither rejection mutated workflowId.
        const row = await taskRow(db, s.taskId);
        expect(row?.workflowId).toBe(nonGoalWorkflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects regular↔collab reassignment and clearing a collab workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const standardWorkflowId = must((await taskRow(db, s.taskId))?.workflowId, "workflowId");
        const collabWorkflowId = ulid();
        await db.insert(workflows).values({
          id: collabWorkflowId,
          projectId: s.projectId,
          name: "Collab WF",
          coordinatorRoleId: s.coordinatorRoleId,
          isCollabWorkflow: true,
        });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: collabWorkflowId,
          }),
        ).rejects.toThrow('A regular task cannot use collab workflow "Collab WF"');

        await updateTaskPolicy(db, s.taskId, { kind: "collab", workflowId: collabWorkflowId });
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: standardWorkflowId,
          }),
        ).rejects.toThrow(/^A collab task cannot use regular workflow /);
        await expect(
          caller.setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: null }),
        ).rejects.toThrow("collab tasks require a matching workflow");

        expect((await taskRow(db, s.taskId))?.workflowId).toBe(collabWorkflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses clearing the manager workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const workflowId = ulid();
        await db.insert(workflows).values({
          id: workflowId,
          projectId: s.projectId,
          name: "Manager WF",
          coordinatorRoleId: s.coordinatorRoleId,
          isManagerWorkflow: true,
        });
        await updateTaskPolicy(db, s.taskId, { kind: "manager", workflowId });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: null }),
        ).rejects.toThrow("manager tasks require a matching workflow");
        expect((await taskRow(db, s.taskId))?.workflowId).toBe(workflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("returns NOT_FOUND when taskId belongs to a different project", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const home = await scaffoldTask(db);
        const foreign = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, home));

        await expect(
          caller.setWorkflowId({
            projectId: home.projectId,
            taskId: foreign.taskId,
            workflowId: null,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects repointing or clearing a composite-closed task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "completed" });
        const originalWorkflowId = (await taskRow(db, s.taskId))?.workflowId;
        const otherWorkflowId = ulid();
        await db.insert(workflows).values({
          id: otherWorkflowId,
          projectId: s.projectId,
          name: "Other",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: false,
        });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: otherWorkflowId,
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          caller.setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: null }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        expect((await taskRow(db, s.taskId))?.workflowId).toBe(originalWorkflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("hard-fails an existing task with missing composite state", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const originalWorkflowId = (await taskRow(db, s.taskId))?.workflowId;
        const otherWorkflowId = ulid();
        await db.insert(workflows).values({
          id: otherWorkflowId,
          projectId: s.projectId,
          name: "Other",
          coordinatorRoleId: s.coordinatorRoleId,
          isGoalWorkflow: false,
        });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await db.delete(taskStates).where(eq(taskStates.taskId, s.taskId));
        await expect(
          caller.setWorkflowId({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: otherWorkflowId,
          }),
        ).rejects.toThrow(/has no entity owners/);
        expect((await taskRow(db, s.taskId))?.workflowId).toBe(originalWorkflowId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("setRequirePlanApproval", () => {
    it("toggles the flag on and off, and rejects a foreign-project task with NOT_FOUND", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { requirePlanApproval: false });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await caller.setRequirePlanApproval({
          projectId: s.projectId,
          taskId: s.taskId,
          requirePlanApproval: true,
        });
        expect((await taskRow(db, s.taskId))?.requirePlanApproval).toBe(true);
        expect((await taskRow(db, s.taskId))?.executionPolicy.planApproval).toBe(true);

        await caller.setRequirePlanApproval({
          projectId: s.projectId,
          taskId: s.taskId,
          requirePlanApproval: false,
        });
        expect((await taskRow(db, s.taskId))?.requirePlanApproval).toBe(false);
        expect((await taskRow(db, s.taskId))?.executionPolicy.planApproval).toBe(false);

        const changeToAnswer = async ({ taskId, projectId }: Scaffold) =>
          commitSetupTaskEdit(db, {
            taskId,
            projectId,
            deliverable: "answer",
            requireSetup: false,
            expectedCardChangeSeq: (await taskRow(db, taskId))?.cardChangeSeq ?? undefined,
          });
        await expect(changeToAnswer(s)).rejects.toMatchObject({ reason: "not_setup" });

        const project = await scaffoldTask(db, { taskStatus: "created" });
        const draft = await appRouter.createCaller(buildCtx(db, project)).task.create({
          projectId: project.projectId,
          slug: "approval-draft",
          title: "Approval draft",
          content: "Draft",
          deliverable: "code",
          requirePlanApproval: true,
        });
        const setup = { ...project, taskId: draft.id };
        const setupCaller = taskOrchestrationRouter.createCaller(buildCtx(db, setup));
        await setupCaller.setRequirePlanApproval({
          projectId: setup.projectId,
          taskId: setup.taskId,
          requirePlanApproval: false,
        });
        expect((await taskRow(db, setup.taskId))?.executionPolicy.planApproval).toBe(false);
        const recomputed = await changeToAnswer(setup);
        expect(recomputed.deliveryCode).toBe("not_required");
        expect(recomputed.requirePlanApproval).toBe(false);
        expect(recomputed.executionPolicy.planApproval).toBe(false);
        expect(recomputed.deliveryCode).toBe(recomputed.executionPolicy.deliveryCode);
        expect(recomputed.resultRequirement).toBe(recomputed.executionPolicy.resultRequirement);

        const foreign = await scaffoldTask(db);
        await expect(
          caller.setRequirePlanApproval({
            projectId: s.projectId,
            taskId: foreign.taskId,
            requirePlanApproval: true,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
    it("makes a setup collab's start mode follow approval but never a started collab's", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "created", requirePlanApproval: false });
        await updateTaskPolicy(db, s.taskId, {
          kind: "collab",
          deliveryCode: "not_required",
          resultRequirement: "optional",
        });
        expect((await taskRow(db, s.taskId))?.executionPolicy.startMode).toBe("direct");
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const owner = { projectId: s.projectId, taskId: s.taskId };

        await caller.setRequirePlanApproval({ ...owner, requirePlanApproval: true });
        expect((await taskRow(db, s.taskId))?.executionPolicy).toMatchObject({
          startMode: "plan",
          planApproval: true,
          retention: "conversation",
        });
        await caller.setRequirePlanApproval({ ...owner, requirePlanApproval: false });
        expect((await taskRow(db, s.taskId))?.executionPolicy).toMatchObject({
          startMode: "direct",
          planApproval: false,
        });

        await caller.setRequirePlanApproval({ ...owner, requirePlanApproval: true });
        await db
          .update(taskStates)
          .set({ phase: "plan", planGate: "authoring", cycle: 1 })
          .where(eq(taskStates.taskId, s.taskId));
        await caller.setRequirePlanApproval({ ...owner, requirePlanApproval: false });
        expect((await taskRow(db, s.taskId))?.executionPolicy).toMatchObject({
          startMode: "plan",
          planApproval: false,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("setRunDevServer", () => {
    it("toggles the flag on and off, and rejects a foreign-project task with NOT_FOUND", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await caller.setRunDevServer({
          projectId: s.projectId,
          taskId: s.taskId,
          runDevServer: true,
        });
        expect((await taskRow(db, s.taskId))?.runDevServer).toBe(true);

        await caller.setRunDevServer({
          projectId: s.projectId,
          taskId: s.taskId,
          runDevServer: false,
        });
        expect((await taskRow(db, s.taskId))?.runDevServer).toBe(false);

        const foreign = await scaffoldTask(db);
        await expect(
          caller.setRunDevServer({
            projectId: s.projectId,
            taskId: foreign.taskId,
            runDevServer: true,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("setWorkerAgentOverrides", () => {
    it("persists a non-empty override map, then collapses to null when cleared with an empty map", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: { dev: { type: "claude", model: "opus", effort: "high" } },
          expected: {},
        });
        const withOverrides = await taskRow(db, s.taskId);
        expect(withOverrides?.workerAgentOverrides).toEqual({
          dev: { type: "claude", model: "opus", effort: "high" },
        });

        await caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: {},
          expected: { dev: { type: "claude", model: "opus", effort: "high" } },
        });
        const cleared = await taskRow(db, s.taskId);
        expect(cleared?.workerAgentOverrides).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses an edit built on a map another view replaced, keeping that view's entry", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const b = { type: "claude" as const, model: "opus" };
        const c = { type: "codex" as const, model: "gpt" };
        // Both views read the empty map. View B writes first.
        await caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: { roleA: b },
          expected: {},
        });
        // View A still holds the empty map and edits another role.
        await expect(
          caller.setWorkerAgentOverrides({
            projectId: s.projectId,
            taskId: s.taskId,
            overrides: { roleC: c },
            expected: {},
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          message:
            "Worker settings changed in another view. Review the current settings and try again.",
        });
        expect((await taskRow(db, s.taskId))?.workerAgentOverrides).toEqual({ roleA: b });
        // After reloading the current map, the same edit keeps B's entry.
        await caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: { roleA: b, roleC: c },
          expected: { roleA: b },
        });
        expect((await taskRow(db, s.taskId))?.workerAgentOverrides).toEqual({
          roleA: b,
          roleC: c,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("accepts a second edit built on a default-effort config with an explicit undefined effort", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        // The model picker emits `effort: undefined` for the default effort;
        // JSONB stores the config without the key.
        const first = { dev: { type: "claude" as const, model: "opus", effort: undefined } };
        await caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: first,
          expected: {},
        });
        await caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: { ...first, qa: { type: "codex", model: "gpt" } },
          expected: first,
        });
        expect((await taskRow(db, s.taskId))?.workerAgentOverrides).toEqual({
          dev: { type: "claude", model: "opus" },
          qa: { type: "codex", model: "gpt" },
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("returns NOT_FOUND when taskId belongs to a different project", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const foreign = await scaffoldTask(db);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        await expect(
          caller.setWorkerAgentOverrides({
            projectId: s.projectId,
            taskId: foreign.taskId,
            overrides: { dev: { type: "claude", model: "opus" } },
            expected: {},
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("setValidationEffort", () => {
    it("persists every effort level when the workflow has a validator role, and rejects a foreign task with NOT_FOUND", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        // Mark the scaffold's worker role as the validator.
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        for (const effort of ["light", "medium", "full", "off"] as const) {
          await caller.setValidationEffort({ projectId: s.projectId, taskId: s.taskId, effort });
          expect((await taskRow(db, s.taskId))?.validationEffort).toBe(effort);
        }

        const foreign = await scaffoldTask(db);
        await expect(
          caller.setValidationEffort({
            projectId: s.projectId,
            taskId: foreign.taskId,
            effort: "light",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a non-off effort when the workflow has no validator role, but always allows off", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db); // worker role is NOT a validator here
        await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, s.taskId));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        for (const effort of ["light", "medium", "full"] as const) {
          await expect(
            caller.setValidationEffort({ projectId: s.projectId, taskId: s.taskId, effort }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /no validator role/ });
        }
        // The stored value is untouched by the rejections, and dialing back to
        // off never requires a validator.
        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("light");
        await caller.setValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          effort: "off",
        });
        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("off");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects non-off effort when legacy/concurrent data has multiple validator roles", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const secondRoleId = ulid();
        await db.insert(roles).values({
          id: secondRoleId,
          projectId: s.projectId,
          name: "second-validator",
          description: "legacy conflicting validator",
          systemPrompt: "validate",
          agent: { type: "claude", model: "opus" },
          isValidator: true,
        });
        await db.insert(workflowRoles).values({
          workflowId: s.workflowId,
          roleId: secondRoleId,
        });

        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.setValidationEffort({
            projectId: s.projectId,
            taskId: s.taskId,
            effort: "full",
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /exactly one/ });
        expect((await taskRow(db, s.taskId))?.validationEffort).toBe("off");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects goal tasks and Manager tasks of either deliverable", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        // A goal has no task-level pass — per-child effort lives on
        // setGoalChildValidationEffort.
        await updateTaskPolicy(db, s.taskId, { kind: "goal" });
        await expect(
          caller.setValidationEffort({ projectId: s.projectId, taskId: s.taskId, effort: "light" }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /setGoalChildValidationEffort/ });

        // A Manager task has no validation, Code or not.
        for (const deliveryCode of ["not_required", "required"] as const) {
          await updateTaskPolicy(db, s.taskId, {
            kind: "manager",
            deliveryCode,
            resultRequirement: "optional",
          });
          await expect(
            caller.setValidationEffort({
              projectId: s.projectId,
              taskId: s.taskId,
              effort: "light",
            }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /Manager tasks have none/ });
          expect((await taskRow(db, s.taskId))?.validationEffort).toBe("off");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("accepts Other and Collab tasks with a validator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

        for (const kind of ["regular", "collab"] as const) {
          await updateTaskPolicy(db, s.taskId, {
            kind,
            deliveryCode: "not_required",
            resultRequirement: "optional",
          });
          await caller.setValidationEffort({
            projectId: s.projectId,
            taskId: s.taskId,
            effort: kind === "regular" ? "light" : "medium",
          });
          expect((await taskRow(db, s.taskId))?.validationEffort).toBe(
            kind === "regular" ? "light" : "medium",
          );
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("setGoalChildValidationEffort", () => {
    it("sets, overrides, and deletes per-workflow child-effort entries, nulling the map when it empties", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        await updateTaskPolicy(db, s.taskId, { kind: "goal" });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const otherWf = ulid();
        await db.insert(workflows).values({
          id: otherWf,
          projectId: s.projectId,
          name: "Other",
          coordinatorRoleId: s.coordinatorRoleId,
        });

        await caller.setGoalChildValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: s.workflowId,
          effort: "full",
        });
        expect((await taskRow(db, s.taskId))?.goalChildValidationEffort).toEqual({
          [s.workflowId]: "full",
        });

        // A second workflow joins the map; the first entry is kept.
        await caller.setGoalChildValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: otherWf,
          effort: "off",
        });
        expect((await taskRow(db, s.taskId))?.goalChildValidationEffort).toEqual({
          [s.workflowId]: "full",
          [otherWf]: "off",
        });

        // Overwriting an existing key replaces just that entry.
        await caller.setGoalChildValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: s.workflowId,
          effort: "medium",
        });
        expect((await taskRow(db, s.taskId))?.goalChildValidationEffort).toEqual({
          [s.workflowId]: "medium",
          [otherWf]: "off",
        });

        // effort: null deletes the key; the map collapses to null when empty.
        await caller.setGoalChildValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: s.workflowId,
          effort: null,
        });
        expect((await taskRow(db, s.taskId))?.goalChildValidationEffort).toEqual({
          [otherWf]: "off",
        });
        await caller.setGoalChildValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId: otherWf,
          effort: null,
        });
        expect((await taskRow(db, s.taskId))?.goalChildValidationEffort).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a non-goal task and a foreign-project task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db); // regular task
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.setGoalChildValidationEffort({
            projectId: s.projectId,
            taskId: s.taskId,
            workflowId: s.workflowId,
            effort: "light",
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /only on goal tasks/ });

        const foreign = await scaffoldTask(db);
        await expect(
          caller.setGoalChildValidationEffort({
            projectId: s.projectId,
            taskId: foreign.taskId,
            workflowId: s.workflowId,
            effort: "light",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("collab child-workflow policy", () => {
  async function collabWithLink(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const s = await scaffoldTask(db);
    await updateTaskPolicy(db, s.taskId, { kind: "collab", deliveryCode: "not_required" });
    const t = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      taskNumber: 1,
      repository: false,
    });
    const linkId = ulid();
    await db.insert(projectLinks).values({
      id: linkId,
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: t.projectId,
    });
    const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
    return { s, t, linkId, caller };
  }
  const cfg = { type: "claude" as const, model: "opus" };

  it("keeps a linked Goal restriction while Git is unavailable, across edits and reattachment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, t, caller } = await collabWithLink(db);
      const projectId = t.projectId;
      const session = buildMcpSession(s, "coordinator", {
        taskKind: "collab",
        childParent: "collab",
        scopeTaskId: s.taskId,
      });
      const discover = async () =>
        (await listLinkedDevTargets(db, session)).find((row) => row.projectId === projectId);
      const choices = async () =>
        (
          await workflowRouter
            .createCaller(buildCtx(db, s))
            .childConfigs({ projectId, includeGoal: true })
        ).map((w) => w.id);
      const goalId = ulid(),
        second = ulid();
      const base = { projectId, coordinatorRoleId: t.coordinatorRoleId };
      await db.insert(workflows).values([
        { ...base, id: goalId, name: "Goal", isGoalWorkflow: true },
        { ...base, id: second, name: "Second" },
      ]);
      const attach = () =>
        db.transaction((tx) =>
          insertProjectRemote(tx, {
            accountId: s.accountId,
            projectId,
            gitProvider: "github",
            origin: "https://github.com",
            repoUrl: "https://github.com/team/work",
            defaultBranch: "trunk",
            state: "attached",
            forgeRepoId: "42",
          }),
        );
      const remote = await attach();
      const goalOnly = { [`${goalId}:${t.coordinatorRoleId}`]: cfg };
      const standard = { [`${second}:${t.coordinatorRoleId}`]: cfg };
      const write = (overrides: Record<string, typeof cfg>, expected: Record<string, typeof cfg>) =>
        caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          childPolicyKind: "collab",
          overrides,
          expected,
          childGroups: [{ projectId, staysRestricted: true }],
        });
      const blockers = () =>
        countChildPoliciesBlockingWorkflowKindChange(db, second, {
          isGoalWorkflow: true,
          isCollabWorkflow: false,
        });
      expect(await choices()).toContain(goalId);
      await write(goalOnly, {});
      expect(await discover()).toMatchObject({
        hasRepo: true,
        defaultBranch: "trunk",
        workflows: [{ id: goalId }],
      });
      await db.transaction(async (tx) => {
        await retireProjectRemote(tx, remote, "retiring");
        await retireProjectRemote(tx, remote, "retired");
      });
      expect((await choices()).sort()).toEqual([t.workflowId, second].sort());
      expect(await discover()).toMatchObject({
        hasRepo: false,
        defaultBranch: null,
        workflows: [],
      });
      await write({ ...goalOnly, ...standard }, goalOnly);
      expect(await discover()).toMatchObject({ workflows: [{ id: second }] });
      expect(await blockers()).toBe(1);
      await attach();
      expect((await discover())?.workflows.map((w) => w.id).sort()).toEqual(
        [second, goalId].sort(),
      );
      expect(await blockers()).toBe(0);
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, projectId));
      expect(await discover()).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts own and linked workflows, refuses collab, unlinked and repo-less goal keys, and keeps stale keys", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, t, linkId, caller } = await collabWithLink(db);
      const write = (overrides: Record<string, typeof cfg>, expected: Record<string, typeof cfg>) =>
        caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides,
          expected,
          childPolicyKind: "collab",
        });
      const own = { [`${s.workflowId}:${s.coordinatorRoleId}`]: cfg };
      const linked = { [`${t.workflowId}:${t.coordinatorRoleId}`]: cfg };
      await write({ ...own, ...linked }, {});
      expect((await taskRow(db, s.taskId))?.workerAgentOverrides).toEqual({ ...own, ...linked });

      // Without the kind the Subtasks control sends, only a goal accepts keys.
      await expect(
        caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides: own,
          expected: { ...own, ...linked },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const collabWf = ulid();
      await db.insert(workflows).values({
        id: collabWf,
        projectId: s.projectId,
        name: "CW",
        coordinatorRoleId: s.coordinatorRoleId,
        isCollabWorkflow: true,
      });
      await expect(
        write(
          { ...own, ...linked, [`${collabWf}:${s.coordinatorRoleId}`]: cfg },
          { ...own, ...linked },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /collab workflow/ });

      const goalWf = ulid();
      await db.insert(workflows).values({
        id: goalWf,
        projectId: t.projectId,
        name: "GW",
        coordinatorRoleId: t.coordinatorRoleId,
        isGoalWorkflow: true,
      });
      await expect(
        write(
          { ...own, ...linked, [`${goalWf}:${t.coordinatorRoleId}`]: cfg },
          { ...own, ...linked },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: /without a repository/ });

      // After the unlink the linked key is stale: re-adding it is refused, but
      // editing the own group while keeping it is accepted.
      await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
      await write(linked, { ...own, ...linked });
      expect((await taskRow(db, s.taskId))?.workerAgentOverrides).toEqual(linked);
      await write({}, linked);
      await expect(write(linked, {})).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: /not in this project or a linked project/,
      });

      // A view still showing a collab cannot edit the policy of a regular task.
      await updateTaskPolicy(db, s.taskId, { kind: "regular" });
      await expect(write(own, {})).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a Subtasks claim the stored policy contradicts, whatever workflows the view listed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, t, caller } = await collabWithLink(db);
      // The linked project gains a workflow another view restricted it to.
      const added = ulid();
      await db.insert(workflows).values({
        id: added,
        projectId: t.projectId,
        name: "Added",
        coordinatorRoleId: t.coordinatorRoleId,
      });
      const onlyAdded = { [`${added}:${t.coordinatorRoleId}`]: cfg };
      const listed = { [`${t.workflowId}:${t.coordinatorRoleId}`]: cfg };
      await db.update(tasks).set({ workerAgentOverrides: onlyAdded }).where(eq(tasks.id, s.taskId));
      const write = (
        overrides: Record<string, typeof cfg>,
        expected: Record<string, typeof cfg>,
        claim: { wasUnrestricted?: true; staysRestricted?: true },
      ) =>
        caller.setWorkerAgentOverrides({
          projectId: s.projectId,
          taskId: s.taskId,
          overrides,
          expected,
          childPolicyKind: "collab",
          childGroups: [{ projectId: t.projectId, ...claim }],
        });
      // A view still listing only the old workflow shows the group unrestricted.
      await expect(
        write({ ...onlyAdded, ...listed }, onlyAdded, {
          wasUnrestricted: true,
          staysRestricted: true,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // A view that saw the restriction narrows it, but cannot empty it.
      await expect(write({}, onlyAdded, { staysRestricted: true })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await write({ ...onlyAdded, ...listed }, onlyAdded, { staysRestricted: true });
      expect((await taskRow(db, s.taskId))?.workerAgentOverrides).toEqual({
        ...onlyAdded,
        ...listed,
      });
      // The own project is still unrestricted: a first restriction there passes.
      const own = { [`${s.workflowId}:${s.coordinatorRoleId}`]: cfg };
      await caller.setWorkerAgentOverrides({
        projectId: s.projectId,
        taskId: s.taskId,
        overrides: { ...onlyAdded, ...listed, ...own },
        expected: { ...onlyAdded, ...listed },
        childPolicyKind: "collab",
        childGroups: [{ projectId: s.projectId, wasUnrestricted: true, staysRestricted: true }],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("validates collab per-child effort and fences it by parent kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, t, linkId, caller } = await collabWithLink(db);
      const effort = (
        workflowId: string,
        value: "off" | "light" | null,
        parentKind: "collab" | "absent" = "collab",
      ) =>
        caller.setGoalChildValidationEffort({
          projectId: s.projectId,
          taskId: s.taskId,
          workflowId,
          effort: value,
          ...(parentKind === "collab" ? { parentKind } : {}),
        });
      const goalWf = ulid();
      await db.insert(workflows).values({
        id: goalWf,
        projectId: t.projectId,
        name: "GW",
        coordinatorRoleId: t.coordinatorRoleId,
        isGoalWorkflow: true,
      });
      await expect(effort(goalWf, "off")).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(effort(t.workflowId, "light")).rejects.toMatchObject({
        message: /no validator role/,
      });
      await effort(t.workflowId, "off");
      await expect(effort(t.workflowId, "off", "absent")).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await makeWorkerValidator(db, s.workerRoleId);
      await effort(s.workflowId, "light");
      expect((await taskRow(db, s.taskId))?.goalChildValidationEffort).toEqual({
        [t.workflowId]: "off",
        [s.workflowId]: "light",
      });

      await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
      await expect(effort(t.workflowId, "off")).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await effort(t.workflowId, null);

      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      await expect(effort(s.workflowId, null)).rejects.toMatchObject({ code: "CONFLICT" });
      // A view still showing a collab conflicts with a regular task too; an
      // unqualified request keeps the goal contract's BAD_REQUEST.
      await updateTaskPolicy(db, s.taskId, { kind: "regular" });
      await expect(effort(s.workflowId, null)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(effort(s.workflowId, null, "absent")).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("settings participation", () => {
  it.each(["workflow", "approval", "devServer", "overrides", "validation", "text"] as const)(
    "enrolls the human editing %s without changing authorship",
    async (setting) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "created" });
        const peerId = await createParticipationPeer(db, s.accountId);
        const context = buildCtx(db, { ...s, userId: peerId });
        const caller = taskOrchestrationRouter.createCaller(context);
        const owner = { projectId: s.projectId, taskId: s.taskId };
        const edit = async () => {
          switch (setting) {
            case "workflow":
              return caller.setWorkflowId({ ...owner, workflowId: null });
            case "approval":
              return caller.setRequirePlanApproval({ ...owner, requirePlanApproval: false });
            case "devServer":
              return caller.setRunDevServer({ ...owner, runDevServer: true });
            case "overrides":
              return caller.setWorkerAgentOverrides({
                ...owner,
                overrides: {},
                expected: {},
              });
            case "validation":
              return caller.setValidationEffort({ ...owner, effort: "off" });
            case "text":
              return taskRouter.createCaller(context).update({ ...owner, title: "Peer's title" });
          }
        };
        await edit();
        await edit();
        await expectTaskParticipation(db, s.taskId, s.userId, [peerId]);
        expect((await taskRow(db, s.taskId))?.createdBy).toBe(s.userId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not enroll a rejected setting edit or a text edit rolled back after capture", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "created" });
      const peerId = await createParticipationPeer(db, s.accountId);
      const context = buildCtx(db, { ...s, userId: peerId });
      await expect(
        taskOrchestrationRouter
          .createCaller(context)
          .setWorkflowId({ projectId: s.projectId, taskId: s.taskId, workflowId: ulid() }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expectTaskParticipation(db, s.taskId, s.userId);
      const before = await taskRow(db, s.taskId);
      const boundary = productionTaskEntityMutationBoundary(db);
      const mutate = boundary.mutateInTransaction.bind(boundary);
      const spy = vi
        .spyOn(boundary, "mutateInTransaction")
        .mockImplementationOnce(async (...args) => {
          await mutate(...args);
          throw new Error("rollback human edit");
        });
      try {
        await expect(
          taskRouter
            .createCaller(context)
            .update({ projectId: s.projectId, taskId: s.taskId, title: "Do not commit" }),
        ).rejects.toThrow("rollback human edit");
      } finally {
        spy.mockRestore();
      }
      await expectTaskParticipation(db, s.taskId, s.userId);
      expect((await taskRow(db, s.taskId))?.title).toBe(before?.title);
      expect((await taskRow(db, s.taskId))?.cardChangeSeq).toBe(before?.cardChangeSeq);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
