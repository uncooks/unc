import { agentDataRemovals } from "@/server/db/schema";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * Coverage for `resetConversation`, a task-orchestration.ts agent-lifecycle
 * mutation with no direct test assertions before this file (per the
 * task-orchestration.ts router audit). Its sibling `stopAgent` is already well
 * covered by tests/trpc/task.stop-agent.test.ts and is intentionally NOT
 * duplicated here.
 */
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import {
  agents,
  events,
  pendingAgentInputs,
  tasks,
  taskStates,
  taskAttachments,
  todos,
  wireframes,
} from "@/server/db/schema";
import { appendTaskEvent } from "@/server/engine/events";
import { USER_QUESTION_CLOSED_BY_CONVERSATION_RESET } from "@/server/engine/messages";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { mcpAskUser } from "@/server/engine/todo-create";
import { answerQuestionCore } from "@/server/engine/todos";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { resolveTaskState } from "@/server/task-state/resolve";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { and, desc, eq, ne } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

// `executeStopAgent` is the lifecycle-boundary mock — same idiom as
// executeSpawnWorker in spawn-coordinator-model-preserve.test.ts. The gate
// that decides whether to call it (`agent.runtimeId && isRuntimeConnected`)
// is real production logic and stays unmocked at that layer; only the actual
// runtime dispatch underneath is stubbed.
vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return { ...actual, executeStopAgent: vi.fn(() => Promise.resolve()) };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    getConnectedRuntimeIds: vi.fn((): string[] => []),
  };
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

vi.mock("@/server/engine/agent-execution-repo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/agent-execution-repo")>();
  return { ...actual, claimAgentRowWithFence: vi.fn(actual.claimAgentRowWithFence) };
});

import {
  claimAgentRowWithFence,
  EXECUTION_REPO_INVALIDATED,
} from "@/server/engine/agent-execution-repo";
import { executeStopAgent } from "@/server/engine/lifecycle";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { getConnectedRuntimeIds, isRuntimeConnected } from "@/server/runtime/connection";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(executeStopAgent).mockReset();
  vi.mocked(executeStopAgent).mockResolvedValue(undefined);
  vi.mocked(claimAgentRowWithFence).mockImplementation(async (...args) => {
    const actual = await vi.importActual<typeof import("@/server/engine/agent-execution-repo")>(
      "@/server/engine/agent-execution-repo",
    );
    return actual.claimAgentRowWithFence(...args);
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;
type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

function buildCtx(db: Db, s: Pick<Scaffold, "userId" | "accountId">) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "u@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/** Give an agent a runtimeId pointing at a real (FK-satisfying) runtime row. */
async function attachRuntime(db: Db, s: Scaffold, agentId: number) {
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, agentId));
  return runtimeId;
}

// ---------------------------------------------------------------------------
// resetConversation
// ---------------------------------------------------------------------------

