import { buildMcpSession, scaffoldTask } from "./fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "./db";
import { formatTaskRef } from "@/lib/unc-ref";
import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import { localReadySessions, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { runtimes } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { RUNTIME_CONNECTION_LEASE_TTL_SECONDS } from "@/server/runtime/connection-lease";

describe("build-mcp-session", () => {
  describe("buildMcpSession()", () => {
    it("derives taskNumber and taskWire from the scaffold, not a hardcoded default", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskNumber: 7, taskSlug: "task-7" });

        const session = buildMcpSession(s, "coordinator");

        expect(s.taskNumber).toBe(7);
        expect(session.taskNumber).toBe(7);
        expect(session.taskWire).toBe(formatTaskRef(s.projectSlug, 7));
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("scaffold-task-slug-collision", () => {
  describe("scaffoldTask() slug collisions", () => {
    it("does not collide on account slug when called twice back-to-back with no accountId", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Back-to-back calls with no artificial delay — regression coverage
        // for ulid() timestamp-prefix collisions within the same millisecond
        // (see fixtures.ts's scaffoldSeq counter, which fixes this
        // deterministically regardless of timing). Pre-fix, the second call's
        // account/user inserts could throw on a unique-slug/email constraint
        // violation; the fact that both calls succeed is itself part of the
        // regression coverage here.
        const first = await scaffoldTask(db);
        const second = await scaffoldTask(db);

        expect(first.accountId).not.toBe(second.accountId);
        expect(first.projectSlug).not.toBe(second.projectSlug);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not collide on project slug when a second task reuses the same accountId", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const first = await scaffoldTask(db);
        // Reusing the same account (but always a fresh project) is the
        // documented pattern for adding a second task under an existing
        // account. The calls need distinct project slugs even when their account IDs match.
        const second = await scaffoldTask(db, {
          accountId: first.accountId,
          userId: first.userId,
          taskNumber: 2,
          taskSlug: "task-2",
        });

        expect(second.accountId).toBe(first.accountId);
        expect(first.projectSlug).not.toBe(second.projectSlug);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("runtime-fixtures", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    resetRuntimeConnectionsForTests();
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
    resetRuntimeConnectionsForTests();
  });

  describe("runtime presence fixtures", () => {
    it("creates a disconnected runtime until connection is explicit", async () => {
      const { runtimeId } = await createTestRuntime(db, { accountId: "owner" });
      expect(await isRuntimeConnectedDb(db, runtimeId)).toBe(false);
      expect(localReadySessions()).toEqual([]);
      const session = await connectTestRuntime(db, runtimeId);
      expect(await isRuntimeConnectedDb(db, runtimeId)).toBe(true);
      expect(localReadySessions()).toEqual([session]);
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(runtime).toMatchObject({
        activeConnectionId: session.connectionId,
        activeConnectionSeq: session.activeConnectionSeq,
        status: "connected",
      });
    });

    it("keeps an explicit session tuple and rejects another runtime's tuple", async () => {
      const { runtimeId } = await createTestRuntime(db, { accountId: "owner" });
      const session = { runtimeId, connectionId: "connection", activeConnectionSeq: 7 };
      await connectTestRuntime(db, runtimeId, { session });
      expect(localReadySessions()).toEqual([session]);
      await expect(
        connectTestRuntime(db, runtimeId, {
          session: { ...session, runtimeId: "another" },
        }),
      ).rejects.toThrow("belongs to another runtime");
      expect(localReadySessions()).toEqual([session]);
      await expect(connectTestRuntime(db, "missing")).rejects.toThrow("is missing");
    });

    it("can seed another process's presence without granting local dispatch", async () => {
      const { runtimeId } = await createTestRuntime(db, { accountId: "owner" });
      const now = new Date();
      await connectTestRuntime(db, runtimeId, { localReady: false, now });
      expect(await isRuntimeConnectedDb(db, runtimeId, { now })).toBe(true);
      expect(localReadySessions()).toEqual([]);
      expect(
        await isRuntimeConnectedDb(db, runtimeId, {
          now: new Date(now.getTime() + RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000 + 1),
        }),
      ).toBe(false);
    });

    it.each([
      ["disconnected status", { status: "disconnected" as const }],
      ["missing connection id", { activeConnectionId: null }],
      ["missing connection sequence", { activeConnectionSeq: null }],
      ["missing lease", { connectionLeaseAt: null }],
      ["expired lease", { connectionLeaseAt: new Date(0) }],
    ])("rejects incomplete durable presence: %s", async (_label, missing) => {
      const { runtimeId } = await createTestRuntime(db, { accountId: "owner" });
      await connectTestRuntime(db, runtimeId);
      await db.update(runtimes).set(missing).where(eq(runtimes.id, runtimeId));
      expect(await isRuntimeConnectedDb(db, runtimeId)).toBe(false);
    });

    it("removes local readiness when its database is returned for reuse", async () => {
      const { runtimeId } = await createTestRuntime(db, { accountId: "owner" });
      await connectTestRuntime(db, runtimeId);
      await destroyTestDatabase(pglite);
      expect(localReadySessions()).toEqual([]);
      ({ db, pglite } = await createTestDatabase());
      expect(await isRuntimeConnectedDb(db, runtimeId)).toBe(false);
      expect(localReadySessions()).toEqual([]);
    });
  });
});
