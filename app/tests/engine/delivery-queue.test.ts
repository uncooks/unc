import { attachFixtureRepository } from "../helpers/fixtures";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  members,
  pendingAgentInputs,
  projects,
  roles,
  tasks,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { dispatchPendingInputsForAgent, deliverOrQueueToAgent } from "@/server/engine/delivery";
import { type QueueReason } from "@/server/engine/queue-reason";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { scaffoldTask, seedCoveringUserChat } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

describe("delivery-queue", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("delivery queue", () => {
    it("leaves pending row when runtime is disconnected", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await seedAccount(db, {
          id: accountId,
          slug: "dq-acct",
          createdAt: new Date(),
        });
        const userId = ulid();
        await db.insert(users).values({
          id: userId,
          name: "U",
          email: "dq@test.local",
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId,
          role: "admin",
          createdAt: new Date(),
        });
        const projectId = ulid();
        await db.insert(projects).values({
          id: projectId,
          slug: "dq-proj",
          accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: accountId, projectId: projectId },
          { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
        );
        await seedProjectGitToken(db, {
          accountId,
          projectId: projectId,
          plaintext: "t",
        });
        const roleId = ulid();
        await db.insert(roles).values({
          id: roleId,
          projectId,
          name: "Worker",
          description: "Worker",
          systemPrompt: "w",
          agent: { type: "claude", model: "sonnet" },
        });
        const wfId = ulid();
        await db.insert(workflows).values({
          id: wfId,
          projectId,
          name: "W",
          coordinatorRoleId: roleId,
        });
        await db.insert(workflowRoles).values({ workflowId: wfId, roleId });
        const taskId = ulid();
        await db.insert(tasks).values(
          withTaskExecutionPolicy({
            id: taskId,
            projectId,
            number: 1,
            workflowId: wfId,
            slug: "task-1",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );
        await seedTaskOwners(db);
        const [ag] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId: null,
            roleId,
            state: "idle",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "b",
            wireName: "coordinator",
            instanceIndex: 1,
          })
          .returning();
        if (!ag) throw new Error("agent");

        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId,
          targetAgentId: ag.id,
          payload: "hello",
          kind: "review_notice",
        });

        await dispatchPendingInputsForAgent(db, ag.id);

        const pending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, ag.id));
        expect(pending.length).toBe(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("delivery-queue-reason", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  /**
   * Drive one delivery and report which reason the branch it took handed to
   * `onQueued`, or null when it delivered live and armed nothing.
   */
  async function reasonFor(
    agentState: TestAgentState,
    opts: {
      connectRuntime?: boolean;
      forceQueue?: boolean;
      /** Break `sendToRuntime` on an otherwise deliverable agent. */
      clearIncarnation?: boolean;
      shutdownRequested?: boolean;
      dreamingRequested?: boolean;
    } = {},
  ): Promise<{ reason: QueueReason | null; fixture: Awaited<ReturnType<typeof prepare>> }> {
    const f = await prepare(agentState, opts);
    const seen: QueueReason[] = [];
    await deliverOrQueueToAgent(f.db, {
      kind: "review_notice",
      taskId: f.s.taskId,
      targetAgentId: f.agentId,
      payload: "hello",
      recordSystemInput: false,
      triggeringEventId: f.coveringEventId,
      interruptAfterInput: false,
      ...(opts.forceQueue ? { forceQueue: true } : {}),
      onQueued: (_writer, _source, reason) => {
        seen.push(reason);
        return Promise.resolve();
      },
    });
    return { reason: seen[0] ?? null, fixture: f };
  }

  type TestAgentState = "working" | "dreaming" | "unknown" | "idle";

  async function prepare(
    agentState: TestAgentState,
    opts: {
      connectRuntime?: boolean;
      clearIncarnation?: boolean;
      shutdownRequested?: boolean;
      dreamingRequested?: boolean;
    },
  ) {
    const { db, pglite } = await createTestDatabase();
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    if (opts.connectRuntime) registerStubRuntimeSocket(runtimeId);
    const agentId = s.coordinator.id;
    await db
      .update(agents)
      .set({
        state: agentState,
        runtimeId,
        pid: 1234,
        ...(opts.clearIncarnation ? { turnIncarnationId: null } : {}),
        ...(opts.shutdownRequested ? { shutdownRequestedAt: new Date() } : {}),
        ...(opts.dreamingRequested ? { dreamingRequestedAt: new Date() } : {}),
      })
      .where(eq(agents.id, agentId));
    const coveringEventId = await seedCoveringUserChat(db, s.taskId, "hello");
    return { db, pglite, s, agentId, runtimeId, coveringEventId };
  }

  describe("queue reasons", () => {
    it("reports `disconnected` for the same agent with no live runtime", async () => {
      const { reason, fixture } = await reasonFor("working", { connectRuntime: false });
      try {
        expect(reason).toBe("disconnected");
      } finally {
        await destroyTestDatabase(fixture.pglite);
      }
    });

    it("reports `dreaming`, `respawning` and `forced` for their own branches", async () => {
      const dreaming = await reasonFor("dreaming", { connectRuntime: true });
      try {
        expect(dreaming.reason).toBe("dreaming");
      } finally {
        await destroyTestDatabase(dreaming.fixture.pglite);
      }

      const respawning = await reasonFor("unknown", { connectRuntime: true });
      try {
        expect(respawning.reason).toBe("respawning");
      } finally {
        await destroyTestDatabase(respawning.fixture.pglite);
      }

      const forced = await reasonFor("idle", { connectRuntime: true, forceQueue: true });
      try {
        expect(forced.reason).toBe("forced");
      } finally {
        await destroyTestDatabase(forced.fixture.pglite);
      }
    });

    it("reports `send_failed` when the send throws against a validated live agent", async () => {
      // `idle` + connected runtime passes every live-delivery predicate, then
      // `sendToRuntime` refuses because there is no turn incarnation. The agent
      // looked deliverable a moment ago, which is exactly why this one keeps its
      // notice: nothing else tells the human their message is now waiting.
      const { reason, fixture } = await reasonFor("idle", {
        connectRuntime: true,
        clearIncarnation: true,
      });
      try {
        expect(reason).toBe("send_failed");
      } finally {
        await destroyTestDatabase(fixture.pglite);
      }
    });

    it("reports `shutting_down` through onQueued when shutdown owns delivery", async () => {
      const { reason, fixture } = await reasonFor("dreaming", {
        connectRuntime: true,
        shutdownRequested: true,
        dreamingRequested: true,
      });
      try {
        expect(reason).toBe("shutting_down");
      } finally {
        await destroyTestDatabase(fixture.pglite);
      }
    });
  });
});
