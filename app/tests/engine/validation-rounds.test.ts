import { fixtureCodePin } from "../helpers/fixtures";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import { updateTaskPolicy } from "../helpers/fixtures";
import {
  blockingFindingsForTarget,
  decideFinding,
  reportFinding,
  validationTargetGateState,
} from "@/server/engine/findings";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { and, eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  events,
  runtimes,
  schedulerWakeups,
  tasks,
  pendingAgentInputs,
  plans,
  projectLinks,
  projects,
  todos,
  resultAttempts,
  taskAttachments,
  taskEffects,
  taskStates,
  validationRounds,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman } from "@/server/engine/documents";
import {
  openRound,
  applyLockedValidationCancellation,
  cancelRound,
  discoverStandaloneValidationCancellation,
  projectCurrentValidationRoundCancellation,
  promoteDeferredValidationPasses,
  replayValidationAdmissionTail,
  settleRoundIfTerminal,
  sweepDeferredValidationAdmissions,
  ValidationRoundRefusalError,
} from "@/server/engine/validation-rounds";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { ulid } from "ulid";
import { requestPlanValidationLifecycle } from "@/server/engine/plan-validation";
import {
  recordResultValidationUnavailable,
  requestResultValidationLifecycle,
} from "@/server/engine/result-validation-lifecycle";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { resolveTaskState } from "@/server/task-state/resolve";
import { taskEntityChangeFrameSchema, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import type WebSocket from "ws";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { TASK_ENTITY_FIELDS } from "@/server/task-state/entity-dependencies";
import { taskStateMark } from "@/lib/task-state/presentation";
import type { TaskEntity } from "@/lib/task-state/entity";
import type { StatusMark } from "@/lib/status-tone";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  createValidatorTopology,
  preparedValidatorFor,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { repairReleasedResultPublications } from "@/server/engine/results/publication-request";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import * as runtimeConnection from "@/server/runtime/connection";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import {
  reopenFindingWithOwnerComment,
  seedSettledRoundFinding,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";

const manifestHooks = vi.hoisted(() => ({
  beforeMaterialize: null as (() => Promise<void>) | null,
  runtimeAuthority: false,
  acceptCommands: false,
}));

const publicationArming = vi.hoisted(() => ({ disabled: false }));
vi.mock("@/server/engine/results/publication-request", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/engine/results/publication-request")>();
  return {
    ...actual,
    armResultPublicationRequested: (
      ...args: Parameters<typeof actual.armResultPublicationRequested>
    ) =>
      publicationArming.disabled
        ? Promise.resolve(false)
        : actual.armResultPublicationRequested(...args),
  };
});

vi.mock("@/server/runtime/connection", { spy: true });

// Spy on the actual export so cached cyclic imports observe the same fault-injection seam.
vi.mock("@/server/engine/document-manifest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/document-manifest")>();
  const prepareFrozenDocumentManifestRefs = actual.prepareFrozenDocumentManifestRefs;
  return {
    ...actual,
    prepareFrozenDocumentManifestRefs: vi
      .spyOn(actual, "prepareFrozenDocumentManifestRefs")
      .mockImplementation(
        async (...args: Parameters<typeof actual.prepareFrozenDocumentManifestRefs>) => {
          const beforeMaterialize = manifestHooks.beforeMaterialize;
          manifestHooks.beforeMaterialize = null;
          await beforeMaterialize?.();
          return prepareFrozenDocumentManifestRefs(...args);
        },
      ),
  };
});

vi.mock("@/server/engine/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/events")>();
  // Observe calls through both cached engine imports and the mocked namespace.
  return { ...actual, publishInsertedTaskEvent: vi.spyOn(actual, "publishInsertedTaskEvent") };
});

import { FrozenDocumentManifestRefusalError } from "@/server/engine/document-manifest";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";

const MANIFEST_INCARNATION = "50000000-0000-4000-8000-000000000002";
const runtimeConnectionFixture = currentRuntimeConnectionMock(runtimeConnection);
const realConnection = await vi.importActual<typeof runtimeConnection>(
  "@/server/runtime/connection",
);
const commandWithAck = checkedSpyOn(runtimeConnection, "sendCommandWithAck");

beforeEach(() => {
  manifestHooks.beforeMaterialize = null;
  manifestHooks.runtimeAuthority = false;
  manifestHooks.acceptCommands = false;
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
  vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation((runtimeId) =>
    manifestHooks.runtimeAuthority ? runtimeConnectionFixture.authorityForRuntime(runtimeId) : null,
  );
  commandWithAck.mockReset().mockImplementation(async (...args) => {
    if (!manifestHooks.acceptCommands) return realConnection.sendCommandWithAck(...args);
    await runSendBoundary(args);
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: args[1].commandId,
      accepted: true,
    };
  });
});

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function gitValidatorTopology(...args: Parameters<typeof createValidatorTopology>) {
  const [db, s] = args;
  const topology = await createValidatorTopology(...args);
  await seedVerifiedGitAgents(db, s, [
    s.coordinator.id,
    ...topology.validators.map(({ agent }) => agent.id),
  ]);
  return topology;
}

async function fixture(passCount = 2, deliveryCode: "required" | "not_required" = "required") {
  const database = await createTestDatabase();
  const s = await scaffoldTask(database.db);
  if (deliveryCode === "not_required")
    await updateTaskPolicy(database.db, s.taskId, { deliveryCode, resultRequirement: "optional" });
  const createTopology =
    deliveryCode === "required" ? gitValidatorTopology : createValidatorTopology;
  const topology = await createTopology(database.db, s, {
    count: passCount,
    executionGenerations: Array.from({ length: passCount }, (_, index) => index + 2),
  });
  const result = await seedSubmittedResultV2(database.db, s.taskId);
  const passes = topology.validators.map((validator) => ({
    roleSlug: slug(validator.roleName),
    assignment: `Review as ${validator.roleName}`,
  }));
  return { ...database, s, result, passes, topology };
}

async function openResultRound(value: Awaited<ReturnType<typeof fixture>>) {
  return openRound(value.db, {
    target: {
      kind: "result",
      taskId: value.s.taskId,
      resultId: value.result.resultId,
      attemptId: value.result.attemptId,
    },
    requester: { kind: "system", validatorOwnerTaskId: value.s.taskId },
    passes: value.passes,
  });
}

/** Put an agent on a connected runtime as an idle process that accepts input. */
async function makeLive(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  accountId: string,
  agentId: number,
): Promise<void> {
  const runtime = await createTestRuntime(db, { accountId });
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtime.runtimeId));
  await db
    .update(agents)
    .set({
      runtimeId: runtime.runtimeId,
      state: "idle",
      pid: 42,
      turnIncarnationId: MANIFEST_INCARNATION,
      turnEpoch: 0,
    })
    .where(eq(agents.id, agentId));
}

async function pendingRow(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  notificationId: string,
) {
  const [row] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, notificationId));
  return row;
}

/** A source Result obligation owned by a different task and carried into this review. */
async function carryResultFinding(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  destination: ScaffoldResult,
) {
  const source = await scaffoldTask(db, {
    accountId: destination.accountId,
    userId: destination.userId,
    taskNumber: destination.taskNumber + 1,
    taskSlug: "source-result",
  });
  await db
    .update(tasks)
    .set({ ...(await fixtureCodePin(db, destination.projectId)), projectId: destination.projectId })
    .where(eq(tasks.id, source.taskId));
  source.projectId = destination.projectId;
  const result = await seedSubmittedResultV2(db, source.taskId);
  const round = await seedValidationRound(db, source, {
    target: { targetKind: "result", ...result },
    status: "settled",
    passes: [
      {
        kind: "result",
        status: "completed",
        requestedRoleId: source.workerRoleId,
        requestedRoleSlug: "worker",
        requesterKind: "system",
        purpose: "fresh",
        isReverification: false,
      },
    ],
  });
  const pass = round.passes[0];
  if (!pass) throw new Error("source pass missing");
  const finding = await seedValidationFinding(db, source, {
    validationId: pass.id,
    attemptId: result.attemptId,
    severity: "MAJOR",
    decision: "fix",
    title: "Repair the source Result",
  });
  const [carried] = await db
    .update(validationFindings)
    .set({ carriedToTaskId: destination.taskId })
    .where(eq(validationFindings.id, finding.findingId))
    .returning();
  if (!carried) throw new Error("carried finding missing");
  return carried;
}

