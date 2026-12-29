import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { userNotifications } from "@/server/db/schema";
import { ackTaskNotifications } from "@/server/notifications/notifications";
import { formatUserMentionLink } from "@/lib/custom-link";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  agents,
  events,
  findingDecisions,
  pendingAgentInputs,
  plans,
  resultAttempts,
  runtimes,
  taskResults,
  taskStates,
  validationFindings,
  validations,
} from "@/server/db/schema";
import {
  assertFindingDecisionsSettled,
  blockingFindingsForTarget,
  decideFinding,
  findingsAwaitingCoordinatorDecision,
  reportFinding,
} from "@/server/engine/findings";
import { formatFindingCommentNotice, formatFindingRejectNotice } from "@/server/engine/messages";
import { resolveValidations } from "@/server/engine/task-views";
import { planPassesForTarget } from "@/server/engine/validation";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedValidationFinding } from "../helpers/validation-v2-schema";

vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  return {
    ...actual,
    requestPendingInputDrain: vi.fn(() => Promise.resolve("empty" as const)),
  };
});

import { requestPendingInputDrain } from "@/server/engine/delivery";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { taskRouter } from "@/server/trpc/routers/task";

type Database = Awaited<ReturnType<typeof createTestDatabase>>;
type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function ctx(db: Database["db"], scaffold: Scaffold) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "finding-owner-action-test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

interface FindingFixture {
  scaffold: Scaffold;
  planId: string;
  validationId: string;
  findingId: string;
  findingRef: string;
}

let database: Database;
let validationNumber = 97_000;

beforeEach(async () => {
  database = await createTestDatabase();
  vi.mocked(requestPendingInputDrain).mockClear();
});

afterEach(async () => {
  await destroyTestDatabase(database.pglite);
});

async function findingFixture(
  options: {
    validationStatus?: "queued" | "running" | "completed";
    coordinatorConnected?: boolean;
    coordinatorState?: "working" | "idle" | "unknown";
    validatorGeneration?: number;
  } = {},
): Promise<FindingFixture> {
  const scaffold = await scaffoldTask(database.db, {
    taskStatus: "planning",
    requirePlanApproval: true,
    coordinatorState: options.coordinatorState ?? "working",
  });
  if (!scaffold.worker) throw new Error("validator fixture missing");
  await makeWorkerValidator(database.db, scaffold.workerRoleId);
  let runtimeId: string | null = null;
  if (options.coordinatorConnected ?? true) {
    const runtime = await createTestRuntime(database.db, {
      accountId: scaffold.accountId,
    });
    runtimeId = runtime.runtimeId;
    await database.db
      .update(runtimes)
      .set({ status: "connected" })
      .where(eq(runtimes.id, runtime.runtimeId));
    await database.db
      .update(agents)
      .set({
        runtimeId: runtime.runtimeId,
        pid: options.coordinatorState === "idle" ? null : 701,
        turnIncarnationId:
          options.coordinatorState === "idle" ? null : "70000000-0000-4000-8000-000000000001",
      })
      .where(eq(agents.id, scaffold.coordinator.id));
  }
  const generation = options.validatorGeneration ?? 0;
  await database.db
    .update(agents)
    .set({
      executionGeneration: generation,
      ...(runtimeId === null
        ? {}
        : {
            runtimeId,
            pid: 702,
            turnIncarnationId: "70000000-0000-4000-8000-000000000002",
          }),
    })
    .where(eq(agents.id, scaffold.worker.id));
  const planId = ulid();
  await installExactCurrentPlanSnapshot(database.db, {
    planId,
    taskId: scaffold.taskId,
    content: "Plan with a finding the owner may act on.",
  });
  validationNumber += 1;
  const validationId = ulid();
  await database.db.insert(validations).values({
    id: validationId,
    projectId: scaffold.projectId,
    number: validationNumber,
    taskId: scaffold.taskId,
    planId,
    kind: "plan",
    status: "running",
    validatorAgentId: scaffold.worker.id,
    validatorExecutionGeneration: generation,
  });
  const finding = await reportFinding(database.db, {
    validationId,
    callerAgentId: scaffold.worker.id,
    commandId: `finding-${validationId}`,
    severity: "MAJOR",
    title: "The retry limit is unspecified",
    detail: "State the exact retry limit.",
  });
  if (options.validationStatus && options.validationStatus !== "running") {
    await database.db
      .update(validations)
      .set({
        status: options.validationStatus,
        ...(options.validationStatus === "completed"
          ? { completedAt: new Date(), result: "Review complete" }
          : {}),
      })
      .where(eq(validations.id, validationId));
  }
  return {
    scaffold,
    planId,
    validationId,
    findingId: finding.id,
    findingRef: formatValidationFindingRef(scaffold.projectSlug, validationNumber, 1),
  };
}

