/**
 * Who may see the opencode recovery panel.
 *
 * The panel drives endpoints that all sit behind `assertCanManageRuntime`,
 * and its first action stops the agent. So the gate has to be answered before
 * anything is rendered, and it cannot be `assertCanManageRuntime` itself: an
 * org member who can read the task needs `canManage: false`, not a FORBIDDEN
 * error thrown after they have already killed the agent.
 *
 * It also must not take a `runtimeId` from the client. A plain query keyed on
 * one would let any signed-in user probe another tenant's runtime for its
 * existence and capability set, so the runtime is resolved from the agent row
 * inside the already-authorized task context.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const connection = vi.hoisted(() => ({ connected: true, capable: true }));

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    isRuntimeConnected: () => connection.connected,
    runtimeHasCapability: () => connection.capable,
  };
});

import { accounts, agents, members, runtimes, users } from "@/server/db/schema";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";

function caller(db: TestDb, userId: string, accountId: string | null) {
  return runtimeRouter.createCaller({
    db,
    session: {
      session: {
        id: `sess-${userId}`,
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: `${userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

/** A second person in the same org, at the given role. */
async function addMember(db: TestDb, accountId: string, role: "admin" | "member") {
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    name: role,
    email: `${userId}@test.local`,
  });
  await db.insert(members).values({
    id: crypto.randomUUID(),
    organizationId: accountId,
    userId,
    role,
    createdAt: new Date(),
  });
  return userId;
}

async function scaffold(db: TestDb) {
  const accountId = crypto.randomUUID();
  const { runtimeId } = await createTestRuntime(db, {
    accountId,
  });
  const seeded = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
  });
  // The runtime and the project have to belong to the same account for an
  // admin of one to be an admin of the other.
  await db.update(runtimes).set({ accountId: seeded.accountId }).where(eq(runtimes.id, runtimeId));
  return { ...seeded, runtimeId };
}

beforeEach(() => {
  connection.connected = true;
  connection.capable = true;
});

describe("agentAuthAvailability", () => {
  it("resolves the runtime from the agent row for an admin of its account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const result = await caller(db, s.userId, s.accountId).agentAuthAvailability({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinatorAgentId,
      });
      expect(result).toEqual({
        runtimeId: s.runtimeId,
        runtimeKind: "shared",
        assigneeName: null,
        sealingAccountId: s.accountId,
        canManage: true,
        supportsOpencodeAuth: true,
        envEditable: true,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("answers canManage:false for a member of the same org rather than throwing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const memberId = await addMember(db, s.accountId, "member");
      const result = await caller(db, memberId, s.accountId).agentAuthAvailability({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinatorAgentId,
      });
      // They can read the task, so the status line renders. They cannot
      // change credentials, so the panel must not offer to stop the agent.
      expect(result.canManage).toBe(false);
      expect(result.supportsOpencodeAuth).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("denies a caller with no access to the project outright", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const outsiderId = crypto.randomUUID();
      await db.insert(users).values({
        id: outsiderId,
        name: "outsider",
        email: `${outsiderId}@test.local`,
      });
      await expect(
        caller(db, outsiderId, null).agentAuthAvailability({
          projectId: s.projectId,
          taskId: s.taskId,
          agentId: s.coordinatorAgentId,
        }),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports canManage:false when the runtime belongs to another account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      // Someone else's runtime, running an agent on a task this user can see.
      const otherAccountId = crypto.randomUUID();
      await db
        .insert(accounts)
        .values({ id: otherAccountId, slug: "other-auth-account", createdAt: new Date() });
      await db
        .update(runtimes)
        .set({ accountId: otherAccountId })
        .where(eq(runtimes.id, s.runtimeId));
      const result = await caller(db, s.userId, s.accountId).agentAuthAvailability({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinatorAgentId,
      });
      expect(result).toEqual({
        runtimeId: null,
        runtimeKind: null,
        assigneeName: null,
        sealingAccountId: null,
        canManage: false,
        supportsOpencodeAuth: false,
        envEditable: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports the capability as absent for a runtime that cannot serve the flow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      connection.capable = false;
      let result = await caller(db, s.userId, s.accountId).agentAuthAvailability({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinatorAgentId,
      });
      expect(result.supportsOpencodeAuth).toBe(false);

      // An older runtime still produces the wrong-key auth failure this panel
      // keys on, so without this half it would show controls whose commands
      // fail before dispatch.
      connection.capable = true;
      connection.connected = false;
      result = await caller(db, s.userId, s.accountId).agentAuthAvailability({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinatorAgentId,
      });
      expect(result.supportsOpencodeAuth).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets Dedicated assignees and admins edit credentials and names the assignee for other members", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      await db
        .update(runtimes)
        .set({ assigneeUserId: s.userId })
        .where(eq(runtimes.id, s.runtimeId));
      await db.update(users).set({ name: "Alice" }).where(eq(users.id, s.userId));
      await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
      const input = { projectId: s.projectId, taskId: s.taskId, agentId: s.coordinatorAgentId };
      expect(await caller(db, s.userId, s.accountId).agentAuthAvailability(input)).toEqual({
        runtimeId: s.runtimeId,
        runtimeKind: "dedicated",
        assigneeName: "Alice",
        sealingAccountId: s.accountId,
        canManage: true,
        envEditable: true,
        supportsOpencodeAuth: true,
      });
      const admin = await addMember(db, s.accountId, "admin");
      expect(await caller(db, admin, s.accountId).agentAuthAvailability(input)).toMatchObject({
        canManage: true,
        envEditable: true,
      });
      const member = await addMember(db, s.accountId, "member");
      expect(await caller(db, member, s.accountId).agentAuthAvailability(input)).toEqual({
        runtimeId: s.runtimeId,
        runtimeKind: "dedicated",
        assigneeName: "Alice",
        sealingAccountId: null,
        canManage: false,
        envEditable: false,
        supportsOpencodeAuth: true,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows account admins separately from the project owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const admin = await addMember(db, s.accountId, "admin");
      expect(
        await caller(db, admin, s.accountId).agentAuthAvailability({
          projectId: s.projectId,
          taskId: s.taskId,
          agentId: s.coordinatorAgentId,
        }),
      ).toMatchObject({ canManage: true, envEditable: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a missing runtime distinctly and refuses mismatched task/project joins", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const input = { projectId: s.projectId, taskId: s.taskId, agentId: s.coordinatorAgentId };
      const empty = {
        runtimeId: null,
        runtimeKind: null,
        assigneeName: null,
        sealingAccountId: null,
        canManage: false,
        envEditable: false,
        supportsOpencodeAuth: false,
      };
      expect(
        await caller(db, s.userId, s.accountId).agentAuthAvailability({
          ...input,
          taskId: "other-task",
        }),
      ).toEqual(empty);
      await db.update(agents).set({ runtimeId: null }).where(eq(agents.id, s.coordinatorAgentId));
      expect(await caller(db, s.userId, s.accountId).agentAuthAvailability(input)).toEqual(empty);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("honours no runtime the client names, only the agent's own", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const other = await scaffold(db);
      // A real agent id, but from another task. The query is scoped by task
      // AND project, so it resolves nothing rather than reaching across.
      const result = await caller(db, s.userId, s.accountId).agentAuthAvailability({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: other.coordinatorAgentId,
      });
      expect(result).toEqual({
        runtimeId: null,
        runtimeKind: null,
        assigneeName: null,
        sealingAccountId: null,
        canManage: false,
        supportsOpencodeAuth: false,
        envEditable: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
