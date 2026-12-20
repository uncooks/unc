import { attachFixtureRepository } from "../helpers/fixtures";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import {
  agents,
  events,
  tasks,
  taskStates,
  members,
  projects,
  roles,
  users,
  workflows,
  memories,
  memoryChangelog,
  memoryKinds,
  analyticsArchivedAgents,
  analyticsArchivedTasks,
  memoryCalls,
} from "@/server/db/schema";
import { analyticsRouter } from "@/server/trpc/routers/analytics";
import { MEMORY_CALL_RETENTION_FACTOR, pruneMemoryCalls } from "@/server/db/analytics-archive";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { taskDataRetentionColumns } from "@/server/scheduler/due-work-jobs";
import { dbNow } from "@/server/db/sql-clock";
import { armForTest, claimRetention } from "../helpers/retention-due-work";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
import {
  DAY_MS,
  retainArchivedTask,
  seedArchivedRetentionTask,
  shifted,
} from "../helpers/task-retention-due-work";

describe("analytics.tokens", () => {
  function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  /**
   * Insert a sibling task + coordinator agent into the same project as the
   * scaffold. `agentCreatedAt` controls date-range attribution.
   */
  async function addSiblingTask(
    db: TestDb,
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
    opts: {
      number: number;
      slug: string;
      agentCreatedAt?: Date;
      tokenUsage: {
        main?: {
          inputTokens: number;
          outputTokens: number;
          cacheReadInputTokens: number;
          cacheCreationInputTokens: number;
        };
        subagent?: {
          inputTokens: number;
          outputTokens: number;
          cacheReadInputTokens: number;
          cacheCreationInputTokens: number;
          runs: number;
        };
      };
    },
  ): Promise<{ taskId: string; agentId: number }> {
    const taskId = ulid();
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: taskId,
        projectId: scaffold.projectId,
        number: opts.number,
        workflowId: scaffold.workflowId,
        slug: opts.slug,
        title: "t",
        content: "c",
        requirePlanApproval: false,
        createdBy: scaffold.userId,
      }),
    );
    await seedTaskOwners(db);
    const [agent] = await db
      .insert(agents)
      .values({
        taskId,
        roleId: scaffold.coordinatorRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: `b-${opts.slug}`,
        wireName: "coordinator",
        instanceIndex: 1,
        tokenUsage: opts.tokenUsage,
        ...(opts.agentCreatedAt ? { createdAt: opts.agentCreatedAt } : {}),
      })
      .returning();
    if (!agent) throw new Error("addSiblingTask: agent insert failed");
    return { taskId, agentId: agent.id };
  }

  describe("analyticsRouter — token usage", () => {
    it("all-time: sums cumulative agents.tokenUsage; ignores agents whose column is NULL", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        if (!scaffold.worker) throw new Error("expected worker");

        const coord = scaffold.coordinator.id;
        const worker = scaffold.worker.id;

        // Coordinator has cumulative token usage (main + subagent) stored on the agent row.
        await db
          .update(agents)
          .set({
            tokenUsage: {
              main: {
                inputTokens: 500,
                outputTokens: 300,
                cacheReadInputTokens: 40,
                cacheCreationInputTokens: 20,
              },
              subagent: {
                inputTokens: 1000,
                outputTokens: 200,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                runs: 1,
              },
            },
          })
          .where(eq(agents.id, coord));

        // Worker has a NULL tokenUsage column and only AgentMessage events. Token
        // totals are sourced solely from agents.tokenUsage, so the worker (and its
        // events) contribute nothing.
        await db.insert(events).values({
          id: ulid(),
          taskId: scaffold.taskId,
          agentId: worker,
          eventType: "AgentMessage",
          source: "runtime",
          payload: {
            type: "AgentMessage",
            agentId: `agent_${String(worker)}`,
            responseId: 1,
            text: "hi",
            usage: {
              inputTokens: 7,
              outputTokens: 3,
              cacheReadInputTokens: 1,
              cacheCreationInputTokens: 0,
            },
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const totals = await caller.tokenUsage({ projectId: scaffold.projectId });

        expect(totals.mode).toBe("all-time");
        // Only the coordinator's cumulative snapshot contributes.
        expect(totals.inputTokens).toBe(500);
        expect(totals.outputTokens).toBe(300);
        expect(totals.cacheReadTokens).toBe(40);
        expect(totals.cacheWriteTokens).toBe(20);
        expect(totals.subagentInputTokens).toBe(1000);
        expect(totals.subagentOutputTokens).toBe(200);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("date-range: sums cumulative agents.tokenUsage by agent created_at; includes running tasks, excludes agents created outside window", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        // The scaffold task is running. Its agent is created inside the window
        // and contributes to the totals.
        await db
          .update(agents)
          .set({
            createdAt: new Date("2026-03-15T00:00:00Z"),
            tokenUsage: {
              main: {
                inputTokens: 555,
                outputTokens: 555,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
              },
            },
          })
          .where(eq(agents.id, scaffold.coordinator.id));

        // Task A's agent is created inside the window and contributes.
        await addSiblingTask(db, scaffold, {
          number: 2,
          slug: "task-a",
          agentCreatedAt: new Date("2026-03-10T00:00:00Z"),
          tokenUsage: {
            main: {
              inputTokens: 100,
              outputTokens: 40,
              cacheReadInputTokens: 7,
              cacheCreationInputTokens: 3,
            },
            subagent: {
              inputTokens: 30,
              outputTokens: 10,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              runs: 2,
            },
          },
        });

        // Task B's agent is created outside the window.
        await addSiblingTask(db, scaffold, {
          number: 3,
          slug: "task-b",
          agentCreatedAt: new Date("2024-01-01T00:00:00Z"),
          tokenUsage: {
            main: {
              inputTokens: 9999,
              outputTokens: 9999,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
            subagent: {
              inputTokens: 9999,
              outputTokens: 9999,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              runs: 99,
            },
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const totals = await caller.tokenUsage({
          projectId: scaffold.projectId,
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
        });
        expect(totals.mode).toBe("date-range");
        // Running scaffold (555/555) + Task A (100/40/7/3) contribute; Task B excluded.
        expect(totals.inputTokens).toBe(555 + 100);
        expect(totals.outputTokens).toBe(555 + 40);
        expect(totals.cacheReadTokens).toBe(7);
        expect(totals.cacheWriteTokens).toBe(3);
        expect(totals.subagentInputTokens).toBe(30);
        expect(totals.subagentOutputTokens).toBe(10);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("date-range: sums multiple agents created in window independently", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        // Move the scaffold agent out of the way: created long before window.
        await db
          .update(agents)
          .set({
            createdAt: new Date("2024-01-01T00:00:00Z"),
          })
          .where(eq(agents.id, scaffold.coordinator.id));

        await addSiblingTask(db, scaffold, {
          number: 2,
          slug: "task-a",
          agentCreatedAt: new Date("2026-03-10T00:00:00Z"),
          tokenUsage: {
            main: {
              inputTokens: 100,
              outputTokens: 50,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          },
        });
        await addSiblingTask(db, scaffold, {
          number: 3,
          slug: "task-b",
          agentCreatedAt: new Date("2026-03-20T00:00:00Z"),
          tokenUsage: {
            main: {
              inputTokens: 200,
              outputTokens: 100,
              cacheReadInputTokens: 5,
              cacheCreationInputTokens: 0,
            },
            subagent: {
              inputTokens: 7,
              outputTokens: 3,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              runs: 1,
            },
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const totals = await caller.tokenUsage({
          projectId: scaffold.projectId,
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
        });
        expect(totals.mode).toBe("date-range");
        expect(totals.inputTokens).toBe(300);
        expect(totals.outputTokens).toBe(150);
        expect(totals.cacheReadTokens).toBe(5);
        expect(totals.subagentInputTokens).toBe(7);
        expect(totals.subagentOutputTokens).toBe(3);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("date-range: an agent created outside the window is excluded; all-time includes it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const t = await scaffoldTask(db, { withWorker: false });
        await db
          .update(agents)
          .set({
            createdAt: new Date("2019-01-01T00:00:00Z"),
            tokenUsage: {
              main: {
                inputTokens: 42,
                outputTokens: 21,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
              },
            },
          })
          .where(eq(agents.id, t.coordinator.id));

        const caller = analyticsRouter.createCaller(makeCtx(t, db));

        const ranged = await caller.tokenUsage({
          projectId: t.projectId,
          from: new Date("2020-01-01T00:00:00Z"),
          to: new Date("2099-12-31T23:59:59Z"),
        });
        expect(ranged.mode).toBe("date-range");
        expect(ranged.inputTokens).toBe(0);
        expect(ranged.outputTokens).toBe(0);

        const allTime = await caller.tokenUsage({ projectId: t.projectId });
        expect(allTime.mode).toBe("all-time");
        expect(allTime.inputTokens).toBe(42);
        expect(allTime.outputTokens).toBe(21);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("analytics.token-series", () => {
  function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  /** Insert a sibling task + coordinator agent with a chosen created_at + token usage. */
  async function addAgent(
    db: TestDb,
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
    opts: {
      number: number;
      slug: string;
      agentCreatedAt: Date;
      main?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadInputTokens: number;
        cacheCreationInputTokens: number;
      };
      subagent?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadInputTokens: number;
        cacheCreationInputTokens: number;
        runs: number;
      };
    },
  ): Promise<void> {
    const taskId = ulid();
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: taskId,
        projectId: scaffold.projectId,
        number: opts.number,
        workflowId: scaffold.workflowId,
        slug: opts.slug,
        title: "t",
        content: "c",
        requirePlanApproval: false,
        createdBy: scaffold.userId,
      }),
    );
    await seedTaskOwners(db);
    await db.insert(agents).values({
      taskId,
      roleId: scaffold.coordinatorRoleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: `b-${opts.slug}`,
      wireName: "coordinator",
      instanceIndex: 1,
      tokenUsage: {
        ...(opts.main ? { main: opts.main } : {}),
        ...(opts.subagent ? { subagent: opts.subagent } : {}),
      },
      createdAt: opts.agentCreatedAt,
    });
  }

  describe("analyticsRouter — token usage series", () => {
    it("day bucketing: groups agents by created_at day and sums main input/output", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        // Move the scaffold agent far outside the query window.
        await db
          .update(agents)
          .set({ createdAt: new Date("2020-01-01T00:00:00Z") })
          .where(eq(agents.id, scaffold.coordinator.id));

        // Two agents on the same day → one bucket; one on the next day → second bucket.
        await addAgent(db, scaffold, {
          number: 2,
          slug: "a",
          agentCreatedAt: new Date("2026-03-10T09:00:00Z"),
          main: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });
        await addAgent(db, scaffold, {
          number: 3,
          slug: "b",
          agentCreatedAt: new Date("2026-03-10T18:00:00Z"),
          main: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
          subagent: {
            inputTokens: 3,
            outputTokens: 1,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            runs: 1,
          },
        });
        await addAgent(db, scaffold, {
          number: 4,
          slug: "c",
          agentCreatedAt: new Date("2026-03-11T12:00:00Z"),
          main: {
            inputTokens: 200,
            outputTokens: 100,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const series = await caller.tokenUsageSeries({
          projectId: scaffold.projectId,
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
          bucket: "day",
        });

        expect(series).toHaveLength(2);
        const d1 = series[0];
        const d2 = series[1];
        if (!d1 || !d2) throw new Error("expected two buckets");
        // Ascending order.
        expect(d1.bucketStart.getTime()).toBeLessThan(d2.bucketStart.getTime());
        // Day 1 (Mar 10) sums both agents.
        expect(d1.inputTokens).toBe(110);
        expect(d1.outputTokens).toBe(45);
        expect(d1.subagentInputTokens).toBe(3);
        expect(d1.subagentOutputTokens).toBe(1);
        // Two distinct tasks with tokens on day 1, one on day 2.
        expect(d1.taskCount).toBe(2);
        expect(d2.taskCount).toBe(1);
        // Day 2 (Mar 11).
        expect(d2.inputTokens).toBe(200);
        expect(d2.outputTokens).toBe(100);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("week bucketing: collapses agents in the same week into one bucket", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        await db
          .update(agents)
          .set({ createdAt: new Date("2020-01-01T00:00:00Z") })
          .where(eq(agents.id, scaffold.coordinator.id));

        // Mon 2026-03-09 and Wed 2026-03-11 are the same ISO week → one bucket.
        await addAgent(db, scaffold, {
          number: 2,
          slug: "a",
          agentCreatedAt: new Date("2026-03-09T09:00:00Z"),
          main: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });
        await addAgent(db, scaffold, {
          number: 3,
          slug: "b",
          agentCreatedAt: new Date("2026-03-11T09:00:00Z"),
          main: {
            inputTokens: 50,
            outputTokens: 20,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });
        // Following week.
        await addAgent(db, scaffold, {
          number: 4,
          slug: "c",
          agentCreatedAt: new Date("2026-03-17T09:00:00Z"),
          main: {
            inputTokens: 7,
            outputTokens: 3,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const series = await caller.tokenUsageSeries({
          projectId: scaffold.projectId,
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
          bucket: "week",
        });

        expect(series).toHaveLength(2);
        const w1 = series[0];
        const w2 = series[1];
        if (!w1 || !w2) throw new Error("expected two buckets");
        expect(w1.inputTokens).toBe(150);
        expect(w1.outputTokens).toBe(60);
        expect(w2.inputTokens).toBe(7);
        expect(w2.outputTokens).toBe(3);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("date-range: excludes agents created outside the window", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        await db
          .update(agents)
          .set({ createdAt: new Date("2020-01-01T00:00:00Z") })
          .where(eq(agents.id, scaffold.coordinator.id));

        await addAgent(db, scaffold, {
          number: 2,
          slug: "in",
          agentCreatedAt: new Date("2026-03-10T09:00:00Z"),
          main: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });
        await addAgent(db, scaffold, {
          number: 3,
          slug: "out",
          agentCreatedAt: new Date("2025-01-01T09:00:00Z"),
          main: {
            inputTokens: 9999,
            outputTokens: 9999,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const series = await caller.tokenUsageSeries({
          projectId: scaffold.projectId,
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
          bucket: "day",
        });

        expect(series).toHaveLength(1);
        expect(series[0]?.inputTokens).toBe(100);
        expect(series[0]?.outputTokens).toBe(40);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("analytics.user-token-series", () => {
  function makeCtx(userId: string, accountId: string, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: accountId,
        },
        user: {
          id: userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  interface Main {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
  }
  interface Place {
    projectId: string;
    workflowId: string;
    coordinatorRoleId: string;
  }

  /** A second project (+ workflow + coordinator role) in an existing account. */
  async function addProject(db: TestDb, accountId: string, slug: string): Promise<Place> {
    const projectId = ulid();
    await db.insert(projects).values({
      id: projectId,
      slug,
      accountId,
    });
    await attachFixtureRepository(
      db,
      { accountId, projectId },
      { repoUrl: "https://github.com/o/r2", forgeRepoId: "123" },
    );
    await seedProjectGitToken(db, { accountId, projectId, plaintext: "t" });
    const coordinatorRoleId = ulid();
    await db.insert(roles).values({
      id: coordinatorRoleId,
      projectId,
      name: "coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    });
    const workflowId = ulid();
    await db.insert(workflows).values({ id: workflowId, projectId, name: "W2", coordinatorRoleId });
    return { projectId, workflowId, coordinatorRoleId };
  }

  /** Insert a task (attributed to `createdBy`) + one agent with token usage in the given project. */
  async function addAgent(
    db: TestDb,
    place: Place,
    opts: { number: number; slug: string; createdBy: string; agentCreatedAt: Date; main: Main },
  ): Promise<void> {
    const taskId = ulid();
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: taskId,
        projectId: place.projectId,
        number: opts.number,
        workflowId: place.workflowId,
        slug: opts.slug,
        title: "t",
        content: "c",
        requirePlanApproval: false,
        createdBy: opts.createdBy,
      }),
    );
    await seedTaskOwners(db);
    await db.insert(agents).values({
      taskId,
      roleId: place.coordinatorRoleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "",
      branchName: `b-${opts.slug}`,
      wireName: "coordinator",
      instanceIndex: 1,
      tokenUsage: { main: opts.main },
      createdAt: opts.agentCreatedAt,
    });
  }

  describe("analyticsRouter — per-user token usage", () => {
    it("aggregates the session user's tasks across projects and excludes other users", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Project 1 owned by user U in account A.
        const p1 = await scaffoldTask(db, { withWorker: false });
        const userId = p1.userId;
        // Push the scaffold's own coordinator agent far out of range.
        await db
          .update(agents)
          .set({ createdAt: new Date("2020-01-01T00:00:00Z") })
          .where(eq(agents.id, p1.coordinator.id));

        // A second project in the same account. U's tasks here should still
        // aggregate — the per-user query spans every project, scoped only by
        // `tasks.created_by`.
        const p2 = await addProject(db, p1.accountId, `proj2-${p1.accountId.slice(0, 8)}`);

        // A second user V in the same project 1 → must be excluded from U's analytics.
        const otherUserId = ulid();
        await db.insert(users).values({
          id: otherUserId,
          name: "other",
          email: `o-${otherUserId.slice(0, 6)}@test.local`,
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: p1.accountId,
          userId: otherUserId,
          role: "member",
          createdAt: new Date(),
        });

        // U's usage in project 1.
        await addAgent(db, p1, {
          number: 2,
          slug: "u-p1",
          createdBy: userId,
          agentCreatedAt: new Date("2026-03-10T09:00:00Z"),
          main: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadInputTokens: 5,
            cacheCreationInputTokens: 7,
          },
        });
        // U's usage in project 2 (different project, same user).
        await addAgent(db, p2, {
          number: 3,
          slug: "u-p2",
          createdBy: userId,
          agentCreatedAt: new Date("2026-03-11T09:00:00Z"),
          main: {
            inputTokens: 200,
            outputTokens: 60,
            cacheReadInputTokens: 3,
            cacheCreationInputTokens: 1,
          },
        });
        // V's usage in project 1 (must NOT count toward U).
        await addAgent(db, p1, {
          number: 4,
          slug: "v-p1",
          createdBy: otherUserId,
          agentCreatedAt: new Date("2026-03-10T10:00:00Z"),
          main: {
            inputTokens: 9999,
            outputTokens: 9999,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(userId, p1.accountId, db));

        // Totals: U across both projects, excluding V.
        const totals = await caller.userTokenUsage({});
        expect(totals.mode).toBe("all-time");
        expect(totals.inputTokens).toBe(300);
        expect(totals.outputTokens).toBe(100);
        expect(totals.cacheReadTokens).toBe(8);
        expect(totals.cacheWriteTokens).toBe(8);

        // Series: two daily buckets (Mar 10 in P1, Mar 11 in P2), V excluded.
        const series = await caller.userTokenUsageSeries({
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
          bucket: "day",
        });
        expect(series).toHaveLength(2);
        const [d1, d2] = series;
        if (!d1 || !d2) throw new Error("expected two buckets");
        expect(d1.inputTokens).toBe(100);
        expect(d1.outputTokens).toBe(40);
        expect(d1.cacheWriteTokens).toBe(7); // surfaced per-bucket so the chart folds it into input
        expect(d1.taskCount).toBe(1); // only U's task, not V's
        expect(d2.inputTokens).toBe(200);
        expect(d2.outputTokens).toBe(60);
        expect(d2.cacheWriteTokens).toBe(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("date-range excludes agents created outside the window", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const p1 = await scaffoldTask(db, { withWorker: false });
        const userId = p1.userId;
        await db
          .update(agents)
          .set({ createdAt: new Date("2020-01-01T00:00:00Z") })
          .where(eq(agents.id, p1.coordinator.id));

        await addAgent(db, p1, {
          number: 2,
          slug: "in",
          createdBy: userId,
          agentCreatedAt: new Date("2026-03-10T09:00:00Z"),
          main: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });
        await addAgent(db, p1, {
          number: 3,
          slug: "out",
          createdBy: userId,
          agentCreatedAt: new Date("2025-01-01T09:00:00Z"),
          main: {
            inputTokens: 9999,
            outputTokens: 9999,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        });

        const caller = analyticsRouter.createCaller(makeCtx(userId, p1.accountId, db));
        const totals = await caller.userTokenUsage({
          from: new Date("2026-03-01T00:00:00Z"),
          to: new Date("2026-03-31T23:59:59Z"),
        });
        expect(totals.mode).toBe("date-range");
        expect(totals.inputTokens).toBe(100);
        expect(totals.outputTokens).toBe(40);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

/** A `memory_calls` row of the scaffold's task, attributed to its project. */
function memoryCallRow(
  s: { projectId: string; taskId: string },
  agentId: number,
  call: { tool: string; memorySeq?: number; resultSeqs?: number[] },
  createdAt = new Date(),
) {
  return {
    eventId: ulid(),
    projectId: s.projectId,
    taskId: s.taskId,
    agentId,
    tool: call.tool,
    memorySeq: call.memorySeq ?? null,
    resultSeqs: call.resultSeqs ?? null,
    createdAt,
  };
}

describe("analytics.memory", () => {
  function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  describe("analyticsRouter — memory analytics", () => {
    it("aggregates per-memory and overview counts from memory_calls + changelog", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);

        const kindId = ulid();
        await db.insert(memoryKinds).values({
          id: kindId,
          projectId: scaffold.projectId,
          name: "general",
          description: "General",
        });

        const memId = ulid();
        await db.insert(memories).values({
          id: memId,
          projectId: scaffold.projectId,
          seq: 1,
          description: "first memory",
          kindId,
          content: "hello world",
        });

        const coordId = scaffold.coordinator.id;
        if (!scaffold.worker) throw new Error("expected worker in scaffold");
        const workerId = scaffold.worker.id;

        // Three get_memory calls — two from coordinator, one from worker; one
        // search hit; one zero-result search; one update and one patch.
        await db
          .insert(memoryCalls)
          .values([
            memoryCallRow(scaffold, coordId, { tool: "get_memory", memorySeq: 1 }),
            memoryCallRow(scaffold, coordId, { tool: "get_memory", memorySeq: 1 }),
            memoryCallRow(scaffold, workerId, { tool: "get_memory", memorySeq: 1 }),
            memoryCallRow(scaffold, coordId, { tool: "memory_search", resultSeqs: [1] }),
            memoryCallRow(scaffold, workerId, { tool: "memory_search", resultSeqs: [] }),
            memoryCallRow(scaffold, coordId, { tool: "update_memory", memorySeq: 1 }),
            memoryCallRow(scaffold, coordId, { tool: "patch_memory", memorySeq: 1 }),
          ]);

        // One memory-updated changelog row → updates count = 1.
        await db.insert(memoryChangelog).values({
          id: ulid(),
          memoryId: memId,
          taskId: scaffold.taskId,
          agentId: coordId,
          action: "memory-updated",
          diff: { type: "memory", description: { old: "first memory", new: "first memory v2" } },
          rationale: "tweak description",
          createdAt: new Date(),
        });

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));

        const overview = await caller.memoryOverview({ projectId: scaffold.projectId });
        expect(overview).toMatchObject({
          calls: 7,
          reads: 3,
          searches: 2,
          zeroResultSearches: 1,
          updates: 2, // update_memory + patch_memory calls, not changelog rows.
          distinctMemoriesAccessed: 1,
          distinctAgents: 2,
        });

        const rows = await caller.memoryPerMemory({ projectId: scaffold.projectId });
        expect(rows).toHaveLength(1);
        const r = rows[0];
        if (!r) throw new Error("no row");
        expect(r.seq).toBe(1);
        expect(r.reads).toBe(3);
        expect(r.agentsRead).toBe(2);
        expect(r.searchHits).toBe(1);
        expect(r.updates).toBe(1);
        // The memory was touched by McpToolCalls in a single task only.
        expect(r.distinctTasks).toBe(1);
        expect(r.lastReadAt).toBeInstanceOf(Date);
        expect(r.lastUpdatedAt).toBeInstanceOf(Date);

        // ── Health fields (memory-gardening feature) ─────────────────────────
        // degree: no connections seeded → 0
        expect(r.degree).toBe(0);
        // nearestDup: no embedding seeded → null
        expect(r.nearestDup).toBeNull();
        // linkSuggestedTarget: null when no nearby dup
        expect(r.linkSuggestedTarget).toBeNull();
        // flags object with all expected keys (no embedding → cold+orphan+dead flags, not foundational)
        expect(Object.keys(r.flags).sort()).toEqual([
          "cold",
          "dead",
          "foundational",
          "linkSuggested",
          "mergeReview",
          "orphan",
        ]);
        for (const v of Object.values(r.flags)) {
          expect(typeof v).toBe("boolean");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("filters out events outside the date range", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);

        const kindId = ulid();
        await db.insert(memoryKinds).values({
          id: kindId,
          projectId: scaffold.projectId,
          name: "general",
          description: "General",
        });
        await db.insert(memories).values({
          id: ulid(),
          projectId: scaffold.projectId,
          seq: 1,
          description: "m",
          kindId,
          content: "x",
        });

        // Older than the range, still inside the project's retention window.
        const recent = new Date();
        const longAgo = new Date(recent.getTime() - 2 * 86_400_000);

        await db
          .insert(memoryCalls)
          .values([
            memoryCallRow(
              scaffold,
              scaffold.coordinator.id,
              { tool: "get_memory", memorySeq: 1 },
              longAgo,
            ),
            memoryCallRow(
              scaffold,
              scaffold.coordinator.id,
              { tool: "get_memory", memorySeq: 1 },
              recent,
            ),
          ]);

        const caller = analyticsRouter.createCaller(makeCtx(scaffold, db));
        const overview = await caller.memoryOverview({
          projectId: scaffold.projectId,
          from: new Date(recent.getTime() - 60_000),
          to: new Date(recent.getTime() + 60_000),
        });
        expect(overview.reads).toBe(1);

        const overviewAllTime = await caller.memoryOverview({ projectId: scaffold.projectId });
        expect(overviewAllTime.reads).toBe(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("analytics.retention", () => {
  function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  it("does not add a token-usage bucket or task when retention archives a launched agent without tokens", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedArchivedRetentionTask(db);
      const liveTaskId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: liveTaskId,
          projectId: s.projectId,
          number: 2,
          workflowId: s.workflowId,
          slug: "token-bearing-task",
          title: "Token-bearing task",
          content: "Test",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      const idleAt = new Date("2029-06-03T10:00:00Z");
      await db
        .update(agents)
        .set({ createdAt: idleAt, lastSpawnAt: idleAt, tokenUsage: null })
        .where(eq(agents.id, s.coordinator.id));
      await db.insert(agents).values({
        taskId: liveTaskId,
        roleId: s.coordinatorRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "token-bearing",
        wireName: "coordinator",
        instanceIndex: 1,
        createdAt: new Date("2029-06-04T10:00:00Z"),
        tokenUsage: { main: quad(9) },
      });
      const caller = analyticsRouter.createCaller(makeCtx(s, db));
      const snapshot = async () => ({
        totals: await caller.tokenUsage({ projectId: s.projectId }),
        series: await caller.tokenUsageSeries({ projectId: s.projectId, bucket: "day" }),
      });
      const before = await snapshot();
      expect(before.totals.inputTokens).toBe(9);
      expect(before.series).toHaveLength(1);
      await retainArchivedTask(db, s.taskId);
      expect(await db.select().from(analyticsArchivedAgents)).toEqual([
        expect.objectContaining({
          agentId: s.coordinator.id,
          lastSpawnAt: idleAt,
          tokenUsage: null,
        }),
      ]);
      expect(await snapshot()).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  const quad = (n: number) => ({
    inputTokens: n,
    outputTokens: n * 2,
    cacheReadInputTokens: n * 3,
    cacheCreationInputTokens: n * 4,
  });

  it("project and account analytics are unchanged after task data retention deletes a task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedArchivedRetentionTask(db);
      const retainedAt = new Date("2029-11-03T10:00:00Z");
      await db
        .update(agents)
        .set({
          tokenUsage: { main: quad(100), subagent: { ...quad(10), runs: 1 } },
          runningMs: 5_000,
          createdAt: retainedAt,
        })
        .where(eq(agents.id, s.coordinator.id));

      // A live sibling in the same project keeps the union honest.
      const liveTaskId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: liveTaskId,
          projectId: s.projectId,
          number: 99,
          workflowId: s.workflowId,
          slug: "live-sibling",
          title: "t",
          content: "c",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      const [liveAgent] = await db
        .insert(agents)
        .values({
          taskId: liveTaskId,
          roleId: s.coordinatorRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "b-live",
          wireName: "coordinator",
          instanceIndex: 1,
          tokenUsage: { main: quad(7) },
          runningMs: 700,
          createdAt: new Date("2029-11-05T10:00:00Z"),
        })
        .returning();
      if (!liveAgent) throw new Error("live agent insert failed");

      const kindId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: s.projectId, name: "general", description: "G" });
      await db.insert(memories).values({
        id: ulid(),
        projectId: s.projectId,
        seq: 1,
        description: "m",
        kindId,
        content: "x",
      });

      const firstActivity = new Date("2029-11-01T08:00:00Z");
      await db.insert(events).values([
        {
          id: ulid(),
          taskId: s.taskId,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId: s.userId, text: "hi" },
          createdAt: firstActivity,
        },
        {
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          eventType: "McpToolCall",
          source: "agent",
          payload: { type: "McpToolCall", tool: "submit_plan", args: "{}" },
          createdAt: retainedAt,
        },
      ]);
      const read = { tool: "get_memory", memorySeq: 1 };
      const live = { projectId: s.projectId, taskId: liveTaskId };
      await db
        .insert(memoryCalls)
        .values([
          memoryCallRow(s, s.coordinator.id, read, new Date("2029-11-03T11:00:00Z")),
          memoryCallRow(s, s.coordinator.id, read, new Date("2029-11-03T12:00:00Z")),
          memoryCallRow(
            s,
            s.coordinator.id,
            { tool: "memory_search", resultSeqs: [1] },
            new Date("2029-11-03T13:00:00Z"),
          ),
          memoryCallRow(
            s,
            s.coordinator.id,
            { tool: "memory_search", resultSeqs: [] },
            new Date("2029-11-03T14:00:00Z"),
          ),
          memoryCallRow(live, liveAgent.id, read, new Date("2029-11-05T11:00:00Z")),
        ]);

      const caller = analyticsRouter.createCaller(makeCtx(s, db));
      const projectId = s.projectId;
      const range = {
        from: new Date("2029-11-03T00:00:00Z"),
        to: new Date("2029-11-04T00:00:00Z"),
      };
      const snapshot = async () => ({
        firstEventAt: await caller.firstEventAt({ projectId }),
        userFirstEventAt: await caller.userFirstEventAt(),
        tokens: await caller.tokenUsage({ projectId }),
        tokensRange: await caller.tokenUsage({ projectId, ...range }),
        series: await caller.tokenUsageSeries({ projectId, bucket: "day" }),
        userTokens: await caller.userTokenUsage({}),
        userTokensRange: await caller.userTokenUsage(range),
        userSeries: await caller.userTokenUsageSeries({ bucket: "week" }),
        overview: await caller.memoryOverview({ projectId }),
        overviewRange: await caller.memoryOverview({ projectId, ...range }),
        perMemory: await caller.memoryPerMemory({ projectId }),
        perMemoryRange: await caller.memoryPerMemory({ projectId, ...range }),
      });

      const before = await snapshot();
      expect(before.tokens.inputTokens).toBe(107);
      expect(before.tokensRange.inputTokens).toBe(100);
      expect(before.userTokens.subagentInputTokens).toBe(10);
      expect(before.overview).toMatchObject({ reads: 3, searches: 2, zeroResultSearches: 1 });
      expect(before.overviewRange.reads).toBe(2);
      expect(before.perMemory[0]).toMatchObject({ reads: 3, searchHits: 1, distinctTasks: 2 });

      await retainArchivedTask(db, s.taskId);

      expect(await snapshot()).toEqual(before);

      // Retention leaves the deleted task's memory calls in place.
      expect(
        await db.select().from(memoryCalls).where(eq(memoryCalls.taskId, s.taskId)),
      ).toHaveLength(4);
      expect(await db.select().from(analyticsArchivedTasks)).toEqual([
        expect.objectContaining({
          taskId: s.taskId,
          projectId,
          createdBy: s.userId,
          firstActivityAt: before.firstEventAt.at,
        }),
      ]);
      expect(await db.select().from(analyticsArchivedAgents)).toEqual([
        expect.objectContaining({ agentId: s.coordinator.id, runningMs: 5_000 }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  const memoryRead = (s: { projectId: string; taskId: string }, agentId: number, at: Date) =>
    memoryCallRow(s, agentId, { tool: "get_memory", memorySeq: 1 }, at);
  const callIds = async (db: TestDb) =>
    (await db.select({ eventId: memoryCalls.eventId }).from(memoryCalls)).map((row) => row.eventId);

  it("hides expired memory calls and prunes them when retention archives a task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedArchivedRetentionTask(db);
      const caller = analyticsRouter.createCaller(makeCtx(s, db));
      const cutoff = shifted(-MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS);
      const atCutoff = memoryRead(s, s.coordinator.id, cutoff);
      // Calls of a task deleted earlier that nothing has pruned yet.
      const earlier = { projectId: s.projectId, taskId: ulid() };
      await db
        .insert(memoryCalls)
        .values([
          atCutoff,
          memoryRead(s, s.coordinator.id, new Date(cutoff.getTime() - 1)),
          memoryRead(earlier, s.coordinator.id, new Date("2020-01-01T00:00:00Z")),
          { ...memoryRead(earlier, s.coordinator.id, new Date()), createdAt: dbNow() },
        ]);
      // Three reads in the window at the real clock; the 2020 call is expired.
      expect((await caller.memoryOverview({ projectId: s.projectId })).reads).toBe(3);

      await retainArchivedTask(db, s.taskId);

      expect(await callIds(db)).toEqual([atCutoff.eventId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pruning keeps memory calls of a project with retention disabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db
        .update(projects)
        .set({ taskDataRetentionDays: null })
        .where(eq(projects.id, s.projectId));
      const call = memoryRead(
        { projectId: s.projectId, taskId: ulid() },
        s.coordinator.id,
        new Date("2020-01-01T00:00:00Z"),
      );
      await db.insert(memoryCalls).values(call);

      await db.transaction((tx) => pruneMemoryCalls(tx, shifted(0)));

      expect(await callIds(db)).toEqual([call.eventId]);
      const caller = analyticsRouter.createCaller(makeCtx(s, db));
      expect((await caller.memoryOverview({ projectId: s.projectId })).reads).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("task retention without a test clock prunes memory calls at the database clock", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedArchivedRetentionTask(db);
      const dbNow = await dueWorkTime(db);
      const daysAgo = (days: number) => new Date(dbNow.getTime() - days * DAY_MS);
      await db
        .update(taskStates)
        .set({ finishedAt: daysAgo(31) })
        .where(eq(taskStates.taskId, s.taskId));
      const kept = memoryRead(s, s.coordinator.id, daysAgo(149));
      await db.insert(memoryCalls).values([kept, memoryRead(s, s.coordinator.id, daysAgo(151))]);

      await armForTest(db, taskDataRetentionColumns, s.taskId, dbNow);
      const row = await claimRetention(db, taskDataRetentionColumns, s.taskId, dbNow);
      expect(await runTaskDataRetention(db, row)).toBeNull();

      expect(await callIds(db)).toEqual([kept.eventId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
