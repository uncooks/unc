import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { installTestCodeTarget } from "../helpers/code-target";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
import {
  driveGitPush,
  startCoordinatorPush,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import { setGitCredentialResolverForTests } from "@/server/git/credentials";
import { RepoNotReadyError } from "@/server/engine/repo";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import { setMockGitPushOutcome } from "../helpers/runtime-command-mocks";
import type { AppDb } from "@/server/db/client";
import { updateTaskPolicy } from "../helpers/fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * Push-on-idle for a `kind='goal'` task with a solo goalie: no workers, no
 * children.
 *
 * `handleTaskQuiescence` exempts a goal from the running→review auto-flip (a
 * goalie idling between orchestration waves is ordinary working state; a goal
 * reaches `assess` only through `set_task_progress(100)`), but it does push the
 * goal branch. That push is the goal branch's authorized exception to
 * push-on-Result-only: the merged waves reach origin as the goalie works, while
 * `autoCreatePullRequest` holds the single PR shut until the goal is in
 * `assess`, where `goal_reached_publish` opens it.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  gitPushRequests,
  taskEffects,
  tasks,
  projects,
  taskStates,
} from "@/server/db/schema";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { GitProviderError } from "@/server/git/errors";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { handleTaskQuiescence } from "@/server/engine/review";
import { pushCoordinatorIfDirty } from "@/server/engine/push";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  buildMcpSession,
  mcpTaskState,
  scaffoldTask as scaffoldTaskBase,
} from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

async function scaffoldTask(db: AppDb, opts: Parameters<typeof scaffoldTaskBase>[1]) {
  const seeded = await scaffoldTaskBase(db, opts);
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, seeded.projectId));
  return seeded;
}

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mock = currentRuntimeConnectionMock(actual);
  return {
    ...mock,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation(mock.authorityForRuntime),
    isRuntimeConnected: vi
      .spyOn(actual, "isRuntimeConnected")
      .mockImplementation(mock.isRuntimeConnected),
    runtimeHasCapability: vi
      .spyOn(actual, "runtimeHasCapability")
      .mockImplementation(mock.runtimeHasCapability),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  return actual;
});

const mockCreatePullRequest = vi.fn(
  (_opts: { headBranch: string; baseBranch: string; title: string; body?: string }) =>
    Promise.resolve({
      id: "pr-goal-1",
      number: 42,
      webUrl: "https://example.com/pr/42",
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      headSha: "d".repeat(40),
    }),
);
const mockFindPullRequests = vi.fn(
  (_opts: { headBranch: string; baseBranch: string }): Promise<PullRequestStatus[]> =>
    Promise.resolve([]),
);
vi.mock("@/server/git/provider", () => ({
  prepareForgeRuntimeProvider: vi.fn(() => ({
    createPullRequest: mockCreatePullRequest,
    findPullRequests: mockFindPullRequests,
  })),
  createGitProviderForProject: vi.fn(() => ({
    createPullRequest: mockCreatePullRequest,
    findPullRequests: mockFindPullRequests,
  })),
}));

// Pass-through spy so a case can fail the PR's ArtifactCreated row once.
const failPrEventInsert = { armed: false };
vi.mock("@/server/engine/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/events")>();
  const insertTaskEventRow = actual.insertTaskEventRow;
  return {
    ...actual,
    insertTaskEventRow: vi.spyOn(actual, "insertTaskEventRow").mockImplementation((...args) => {
      const payload = args[1].payload as { type?: string; artifactType?: string };
      if (
        failPrEventInsert.armed &&
        payload.type === "ArtifactCreated" &&
        payload.artifactType === "pr"
      ) {
        failPrEventInsert.armed = false;
        return Promise.reject(new Error("event insert failed"));
      }
      return insertTaskEventRow(...args);
    }),
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { readTaskStatus } from "../helpers/task-lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
  mockCreatePullRequest.mockClear();
  mockFindPullRequests.mockReset();
  mockFindPullRequests.mockResolvedValue([]);
  failPrEventInsert.armed = false;
  vi.mocked(sendRuntimeCommand).mockClear();
});

