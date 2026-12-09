import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { taskStates, tasks } from "@/server/db/schema";
import { resolveTaskState } from "@/server/task-state/resolve";
import { taskStatusFilterSql } from "@/server/task-state/query";
import { taskStateStatusLabel, taskStatusEnum } from "@/lib/task-state/dashboard";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("taskStatusFilterSql", () => {
  it("selects exactly the tasks whose status label is listed and ignores an empty list", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const byStatus = new Map<string, string>();
      for (const status of taskStatusEnum) {
        const fixture = await scaffoldTask(db, { taskStatus: status, withWorker: false });
        const state = await resolveTaskState(db, fixture.taskId);
        if (state === null) throw new Error(`${status} state missing`);
        expect(taskStateStatusLabel(state)).toBe(status);
        byStatus.set(status, fixture.taskId);
      }
      const select = async (statuses: (typeof taskStatusEnum)[number][]) =>
        (
          await db
            .select({ id: tasks.id })
            .from(tasks)
            .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
            .where(taskStatusFilterSql(statuses))
        )
          .map((row) => row.id)
          .sort();
      for (const status of taskStatusEnum) {
        expect(await select([status])).toEqual([byStatus.get(status)]);
      }
      expect(await select(["created", "failed"])).toEqual(
        [byStatus.get("created"), byStatus.get("failed")].sort(),
      );
      expect(taskStatusFilterSql([])).toBeUndefined();
      expect(await select([])).toHaveLength(taskStatusEnum.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
