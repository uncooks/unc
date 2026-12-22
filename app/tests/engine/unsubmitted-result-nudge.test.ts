import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { pinConvertedTask } from "../helpers/converted-task";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { seedTaskOwners } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * `maybeFireUnsubmittedResultNudge` — the reminder an idle coordinator gets
 * when it owes a Result.
 *
 * Driven through the helper export, like `goal-idle-nudge.test.ts`: every
 * runtime side effect in `handleTaskQuiescence` is gated behind
 * `process.env.VITEST`, so a test routed through it would assert nothing.
 *
 * No test here advances a clock. The whole point of the nudge is that it fires
 * on the first quiescence signal with no elapsed-idle threshold, so a test that
 * needed to wait would be testing the wrong thing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  projectGitRemotes,
  resultAttempts,
  resultItems,
  resultAttemptPublications,
  taskResults,
  taskEffects,
  taskStates,
  tasks,
  todos,
  validations,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { awaitGateBeforeSettle, makeGate, pauseBeforeFirstTransaction } from "../helpers/db-gate";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { takeOverTerminalMemoryRepairCycle } from "@/server/engine/memory/terminal-repair-owner";
import type { TestDb } from "../helpers/db";
import {
  attachFixtureRepository,
  DEFAULT_FIXTURE_REPOSITORY,
  scaffoldTask,
} from "../helpers/fixtures";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { resolveTaskState } from "@/server/task-state/resolve";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    isRuntimeConnected: vi.spyOn(actual, "isRuntimeConnected"),
    runtimeHasCapability: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

// Watch the post-commit publish: a `SystemInput` carries a `taskChanged` signal,
// and a client reading task signals rather than the event stream refreshes on
// nothing else, so a bare UI publish here would leave it stale.
vi.mock("@/server/engine/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/events")>();
  return {
    ...actual,
    publishInsertedTaskEvent: vi.spyOn(actual, "publishInsertedTaskEvent"),
  };
});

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

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { maybeFireUnsubmittedResultNudge } from "@/server/engine/unsubmitted-result-nudge";
import { eventToUserSignals, publishInsertedTaskEvent } from "@/server/engine/events";

const publishEventMock = vi.mocked(publishInsertedTaskEvent);

beforeEach(() => {
  process.env.VITEST = "true";
  publishEventMock.mockClear();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

const COMMIT_SHA = "a".repeat(40);

/** An idle coordinator on a connected runtime, with the runtime saying so. */
async function scaffoldIdleCoordinator(db: TestDb, repository = true) {
  const s = await scaffoldTask(db, {
    freezeGitExecution: true,
    withWorker: false,
    coordinatorState: "idle",
    repository: repository ? DEFAULT_FIXTURE_REPOSITORY : false,
  });
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, runtimeId);
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(eq(agents.id, s.coordinator.id));
  const coord = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1))[0];
  if (!coord) throw new Error("coordinator missing");
  await reportRuntimeState(db, s.taskId, coord.id, "idle");
  return { s, coord, runtimeId };
}

async function seedExactPublication(
  db: TestDb,
  scope: { accountId: string; projectId: string; taskId: string },
  attemptId: string,
  headBranch: string,
  headSha: string,
) {
  const remote = await defaultProjectRemote(db, scope);
  const [attempt] = await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId));
  if (!remote?.forgeRepoId || !attempt) throw new Error("Missing exact publication fixture owner");
  const primaryItemId = ulid();
  const prUrl = remote.repoUrl + "/pull/1";
  await db.insert(resultItems).values({
    id: primaryItemId,
    projectId: scope.projectId,
    attemptId,
    position: 0,
    registeredType: "repository_snapshot",
    role: "primary",
    title: "Head",
    displayMetadata: {},
    snapshotSourceTaskId: scope.taskId,
    snapshotBranch: headBranch,
    snapshotHeadSha: headSha,
  });
  await db.insert(resultAttemptPublications).values({
    id: ulid(),
    projectId: scope.projectId,
    taskId: scope.taskId,
    resultId: attempt.resultId,
    attemptId,
    primaryItemId,
    provider: remote.gitProvider,
    providerPullRequestId: "1",
    providerPullRequestNumber: 1,
    providerPullRequestUrl: prUrl,
    baseBranch: remote.defaultBranch,
    headBranch,
    submittedHeadSha: headSha,
    publicationCommandId: ulid(),
  });
  return {
    prUrl,
    refData: {
      providerId: "1",
      headSha,
      headBranch,
      repository: {
        provider: remote.gitProvider,
        host: new URL(remote.origin).host,
        forgeRepoId: remote.forgeRepoId,
      },
    },
  };
}

