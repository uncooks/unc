import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { findingState } from "@/lib/validation-finding-state";
import {
  findingDecisions,
  documents,
  ownerNotificationIntents,
  plans,
  validationFindings,
  validations,
} from "@/server/db/schema";
import {
  blockingFindingsForTarget,
  closeCappedUserLineages,
  closeOrdinaryFindingsForBudgetExhaustion,
  closeOrdinaryFindingsOnAcceptance,
  decideFinding,
  findingsAwaitingCoordinatorDecision,
  findingViews,
  loadFindingDecisionAudits,
  openFindingsForTask,
  openSevereFindingsForKind,
  pendingDecisionsForTask,
  reportFinding,
  settleFindingsOnOwnerAcceptance,
  updateFinding,
} from "@/server/engine/findings";
import type { AppDb } from "@/server/db/client";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  createValidatorTopology,
  makeWorkerValidator,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedReplacementCarryScenario } from "../helpers/replacement-goal-child";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { seedValidationFinding } from "../helpers/validation-v2-schema";

async function addValidation(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: { number: number; validatorAgentId?: number; purpose?: "fresh" | "reverify" },
): Promise<string> {
  const id = ulid();
  await db.insert(validations).values({
    id,
    projectId: scaffold.projectId,
    number: input.number,
    taskId: scaffold.taskId,
    kind: "result",
    status: "running",
    validatorAgentId: input.validatorAgentId ?? scaffold.worker?.id,
    purpose: input.purpose ?? "fresh",
  });
  return id;
}

/**
 * The coordinator puts a finding to the owner. Escalation needs a settled
 * lineage, so the finding's own pass completes first.
 */
async function escalate(
  db: AppDb,
  input: {
    findingId: string;
    coordinatorId: number;
    commandId: string;
    question?: string;
    options?: string[];
  },
) {
  const [row] = await db
    .select({ validationId: validationFindings.validationId })
    .from(validationFindings)
    .where(eq(validationFindings.id, input.findingId));
  if (!row) throw new Error("finding missing");
  await db
    .update(validations)
    .set({ status: "completed", completedAt: new Date() })
    .where(eq(validations.id, row.validationId));
  return decideFinding(db, {
    findingId: input.findingId,
    commandId: input.commandId,
    actor: { kind: "coordinator", agentId: input.coordinatorId },
    decision: "needs_decision",
    comment: input.question ?? "Which way should this go?",
    options: input.options ?? ["Make the change.", "Keep the current scope."],
  });
}

async function addPlan(db: AppDb, scaffold: ScaffoldResult, revision: number): Promise<string> {
  const id = ulid();
  await ensureTaskPlanCycleClaimTx(db, scaffold.taskId, 1);
  await db.insert(plans).values({
    taskId: scaffold.taskId,
    id,
    revision,
    cycle: 1,
    approvalStatus: "rejected",
    isCurrent: false,
    content: `Plan ${String(revision)}`,
  });
  return id;
}

/** A completed plan pass on `planId`, requested by `requesterKind`. */
async function addPlanValidation(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: { number: number; planId: string; requesterKind: "system" | "user" | null },
): Promise<string> {
  const id = ulid();
  await db.insert(validations).values({
    id,
    projectId: scaffold.projectId,
    number: input.number,
    taskId: scaffold.taskId,
    kind: "plan",
    planId: input.planId,
    status: "completed",
    requesterKind: input.requesterKind,
    validatorAgentId: scaffold.worker?.id,
    purpose: "fresh",
    isReverification: false,
  });
  return id;
}

/**
 * An open MAJOR lineage decided `fixed` whose current row went through
 * `reverifications` still-present outcomes.
 */
async function seedLineage(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: {
    validationId: string;
    reverifications: number;
    title: string;
    decisions?: Parameters<typeof seedValidationFinding>[2]["decisions"];
  },
): Promise<{ rootId: string; currentId: string }> {
  const root = await seedValidationFinding(db, scaffold, {
    validationId: input.validationId,
    title: input.title,
    severity: "MAJOR",
    decision: "fixed",
    decisionStatus: "resolved",
    status: input.reverifications === 0 ? "open" : "closed",
    ...(input.reverifications === 0 ? {} : { closedReason: "superseded" as const }),
    ...(input.decisions ? { decisions: input.decisions } : {}),
  });
  let currentId = root.findingId;
  for (let index = 1; index <= input.reverifications; index++) {
    const last = index === input.reverifications;
    const successor = await seedValidationFinding(db, scaffold, {
      validationId: input.validationId,
      title: input.title,
      severity: "MAJOR",
      status: last ? "open" : "closed",
      ...(last ? {} : { closedReason: "superseded" as const }),
      supersedesFindingId: currentId,
      lineageRootFindingId: root.findingId,
    });
    currentId = successor.findingId;
  }
  return { rootId: root.findingId, currentId };
}

