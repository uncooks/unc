import {
  agentManagerAuthoritySql,
  loadAgentManagerAuthority,
} from "@/server/engine/manager-authority";
import { soloTaskSql, isSoloTask } from "@/server/engine/solo-task";
import { observeCreation } from "../helpers/creation-publication";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agents, projects, roles, tasks, taskStates } from "@/server/db/schema";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { readTaskStatus } from "../helpers/task-lifecycle";

describe("PAT host initial state", () => {
  it("correlates manager and solo metadata to each selected owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const ordinary = await scaffoldTask(db);
      const manager = await scaffoldTask(db, { withWorker: false });
      await updateTaskPolicy(db, manager.taskId, { kind: "manager" });
      const verify = async () => {
        const principals = await db
          .select({ id: agents.id, authority: agentManagerAuthoritySql(agents.id) })
          .from(agents);
        for (const row of principals)
          expect(row.authority, `agent ${row.id}`).toBe(
            await loadAgentManagerAuthority(db, row.id),
          );
        const owners = await db.select({ id: tasks.id, solo: soloTaskSql(tasks.id) }).from(tasks);
        for (const row of owners)
          expect(row.solo, `task ${row.id}`).toBe(await isSoloTask(db, row.id));
      };
      await verify();
      expect(await loadAgentManagerAuthority(db, manager.coordinator.id)).toBe(true);
      await db
        .update(projects)
        .set({ managerRoleId: ordinary.coordinatorRoleId })
        .where(eq(projects.id, ordinary.projectId));
      await verify();
      // Holding the Manager role grants a coordinator nothing outside a Manager task.
      for (const kind of ["regular", "goal", "collab"] as const) {
        await updateTaskPolicy(db, ordinary.taskId, { kind });
        await verify();
        expect(await loadAgentManagerAuthority(db, ordinary.coordinator.id), kind).toBe(false);
      }
      await updateTaskPolicy(db, ordinary.taskId, { kind: "regular" });
      await db
        .update(roles)
        .set({ isValidator: true })
        .where(eq(roles.id, ordinary.coordinatorRoleId));
      await verify();
      await db
        .update(agents)
        .set({ source: "client_mcp" })
        .where(eq(agents.id, ordinary.coordinator.id));
      await verify();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("returns the private singleton with one initial snapshot and no browser task content", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      const input = { userId: scaffold.userId, projectId: scaffold.projectId };
      const observed = observeCreation(scaffold, []);
      const first = await ensureManagerTask(db, input);
      expect(observed.signals).toEqual([
        { type: "taskListChanged", projectId: scaffold.projectId },
      ]);
      expect(first).toMatchObject({ kind: "manager", workflowId: null });
      observed.clear();
      const repeated = await ensureManagerTask(db, input);
      observed.expectNoCreation(first.id);

      expect(repeated.id).toBe(first.id);
      expect(await readTaskStatus(db, first.id)).toBe("created");
      const states = await db.select().from(taskStates).where(eq(taskStates.taskId, first.id));
      expect(states).toHaveLength(1);
      expect(states[0]).toMatchObject({ lifecycleVersion: 1, cycle: 1, phase: "setup" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
