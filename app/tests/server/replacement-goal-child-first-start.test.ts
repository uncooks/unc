import type { WebSocket } from "ws";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { armReplacementStartFailureRepair } from "@/server/engine/replacement-start-failure-repair";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import * as terminalLease from "@/server/task-state/terminal-lease";
import { childStatusEffects, updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { flushBackgroundWork } from "@/server/engine/background";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  documentKinds,
  events,
  pendingAgentInputs,
  projectSerials,
  projects,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  taskChannels,
  validationFindings,
  workflows,
} from "@/server/db/schema";
import { preDeleteWave1ProjectData } from "@/server/db/wave1-deletion";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { taskLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import {
  GENERAL_DOCUMENT_KIND_DESCRIPTION,
  GENERAL_DOCUMENT_KIND_NAME,
} from "@/lib/document-markdown";
import { renderGoalChildFindingPacket } from "@/server/engine/messages";
import { renderChannelSection } from "@/server/engine/messages/channels";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { FrozenDocumentManifestRefusalError } from "@/server/engine/document-manifest";
import { mcpCreateGoalChild, mcpUpdateChild } from "@/server/engine/goal-tools";
import { resolveReplacementStart } from "@/server/engine/task-meta-view";
import { formatTaskRef } from "@/lib/unc-ref";
import { initiateAgentShutdown } from "@/server/engine/lifecycle";
import { releaseTodosForRetiredAgent } from "@/server/engine/agent-retire";
import { ensurePendingInputsDrainable } from "@/server/engine/delivery";
import { buildTaskAssignment } from "@/server/engine/lifecycle";
import { resumeTaskFromFailed } from "@/server/engine/review";
import {
  PENDING_INPUT_CLAIM_TTL_MS,
  settleInitialAssignmentConsumptionWithWriter,
  sweepLostPendingInputDeliveries,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import { requestBrowserAgentStop } from "@/server/engine/browser-agent-actions";
import { renderResultContract } from "@/server/engine/messages";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { resolveTaskState } from "@/server/task-state/resolve";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import {
  inspectActiveAgentsSnapshot,
  installActiveAgentsSnapshot,
} from "@/server/runtime/state-stream-order";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, type ScaffoldResult } from "../helpers/fixtures";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import * as routedStart from "@/server/engine/routed-task-start";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
  testSignalId,
  TEST_EXECUTION_IDENTITY,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { seedGoalChildResultAtAttemptFive } from "../helpers/result-fixtures";
import {
  connectReplacementRuntime,
  REPLACEMENT_AUTHORIZED_CHANGE,
  REPLACEMENT_SNAPSHOT_BRANCH,
  REPLACEMENT_SNAPSHOT_HEAD,
  seedReplacementFindingSet,
} from "../helpers/replacement-goal-child";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";

const sentCommands = vi.hoisted(() => [] as RuntimeCommandBody[]);
const spawnRefusal = vi.hoisted(() => ({ error: null as Error | null }));

// Keep delivery real so the committed AgentSpawned gate controls assignment readiness.
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(async (...args) => {
      sentCommands.push(args[1]);
      if (args[1].type === "SpawnAgent" && spawnRefusal.error) {
        await runSendBoundary(args);
        throw spawnRefusal.error;
      }
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type === "ProviderOp" && command.op.type === "probe") {
        expect(command).toMatchObject({ provider: "github", repoUrl: "https://github.com/o/r" });
        return {
          ...ack,
          result: {
            ok: true,
            value: { gitProvider: "github", defaultBranch: "main", repoId: "7" },
          },
        };
      }
      return ack;
    }),
  };
});

beforeEach(() => {
  sentCommands.length = 0;
  spawnRefusal.error = null;
  resetRuntimeConnectionsForTests();
});

interface ReplacementFixture {
  scaffold: ScaffoldResult;
  runtimeId: string;
  authority: SessionAuthority;
  sourceTaskId: string;
  replacementTaskId: string;
  result: Awaited<ReturnType<typeof seedGoalChildResultAtAttemptFive>>;
  findings: Awaited<ReturnType<typeof seedReplacementFindingSet>>;
  assignment: string;
}

async function seedRuntimeGoalScaffold(db: TestDb): Promise<ScaffoldResult> {
  const bootstrap = await createTestRuntime(db, {
    accountId: ulid(),
  });
  const seeded = await seedWorkflowWithTwoAgents(db, {
    coordinatorRuntimeId: bootstrap.runtimeId,
    workerRuntimeId: bootstrap.runtimeId,
    executionIdentity: TEST_EXECUTION_IDENTITY,
    taskStatus: "running",
  });
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, seeded.projectId));
  const [workflow] = await db
    .select({ coordinatorRoleId: workflows.coordinatorRoleId })
    .from(workflows)
    .where(eq(workflows.id, seeded.workflowId));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
  const [coordinator] = await db
    .select({ id: agents.id, wireName: agents.wireName })
    .from(agents)
    .where(eq(agents.id, seeded.coordinatorAgentId));
  const [worker] = await db
    .select({ id: agents.id, wireName: agents.wireName, roleId: agents.roleId })
    .from(agents)
    .where(eq(agents.id, seeded.workerAgentId));
  if (!project || !workflow || !task || !coordinator || !worker) {
    throw new Error("runtime goal scaffold is incomplete");
  }
  const projectSlug = project.slug.toLowerCase();
  await db.update(projects).set({ slug: projectSlug }).where(eq(projects.id, seeded.projectId));
  await db
    .insert(projectSerials)
    .values({ projectId: seeded.projectId, kind: "task", value: task.number })
    .onConflictDoUpdate({
      target: [projectSerials.projectId, projectSerials.kind],
      set: { value: sql`GREATEST(${projectSerials.value}, ${task.number})` },
    });
  await db.update(agents).set({ state: "working" }).where(eq(agents.id, seeded.coordinatorAgentId));
  return {
    accountId: seeded.accountId,
    userId: seeded.userId,
    membershipId: seeded.membershipId,
    projectId: seeded.projectId,
    projectSlug,
    workflowId: seeded.workflowId,
    taskId: seeded.taskId,
    taskNumber: task.number,
    taskTitle: task.title,
    coordinatorRoleId: workflow.coordinatorRoleId,
    workerRoleId: worker.roleId,
    coordinator,
    worker: { id: worker.id, wireName: worker.wireName },
  };
}

