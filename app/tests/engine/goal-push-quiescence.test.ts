import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { installTestCodeTarget } from "../helpers/code-target";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import * as currentPush from "@/server/task-state/effects/current-push";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
import { signedCommitsBaseMessage, SIGNED_COMMITS_SETTINGS_SUFFIX } from "@/lib/connection-label";
import { submitResult } from "@/server/engine/results/service";
import {
  loadResultPublicationView,
  retryResultPublication,
} from "@/server/engine/results/publication";
import { answerResultProbe, resultProbeRuntimeIds } from "../helpers/result-probe-runtime";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import {
  driveGitPush,
  startCoordinatorPush,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import {
  acceptRuntimeCommand,
  runSendBoundary,
  setMockGitPushOutcome,
} from "../helpers/runtime-command-mocks";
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
 * `goal_reached_publish` owns the single PR after the goal enters `assess`.
 */
import { afterEach, describe, expect, it, beforeEach, onTestFinished, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  accountIntegrationProjects,
  agents,
  artifacts,
  events,
  gitPushRequests,
  projectBranchRules,
  projectGitRemotes,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import {
  PINNED_PUBLICATION_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  providerOpErrorSchema,
} from "@/server/runtime/protocol";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { seedTestGitPat } from "../helpers/secrets";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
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

const route = {
  ...FIXTURE_GIT_ROUTE,
  verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "7" },
};

async function scaffoldTask(db: AppDb, opts: Parameters<typeof scaffoldTaskBase>[1]) {
  const seeded = await scaffoldTaskBase(db, {
    ...opts,
    repository: { repoUrl: route.repoUrl, forgeRepoId: route.verifiedOwner.repositoryId },
  });
  const remote = await defaultProjectRemote(db, seeded);
  if (!remote) throw new Error("Missing goal fixture attachment");
  await seedVerifiedGitCoordinator(db, seeded, route);
  const integrationId = await seedTestGitPat(db, {
    accountId: seeded.accountId,
    gitProvider: remote.gitProvider,
    origin: remote.origin,
    projectIds: [seeded.projectId],
    repositories: [remote],
  });
  await db
    .update(agents)
    .set({
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
    })
    .where(eq(agents.id, seeded.coordinator.id));
  return { ...seeded, integrationId };
}

function connectGoalRuntime(db: AppDb, runtimeId: string) {
  return connectTestRuntime(db, runtimeId, {
    session: registerStubRuntimeSocket(runtimeId, [
      PINNED_PUBLICATION_CAPABILITY,
      "repository-bound-reads-v1",
    ]),
  });
}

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
      id: "142",
      number: 42,
      webUrl: "https://github.com/o/r/pull/42",
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      headSha: "a".repeat(40),
    }),
);
const mockFindPullRequests = vi.fn(
  (_opts: { headBranch: string; baseBranch: string }): Promise<PullRequestStatus[]> =>
    Promise.resolve([]),
);
const mockGetPullRequest = vi.fn<(number: number) => Promise<PullRequestStatus>>();
const mockBranchRules =
  vi.fn<(branch: string) => Promise<{ requiresSignedCommits: boolean | null }>>();
let opened: PullRequestStatus | undefined;

