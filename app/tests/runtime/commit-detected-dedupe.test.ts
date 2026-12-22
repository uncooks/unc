import { spendCoordinatorReviewDream, updateTaskPolicy } from "../helpers/fixtures";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
/**
 * One commit, one row on the task — no matter how many agents report it.
 *
 * A coordinator integrating a worker branch re-reports every commit the
 * worker's own monitor already reported, under identical shas. Left alone that
 * puts a second artifact and a second `ArtifactCreated` row on the task for
 * work the transcript already showed.
 *
 * This lane proves the read that catches it. The concurrent task-row
 * serialization lives in `tests/concurrency/commit-artifact-dedupe.postgres.test.ts`.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { WebSocket } from "ws";
import { TEST_CONNECTION_ID, testSignalContext } from "../helpers/runtime-signal";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import { latestWorktreeChangedFromUiEvents } from "@/lib/working-activity-from-ui-events";
import { parseCommitRefData } from "@/lib/commit-artifact";
import type { PGlite } from "@electric-sql/pglite";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  resultAttempts,
  resultItems,
  roles,
  runtimeSignalReceipts,
  runtimes,
  taskResults,
  taskStates,
  taskEffects,
  tasks,
  todos,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { invalidateCurrentRepositoryResult } from "@/server/runtime/signals/lifecycle";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { resetTaskStateStoreForTests } from "@/server/process-task-entity-store";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { completeValidationPass } from "@/server/engine/validation";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

const STREAM_EPOCH = "00000000-0000-4000-8000-000000000647";
let nextStateSequence = 10;

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return socket as unknown as WebSocket;
}

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual);
});

function fakeCtx(runtimeId: string, signalId = crypto.randomUUID()): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    signalId,
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called here");
    },
  });
}

async function installStateStream(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  runtimeId: string,
) {
  await db
    .update(runtimes)
    .set({
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: STREAM_EPOCH, sequence: 10 });
}

async function seedExecuteTaskLifecycle(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
) {
  const [state] = await db
    .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!state?.lastLifecycleEventId) throw new Error("task lifecycle baseline missing");
  const planning = await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test-task-lifecycle:${taskId}:planning`,
      previousLifecycleEventId: state.lastLifecycleEventId,
      source: "system",
      payload: { type: "TaskPlanningStarted", cycle: 1 },
    }),
  );
  await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test-task-lifecycle:${taskId}:execute`,
      previousLifecycleEventId: planning.event.id,
      source: "system",
      payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
    }),
  );
}

function commitDetected(
  agentId: number,
  spawnIncarnationId: string,
  sha: string,
  message: string,
): Extract<RuntimeSignal, { type: "CommitDetected" }> {
  return {
    type: "CommitDetected",
    agentId: String(agentId),
    executionGeneration: 0,
    spawnIncarnationId,
    sha,
    branch: "unc/t-1/coordinator",
    message,
    changedFiles: [],
    streamEpoch: STREAM_EPOCH,
    stateSequence: ++nextStateSequence,
    observedAt: new Date().toISOString(),
  };
}

/**
 * The fence an attempt freezes at submission. `runtime` is the source the
 * `WorktreeStatus` probe supplies; `control_plane` is the fallback.
 */
function runtimeFence(
  runtimeId: string,
  highWater: number,
  source: "runtime" | "control_plane" = "runtime",
) {
  return { source, runtimeId, streamEpoch: STREAM_EPOCH, stateSequenceHighWater: highWater };
}

function worktreeChanged(
  agentId: number,
  spawnIncarnationId: string,
  observed: { assignedBranch?: string; assignedBranchHead?: string; dirty?: boolean },
): Extract<RuntimeSignal, { type: "WorktreeChanged" }> {
  return {
    type: "WorktreeChanged",
    agentId: String(agentId),
    executionGeneration: 0,
    spawnIncarnationId,
    dirty: observed.dirty ?? false,
    changedFiles: observed.dirty
      ? [{ path: "src/dirty.ts", kind: "modified", additions: 1, deletions: 0 }]
      : [],
    uncommittedOnly: true,
    streamEpoch: STREAM_EPOCH,
    stateSequence: ++nextStateSequence,
    observedAt: new Date().toISOString(),
    ...(observed.assignedBranch ? { assignedBranch: observed.assignedBranch } : {}),
    ...(observed.assignedBranchHead ? { assignedBranchHead: observed.assignedBranchHead } : {}),
  };
}