/** A live repair owner on a reopened cycle, with no unconsumed input. */
async function seedTerminalMemoryRepair(db: TestDb, taskId: string, repairOnly: boolean) {
  return db.transaction(async (tx) => {
    const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
    if (!state) throw new Error("task lifecycle missing");
    const closed = await appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:repair-close:${taskId}`,
      previousLifecycleEventId: state.lastLifecycleEventId,
      source: "system",
      payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
    });
    const cycle = state.cycle + 1;
    const reopened = await appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:repair-reopen:${taskId}`,
      previousLifecycleEventId: closed.event.id,
      source: "system",
      payload: { type: "TaskReopened", previousCycle: state.cycle, cycle },
    });
    expect(closed.applied).toBe(true);
    expect(reopened.applied).toBe(true);
    const [task] = await tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    if (!task) throw new Error("task missing");
    const id = ulid();
    await tx.insert(taskEffects).values({
      id,
      taskId,
      effectKind: "terminal_memory_repair",
      target: closed.event.createdAt.toISOString(),
      originCycle: cycle,
      state: "leased",
      leaseToken: ulid(),
      leaseExpiresAt: new Date(Date.now() + 300000),
      payload: {
        projectId: task.projectId,
        closureStamp: { kind: "success", stamp: closed.event.createdAt.toISOString() },
        closedCycle: state.cycle,
        closureCause: "user",
        heads: [{ stageId: ulid(), revision: 1, seq: 1 }],
        repairCycle: cycle,
        repairOnly,
      },
    });
    return id;
  });
}

/** The runtime's own state report, which the column alone is not a substitute for. */
async function reportRuntimeState(
  db: TestDb,
  taskId: string,
  agentId: number,
  newState: "idle" | "working",
): Promise<void> {
  await db.insert(events).values({
    id: ulid(),
    taskId,
    agentId,
    eventType: "AgentStateChanged",
    source: "runtime",
    payload: {
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState },
    },
  });
}

async function seedCommit(
  db: TestDb,
  taskId: string,
  agentId: number,
  branch: string,
  sha = COMMIT_SHA,
): Promise<void> {
  await db.insert(artifacts).values({
    seq: 2,
    id: ulid(),
    taskId,
    agentId,
    type: "commit",
    title: "work",
    refData: { branch, sha, message: "work" },
  });
}

/** An attempt in whatever state the case needs, on the task's current cycle. */
async function seedAttempt(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  state: "submitted" | "accepted" | "changes_requested" | "invalidated",
): Promise<string> {
  const resultId = ulid();
  const attemptId = ulid();
  // `task_results.current_attempt_id` has a foreign key into `result_attempts`,
  // so the row is written first and pointed at the attempt afterwards.
  await db.insert(taskResults).values({
    id: resultId,
    projectId: s.projectId,
    taskId: s.taskId,
    cycle: 1,
    number: 1,
    state: "open",
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: s.projectId,
    taskId: s.taskId,
    resultId,
    cycle: 1,
    attemptNumber: 1,
    coordinatorAgentId: s.coordinator.id,
    commandId: ulid(),
    summary: "done",
    requestHash: "0".repeat(64),
    validationRequired: false,
    state,
  });
  await db
    .update(taskResults)
    .set(
      state === "accepted"
        ? {
            currentAttemptId: attemptId,
            state: "accepted",
            acceptanceCause: "automatic_acceptance",
            acceptedAt: new Date(),
          }
        : { currentAttemptId: attemptId },
    )
    .where(eq(taskResults.id, resultId));
  return attemptId;
}