async function sendGoalCommand(...args: Parameters<typeof sendRuntimeCommand>) {
  const [, command] = args;
  if (command.type !== "ProviderOp") return acceptRuntimeCommand(...args);
  const op = command.op;
  await runSendBoundary(args);
  const ack = {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck" as const,
    commandId: args[4] ?? "provider-operation",
    accepted: true as const,
  };
  let value: object;
  try {
    switch (op.type) {
      case "probe":
        value = { gitProvider: "github", repoId: "7", defaultBranch: "main" };
        break;
      case "branch_rules":
        value = await mockBranchRules(op.branch);
        break;
      case "findPullRequests":
        expect(op.expectedRepositoryId).toBe("7");
        value = await mockFindPullRequests({
          headBranch: op.headBranch,
          baseBranch: op.baseBranch,
        });
        break;
      case "createPullRequest": {
        expect(op.expectedRepositoryId).toBe("7");
        const result = await mockCreatePullRequest({
          headBranch: op.headBranch,
          baseBranch: op.baseBranch,
          title: op.title,
          body: op.body ?? undefined,
        });
        opened = {
          ...result,
          state: "open",
          headBranch: op.headBranch,
          targetBranch: op.baseBranch,
          mergeable: true,
          mergeCommitSha: null,
          mergedAt: null,
        };
        value = result;
        break;
      }
      case "getPullRequest":
        expect(op.expectedRepositoryId).toBe("7");
        value = await mockGetPullRequest(op.number);
        break;
      default:
        throw new Error(`Unexpected goal provider operation ${op.type}`);
    }
  } catch (error) {
    if (!(error instanceof GitProviderError)) throw error;
    return {
      ...ack,
      result: {
        ok: false,
        error: providerOpErrorSchema.parse({
          class: error.errorClass ?? "invalid",
          message: error.message,
          httpStatus: error.statusCode,
          unsent: error.mutationUnsent || undefined,
        }),
      },
    };
  }
  return { ...ack, result: { ok: true, value } };
}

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
  opened = undefined;
  mockBranchRules.mockReset();
  mockGetPullRequest.mockReset().mockImplementation((number) => {
    if (!opened || opened.number !== number) throw new Error("Missing exact fixture PR");
    return Promise.resolve(opened);
  });
  failPrEventInsert.armed = false;
  vi.mocked(sendRuntimeCommand).mockReset().mockImplementation(sendGoalCommand);
});