let pglite: PGlite | undefined;

/** Opens this case's database; `afterEach` destroys it. */
async function openDb() {
  const created = await createTestDatabase();
  pglite = created.pglite;
  return created.db;
}

afterEach(async () => {
  await destroyTestDatabase(pglite);
  pglite = undefined;
});

beforeEach(() => {
  nextStateSequence = 10;
  resetRuntimeConnectionsForTests();
  resetTaskStateStoreForTests();
  resetUiHubForTests();
  vi.clearAllMocks();
});

describe("CommitDetected → commit artifact dedupe", () => {
  it("cancels the exact validation owners before a fresh repository Result is admitted", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    // A fresh lease keeps it placeable, so the replacement Result's round can
    // birth its validator instance.
    await db
      .update(runtimes)
      .set({
        status: "connected",
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    const { taskId, projectId, coordinatorAgentId, workerAgentId } =
      await seedWorkflowWithTwoAgents(db, {
        freezeGitExecution: true,
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
    await seedExecuteTaskLifecycle(db, taskId);
    // The task's account owns the runtime, so a validator born for it may run there.
    const [project] = await db
      .select({ accountId: projects.accountId })
      .from(projects)
      .where(eq(projects.id, projectId));
    await db
      .update(runtimes)
      .set({ accountId: project?.accountId ?? accountId })
      .where(eq(runtimes.id, runtimeId));
    await db.update(projects).set({ slug: "repo-invalidation" }).where(eq(projects.id, projectId));
    const [coordinator] = await db
      .select({ incarnation: agents.turnIncarnationId, roleId: agents.roleId })
      .from(agents)
      .where(eq(agents.id, coordinatorAgentId));
    const [worker] = await db
      .select({ roleId: agents.roleId })
      .from(agents)
      .where(eq(agents.id, workerAgentId));
    if (!coordinator?.incarnation || !worker?.roleId) throw new Error("missing process identity");
    await db.update(roles).set({ isValidator: true }).where(eq(roles.id, worker.roleId));
    await db
      .update(agents)
      .set({
        branchName: "unc/t-1/coordinator",
        state: "working",
        pid: 600,
        sessionId: "coordinator-result-session",
      })
      .where(eq(agents.id, coordinatorAgentId));
    await db
      .update(agents)
      .set({ state: "working", pid: 601, sessionId: "validator-old-session" })
      .where(eq(agents.id, workerAgentId));
    await updateTaskPolicy(db, taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "light",
    });

    const frozenSha = "4".repeat(40);
    const frozenArtifactId = ulid();
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, taskId)),
      id: frozenArtifactId,
      taskId,
      agentId: coordinatorAgentId,
      type: "commit",
      title: "Frozen repository head",
      refData: { sha: frozenSha, branch: "unc/t-1/coordinator", message: "Frozen head" },
    });
    await spendCoordinatorReviewDream(db, { coordinator: { id: coordinatorAgentId } });
    const submitted = await commitResultSubmission(db, {
      taskId,
      projectId,
      coordinatorAgentId,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "repository-result-before-move", summary: "Review A", include: [] },
      repository: {
        kind: "repository_snapshot",
        sourceArtifactId: frozenArtifactId,
        branch: "unc/t-1/coordinator",
        headSha: frozenSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: null,
        runtimeStreamBarrier: runtimeFence(runtimeId, 10),
      },
    });
    const [oldRound] = await db
      .select()
      .from(validationRounds)
      .where(eq(validationRounds.attemptId, submitted.attemptId));
    const [oldPass] = await db
      .select()
      .from(validations)
      .where(eq(validations.roundId, oldRound?.id ?? ""));
    if (!oldRound || !oldPass?.assignmentTodoId || !oldPass.validatorAgentId)
      throw new Error("active validation missing");
    const [validator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, oldPass.validatorAgentId));
    if (!validator) throw new Error("assigned validator missing");
    expect(validator.executionRepo).toMatchObject({
      kind: "git",
      projectId,
      verifiedOwner: { provider: "github", repositoryId: "123" },
    });
    await db.insert(pendingAgentInputs).values({
      id: "unrelated-result-input",
      taskId,
      targetAgentId: coordinatorAgentId,
      payload: "Keep this unrelated input",
      kind: "review_notice",
      notificationId: "unrelated-result-input",
    });

    const movedSha = "5".repeat(40);
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinator.incarnation, movedSha, "Move assigned ref"),
      fakeCtx(runtimeId),
    );

    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId)))[0],
    ).toMatchObject({ state: "invalidated" });
    expect(
      (await db.select().from(validationRounds).where(eq(validationRounds.id, oldRound.id)))[0],
    ).toMatchObject({ status: "cancelled" });
    expect(
      (await db.select().from(validations).where(eq(validations.id, oldPass.id)))[0],
    ).toMatchObject({ status: "cancelled", reservedRuntimeId: null });
    expect(
      (await db.select().from(todos).where(eq(todos.id, oldPass.assignmentTodoId)))[0],
    ).toMatchObject({ completed: true });
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `validation:${oldPass.id}:assignment`)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, "unrelated-result-input")),
    ).toHaveLength(1);
    await expect(
      completeValidationPass(db, {
        validationId: oldPass.id,
        todoId: oldPass.assignmentTodoId,
        summary: "Late validator completion",
        senderAgentId: validator.id,
        senderWire: validator.wireName,
        commandId: "late-completion-after-result-move",
      }),
    ).rejects.toThrow(/already cancelled|no longer open/);

    const [movedArtifact] = await db
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, taskId),
          eq(artifacts.type, "commit"),
          eq(artifacts.agentId, coordinatorAgentId),
        ),
      )
      .orderBy(sql`${artifacts.createdAt} desc`, sql`${artifacts.id} desc`)
      .limit(1);
    if (!movedArtifact) throw new Error("moved artifact missing");
    const replacement = await commitResultSubmission(db, {
      taskId,
      projectId,
      coordinatorAgentId,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "repository-result-after-move", summary: "Review B", include: [] },
      repository: {
        kind: "repository_snapshot",
        sourceArtifactId: movedArtifact.id,
        branch: "unc/t-1/coordinator",
        headSha: movedSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: null,
        runtimeStreamBarrier: runtimeFence(runtimeId, 20),
      },
    });
    const [freshRound] = await db
      .select()
      .from(validationRounds)
      .where(eq(validationRounds.attemptId, replacement.attemptId));
    expect(freshRound).toMatchObject({ status: "running" });

    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinator.incarnation, movedSha, "Same assigned ref"),
      fakeCtx(runtimeId),
    );
    await handleRuntimeSignal(
      {
        ...commitDetected(
          coordinatorAgentId,
          coordinator.incarnation,
          "6".repeat(40),
          "Other branch",
        ),
        branch: "unc/t-1/detour",
      },
      fakeCtx(runtimeId),
    );
    await db.transaction((tx) =>
      invalidateCurrentRepositoryResult(tx, {
        taskId,
        runtimeId,
        signalId: crypto.randomUUID(),
        agentId: coordinatorAgentId,
        streamEpoch: STREAM_EPOCH,
        stateSequence: 20,
        observed: { branch: "unc/t-1/coordinator", headSha: "7".repeat(40) },
      }),
    );
    expect(
      (
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, replacement.attemptId))
      )[0],
    ).toMatchObject({ state: "submitted" });
    expect(
      (
        await db
          .select()
          .from(validationRounds)
          .where(eq(validationRounds.id, freshRound?.id ?? ""))
      )[0],
    ).toMatchObject({ status: "running" });
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, "unrelated-result-input")),
    ).toHaveLength(1);
  });

  it("keeps one artifact and one transcript row when two agents report the same sha", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, coordinatorAgentId, workerAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    const seededAgents = await db
      .select({ id: agents.id, incarnation: agents.turnIncarnationId })
      .from(agents)
      .where(eq(agents.taskId, taskId));
    const coordinatorIncarnation = seededAgents.find(
      (row) => row.id === coordinatorAgentId,
    )?.incarnation;
    const workerIncarnation = seededAgents.find((row) => row.id === workerAgentId)?.incarnation;
    if (!coordinatorIncarnation || !workerIncarnation) throw new Error("missing process identity");

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const sha = "a".repeat(40);
    await handleRuntimeSignal(
      commitDetected(workerAgentId, workerIncarnation, sha, "worker work"),
      fakeCtx(runtimeId),
    );
    // The same commit arriving on the coordinator's branch after an integration
    // merge. Different agent, different message, same commit.
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinatorIncarnation, sha, "worker work"),
      fakeCtx(runtimeId),
    );

    const rows = await db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "commit")));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.agentId).toBe(workerAgentId);

    const created = (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (e) => e.eventType === "ArtifactCreated",
    );
    expect(created).toHaveLength(1);

    // Each process observation remains in the lifecycle journal even though
    // the artifact projection deduplicates the shared commit.
    const detected = (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (e) => e.eventType === "CommitDetected",
    );
    expect(detected).toHaveLength(2);
  });

  it("still records a genuinely different commit from the same agent", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    const [seededCoordinator] = await db
      .select({ incarnation: agents.turnIncarnationId })
      .from(agents)
      .where(eq(agents.id, coordinatorAgentId));
    const coordinatorIncarnation = seededCoordinator?.incarnation;
    if (!coordinatorIncarnation) throw new Error("missing process identity");

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinatorIncarnation, "b".repeat(40), "first"),
      fakeCtx(runtimeId),
    );
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinatorIncarnation, "c".repeat(40), "second"),
      fakeCtx(runtimeId),
    );

    const rows = await db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "commit")));
    expect(rows).toHaveLength(2);
  });

  it("stores the patch-id as the row's align key, and nothing when the frame omits it", async () => {
    const db = await openDb();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: crypto.randomUUID(),
    });
    await installStateStream(db, runtimeId);
    const { taskId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    const [seeded] = await db
      .select({ incarnation: agents.turnIncarnationId })
      .from(agents)
      .where(eq(agents.id, coordinatorAgentId))
      .limit(1);
    if (!seeded?.incarnation) throw new Error("missing process identity");

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const withKey = {
      ...commitDetected(coordinatorAgentId, seeded.incarnation, "a".repeat(40), "keyed"),
      patchId: "b".repeat(40),
    };
    await handleRuntimeSignal(withKey, fakeCtx(runtimeId));
    // A runtime that predates the field. The row simply has no key and falls
    // back to its message when a reconcile aligns it.
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, seeded.incarnation, "c".repeat(40), "legacy"),
      fakeCtx(runtimeId),
    );

    const stored = await db
      .select({ refData: artifacts.refData })
      .from(artifacts)
      .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "commit")))
      .orderBy(artifacts.createdAt, artifacts.id);
    const keys = stored.map((row) => parseCommitRefData(row.refData)?.alignKey);
    expect(keys).toEqual(["b".repeat(40), undefined]);
  });

  it("keeps lifecycle commit evidence bounded while the artifact retains the diff", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
    if (!coordinator?.turnIncarnationId) throw new Error("missing process identity");
    const changedFile = {
      path: "src/large.ts",
      diff: "x".repeat(100_000),
      kind: "modified" as const,
      additions: 1,
      deletions: 0,
    };
    const signal = {
      ...commitDetected(
        coordinatorAgentId,
        coordinator.turnIncarnationId,
        "9".repeat(40),
        "large diff",
      ),
      changedFiles: [changedFile],
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(signal, fakeCtx(runtimeId));

    const lifecycle = (await db.select().from(events).where(eq(events.taskId, taskId))).find(
      (event) => event.eventType === "CommitDetected",
    );
    const [artifact] = await db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "commit")));
    expect(lifecycle?.payload).toMatchObject({
      changedFileCount: 1,
      observedAt: signal.observedAt,
    });
    expect(lifecycle?.payload).not.toHaveProperty("changedFiles");
    expect(artifact?.refData).toMatchObject({ changedFiles: [changedFile] });
  });

  it("checks supporting repository snapshots instead of stopping at the primary", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, projectId, coordinatorAgentId, workerAgentId } =
      await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
    await seedExecuteTaskLifecycle(db, taskId);
    const [coordinator] = await db
      .select({ incarnation: agents.turnIncarnationId })
      .from(agents)
      .where(eq(agents.id, coordinatorAgentId));
    if (!coordinator?.incarnation) throw new Error("missing process identity");
    await db
      .update(agents)
      .set({ state: "working", pid: 777 })
      .where(eq(agents.id, coordinatorAgentId));
    await db
      .update(agents)
      .set({
        state: "errored",
        pid: 778,
        retryNotBefore: new Date(Date.now() + 60_000),
        retryReason: "quota_exceeded",
      })
      .where(eq(agents.id, workerAgentId));
    const resultId = ulid();
    const attemptId = ulid();
    const frozenHead = "d".repeat(40);
    await db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(db, taskId)),
      id: ulid(),
      taskId,
      agentId: coordinatorAgentId,
      type: "commit",
      title: "Frozen head",
      refData: { sha: frozenHead, branch: "unc/t-1/coordinator", message: "Frozen head" },
    });
    await db.insert(taskResults).values({
      id: resultId,
      projectId,
      taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId,
      commandId: `test-result:${attemptId}`,
      summary: "Frozen repository Result",
      requestHash: "f".repeat(64),
      validationRequired: false,
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/coordinator",
        headSha: frozenHead,
        runtimeStreamBarrier: runtimeFence(runtimeId, 99),
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/coordinator",
      snapshotHeadSha: frozenHead,
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));
    await db
      .update(taskStates)
      .set({
        phase: "assess",
        assessMode: "deliverable",
      })
      .where(eq(taskStates.taskId, taskId));

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinator.incarnation, frozenHead, "same head"),
      fakeCtx(runtimeId, crypto.randomUUID()),
    );
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state,
    ).toBe("submitted");

    const supportingItemId = ulid();
    const otherRuntimeId = crypto.randomUUID();
    await db.insert(resultItems).values({
      id: supportingItemId,
      projectId,
      attemptId,
      position: 1,
      registeredType: "repository_snapshot",
      role: "supporting",
      title: "Supporting repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/worker",
        headSha: "c".repeat(40),
        runtimeStreamBarrier: runtimeFence(runtimeId, 10),
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/worker",
      snapshotHeadSha: "c".repeat(40),
    });

    // The supporting item names ANOTHER branch, so a commit on the coordinator's
    // branch at the frozen head contradicts neither item.
    await handleRuntimeSignal(
      commitDetected(coordinatorAgentId, coordinator.incarnation, frozenHead, "same head"),
      fakeCtx(runtimeId, crypto.randomUUID()),
    );
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state,
    ).toBe("submitted");
    expect(supportingItemId).toBeDefined();
    expect(otherRuntimeId).toBeDefined();

    // Now a commit on the SUPPORTING item's branch, at a sha it did not freeze.
    // The primary is untouched and would not match; the rule has to keep
    // walking past it rather than stopping at position 0.
    await handleRuntimeSignal(
      {
        ...commitDetected(coordinatorAgentId, coordinator.incarnation, "e".repeat(40), "support"),
        branch: "unc/t-1/worker",
      },
      fakeCtx(runtimeId, crypto.randomUUID()),
    );
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state,
    ).toBe("invalidated");
    expect(
      (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
        (event) => event.eventType === "ResultInvalidated",
      ),
    ).toHaveLength(1);
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
    expect(state).toMatchObject({
      phase: "execute",
      assessMode: "none",
    });
    const live = await db.transaction((tx) =>
      recomputeTaskEntityFields(tx, taskId, {
        entityFields: ["quotaPausedUntil", "reviewTargetId"],
        internalFields: ["deliverableReviewOwner"],
      }),
    );
    expect(live?.entity.reviewTargetId).toBeNull();
    expect(live?.entity.quotaPausedUntil).not.toBeNull();
    expect(live?.internal.deliverableReviewOwner).toBeNull();
    // The coordinator moved the branch itself: no invalidation notice is armed
    // or queued. An idle coordinator owing a Result gets the unsubmitted-Result
    // reminder instead.
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "db_repair"),
            eq(taskEffects.target, String(coordinatorAgentId)),
          ),
        ),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coordinatorAgentId)),
    ).toHaveLength(0);
    expect(
      (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
        (event) => event.eventType === "SystemInput",
      ),
    ).toHaveLength(0);
  });

  it("does not let a delayed pre-submission observation invalidate a newer Result", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, projectId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await seedExecuteTaskLifecycle(db, taskId);
    const resultId = ulid();
    const attemptId = ulid();
    const signalId = crypto.randomUUID();
    await db.insert(runtimeSignalReceipts).values({
      runtimeId,
      signalId,
      signalType: "CommitDetected",
      result: "pending",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    await db.insert(taskResults).values({
      id: resultId,
      projectId,
      taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId,
      commandId: `test-result:${attemptId}`,
      summary: "Newer frozen Result",
      requestHash: "8".repeat(64),
      validationRequired: false,
      submittedAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/coordinator",
        headSha: "1".repeat(40),
        runtimeStreamBarrier: runtimeFence(runtimeId, 20),
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/coordinator",
      snapshotHeadSha: "1".repeat(40),
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));

    // The A -> B -> A trigger. The agent committed B (emitted at sequence 20),
    // reset back to A, and submitted at A while that signal was still in the
    // runtime's outbox. The fence is the runtime's EMITTED high-water, so it
    // already counts the in-flight signal — which is the whole reason the
    // control plane's applied high-water cannot stand in for it here.
    const stale = await db.transaction((tx) =>
      invalidateCurrentRepositoryResult(tx, {
        taskId,
        runtimeId,
        signalId,
        agentId: coordinatorAgentId,
        streamEpoch: STREAM_EPOCH,
        stateSequence: 20,
        observed: { branch: "unc/t-1/coordinator", headSha: "2".repeat(40) },
      }),
    );
    expect(stale).toBeNull();
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state,
    ).toBe("submitted");

    // One past the fence is a genuinely later observation and does invalidate.
    const fresh = await db.transaction((tx) =>
      invalidateCurrentRepositoryResult(tx, {
        taskId,
        runtimeId,
        signalId: crypto.randomUUID(),
        agentId: coordinatorAgentId,
        streamEpoch: STREAM_EPOCH,
        stateSequence: 21,
        observed: { branch: "unc/t-1/coordinator", headSha: "2".repeat(40) },
      }),
    );
    expect(fresh).not.toBeNull();
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state,
    ).toBe("invalidated");
  });

  it("ignores a pre-deployment attempt whose fence was never frozen", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, projectId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await seedExecuteTaskLifecycle(db, taskId);
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({ id: resultId, projectId, taskId, cycle: 1, number: 1 });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId,
      commandId: `test-result:${attemptId}`,
      summary: "Attempt submitted before the fence existed",
      requestHash: "9".repeat(64),
      validationRequired: false,
      submittedAt: new Date(Date.now() - 60_000),
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/coordinator",
        headSha: "1".repeat(40),
        runtimeStreamBarrier: null,
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/coordinator",
      snapshotHeadSha: "1".repeat(40),
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));

    // A null fence cannot order anything, so it rejects rather than guesses.
    // These rows have never been invalidatable and this keeps them that way.
    const invalidation = await db.transaction((tx) =>
      invalidateCurrentRepositoryResult(tx, {
        taskId,
        runtimeId,
        signalId: crypto.randomUUID(),
        agentId: coordinatorAgentId,
        streamEpoch: STREAM_EPOCH,
        stateSequence: 999,
        observed: { branch: "unc/t-1/coordinator", headSha: "2".repeat(40) },
      }),
    );
    expect(invalidation).toBeNull();
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state,
    ).toBe("submitted");
  });

  it("leaves the attempt alone for everything that is not the frozen ref moving", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, projectId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await seedExecuteTaskLifecycle(db, taskId);
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
    if (!coordinator?.turnIncarnationId) throw new Error("missing process identity");
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({ id: resultId, projectId, taskId, cycle: 1, number: 1 });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId,
      commandId: `test-result:${attemptId}`,
      summary: "Frozen clean Result",
      requestHash: "6".repeat(64),
      validationRequired: false,
      submittedAt: new Date(Date.now() - 60_000),
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/coordinator",
        headSha: "2".repeat(40),
        runtimeStreamBarrier: runtimeFence(runtimeId, 10),
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/coordinator",
      snapshotHeadSha: "2".repeat(40),
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const state = async () =>
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state;

    // Uncommitted work with the ref unmoved. The reason this task exists: the
    // frozen sha is still what gets pushed and turned into a PR, so editing
    // files while the Result is under review proves nothing about it.
    await handleRuntimeSignal(
      worktreeChanged(coordinatorAgentId, coordinator.turnIncarnationId, {
        dirty: true,
        assignedBranch: "unc/t-1/coordinator",
        assignedBranchHead: "2".repeat(40),
      }),
      fakeCtx(runtimeId),
    );
    expect(await state()).toBe("submitted");

    // A runtime older than the assigned-ref fields reports no ref at all, so
    // there is nothing to contradict. It must not fall back to `dirty`.
    await handleRuntimeSignal(
      worktreeChanged(coordinatorAgentId, coordinator.turnIncarnationId, { dirty: true }),
      fakeCtx(runtimeId),
    );
    expect(await state()).toBe("submitted");

    // A worker, or the coordinator on a detour branch: the observation names
    // another branch, and where THAT branch points says nothing about the
    // frozen ref.
    await handleRuntimeSignal(
      worktreeChanged(coordinatorAgentId, coordinator.turnIncarnationId, {
        assignedBranch: "unc/t-1/worker",
        assignedBranchHead: "9".repeat(40),
      }),
      fakeCtx(runtimeId),
    );
    expect(await state()).toBe("submitted");

    // A commit is likewise scoped by branch — a worker landing work on its own
    // branch has not moved the coordinator's deliverable.
    await handleRuntimeSignal(
      {
        ...commitDetected(coordinatorAgentId, coordinator.turnIncarnationId, "e".repeat(40), "wip"),
        branch: "unc/t-1/worker",
      },
      fakeCtx(runtimeId, crypto.randomUUID()),
    );
    expect(await state()).toBe("submitted");
  });

  it("invalidates when the frozen ref stops resolving at all", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const { taskId, projectId, coordinatorAgentId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await seedExecuteTaskLifecycle(db, taskId);
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
    if (!coordinator?.turnIncarnationId) throw new Error("missing process identity");
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({ id: resultId, projectId, taskId, cycle: 1, number: 1 });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId,
      commandId: `test-result:${attemptId}`,
      summary: "Frozen clean Result",
      requestHash: "8".repeat(64),
      validationRequired: false,
      submittedAt: new Date(Date.now() - 60_000),
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/coordinator",
        headSha: "2".repeat(40),
        runtimeStreamBarrier: runtimeFence(runtimeId, 10),
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/coordinator",
      snapshotHeadSha: "2".repeat(40),
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");

    // The branch was deleted or renamed away, so the runtime names the ref it
    // was given and reports no head for it. Requiring both fields here reads
    // that as "an old runtime said nothing", and since the fingerprint settles
    // on the new shape, no later signal ever mentions the branch again: the
    // attempt would sit submitted forever against a ref that does not exist.
    await handleRuntimeSignal(
      worktreeChanged(coordinatorAgentId, coordinator.turnIncarnationId, {
        assignedBranch: "unc/t-1/coordinator",
      }),
      fakeCtx(runtimeId),
    );
    const [attempt] = await db
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    expect(attempt?.state).toBe("invalidated");
  });

  it("invalidates on the assigned ref moving, and on nothing else the worktree does", async () => {
    const db = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await installStateStream(db, runtimeId);
    const {
      taskId,
      projectId,
      coordinatorAgentId,
      workerAgentId,
      membershipId,
      userId,
      accountId: taskAccountId,
    } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await seedExecuteTaskLifecycle(db, taskId);
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, coordinatorAgentId));
    if (!coordinator?.turnIncarnationId) throw new Error("missing process identity");
    await db
      .update(agents)
      .set({ state: "errored", pid: null, retryNotBefore: null, retryReason: null })
      .where(eq(agents.id, workerAgentId));
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({
      id: resultId,
      projectId,
      taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId,
      taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId,
      commandId: `test-result:${attemptId}`,
      summary: "Frozen clean Result",
      requestHash: "7".repeat(64),
      validationRequired: false,
      submittedAt: new Date(Date.now() - 60_000),
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId,
      attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: {
        branch: "unc/t-1/coordinator",
        headSha: "2".repeat(40),
        runtimeStreamBarrier: runtimeFence(runtimeId, 10, "control_plane"),
      },
      snapshotSourceTaskId: taskId,
      snapshotBranch: "unc/t-1/coordinator",
      snapshotHeadSha: "2".repeat(40),
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));

    const boundary = productionTaskEntityMutationBoundary(db);
    const baseline = await boundary.settleFill(
      db.transaction((tx) => boundary.fillInTransaction(tx, taskId)),
      taskId,
    );
    if (baseline?.entity.version === null || baseline?.entity.version === undefined) {
      throw new Error("missing task entity baseline version");
    }
    const identity = { membershipId, accountId: taskAccountId, userId, projectId };
    const socket = new MockWebSocket();
    registerUiTaskSubscriber(taskId, asWs(socket), "verbose", identity);
    const agentRows = await db.select().from(agents).where(eq(agents.taskId, taskId));

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const stillSubmitted = async () =>
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0]?.state;

    // `git reset --hard` behind the frozen sha, or `git branch -f` from another
    // branch: clean tree, ref moved. `CommitDetected` cannot see either — the
    // monitor reports commits the agent WROTE — so without the assigned ref in
    // the fingerprint this is the case that goes silent. Dirty, because the
    // signal still has to carry its file manifest to the sidebar while it
    // invalidates.
    expect(await stillSubmitted()).toBe("submitted");
    await handleRuntimeSignal(
      worktreeChanged(coordinatorAgentId, coordinator.turnIncarnationId, {
        dirty: true,
        assignedBranch: "unc/t-1/coordinator",
        assignedBranchHead: "3".repeat(40),
      }),
      fakeCtx(runtimeId),
    );

    const [attempt] = await db
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    // One signal now writes TWO rows under this `eventType`: the lifecycle fact
    // (count only, journal-only) and the UI-wire manifest the Changes list
    // folds. Tell them apart by shape, never by row order.
    const worktreeRows = (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (event) => event.eventType === "WorktreeChanged",
    );
    const worktreeFact = worktreeRows.find((row) => "changedFileCount" in row.payload);
    const worktreeWire = worktreeRows.find((row) => "changedFiles" in row.payload);
    expect(attempt?.state).toBe("invalidated");
    expect(worktreeFact?.payload).toMatchObject({ dirty: true, changedFileCount: 1 });
    expect(worktreeWire?.payload).toMatchObject({
      dirty: true,
      uncommittedOnly: true,
      changedFiles: [{ path: "src/dirty.ts", kind: "modified" }],
    });
    expect(worktreeFact?.payload).not.toHaveProperty("changedFiles");

    // The seam the regression fell through: the handler kept writing its
    // lifecycle fact, the fact never reaches `/ws/ui` by design, and the
    // sidebar's Changes list went dark with nothing failing. Assert the whole
    // path — socket frame, wire schema, and the fold that actually renders it.
    const uiFrames = socket.sentMessages
      .map((message) => uiEventWireSchema.safeParse(JSON.parse(message)))
      .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
      .filter((event) => event.eventType === "WorktreeChanged");
    expect(uiFrames).toHaveLength(1);
    const folded = latestWorktreeChangedFromUiEvents(uiFrames, coordinatorAgentId);
    expect(folded).not.toBeNull();
    expect(folded?.changedFiles.map((f) => f.path)).toEqual(["src/dirty.ts"]);
    // Bodies stay off this path; the drawer reads them live from the runtime.
    expect(uiFrames[0]?.payload).toMatchObject({ uncommittedOnly: true });
    expect(
      uiFrames[0]?.payload.type === "WorktreeChanged"
        ? uiFrames[0].payload.changedFiles[0]
        : undefined,
    ).not.toHaveProperty("diff");

    const frames = socket.sentMessages
      .map(
        (message) =>
          JSON.parse(message) as {
            type?: string;
            fromVersion?: number | null;
            toVersion?: number;
            entity?: { dirty?: boolean; phase?: string; reviewTargetId?: string | null };
            agentPatch?: import("@/lib/task-entity-frame").TaskEntityAgentPatch;
            lazySlices?: string[];
            actions?: string[];
          },
      )
      .filter((message) => message.type === "TaskEntityChanged");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      fromVersion: baseline.entity.version,
      entity: { reviewTargetId: null },
      actions: ["task.actions"],
    });
    const agentIdentityAndUsage = (rows: typeof agentRows) =>
      rows.map(
        ({
          id,
          roleId,
          wireName,
          runtimeId,
          executionGeneration,
          turnIncarnationId,
          tokenUsage,
        }) => ({
          id,
          roleId,
          wireName,
          runtimeId,
          executionGeneration,
          turnIncarnationId,
          tokenUsage,
        }),
      );
    expect(
      agentIdentityAndUsage(await db.select().from(agents).where(eq(agents.taskId, taskId))),
    ).toEqual(agentIdentityAndUsage(agentRows));
    // The agent patch keeps the identity slice on reducer/status changes.
    expect(frames[0]?.lazySlices).toEqual([
      "plans",
      "results",
      "validation",
      "validationTargets",
      "documents",
      "joinableRoles",
    ]);
    expect(frames[0]?.agentPatch?.agents.map((agent) => agent.id)).toEqual(
      agentRows.map((agent) => agent.id),
    );
    expect(frames[0]?.agentPatch?.usage.map((usage) => usage.agentId)).toEqual(
      agentRows.map((agent) => agent.id),
    );
    expect(frames[0]?.entity).not.toHaveProperty("dirty");
    const [versioned] = await db
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    expect(frames[0]?.toVersion).toBe(versioned?.version);
    const live = await db.transaction((tx) =>
      recomputeTaskEntityFields(tx, taskId, {
        entityFields: ["degraded", "hasAmbiguousRuntimeInputEffect"],
        internalFields: [],
      }),
    );
    expect(live?.entity).toEqual({ degraded: true, hasAmbiguousRuntimeInputEffect: false });
  });
});
