import { updateTaskPolicy } from "../helpers/fixtures";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  agents,
  events,
  todos,
  findingDecisions,
  ownerNotificationIntents,
  pendingAgentInputs,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { formatFindingRejectNotice } from "@/server/engine/messages";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";

vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  return {
    ...actual,
    requestPendingInputDrain: vi.fn(() => Promise.resolve("empty" as const)),
  };
});
vi.mock("@/server/engine/dormancy-wake", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/dormancy-wake")>();
  return {
    ...actual,
    ensureAgentRunningForPendingInput: vi.fn(() =>
      Promise.reject(new Error("simulated post-commit wake crash")),
    ),
  };
});
import { requestPendingInputDrain } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";

const WAKE_REFUSED = {
  verdict: "refused",
  resumed: false,
  lifecycleEventId: null,
  wakeOwnerAgentId: null,
  reviewRestored: false,
  pendingLeaseToken: null,
} as const;

beforeEach(() => {
  vi.mocked(requestPendingInputDrain).mockClear();
  vi.mocked(ensureAgentRunningForPendingInput)
    .mockReset()
    .mockRejectedValue(new Error("simulated post-commit wake crash"));
});

import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";

function ctx(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  return {
    db,
    session: {
      session: {
        id: "sess-finding-decision",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

const OPTIONS = ["Use the documented branch behavior.", "Keep the current behavior."];

/** A settled pass with one finding the coordinator put to the owner. */
async function escalatedFinding(
  db: Db,
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
  number: number,
  severity: "MAJOR" | "MINOR" = "MAJOR",
) {
  if (!scaffold.worker) throw new Error("worker fixture missing");
  await makeWorkerValidator(db, scaffold.workerRoleId);
  const validationId = ulid();
  await db.insert(validations).values({
    id: validationId,
    projectId: scaffold.projectId,
    number,
    taskId: scaffold.taskId,
    kind: "result",
    status: "running",
    validatorAgentId: scaffold.worker.id,
  });
  const finding = await reportFinding(db, {
    validationId,
    callerAgentId: scaffold.worker.id,
    commandId: `scope-question-${String(number)}`,
    severity,
    title: "The requested contract is ambiguous",
    detail: "One branch needs explicit owner approval.",
  });
  await db
    .update(validations)
    .set({ status: "completed", completedAt: new Date(), result: "Review complete" })
    .where(eq(validations.id, validationId));
  await decideFinding(db, {
    findingId: finding.id,
    commandId: `escalate-${String(number)}`,
    actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
    decision: "needs_decision",
    comment: "Which branch behavior should ship?",
    options: OPTIONS,
  });
  return { ...finding, ref: formatValidationFindingRef(scaffold.projectSlug, number, 1) };
}

describe("task finding decisions", () => {
  it("commits the user's own answer and coordinator input before post-commit delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const finding = await escalatedFinding(db, scaffold, 91_001);
      const commandId = "member-answers-scope";

      await expect(
        taskOrchestrationRouter.createCaller(ctx(db, scaffold)).answerValidationFinding({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          findingId: finding.id,
          answer: "Use the edited branch behavior.",
          commandId,
        }),
      ).resolves.toEqual({ ok: true });

      const [storedFinding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      expect(storedFinding).toMatchObject({
        status: "open",
        decision: "answer",
        decisionStatus: "resolved",
        authorizedChange: "Use the edited branch behavior.",
      });
      const [decision] = await db
        .select()
        .from(findingDecisions)
        .where(
          and(eq(findingDecisions.findingId, finding.id), eq(findingDecisions.decision, "answer")),
        );
      expect(decision).toMatchObject({
        actorKind: "user",
        actorUserId: scaffold.userId,
        authorizedChange: "Use the edited branch behavior.",
        comment: null,
      });
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `finding-decision:${decision?.id ?? ""}`));
      expect(input).toMatchObject({
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        refId: finding.id,
      });
      expect(ensureAgentRunningForPendingInput).toHaveBeenCalledOnce();
      expect(ensureAgentRunningForPendingInput).toHaveBeenCalledWith(db, input?.id);
      expect(requestPendingInputDrain).not.toHaveBeenCalled();
      expect(input?.payload).toContain("The user answered: Use the edited branch behavior.");
      expect(input?.payload).not.toContain("Note:");
      // Nothing else renders the decision for the coordinator, so the queued
      // notice writes its own transcript row in the deciding transaction.
      const notices = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SystemInput")));
      expect(notices).toHaveLength(1);
      const noticePayload = notices[0]?.payload;
      if (noticePayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      expect(noticePayload.kind).toBe("finding_notice");
      expect(noticePayload.text).toBe(input?.payload);
      expect(notices[0]?.agentId).toBe(scaffold.coordinator.id);
      expect(await db.select().from(todos).where(eq(todos.taskId, scaffold.taskId))).toHaveLength(
        0,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the chosen option's text verbatim with the owner's note", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const finding = await escalatedFinding(db, scaffold, 91_002, "MINOR");
      const commandId = "member-picks-option-2";

      await expect(
        taskOrchestrationRouter.createCaller(ctx(db, scaffold)).answerValidationFinding({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          findingId: finding.id,
          option: 2,
          note: "Later:\n\n```mermaid\nflowchart TD\n  A -->\n```",
          commandId: "broken-note",
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringContaining("`note` has mermaid diagrams that do not parse") as string,
      });
      expect(
        await db
          .select()
          .from(findingDecisions)
          .where(
            and(
              eq(findingDecisions.findingId, finding.id),
              eq(findingDecisions.decision, "answer"),
            ),
          ),
      ).toEqual([]);

      await taskOrchestrationRouter.createCaller(ctx(db, scaffold)).answerValidationFinding({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        findingId: finding.id,
        option: 2,
        note: "Revisit after the release.",
        commandId,
      });

      const [storedFinding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      expect(storedFinding).toMatchObject({
        decision: "answer",
        decisionStatus: "resolved",
        authorizedChange: OPTIONS[1],
      });
      const [decision] = await db
        .select()
        .from(findingDecisions)
        .where(
          and(eq(findingDecisions.findingId, finding.id), eq(findingDecisions.decision, "answer")),
        );
      expect(decision).toMatchObject({
        authorizedChange: OPTIONS[1],
        comment: "Revisit after the release.",
      });
      const [input] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `finding-decision:${decision?.id ?? ""}`));
      expect(input?.payload).toContain(`The user answered: ${OPTIONS[1] ?? ""}`);
      expect(input?.payload).toContain("Note: Revisit after the release.");
      expect(input?.payload).toContain(`record finding_decision fixed on ${finding.ref}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("grants the documents the answer and note cite", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const finding = await escalatedFinding(db, scaffold, 91_004, "MAJOR");
      const cited = await citableDocument(db, scaffold);

      await taskOrchestrationRouter.createCaller(ctx(db, scaffold)).answerValidationFinding({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        findingId: finding.id,
        option: 1,
        note: `Retry as ${cited.wire} says.`,
        commandId: "member-answers-with-document",
      });

      expect(await attachedDocumentIds(db, scaffold.taskId)).toEqual([cited.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an answer without exactly one choice, a missing option, or no pending question", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const finding = await escalatedFinding(db, scaffold, 91_003);
      const caller = taskOrchestrationRouter.createCaller(ctx(db, scaffold));
      const base = {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        findingId: finding.id,
      };
      await expect(caller.answerValidationFinding({ ...base, commandId: "none" })).rejects.toThrow(
        /exactly one of option or answer/,
      );
      await expect(
        caller.answerValidationFinding({
          ...base,
          option: 1,
          answer: "Both at once.",
          commandId: "both",
        }),
      ).rejects.toThrow(/exactly one of option or answer/);
      await expect(
        caller.answerValidationFinding({ ...base, option: 3, commandId: "missing-option" }),
      ).rejects.toThrow(/option 3 does not exist on this finding; it offers 2/);
      expect(
        await db
          .select()
          .from(findingDecisions)
          .where(
            and(eq(findingDecisions.findingId, finding.id), eq(findingDecisions.actorKind, "user")),
          ),
      ).toHaveLength(0);

      // A validator's suggestion is the coordinator's to triage: no card, no answer.
      if (!scaffold.worker) throw new Error("worker fixture missing");
      await db
        .update(validations)
        .set({ status: "running" })
        .where(eq(validations.id, finding.validationId));
      const suggested = await reportFinding(db, {
        validationId: finding.validationId,
        callerAgentId: scaffold.worker.id,
        commandId: "suggested-question",
        severity: "MAJOR",
        title: "Paginate the listing?",
        needsDecision: true,
        proposal: "Add pagination.",
      });
      expect(suggested.decisionStatus).toBe("suggested");
      await expect(
        caller.answerValidationFinding({
          ...base,
          findingId: suggested.id,
          answer: "Add pagination.",
          commandId: "answer-suggestion",
        }),
      ).rejects.toThrow(/no longer pending/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a pending card through the owner action and tells the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const finding = await escalatedFinding(db, scaffold, 91_004, "MINOR");
      const text = "Keep the approved scope; do not make this change.";

      await expect(
        taskOrchestrationRouter.createCaller(ctx(db, scaffold)).actOnValidationFinding({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          findingRef: finding.ref,
          action: "reject",
          text,
          commandId: "member-rejects-card",
        }),
      ).resolves.toMatchObject({ ok: true, replayed: false });

      const [storedFinding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      expect(storedFinding).toMatchObject({
        status: "closed",
        closedReason: "rejected",
        decision: "reject",
        decisionStatus: "resolved",
      });
      expect(
        await db
          .select({
            targetAgentId: pendingAgentInputs.targetAgentId,
            payload: pendingAgentInputs.payload,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, finding.id)),
      ).toEqual([
        {
          targetAgentId: scaffold.coordinator.id,
          payload: formatFindingRejectNotice({ ref: finding.ref, reason: text }),
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function goalFindingFixture(db: Db, closedGoal = false) {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "goal",
    taskStatus: closedGoal ? "cancelled" : "running",
    coordinatorState: "idle",
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    taskNumber: 2,
    taskSlug: "child",
    coordinatorState: "idle",
  });
  await updateTaskPolicy(db, child.taskId, {
    projectId: goal.projectId,
    goalTaskId: goal.taskId,
    relatedTaskId: goal.taskId,
  });
  child.projectId = goal.projectId;
  child.projectSlug = goal.projectSlug;
  await db.update(agents).set({ executionGeneration: 3 }).where(eq(agents.id, goal.coordinator.id));
  await db
    .update(agents)
    .set({ executionGeneration: 2 })
    .where(eq(agents.id, child.coordinator.id));
  if (!child.worker) throw new Error("worker fixture missing");
  await makeWorkerValidator(db, child.workerRoleId);
  const validationId = ulid();
  await db.insert(validations).values({
    id: validationId,
    projectId: goal.projectId,
    number: 91004,
    taskId: child.taskId,
    kind: "result",
    status: "running",
    validatorAgentId: child.worker.id,
    requesterKind: "goalie",
    requesterTaskId: goal.taskId,
    requestedByAgentId: goal.coordinator.id,
  });
  const finding = await reportFinding(db, {
    validationId,
    callerAgentId: child.worker.id,
    commandId: "goal-scope",
    severity: "MAJOR",
    title: "Extend beyond the goal",
    detail: "Add pagination.",
  });
  const unrelated = await reportFinding(db, {
    validationId,
    callerAgentId: child.worker.id,
    commandId: "unrelated-owner-question",
    severity: "MINOR",
    title: "A separate scope question",
  });
  await db
    .update(validations)
    .set({ status: "completed", completedAt: new Date(), result: "Review complete" })
    .where(eq(validations.id, validationId));
  await decideFinding(db, {
    findingId: finding.id,
    commandId: "coordinator-escalates-current-finding",
    actor: { kind: "coordinator", agentId: child.coordinator.id },
    decision: "needs_decision",
    comment: "Should the listing paginate?",
    options: ["Add pagination.", "Leave the listing unpaginated."],
  });
  const input = {
    projectId: goal.projectId,
    taskId: child.taskId,
    findingId: finding.id,
    commandId: "panel-decision",
  };
  return {
    goal,
    child,
    finding,
    unrelated,
    findingRef: formatValidationFindingRef(goal.projectSlug, 91004, 1),
    input,
    caller: taskOrchestrationRouter.createCaller(ctx(db, child)),
  };
}

async function decisionRow(db: Db, findingId: string, commandId: string) {
  const [row] = await db
    .select()
    .from(findingDecisions)
    .where(
      and(eq(findingDecisions.findingId, findingId), eq(findingDecisions.commandId, commandId)),
    );
  if (!row) throw new Error("decision row missing");
  return row;
}

describe("goal-child panel decision routing", () => {
  it("binds finding reads and keeps owned and carried answer notices independently durable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child, finding, input, caller } = await goalFindingFixture(db);
      const source = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        taskNumber: 3,
        coordinatorState: "idle",
      });
      await updateTaskPolicy(db, source.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      source.projectId = goal.projectId;
      source.projectSlug = goal.projectSlug;
      const transferred = await escalatedFinding(db, source, 91005);
      vi.mocked(ensureAgentRunningForPendingInput).mockResolvedValue(WAKE_REFUSED);
      const carriedAnswer = { ...input, findingId: transferred.id, option: 1 };

      await caller.answerValidationFinding({ ...input, option: 1 });
      await expect(caller.answerValidationFinding(carriedAnswer)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const [pending] = await db
        .select({ decisionStatus: validationFindings.decisionStatus })
        .from(validationFindings)
        .where(eq(validationFindings.id, transferred.id));
      expect(pending?.decisionStatus).toBe("pending");
      await db
        .update(validationFindings)
        .set({ carriedToTaskId: child.taskId })
        .where(eq(validationFindings.id, transferred.id));
      await caller.answerValidationFinding(carriedAnswer);
      await caller.answerValidationFinding(carriedAnswer);

      const ownedDecision = await decisionRow(db, finding.id, input.commandId);
      const carriedDecision = await decisionRow(db, transferred.id, input.commandId);
      expect(ownedDecision.commandScopeTaskId).toBe(child.taskId);
      expect(carriedDecision.commandScopeTaskId).toBe(source.taskId);
      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(inArray(pendingAgentInputs.refId, [finding.id, transferred.id]));
      expect(notices).toHaveLength(4);
      for (const decision of [ownedDecision, carriedDecision]) {
        expect(notices).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              notificationId: `finding-decision:${decision.id}`,
              targetAgentId: child.coordinator.id,
            }),
            expect.objectContaining({
              notificationId: `finding-decision:${decision.id}:goalie:${goal.coordinator.id}`,
              targetAgentId: goal.coordinator.id,
            }),
          ]),
        );
      }
      expect(ensureAgentRunningForPendingInput).toHaveBeenCalledTimes(4);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits an answer and wakes both exact recipients without a question", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child, finding, input, caller } = await goalFindingFixture(db);
      vi.mocked(ensureAgentRunningForPendingInput).mockResolvedValue(WAKE_REFUSED);
      await expect(caller.answerValidationFinding({ ...input, option: 1 })).resolves.toEqual({
        ok: true,
      });
      const [stored] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      expect(stored).toMatchObject({
        decisionStatus: "resolved",
        decision: "answer",
        status: "open",
        authorizedChange: "Add pagination.",
      });
      const decision = await decisionRow(db, finding.id, input.commandId);
      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, finding.id));
      expect(notices).toHaveLength(2);
      expect(notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId: child.taskId,
            targetAgentId: child.coordinator.id,
            notificationId: `finding-decision:${decision.id}`,
          }),
          expect.objectContaining({
            taskId: goal.taskId,
            targetAgentId: goal.coordinator.id,
            notificationId: `finding-decision:${decision.id}:goalie:${goal.coordinator.id}`,
          }),
        ]),
      );
      const goalNotice = notices.find((notice) => notice.taskId === goal.taskId);
      expect(goalNotice?.payload).toContain(`Child task: unc://${goal.projectSlug}/task/2`);
      expect(goalNotice?.payload).toContain(
        `Finding decision for unc://${goal.projectSlug}/validation/91004/1`,
      );
      expect(goalNotice?.payload).toContain("Reread the child's current Plan or Result");
      for (const notice of notices)
        expect(notice.payload).toContain("The user answered: Add pagination.");
      expect(ensureAgentRunningForPendingInput).toHaveBeenCalledTimes(2);
      for (const notice of notices) {
        expect(ensureAgentRunningForPendingInput).toHaveBeenCalledWith(db, notice.id);
        expect(requestPendingInputDrain).toHaveBeenCalledWith(db, notice.targetAgentId, {
          kind: "dispatch",
        });
      }
      expect(
        await db
          .select()
          .from(todos)
          .where(inArray(todos.taskId, [goal.taskId, child.taskId])),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an escalated finding atomically, removes its goalie prompt, and replays exactly", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child, finding, unrelated, findingRef, caller } = await goalFindingFixture(db);
      vi.mocked(ensureAgentRunningForPendingInput).mockResolvedValue(WAKE_REFUSED);
      const ownerRequest = await decisionRow(
        db,
        finding.id,
        "coordinator-escalates-current-finding",
      );
      await db.insert(pendingAgentInputs).values({
        id: `finding-decision:${ownerRequest.id}`,
        taskId: goal.taskId,
        targetAgentId: goal.coordinator.id,
        payload: "Decide the current child finding.",
        kind: "goal_child_notice",
        sourceChildTaskId: child.taskId,
        refId: `finding-decision:${ownerRequest.id}`,
        notificationId: `finding-decision:${ownerRequest.id}`,
      });
      await decideFinding(db, {
        findingId: unrelated.id,
        commandId: "coordinator-escalates-unrelated-finding",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "needs_decision",
        comment: "This separate decision must stay pending.",
        options: ["Keep this pending.", "Drop it."],
      });
      const unrelatedRequest = await decisionRow(
        db,
        unrelated.id,
        "coordinator-escalates-unrelated-finding",
      );
      await db.insert(pendingAgentInputs).values({
        id: `finding-decision:${unrelatedRequest.id}`,
        taskId: goal.taskId,
        targetAgentId: goal.coordinator.id,
        payload: "Keep this separate goalie prompt.",
        kind: "goal_child_notice",
        sourceChildTaskId: child.taskId,
        refId: `finding-decision:${unrelatedRequest.id}`,
        notificationId: `finding-decision:${unrelatedRequest.id}`,
      });

      const request = {
        projectId: goal.projectId,
        taskId: child.taskId,
        findingRef,
        action: "reject" as const,
        text: "The requested change is outside the approved scope.",
        commandId: "owner-rejects-current-finding",
      };
      await expect(caller.actOnValidationFinding(request)).resolves.toMatchObject({
        ok: true,
        replayed: false,
      });

      expect(
        (
          await db.select().from(validationFindings).where(eq(validationFindings.id, finding.id))
        )[0],
      ).toMatchObject({
        status: "closed",
        closedReason: "rejected",
        decision: "reject",
        decisionStatus: "resolved",
      });
      const intents = await db.select().from(ownerNotificationIntents);
      expect(
        intents.find((intent) => intent.decisionId === ownerRequest.id)?.consumedAt,
      ).not.toBeNull();
      expect(
        intents.find((intent) => intent.decisionId === unrelatedRequest.id)?.consumedAt,
      ).toBeNull();
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `finding-decision:${ownerRequest.id}`)),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `finding-decision:${unrelatedRequest.id}`)),
      ).toHaveLength(1);
      const recipientNotices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, finding.id));
      expect(recipientNotices).toEqual([
        expect.objectContaining({
          taskId: child.taskId,
          targetAgentId: child.coordinator.id,
          payload: formatFindingRejectNotice({ ref: findingRef, reason: request.text }),
        }),
      ]);
      const decisionsBeforeReplay = await db
        .select()
        .from(findingDecisions)
        .where(eq(findingDecisions.findingId, finding.id));

      await expect(caller.actOnValidationFinding(request)).resolves.toMatchObject({
        replayed: true,
      });
      expect(
        await db.select().from(findingDecisions).where(eq(findingDecisions.findingId, finding.id)),
      ).toHaveLength(decisionsBeforeReplay.length);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, finding.id)),
      ).toHaveLength(recipientNotices.length);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["child", "goalie"] as const)(
    "retains both durable notices when the %s wake-up fails",
    async (failedRecipient) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { goal, child, finding, input, caller } = await goalFindingFixture(db);
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, finding.id));
        expect(notices).toHaveLength(0);
        const failedId = failedRecipient === "child" ? child.coordinator.id : goal.coordinator.id;
        const otherId = failedRecipient === "child" ? goal.coordinator.id : child.coordinator.id;
        vi.mocked(ensureAgentRunningForPendingInput).mockImplementation(async (wakeDb, rowId) => {
          const [row] = await wakeDb
            .select({ targetAgentId: pendingAgentInputs.targetAgentId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, rowId));
          if (row?.targetAgentId === failedId) throw new Error("wake-up failed");
          return WAKE_REFUSED;
        });
        await caller.answerValidationFinding({ ...input, option: 2 });
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, finding.id)),
        ).toHaveLength(2);
        expect(requestPendingInputDrain).toHaveBeenCalledWith(db, otherId, { kind: "dispatch" });
        expect(requestPendingInputDrain).not.toHaveBeenCalledWith(db, failedId, expect.anything());
        expect(ensureAgentRunningForPendingInput).toHaveBeenCalledTimes(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not wake a closed goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { child, finding, input, caller } = await goalFindingFixture(db, true);
      vi.mocked(ensureAgentRunningForPendingInput).mockResolvedValue(WAKE_REFUSED);
      await caller.answerValidationFinding({ ...input, option: 2 });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, finding.id)),
      ).toEqual([
        expect.objectContaining({ taskId: child.taskId, targetAgentId: child.coordinator.id }),
      ]);
      const [notice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, finding.id));
      expect(ensureAgentRunningForPendingInput).toHaveBeenCalledOnce();
      expect(ensureAgentRunningForPendingInput).toHaveBeenCalledWith(db, notice?.id);
      expect(requestPendingInputDrain).toHaveBeenCalledOnce();
      expect(requestPendingInputDrain).toHaveBeenCalledWith(db, child.coordinator.id, {
        kind: "dispatch",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses atomically if a live goal has no coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, finding, input, caller } = await goalFindingFixture(db);
      await db
        .update(agents)
        .set({ wireName: "not-coordinator" })
        .where(eq(agents.id, goal.coordinator.id));
      await expect(caller.answerValidationFinding({ ...input, option: 2 })).rejects.toThrow(
        "This goal has no coordinator to receive the decision",
      );
      expect(
        await db.select().from(validationFindings).where(eq(validationFindings.id, finding.id)),
      ).toEqual([expect.objectContaining({ decisionStatus: "pending", status: "open" })]);
      expect(
        await db
          .select()
          .from(findingDecisions)
          .where(
            and(eq(findingDecisions.findingId, finding.id), eq(findingDecisions.actorKind, "user")),
          ),
      ).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, finding.id)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