async function runReachedEffect(db: AppDb, effectId: string) {
  const options = { effectIds: [effectId] };
  await runEffectSweep(db, { ...options, now: await effectRetryClock(db, options) });
  const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
  return effect;
}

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
      await connectGoalRuntime(db, rt.runtimeId);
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
      expect(await runReachedEffect(db, owner.id)).toMatchObject({ state: "succeeded" });
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      // scaffoldTask fixes the coordinator's branchName to "b1".
      expect(mockCreatePullRequest).toHaveBeenCalledWith(
        expect.objectContaining({ headBranch: "b1", baseBranch: "goals-487" }),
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
      await connectGoalRuntime(db, rt.runtimeId);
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
      await connectGoalRuntime(db, rt.runtimeId);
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
      await connectGoalRuntime(db, rt.runtimeId);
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
    await connectGoalRuntime(db, rt.runtimeId);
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

  it("retries a provider failure until the PR exists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      mockCreatePullRequest.mockRejectedValueOnce(
        new GitProviderError("GitHub API error: Service Unavailable", 503, null, {
          mutationUnsent: true,
        }),
      );

      const failed = await runReachedEffect(db, effect.id);
      const [push] = await db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.ownerEffectId, effect.id));
      expect(push?.state).toBe("succeeded");
      expect(failed).toMatchObject({
        state: "pending",
        failureNotice: { stage: "push_pr", pushId: push?.id },
      });
      expect((await prState(db, s.taskId)).prArtifacts).toHaveLength(0);

      const retried = await runReachedEffect(db, effect.id);
      expect(retried).toMatchObject({ state: "succeeded" });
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
            .update(tasks)
            .set({ remoteId: null, baseBranch: null })
            .where(eq(tasks.id, s.taskId));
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
      await db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, s.integrationId));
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
        { payload: { reason: publicFailureReason("permission_denied") } },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a sent credential rejection without a second push or an extra start failure row", async () => {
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
      expect(rows).toHaveLength(1);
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

  describe("a recorded signed-commits rule", () => {
    type Goal = Awaited<ReturnType<typeof reachedGoal>>;
    const LANDED = "a".repeat(40);
    let db: Db;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });
    afterEach(async () => {
      setMockGitPushOutcome(null);
      await destroyTestDatabase(pglite);
    });

    async function recordRule({ s }: Goal, branch = "goals-487") {
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [remote] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, task?.remoteId ?? ""));
      if (!remote) throw new Error("goal remote missing");
      await db.insert(projectBranchRules).values({
        projectId: s.projectId,
        remoteId: remote.id,
        repoUrl: remote.repoUrl,
        gitProvider: remote.gitProvider,
        branch,
        requiresSignedCommits: true,
        checkedAt: new Date(),
      });
    }
    const recorded = async () =>
      (await db.select().from(projectBranchRules)).map((rule) => rule.requiresSignedCommits);
    const pushes = ({ effect }: Goal) =>
      db
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.ownerEffectId, effect.id))
        .orderBy(gitPushRequests.createdAt);
    const sentPushes = () =>
      vi.mocked(sendRuntimeCommand).mock.calls.filter(([, command]) => command.type === "GitPush")
        .length;
    const landedHeads = async ({ s }: Goal) =>
      (await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId)))
        .filter((artifact) => artifact.type === "branch-pushed")
        .map((artifact) => (artifact.refData as { sha?: string }).sha);
    async function expectRefused(goal: Goal, branch = "goals-487") {
      const [owner] = await db.select().from(taskEffects).where(eq(taskEffects.id, goal.effect.id));
      expect(owner).toMatchObject({ state: "dead", lastError: signedCommitsBaseMessage(branch) });
      expect(
        (await pushFailureEvents(db, goal.s.taskId)).map(({ payload }) => payload),
      ).toMatchObject([{ reason: signedCommitsBaseMessage(branch) }]);
      expect(await recorded()).toEqual([true]);
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect((await prState(db, goal.s.taskId)).prArtifacts).toEqual([]);
    }
    async function expectPublished(goal: Goal) {
      const [owner] = await db.select().from(taskEffects).where(eq(taskEffects.id, goal.effect.id));
      expect(owner).toMatchObject({ state: "succeeded" });
      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
      expect((await prState(db, goal.s.taskId)).prArtifacts.map((pr) => pr.prNumber)).toEqual([42]);
      expect(sentPushes()).toBe(1);
    }
    /** Land the goal's push, with its pull request still to open. */
    async function landWithoutPullRequest(goal: Goal) {
      mockFindPullRequests.mockRejectedValueOnce(
        new GitProviderError("GitHub API error: Service Unavailable", 503, "transient"),
      );
      expect(await runReachedEffect(db, goal.effect.id)).toMatchObject({ state: "pending" });
      expect(await pushes(goal)).toMatchObject([{ state: "succeeded", headSha: LANDED }]);
    }

    it("is read again before the push, and a lifted rule publishes", async () => {
      const goal = await reachedGoal(db);
      await recordRule(goal);
      mockBranchRules.mockResolvedValue({ requiresSignedCommits: false });
      await runReachedEffect(db, goal.effect.id);
      expect(mockBranchRules.mock.calls).toEqual([["goals-487"]]);
      expect(await recorded()).toEqual([false]);
      await expectPublished(goal);
    });

    it.each(["goals-487", "b1"])(
      "still in force on %s ends the push before it starts",
      async (branch) => {
        const goal = await reachedGoal(db);
        await recordRule(goal, branch);
        mockBranchRules.mockResolvedValue({ requiresSignedCommits: true });
        await runReachedEffect(db, goal.effect.id);
        expect(mockBranchRules.mock.calls).toEqual([[branch]]);
        expect(await pushes(goal)).toEqual([]);
        await expectRefused(goal, branch);
      },
    );

    it("settles a push an earlier attempt left unsent", async () => {
      const goal = await reachedGoal(db);
      const pushId = await loadCurrentPushId(db, goal.effect.id, "goal_reached_publish");
      expect(
        await startCoordinatorPush(db, {
          taskId: goal.s.taskId,
          origin: "goal",
          ownerEffectId: goal.effect.id,
          pushId,
        }),
      ).toMatchObject({ started: true });
      await recordRule(goal);
      mockBranchRules.mockResolvedValue({ requiresSignedCommits: true });
      await runReachedEffect(db, goal.effect.id);
      expect(await pushes(goal)).toMatchObject([
        { id: pushId, state: "failed", errorClass: "transient", sendAttempts: 0 },
      ]);
      expect(sentPushes()).toBe(0);
      await expectRefused(goal);
    });

    it("keeps a landed push recorded when it stops the pull request", async () => {
      const goal = await reachedGoal(db);
      await landWithoutPullRequest(goal);
      await recordRule(goal);
      mockBranchRules.mockResolvedValue({ requiresSignedCommits: true });
      await runReachedEffect(db, goal.effect.id);
      expect(mockBranchRules).toHaveBeenCalledOnce();
      expect(await pushes(goal)).toMatchObject([{ state: "succeeded" }]);
      expect(await landedHeads(goal)).toEqual([LANDED]);
      expect(sentPushes()).toBe(1);
      await expectRefused(goal);
    });

    it.each([false, true])(
      "is read by the attempt that saw the push running and then land (in force=%s)",
      async (requiresSignedCommits) => {
        const goal = await reachedGoal(db);
        setMockGitPushOutcome(() => "no-report");
        expect(await runReachedEffect(db, goal.effect.id)).toMatchObject({ state: "pending" });
        const [running] = await pushes(goal);
        if (!running) throw new Error("goal push missing");
        expect(running).toMatchObject({ sendAttempts: 1, completedAt: null });
        await recordRule(goal);
        mockBranchRules.mockResolvedValue({ requiresSignedCommits });

        // The report lands after the attempt loaded the running push, and
        // before its wait reads the push again.
        let report: Promise<object> | undefined;
        let looked = false;
        const lookup = currentPush.loadCurrentPushId;
        const lookups = vi.spyOn(currentPush, "loadCurrentPushId").mockImplementation((...args) => {
          looked = true;
          return lookup(...args);
        });
        onTestFinished(() => {
          lookups.mockRestore();
        });
        const observed = new Proxy(db, {
          get(target, key, receiver): Db[keyof Db] {
            if (key !== "transaction") return Reflect.get(target, key, receiver) as Db[keyof Db];
            return (async (body: Parameters<Db["transaction"]>[0]) => {
              if (looked)
                await (report ??= settleGitPush(db, {
                  pushId: running.id,
                  runtimeId: running.runtimeId,
                  authenticatedReport: { branch: running.branch },
                  outcome: { state: "succeeded", headSha: LANDED },
                }));
              return db.transaction(body);
            }) as Db["transaction"];
          },
        });
        await runReachedEffect(observed, goal.effect.id);
        expect(report).toBeDefined();
        expect(mockBranchRules).toHaveBeenCalledOnce();
        expect(await landedHeads(goal)).toEqual([LANDED]);
        expect(sentPushes()).toBe(1);
        if (requiresSignedCommits) await expectRefused(goal);
        else await expectPublished(goal);
      },
    );

    describe("with a Result", () => {
      /** Submit the goal's Result from its connected coordinator. */
      async function submit({ s }: Goal) {
        await db.insert(artifacts).values({
          ...(await allocateProjectArtifactSerial(db, s.taskId)),
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "commit",
          title: "Goal head",
          refData: { sha: LANDED, branch: "b1", message: "Goal head" },
        });
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        if (!coordinator?.runtimeId) throw new Error("goal runtime missing");
        resultProbeRuntimeIds.add(coordinator.runtimeId);
        vi.mocked(sendRuntimeCommand).mockImplementation(answerResultProbe(sendGoalCommand));
        const { resultId, attemptId } = await submitResult(
          db,
          {
            taskId: s.taskId,
            projectId: s.projectId,
            coordinatorAgentId: s.coordinator.id,
            executionGeneration: 0,
          },
          { commandId: `goal-result-${s.taskId}`, summary: "Goal complete", include: [] },
        );
        return { projectId: s.projectId, taskId: s.taskId, resultId, attemptId };
      }
      async function runResult({ s }: Goal) {
        const [row] = await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "result_publish")),
          );
        if (!row) throw new Error("publication effect missing");
        return runReachedEffect(db, row.id);
      }
      /** The Result waits for the restarted goal step, which wakes it. */
      async function publishThroughOwner(goal: Goal) {
        expect(await runResult(goal)).toMatchObject({ state: "pending", lastError: null });
        expect(await runReachedEffect(db, goal.effect.id)).toMatchObject({ state: "succeeded" });
        expect(await runResult(goal)).toMatchObject({ state: "succeeded" });
      }

      it("lifted before submission publishes without Retry", async () => {
        const goal = await reachedGoal(db);
        await recordRule(goal);
        mockBranchRules.mockResolvedValueOnce({ requiresSignedCommits: true });
        await runReachedEffect(db, goal.effect.id);
        await expectRefused(goal);

        const result = await submit(goal);
        mockBranchRules.mockResolvedValueOnce({ requiresSignedCommits: false });
        await publishThroughOwner(goal);
        await expectPublished(goal);
        expect(mockBranchRules).toHaveBeenCalledTimes(2);
        expect(await loadResultPublicationView(db, result)).toMatchObject({
          state: "designated",
          designation: { pullRequestNumber: 42, submittedHeadSha: LANDED },
        });
      });

      it("lifted after the Result failed publishes on Retry, reusing the landed push", async () => {
        const goal = await reachedGoal(db);
        await landWithoutPullRequest(goal);
        await recordRule(goal);
        mockBranchRules.mockResolvedValue({ requiresSignedCommits: true });
        await runReachedEffect(db, goal.effect.id);
        await expectRefused(goal);

        const result = await submit(goal);
        expect(await runResult(goal)).toMatchObject({ state: "dead" });
        expect(await loadResultPublicationView(db, result)).toMatchObject({
          state: "failed",
          retryable: true,
          failure: signedCommitsBaseMessage("goals-487"),
        });

        mockBranchRules.mockResolvedValue({ requiresSignedCommits: false });
        expect(
          await retryResultPublication(db, { ...result, actorUserId: goal.s.userId }),
        ).toMatchObject({ status: "queued" });
        await publishThroughOwner(goal);
        await expectPublished(goal);
        expect(await loadResultPublicationView(db, result)).toMatchObject({ state: "designated" });
      });

      it.each([
        { refusal: "a signing rule", signing: true },
        { refusal: "another missing access", signing: false },
      ])("restarts a push stopped at admission only for $refusal", async ({ signing }) => {
        const goal = await reachedGoal(db);
        const lastError = signing
          ? `Branch "goals-487"${SIGNED_COMMITS_SETTINGS_SUFFIX}`
          : "Connect GitHub to push.";
        await db
          .update(taskEffects)
          .set({
            state: "dead",
            lastError,
            retryGaveUpAt: new Date(),
            retryLastError: lastError,
            failureNotice: { stage: "goal_push_start", pushId: null, cause: "access_missing" },
          })
          .where(eq(taskEffects.id, goal.effect.id));
        await recordRule(goal);
        mockBranchRules.mockResolvedValue({ requiresSignedCommits: false });
        await submit(goal);
        if (signing) {
          await publishThroughOwner(goal);
          await expectPublished(goal);
          return;
        }
        await runResult(goal);
        const [owner] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, goal.effect.id));
        expect(owner).toMatchObject({ state: "dead", lastError });
        expect(await pushes(goal)).toEqual([]);
      });
    });
  });

  it("recovers a journaled PR after its confirmation read fails, with no second create", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, effect } = await reachedGoal(db);
      mockGetPullRequest.mockRejectedValueOnce(
        new GitProviderError("GitHub API error: Service Unavailable", 503, null),
      );
      expect(await runReachedEffect(db, effect.id)).toMatchObject({ state: "pending" });
      expect((await prState(db, s.taskId)).prArtifacts).toHaveLength(0);

      expect(await runReachedEffect(db, effect.id)).toMatchObject({ state: "succeeded" });
      expect(mockFindPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({ headBranch: "b1", baseBranch: "goals-487" }),
      );
      expect(mockGetPullRequest).toHaveBeenCalledTimes(2);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
      const { prArtifacts, prEvents } = await prState(db, s.taskId);
      expect(prArtifacts).toHaveLength(1);
      expect(prArtifacts[0]).toMatchObject({
        prNumber: 42,
        prUrl: "https://github.com/o/r/pull/42",
        refData: { providerId: "142", headBranch: "b1", headSha: "a".repeat(40) },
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

      const failed = await runReachedEffect(db, effect.id);
      expect(failed).toMatchObject({ state: "pending" });
      expect((await prState(db, s.taskId)).prArtifacts).toHaveLength(0);
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);

      // The provider kept the PR the first attempt created.
      const retried = await runReachedEffect(db, effect.id);
      expect(retried).toMatchObject({ state: "succeeded" });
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