async function seedReplacement(
  db: TestDb,
  maxAgents: number | null = 1,
  options: { deferStart?: boolean } = {},
): Promise<ReplacementFixture> {
  const scaffold = await seedRuntimeGoalScaffold(db);
  await updateTaskPolicy(db, scaffold.taskId, { kind: "goal", requirePlanApproval: false });
  await db
    .update(taskStates)
    .set({ phase: "execute" })
    .where(eq(taskStates.taskId, scaffold.taskId));
  const { runtimeId, authority } = await connectReplacementRuntime(db, scaffold, scaffold.taskId);
  const session = buildMcpSession(scaffold, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: scaffold.taskId,
  });
  const source = await mcpCreateGoalChild(
    db,
    session,
    {
      user_managed: false,
      title: "Frozen source",
      assignment: "Original work",
      workflow: "Default",
    },
    undefined,
    { commandId: "replacement-fixture-source" },
  );
  await flushBackgroundWork();
  await db.transaction(async (tx) => {
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, source.taskDbId))
      .for("update");
    if (!state) throw new Error("source lifecycle missing");
    const executed = await appendAndProjectTaskLifecycle(tx, {
      taskId: source.taskDbId,
      previousLifecycleEventId: state.lastLifecycleEventId,
      dedupeKey: "replacement-fixture-source-execute",
      source: "agent",
      payload: { type: "TaskExecutionStarted", cycle: state.cycle, planId: null },
    });
    if (!executed.applied) throw new Error("source did not enter execution");
  });
  await db
    .update(agents)
    .set({
      state: "unknown",
      pid: null,
      worktreePath: "/tmp/frozen-source",
      branchName: REPLACEMENT_SNAPSHOT_BRANCH,
    })
    .where(and(eq(agents.taskId, source.taskDbId), eq(agents.wireName, "coordinator")));
  const result = await seedGoalChildResultAtAttemptFive(db, source.taskDbId, {
    snapshotBranch: REPLACEMENT_SNAPSHOT_BRANCH,
    snapshotHeadSha: REPLACEMENT_SNAPSHOT_HEAD,
  });
  // Hold automatic dispatch behind the goalie while exercising first-start owners.
  await db.update(runtimes).set({ maxAgents }).where(eq(runtimes.id, runtimeId));
  const findings = await seedReplacementFindingSet(db, scaffold, source.taskDbId, result);
  const assignment = "Finish the repair from the frozen source.";
  sentCommands.length = 0;
  const deferredStart = options.deferStart
    ? vi.spyOn(routedStart, "startRoutedTask").mockResolvedValueOnce("waiting")
    : null;
  const replacement = await mcpCreateGoalChild(
    db,
    session,
    {
      user_managed: false,
      title: "Replacement child",
      assignment,
      workflow: "Default",
      from_result: result.attempt_ref,
    },
    undefined,
    { commandId: "replacement-fixture-destination" },
  ).finally(() => deferredStart?.mockRestore());
  return {
    scaffold,
    runtimeId,
    authority,
    sourceTaskId: source.taskDbId,
    replacementTaskId: replacement.taskDbId,
    result,
    findings,
    assignment,
  };
}

async function startReplacement(db: TestDb, fixture: ReplacementFixture) {
  await routedStart.startRoutedTask(db, fixture.replacementTaskId);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.replacementTaskId));
  if (!task) throw new Error("replacement first-start fixture is incomplete");
  await flushBackgroundWork();
  const [coordinator] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, fixture.replacementTaskId), eq(agents.wireName, "coordinator")));
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, fixture.replacementTaskId),
        eq(taskEffects.effectKind, "runtime_spawn"),
      ),
    );
  const [assignment] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, fixture.replacementTaskId));
  if (!coordinator || !effect || !assignment || assignment.notificationId === null) {
    throw new Error("started replacement fixture is incomplete");
  }
  return {
    task,
    coordinator,
    effect,
    assignment,
    notificationId: assignment.notificationId,
  };
}

async function installSignalEpoch(db: TestDb, fixture: ReplacementFixture): Promise<void> {
  const snapshot = activeAgentsSignal([], fixture.authority.connectionId, {
    streamEpoch: TEST_STREAM_EPOCH,
    stateSequenceHighWater: 0,
  });
  expect(await inspectActiveAgentsSnapshot(db, fixture.authority, snapshot)).toEqual({
    accepted: true,
  });
  expect(
    await db.transaction((tx) => installActiveAgentsSnapshot(tx, fixture.authority, snapshot)),
  ).toBe(true);
}

async function expectedFirstBlock(db: TestDb, fixture: ReplacementFixture): Promise<string> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.replacementTaskId));
  if (!task) throw new Error("replacement task is missing");
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, task.projectId));
  if (!project) throw new Error("replacement project is missing");
  const refs = await formatValidationFindingIds(db, [
    fixture.findings.fix.findingId,
    fixture.findings.approveChange.findingId,
  ]);
  const fixRef = refs.get(fixture.findings.fix.findingId);
  const approveRef = refs.get(fixture.findings.approveChange.findingId);
  if (!fixRef || !approveRef) throw new Error("replacement finding refs are missing");
  const packet = renderGoalChildFindingPacket({
    resultAttemptRef: fixture.result.attempt_ref,
    findings: [
      {
        ref: fixRef,
        severity: "BLOCKER",
        decision: "fix",
        comment: "The replacement must fix this regression.",
        authorizedChange: null,
        title: "Repair the parser boundary",
        detail: "Reject truncated input before decoding.",
      },
      {
        ref: approveRef,
        severity: "MAJOR",
        decision: "answer",
        comment: "This scope change is authorized.",
        authorizedChange: REPLACEMENT_AUTHORIZED_CHANGE,
        title: "Apply the approved response change",
        detail: "The response may expose the new stable field.",
      },
    ],
    assignment: fixture.assignment,
    bootstrap: buildTaskAssignment(
      withTaskExecutionPolicy({
        ...task,
        ref: formatTaskRef(project.slug, task.number),
        resultContract: renderResultContract(await resolveResultPolicy(db, task.id)),
      }),
    ),
  });
  return `${packet}\n\n${renderChannelSection([], true)}`;
}