describe("validation finding service", () => {
  it("reports with resolved refs and replays the created row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      if (!scaffold.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, scaffold.workerRoleId);
      const validationId = await addValidation(db, scaffold, { number: 81_001 });
      await db.insert(documents).values({
        id: "reserved-finding-document",
        projectId: scaffold.projectId,
        placement: "library",
        state: "reserved",
        seq: 77,
      });
      const input = {
        validationId,
        callerAgentId: scaffold.worker.id,
        commandId: "report-finding-replay",
        severity: "MINOR" as const,
        title: "Keep the small issue",
        refs: [`unc://${scaffold.projectSlug}/task/${String(scaffold.taskNumber)}`],
      };

      await expect(
        reportFinding(db, {
          ...input,
          commandId: "report-reserved-finding-ref",
          refs: [`unc://${scaffold.projectSlug}/document/77`],
        }),
      ).rejects.toThrow(/invalid or unavailable/);

      const first = await reportFinding(db, input);
      const replay = await reportFinding(db, input);

      expect(replay.id).toBe(first.id);
      expect(first.position).toBe(0);
      expect(first.lineageRootFindingId).toBe(first.id);
      expect(first.refs).toEqual([
        {
          kind: "task",
          id: scaffold.taskId,
          ref: `unc://${scaffold.projectSlug}/task/${String(scaffold.taskNumber)}`,
        },
      ]);
      expect(await db.select().from(validationFindings)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a regular-task owner question without a goalie intent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const validationId = await addValidation(db, scaffold, { number: 81_010 });
      const finding = await seedValidationFinding(db, scaffold, { validationId });
      const question = {
        findingId: finding.findingId,
        commandId: "regular-owner-question",
        actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
        decision: "needs_decision",
        comment: "Which contract wins?",
      } as const;
      // The owner gets choices to pick from, never a bare question.
      await expect(
        escalate(db, {
          ...question,
          coordinatorId: scaffold.coordinator.id,
          options: ["Only one"],
        }),
      ).rejects.toThrow("needs_decision requires 2-4 non-empty options");
      await expect(decideFinding(db, question)).rejects.toThrow(
        "needs_decision requires 2-4 non-empty options",
      );
      const escalated = await escalate(db, {
        ...question,
        coordinatorId: scaffold.coordinator.id,
        commandId: "regular-owner-question-options",
      });
      expect(escalated).toMatchObject({ decisionStatus: "pending" });
      expect(await db.select().from(ownerNotificationIntents)).toHaveLength(0);
      expect(await db.select().from(findingDecisions)).toHaveLength(1);
      // A pending question is the owner's: the coordinator cannot take it back.
      await expect(
        decideFinding(db, {
          findingId: finding.findingId,
          commandId: "coordinator-takes-back",
          actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
          decision: "fixed",
        }),
      ).rejects.toThrow("awaits the owner's decision");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("gives a user-managed child ordinary member finding attention and accepts the member decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const goal = await scaffoldTask(db, {
        accountId: scaffold.accountId,
        userId: scaffold.userId,
        taskNumber: 2,
        taskSlug: "goal-2",
        withWorker: false,
      });
      await updateTaskPolicy(db, goal.taskId, { projectId: scaffold.projectId, kind: "goal" });
      await updateTaskPolicy(db, scaffold.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        userManaged: true,
      });
      const validationId = await addValidation(db, scaffold, { number: 81_011 });
      const finding = await seedValidationFinding(db, scaffold, { validationId });
      await escalate(db, {
        findingId: finding.findingId,
        coordinatorId: scaffold.coordinator.id,
        commandId: "member-owned-escalation",
      });
      expect(await db.select().from(ownerNotificationIntents)).toEqual([]);
      expect(await pendingDecisionsForTask(db, scaffold.taskId)).toHaveLength(1);
      const attention = await db.transaction((tx) =>
        recomputeTaskEntityFields(tx, scaffold.taskId, {
          entityFields: ["findingDecisionNeeded"],
          internalFields: [],
        }),
      );
      expect(attention?.entity.findingDecisionNeeded).toBe(true);
      await decideFinding(db, {
        findingId: finding.findingId,
        commandId: "member-answer",
        actor: { kind: "user", userId: scaffold.userId },
        decision: "answer",
        authorizedChange: "Keep the current scope.",
      });
      expect(await pendingDecisionsForTask(db, scaffold.taskId)).toHaveLength(0);
      expect(await db.select().from(findingDecisions)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ actorKind: "user", decision: "answer" }),
        ]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the same decision command independent across task scopes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await scaffoldTask(db, { taskNumber: 81_101, taskSlug: "finding-scope-a" });
      const second = await scaffoldTask(db, { taskNumber: 81_102, taskSlug: "finding-scope-b" });
      const commandId = "shared-finding-decision";
      for (const [index, scaffold] of [first, second].entries()) {
        if (!scaffold.worker) throw new Error("worker fixture missing");
        await makeWorkerValidator(db, scaffold.workerRoleId);
        const validationId = await addValidation(db, scaffold, { number: 81_101 + index });
        const finding = await reportFinding(db, {
          validationId,
          callerAgentId: scaffold.worker.id,
          commandId: `report-scoped-finding-${String(index)}`,
          severity: "MINOR",
          title: `Scoped finding ${String(index)}`,
        });
        await expect(
          decideFinding(db, {
            findingId: finding.id,
            commandId,
            actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
            decision: "wont_fix",
            comment: "Scoped decision",
          }),
        ).resolves.toMatchObject({ id: finding.id, decision: "wont_fix" });
      }

      expect(
        (await db.select().from(findingDecisions))
          .filter((row) => row.commandId === commandId)
          .map((row) => row.commandScopeTaskId)
          .sort(),
      ).toEqual([first.taskId, second.taskId].sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("enforces update and decision authority and writes an owner notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      if (!scaffold.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, scaffold.workerRoleId);
      const validationId = await addValidation(db, scaffold, { number: 81_002 });
      const finding = await reportFinding(db, {
        validationId,
        callerAgentId: scaffold.worker.id,
        commandId: "report-authority",
        severity: "MAJOR",
        title: "Needs owner review",
      });

      await expect(
        updateFinding(db, {
          findingId: finding.id,
          callerAgentId: scaffold.coordinator.id,
          commandId: "unauthorized-update",
          outcome: "resolved",
        }),
      ).rejects.toThrow("only the reporting validator");
      await expect(
        decideFinding(db, {
          findingId: finding.id,
          commandId: "unauthorized-decision",
          actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
          decision: "answer",
          authorizedChange: "Change the contract",
        }),
      ).rejects.toThrow("coordinator cannot record that decision");

      const decisionInput = {
        findingId: finding.id,
        commandId: "coordinator-wont-fix",
        actor: { kind: "coordinator", agentId: scaffold.coordinator.id } as const,
        decision: "wont_fix" as const,
        comment: "The current behavior is intentional",
      };
      const decided = await decideFinding(db, decisionInput);
      expect(decided.status).toBe("open");
      expect(decided.decision).toBe("wont_fix");
      expect(decided.decisionStatus).toBe("resolved");
      const [disputedView] = await findingViews(db, { findingIds: [finding.id] });
      expect(disputedView && findingState(disputedView)).toBe("disputed");
      // A dispute is the coordinator's case to the validator that re-verifies
      // the finding. It raises no owner notice and no decision card.
      expect(await db.select().from(ownerNotificationIntents)).toHaveLength(0);
      expect(await db.select().from(findingDecisions)).toHaveLength(1);
      expect(await decideFinding(db, decisionInput)).toMatchObject({ id: finding.id });
      const [recordedDecision] = await db.select().from(findingDecisions);
      expect(recordedDecision).toMatchObject({
        commandScopeTaskId: scaffold.taskId,
        commandId: decisionInput.commandId,
      });
      expect(typeof recordedDecision?.commandRequestHash).toBe("string");
      const otherFinding = await reportFinding(db, {
        validationId,
        callerAgentId: scaffold.worker.id,
        commandId: "report-other-decision-target",
        severity: "MINOR",
        title: "Another target",
      });
      await expect(
        decideFinding(db, { ...decisionInput, findingId: otherFinding.id }),
      ).rejects.toThrow("conflicts with the committed request");
      expect(
        (await db.select().from(findingDecisions)).filter(
          (row) => row.commandId === decisionInput.commandId,
        ),
      ).toHaveLength(1);

      const repaired = await decideFinding(db, {
        findingId: finding.id,
        commandId: "coordinator-fixed",
        actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
        decision: "fixed",
      });
      expect(repaired.status).toBe("open");
      expect(repaired.decision).toBe("fixed");
      expect(repaired.decisionStatus).toBe("resolved");
      expect(await db.select().from(ownerNotificationIntents)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an agent needs_decision once the owner has decided the lineage", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      if (!scaffold.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, scaffold.workerRoleId);
      const validationId = await addValidation(db, scaffold, { number: 81_010 });
      const finding = await reportFinding(db, {
        validationId,
        callerAgentId: scaffold.worker.id,
        commandId: "report-owner-verdict",
        severity: "MAJOR",
        title: "Authorize the selection change",
        needsDecision: true,
        proposal: "Extend the selection rules",
      });
      await escalate(db, {
        findingId: finding.id,
        coordinatorId: scaffold.coordinator.id,
        commandId: "coordinator-escalates",
        question: "Extend the selection rules?",
        options: ["Extend the selection rules", "Keep the current rules"],
      });
      await decideFinding(db, {
        findingId: finding.id,
        commandId: "owner-approves",
        actor: { kind: "user", userId: scaffold.userId },
        decision: "answer",
        authorizedChange: "Extend the selection rules",
      });
      const readRoot = async () => {
        const [root] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, finding.id));
        return root;
      };
      const approved = await readRoot();
      expect(approved).toMatchObject({
        decision: "answer",
        decisionStatus: "resolved",
        proposal: "Extend the selection rules?",
        decisionOptions: ["Extend the selection rules", "Keep the current rules"],
        authorizedChange: "Extend the selection rules",
      });
      const decisionCount = (await db.select().from(findingDecisions)).length;

      for (const actor of [
        { kind: "coordinator", agentId: scaffold.coordinator.id },
        { kind: "validator", agentId: scaffold.worker.id },
      ] as const) {
        await expect(
          decideFinding(db, {
            findingId: finding.id,
            commandId: `reopen-${actor.kind}`,
            actor,
            decision: "needs_decision",
            comment: "Ask the owner again",
            ...(actor.kind === "coordinator" ? { options: ["Again", "Not again"] } : {}),
          }),
        ).rejects.toThrow(
          "this finding already has an owner decision (answer by user); needs_decision cannot reopen it",
        );
      }
      expect(await readRoot()).toEqual(approved);
      expect(await db.select().from(findingDecisions)).toHaveLength(decisionCount);
      expect(await db.select().from(ownerNotificationIntents)).toHaveLength(0);

      for (const decision of ["wont_fix", "fixed"] as const) {
        const recorded = await decideFinding(db, {
          findingId: finding.id,
          commandId: `after-owner-${decision}`,
          actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
          decision,
          ...(decision === "wont_fix" ? { comment: "Already covered" } : {}),
        });
        expect(recorded).toMatchObject({
          decision: "answer",
          decisionStatus: "resolved",
          authorizedChange: "Extend the selection rules",
        });
      }
      expect(await db.select().from(findingDecisions)).toHaveLength(decisionCount + 2);
      const [answeredView] = await findingViews(db, { findingIds: [finding.id] });
      expect(answeredView && findingState(answeredView)).toBe("answered");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a suggestion through supersession and refuses to review a pending lineage", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      if (!scaffold.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, scaffold.workerRoleId);
      const originalValidationId = await addValidation(db, scaffold, { number: 81_003 });
      const reverifyValidationId = await addValidation(db, scaffold, {
        number: 81_004,
        purpose: "reverify",
      });
      const suggested = await reportFinding(db, {
        validationId: originalValidationId,
        callerAgentId: scaffold.worker.id,
        commandId: "suggested-root",
        severity: "BLOCKER",
        title: "Contract is ambiguous",
        needsDecision: true,
        proposal: "Choose the stable interpretation",
      });
      const escalated = await reportFinding(db, {
        validationId: originalValidationId,
        callerAgentId: scaffold.worker.id,
        commandId: "pending-root",
        severity: "MAJOR",
        title: "Scope question",
      });
      // A validator's needs_decision is a suggestion: no card for the owner.
      expect(suggested.decisionStatus).toBe("suggested");
      expect(await pendingDecisionsForTask(db, scaffold.taskId)).toHaveLength(0);
      await escalate(db, {
        findingId: escalated.id,
        coordinatorId: scaffold.coordinator.id,
        commandId: "escalate-scope",
      });
      await db
        .update(validationFindings)
        .set({ reverifyValidationId })
        .where(eq(validationFindings.id, suggested.id));
      await db
        .update(validationFindings)
        .set({ reverifyValidationId })
        .where(eq(validationFindings.id, escalated.id));

      const updated = await updateFinding(db, {
        findingId: suggested.id,
        callerAgentId: scaffold.worker.id,
        commandId: "still-present",
        outcome: "still_present",
        detail: "The ambiguity remains",
      });
      if (!updated.successor) throw new Error("successor finding missing");
      expect(updated.finding.closedReason).toBe("superseded");
      const [root] = await db
        .select({ decisionStatus: validationFindings.decisionStatus })
        .from(validationFindings)
        .where(eq(validationFindings.id, suggested.id));
      expect(root?.decisionStatus).toBe("suggested");
      const [suggestedView] = await findingViews(db, { findingIds: [updated.successor.id] });
      expect(suggestedView && findingState(suggestedView)).toBe("suggested");
      const [pendingView] = await findingViews(db, { findingIds: [escalated.id] });
      expect(pendingView && findingState(pendingView)).toBe("pending_decision");

      await expect(
        updateFinding(db, {
          findingId: escalated.id,
          callerAgentId: scaffold.worker.id,
          commandId: "review-pending",
          outcome: "resolved",
        }),
      ).rejects.toThrow("finding awaits the owner's decision and is not under review");
      const gateFindings = await pendingDecisionsForTask(db, scaffold.taskId);
      expect(gateFindings.map((finding) => finding.id)).toEqual([escalated.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes ordinary findings without touching another task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await scaffoldTask(db);
      const second = await scaffoldTask(db, {
        accountId: first.accountId,
        userId: first.userId,
        taskNumber: first.taskNumber + 1,
        taskSlug: "finding-other-task",
      });
      if (!first.worker || !second.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, first.workerRoleId);
      await makeWorkerValidator(db, second.workerRoleId);
      const firstValidation = await addValidation(db, first, { number: 81_005 });
      const secondValidation = await addValidation(db, second, { number: 81_006 });
      const firstFinding = await reportFinding(db, {
        validationId: firstValidation,
        callerAgentId: first.worker.id,
        commandId: "first-task-finding",
        severity: "MAJOR",
        title: "First task finding",
      });
      const unrelated = await reportFinding(db, {
        validationId: secondValidation,
        callerAgentId: second.worker.id,
        commandId: "second-task-finding",
        severity: "MINOR",
        title: "Second task finding",
      });

      const closed = await closeOrdinaryFindingsOnAcceptance(db, {
        taskId: first.taskId,
        commandId: "accept-first-task",
      });

      expect(closed.map((finding) => finding.id)).toEqual([firstFinding.id]);
      expect(await openFindingsForTask(db, first.taskId)).toHaveLength(0);
      expect((await openFindingsForTask(db, second.taskId)).map((finding) => finding.id)).toEqual([
        unrelated.id,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a spent budget from retiring anything a person decided", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, s.workerRoleId);
      const validationId = await addValidation(db, s, { number: 81_101 });
      const ordinary = await reportFinding(db, {
        validationId,
        callerAgentId: s.worker.id,
        commandId: "budget-ordinary",
        severity: "MAJOR",
        title: "Ordinary finding",
      });
      const escalated = await reportFinding(db, {
        validationId,
        callerAgentId: s.worker.id,
        commandId: "budget-escalated",
        severity: "MAJOR",
        title: "Escalated finding",
        needsDecision: true,
        proposal: "Widen the contract?",
      });
      const authorized = await reportFinding(db, {
        validationId,
        callerAgentId: s.worker.id,
        commandId: "budget-authorized",
        severity: "MAJOR",
        title: "Authorized change",
        needsDecision: true,
        proposal: "Rename the field?",
      });
      await escalate(db, {
        findingId: escalated.id,
        coordinatorId: s.coordinator.id,
        commandId: "budget-escalate",
      });
      await escalate(db, {
        findingId: authorized.id,
        coordinatorId: s.coordinator.id,
        commandId: "budget-escalate-authorized",
      });
      await decideFinding(db, {
        findingId: authorized.id,
        commandId: "budget-authorize",
        actor: { kind: "user", userId: s.userId },
        decision: "answer",
        authorizedChange: "Rename it",
      });

      const closed = await closeOrdinaryFindingsForBudgetExhaustion(db, {
        taskId: s.taskId,
        commandId: "budget-exhausted",
      });

      // Only the finding nobody touched closes. The escalation is still the
      // owner's to answer and the authorization is the owner's to withdraw.
      expect(closed.map((finding) => finding.id)).toEqual([ordinary.id]);
      expect((await openFindingsForTask(db, s.taskId)).map((finding) => finding.id).sort()).toEqual(
        [escalated.id, authorized.id].sort(),
      );
      // And the closure records no judgement of its own.
      expect(
        await db
          .select({ decision: findingDecisions.decision })
          .from(findingDecisions)
          .where(eq(findingDecisions.findingId, ordinary.id)),
      ).toEqual([]);
      const [row] = await db
        .select({ decision: validationFindings.decision, reason: validationFindings.closedReason })
        .from(validationFindings)
        .where(eq(validationFindings.id, ordinary.id));
      expect(row).toEqual({ decision: "fix", reason: "budget_exhausted" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a spent budget's whole kind but keeps user lineages still owed a re-verification", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, s.workerRoleId);
      const earlierPlan = await addPlan(db, s, 1);
      const priorPlan = await addPlan(db, s, 2);
      const earlierSystem = await addPlanValidation(db, s, {
        number: 81_301,
        planId: earlierPlan,
        requesterKind: "system",
      });
      const legacy = await addPlanValidation(db, s, {
        number: 81_302,
        planId: earlierPlan,
        requesterKind: null,
      });
      const user = await addPlanValidation(db, s, {
        number: 81_303,
        planId: earlierPlan,
        requesterKind: "user",
      });
      const prior = await addPlanValidation(db, s, {
        number: 81_304,
        planId: priorPlan,
        requesterKind: "system",
      });
      const stale = await seedLineage(db, s, {
        validationId: earlierSystem,
        reverifications: 0,
        title: "Earlier revision",
      });
      const legacyRow = await seedLineage(db, s, {
        validationId: legacy,
        reverifications: 1,
        title: "Null requester",
      });
      const owed = await seedLineage(db, s, {
        validationId: user,
        reverifications: 1,
        title: "User, one re-verification",
      });
      const spent = await seedLineage(db, s, {
        validationId: user,
        reverifications: 2,
        title: "User, cap spent",
      });
      const current = await seedLineage(db, s, {
        validationId: prior,
        reverifications: 0,
        title: "Prior revision",
      });

      const closed = await closeOrdinaryFindingsForBudgetExhaustion(db, {
        taskId: s.taskId,
        target: { targetKind: "plan", planId: priorPlan },
        commandId: "budget-whole-kind",
      });

      expect(closed.map((finding) => finding.id).sort()).toEqual(
        [stale.currentId, legacyRow.currentId, spent.currentId, current.currentId].sort(),
      );
      expect(closed.every((finding) => finding.closedReason === "budget_exhausted")).toBe(true);
      expect((await openFindingsForTask(db, s.taskId)).map((finding) => finding.id)).toEqual([
        owed.currentId,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a user lineage once its re-verification cap is spent, comment or not", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, s.workerRoleId);
      const planId = await addPlan(db, s, 1);
      const user = await addPlanValidation(db, s, {
        number: 81_401,
        planId,
        requesterKind: "user",
      });
      const system = await addPlanValidation(db, s, {
        number: 81_402,
        planId,
        requesterKind: "system",
      });
      const spent = await seedLineage(db, s, {
        validationId: user,
        reverifications: 2,
        title: "Cap spent",
      });
      const commented = await seedLineage(db, s, {
        validationId: user,
        reverifications: 2,
        title: "Cap spent, owner commented",
        decisions: [
          { decision: "comment", actorKind: "user", actorUserId: s.userId, comment: "Look again" },
        ],
      });
      const owed = await seedLineage(db, s, {
        validationId: user,
        reverifications: 1,
        title: "Still owed",
      });
      const ordinary = await seedLineage(db, s, {
        validationId: system,
        reverifications: 2,
        title: "System lineage",
      });
      const answered = await seedLineage(db, s, {
        validationId: user,
        reverifications: 2,
        title: "Owner answered",
      });
      await db
        .update(validationFindings)
        .set({ decision: "answer", authorizedChange: "Do it" })
        .where(eq(validationFindings.id, answered.rootId));
      const pending = await seedLineage(db, s, {
        validationId: user,
        reverifications: 2,
        title: "Owner deciding",
      });
      await db
        .update(validationFindings)
        .set({ decisionStatus: "pending" })
        .where(eq(validationFindings.id, pending.rootId));

      const closed = await closeCappedUserLineages(db, {
        taskId: s.taskId,
        kind: "plan",
        commandId: "cap-closure",
      });

      expect(closed.map((finding) => finding.id).sort()).toEqual(
        [spent.currentId, commented.currentId].sort(),
      );
      expect(closed.every((finding) => finding.closedReason === "budget_exhausted")).toBe(true);
      expect((await openFindingsForTask(db, s.taskId)).map((finding) => finding.id).sort()).toEqual(
        [owed.currentId, ordinary.currentId, answered.currentId, pending.currentId].sort(),
      );
      // A Result closure leaves Plan lineages alone.
      expect(
        await closeCappedUserLineages(db, { taskId: s.taskId, kind: "result", commandId: "cap-r" }),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("closes a capped user lineage carried into a replacement on the replacement only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedReplacementCarryScenario(db);
      const rootId = f.findings.fix.findingId;
      const [root] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, rootId));
      if (!root) throw new Error("carry root missing");
      await db
        .update(validations)
        .set({ requesterKind: "user" })
        .where(eq(validations.id, root.validationId));
      await db
        .update(validationFindings)
        .set({
          severity: "MAJOR",
          decision: "fixed",
          status: "closed",
          closedReason: "superseded",
          carriedToTaskId: null,
        })
        .where(eq(validationFindings.id, rootId));
      const first = await seedValidationFinding(db, f.source, {
        validationId: root.validationId,
        attemptId: root.attemptId,
        severity: "MAJOR",
        status: "closed",
        closedReason: "superseded",
        supersedesFindingId: rootId,
        lineageRootFindingId: rootId,
        decision: null,
      });
      const current = await seedValidationFinding(db, f.source, {
        validationId: root.validationId,
        attemptId: root.attemptId,
        severity: "MAJOR",
        supersedesFindingId: first.findingId,
        lineageRootFindingId: rootId,
        decision: null,
      });
      await db
        .update(validationFindings)
        .set({ carriedToTaskId: f.replacement.taskId })
        .where(eq(validationFindings.id, current.findingId));
      const resultTarget = { targetKind: "result" as const, attemptId: ulid() };
      const blockers = () =>
        blockingFindingsForTarget(db, { taskId: f.replacement.taskId, target: resultTarget });
      expect((await blockers()).map((finding) => finding.id)).toContain(current.findingId);

      // The source carried it out: not its to close.
      expect(
        await closeCappedUserLineages(db, {
          taskId: f.source.taskId,
          kind: "result",
          commandId: "cap-source",
        }),
      ).toEqual([]);
      const closed = await closeCappedUserLineages(db, {
        taskId: f.replacement.taskId,
        kind: "result",
        commandId: "cap-replacement",
      });
      expect(closed.map((finding) => finding.id)).toEqual([current.findingId]);
      expect((await blockers()).map((finding) => finding.id)).not.toContain(current.findingId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts severe work held over from an earlier target in the same kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, s.workerRoleId);
      const earlier = await addValidation(db, s, { number: 81_201 });
      const current = await addValidation(db, s, { number: 81_202 });
      const heldOver = await reportFinding(db, {
        validationId: earlier,
        callerAgentId: s.worker.id,
        commandId: "held-over",
        severity: "BLOCKER",
        title: "Still open on the earlier attempt",
      });
      const dismissed = await reportFinding(db, {
        validationId: current,
        callerAgentId: s.worker.id,
        commandId: "dismissed",
        severity: "BLOCKER",
        title: "Dismissed by the owner",
        needsDecision: true,
        proposal: "Drop the check?",
      });
      await decideFinding(db, {
        findingId: dismissed.id,
        commandId: "dismiss-it",
        actor: { kind: "user", userId: s.userId },
        decision: "reject",
        comment: "Not worth it",
      });
      await reportFinding(db, {
        validationId: current,
        callerAgentId: s.worker.id,
        commandId: "advisory",
        severity: "MINOR",
        title: "Advisory only",
      });

      // Membership, not the current target: a clean pass on a new attempt does
      // not make the earlier BLOCKER go away. What the owner dismissed does go.
      expect(
        (await openSevereFindingsForKind(db, { taskId: s.taskId, kind: "result" })).map(
          (finding) => finding.id,
        ),
      ).toEqual([heldOver.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("shows a re-reported finding as open until its own fresh repair claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, s.workerRoleId);
      const originalValidationId = await addValidation(db, s, { number: 81_110 });
      const root = await reportFinding(db, {
        validationId: originalValidationId,
        callerAgentId: s.worker.id,
        commandId: "presentation-root",
        severity: "MAJOR",
        title: "Repair still needs verification",
      });
      await db
        .update(validationFindings)
        .set({ createdAt: new Date("2026-01-01T00:00:00Z") })
        .where(eq(validationFindings.id, root.id));
      const view = async (findingId: string) => {
        const [row] = await findingViews(db, { findingIds: [findingId] });
        if (!row) throw new Error("finding view missing");
        return row;
      };
      expect(findingState(await view(root.id))).toBe("open");
      await decideFinding(db, {
        findingId: root.id,
        commandId: "presentation-first-fixed",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
        comment: "First repair claim",
      });
      await db
        .update(findingDecisions)
        .set({ createdAt: new Date("2026-01-02T00:00:00Z") })
        .where(eq(findingDecisions.commandId, "presentation-first-fixed"));
      expect(findingState(await view(root.id))).toBe("fixed");
      const originalAudit = (await loadFindingDecisionAudits(db, [root.id])).get(root.id);
      const awaiting = () =>
        findingsAwaitingCoordinatorDecision(db, { taskId: s.taskId, kind: "result" });
      expect(await awaiting()).toHaveLength(0);

      const reverifyValidationId = await addValidation(db, s, {
        number: 81_111,
        purpose: "reverify",
      });
      await db
        .update(validationFindings)
        .set({ reverifyValidationId })
        .where(eq(validationFindings.id, root.id));
      const updated = await updateFinding(db, {
        findingId: root.id,
        callerAgentId: s.worker.id,
        commandId: "presentation-still-present",
        outcome: "still_present",
        detail: "The repair does not solve the issue",
      });
      if (!updated.successor) throw new Error("successor missing");
      const successorId = updated.successor.id;
      const successorCreatedAt = new Date("2026-01-03T00:00:00Z");
      await db
        .update(validationFindings)
        .set({ createdAt: successorCreatedAt })
        .where(eq(validationFindings.id, successorId));
      const views = await findingViews(db, {
        validationIds: [originalValidationId, reverifyValidationId],
      });
      expect(views.map((row) => [row.id, findingState(row)])).toEqual([
        [root.id, "superseded"],
        [successorId, "open"],
      ]);
      expect(await view(successorId)).toMatchObject({
        decision: "fixed",
        decisionStatus: "none",
        note: { author: "coordinator", text: "First repair claim" },
      });
      expect((await awaiting()).map((row) => row.id)).toEqual([successorId]);
      const successorAudit = (await loadFindingDecisionAudits(db, [successorId])).get(successorId);
      expect(successorAudit).toMatchObject({
        lineageRootFindingId: root.id,
        disposition: "fixed",
        decisionStatus: "resolved",
        decisionHistory: originalAudit?.decisionHistory,
      });
      expect((await loadFindingDecisionAudits(db, [root.id])).get(root.id)).toEqual(originalAudit);

      await decideFinding(db, {
        findingId: successorId,
        commandId: "presentation-second-fixed",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
        comment: "Second repair claim",
      });
      // The gate's inclusive timestamp boundary also applies to presentation.
      await db
        .update(findingDecisions)
        .set({ createdAt: successorCreatedAt })
        .where(eq(findingDecisions.commandId, "presentation-second-fixed"));
      expect(findingState(await view(successorId))).toBe("fixed");
      expect(await awaiting()).toHaveLength(0);
      expect(findingState(await view(root.id))).toBe("superseded");

      const nextValidationId = await addValidation(db, s, { number: 81_112, purpose: "reverify" });
      await db
        .update(validationFindings)
        .set({ reverifyValidationId: nextValidationId })
        .where(eq(validationFindings.id, successorId));
      const repeated = await updateFinding(db, {
        findingId: successorId,
        callerAgentId: s.worker.id,
        commandId: "presentation-still-present-again",
        outcome: "still_present",
      });
      if (!repeated.successor) throw new Error("second successor missing");
      await db
        .update(validationFindings)
        .set({ createdAt: new Date("2026-01-04T00:00:00Z") })
        .where(eq(validationFindings.id, repeated.successor.id));
      expect(findingState(await view(repeated.successor.id))).toBe("open");
      expect(findingState(await view(successorId))).toBe("superseded");
      expect((await awaiting()).map((row) => row.id)).toEqual([repeated.successor.id]);
      const repeatedAudit = (await loadFindingDecisionAudits(db, [repeated.successor.id])).get(
        repeated.successor.id,
      );
      expect(repeatedAudit?.decisionHistory).toHaveLength(2);
      expect(repeatedAudit?.disposition).toBe("fixed");

      await updateFinding(db, {
        findingId: repeated.successor.id,
        callerAgentId: s.worker.id,
        commandId: "presentation-resolved",
        outcome: "resolved",
      });
      expect(findingState(await view(repeated.successor.id))).toBe("resolved");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("owes a fresh coordinator decision for each re-reported row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      if (!s.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, s.workerRoleId);
      const validationId = await addValidation(db, s, { number: 81_102 });
      const reported = await reportFinding(db, {
        validationId,
        callerAgentId: s.worker.id,
        commandId: "gate-finding",
        severity: "MAJOR",
        title: "Needs an answer",
      });
      const awaiting = () =>
        findingsAwaitingCoordinatorDecision(db, { taskId: s.taskId, kind: "result" });
      expect((await awaiting()).map((finding) => finding.id)).toEqual([reported.id]);

      await decideFinding(db, {
        findingId: reported.id,
        commandId: "gate-answer",
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "fixed",
      });
      expect(await awaiting()).toHaveLength(0);

      // The validator raised it again on a later row. The answer the
      // predecessor got does not carry forward: the successor is owed its own.
      await db
        .update(validationFindings)
        .set({ status: "closed", closedReason: "superseded" })
        .where(eq(validationFindings.id, reported.id));
      const successor = await seedValidationFinding(db, s, {
        validationId,
        position: 1,
        severity: "MAJOR",
        title: "Still not fixed",
        status: "open",
        supersedesFindingId: reported.id,
        lineageRootFindingId: reported.id,
      });
      expect((await awaiting()).map((finding) => finding.id)).toEqual([successor.findingId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "keeps carried repair work out of Plan gates but in Result gates, successor=%s",
    async (successor) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedReplacementCarryScenario(db);
        const rootId = f.findings.fix.findingId;
        let findingId = rootId;
        await db
          .update(validationFindings)
          .set({ severity: "MAJOR" })
          .where(eq(validationFindings.id, rootId));
        if (successor) {
          await decideFinding(db, {
            findingId: rootId,
            commandId: "claim-carried-repair",
            actor: { kind: "coordinator", agentId: f.replacement.coordinator.id },
            decision: "fixed",
          });
          const [root] = await db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, rootId));
          if (!root) throw new Error("carry root missing");
          await db
            .update(validationFindings)
            .set({
              status: "closed",
              closedReason: "superseded",
              carriedToTaskId: null,
            })
            .where(eq(validationFindings.id, rootId));
          const current = await seedValidationFinding(db, f.source, {
            validationId: root.validationId,
            attemptId: root.attemptId,
            severity: "MAJOR",
            supersedesFindingId: rootId,
            lineageRootFindingId: rootId,
            decision: null,
          });
          findingId = current.findingId;
          await db
            .update(validationFindings)
            .set({ carriedToTaskId: f.replacement.taskId })
            .where(eq(validationFindings.id, findingId));
        }
        const planId = ulid();
        const planTarget = { targetKind: "plan" as const, planId };
        const resultTarget = { targetKind: "result" as const, attemptId: ulid() };
        const blockers = (target: typeof planTarget | typeof resultTarget) =>
          blockingFindingsForTarget(db, { taskId: f.replacement.taskId, target });
        expect(await blockers(planTarget)).toEqual([]);
        expect(await blockers(resultTarget)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: findingId,
              lineageDecision: successor ? "fixed" : "fix",
            }),
          ]),
        );

        const carried = await openFindingsForTask(db, f.replacement.taskId);
        await closeOrdinaryFindingsOnAcceptance(db, {
          taskId: f.replacement.taskId,
          target: planTarget,
          commandId: "accept-plan-with-carried-lineage",
        });
        expect(await openFindingsForTask(db, f.replacement.taskId)).toEqual(carried);
        expect((await blockers(resultTarget)).map((finding) => finding.id)).toContain(findingId);

        await ensureTaskPlanCycleClaimTx(db, f.replacement.taskId, 1);
        await db.insert(plans).values({
          taskId: f.replacement.taskId,
          id: planId,
          revision: 1,
          cycle: 1,
          approvalStatus: "pending",
          content: "Repair the carried work",
        });
        const validationId = await addValidation(db, f.replacement, { number: 82_010 });
        await db
          .update(validations)
          .set({ kind: "plan", planId })
          .where(eq(validations.id, validationId));
        const planFinding = await seedValidationFinding(db, f.replacement, {
          validationId,
          severity: "MAJOR",
          title: "The repair Plan is incomplete",
        });
        expect((await blockers(planTarget)).map((finding) => finding.id)).toEqual([
          planFinding.findingId,
        ]);
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("closes Plan-local advice without retiring carried findings, then permits Result acceptance", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedReplacementCarryScenario(db);
      const carried = await openFindingsForTask(db, f.replacement.taskId);
      const planId = ulid();
      await ensureTaskPlanCycleClaimTx(db, f.replacement.taskId, 1);
      await db.insert(plans).values({
        taskId: f.replacement.taskId,
        id: planId,
        revision: 1,
        cycle: 1,
        approvalStatus: "pending",
        content: "Repair the carried work",
      });
      const validationId = await addValidation(db, f.replacement, { number: 82_011 });
      await db
        .update(validations)
        .set({ kind: "plan", planId })
        .where(eq(validations.id, validationId));
      const advice = await seedValidationFinding(db, f.replacement, {
        validationId,
        severity: "MINOR",
        title: "Clarify the test names",
      });
      const closed = await closeOrdinaryFindingsOnAcceptance(db, {
        taskId: f.replacement.taskId,
        target: { targetKind: "plan", planId },
        commandId: "accept-plan-advice",
      });
      expect(closed.map((finding) => finding.id)).toEqual([advice.findingId]);
      expect(await openFindingsForTask(db, f.replacement.taskId)).toEqual(carried);
      const accepted = await closeOrdinaryFindingsOnAcceptance(db, {
        taskId: f.replacement.taskId,
        target: { targetKind: "result", attemptId: ulid() },
        commandId: "accept-replacement-result",
      });
      expect(accepted.map((finding) => finding.id).toSorted()).toEqual(
        carried.map((finding) => finding.id).toSorted(),
      );
      expect(accepted.every((finding) => finding.closedReason === "accepted")).toBe(true);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["resolved", "reject"] as const)(
    "retires carried Result blocking only after %s",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedReplacementCarryScenario(db);
        const findingId = f.findings.fix.findingId;
        const blockers = () =>
          blockingFindingsForTarget(db, {
            taskId: f.replacement.taskId,
            target: { targetKind: "result", attemptId: f.result.attempt_id },
          });
        expect((await blockers()).map((finding) => finding.id)).toContain(findingId);
        if (outcome === "reject") {
          await decideFinding(db, {
            findingId,
            commandId: "retire-carried-obligation",
            actor: { kind: "goalie", agentId: f.goal.coordinator.id },
            decision: "reject",
            comment: "This repair obligation is explicitly declined.",
          });
        } else {
          const reverifyValidationId = await addValidation(db, f.replacement, {
            number: 82_012,
            validatorAgentId: f.replacementValidatorAgentId,
            purpose: "reverify",
          });
          await db
            .update(validationFindings)
            .set({ reverifyValidationId })
            .where(eq(validationFindings.id, findingId));
          await updateFinding(db, {
            findingId,
            callerAgentId: f.replacementValidatorAgentId,
            commandId: "verify-carried-repair",
            outcome: "resolved",
          });
        }
        expect((await blockers()).map((finding) => finding.id)).not.toContain(findingId);
        const [finding] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, findingId));
        expect(finding).toMatchObject({
          status: "closed",
          closedReason: outcome === "reject" ? "rejected" : "resolved",
        });
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("queries the full carry set and keeps a successor in replacement task membership", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      expect(
        (await openFindingsForTask(db, fixture.replacement.taskId))
          .map((finding) => finding.id)
          .toSorted(),
      ).toEqual(
        [
          fixture.findings.fix.findingId,
          fixture.findings.approveChange.findingId,
          fixture.findings.earlierUndecided.findingId,
        ].toSorted(),
      );

      const replacementValidationId = await addValidation(db, fixture.replacement, {
        number: 82_001,
        validatorAgentId: fixture.replacementValidatorAgentId,
        purpose: "reverify",
      });
      await db
        .update(validationFindings)
        .set({ status: "closed", closedReason: "superseded", carriedToTaskId: null })
        .where(eq(validationFindings.id, fixture.findings.fix.findingId));
      const successor = await seedValidationFinding(db, fixture.replacement, {
        validationId: replacementValidationId,
        attemptId: fixture.result.attempt_id,
        severity: "BLOCKER",
        title: "Repair remains on the replacement",
        status: "open",
        supersedesFindingId: fixture.findings.fix.findingId,
        lineageRootFindingId: fixture.findings.fix.findingId,
      });

      expect(
        (await openFindingsForTask(db, fixture.replacement.taskId)).map((finding) => finding.id),
      ).toContain(successor.findingId);
      expect(
        (await openFindingsForTask(db, fixture.source.taskId)).map((finding) => finding.id),
      ).not.toContain(successor.findingId);
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("moves coordinator decision authority with a carry, including a different current row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      await expect(
        decideFinding(db, {
          findingId: fixture.findings.fix.findingId,
          commandId: "source-cannot-decide-carried-root",
          actor: { kind: "coordinator", agentId: fixture.source.coordinator.id },
          decision: "wont_fix",
          comment: "Source tries to retain ownership",
        }),
      ).rejects.toThrow("finding_lineage_has_live_carry");
      await expect(
        decideFinding(db, {
          findingId: fixture.findings.fix.findingId,
          commandId: "replacement-decides-carried-root",
          actor: { kind: "coordinator", agentId: fixture.replacement.coordinator.id },
          decision: "wont_fix",
          comment: "Replacement disputes the repair",
        }),
      ).resolves.toMatchObject({ id: fixture.findings.fix.findingId });

      const replacementValidationId = await addValidation(db, fixture.replacement, {
        number: 82_002,
        validatorAgentId: fixture.replacementValidatorAgentId,
        purpose: "reverify",
      });
      await db
        .update(validationFindings)
        .set({ status: "closed", closedReason: "superseded", carriedToTaskId: null })
        .where(eq(validationFindings.id, fixture.findings.approveChange.findingId));
      const successor = await seedValidationFinding(db, fixture.replacement, {
        validationId: replacementValidationId,
        attemptId: fixture.result.attempt_id,
        title: "Current replacement-owned row",
        status: "open",
        supersedesFindingId: fixture.findings.approveChange.findingId,
        lineageRootFindingId: fixture.findings.approveChange.findingId,
      });
      await expect(
        decideFinding(db, {
          findingId: successor.findingId,
          commandId: "source-cannot-decide-successor",
          actor: { kind: "coordinator", agentId: fixture.source.coordinator.id },
          decision: "wont_fix",
          comment: "Source tries to decide through the lineage root",
        }),
      ).rejects.toThrow("coordinator does not own this finding");
      await expect(
        decideFinding(db, {
          findingId: successor.findingId,
          commandId: "replacement-decides-successor",
          actor: { kind: "coordinator", agentId: fixture.replacement.coordinator.id },
          decision: "wont_fix",
          comment: "Replacement owns the current row",
        }),
      ).resolves.toMatchObject({ id: successor.findingId });
      // The dispute is recorded, and the goalie's authorization is not touched
      // by it. The decision row is what the submission gate reads.
      expect(
        (
          await db
            .select({ decision: validationFindings.decision })
            .from(validationFindings)
            .where(eq(validationFindings.id, fixture.findings.approveChange.findingId))
        )[0]?.decision,
      ).toBe("answer");
      expect(
        (
          await db
            .select({ decision: findingDecisions.decision })
            .from(findingDecisions)
            .where(eq(findingDecisions.findingId, fixture.findings.approveChange.findingId))
            .orderBy(desc(findingDecisions.seq))
            .limit(1)
        )[0]?.decision,
      ).toBe("wont_fix");
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["ordinary", "owner"] as const)(
    "closes every validator's open finding on %s acceptance",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        const topology = await createValidatorTopology(db, scaffold, { count: 3 });
        const { attemptId } = await seedSubmittedResultV2(db, scaffold.taskId);
        const findingIds: string[] = [];
        for (const [index, validator] of topology.validators.entries()) {
          const validationId = ulid();
          await db.insert(validations).values({
            id: validationId,
            projectId: scaffold.projectId,
            number: 83_001 + index,
            taskId: scaffold.taskId,
            attemptId,
            kind: "result",
            status: "completed",
            completedAt: new Date(),
            validatorAgentId: validator.agent.id,
            purpose: "fresh",
          });
          const finding = await seedValidationFinding(db, scaffold, {
            validationId,
            attemptId,
            title: `Finding ${String(index + 1)}`,
          });
          findingIds.push(finding.findingId);
        }
        const closed =
          path === "ordinary"
            ? await closeOrdinaryFindingsOnAcceptance(db, {
                taskId: scaffold.taskId,
                target: { targetKind: "result", attemptId },
                commandId: "accept-finding-set",
              })
            : await db.transaction((tx) =>
                settleFindingsOnOwnerAcceptance(tx, { taskId: scaffold.taskId, attemptId }),
              );
        expect(closed.map((finding) => finding.id).toSorted()).toEqual(findingIds.toSorted());
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["ordinary", "owner"] as const)(
    "closes MINOR findings earlier attempts left open on %s acceptance",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        const topology = await createValidatorTopology(db, scaffold, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("missing validator");
        const { attemptIds, attemptId } = await seedSubmittedResultV2(db, scaffold.taskId, {
          attemptNumber: 2,
        });
        const earlierAttemptId = attemptIds[0] ?? "missing";
        const validationId = ulid();
        await db.insert(validations).values({
          id: validationId,
          projectId: scaffold.projectId,
          number: 84_001,
          taskId: scaffold.taskId,
          attemptId: earlierAttemptId,
          kind: "result",
          status: "completed",
          completedAt: new Date(),
          validatorAgentId: validator.agent.id,
          purpose: "fresh",
        });
        const minor = await seedValidationFinding(db, scaffold, {
          validationId,
          attemptId: earlierAttemptId,
          severity: "MINOR",
          decision: "fixed",
          title: "Fixed on the first attempt",
        });
        const major = await seedValidationFinding(db, scaffold, {
          validationId,
          attemptId: earlierAttemptId,
          severity: "MAJOR",
          title: "Earlier MAJOR",
        });
        const closed =
          path === "ordinary"
            ? await closeOrdinaryFindingsOnAcceptance(db, {
                taskId: scaffold.taskId,
                target: { targetKind: "result", attemptId },
                commandId: "accept-earlier-minor",
              })
            : await db.transaction((tx) =>
                settleFindingsOnOwnerAcceptance(tx, { taskId: scaffold.taskId, attemptId }),
              );
        expect(closed.map((finding) => finding.id)).toEqual([minor.findingId]);
        expect(closed[0]).toMatchObject({ status: "closed", closedReason: "accepted" });
        const [untouched] = await db
          .select({ status: validationFindings.status })
          .from(validationFindings)
          .where(eq(validationFindings.id, major.findingId));
        expect(untouched?.status).toBe("open");
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
