import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { fixtureCodePin } from "../helpers/fixtures";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { approvePlanAndRelease } from "@/server/engine/plan";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { completeValidationPass } from "@/server/engine/validation";
import { assertValidatorPassBinding } from "@/server/engine/validator-pass-authority";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  events,
  forkSpawnAttempts,
  validations,
  todos,
  pendingAgentInputs,
  schedulerWakeups,
  runtimes,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  appendAndProjectTaskLifecycle,
  appendAndProjectAgentLifecycle,
} from "@/server/lifecycle/projector";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import {
  pauseTaskExecution,
  resumeTaskExecution,
  reconcileAdmittedTaskResumeOwner,
  settleTaskResumeLaunchInTransaction,
  isTaskPauseStop,
} from "@/server/engine/task-pause";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { GOALIE_RESUME_CONTINUE_NUDGE, RESUME_CONTINUE_NUDGE } from "@/server/engine/messages";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  pauseMatrix,
  seedPauseFixture,
  seedPauseChild,
  readPauseTaskState,
  readPauseAgent,
  requestPauseFixtureAgent as request,
  provePauseFixtureStop as proveStop,
} from "../helpers/pause-fixtures";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  findTaskPauseStop,
  findTaskPauseStopsBatch,
  taskPauseExecutionKey,
  type TaskPauseExecution,
} from "@/server/runtime/task-pause";
import {
  readTaskExecutionPaused,
  readTaskExecutionPausedBatch,
} from "@/server/task-state/pause-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import {
  FIXTURE_GIT_ROUTE,
  mockFixtureGitProbe,
  removeUnverifiedCheckout,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import * as commands from "@/server/runtime/commands";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import { newWireCommandId } from "@/server/runtime/command-id";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  runtimeCommittedAgentIdsSql,
  runtimeCommittedAgentSql,
} from "@/server/task-state/runtime-occupancy-sql";
import { browserCommandContext } from "@/server/task-state/browser-command-context";

vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/task-state/effects/dispatcher", () => ({
  runEffectSweep: vi.fn(() =>
    Promise.resolve({
      claimed: 0,
      completed: 0,
      failed: 0,
      ambiguous: 0,
      notImplemented: 0,
      lostLease: 0,
    }),
  ),
  runSocketFreeEffects: vi.fn(),
}));
const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((d) => destroyTestDatabase(d.pglite)));
});

async function setup(
  worker = false,
  started = true,
  taskStatus: "running" | "planning" = "running",
) {
  const database = await createTestDatabase();
  databases.push(database);
  const { db } = database;
  const fixture = await scaffoldTask(db, {
    taskStatus,
    withWorker: worker,
    coordinatorState: "unknown",
    workerState: "unknown",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: fixture.accountId,
  });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
  const ids = [fixture.coordinator.id, ...(fixture.worker ? [fixture.worker.id] : [])];
  for (const id of ids) await request(db, id, runtimeId, started);
  return { ...fixture, db, runtimeId };
}
async function makeDormant(f: Awaited<ReturnType<typeof setup>>) {
  const [state] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
  if (!state) throw new Error("state missing");
  await f.db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId: f.taskId,
      previousLifecycleEventId: state.lastLifecycleEventId,
      dedupeKey: `dormant:${f.taskId}`,
      source: "system",
      payload: { type: "TaskBecameDormant", cycle: state.cycle, phase: "execute" },
    }),
  );
}

/** Pause and resume a running coordinator up to its replacement start. */
async function resumeLaunch(f: Awaited<ReturnType<typeof setup>>) {
  await pauseTaskExecution(f.db, { taskId: f.taskId, userId: f.userId, commandId: "pause" });
  const ownerId = await proveStop(f.db, f.coordinator.id);
  await resumeTaskExecution(f.db, { taskId: f.taskId, userId: f.userId, commandId: "resume" });
  expect(await reconcileAdmittedTaskResumeOwner(f.db, ownerId)).toEqual({ outcome: "succeeded" });
  const launches = () =>
    f.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
  const [launch] = await launches();
  if (!launch) throw new Error("Resume created no start");
  return { launch, launches };
}

