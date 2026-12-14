import { describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as TestDb | null }));
vi.mock("@/server/db/client", async (original) => ({
  ...(await original<typeof import("@/server/db/client")>()),
  getDb: () => {
    if (!state.db) throw new Error("test db not installed");
    return state.db;
  },
}));

import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

/**
 * A legacy task ref carries a task's per-project wire NUMBER, so `task.get`
 * resolves it alongside the ULID selector. `tasks.number` is unique per project
 * only: the dangerous failure here is not a dead link but a link that quietly
 * opens a *different real task* from a sibling project, which is why the
 * neighbour case is asserted explicitly.
 */
describe("task.get by wire number", () => {
  it("resolves a number within its project and never a sibling project's same number", async () => {
    const { db, pglite } = await createTestDatabase();
    state.db = db;
    try {
      const auth = await getAuth();
      const user = await signUpAndCreateOrganization({
        auth,
        email: "task-by-number@example.com",
        password: "password12345",
        handle: "task-by-number",
        organizationHandle: "task-by-number-org",
      });
      // Two projects in the same org, each owning a task numbered 42.
      const a = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
        taskNumber: 42,
      });
      const b = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
        taskNumber: 42,
      });
      expect(a.projectId).not.toBe(b.projectId);
      expect(a.taskId).not.toBe(b.taskId);

      const ctx = await createTRPCContext(user.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // The number resolves to THIS project's task…
      await expect(caller.task.get({ projectId: a.projectId, number: 42 })).resolves.toMatchObject({
        id: a.taskId,
        number: 42,
        projectId: a.projectId,
      });
      // …and the neighbour's identically-numbered task is unreachable from here.
      await expect(caller.task.get({ projectId: b.projectId, number: 42 })).resolves.toMatchObject({
        id: b.taskId,
        projectId: b.projectId,
      });

      // Same shape as the ULID selector — the drawer renders one row type.
      const byNumber = await caller.task.get({ projectId: a.projectId, number: 42 });
      const byId = await caller.task.get({ projectId: a.projectId, id: a.taskId });
      expect(byNumber).toEqual(byId);

      // An unknown number is null, not another project's task.
      await expect(caller.task.get({ projectId: a.projectId, number: 4242 })).resolves.toBeNull();
    } finally {
      state.db = null;
      await destroyTestDatabase(pglite);
    }
  });

  it("requires exactly one selector", async () => {
    const { db, pglite } = await createTestDatabase();
    state.db = db;
    try {
      const auth = await getAuth();
      const user = await signUpAndCreateOrganization({
        auth,
        email: "task-by-number-input@example.com",
        password: "password12345",
        handle: "task-by-number-input",
        organizationHandle: "task-by-number-input-org",
      });
      const a = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
        taskNumber: 7,
      });
      const ctx = await createTRPCContext(user.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.get({ projectId: a.projectId, id: a.taskId, number: 7 }),
      ).rejects.toThrow(/exactly one of id or number/);
      await expect(caller.task.get({ projectId: a.projectId })).rejects.toThrow(
        /exactly one of id or number/,
      );

      // `tasks.number` is a Postgres `integer`. An out-of-range number must be
      // rejected as malformed input; comparing against it raises
      // `out of range for type integer` instead of returning no rows, so an
      // an absurd legacy task ref would surface a DB error rather than a
      // not-found drawer.
      await expect(caller.task.get({ projectId: a.projectId, number: 2147483648 })).rejects.toThrow(
        /BAD_REQUEST|Too big|less than or equal/i,
      );
      // The boundary value itself is valid input — simply not found.
      await expect(
        caller.task.get({ projectId: a.projectId, number: 2147483647 }),
      ).resolves.toBeNull();
    } finally {
      state.db = null;
      await destroyTestDatabase(pglite);
    }
  });
});
