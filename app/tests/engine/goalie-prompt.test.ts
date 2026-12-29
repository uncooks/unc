import { updateTaskPolicy } from "../helpers/fixtures";
import { describe, expect, it, beforeEach } from "vitest";

import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";
import { scaffoldTask, hostExecutionTarget } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";

beforeEach(() => {
  process.env.VITEST = "true";
});

// One shared DB for every case below (goal solo/non-solo, regular) —
// sequential PGlite create/destroy cycles are expensive, and `scaffoldTask`
// already creates a fresh account/project/workflow/task per call, so these
// cases don't need isolated databases from each other.
describe("goalie prompt selection (kind='goal' coordinator)", () => {
  it("selects goalie.md for goal tasks (solo and non-solo) and leaves regular tasks unaffected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // 1. A goal task's coordinator gets goalie.md, not coordinator.md, with
      // placeholders substituted (no raw [ROLE]/[COLLEAGUES]/[PLAN_PATH] leak).
      const goal = await scaffoldTask(db, { taskSlug: "goal-1", taskNumber: 1 });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      const goalPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId: goal.taskId,
        projectId: goal.projectId,
        executionTarget: await hostExecutionTarget(db, goal.projectId),
        roleId: goal.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(goalPrompt).toContain("the goalie");
      expect(goalPrompt).toContain("use `ask_child` with its task ref, then end your turn");
      expect(goalPrompt).toContain(
        "Pass `user_managed` explicitly: true routes child review and questions to members, false keeps goalie management.",
      );
      expect(goalPrompt).toContain(
        "needs members' approval of its exact current Result attempt before you merge or accept it; a resubmission drops that approval",
      );
      expect(goalPrompt).not.toMatch(/set_goal_progress|update_goal_child/);
      expect(goalPrompt).not.toMatch(
        /goal queue|parked on.*queue|scheduler.*concurrency|PAUSE your queue/i,
      );

      expect(goalPrompt).toContain("your own current pending Plan");
      expect(goalPrompt).toContain("long-running **goal** task");
      expect(goalPrompt).not.toContain("You are the coordinator [ROLE] for this task");
      expect(goalPrompt).not.toContain("You are [ROLE] performing a task set by user");
      expect(goalPrompt).toContain("$UNC_AGENT_DIR");
      expect(goalPrompt).not.toContain("[ROLE]");
      expect(goalPrompt).not.toContain("[COLLEAGUES]");
      expect(goalPrompt).not.toContain("[PLAN_PATH]");

      // Validation, review-budget and acceptance mechanics live in the goalie
      // tools and their notices; the prompt keeps only the review sequence.
      expect(goalPrompt).toContain("**Validate** — up to 3 validations at a time");
      expect(goalPrompt).toContain(
        "Validation is mandatory for a goal child: call `request_validation` on the ref its notice names.",
      );
      expect(goalPrompt).toContain("Never merge on your own reading of the code.");
      expect(goalPrompt).toContain("prefer unc refs over dumping text, they can `read` them");
      expect(goalPrompt).toContain("its answer will be delivered to you once it's ready");
      expect(goalPrompt).toContain(
        "Children's accepted document proposals stage privately at the goal.",
      );
      expect(goalPrompt).toContain(
        "In review, a `pct` below 100 reopens the goal: perform extra work",
      );
      expect(goalPrompt).toContain("`workers --help`");
      expect(goalPrompt).toContain("`todos --help`");
      expect(goalPrompt).toContain("`todos assign AGENT --content TEXT`");
      for (const moved of [
        "AskUserQuestion",
        "## Validation decisions",
        "## Goal documents",
        "you do **not** spawn them",
        "combined settlement notice",
        "The budget is five reviewed attempts per Result",
        "there is no separate",
        "If nothing is running",
        "route through `todos answer",
        "On pause/resume",
        "Memory conflicts return as",
        "Resolve publication conflicts",
        "memory gardening",
        "`workers add",
        "Recover first, retire second",
      ])
        expect(goalPrompt).not.toContain(moved);

      // 2. Goal selection wins over solo — a solo goal workflow (no worker
      // roles) still gets goalie.md, not the ordinary coordinator prompt.
      const goalSolo = await scaffoldTask(db, {
        taskSlug: "goal-solo",
        taskNumber: 2,
        withWorker: false,
      });
      await updateTaskPolicy(db, goalSolo.taskId, { kind: "goal" });
      const goalSoloPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId: goalSolo.taskId,
        projectId: goalSolo.projectId,
        executionTarget: await hostExecutionTarget(db, goalSolo.projectId),
        roleId: goalSolo.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(goalSoloPrompt).toContain("the goalie");
      expect(goalSoloPrompt).not.toContain("You are [ROLE] performing a task set by user");

      // 3. A regular task's coordinator is unaffected — still coordinator.md.
      const regular = await scaffoldTask(db, { taskSlug: "regular-1", taskNumber: 3 });
      const regularPrompt = await buildCoordinatorInitialPrompt(db, {
        taskId: regular.taskId,
        projectId: regular.projectId,
        executionTarget: await hostExecutionTarget(db, regular.projectId),
        roleId: regular.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(regularPrompt).toContain("You are the coordinator @");
      expect(regularPrompt).not.toContain("the goalie");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
