import { attachFixtureRepository } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * tRPC test for `task.compactAgent` — the UI-triggered request that an agent
 * compact its own conversation history.
 *
 * Covers:
 * - Happy path: sends `CompactAgent` fenced on the agent's execution generation
 *   and returns the runtime's outcome.
 * - `queued` (the agent was mid-turn) is a success, not an error.
 * - Rejects an agent that isn't running — there is nothing to compact.
 * - Rejects when the runtime socket is down.
 * - Rejects when the agent does not belong to the given task (NOT_FOUND).
 * - A runtime NACK (e.g. an adapter that cannot compact) surfaces as
 *   PRECONDITION_FAILED rather than a 500.
 */
/* eslint-disable @typescript-eslint/restrict-loop-expressions */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { TestDb } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import { agents, runtimes, taskStates } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import {
  authorityForRuntime,
  isRuntimeConnected,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";

function ack(status: "applied" | "queued") {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck" as const,
    commandId: "test",
    accepted: true,
    result: { status },
  };
}

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(
    async (_runtimeId, _command, _timeout, _authority, _id, before, fence) => {
      await before?.();
      if (fence) await fence(() => undefined);
      return ack("applied");
    },
  );
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
});

async function adminCaller(db: TestDb) {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: `a-${Date.now()}@example.com`,
    password: "password12345",
    handle: "admin",
    organizationHandle: `org-${Date.now()}`,
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return {
    caller: appRouter.createCaller(ctx),
    accountId: organizationId,
    userId: must(ctx.session, "session").user.id,
  };
}

async function setupProject(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  accountId: string,
) {
  const project = must(
    await caller.projectRemotes.createForAccount({
      accountId,
      slug: `p-${Date.now()}`,
    }),
    "project",
  );
  await attachFixtureRepository(
    db,
    { accountId, projectId: project.id },
    { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
  );
  await seedProjectGitToken(db, { accountId, projectId: project.id, plaintext: "tok" });
  const role = must(
    await caller.role.create({
      projectId: project.id,
      name: "coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    }),
    "role",
  );
  const workflow = must(
    await caller.workflow.create({
      projectId: project.id,
      name: "W",
      coordinatorRoleId: role.id,
      roleIds: [],
    }),
    "workflow",
  );
  const task = must(
    await caller.task.create({
      projectId: project.id,
      workflowId: workflow.id,
      slug: "task-1",
      title: "Task 1",
      content: "Content",
    }),
    "task",
  );
  return { project, role, workflow, task };
}

/** Seed a connected runtime plus one agent on `taskId`, `working` with a pid. */
async function seedLiveAgent(
  db: TestDb,
  accountId: string,
  taskId: string,
  roleId: string,
  overrides: Partial<typeof agents.$inferInsert> = {},
) {
  const runtimeId = crypto.randomUUID();
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId: accountId,
    name: "rt",
    apiKeyHash: "x",
    status: "connected",
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] }],
  });
  await connectTestRuntime(db, runtimeId);
  const [agent] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId,
      roleId,
      state: "working",
      pid: 4242,
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/w1",
      branchName: "b1",
      wireName: "coordinator",
      instanceIndex: 1,
      ...overrides,
    })
    .returning();
  if (!agent) throw new Error("agent insert failed");
  return agent;
}

describe("task.compactAgent", () => {
  it("sends CompactAgent fenced on the execution generation and returns the outcome", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(db, caller, accountId);
      const agent = await seedLiveAgent(db, accountId, task.id, role.id);

      const res = await caller.task.compactAgent({
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });

      expect(res.status).toBe("applied");
      expect(sendRuntimeCommand).toHaveBeenCalledWith(
        agent.runtimeId,
        {
          type: "CompactAgent",
          agentId: String(agent.id),
          expectedExecutionGeneration: agent.executionGeneration,
        },
        undefined,
        authorityForRuntime(must(agent.runtimeId, "runtime")),
        undefined,
        expect.any(Function),
        expect.any(Function),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a paused direct action at the final send boundary without dispatch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId, userId } = await adminCaller(db);
      const { project, role, task } = await setupProject(db, caller, accountId);
      const agent = await seedLiveAgent(db, accountId, task.id, role.id);
      const dispatch = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(
        async (_runtimeId, _command, _timeout, _authority, _id, before, fence) => {
          await before?.();
          await db
            .update(taskStates)
            .set({ pausedAt: new Date(), pausedBy: userId })
            .where(eq(taskStates.taskId, task.id));
          if (fence) await fence(dispatch);
          return ack("applied");
        },
      );
      await expect(
        caller.task.compactAgent({ projectId: project.id, taskId: task.id, agentId: agent.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "Task paused by user." });
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("treats a queued compaction as success", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(db, caller, accountId);
      const agent = await seedLiveAgent(db, accountId, task.id, role.id);
      vi.mocked(sendRuntimeCommand).mockImplementation(
        async (_runtimeId, _command, _timeout, _authority, _id, before, fence) => {
          await before?.();
          if (fence) await fence(() => undefined);
          return ack("queued");
        },
      );

      const res = await caller.task.compactAgent({
        projectId: project.id,
        taskId: task.id,
        agentId: agent.id,
      });

      expect(res.status).toBe("queued");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an agent that is not running", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(db, caller, accountId);
      const agent = await seedLiveAgent(db, accountId, task.id, role.id, {
        state: "unknown",
        pid: null,
      });

      await expect(
        caller.task.compactAgent({
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" } satisfies Partial<TRPCError>);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when the runtime socket is down", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(db, caller, accountId);
      const agent = await seedLiveAgent(db, accountId, task.id, role.id);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      await expect(
        caller.task.compactAgent({
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" } satisfies Partial<TRPCError>);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an agent that belongs to another task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, workflow, task } = await setupProject(db, caller, accountId);
      const other = must(
        await caller.task.create({
          projectId: project.id,
          workflowId: workflow.id,
          slug: "task-2",
          title: "Task 2",
          content: "Content",
        }),
        "other task",
      );
      const agent = await seedLiveAgent(db, accountId, other.id, role.id);

      await expect(
        caller.task.compactAgent({
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" } satisfies Partial<TRPCError>);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("surfaces a runtime rejection as PRECONDITION_FAILED", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role, task } = await setupProject(db, caller, accountId);
      const agent = await seedLiveAgent(db, accountId, task.id, role.id);
      vi.mocked(sendRuntimeCommand).mockRejectedValue(
        new Error("this adapter does not support compaction"),
      );

      await expect(
        caller.task.compactAgent({
          projectId: project.id,
          taskId: task.id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: `Compaction of agent ${String(agent.id)} failed on runtime ${String(agent.runtimeId)}`,
      } satisfies Partial<TRPCError>);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