function input(
  value: FindingFixture,
  overrides: Partial<{
    findingRef: string;
    action: "comment" | "reject";
    text: string;
    commandId: string;
  }> = {},
) {
  return {
    projectId: value.scaffold.projectId,
    taskId: value.scaffold.taskId,
    findingRef: overrides.findingRef ?? value.findingRef,
    action: overrides.action ?? "reject",
    text: overrides.text ?? "The runtime policy owns this limit.",
    commandId: overrides.commandId ?? ulid(),
  };
}

async function findingRow(findingId: string) {
  const [row] = await database.db
    .select()
    .from(validationFindings)
    .where(eq(validationFindings.id, findingId));
  return row;
}

function caller(scaffold: Scaffold) {
  return taskOrchestrationRouter.createCaller(ctx(database.db, scaffold));
}

function rejectNotice(value: { findingRef: string }, reason: string) {
  return formatFindingRejectNotice({ ref: value.findingRef, reason });
}

async function resultFindingFixture(attemptState: "submitted" | "changes_requested") {
  const scaffold = await scaffoldTask(database.db, { taskStatus: "running" });
  if (!scaffold.worker) throw new Error("validator fixture missing");
  await makeWorkerValidator(database.db, scaffold.workerRoleId);
  const resultId = ulid();
  const attemptId = ulid();
  await database.db.insert(taskResults).values({
    id: resultId,
    projectId: scaffold.projectId,
    taskId: scaffold.taskId,
    cycle: 1,
    number: 1,
    state: "open",
  });
  await database.db.insert(resultAttempts).values({
    id: attemptId,
    projectId: scaffold.projectId,
    taskId: scaffold.taskId,
    resultId,
    cycle: 1,
    attemptNumber: 1,
    coordinatorAgentId: scaffold.coordinator.id,
    commandId: "result-attempt-1",
    summary: "First Result attempt.",
    requestHash: "1".repeat(64),
    validationRequired: true,
    state: attemptState,
  });
  await database.db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  validationNumber += 1;
  const validationId = ulid();
  await database.db.insert(validations).values({
    id: validationId,
    projectId: scaffold.projectId,
    number: validationNumber,
    taskId: scaffold.taskId,
    attemptId,
    kind: "result",
    status: "running",
    validatorAgentId: scaffold.worker.id,
    validatorExecutionGeneration: 0,
  });
  const finding = await reportFinding(database.db, {
    validationId,
    callerAgentId: scaffold.worker.id,
    commandId: `result-finding-${validationId}`,
    severity: "MAJOR",
    title: "The retry limit is unspecified",
  });
  await database.db
    .update(validations)
    .set({ status: "completed", completedAt: new Date(), result: "Review complete" })
    .where(eq(validations.id, validationId));
  return {
    scaffold,
    resultId,
    attemptId,
    validationId,
    findingId: finding.id,
    findingRef: formatValidationFindingRef(scaffold.projectSlug, validationNumber, 1),
  };
}

async function replacePlanRevision(value: FindingFixture) {
  await database.db.update(plans).set({ isCurrent: false }).where(eq(plans.id, value.planId));
  const planId = ulid();
  await database.db.insert(plans).values({
    id: planId,
    taskId: value.scaffold.taskId,
    content: "Replacement revision.",
    approvalStatus: "pending",
    cycle: 1,
    revision: 2,
    isCurrent: true,
  });
  return planId;
}

