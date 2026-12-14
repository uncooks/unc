import { OwnerContext, lockTaskOwner } from "@/server/task-state/owner-context";
import { describe, expect, it } from "vitest";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("project serial allocation", () => {
  it("atomically allocates each number once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      const allocated = await Promise.all(
        Array.from({ length: 24 }, () =>
          allocateTaskOwnedProjectSerial(db, scaffold.taskId, "validation"),
        ),
      );
      expect(allocated.map((row) => row.number).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 24 }, (_, index) => index + 1),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("allocates against the exact transaction's held task owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      await db.transaction(async (tx) => {
        const owners = OwnerContext.open(tx);
        await lockTaskOwner(tx, owners, scaffold.taskId, "share");
        expect(await allocateTaskOwnedProjectSerial(tx, scaffold.taskId, "validation")).toEqual({
          projectId: scaffold.projectId,
          number: 1,
        });
        expect(await allocateTaskOwnedProjectSerial(tx, scaffold.taskId, "validation")).toEqual({
          projectId: scaffold.projectId,
          number: 2,
        });
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
