import { updateTaskPolicy } from "../helpers/fixtures";
import { ulid } from "ulid";
import { and, eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import {
  events,
  findingDecisions,
  ownerNotificationIntents,
  pendingAgentInputs,
  taskStates,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { flushBackgroundWork } from "@/server/engine/background";
import { flushGoalieOwnerNotificationIntents } from "@/server/engine/goal-bridge";
import { decideFinding, reportFinding, updateFinding } from "@/server/engine/findings";
import { mcpFindingDecision } from "@/server/engine/goal-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { RunTool, ToolRegistrar } from "@/server/mcp/register-tools";
import { registerReadTool } from "@/server/mcp/tools/read";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { seedReplacementCarryScenario } from "../helpers/replacement-goal-child";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedPendingDecisionFinding, seedValidationRound } from "../helpers/validation-v2-schema";

async function goalChildWithPendingFinding(db: TestDb) {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "goal-1",
    taskStatus: "running",
    coordinatorState: "working",
  });
  await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, goal.taskId));
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  const goalieSession = buildMcpSession(goal, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: goal.taskId,
  });
  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    taskNumber: 2,
    taskSlug: "goal-child",
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "idle",
  });
  await updateTaskPolicy(db, child.taskId, {
    projectId: goal.projectId,
    goalTaskId: goal.taskId,
    relatedTaskId: goal.taskId,
  });
  child.projectId = goal.projectId;
  if (!child.worker) throw new Error("child validator missing");
  await makeWorkerValidator(db, child.workerRoleId);
  const result = await seedSubmittedResultV2(db, child.taskId);
  const round = await seedValidationRound(db, child, {
    target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
    status: "settled",
    settlementReason: "fixture settled",
    passes: [
      {
        kind: "result",
        status: "completed",
        requestedRoleId: child.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh",
        isReverification: false,
        requesterKind: "system",
        validatorAgentId: child.worker.id,
        result: "Validation complete",
      },
    ],
  });
  const pass = round.passes[0];
  if (!pass) throw new Error("child validation pass missing");
  const seeded = await seedPendingDecisionFinding(db, child, {
    validationId: pass.id,
    validatorAgentId: child.worker.id,
    title: "Authorize the rule-1 selection changes",
    proposal: "Extend rule 1 to the new selection",
  });
  const ref = formatValidationFindingRef(goal.projectSlug, pass.number, 1);
  return { goal, goalieSession, child, findingId: seeded.findingId, ref };
}

interface ReadToolText {
  content: { type: "text"; text: string }[];
}

async function readText(db: TestDb, session: ResolvedMcpSession, ref: string): Promise<string> {
  let callback: ((input: { ref: string }) => Promise<ReadToolText>) | undefined;
  const registrar: ToolRegistrar = {
    registerTool(name, _config, handler) {
      if (name === "read") callback = handler as never;
    },
  };
  const runTool: RunTool = async (_name, _input, fn) => {
    const result = await fn();
    if (
      typeof result === "object" &&
      result !== null &&
      "text" in result &&
      typeof result.text === "string"
    ) {
      return { content: [{ type: "text" as const, text: result.text }] };
    }
    throw new Error("read returned no plain text");
  };
  registerReadTool(registrar, db, session, runTool);
  if (!callback) throw new Error("read tool was not registered");
  const response = await callback({ ref });
  return response.content.map((item) => item.text).join("\n");
}

async function decisionInputs(db: TestDb, taskId: string) {
  return db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId))
    .then((rows) => rows.filter((row) => row.notificationId?.startsWith("finding-decision:")));
}

async function systemInputs(db: TestDb, taskId: string) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
}

