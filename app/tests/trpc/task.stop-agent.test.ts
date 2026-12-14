import {
  createParticipationPeer,
  expectTaskParticipation,
  participationContext,
} from "../helpers/task-participation";
import { sealTestSecret } from "../helpers/secrets";
import { resolveAgentCommandAttempts } from "@/server/engine/agent-command-attempts";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * tRPC test for `task.stopAgent` — the per-agent Stop button in the right
 * sidebar.
 *
 * Covers the browser stop contract:
 * - Stopping the coordinator leaves the task status unchanged.
 * - Stop admission preserves process state until exact exit evidence arrives.
 * - One lifecycle stop intent and one runtime effect own the process.
 * - Exact command replay does not add an event, effect, or card version.
 * - Stopping a worker agent also leaves task status untouched.
 */
/* eslint-disable @typescript-eslint/restrict-loop-expressions */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { TestDb } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimes,
  taskResults,
  taskEffects,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { TEST_CONNECTION_ID, TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  appendAndProjectAgentLifecycle,
  verifyAgentLifecycleProjection,
} from "@/server/lifecycle/projector";
import { runRuntimeAgentExitFollowup } from "@/server/runtime/signals";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { resolveTaskState } from "@/server/task-state/resolve";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  const authority = await vi.importActual<typeof import("@/server/runtime/session-authority")>(
    "@/server/runtime/session-authority",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) =>
      authority.sessionAuthority(runtimeId, TEST_CONNECTION_ID, 1),
    ),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (_runtimeId, _command, _timeoutMs, _authority, _commandId, beforeDispatch) => {
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      },
    ),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { readTaskStatus } from "../helpers/task-lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(
    async (_runtimeId, _command, _timeoutMs, _authority, _commandId, beforeDispatch) => {
      await beforeDispatch?.();
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    },
  );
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
  return { caller: appRouter.createCaller(ctx), accountId: organizationId };
}

async function setupProject(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  accountId: string,
) {
  const project = must(
    await caller.project.createForAccount({
      accountId,
      slug: `p-${Date.now()}`,
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(db, accountId, "tok"),
    }),
    "project",
  );
  const coordRole = must(
    await caller.role.create({
      projectId: project.id,
      name: "coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    }),
    "coord role",
  );
  const workerRole = must(
    await caller.role.create({
      projectId: project.id,
      name: "worker",
      description: "Worker",
      systemPrompt: "w",
      agent: { type: "claude", model: "sonnet" },
    }),
    "worker role",
  );
  const workflow = must(
    await caller.workflow.create({
      projectId: project.id,
      name: "W",
      coordinatorRoleId: coordRole.id,
      roleIds: [workerRole.id],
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
  // Move task to `running` so the AgentExited cascade conditions would
  // otherwise apply if the bug regressed (we want the test to fail loudly
  // if the cascade fires).
  await installLegacyTaskStatusPreset(db, task.id, "running");
  return { project, coordRole, workerRole, workflow, task };
}

async function seedConnectedRuntime(d: TestDb, accountId: string) {
  const runtimeId = crypto.randomUUID();
  await d.insert(runtimes).values({
    id: runtimeId,
    accountId,
    name: "rt",
    apiKeyHash: "x",
    status: "connected",
    activeConnectionId: TEST_CONNECTION_ID,
    activeConnectionSeq: 1,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "sonnet" },
          { efforts: [], id: "opus" },
        ],
      },
    ],
  });
  await connectTestRuntime(d, runtimeId);
  return runtimeId;
}

async function syncAgentProjections(db: TestDb, taskId: string): Promise<void> {
  const taskAgents = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.taskId, taskId));
  for (const agent of taskAgents) await seedAgentLifecycleProjection(db, agent.id);
}