describe("resetConversation", () => {
  it("keeps manager wireframes and their task associations", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "unknown", withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "manager" });
      await db
        .update(agents)
        .set({ source: "runtime", pid: null })
        .where(eq(agents.id, s.coordinator.id));
      const elements = createNeutralElements();
      const root = elements[0];
      if (!root) throw new Error("wireframe fixture has no root");
      root.name = "Manager reset wireframe";
      const wireframe = await createWireframe({
        db,
        actor: { kind: "human", projectId: s.projectId, userId: s.userId },
        document: wireframeCopy(elements),
        command: { id: crypto.randomUUID(), requestHash: "b".repeat(64) },
        rationale: "Manager reset fixture",
        sourceTaskId: s.taskId,
      });
      await db.transaction((tx) =>
        associateWireframeWithTask(tx, {
          projectId: s.projectId,
          taskId: s.taskId,
          ref: wireframe.ref,
        }),
      );

      await taskOrchestrationRouter.createCaller(buildCtx(db, s)).resetConversation({
        projectId: s.projectId,
        taskId: s.taskId,
      });

      await expect(
        db.select().from(wireframes).where(eq(wireframes.id, wireframe.wireframeId)),
      ).resolves.toHaveLength(1);
      await expect(
        db
          .select()
          .from(taskAttachments)
          .where(eq(taskAttachments.wireframeId, wireframe.wireframeId)),
      ).resolves.toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["goal", "collab"] as const)(
    "reads the fixed %s replacement base only when it is on origin",
    async (parentKind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seedReplacementGoalChildFixture } =
          await import("../helpers/replacement-goal-child");
        const { scaffold, replacementTaskId: taskId } = await seedReplacementGoalChildFixture(db);
        const { defaultProjectRemote } = await import("@/server/git/project-remotes");
        const { projectId, accountId } = scaffold;
        const remote = await defaultProjectRemote(db, scaffold);
        if (!remote) throw new Error("Missing replacement repository");
        const local = parentKind === "goal";
        const [child] = await db
          .update(tasks)
          .set({
            remoteId: remote.id,
            ...(!local && {
              goalTaskId: null,
              parentTaskId: scaffold.taskId,
              baseBranch: "release/inherited",
              startPointRequestSha: "a".repeat(40),
            }),
          })
          .where(eq(tasks.id, taskId))
          .returning();
        const { appRouter } = await import("@/server/trpc/router");
        const caller = appRouter.createCaller(buildCtx(db, scaffold));
        const setup = await caller.task.repositorySetup({ projectId, taskId });
        expect(setup).toMatchObject({
          remoteId: remote.id,
          baseBranch: child?.baseBranch,
          local,
          fixed: true,
        });
        if (!setup.baseBranch) throw new Error("Missing inherited branch");
        const scope = { taskId, expectedCardChangeSeq: setup.cardChangeSeq, remoteId: remote.id };
        if (!local) {
          const git = await import("@/server/git/remote-credentials");
          const listFiles = vi
            .fn()
            .mockResolvedValue({ files: [{ path: "readme.md", type: "blob" }], truncated: false });
          const checkBranch = vi.fn().mockResolvedValue({ exists: true });
          const provider = vi.spyOn(git, "createRemoteProvider").mockResolvedValue({
            listFiles,
            checkBranch,
            branchRules: vi.fn().mockResolvedValue({ requiresSignedCommits: false }),
          } as never);
          try {
            expect(await caller.project.listRepoFiles({ projectId, scope })).toMatchObject({
              remoteId: remote.id,
              baseBranch: "release/inherited",
            });
            expect(
              await caller.project.checkBranchExists({
                projectId,
                scope,
                branch: "release/inherited",
              }),
            ).toMatchObject({ exists: true });
            expect(provider).toHaveBeenCalledWith(db, {
              accountId,
              projectId,
              remoteId: remote.id,
            });
            expect(listFiles).toHaveBeenCalledWith({ ref: "release/inherited" });
            expect(checkBranch).toHaveBeenCalledWith("release/inherited");
          } finally {
            provider.mockRestore();
          }
          return;
        }
        expect(await caller.project.listRepoFiles({ projectId, scope })).toEqual({ files: [] });
        await expect(
          caller.project.checkBranchExists({ projectId, scope, branch: setup.baseBranch }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])("settles a replacement first assignment (run: %s)", async (hasRun) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seedReplacementGoalChildFixture } = await import("../helpers/replacement-goal-child");
      const replacement = await seedReplacementGoalChildFixture(db);
      await db
        .update(tasks)
        .set({ runtimeId: replacement.runtimeId })
        .where(eq(tasks.id, replacement.replacementTaskId));
      const spawnIncarnationId = hasRun ? crypto.randomUUID() : null;
      const [coordinator] = await db
        .update(agents)
        .set({
          taskId: replacement.replacementTaskId,
          runtimeId: replacement.runtimeId,
          roleId: replacement.scaffold.coordinatorRoleId,
          executionGeneration: 1,
          state: "unknown",
          pid: null,
          turnIncarnationId: spawnIncarnationId,
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/tmp/reset-replacement",
          branchName: "unc/reset-replacement/coordinator",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .where(
          and(eq(agents.taskId, replacement.replacementTaskId), eq(agents.wireName, "coordinator")),
        )
        .returning();
      if (!coordinator) throw new Error("replacement coordinator is missing");
      await db.insert(pendingAgentInputs).values([
        {
          id: ulid(),
          taskId: replacement.replacementTaskId,
          targetAgentId: coordinator.id,
          payload: replacement.assignment,
          kind: "review_notice",
          notificationId: `first-start-assignment:${replacement.replacementTaskId}`,
        },
        {
          id: ulid(),
          taskId: replacement.replacementTaskId,
          targetAgentId: coordinator.id,
          payload: "ordinary queued input",
          kind: "review_notice",
        },
      ]);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, replacement.scaffold));
      const input = {
        projectId: replacement.scaffold.projectId,
        taskId: replacement.replacementTaskId,
      };
      await caller.resetConversation(input);
      await caller.resetConversation(input);

      const [replacementTask] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, replacement.replacementTaskId));
      const [replacementState] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, replacement.replacementTaskId));
      expect(replacementTask).toMatchObject({
        replacementSourceAttemptId: null,
        initialAssignmentHandedOffAt: null,
      });
      expect(replacementTask?.errorArchivedAt).toBeInstanceOf(Date);
      expect(replacementState).toMatchObject({ phase: "closed", outcome: "error" });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, replacement.replacementTaskId)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, replacement.replacementTaskId),
              eq(events.eventType, "TaskFailed"),
            ),
          ),
      ).toHaveLength(1);
      const notices = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, replacement.scaffold.taskId), eq(events.eventType, "SystemInput")),
        );
      expect(
        notices.filter(
          (notice) =>
            notice.payload.type === "SystemInput" &&
            notice.payload.kind === "goal_replacement_notice",
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves an invalidation committed after its stale non-fenced SELECT", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      const actual = await vi.importActual<typeof import("@/server/engine/agent-execution-repo")>(
        "@/server/engine/agent-execution-repo",
      );
      vi.mocked(claimAgentRowWithFence).mockImplementationOnce(async (claimDb, input) => {
        await claimDb
          .update(agents)
          .set({
            state: "errored",
            pid: null,
            errorType: EXECUTION_REPO_INVALIDATED,
            stopReason: EXECUTION_REPO_INVALIDATED,
            intentionalStopAt: new Date(),
            executionGeneration: input.agent.executionGeneration + 1,
          })
          .where(eq(agents.id, input.agent.id));
        return actual.claimAgentRowWithFence(claimDb, input);
      });

      await taskOrchestrationRouter.createCaller(buildCtx(db, s)).resetConversation({
        projectId: s.projectId,
        taskId: s.taskId,
      });

      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!row) throw new Error("coordinator row missing");
      expect(row.executionGeneration).toBe(1);
      expect(row.errorType).toBe(EXECUTION_REPO_INVALIDATED);
      await expect(actual.resolveStoredAgentExecutionTarget(db, row)).rejects.toBeInstanceOf(
        actual.ExecutionRepoUnavailableError,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not make an execution-repo-invalidated agent eligible again", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "errored", withWorker: false });
      const runtimeId = await attachRuntime(db, s, s.coordinator.id);
      await db
        .update(agents)
        .set({
          pid: null,
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
          intentionalStopAt: new Date("2026-08-01T00:00:00Z"),
          executionGeneration: 4,
          worktreePath: "/invalidated-conversation-worktree",
        })
        .where(eq(agents.id, s.coordinator.id));

      await db
        .insert(agentDataRemovals)
        .values({ runtimeId, agentId: s.coordinator.id, scope: "agent" });
      await expect(
        taskOrchestrationRouter.createCaller(buildCtx(db, s)).resetConversation({
          projectId: s.projectId,
          taskId: s.taskId,
        }),
      ).resolves.toEqual({ ok: true });
      expect(vi.mocked(executeStopAgent)).not.toHaveBeenCalled();
      expect(await db.select().from(agentDataRemovals)).toMatchObject([
        { runtimeId, agentId: s.coordinator.id, scope: "agent" },
      ]);

      const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!row) throw new Error("coordinator row missing");
      const { resolveStoredAgentExecutionTarget, ExecutionRepoUnavailableError } =
        await import("@/server/engine/agent-execution-repo");
      await expect(resolveStoredAgentExecutionTarget(db, row)).rejects.toBeInstanceOf(
        ExecutionRepoUnavailableError,
      );
      const { tryAutoRespawn, resumeInterruptedAgents } = await import("@/server/engine/lifecycle");
      await expect(tryAutoRespawn(db, row.id)).resolves.toEqual({
        ok: false,
        refused: "nudge_loop",
      });
      // Give the resume query every non-fence prerequisite. It must still not
      // select this row; restartAttempts is the durable proof that
      // tryAutoRespawn was never reached from the resume loop.
      await db
        .update(agents)
        .set({ sessionId: "interrupted-session", restartAttempts: 0 })
        .where(eq(agents.id, row.id));
      await resumeInterruptedAgents(db, runtimeId);
      const [afterResume] = await db.select().from(agents).where(eq(agents.id, row.id));
      expect(afterResume?.restartAttempts).toBe(0);
      expect(row.stopReason).toBe("execution_repo_invalidated");
      vi.mocked(getConnectedRuntimeIds).mockReturnValue([runtimeId]);
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "sweep",
        accepted: true,
        result: { entries: [], unparsed: [], nextCursor: null },
      });
      const { sweepWorktrees } = await import("@/server/engine/worktree-sweep");
      await sweepWorktrees(db);
      const [afterSweep] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(afterSweep?.worktreePath).toBe("/invalidated-conversation-worktree");
      expect(vi.mocked(executeStopAgent)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hard-stops every alive agent, clears session/lifecycle fields + queued inputs, and sets eventsVisibleAfterId to the last pre-reset event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker agent");
      await attachRuntime(db, s, s.coordinator.id);
      await attachRuntime(db, s, s.worker.id);

      const now = new Date();
      for (const agentId of [s.coordinator.id, s.worker.id]) {
        await db
          .update(agents)
          .set({
            pid: 4242,
            sessionId: "sess-live",
            shutdownRequestedAt: now,
            dreamingRequestedAt: now,
            dreamingQueuedAt: now,
            systemInputCount: 7,
            errorType: "nudge_loop",
            devServerId: "dev-reset",
            devServerUrl: "http://127.0.0.1:4300",
            playwrightSessions: [{ name: "main", browser: "chromium", startedAt: 1 }],
          })
          .where(eq(agents.id, agentId));
      }

      // Two pre-existing timeline events — the second becomes the reset cutoff.
      await appendTaskEvent(db, {
        taskId: s.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: s.userId, text: "first" },
      });
      const lastPriorEvent = await appendTaskEvent(db, {
        taskId: s.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: s.userId, text: "second" },
      });
      if (!lastPriorEvent) throw new Error("expected event to be appended");

      // A queued input that must be dropped, not delivered to the next session.
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "stale",
        kind: "review_notice",
        refId: null,
        triggeringEventId: null,
      });

      const generationsBefore = new Map(
        (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).map((row) => [
          row.id,
          row.executionGeneration,
        ]),
      );
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const res = await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });
      expect(res).toEqual({ ok: true });

      // Each StopAgent targets the old incarnation; the row then moves to the
      // next generation so that incarnation's MCP writes are fenced.
      for (const [stopped] of vi.mocked(executeStopAgent).mock.calls) {
        expect(stopped.executionGeneration).toBe(generationsBefore.get(stopped.id));
      }
      for (const row of await db.select().from(agents).where(eq(agents.taskId, s.taskId))) {
        expect(row.executionGeneration).toBe((generationsBefore.get(row.id) ?? -1) + 1);
      }

      // Both agents hard-reset.
      const agentRows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      for (const row of agentRows) {
        expect(row.state).toBe("unknown");
        expect(row.pid).toBeNull();
        expect(row.sessionId).toBeNull();
        expect(row.shutdownRequestedAt).toBeNull();
        expect(row.dreamingRequestedAt).toBeNull();
        expect(row.dreamingQueuedAt).toBeNull();
        expect(row.systemInputCount).toBe(0);
        expect(row.errorType).toBeNull();
        expect(row).toMatchObject({
          devServerId: null,
          devServerUrl: null,
          playwrightSessions: null,
        });
      }

      // Both agents were alive+connected with a pid — each gets a stop command.
      expect(vi.mocked(executeStopAgent)).toHaveBeenCalledTimes(2);

      // Queued input dropped.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(0);

      // ConversationReset event attributed to the coordinator for a regular task.
      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const resetEvent = evRows.find((e) => e.eventType === "ConversationReset");
      expect(resetEvent).toBeDefined();
      expect(resetEvent?.agentId).toBe(s.coordinator.id);
      expect(resetEvent?.source).toBe("system");

      // Cutoff points exactly at the last pre-reset event, not the reset event itself.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(taskRow?.eventsVisibleAfterId).toBe(lastPriorEvent.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("attributes the ConversationReset event to the coordinator of a Manager task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "manager" });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const resetEvent = evRows.find((e) => e.eventType === "ConversationReset");
      expect(resetEvent?.agentId).toBe(s.coordinator.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  async function scaffoldManagerQuestion(db: Db) {
    const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
    await updateTaskPolicy(db, s.taskId, { kind: "manager" });
    const todoId = ulid();
    await db.insert(todos).values({
      id: todoId,
      taskId: s.taskId,
      seq: 1,
      kind: "question",
      targetType: "user",
      targetUser: "testuser",
      targetUserId: s.userId,
      targetAgentId: null,
      createdByAgentId: s.coordinator.id,
      content: "Approve the taxonomy?",
      completed: false,
      createdAt: new Date(),
    });
    return { s, todoId };
  }

  function answerAsUser(db: Db, s: Scaffold, todoId: string) {
    return answerQuestionCore(db, {
      todoId,
      answers: ["yes"],
      senderWire: "user_testuser",
      senderAgentId: null,
      senderUserId: s.userId,
      taskId: s.taskId,
      caller: "user",
    });
  }

  async function managerInputs(db: Db, s: Scaffold) {
    return db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
  }

  it("closes the manager's open user question so Restart leaves nothing to answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, todoId } = await scaffoldManagerQuestion(db);
      expect((await resolveTaskState(db, s.taskId))?.pendingUserQuestionIds).toEqual([todoId]);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      const [todo] = await db.select().from(todos).where(eq(todos.id, todoId));
      expect(todo?.completed).toBe(true);
      expect(todo?.resolution).toBe(USER_QUESTION_CLOSED_BY_CONVERSATION_RESET);
      const state = await resolveTaskState(db, s.taskId);
      expect(state?.pendingUserQuestionIds).toEqual([]);
      expect(state?.availableActions.some((a) => a.kind === "answer_question")).toBe(false);
      expect(await managerInputs(db, s)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an answer landing during Restart teardown and queues nothing for the manager", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, todoId } = await scaffoldManagerQuestion(db);
      let racedAnswer: Promise<"answered" | "refused"> | undefined;
      const actual = await vi.importActual<typeof import("@/server/engine/agent-execution-repo")>(
        "@/server/engine/agent-execution-repo",
      );
      vi.mocked(claimAgentRowWithFence).mockImplementation(async (...args) => {
        racedAnswer ??= answerAsUser(db, s, todoId).then(
          () => "answered" as const,
          () => "refused" as const,
        );
        await racedAnswer;
        return actual.claimAgentRowWithFence(...args);
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      expect(await racedAnswer).toBe("refused");
      const [todo] = await db.select().from(todos).where(eq(todos.id, todoId));
      expect(todo?.resolution).toBe(USER_QUESTION_CLOSED_BY_CONVERSATION_RESET);
      expect(await managerInputs(db, s)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a question the manager's in-flight ask_user creates during Restart teardown", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await scaffoldManagerQuestion(db);
      const actual = await vi.importActual<typeof import("@/server/engine/agent-execution-repo")>(
        "@/server/engine/agent-execution-repo",
      );
      let created: Promise<{ todoId: string }> | undefined;
      vi.mocked(claimAgentRowWithFence).mockImplementation(async (...args) => {
        created ??= mcpAskUser(
          db,
          { ...buildMcpSession(s, "coordinator"), taskKind: "manager" },
          { user: "user_testuser", questions: [{ content: "Ship it?" }] },
        );
        await created;
        return actual.claimAgentRowWithFence(...args);
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      if (!created) throw new Error("ask_user did not run during teardown");
      const { todoId } = await created;
      const [todo] = await db.select().from(todos).where(eq(todos.id, todoId));
      expect(todo?.resolution).toBe(USER_QUESTION_CLOSED_BY_CONVERSATION_RESET);
      const state = await resolveTaskState(db, s.taskId);
      expect(state?.pendingUserQuestionIds).toEqual([]);
      expect(state?.availableActions.some((a) => a.kind === "answer_question")).toBe(false);
      expect(await managerInputs(db, s)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the old manager's ask_user once Restart fenced its generation", async () => {
    const { db, pglite } = await createTestDatabase();
    let publishSpy: { mockRestore: () => void } | undefined;
    try {
      const { s } = await scaffoldManagerQuestion(db);
      const session = {
        ...buildMcpSession(s, "coordinator"),
        taskKind: "manager" as const,
      };
      let late: Promise<string> | undefined;
      publishSpy = vi
        .spyOn(EmittedSystemInputs.prototype, "publish")
        .mockImplementation(async function (this: EmittedSystemInputs, dbArg) {
          late ??= mcpAskUser(db, session, {
            user: "user_testuser",
            questions: [{ content: "Approve the delayed proposal?" }],
          }).then(
            () => "created",
            (err: Error) => err.message,
          );
          await late;
          // One late commit is the scenario; then the real publish runs.
          publishSpy?.mockRestore();
          return this.publish(dbArg);
        });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      expect(await late).toMatch(/stale agent execution generation/);
      const open = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, s.taskId), eq(todos.completed, false)));
      expect(open).toHaveLength(0);
      expect((await resolveTaskState(db, s.taskId))?.pendingUserQuestionIds).toEqual([]);
    } finally {
      publishSpy?.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops the input of an answer committed just before Restart", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, todoId } = await scaffoldManagerQuestion(db);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await answerAsUser(db, s, todoId);
      expect(await managerInputs(db, s)).not.toHaveLength(0);

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      const [todo] = await db.select().from(todos).where(eq(todos.id, todoId));
      expect(todo?.completed).toBe(true);
      expect(todo?.resolution).not.toBe(USER_QUESTION_CLOSED_BY_CONVERSATION_RESET);
      expect(await managerInputs(db, s)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("tolerates a stop-command failure — the agent still lands in state=unknown and the mutation does not throw", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", withWorker: false });
      await attachRuntime(db, s, s.coordinator.id);
      await db.update(agents).set({ pid: 555 }).where(eq(agents.id, s.coordinator.id));
      vi.mocked(executeStopAgent).mockRejectedValueOnce(new Error("runtime unreachable"));

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.resetConversation({ projectId: s.projectId, taskId: s.taskId }),
      ).resolves.toEqual({ ok: true });

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.state).toBe("unknown");
      expect(row?.pid).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips the stop command for an agent already in errored/unknown state, but still clears its session fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "errored", withWorker: false });
      await attachRuntime(db, s, s.coordinator.id);
      await db
        .update(agents)
        .set({ pid: 999, sessionId: "sess-x", errorType: "nudge_loop" })
        .where(eq(agents.id, s.coordinator.id));

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      expect(vi.mocked(executeStopAgent)).not.toHaveBeenCalled();

      const row = (
        await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1)
      )[0];
      expect(row?.state).toBe("unknown");
      expect(row?.sessionId).toBeNull();
      expect(row?.errorType).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the initial lifecycle fact as the visibility floor when there is no chat event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const [lastPriorEvent] = await db
        .select({ id: events.id, eventType: events.eventType })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), ne(events.eventType, "TaskStateTransition")))
        .orderBy(desc(events.id))
        .limit(1);
      expect(lastPriorEvent?.eventType).toBe("AgentLifecycleCreated");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.resetConversation({ projectId: s.projectId, taskId: s.taskId });

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(taskRow?.eventsVisibleAfterId).toBe(lastPriorEvent?.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a taskId belonging to a different project with NOT_FOUND", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.resetConversation({ projectId: s.projectId, taskId: other.taskId }),
      ).rejects.toThrow(/Task not found/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
