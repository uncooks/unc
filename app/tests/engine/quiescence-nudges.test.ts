import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
/**
 * Direct tests for the coord-idle quiescence nudges:
 *   - `maybeFireWorkerWorkUnintegratedNudge` — workers committed but coord didn't integrate
 *   - `maybeFireUnaddressedValidationFindingsNudge` — a delivered finding still owes a response,
 *     on this task's own round or carried in from another task
 *
 * Mostly tested via the helper exports; `handleTaskQuiescence` itself is
 * covered for the wiring (which nudge fires for which task shape). The runtime
 * connection + `sendRuntimeCommand` are mocked so the helpers run end-to-end
 * and the resulting `SystemInput` events can be observed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  plans,
  resultAttempts,
  runtimes,
  taskEffects,
  taskFollowupCycleOwners,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createValidatorTopology,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { lockedCiTask } from "@/server/integrations/forge/ci-pinned-owners";
import { requestsFor } from "@/server/integrations/forge/request-fence";
import { armRequest, pollRequest } from "@/server/integrations/forge/request-work";
import { RuntimeGitProvider } from "@/server/git/provider";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...currentRuntimeConnectionMock(actual),
    isRuntimeConnected: vi.spyOn(actual, "isRuntimeConnected"),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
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

import { isRuntimeConnected, registerStubRuntimeSocket } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  admitRunDevServerNudge,
  maybeFireWorkerWorkUnintegratedNudge,
  maybeFireWorkersIdleUnstoppedNudge,
} from "@/server/engine/quiescence-nudges";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { taskActionsContext } from "../helpers/action-envelope";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import { ensureDeliverableReviewFixture, seedVerifiedCi } from "../helpers/task-review-state";
import { handleTaskQuiescence } from "@/server/engine/review";
import { resumeReviewForTest } from "../helpers/review-resume";
import { resolveTaskState } from "@/server/task-state/resolve";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import {
  loadWorkerIntegrationGap,
  resultAssessmentSafetyBlocker,
} from "@/server/engine/results/assessment-safety";
import { formatWorkerWorkUnintegratedNudge } from "@/server/engine/messages/nudges";

beforeEach(() => {
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
});

describe("quiescence composite lifecycle authority", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("delivers the execute integration reminder before asking for a Result", async () => {
    const s = await scaffoldTask(db, {
      taskStatus: "running",
      coordinatorState: "idle",
      workerState: "idle",
    });
    if (!s.worker) throw new Error("Worker missing");
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await db.insert(artifacts).values({
      seq: 2,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "Worker changes",
      refData: { sha: "b".repeat(40), branch: "b2" },
    });
    const assignmentId = ulid();
    await db.insert(todos).values({
      id: assignmentId,
      taskId: s.taskId,
      seq: 1,
      kind: "assignment",
      targetType: "agent",
      targetAgentId: s.worker.id,
      createdByAgentId: coord.id,
      content: "Finish work",
    });
    await handleTaskQuiescence(db, s.taskId);
    expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(0);
    await db
      .update(todos)
      .set({ completed: true, completedAt: new Date(), resolution: "Done" })
      .where(eq(todos.id, assignmentId));
    await db.update(agents).set({ state: "working" }).where(eq(agents.id, s.worker.id));
    await handleTaskQuiescence(db, s.taskId);
    expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(0);
    await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.worker.id));
    vi.mocked(sendRuntimeCommand).mockClear();
    await handleTaskQuiescence(db, s.taskId);
    const notices = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
    expect(notices).toHaveLength(1);
    const nudgeText = (notices[0]?.payload as { text?: string } | undefined)?.text;
    expect(nudgeText).toContain("one-time reminder per follow-up cycle");
    expect(await findSystemInputs(db, s.taskId, "unsubmitted_result_nudge")).toHaveLength(0);
    const sends = () =>
      vi.mocked(sendRuntimeCommand).mock.calls.filter((call) => call[1].type === "SendInput");
    expect(sends()).toHaveLength(1);
    await handleTaskQuiescence(db, s.taskId);
    expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(1);
    expect(sends()).toHaveLength(1);
  });

  it("enters deliverable review from the canonical execute state", async () => {
    const s = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: false,
      coordinatorState: "idle",
    });
    await expect(ensureDeliverableReviewFixture(db, s.taskId)).resolves.toEqual({
      eligible: true,
      flippedToReview: true,
    });
    expect(await resolveTaskState(db, s.taskId)).toMatchObject({
      phase: "assess",
      assessMode: "deliverable",
    });
    expect(
      await readTaskStatus(
        db,
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.id,
      ),
    ).toBe("review");
  });
});

async function setRuntimeOnCoordinator(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  coordinatorId: number,
  accountId: string,
): Promise<typeof agents.$inferSelect> {
  const { runtimeId } = await createTestRuntime(db, { accountId });
  await connectTestRuntime(db, runtimeId, { session: registerStubRuntimeSocket(runtimeId) });
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(eq(agents.id, coordinatorId));
  const rows = await db.select().from(agents).where(eq(agents.id, coordinatorId)).limit(1);
  const coord = rows[0];
  if (!coord) throw new Error("coordinator missing after update");
  await seedRuntimeIdle(db, coord.taskId, coord.id);
  return coord;
}

async function findSystemInputs(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  kind: string,
) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
  return rows.filter((r) => {
    const p = r.payload as { type?: string; kind?: string };
    return p.type === "SystemInput" && p.kind === kind;
  });
}

async function enterFollowupCycle(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  coordinator: typeof agents.$inferSelect,
): Promise<{ cycle: number; closedEventId: string; reopenedEventId: string }> {
  const currentState = await resolveTaskState(db, taskId);
  if (!currentState) throw new Error("follow-up task state missing");
  return db.transaction(async (tx) => {
    const [projected] = await tx
      .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, taskId))
      .limit(1);
    if (!projected?.lastLifecycleEventId) throw new Error("task lifecycle pointer missing");
    const closed = await appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:nudge-close:${taskId}:${ulid()}`,
      previousLifecycleEventId: projected.lastLifecycleEventId,
      source: "user",
      payload: { type: "TaskCompleted", cycle: currentState.cycle, cause: "user" },
    });
    const obsolete = await appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:nudge-obsolete:${taskId}:${ulid()}`,
      previousLifecycleEventId: closed.event.id,
      source: "system",
      payload: {
        type: "TaskAssessmentStarted",
        cycle: currentState.cycle,
        resultId: null,
      },
    });
    const reopened = await appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:nudge-reopen:${taskId}:${ulid()}`,
      previousLifecycleEventId: obsolete.event.id,
      source: "user",
      payload: {
        type: "TaskReopened",
        previousCycle: currentState.cycle,
        cycle: currentState.cycle + 1,
      },
    });
    expect(closed.applied).toBe(true);
    expect(obsolete.applied).toBe(false);
    expect(reopened.applied).toBe(true);
    await tx.insert(taskFollowupCycleOwners).values({
      taskId,
      cycle: currentState.cycle + 1,
      agentId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
      branchName: coordinator.branchName,
      closedEventId: closed.event.id,
      reopenedEventId: reopened.event.id,
    });
    return {
      cycle: currentState.cycle + 1,
      closedEventId: closed.event.id,
      reopenedEventId: reopened.event.id,
    };
  });
}

async function enterDeliverableReview(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
): Promise<void> {
  await db
    .update(taskStates)
    .set({ phase: "execute", planGate: "none" })
    .where(eq(taskStates.taskId, taskId));
  const result = await ensureDeliverableReviewFixture(db, taskId);
  expect(result).toMatchObject({ eligible: true, flippedToReview: true });
}

/** Enter deliverable review through a submitted Result attempt. */
async function enterSubmittedReview(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
): Promise<{ resultId: string; attemptId: string }> {
  await db
    .update(taskStates)
    .set({ phase: "execute", planGate: "none" })
    .where(eq(taskStates.taskId, taskId));
  return seedSubmittedResult(db, taskId, "ready for review");
}