async function confirmAgentExit(db: TestDb, agentId: number): Promise<void> {
  await flushBackgroundWork();
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!agent?.runtimeId || !agent.turnIncarnationId || !agent.lastLifecycleEventId) {
    throw new Error("agent has no exact process owner");
  }
  const runtimeId = agent.runtimeId;
  const spawnIncarnationId = agent.turnIncarnationId;
  const previousLifecycleEventId = agent.lastLifecycleEventId;
  const exited = await db.transaction(async (tx) => {
    const card = await lockTaskCardMutation(tx, {
      projectId: must(
        (
          await tx
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, agent.taskId))
        )[0],
        "task",
      ).projectId,
      taskId: agent.taskId,
      writerKind: "agent",
    });
    const lifecycle = await appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      dedupeKey: `test-user-stop-exit:${crypto.randomUUID()}`,
      previousLifecycleEventId,
      source: "runtime",
      payload: {
        type: "AgentLifecycleExited",
        agentId: agent.id,
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId,
        exitCode: 0,
        signal: null,
        reason: "stopped",
        priorState: agent.state,
      },
    });
    await recordTaskCardUpsert(tx, card);
    return lifecycle;
  });
  await runRuntimeAgentExitFollowup(db, exited.event.id, String(agent.id));
}

describe("task.stopAgent", () => {
  it("stopping the coordinator leaves the task status unchanged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);

      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "working",
          pid: 12345,
          devServerId: "dev-stop",
          devServerUrl: "http://127.0.0.1:4400",
          playwrightSessions: [{ name: "main", browser: "chromium", startedAt: 1 }],
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      if (!coord) throw new Error("coord insert failed");
      await db.insert(agents).values({
        taskId: task.id,
        runtimeId,
        roleId: workerRole.id,
        state: "working",
        pid: 12346,
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w",
        branchName: "main",
        wireName: "worker",
        instanceIndex: 1,
        turnIncarnationId: crypto.randomUUID(),
      });
      await syncAgentProjections(db, task.id);

      const commandId = crypto.randomUUID();
      const res = await caller.task.stopAgent({
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: coord.id,
      });
      expect(res.ok).toBe(true);
      expect(res.stopped).toBe(true);

      // Admission records the exact intent but does not invent runtime evidence.
      let agentRow = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(agentRow?.state).toBe("working");
      expect(agentRow?.pid).toBe(12345);
      // The process is still live until the runtime confirms the stop.
      expect(agentRow).toMatchObject({
        devServerId: "dev-stop",
        devServerUrl: "http://127.0.0.1:4400",
      });
      expect(
        await resolveAgentCommandAttempts(db, task.id, [res.commandOutcome.attemptId ?? ""]),
      ).toEqual([
        expect.objectContaining({
          attemptId: res.commandOutcome.attemptId,
          state: "live",
          incarnationId: TEST_SPAWN_INCARNATION_ID,
        }),
      ]);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, task.id, coord.id));
      const [cardAfterRequest] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id));
      await caller.task.stopAgent({
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: coord.id,
      });
      const [cardAfterReplay] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id));
      expect(cardAfterReplay?.seq).toBe(cardAfterRequest?.seq);
      const [worker] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "worker")))
        .limit(1);
      await expect(
        caller.task.stopAgent({
          commandId,
          projectId: project.id,
          taskId: task.id,
          agentId: must(worker, "worker").id,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        caller.task.stopAgent({
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: coord.id,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const beforeStaleExit = must(
        (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0],
        "stop owner",
      );
      const staleExit = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: task.id,
          agentId: coord.id,
          dedupeKey: `test-stale-user-stop-exit:${crypto.randomUUID()}`,
          previousLifecycleEventId: beforeStaleExit.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: coord.id,
            runtimeId,
            executionGeneration: coord.executionGeneration,
            spawnIncarnationId: crypto.randomUUID(),
            exitCode: 0,
            signal: null,
            reason: "stopped",
            priorState: "working",
          },
        }),
      );
      expect(staleExit.applied).toBe(false);
      expect(
        (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0]?.state,
      ).toBe("working");

      await confirmAgentExit(db, coord.id);
      expect(
        await resolveAgentCommandAttempts(db, task.id, [res.commandOutcome.attemptId ?? ""]),
      ).toEqual([
        expect.objectContaining({
          attemptId: res.commandOutcome.attemptId,
          state: "dead",
          incarnationId: TEST_SPAWN_INCARNATION_ID,
        }),
      ]);

      agentRow = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(agentRow?.state).toBe("unknown");
      expect(agentRow?.pid).toBeNull();
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, task.id, coord.id));

      // Task status MUST remain `running` — the per-agent stop is not a
      // crash, so the coord→failed cascade must not have fired.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
      // Still `execute`, and for a reason that has nothing to do with the
      // stopped worker: this task's coordinator is `working`, so quiescence
      // does not consider it settled. The park case is covered above.
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, task.id)).limit(1))[0]
          ?.phase,
      ).toBe("execute");

      // One lifecycle stop intent and one exact runtime effect were recorded.
      const stopEvents = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, task.id), eq(events.eventType, "AgentLifecycleStopRequested")),
        );
      expect(stopEvents).toHaveLength(1);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_stop"))),
      ).toHaveLength(1);

      // No UserUpdateTaskStatus event flipping to `failed`.
      const statusEvents = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserUpdateTaskStatus")));
      for (const ev of statusEvents) {
        if (ev.payload.type !== "UserUpdateTaskStatus") continue;
        expect(ev.payload.to).not.toBe("failed");
      }

      // The runtime stop command must be dispatched.
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a caller without project membership before mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await adminCaller(db);
      const outsider = await adminCaller(db);
      const { project, coordRole, task } = await setupProject(db, owner.caller, owner.accountId);
      const runtimeId = await seedConnectedRuntime(db, owner.accountId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "working",
          pid: 12345,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      await expect(
        outsider.caller.task.stopAgent({
          commandId: crypto.randomUUID(),
          projectId: project.id,
          taskId: task.id,
          agentId: must(agent, "agent").id,
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, task.id), eq(events.eventType, "AgentLifecycleStopRequested")),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays one command without another event, effect, or card version", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, task } = await setupProject(db, caller, accountId);

      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "working",
          pid: 12345,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      if (!coord) throw new Error("coord insert failed");
      await syncAgentProjections(db, task.id);
      const before = await resolveTaskState(db, task.id);
      expect(before?.activity).toContain("working");

      const peerId = await createParticipationPeer(db, accountId);
      const peerCaller = appRouter.createCaller(participationContext(db, peerId, accountId));
      const commandId = crypto.randomUUID();
      await peerCaller.task.stopAgent({
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: coord.id,
      });
      await expectTaskParticipation(db, task.id, task.createdBy, [peerId]);
      const after = await resolveTaskState(db, task.id);
      const [cardAfter] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .limit(1);
      expect(after?.activity).toContain("working");
      await peerCaller.task.stopAgent({
        commandId,
        projectId: project.id,
        taskId: task.id,
        agentId: coord.id,
      });
      await expectTaskParticipation(db, task.id, task.createdBy, [peerId]);
      const twice = await resolveTaskState(db, task.id);
      const [cardTwice] = await db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .limit(1);
      expect(twice?.activity).toContain("working");
      expect(cardTwice?.seq).toBe(cardAfter?.seq);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, task.id), eq(events.eventType, "AgentLifecycleStopRequested")),
          ),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_stop"))),
      ).toHaveLength(1);

      await confirmAgentExit(db, coord.id);
      const settled = await resolveTaskState(db, task.id);
      expect(settled?.activity).not.toContain("working");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stopping a worker leaves the task status unchanged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);

      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "working",
          pid: 1111,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      const [worker] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: workerRole.id,
          state: "working",
          pid: 2222,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "main",
          wireName: "worker",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      if (!coord || !worker) throw new Error("agent insert failed");
      await syncAgentProjections(db, task.id);

      const res = await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      expect(res.ok).toBe(true);
      expect(res.stopped).toBe(true);
      await confirmAgentExit(db, worker.id);

      const workerRow = (
        await db.select().from(agents).where(eq(agents.id, worker.id)).limit(1)
      )[0];
      expect(workerRow?.state).toBe("unknown");
      expect(workerRow?.pid).toBeNull();

      // Coordinator left untouched.
      const coordRow = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(coordRow?.state).toBe("working");
      expect(coordRow?.pid).toBe(1111);

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("releases the stopped worker's open assignment and notifies the coordinator", async () => {
    // The row going `unknown` takes the worker out of the quiescence live set,
    // but the coordinator is still waiting on an assignment nobody can finish
    // any more — `finish_assignment` only accepts the todo's target.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);

      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "working",
          pid: 1111,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      const [worker] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: workerRole.id,
          state: "working",
          pid: 2222,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "main",
          wireName: "worker",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      if (!coord || !worker) throw new Error("agent insert failed");
      await syncAgentProjections(db, task.id);

      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: task.id,
        seq: 1,
        content: "do the thing",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: coord.id,
      });

      const spyW = vi.spyOn(console, "warn").mockImplementation((...a) => {
        process.stdout.write("WARN " + a.map(String).join(" ") + "\n");
      });
      void spyW;
      await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      await confirmAgentExit(db, worker.id);

      const todoRow = (await db.select().from(todos).where(eq(todos.id, todoId)).limit(1))[0];
      expect(todoRow?.completed).toBe(true);
      expect(todoRow?.resolution).toBe("cancelled: worker stopped by user");

      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coord.id));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.kind).toBe("todo_cancelled_notice");
      expect(notices[0]?.refId).toBe(todoId);

      // Ordering invariant intact: the row is a user stop, not a crash.
      const workerRow = (
        await db.select().from(agents).where(eq(agents.id, worker.id)).limit(1)
      )[0];
      expect(workerRow?.state).toBe("unknown");
      expect(workerRow?.stopReason).toBe("user_stop");
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stops a mid-spawn coordinator that has no pid yet (orphan-prevention)", async () => {
    // Regression: with the async spawn ack, an agent whose worktree clone is
    // still in progress is `state:"working", pid:null`. The old stop gate
    // required `pid != null` and skipped it — so the runtime finished spawning
    // and the process outlived the cancelled task. The gate must now dispatch
    // StopAgent whenever the runtime is connected so the runtime aborts the
    // in-flight spawn.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);

      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "working",
          pid: null, // mid-spawn: clone in progress, process not launched yet
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      if (!coord) throw new Error("coord insert failed");
      await db.insert(agents).values({
        taskId: task.id,
        runtimeId,
        roleId: workerRole.id,
        state: "working",
        pid: 2222,
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w",
        branchName: "main",
        wireName: "worker",
        instanceIndex: 1,
        turnIncarnationId: crypto.randomUUID(),
      });
      await syncAgentProjections(db, task.id);

      const res = await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: coord.id,
      });
      expect(res.ok).toBe(true);
      expect(res.stopped).toBe(true);

      await flushBackgroundWork();
      // The runtime stop command MUST be dispatched so the in-flight spawn is
      // aborted — this is the orphan fix.
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalled();
      await confirmAgentExit(db, coord.id);

      const agentRow = (await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1))[0];
      expect(agentRow?.state).toBe("unknown");
      expect(agentRow?.pid).toBeNull();

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, task.id)).limit(1))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears working activity without inventing a Result assessment", async () => {
    // The recovery path for a row nothing is running behind: the control plane
    // believes it is `working`, and the runtime has no such agent to interrupt.
    // Stop must clear that stale activity. It must not claim that execution
    // produced a Result; only Result submission or the dormancy seam may move
    // the task into assessment.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);
      const runtimeId = await seedConnectedRuntime(db, accountId);
      await db.insert(agents).values({
        taskId: task.id,
        runtimeId,
        roleId: coordRole.id,
        state: "idle",
        pid: 1111,
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/c",
        branchName: "main",
        wireName: "coordinator",
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });
      const [worker] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: workerRole.id,
          state: "working",
          pid: null,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "main",
          wireName: "worker",
          instanceIndex: 1,
          turnIncarnationId: crypto.randomUUID(),
        })
        .returning();
      if (!worker) throw new Error("agent insert failed");
      await syncAgentProjections(db, task.id);
      await expect(resolveTaskState(db, task.id)).resolves.toMatchObject({
        phase: "execute",
        activity: ["working"],
      });

      await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      await confirmAgentExit(db, worker.id);

      const state = await resolveTaskState(db, task.id);
      expect(state?.activity).not.toContain("working");
      expect(state?.phase).toBe("execute");
      expect(await db.select().from(taskResults).where(eq(taskResults.taskId, task.id))).toEqual(
        [],
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancels the assignment without inventing a Result assessment", async () => {
    // The full UI recovery, with no direct database write: a worker row the
    // control plane still calls `working` with no process behind it, holding an
    // assignment nobody can finish, on a task whose coordinator the user has
    // already stopped. Stop cancels the todo and leaves the task executing
    // until the canonical dormancy pass decides whether it may park.
    //
    // The notice that would normally go to the coordinator is deliberately not
    // written. Nothing could consume it: `deliverOrQueueToAgent` would persist
    // a `pendingAgentInputs` row for a buried agent (and arm a spawn repair to
    // resurrect it), and that row alone keeps dormancy refusing. The
    // user's Stop would trade an open todo for an undeliverable notice and the
    // task would be exactly as stuck.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);
      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          // Stopped from the UI a moment ago, todos and all.
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: "user_stop",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      const [worker] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: workerRole.id,
          state: "working",
          pid: null,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "main",
          wireName: "worker",
          instanceIndex: 1,
          turnIncarnationId: crypto.randomUUID(),
        })
        .returning();
      if (!coord || !worker) throw new Error("agent insert failed");
      await syncAgentProjections(db, task.id);
      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: task.id,
        seq: 1,
        content: "do the thing",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: coord.id,
      });

      await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      await confirmAgentExit(db, worker.id);

      const todoRow = (await db.select().from(todos).where(eq(todos.id, todoId)).limit(1))[0];
      expect(todoRow?.completed).toBe(true);
      expect(todoRow?.resolution).toBe("cancelled: worker stopped by user");
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      const state = await resolveTaskState(db, task.id);
      expect(state?.activity).not.toContain("working");
      expect(state?.phase).toBe("execute");
      expect(await db.select().from(taskResults).where(eq(taskResults.taskId, task.id))).toEqual(
        [],
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds the task in execute while a live coordinator still owes it a turn", async () => {
    // Same stranded assignee, but the coordinator is alive. Then the notice is
    // real work for it — re-delegate, or wrap the task up — so the task belongs
    // in `execute` until it has had that turn, and parking would be a lie the
    // delivery undoes anyway (`deliverOrQueueToAgent` pulls a finite task back
    // out of `assess` to hand an input over).
    //
    // Stopping that coordinator too is the second half of the UI recovery. The
    // retire purges everything queued for it, while the phase remains execute
    // until Result submission or the canonical dormancy pass changes it.
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, coordRole, workerRole, task } = await setupProject(db, caller, accountId);
      const runtimeId = await seedConnectedRuntime(db, accountId);
      const [coord] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: coordRole.id,
          state: "idle",
          pid: 1111,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/c",
          branchName: "main",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      const [worker] = await db
        .insert(agents)
        .values({
          taskId: task.id,
          runtimeId,
          roleId: workerRole.id,
          state: "working",
          pid: null,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "main",
          wireName: "worker",
          instanceIndex: 1,
          turnIncarnationId: crypto.randomUUID(),
        })
        .returning();
      if (!coord || !worker) throw new Error("agent insert failed");
      await syncAgentProjections(db, task.id);
      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: task.id,
        seq: 1,
        content: "do the thing",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: coord.id,
      });

      await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: worker.id,
      });
      await confirmAgentExit(db, worker.id);

      const todoRow = (await db.select().from(todos).where(eq(todos.id, todoId)).limit(1))[0];
      expect(todoRow?.completed).toBe(true);
      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coord.id));
      expect(notices.map((row) => row.refId)).toEqual([todoId]);
      const held = await resolveTaskState(db, task.id);
      expect(held?.activity).not.toContain("working");
      expect(held?.phase).toBe("execute");

      await caller.task.stopAgent({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        taskId: task.id,
        agentId: coord.id,
      });
      await confirmAgentExit(db, coord.id);

      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      const [afterCoordinatorStop] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id))
        .limit(1);
      expect(afterCoordinatorStop?.phase).toBe("execute");
      expect(await db.select().from(taskResults).where(eq(taskResults.taskId, task.id))).toEqual(
        [],
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