describe("task.actOnValidationFinding reject", () => {
  it.each(["queued", "running"] as const)(
    "closes the finding and atomically queues the exact %s validator generation plus the connected coordinator",
    async (status) => {
      const value = await findingFixture({ validationStatus: status, validatorGeneration: 4 });
      if (!value.scaffold.worker) throw new Error("validator fixture missing");
      const request = input(value, { commandId: `reject-${status}` });

      await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toEqual({
        ok: true,
        findingRef: value.findingRef,
        replayed: false,
      });

      expect(await findingRow(value.findingId)).toMatchObject({
        status: "closed",
        closedReason: "rejected",
        decision: "reject",
      });
      expect(
        await database.db
          .select()
          .from(findingDecisions)
          .where(eq(findingDecisions.findingId, value.findingId)),
      ).toEqual([
        expect.objectContaining({
          decision: "reject",
          actorKind: "user",
          actorUserId: value.scaffold.userId,
          comment: request.text,
          commandScopeTaskId: value.scaffold.taskId,
          commandId: request.commandId,
        }),
      ]);
      const queued = await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId));
      expect(queued.map((row) => row.targetAgentId).sort((a, b) => a - b)).toEqual(
        [value.scaffold.coordinator.id, value.scaffold.worker.id].sort((a, b) => a - b),
      );
      expect(queued.every((row) => row.interruptAfterInput)).toBe(true);
      const notice = rejectNotice(value, request.text);
      expect(queued.map((row) => row.payload)).toEqual([notice, notice]);
      expect(
        await database.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, value.scaffold.taskId), eq(events.eventType, "SystemInput")),
          ),
      ).toHaveLength(2);
      expect(
        vi
          .mocked(requestPendingInputDrain)
          .mock.calls.map(([, id]) => id)
          .sort(),
      ).toEqual([value.scaffold.coordinator.id, value.scaffold.worker.id].sort());
    },
  );

  it("durably queues a terminal review for an idle coordinator without arming an interrupt", async () => {
    const value = await findingFixture({
      validationStatus: "completed",
      coordinatorState: "idle",
    });
    const request = input(value, {
      text: "The user accepts the bounded risk for this exact Plan.",
      commandId: "terminal-reject-idle-coordinator",
    });
    await caller(value.scaffold).actOnValidationFinding(request);

    expect(
      await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId)),
    ).toEqual([
      expect.objectContaining({
        taskId: value.scaffold.taskId,
        targetAgentId: value.scaffold.coordinator.id,
        payload: rejectNotice(value, request.text),
        interruptAfterInput: false,
      }),
    ]);
  });

  it("grants the documents the owner's text cites", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    const cited = await citableDocument(database.db, value.scaffold);
    await caller(value.scaffold).actOnValidationFinding(
      input(value, { action: "comment", text: `Already covered by ${cited.wire}.` }),
    );
    expect(await attachedDocumentIds(database.db, value.scaffold.taskId)).toEqual([cited.id]);
  });

  it("interrupts a connected working coordinator for a terminal review", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    const request = input(value, { commandId: "terminal-reject-working-coordinator" });
    await caller(value.scaffold).actOnValidationFinding(request);

    expect(
      await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId)),
    ).toEqual([
      expect.objectContaining({
        targetAgentId: value.scaffold.coordinator.id,
        payload: rejectNotice(value, request.text),
        interruptAfterInput: true,
      }),
    ]);
  });

  it("keeps a disconnected current coordinator as a durable recipient", async () => {
    const value = await findingFixture({ coordinatorConnected: false });
    if (!value.scaffold.worker) throw new Error("validator fixture missing");
    await caller(value.scaffold).actOnValidationFinding(input(value));

    const queued = await database.db
      .select({
        targetAgentId: pendingAgentInputs.targetAgentId,
        interruptAfterInput: pendingAgentInputs.interruptAfterInput,
      })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.refId, value.findingId));
    expect(queued).toEqual(
      expect.arrayContaining([
        { targetAgentId: value.scaffold.coordinator.id, interruptAfterInput: false },
        { targetAgentId: value.scaffold.worker.id, interruptAfterInput: false },
      ]),
    );
  });

  it("keeps the coordinator recipient when the validator generation is stale", async () => {
    const value = await findingFixture();
    if (!value.scaffold.worker) throw new Error("validator fixture missing");
    await database.db
      .update(agents)
      .set({ executionGeneration: 9 })
      .where(eq(agents.id, value.scaffold.worker.id));
    await caller(value.scaffold).actOnValidationFinding(input(value));

    expect(
      await database.db
        .select({ targetAgentId: pendingAgentInputs.targetAgentId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId)),
    ).toEqual([{ targetAgentId: value.scaffold.coordinator.id }]);
  });

  it("lands a superseded ref on the lineage's open successor", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    await database.db
      .update(validationFindings)
      .set({ status: "closed", closedReason: "superseded", closedAt: new Date() })
      .where(eq(validationFindings.id, value.findingId));
    validationNumber += 1;
    const reverifyId = ulid();
    await database.db.insert(validations).values({
      id: reverifyId,
      projectId: value.scaffold.projectId,
      number: validationNumber,
      taskId: value.scaffold.taskId,
      planId: value.planId,
      kind: "plan",
      status: "completed",
      completedAt: new Date(),
      result: "Re-verified",
    });
    const successor = await seedValidationFinding(database.db, value.scaffold, {
      validationId: reverifyId,
      title: "The retry limit is unspecified",
      supersedesFindingId: value.findingId,
      lineageRootFindingId: value.findingId,
    });
    const successorRef = formatValidationFindingRef(
      value.scaffold.projectSlug,
      validationNumber,
      1,
    );
    const request = input(value, { commandId: "reject-superseded-ref" });

    await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toMatchObject({
      ok: true,
      replayed: false,
    });

    expect(await findingRow(successor.findingId)).toMatchObject({
      status: "closed",
      closedReason: "rejected",
    });
    expect(await findingRow(value.findingId)).toMatchObject({ closedReason: "superseded" });
    expect(
      await database.db
        .select({ payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, successor.findingId)),
    ).toEqual([{ payload: rejectNotice({ findingRef: successorRef }, request.text) }]);
    // The retry still replays once the whole lineage is closed.
    await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toMatchObject({
      replayed: true,
    });
  });

  it("rejects a finding on the current rejected Plan, queues only the coordinator, and leaves the lineage out of every gate", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    await database.db
      .update(plans)
      .set({ approvalStatus: "rejected" })
      .where(eq(plans.id, value.planId));
    const request = input(value, { commandId: "reject-rejected-plan" });

    await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toMatchObject({
      ok: true,
      replayed: false,
    });

    expect(
      await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId)),
    ).toEqual([
      expect.objectContaining({
        targetAgentId: value.scaffold.coordinator.id,
        payload: rejectNotice(value, request.text),
        interruptAfterInput: true,
      }),
    ]);
    await expect(
      assertFindingDecisionsSettled(database.db, { taskId: value.scaffold.taskId, kind: "plan" }),
    ).resolves.toBeUndefined();
    expect(
      await blockingFindingsForTarget(database.db, {
        taskId: value.scaffold.taskId,
        target: { targetKind: "plan", planId: value.planId },
      }),
    ).toEqual([]);

    const nextPlanId = await replacePlanRevision(value);
    const planned = await planPassesForTarget(database.db, {
      kind: "plan",
      taskId: value.scaffold.taskId,
      planId: nextPlanId,
    });
    expect(planned.flatMap((pass) => pass.lineageRootFindingIds)).not.toContain(value.findingId);
  });

  it("keeps the owner's reject over an earlier coordinator fixed and refuses a later coordinator decision", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    await decideFinding(database.db, {
      findingId: value.findingId,
      commandId: "coordinator-fixed-before-reject",
      actor: { kind: "coordinator", agentId: value.scaffold.coordinator.id },
      decision: "fixed",
    });

    await caller(value.scaffold).actOnValidationFinding(input(value));

    expect(await findingRow(value.findingId)).toMatchObject({
      status: "closed",
      closedReason: "rejected",
      decision: "reject",
    });
    await expect(
      decideFinding(database.db, {
        findingId: value.findingId,
        commandId: "coordinator-wont-fix-after-reject",
        actor: { kind: "coordinator", agentId: value.scaffold.coordinator.id },
        decision: "wont_fix",
        comment: "Too late to argue.",
      }),
    ).rejects.toThrow(/closed or rejected/);
  });

  it("rejects a finding on the current changes_requested attempt and queues only the coordinator", async () => {
    const value = await resultFindingFixture("changes_requested");
    const text = "The runtime policy owns this limit.";

    await expect(
      caller(value.scaffold).actOnValidationFinding({
        projectId: value.scaffold.projectId,
        taskId: value.scaffold.taskId,
        findingRef: value.findingRef,
        action: "reject",
        text,
        commandId: ulid(),
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });

    expect(
      await database.db
        .select({
          targetAgentId: pendingAgentInputs.targetAgentId,
          payload: pendingAgentInputs.payload,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId)),
    ).toEqual([
      { targetAgentId: value.scaffold.coordinator.id, payload: rejectNotice(value, text) },
    ]);
    await expect(
      assertFindingDecisionsSettled(database.db, { taskId: value.scaffold.taskId, kind: "result" }),
    ).resolves.toBeUndefined();
    expect(
      await blockingFindingsForTarget(database.db, {
        taskId: value.scaffold.taskId,
        target: { targetKind: "result", attemptId: value.attemptId },
      }),
    ).toEqual([]);
  });
});