async function seedMergeablePreviewPr(db: TestDb, task: ScaffoldResult) {
  const sha = "a".repeat(40);
  const artifactId = ulid();
  const refData = await seedVerifiedCi(db, task.taskId, {
    headSha: sha,
    headBranch: "b1",
    providerTargetBranch: "main",
    providerId: "142",
    ci_tests: "success",
  });
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, task.taskId)),
    id: artifactId,
    taskId: task.taskId,
    agentId: task.coordinator.id,
    type: "pr",
    title: "Preview PR",
    prNumber: 42,
    prUrl: "https://github.com/o/r/pull/42",
    refData,
  });
  const { id, request } = await db.transaction(async (tx) => {
    const owner = await lockedCiTask(tx, task.taskId, sha);
    const request =
      owner && requestsFor(owner, sha, "main").find((r) => r.artifactId === artifactId);
    if (!request) throw new Error("Missing exact preview PR owner");
    const id = await armRequest(tx, request, true);
    if (!id) throw new Error("Missing preview PR poll");
    return { id, request };
  });
  const reply = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus").mockResolvedValue({
    id: request.requestId,
    number: request.number,
    state: "open",
    webUrl: request.url,
    headSha: request.sha,
    headBranch: request.branch,
    targetBranch: request.base,
    mergeable: true,
    mergeabilityState: "settled",
    sourceRepositoryId: request.repoId,
    targetRepositoryId: request.repoId,
    mergedAt: null,
    mergeCommitSha: null,
  });
  try {
    expect(await pollRequest(db, id)).toBe(true);
  } finally {
    reply.mockRestore();
  }
}

/**
 * The runtime's own `idle` report.
 *
 * `agents.state` alone is not evidence — delivery force-writes the column to
 * reach a live agent — so every nudge that keys on idleness also reads the
 * newest runtime-sourced `AgentStateChanged`.
 */
