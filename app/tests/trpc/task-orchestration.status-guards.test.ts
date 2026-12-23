import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { GitProviderError } from "@/server/git/errors";
import { pinnedKey, pinnedPrCauseCoordinates } from "@/server/engine/results/pinned-pr-key";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { REQUEST_KEY } from "@/server/integrations/forge/machine-inbox";
import {
  defaultProjectRemote,
  insertProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * `updateStatus` is the browser's abandon command. It accepts only the rendered
 * version-free exact task action, closes through the terminal lifecycle writer,
 * and replays an already committed command without firing cleanup twice.
 */
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  events,
  pendingAgentInputs,
  taskResults,
  agents,
  artifacts,
  memories,
  memoryKinds,
  memoryStages,
  members,
  projects,
  providerEventReceipts,
  codeOwnershipRecords,
  externalFailureCauses,
  forgeSelfOperations,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  runtimes,
  integrationInbox,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { attachFixtureRepository, scaffoldTask } from "../helpers/fixtures";
import { acceptConversationResult, submitConversationResult } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { markRuntimeReady, registerStubRuntimeSocket } from "@/server/runtime/connection";
import type { TestDb } from "../helpers/db";

vi.mock("@/server/engine/worktree-cleanup", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/worktree-cleanup")>(
    "@/server/engine/worktree-cleanup",
  );
  return { ...actual, cleanupTaskWorktrees: vi.fn(() => Promise.resolve()) };
});

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return {
    ...actual,
    executeSpawnWorker: vi.fn(() => Promise.resolve()),
    buildCoordinatorInitialPrompt: vi.fn(() => Promise.resolve("test-initial-prompt")),
    buildInitialPrompt: vi.fn(() => Promise.resolve("test-initial-prompt")),
  };
});

// One-shot stale read for the setup-only cancel: `updateStatus` sees the
// snapshot the move read, while the row has moved on under it.
const staleResolve = vi.hoisted(() => ({
  next: null as Awaited<ReturnType<typeof import("@/server/task-state/resolve").resolveTaskState>>,
}));
vi.mock("@/server/task-state/resolve", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/task-state/resolve")>();
  return {
    ...actual,
    resolveTaskState: vi.fn((...args: Parameters<typeof actual.resolveTaskState>) => {
      const stale = staleResolve.next;
      if (stale !== null) {
        staleResolve.next = null;
        return Promise.resolve(stale);
      }
      return actual.resolveTaskState(...args);
    }),
  };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt-token")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { RuntimeGitProvider } from "@/server/git/provider";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createProviderMergeBindingRepairJob } from "@/server/scheduler/due-work-jobs";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { drainDueJob } from "../helpers/drain-due-job";
import { DAY_MS } from "../helpers/retention-due-work";
import {
  bindCleanupCloseReceipt,
  closeOccurrenceMatches,
} from "@/server/engine/results/pr-cleanup";
import { installTestCodeTarget } from "../helpers/code-target";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { requestResultChanges } from "@/server/engine/results/review";
import { cancelOpenResultInTransaction } from "@/server/engine/results/cancellation";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { loadAcceptedExternalResults } from "@/server/engine/results/external-view";
import * as channelLifecycle from "@/server/integrations/outbound/lifecycle";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { resolveTaskState } from "@/server/task-state/resolve";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { PINNED_PR_POLICY } from "@/server/runtime/dispatch-policy";
import { PINNED_PUBLICATION_CAPABILITY } from "@/server/runtime/protocol";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import * as providerTerminal from "@/server/engine/results/provider-terminal";
import * as terminalWriters from "@/server/task-state/terminal-writers";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { seedTerminalPollEvidence } from "../helpers/terminal-poll-evidence";
import { actionCredentials, abandonActionCredentials } from "../helpers/action-envelope";
import { readTaskStatus } from "../helpers/task-lifecycle";
import {
  FIXTURE_GIT_ROUTE,
  seedPinnedGithubCredential,
  seedVerifiedGitCoordinator,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(cleanupTaskWorktrees).mockClear();
  vi.mocked(sendRuntimeCommand).mockClear();
});

function mockForgeCalls({
  getPullRequestStatus,
  updatePullRequest,
}: Partial<Pick<RuntimeGitProvider, "getPullRequestStatus" | "updatePullRequest">>) {
  if (getPullRequestStatus) {
    const read = vi
      .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
      .mockImplementation(getPullRequestStatus);
    onTestFinished(() => {
      read.mockRestore();
    });
  }
  if (updatePullRequest) {
    const update = vi
      .spyOn(RuntimeGitProvider.prototype, "updatePullRequest")
      .mockImplementation(updatePullRequest);
    onTestFinished(() => {
      update.mockRestore();
    });
  }
}

function buildCtx(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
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

describe("updateStatus expectedPhase (cross-project move)", () => {
  const abandon = { kind: "abandon", ownerKind: "task", ownerId: null } as const;
  async function cancelledEvents(db: TestDb, taskId: string) {
    return db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "TaskCancelled")));
  }

  it("cancels a setup task, and still lets Archive cancel a started one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const setup = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, setup));
      await caller.updateStatus({
        projectId: setup.projectId,
        id: setup.taskId,
        commandId: "move-setup",
        action: abandon,
        expectedPhase: "setup",
      });
      const [closed] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, setup.taskId));
      expect(closed).toMatchObject({ phase: "closed", outcome: "abandoned" });

      const started = await scaffoldTask(db, { withWorker: false, taskStatus: "planning" });
      const archiver = taskOrchestrationRouter.createCaller(buildCtx(db, started));
      await archiver.updateStatus({
        projectId: started.projectId,
        id: started.taskId,
        commandId: "archive-started",
        action: abandon,
      });
      const [archived] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, started.taskId));
      expect(archived).toMatchObject({ phase: "closed", outcome: "abandoned" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a started task and leaves its run live", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "planning" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          commandId: "move-started",
          action: abandon,
          expectedPhase: "setup",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state?.phase).toBe("plan");
      expect(await cancelledEvents(db, s.taskId)).toHaveLength(0);
      expect(vi.mocked(cleanupTaskWorktrees)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["started", "planning", "plan"],
    ["closed", "completed", "closed"],
  ] as const)(
    "refuses at the lock a task %s after the setup read",
    async (_label, status, phase) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
        const setupRead = await resolveTaskState(db, s.taskId);
        expect(setupRead?.phase).toBe("setup");
        await installLegacyTaskStatusPreset(db, s.taskId, status);
        const before = await cancelledEvents(db, s.taskId);
        staleResolve.next = setupRead;
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.updateStatus({
            projectId: s.projectId,
            id: s.taskId,
            commandId: `move-raced-${status}`,
            action: abandon,
            expectedPhase: "setup",
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(state?.phase).toBe(phase);
        expect(state?.outcome ?? null).not.toBe("abandoned");
        expect(await cancelledEvents(db, s.taskId)).toHaveLength(before.length);
      } finally {
        staleResolve.next = null;
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("updateStatus expectedSource (cross-project move witness)", () => {
  const abandon = { kind: "abandon", ownerKind: "task", ownerId: null } as const;
  async function witness(db: TestDb, taskId: string) {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    if (!row) throw new Error("task row");
    return {
      kind: row.kind,
      workflowId: row.workflowId,
      deliveryCode: row.deliveryCode,
      textSeq: row.textSeq,
      requirePlanApproval: row.requirePlanApproval,
    };
  }

  it("abandons a source that still matches what was copied", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.updateStatus({
        projectId: s.projectId,
        id: s.taskId,
        commandId: "move-witnessed",
        action: abandon,
        expectedPhase: "setup",
        expectedSource: await witness(db, s.taskId),
      });
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state).toMatchObject({ phase: "closed", outcome: "abandoned" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["text", "approval", "kind", "product"] as const)(
    "refuses when the source's %s changed since it was read",
    async (label) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
        const read = await witness(db, s.taskId);
        const change =
          label === "text"
            ? { textSeq: read.textSeq + 1 }
            : label === "approval"
              ? { requirePlanApproval: !read.requirePlanApproval }
              : label === "kind"
                ? { kind: read.kind === "collab" ? ("regular" as const) : ("collab" as const) }
                : {
                    deliveryCode:
                      read.deliveryCode === "required"
                        ? ("not_required" as const)
                        : ("required" as const),
                  };
        await db.update(tasks).set(change).where(eq(tasks.id, s.taskId));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.updateStatus({
            projectId: s.projectId,
            id: s.taskId,
            commandId: `move-changed-${label}`,
            action: abandon,
            expectedPhase: "setup",
            expectedSource: read,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(state?.phase).toBe("setup");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("updateStatus composite abandon action", () => {
  async function conversationalCaller(db: TestDb) {
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    await updateTaskPolicy(db, s.taskId, {
      kind: "collab",
      deliveryCode: "not_required",
      origin: "channel",
    });
    return { s, caller: taskOrchestrationRouter.createCaller(buildCtx(db, s)) };
  }

  async function insertSharedMemory(db: TestDb, projectId: string) {
    const kindId = ulid(),
      memoryId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId, name: `kind-${kindId}`, description: "test" });
    await db.insert(memories).values({
      id: memoryId,
      projectId,
      seq: 999,
      kindId,
      description: "working",
      content: "body",
    });
    return memoryId;
  }

  async function cleanupEffects(db: TestDb, taskId: string) {
    return db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "worktree_cleanup")));
  }

  it.each(["before", "after"] as const)(
    "retires a disconnected owner when its runtime is deleted %s cancellation",
    async (when) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const runtimeId = await pinConnectedRuntime(db, s);
        await db.update(agents).set({ pid: 1234 }).where(eq(agents.id, s.coordinator.id));
        const removeRuntime = () => db.delete(runtimes).where(eq(runtimes.id, runtimeId));
        if (when === "before") await removeRuntime();
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId)),
        });
        if (when === "after") await removeRuntime();
        const [effect] = await cleanupEffects(db, s.taskId);
        if (!effect) throw new Error("Missing cleanup");
        expect(effect.payload).toMatchObject({
          runtimeId: when === "before" ? null : runtimeId,
          worktreePath: "/w1",
        });
        await runEffectSweep(db, {
          lane: "db",
          localSessions: [],
          effectIds: [effect.id],
          limit: 1,
        });
        expect(await cleanupEffects(db, s.taskId)).toMatchObject([
          { state: "dead", lastError: "source_runtime_deleted" },
        ]);
        expect(await db.select().from(agents).where(eq(agents.taskId, s.taskId))).toMatchObject([
          { state: "unknown", pid: null, worktreePath: "/w1" },
        ]);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["task", "goal"] as const)(
    "closes a running %s and replays without awaiting owner cleanup",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "running",
          coordinatorState: kind === "task" ? "unknown" : "working",
        });
        await pinConnectedRuntime(db, s);
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, s.coordinator.id));
        let taskId = s.taskId;
        if (kind === "goal") {
          taskId = await createTaskWithLifecycle(db, {
            task: withTaskExecutionPolicy({
              deliveryCode: "required",
              resultRequirement: "required",
              id: ulid(),
              projectId: s.projectId,
              number: 2,
              kind: "goal",
              workflowId: s.workflowId,
              createdBy: s.userId,
              slug: "parent",
              title: "Parent",
              content: "",
            }),
            commandId: ulid(),
            ingress: "browser",
            receipt: { scope: "project", scopeId: s.projectId },
          });
          await installLegacyTaskStatusPreset(db, taskId, "running");
          await updateTaskPolicy(db, s.taskId, { goalTaskId: taskId, parentTaskId: taskId });
        }
        const peerId = await createParticipationPeer(db, s.accountId);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, { ...s, userId: peerId }));
        const credentials = await abandonActionCredentials(db, taskId, "abandon-once");
        const fresh = await caller.updateStatus({
          projectId: s.projectId,
          id: taskId,
          ...credentials,
        });
        expect(fresh).toMatchObject({ id: taskId });
        expect(fresh).not.toHaveProperty("remoteId");
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        expect(state).toMatchObject({ phase: "closed", outcome: "abandoned" });
        await expectTaskParticipation(db, taskId, s.userId, [peerId]);
        const pending = await cleanupEffects(db, s.taskId);
        expect(pending).toMatchObject([{ state: "pending", target: String(s.coordinator.id) }]);
        expect(await readTaskStatus(db, s.taskId)).toBe("cancelled");

        const replayed = await caller.updateStatus({
          projectId: s.projectId,
          id: taskId,
          ...credentials,
        });
        expect(replayed).toMatchObject({ id: taskId });
        expect(replayed).not.toHaveProperty("remoteId");
        await expectTaskParticipation(db, taskId, s.userId, [peerId]);
        expect(cleanupTaskWorktrees).not.toHaveBeenCalled();
        expect(await cleanupEffects(db, s.taskId)).toEqual(pending);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        await runEffectSweep(db, {
          lane: "runtime",
          effectIds: pending.map((row) => row.id),
          limit: 1,
        });
        expect(await cleanupEffects(db, s.taskId)).toMatchObject([{ state: "succeeded" }]);
        // An accepted destructive stop also removes the live child's tree.
        expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1])).toMatchObject([
          kind === "task" ? { type: "RemoveWorktree" } : { type: "StopAgent", keepWorktree: false },
        ]);
        expect(await db.select().from(agents).where(eq(agents.taskId, s.taskId))).toMatchObject([
          { worktreePath: "", state: "unknown" },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rejects an abandon envelope after the task has already closed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "completed" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          commandId: "late-abandon",
          action: {
            kind: "abandon",
            ownerKind: "task",
            ownerId: null,
          },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(vi.mocked(cleanupTaskWorktrees)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects every non-abandon action before mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          commandId: "invalid-start",
          // @ts-expect-error updateStatus accepts only the exact abandon identity
          action: { kind: "start_task", ownerKind: "task", ownerId: null },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.id,
        ),
      ).toBe("created");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts an exact abandon identity after an unrelated same-cycle projection update", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const credentials = await abandonActionCredentials(db, s.taskId);
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      await db
        .update(taskStates)
        .set({ lifecycleVersion: (state?.lifecycleVersion ?? 1) + 1 })
        .where(eq(taskStates.taskId, s.taskId));
      const observed = observeTestDatabase(pglite);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(observed.db, s));
      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...credentials,
        }),
      ).resolves.toMatchObject({ id: s.taskId });
      // The guard shares the terminal writer's lock. The lifecycle append loads its own joined facts.
      expect(
        observed.queries.filter(({ sql }) =>
          /from "task_states" where\b.*\bfor update\b/i.test(sql),
        ),
      ).toHaveLength(1);
      expect(cleanupTaskWorktrees).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves shared conversation knowledge when the user abandons the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await conversationalCaller(db);
      const memoryId = await insertSharedMemory(db, s.projectId);
      await caller.updateStatus({
        projectId: s.projectId,
        id: s.taskId,
        ...(await abandonActionCredentials(db, s.taskId)),
      });
      expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]).toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * A submitted Result attempt under review, published as pull request 91 from
 * `headSha`, with the matching PR artifact the sidebar reads.
 */