describe("goal quiescence and the goal branch push", () => {
  it("defers automatic push and quiescence while paused without reserving effects or receipts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: s.userId })
        .where(eq(taskStates.taskId, s.taskId));
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      const facts = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({
        started: false,
        reason: "task-paused",
      });
      await handleTaskQuiescence(db, s.taskId);
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).toEqual(
        effects,
      );
      expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(facts);
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.dirty).toBe(true);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves an idle lone-goalie goal in execute instead of flipping it to review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "goal" });

      await handleTaskQuiescence(db, s.taskId);

      // A goalie idling between waves is not "ready for review"; a goal reaches
      // review only through set_task_progress(100).
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
      const reviewEvent = (await db.select().from(events).where(eq(events.taskId, s.taskId))).find(
        (e) => e.eventType === "SystemAutoReview",
      );
      expect(reviewEvent).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("opens exactly one PR against the goal's base branch once the goal reads 100", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      // At 100 the reached effect owns PR creation. Drive an ordinary push
      // and that effect to verify the branch target and the single owner.
      await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-487", dirty: true });
      const goalSession = buildMcpSession(s, "coordinator", {
        taskKind: "goal",
        taskState: mcpTaskState("running"),
        isGoalie: true,
        scopeTaskId: s.taskId,
      });
      const executing = await resolveTaskState(db, s.taskId);
      if (!executing) throw new Error("goal task state missing");
      await mcpSetTaskProgress(
        db,
        goalSession,
        {
          pct: 100,
          note: "Goal complete",
          expected_revision: executing.revision,
          expected_cycle: executing.cycle,
        },
        { commandId: `goal-progress-${s.taskId}` },
      );
      // Finish the offline eager sweep before attaching the runtime for the handler attempt.
      await flushBackgroundWork();
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));

      const result = await pushCoordinatorIfDirty(db, s.taskId);
      expect(result).toEqual({ started: true });
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      const [owner] = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
      ).filter((effect) => effect.effectKind === "goal_reached_publish");
      if (!owner) throw new Error("goal publication owner missing");
      expect(await EFFECT_HANDLERS.goal_reached_publish(owner, { db })).toEqual({
        outcome: "succeeded",
      });
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      // scaffoldTask fixes the coordinator's branchName to "b1".
      expect(mockCreatePullRequest).toHaveBeenCalledWith(
        expect.objectContaining({ headBranch: "b1", baseBranch: "goals-487" }),
        expect.anything(),
      );

      const prArtifacts = (
        await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))
      ).filter((a) => a.type === "pr");
      expect(prArtifacts).toHaveLength(1);
      expect(prArtifacts[0]?.prNumber).toBe(42);

      // Idempotent: a second push-if-dirty call after dirty was cleared is a no-op.
      const second = await pushCoordinatorIfDirty(db, s.taskId);
      expect(second).toEqual({ started: false, reason: "not-dirty" });
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pushes nothing while the goalie itself is working", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // A worker going idle calls `handleTaskQuiescence` too. The goalie's
      // worktree is mid-turn then, so its ref is not a thing to publish.
      const s = await scaffoldTask(db, { coordinatorState: "working", withWorker: true });
      await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-487", dirty: true });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));

      await handleTaskQuiescence(db, s.taskId);

      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => (command as { type?: string }).type === "PushBranch"),
      ).toHaveLength(0);
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      // The dirty claim survives for the push that follows the goalie's turn.
      expect(taskRow?.dirty).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pushes nothing when the runtime's last word contradicts an idle agents row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-487", dirty: true });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));
      // `agents.state` is force-writable; the runtime's own last state event is
      // the corroboration.
      await db.insert(events).values({
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        eventType: "AgentStateChanged",
        source: "runtime",
        payload: {
          type: "AgentStateChanged",
          agentId: String(s.coordinator.id),
          state: { newState: "working" },
        },
      });

      await handleTaskQuiescence(db, s.taskId);

      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => (command as { type?: string }).type === "PushBranch"),
      ).toHaveLength(0);
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      expect(taskRow?.dirty).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pushes a running goal's branch through quiescence and opens no PR", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-487", dirty: true });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      await connectTestRuntime(db, rt.runtimeId);
      await db
        .update(agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(agents.id, s.coordinator.id));

      await handleTaskQuiescence(db, s.taskId);

      // No PR/MR while the goal is still running.
      expect(mockCreatePullRequest).not.toHaveBeenCalled();

      const arts = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
      // The `branch-pushed` artifact was recorded (the push happened) …
      expect(arts.some((a) => a.type === "branch-pushed")).toBe(true);
      // … but there is no `pr` artifact.
      expect(arts.some((a) => a.type === "pr")).toBe(false);

      // dirty is cleared by the successful push (no restore) — nothing left pending.
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      expect(taskRow?.dirty).toBe(false);

      // A clean goal on the next quiescence signal pushes nothing.
      vi.mocked(sendRuntimeCommand).mockClear();
      await handleTaskQuiescence(db, s.taskId);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => (command as { type?: string }).type === "PushBranch"),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal_reached_publish PR creation", () => {
  type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

  /** A goal at 100 in `assess` with its armed publish effect and a reachable runtime. */
  async function reachedGoal(db: Db) {
    const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
    await updateTaskPolicy(db, s.taskId, { kind: "goal", baseBranch: "goals-487", dirty: true });
    const goalSession = buildMcpSession(s, "coordinator", {
      taskKind: "goal",
      taskState: mcpTaskState("running"),
      isGoalie: true,
      scopeTaskId: s.taskId,
    });
    const executing = await resolveTaskState(db, s.taskId);
    if (!executing) throw new Error("goal task state missing");
    await mcpSetTaskProgress(
      db,
      goalSession,
      {
        pct: 100,
        note: "Goal complete",
        expected_revision: executing.revision,
        expected_cycle: executing.cycle,
      },
      { commandId: `goal-progress-${s.taskId}` },
    );
    // Finish the offline eager sweep before attaching the runtime for the handler attempt.
    await flushBackgroundWork();
    const rt = await createTestRuntime(db, { accountId: s.accountId });
    await connectTestRuntime(db, rt.runtimeId);
    await db.update(agents).set({ runtimeId: rt.runtimeId }).where(eq(agents.id, s.coordinator.id));
    const [effect] = (
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
    ).filter((row) => row.effectKind === "goal_reached_publish");
    if (!effect) throw new Error("goal_reached_publish effect missing");
    return { s, effect };
  }

  async function prState(db: Db, taskId: string) {
    const prArtifacts = (
      await db.select().from(artifacts).where(eq(artifacts.taskId, taskId))
    ).filter((a) => a.type === "pr");
    const prEvents = (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (e) =>
        e.eventType === "ArtifactCreated" &&
        (e.payload as { artifactType?: string }).artifactType === "pr",
    );
    return { prArtifacts, prEvents };
  }

  function openProviderPr(number: number): PullRequestStatus {
    return {
      id: number === 42 ? "pr-goal-1" : `pr-goal-${String(number)}`,
      number,
      state: "open",
      webUrl: `https://example.com/pr/${String(number)}`,
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      mergeable: null,
      headBranch: "b1",
      headSha: "f".repeat(40),
      mergeCommitSha: null,
      targetBranch: "goals-487",
      mergedAt: null,
    };
  }

  it("retries a provider failure until the PR exists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      mockCreatePullRequest.mockRejectedValueOnce(
        new GitProviderError("GitHub API error: Service Unavailable", 503, null, {
          mutationUnsent: true,
        }),
      );

      const failed = await EFFECT_HANDLERS.goal_reached_publish(effect, { db });
      const [push] = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.ownerEffectId, effect.id));
      expect(push?.state).toBe("succeeded");
      expect(failed).toMatchObject({
        outcome: "retryable",
        chatFailure: { stage: "push_pr", pushId: push?.id },
      });
      expect((await prState(db, s.taskId)).prArtifacts).toHaveLength(0);

      const retried = await EFFECT_HANDLERS.goal_reached_publish(effect, { db });
      expect(retried).toEqual({ outcome: "succeeded" });
      const { prArtifacts, prEvents } = await prState(db, s.taskId);
      expect(prArtifacts.map((a) => a.prNumber)).toEqual([42]);
      expect(prEvents).toHaveLength(1);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  function pushFailureEvents(db: Db, taskId: string) {
    return db
      .select()
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemPushFailed")));
  }

  it("writes one row when the reached goal is refused at admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      await installTestCodeTarget(db, s.taskId, { remoteHeadSha: null });
      for (let i = 0; i < 2; i++)
        await runEffectSweep(db, { effectIds: [effect.id], now: await effectRetryClock(db) });
      const [owner] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(owner?.state).toBe("dead");
      expect(await pushFailureEvents(db, s.taskId)).toMatchObject([
        {
          agentId: s.coordinator.id,
          payload: { reason: publicFailureReason("target_push_blocked") },
        },
      ]);
      expect(await db.select().from(gitPushRequests)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["no_git_config", "no_branch", "read_only"] as const)(
    "reports the reached goal's retryable %s refusal only on exhaustion",
    async (cause) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, effect } = await reachedGoal(db);
        if (cause === "no_git_config") {
          await db
            .update(projects)
            .set({ repoUrl: null, defaultBranch: null, gitProvider: null, forgeRepoId: null })
            .where(eq(projects.id, s.projectId));
        } else {
          await db
            .update(agents)
            .set(
              cause === "no_branch"
                ? { branchName: "" }
                : {
                    executionRepo: { kind: "scratch", projectId: s.projectId, readOnly: true },
                    executionProjectId: s.projectId,
                  },
            )
            .where(eq(agents.id, s.coordinator.id));
        }

        const options = { effectIds: [effect.id] };
        await runEffectSweep(db, { ...options, now: await effectRetryClock(db, options) });
        const [pending] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        expect(pending).toMatchObject({
          state: "pending",
          failureNotice: { stage: "goal_push_start", pushId: null, cause },
        });
        expect(await pushFailureEvents(db, s.taskId)).toEqual([]);

        // Age the retry episode without expiring the fixture's reachable runtime.
        const exhaustedAt = await effectRetryClock(db, options);
        await db
          .update(taskEffects)
          .set({ retryFirstFailedAt: new Date(exhaustedAt.getTime() - RETRY_GIVE_UP_MS - 1) })
          .where(eq(taskEffects.id, effect.id));
        for (let i = 0; i < 2; i++) await runEffectSweep(db, { ...options, now: exhaustedAt });

        const [owner] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        expect(owner?.state).toBe("dead");
        expect(await pushFailureEvents(db, s.taskId)).toMatchObject([
          { agentId: s.coordinator.id, payload: { reason: publicFailureReason(cause) } },
        ]);
        expect(await db.select().from(gitPushRequests)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rolls back an unsent credential refusal with its push CAS, then reports it once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      const pushId = await loadCurrentPushId(db, effect.id, "goal_reached_publish");
      expect(
        await startCoordinatorPush(db, {
          taskId: s.taskId,
          origin: "goal",
          ownerEffectId: effect.id,
          pushId,
        }),
      ).toMatchObject({ started: true });
      setGitCredentialResolverForTests(() => Promise.reject(new RepoNotReadyError("p", [])));
      const aborted = rollbackBeforeCommit(db, async (tx) => {
        const [row] = await tx.select().from(gitPushRequests).where(eq(gitPushRequests.id, pushId));
        expect(row).toMatchObject({
          state: "failed",
          errorClass: "credential_rejected",
          sendAttempts: 0,
        });
        expect(
          await tx.select().from(events).where(eq(events.eventType, "SystemPushFailed")),
        ).toHaveLength(1);
      });
      await expect(
        driveGitPush(aborted, pushId, { credential: { kind: "token" } }),
      ).rejects.toThrow("producer rollback");
      expect(await pushFailureEvents(db, s.taskId)).toEqual([]);
      const [active] = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, pushId));
      expect(active?.state).toBe("dispatching");
      await driveGitPush(db, pushId, { credential: { kind: "token" } });
      await runEffectSweep(db, { effectIds: [effect.id], now: await effectRetryClock(db) });
      const [owner] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(owner?.state).toBe("dead");
      expect(await db.select().from(gitPushRequests)).toHaveLength(1);
      expect(await pushFailureEvents(db, s.taskId)).toMatchObject([
        { payload: { reason: publicFailureReason("access_missing") } },
      ]);
    } finally {
      setGitCredentialResolverForTests(null);
      await destroyTestDatabase(pglite);
    }
  });

  it("still retries a sent credential rejection without an extra start failure row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      setMockGitPushOutcome(() => "no-report");
      await runEffectSweep(db, { effectIds: [effect.id], now: await effectRetryClock(db) });
      const [push] = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.ownerEffectId, effect.id));
      if (!push) throw new Error("goal push missing");
      expect(push.sendAttempts).toBe(1);
      await settleGitPush(db, {
        pushId: push.id,
        runtimeId: push.runtimeId,
        outcome: {
          state: "failed",
          errorClass: "credential_rejected",
          error: "push credential rejected",
        },
      });
      await runEffectSweep(db, { effectIds: [effect.id], now: await effectRetryClock(db) });
      const rows = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.ownerEffectId, effect.id));
      expect(rows).toHaveLength(2);
      expect(await pushFailureEvents(db, s.taskId)).toMatchObject([
        {
          payload: {
            reason: `${publicFailureReason("access_missing")}. Details: push credential rejected`,
          },
        },
      ]);
    } finally {
      setMockGitPushOutcome(null);
      await destroyTestDatabase(pglite);
    }
  });

  it("adopts a PR the provider created before a crash, with no second create", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      // The earlier attempt's create reached the provider; its artifact never committed.
      mockFindPullRequests.mockResolvedValue([openProviderPr(77)]);

      const outcome = await EFFECT_HANDLERS.goal_reached_publish(effect, { db });
      expect(outcome).toEqual({ outcome: "succeeded" });
      expect(mockFindPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({ headBranch: "b1", baseBranch: "goals-487" }),
      );
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      const { prArtifacts, prEvents } = await prState(db, s.taskId);
      expect(prArtifacts).toHaveLength(1);
      expect(prArtifacts[0]).toMatchObject({
        prNumber: 77,
        prUrl: "https://example.com/pr/77",
        refData: { providerId: "pr-goal-77", headBranch: "b1", headSha: "f".repeat(40) },
      });
      expect(prEvents).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls the PR artifact back with a failed event write and records both on retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      failPrEventInsert.armed = true;

      const failed = await EFFECT_HANDLERS.goal_reached_publish(effect, { db });
      expect(failed).toMatchObject({ outcome: "retryable" });
      expect((await prState(db, s.taskId)).prArtifacts).toHaveLength(0);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);

      // The provider kept the PR the first attempt created.
      mockFindPullRequests.mockResolvedValue([openProviderPr(42)]);
      const retried = await EFFECT_HANDLERS.goal_reached_publish(effect, { db });
      expect(retried).toEqual({ outcome: "succeeded" });
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      const { prArtifacts, prEvents } = await prState(db, s.taskId);
      expect(prArtifacts.map((a) => a.prNumber)).toEqual([42]);
      expect(prEvents).toHaveLength(1);
      expect((prEvents[0]?.payload as { artifactId?: string }).artifactId).toBe(prArtifacts[0]?.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