async function seedRuntimeIdle(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  agentId: number,
  newState: "idle" | "working" = "idle",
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

/** A commit artifact on the coordinator's own branch: the submission precondition. */
async function seedCoordinatorCommit(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  coordinatorId: number,
  branch: string,
  sha = "a".repeat(40),
): Promise<void> {
  await db.insert(artifacts).values({
    seq: 3,
    id: ulid(),
    taskId,
    agentId: coordinatorId,
    type: "commit",
    title: "work",
    refData: { branch, sha, message: "work" },
  });
}

describe("maybeFireWorkerWorkUnintegratedNudge", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it.each(["execute", "assess"] as const)(
    "reminds retained work only with the exact %s owner and integration gap",
    async (phase) => {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      await db.insert(artifacts).values({
        seq: 4,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "Unmerged change",
        refData: { sha: "c".repeat(40), branch: "worker" },
        createdAt: new Date("2026-01-01T00:00:00Z"),
      });
      await handleTaskQuiescence(db, s.taskId);
      expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(
        0,
      );
      if (phase === "execute") {
        await db.transaction((tx) => ensureTaskPlanCycleClaimTx(tx, s.taskId, 1, new Date()));
      }
      const submitPlan = async (revision: number) => {
        const id = ulid();
        await db.insert(plans).values({
          id,
          taskId: s.taskId,
          cycle: 1,
          revision,
          isCurrent: true,
          approvalStatus: "approved",
          content: "Integrate reviewed changes.",
        });
        return id;
      };
      const planId = phase === "execute" ? await submitPlan(1) : null;
      if (phase === "assess") await enterSubmittedReview(db, s.taskId);
      if (planId)
        vi.mocked(sendRuntimeCommand).mockRejectedValue(
          new CommandNotDispatchedError("runtime gone"),
        );
      await handleTaskQuiescence(db, s.taskId);
      const notices = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(notices).toHaveLength(1);
      const notice = notices[0]?.payload;
      expect(notice?.type === "SystemInput" ? notice.text : null).toContain(
        "per Plan or Result attempt",
      );
      if (planId) {
        const [queued] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coord.id));
        expect(queued?.dispatchGuard).toMatchObject({
          owner: { type: "worker_integration", subject: { type: "plan", planId } },
        });
        if (!queued) throw new Error("missing first Plan reminder");
        await db.update(plans).set({ isCurrent: false }).where(eq(plans.id, planId));
        await submitPlan(2);
        vi.mocked(sendRuntimeCommand).mockClear();
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
        await dispatchPendingInputsForAgent(db, coord.id);
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, queued.id)),
        ).toHaveLength(0);
        await handleTaskQuiescence(db, s.taskId);
        await handleTaskQuiescence(db, s.taskId);
        expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(
          2,
        );
      }
      for (const kind of [
        "unsubmitted_result_nudge",
        "workers_idle_unstopped_nudge",
        "ci_failure_unfixed_nudge",
      ]) {
        expect(await findSystemInputs(db, s.taskId, kind)).toHaveLength(0);
      }
    },
  );

  it("does not remind a retained Result owner when snapshot staleness outranks the gap", async () => {
    const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
    if (!s.worker) throw new Error("expected worker");
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await updateTaskPolicy(db, s.taskId, { kind: "collab" });
    const { attemptId } = await enterSubmittedReview(db, s.taskId);
    await db
      .update(resultAttempts)
      .set({ submittedAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(resultAttempts.id, attemptId));
    await db.insert(artifacts).values({
      seq: 5,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "Change after Result submission",
      refData: { sha: "a".repeat(40), branch: "worker" },
      createdAt: new Date("2026-01-01T01:00:00Z"),
    });

    expect(await loadWorkerIntegrationGap(db, s.taskId, coord.id)).toMatchObject({ count: 1 });
    expect(
      await resultAssessmentSafetyBlocker(db, {
        taskId: s.taskId,
        coordinatorAgentId: coord.id,
        attemptId,
      }),
    ).toBe("result_snapshot_stale");
    expect(
      await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord, { retainedReview: true }),
    ).toBe(false);
    expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(0);
  });

  it("re-arms only for the exact lifecycle-owned follow-up cycle", async () => {
    for (const mismatch of [
      "none",
      "wrong_closure",
      "wrong_reopen",
      "stale_cycle",
      "different_agent",
    ] as const) {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await db.insert(artifacts).values({
        seq: 6,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "unintegrated",
        refData: { sha: ulid(), branch: "worker", message: "unintegrated" },
      });
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(true);

      const followup = await enterFollowupCycle(db, s.taskId, coord);
      await db.insert(artifacts).values({
        seq: 7,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "follow-up work",
        refData: { sha: ulid(), branch: "worker", message: "follow-up work" },
      });
      if (mismatch === "wrong_closure") {
        const [created] = await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskCreated")))
          .limit(1);
        if (!created) throw new Error("task creation event missing");
        await db
          .update(taskFollowupCycleOwners)
          .set({ closedEventId: created.id })
          .where(
            and(
              eq(taskFollowupCycleOwners.taskId, s.taskId),
              eq(taskFollowupCycleOwners.cycle, followup.cycle),
            ),
          );
      } else if (mismatch === "wrong_reopen") {
        await db
          .update(taskFollowupCycleOwners)
          .set({ reopenedEventId: followup.closedEventId })
          .where(
            and(
              eq(taskFollowupCycleOwners.taskId, s.taskId),
              eq(taskFollowupCycleOwners.cycle, followup.cycle),
            ),
          );
      } else if (mismatch === "stale_cycle") {
        await db
          .delete(taskFollowupCycleOwners)
          .where(
            and(
              eq(taskFollowupCycleOwners.taskId, s.taskId),
              eq(taskFollowupCycleOwners.cycle, followup.cycle),
            ),
          );
        await db.insert(taskFollowupCycleOwners).values({
          taskId: s.taskId,
          cycle: followup.cycle + 1,
          agentId: coord.id,
          executionGeneration: coord.executionGeneration,
          branchName: coord.branchName,
          closedEventId: followup.closedEventId,
          reopenedEventId: followup.reopenedEventId,
        });
      } else if (mismatch === "different_agent") {
        await db
          .update(taskFollowupCycleOwners)
          .set({ agentId: s.worker.id })
          .where(
            and(
              eq(taskFollowupCycleOwners.taskId, s.taskId),
              eq(taskFollowupCycleOwners.cycle, followup.cycle),
            ),
          );
      }

      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(
        mismatch === "none",
      );
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);
      expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(
        mismatch === "none" ? 2 : 1,
      );
    }
  });

  it("ignores worker commits a previous cycle integrated once the task reopens on a new branch", async () => {
    const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
    if (!s.worker) throw new Error("expected worker");
    let coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    const cycleOneBranch = coord.branchName;
    for (const [sha, at] of [
      ["1".repeat(40), "2026-01-01T00:00:00Z"],
      ["2".repeat(40), "2026-01-01T00:01:00Z"],
    ] as const) {
      await db.insert(artifacts).values({
        seq: 8,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "worker",
        refData: { sha, branch: "worker", message: "worker" },
        createdAt: new Date(at),
      });
    }
    await db.insert(artifacts).values({
      seq: 9,
      id: ulid(),
      taskId: s.taskId,
      agentId: coord.id,
      type: "commit",
      title: "merge worker",
      refData: { sha: "3".repeat(40), branch: cycleOneBranch, message: "merge worker" },
      createdAt: new Date("2026-01-01T00:02:00Z"),
    });
    expect(await loadWorkerIntegrationGap(db, s.taskId, coord.id)).toBeNull();

    await enterFollowupCycle(db, s.taskId, coord);
    await db
      .update(agents)
      .set({ branchName: `${cycleOneBranch}-followup-2` })
      .where(eq(agents.id, coord.id));
    const [moved] = await db.select().from(agents).where(eq(agents.id, coord.id)).limit(1);
    if (!moved) throw new Error("coordinator missing after reopen");
    coord = moved;
    await seedRuntimeIdle(db, s.taskId, coord.id);

    expect(await loadWorkerIntegrationGap(db, s.taskId, coord.id)).toBeNull();
    expect(
      await resultAssessmentSafetyBlocker(db, { taskId: s.taskId, coordinatorAgentId: coord.id }),
    ).not.toBe("worker_work_unintegrated");
    expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);
    expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(0);

    // Work committed in the new cycle still earns the reminder.
    await db.insert(artifacts).values({
      seq: 10,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "follow-up",
      refData: { sha: "4".repeat(40), branch: "worker", message: "follow-up" },
    });
    expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(true);
    const [nudge] = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
    expect((nudge?.payload as { text?: string }).text).toContain(
      "1 worker has 1 commit on their own branches",
    );
  });

  it("counts workers and commits separately in the reminder", () => {
    const text = formatWorkerWorkUnintegratedNudge(2, 3, "a".repeat(40));
    expect(text).toContain("2 workers have 3 commits on their own branches");
  });

  it("does not reserve a receipt for a stale or non-idle coordinator", async () => {
    for (const scenario of [
      "working",
      "runtime-working",
      "no-runtime-idle",
      "shutdown",
      "dreaming",
      "stale-generation",
      "stale-incarnation",
    ] as const) {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!s.worker) throw new Error("Worker missing");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await db.insert(artifacts).values({
        seq: 11,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "Worker changes",
        refData: { sha: "b".repeat(40), branch: "b2" },
      });
      if (scenario === "working")
        await db.update(agents).set({ state: "working" }).where(eq(agents.id, coord.id));
      else if (scenario === "runtime-working")
        await seedRuntimeIdle(db, s.taskId, coord.id, "working");
      else if (scenario === "no-runtime-idle")
        await db
          .delete(events)
          .where(
            and(
              eq(events.agentId, coord.id),
              eq(events.eventType, "AgentStateChanged"),
              eq(events.source, "runtime"),
            ),
          );
      else if (scenario === "shutdown")
        await db
          .update(agents)
          .set({ shutdownRequestedAt: new Date() })
          .where(eq(agents.id, coord.id));
      else if (scenario === "dreaming")
        await db
          .update(agents)
          .set({ dreamingRequestedAt: new Date() })
          .where(eq(agents.id, coord.id));
      else if (scenario === "stale-generation")
        await db
          .update(agents)
          .set({ executionGeneration: coord.executionGeneration + 1 })
          .where(eq(agents.id, coord.id));
      else
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, coord.id));
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);
      expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(
        0,
      );
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    }
  });

  it("fires/does not fire across commit-timing, dedup, reopen, and concurrency scenarios", async () => {
    // --- variant: fires once when worker has a commit newer than coord's latest commit ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      // Worker commit at T2, no coord commit (so worker > coord trivially)
      const t2 = new Date("2026-01-01T00:01:00Z");
      await db.insert(artifacts).values({
        seq: 12,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "feat: bits",
        refData: { sha: "abc1234567890def", branch: "feat", message: "feat: bits" },
        createdAt: t2,
      });

      const fired1 = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired1).toBe(true);

      const sysInputs1 = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(sysInputs1).toHaveLength(1);
      const text = (sysInputs1[0]?.payload as { text?: string }).text ?? "";
      expect(text).toContain("haven't merged");
      expect(text).toContain("abc123456789");

      // The SystemInput receipt deduplicates the current follow-up cycle.
      const fired2 = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired2).toBe(false);
      const sysInputs2 = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(sysInputs2).toHaveLength(1);
    }

    // --- variant: does not fire when there are no worker commits at all ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      // Coord has a commit but no worker has committed
      await db.insert(artifacts).values({
        seq: 13,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "init",
        refData: { sha: "def", branch: "x", message: "init" },
      });

      const fired = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired).toBe(false);
    }

    // --- variant: does not fire when coord's latest commit is newer than worker's (integrated) ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      const t1 = new Date("2026-01-01T00:00:00Z");
      const t2 = new Date("2026-01-01T00:01:00Z");

      await db.insert(artifacts).values({
        seq: 14,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w",
        refData: { sha: "w1", branch: "w", message: "w" },
        createdAt: t1,
      });
      await db.insert(artifacts).values({
        seq: 15,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "merge w",
        refData: { sha: "c1", branch: "b1", message: "merge w" },
        createdAt: t2,
      });

      const fired = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired).toBe(false);
    }

    // --- variant: does not fire when runtime is not connected ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      await db.insert(artifacts).values({
        seq: 16,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w",
        refData: { sha: "w1", branch: "w", message: "w" },
      });

      await db
        .update(runtimes)
        .set({ connectionLeaseAt: null })
        .where(eq(runtimes.id, coord.runtimeId ?? ""));
      const fired = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired).toBe(false);
    }

    // --- variant: dedup resets after a follow-up reopen — nudge fires again on second cycle ---
    // Verify that the per-follow-up-cycle dedup scoping works: after a
    // completed→running reopen event is inserted, the nudge fires again
    // (the prior nudge event is now before the reopen anchor and ignored).
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      await db.insert(artifacts).values({
        seq: 17,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w",
        refData: { sha: "abc1234567890", branch: "w", message: "w" },
      });

      // First cycle: fires once
      const fired1 = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired1).toBe(true);
      // Second call in same cycle: dedup blocks it
      const fired2 = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired2).toBe(false);

      await enterFollowupCycle(db, s.taskId, coord);
      // Only work committed in the new cycle is the new cycle's to integrate.
      await db.insert(artifacts).values({
        seq: 18,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w2",
        refData: { sha: "def1234567890", branch: "w", message: "w2" },
      });

      // Second cycle after reopen: should fire again
      const fired3 = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired3).toBe(true);
      const sysInputs = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(sysInputs).toHaveLength(2);
    }

    // NOT a concurrency proof — PGlite serializes every transaction behind one
    // exclusive mutex, so these callers are queued, never interleaved, and the
    // unique receipt is never actually contended. What this pins is the
    // single-caller-at-a-time behaviour and the resulting row count. The real
    // lock contention proof belongs in the `*.postgres.test.ts` lane.
    // --- variant: concurrent callers → exactly one SystemInput receipt ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      await db.insert(artifacts).values({
        seq: 19,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w",
        refData: { sha: "w1", branch: "w", message: "w" },
      });

      const results = await Promise.all([
        maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord),
        maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord),
        maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord),
      ]);
      // Exactly one caller wins.
      expect(results.filter((r) => r)).toHaveLength(1);
      const sysInputs = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(sysInputs).toHaveLength(1);
    }
  });

  it("suppresses the nudge when coord has an open ask_user or ask_agent (and does not burn sendRuntimeCommand)", async () => {
    // --- variant: does not fire when coord has an open ask_user ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      // Unintegrated worker commit — would normally trip the nudge.
      await db.insert(artifacts).values({
        seq: 20,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w",
        refData: { sha: "abc1234567890", branch: "w", message: "w" },
      });

      // Open ask_user created by the coord.
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "do we ship?",
        createdByAgentId: coord.id,
        kind: "question",
        targetType: "user",
        targetUser: "joe",
        questions: [{ content: "do we ship?" }],
      });

      const fired = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired).toBe(false);

      const sysInputs = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(sysInputs).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    }

    // --- variant: does not fire when coord has an open ask_agent ---
    // Neither variant in this `it` ever calls sendRuntimeCommand, so the call
    // count is still 0 going into this one — no manual mock reset needed.
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

      await db.insert(artifacts).values({
        seq: 21,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "w",
        refData: { sha: "abc1234567890", branch: "w", message: "w" },
      });

      // Open ask_agent created by coord, targeting worker.
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "any progress?",
        createdByAgentId: coord.id,
        kind: "question",
        targetType: "agent",
        targetAgentId: s.worker.id,
      });

      const fired = await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord);
      expect(fired).toBe(false);

      const sysInputs = await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge");
      expect(sysInputs).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    }
  });
});