describe("goalie finding_decision", () => {
  it("delivers a successor finding's pending lineage decision to the goalie", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child, findingId } = await goalChildWithPendingFinding(db);
      if (!child.worker) throw new Error("child validator missing");
      const [seededFinding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, findingId));
      if (!seededFinding) throw new Error("seed finding missing");
      await db
        .update(validations)
        .set({ status: "running" })
        .where(eq(validations.id, seededFinding.validationId));
      const original = await reportFinding(db, {
        validationId: seededFinding.validationId,
        callerAgentId: child.worker.id,
        commandId: "report-lineage-finding",
        severity: "MAJOR",
        title: "Choose the child contract",
      });
      const reverifyId = ulid();
      await db.transaction(async (tx) => {
        const serial = await allocateTaskOwnedProjectSerial(tx, child.taskId, "validation");
        await tx.insert(validations).values({
          id: reverifyId,
          projectId: child.projectId,
          taskId: child.taskId,
          number: serial.number,
          kind: "result",
          status: "running",
          purpose: "reverify",
          validatorAgentId: child.worker?.id,
        });
      });
      await db
        .update(validationFindings)
        .set({ reverifyValidationId: reverifyId })
        .where(eq(validationFindings.id, original.id));
      const updated = await updateFinding(db, {
        findingId: original.id,
        callerAgentId: child.worker.id,
        commandId: "reverify-lineage-finding",
        outcome: "still_present",
      });
      if (!updated.successor) throw new Error("successor missing");
      // Escalation waits for the lineage's passes to settle.
      await db
        .update(validations)
        .set({ status: "completed", completedAt: new Date() })
        .where(inArray(validations.id, [reverifyId, seededFinding.validationId]));
      await decideFinding(db, {
        findingId: updated.successor.id,
        commandId: "escalate-successor",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "needs_decision",
        comment: "The owner must choose the contract",
        options: ["Keep the documented contract.", "Adopt the new contract."],
      });
      // An owner comment is history only, so the goalie notice still goes out.
      await decideFinding(db, {
        findingId: updated.successor.id,
        commandId: "comment-successor",
        actor: { kind: "user", userId: child.userId },
        decision: "comment",
        comment: "Check the downstream callers first",
      });
      expect(await flushGoalieOwnerNotificationIntents(db, { taskId: child.taskId })).toBe(1);
      const [intent] = await db
        .select()
        .from(ownerNotificationIntents)
        .where(eq(ownerNotificationIntents.findingId, updated.successor.id));
      expect(intent).toMatchObject({ settlementReason: null });
      expect(intent?.consumedAt).toBeInstanceOf(Date);
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, goal.taskId));
      const notice = inputs.find((input) => input.kind === "goal_child_notice");
      expect(notice).toMatchObject({
        targetAgentId: goal.coordinator.id,
        kind: "goal_child_notice",
        sourceChildTaskId: child.taskId,
      });
      expect(notice?.payload).toContain("Choose the child contract");
      // The goalie reads the numbered choices from the notice itself.
      expect(notice?.payload).toContain("question: The owner must choose the contract");
      expect(notice?.payload).toContain("option 1: Keep the documented contract.");
      expect(notice?.payload).toContain("option 2: Adopt the new contract.");
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses coordinator decisions on a child finding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goalieSession, findingId, ref } = await goalChildWithPendingFinding(db);
      for (const decision of ["fixed", "wont_fix", "needs_decision"] as const) {
        await expect(
          mcpFindingDecision(
            db,
            goalieSession,
            { ref, decision, comment: "Mine to decide?" },
            { commandId: `child-${decision}` },
          ),
        ).rejects.toThrow("apply only to findings on your own goal Plan");
      }
      expect(
        await db.select().from(findingDecisions).where(eq(findingDecisions.findingId, findingId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets the goalie read the numbered options it answers with", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goalieSession, ref } = await goalChildWithPendingFinding(db);
      const body = await readText(db, goalieSession, ref);
      expect(body).toContain("decision_status: pending");
      expect(body).toContain("option 1: Extend rule 1 to the new selection");
      expect(body).toContain("option 2: Keep the current scope.");
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("queues exactly one answer notice for the idle child coordinator and replays nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goalieSession, child, ref } = await goalChildWithPendingFinding(db);
      const input = { ref, decision: "answer" as const, option: 1 };
      await mcpFindingDecision(db, goalieSession, input, { commandId: "goalie-answers" });
      await flushBackgroundWork();

      const queued = await decisionInputs(db, child.taskId);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        notificationId: "finding-decision:goalie-answers",
        targetAgentId: child.coordinator.id,
        kind: "finding_notice",
      });
      expect(queued[0]?.payload).toContain(ref);
      expect(queued[0]?.payload).toContain(
        "The goalie answered: Extend rule 1 to the new selection",
      );
      const transcript = await systemInputs(db, child.taskId);
      expect(transcript).toHaveLength(1);

      await mcpFindingDecision(db, goalieSession, input, { commandId: "goalie-answers" });
      await flushBackgroundWork();
      expect(await decisionInputs(db, child.taskId)).toHaveLength(1);
      expect(await systemInputs(db, child.taskId)).toHaveLength(1);
      expect(await db.select().from(findingDecisions)).toHaveLength(2);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("queues one reject notice and withdraws the pending owner escalation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goalieSession, child, findingId, ref } = await goalChildWithPendingFinding(db);
      // Start from the validator's suggestion so the coordinator's own
      // escalation writes the owner intent.
      await db
        .update(validationFindings)
        .set({ decisionStatus: "suggested", decisionOptions: null })
        .where(eq(validationFindings.id, findingId));
      await decideFinding(db, {
        findingId,
        commandId: "coordinator-escalates",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "needs_decision",
        comment: "Rule 1 needs the owner's word",
        options: ["Extend rule 1.", "Keep rule 1 as approved."],
      });
      expect(await db.select().from(ownerNotificationIntents)).toHaveLength(1);

      await mcpFindingDecision(
        db,
        goalieSession,
        { ref, decision: "reject", comment: "Rule 1 stays as approved" },
        { commandId: "goalie-rejects" },
      );
      await flushBackgroundWork();

      const queued = await decisionInputs(db, child.taskId);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.notificationId).toBe("finding-decision:goalie-rejects");
      expect(queued[0]?.payload).toContain(
        "The goalie rejected the finding: Rule 1 stays as approved",
      );
      const [intent] = await db.select().from(ownerNotificationIntents);
      expect(intent?.consumedAt).not.toBeNull();
      const [finding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, findingId));
      expect(finding).toMatchObject({ status: "closed", closedReason: "rejected" });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the goalie's answer when the child coordinator escalates afterwards", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goalieSession, child, findingId, ref } = await goalChildWithPendingFinding(db);
      await mcpFindingDecision(
        db,
        goalieSession,
        { ref, decision: "answer", option: 1 },
        { commandId: "goalie-answers-first" },
      );
      await flushBackgroundWork();
      const readRoot = async () => {
        const [root] = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, findingId));
        return root;
      };
      const answered = await readRoot();
      expect(answered).toMatchObject({ decision: "answer", decisionStatus: "resolved" });

      await expect(
        decideFinding(db, {
          findingId,
          commandId: "coordinator-escalates-late",
          actor: { kind: "coordinator", agentId: child.coordinator.id },
          decision: "needs_decision",
          comment: "Authorize the rule-1 selection changes",
          options: ["Authorize it.", "Do not authorize it."],
        }),
      ).rejects.toThrow("already has an owner decision (answer by goalie)");
      expect(await readRoot()).toEqual(answered);
      expect(await db.select().from(ownerNotificationIntents)).toHaveLength(0);
      expect(await decisionInputs(db, child.taskId)).toHaveLength(1);

      await decideFinding(db, {
        findingId,
        commandId: "coordinator-fixed-after-approval",
        actor: { kind: "coordinator", agentId: child.coordinator.id },
        decision: "fixed",
      });
      expect(await readRoot()).toMatchObject({
        decision: "answer",
        decisionStatus: "resolved",
        authorizedChange: "Extend rule 1 to the new selection",
      });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["answer", "reject"] as const)(
    "refuses goalie %s on a user-managed child without writing",
    async (decision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { child, goalieSession, findingId, ref } = await goalChildWithPendingFinding(db);
        await updateTaskPolicy(db, child.taskId, { userManaged: true });
        const before = await db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, findingId));
        const decisionsBefore = await db.select().from(findingDecisions);
        await expect(
          mcpFindingDecision(
            db,
            goalieSession,
            { ref, decision, ...(decision === "answer" ? { option: 1 } : { comment: "Reject" }) },
            { commandId: `forbidden-${decision}` },
          ),
        ).rejects.toThrow("user-managed child: finding decisions belong to members");
        await expect(
          decideFinding(db, {
            findingId,
            commandId: `forbidden-direct-${decision}`,
            actor: { kind: "goalie", agentId: goalieSession.agentId },
            decision,
            ...(decision === "answer" ? { authorizedChange: "Forbidden answer" } : {}),
          }),
        ).rejects.toThrow("user-managed child: finding decisions belong to members");
        expect(
          await db.select().from(validationFindings).where(eq(validationFindings.id, findingId)),
        ).toEqual(before);
        expect(await db.select().from(findingDecisions)).toEqual(decisionsBefore);
        expect(await decisionInputs(db, child.taskId)).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["answer", "reject"] as const)(
    "refuses goalie %s based on a user-managed carried recipient",
    async (decision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedReplacementCarryScenario(db);
        await updateTaskPolicy(db, fixture.replacement.taskId, { userManaged: true });
        const findingId = fixture.findings.fix.findingId;
        const [owner] = await db
          .select({ number: validations.number, position: validationFindings.position })
          .from(validationFindings)
          .innerJoin(validations, eq(validations.id, validationFindings.validationId))
          .where(eq(validationFindings.id, findingId));
        if (!owner) throw new Error("finding missing");
        const ref = formatValidationFindingRef(
          fixture.goal.projectSlug,
          owner.number,
          owner.position + 1,
        );
        const before = await db.select().from(findingDecisions);
        await expect(
          mcpFindingDecision(
            db,
            fixture.goalieSession,
            {
              ref,
              decision,
              ...(decision === "answer" ? { answer: "Chosen answer" } : { comment: "Reject" }),
            },
            { commandId: `forbidden-carried-${decision}` },
          ),
        ).rejects.toThrow("user-managed child: finding decisions belong to members");
        await expect(
          decideFinding(db, {
            findingId,
            commandId: `forbidden-direct-carried-${decision}`,
            actor: { kind: "goalie", agentId: fixture.goalieSession.agentId },
            decision,
            ...(decision === "answer" ? { authorizedChange: "Forbidden carried answer" } : {}),
          }),
        ).rejects.toThrow("user-managed child: finding decisions belong to members");
        expect(await db.select().from(findingDecisions)).toEqual(before);
        expect(await decisionInputs(db, fixture.replacement.taskId)).toEqual([]);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("sends a carried finding's rejection to the replacement coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      const findingId = fixture.findings.fix.findingId;
      const [owner] = await db
        .select({ number: validations.number, position: validationFindings.position })
        .from(validationFindings)
        .innerJoin(validations, eq(validations.id, validationFindings.validationId))
        .where(eq(validationFindings.id, findingId));
      if (!owner) throw new Error("carried finding validation missing");
      const ref = formatValidationFindingRef(
        fixture.goal.projectSlug,
        owner.number,
        owner.position + 1,
      );

      await mcpFindingDecision(
        db,
        fixture.goalieSession,
        { ref, decision: "reject", comment: "The replacement keeps the current parser" },
        { commandId: "goalie-rejects-carried" },
      );
      await flushBackgroundWork();

      const notices = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, "finding-decision:goalie-rejects-carried"));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        taskId: fixture.replacement.taskId,
        targetAgentId: fixture.replacement.coordinator.id,
      });
      expect(notices[0]?.payload).toContain(
        "The goalie rejected the finding: The replacement keeps the current parser",
      );
      const [finding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, findingId));
      expect(finding).toMatchObject({
        status: "closed",
        closedReason: "rejected",
        carriedToTaskId: fixture.replacement.taskId,
      });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});