describe("task.actOnValidationFinding comment", () => {
  it("keeps the finding open and tells each recipient what the comment asks of it", async () => {
    const value = await findingFixture({ validationStatus: "running" });
    if (!value.scaffold.worker) throw new Error("validator fixture missing");
    const request = input(value, {
      action: "comment",
      text: "Three retries is what the runtime allows.",
      commandId: "comment-running-pass",
    });

    await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toEqual({
      ok: true,
      findingRef: value.findingRef,
      replayed: false,
    });

    expect(await findingRow(value.findingId)).toMatchObject({
      status: "open",
      closedReason: null,
      decision: "fix",
      decisionStatus: "none",
    });
    expect(
      await database.db
        .select()
        .from(findingDecisions)
        .where(eq(findingDecisions.findingId, value.findingId)),
    ).toEqual([
      expect.objectContaining({
        decision: "comment",
        actorKind: "user",
        actorUserId: value.scaffold.userId,
        comment: request.text,
      }),
    ]);
    const queued = await database.db
      .select({
        targetAgentId: pendingAgentInputs.targetAgentId,
        payload: pendingAgentInputs.payload,
      })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.refId, value.findingId));
    expect(queued).toEqual(
      expect.arrayContaining([
        {
          targetAgentId: value.scaffold.coordinator.id,
          payload: formatFindingCommentNotice({
            ref: value.findingRef,
            text: request.text,
            recipient: "coordinator",
          }),
        },
        {
          targetAgentId: value.scaffold.worker.id,
          payload: formatFindingCommentNotice({
            ref: value.findingRef,
            text: request.text,
            recipient: "validator",
          }),
        },
      ]),
    );
    expect(queued).toHaveLength(2);
  });

  it("asks the coordinator for a fresh decision after its last one", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    const awaiting = async () =>
      (
        await findingsAwaitingCoordinatorDecision(database.db, {
          taskId: value.scaffold.taskId,
          kind: "plan",
        })
      ).map((finding) => finding.id);
    await decideFinding(database.db, {
      findingId: value.findingId,
      commandId: "coordinator-wont-fix-before-comment",
      actor: { kind: "coordinator", agentId: value.scaffold.coordinator.id },
      decision: "wont_fix",
      comment: "The queue depth bounds it.",
    });
    expect(await awaiting()).toEqual([]);

    await caller(value.scaffold).actOnValidationFinding(
      input(value, { action: "comment", text: "Name the limit anyway." }),
    );
    expect(await awaiting()).toEqual([value.findingId]);

    await decideFinding(database.db, {
      findingId: value.findingId,
      commandId: "coordinator-fixed-after-comment",
      actor: { kind: "coordinator", agentId: value.scaffold.coordinator.id },
      decision: "fixed",
    });
    expect(await awaiting()).toEqual([]);
  });

  it("accepts open findings of a replaced Plan revision and of an earlier Result attempt", async () => {
    const plan = await findingFixture({ validationStatus: "completed" });
    await replacePlanRevision(plan);
    await expect(
      caller(plan.scaffold).actOnValidationFinding(input(plan, { action: "comment" })),
    ).resolves.toMatchObject({ ok: true, replayed: false });

    const result = await resultFindingFixture("changes_requested");
    const nextAttemptId = ulid();
    await database.db.insert(resultAttempts).values({
      id: nextAttemptId,
      projectId: result.scaffold.projectId,
      taskId: result.scaffold.taskId,
      resultId: result.resultId,
      cycle: 1,
      attemptNumber: 2,
      coordinatorAgentId: result.scaffold.coordinator.id,
      commandId: "result-attempt-2",
      summary: "Second Result attempt.",
      requestHash: "2".repeat(64),
      validationRequired: true,
      state: "submitted",
    });
    await database.db
      .update(taskResults)
      .set({ currentAttemptId: nextAttemptId })
      .where(eq(taskResults.id, result.resultId));
    await expect(
      caller(result.scaffold).actOnValidationFinding({
        projectId: result.scaffold.projectId,
        taskId: result.scaffold.taskId,
        findingRef: result.findingRef,
        action: "reject",
        text: "Out of scope for this Result.",
        commandId: ulid(),
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });
    expect(await findingRow(result.findingId)).toMatchObject({ closedReason: "rejected" });
  });
});