/** A second worker on the same task — the one a reminder is NOT about. */
async function insertSecondWorker(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  state: "idle" | "working",
): Promise<number> {
  const result = await db.execute(sql`
    INSERT INTO agents (
      task_id, runtime_id, role_id, state, agent_config,
      worktree_path, branch_name, wire_name, instance_index
    ) VALUES (
      ${s.taskId}, NULL, ${s.workerRoleId}, ${state},
      ${JSON.stringify({ type: "claude", model: "sonnet" })}::jsonb, '/w3', 'b3', 'worker_2', 2
    )
    RETURNING id
  `);
  const rows = (Array.isArray(result) ? result : result.rows) as { id: number }[];
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("second worker insert failed");
  return id;
}

describe("maybeFireWorkerWorkUnintegratedNudge and delegated work", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("waits on the workers whose commits are unintegrated, not on the task at large", async () => {
    // --- variant: the committing worker is still mid-turn ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "working" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await db.insert(artifacts).values({
        seq: 22,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "wip",
        refData: { sha: "1".repeat(40), branch: "feat", message: "wip" },
      });

      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);
      expect(await findSystemInputs(db, s.taskId, "worker_work_unintegrated_nudge")).toHaveLength(
        0,
      );

      // It goes idle; the work is now the coordinator's to integrate.
      await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.worker.id));
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(true);
    }

    // --- variant: idle, but still holding an open assignment ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await db.insert(artifacts).values({
        seq: 23,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "wip",
        refData: { sha: "2".repeat(40), branch: "feat", message: "wip" },
      });
      const assignmentId = ulid();
      await db.insert(todos).values({
        id: assignmentId,
        taskId: s.taskId,
        seq: 1,
        content: "finish the parser",
        createdByAgentId: coord.id,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: s.worker.id,
      });

      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);

      await db.update(todos).set({ completed: true }).where(eq(todos.id, assignmentId));
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(true);
    }

    // --- variant: the author disconnected still holding its assignment ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "unknown" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await db.insert(artifacts).values({
        seq: 24,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "wip",
        refData: { sha: "4".repeat(40), branch: "feat", message: "wip" },
      });
      const assignmentId = ulid();
      await db.insert(todos).values({
        id: assignmentId,
        taskId: s.taskId,
        seq: 1,
        content: "finish the parser",
        createdByAgentId: coord.id,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: s.worker.id,
      });

      // Dead or not, only its target can finish that todo, so the work is
      // still out of the coordinator's hands until retiring cancels it.
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);

      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, s.worker.id));
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(false);

      // Retiring cancels the todo; the gap is the coordinator's problem again.
      await db.update(todos).set({ completed: true }).where(eq(todos.id, assignmentId));
      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(true);
    }

    // --- variant: an unrelated worker is busy; the gap's author is not ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await insertSecondWorker(db, s, "working");
      await db.insert(artifacts).values({
        seq: 25,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.worker.id,
        type: "commit",
        title: "wip",
        refData: { sha: "3".repeat(40), branch: "feat", message: "wip" },
      });

      expect(await maybeFireWorkerWorkUnintegratedNudge(db, s.taskId, coord)).toBe(true);
    }
  });
});

