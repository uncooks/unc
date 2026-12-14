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
vi.mock("@/server/db/e2e-pglite", () => ({ ensureE2ePgliteBeforeDb: vi.fn() }));

import { GET } from "@/app/api/go/task/[taskId]/route";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

describe("task.get cross-project links", () => {
  it("keeps task.get project-scoped while the id redirect finds the real project", async () => {
    const { db, pglite } = await createTestDatabase();
    state.db = db;
    try {
      const auth = await getAuth();
      const user = await signUpAndCreateOrganization({
        auth,
        email: "cross-project@example.com",
        password: "password12345",
        handle: "cross-project",
        organizationHandle: "cross-project-org",
      });
      const a = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
      });
      const b = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
        taskNumber: 42,
      });
      const ctx = await createTRPCContext(user.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(caller.task.get({ projectId: a.projectId, id: b.taskId })).resolves.toBeNull();
      const response = await GET(new Request(`http://test/api/go/task/${b.taskId}`), {
        params: Promise.resolve({ taskId: b.taskId }),
      });
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(`/cross-project-org/${b.projectSlug}/42`);
    } finally {
      state.db = null;
      await destroyTestDatabase(pglite);
    }
  });
});
