import { sealTestSecret } from "../helpers/secrets";
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any, @typescript-eslint/restrict-loop-expressions */
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { TestDb } from "../helpers/db";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { agents, events } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

async function adminCaller(db: TestDb) {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: "admin@example.com",
    password: "password12345",
    handle: "admin",
    organizationHandle: "test-org",
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), organizationId };
}

describe("task.sidebarContext — token usage and context length", () => {
  it("1. Prefers new cumulative TokenUsage over old AgentMessage sum", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);

      // Create project via tRPC
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-token-usage",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

      // Create role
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

      // Create workflow
      const workflow = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "W",
          coordinatorRoleId: role.id,
          roleIds: [],
        }),
        "workflow",
      );

      // Create task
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

      // Create an agent for the task
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();

      if (!agent) {
        throw new Error("Failed to create agent");
      }

      // Seed one AgentMessage event with usage { inputTokens: 10, outputTokens: 5 }
      await db.insert(events).values({
        id: ulid(),
        taskId: task.id,
        agentId: agent.id,
        eventType: "AgentMessage",
        source: "runtime",
        payload: {
          type: "AgentMessage",
          responseId: "1",
          text: "hello",
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        } as any,
      });

      // Set cumulative token usage on the agent row (999/888) — overrides AgentMessage sum
      await db
        .update(agents)
        .set({
          tokenUsage: {
            main: {
              inputTokens: 999,
              outputTokens: 888,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          },
        })
        .where(eq(agents.id, agent.id));

      const result = await caller.task.sidebarContext({
        projectId: project.id,
        taskId: task.id,
      });

      // Assert: should return agent column values (999/888), not AgentMessage sum (10/5)
      expect(result?.tokenUsage).toHaveLength(1);
      expect(result?.tokenUsage[0]).toMatchObject({
        agentId: agent.id,
        inputTokens: 999,
        outputTokens: 888,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("2. Falls back to AgentMessage sum for agents without TokenUsage events", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-agent-msg-sum",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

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
          slug: "task-2",
          title: "Task 2",
          content: "Content",
        }),
        "task",
      );

      // Create an agent for the task
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();

      if (!agent) {
        throw new Error("Failed to create agent");
      }

      // Seed two AgentMessage events with usage inputTokens: 10 and 20
      await db.insert(events).values([
        {
          id: ulid(),
          taskId: task.id,
          agentId: agent.id,
          eventType: "AgentMessage",
          source: "runtime",
          payload: {
            type: "AgentMessage",
            responseId: "1",
            text: "hello",
            usage: {
              inputTokens: 10,
              outputTokens: 2,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          } as any,
        },
        {
          id: ulid(),
          taskId: task.id,
          agentId: agent.id,
          eventType: "AgentMessage",
          source: "runtime",
          payload: {
            type: "AgentMessage",
            responseId: "2",
            text: "world",
            usage: {
              inputTokens: 20,
              outputTokens: 3,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          } as any,
        },
      ]);

      const result = await caller.task.sidebarContext({
        projectId: project.id,
        taskId: task.id,
      });

      // Assert: should return sum of AgentMessage events (30 input, 5 output)
      expect(result?.tokenUsage).toHaveLength(1);
      expect(result?.tokenUsage[0]).toMatchObject({
        agentId: agent.id,
        inputTokens: 30,
        outputTokens: 5,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("3. Mixed agents — cumulative for one, legacy for another", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-mixed-agents",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

      const roleCoord = must(
        await caller.role.create({
          projectId: project.id,
          name: "coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "roleCoord",
      );

      const roleWorker = must(
        await caller.role.create({
          projectId: project.id,
          name: "worker",
          description: "Worker",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet" },
        }),
        "roleWorker",
      );

      const workflow = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "W",
          coordinatorRoleId: roleCoord.id,
          roleIds: [roleWorker.id],
        }),
        "workflow",
      );

      const task = must(
        await caller.task.create({
          projectId: project.id,
          workflowId: workflow.id,
          slug: "task-3",
          title: "Task 3",
          content: "Content",
        }),
        "task",
      );

      // Create two agents for the task
      const agentResults = await db
        .insert(agents)
        .values([
          {
            taskId: task.id,
            runtimeId: null,
            roleId: roleCoord.id,
            state: "working",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w1",
            branchName: "b1",
            wireName: "coordinator",
            instanceIndex: 1,
          },
          {
            taskId: task.id,
            runtimeId: null,
            roleId: roleWorker.id,
            state: "working",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w2",
            branchName: "b2",
            wireName: "worker",
            instanceIndex: 1,
          },
        ])
        .returning();

      if (agentResults.length !== 2) {
        throw new Error("Failed to create agents");
      }

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const agentA = agentResults[0]!;
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const agentB = agentResults[1]!;

      // Agent A: cumulative token usage on agent row (500/100) + one AgentMessage event (inputTokens: 1)
      await db
        .update(agents)
        .set({
          tokenUsage: {
            main: {
              inputTokens: 500,
              outputTokens: 100,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          },
        })
        .where(eq(agents.id, agentA.id));

      await db.insert(events).values({
        id: ulid(),
        taskId: task.id,
        agentId: agentA.id,
        eventType: "AgentMessage",
        source: "runtime",
        payload: {
          type: "AgentMessage",
          responseId: "1",
          text: "hello",
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        } as any,
      });

      // Agent B: only AgentMessage events (inputTokens: 10, outputTokens: 3), no TokenUsage
      await db.insert(events).values({
        id: ulid(),
        taskId: task.id,
        agentId: agentB.id,
        eventType: "AgentMessage",
        source: "runtime",
        payload: {
          type: "AgentMessage",
          responseId: "1",
          text: "hi",
          usage: {
            inputTokens: 10,
            outputTokens: 3,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        } as any,
      });

      const result = await caller.task.sidebarContext({
        projectId: project.id,
        taskId: task.id,
      });

      // Assert: Agent A reports inputTokens = 500 (from TokenUsage)
      // Assert: Agent B reports inputTokens = 10 (from AgentMessage SUM)
      expect(result?.tokenUsage).toHaveLength(2);

      const agentAUsage = result?.tokenUsage.find((u) => u.agentId === agentA.id);
      const agentBUsage = result?.tokenUsage.find((u) => u.agentId === agentB.id);

      expect(agentAUsage).toMatchObject({
        agentId: agentA.id,
        inputTokens: 500,
        outputTokens: 100,
      });

      expect(agentBUsage).toMatchObject({
        agentId: agentB.id,
        inputTokens: 10,
        outputTokens: 3,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("4. ContextLength round-trip", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-context-length",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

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
          slug: "task-4",
          title: "Task 4",
          content: "Content",
        }),
        "task",
      );

      // Create an agent for the task
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();

      if (!agent) {
        throw new Error("Failed to create agent");
      }

      // Seed one ContextLength event with payload { tokensUsed: 75000, tokensMax: 200000 }
      await db.insert(events).values({
        id: ulid(),
        taskId: task.id,
        agentId: agent.id,
        eventType: "ContextLength",
        source: "runtime",
        payload: {
          type: "ContextLength",
          agentId: `agent_${agent.id}`,
          tokensUsed: 75000,
          tokensMax: 200000,
        } as any,
      });

      const result = await caller.task.sidebarContext({
        projectId: project.id,
        taskId: task.id,
      });

      // Assert: sidebarContext.contextLength[0] = { agentId: <id>, tokensUsed: 75000, tokensMax: 200000 }
      expect(result?.contextLength).toHaveLength(1);
      expect(result?.contextLength[0]).toMatchObject({
        agentId: agent.id,
        tokensUsed: 75000,
        tokensMax: 200000,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("5. No events → empty arrays", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-no-events",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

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
          slug: "task-5",
          title: "Task 5",
          content: "Content",
        }),
        "task",
      );

      // Create an agent for the task
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId: null,
          roleId: role.id,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w1",
          branchName: "b1",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();

      if (!agent) {
        throw new Error("Failed to create agent");
      }

      // No events seeded at all

      const result = await caller.task.sidebarContext({
        projectId: project.id,
        taskId: task.id,
      });

      // Assert: tokenUsage and contextLength are both empty arrays
      expect(result?.tokenUsage).toEqual([]);
      expect(result?.contextLength).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