describe("maybeFireWorkersIdleUnstoppedNudge", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("re-arms from the canonical assess transition rather than SystemAutoReview", async () => {
    const s = await scaffoldTask(db, {
      taskStatus: "running",
      coordinatorState: "idle",
      workerState: "idle",
    });
    await db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, s.taskId));
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    expect((await ensureDeliverableReviewFixture(db, s.taskId)).flippedToReview).toBe(true);
    expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(true);
    expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(false);

    expect(await resumeReviewForTest(db, s.taskId, { userId: s.userId, source: "user" })).toBe(
      true,
    );
    expect((await ensureDeliverableReviewFixture(db, s.taskId)).flippedToReview).toBe(true);
    expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(true);
    expect(await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge")).toHaveLength(2);
  });

  it("fires/dedups/re-arms/suppresses across episode, connectivity, and concurrency scenarios", async () => {
    // --- variant: fires once; dedup blocks a second call in the same review episode ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      // The caller says two; only one worker is actually idle. The wording
      // comes from the recount taken under the lock, so it says one.
      const fired1 = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 2);
      expect(fired1).toBe(true);
      const inputs1 = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs1).toHaveLength(1);
      const text = (inputs1[0]?.payload as { text?: string }).text ?? "";
      expect(text).toContain("1 worker is idle and was never stopped");
      expect(text).toContain("workers stop");

      const fired2 = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 2);
      expect(fired2).toBe(false);
      const inputs2 = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs2).toHaveLength(1);
    }

    // --- variant: re-arms after a fresh canonical assess episode ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      const fired1 = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1);
      expect(fired1).toBe(true);
      const fired2 = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1);
      expect(fired2).toBe(false);

      // A fresh canonical assess episode, not a legacy event, re-arms it.
      expect(await resumeReviewForTest(db, s.taskId, { userId: s.userId, source: "user" })).toBe(
        true,
      );
      await enterDeliverableReview(db, s.taskId);

      const fired3 = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1);
      expect(fired3).toBe(true);
      const inputs = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs).toHaveLength(2);
    }

    // --- variant: does not fire when runtime is not connected ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      await db
        .update(runtimes)
        .set({ connectionLeaseAt: null })
        .where(eq(runtimes.id, coord.runtimeId ?? ""));
      const fired = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1);
      expect(fired).toBe(false);
      const inputs = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs).toHaveLength(0);
    }

    // --- variant: does not fire when coord has an open ask_user ---
    // The two prior "fires" variants already called sendRuntimeCommand, so
    // reset its call count before asserting `not.toHaveBeenCalled()` here —
    // otherwise this would fail purely due to accumulated calls from earlier
    // variants in this merged `it`, not this variant's own behavior.
    vi.mocked(sendRuntimeCommand).mockClear();
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "ship it?",
        createdByAgentId: coord.id,
        kind: "question",
        targetType: "user",
        targetUser: "joe",
        questions: [{ content: "ship it?" }],
      });

      const fired = await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1);
      expect(fired).toBe(false);
      const inputs = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs).toHaveLength(0);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    }

    // NOT a concurrency proof — PGlite serializes every transaction behind one
    // exclusive mutex, so these callers are queued, never interleaved, and the
    // advisory lock is never actually contended. What this pins is the
    // single-caller-at-a-time behaviour and the resulting row count. The real
    // lock contention proof belongs in the `*.postgres.test.ts` lane.
    // --- variant: concurrent callers → exactly one SystemInput event row (advisory lock dedup) ---
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      const results = await Promise.all([
        maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1),
        maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1),
        maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1),
      ]);
      expect(results.filter((r) => r)).toHaveLength(1);
      const inputs = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs).toHaveLength(1);
    }
  });
});