async function seedPublishedReview(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  pinned?: { repoUrl: string; forgeRepoId: string },
  headSha = "c".repeat(40),
  commandSuffix = "",
) {
  const { repoUrl, forgeRepoId } = pinned ?? {
    repoUrl: "https://github.com/o/r",
    forgeRepoId: "123",
  };
  const prUrl = `${repoUrl}/pull/91`;
  const branch = "archive-merged-91";
  await updateTaskPolicy(db, s.taskId, {
    deliveryCode: "required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  if (!pinned) await seedVerifiedGitCoordinator(db, s);
  await db.update(agents).set({ branchName: branch }).where(eq(agents.id, s.coordinator.id));
  const sourceArtifactId = ulid();
  await db.insert(artifacts).values({
    seq: (await allocateProjectArtifactSerial(db, s.taskId)).seq,
    id: sourceArtifactId,
    projectId: s.projectId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "commit",
    title: "Published head",
    refData: { branch, sha: headSha, message: "Published head" },
  });
  const attempt = await commitResultSubmission(db, {
    taskId: s.taskId,
    projectId: s.projectId,
    coordinatorAgentId: s.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId: `archive-merged-submit${commandSuffix}`,
      summary: "Published Result",
      include: [],
    },
    repository: {
      kind: "repository_snapshot",
      branch,
      headSha,
      provider: "github",
      prNumber: null,
      prUrl: null,
      mergeCommitSha: null,
      providerReceipt: { state: "open" },
      sourceArtifactId,
    },
  });
  const [item] = await db
    .select({ id: resultItems.id })
    .from(resultItems)
    .where(and(eq(resultItems.attemptId, attempt.attemptId), eq(resultItems.role, "primary")))
    .limit(1);
  if (!item) throw new Error("published Result primary item missing");
  await db.insert(resultAttemptPublications).values({
    id: ulid(),
    projectId: s.projectId,
    taskId: s.taskId,
    resultId: attempt.resultId,
    attemptId: attempt.attemptId,
    primaryItemId: item.id,
    provider: "github",
    providerPullRequestId: "91",
    providerPullRequestNumber: 91,
    providerPullRequestUrl: prUrl,
    baseBranch: "main",
    headBranch: branch,
    submittedHeadSha: headSha,
    publicationCommandId: `archive-merged-publication${commandSuffix}`,
  });
  await db.insert(artifacts).values({
    seq: (await allocateProjectArtifactSerial(db, s.taskId)).seq,
    id: ulid(),
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "PR 91",
    refData: {
      providerId: "91",
      headBranch: branch,
      headSha,
      repository: { provider: "github", host: "github.com", forgeRepoId },
    },
    prNumber: 91,
    prUrl,
  });
  const status = {
    id: "91",
    number: 91,
    state: "open" as const,
    webUrl: prUrl,
    sourceRepositoryId: forgeRepoId,
    targetRepositoryId: forgeRepoId,
    mergeable: true,
    headBranch: branch,
    headSha,
    mergeCommitSha: null,
    targetBranch: "main",
    mergedAt: null,
  };
  return { attempt, status };
}

describe("ordinary Archive on a non-default pinned repository", () => {
  it.each([
    ["completes and replays with a sibling default", true, "valid"],
    ["completes and replays with the pinned default", false, "valid"],
    ["settles an advanced head with the pinned default", false, "advanced head"],
    ["settles an advanced head despite a blocked sibling default", true, "advanced head"],
    ["does not guess between publications for an unproven advanced head", false, "ambiguous"],
    ["refuses the same PR number from the default repository", true, "wrong repository"],
    ["refuses stale merge evidence after the task is repinned", false, "repinned"],
  ] as const)("%s", async (_label, siblingDefault, evidence) => {
    const { db, pglite } = await createTestDatabase();
    const retentionDays = 3;
    const getStatus = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus");
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "working",
        repository: false,
      });
      const repoA = { repoUrl: FIXTURE_GIT_ROUTE.repoUrl, forgeRepoId: "123" };
      const repoB = { repoUrl: "https://github.com/o/secondary", forgeRepoId: "42" };
      const common = {
        accountId: s.accountId,
        projectId: s.projectId,
        state: "attached",
        defaultBranch: "main",
        origin: "https://github.com",
        gitProvider: "github",
      } as const;
      const [a, b] = await db.transaction(
        async (tx) =>
          [
            await insertProjectRemote(tx, { ...common, ...repoA }),
            await insertProjectRemote(tx, { ...common, ...repoB, name: "secondary" }),
          ] as const,
      );
      expect(a).toMatchObject({ state: "attached", isDefault: true });
      expect(b).toMatchObject({ state: "attached", isDefault: false });
      await seedPinnedGithubCredential(db, s.accountId, [a, b]);
      await db
        .update(agents)
        .set(
          verifiedGitExecution(s.projectId, {
            repoUrl: repoB.repoUrl,
            verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: repoB.forgeRepoId },
          }),
        )
        .where(eq(agents.id, s.coordinator.id));
      await db
        .update(tasks)
        .set({ remoteId: b.id, baseBranch: "main" })
        .where(eq(tasks.id, s.taskId));
      // Publication evidence retains repository B across default changes.
      let { attempt, status } = await seedPublishedReview(db, s, repoB);
      if (evidence === "ambiguous") {
        await db
          .update(projects)
          .set({ taskDataRetentionDays: retentionDays })
          .where(eq(projects.id, s.projectId));
        await requestResultChanges(db, {
          taskId: s.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actorUserId: s.userId,
          feedback: "Revise the published head.",
          commandId: "archive-ambiguous-request-changes",
        });
        ({ attempt, status } = await seedPublishedReview(
          db,
          s,
          repoB,
          "b".repeat(40),
          "-revision",
        ));
      }
      const publications = await db
        .select()
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.taskId, s.taskId));
      expect(publications).toHaveLength(evidence === "ambiguous" ? 2 : 1);
      const publication = publications.find((p) => p.attemptId === attempt.attemptId);
      if (!publication) throw new Error("Missing archive publication");
      const lastPublishedAt = Math.max(...publications.map((p) => p.createdAt.getTime()));
      if (!siblingDefault) await db.transaction((tx) => setDefaultProjectRemote(tx, b));
      if (evidence === "advanced head" && siblingDefault) {
        const { anchor } = await requireRemoteSelection(
          db,
          { accountId: s.accountId, projectId: s.projectId, remoteId: a.id },
          "publication",
        );
        const blockedAt = new Date(lastPublishedAt);
        await db.insert(externalFailureCauses).values({
          ...pinnedPrCauseCoordinates(anchor),
          id: ulid(),
          projectId: s.projectId,
          workKind: "forge_publish:getPullRequest",
          disposition: "access",
          blockedAt,
          firstFailedAt: blockedAt,
          lastFailedAt: blockedAt,
          failureCount: 1,
        });
      }
      const advanced = evidence === "advanced head" || evidence === "ambiguous";
      const merged: PullRequestStatus = {
        ...status,
        state: "merged",
        headSha: advanced ? "e".repeat(40) : status.headSha,
        mergeCommitSha: "d".repeat(40),
        mergedAt: new Date(lastPublishedAt + 1_000).toISOString(),
      };
      if (advanced)
        expect(publications.map((p) => p.submittedHeadSha)).not.toContain(merged.headSha);
      const reads: RuntimeGitProvider["repository"][] = [];
      getStatus.mockImplementation(async function (this: RuntimeGitProvider) {
        reads.push(this.repository);
        if (evidence === "repinned")
          await db.update(tasks).set({ remoteId: a.id }).where(eq(tasks.id, s.taskId));
        if (evidence === "wrong repository")
          return {
            ...merged,
            webUrl: `${repoA.repoUrl}/pull/${String(merged.number)}`,
            sourceRepositoryId: repoA.forgeRepoId,
            targetRepositoryId: repoA.forgeRepoId,
          };
        return merged;
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const request = {
        projectId: s.projectId,
        id: s.taskId,
        ...(await abandonActionCredentials(db, s.taskId, "archive-pinned-merge")),
      };
      const terminalEvents = () =>
        db
          .select({ id: events.id, eventType: events.eventType })
          .from(events)
          .where(
            and(
              eq(events.taskId, s.taskId),
              inArray(events.eventType, ["TaskCompleted", "TaskCancelled"]),
            ),
          );
      const mergeEffects = () =>
        db
          .select({ target: taskEffects.target })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
            ),
          );
      const ownership = () =>
        db
          .select({
            forgeRepoId: codeOwnershipRecords.forgeRepoId,
            commitSha: codeOwnershipRecords.commitSha,
            evidenceRef: codeOwnershipRecords.evidenceRef,
          })
          .from(codeOwnershipRecords)
          .where(
            and(eq(codeOwnershipRecords.taskId, s.taskId), eq(codeOwnershipRecords.kind, "merge")),
          );
      const acceptance = async () =>
        (
          await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, attempt.attemptId))
        )[0]?.state;
      const assertRead = () => {
        expect(getStatus).toHaveBeenCalledExactlyOnceWith({ number: 91 });
        expect(reads).toEqual([{ accountId: s.accountId, provider: "github", ...repoB }]);
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(
              ([, body]) => body.type === "InspectGitMerge" || body.type === "ProviderOp",
            ),
        ).toEqual([]);
      };
      if (evidence === "wrong repository" || evidence === "repinned") {
        await expect(caller.updateStatus(request)).rejects.toMatchObject({
          code: evidence === "repinned" ? "CONFLICT" : "PRECONDITION_FAILED",
        });
        assertRead();
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "assess", cycle: 1 });
        expect(await acceptance()).toBe("submitted");
        expect(await projectReceipts(db, s.projectId)).toEqual([]);
        expect(await terminalEvents()).toEqual([]);
        expect(await mergeEffects()).toEqual([]);
        expect(await ownership()).toEqual([]);
        return;
      }

      const archive = caller.updateStatus(request);
      await expect(archive).resolves.toMatchObject({ id: s.taskId, outcome: "success" });
      assertRead();
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        cycle: 1,
        closure: { cause: "pr_merged" },
      });
      const receipts = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.projectId, s.projectId));
      expect(receipts).toHaveLength(1);
      const [receipt] = receipts;
      if (!receipt?.ingressLifecycleEventId) throw new Error("Missing archive merge receipt");
      expect(receipt).toMatchObject({
        deliveryId: `provider-status:archive:${s.taskId}:archive-pinned-merge`,
        taskId: s.taskId,
        eventPayload: { terminalHeadSha: merged.headSha },
      });
      if (evidence === "ambiguous") {
        expect(receipt).toMatchObject({ resolution: "pending", resultPublicationId: null });
        expect(await acceptance()).toBe("submitted");
      } else {
        expect(receipt).toMatchObject({
          resolution: "matched",
          resultPublicationId: publication.id,
        });
        expect(await acceptance()).toBe("accepted");
      }

      expect(await caller.updateStatus(request)).toEqual(await archive);
      assertRead();
      expect(await projectReceipts(db, s.projectId)).toHaveLength(1);
      expect(await terminalEvents()).toEqual([
        { id: receipt.ingressLifecycleEventId, eventType: "TaskCompleted" },
      ]);
      expect(await mergeEffects()).toEqual([{ target: receipt.id }]);
      expect(await ownership()).toEqual([
        {
          forgeRepoId: repoB.forgeRepoId,
          commitSha: merged.mergeCommitSha,
          evidenceRef: receipt.id,
        },
      ]);
      if (evidence === "ambiguous") {
        const [effect] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "provider_merge_reconcile"),
              eq(taskEffects.target, receipt.id),
            ),
          );
        if (!effect) throw new Error("Missing Archive reconcile");
        const readReceipt = async () =>
          (
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.id, receipt.id))
          )[0];
        const readTask = async () =>
          (
            await db
              .select({
                taskDataRetentionDueAt: tasks.taskDataRetentionDueAt,
                taskDataRetentionRetryLastError: tasks.taskDataRetentionRetryLastError,
              })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
          )[0];
        const sweep = (now: Date) => runEffectSweep(db, { effectIds: [effect.id], limit: 1, now });
        const withinBudget = new Date(
          Math.max(
            (await dueWorkTime(db)).getTime(),
            effect.availableAt.getTime(),
            effect.retryNotBefore?.getTime() ?? 0,
          ) + 1,
        );
        await expect(sweep(withinBudget)).resolves.toMatchObject({ claimed: 1, lostLease: 0 });
        expect(await readReceipt()).toMatchObject({
          resolution: "pending",
          resultPublicationId: null,
        });
        expect(await acceptance()).toBe("submitted");

        const [closed] = await db
          .select({ finishedAt: taskStates.finishedAt })
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        if (!closed?.finishedAt) throw new Error("Missing Archive finish time");
        const expiresAt = new Date(closed.finishedAt.getTime() + retentionDays * DAY_MS);
        const retain = (now: Date) =>
          drainDueJob(db, "task-data-retention", now, { maxBatches: 1 });
        await expect(retain(withinBudget)).resolves.toMatchObject({ claimed: 1, failed: 0 });
        expect(await readTask()).toMatchObject({ taskDataRetentionDueAt: expiresAt });

        // Drive the original retry episode and at most one closed-receipt revival.
        const firstDeadline = new Date(withinBudget.getTime() + RETRY_GIVE_UP_MS + 1);
        const secondDeadline = new Date(firstDeadline.getTime() + RETRY_GIVE_UP_MS + 1);
        expect(secondDeadline.getTime()).toBeLessThan(expiresAt.getTime());
        const repairJob = createProviderMergeBindingRepairJob(db);
        const repair = async (now: Date) => {
          const [claimed] = await repairJob.claim(db, { limit: 1, now });
          if (claimed) await repairJob.complete(claimed, await repairJob.run(claimed));
        };
        await sweep(firstDeadline);
        await repair(firstDeadline);
        await sweep(firstDeadline);
        await sweep(secondDeadline);
        await repair(secondDeadline);
        expect(await readReceipt()).toMatchObject({ resultPublicationId: null });
        expect(await acceptance()).toBe("submitted");
        expect(
          await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.effectKind, "repository_lineage_probe"),
              ),
            ),
        ).toEqual([]);
        assertRead();

        await retain(expiresAt);
        // Retention can first settle an exhausted receipt, then delete at its persisted retry gate.
        const remaining = await readTask();
        if (remaining?.taskDataRetentionDueAt) await retain(remaining.taskDataRetentionDueAt);
        expect(await readTask()).toBeUndefined();
        expect(await readReceipt()).toBeUndefined();
        expect(await mergeEffects()).toEqual([]);
      }
    } finally {
      getStatus.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("updateStatus on a merged pull request", () => {
  async function retainOnlyPublication(
    db: TestDb,
    s: Awaited<ReturnType<typeof scaffoldTask>>,
    status: PullRequestStatus,
  ) {
    await db.insert(forgeSelfOperations).values({
      accountId: s.accountId,
      provider: "github",
      host: "github.com",
      repoId: "123",
      taskId: s.taskId,
      kind: "pr_open",
      ownerKey: "archive-published-request",
      target: status.headBranch,
      sha: status.headSha,
      prEvidence: {
        projectId: s.projectId,
        cycle: 1,
        repoUrl: "https://github.com/o/r",
        headBranch: status.headBranch,
        baseBranch: status.targetBranch,
        deadlineAt: new Date().toISOString(),
        request: {
          id: status.id,
          number: status.number,
          url: status.webUrl,
          sourceRepositoryId: "123",
          targetRepositoryId: "123",
        },
      },
    });
    await db.delete(artifacts).where(and(eq(artifacts.taskId, s.taskId), eq(artifacts.type, "pr")));
  }

  it.each(["artifact repoint", "publication repoint", "publication replacement"] as const)(
    "verifies only the PR's original repository: %s",
    async (scenario) => {
      const { db, pglite } = await createTestDatabase();
      const liveStatus = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus");
      onTestFinished(() => {
        liveStatus.mockRestore();
      });
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const { status } = await seedPublishedReview(db, s);
        if (scenario !== "artifact repoint") await retainOnlyPublication(db, s, status);
        const otherUrl =
          scenario === "publication replacement"
            ? "https://github.com/o/replacement"
            : "https://github.com/o/b";
        const originalStatus = vi
          .fn<RuntimeGitProvider["getPullRequestStatus"]>()
          .mockResolvedValue({
            ...status,
            state: "merged",
            mergeCommitSha: "d".repeat(40),
            mergedAt: new Date(Date.now() + 60_000).toISOString(),
          });
        const replacementStatus = vi.fn().mockResolvedValue({
          ...status,
          id: "191",
          webUrl: `${otherUrl}/pull/${String(status.number)}`,
          sourceRepositoryId: "8",
          targetRepositoryId: "8",
        });
        const original = await defaultProjectRemote(db, s);
        if (!original) throw new Error("Missing original fixture remote");
        const sibling = await attachFixtureRepository(db, s, {
          repoUrl: otherUrl,
          forgeRepoId: "8",
          name: "replacement",
        });
        await db.update(tasks).set({ remoteId: sibling.id }).where(eq(tasks.id, s.taskId));
        liveStatus.mockImplementation(replacementStatus);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const input = {
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "verify-archive-repository")),
        };
        await expect(caller.updateStatus(input)).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
        });
        expect(liveStatus).not.toHaveBeenCalled();
        expect(replacementStatus).not.toHaveBeenCalled();
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "assess" });
        expect(await projectReceipts(db, s.projectId)).toEqual([]);

        await db.update(tasks).set({ remoteId: original.id }).where(eq(tasks.id, s.taskId));
        liveStatus.mockImplementation(function (this: RuntimeGitProvider, ...args) {
          expect(this.repository).toMatchObject({
            provider: "github",
            forgeRepoId: "123",
            repoUrl: "https://github.com/o/r",
          });
          return originalStatus(...args);
        });
        await expect(caller.updateStatus(input)).resolves.toMatchObject({ outcome: "success" });
        expect(originalStatus).toHaveBeenCalledExactlyOnceWith({ number: status.number });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["open", "merged"] as const)(
    "does not archive using %s status after its PR evidence changes",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const { status } = await seedPublishedReview(db, s);
        const getPullRequestStatus = vi.fn(async () => {
          await db
            .update(artifacts)
            .set({ prNumber: 92, prUrl: "https://github.com/o/r/pull/92" })
            .where(and(eq(artifacts.taskId, s.taskId), eq(artifacts.type, "pr")));
          return {
            ...status,
            state,
            mergeCommitSha: "d".repeat(40),
            mergedAt: new Date(Date.now() + 60_000).toISOString(),
          };
        });
        mockForgeCalls({ getPullRequestStatus });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await expect(
          caller.updateStatus({
            projectId: s.projectId,
            id: s.taskId,
            ...(await abandonActionCredentials(db, s.taskId, "archive-changing-pr")),
          }),
        ).rejects.toMatchObject({ code: state === "merged" ? "PRECONDITION_FAILED" : "CONFLICT" });
        expect(getPullRequestStatus).toHaveBeenCalledExactlyOnceWith({ number: status.number });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "assess" });
        expect(await projectReceipts(db, s.projectId)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["no reference", "PR artifact", "publication only"] as const)(
    "archives a held checkout only without PR evidence: %s",
    async (evidence) => {
      const { db, pglite } = await createTestDatabase();
      const readStatus = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus");
      try {
        const setup = evidence === "no reference";
        const s = await scaffoldTask(
          db,
          setup
            ? { withWorker: false, taskStatus: "created" }
            : { withWorker: false, coordinatorState: "working" },
        );
        if (!setup) {
          await seedPublishedReview(db, s);
          if (evidence === "PR artifact")
            await db
              .delete(resultAttemptPublications)
              .where(eq(resultAttemptPublications.taskId, s.taskId));
          else
            await db
              .delete(artifacts)
              .where(and(eq(artifacts.taskId, s.taskId), eq(artifacts.type, "pr")));
        }
        const remote = await defaultProjectRemote(db, s);
        if (!remote) throw new Error("Missing fixture attachment");
        await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        const request = {
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "held-checkout-archive")),
        };
        const cancellations = () =>
          db
            .select({ id: events.id })
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskCancelled")));
        if (setup) {
          expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "setup" });
          const archived = await caller.updateStatus(request);
          expect(archived).toMatchObject({ outcome: "abandoned" });
          expect(await caller.updateStatus(request)).toEqual(archived);
          expect(await cancellations()).toHaveLength(1);
        } else {
          await expect(caller.updateStatus(request)).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "Task repository or base branch is unavailable",
          });
          expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "assess" });
          expect(await cancellations()).toHaveLength(0);
        }
        expect(readStatus).not.toHaveBeenCalled();
      } finally {
        readStatus.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("completes the task through the provider merge and replays the exact command", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { attempt, status } = await seedPublishedReview(db, s);
      const mergedAt = new Date(Date.now() + 60_000).toISOString();
      const getPullRequestStatus = vi.fn().mockResolvedValue({
        ...status,
        state: "merged",
        mergeCommitSha: "d".repeat(40),
        mergedAt,
      });
      mockForgeCalls({ getPullRequestStatus });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const credentials = await abandonActionCredentials(db, s.taskId, "archive-merged-once");

      const fresh = await caller.updateStatus({
        projectId: s.projectId,
        id: s.taskId,
        ...credentials,
      });
      expect(fresh).toMatchObject({ id: s.taskId, outcome: "success" });
      expect(fresh).not.toHaveProperty("remoteId");
      expect(getPullRequestStatus).toHaveBeenCalledWith({ number: 91 });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        closure: { cause: "pr_merged" },
      });
      const [accepted] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attempt.attemptId));
      expect(accepted?.state).toBe("accepted");
      const receipts = await db
        .select({
          deliveryId: providerEventReceipts.deliveryId,
          resolution: providerEventReceipts.resolution,
          taskId: providerEventReceipts.taskId,
        })
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.projectId, s.projectId));
      expect(receipts).toEqual([
        {
          deliveryId: `provider-status:archive:${s.taskId}:archive-merged-once`,
          resolution: "matched",
          taskId: s.taskId,
        },
      ]);

      const replayed = await caller.updateStatus({
        projectId: s.projectId,
        id: s.taskId,
        ...credentials,
      });
      expect(replayed).toMatchObject({ id: s.taskId, outcome: "success" });
      expect(replayed).not.toHaveProperty("remoteId");
      expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.projectId, s.projectId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not replay an archive receipt that never closed the task as a completion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { status } = await seedPublishedReview(db, s);
      const credentials = await abandonActionCredentials(db, s.taskId, "archive-ignored-receipt");
      await db.insert(providerEventReceipts).values({
        id: ulid(),
        projectId: s.projectId,
        provider: "github",
        deliveryId: `provider-status:archive:${s.taskId}:archive-ignored-receipt`,
        payloadHash: "0".repeat(64),
        eventKind: "pull_request_merged",
        subjectKind: "pull_request",
        providerSubjectId: "91",
        providerSubjectNumber: 91,
        taskId: s.taskId,
        eventPayload: {
          providerPullRequestId: "91",
          number: 91,
          headBranch: status.headBranch,
          terminalHeadSha: status.headSha,
          mergeCommitSha: "d".repeat(40),
          occurredAt: "2026-09-01T00:00:00.000Z",
        },
        resolution: "unmatched",
        resolvedAt: new Date("2026-09-01T00:00:01.000Z"),
      });
      mockForgeCalls({
        getPullRequestStatus: vi.fn().mockResolvedValue(status),
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

      await expect(
        caller.updateStatus({ projectId: s.projectId, id: s.taskId, ...credentials }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the archive when the provider status cannot be read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { attempt } = await seedPublishedReview(db, s);
      mockForgeCalls({
        getPullRequestStatus: vi.fn().mockRejectedValue(
          new GitProviderError("unselected body", 405, "invalid", {
            wireProvider: "github",
            wireDetail: {
              providerClass: "invalid",
              httpStatus: 405,
              message: "Status unavailable https://user:secret@example.test",
            },
          }),
        ),
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const credentials = await abandonActionCredentials(db, s.taskId, "archive-provider-down");

      await expect(
        caller.updateStatus({ projectId: s.projectId, id: s.taskId, ...credentials }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "GitHub returned HTTP 405: Status unavailable",
      });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
      const [untouched] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attempt.attemptId));
      expect(untouched?.state).toBe("submitted");
      expect(vi.mocked(cleanupTaskWorktrees)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  async function seedKnownCleanupOperation(
    db: TestDb,
    s: Awaited<ReturnType<typeof scaffoldTask>>,
    status: PullRequestStatus,
  ) {
    const id = crypto.randomUUID();
    const recordedAt = new Date().toISOString();
    await db.insert(forgeSelfOperations).values({
      id,
      accountId: s.accountId,
      taskId: s.taskId,
      ownerKey: pinnedKey("possible", id),
      provider: "github",
      host: "github.com",
      repoId: "123",
      kind: "pr_open",
      target: status.headBranch,
      sha: status.headSha,
      prEvidence: {
        projectId: s.projectId,
        cycle: 1,
        repoUrl: "https://github.com/o/r",
        headBranch: status.headBranch,
        baseBranch: status.targetBranch,
        deadlineAt: recordedAt,
        completedAt: recordedAt,
        request: {
          id: status.id,
          number: status.number,
          url: status.webUrl,
          sourceRepositoryId: "123",
          targetRepositoryId: "123",
        },
      },
    });
  }

  async function archiveWrites(db: TestDb, taskId: string, projectId: string) {
    return {
      events: await db.select().from(events).where(eq(events.taskId, taskId)).orderBy(events.id),
      receipts: await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.projectId, projectId))
        .orderBy(providerEventReceipts.id),
      effects: await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, taskId))
        .orderBy(taskEffects.id),
      reviews: await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.taskId, taskId))
        .orderBy(resultReviews.id),
    };
  }

  async function seedArchiveRace(db: TestDb, taskOwned: boolean) {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
    const { status, attempt } = await seedPublishedReview(db, s);
    if (taskOwned) await seedKnownCleanupOperation(db, s, status);
    const [publication] = await db
      .select({ id: resultAttemptPublications.id })
      .from(resultAttemptPublications)
      .where(eq(resultAttemptPublications.attemptId, attempt.attemptId));
    if (!publication) throw new Error("Missing poll publication");
    const pr = {
      providerPullRequestId: status.id,
      number: status.number,
      headBranch: status.headBranch,
      terminalHeadSha: status.headSha,
    };
    const poll = await seedTerminalPollEvidence(db, s, pr, publication.id);
    const occurredAt = new Date();
    const request = {
      projectId: s.projectId,
      id: s.taskId,
      ...(await abandonActionCredentials(db, s.taskId, "archive-racing-poll")),
    };
    const pollInput = providerTerminal.providerStatusTerminalInput({
      ...pr,
      commandRowId: "archive-racing-poll",
      projectId: s.projectId,
      taskId: s.taskId,
      provider: "github",
      mergeCommitSha: "d".repeat(40),
      occurredAt,
      deliveryId: "provider-status:poll:archive-racing-poll",
    });
    const merged = {
      ...status,
      state: "merged" as const,
      mergeCommitSha: pollInput.eventPayload.mergeCommitSha,
      mergedAt: occurredAt.toISOString(),
    };
    const readWrites = () => archiveWrites(db, s.taskId, s.projectId);
    const completeByPoll = async () => {
      const applied = await poll.ingest(db, pollInput);
      expect(applied.applied).toBe(true);
      expect(applied.ingressLifecycleEventId).not.toBeNull();
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
      const writes = await readWrites();
      expect(writes.reviews).toMatchObject([
        {
          decision: "provider_merge",
          state: "committed",
          providerEventReceiptId: applied.receiptId,
        },
      ]);
      return writes;
    };
    return { s, status, merged, request, completeByPoll, readWrites };
  }

  it.each([
    "before state read",
    "before fenced status send",
    "before merge ingestion",
    "before task-owned abandon",
    "before artifact-backed abandon",
  ] as const)("accepts a poll completion %s without writing anything", async (point) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const taskOwned =
        point === "before fenced status send" || point === "before task-owned abandon";
      const fixture = await seedArchiveRace(db, taskOwned);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, fixture.s));
      const afterPoll = vi.fn(fixture.completeByPoll);
      const realIngest = providerTerminal.ingestProviderTerminalEvent;
      const realClose = terminalWriters.runGuardedTerminalCommand;
      using ingest = vi.spyOn(providerTerminal, "ingestProviderTerminalEvent");
      using close = vi.spyOn(terminalWriters, "runGuardedTerminalCommand");
      if (point === "before merge ingestion") {
        mockForgeCalls({ getPullRequestStatus: vi.fn().mockResolvedValue(fixture.merged) });
        ingest.mockImplementation(async (...args) => {
          if (args[2]?.archiveTaskPin) await afterPoll();
          return realIngest(...args);
        });
      } else if (
        point === "before task-owned abandon" ||
        point === "before artifact-backed abandon"
      ) {
        mockForgeCalls({ getPullRequestStatus: vi.fn().mockResolvedValue(fixture.status) });
        close.mockImplementation(async (...args) => {
          if (args[1].commandId === fixture.request.commandId) await afterPoll();
          return realClose(...args);
        });
      } else if (point === "before state read") {
        await afterPoll();
      }

      if (point === "before fenced status send") {
        await pinConnectedRuntime(db, fixture.s, [PINNED_PUBLICATION_CAPABILITY]);
        const send = vi.mocked(sendRuntimeCommand);
        const previous = send.getMockImplementation();
        const onWire = vi.fn();
        const refused = vi.fn();
        send.mockImplementation(async (...args) => {
          const command = args[1];
          if (command.type !== "ProviderOp" || command.op.type !== "getPullRequest")
            return acceptRuntimeCommand(...args);
          expect(args[6]?.policy?.kind).toBe(PINNED_PR_POLICY);
          await afterPoll();
          try {
            await runSendBoundary(args, onWire);
          } catch (error) {
            refused(error);
            throw error;
          }
          throw new Error("The closed task's provider read reached the socket");
        });
        try {
          await expect(caller.updateStatus(fixture.request)).resolves.toMatchObject({
            id: fixture.s.taskId,
            outcome: "success",
          });
        } finally {
          if (previous) send.mockImplementation(previous);
          else send.mockImplementation(acceptRuntimeCommand);
          expect(onWire).not.toHaveBeenCalled();
          expect(refused).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "CoverageChangedError" }),
          );
        }
      } else {
        await expect(caller.updateStatus(fixture.request)).resolves.toMatchObject({
          id: fixture.s.taskId,
          outcome: "success",
        });
      }
      expect(afterPoll).toHaveBeenCalledTimes(1);
      expect(await fixture.readWrites()).toEqual(await afterPoll.mock.results[0]?.value);
      expect(await resolveTaskState(db, fixture.s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        closure: { cause: "pr_merged" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a setup cancel after a merge completed the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedArchiveRace(db, false);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, fixture.s));
      const before = await fixture.completeByPoll();
      await expect(
        caller.updateStatus({ ...fixture.request, expectedPhase: "setup" }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "abandon is no longer offered: task is already closed (success)",
      });
      expect(await fixture.readWrites()).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["merge ingestion", "abandon"] as const)(
    "refuses %s after the task is reopened during Archive",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedArchiveRace(db, false);
        await pinConnectedRuntime(db, fixture.s);
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, fixture.s));
        const reopen = vi.fn(async () => {
          await fixture.completeByPoll();
          await reopenClosedTask(db, fixture.s);
          return fixture.readWrites();
        });
        const realIngest = providerTerminal.ingestProviderTerminalEvent;
        const realClose = terminalWriters.runGuardedTerminalCommand;
        using ingest = vi.spyOn(providerTerminal, "ingestProviderTerminalEvent");
        using close = vi.spyOn(terminalWriters, "runGuardedTerminalCommand");
        if (path === "merge ingestion") {
          mockForgeCalls({ getPullRequestStatus: vi.fn().mockResolvedValue(fixture.merged) });
          ingest.mockImplementation(async (...args) => {
            if (args[2]?.archiveTaskPin) await reopen();
            return realIngest(...args);
          });
        } else {
          mockForgeCalls({ getPullRequestStatus: vi.fn().mockResolvedValue(fixture.status) });
          close.mockImplementation(async (...args) => {
            if (args[1].commandId === fixture.request.commandId) await reopen();
            return realClose(...args);
          });
        }
        await expect(caller.updateStatus(fixture.request)).rejects.toMatchObject({
          ...(path === "merge ingestion"
            ? {
                code: "PRECONDITION_FAILED",
                message: "Could not verify the pull request in its original repository; retry",
              }
            : { code: "CONFLICT" }),
        });
        expect(reopen).toHaveBeenCalledTimes(1);
        expect(await fixture.readWrites()).toEqual(await reopen.mock.results[0]?.value);
        expect(await resolveTaskState(db, fixture.s.taskId)).toMatchObject({
          phase: "execute",
          outcome: null,
          cycle: 2,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses no-write Archive success after the member loses access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedArchiveRace(db, false);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, fixture.s));
      mockForgeCalls({ getPullRequestStatus: vi.fn().mockResolvedValue(fixture.status) });
      const realClose = terminalWriters.runGuardedTerminalCommand;
      const revoke = vi.fn(async () => {
        await fixture.completeByPoll();
        await db.delete(members).where(eq(members.userId, fixture.s.userId));
        return fixture.readWrites();
      });
      const close = vi
        .spyOn(terminalWriters, "runGuardedTerminalCommand")
        .mockImplementation(async (...args) => {
          if (args[1].commandId === fixture.request.commandId) await revoke();
          return realClose(...args);
        });
      onTestFinished(() => {
        close.mockRestore();
      });
      await expect(caller.updateStatus(fixture.request)).rejects.toMatchObject({
        code: "CONFLICT",
        message: "abandon is no longer offered: task changed since it was read",
      });
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(await fixture.readWrites()).toEqual(await revoke.mock.results[0]?.value);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["cancel", "failed archive", "lost close response", "retargeted known request"] as const)(
    "closes the task-owned open request after %s and preserves its terminal owner",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const { status } = await seedPublishedReview(db, s);
        let live: PullRequestStatus = status;
        await seedKnownCleanupOperation(db, s, status);
        const getPullRequestStatus = vi.fn(() => Promise.resolve(live));
        const updatePullRequest = vi.fn(() => {
          live = {
            ...live,
            state: "closed",
            closedAt: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
          };
          return mode === "lost close response"
            ? Promise.reject(new Error("Close response lost"))
            : Promise.resolve();
        });
        mockForgeCalls({
          getPullRequestStatus,
          updatePullRequest,
        });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        if (mode === "failed archive") {
          await claimTaskCloseTransition(db, s.taskId, {
            status: "failed",
            cause: "runtime",
            ingress: "scheduler",
            commandId: "failure-before-pr-archive",
          });
          expect(
            await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "pr_close")),
          ).toEqual([]);
          await caller.archiveFailure({
            projectId: s.projectId,
            id: s.taskId,
            ...(await actionCredentials(db, s.taskId, "archive_failure")),
          });
        } else {
          await caller.updateStatus({
            projectId: s.projectId,
            id: s.taskId,
            ...(await abandonActionCredentials(db, s.taskId)),
          });
        }
        if (mode === "retargeted known request") live = { ...status, targetBranch: "release" };
        const [priorState] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        const [priorTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const [cleanup] = await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "pr_close")));
        expect(cleanup?.state).toBe("pending");
        if (!cleanup) throw new Error("Missing PR cleanup");
        await runEffectSweep(db, { kinds: ["pr_close"], effectIds: [cleanup.id], limit: 1 });
        if (mode === "lost close response") {
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0]?.state,
          ).toBe("pending");
          await runEffectSweep(db, {
            kinds: ["pr_close"],
            effectIds: [cleanup.id],
            limit: 1,
            now: await effectRetryClock(db, { effectIds: [cleanup.id] }),
          });
        }
        expect(updatePullRequest).toHaveBeenCalledOnce();
        expect(updatePullRequest).toHaveBeenCalledWith(expect.objectContaining({ number: 91 }), {
          state: "closed",
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0]?.state,
        ).toBe("succeeded");
        const [witness] = await db
          .select()
          .from(forgeSelfOperations)
          .where(eq(forgeSelfOperations.kind, "pr_close"));
        if (!witness?.prEvidence || !live.closedAt) throw new Error("Missing close witness");
        expect(
          closeOccurrenceMatches(
            {
              ...witness,
              dispatchedAt: new Date("2026-01-01T05:00:00.350Z"),
              prEvidence: {
                ...witness.prEvidence,
                closeOccurredAt: undefined,
                completedAt: "2026-01-01T05:00:00.900Z",
                deadlineAt: "2026-01-01T05:00:20.350Z",
              },
            },
            new Date("2026-01-01T05:00:00Z"),
          ),
        ).toBe(true);
        const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
        const admitted = await ingestAndDrainForgeFacts(db, {
          route: "project",
          event: "pull_request",
          deliveryId: "cleanup-closed",
          payloadHash: "a".repeat(64),
          project: {
            id: s.projectId,
            accountId: s.accountId,
            gitProvider: "github",
            repoUrl: "https://github.com/o/r",
            forgeRepoId: "123",
          },
          payload: {
            repository: { id: 123, full_name: "o/r", html_url: "https://github.com/o/r" },
            action: "closed",
            number: live.number,
            pull_request: {
              id: Number(live.id),
              number: live.number,
              state: "closed",
              merged: false,
              merged_at: null,
              closed_at: live.closedAt,
              updated_at: live.closedAt,
              merge_commit_sha: null,
              head: { ref: live.headBranch, sha: live.headSha, repo: { id: 123 } },
              base: { ref: live.targetBranch, repo: { id: 123 } },
            },
          },
        });
        expect(admitted).toMatchObject({ outcome: "done" });
        // A terminal task is not a live request-poll owner. The signed
        // close cannot rearm it, even though cleanup recorded the exact PR.
        expect(
          await db
            .select({ id: integrationInbox.id })
            .from(integrationInbox)
            .where(
              and(
                eq(integrationInbox.connectionKey, REQUEST_KEY),
                eq(integrationInbox.taskId, s.taskId),
              ),
            ),
        ).toEqual([]);
        const receipt = {
          repository: { host: "github.com", forgeRepoId: "123" },
          projectId: s.projectId,
          provider: "github" as const,
          id: live.id,
          number: live.number,
          headBranch: live.headBranch,
          occurredAt: new Date(live.closedAt),
        };
        expect(witness.prEvidence.closeOccurredAt).toBe(live.closedAt);
        const confirm = (input: typeof receipt) =>
          db.transaction((tx) => bindCleanupCloseReceipt(tx, s.taskId, input));
        expect(await confirm(receipt)).toBe(true);
        expect(await confirm(receipt)).toBe(true);
        expect(
          await confirm({ ...receipt, repository: { ...receipt.repository, forgeRepoId: "8" } }),
        ).toBe(false);
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
        ).toMatchObject({
          outcome: priorState?.outcome,
          closureCause: priorState?.closureCause,
          phaseChangedAt: priorState?.phaseChangedAt,
          lastLifecycleEventId: priorState?.lastLifecycleEventId,
        });
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.errorArchivedAt,
        ).toEqual(priorTask?.errorArchivedAt);
        const later = new Date(Date.parse(live.closedAt) + 86_400_000);
        expect(closeOccurrenceMatches(witness, later)).toBe(false);
        expect(await confirm({ ...receipt, occurredAt: later })).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["merged", "closed", "mismatched", "repository changed"] as const)(
    "does not mutate a PR after cancellation when live evidence is %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const { status } = await seedPublishedReview(db, s);
        await seedKnownCleanupOperation(db, s, status);
        let live: PullRequestStatus = status;
        const getPullRequestStatus = vi.fn(() => Promise.resolve(live));
        const updatePullRequest = vi.fn(() => Promise.resolve());
        mockForgeCalls({
          getPullRequestStatus,
          updatePullRequest,
        });
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        await caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId)),
        });
        if (mode === "repository changed") {
          const remote = await defaultProjectRemote(db, s);
          if (!remote) throw new Error("Missing fixture attachment");
          await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
        } else if (mode === "mismatched") live = { ...status, sourceRepositoryId: "8" };
        else live = { ...status, state: mode };
        getPullRequestStatus.mockClear();
        await runEffectSweep(db, { kinds: ["pr_close"], limit: 1 });
        expect(updatePullRequest).not.toHaveBeenCalled();
        expect(getPullRequestStatus).toHaveBeenCalledTimes(mode === "repository changed" ? 0 : 1);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "pr_close"))),
        ).toMatchObject([
          mode === "mismatched"
            ? { state: "pending", lastError: "Request identity changed" }
            : mode === "repository changed"
              ? { state: "pending", lastError: "Repository connection changed during publication" }
              : { state: "succeeded", lastError: null },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    "same repository code target",
    "same repository adoption",
    "same repository unresolved create",
    "other repository code target",
  ] as const)("protects active shared PR owners: %s", async (mode) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { status } = await seedPublishedReview(db, s);
      await seedKnownCleanupOperation(db, s, status);
      const repoId = mode === "other repository code target" ? "8" : "123";
      const peer = await scaffoldTask(db, {
        withWorker: false,
        accountId: s.accountId,
        userId: s.userId,
        repository: {
          repoUrl: repoId === "8" ? "https://github.com/o/elsewhere" : "https://github.com/o/r",
          forgeRepoId: repoId,
        },
      });
      if (mode.includes("code target")) {
        const binding = await installTestCodeTarget(db, peer.taskId, { branch: status.headBranch });
        await db
          .update(tasks)
          .set({
            codeTarget: {
              ...binding.target,
              repository: { ...binding.target.repository, forgeRepoId: repoId },
            },
          })
          .where(eq(tasks.id, peer.taskId));
      } else {
        await db.insert(forgeSelfOperations).values({
          accountId: peer.accountId,
          taskId: peer.taskId,
          ownerKey: "peer-operation",
          provider: "github",
          host: "github.com",
          repoId,
          kind: mode === "same repository adoption" ? "pr_adopt" : "pr_open",
          target: status.headBranch,
          sha: status.headSha,
          prEvidence: {
            projectId: peer.projectId,
            cycle: 1,
            repoUrl: "https://github.com/o/r",
            headBranch: status.headBranch,
            baseBranch: status.targetBranch,
            deadlineAt: new Date().toISOString(),
            ...(mode === "same repository adoption"
              ? {
                  request: {
                    id: status.id,
                    number: status.number,
                    url: status.webUrl,
                    sourceRepositoryId: "123",
                    targetRepositoryId: "123",
                  },
                }
              : {}),
          },
        });
      }
      let live: PullRequestStatus = status;
      const updatePullRequest = vi.fn(() => {
        live = { ...live, state: "closed" };
        return Promise.resolve();
      });
      mockForgeCalls({
        getPullRequestStatus: vi.fn(() => Promise.resolve(live)),
        updatePullRequest,
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.updateStatus({
        projectId: s.projectId,
        id: s.taskId,
        ...(await abandonActionCredentials(db, s.taskId)),
      });
      await runEffectSweep(db, { kinds: ["pr_close"], limit: 1 });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "pr_close"))),
      ).toMatchObject([{ state: "succeeded" }]);
      expect(updatePullRequest).toHaveBeenCalledTimes(
        mode === "other repository code target" ? 1 : 0,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("abandons the task when the pull request is still open", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { status } = await seedPublishedReview(db, s);
      mockForgeCalls({
        getPullRequestStatus: vi.fn().mockResolvedValue(status),
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const credentials = await abandonActionCredentials(db, s.taskId, "archive-open-pr");

      await expect(
        caller.updateStatus({ projectId: s.projectId, id: s.taskId, ...credentials }),
      ).resolves.toMatchObject({ id: s.taskId, outcome: "abandoned" });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "abandoned",
      });
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.projectId, s.projectId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/** Pin a connected runtime so a closed-success follow-up reopen can admit. */
async function pinConnectedRuntime(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  capabilities: string[] = [],
) {
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  const authority = registerStubRuntimeSocket(runtimeId, capabilities);
  markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
      connectionLeaseAt: new Date(),
      capabilities,
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    })
    .where(eq(runtimes.id, runtimeId));
  await db
    .update(agents)
    .set({ runtimeId, agentConfig: { type: "claude", model: "sonnet" } })
    .where(eq(agents.id, s.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  return runtimeId;
}

/** Complete the open cycle by user acceptance, with no provider receipt. Returns the close event id. */
async function completeByUser(db: TestDb, taskId: string): Promise<string> {
  const state = await resolveTaskState(db, taskId);
  if (!state) throw new Error("task state missing");
  await claimTaskCloseTransition(db, taskId, {
    status: "completed",
    cause: "user",
    commandId: `test:archive-user-close:${taskId}:${ulid()}`,
    ingress: "browser",
    expectedRevision: state.revision,
    eagerDevNotification: false,
  });
  const [closed] = await db
    .select({ eventId: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  if (!closed?.eventId) throw new Error("close event missing");
  return closed.eventId;
}

/**
 * Settle the closed cycle's stop and cleanup, then reopen it as a follow-up
 * cycle through the real reopen writer. Returns the reopen time.
 */
async function reopenClosedTask(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
  const closed = await resolveTaskState(db, s.taskId);
  if (closed?.phase !== "closed") throw new Error("task is not closed");
  const owners = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
  for (const owner of owners) {
    if (owner.runtimeId === null || owner.turnIncarnationId === null) continue;
    const { runtimeId, turnIncarnationId } = owner;
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: owner.id,
        dedupeKey: `test:archive-close-exit:${closed.transitionId}:${String(owner.id)}`,
        previousLifecycleEventId: owner.lastLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: owner.id,
          runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
  }
  await db
    .update(taskEffects)
    .set({ state: "succeeded" })
    .where(
      and(
        eq(taskEffects.taskId, s.taskId),
        inArray(taskEffects.effectKind, ["runtime_stop", "worktree_cleanup"]),
      ),
    );
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!coordinator) throw new Error("coordinator missing");
  const reopened = await reopenCompletedTaskForAgent(db, s.taskId, coordinator, {
    userId: s.userId,
    source: "user",
  });
  expect(reopened).toMatchObject({ reopened: true });
  const state = await resolveTaskState(db, s.taskId);
  expect(state).toMatchObject({ phase: "execute", cycle: 2 });
  if (!state) throw new Error("reopened state missing");
  return state.phaseChangedAt;
}

async function projectReceipts(db: TestDb, projectId: string) {
  return db
    .select({
      deliveryId: providerEventReceipts.deliveryId,
      resolution: providerEventReceipts.resolution,
    })
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.projectId, projectId));
}

describe("updateStatus on a reopened task", () => {
  async function seedReopenArchive(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
    await pinConnectedRuntime(db, s);
    await seedVerifiedGitCoordinator(db, s, {
      ...FIXTURE_GIT_ROUTE,
      verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "123" },
    });
    return seedPublishedReview(db, s);
  }

  it("abandons when the merge that closed cycle 1 is still the newest pull request", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { status } = await seedReopenArchive(db, s);
      const merged = {
        ...status,
        state: "merged" as const,
        mergeCommitSha: "d".repeat(40),
        targetBranch: "main",
        mergedAt: new Date(Date.now() - 60_000).toISOString(),
      };
      const getPullRequestStatus = vi.fn().mockResolvedValue(merged);
      mockForgeCalls({ getPullRequestStatus });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "archive-cycle-1")),
        }),
      ).resolves.toMatchObject({ outcome: "success" });
      await reopenClosedTask(db, s);
      const before = await projectReceipts(db, s.projectId);
      expect(before).toHaveLength(1);

      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "archive-cycle-2")),
        }),
      ).resolves.toMatchObject({ id: s.taskId, outcome: "abandoned" });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "abandoned",
        cycle: 2,
      });
      expect(await projectReceipts(db, s.projectId)).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("abandons when a merge receipt closed cycle 1, even if the provider dates the merge after the reopen", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { status } = await seedReopenArchive(db, s);
      const closeEventId = await completeByUser(db, s.taskId);
      await db.insert(providerEventReceipts).values({
        id: ulid(),
        projectId: s.projectId,
        provider: "github",
        deliveryId: "webhook-merge-91",
        payloadHash: "1".repeat(64),
        eventKind: "pull_request_merged",
        subjectKind: "pull_request",
        providerSubjectId: "91",
        providerSubjectNumber: 91,
        taskId: s.taskId,
        ingressLifecycleSubjectKind: "task",
        ingressLifecycleEventId: closeEventId,
        eventPayload: {
          providerPullRequestId: "91",
          number: 91,
          headBranch: status.headBranch,
          terminalHeadSha: status.headSha,
          mergeCommitSha: "d".repeat(40),
          occurredAt: new Date().toISOString(),
        },
        // Reconciliation found no publication for it, but it closed cycle 1.
        resolution: "unmatched",
        resolvedAt: new Date(),
      });
      const reopenedAt = await reopenClosedTask(db, s);
      mockForgeCalls({
        getPullRequestStatus: vi.fn().mockResolvedValue({
          ...status,
          state: "merged",
          mergeCommitSha: "d".repeat(40),
          targetBranch: "main",
          mergedAt: new Date(reopenedAt.getTime() + 60_000).toISOString(),
        }),
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "archive-receipt-consumed")),
        }),
      ).resolves.toMatchObject({ id: s.taskId, outcome: "abandoned" });
      expect(await projectReceipts(db, s.projectId)).toEqual([
        { deliveryId: "webhook-merge-91", resolution: "unmatched" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("abandons when the provider merged the pull request before the reopen and no receipt recorded it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const { status } = await seedReopenArchive(db, s);
      await completeByUser(db, s.taskId);
      const reopenedAt = await reopenClosedTask(db, s);
      mockForgeCalls({
        getPullRequestStatus: vi.fn().mockResolvedValue({
          ...status,
          state: "merged",
          mergeCommitSha: "d".repeat(40),
          targetBranch: "main",
          mergedAt: new Date(reopenedAt.getTime() - 60_000).toISOString(),
        }),
      });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "archive-merged-before-reopen")),
        }),
      ).resolves.toMatchObject({ id: s.taskId, outcome: "abandoned" });
      expect(await projectReceipts(db, s.projectId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("completes cycle 2 on a new pull request merged after the reopen", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      await seedReopenArchive(db, s);
      await completeByUser(db, s.taskId);
      const reopenedAt = await reopenClosedTask(db, s);
      const branch = "archive-merged-92";
      const headSha = "e".repeat(40);
      await db.insert(artifacts).values({
        seq: 1002,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR 92",
        refData: {
          providerId: "92",
          headBranch: branch,
          headSha,
          repository: { provider: "github", host: "github.com", forgeRepoId: "123" },
        },
        prNumber: 92,
        prUrl: "https://github.com/o/r/pull/92",
      });
      const getPullRequestStatus = vi.fn().mockResolvedValue({
        id: "92",
        number: 92,
        state: "merged",
        webUrl: "https://github.com/o/r/pull/92",
        mergeable: true,
        headBranch: branch,
        headSha,
        mergeCommitSha: "f".repeat(40),
        targetBranch: "main",
        mergedAt: new Date(reopenedAt.getTime() + 60_000).toISOString(),
      });
      mockForgeCalls({ getPullRequestStatus });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));

      await expect(
        caller.updateStatus({
          projectId: s.projectId,
          id: s.taskId,
          ...(await abandonActionCredentials(db, s.taskId, "archive-cycle-2-merge")),
        }),
      ).resolves.toMatchObject({ id: s.taskId, outcome: "success" });
      expect(getPullRequestStatus).toHaveBeenCalledWith({ number: 92 });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        cycle: 2,
        closure: { cause: "pr_merged" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function offersClose(db: TestDb, taskId: string) {
  return (
    (await resolveTaskState(db, taskId))?.availableActions.some(
      (action) => action.kind === "close_conversation",
    ) ?? false
  );
}

async function seedUnsettledMemoryStage(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  cycle: number,
) {
  const kindId = ulid();
  await db
    .insert(memoryKinds)
    .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
  await db.insert(memoryStages).values({
    id: ulid(),
    projectId: s.projectId,
    ownerTaskId: s.taskId,
    cycle,
    seq: 1,
    op: "create",
    baseKind: "none",
    description: "Knowledge",
    content: "Proposed knowledge",
    kindId,
  });
}

describe("member Close conversation", () => {
  it("closes a follow-up-reopened task on its previous-cycle accepted Result, publishing staged memories directly", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "working",
        repository: false,
      });
      await pinConnectedRuntime(db, s);
      await bindTaskToSlackConversation(db, s, (await seedSlackIntegration(db, s)).binding);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Task missing");
      await updateTaskPolicy(db, s.taskId, {
        executionPolicy: {
          ...task.executionPolicy,
          retention: "standard",
          resultRequirement: "required",
          deliveryCode: "not_required",
        },
      });
      const accepted = await acceptConversationResult(db, s, "cycle-one");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        cycle: 1,
      });
      await reopenClosedTask(db, s);
      expect(await offersClose(db, s.taskId)).toBe(true);
      await seedUnsettledMemoryStage(db, s, 2);
      await expect(
        claimTaskCloseTransition(db, s.taskId, {
          status: "completed",
          cause: "user",
          commandId: "close-without-closing-result",
          ingress: "browser",
          eagerDevNotification: false,
        }),
      ).rejects.toThrow(/settled staged memories/);
      const effectsBefore = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(eq(taskEffects.taskId, s.taskId));
      const closeNotice = vi.spyOn(channelLifecycle, "armChannelTerminalResult");
      try {
        await taskOrchestrationRouter.createCaller(buildCtx(db, s)).closeConversation({
          projectId: s.projectId,
          taskId: s.taskId,
          ...(await actionCredentials(db, s.taskId, "close_conversation", "close-cycle-two")),
        });
        expect(closeNotice).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ id: s.taskId }),
          expect.any(String),
          expect.objectContaining({
            status: "completed",
            summary: "Conversation Result cycle-one",
          }),
          { hasResult: true, attemptId: accepted.attemptId },
        );
      } finally {
        closeNotice.mockRestore();
      }
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        cycle: 2,
        closure: { cause: "user" },
      });
      const completions = (
        await db.select().from(events).where(eq(events.taskId, s.taskId)).orderBy(events.id)
      )
        .filter((event) => event.eventType === "TaskCompleted")
        .map((event) => event.payload);
      expect(completions).toHaveLength(2);
      expect(completions[1]).toMatchObject({
        cycle: 2,
        cause: "user",
        closingResult: { cycle: 1, resultId: accepted.resultId, attemptId: accepted.attemptId },
      });
      expect((await loadTaskResultViews(db, s.taskId)).winningAcceptedResult?.attempts[0]?.id).toBe(
        accepted.attemptId,
      );
      const before = new Set(effectsBefore.map((effect) => effect.id));
      const armed = (
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId))
          .orderBy(taskEffects.id)
      ).filter((effect) => !before.has(effect.id));
      const armedKinds = armed.map((effect) => effect.effectKind);
      expect(armedKinds).toContain("memory_stage_publish_direct");
      expect(armedKinds).toContain("worktree_cleanup");
      expect(
        armedKinds.filter((kind) => kind.startsWith("provider_") || kind.includes("document")),
      ).toEqual([]);
      const external = (await loadAcceptedExternalResults(db, [s.taskId])).get(s.taskId);
      expect(external?.attemptId).toMatch(/\/result\/1-1$/);
      expect(external?.summary).toBe("Conversation Result cycle-one");
      // The closing pointer is checked against the exact accepted review, not trusted.
      const closeEvent = (
        await db.select().from(events).where(eq(events.taskId, s.taskId)).orderBy(events.id)
      ).findLast((event) => event.eventType === "TaskCompleted");
      if (!closeEvent) throw new Error("close event missing");
      const payload = closeEvent.payload;
      if (payload.type !== "TaskCompleted" || !payload.closingResult)
        throw new Error("closing Result pointer missing");
      const pointer = payload.closingResult;
      for (const tampered of [
        { reviewId: ulid() },
        { resultId: ulid() },
        { attemptId: ulid() },
        { cycle: 2 },
      ]) {
        await db
          .update(events)
          .set({ payload: { ...payload, closingResult: { ...pointer, ...tampered } } })
          .where(eq(events.id, closeEvent.id));
        await expect(loadTaskResultViews(db, s.taskId)).rejects.toThrow();
        await expect(loadAcceptedExternalResults(db, [s.taskId])).rejects.toThrow();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a Manager conversation without a Result, publishing staged memories and posting no Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      await pinConnectedRuntime(db, s);
      await bindTaskToSlackConversation(db, s, (await seedSlackIntegration(db, s)).binding);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Task missing");
      const workflowId = await db.transaction(async (tx) => {
        await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
        return seedManagerWorkflow(tx, s.projectId);
      });
      await updateTaskPolicy(db, s.taskId, {
        kind: "manager",
        workflowId,
        executionPolicy: {
          ...task.executionPolicy,
          retention: "conversation",
          resultRequirement: "optional",
          deliveryCode: "not_required",
        },
      });
      expect(await offersClose(db, s.taskId)).toBe(true);
      await seedUnsettledMemoryStage(db, s, (await resolveTaskState(db, s.taskId))?.cycle ?? 1);
      const effectsBefore = new Set(
        (
          await db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(eq(taskEffects.taskId, s.taskId))
        ).map((effect) => effect.id),
      );
      const closeNotice = vi.spyOn(channelLifecycle, "armChannelTerminalResult");
      try {
        await taskOrchestrationRouter.createCaller(buildCtx(db, s)).closeConversation({
          projectId: s.projectId,
          taskId: s.taskId,
          ...(await actionCredentials(db, s.taskId, "close_conversation", "close-no-result")),
        });
        expect(closeNotice).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ id: s.taskId }),
          expect.any(String),
          expect.objectContaining({ status: "completed", summary: task.title }),
          { hasResult: false, attemptId: undefined },
        );
      } finally {
        closeNotice.mockRestore();
      }
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        closure: { cause: "user" },
      });
      const completed = (await db.select().from(events).where(eq(events.taskId, s.taskId))).find(
        (event) => event.eventType === "TaskCompleted",
      )?.payload;
      expect(completed).toMatchObject({ cause: "user" });
      expect(completed).not.toHaveProperty("closingResult");
      expect((await loadTaskResultViews(db, s.taskId)).winningAcceptedResult).toBeNull();
      const armedKinds = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
      )
        .filter((effect) => !effectsBefore.has(effect.id))
        .map((effect) => effect.effectKind);
      expect(armedKinds).toContain("memory_stage_publish_direct");
      expect(armedKinds).not.toContain("memory_stage_discard");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a cycle closed without a closing Result never resolves an earlier cycle's accepted Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "working",
        repository: false,
      });
      await pinConnectedRuntime(db, s);
      await updateTaskPolicy(db, s.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      const accepted = await acceptConversationResult(db, s, "no-pointer-cycle-one");
      expect((await loadTaskResultViews(db, s.taskId)).winningAcceptedResult?.attempts[0]?.id).toBe(
        accepted.attemptId,
      );
      await reopenClosedTask(db, s);
      await completeByUser(db, s.taskId);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
        cycle: 2,
      });
      expect((await loadTaskResultViews(db, s.taskId)).winningAcceptedResult).toBeNull();
      expect((await loadAcceptedExternalResults(db, [s.taskId])).has(s.taskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a dormant conversation on its accepted checkpoint and arms teardown", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Task missing");
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        executionPolicy: {
          ...task.executionPolicy,
          retention: "conversation",
          resultRequirement: "optional",
          deliveryCode: "not_required",
        },
      });
      const accepted = await acceptConversationResult(db, s, "dormant-checkpoint");
      const anchor = new Date();
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
      expect(
        await applyDormancyPark(db, {
          taskId: s.taskId,
          anchor,
          now: anchor,
          agents: await db.select().from(agents).where(eq(agents.taskId, s.taskId)),
        }),
      ).toMatchObject({ parked: true });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      expect(await offersClose(db, s.taskId)).toBe(true);
      await taskOrchestrationRouter.createCaller(buildCtx(db, s)).closeConversation({
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "close_conversation", "close-dormant")),
      });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        assessMode: "none",
        outcome: "success",
        closure: { cause: "user" },
      });
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).find(
          (event) => event.eventType === "TaskCompleted",
        )?.payload,
      ).toMatchObject({ closingResult: { attemptId: accepted.attemptId } });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).map(
          (effect) => effect.effectKind,
        ),
      ).toContain("worktree_cleanup");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses Close behind a newer open or changes-requested Result and closes on the latest accepted one once it is cancelled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Task missing");
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        executionPolicy: {
          ...task.executionPolicy,
          retention: "conversation",
          resultRequirement: "optional",
          deliveryCode: "not_required",
        },
      });
      expect(await offersClose(db, s.taskId)).toBe(true);
      const first = await acceptConversationResult(db, s, "first");
      const latest = await acceptConversationResult(db, s, "latest");
      expect(await offersClose(db, s.taskId)).toBe(true);
      const newer = await submitConversationResult(db, s, "newer");
      expect(await offersClose(db, s.taskId)).toBe(false);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const close = {
        projectId: s.projectId,
        taskId: s.taskId,
        commandId: "close-behind-newer",
        action: { kind: "close_conversation" as const, ownerKind: "task" as const, ownerId: null },
      };
      await expect(caller.closeConversation(close)).rejects.toThrow("stale");
      await requestResultChanges(db, {
        taskId: s.taskId,
        resultId: newer.resultId,
        attemptId: newer.attemptId,
        actorUserId: s.userId,
        feedback: "Needs another pass.",
        commandId: "newer-request-changes",
      });
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, newer.resultId)))[0]?.state,
      ).toBe("open");
      expect(await offersClose(db, s.taskId)).toBe(false);
      await expect(caller.closeConversation(close)).rejects.toThrow("stale");
      expect(await cancelOpenResultInTransaction(db, { taskId: s.taskId, expectedCycle: 1 })).toBe(
        true,
      );
      expect(await offersClose(db, s.taskId)).toBe(true);
      await caller.closeConversation({
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "close_conversation", "close-after-cancel")),
      });
      const completed = (
        await db.select().from(events).where(eq(events.taskId, s.taskId)).orderBy(events.id)
      ).find((event) => event.eventType === "TaskCompleted");
      expect(completed?.payload).toMatchObject({
        closingResult: { cycle: 1, resultId: latest.resultId, attemptId: latest.attemptId },
      });
      expect(latest.resultId).not.toBe(first.resultId);
      expect((await loadTaskResultViews(db, s.taskId)).winningAcceptedResult?.attempts[0]?.id).toBe(
        latest.attemptId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves a live integration send lease and admits the same command only after release", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Task missing");
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        executionPolicy: {
          ...task.executionPolicy,
          retention: "conversation",
          resultRequirement: "optional",
          deliveryCode: "not_required",
        },
      });
      await acceptConversationResult(db, s, "close-after-input-send");
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "close_conversation", "close-after-input-send")),
      };
      const leaseId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: leaseId,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        kind: "review_notice",
        payload: "Integration input in flight",
        integrationDeliveryId: "00000000-0000-4000-8000-000000000812",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId: "held-send-attempt",
        sentSpawnIncarnationId: "held-spawn-incarnation",
      });
      const before = {
        events: await db
          .select()
          .from(events)
          .where(eq(events.taskId, s.taskId))
          .orderBy(events.id),
        effects: await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId))
          .orderBy(taskEffects.id),
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId)),
      };
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(caller.closeConversation(input)).rejects.toThrow("task is closing, retry");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "execute",
        outcome: null,
      });
      expect({
        events: await db
          .select()
          .from(events)
          .where(eq(events.taskId, s.taskId))
          .orderBy(events.id),
        effects: await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId))
          .orderBy(taskEffects.id),
        inputs: await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId)),
      }).toEqual(before);
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, leaseId));
      await expect(caller.closeConversation(input)).resolves.toMatchObject({
        commandOutcome: { replayed: false, state: "accepted" },
      });
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["collab", "manager"] as const)(
    "closes a %s conversation on its accepted Result once and retains exact browser actor/hash replay authority",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        if (!task) throw new Error("Task missing");
        const workflowId =
          kind === "manager"
            ? await db.transaction(async (tx) => {
                await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
                return seedManagerWorkflow(tx, s.projectId);
              })
            : s.workflowId;
        await updateTaskPolicy(db, s.taskId, {
          kind,
          workflowId,
          executionPolicy: {
            ...task.executionPolicy,
            retention: "conversation",
            resultRequirement: "optional",
            deliveryCode: "not_required",
          },
        });
        let siblingId: string | undefined;
        if (kind === "manager") {
          siblingId = await createTaskWithLifecycle(db, {
            task: withTaskExecutionPolicy({
              deliveryCode: "not_required",
              resultRequirement: "optional",
              id: crypto.randomUUID(),
              projectId: s.projectId,
              number: 2,
              kind: "manager",
              workflowId,
              createdBy: s.userId,
              slug: "other-manager",
              title: "Other manager",
              content: "",
            }),
            commandId: crypto.randomUUID(),
            ingress: "browser",
            receipt: { scope: "project", scopeId: s.projectId },
          });
          await installLegacyTaskStatusPreset(db, siblingId, "running");
          await db.insert(agents).values({
            taskId: siblingId,
            roleId: s.coordinatorRoleId,
            wireName: "coordinator",
            instanceIndex: 1,
            state: "idle",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: "",
            branchName: "",
          });
        }
        const siblingSnapshot = async () =>
          siblingId
            ? {
                task: await db.select().from(tasks).where(eq(tasks.id, siblingId)),
                state: await resolveTaskState(db, siblingId),
                agents: await db
                  .select()
                  .from(agents)
                  .where(eq(agents.taskId, siblingId))
                  .orderBy(agents.id),
                effects: await db
                  .select()
                  .from(taskEffects)
                  .where(eq(taskEffects.taskId, siblingId))
                  .orderBy(taskEffects.id),
                events: await db
                  .select()
                  .from(events)
                  .where(eq(events.taskId, siblingId))
                  .orderBy(events.id),
              }
            : null;
        const siblingBefore = await siblingSnapshot();
        const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
        expect(await offersClose(db, s.taskId)).toBe(true);
        const accepted = await acceptConversationResult(db, s, `close-${kind}`);
        const input = {
          projectId: s.projectId,
          taskId: s.taskId,
          ...(await actionCredentials(
            db,
            s.taskId,
            "close_conversation",
            "close-conversation-browser",
          )),
        };
        await expect(caller.closeConversation(input)).resolves.toMatchObject({
          commandOutcome: {
            kind: "closeConversation",
            commandId: input.commandId,
            replayed: false,
            state: "accepted",
          },
        });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "closed",
          outcome: "success",
          cycle: 1,
        });
        expect(
          (
            await db.select().from(events).where(eq(events.taskId, s.taskId)).orderBy(events.id)
          ).find((event) => event.eventType === "TaskCompleted")?.payload,
        ).toMatchObject({
          closingResult: {
            cycle: 1,
            resultId: accepted.resultId,
            attemptId: accepted.attemptId,
          },
        });
        const before = {
          state: await resolveTaskState(db, s.taskId),
          events: await db
            .select()
            .from(events)
            .where(eq(events.taskId, s.taskId))
            .orderBy(events.id),
          effects: await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, s.taskId))
            .orderBy(taskEffects.id),
        };
        await expect(caller.closeConversation(input)).resolves.toMatchObject({
          commandOutcome: { replayed: true },
        });
        expect({
          state: await resolveTaskState(db, s.taskId),
          events: await db
            .select()
            .from(events)
            .where(eq(events.taskId, s.taskId))
            .orderBy(events.id),
          effects: await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, s.taskId))
            .orderBy(taskEffects.id),
        }).toEqual(before);
        expect(before.events.filter((event) => event.eventType === "TaskCompleted")).toHaveLength(
          1,
        );
        await expect(
          caller.closeConversation({ ...input, projectId: "foreign-project" }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const foreign = await scaffoldTask(db, { withWorker: false });
        await expect(
          taskOrchestrationRouter.createCaller(buildCtx(db, foreign)).closeConversation(input),
        ).rejects.toMatchObject({ code: kind === "manager" ? "NOT_FOUND" : "CONFLICT" });
        expect({
          state: await resolveTaskState(db, s.taskId),
          events: await db
            .select()
            .from(events)
            .where(eq(events.taskId, s.taskId))
            .orderBy(events.id),
          effects: await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, s.taskId))
            .orderBy(taskEffects.id),
        }).toEqual(before);
        await expect(
          caller.closeConversation({ ...input, commandId: "fresh-closed-command" }),
        ).rejects.toThrow("stale");
        expect(await siblingSnapshot()).toEqual(siblingBefore);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses a required-Result task without an accepted Result, foreign membership, wrong owners and a newly opened Result behind a rendered action", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        commandId: "close-conversation-guards",
        action: { kind: "close_conversation" as const, ownerKind: "task" as const, ownerId: null },
      };
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Task missing");
      const conversationPolicy = (resultRequirement: "required" | "optional") =>
        updateTaskPolicy(db, s.taskId, {
          kind: "collab",
          executionPolicy: {
            ...task.executionPolicy,
            retention: "conversation",
            resultRequirement,
            deliveryCode: "not_required",
          },
        });
      await conversationPolicy("required");
      expect(await offersClose(db, s.taskId)).toBe(false);
      await expect(caller.closeConversation(input)).rejects.toThrow("stale");
      await conversationPolicy("optional");
      await acceptConversationResult(db, s, "close-guards");
      expect(await offersClose(db, s.taskId)).toBe(true);
      for (const patch of [{ kind: "goal" as const }, { goalTaskId: s.taskId }]) {
        await db.update(tasks).set(patch).where(eq(tasks.id, s.taskId));
        expect(await offersClose(db, s.taskId)).toBe(false);
        await expect(caller.closeConversation(input)).rejects.toThrow(
          "does not allow member closure",
        );
        await db
          .update(tasks)
          .set({ kind: "collab", goalTaskId: null, parentTaskId: null })
          .where(eq(tasks.id, s.taskId));
      }
      const foreign = await scaffoldTask(db, { withWorker: false });
      await expect(
        taskOrchestrationRouter.createCaller(buildCtx(db, foreign)).closeConversation(input),
      ).rejects.toThrow();
      await expect(
        caller.closeConversation({ ...input, projectId: foreign.projectId }),
      ).rejects.toThrow();
      await expect(
        caller.closeConversation({
          ...input,
          action: { kind: "abandon", ownerKind: "task", ownerId: null },
        }),
      ).rejects.toThrow("exact Close conversation");
      await db.insert(taskResults).values({
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        number: 2,
        cycle: 1,
        state: "open",
      });
      await expect(caller.closeConversation(input)).rejects.toThrow("stale");
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "execute",
        outcome: null,
      });
      expect(
        (
          await db.select().from(events).where(eq(events.taskId, s.taskId)).orderBy(events.id)
        ).filter((event) => event.eventType === "TaskCompleted"),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
