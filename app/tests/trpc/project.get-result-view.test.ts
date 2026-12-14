/**
 * Coverage for `project.getResultView` — the ref path's read of one Result by
 * id.
 *
 * The point of the procedure is the Results `task.resultSlice` cannot carry:
 * cancelled ones and accepted ones that did not win. The fence matters as much
 * as the load: the id is an opaque ULID a caller supplies, so a member of
 * project A passing A's project id with B's Result id must get null.
 *
 * The repeatable-read claim is asserted structurally, not by racing anything.
 * The default lane is PGlite — one backend on one connection — where a
 * transaction boundary is unobservable; a real concurrent-lifecycle claim
 * belongs in a `*.postgres.test.ts` spec alongside the other commit-order tests.
 */
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { taskResults } from "@/server/db/schema";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";

const loaderCalls: { isTransaction: boolean }[] = [];
/** Set by the transaction test right before it calls, so the mock can tell the
 *  pooled handle from the transaction one. */
let outerDb: TestDb | null = null;

vi.mock("@/server/engine/results/task-view", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/results/task-view")>(
    "@/server/engine/results/task-view",
  );
  return {
    ...actual,
    loadResultTaskViewById: (db: never, input: never) => {
      // The transaction handle is a different object from the pooled `db`, and
      // that difference is the whole claim: the fan-out reads inside it.
      loaderCalls.push({ isTransaction: db !== outerDb });
      return actual.loadResultTaskViewById(db, input);
    },
  };
});

async function callerFor(db: TestDb, headers: Headers) {
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return appRouter.createCaller(ctx);
}

async function seedProject(db: TestDb, tag: string) {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: `grv-${tag}@example.com`,
    password: "password12345",
    handle: `grv${tag}`,
    organizationHandle: `grv-org-${tag}`,
  });
  const s = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    withWorker: false,
    taskNumber: 11,
    taskSlug: `grv-t-${tag}`,
  });
  return { s, headers, caller: await callerFor(db, headers) };
}

describe("project.getResultView", () => {
  it("loads a cancelled Result and an accepted one that is not the winner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const tag = ulid().slice(0, 8).toLowerCase();
      const { s, caller } = await seedProject(db, tag);

      const cancelled = await seedSubmittedResult(db, s.taskId, "Cancelled work");
      await db
        .update(taskResults)
        .set({ state: "cancelled" })
        .where(eq(taskResults.id, cancelled.resultId));
      const accepted = await seedSubmittedResult(db, s.taskId, "Superseded acceptance");
      await db
        .update(taskResults)
        .set({
          state: "accepted",
          acceptedAt: new Date("2026-01-01T00:00:00.000Z"),
          acceptanceCause: "automatic_acceptance",
        })
        .where(eq(taskResults.id, accepted.resultId));

      const cancelledView = await caller.project.getResultView({
        projectId: s.projectId,
        resultId: cancelled.resultId,
      });
      expect(cancelledView).toMatchObject({ id: cancelled.resultId, state: "cancelled" });
      const acceptedView = await caller.project.getResultView({
        projectId: s.projectId,
        resultId: accepted.resultId,
      });
      expect(acceptedView).toMatchObject({ id: accepted.resultId, state: "accepted" });

      // Exactly what the slice cannot answer: neither is the task's current
      // open Result, and the heavy slice carries only that and the winner.
      const slice = await caller.task.resultSlice({ projectId: s.projectId, taskId: s.taskId });
      expect(slice.currentResult).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a Result id from another project, even to a member of the passed one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const tag = ulid().slice(0, 8).toLowerCase();
      const a = await seedProject(db, `a${tag}`);
      const b = await seedProject(db, `b${tag}`);
      const theirs = await seedSubmittedResult(db, b.s.taskId, "Their work");

      expect(
        await a.caller.project.getResultView({
          projectId: a.s.projectId,
          resultId: theirs.resultId,
        }),
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a non-member with NOT_FOUND", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const tag = ulid().slice(0, 8).toLowerCase();
      const owner = await seedProject(db, tag);
      const mine = await seedSubmittedResult(db, owner.s.taskId, "Owner work");
      const auth = await getAuth();
      const outsider = await signUpAndCreateOrganization({
        auth,
        email: `grv-out-${tag}@example.com`,
        password: "password12345",
        handle: `grvo${tag}`,
        organizationHandle: `grv-out-org-${tag}`,
      });
      const outsiderCaller = await callerFor(db, outsider.headers);
      await expect(
        outsiderCaller.project.getResultView({
          projectId: owner.s.projectId,
          resultId: mine.resultId,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("runs the whole load inside one repeatable-read transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const tag = ulid().slice(0, 8).toLowerCase();
      const { s, caller } = await seedProject(db, tag);
      const seeded = await seedSubmittedResult(db, s.taskId, "Fan-out");
      loaderCalls.length = 0;
      outerDb = db;
      const transaction = vi.spyOn(db, "transaction");

      await caller.project.getResultView({ projectId: s.projectId, resultId: seeded.resultId });

      expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: "repeatable read",
      });
      // `loadOne` fans out into attempts, items, validation links, reviews,
      // receipts, events, publications and callbacks. The handle it gets has to
      // be the transaction's, or those reads see a moving Result.
      expect(loaderCalls).toEqual([{ isTransaction: true }]);
      transaction.mockRestore();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