describe("maybeFireWorkersIdleUnstoppedNudge and the locked count", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("writes nothing when the workers it would name are busy rather than idle", async () => {
    // Caller's own count is zero: there is nobody to stop, so not even the
    // dedup row is written and the episode stays armed for later.
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "working" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 0)).toBe(false);
      expect(await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge")).toHaveLength(0);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);

      // The worker finishes its turn and the same episode now fires.
      await db
        .update(agents)
        .set({ state: "idle" })
        .where(eq(agents.id, s.worker?.id ?? -1));
      expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(true);
    }

    // The caller counted an idle worker that has started working since: the
    // locked recount finds nobody, so nothing is written or misreported.
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "working" });
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await enterDeliverableReview(db, s.taskId);

      expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(false);
      expect(await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge")).toHaveLength(0);
    }
  });

  it("reports the locked count, not the caller's, when a worker picks up work in between", async () => {
    const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    // Two live workers, one of them already back at work: the caller's count
    // of 2 is stale by the time the nudge takes the task row.
    await insertSecondWorker(db, s, "working");
    await enterDeliverableReview(db, s.taskId);

    expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 2)).toBe(true);
    const inputs = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
    expect(inputs).toHaveLength(1);
    const text = (inputs[0]?.payload as { text?: string }).text ?? "";
    expect(text).toContain("1 worker is idle and was never stopped");
    expect(text).not.toContain("2 workers");
  });

  it("never names a stopped, dreaming or validator agent, even on a stale positive caller count", async () => {
    // Each marker on its own: the only idle worker is one the coordinator
    // already stopped, or one queued for / running its dream. The caller
    // claims one idle worker; the locked list finds nobody.
    const markers = [
      { shutdownRequestedAt: new Date() },
      { dreamingQueuedAt: new Date() },
      { dreamingRequestedAt: new Date() },
    ];
    for (const marker of markers) {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await db.update(agents).set(marker).where(eq(agents.id, s.worker.id));
      await enterDeliverableReview(db, s.taskId);

      expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(false);
      expect(await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge")).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    }

    // An unstopped idle worker beside a stopped one and an idle validator:
    // only the unstopped worker is counted and named.
    {
      const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
      if (!s.worker) throw new Error("expected worker");
      const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      const stoppedId = await insertSecondWorker(db, s, "idle");
      await db
        .update(agents)
        .set({ shutdownRequestedAt: new Date() })
        .where(eq(agents.id, stoppedId));
      const { validators } = await createValidatorTopology(db, s, { count: 1, state: "idle" });
      await enterDeliverableReview(db, s.taskId);

      expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 3)).toBe(true);
      const inputs = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
      expect(inputs).toHaveLength(1);
      const text = (inputs[0]?.payload as { text?: string }).text ?? "";
      expect(text).toContain("1 worker is idle and was never stopped");
      expect(text).toContain(`- \`${s.worker.wireName}\``);
      expect(text).not.toContain("worker_2");
      expect(text).not.toContain(validators[0]?.agent.wireName ?? "missing validator");
    }
  });
});