describe("task.actOnValidationFinding commands and refusals", () => {
  it("replays one exact command without another decision, input, event, or delivery", async () => {
    const value = await findingFixture();
    const request = input(value, { commandId: "exact-reject-replay" });
    await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toMatchObject({
      replayed: false,
    });
    vi.mocked(requestPendingInputDrain).mockClear();
    await expect(caller(value.scaffold).actOnValidationFinding(request)).resolves.toMatchObject({
      replayed: true,
    });

    expect(
      await database.db
        .select()
        .from(findingDecisions)
        .where(eq(findingDecisions.findingId, value.findingId)),
    ).toHaveLength(1);
    expect(
      await database.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, value.findingId)),
    ).toHaveLength(2);
    expect(vi.mocked(requestPendingInputDrain)).not.toHaveBeenCalled();
  });

  it("rejects reuse of the command id with changed text, action, or exact ref", async () => {
    const value = await findingFixture();
    if (!value.scaffold.worker) throw new Error("validator fixture missing");
    await reportFinding(database.db, {
      validationId: value.validationId,
      callerAgentId: value.scaffold.worker.id,
      commandId: "second-finding-for-conflict",
      severity: "MINOR",
      title: "A second finding",
    });
    const request = input(value, { action: "comment", commandId: "conflicting-command" });
    await caller(value.scaffold).actOnValidationFinding(request);

    await expect(
      caller(value.scaffold).actOnValidationFinding({ ...request, text: "Different text." }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller(value.scaffold).actOnValidationFinding({ ...request, action: "reject" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller(value.scaffold).actOnValidationFinding({
        ...request,
        findingRef: formatValidationFindingRef(value.scaffold.projectSlug, validationNumber, 2),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "finding command id conflicts with the committed request",
    });
  });

  it.each([
    ["plain id", "finding-1", /malformed/],
    ["noncanonical zero padding", "canonical", /malformed/],
    ["unknown validation", "unknown", /foreign or stale/],
  ] as const)("rejects a %s ref", async (_name, refKind, message) => {
    const value = await findingFixture();
    const findingRef =
      refKind === "canonical"
        ? value.findingRef.replace(/\/validation\/(\d+)\//, "/validation/0$1/")
        : refKind === "unknown"
          ? formatValidationFindingRef(value.scaffold.projectSlug, 999_999, 1)
          : refKind;
    await expect(
      caller(value.scaffold).actOnValidationFinding(input(value, { findingRef })),
    ).rejects.toThrow(message);
  });

  it.each(["resolved", "superseded"] as const)(
    "refuses a %s finding with no open successor",
    async (closedReason) => {
      const value = await findingFixture();
      await database.db
        .update(validationFindings)
        .set({ status: "closed", closedReason, closedAt: new Date() })
        .where(eq(validationFindings.id, value.findingId));
      await expect(
        caller(value.scaffold).actOnValidationFinding(input(value, { action: "comment" })),
      ).rejects.toThrow(/finding is closed/);
    },
  );

  it("rejects a foreign task and an authenticated nonmember", async () => {
    const value = await findingFixture();
    const foreign = await scaffoldTask(database.db);
    await expect(
      caller(value.scaffold).actOnValidationFinding({ ...input(value), taskId: foreign.taskId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller(foreign).actOnValidationFinding(input(value))).rejects.toBeDefined();
  });

  it.each(["comment", "reject"] as const)(
    "rejects blank %s text at the procedure boundary",
    async (action) => {
      const value = await findingFixture();
      await expect(
        caller(value.scaffold).actOnValidationFinding(input(value, { action, text: " \n\t " })),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    },
  );

  it("refuses a finding after its task closes and still replays a committed command", async () => {
    const value = await findingFixture();
    const committed = input(value, { action: "comment", commandId: "comment-before-close" });
    await caller(value.scaffold).actOnValidationFinding(committed);
    await database.db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: new Date() })
      .where(eq(taskStates.taskId, value.scaffold.taskId));
    await expect(caller(value.scaffold).actOnValidationFinding(input(value))).rejects.toThrow(
      /task is closed/,
    );
    await expect(caller(value.scaffold).actOnValidationFinding(committed)).resolves.toMatchObject({
      replayed: true,
    });
    expect(await findingRow(value.findingId)).toMatchObject({ status: "open" });
  });

  it("flags every pass of an open task and none once it closes", async () => {
    const value = await findingFixture({ validationStatus: "completed" });
    await database.db
      .update(plans)
      .set({ approvalStatus: "approved" })
      .where(eq(plans.id, value.planId));
    const target = await taskRouter
      .createCaller(ctx(database.db, value.scaffold))
      .getValidationTarget({
        projectId: value.scaffold.projectId,
        taskId: value.scaffold.taskId,
        selector: { validationId: value.validationId },
      });
    expect(target?.target.canActOnFindings).toBe(true);
    await replacePlanRevision(value);
    validationNumber += 1;
    await database.db.insert(validations).values({
      id: ulid(),
      projectId: value.scaffold.projectId,
      number: validationNumber,
      taskId: value.scaffold.taskId,
      planId: value.planId,
      kind: "plan",
      status: "completed",
      completedAt: new Date(),
    });
    const rows = await resolveValidations(database.db, value.scaffold.taskId);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.canActOnFindings)).toBe(true);

    await database.db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: new Date() })
      .where(eq(taskStates.taskId, value.scaffold.taskId));
    expect(
      (await resolveValidations(database.db, value.scaffold.taskId)).some(
        (row) => row.canActOnFindings,
      ),
    ).toBe(false);
  });
});

it("mentions from a fresh finding comment once and preserves the ack across replay", async () => {
  const value = await findingFixture();
  const peerId = await createParticipationPeer(database.db, value.scaffold.accountId);
  const actor = caller({ ...value.scaffold, userId: peerId });
  const request = input(value, {
    action: "comment",
    text: `[Owner](${formatUserMentionLink(value.scaffold.userId)}) can you check the bound?`,
    commandId: ulid(),
  });
  await actor.actOnValidationFinding(request);
  await expectTaskParticipation(database.db, value.scaffold.taskId, value.scaffold.userId, [
    peerId,
  ]);
  const mentions = () =>
    database.db.select().from(userNotifications).where(eq(userNotifications.category, "mentioned"));
  expect(await mentions()).toEqual([
    expect.objectContaining({ userId: value.scaffold.userId, state: "pending", severity: "amber" }),
  ]);
  await database.db.transaction((tx) =>
    ackTaskNotifications(tx, value.scaffold.userId, value.scaffold.taskId),
  );
  await expect(actor.actOnValidationFinding(request)).resolves.toMatchObject({ replayed: true });
  expect(await mentions()).toEqual([expect.objectContaining({ state: "acked" })]);
});