describe("validation rounds", () => {
  it("retries its fresh admission transaction without duplicating rounds or assignments", async () => {
    const value = await fixture();
    const { db, pglite } = value;
    const transaction = db.transaction.bind(db);
    let attempts = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation((run, config) =>
      transaction(async (tx) => {
        const result = await run(tx);
        attempts += 1;
        if (attempts === 1)
          throw Object.assign(new Error("lock timeout at admission commit"), { code: "55P03" });
        spy.mockRestore();
        return result;
      }, config),
    );
    try {
      const opened = await openResultRound(value);
      spy.mockRestore();
      expect(attempts).toBe(2);
      expect(await db.select().from(validationRounds)).toHaveLength(1);
      expect(
        await db.select().from(validations).where(eq(validations.roundId, opened.roundId)),
      ).toHaveLength(value.passes.length);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(value.passes.length);
    } finally {
      spy.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  async function pauseFixture(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
    userId: string,
    paused = true,
  ) {
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
    if (!state) throw new Error("task state missing");
    await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        previousLifecycleEventId: state.lastLifecycleEventId,
        dedupeKey: `validation-pause:${ulid()}`,
        source: "user",
        payload: {
          type: paused ? "TaskExecutionPaused" : "TaskExecutionResumed",
          cycle: state.cycle,
          userId,
        },
      }),
    );
  }
  it("refuses paused round admission before provisioning, todos, inputs or reservations", async () => {
    const value = await fixture(1);
    try {
      const before = await value.db.select().from(agents);
      await pauseFixture(value.db, value.s.taskId, value.s.userId);
      await expect(openResultRound(value)).rejects.toThrow("Task paused by user");
      expect(await value.db.select().from(agents)).toEqual(before);
      expect(await value.db.select().from(validationRounds)).toHaveLength(0);
      expect(await value.db.select().from(validations)).toHaveLength(0);
      expect(await value.db.select().from(todos)).toHaveLength(0);
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
  it("keeps a deferred pass queued and unreserved across pause, then binds that same pass after unpause", async () => {
    const value = await fixture(1);
    try {
      const agent = value.topology.validators[0]?.agent;
      if (!agent) throw new Error("validator missing");
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${agent.id}:recycle:${agent.executionGeneration}`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, agent.id));
      const opened = await openResultRound(value);
      const id = opened.validations[0]?.validationId;
      if (!id) throw new Error("pass missing");
      await value.db
        .update(agents)
        .set({
          validatorRecycleStopConfirmedAt: new Date(),
          executionGeneration: agent.executionGeneration + 1,
          state: "unknown",
          pid: null,
        })
        .where(eq(agents.id, agent.id));
      await pauseFixture(value.db, value.s.taskId, value.s.userId);
      expect(await promoteDeferredValidationPasses(value.db, agent.id)).toEqual({
        promoted: [],
        settled: [],
      });
      await sweepDeferredValidationAdmissions(value.db);
      expect(
        (await value.db.select().from(validations).where(eq(validations.id, id)))[0],
      ).toMatchObject({
        status: "queued",
        validatorExecutionGeneration: 0,
        reservedRuntimeId: null,
      });
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
      await pauseFixture(value.db, value.s.taskId, value.s.userId, false);
      expect((await promoteDeferredValidationPasses(value.db, agent.id)).promoted).toEqual([id]);
      expect(await value.db.select().from(validations)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
  it("does not arm a forced validator session recycle while paused", async () => {
    const value = await fixture(1);
    try {
      const agent = value.topology.validators[0]?.agent;
      if (!agent) throw new Error("validator missing");
      await makeLive(value.db, value.s.accountId, agent.id);
      await pauseFixture(value.db, value.s.taskId, value.s.userId);
      await maybeRecycleValidator(value.db, String(agent.id), true);
      expect(
        (await value.db.select().from(agents).where(eq(agents.id, agent.id)))[0]
          ?.validatorRecycleToken,
      ).toBeNull();
      expect(await value.db.select().from(taskEffects)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it.each([false, true])(
    "sends one approval notice after release of a clean light round, queued=%s",
    async (queued) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          requirePlanApproval: false,
          coordinatorState: "idle",
          withWorker: false,
        });
        if (queued) {
          const { runtimeId } = await createTestRuntime(db, {
            accountId: s.accountId,
          });
          await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));

          await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
        }
        await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, s.taskId));
        const topology = await gitValidatorTopology(db, s, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: s.taskId,
          planId,
          content: "Do the work",
        });
        const opened = await openRound(db, {
          target: { kind: "plan", taskId: s.taskId, planId },
          requester: { kind: "system", validatorOwnerTaskId: s.taskId },
          passes: [{ roleSlug: slug(validator.roleName), assignment: "Review the Plan" }],
        });
        const pass = opened.validations[0];
        if (!pass) throw new Error("validation pass missing");
        await settleRoundIfTerminal(db, {
          validationId: pass.validationId,
          status: "completed",
          summary: "Plan is clean",
        });
        const approvalId = `plan-approval:${planId}`;
        expect(await pendingRow(db, approvalId)).toBeUndefined();
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "plan",
          planGate: "approved_release_pending",
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        const approval = await pendingRow(db, approvalId);
        expect(approval).toMatchObject({
          id: approvalId,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          notificationId: approvalId,
          refId: planId,
          payload: "Plan approved by user.",
        });
        const [approvalEvent] = await db
          .select()
          .from(events)
          .where(eq(events.id, approval?.triggeringEventId ?? ""));
        expect(approvalEvent?.payload).toMatchObject({ type: "TaskExecutionStarted", planId });
        const approvalTranscripts = () =>
          db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")))
            .then((rows) =>
              rows.filter(
                (row) => row.payload.type === "SystemInput" && row.payload.kind === "plan_verdict",
              ),
            );
        expect(await approvalTranscripts()).toHaveLength(1);
        expect((await approvalTranscripts())[0]?.payload).toMatchObject({
          kind: "plan_verdict",
          text: "Plan approved by user.",
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, approvalId));
        await releaseApprovedPlan(db, { taskId: s.taskId });
        await settleRoundIfTerminal(db, {
          validationId: pass.validationId,
          status: "completed",
          summary: "Plan is clean",
        });
        expect(await pendingRow(db, approvalId)).toBeUndefined();
        expect(await approvalTranscripts()).toHaveLength(1);
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  /** A live system round on a Plan or Result target with one pass and one seeded MINOR. */
  async function minorAdviceRound(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    kind: "plan" | "result",
  ) {
    const s = await scaffoldTask(db, {
      taskStatus: kind === "plan" ? "planning" : "running",
      requirePlanApproval: true,
      coordinatorState: "idle",
      withWorker: false,
    });
    const topology = await gitValidatorTopology(db, s, { count: 1 });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator missing");
    let attemptId: string | undefined;
    let planId: string | undefined;
    let opened;
    if (kind === "plan") {
      planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: s.taskId,
        planId,
        content: "Implement the task",
      });
      opened = await openRound(db, {
        target: { kind: "plan", taskId: s.taskId, planId },
        requester: { kind: "system", validatorOwnerTaskId: s.taskId },
        passes: [{ roleSlug: slug(validator.roleName), assignment: "Review Plan" }],
      });
    } else {
      const result = await seedSubmittedResultV2(db, s.taskId);
      attemptId = result.attemptId;
      opened = await openRound(db, {
        target: {
          kind: "result",
          taskId: s.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: s.taskId },
        passes: [{ roleSlug: slug(validator.roleName), assignment: "Review Result" }],
      });
    }
    const pass = opened.validations[0];
    if (!pass) throw new Error("pass missing");
    const finding = await seedValidationFinding(db, s, {
      validationId: pass.validationId,
      severity: "MINOR",
      decision: "fix",
      title: "Optional clarification",
      decisionStatus: "none",
      ...(kind === "result" ? { attemptId } : {}),
    });
    const settle = () =>
      settleRoundIfTerminal(db, {
        validationId: pass.validationId,
        status: "completed",
        summary: "Advisory only",
      });
    return { s, opened, finding, planId, attemptId, settle };
  }

  it.each(["plan", "result"] as const)(
    "holds a %s on undecided MINOR advice until the coordinator decides it",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, opened, finding, planId, attemptId, settle } = await minorAdviceRound(db, kind);
        await settle();
        expect(
          await db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, finding.findingId)),
        ).toEqual([expect.objectContaining({ status: "open", closedReason: null })]);
        const notice = await pendingRow(db, `validation-round:${opened.roundId}:settlement`);
        expect(notice?.payload).not.toContain("Advisory findings were accepted and closed");
        expect(notice?.payload).toMatch(
          /Record a finding_decision on unc:\/\/\S+\/validation\/\d+\/1, then submit_/,
        );
        expect(notice?.payload).toContain("Every open validation finding");
        if (kind === "plan") {
          const [plan] = await db
            .select()
            .from(plans)
            .where(eq(plans.id, planId ?? ""));
          expect(plan?.approvalStatus).toBe("rejected");
          const [state] = await db
            .select({ planGate: taskStates.planGate })
            .from(taskStates)
            .where(eq(taskStates.taskId, s.taskId));
          expect(state?.planGate).toBe("authoring");
        } else {
          const [attempt] = await db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, attemptId ?? ""));
          expect(attempt).toMatchObject({
            state: "changes_requested",
            validationStanding: "failed",
          });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("holds a clean replacement Result while an earlier attempt's finding owes a decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      const result = await seedSubmittedResultV2(db, s.taskId, { attemptNumber: 2 });
      const attemptOne = result.attemptIds[0];
      if (!attemptOne || attemptOne === result.attemptId) throw new Error("attempt 1 missing");
      const earlier = await seedSettledRoundFinding(db, s, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: attemptOne },
        severity: "MINOR",
      });
      await seedVerifiedGitAgents(db, s, [s.coordinator.id, earlier.validator.agent.id]);
      await reopenFindingWithOwnerComment(db, s, earlier.findingId, "fixed");
      const opened = await openRound(db, {
        target: {
          kind: "result",
          taskId: s.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: s.taskId },
        passes: [{ roleSlug: slug(earlier.validator.roleName), assignment: "Review Result" }],
      });
      const pass = opened.validations[0];
      if (!pass) throw new Error("pass missing");
      await settleRoundIfTerminal(db, {
        validationId: pass.validationId,
        status: "completed",
        summary: "Clean",
      });
      const [attempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt).toMatchObject({ state: "changes_requested", validationStanding: "failed" });
      const [finding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, earlier.findingId));
      expect(finding).toMatchObject({ status: "open", closedReason: null });
      const notice = await pendingRow(db, `validation-round:${opened.roundId}:settlement`);
      expect(notice?.payload).toContain(`Record a finding_decision on ${earlier.ref}`);
      expect(notice?.payload).toContain("Every open validation finding");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a clean auto-approved Plan revision while an older MAJOR owes a decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        requirePlanApproval: false,
        coordinatorState: "idle",
        withWorker: false,
      });
      const planOne = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: s.taskId,
        planId: planOne,
        content: "Plan one",
      });
      const earlier = await seedSettledRoundFinding(db, s, {
        target: { targetKind: "plan", planId: planOne },
        severity: "MAJOR",
      });
      await seedVerifiedGitAgents(db, s, [s.coordinator.id, earlier.validator.agent.id]);
      await db
        .update(plans)
        .set({ isCurrent: false, approvalStatus: "rejected" })
        .where(eq(plans.id, planOne));
      const planTwo = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: s.taskId,
        planId: planTwo,
        content: "Plan two",
      });
      await reopenFindingWithOwnerComment(db, s, earlier.findingId, "wont_fix");
      const opened = await openRound(db, {
        target: { kind: "plan", taskId: s.taskId, planId: planTwo },
        requester: { kind: "system", validatorOwnerTaskId: s.taskId },
        passes: [{ roleSlug: slug(earlier.validator.roleName), assignment: "Review Plan" }],
      });
      const pass = opened.validations[0];
      if (!pass) throw new Error("pass missing");
      await settleRoundIfTerminal(db, {
        validationId: pass.validationId,
        status: "completed",
        summary: "Clean",
      });
      const [plan] = await db.select().from(plans).where(eq(plans.id, planTwo));
      expect(plan?.approvalStatus).toBe("rejected");
      const [finding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, earlier.findingId));
      expect(finding).toMatchObject({ status: "open", closedReason: null });
      const notice = await pendingRow(db, `validation-round:${opened.roundId}:settlement`);
      expect(notice?.payload).toContain(`Record a finding_decision on ${earlier.ref}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("releases a clean system round past a goalie-requested MINOR on the same attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      const result = await seedSubmittedResultV2(db, s.taskId);
      const goalie = await seedSettledRoundFinding(db, s, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        severity: "MINOR",
        requesterKind: "goalie",
      });
      await seedVerifiedGitAgents(db, s, [s.coordinator.id, goalie.validator.agent.id]);
      const opened = await openRound(db, {
        target: {
          kind: "result",
          taskId: s.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: s.taskId },
        passes: [{ roleSlug: slug(goalie.validator.roleName), assignment: "Review memory" }],
      });
      const pass = opened.validations[0];
      if (!pass) throw new Error("pass missing");
      await settleRoundIfTerminal(db, {
        validationId: pass.validationId,
        status: "completed",
        summary: "Clean",
      });
      const [attempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt).toMatchObject({ state: "submitted", validationStanding: null });
      // The goalie's advice stays the goalie's: neither held on nor closed,
      // and the passing notice asks the coordinator nothing about it.
      const [finding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, goalie.findingId));
      expect(finding).toMatchObject({ status: "open", closedReason: null });
      const notice = await pendingRow(db, `validation-round:${opened.roundId}:settlement`);
      expect(notice?.payload).toContain("awaits review");
      expect(notice?.payload).not.toContain("Every open validation finding");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["plan", "result"] as const)(
    "accepts %s MINOR advice the coordinator disputed before the round settled",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { s, opened, finding, attemptId, settle } = await minorAdviceRound(db, kind);
        await decideFinding(db, {
          findingId: finding.findingId,
          commandId: "dispute-advice",
          actor: { kind: "coordinator", agentId: s.coordinator.id },
          decision: "wont_fix",
          comment: "Out of scope for this task.",
        });
        await settle();
        expect(
          await db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, finding.findingId)),
        ).toEqual([expect.objectContaining({ status: "closed", closedReason: "accepted" })]);
        const notice = await pendingRow(db, `validation-round:${opened.roundId}:settlement`);
        expect(notice?.payload).toContain("(closed: accepted)");
        expect(notice?.payload).toContain("Advisory findings were accepted and closed");
        expect(notice?.payload).not.toContain("Every open validation finding");
        if (kind === "plan") {
          expect(notice?.payload).toContain("awaits the owner's approval");
        } else {
          expect(notice?.payload).toContain("awaits review");
          const [attempt] = await db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, attemptId ?? ""));
          expect(attempt).toMatchObject({ state: "submitted", validationStanding: null });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["automatic", "user", "goalie", "user-managed"] as const)(
    "preserves carried Result work through clean Plan settlement, approver=%s",
    async (approver) => {
      const requirePlanApproval = approver !== "automatic";
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          requirePlanApproval,
          coordinatorState: "idle",
          withWorker: false,
        });
        if (approver !== "user") {
          const goal = await scaffoldTask(db, {
            accountId: s.accountId,
            userId: s.userId,
            taskNumber: 3,
            taskSlug: "review-goal",
            withWorker: false,
          });
          await db
            .update(tasks)
            .set({
              kind: "goal",
              ...(await fixtureCodePin(db, s.projectId)),
              projectId: s.projectId,
            })
            .where(eq(tasks.id, goal.taskId));
          await db
            .update(tasks)
            .set({
              goalTaskId: goal.taskId,
              parentTaskId: goal.taskId,
              relatedTaskId: goal.taskId,
              userManaged: approver === "user-managed",
            })
            .where(eq(tasks.id, s.taskId));
        }
        const carried = await carryResultFinding(db, s);
        const topology = await gitValidatorTopology(db, s, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: s.taskId,
          planId,
          content: "Repair the carried work",
        });
        const opened = await openRound(db, {
          target: { kind: "plan", taskId: s.taskId, planId },
          requester: { kind: "system", validatorOwnerTaskId: s.taskId },
          passes: [{ roleSlug: slug(validator.roleName), assignment: "Review the repair Plan" }],
        });
        const pass = opened.validations[0];
        if (!pass) throw new Error("Plan pass missing");
        await settleRoundIfTerminal(db, {
          validationId: pass.validationId,
          status: "completed",
          summary: "No findings",
        });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "plan",
          planGate:
            approver === "automatic"
              ? "approved_release_pending"
              : approver === "goalie"
                ? "awaiting_goalie"
                : "awaiting_user",
        });
        expect(await db.select().from(plans).where(eq(plans.id, planId))).toEqual([
          expect.objectContaining({
            revision: 1,
            approvalStatus: requirePlanApproval ? "pending" : "approved",
          }),
        ]);
        const verdicts = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, s.taskId),
              inArray(events.eventType, ["PlanApproved", "PlanRejected"]),
            ),
          );
        expect(verdicts.map((event) => event.eventType)).toEqual(
          requirePlanApproval ? [] : ["PlanApproved"],
        );
        expect(
          await db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.validationId, pass.validationId)),
        ).toEqual([]);
        expect(await pendingRow(db, `validation-round:${opened.roundId}:settlement`)).toMatchObject(
          { targetAgentId: s.coordinator.id },
        );
        expect(
          await db.select().from(validationFindings).where(eq(validationFindings.id, carried.id)),
        ).toEqual([carried]);
        expect(
          (
            await blockingFindingsForTarget(db, {
              taskId: s.taskId,
              target: { targetKind: "result", attemptId: ulid() },
            })
          ).map((finding) => finding.id),
        ).toEqual([carried.id]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps carried Result work open after a clean Result pass fails the target gate", async () => {
    const value = await fixture(1);
    try {
      const { db, s, result } = value;
      const carried = await carryResultFinding(db, s);
      const opened = await openResultRound(value);
      const pass = opened.validations[0];
      if (!pass) throw new Error("Result pass missing");
      await settleRoundIfTerminal(db, {
        validationId: pass.validationId,
        status: "completed",
        summary: "No new findings",
      });
      expect(await pendingRow(db, `validation-round:${opened.roundId}:settlement`)).toMatchObject({
        targetAgentId: s.coordinator.id,
      });
      expect(
        await db.select().from(validationFindings).where(eq(validationFindings.id, carried.id)),
      ).toEqual([carried]);
      expect(
        await validationTargetGateState(db, {
          taskId: s.taskId,
          roundId: opened.roundId,
          target: { targetKind: "result", attemptId: result.attemptId },
        }),
      ).toMatchObject({
        open: false,
        refusalCode: "blocking_findings",
        blockingFindings: [expect.objectContaining({ id: carried.id })],
      });
      expect(
        await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId)),
      ).toEqual([
        expect.objectContaining({ state: "changes_requested", validationStanding: "failed" }),
      ]);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("delivers Plan settlement and signals the goal after a finding's wireframe link is removed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const child = await scaffoldTask(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        withWorker: false,
      });
      const parent = await scaffoldTask(db, {
        accountId: child.accountId,
        userId: child.userId,
        taskNumber: 2,
        withWorker: false,
      });
      await updateTaskPolicy(db, parent.taskId, { kind: "goal", projectId: child.projectId });
      await updateTaskPolicy(db, child.taskId, {
        goalTaskId: parent.taskId,
        parentTaskId: parent.taskId,
        relatedTaskId: parent.taskId,
      });
      const foreign = await scaffoldTask(db, {
        accountId: child.accountId,
        userId: child.userId,
        withWorker: false,
      });
      const linkId = ulid();
      await db.insert(projectLinks).values({
        id: linkId,
        accountId: child.accountId,
        sourceProjectId: child.projectId,
        targetProjectId: foreign.projectId,
      });
      const makeWireframe = async (host: ScaffoldResult) => {
        const wireframe = await createWireframe({
          db,
          actor: { kind: "human", projectId: host.projectId, userId: host.userId },
          document: wireframeCopy(createNeutralElements()),
          command: { id: ulid(), requestHash: "0".repeat(64) },
          rationale: "Plan review evidence",
          sourceTaskId: host.taskId,
        });
        await db.transaction((tx) =>
          associateWireframeWithTask(tx, {
            projectId: host.projectId,
            taskId: host.taskId,
            ref: wireframe.ref,
          }),
        );
        return wireframe;
      };
      const linked = await makeWireframe(foreign);
      const local = await makeWireframe(child);
      const { validators } = await gitValidatorTopology(db, child, { count: 1 });
      const validator = validators[0];
      if (!validator) throw new Error("validator missing");
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: child.taskId,
        planId,
        content: "Implement the settings screen",
      });
      const opened = await openRound(db, {
        target: { kind: "plan", taskId: child.taskId, planId },
        requester: { kind: "system", validatorOwnerTaskId: child.taskId },
        passes: [{ roleSlug: slug(validator.roleName), assignment: "Review settings" }],
      });
      const pass = opened.validations[0];
      if (pass?.status !== "running") throw new Error("running Plan pass missing");
      const finding = await reportFinding(db, {
        validationId: pass.validationId,
        callerAgentId: pass.validatorAgentId,
        commandId: ulid(),
        severity: "MINOR",
        title: "Clarify the pending state",
        detail: `Contrast the Plan with [the linked design](${linked.wire}).`,
        refs: [linked.ref, local.ref],
      });
      expect(finding.refs?.map((ref) => ref.ref)).toEqual([linked.ref, local.ref]);
      // Disputed advice closes as accepted, so the Plan settles clean.
      await decideFinding(db, {
        findingId: finding.id,
        commandId: "dispute-advice",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "wont_fix",
        comment: "The pending state is already described.",
      });
      await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
      const attachments = () => db.select().from(taskAttachments).orderBy(taskAttachments.id);
      const before = await attachments();
      await makeLive(db, child.accountId, child.coordinator.id);
      manifestHooks.runtimeAuthority = true;
      manifestHooks.acceptCommands = true;

      await expect(
        settleRoundIfTerminal(db, {
          validationId: pass.validationId,
          status: "completed",
          summary: "Plan review completed",
        }),
      ).resolves.toMatchObject({ roundId: opened.roundId, settled: true });

      const notice = await pendingRow(db, `validation-round:${opened.roundId}:settlement`);
      if (!notice?.triggeringEventId) throw new Error("Plan settlement notice or event missing");
      expect(notice).toMatchObject({
        taskId: child.taskId,
        targetAgentId: child.coordinator.id,
      });
      expect(notice.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(notice.payload).toContain("Plan review completed");
      expect(notice.payload).toContain("Clarify the pending state");
      expect(notice.payload).toContain(`refs: ${local.ref}`);
      expect(notice.payload).not.toContain(`refs: ${linked.ref}`);
      const unavailable = notice.payload
        .split("\n")
        .find((line) => line.startsWith("Wireframe citations unavailable"));
      expect(unavailable).toBe(
        `Wireframe citations unavailable to this recipient: \`${linked.ref}\`, \`${linked.wire}\`.`,
      );
      const [event] = await db.select().from(events).where(eq(events.id, notice.triggeringEventId));
      expect(event?.payload).toMatchObject({
        type: "SystemInput",
        kind: "validation_settlement",
        text: notice.payload,
      });
      const [signal] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, parent.taskId),
            eq(pendingAgentInputs.refId, `goal-plan-review:${planId}`),
          ),
        );
      expect(signal?.targetAgentId).toBe(parent.coordinator.id);
      expect(await attachments()).toEqual(before);
      const [stored] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      expect(stored?.refs).toEqual(finding.refs);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["current", "stale"] as const)(
    "routes a goalie-requested user-managed child round with a %s parent",
    async (relation) => {
      const value = await fixture(1);
      try {
        const goal = await scaffoldTask(value.db, {
          accountId: value.s.accountId,
          userId: value.s.userId,
          withWorker: false,
          taskNumber: 2,
          taskSlug: "requesting-goal",
          taskStatus: "running",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(value.db, goal.taskId, {
          kind: "goal",
          projectId: value.s.projectId,
        });
        await updateTaskPolicy(value.db, value.s.taskId, {
          parentTaskId: goal.taskId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
          userManaged: true,
        });
        goal.projectId = value.s.projectId;
        const topology = await gitValidatorTopology(value.db, goal, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        const opened = await openRound(value.db, {
          target: { kind: "result", taskId: value.s.taskId, ...value.result },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: goal.taskId,
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
          },
          passes: [{ roleSlug: slug(validator.roleName), assignment: "Private detailed review" }],
        });
        const pass = opened.validations[0];
        if (!pass) throw new Error("pass missing");
        if (relation === "stale")
          await updateTaskPolicy(value.db, value.s.taskId, { parentTaskId: null });
        await expect(
          settleRoundIfTerminal(value.db, {
            validationId: pass.validationId,
            status: "completed",
            summary: "Full goalie-requested validation content",
          }),
        ).resolves.toMatchObject({ roundId: opened.roundId, settled: true });
        const notice = await pendingRow(value.db, `validation-round:${opened.roundId}:settlement`);
        if (relation === "current") {
          expect(notice).toMatchObject({ taskId: goal.taskId, targetAgentId: goal.coordinator.id });
          expect(notice?.payload).toContain("Full goalie-requested validation content");
        } else {
          expect(notice).toBeUndefined();
        }
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it("gives every validator assignment a transcript row of its own", async () => {
    const value = await fixture(2);
    try {
      const opened = await openResultRound(value);
      const inputs = await value.db.select().from(pendingAgentInputs);
      expect(inputs).toHaveLength(2);
      expect(inputs.map((input) => input.kind)).toEqual(["question", "question"]);

      const assignmentEvents = await value.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, value.s.taskId), eq(events.eventType, "SystemInput")));
      expect(assignmentEvents).toHaveLength(2);
      for (const pass of opened.validations) {
        const row = assignmentEvents.find((ev) => ev.agentId === pass.validatorAgentId);
        if (row?.payload.type !== "SystemInput") throw new Error("expected a SystemInput");
        // Its own kind, so concise drops the prompt; delivery stays a question.
        expect(row.payload.kind).toBe("validation_assignment");
        expect(row.payload.todoSeq).toBeTypeOf("number");
        expect(row.payload.text).toContain("Review as");

        // A retried request replays the tail without the inserted rows, so it
        // must find this assignment by kind and todo seq.
        vi.mocked(publishInsertedTaskEvent).mockClear();
        await replayValidationAdmissionTail(value.db, pass.validationId);
        expect(
          vi.mocked(publishInsertedTaskEvent).mock.calls.map(([, published]) => published.id),
        ).toContain(row.id);

        const wire = uiEventWireFromRow(row);
        expect(wire.payload).toMatchObject({ kind: "validation_assignment" });
        expect(mapUiEventWiresToTranscriptEvents([wire])).toEqual([
          expect.objectContaining({ kind: "system", inputKind: "validation_assignment" }),
        ]);
        const verbosityInput = { eventType: row.eventType, payloadKind: row.payload.kind };
        expect(isVisibleAtVerbosity(verbosityInput, "concise")).toBe(false);
        expect(isVisibleAtVerbosity(verbosityInput, "verbose")).toBe(true);
      }
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("gives the plan-validation request its own transcript row", async () => {
    const database = await createTestDatabase();
    const s = await scaffoldTask(database.db, { taskStatus: "planning" });
    const topology = await gitValidatorTopology(database.db, s, { count: 1 });
    const value = { ...database, s, topology };
    try {
      const validatorId = value.topology.validators[0]?.agent.id;
      const [task] = await value.db.select().from(tasks).where(eq(tasks.id, value.s.taskId));
      const [coordinator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, value.s.coordinator.id));
      const [validator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, validatorId ?? -1));
      if (!validator || !task || !coordinator) throw new Error("missing request fixture");
      await installExactCurrentPlanSnapshot(value.db, {
        planId: ulid(),
        taskId: value.s.taskId,
        content: "Phase 1: do X",
      });

      await expect(
        requestPlanValidationLifecycle(value.db, {
          task,
          prepared: await preparedValidatorFor(value.db, validator),
          coordinator,
          automatic: true,
          commandId: `plan-validation-${value.s.taskId}`,
          ingress: "mcp_agent",
          assignmentContent: "Review the plan as validator",
        }),
      ).resolves.toMatchObject({ deduped: false });

      const [input] = await value.db.select().from(pendingAgentInputs);
      const assignments = await value.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, value.s.taskId), eq(events.eventType, "SystemInput")));
      expect(assignments).toHaveLength(1);
      const payload = assignments[0]?.payload;
      if (payload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      expect(payload.kind).toBe("validation_assignment");
      expect(input?.kind).toBe("question");
      expect(payload.text).toBe(input?.payload);
      expect(payload.senderAgentId).toBe(coordinator.id);
      expect(payload.senderWire).toBe(coordinator.wireName);
      expect(assignments[0]?.agentId).toBe(validator.id);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("terminalizes a plan validation whose frozen document grant is revoked before dispatch", async () => {
    const database = await createTestDatabase();
    const s = await scaffoldTask(database.db, { taskStatus: "planning" });
    const topology = await gitValidatorTopology(database.db, s, { count: 1 });
    try {
      const validatorId = topology.validators[0]?.agent.id;
      if (validatorId === undefined) throw new Error("missing validator fixture");
      const document = await createDocumentAsHuman(
        database.db,
        { projectId: s.projectId, userId: s.userId },
        {
          placement: "library",
          title: "Revocable validation reference",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Review this exact revision",
          rationale: "Exercise a revoked validation assignment manifest.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        database.db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: document.id,
          taskId: s.taskId,
          revisionId: document.revision.id,
          role: "reference",
          agentAccess: "read",
        },
      );
      const runtime = await createTestRuntime(database.db, {
        accountId: s.accountId,
      });
      await database.db
        .update(runtimes)
        .set({ status: "connected" })
        .where(eq(runtimes.id, runtime.runtimeId));
      await database.db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          state: "idle",
          pid: 42,
          turnIncarnationId: MANIFEST_INCARNATION,
          turnEpoch: 0,
        })
        .where(eq(agents.id, validatorId));

      const [task] = await database.db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [coordinator] = await database.db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      const [validator] = await database.db.select().from(agents).where(eq(agents.id, validatorId));
      if (!validator || !task || !coordinator) throw new Error("missing request fixture");
      const planId = ulid();
      await installExactCurrentPlanSnapshot(database.db, {
        planId,
        taskId: s.taskId,
        content: "Phase 1: review the attached contract",
      });

      let observedCommittedAssignment = false;
      const tailInputId = ulid();
      manifestHooks.runtimeAuthority = true;
      manifestHooks.acceptCommands = true;
      manifestHooks.beforeMaterialize = async () => {
        const [pass] = await database.db
          .select()
          .from(validations)
          .where(eq(validations.taskId, s.taskId));
        const [input] = await database.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, validator.id));
        const [todo] = await database.db
          .select()
          .from(todos)
          .where(eq(todos.id, pass?.assignmentTodoId ?? "missing"));
        expect(pass?.status).toBe("running");
        expect(todo?.completed).toBe(false);
        expect(input?.documentManifest).toEqual([
          expect.objectContaining({ ref: document.resultRef }),
        ]);
        observedCommittedAssignment = true;
        await revokeDocumentAttachmentAsHuman(
          database.db,
          { projectId: s.projectId, userId: s.userId },
          { taskId: s.taskId, documentId: document.id },
        );
        await database.db.insert(pendingAgentInputs).values({
          id: tailInputId,
          taskId: s.taskId,
          targetAgentId: validator.id,
          payload: "A sendable notice behind the refused assignment",
          kind: "review_notice",
        });
      };

      await expect(
        requestPlanValidationLifecycle(database.db, {
          task,
          prepared: await preparedValidatorFor(database.db, validator),
          coordinator,
          automatic: true,
          commandId: `revoked-plan-validation-${s.taskId}`,
          ingress: "mcp_agent",
          assignmentContent: "Review the document-backed plan",
        }),
      ).rejects.toBeInstanceOf(FrozenDocumentManifestRefusalError);
      expect(observedCommittedAssignment).toBe(true);

      const [pass] = await database.db
        .select()
        .from(validations)
        .where(eq(validations.taskId, s.taskId));
      const [todo] = await database.db
        .select()
        .from(todos)
        .where(eq(todos.id, pass?.assignmentTodoId ?? "missing"));
      expect(pass).toMatchObject({ status: "errored", unavailableCode: "errored" });
      expect(todo).toMatchObject({ completed: true });
      const remainingInputs = await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, validator.id));
      expect(remainingInputs).toHaveLength(1);
      expect(remainingInputs[0]?.id).toBe(tailInputId);
      expect(remainingInputs[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(typeof remainingInputs[0]?.deliveryAttemptId).toBe("string");
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("gives the dedicated result-validation request its own transcript row", async () => {
    const value = await fixture(1);
    try {
      const validatorId = value.topology.validators[0]?.agent.id;
      const [task] = await value.db.select().from(tasks).where(eq(tasks.id, value.s.taskId));
      const [coordinator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, value.s.coordinator.id));
      const [validator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, validatorId ?? -1));
      if (!validator || !task || !coordinator) throw new Error("missing request fixture");

      await expect(
        requestResultValidationLifecycle(value.db, {
          task,
          prepared: await preparedValidatorFor(value.db, validator),
          coordinator,
          automatic: false,
          commandId: `dedicated-request-${value.result.attemptId}`,
          ingress: "mcp_agent",
          resultAttempt: {
            projectId: value.s.projectId,
            resultId: value.result.resultId,
            attemptId: value.result.attemptId,
            commitSha: null,
          },
        }),
      ).resolves.toMatchObject({ deduped: false });

      const [input] = await value.db.select().from(pendingAgentInputs);
      const assignments = await value.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, value.s.taskId), eq(events.eventType, "SystemInput")));
      expect(assignments).toHaveLength(1);
      const payload = assignments[0]?.payload;
      if (payload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      // `ResultValidationStarted` is a lifecycle fact the transcript skips, so
      // the validator's own prompt would otherwise be the one assignment in the
      // system nobody can read.
      expect(payload.kind).toBe("validation_assignment");
      expect(input?.kind).toBe("question");
      expect(payload.text).toBe(input?.payload);
      expect(assignments[0]?.agentId).toBe(validator.id);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("settles a late validation without duplicating an existing publication request", async () => {
    const database = await createTestDatabase();
    const s = await scaffoldTask(database.db, { withWorker: false });
    const topology = await gitValidatorTopology(database.db, s, { count: 1 });
    try {
      const runtime = await createTestRuntime(database.db, {
        accountId: s.accountId,
      });
      const branch = "late-validation-publication";
      const headSha = "9".repeat(40);
      await updateTaskPolicy(database.db, s.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await database.db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, branchName: branch })
        .where(eq(agents.id, s.coordinator.id));
      await database.db.insert(artifacts).values({
        seq: 1,
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "Result head",
        refData: { sha: headSha, branch, message: "Result head" },
      });
      const submitted = await commitResultSubmission(database.db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "late-validation-submit",
          summary: "Ready before validation",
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
        },
      });
      const [task] = await database.db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [coordinator] = await database.db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      const [validator] = await database.db
        .select()
        .from(agents)
        .where(eq(agents.id, topology.validators[0]?.agent.id ?? -1));
      if (!task || !coordinator || !validator) throw new Error("late validation fixture missing");
      const requested = await requestResultValidationLifecycle(database.db, {
        task,
        prepared: await preparedValidatorFor(database.db, validator),
        coordinator,
        automatic: false,
        commandId: "late-validation-request",
        ingress: "mcp_agent",
        resultAttempt: {
          projectId: s.projectId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          commitSha: headSha,
        },
      });
      const [pass] = await database.db
        .select()
        .from(validations)
        .where(eq(validations.id, requested.validationId));
      if (!pass) throw new Error("late validation pass missing");

      await expect(
        settleRoundIfTerminal(database.db, {
          validationId: pass.id,
          status: "completed",
          summary: "No findings",
        }),
      ).resolves.toMatchObject({ settled: true });
      expect(
        await database.db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, s.taskId),
              eq(events.dedupeKey, `result-publication-requested:${submitted.attemptId}`),
            ),
          ),
      ).toHaveLength(1);
      expect(
        await database.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "result_publish")),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  describe("publication on validation release", () => {
    /** A repository Result submitted under light validation: its round is live, nothing requested. */
    async function releasedRepositoryResult(
      options: {
        deferred?: boolean;
        database?: Awaited<ReturnType<typeof createTestDatabase>>;
        taskNumber?: number;
      } = {},
    ) {
      const database = options.database ?? (await createTestDatabase());
      const s = await scaffoldTask(database.db, {
        withWorker: false,
        ...(options.taskNumber === undefined ? {} : { taskNumber: options.taskNumber }),
      });
      await gitValidatorTopology(database.db, s, { count: 1 });
      const runtime = await createTestRuntime(database.db, { accountId: s.accountId });
      // Without an owed review dream, submission opens the round at once.
      if (options.deferred !== true)
        await database.db
          .update(projects)
          .set({ memoryEnabled: false })
          .where(eq(projects.id, s.projectId));
      const branch = "released-publication";
      const headSha = "8".repeat(40);
      await updateTaskPolicy(database.db, s.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "light",
      });
      await database.db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, branchName: branch })
        .where(eq(agents.id, s.coordinator.id));
      await database.db.insert(artifacts).values({
        seq: 2,
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "Result head",
        refData: { sha: headSha, branch, message: "Result head" },
      });
      const submitted = await commitResultSubmission(database.db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: "released-submit", summary: "Under validation", include: [] },
        repository: {
          kind: "repository_snapshot",
          branch,
          headSha,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { state: "open" },
        },
      });
      const [round] = await database.db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.attemptId, submitted.attemptId));
      if ((round?.status === "running") === (options.deferred === true))
        throw new Error("Result round opened unexpectedly or not at all");
      const publication = async () => ({
        requested: await database.db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, s.taskId),
              eq(events.dedupeKey, `result-publication-requested:${submitted.attemptId}`),
            ),
          ),
        effects: await database.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "result_publish")),
          ),
      });
      // The member cancel (`task.cancelValidation`): project the round terminal, then cancel it.
      const cancel = () =>
        withNotificationPublicationTransaction(database.db, async (tx) => {
          const locked = await discoverStandaloneValidationCancellation(tx, {
            roundId: round?.id ?? "missing-round",
            target: {
              kind: "result",
              taskId: s.taskId,
              resultId: submitted.resultId,
              attemptId: submitted.attemptId,
            },
            reason: "Validation cancelled by a project member.",
            replay: { commandId: `cancel:${submitted.attemptId}`, requestHash: "c".repeat(64) },
          });
          await projectCurrentValidationRoundCancellation(tx, locked);
          await applyLockedValidationCancellation(tx, locked);
        });
      return { ...database, s, submitted, round, publication, cancel };
    }

    it("requests publication when a member cancels the round", async () => {
      const f = await releasedRepositoryResult();
      try {
        await expect(f.publication()).resolves.toEqual({ requested: [], effects: [] });
        await f.cancel();
        const [attempt] = await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.submitted.attemptId));
        expect(attempt).toMatchObject({ state: "submitted", validationStanding: "unavailable" });
        const after = await f.publication();
        expect(after.requested).toHaveLength(1);
        expect(after.effects).toHaveLength(1);
        // Nothing is left for the reconciliation job to request.
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it.each([
      ["undecided", false],
      ["disputed", true],
    ] as const)(
      "publishes past %s MINOR advice only once the coordinator disputed it",
      async (_label, disputed) => {
        const f = await releasedRepositoryResult();
        try {
          const [pass] = await f.db
            .select()
            .from(validations)
            .where(eq(validations.roundId, f.round?.id ?? ""));
          if (!pass) throw new Error("Result pass missing");
          await f.db
            .update(validations)
            .set({ status: "running" })
            .where(eq(validations.id, pass.id));
          const finding = await seedValidationFinding(f.db, f.s, {
            validationId: pass.id,
            attemptId: f.submitted.attemptId,
            severity: "MINOR",
            decision: "fix",
            title: "Optional clarification",
            decisionStatus: "none",
          });
          if (disputed)
            await decideFinding(f.db, {
              findingId: finding.findingId,
              commandId: "dispute-advice",
              actor: { kind: "coordinator", agentId: f.s.coordinator.id },
              decision: "wont_fix",
              comment: "Out of scope.",
            });
          await settleRoundIfTerminal(f.db, {
            validationId: pass.id,
            status: "completed",
            summary: "Advisory only",
          });
          const [attempt] = await f.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, f.submitted.attemptId));
          const after = await f.publication();
          if (disputed) {
            expect(attempt).toMatchObject({ state: "submitted", validationStanding: null });
            expect(after.requested).toHaveLength(1);
            expect(after.effects).toHaveLength(1);
          } else {
            expect(attempt).toMatchObject({
              state: "changes_requested",
              validationStanding: "failed",
            });
            expect(after).toEqual({ requested: [], effects: [] });
            await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
          }
        } finally {
          await destroyTestDatabase(f.pglite);
        }
      },
    );

    it.each([
      ["disputed", false],
      ["reopened by an owner comment", true],
    ] as const)(
      "publishes past an earlier round's %s finding only once nothing is owed",
      async (_label, reopened) => {
        const f = await releasedRepositoryResult();
        try {
          const [pass] = await f.db
            .select()
            .from(validations)
            .where(eq(validations.roundId, f.round?.id ?? ""));
          if (!pass) throw new Error("Result pass missing");
          await f.db
            .update(validations)
            .set({ status: "running" })
            .where(eq(validations.id, pass.id));
          const earlier = await seedSettledRoundFinding(f.db, f.s, {
            target: {
              targetKind: "result",
              resultId: f.submitted.resultId,
              attemptId: f.submitted.attemptId,
            },
            severity: "MINOR",
          });
          if (reopened) {
            await reopenFindingWithOwnerComment(f.db, f.s, earlier.findingId, "wont_fix");
          } else {
            await decideFinding(f.db, {
              findingId: earlier.findingId,
              commandId: "dispute-earlier",
              actor: { kind: "coordinator", agentId: f.s.coordinator.id },
              decision: "wont_fix",
              comment: "Out of scope.",
            });
          }
          await settleRoundIfTerminal(f.db, {
            validationId: pass.id,
            status: "completed",
            summary: "Clean",
          });
          const [attempt] = await f.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, f.submitted.attemptId));
          const [finding] = await f.db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, earlier.findingId));
          const after = await f.publication();
          if (reopened) {
            expect(attempt).toMatchObject({
              state: "changes_requested",
              validationStanding: "failed",
            });
            expect(finding).toMatchObject({ status: "open", closedReason: null });
            expect(after).toEqual({ requested: [], effects: [] });
            await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
          } else {
            expect(attempt).toMatchObject({ state: "submitted", validationStanding: null });
            expect(finding).toMatchObject({ status: "closed", closedReason: "accepted" });
            expect(after.requested).toHaveLength(1);
            expect(after.effects).toHaveLength(1);
          }
        } finally {
          await destroyTestDatabase(f.pglite);
        }
      },
    );

    it("requests publication on a target-level unavailable fact, not on a single lost pass", async () => {
      const f = await releasedRepositoryResult({ deferred: true });
      try {
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
        await recordResultValidationUnavailable(f.db, {
          taskId: f.s.taskId,
          resultId: f.submitted.resultId,
          attemptId: f.submitted.attemptId,
          validationId: null,
          commandId: "deferred-round-unavailable",
          reason: "No validator could review this Result.",
        });
        const after = await f.publication();
        expect(after.requested).toHaveLength(1);
        expect(after.effects).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("requests publication once the round a lost pass leaves terminal settles", async () => {
      const f = await releasedRepositoryResult();
      try {
        const [pass] = await f.db
          .select()
          .from(validations)
          .where(eq(validations.roundId, f.round?.id ?? ""));
        if (!pass) throw new Error("Result pass missing");
        await f.db
          .update(validations)
          .set({ status: "running" })
          .where(eq(validations.id, pass.id));
        await recordResultValidationUnavailable(f.db, {
          taskId: f.s.taskId,
          resultId: f.submitted.resultId,
          attemptId: f.submitted.attemptId,
          validationId: pass.id,
          commandId: "lost-pass",
          reason: "validator lost",
          status: "errored",
        });
        const [round] = await f.db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, f.round?.id ?? ""));
        expect(round?.status).toBe("cancelled");
        const after = await f.publication();
        expect(after.requested).toHaveLength(1);
        expect(after.effects).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("fails full effort instead of publishing past an unavailable repair", async () => {
      const f = await releasedRepositoryResult();
      try {
        await updateTaskPolicy(f.db, f.s.taskId, { validationEffort: "full" });
        // Three earlier fresh passes: the round's pass spends the last of four.
        await f.db.insert(validations).values(
          [1, 2, 3].map((index) => ({
            id: ulid(),
            projectId: f.s.projectId,
            number: 9100 + index,
            taskId: f.s.taskId,
            kind: "result" as const,
            status: "completed" as const,
            requesterKind: "system" as const,
            isReverification: false,
            purpose: "fresh" as const,
            automatic: true,
            attempt: index,
            completedAt: new Date(),
          })),
        );
        const [fresh] = await f.db
          .select()
          .from(validations)
          .where(eq(validations.roundId, f.round?.id ?? ""));
        if (!fresh) throw new Error("Result pass missing");
        // A user repair beside it whose reviewer could not take it.
        await f.db.insert(validations).values({
          id: ulid(),
          projectId: f.s.projectId,
          number: 9200,
          taskId: f.s.taskId,
          roundId: fresh.roundId,
          attemptId: fresh.attemptId,
          kind: "result",
          status: "unavailable",
          requesterKind: "user",
          isReverification: true,
          purpose: "reverify",
          automatic: false,
          attempt: 1,
        });
        const major = await seedValidationFinding(f.db, f.s, {
          validationId: fresh.id,
          attemptId: f.submitted.attemptId,
          severity: "MAJOR",
          title: "Ordinary failure",
        });
        await settleRoundIfTerminal(f.db, {
          validationId: fresh.id,
          status: "completed",
          summary: "One MAJOR",
        });

        // The released-Result repair sweep sees the same decision.
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
        await expect(f.publication()).resolves.toEqual({ requested: [], effects: [] });
        const [attempt] = await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.submitted.attemptId));
        expect(attempt).toMatchObject({ state: "submitted", validationStanding: "failed" });
        const [failure] = await f.db
          .select({ payload: taskEffects.payload })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.s.taskId),
              eq(taskEffects.effectKind, "validation_budget_failure"),
            ),
          );
        expect((failure?.payload as { findingIds: string[] }).findingIds).toEqual([
          major.findingId,
        ]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("requests publication when validation effort goes off mid-round", async () => {
      const f = await releasedRepositoryResult();
      try {
        const now = new Date();
        const caller = taskOrchestrationRouter.createCaller({
          db: f.db,
          session: {
            session: {
              id: ulid(),
              userId: f.s.userId,
              expiresAt: new Date(now.getTime() + 86_400_000),
              token: "effort-off-release",
              createdAt: now,
              updatedAt: now,
              activeOrganizationId: f.s.accountId,
            },
            user: {
              id: f.s.userId,
              name: "test",
              email: `${f.s.userId}@test.local`,
              emailVerified: true,
              image: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        await caller.setValidationEffort({
          projectId: f.s.projectId,
          taskId: f.s.taskId,
          effort: "off",
        });
        const [round] = await f.db
          .select({ status: validationRounds.status })
          .from(validationRounds)
          .where(eq(validationRounds.id, f.round?.id ?? ""));
        expect(round?.status).toBe("cancelled");
        const after = await f.publication();
        expect(after.requested).toHaveLength(1);
        expect(after.effects).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("leaves a deferred-at-submit attempt to its owed round", async () => {
      const f = await releasedRepositoryResult({ deferred: true });
      try {
        await f.db
          .update(resultAttempts)
          .set({ validationStanding: "unavailable" })
          .where(eq(resultAttempts.id, f.submitted.attemptId));
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
        await expect(f.publication()).resolves.toEqual({ requested: [], effects: [] });
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it.each(["full page", "aborted page", "failed candidate"])(
      "walks past ineligible candidates (%s)",
      async (page) => {
        const blocked = await releasedRepositoryResult({ deferred: true, taskNumber: 31 });
        try {
          await blocked.db
            .update(resultAttempts)
            .set({ validationStanding: "unavailable" })
            .where(eq(resultAttempts.id, blocked.submitted.attemptId));
          const eligible = await releasedRepositoryResult({ database: blocked, taskNumber: 32 });
          publicationArming.disabled = true;
          try {
            await eligible.cancel();
          } finally {
            publicationArming.disabled = false;
          }
          expect(blocked.submitted.attemptId < eligible.submitted.attemptId).toBe(true);
          if (page === "full page") {
            await expect(repairReleasedResultPublications(blocked.db, { limit: 1 })).resolves.toBe(
              0,
            );
          } else {
            const controller = new AbortController();
            const interrupted = new Proxy(blocked.db, {
              get(target, key, receiver) {
                if (key === "transaction")
                  return async (...args: Parameters<typeof target.transaction>) => {
                    if (page === "failed candidate") throw new Error("first candidate failed");
                    const value = await target.transaction(...args);
                    controller.abort(new Error("stop after first candidate"));
                    return value;
                  };
                return Reflect.get(target, key, receiver) as object;
              },
            });
            await expect(
              repairReleasedResultPublications(interrupted, {
                limit: 2,
                signal: controller.signal,
              }),
            ).rejects.toThrow(
              page === "failed candidate" ? "first candidate failed" : "stop after first candidate",
            );
            expect((await eligible.publication()).requested).toHaveLength(0);
          }
          await expect(repairReleasedResultPublications(blocked.db, { limit: 1 })).resolves.toBe(1);
          expect((await eligible.publication()).requested).toHaveLength(1);
          // The cursor wraps once a page comes back short.
          await expect(repairReleasedResultPublications(blocked.db)).resolves.toBe(0);
        } finally {
          await destroyTestDatabase(blocked.pglite);
        }
      },
    );

    it("reconciles a released attempt that never requested publication, once", async () => {
      const f = await releasedRepositoryResult();
      try {
        // The round is live: the job leaves the attempt alone.
        await f.db
          .update(resultAttempts)
          .set({ validationStanding: "unavailable" })
          .where(eq(resultAttempts.id, f.submitted.attemptId));
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
        // A release that predates release arming.
        publicationArming.disabled = true;
        try {
          await f.cancel();
        } finally {
          publicationArming.disabled = false;
        }
        await expect(f.publication()).resolves.toEqual({ requested: [], effects: [] });
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(1);
        const repaired = await f.publication();
        expect(repaired.requested).toHaveLength(1);
        expect(repaired.effects).toHaveLength(1);
        await expect(repairReleasedResultPublications(f.db)).resolves.toBe(0);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });
  });

  it("cleans exact terminal assignments on settlement replay and rolls cleanup back with settlement", async () => {
    const value = await fixture(1);
    try {
      const runtime = await createTestRuntime(value.db, {
        accountId: value.s.accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "opus" },
              { efforts: [], id: "sonnet" },
            ],
          },
        ],
      });
      await value.db
        .update(tasks)
        .set({ runtimeId: runtime.runtimeId })
        .where(eq(tasks.id, value.s.taskId));
      const opened = await openResultRound(value);
      const pass = opened.validations[0];
      const [input] = await value.db.select().from(pendingAgentInputs);
      if (!pass || !input) throw new Error("missing assignment fixture");
      const wakeupsBefore = await value.db.select().from(schedulerWakeups);
      await expect(
        value.db.transaction(async (tx) => {
          await settleRoundIfTerminal(
            tx,
            { validationId: pass.validationId, status: "completed" },
            captureValidationEntityPublication(value.db),
          );
          expect(
            await tx.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, input.id)),
          ).toHaveLength(0);
          // Dispatch demand flushes only after this transaction body returns.
          expect(await tx.select().from(schedulerWakeups)).toEqual(wakeupsBefore);
          throw new Error("rollback terminalization");
        }),
      ).rejects.toThrow("rollback terminalization");
      expect(await value.db.select().from(schedulerWakeups)).toEqual(wakeupsBefore);
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(1);
      expect((await value.db.select().from(validations))[0]?.status).toBe("running");
      await settleRoundIfTerminal(value.db, {
        validationId: pass.validationId,
        status: "completed",
      });
      const wakeupsCommitted = await value.db.select().from(schedulerWakeups);
      expect(
        wakeupsCommitted.some(
          (row) =>
            row.seq >
            (wakeupsBefore.find((before) => before.runtimeId === row.runtimeId)?.seq ?? 0),
        ),
      ).toBe(true);
      await value.db.insert(pendingAgentInputs).values(input);
      await settleRoundIfTerminal(value.db, {
        validationId: pass.validationId,
        status: "completed",
      });
      expect(
        await value.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, input.id)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("terminal cleanup ignores an assignment's stale execution generation", async () => {
    const value = await fixture(2);
    try {
      const opened = await openResultRound(value);
      const pass = opened.validations[0];
      const [input] = await value.db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation:${pass?.validationId}:assignment`),
        );
      if (pass?.status !== "running" || !input) throw new Error("missing assignment fixture");
      await settleRoundIfTerminal(value.db, {
        validationId: pass.validationId,
        status: "completed",
      });
      expect(
        await value.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, input.id)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it.each(["todo", "agent", "notification"] as const)(
    "terminal cleanup preserves an input with a different %s identity",
    async (mismatch) => {
      const value = await fixture(2);
      try {
        const opened = await openResultRound(value);
        const pass = opened.validations[0];
        const sibling = opened.validations[1];
        const [input] = await value.db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation:${pass?.validationId}:assignment`),
          );
        if (pass?.status !== "running" || sibling?.status !== "running" || !input)
          throw new Error("missing assignment fixture");
        const patch =
          mismatch === "todo"
            ? { refId: sibling.todoId }
            : mismatch === "agent"
              ? { targetAgentId: sibling.validatorAgentId }
              : { notificationId: `validation:${pass.validationId}:result` };
        await value.db
          .update(pendingAgentInputs)
          .set(patch)
          .where(eq(pendingAgentInputs.id, input.id));
        await settleRoundIfTerminal(value.db, {
          validationId: pass.validationId,
          status: "completed",
        });
        expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(2);
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it("cancels only its own assignments and leaves unrelated inputs intact", async () => {
    const value = await fixture(2);
    try {
      const opened = await openResultRound(value);
      const [input] = await value.db.select().from(pendingAgentInputs);
      if (!input) throw new Error("missing assignment fixture");
      await value.db.insert(pendingAgentInputs).values({
        ...input,
        id: "unrelated-question",
        notificationId: "unrelated-question",
      });
      await cancelRound(value.db, { roundId: opened.roundId, reason: "Review cancelled" });
      await cancelRound(value.db, { roundId: opened.roundId, reason: "Review cancelled" });
      expect(
        (await value.db.select().from(pendingAgentInputs)).map((row) => row.id).sort(),
      ).toEqual(["unrelated-question", `validation-round:${opened.roundId}:settlement`].sort());
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("does not stop a validator for a queued pass while it runs another review", async () => {
    const database = await createTestDatabase();
    try {
      const { db } = database;
      const queuedTask = await scaffoldTask(db, { taskStatus: "planning" });
      const runningTask = await scaffoldTask(db, {
        taskStatus: "planning",
        taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
        taskSlug: `running-${ulid().slice(-10).toLowerCase()}`,
      });
      const topology = await createValidatorTopology(db, queuedTask, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("missing validator agent");
      expect(validator.agent.executionGeneration).toBe(0);
      await makeLive(db, queuedTask.accountId, validator.agent.id);
      const reviewer = {
        kind: "plan" as const,
        requestedRoleId: validator.roleId,
        requestedRoleSlug: slug(validator.roleName),
        purpose: "fresh" as const,
        isReverification: false,
        requesterKind: "system" as const,
        validatorAgentId: validator.agent.id,
        validatorExecutionGeneration: 0,
      };
      const rounds = [];
      for (const [scaffold, status] of [
        [runningTask, "running"],
        [queuedTask, "queued"],
      ] as const) {
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          planId,
          taskId: scaffold.taskId,
          content: "Phase 1: do X",
        });
        rounds.push(
          await seedValidationRound(db, scaffold, {
            target: { targetKind: "plan", planId },
            passes: [{ ...reviewer, status, requesterTaskId: scaffold.taskId }],
          }),
        );
      }
      const [running, queued] = rounds;
      if (!running || !queued) throw new Error("missing rounds");

      await cancelRound(db, { roundId: queued.roundId, reason: "Review cancelled" });

      const [agent] = await db.select().from(agents).where(eq(agents.id, validator.agent.id));
      expect(agent).toMatchObject({ validatorRecycleToken: null, pid: 42 });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "runtime_stop"),
              eq(taskEffects.agentId, String(validator.agent.id)),
            ),
          ),
      ).toHaveLength(0);
      const runningId = running.passes[0]?.id ?? "";
      const queuedId = queued.passes[0]?.id ?? "";
      const passStatuses = await db
        .select({ id: validations.id, status: validations.status })
        .from(validations)
        .where(inArray(validations.id, [runningId, queuedId]));
      expect(Object.fromEntries(passStatuses.map((pass) => [pass.id, pass.status]))).toEqual({
        [runningId]: "running",
        [queuedId]: "cancelled",
      });
    } finally {
      await destroyTestDatabase(database.pglite);
    }
  });

  it("refuses a missing role without leaving a round or pass behind", async () => {
    const value = await fixture(1);
    try {
      await expect(
        openRound(value.db, {
          target: { kind: "result", taskId: value.s.taskId, ...value.result },
          requester: { kind: "system", validatorOwnerTaskId: value.s.taskId },
          passes: [{ roleSlug: "missing_validator", assignment: "Review" }],
        }),
      ).rejects.toBeInstanceOf(ValidationRoundRefusalError);
      expect(await value.db.select().from(validationRounds)).toHaveLength(0);
      expect(await value.db.select().from(validations)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("refuses a coordinator Result pass whose acquired validator has a read-only snapshot", async () => {
    const value = await fixture(1);
    try {
      const validator = value.topology.validators[0]?.agent;
      if (!validator) throw new Error("validator missing");
      const host = await preparedValidatorFor(value.db, { ...validator, taskId: value.s.taskId });
      // A role scoped to a linked project prepares a read-only snapshot, and
      // the pristine instance born with it matches.
      const prepared = { ...host, executionRepo: { ...host.executionRepo, readOnly: true } };
      await value.db
        .update(agents)
        .set({ executionRepo: prepared.executionRepo })
        .where(eq(agents.id, validator.id));
      const agentCount = (await value.db.select().from(agents)).length;
      await expect(
        openRound(value.db, {
          target: { kind: "result", taskId: value.s.taskId, ...value.result },
          requester: {
            kind: "coordinator",
            validatorOwnerTaskId: value.s.taskId,
            requestedByAgentId: value.s.coordinator.id,
          },
          passes: [{ assignment: "Review", provision: prepared }],
        }),
      ).rejects.toThrow(/writable host snapshots/);
      expect(await value.db.select().from(validationRounds)).toHaveLength(0);
      expect(await value.db.select().from(validations)).toHaveLength(0);
      expect(await value.db.select().from(agents)).toHaveLength(agentCount);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("applies the writable-snapshot topology to manual Code Results only", async () => {
    for (const deliveryCode of ["required", "not_required"] as const) {
      const value = await fixture(1, deliveryCode);
      try {
        // A scoped coordinator runs on a read-only snapshot.
        await value.db
          .update(agents)
          .set({
            executionRepo: { kind: "scratch", projectId: value.s.projectId, readOnly: true },
          })
          .where(eq(agents.id, value.s.coordinator.id));
        const { requestValidation } = await import("@/server/engine/validation");
        const { validationCredentials } = await import("../helpers/action-envelope");
        const rendered = await validationCredentials(value.db, value.s.taskId, {
          kind: "result_attempt",
          ...value.result,
        });
        const request = requestValidation(value.db, {
          taskId: value.s.taskId,
          kind: "result",
          ingress: "browser",
          commandId: `topology-${deliveryCode}`,
          renderedRequest: rendered.request,
          participantUserId: value.s.userId,
          requesterUserId: value.s.userId,
        });
        if (deliveryCode === "required") {
          await expect(request).rejects.toThrow(/writable host snapshots/);
        } else {
          // An itemless Other Result has no repository to review.
          await expect(request).resolves.toMatchObject({ deduped: false });
        }
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    }
  });

  it("refuses both a second request and a new target while a round is running", async () => {
    const value = await fixture(1);
    try {
      await openResultRound(value);
      await expect(openResultRound(value)).rejects.toThrow("already running");
      await expect(
        openRound(value.db, {
          target: {
            kind: "result",
            taskId: value.s.taskId,
            resultId: "new-result",
            attemptId: "new-attempt",
          },
          requester: { kind: "system", validatorOwnerTaskId: value.s.taskId },
          passes: value.passes,
        }),
      ).rejects.toThrow("already running");
      expect(await value.db.select().from(validationRounds)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("sends the settlement notice to a live coordinator before settlement returns", async () => {
    const value = await fixture(1);
    try {
      const opened = await openResultRound(value);
      await makeLive(value.db, value.s.accountId, value.s.coordinator.id);
      manifestHooks.runtimeAuthority = true;
      manifestHooks.acceptCommands = true;
      await settleRoundIfTerminal(value.db, {
        validationId: opened.validations[0]?.validationId ?? "missing",
        status: "completed",
        summary: "Done",
      });
      const notice = await pendingRow(value.db, `validation-round:${opened.roundId}:settlement`);
      expect(notice?.targetAgentId).toBe(value.s.coordinator.id);
      expect(notice?.dispatchClaimedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  /**
   * Replay the published entity frames of `steps` onto the committed entity and
   * return the dot mark after each frame, the way the sidebar draws it.
   */
  async function replayDotMarks(
    value: Awaited<ReturnType<typeof fixture>>,
    steps: () => Promise<void>,
  ): Promise<StatusMark[]> {
    const base = await value.db.transaction((tx) =>
      recomputeTaskEntityFields(tx, value.s.taskId, {
        entityFields: TASK_ENTITY_FIELDS,
        internalFields: [],
      }),
    );
    if (!base) throw new Error("dot replay task missing");
    let entity = base.entity as TaskEntity;
    const marks: StatusMark[] = [];
    const socket = {
      readyState: 1,
      send(text: string) {
        const parsed = taskEntityChangeFrameSchema.safeParse(JSON.parse(text));
        if (!parsed.success || !parsed.data.entity) return;
        entity = { ...entity, ...parsed.data.entity };
        marks.push(taskStateMark(entity));
      },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- socket test double
    } as unknown as WebSocket;
    registerUiTaskSubscriber(value.s.taskId, socket, "verbose", {
      membershipId: value.s.membershipId,
      accountId: value.s.accountId,
      userId: value.s.userId,
      projectId: value.s.projectId,
    });
    await steps();
    return marks;
  }

  /** The coordinator ended its submitting turn: idle, nothing queued for it. */
  async function idleCoordinator(value: Awaited<ReturnType<typeof fixture>>): Promise<void> {
    await value.db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, value.s.coordinator.id));
    await value.db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, value.s.taskId));
  }

  it("never hands a Result to the user mid-handoff: round open through settlement", async () => {
    const value = await fixture(1);
    try {
      await idleCoordinator(value);
      const marks = await replayDotMarks(value, async () => {
        const opened = await openResultRound(value);
        // A running validator has consumed its assignment.
        await value.db
          .delete(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, value.s.taskId));
        await declareTaskEntitySources(value.db, value.s.taskId, ["pending_agent_inputs"]);
        await settleRoundIfTerminal(value.db, {
          validationId: opened.validations[0]?.validationId ?? "missing",
          status: "completed",
          summary: "Done",
        });
      });
      expect(marks.length).toBeGreaterThan(0);
      expect(marks).not.toContain("amber");
    } finally {
      resetUiHubForTests();
      await destroyTestDatabase(value.pglite);
    }
  });

  it("never hands a deferred Result to the user before its round opens", async () => {
    const value = await fixture(1);
    try {
      await idleCoordinator(value);
      const marks = await replayDotMarks(value, async () => {
        // A solo submission deferring its round to the coordinator review dream.
        await value.db
          .update(resultAttempts)
          .set({ validationRequired: true })
          .where(eq(resultAttempts.id, value.result.attemptId));
        await declareTaskEntitySources(value.db, value.s.taskId, ["result_attempts"]);
        // The dream runs meanwhile; it does not hold the review back by itself.
        await value.db
          .update(agents)
          .set({ state: "dreaming", pid: 42 })
          .where(eq(agents.id, value.s.coordinator.id));
        await declareTaskEntitySources(value.db, value.s.taskId, ["agents.live"]);
        await value.db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, value.s.coordinator.id));
        await declareTaskEntitySources(value.db, value.s.taskId, ["agents.live"]);
        const opened = await openResultRound(value);
        await value.db
          .delete(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, value.s.taskId));
        await declareTaskEntitySources(value.db, value.s.taskId, ["pending_agent_inputs"]);
        await settleRoundIfTerminal(value.db, {
          validationId: opened.validations[0]?.validationId ?? "missing",
          status: "completed",
          summary: "Done",
        });
      });
      expect(marks[0]).toBe("green-pulse");
      expect(marks).not.toContain("amber");
    } finally {
      resetUiHubForTests();
      await destroyTestDatabase(value.pglite);
    }
  });

  it("hands validation activity to pending coordinator input in one settlement frame", async () => {
    const value = await fixture(1);
    try {
      const opened = await openResultRound(value);
      await value.db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, value.s.coordinator.id));
      // A running validator has consumed its assignment.
      await value.db
        .delete(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, value.s.taskId));
      await declareTaskEntitySources(value.db, value.s.taskId, ["pending_agent_inputs"]);
      const frames: TaskEntityChangeFrame[] = [];
      const socket = {
        readyState: 1,
        send(text: string) {
          const parsed = taskEntityChangeFrameSchema.safeParse(JSON.parse(text));
          if (parsed.success) frames.push(parsed.data);
        },
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- socket test double
      } as unknown as WebSocket;
      registerUiTaskSubscriber(value.s.taskId, socket, "verbose", {
        membershipId: value.s.membershipId,
        accountId: value.s.accountId,
        userId: value.s.userId,
        projectId: value.s.projectId,
      });
      await settleRoundIfTerminal(value.db, {
        validationId: opened.validations[0]?.validationId ?? "missing",
        status: "completed",
        summary: "Done",
      });
      const settlement = frames.find((frame) => frame.entity?.codeValidationRunning === false);
      expect(settlement?.entity).toMatchObject({
        codeValidationRunning: false,
        agentInputPending: true,
      });
    } finally {
      resetUiHubForTests();
      await destroyTestDatabase(value.pglite);
    }
  });

  it("dispatches the spawn armed for a stopped coordinator's settlement notice", async () => {
    const value = await fixture(1);
    try {
      const opened = await openResultRound(value);
      await value.db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, value.s.coordinator.id));
      await settleRoundIfTerminal(value.db, {
        validationId: opened.validations[0]?.validationId ?? "missing",
        status: "completed",
        summary: "Done",
      });
      const spawns = await value.db
        .select({ attempts: taskEffects.attempts })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, value.s.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(taskEffects.target, `${String(value.s.coordinator.id)}:0`),
          ),
        );
      // The fixture has no runtime to place the spawn on; one claim attempt
      // before settlement returns proves the eager dispatch ran.
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.attempts).toBe(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("drains an already-live validator's assignment right after the round opens", async () => {
    const value = await fixture(1);
    try {
      const validatorId = value.topology.validators[0]?.agent.id;
      if (validatorId === undefined) throw new Error("missing validator fixture");
      await makeLive(value.db, value.s.accountId, validatorId);
      manifestHooks.runtimeAuthority = true;
      manifestHooks.acceptCommands = true;
      const opened = await openResultRound(value);
      const assignment = await pendingRow(
        value.db,
        `validation:${opened.validations[0]?.validationId}:assignment`,
      );
      expect(assignment?.targetAgentId).toBe(validatorId);
      expect(assignment?.dispatchClaimedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("commits the assignment and its spawn owner together when the validator has no process", async () => {
    const value = await fixture(1);
    try {
      const validator = value.topology.validators[0]?.agent;
      if (!validator) throw new Error("missing validator fixture");
      await value.db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, validator.id));
      await openResultRound(value);
      const [row] = await value.db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, validator.id));
      const requests = await value.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, value.s.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
          ),
        );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.target).toBe(
        `${String(validator.id)}:${String(row?.executionGeneration)}`,
      );
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("arms no spawn owner for a validator that already has a process", async () => {
    const value = await fixture(1);
    try {
      const validator = value.topology.validators[0]?.agent;
      if (!validator) throw new Error("missing validator fixture");
      await value.db
        .update(agents)
        .set({ state: "idle", pid: 4242 })
        .where(eq(agents.id, validator.id));
      await openResultRound(value);
      expect(
        await value.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, value.s.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("keeps the round scalar and defers delivery and target transition until the last pass", async () => {
    const value = await fixture(2);
    try {
      const readyBefore = await value.db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, value.s.taskId), eq(events.eventType, "ResultReadyForReview")),
        );
      const opened = await openResultRound(value);
      const first = await settleRoundIfTerminal(value.db, {
        validationId: opened.validations[0]?.validationId ?? "missing",
        status: "completed",
        summary: "First pass complete",
      });
      expect(first).toEqual({ roundId: opened.roundId, settled: false, cancelled: false });
      expect(
        (await value.db.select().from(pendingAgentInputs)).map((row) => row.notificationId),
      ).toEqual([`validation:${opened.validations[1]?.validationId}:assignment`]);
      const stateAfterFirst = await resolveTaskState(value.db, value.s.taskId);
      expect(stateAfterFirst?.activeResultValidationRoundId).toBe(opened.roundId);
      expect(
        await value.db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
          ),
      ).toHaveLength(0);
      expect(
        await value.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, value.s.taskId), eq(events.eventType, "ResultReadyForReview")),
          ),
      ).toHaveLength(readyBefore.length);

      const last = await settleRoundIfTerminal(value.db, {
        validationId: opened.validations[1]?.validationId ?? "missing",
        status: "completed",
        summary: "Second pass complete",
      });
      expect(last).toEqual({ roundId: opened.roundId, settled: true, cancelled: false });
      expect(
        await value.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, value.s.taskId), eq(events.eventType, "ResultReadyForReview")),
          ),
      ).toHaveLength(readyBefore.length + 1);
      expect(
        await value.db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it.each(["completed", "errored", "cancelled", "unavailable"] as const)(
    "settles once when the last pass becomes %s",
    async (status) => {
      const value = await fixture(2);
      try {
        const opened = await openResultRound(value);
        await settleRoundIfTerminal(value.db, {
          validationId: opened.validations[0]?.validationId ?? "missing",
          status: "completed",
        });
        const terminal = await settleRoundIfTerminal(value.db, {
          validationId: opened.validations[1]?.validationId ?? "missing",
          status,
          ...(status === "unavailable"
            ? { unavailableCode: "validator_unavailable", unavailableReason: "offline" }
            : {}),
        });
        expect(terminal).toEqual({ roundId: opened.roundId, settled: true, cancelled: false });
        expect(
          await value.db
            .select()
            .from(pendingAgentInputs)
            .where(
              eq(
                pendingAgentInputs.notificationId,
                `validation-round:${opened.roundId}:settlement`,
              ),
            ),
        ).toHaveLength(1);
        const [round] = await value.db
          .select()
          .from(validationRounds)
          .where(eq(validationRounds.id, opened.roundId));
        expect(round?.status).toBe("settled");
      } finally {
        await destroyTestDatabase(value.pglite);
      }
    },
  );

  it("cancels an all-unavailable round, projects the target, and notifies its requester once", async () => {
    const value = await fixture(2);
    try {
      const opened = await openResultRound(value);
      for (const pass of opened.validations) {
        await settleRoundIfTerminal(value.db, {
          validationId: pass.validationId,
          status: "unavailable",
          unavailableCode: "validator_unavailable",
          unavailableReason: "offline",
        });
      }
      const [round] = await value.db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, opened.roundId));
      const [attempt] = await value.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, value.result.attemptId));
      expect(round?.status).toBe("cancelled");
      expect(attempt?.validationStanding).toBe("unavailable");
      expect(
        await value.db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
  it("defers a pass whose validator is recycling and promotes it once the stop confirms", async () => {
    const value = await fixture(1);
    try {
      const target = value.topology.validators[0]?.agent;
      if (!target) throw new Error("missing validator agent");
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(target.id)}:recycle:${String(target.executionGeneration)}`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, target.id));

      const opened = await openResultRound(value);
      expect(opened.armedSpawns).toHaveLength(0);
      const [deferred] = await value.db.select().from(validations);
      expect(deferred).toMatchObject({
        status: "queued",
        validatorAgentId: target.id,
        validatorExecutionGeneration: 0,
        reservedRuntimeId: null,
      });
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);
      const [round] = await value.db.select().from(validationRounds);
      expect(round?.status).toBe("running");

      // Nothing to promote while the stop is still armed.
      expect(await promoteDeferredValidationPasses(value.db, target.id)).toEqual({
        promoted: [],
        settled: [],
      });
      expect((await value.db.select().from(validations))[0]?.status).toBe("queued");

      // Recycle confirmation: generation+1, terminal row, token confirmed.
      await value.db
        .update(agents)
        .set({
          executionGeneration: target.executionGeneration + 1,
          validatorRecycleStopConfirmedAt: new Date(),
          state: "unknown",
          pid: null,
        })
        .where(eq(agents.id, target.id));

      const promotion = await promoteDeferredValidationPasses(value.db, target.id);
      expect(promotion.promoted).toEqual([deferred?.id]);
      const [promoted] = await value.db.select().from(validations);
      expect(promoted).toMatchObject({
        status: "running",
        validatorExecutionGeneration: target.executionGeneration + 1,
      });
      const [input] = await value.db.select().from(pendingAgentInputs);
      expect(input).toMatchObject({
        notificationId: `validation:${String(deferred?.id)}:assignment`,
        targetAgentId: target.id,
        refId: deferred?.assignmentTodoId,
      });
      // The promotion queues the assignment for the first time, so this is
      // where its transcript row is owed — the deferral wrote none.
      const promotedEvents = await value.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, value.s.taskId), eq(events.eventType, "SystemInput")));
      expect(promotedEvents).toHaveLength(1);
      const promotedPayload = promotedEvents[0]?.payload;
      if (promotedPayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      expect(promotedPayload.kind).toBe("validation_assignment");
      expect(input?.kind).toBe("question");
      expect(promotedPayload.todoSeq).toBeTypeOf("number");
      expect(promotedPayload.text).toBe(input?.payload);
      expect(promotedEvents[0]?.agentId).toBe(target.id);
      vi.mocked(publishInsertedTaskEvent).mockClear();
      await replayValidationAdmissionTail(value.db, promoted?.id ?? "");
      expect(
        vi.mocked(publishInsertedTaskEvent).mock.calls.map(([, published]) => published.id),
      ).toContain(promotedEvents[0]?.id);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("settles a deferred pass whose validator was retired instead of restarted", async () => {
    const value = await fixture(1);
    try {
      const target = value.topology.validators[0]?.agent;
      if (!target) throw new Error("missing validator agent");
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(target.id)}:recycle:${String(target.executionGeneration)}`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, target.id));
      const opened = await openResultRound(value);
      const passId = opened.validations[0]?.validationId;
      if (!passId) throw new Error("missing deferred pass");

      // The strand sweep buried the row and dropped the token behind it.
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: null,
          validatorRecycleStopConfirmedAt: null,
          state: "unknown",
          pid: null,
          stopReason: RETIRED_STOP_REASON,
          intentionalStopAt: new Date(),
        })
        .where(eq(agents.id, target.id));

      const promotion = await promoteDeferredValidationPasses(value.db, target.id);
      expect(promotion).toEqual({ promoted: [], settled: [passId] });
      const [settled] = await value.db.select().from(validations);
      expect(settled).toMatchObject({
        status: "unavailable",
        unavailableCode: "validator_session_lost",
      });
      const [round] = await value.db.select().from(validationRounds);
      expect(round?.status).toBe("cancelled");
      const [todo] = await value.db
        .select()
        .from(todos)
        .where(eq(todos.id, opened.validations[0]?.todoId ?? ""));
      expect(todo?.completed).toBe(true);
      const [notice] = await value.db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
        );
      expect(notice?.payload).toContain("unavailable");
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("promotes only the deferred validator on the requested runtime", async () => {
    const value = await fixture(2);
    try {
      const source = value.topology.validators[0]?.agent,
        other = value.topology.validators[1]?.agent;
      if (!source || !other) throw new Error("missing validators");
      const sourceRuntime = await createTestRuntime(value.db, {
        accountId: value.s.accountId,
      });
      const otherRuntime = await createTestRuntime(value.db, {
        accountId: value.s.accountId,
      });
      for (const [agent, runtimeId] of [
        [source, sourceRuntime.runtimeId],
        [other, otherRuntime.runtimeId],
      ] as const) {
        await value.db
          .update(agents)
          .set({
            runtimeId,
            validatorRecycleToken: `validator:${String(agent.id)}:recycle:${String(agent.executionGeneration)}`,
          })
          .where(eq(agents.id, agent.id));
      }
      await openResultRound(value);
      await value.db
        .update(agents)
        .set({ validatorRecycleToken: null })
        .where(inArray(agents.id, [source.id, other.id]));
      expect(
        await sweepDeferredValidationAdmissions(value.db, { runtimeId: sourceRuntime.runtimeId }),
      ).toEqual({ more: false, nextDueAt: null });
      const rows = await value.db.select().from(validations);
      expect(rows.find((row) => row.validatorAgentId === source.id)?.status).toBe("running");
      expect(rows.find((row) => row.validatorAgentId === other.id)?.status).toBe("queued");
      expect(await value.db.select().from(pendingAgentInputs)).toMatchObject([
        { targetAgentId: source.id },
      ]);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("sweeps a deferred pass whose arming cleared without a confirmation hook", async () => {
    const value = await fixture(1);
    try {
      const target = value.topology.validators[0]?.agent;
      if (!target) throw new Error("missing validator agent");
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(target.id)}:recycle:${String(target.executionGeneration)}`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, target.id));
      await openResultRound(value);
      await value.db
        .update(agents)
        .set({ validatorRecycleToken: null, executionGeneration: target.executionGeneration + 2 })
        .where(eq(agents.id, target.id));

      await sweepDeferredValidationAdmissions(value.db);
      expect((await value.db.select().from(validations))[0]).toMatchObject({
        status: "running",
        validatorExecutionGeneration: target.executionGeneration + 2,
      });
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("queues a submission behind a retry-parked validator until the resume clears the marker", async () => {
    const value = await fixture(1);
    try {
      const target = value.topology.validators[0]?.agent;
      if (!target) throw new Error("missing validator agent");
      // The 1066 shape: a provider overload armed the marker on an errored row.
      await value.db
        .update(agents)
        .set({
          state: "errored",
          retryNotBefore: new Date(Date.now() + 30_000),
          retryReason: "overloaded",
        })
        .where(eq(agents.id, target.id));

      const opened = await openResultRound(value);
      expect(opened.armedSpawns).toHaveLength(0);
      const [deferred] = await value.db.select().from(validations);
      expect(deferred).toMatchObject({
        status: "queued",
        validatorAgentId: target.id,
        validatorExecutionGeneration: 0,
      });
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(0);

      // Due but not yet resumed: the row is still errored, and the resume is
      // about to replace it. The pass waits instead of being settled lost.
      await value.db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() - 1_000) })
        .where(eq(agents.id, target.id));
      expect(await promoteDeferredValidationPasses(value.db, target.id)).toEqual({
        promoted: [],
        settled: [],
      });
      await sweepDeferredValidationAdmissions(value.db);
      expect((await value.db.select().from(validations))[0]?.status).toBe("queued");

      // The resume cleared the marker and woke the replacement.
      await value.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          retryNotBefore: null,
          retryReason: null,
          executionGeneration: target.executionGeneration + 1,
        })
        .where(eq(agents.id, target.id));
      await sweepDeferredValidationAdmissions(value.db);
      expect((await value.db.select().from(validations))[0]).toMatchObject({
        status: "running",
        validatorExecutionGeneration: target.executionGeneration + 1,
      });
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("queues a submission behind a quota delay on a process-less validator", async () => {
    const value = await fixture(1);
    try {
      const target = value.topology.validators[0]?.agent;
      if (!target) throw new Error("missing validator agent");
      await value.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          retryNotBefore: new Date(Date.now() + 60_000),
          retryReason: "quota_exceeded",
        })
        .where(eq(agents.id, target.id));

      await openResultRound(value);
      expect((await value.db.select().from(validations))[0]).toMatchObject({
        status: "queued",
        validatorAgentId: target.id,
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("queues a coordinator request behind a retry-parked pre-created validator", async () => {
    const value = await fixture(1);
    try {
      const target = value.topology.validators[0]?.agent;
      if (!target) throw new Error("missing validator agent");
      await value.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          retryNotBefore: new Date(Date.now() + 60_000),
          retryReason: "overloaded",
        })
        .where(eq(agents.id, target.id));

      await openRound(value.db, {
        target: {
          kind: "result",
          taskId: value.s.taskId,
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
        requester: {
          kind: "coordinator",
          validatorOwnerTaskId: value.s.taskId,
          requestedByAgentId: value.s.coordinator.id,
          requesterTaskId: value.s.taskId,
        },
        passes: value.passes,
      });
      expect((await value.db.select().from(validations))[0]).toMatchObject({
        status: "queued",
        validatorAgentId: target.id,
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("binds a manual request to a fresh instance when the pre-created validator was armed after the caller read it", async () => {
    const value = await fixture(1);
    try {
      const validator = value.topology.validators[0]?.agent;
      if (!validator) throw new Error("missing validator agent");
      const [task] = await value.db.select().from(tasks).where(eq(tasks.id, value.s.taskId));
      const [coordinator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, value.s.coordinator.id));
      if (!task || !coordinator) throw new Error("missing task fixture");
      // An idle runtime is placeable: the minted instance's assignment wakes it.
      const runtime = await createTestRuntime(value.db, {
        accountId: value.s.accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "opus" },
              { efforts: [], id: "sonnet" },
            ],
          },
        ],
      });
      await value.db
        .update(runtimes)
        .set({ status: "idle" })
        .where(eq(runtimes.id, runtime.runtimeId));
      await value.db
        .update(tasks)
        .set({ runtimeId: runtime.runtimeId })
        .where(eq(tasks.id, value.s.taskId));
      // Prepared before the recycle armed: only the locked re-read sees it.
      const [stale] = await value.db.select().from(agents).where(eq(agents.id, validator.id));
      if (!stale) throw new Error("missing validator row");
      const prepared = await preparedValidatorFor(value.db, stale);
      await value.db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(validator.id)}:recycle:${String(validator.executionGeneration)}`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, validator.id));

      await requestResultValidationLifecycle(value.db, {
        task: { ...task, runtimeId: runtime.runtimeId },
        prepared,
        coordinator,
        automatic: false,
        commandId: `manual-request-${value.result.attemptId}`,
        ingress: "mcp_agent",
        resultAttempt: {
          projectId: value.s.projectId,
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
          commitSha: null,
        },
      });
      const [pass] = await value.db.select().from(validations);
      expect(pass?.validatorAgentId).not.toBe(validator.id);
      const [minted] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, pass?.validatorAgentId ?? -1));
      expect(minted).toMatchObject({ roleId: validator.roleId, taskId: value.s.taskId });
      expect(minted?.wireName).toMatch(/_2$/);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("spends its bounded page on validators that can move, not on armed ones with lower ids", async () => {
    const value = await fixture(3);
    try {
      const blocked = value.topology.validators.slice(0, 2).map((validator) => validator.agent);
      const ready = value.topology.validators[2]?.agent;
      if (blocked.length !== 2 || !ready) throw new Error("missing validator fixtures");
      for (const agent of [...blocked, ready]) {
        await value.db
          .update(agents)
          .set({
            validatorRecycleToken: `validator:${String(agent.id)}:recycle:${String(agent.executionGeneration)}`,
            validatorRecycleStopConfirmedAt: null,
          })
          .where(eq(agents.id, agent.id));
      }
      await openResultRound(value);
      // Only the highest id resolves its recycle. The two ahead of it stay
      // armed, and a page that counted them would never reach this one.
      await value.db
        .update(agents)
        .set({
          validatorRecycleStopConfirmedAt: new Date(),
          executionGeneration: ready.executionGeneration + 1,
          state: "unknown",
          pid: null,
        })
        .where(eq(agents.id, ready.id));

      await sweepDeferredValidationAdmissions(value.db, { limit: 2 });

      const rows = await value.db.select().from(validations);
      const promoted = rows.find((row) => row.validatorAgentId === ready.id);
      expect(promoted).toMatchObject({
        status: "running",
        validatorExecutionGeneration: ready.executionGeneration + 1,
      });
      expect(
        rows
          .filter((row) => blocked.some((agent) => agent.id === row.validatorAgentId))
          .map((row) => row.status),
      ).toEqual(["queued", "queued"]);
      expect(await value.db.select().from(pendingAgentInputs)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});