describe("replacement goal-child first start", () => {
  it("uses a pre-start assignment edit with the frozen finding packet", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db, null, { deferStart: true });
      // Setup shows the frozen source as the start point; the goal is only inherited.
      expect(await resolveReplacementStart(db, fixture.replacementTaskId)).toEqual({
        branch: REPLACEMENT_SNAPSHOT_BRANCH,
        headSha: REPLACEMENT_SNAPSHOT_HEAD,
      });
      expect(await resolveReplacementStart(db, fixture.sourceTaskId)).toBeNull();

      const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.replacementTaskId));
      if (!task) throw new Error("replacement task is missing");
      const session = buildMcpSession(fixture.scaffold, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: fixture.scaffold.taskId,
      });
      const editedAssignment = "Continue with the corrected assignment.";
      await mcpUpdateChild(db, session, {
        task_id: formatTaskRef(fixture.scaffold.projectSlug, task.number),
        content: editedAssignment,
        brief: "Read the frozen findings before editing.",
      });
      await db
        .update(validationFindings)
        .set({ title: "finding changed after the assignment edit" })
        .where(eq(validationFindings.id, fixture.findings.fix.findingId));

      await db.insert(taskChannels).values({
        taskId: fixture.replacementTaskId,
        provider: "fixture",
        kind: "public",
        logicalKey: "web",
        coordinates: {},
        result: false,
      });
      const started = await startReplacement(db, fixture);
      expect(started.assignment.payload).toContain("## Task channels");
      expect(started.assignment.payload).toContain("fixture/public");
      expect(started.assignment.payload.match(/## Task channels/g)).toHaveLength(1);
      expect(started.assignment.payload).toContain(editedAssignment);
      expect(started.assignment.payload).toContain("Repair the parser boundary");
      expect(started.assignment.payload).not.toContain(fixture.assignment);
      expect(started.assignment.payload).not.toContain("finding changed after the assignment edit");
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("dispatches and reconstructs the exact frozen branch payload and assignment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db, null);

      const exactPacket = await expectedFirstBlock(db, fixture);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.replacementTaskId));
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(
          and(eq(agents.taskId, fixture.replacementTaskId), eq(agents.wireName, "coordinator")),
        );
      if (!task || !coordinator) throw new Error("replacement first-start fixture is incomplete");

      await db
        .update(validationFindings)
        .set({ title: "mutated finding after create_child" })
        .where(eq(validationFindings.id, fixture.findings.fix.findingId));

      spawnRefusal.error = new CommandAckRejectedError(
        "first-spawn",
        "workspace cleanup is in progress",
        "workspace_cleanup_in_progress",
      );
      await executeCanonicalFirstStart(db, {
        task,
        coordinatorRoleId: fixture.scaffold.coordinatorRoleId,
        runtimeId: fixture.runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: `routing-start:${fixture.replacementTaskId}` },
        ingress: "scheduler",
      });

      await flushBackgroundWork();
      spawnRefusal.error = null;
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, task.id),
              eq(taskEffects.effectKind, "base_branch_provision"),
            ),
          ),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, task.id),
              eq(taskEffects.effectKind, "db_repair"),
              sql`${taskEffects.payload}->>'repairKey' LIKE 'replacement_start_failure:%'`,
            ),
          ),
      ).toEqual([]);
      const firstSpawn = sentCommands.find(
        (command): command is Extract<RuntimeCommandBody, { type: "SpawnAgent" }> =>
          command.type === "SpawnAgent",
      );
      expect(firstSpawn?.gitConfig?.worktree).toEqual({
        type: "Branch",
        parentBranch: REPLACEMENT_SNAPSHOT_BRANCH,
        branch: `unc/${task.slug}-${String(task.number)}/coordinator`,
        localStartPoint: true,
        expectedParentSha: REPLACEMENT_SNAPSHOT_HEAD,
      });
      // The packet is held as durable intent until AgentSpawned commits.
      expect(sentCommands.filter((command) => command.type === "SendInput")).toEqual([]);
      const [intent] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, task.id));
      expect(intent).toMatchObject({
        payload: exactPacket,
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
      });
      expect(intent?.payload).toContain(fixture.assignment);
      const earlierRefs = await formatValidationFindingIds(db, [
        fixture.findings.earlierUndecided.findingId,
      ]);
      const earlierRef = earlierRefs.get(fixture.findings.earlierUndecided.findingId);
      if (!earlierRef) throw new Error("earlier finding ref is missing");
      expect(exactPacket).not.toContain(earlierRef);

      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")));
      if (!effect) throw new Error("replacement runtime spawn effect is missing");
      expect(effect).toMatchObject({
        state: "pending",
        dispatchedAt: null,
        dispatchConnectionSeq: null,
        dispatchInstanceId: null,
      });
      expect(
        await dispatchRuntimeSpawnEffectById(db, effect.id, {
          now: await effectRetryClock(db, { effectIds: [effect.id] }),
        }),
      ).not.toBe("stale");
      const spawns = sentCommands.filter(
        (command): command is Extract<RuntimeCommandBody, { type: "SpawnAgent" }> =>
          command.type === "SpawnAgent",
      );
      expect(spawns).toHaveLength(2);
      expect(spawns[1]?.gitConfig?.worktree).toEqual(firstSpawn?.gitConfig?.worktree);

      await db
        .update(tasks)
        .set({ content: "mutated after first start" })
        .where(eq(tasks.id, task.id));
      await db
        .update(validationFindings)
        .set({ title: "mutated finding after first start" })
        .where(eq(validationFindings.id, fixture.findings.fix.findingId));
      const [currentTask] = await db.select().from(tasks).where(eq(tasks.id, task.id));
      if (!currentTask) throw new Error("replacement task disappeared");
      await expect(
        executeCanonicalFirstStart(db, {
          task: currentTask,
          coordinatorRoleId: fixture.scaffold.coordinatorRoleId,
          runtimeId: fixture.runtimeId,
          spawnConfig: coordinator.agentConfig,
          autoResumeOnQuota: false,
          action: { commandId: `routing-start:${fixture.replacementTaskId}` },
          ingress: "scheduler",
        }),
      ).resolves.toMatchObject({ replayed: true });
      await flushBackgroundWork();
      expect(sentCommands.filter((command) => command.type === "SendInput")).toEqual([]);
      expect(
        (
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id))
        )[0],
      ).toMatchObject({
        payload: exactPacket,
        dispatchClaimedAt: null,
        deliveryAttemptId: null,
      });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "terminally settles a replacement first assignment refused by its frozen manifest, busy=%s",
    async (busy) => {
      const { db, pglite } = await createTestDatabase();
      let restore: (() => void) | undefined;
      try {
        const fixture = await seedReplacement(db, 1, { deferStart: true });
        await db.insert(documentKinds).values({
          id: ulid(),
          projectId: fixture.scaffold.projectId,
          name: GENERAL_DOCUMENT_KIND_NAME,
          description: GENERAL_DOCUMENT_KIND_DESCRIPTION,
        });
        const document = await createDocumentAsHuman(
          db,
          { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId },
          {
            placement: "library",
            title: "Replacement startup contract",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "# Required before the first turn",
            rationale: "Exercise terminal manifest refusal for a replacement assignment.",
          },
        );
        await grantDocumentAttachmentAsHuman(
          db,
          { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId },
          {
            documentId: document.id,
            taskId: fixture.replacementTaskId,
            revisionId: document.revision.id,
            role: "reference",
            agentAccess: "read",
          },
        );
        const started = await startReplacement(db, fixture);
        expect(started.assignment.documentManifest).toEqual([
          expect.objectContaining({ ref: document.resultRef }),
        ]);
        await revokeDocumentAttachmentAsHuman(
          db,
          { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId },
          { documentId: document.id, taskId: fixture.replacementTaskId },
        );
        await db
          .update(agents)
          .set({ state: "idle", pid: 42 })
          .where(eq(agents.id, started.coordinator.id));
        sentCommands.length = 0;
        if (busy) {
          const guard = vi
            .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
            .mockRejectedValueOnce(
              new terminalLease.TaskTerminalLeaseBusyError(fixture.replacementTaskId),
            );
          restore = () => {
            guard.mockRestore();
          };
        }

        await expect(
          dispatchPendingInputsForAgent(db, started.coordinator.id, {
            authority: fixture.authority,
            throwOnDirectFailure: true,
          }),
        ).rejects.toBeInstanceOf(FrozenDocumentManifestRefusalError);
        expect(sentCommands).toEqual([]);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, started.assignment.id)),
        ).toEqual([]);
        await expect(resolveTaskState(db, fixture.replacementTaskId)).resolves.toMatchObject({
          phase: "closed",
          outcome: "error",
        });
        const [closed] = await db
          .select({ replacementSourceAttemptId: tasks.replacementSourceAttemptId })
          .from(tasks)
          .where(eq(tasks.id, fixture.replacementTaskId));
        expect(closed?.replacementSourceAttemptId).toBeNull();

        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, fixture.replacementTaskId)),
        ).toEqual([]);
      } finally {
        restore?.();
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(
    [
      "ExpectedParentRefMoved: expected bbbbbbb, found ccccccc",
      "ExpectedParentRefAbsent: unc/frozen-source/coordinator",
      "ExpectedParentRefResolveFailed: invalid frozen ref",
      "SpawnFailed: coordinator CLI could not start",
    ].flatMap((failureReason) =>
      [false, true].map((userManaged) => ({ failureReason, userManaged })),
    ),
  )(
    "archives an unconsumed replacement on $failureReason, member-managed=$userManaged",
    async ({ failureReason, userManaged }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedReplacement(db);
        const started = await startReplacement(db, fixture);
        const snapshot = started.coordinator.executionRepo;
        if (snapshot?.kind !== "git" || !snapshot.effectiveRepoUrl || !snapshot.verifiedOwner) {
          throw new Error("replacement coordinator is missing verified repository evidence");
        }
        const repository = {
          repoUrl: snapshot.effectiveRepoUrl,
          verifiedOwner: snapshot.verifiedOwner,
        };
        await updateTaskPolicy(db, fixture.sourceTaskId, { userManaged });
        await updateTaskPolicy(db, fixture.replacementTaskId, { userManaged });
        expect(started.notificationId).not.toBeNull();
        await db
          .update(agents)
          .set({ state: "working" })
          .where(eq(agents.id, started.coordinator.id));
        await installSignalEpoch(db, fixture);
        const sourceBefore = await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, fixture.sourceTaskId))
          .then((rows) => rows[0]);
        const sourceCoordinatorBefore = await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, fixture.sourceTaskId), eq(agents.wireName, "coordinator")))
          .then((rows) => rows[0]);
        if (!sourceBefore || !sourceCoordinatorBefore) {
          throw new Error("replacement source witness is missing");
        }

        const socket = {
          readyState: 1,
          messages: [] as string[],
          send(data: string) {
            this.messages.push(data);
          },
        };
        const stop = registerUiTaskSubscriber(
          fixture.scaffold.taskId,
          // eslint-disable-next-line @typescript-eslint/no-restricted-types
          socket as unknown as WebSocket,
          "concise",
          {
            accountId: fixture.scaffold.accountId,
            membershipId: fixture.scaffold.membershipId,
            projectId: fixture.scaffold.projectId,
            userId: fixture.scaffold.userId,
          },
        );
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "SpawnFailed",
            agentId: String(started.coordinator.id),
            executionGeneration: started.coordinator.executionGeneration,
            spawnIncarnationId: started.coordinator.turnIncarnationId,
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequence: 1,
            error: failureReason,
          }),
          testSignalContext({
            runtimeId: fixture.runtimeId,
            connectionId: fixture.authority.connectionId,
            sessionAuthority: fixture.authority,
            signalId: testSignalId(10 + failureReason.length),
          }),
        );

        const [released] = await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, fixture.replacementTaskId));
        expect(released).toMatchObject({ replacementSourceAttemptId: null });
        expect(released?.errorArchivedAt).not.toBeNull();
        expect(await resolveTaskState(db, fixture.replacementTaskId)).toMatchObject({
          phase: "closed",
          outcome: "error",
        });
        expect(
          await db
            .select({
              taskId: taskEffects.taskId,
              effectKind: taskEffects.effectKind,
              target: taskEffects.target,
              payload: taskEffects.payload,
            })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, fixture.replacementTaskId),
                eq(taskEffects.effectKind, "worktree_cleanup"),
              ),
            ),
        ).toEqual([
          {
            taskId: fixture.replacementTaskId,
            effectKind: "worktree_cleanup",
            target: String(started.coordinator.id),
            payload: {
              worktreePath: started.coordinator.worktreePath,
              runtimeId: started.coordinator.runtimeId,
              executionGeneration: started.coordinator.executionGeneration,
              spawnIncarnationId: started.coordinator.turnIncarnationId,
              repository,
            },
          },
        ]);
        // `TaskFailed` belongs to the closed replacement, not to the goal task
        // the goalie is watching, so the notice queued for the goalie owes the
        // goal's transcript a row of its own.
        const [goalieNotice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(
              pendingAgentInputs.notificationId,
              `replacement-start-failure:${fixture.replacementTaskId}`,
            ),
          );
        const goalNotices = await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, fixture.scaffold.taskId), eq(events.eventType, "SystemInput")),
          );
        if (userManaged) {
          expect(goalieNotice).toBeUndefined();
          expect(goalNotices).toEqual([]);
          expect(
            (await childStatusEffects(db, fixture.replacementTaskId)).filter(
              (row) => row.status === "closed",
            ),
          ).toHaveLength(1);
        } else {
          expect(goalieNotice?.taskId).toBe(fixture.scaffold.taskId);
          expect(goalNotices).toHaveLength(1);
          const goalPayload = goalNotices[0]?.payload;
          if (goalPayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
          expect(goalPayload.kind).toBe("goal_replacement_notice");
          expect(goalPayload.text).toBe(goalieNotice?.payload);
          expect(goalNotices[0]?.agentId).toBe(goalieNotice?.targetAgentId);
          expect(
            socket.messages.some(
              (text) =>
                text.includes('"transition":"replacement_failed"') &&
                text.includes(fixture.replacementTaskId),
            ),
          ).toBe(true);
        }
        stop();

        const taskFailed = (
          await db.select().from(events).where(eq(events.taskId, fixture.replacementTaskId))
        ).findLast((event) => event.eventType === "TaskFailed");
        const failedPayload = taskLifecycleEventPayloadSchema.parse(taskFailed?.payload);
        expect(failedPayload).toMatchObject({ type: "TaskFailed", cause: "runtime" });
        expect(failedPayload.type === "TaskFailed" ? failedPayload.failureReason : null).toContain(
          failureReason,
        );
        expect(
          await db
            .select({
              id: validationFindings.id,
              carriedToTaskId: validationFindings.carriedToTaskId,
            })
            .from(validationFindings)
            .where(
              inArray(validationFindings.id, [
                fixture.findings.fix.findingId,
                fixture.findings.approveChange.findingId,
                fixture.findings.earlierUndecided.findingId,
              ]),
            )
            .orderBy(validationFindings.id),
        ).toEqual(
          [
            fixture.findings.fix.findingId,
            fixture.findings.approveChange.findingId,
            fixture.findings.earlierUndecided.findingId,
          ]
            .toSorted()
            .map((id) => ({ id, carriedToTaskId: null })),
        );
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.notificationId, started.notificationId)),
        ).toEqual([]);
        expect(await resolveTaskState(db, fixture.sourceTaskId)).toMatchObject({
          phase: "assess",
        });
        expect(await db.select().from(tasks).where(eq(tasks.id, fixture.sourceTaskId))).toEqual([
          expect.objectContaining({
            id: sourceBefore.id,
            errorArchivedAt: null,
            runtimeId: sourceBefore.runtimeId,
          }),
        ]);
        expect(
          await db.select().from(agents).where(eq(agents.id, sourceCoordinatorBefore.id)),
        ).toEqual([
          expect.objectContaining({
            worktreePath: sourceCoordinatorBefore.worktreePath,
          }),
        ]);

        expect(
          await resumeTaskFromFailed(db, fixture.replacementTaskId, {
            userId: fixture.scaffold.userId,
            source: "user",
          }),
        ).toBe("archived");
        const spawnCount = sentCommands.filter((command) => command.type === "SpawnAgent").length;
        await db
          .update(taskEffects)
          .set({
            state: "pending",
            availableAt: new Date(0),
            leaseToken: null,
            leaseExpiresAt: null,
            ambiguousAt: null,
            ambiguityDetail: null,
            attemptState: null,
            dispatchedAt: null,
          })
          .where(eq(taskEffects.id, started.effect.id));
        expect(
          await dispatchRuntimeSpawnEffectById(db, started.effect.id, {
            now: await effectRetryClock(db, { effectIds: [started.effect.id] }),
          }),
        ).toBe("stale");
        expect(sentCommands.filter((command) => command.type === "SpawnAgent")).toHaveLength(
          spawnCount,
        );
        const closedState = await resolveTaskState(db, fixture.replacementTaskId);
        if (closedState?.phase !== "closed") throw new Error("released task did not stay closed");
        await expect(
          runGuardedReopenCommand(db, {
            taskId: fixture.replacementTaskId,
            terminalEventId: closedState.transitionId,
            commandId: `reopen-archived-${failureReason.slice(0, 24)}`,
            expectedRevision: closedState.revision,
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: { type: "retry_error", toPhase: "execute" },
          }),
        ).rejects.toThrow("archived task cannot be reopened");

        if (!userManaged) {
          const session = buildMcpSession(fixture.scaffold, "coordinator", {
            taskKind: "goal",
            isGoalie: true,
            scopeTaskId: fixture.scaffold.taskId,
          });
          const fresh = await mcpCreateGoalChild(
            db,
            session,
            {
              user_managed: false,
              title: "Fresh replacement",
              assignment: "Retry the frozen repair.",
              workflow: "Default",
              from_result: fixture.result.attempt_ref,
            },
            undefined,
            { commandId: `fresh-replacement-${failureReason.slice(0, 24)}` },
          );
          expect(await db.select().from(tasks).where(eq(tasks.id, fresh.taskDbId))).toEqual([
            expect.objectContaining({ replacementSourceAttemptId: fixture.result.attempt_id }),
          ]);
        }
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps the replacement link after correlated first-assignment consumption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db);
      const started = await startReplacement(db, fixture);
      await db.transaction((tx) =>
        settleInitialAssignmentConsumptionWithWriter(tx, started.notificationId, {
          taskId: fixture.replacementTaskId,
          agentId: started.coordinator.id,
          executionGeneration: started.coordinator.executionGeneration,
        }),
      );
      await terminallyRemovePendingInput(db, {
        identity: {
          id: started.assignment.id,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        },
        reason: "consumed",
      });
      await expect(
        executeCanonicalFirstStart(db, {
          task: started.task,
          coordinatorRoleId: fixture.scaffold.coordinatorRoleId,
          runtimeId: fixture.runtimeId,
          spawnConfig: started.coordinator.agentConfig,
          autoResumeOnQuota: false,
          action: { commandId: `routing-start:${fixture.replacementTaskId}` },
          ingress: "scheduler",
        }),
      ).resolves.toMatchObject({ replayed: true });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, started.notificationId)),
      ).toEqual([]);
      await db
        .update(agents)
        .set({ state: "working" })
        .where(eq(agents.id, started.coordinator.id));
      await installSignalEpoch(db, fixture);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(started.coordinator.id),
          executionGeneration: started.coordinator.executionGeneration,
          spawnIncarnationId: started.coordinator.turnIncarnationId,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
          error: "SpawnFailed: consumed replacement coordinator could not start",
        }),
        testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: fixture.authority.connectionId,
          sessionAuthority: fixture.authority,
          signalId: testSignalId(90),
        }),
      );
      expect(
        await db
          .select({
            replacementSourceAttemptId: tasks.replacementSourceAttemptId,
            errorArchivedAt: tasks.errorArchivedAt,
          })
          .from(tasks)
          .where(eq(tasks.id, fixture.replacementTaskId)),
      ).toEqual([
        {
          replacementSourceAttemptId: fixture.result.attempt_id,
          errorArchivedAt: null,
        },
      ]);
      const [consumed] = await db
        .select({ handedOffAt: tasks.initialAssignmentHandedOffAt })
        .from(tasks)
        .where(eq(tasks.id, fixture.replacementTaskId));
      expect(consumed?.handedOffAt).toBeInstanceOf(Date);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes an open replacement when its first assignment is dropped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db);
      const started = await startReplacement(db, fixture);
      const deliveryAttemptId = crypto.randomUUID();
      const deliveredAt = new Date();
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: deliveredAt,
          deliveryAttemptId,
          sentSpawnIncarnationId: started.coordinator.turnIncarnationId,
        })
        .where(eq(pendingAgentInputs.id, started.assignment.id));
      await db
        .update(agents)
        .set({ state: "working" })
        .where(eq(agents.id, started.coordinator.id));
      await installSignalEpoch(db, fixture);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        {
          type: "InputDeliveryDropped",
          agentId: String(started.coordinator.id),
          executionGeneration: started.coordinator.executionGeneration,
          spawnIncarnationId: started.coordinator.turnIncarnationId ?? undefined,
          deliveryAttemptIds: [deliveryAttemptId],
        },
        testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: fixture.authority.connectionId,
          sessionAuthority: fixture.authority,
          signalId: testSignalId(201),
        }),
      );
      expect(await resolveTaskState(db, fixture.replacementTaskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(
        await db
          .select({ sourceAttemptId: tasks.replacementSourceAttemptId })
          .from(tasks)
          .where(eq(tasks.id, fixture.replacementTaskId)),
      ).toEqual([{ sourceAttemptId: null }]);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes an open replacement when its first assignment claim expires", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db);
      const started = await startReplacement(db, fixture);
      const deliveryAttemptId = crypto.randomUUID();
      const expiredAt = new Date(Date.now() - PENDING_INPUT_CLAIM_TTL_MS - 60_000);
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: expiredAt,
          deliveryAttemptId,
          sentSpawnIncarnationId: started.coordinator.turnIncarnationId,
        })
        .where(eq(pendingAgentInputs.id, started.assignment.id));
      await db
        .update(agents)
        .set({
          state: "idle",
          pid: 404,
          runtimeObservedState: "idle",
          runtimeObservedAt: expiredAt,
          runtimeObservedSpawnIncarnationId: started.coordinator.turnIncarnationId,
        })
        .where(eq(agents.id, started.coordinator.id));
      await sweepLostPendingInputDeliveries(db);
      expect(await resolveTaskState(db, fixture.replacementTaskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes an open replacement on a deliberate coordinator-only stop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db);
      const started = await startReplacement(db, fixture);
      await db
        .update(agents)
        .set({ state: "working", pid: 405 })
        .where(eq(agents.id, started.coordinator.id));
      await requestBrowserAgentStop(db, {
        projectId: fixture.scaffold.projectId,
        taskId: fixture.replacementTaskId,
        agentId: started.coordinator.id,
        commandId: "replacement-browser-stop-command",
        userId: fixture.scaffold.userId,
      });
      expect(await resolveTaskState(db, fixture.replacementTaskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, started.notificationId)),
      ).toEqual([]);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "root removal",
    "browser stop",
    "shutdown admission",
    "retired-agent cleanup",
    "capability drop",
    "claim TTL",
    "runtime receipt",
    "runtime snapshot",
    "SpawnFailed receipt",
  ] as const)("retries replacement terminal lease after outer rollback: %s", async (entry) => {
    const { db, pglite } = await createTestDatabase();
    let restoreLeaseGuard: (() => void) | undefined;
    try {
      const fixture = await seedReplacement(db);
      const started = await startReplacement(db, fixture);
      await db
        .update(agents)
        .set({ state: "working", pid: 405 })
        .where(eq(agents.id, started.coordinator.id));
      const deliveryAttemptId = crypto.randomUUID();
      if (["claim TTL", "runtime receipt", "runtime snapshot"].includes(entry)) {
        const expiredAt = new Date(Date.now() - PENDING_INPUT_CLAIM_TTL_MS - 60_000);
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: entry === "claim TTL" ? expiredAt : new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: started.coordinator.turnIncarnationId,
          })
          .where(eq(pendingAgentInputs.id, started.assignment.id));
        if (entry === "claim TTL")
          await db
            .update(agents)
            .set({
              state: "idle",
              runtimeObservedState: "idle",
              runtimeObservedAt: expiredAt,
              runtimeObservedSpawnIncarnationId: started.coordinator.turnIncarnationId,
            })
            .where(eq(agents.id, started.coordinator.id));
      }
      if (entry === "shutdown admission")
        await db
          .update(projects)
          .set({ memoryEnabled: false })
          .where(eq(projects.id, fixture.scaffold.projectId));
      if (entry === "retired-agent cleanup")
        await db
          .update(agents)
          .set({
            intentionalStopAt: new Date(),
            stopReason: "user_stop",
          })
          .where(eq(agents.id, started.coordinator.id));
      if (entry === "capability drop")
        await db
          .update(agents)
          .set({
            state: "errored",
            errorType: "nudge_loop",
            pid: null,
          })
          .where(eq(agents.id, started.coordinator.id));
      if (["runtime receipt", "runtime snapshot", "SpawnFailed receipt"].includes(entry))
        await installSignalEpoch(db, fixture);
      const original = terminalLease.assertNoActivePendingInputSendLease;
      const attempts = new Set<object>();
      let busy = true;
      const commandsBefore = sentCommands.length;
      const leaseGuard = vi
        .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
        .mockImplementation(async (tx, taskId) => {
          if (taskId === fixture.replacementTaskId) {
            attempts.add(tx);
            expect(sentCommands).toHaveLength(commandsBefore);
            if (busy) {
              busy = false;
              throw new terminalLease.TaskTerminalLeaseBusyError(taskId);
            }
          }
          await original(tx, taskId);
        });
      restoreLeaseGuard = () => {
        leaseGuard.mockRestore();
      };
      const [agent] = await db.select().from(agents).where(eq(agents.id, started.coordinator.id));
      if (!agent?.turnIncarnationId) throw new Error("replacement process missing");
      if (entry === "root removal")
        await terminallyRemovePendingInput(db, {
          identity: {
            id: started.assignment.id,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          },
          reason: "dropped",
          replacementFailure: {
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            error: "initial assignment refused",
            commandId: "busy-root-removal",
          },
        });
      else if (entry === "browser stop")
        await requestBrowserAgentStop(db, {
          projectId: fixture.scaffold.projectId,
          taskId: agent.taskId,
          agentId: agent.id,
          commandId: "busy-browser-stop",
          userId: fixture.scaffold.userId,
        });
      else if (entry === "shutdown admission") await initiateAgentShutdown(db, agent);
      else if (entry === "retired-agent cleanup")
        await releaseTodosForRetiredAgent(db, {
          taskId: agent.taskId,
          agent,
          reason: "busy replacement cleanup",
          notify: false,
        });
      else if (entry === "capability drop") await ensurePendingInputsDrainable(db, agent.id);
      else if (entry === "claim TTL") await sweepLostPendingInputDeliveries(db);
      else {
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        const context = testSignalContext({
          runtimeId: fixture.runtimeId,
          connectionId: fixture.authority.connectionId,
          sessionAuthority: fixture.authority,
          signalId: testSignalId(401),
        });
        if (entry === "runtime snapshot")
          await handleRuntimeSignal(
            activeAgentsSignal(
              [
                {
                  agentId: String(agent.id),
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: agent.turnIncarnationId,
                  state: "idle",
                  pid: 405,
                  deliveryDispositions: [{ id: deliveryAttemptId, disposition: "dropped" }],
                },
              ],
              fixture.authority.connectionId,
              {
                streamEpoch: TEST_STREAM_EPOCH,
                stateSequenceHighWater: 1,
              },
            ),
            context,
          );
        else if (entry === "SpawnFailed receipt")
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "SpawnFailed",
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence: 1,
              error: "replacement process never started",
            }),
            context,
          );
        else
          await handleRuntimeSignal(
            {
              type: "InputDeliveryDropped",
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
              deliveryAttemptIds: [deliveryAttemptId],
            },
            context,
          );
      }
      expect(attempts.size).toBeGreaterThanOrEqual(2);
      expect(await resolveTaskState(db, agent.taskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, agent.taskId), eq(events.eventType, "TaskFailed"))),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, started.assignment.id)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `replacement-start-failure:${agent.taskId}`),
          ),
      ).toHaveLength(1);
    } finally {
      restoreLeaseGuard?.();
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("durably settles a proven SpawnAgent failure after busy exhaustion without resending", async () => {
    const { db, pglite } = await createTestDatabase();
    let restore: (() => void) | undefined;
    try {
      const fixture = await seedReplacement(db, null, { deferStart: true });

      const original = terminalLease.assertNoActivePendingInputSendLease;
      const guard = vi
        .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
        .mockImplementation((tx, taskId) =>
          taskId === fixture.replacementTaskId
            ? Promise.reject(new terminalLease.TaskTerminalLeaseBusyError(taskId))
            : original(tx, taskId),
        );
      const clock = useFakeContentionClock();
      restore = () => {
        guard.mockRestore();
        clock.restore();
      };
      spawnRefusal.error = new Error("ExpectedParentRefMoved: expected bbbbbbb, found ccccccc");
      const started = await startReplacement(db, fixture);
      expect(guard).toHaveBeenCalledTimes(SHARED_POLICY_ATTEMPTS);
      const repairs = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, fixture.replacementTaskId),
            eq(taskEffects.effectKind, "db_repair"),
            sql`${taskEffects.payload}->>'repairKey' LIKE 'replacement_start_failure:%'`,
          ),
        );
      expect(repairs).toHaveLength(1);
      const repair = repairs[0];
      if (!repair) throw new Error("durable failure repair missing");
      expect(repair.state).toBe("pending");
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, started.effect.id)))[0]
          ?.state,
      ).toBe("dead");
      expect(await resolveTaskState(db, fixture.replacementTaskId)).not.toMatchObject({
        phase: "closed",
      });
      const spawnCount = sentCommands.filter((command) => command.type === "SpawnAgent").length;
      expect(spawnCount).toBe(1);
      restore();
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, repair.id));
      await runSocketFreeEffects(db, {
        effectIds: [repair.id],
        limit: 1,
        now: await effectRetryClock(db, { effectIds: [repair.id] }),
      });
      expect(await resolveTaskState(db, fixture.replacementTaskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
      expect(sentCommands.filter((command) => command.type === "SpawnAgent")).toHaveLength(
        spawnCount,
      );
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, fixture.replacementTaskId), eq(events.eventType, "TaskFailed")),
          ),
      ).toHaveLength(1);
    } finally {
      restore?.();
      spawnRefusal.error = null;
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["busy exhausted", "concurrent close", "consumed assignment"] as const)(
    "settles proven failure socket-free without respawn: %s",
    async (race) => {
      const { db, pglite } = await createTestDatabase();
      let restore: (() => void) | undefined;
      try {
        const fixture = await seedReplacement(db);
        const started = await startReplacement(db, fixture);
        const incarnation = started.coordinator.turnIncarnationId;
        if (!incarnation) throw new Error("replacement process missing");
        const input = {
          taskId: fixture.replacementTaskId,
          agentId: started.coordinator.id,
          identity: {
            id: started.assignment.id,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          },
          executionGeneration: started.coordinator.executionGeneration,
          spawnIncarnationId: incarnation,
          error: "ExpectedParentRefMoved: source no longer matches",
          commandId: "proven-first-start-failure",
        };
        const repairId = await armReplacementStartFailureRepair(db, input);
        expect(repairId).not.toBeNull();
        expect(await armReplacementStartFailureRepair(db, input)).toBe(repairId);
        const commandsBefore = sentCommands.length;
        if (race === "busy exhausted") {
          const busy = vi
            .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
            .mockRejectedValue(new terminalLease.TaskTerminalLeaseBusyError(input.taskId));
          const clock = useFakeContentionClock();
          restore = () => {
            busy.mockRestore();
            clock.restore();
          };
          await expect(
            terminallyRemovePendingInput(db, {
              identity: input.identity,
              reason: "dropped",
              replacementFailure: input,
            }),
          ).rejects.toBeInstanceOf(terminalLease.TaskTerminalLeaseBusyError);
          expect(busy).toHaveBeenCalledTimes(SHARED_POLICY_ATTEMPTS);
          expect(await resolveTaskState(db, input.taskId)).not.toMatchObject({ phase: "closed" });
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.id, input.identity.id)),
          ).toHaveLength(1);
          restore();
        } else if (race === "concurrent close") {
          await terminallyRemovePendingInput(db, {
            identity: input.identity,
            reason: "dropped",
            replacementFailure: input,
          });
        } else {
          await db.transaction((tx) =>
            settleInitialAssignmentConsumptionWithWriter(tx, started.notificationId, {
              taskId: input.taskId,
              agentId: input.agentId,
              executionGeneration: input.executionGeneration,
            }),
          );
          await terminallyRemovePendingInput(db, { identity: input.identity, reason: "consumed" });
        }
        await db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, repairId ?? ""));
        await runSocketFreeEffects(db, {
          effectIds: [repairId ?? ""],
          limit: 1,
          now: await effectRetryClock(db, { effectIds: [repairId ?? ""] }),
        });
        expect(sentCommands).toHaveLength(commandsBefore);
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, repairId ?? "")),
        ).toMatchObject([{ state: "succeeded" }]);
        const taskFailed = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, input.taskId), eq(events.eventType, "TaskFailed")));
        expect(taskFailed).toHaveLength(race === "consumed assignment" ? 0 : 1);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.notificationId, `replacement-start-failure:${input.taskId}`),
            ),
        ).toHaveLength(race === "consumed assignment" ? 0 : 1);
        await runSocketFreeEffects(db, { effectIds: [repairId ?? ""], limit: 1 });
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, input.taskId), eq(events.eventType, "TaskFailed"))),
        ).toEqual(taskFailed);
      } finally {
        restore?.();
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("clears carry links when the destination task is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db);
      await db.delete(tasks).where(eq(tasks.id, fixture.replacementTaskId));
      expect(
        await db
          .select({ carriedToTaskId: validationFindings.carriedToTaskId })
          .from(validationFindings)
          .where(eq(validationFindings.id, fixture.findings.fix.findingId)),
      ).toEqual([{ carriedToTaskId: null }]);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("deletes a project with an established replacement through wave one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacement(db);
      await expect(
        db.transaction(async (tx) => {
          await preDeleteWave1ProjectData(tx, [fixture.scaffold.projectId]);
          await tx.delete(tasks).where(eq(tasks.projectId, fixture.scaffold.projectId));
        }),
      ).resolves.toBeUndefined();
      expect(
        await db.select().from(tasks).where(eq(tasks.projectId, fixture.scaffold.projectId)),
      ).toEqual([]);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });
});