describe("execution pause command ownership", () => {
  it.each(["exact", "other repository", "no evidence"] as const)(
    "prepares a converted parked checkout for Browser Resume only with exact evidence: %s",
    async (evidence) => {
      const f = await setup();
      const id = f.coordinator.id;
      const branchName = "unc/retained-coordinator";
      const worktreePath = `/runtime/worktrees/retained/${String(id)}`;
      const repoUrl = "https://github.com/o/r";
      const head = "b".repeat(40);
      await f.db
        .update(agents)
        .set({
          source: "runtime",
          branchName,
          sessionId: "retained-session",
          worktreePath,
          executionProjectId: f.projectId,
          executionRepo: {
            kind: "git",
            projectId: f.projectId,
            repoUrl,
            gitProvider: "github",
            defaultBranch: "main",
            readOnly: false,
          },
        })
        .where(eq(agents.id, id));
      const prior = await readPauseAgent(f.db, id);
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: id,
          previousLifecycleEventId: prior.lastLifecycleEventId,
          dedupeKey: `fixture-park-tip:${f.taskId}`,
          source: "runtime",
          payload: {
            type: "WorktreeChanged",
            agentId: id,
            runtimeId: f.runtimeId,
            executionGeneration: prior.executionGeneration,
            spawnIncarnationId: prior.turnIncarnationId,
            assignedBranch: branchName,
            assignedBranchHead: head,
            changedFileCount: 0,
            dirty: false,
            uncommittedOnly: true,
          },
        }),
      );
      if (evidence !== "no evidence")
        await f.db.insert(artifacts).values({
          ...(await allocateProjectArtifactSerial(f.db, f.taskId)),
          id: ulid(),
          taskId: f.taskId,
          agentId: id,
          type: "pr",
          title: "Original review",
          prNumber: 1,
          prUrl: `${repoUrl}/pull/1`,
          refData: {
            repository: {
              provider: "github",
              host: "github.com",
              forgeRepoId: evidence === "exact" ? "123" : "456",
            },
          },
        });
      await pauseTaskExecution(f.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: "pause-converted-worktree",
      });
      const ownerId = await proveStop(f.db, id);
      const stopped = await readPauseAgent(f.db, id);
      expect(stopped.pid).toBeNull();
      await resumeTaskExecution(f.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: "resume-converted-worktree",
      });
      const repair = await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
      const after = await readPauseAgent(f.db, id);
      const launches = await f.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
      if (evidence !== "exact") {
        expect(repair).toMatchObject({
          outcome: "waiting",
          reason: /original repository or execution/,
        });
        expect(launches).toEqual([]);
        expect(after).toMatchObject({
          executionGeneration: stopped.executionGeneration,
          turnIncarnationId: stopped.turnIncarnationId,
          executionRepo: stopped.executionRepo,
          worktreePath,
        });
        return;
      }
      expect(repair).toEqual({ outcome: "succeeded" });
      expect(launches).toMatchObject([
        {
          runtimeId: f.runtimeId,
          agentId: String(id),
          executionGeneration: stopped.executionGeneration + 1,
          spawnIncarnationId: after.turnIncarnationId,
          payload: { firstStart: false },
        },
      ]);
      expect(after).toMatchObject({
        runtimeId: f.runtimeId,
        executionGeneration: stopped.executionGeneration + 1,
        branchName,
        sessionId: "retained-session",
        worktreePath,
        executionRepo: {
          effectiveRepoUrl: repoUrl,
          verifiedOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: "123",
          },
          legacyPark: {
            frozenRepoUrl: repoUrl,
            runtimeId: f.runtimeId,
            worktreePath,
            localBranch: { branch: branchName, headSha: head },
            spawnIncarnationId: stopped.turnIncarnationId,
            executionGeneration: stopped.executionGeneration,
            wakeGeneration: stopped.executionGeneration + 1,
          },
        },
      });
      expect(after.turnIncarnationId).not.toEqual(stopped.turnIncarnationId);
    },
  );

  it.each(["the task's repository", "another repository"] as const)(
    "resumes an agent whose unverified checkout was removed only with proof: %s",
    async (saved) => {
      const f = await setup();
      const id = f.coordinator.id;
      const matches = saved === "the task's repository";
      await seedVerifiedGitCoordinator(f.db, f);
      await mockFixtureGitProbe();
      await connectTestRuntime(f.db, f.runtimeId);
      const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
        acceptRuntimeCommand,
      );
      await removeUnverifiedCheckout(f.db, {
        agentId: id,
        projectId: f.projectId,
        sessionId: "saved-session",
        ...(matches ? {} : { repoUrl: "https://github.com/o/other" }),
      });
      const { launch, launches } = await resumeLaunch(f);
      await dispatchRuntimeSpawnEffectById(f.db, launch.id);
      const starts = send.mock.calls
        .map(([, command]) => command)
        .filter((command) => command.type === "SpawnAgent");
      if (matches) {
        expect(starts).toMatchObject([
          { sessionId: "saved-session", gitConfig: { repoUrl: FIXTURE_GIT_ROUTE.repoUrl } },
        ]);
        expect(await readPauseAgent(f.db, id)).toMatchObject({
          errorType: null,
          executionRepo: { verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner },
        });
        return;
      }
      await sweepOwnerlessPendingInputs(f.db, { runtimeId: f.runtimeId });
      expect(starts).toEqual([]);
      expect(await readPauseAgent(f.db, id)).toMatchObject({
        state: "errored",
        errorType: "spawn_failed",
        lastErrorMessage: "The agent cannot start: its repository could not be verified",
        sessionId: "saved-session",
      });
      expect(await launches()).toMatchObject([{ id: launch.id, state: "dead" }]);
      expect(
        await f.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toEqual([]);
      expect(
        await f.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, id)),
      ).toMatchObject([{ payload: RESUME_CONTINUE_NUDGE, dispatchClaimedAt: null }]);
    },
  );

  it.each([
    { used: 0, count: 1, errorType: null },
    { used: AUTO_START_MAX - 1, count: AUTO_START_MAX, errorType: "restart_loop" },
  ])("counts a Resume that fails before the send: $used used", async ({ used, ...expected }) => {
    const f = await setup();
    await seedVerifiedGitCoordinator(f.db, f);
    await mockFixtureGitProbe();
    await connectTestRuntime(f.db, f.runtimeId);
    const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
      acceptRuntimeCommand,
    );
    const { launch, launches } = await resumeLaunch(f);
    await f.db.update(agents).set({ autoStartCount: used }).where(eq(agents.id, f.coordinator.id));
    await f.db.update(runtimes).set({ availableAdapters: [] }).where(eq(runtimes.id, f.runtimeId));

    expect(await dispatchRuntimeSpawnEffectById(f.db, launch.id)).toBe("compensated");

    expect(send).not.toHaveBeenCalled();
    expect(await launches()).toMatchObject([{ id: launch.id, state: "dead" }]);
    expect(await readPauseAgent(f.db, f.coordinator.id)).toMatchObject({
      state: "errored",
      autoStartCount: expected.count,
      errorType: expected.errorType,
    });
  });

  it("preserves the paused predecessor through Plan approval and resumes with owned Continue plus the approval notice", async () => {
    const f = await setup(false, true, "planning");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(f.db, {
      taskId: f.taskId,
      planId,
      content: "Retain the paused coordinator.",
    });
    await f.db
      .update(agents)
      .set({ sessionId: "paused-plan-session" })
      .where(eq(agents.id, f.coordinator.id));
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-before-approval",
    });
    const ownerId = await proveStop(f.db, f.coordinator.id);
    const [before] = await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!before) throw new Error("coordinator missing");
    await approvePlanAndRelease(f.db, { taskId: f.taskId, planId, userId: f.userId });
    expect(
      (await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
    ).toMatchObject({ phase: "execute" });
    expect(
      (await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0]?.pausedAt,
    ).toBeInstanceOf(Date);
    expect(
      (await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0],
    ).toMatchObject({
      pid: null,
      sessionId: before.sessionId,
      turnIncarnationId: before.turnIncarnationId,
      executionGeneration: before.executionGeneration,
      stopReason: before.stopReason,
    });
    expect(
      (
        await f.db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, ownerId))
      )[0],
    ).toMatchObject({
      state: "remembered",
      predecessorSpawnIncarnationId: before.turnIncarnationId,
      predecessorExecutionGeneration: before.executionGeneration,
    });
    expect(
      await f.db.select().from(taskEffects).where(eq(taskEffects.effectKind, "runtime_wake")),
    ).toEqual([]);
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "resume-after-approval",
    });
    await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
    expect(
      (await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0],
    ).toMatchObject({
      sessionId: before.sessionId,
      executionGeneration: before.executionGeneration + 1,
    });
    const inputs = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
    expect(inputs.filter((row) => row.kind === "resume_continue_nudge")).toHaveLength(1);
    expect(
      inputs.filter(
        (row) => row.kind === "plan_verdict" && row.payload === "Plan approved by user.",
      ),
    ).toHaveLength(1);
  });

  it("atomically pauses every live process without changing phase or deleting inputs; retries are inert", async () => {
    const f = await setup(true);
    await f.db.transaction((tx) =>
      insertPendingAgentInput(
        tx,
        {
          taskId: f.taskId,
          targetAgentId: f.coordinator.id,
          id: ulid(),
          payload: "stored chat",
          kind: "user_chat",
        },
        { emit: { kind: "user_chat" } },
      ),
    );
    const [before] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
    const result = await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-all",
    });
    expect(result.paused).toBe(true);
    expect(result.effectIds).toHaveLength(2);
    const [after] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
    if (!before) throw new Error("state missing");
    expect(after).toMatchObject({
      phase: before.phase,
      phaseChangedAt: before.phaseChangedAt,
      pausedBy: f.userId,
    });
    expect(
      await f.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, f.taskId)),
    ).toHaveLength(2);
    expect(
      await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toHaveLength(1);
    const count = (await f.db.select().from(events).where(eq(events.taskId, f.taskId))).length;
    expect(
      (
        await pauseTaskExecution(f.db, {
          taskId: f.taskId,
          userId: f.userId,
          commandId: "pause-all",
        })
      ).replayed,
    ).toBe(true);
    expect(await f.db.select().from(events).where(eq(events.taskId, f.taskId))).toHaveLength(count);
  });
  it("refuses the complete over-limit set without clearing any pause or marker", async () => {
    const f = await setup(true);
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-limit",
    });
    await f.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    const before = await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId));
    await expect(
      resumeTaskExecution(f.db, { taskId: f.taskId, userId: f.userId, commandId: "resume-limit" }),
    ).rejects.toMatchObject({
      name: "TaskResumeCapacityError",
      requested: 2,
      reason: "exceeds_limit",
    });
    expect(await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId))).toEqual(
      before,
    );
    expect(
      (await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0]?.pausedAt,
    ).not.toBeNull();
    expect(
      (
        await f.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.taskId, f.taskId))
      ).every((o) => o.state === "remembered"),
    ).toBe(true);
  });
  it("retains admitted capacity and exact stop ownership after unpause, then hands off one Continue", async () => {
    const f = await setup();
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-proof",
    });
    const [owner] = await f.db
      .select()
      .from(taskAgentResumeOwners)
      .where(eq(taskAgentResumeOwners.agentId, f.coordinator.id));
    if (!owner) throw new Error("owner missing");
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "resume-proof",
    });
    expect(await reconcileAdmittedTaskResumeOwner(f.db, owner.id)).toMatchObject({
      outcome: "waiting",
    });
    await proveStop(f.db, f.coordinator.id);
    expect(await reconcileAdmittedTaskResumeOwner(f.db, owner.id)).toEqual({
      outcome: "succeeded",
    });
    expect(await reconcileAdmittedTaskResumeOwner(f.db, owner.id)).toEqual({
      outcome: "succeeded",
    });
    const [launching] = await f.db
      .select()
      .from(taskAgentResumeOwners)
      .where(eq(taskAgentResumeOwners.id, owner.id));
    expect(launching?.state).toBe("launching");
    const inputs = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
    expect(inputs.filter((i) => i.payload === "continue")).toHaveLength(1);
    if (!launching || launching.successorExecutionGeneration === null)
      throw new Error("launching owner missing");
    const successorExecutionGeneration = launching.successorExecutionGeneration;
    await f.db.transaction(async (tx) => {
      expect(
        await settleTaskResumeLaunchInTransaction(
          tx,
          {
            agentId: owner.agentId,
            runtimeId: owner.runtimeId,
            executionGeneration: successorExecutionGeneration,
            spawnIncarnationId: crypto.randomUUID(),
          },
          "spawned",
        ),
      ).toEqual({ taskIds: [], runtimeIds: [], effectIds: [] });
    });
    expect(
      await f.db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, owner.id)),
    ).toHaveLength(1);
  });
  it("rearms accepted never-started demand with assignment but no Continue", async () => {
    const f = await setup(false, false);
    const { requested, incarnation } = await request(f.db, f.coordinator.id, f.runtimeId, false);
    const [agent] = await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!agent) throw new Error("agent missing");
    await f.db.transaction(async (tx) => {
      await armLifecycleEffects(
        tx,
        { taskId: f.taskId, lifecycleEventId: requested.event.id, originCycle: 1 },
        preallocateEffectIntents([
          {
            kind: "runtime_spawn",
            target: String(f.coordinator.id),
            payload: { requestId: newWireCommandId(), firstStart: true, restartBudget: "none" },
            runtimeOwner: {
              agentId: String(f.coordinator.id),
              runtimeId: f.runtimeId,
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: incarnation,
            },
          },
        ]),
      );
      await insertPendingAgentInput(
        tx,
        {
          taskId: f.taskId,
          targetAgentId: f.coordinator.id,
          id: ulid(),
          payload: "accepted assignment",
          kind: "assignment",
        },
        { emit: { kind: "assignment" } },
      );
    });
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-rearm",
    });
    const [owner] = await f.db
      .select()
      .from(taskAgentResumeOwners)
      .where(eq(taskAgentResumeOwners.agentId, f.coordinator.id));
    if (!owner) throw new Error("owner missing");
    expect(owner.mode).toBe("rearm");
    expect(owner.stopProvenAt).not.toBeNull();
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "resume-rearm",
    });
    expect(await reconcileAdmittedTaskResumeOwner(f.db, owner.id)).toEqual({
      outcome: "succeeded",
    });
    const inputs = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
    expect(inputs.map((i) => i.payload)).toEqual(["accepted assignment"]);
    const [rearmed] = await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    expect(rearmed?.executionGeneration).toBe(agent.executionGeneration);
  });
  it("recognizes only strict retained pause stop identities", () => {
    expect(
      isTaskPauseStop({
        reason: "task paused by user",
        taskPause: { pauseEventId: "pause", resumeOwnerId: "owner" },
      }),
    ).toBe(true);
    expect(isTaskPauseStop({ reason: "task paused by user" })).toBe(false);
    expect(
      isTaskPauseStop({ reason: "task paused by user", taskPause: { pauseEventId: "pause" } }),
    ).toBe(false);
  });
  it("batches exact retained pause stops with scalar earliest-valid and historical identity semantics", async () => {
    const f = await setup(true);
    if (!f.worker) throw new Error("worker missing");
    const predecessor: TaskPauseExecution = {
      agentId: f.coordinator.id,
      runtimeId: f.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: "reported-predecessor",
    };
    const absent: TaskPauseExecution = {
      agentId: f.worker.id,
      runtimeId: f.runtimeId,
      executionGeneration: 1,
      spawnIncarnationId: "absent-current",
    };
    const prefix = ulid();
    const valid = {
      reason: "task paused by user",
      taskPause: { pauseEventId: "pause", resumeOwnerId: "owner" },
    };
    const base = {
      taskId: f.taskId,
      effectKind: "runtime_stop" as const,
      originCycle: 1,
      agentId: String(predecessor.agentId),
      target: String(predecessor.agentId),
      runtimeId: f.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: predecessor.spawnIncarnationId,
      payload: valid,
    };
    await f.db.insert(taskEffects).values([
      {
        ...base,
        id: `${prefix}:00-invalid`,
        payload: { reason: "task paused by user", taskPause: { pauseEventId: "pause" } },
      },
      { ...base, id: `${prefix}:01-wrong-target`, target: "foreign-target" },
      { ...base, id: `${prefix}:02-wrong-agent`, agentId: "999999" },
      { ...base, id: `${prefix}:03-no-tag`, payload: { reason: "task paused by user" } },
      { ...base, id: `${prefix}:04-null-incarnation`, spawnIncarnationId: null },
      { ...base, id: `${prefix}:05-historical`, state: "succeeded" },
      { ...base, id: `${prefix}:06-valid-later`, state: "dead" },
      {
        ...base,
        id: `${prefix}:07-absent`,
        agentId: String(absent.agentId),
        target: String(absent.agentId),
        executionGeneration: absent.executionGeneration,
        spawnIncarnationId: absent.spawnIncarnationId,
        state: "ambiguous",
      },
    ]);
    const missing = [
      { ...predecessor, runtimeId: "other-runtime" },
      { ...predecessor, executionGeneration: 1 },
      { ...predecessor, spawnIncarnationId: "REPORTED-PREDECESSOR" },
    ];
    const identities = [predecessor, absent, ...missing, predecessor];
    const select = vi.spyOn(f.db, "select");
    let found: Awaited<ReturnType<typeof findTaskPauseStopsBatch>>;
    try {
      expect(await findTaskPauseStopsBatch(f.db, [])).toEqual(new Map());
      expect(select).not.toHaveBeenCalled();
      found = await findTaskPauseStopsBatch(f.db, identities);
      expect(select).toHaveBeenCalledTimes(1);
    } finally {
      select.mockRestore();
    }
    expect(found.get(taskPauseExecutionKey(predecessor))?.id).toBe(`${prefix}:05-historical`);
    expect(found.get(taskPauseExecutionKey(absent))?.id).toBe(`${prefix}:07-absent`);
    expect(found.size).toBe(2);
    for (const identity of identities) {
      expect(found.get(taskPauseExecutionKey(identity))).toEqual(
        await findTaskPauseStop(f.db, identity),
      );
    }
    // Current owner/flags do not replace the retained reported predecessor's identity.
    expect(
      (await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0]?.pausedAt,
    ).toBeNull();
    expect(
      (await f.db.select().from(agents).where(eq(agents.id, predecessor.agentId)))[0]
        ?.turnIncarnationId,
    ).not.toBe(predecessor.spawnIncarnationId);
  });

  it("batches pause decisions per task/agent with scalar ancestry, validation, scope and fail-closed semantics", async () => {
    const f = await setup(true);
    if (!f.worker) throw new Error("worker missing");
    let number = 2;
    const makeTask = async (
      options: { goal?: boolean; parent?: string; promoted?: boolean } = {},
    ) => {
      const id = ulid();
      await createTaskWithLifecycle(f.db, {
        task: withTaskExecutionPolicy({
          ...(options.parent ? await fixtureCodePin(f.db, f.projectId) : {}),
          id,
          projectId: f.projectId,
          number: number++,
          slug: `b-${id}`,
          title: "Batch pause owner",
          content: "",
          workflowId: f.workflowId,
          createdBy: f.userId,
          kind: options.goal ? "goal" : "regular",
          goalTaskId: options.parent ?? null,
          parentTaskId: options.parent ?? null,
          relatedTaskId: options.parent ?? null,
          promotedToBacklogAt: options.promoted ? new Date() : null,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `batch-create:${id}`,
        ingress: "scheduler",
        receipt: { scope: "task", scopeId: id },
      });
      return id;
    };
    const goal = await makeTask({ goal: true });
    const child = await makeTask({ parent: goal });
    const promoted = await makeTask({ parent: goal, promoted: true });
    const target = await makeTask();
    await f.db.insert(agents).values({
      taskId: target,
      roleId: f.coordinatorRoleId,
      wireName: "coordinator",
      state: "unknown",
      worktreePath: "",
      branchName: "",
      agentConfig: { type: "claude", model: "sonnet" },
    });
    await installLegacyTaskStatusPreset(f.db, target, "running");
    const setPaused = async (taskId: string, paused: boolean) => {
      const [state] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
      if (!state) throw new Error("batch pause state missing");
      await f.db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId,
          previousLifecycleEventId: state.lastLifecycleEventId,
          dedupeKey: `batch-pause:${ulid()}`,
          source: "user",
          payload: {
            type: paused ? "TaskExecutionPaused" : "TaskExecutionResumed",
            cycle: state.cycle,
            userId: f.userId,
          },
        }),
      );
    };
    const inputs = [
      { taskId: f.taskId, agentId: f.coordinator.id },
      { taskId: child, agentId: f.coordinator.id },
      { taskId: promoted, agentId: f.coordinator.id },
      { taskId: target, agentId: f.coordinator.id },
      { taskId: f.taskId, agentId: f.worker.id },
      { taskId: "missing-task-state", agentId: f.coordinator.id },
    ];
    const duplicate = inputs[0];
    if (!duplicate) throw new Error("pause batch input missing");
    const assertBatch = async (expected: boolean[]) => {
      const execute = vi.spyOn(f.db, "execute");
      let rows: Awaited<ReturnType<typeof readTaskExecutionPausedBatch>>;
      try {
        expect(await readTaskExecutionPausedBatch(f.db, [])).toEqual([]);
        expect(execute).not.toHaveBeenCalled();
        rows = await readTaskExecutionPausedBatch(f.db, [...inputs, duplicate]);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        execute.mockRestore();
      }
      expect(rows).toHaveLength(inputs.length);
      for (const [index, input] of inputs.entries()) {
        const row = rows.find(
          (row) => row.taskId === input.taskId && row.agentId === input.agentId,
        );
        expect(row?.paused).toBe(expected[index]);
        expect(row?.paused).toBe(await readTaskExecutionPaused(f.db, input));
      }
    };
    await setPaused(goal, true);
    await assertBatch([false, true, false, false, false, true]);
    await setPaused(target, true);
    const ownerId = ulid();
    await f.db.insert(taskAgentResumeOwners).values({
      id: ownerId,
      agentId: f.coordinator.id,
      taskId: f.taskId,
      runtimeId: f.runtimeId,
      state: "remembered",
      mode: "continue",
      predecessorExecutionGeneration: 1,
      demandOrderId: ownerId,
      continueNotificationId: ownerId,
    });
    const [pausedTarget] = await f.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, target));
    if (!pausedTarget?.lastLifecycleEventId) throw new Error("paused target event missing");
    await f.db.insert(taskAgentPauseScopes).values({
      taskId: target,
      pauseEventId: pausedTarget.lastLifecycleEventId,
      resumeOwnerId: ownerId,
    });
    const result = await seedSubmittedResultV2(f.db, target);
    const seeded = await seedValidationRound(
      f.db,
      { ...f, taskId: target },
      {
        target: { targetKind: "result", ...result },
        passes: [
          {
            kind: "result",
            status: "running",
            requestedRoleId: f.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
            requesterTaskId: target,
            validatorAgentId: f.worker.id,
            validatorExecutionGeneration: 1,
          },
        ],
      },
    );
    await assertBatch([true, true, true, true, true, true]);
    const pass = seeded.passes[0];
    if (!pass) throw new Error("pause batch validation missing");
    await f.db
      .update(validations)
      .set({ status: "completed", completedAt: new Date() })
      .where(eq(validations.id, pass.id));
    await assertBatch([true, true, true, true, false, true]);
    await setPaused(target, false);
    await assertBatch([false, true, false, false, false, true]);
  });

  it("records same-action browser admissions without lifecycle or entity churn and detects identity conflict", async () => {
    const f = await setup();
    await pauseTaskExecution(f.db, { taskId: f.taskId, userId: f.userId, commandId: "pause-once" });
    const [before] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
    const [taskBefore] = await f.db.select().from(tasks).where(eq(tasks.id, f.taskId));
    const input = { taskId: f.taskId, userId: f.userId, commandId: "pause-noop" };
    const context = {
      taskId: f.taskId,
      commandId: input.commandId,
      actorId: f.userId,
      requestHash: "same-request",
      committedVersion: null,
    };
    await browserCommandContext.run(context, () => pauseTaskExecution(f.db, input));
    const [receipt] = await f.db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, f.taskId), eq(events.dedupeKey, "task-execution-pause:pause-noop")),
      );
    expect(receipt?.payload).toMatchObject({
      type: "TaskExecutionCommandAccepted",
      paused: true,
      userId: f.userId,
      command: { actorId: f.userId, requestHash: "same-request" },
    });
    expect(await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId))).toEqual([
      before,
    ]);
    expect((await f.db.select().from(tasks).where(eq(tasks.id, f.taskId)))[0]?.cardChangeSeq).toBe(
      taskBefore?.cardChangeSeq,
    );
    expect(
      (await browserCommandContext.run(context, () => pauseTaskExecution(f.db, input))).replayed,
    ).toBe(true);
    await expect(
      browserCommandContext.run({ ...context, requestHash: "different-request" }, () =>
        pauseTaskExecution(f.db, input),
      ),
    ).rejects.toThrow("Command identity conflict");
  });
  it("re-pause releases an admitted unsent successor into proved remembered ownership without duplicating Continue", async () => {
    const f = await setup();
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-before-first-resume",
    });
    const ownerId = await proveStop(f.db, f.coordinator.id);
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "first-resume",
    });
    await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "repause-unsent",
    });
    const [owner] = await f.db
      .select()
      .from(taskAgentResumeOwners)
      .where(eq(taskAgentResumeOwners.id, ownerId));
    expect(owner).toMatchObject({ state: "remembered", admittedAt: null, launchEffectId: null });
    expect(owner?.stopProvenAt).not.toBeNull();
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "second-resume",
    });
    await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
    const inputs = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id));
    expect(inputs.filter((i) => i.kind === "resume_continue_nudge")).toHaveLength(1);
  });
  it("keeps dormant input ownership without invented process admission, but counts required live dormant members", async () => {
    const dormant = await setup(false, false);
    await makeDormant(dormant);
    await dormant.db.transaction((tx) =>
      insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: dormant.taskId,
          targetAgentId: dormant.coordinator.id,
          payload: "wake-owning chat",
          kind: "user_chat",
        },
        { emit: { kind: "user_chat" } },
      ),
    );
    await pauseTaskExecution(dormant.db, {
      taskId: dormant.taskId,
      userId: dormant.userId,
      commandId: "pause-no-demand",
    });
    expect(
      await dormant.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, dormant.taskId)),
    ).toHaveLength(0);
    await dormant.db
      .update(schedulerWakeups)
      .set({ dueAt: new Date(Date.now() + 3_600_000) })
      .where(eq(schedulerWakeups.runtimeId, dormant.runtimeId));
    const [beforeWake] = await dormant.db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, dormant.runtimeId));
    if (!beforeWake) throw new Error("Input runtime demand missing");
    const resumed = await resumeTaskExecution(dormant.db, {
      taskId: dormant.taskId,
      userId: dormant.userId,
      commandId: "resume-no-demand",
    });
    expect(resumed.effectIds).toHaveLength(0);
    const [afterWake] = await dormant.db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, dormant.runtimeId));
    expect(afterWake?.seq).toBe(beforeWake.seq + 1);
    expect(afterWake?.dueAt?.getTime()).toBeLessThanOrEqual(Date.now());
    await resumeTaskExecution(dormant.db, {
      taskId: dormant.taskId,
      userId: dormant.userId,
      commandId: "resume-no-demand",
    });
    await resumeTaskExecution(dormant.db, {
      taskId: dormant.taskId,
      userId: dormant.userId,
      commandId: "already-unpaused-no-demand",
    });
    expect(
      (
        await dormant.db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, dormant.runtimeId))
      )[0],
    ).toEqual(afterWake);
    expect(
      (await dormant.db.select().from(taskStates).where(eq(taskStates.taskId, dormant.taskId)))[0],
    ).toMatchObject({ phase: "assess", assessMode: "dormant", pausedAt: null });
    expect(
      await dormant.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, dormant.taskId)),
    ).toHaveLength(1);
    const live = await setup();
    await makeDormant(live);
    await pauseTaskExecution(live.db, {
      taskId: live.taskId,
      userId: live.userId,
      commandId: "pause-live-dormant",
    });
    const ownerId = await proveStop(live.db, live.coordinator.id);
    await resumeTaskExecution(live.db, {
      taskId: live.taskId,
      userId: live.userId,
      commandId: "resume-live-dormant",
    });
    expect(await reconcileAdmittedTaskResumeOwner(live.db, ownerId)).toEqual({
      outcome: "succeeded",
    });
    expect(
      (
        await live.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.id, ownerId))
      )[0]?.state,
    ).toBe("launching");
  });
  it("transfers only proved-unsent runtime input with exact validation metadata and leaves ambiguous effects intact", async () => {
    const f = await setup();
    const [agent] = await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!agent?.turnIncarnationId) throw new Error("agent identity missing");
    const predecessor = agent.turnIncarnationId;
    const armed = await f.db.transaction((tx) =>
      armLifecycleEffects(
        tx,
        { taskId: f.taskId, lifecycleEventId: agent.lastLifecycleEventId ?? "", originCycle: 1 },
        preallocateEffectIntents([
          {
            kind: "runtime_input",
            target: String(agent.id),
            payload: {
              input: "owed validation",
              validationId: "pass-exact",
              triggeringEventId: "review-exact",
            },
            runtimeOwner: {
              runtimeId: f.runtimeId,
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: predecessor,
            },
          },
        ]),
      ),
    );
    const original = armed[0];
    if (!original) throw new Error("input missing");
    const [ambiguous] = await f.db
      .insert(taskEffects)
      .values({
        ...original,
        id: ulid(),
        target: "ambiguous",
        state: "ambiguous",
        dispatchedAt: new Date(),
      })
      .returning();
    if (!ambiguous) throw new Error("ambiguous input missing");
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-input",
    });
    const ownerId = await proveStop(f.db, agent.id);
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "resume-input",
    });
    await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
    const all = await f.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_input")));
    expect(all.find((e) => e.id === original.id)?.state).toBe("dead");
    expect(all.find((e) => e.id === ambiguous.id)).toMatchObject({
      state: "ambiguous",
      spawnIncarnationId: predecessor,
    });
    expect(all.filter((e) => e.id !== original.id && e.id !== ambiguous.id)).toHaveLength(1);
    expect(all.find((e) => e.id !== original.id && e.id !== ambiguous.id)?.payload).toEqual({
      input: "owed validation",
      validationId: "pass-exact",
      triggeringEventId: "review-exact",
    });
  });
  it.each(["remembered", "admitted"] as const)(
    "terminal closure releases %s owners and scopes without pretending physical exit",
    async (state) => {
      const f = await setup();
      await pauseTaskExecution(f.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: "pause-terminal",
      });
      if (state === "admitted")
        await resumeTaskExecution(f.db, {
          taskId: f.taskId,
          userId: f.userId,
          commandId: "resume-terminal",
        });
      await claimTaskCloseTransition(f.db, f.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: "terminal-paused-owner",
        ingress: "browser",
      });
      expect(
        await f.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.taskId, f.taskId)),
      ).toHaveLength(0);
      expect(
        await f.db
          .select()
          .from(taskAgentPauseScopes)
          .where(eq(taskAgentPauseScopes.taskId, f.taskId)),
      ).toHaveLength(0);
      expect(
        (await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
      ).toMatchObject({ phase: "closed", pausedAt: null, pausedBy: null });
      expect(
        (await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0]?.pid,
      ).not.toBeNull();
    },
  );
  it("does not promote obsolete terminal or already-exists failure facts into absence proof", async () => {
    for (const error of ["stale terminal", "agent already exists"]) {
      const f = await setup();
      const [agent] = await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      if (!agent?.runtimeId || !agent.turnIncarnationId) throw new Error("agent identity missing");
      const incarnation = agent.turnIncarnationId;
      const [inflight] = await f.db.transaction((tx) =>
        armLifecycleEffects(
          tx,
          { taskId: f.taskId, lifecycleEventId: agent.lastLifecycleEventId ?? "", originCycle: 1 },
          preallocateEffectIntents([
            {
              kind: "runtime_spawn",
              target: String(agent.id),
              payload: { requestId: newWireCommandId(), restartBudget: "none" },
              runtimeOwner: {
                runtimeId: f.runtimeId,
                agentId: String(agent.id),
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: incarnation,
              },
            },
          ]),
        ),
      );
      if (!inflight) throw new Error("inflight owner missing");
      await f.db
        .update(taskEffects)
        .set({ state: "ambiguous", dispatchedAt: new Date() })
        .where(eq(taskEffects.id, inflight.id));
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: `not-proof:${f.taskId}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawnFailed",
            agentId: agent.id,
            runtimeId: f.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: incarnation,
            error,
            ...(error === "stale terminal" ? { streamObsoleteReason: "stale runtime stream" } : {}),
          },
        }),
      );
      await pauseTaskExecution(f.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: `pause-${error.replaceAll(" ", "-")}`,
      });
      const [owner] = await f.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, agent.id));
      expect(owner?.stopProvenAt).toBeNull();
      if (!owner) throw new Error("owner missing");
      await resumeTaskExecution(f.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: `resume-${error.replaceAll(" ", "-")}`,
      });
      expect(await reconcileAdmittedTaskResumeOwner(f.db, owner.id)).toMatchObject({
        outcome: "waiting",
      });
    }
  });
  it("retains cancelled direct-fork dispatch ambiguity through a non-proving absent snapshot", async () => {
    const f = await setup(true, false);
    if (!f.worker) throw new Error("worker missing");
    const [agent] = await f.db.select().from(agents).where(eq(agents.id, f.worker.id));
    if (!agent?.turnIncarnationId) throw new Error("worker identity missing");
    const attemptId = ulid();
    await f.db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      taskId: f.taskId,
      agentId: agent.id,
      runtimeId: f.runtimeId,
      generation: agent.executionGeneration,
      incarnation: agent.turnIncarnationId,
      repoExpiries: [],
      sourceSessionId: "source-session",
      sourceAgentId: f.coordinator.id,
      runtimeCommandId: newWireCommandId(),
      state: "dispatching",
    });
    const paused = await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-direct-fork",
    });
    expect(paused.effectIds).toHaveLength(1);
    expect(
      (
        await f.db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.attemptId, attemptId))
      )[0],
    ).toMatchObject({ state: "cancelled", retryLastError: "cancelled: task paused" });
    expect(
      await f.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, agent.id)),
    ).toHaveLength(0);
    const [current] = await f.db.select().from(agents).where(eq(agents.id, agent.id));
    if (!current?.turnIncarnationId) throw new Error("worker missing after pause");
    await f.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.taskId,
        agentId: agent.id,
        previousLifecycleEventId: current.lastLifecycleEventId,
        dedupeKey: "raw-absent-snapshot",
        source: "runtime",
        payload: {
          type: "AgentLifecycleReconciled",
          agentId: agent.id,
          runtimeId: f.runtimeId,
          executionGeneration: current.executionGeneration,
          spawnIncarnationId: current.turnIncarnationId,
          state: "unknown",
          pid: null,
          turnEpoch: null,
          runtimeObservedState: "unknown",
          runtimeObservedTurnEpoch: null,
          runtimeObservedAt: new Date().toISOString(),
          processAbsent: true,
        },
      }),
    );
    expect(
      (
        await f.db.execute<{ id: number }>(runtimeCommittedAgentIdsSql({ runtimeId: f.runtimeId }))
      ).rows.map((r) => r.id),
    ).toContain(agent.id);
    expect(
      (
        await f.db.execute<{ occupied: boolean }>(
          sql`SELECT ${runtimeCommittedAgentSql(sql`a`, new Date())} AS occupied FROM agents a WHERE a.id=${agent.id}`,
        )
      ).rows[0]?.occupied,
    ).toBe(true);
    const [observed] = await f.db.select().from(agents).where(eq(agents.id, agent.id));
    if (!observed) throw new Error("observed owner missing");
    await f.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.taskId,
        agentId: agent.id,
        previousLifecycleEventId: observed.lastLifecycleEventId,
        dedupeKey: "exact-cancelled-fork-exit",
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: agent.id,
          runtimeId: f.runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    await f.db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(eq(taskEffects.id, paused.effectIds[0] ?? ""));
    expect(
      (
        await f.db.execute<{ id: number }>(runtimeCommittedAgentIdsSql({ runtimeId: f.runtimeId }))
      ).rows.map((r) => r.id),
    ).not.toContain(agent.id);
    expect(
      (
        await f.db.execute<{ occupied: boolean }>(
          sql`SELECT ${runtimeCommittedAgentSql(sql`a`, new Date())} AS occupied FROM agents a WHERE a.id=${agent.id}`,
        )
      ).rows[0]?.occupied,
    ).toBe(false);
  });
  it("does not turn Resume into a provider retry or quota reset", async () => {
    const f = await setup();
    const retryAt = new Date(Date.now() + 600_000);
    await f.db
      .update(agents)
      .set({ retryNotBefore: retryAt, retryReason: "quota_exceeded" })
      .where(eq(agents.id, f.coordinator.id));
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-quota",
    });
    const ownerId = await proveStop(f.db, f.coordinator.id);
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "resume-quota",
    });
    const repair = await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
    expect(repair.outcome).toBe("waiting");
    if (repair.outcome !== "waiting") throw new Error("quota must keep launch waiting");
    expect(repair.reason).toContain("quota_delay");
    expect(
      (await f.db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0]?.retryNotBefore,
    ).toEqual(retryAt);
    expect(
      await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id)),
    ).toHaveLength(0);
  });
  it("invalidates predecessor validator authority and rebinds only the exact pass to the successor", async () => {
    const f = await setup(true);
    if (!f.worker) throw new Error("worker missing");
    const [agent] = await f.db.select().from(agents).where(eq(agents.id, f.worker.id));
    if (!agent) throw new Error("validator missing");
    const result = await seedSubmittedResultV2(f.db, f.taskId);
    const seeded = await seedValidationRound(f.db, f, {
      target: { targetKind: "result", ...result },
      passes: [
        {
          kind: "result",
          status: "running",
          requestedRoleId: f.workerRoleId,
          requestedRoleSlug: "worker",
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
          requesterTaskId: f.taskId,
          validatorAgentId: agent.id,
          validatorExecutionGeneration: agent.executionGeneration,
        },
      ],
    });
    const passId = seeded.passes[0]?.id;
    if (!passId) throw new Error("pass missing");
    const todoId = ulid();
    await f.db.insert(todos).values({
      id: todoId,
      taskId: f.taskId,
      seq: 1,
      content: "review exact result",
      kind: "question",
      targetType: "agent",
      targetAgentId: agent.id,
    });
    await f.db
      .update(validations)
      .set({ assignmentTodoId: todoId })
      .where(eq(validations.id, passId));
    const oldBinding = {
      validationId: passId,
      roundId: seeded.roundId,
      taskId: f.taskId,
      planId: null,
      attemptId: result.attemptId,
      todoId,
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
    };
    await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "pause-validator-generation",
    });
    const ownerId = await proveStop(f.db, agent.id);
    await proveStop(f.db, f.coordinator.id);
    await resumeTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: "resume-validator-generation",
    });
    await reconcileAdmittedTaskResumeOwner(f.db, ownerId);
    const [rebound] = await f.db.select().from(validations).where(eq(validations.id, passId));
    expect(rebound).toMatchObject({
      id: passId,
      roundId: seeded.roundId,
      assignmentTodoId: todoId,
      status: "running",
      validatorExecutionGeneration: agent.executionGeneration + 1,
    });
    await expect(
      completeValidationPass(f.db, {
        binding: oldBinding,
        validationId: passId,
        todoId,
        summary: "old process must not complete",
        senderAgentId: agent.id,
        senderWire: agent.wireName,
        commandId: "old-validation-completion",
      }),
    ).rejects.toThrow("stale validator execution generation");
    await f.db.transaction((tx) =>
      assertValidatorPassBinding(tx, {
        ...oldBinding,
        executionGeneration: agent.executionGeneration + 1,
      }),
    );
    expect(await f.db.select().from(validations)).toHaveLength(1);
    expect((await f.db.select().from(todos).where(eq(todos.id, todoId)))[0]?.completed).toBe(false);
    await completeValidationPass(f.db, {
      binding: { ...oldBinding, executionGeneration: agent.executionGeneration + 1 },
      validationId: passId,
      todoId,
      summary: "exact successor completed",
      senderAgentId: agent.id,
      senderWire: agent.wireName,
      commandId: "successor-validation-completion",
    });
    expect(
      (await f.db.select().from(validations).where(eq(validations.id, passId)))[0],
    ).toMatchObject({
      status: "completed",
      validatorExecutionGeneration: agent.executionGeneration + 1,
    });
    expect(await f.db.select().from(validations)).toHaveLength(1);
  });
});

describe("execution pause identities and phases", () => {
  it.each(pauseMatrix)(
    "%s / %s preserves lifecycle, then admits exactly one Continue",
    async (identity, phase) => {
      const database = await createTestDatabase();
      databases.push(database);
      const { db } = database;
      const f = await seedPauseFixture(db, identity, phase);
      const before = await readPauseTaskState(db, f.taskId);
      const original = await readPauseAgent(db, f.agentId);
      expect(before).toMatchObject({
        phase: phase === "dormant" || phase === "deliverable" ? "assess" : phase,
        ...(phase === "dormant" || phase === "deliverable" ? { assessMode: phase } : {}),
      });
      const commandId = ulid();
      const input = { taskId: f.taskId, projectId: f.projectId, commandId };
      expect(await f.caller.task.pauseTask(input)).toMatchObject({
        ok: true,
        paused: true,
        commandOutcome: { replayed: false },
      });
      const paused = await readPauseTaskState(db, f.taskId);
      expect(paused.pausedAt).not.toBeNull();
      expect(paused).toMatchObject({
        phase: before.phase,
        assessMode: before.assessMode,
        phaseChangedAt: before.phaseChangedAt,
        pausedBy: f.userId,
      });
      const ownerId = await proveStop(db, f.agentId);
      expect(await readPauseAgent(db, f.agentId)).toMatchObject({
        state: "unknown",
        pid: null,
        stopReason: "task_paused",
        executionGeneration: original.executionGeneration,
        turnIncarnationId: original.turnIncarnationId,
      });
      expect(await f.caller.task.pauseTask(input)).toMatchObject({
        paused: true,
        commandOutcome: { replayed: true },
      });
      const resume = { ...input, commandId: ulid() };
      expect(await f.caller.task.resumeTask(resume)).toMatchObject({
        ok: true,
        paused: false,
        commandOutcome: { replayed: false },
      });
      expect(await readPauseTaskState(db, f.taskId)).toMatchObject({
        phase: before.phase,
        assessMode: before.assessMode,
        pausedAt: null,
        pausedBy: null,
      });
      expect(await reconcileAdmittedTaskResumeOwner(db, ownerId)).toEqual({ outcome: "succeeded" });
      expect(await f.caller.task.resumeTask(resume)).toMatchObject({
        paused: false,
        commandOutcome: { replayed: true },
      });
      expect(await reconcileAdmittedTaskResumeOwner(db, ownerId)).toEqual({ outcome: "succeeded" });
      const successor = await readPauseAgent(db, f.agentId);
      expect(successor.executionGeneration).toBe(original.executionGeneration + 1);
      expect(successor.turnIncarnationId).not.toBe(original.turnIncarnationId);
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f.agentId));
      const continues = inputs.filter((i) => i.kind === "resume_continue_nudge");
      expect(continues).toHaveLength(1);
      // A goal's coordinator resumes with its recovery steps; everyone else gets the bare continue.
      expect(continues[0]?.payload).toBe(
        identity === "goal" ? GOALIE_RESUME_CONTINUE_NUDGE : RESUME_CONTINUE_NUDGE,
      );
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId));
      expect(effects.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(1);
      expect(effects.filter((e) => e.effectKind === "runtime_stop")).toHaveLength(1);
    },
  );

  it.each(["regular", "detached", "collab", "manager"] as const)(
    "%s dormant without demand neither remembers nor launches an agent",
    async (identity) => {
      const database = await createTestDatabase();
      databases.push(database);
      const f = await seedPauseFixture(database.db, identity, "dormant", "none");
      const command = { taskId: f.taskId, projectId: f.projectId };
      await f.caller.task.pauseTask({ ...command, commandId: ulid() });
      expect((await readPauseTaskState(f.db, f.taskId)).pausedAt).not.toBeNull();
      expect(await f.caller.task.resumeTask({ ...command, commandId: ulid() })).toMatchObject({
        ok: true,
        paused: false,
      });
      expect(await readPauseTaskState(f.db, f.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
        pausedAt: null,
      });
      expect(
        await f.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.taskId, f.taskId)),
      ).toEqual([]);
      expect(await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId))).toEqual(
        [],
      );
    },
  );

  it("goal pause includes setup descendants, excludes closed and unrelated tasks, and admits its whole set or none", async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const f = await seedPauseFixture(database.db, "goal", "execute");
    const child = await seedPauseChild(f, 101, "goal", "execute", true);
    const setupChild = await seedPauseChild(f, 102, "goal", "setup");
    const closed = await seedPauseChild(f, 103, "goal", "closed");
    const other = await seedPauseChild(f, 104, "unrelated", "execute");
    const command = { userId: f.userId, taskId: f.taskId };
    const cascade = await pauseTaskExecution(f.db, { ...command, commandId: ulid() });
    expect(cascade.affectedTaskIds.sort()).toEqual([f.taskId, child.id, setupChild.id].sort());
    for (const id of cascade.affectedTaskIds)
      expect((await readPauseTaskState(f.db, id)).pausedAt).not.toBeNull();
    for (const id of [closed.id, other.id])
      expect((await readPauseTaskState(f.db, id)).pausedAt).toBeNull();
    await expect(
      resumeTaskExecution(f.db, { ...command, taskId: child.id, commandId: ulid() }),
    ).rejects.toMatchObject({ code: "paused_goal" });
    await f.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    const remembered = await f.db.select().from(taskAgentResumeOwners);
    await expect(
      resumeTaskExecution(f.db, { ...command, commandId: ulid() }),
    ).rejects.toMatchObject({ name: "TaskResumeCapacityError", requested: 2 });
    expect(await f.db.select().from(taskAgentResumeOwners)).toEqual(remembered);
    for (const id of cascade.affectedTaskIds)
      expect((await readPauseTaskState(f.db, id)).pausedAt).not.toBeNull();
    await f.db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, f.runtimeId));
    await proveStop(f.db, f.agentId);
    if (!child.agentId) throw new Error("Child coordinator missing");
    await proveStop(f.db, child.agentId);
    await resumeTaskExecution(f.db, { ...command, commandId: ulid() });
    for (const id of cascade.affectedTaskIds)
      expect((await readPauseTaskState(f.db, id)).pausedAt).toBeNull();
    expect(await readPauseTaskState(f.db, setupChild.id)).toMatchObject({
      phase: "setup",
      pausedAt: null,
    });
    expect(
      await f.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, setupChild.id)),
    ).toEqual([]);
  });

  it("child-local pause leaves goal and sibling running", async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const f = await seedPauseFixture(database.db, "goal", "execute");
    const child = await seedPauseChild(f, 101, "goal", "execute", true);
    const sibling = await seedPauseChild(f, 102, "goal", "execute", true);
    const command = { taskId: child.id, userId: f.userId, commandId: ulid() };
    expect(await pauseTaskExecution(f.db, command)).toMatchObject({ affectedTaskIds: [child.id] });
    expect((await readPauseTaskState(f.db, child.id)).pausedAt).not.toBeNull();
    for (const id of [f.taskId, sibling.id])
      expect((await readPauseTaskState(f.db, id)).pausedAt).toBeNull();
    await resumeTaskExecution(f.db, { ...command, commandId: ulid() });
    expect((await readPauseTaskState(f.db, child.id)).pausedAt).toBeNull();
  });
  it("goal cascade retains an unproved child-local pause stop without duplicating its fact", async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const f = await seedPauseFixture(database.db, "goal", "execute");
    const child = await seedPauseChild(f, 101, "goal", "execute", true);
    if (!child.agentId) throw new Error("Child coordinator missing");
    const original = await readPauseAgent(f.db, child.agentId);
    await pauseTaskExecution(f.db, { taskId: child.id, userId: f.userId, commandId: ulid() });
    const childState = await readPauseTaskState(f.db, child.id);
    expect(childState.pausedAt).not.toBeNull();
    const readChildFacts = async () =>
      (await f.db.select().from(events).where(eq(events.taskId, child.id))).filter(
        (e) =>
          e.eventType === "TaskExecutionPaused" || e.eventType === "AgentLifecycleStopRequested",
      );
    const pauseFacts = await readChildFacts();
    expect(pauseFacts).toHaveLength(2);
    const readChildOwners = () =>
      f.db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.taskId, child.id));
    const readChildScopes = () =>
      f.db.select().from(taskAgentPauseScopes).where(eq(taskAgentPauseScopes.taskId, child.id));
    const remembered = await readChildOwners();
    const scopes = await readChildScopes();
    expect(scopes).toHaveLength(1);
    expect(remembered).toHaveLength(1);
    const stops = (
      await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, child.id))
    ).filter((e) => e.effectKind === "runtime_stop");
    expect(stops).toHaveLength(1);
    expect(remembered[0]).toMatchObject({
      state: "remembered",
      stopEffectId: stops[0]?.id,
      stopProvenAt: null,
      stopProofId: null,
    });
    const cascade = await pauseTaskExecution(f.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: ulid(),
    });
    expect(cascade.affectedTaskIds.sort()).toEqual([f.taskId, child.id].sort());
    expect((await readPauseTaskState(f.db, f.taskId)).pausedAt).not.toBeNull();
    expect(await readPauseTaskState(f.db, child.id)).toMatchObject({
      pausedAt: childState.pausedAt,
      lastLifecycleEventId: childState.lastLifecycleEventId,
    });
    expect(await readChildFacts()).toEqual(pauseFacts);
    expect(await readChildOwners()).toEqual(remembered);
    expect(await readChildScopes()).toEqual(scopes);
    expect(
      (await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, child.id))).filter(
        (e) => e.effectKind === "runtime_stop",
      ),
    ).toEqual(stops);
    await expect(
      resumeTaskExecution(f.db, { taskId: child.id, userId: f.userId, commandId: ulid() }),
    ).rejects.toMatchObject({ code: "paused_goal" });

    const resume = { taskId: f.taskId, userId: f.userId, commandId: ulid() };
    await f.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    await expect(resumeTaskExecution(f.db, resume)).rejects.toMatchObject({
      name: "TaskResumeCapacityError",
      requested: 2,
    });
    expect(await readChildOwners()).toEqual(remembered);
    for (const id of cascade.affectedTaskIds)
      expect((await readPauseTaskState(f.db, id)).pausedAt).not.toBeNull();

    await f.db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, f.runtimeId));
    await proveStop(f.db, f.agentId);
    const childOwnerId = await proveStop(f.db, child.agentId);
    expect(childOwnerId).toBe(remembered[0]?.id);
    await resumeTaskExecution(f.db, resume);
    for (const id of cascade.affectedTaskIds)
      expect((await readPauseTaskState(f.db, id)).pausedAt).toBeNull();
    expect(await reconcileAdmittedTaskResumeOwner(f.db, childOwnerId)).toEqual({
      outcome: "succeeded",
    });
    expect(await resumeTaskExecution(f.db, resume)).toMatchObject({ replayed: true });
    expect(await reconcileAdmittedTaskResumeOwner(f.db, childOwnerId)).toEqual({
      outcome: "succeeded",
    });
    const successor = await readPauseAgent(f.db, child.agentId);
    expect(successor.executionGeneration).toBe(original.executionGeneration + 1);
    expect(successor.turnIncarnationId).not.toBe(original.turnIncarnationId);
    const inputs = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, child.agentId));
    expect(inputs.filter((i) => i.kind === "resume_continue_nudge")).toHaveLength(1);
    const effects = await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, child.id));
    expect(effects.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(1);
    expect(effects.filter((e) => e.effectKind === "runtime_stop")).toHaveLength(1);
  });
  it("pausing a collab facilitator does not pause its child", async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const f = await seedPauseFixture(database.db, "collab", "execute");
    const child = await seedPauseChild(f, 101, "collab", "execute", true);
    const input = { taskId: f.taskId, userId: f.userId, commandId: ulid() };
    expect(await pauseTaskExecution(f.db, input)).toMatchObject({ affectedTaskIds: [f.taskId] });
    expect((await readPauseTaskState(f.db, child.id)).pausedAt).toBeNull();
    if (!child.agentId) throw new Error("Child coordinator missing");
    expect(await readPauseAgent(f.db, child.agentId)).toMatchObject({
      state: "idle",
      stopReason: null,
    });
  });
  it.each(["created", "completed"] as const)(
    "refuses Pause and Resume for a %s root",
    async (taskStatus) => {
      const database = await createTestDatabase();
      databases.push(database);
      const f = await scaffoldTask(database.db, {
        taskStatus,
        coordinatorState: "unknown",
        withWorker: false,
      });
      const input = { taskId: f.taskId, userId: f.userId, commandId: ulid() };
      await expect(pauseTaskExecution(database.db, input)).rejects.toMatchObject({
        code: "invalid_state",
      });
      await expect(
        resumeTaskExecution(database.db, { ...input, commandId: ulid() }),
      ).rejects.toMatchObject({ code: "invalid_state" });
      expect((await readPauseTaskState(database.db, f.taskId)).pausedAt).toBeNull();
    },
  );
});

it("refuses Pause and Resume for the user's PAT host through the browser command ingress", async () => {
  const database = await createTestDatabase();
  databases.push(database);
  const { db } = database;
  const { getAuth } = await import("@/server/auth/auth");
  const { createTRPCContext } = await import("@/server/trpc/context");
  const { appRouter } = await import("@/server/trpc/router");
  const { ensureManagerTask } = await import("@/server/engine/manager-provisioning");
  const { headers, userId, organizationId } = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "pause-pat@example.com",
    password: "password12345",
    handle: "pause-pat",
    organizationHandle: "pause-pat-org",
  });
  const f = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    withWorker: false,
    taskStatus: "created",
  });
  const host = await ensureManagerTask(db, { projectId: f.projectId, userId });
  const agent = await seedClientMcpAgent(db, {
    taskId: host.id,
    roleId: f.coordinatorRoleId,
    agentConfig: { type: "claude", model: "none" },
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  const caller = appRouter.createCaller(ctx);
  const input = { projectId: f.projectId, taskId: host.id, commandId: ulid() };
  await expect(caller.task.pauseTask(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.task.resumeTask({ ...input, commandId: ulid() })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(await readPauseTaskState(db, host.id)).toMatchObject({ phase: "setup", pausedAt: null });
  expect(await readPauseAgent(db, agent.id)).toMatchObject({
    state: "unknown",
    runtimeId: null,
    pid: null,
    stopReason: null,
  });
  expect(
    await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.taskId, host.id)),
  ).toEqual([]);
  expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, host.id))).toEqual([]);
});
