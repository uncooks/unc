import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { workflows } from "@/server/db/schema";
import { resolveWorkflowList } from "@/server/engine/task-views";

describe("resolveWorkflowList", () => {
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let db: TestDb;

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  it("filters by isGoalWorkflow and exposes description/isGoalWorkflow", async () => {
    // scaffoldTask seeds one regular (non-goal) workflow named "W".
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

    await db.insert(workflows).values({
      id: ulid(),
      projectId: s.projectId,
      name: "Manager",
      coordinatorRoleId: s.coordinatorRoleId,
      isManagerWorkflow: true,
    });
    expect(
      (await resolveWorkflowList(db, s.projectId, undefined, true)).map((w) => w.name),
    ).not.toContain("Manager");
    const goalList = await resolveWorkflowList(db, s.projectId, true);
    expect(goalList).toHaveLength(1);
    expect(goalList[0]).toMatchObject({
      id: goalWorkflowId,
      name: "Goal",
      description: "Goalie workflow",
      isGoalWorkflow: true,
    });

    const regularList = await resolveWorkflowList(db, s.projectId, false);
    expect(regularList).toHaveLength(1);
    expect(regularList[0]).toMatchObject({
      id: s.workflowId,
      name: "W",
      isGoalWorkflow: false,
    });
    expect(regularList.some((w) => w.id === goalWorkflowId)).toBe(false);
    expect(goalList.some((w) => w.id === s.workflowId)).toBe(false);
  });
});
