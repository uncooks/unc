import { updateTaskPolicy } from "../helpers/fixtures";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { projects, roles } from "@/server/db/schema";
import { buildCoordinatorInitialPrompt, buildInitialPrompt } from "@/server/engine/lifecycle";
import { buildManagerContext } from "@/server/engine/manager";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { hostExecutionTarget, scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

// Wireframe guidance is the `unc` system memory, listed by title in every
// agent's System Memories block; the system prompt does not repeat it.
function expectNoWireframeGuidance(prompt: string): void {
  expect(prompt).not.toContain("## Wireframes and presented files");
  expect(prompt).not.toContain("[WIREFRAMES]");
  expect(prompt).not.toContain("unc:manager-wireframe-guidance");
}

describe("wireframe system prompt guidance", () => {
  it("leaves wireframe guidance to the system memory and settles goal UI with exact refs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const regular = await scaffoldTask(db, { taskSlug: "wireframe-regular" });
      await db
        .update(projects)
        .set({ managerRoleId: regular.coordinatorRoleId })
        .where(eq(projects.id, regular.projectId));
      const executionTarget = await hostExecutionTarget(db, regular.projectId);

      const coordinator = await buildCoordinatorInitialPrompt(db, {
        taskId: regular.taskId,
        projectId: regular.projectId,
        roleId: regular.coordinatorRoleId,
        executionTarget,
        adapterType: "codex",
      });
      const worker = await buildInitialPrompt(db, {
        wireName: "worker",
        taskId: regular.taskId,
        projectId: regular.projectId,
        roleId: regular.workerRoleId,
        executionTarget,
        adapterType: "codex",
      });
      const manager = await buildManagerContext(db, {
        projectId: regular.projectId,
        creatorId: regular.userId,
      });

      const solo = await scaffoldTask(db, { taskSlug: "wireframe-solo", withWorker: false });
      const soloPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId: solo.taskId,
        projectId: solo.projectId,
        roleId: solo.coordinatorRoleId,
        executionTarget: await hostExecutionTarget(db, solo.projectId),
        adapterType: "codex",
      });

      const collab = await scaffoldTask(db, { taskSlug: "wireframe-collab" });
      await updateTaskPolicy(db, collab.taskId, { kind: "collab" });
      const collabPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId: collab.taskId,
        projectId: collab.projectId,
        roleId: collab.coordinatorRoleId,
        executionTarget: await hostExecutionTarget(db, collab.projectId),
        adapterType: "codex",
      });

      const goal = await scaffoldTask(db, { taskSlug: "wireframe-goal" });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      const goalPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId: goal.taskId,
        projectId: goal.projectId,
        roleId: goal.coordinatorRoleId,
        executionTarget: await hostExecutionTarget(db, goal.projectId),
        adapterType: "codex",
      });

      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, regular.workerRoleId));
      const validator = await buildInitialPrompt(db, {
        wireName: "worker",
        taskId: regular.taskId,
        projectId: regular.projectId,
        roleId: regular.workerRoleId,
        executionTarget,
        adapterType: "codex",
      });

      for (const prompt of [
        coordinator,
        soloPrompt,
        collabPrompt,
        worker,
        manager,
        validator,
        goalPrompt,
      ]) {
        expectNoWireframeGuidance(prompt);
      }
      expect(goalPrompt).toContain(
        "When structural UI is being settled, create or revise an editable wireframe",
      );
      expect(goalPrompt).toContain("Do not demand HTML or a wireframe for every UI change");
      expect(goalPrompt).not.toContain("UI changes if any (always `present_file`)");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