/**
 * The reminder as it is recorded, which is the contract that matters: the
 * helper reports only that it spoke, and whether the text went out live or onto
 * the drain depends on the runtime, which in a test always queues.
 */
async function nudgeEvents(db: TestDb, taskId: string) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
  return rows.filter((row) => {
    const payload = row.payload as { kind?: string };
    return payload.kind === "unsubmitted_result_nudge";
  });
}

function textOf(row: typeof events.$inferSelect | undefined): string {
  return (row?.payload as { text?: string } | undefined)?.text ?? "";
}

describe("maybeFireUnsubmittedResultNudge — ordinary task", () => {
  it.each(["queued_input", "pause"] as const)(
    "rechecks %s under writer locks after an advisory precheck",
    async (winner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db);
        await seedCommit(db, s.taskId, coord.id, coord.branchName);
        const [snapshot] = await db
          .select({ task: tasks, project: projects })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, s.taskId));
        if (!snapshot) throw new Error("precheck snapshot missing");
        if (winner === "pause") {
          await db
            .update(taskStates)
            .set({ pausedAt: new Date(), pausedBy: s.userId })
            .where(eq(taskStates.taskId, s.taskId));
        } else {
          await db.insert(pendingAgentInputs).values({
            id: ulid(),
            taskId: s.taskId,
            targetAgentId: coord.id,
            kind: "review_notice",
            payload: "fresh work",
          });
        }
        expect(
          await maybeFireUnsubmittedResultNudge(
            db,
            s.taskId,
            coord,
            "ordinary_task",
            {},
            {
              ...snapshot,
              runtimeIdle: true,
              awaiting: false,
              memoryRepairOnly: false,
            },
          ),
        ).toBe(false);
        expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
        if (winner === "pause")
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.taskId, s.taskId)),
          ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("fires on the first call when a commit exists and no Result was submitted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const fired = await nudgeEvents(db, s.taskId);
      expect(fired).toHaveLength(1);
      const text = textOf(fired[0]);
      expect(text).toContain("without submitting a Result");
      expect(text).toContain("1 commit is recorded on your branch.");
      expect(text).not.toContain("since then");
      expect(text).toContain("`submit_result`");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes the transcript row and its outbox row together", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const [fired] = await nudgeEvents(db, s.taskId);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coord.id));
      expect(pending).toHaveLength(1);
      // The outbox row is covered by the transcript row, so a disconnect
      // between commit and send leaves the reminder on the drain rather than a
      // consumed throttle record with nothing behind it.
      expect(pending[0]?.triggeringEventId).toBe(fired?.id);
      // The full tail, not a bare UI publish: this row's `taskChanged` signal is
      // the only thing a signal-watching client sees.
      expect(publishEventMock.mock.calls.map(([, row]) => row.id)).toEqual([fired?.id]);
      expect(fired ? eventToUserSignals(fired.payload) : []).toContainEqual({ tag: "taskChanged" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves the outbox row queued when the runtime drops after admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      vi.mocked(sendRuntimeCommand).mockRejectedValue(new Error("runtime gone"));

      // The send failed, so the helper reports no live delivery...
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      // ...but the reminder itself survives.
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(1);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coord.id)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("passes over a coordinator whose runtime is already gone, writing nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coord.id)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["earlier", "sibling", "exact", "new-head"])(
    "matches only the owed publication for CI: %s",
    async (evidence) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db, false);
        const { a, b } = await pinConvertedTask(db, s);
        await updateTaskPolicy(db, s.taskId, { resultRequirement: "required" });
        await seedCommit(db, s.taskId, coord.id, coord.branchName);
        const attemptId = await seedAttempt(db, s, "changes_requested");
        const repo = evidence === "sibling" ? "8" : "7";
        if (evidence !== "earlier") {
          const [attempt] = await db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, attemptId));
          if (!attempt) throw new Error("missing attempt");
          const primaryItemId = ulid();
          await db.insert(resultItems).values({
            id: primaryItemId,
            projectId: s.projectId,
            attemptId,
            position: 0,
            registeredType: "repository_snapshot",
            role: "primary",
            title: "Head",
            displayMetadata: {},
            snapshotSourceTaskId: s.taskId,
            snapshotBranch: coord.branchName,
            snapshotHeadSha: COMMIT_SHA,
          });
          await db.insert(resultAttemptPublications).values({
            id: ulid(),
            projectId: s.projectId,
            taskId: s.taskId,
            resultId: attempt.resultId,
            attemptId,
            primaryItemId,
            provider: "github",
            providerPullRequestId: "1",
            providerPullRequestNumber: 1,
            providerPullRequestUrl: a.repoUrl + "/pull/1",
            baseBranch: "main",
            headBranch: coord.branchName,
            submittedHeadSha: COMMIT_SHA,
            publicationCommandId: ulid(),
          });
        }
        await db.insert(artifacts).values({
          ...(await allocateProjectArtifactSerial(db, s.taskId)),
          id: ulid(),
          taskId: s.taskId,
          agentId: coord.id,
          type: "pr",
          title: "PR",
          prNumber: 1,
          prUrl: (repo === "7" ? a : b).repoUrl + "/pull/1",
          refData: {
            providerId: "1",
            headSha: evidence === "new-head" ? "b".repeat(40) : COMMIT_SHA,
            headBranch: coord.branchName,
            repository: { provider: "github", host: "github.com", forgeRepoId: repo },
            ci_tests: "failure",
          },
        });
        expect((await resolveResultPolicy(db, s.taskId)).primaryKind).toBe("repository");
        expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
          true,
        );
        const text = textOf((await nudgeEvents(db, s.taskId))[0]);
        expect(text).toContain("pushes your branch");
        expect(text.includes("CI is still failing")).toBe(evidence === "exact");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("keeps unavailable Code repository-bound without asking for an impossible submission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db, false);
      await pinConvertedTask(db, s);
      await db
        .update(tasks)
        .set({ remoteId: null, baseBranch: null })
        .where(eq(tasks.id, s.taskId));
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      expect(await resolveResultPolicy(db, s.taskId)).toMatchObject({
        primaryKind: "repository",
        validationDispatchable: false,
      });
      expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
        false,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("carries the failing checks when a rejected attempt still has red CI", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      const attemptId = await seedAttempt(db, s, "changes_requested");
      const publication = await seedExactPublication(
        db,
        s,
        attemptId,
        coord.branchName,
        COMMIT_SHA,
      );
      await db.insert(artifacts).values({
        seq: 3,
        id: ulid(),
        taskId: s.taskId,
        agentId: coord.id,
        type: "pr",
        title: "PR",
        refData: { ...publication.refData, ci_tests: "failure", ci_tests_err: "Build failed" },
        prNumber: 1,
        prUrl: publication.prUrl,
      });
      await db.insert(events).values({
        id: ulid(),
        taskId: s.taskId,
        agentId: coord.id,
        eventType: "WebhookCheckCompleted",
        source: "system",
        payload: { type: "WebhookCheckCompleted", prNumber: 1, succeeded: [], failed: ["tests"] },
      });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("changes requested");
      expect(text).toContain("CI is still failing: tests");
      expect(text).toContain("Build failed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("names the current head's failing checks before CI settles, not an older head's", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      const attemptId = await seedAttempt(db, s, "changes_requested");
      const publication = await seedExactPublication(
        db,
        s,
        attemptId,
        coord.branchName,
        "b".repeat(40),
      );
      await db.insert(artifacts).values({
        seq: 4,
        id: ulid(),
        taskId: s.taskId,
        agentId: coord.id,
        type: "pr",
        title: "PR",
        refData: {
          ...publication.refData,
          ci_lint__frontend_: "failure",
          ci_lint__frontend__err: "Lint failed",
          ci_tests: "running",
          ciRun: {
            jobs: {
              "900/Lint (frontend)": { id: 5, name: "Lint (frontend)", status: "failure" },
              "900/tests": { id: 6, name: "tests", status: "running" },
            },
          },
        },
        prNumber: 1,
        prUrl: publication.prUrl,
      });
      await db.insert(events).values({
        id: ulid(),
        taskId: s.taskId,
        agentId: coord.id,
        eventType: "WebhookCheckCompleted",
        source: "system",
        payload: {
          type: "WebhookCheckCompleted",
          prNumber: 1,
          succeeded: [],
          failed: ["old-check"],
          headSha: "a".repeat(40),
        },
      });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      // The display name comes from progress, not from the normalized gate key.
      expect(text).toContain("CI is still failing: Lint (frontend).");
      expect(text).not.toContain("old-check");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts the commits recorded since the rejected attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedAttempt(db, s, "changes_requested");
      await seedCommit(db, s.taskId, coord.id, coord.branchName, "b".repeat(40));
      await seedCommit(db, s.taskId, coord.id, coord.branchName, "c".repeat(40));

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("2 commits have been recorded on your branch since then.");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says the attempt was invalidated rather than sent back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedAttempt(db, s, "invalidated");
      await seedCommit(db, s.taskId, coord.id, coord.branchName, "b".repeat(40));

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("Your last Result attempt was invalidated after you submitted it");
      expect(text).not.toContain("changes requested");
      expect(text).toContain("call `submit_result`");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing when the newest attempt is submitted or accepted", async () => {
    for (const state of ["submitted", "accepted"] as const) {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db);
        await seedCommit(db, s.taskId, coord.id, coord.branchName);
        await seedAttempt(db, s, state);

        await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
        expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("says nothing when nothing is committed on the assigned branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);

      // No commit at all: `freezeResultRepositoryEvidence` would refuse the
      // submission this reminder asks for.
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);

      // A commit on a detour branch does not qualify it either — the branch is
      // a WHERE clause, not a check after the fact.
      await seedCommit(db, s.taskId, coord.id, "some-other-branch");
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);

      // ...and it does not hide the qualifying one once that exists.
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a branch whose every commit artifact was withdrawn", async () => {
    // The freeze takes such a branch's head from the journal and submits it.
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await db.insert(artifacts).values({
        seq: 5,
        id: ulid(),
        taskId: s.taskId,
        agentId: coord.id,
        type: "commit",
        title: "work",
        refData: {
          branch: coord.branchName,
          sha: COMMIT_SHA,
          message: "work",
          rewriteRetired: true,
        },
      });
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a coordinator commit fact on the assigned branch, as a fast-forward leaves", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      const commitFact = (branch: string) =>
        db.insert(events).values({
          id: ulid(),
          taskId: s.taskId,
          agentId: coord.id,
          eventType: "CommitDetected",
          source: "runtime",
          payload: {
            type: "CommitDetected",
            agentId: coord.id,
            executionGeneration: 0,
            runtimeId: "runtime-ff",
            spawnIncarnationId: null,
            sha: COMMIT_SHA,
            branch,
            message: "work",
            changedFileCount: 1,
          },
        });

      await commitFact("some-other-branch");
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);

      await commitFact(coord.branchName);
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds the second fire inside the throttle window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, coord.id));
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("maybeFireUnsubmittedResultNudge — guards", () => {
  it.each(["optional", "conversation"] as const)(
    "does not record a reminder for a code task with %s policy",
    async (policy) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db);
        await seedCommit(db, s.taskId, coord.id, coord.branchName);
        await updateTaskPolicy(
          db,
          s.taskId,
          policy === "optional"
            ? { resultRequirement: "optional" }
            : { kind: "collab", resultRequirement: "required" },
        );

        expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
          false,
        );
        expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not record a reminder when the Result becomes optional before the receipt lock", async () => {
    const { db, pglite } = await createTestDatabase();
    const gate = makeGate();
    let operation: Promise<boolean> | undefined;
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      operation = maybeFireUnsubmittedResultNudge(
        pauseBeforeFirstTransaction(db, gate),
        s.taskId,
        coord,
        "ordinary_task",
      );
      await awaitGateBeforeSettle(gate, operation, "Result obligation recheck");
      await updateTaskPolicy(db, s.taskId, { resultRequirement: "optional" });
      gate.release();

      expect(await operation).toBe(false);
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
    } finally {
      gate.release();
      await operation;
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["preflight", "locked recheck"] as const)(
    "suppresses reminders for a repair-only cycle at the %s",
    async (boundary) => {
      const { db, pglite } = await createTestDatabase();
      const gate = makeGate();
      let operation: Promise<boolean> | undefined;
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db);
        await seedCommit(db, s.taskId, coord.id, coord.branchName);
        const effectId = await seedTerminalMemoryRepair(db, s.taskId, boundary === "preflight");
        if (boundary === "locked recheck") {
          // Pause before opening a transaction: this tests a stale preflight,
          // not lock contention on PGlite's single connection.
          operation = maybeFireUnsubmittedResultNudge(
            pauseBeforeFirstTransaction(db, gate),
            s.taskId,
            coord,
            "ordinary_task",
          );
          await awaitGateBeforeSettle(gate, operation, "repair-only locked recheck");
          await db
            .update(taskEffects)
            .set({ payload: sql`jsonb_set(${taskEffects.payload}, '{repairOnly}', 'true'::jsonb)` })
            .where(eq(taskEffects.id, effectId));
          gate.release();
          expect(await operation).toBe(false);
        } else {
          expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
            false,
          );
        }
        expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      } finally {
        gate.release();
        await operation;
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("restores reminders when admitted work takes over a repair-only cycle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      await seedTerminalMemoryRepair(db, s.taskId, true);
      expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
        false,
      );
      await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, s.taskId))
          .for("no key update");
        await takeOverTerminalMemoryRepairCycle(tx, s.taskId);
      });

      expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
        true,
      );
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while the coordinator is not really idle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      // `agents.state` still reads idle — delivery force-writes it — but the
      // runtime's own newest report says the agent is mid-turn.
      await reportRuntimeState(db, s.taskId, coord.id, "working");

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while an input is already queued for the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      const eventId = ulid();
      await db.insert(events).values({
        id: eventId,
        taskId: s.taskId,
        agentId: coord.id,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "review_notice", text: "read me first" },
      });
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: coord.id,
        payload: "read me first",
        kind: "review_notice",
        triggeringEventId: eventId,
      });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while a todo targets the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        kind: "assignment",
        content: "finish this",
        targetType: "agent",
        targetAgentId: coord.id,
        createdByAgentId: coord.id,
        completed: false,
      });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while a repository validation is running", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      await db.insert(validations).values({
        id: ulid(),
        projectId: s.projectId,
        number: 1,
        taskId: s.taskId,
        kind: "result",
        status: "running",
        commitSha: COMMIT_SHA,
      });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while the coordinator holds an open question", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        kind: "question",
        content: "which one?",
        targetType: "user",
        targetUser: "joe",
        createdByAgentId: coord.id,
        completed: false,
      });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("maybeFireUnsubmittedResultNudge — wording per delivery shape", () => {
  it.each([false, true])(
    "reminds a required non-code task without implying the project has no repository (conflict: %s)",
    async (conflict) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db);
        await updateTaskPolicy(db, s.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
        });

        if (conflict) {
          const { installTestCodeTarget } = await import("../helpers/code-target");
          const { task } = await installTestCodeTarget(db, s.taskId, { selectDefault: true });
          if (!task.remoteId) throw new Error("Missing target fixture remote");
          await db
            .update(projectGitRemotes)
            .set({ repositoryConflictRevision: crypto.randomUUID() })
            .where(eq(projectGitRemotes.id, task.remoteId));
        }
        expect(await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task")).toBe(
          true,
        );

        const text = textOf((await nudgeEvents(db, s.taskId))[0]);
        expect(text).toContain("The Result itself is the deliverable.");
        expect(text).not.toMatch(/branch|pull request|commit|no repository/i);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "does not infer a task pin from a default attached before the receipt lock (commit evidence: %s)",
    async (withCommit) => {
      const { db, pglite } = await createTestDatabase();
      const gate = makeGate();
      let operation: Promise<boolean> | undefined;
      try {
        const { s, coord } = await scaffoldIdleCoordinator(db, false);
        await updateTaskPolicy(db, s.taskId, {
          deliveryCode: "required",
          remoteId: null,
          baseBranch: null,
          resultRequirement: "required",
        });
        if (withCommit) await seedCommit(db, s.taskId, coord.id, coord.branchName);

        operation = maybeFireUnsubmittedResultNudge(
          pauseBeforeFirstTransaction(db, gate),
          s.taskId,
          coord,
          "ordinary_task",
        );
        await awaitGateBeforeSettle(gate, operation, "Result subject recheck");
        await attachFixtureRepository(db, s, DEFAULT_FIXTURE_REPOSITORY);
        gate.release();

        expect(await operation).toBe(false);
        expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
      } finally {
        gate.release();
        await operation;
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("promises a push and a PR only for a repository task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("pushes your branch");
      expect(text).toContain("pull request");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("promises a goal child neither a push nor a pull request", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db);
      await seedCommit(db, s.taskId, coord.id, coord.branchName);
      // `loadResultPublishIntent` refuses every task with a `goalTaskId`, so a
      // child is never pushed and never opens a PR.
      const goalId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: goalId,
          projectId: s.projectId,
          slug: "the-goal",
          number: 9001,
          title: "The goal",
          content: "goal",
          kind: "goal",
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);
      await updateTaskPolicy(db, s.taskId, { goalTaskId: goalId });

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("goalie");
      expect(text).toContain("stay on your local branch");
      expect(text).not.toContain("pushes your branch");
      expect(text).not.toContain("opens its pull request");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("mentions no branch at all on a project with no repository", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleCoordinator(db, false);
      await updateTaskPolicy(db, s.taskId, { resultRequirement: "required" });

      // An itemless primary skips the repository freeze, so no commit is needed.
      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "ordinary_task");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("no repository");
      expect(text).not.toContain("branch");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("maybeFireUnsubmittedResultNudge — goal arms", () => {
  /** A goalie whose goal is at 100 with no children, idle on a live runtime. */
  async function scaffoldIdleGoal(db: TestDb, progressPct = 100) {
    const { s, coord } = await scaffoldIdleCoordinator(db);
    await updateTaskPolicy(db, s.taskId, { kind: "goal", progressPct, content: "Ship the thing" });
    await seedCommit(db, s.taskId, coord.id, coord.branchName);
    return { s, coord };
  }

  it("reminds a goalie sitting in assess at 100, without moving the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      await ensureDeliverableReviewFixture(db, s.taskId);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "goal_ready");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("goal");
      expect(text).toContain("`submit_result`");
      // The nudge observes the lifecycle; it never edges it.
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "assess" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while the goal is under 100", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db, 60);
      await ensureDeliverableReviewFixture(db, s.taskId);

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "goal_ready");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while a child is still live under the goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      await ensureDeliverableReviewFixture(db, s.taskId);
      const childId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: childId,
          projectId: s.projectId,
          slug: "goal-child-1",
          number: 9101,
          title: "Child",
          content: "c",
          kind: "regular",
          createdBy: s.userId,
          remoteId: (await defaultProjectRemote(db, s))?.id,
          goalTaskId: s.taskId,
          parentTaskId: s.taskId,
          relatedTaskId: s.taskId,
          deliveryCode: "required",

          resultRequirement: "required",
        }),
        commandId: `test:unsubmitted-result:child:${childId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await installLegacyTaskStatusPreset(db, childId, "running");

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "goal_ready");
      expect(await nudgeEvents(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("asks a goal knocked back to execute to re-report progress first", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      await seedAttempt(db, s, "changes_requested");

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "goal_needs_reassessment");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain("set_task_progress(100)");
      expect(text).toContain("`submit_result`");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("asks an invalidated goal to re-report progress before resubmitting", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      await seedAttempt(db, s, "invalidated");

      await maybeFireUnsubmittedResultNudge(db, s.taskId, coord, "goal_needs_reassessment");

      const text = textOf((await nudgeEvents(db, s.taskId))[0]);
      expect(text).toContain(
        "Your last goal Result attempt was invalidated after you submitted it",
      );
      expect(text).not.toContain("changes requested");
      expect(text).toContain(
        "Call `set_task_progress(100)` to return the goal to assessment, then `submit_result`.",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