function orchestrationCaller(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  return taskOrchestrationRouter.createCaller(taskActionsContext(db, s.userId, s.accountId));
}

async function toggleRunDevServer(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  runDevServer: boolean,
): Promise<void> {
  await orchestrationCaller(db, s).setRunDevServer({
    projectId: s.projectId,
    taskId: s.taskId,
    runDevServer,
  });
}

async function pendingPreviewNudges(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        eq(pendingAgentInputs.kind, "run_dev_server_nudge"),
      ),
    );
}

/** Park a review or execute task through the dormancy seam. */
async function parkTask(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  coordinatorId: number,
): Promise<void> {
  const anchor = new Date("2026-09-05T12:00:00Z");
  await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, taskId));
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorId));
  if (!coordinator) throw new Error("coordinator missing before park");
  expect(
    await applyDormancyPark(db, {
      taskId,
      now: new Date("2026-09-05T12:01:00Z"),
      anchor,
      agents: [coordinator],
    }),
  ).toMatchObject({ parked: true });
}

describe("run-dev-server nudge", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("nudges a review-ready Manager with conversation retention when the review notification is claimed", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await updateTaskPolicy(db, s.taskId, { kind: "manager", runDevServer: true });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    expect(task?.executionPolicy.retention).toBe("conversation");
    expect(task?.deliveryCode).toBe("required");
    await enterSubmittedReview(db, s.taskId);
    const state = await resolveTaskState(db, s.taskId);
    if (!state) throw new Error("missing Manager review state");
    await seedMergeablePreviewPr(db, s);
    const now = new Date(state.phaseChangedAt.getTime() + REVIEW_RELEASE_GRACE_MS + 1);

    vi.mocked(sendRuntimeCommand).mockClear();
    expect(await maybeNotifyTaskReview(db, s.taskId, now)).toBe(true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalled();
    expect(await maybeNotifyTaskReview(db, s.taskId, now)).toBe(false);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
  });

  it("does not nudge with the review notification when Run dev server is off", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await updateTaskPolicy(db, s.taskId, { kind: "manager" });
    await enterSubmittedReview(db, s.taskId);
    const state = await resolveTaskState(db, s.taskId);
    if (!state) throw new Error("missing review state");
    await seedMergeablePreviewPr(db, s);
    const now = new Date(state.phaseChangedAt.getTime() + REVIEW_RELEASE_GRACE_MS + 1);

    expect(await maybeNotifyTaskReview(db, s.taskId, now)).toBe(true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(0);
    expect(await pendingPreviewNudges(db, s.taskId)).toHaveLength(0);
  });

  it.each(["provider", "PAT host"] as const)(
    "excludes a retained %s from preview nudges",
    async (shape) => {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
      await updateTaskPolicy(db, s.taskId, { kind: "manager" });
      const [manager] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!manager) throw new Error("Manager fixture missing");
      await updateTaskPolicy(db, s.taskId, {
        ...(shape === "provider" ? { kind: "regular" as const } : { workflowId: null }),
        executionPolicy: manager.executionPolicy,
      });
      await enterSubmittedReview(db, s.taskId);
      await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));

      const handle = await db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, s.taskId)).for("update");
        return admitRunDevServerNudge(tx, s.taskId);
      });
      expect(handle).toBeNull();
      expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(0);
    },
  );

  it("queues the toggle's nudge for a parked review on the retiring incarnation and wakes the review", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    const coordinator = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    const result = await seedSubmittedResult(db, s.taskId, "ready for dormant review");
    const [reviewProjection] = await db
      .select({ head: taskStates.lastLifecycleEventId, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId));
    if (!reviewProjection?.head) throw new Error("review lifecycle head missing");
    await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:dormant-review-anchor:${s.taskId}`,
        previousLifecycleEventId: reviewProjection.head,
        source: "runtime",
        payload: {
          type: "TaskAssessmentStarted",
          cycle: reviewProjection.cycle,
          resultId: result.resultId,
        },
      }),
    );
    await parkTask(db, s.taskId, coordinator.id);

    vi.mocked(sendRuntimeCommand).mockClear();
    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
    const [pending] = await pendingPreviewNudges(db, s.taskId);
    expect(pending).toMatchObject({
      targetAgentId: coordinator.id,
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    });
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    const wakeOwners = (
      await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "db_repair")))
    ).filter((effect) => JSON.stringify(effect.payload).includes("conversation_wake:"));
    expect(wakeOwners).toEqual([
      expect.objectContaining({ conversationWakeRequiresPendingInput: true }),
    ]);
  });

  it("does not nudge an execute-parked task", async () => {
    const s = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "idle",
    });
    const coordinator = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await parkTask(db, s.taskId, coordinator.id);

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(0);
    expect(await pendingPreviewNudges(db, s.taskId)).toHaveLength(0);
  });

  it("does not nudge when the coordinator's dev server already runs", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await enterSubmittedReview(db, s.taskId);
    await db
      .update(agents)
      .set({ devServerUrl: "https://preview.example" })
      .where(eq(agents.id, s.coordinator.id));
    vi.mocked(sendRuntimeCommand).mockClear();

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(0);
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
  });

  it("nudges once per off→on transition of the toggle", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await enterSubmittedReview(db, s.taskId);
    vi.mocked(sendRuntimeCommand).mockClear();

    await toggleRunDevServer(db, s, true);
    const first = await findSystemInputs(db, s.taskId, "run_dev_server_nudge");
    expect(first).toHaveLength(1);
    const text = (first[0]?.payload as { text?: string }).text ?? "";
    expect(text).toContain("run_dev_server");
    expect(text).toContain("leave it running");
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalled();

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);

    await toggleRunDevServer(db, s, false);
    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(2);
  });

  it("delivers the toggle's nudge to a working coordinator through the normal path", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await enterSubmittedReview(db, s.taskId);
    await db.update(agents).set({ state: "working" }).where(eq(agents.id, s.coordinator.id));
    vi.mocked(sendRuntimeCommand).mockClear();

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalled();
  });

  it("queues the nudge when the runtime is gone and withdraws it when preview is turned off", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    const coordinator = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await enterSubmittedReview(db, s.taskId);
    vi.mocked(sendRuntimeCommand).mockRejectedValue(new CommandNotDispatchedError("runtime gone"));

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
    expect(await pendingPreviewNudges(db, s.taskId)).toEqual([
      expect.objectContaining({ dispatchClaimedAt: null, sentSpawnIncarnationId: null }),
    ]);

    await toggleRunDevServer(db, s, false);
    expect(await pendingPreviewNudges(db, s.taskId)).toHaveLength(0);
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    await dispatchPendingInputsForAgent(db, coordinator.id);
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
  });

  it("nudges a review with no submitted attempt", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await enterDeliverableReview(db, s.taskId);

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
  });

  it("does not nudge outside a Result review", async () => {
    const s = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "idle",
    });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(0);
  });
});

async function openLiveResultRound(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  owner: { resultId: string; attemptId: string },
) {
  const topology = await createValidatorTopology(db, s, { count: 1, state: "unknown" });
  const validator = topology.validators[0];
  if (!validator) throw new Error("missing validator");
  const round = await openRound(db, {
    target: { kind: "result", taskId: s.taskId, ...owner },
    requester: { kind: "system", validatorOwnerTaskId: s.taskId },
    passes: [{ roleSlug: validator.roleName, assignment: "Review the Result." }],
  });
  const validationId = round.validations[0]?.validationId;
  if (!validationId) throw new Error("missing validation pass");
  return { round, validationId };
}

describe("review nudges and Result validation", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("admits the toggle's nudge while a Result round is live", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    const owner = await enterSubmittedReview(db, s.taskId);
    await openLiveResultRound(db, s, owner);

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
  });

  it("admits the toggle's nudge while the coordinator review dream is owed", async () => {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await db.insert(artifacts).values({
      seq: 26,
      id: ulid(),
      taskId: s.taskId,
      agentId: coord.id,
      type: "commit",
      title: "work",
      refData: { branch: coord.branchName, sha: "a".repeat(40), message: "work" },
      createdAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    const owner = await enterSubmittedReview(db, s.taskId);
    expect(
      await resultAssessmentSafetyBlocker(db, {
        taskId: s.taskId,
        coordinatorAgentId: coord.id,
        attemptId: owner.attemptId,
      }),
    ).not.toBeNull();

    await toggleRunDevServer(db, s, true);
    expect(await findSystemInputs(db, s.taskId, "run_dev_server_nudge")).toHaveLength(1);
  });

  it("keys the workers-idle nudge on the current attempt across round settlement", async () => {
    const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    const owner = await enterSubmittedReview(db, s.taskId);
    const { validationId } = await openLiveResultRound(db, s, owner);

    expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(true);
    await settleRoundIfTerminal(db, {
      validationId,
      status: "completed",
      summary: "Validation complete. No findings.",
    });
    expect(await maybeFireWorkersIdleUnstoppedNudge(db, s.taskId, coord, 1)).toBe(false);
    const nudges = await findSystemInputs(db, s.taskId, "workers_idle_unstopped_nudge");
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.dedupeKey).toContain(`:${owner.attemptId}:`);
  });
});

describe("handleTaskQuiescence integration", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("fires the unsubmitted-Result nudge for an idle execute-phase coordinator with a commit", async () => {
    const { handleTaskQuiescence } = await import("@/server/engine/review");
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await seedRuntimeIdle(db, s.taskId, coord.id);
    await seedCoordinatorCommit(db, s.taskId, coord.id, coord.branchName);

    await handleTaskQuiescence(db, s.taskId);

    const sysInputs = await findSystemInputs(db, s.taskId, "unsubmitted_result_nudge");
    expect(sysInputs).toHaveLength(1);
    const text = (sysInputs[0]?.payload as { text?: string }).text ?? "";
    expect(text).toContain("without submitting a Result");
    expect(text).toContain("pushes your branch");
    const stateRows = await db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId))
      .limit(1);
    expect(stateRows[0]).toEqual({ phase: "execute" });
  });

  it("still nudges on a repo-less project, and mentions no branch", async () => {
    const { handleTaskQuiescence } = await import("@/server/engine/review");
    const s = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "idle",
      repository: false,
    });
    await updateTaskPolicy(db, s.taskId, { resultRequirement: "required" });
    const coord = await setRuntimeOnCoordinator(db, s.coordinator.id, s.accountId);
    await seedRuntimeIdle(db, s.taskId, coord.id);
    // An itemless primary has no repository evidence to gate on: there is no
    // branch to commit to, so the reminder is owed the moment it goes idle.
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(state?.phase).toBe("execute");
    await handleTaskQuiescence(db, s.taskId, { propagateErrors: true });

    const sysInputs = await findSystemInputs(db, s.taskId, "unsubmitted_result_nudge");
    expect(sysInputs).toHaveLength(1);
    const text = (sysInputs[0]?.payload as { text?: string }).text ?? "";
    expect(text).toContain("no repository");
    expect(text).not.toContain("branch");
  });
});
