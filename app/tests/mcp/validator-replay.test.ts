import { readCoordinationText } from "../helpers/mcp-text";
import { updateTaskPolicy } from "../helpers/fixtures";
import { materializationOf } from "../helpers/runtime-materialization";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  plans,
  todos,
  validationFindings,
  events,
  pendingAgentInputs,
  runtimes,
  taskPlanCycleClaims,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { openRound } from "@/server/engine/validation-rounds";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { completeValidationPass } from "@/server/engine/validation";
import { formatPlanRevisionRef, formatTaskRef, formatTodoRef } from "@/lib/unc-ref";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

interface ResponseBody {
  result?: { isError?: boolean; content?: { text: string }[] };
  error?: { message: string };
}
async function call(
  token: string,
  callId: string,
  name: string,
  args: Record<string, string | number | boolean>,
): Promise<ResponseBody> {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(["ask_agent", "raise_blocker"].includes(name) ? { "x-unc-client": "todos" } : {}),
        "x-unc-mcp-call-id": callId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  return response.json() as Promise<ResponseBody>;
}

const complete = (token: string, callId: string, summary: string) =>
  call(token, callId, "complete_validation", { summary });

describe("validator completion over JSON-RPC", () => {
  it("keeps the same completion command independent across validator task scopes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixtures = [];
      for (const [index, slug] of ["validation-scope-a", "validation-scope-b"].entries()) {
        const task = await scaffoldTask(db, {
          taskNumber: 82_101 + index,
          taskSlug: slug,
        });
        const topology = await createValidatorTopology(db, task, {
          freezeExecution: true,
          count: 1,
        });
        const validator = topology.validators[0];
        if (!validator) throw new Error("missing scoped validator");
        const target = await seedSubmittedResultV2(db, task.taskId);
        const opened = await openRound(db, {
          target: { kind: "result", taskId: task.taskId, ...target },
          requester: { kind: "system", validatorOwnerTaskId: task.taskId },
          passes: [{ assignment: "Review scoped completion identity" }],
        });
        const pass = opened.validations[0];
        if (pass?.status !== "running") throw new Error("missing scoped validation pass");
        fixtures.push({ task, validator, pass });
      }

      for (const { validator, pass } of fixtures) {
        await expect(
          completeValidationPass(db, {
            validationId: pass.validationId,
            todoId: pass.todoId,
            summary: "Scoped validation complete",
            senderAgentId: validator.agent.id,
            senderWire: validator.agent.wireName,
            commandId: "shared-validation-completion",
          }),
        ).resolves.toMatchObject({ validationId: pass.validationId, settled: true });
      }

      expect(
        (await db.select().from(validations))
          .filter((row) => row.completionCommandId === "shared-validation-completion")
          .map((row) => row.completionCommandScopeTaskId)
          .sort(),
      ).toEqual(fixtures.map(({ task }) => task.taskId).sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a lost completion response only for the same invocation and normalized payload", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db);
      const topology = await createValidatorTopology(db, task, { freezeExecution: true, count: 1 });
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("missing reviewer");
      const target = await seedSubmittedResultV2(db, task.taskId);
      const opened = await openRound(db, {
        target: { kind: "result", taskId: task.taskId, ...target },
        requester: { kind: "system", validatorOwnerTaskId: task.taskId },
        passes: [{ assignment: "Review" }],
      });
      const pass = opened.validations[0];
      if (pass?.status !== "running") throw new Error("missing pass");
      const token = await signMcpJwt(
        {
          sub: reviewer.agent.wireName,
          task: formatTaskSessionClaimForTest(task.taskNumber),
          projectId: task.projectId,
          role: "worker",
          executionGeneration: reviewer.agent.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      const first = await complete(token, "lost-response", "  No issues  ");
      expect(first.error).toBeUndefined();
      expect(first.result?.isError, JSON.stringify(first)).not.toBe(true);
      const retry = await complete(token, "lost-response", "No issues");
      expect(retry).toEqual(first);
      expect((await complete(token, "other-call", "No issues")).result?.isError).toBe(true);
      expect((await complete(token, "lost-response", "Changed summary")).result?.isError).toBe(
        true,
      );
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, task.taskId), eq(events.eventType, "ValidationCompleted"))),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation:${pass.validationId}:assignment`),
          ),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `validation-round:${opened.roundId}:settlement`),
          ),
      ).toHaveLength(1);
      const [completedPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, pass.validationId));
      expect(completedPass).toMatchObject({
        completionCommandScopeTaskId: task.taskId,
      });
      expect(typeof completedPass?.completionCommandId).toBe("string");
      expect(typeof completedPass?.completionRequestHash).toBe("string");
      await db
        .update(validations)
        .set({
          completionCommandScopeTaskId: null,
          completionCommandId: null,
          completionRequestHash: null,
        })
        .where(eq(validations.id, pass.validationId));
      expect((await complete(token, "lost-response", "No issues")).result?.isError).toBe(true);
      for (const status of ["cancelled", "errored", "unavailable"] as const) {
        await db.update(validations).set({ status }).where(eq(validations.id, pass.validationId));
        expect((await complete(token, "lost-response", "No issues")).result?.isError).toBe(true);
      }
      expect(
        (await db.select().from(validationRounds).where(eq(validationRounds.id, opened.roundId)))[0]
          ?.status,
      ).toBe("settled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("reads child todos by ref while blocker and colleague routing stays on the owning goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await scaffoldTask(db, { taskNumber: 1, taskSlug: "goal" });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      const child = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        taskNumber: 2,
        taskSlug: "reviewed-child",
      });
      await updateTaskPolicy(db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
      });
      const topology = await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("missing reviewer");
      const runtime = await createTestRuntime(db, {
        accountId: goal.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, reviewer.agent.id));
      const target = await seedSubmittedResultV2(db, child.taskId);
      const opened = await openRound(db, {
        target: { kind: "result", taskId: child.taskId, ...target },
        requester: {
          kind: "goalie",
          validatorOwnerTaskId: goal.taskId,
          requesterTaskId: goal.taskId,
          requestedByAgentId: goal.coordinator.id,
        },
        passes: [{ assignment: "Child review content" }],
      });
      const pass = opened.validations[0];
      if (pass?.status !== "running") throw new Error("missing pass");
      const [assignment] = await db.select().from(todos).where(eq(todos.id, pass.todoId));
      if (!assignment) throw new Error("missing assignment");
      await db.insert(todos).values([
        {
          id: ulid(),
          taskId: goal.taskId,
          seq: assignment.seq,
          content: "Goal todo, not the review",
          kind: "question",
          targetType: "agent",
          targetAgentId: reviewer.agent.id,
        },
        {
          id: ulid(),
          taskId: child.taskId,
          seq: assignment.seq + 1,
          content: "Which storage backend?",
          kind: "question",
          targetType: "user",
          targetUserId: child.userId,
          targetUser: "user_joe",
          completed: true,
          resolution: "Use the object store",
        },
      ]);
      const token = await signMcpJwt(
        {
          sub: reviewer.agent.wireName,
          task: formatTaskSessionClaimForTest(goal.taskNumber),
          projectId: goal.projectId,
          role: "worker",
          executionGeneration: reviewer.agent.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      const task = await call(token, "read-child", "read", {
        ref: formatTaskRef(goal.projectSlug, child.taskNumber),
      });
      expect(task.result?.isError, JSON.stringify(task)).not.toBe(true);
      const childTodoRef = (seq: number) => formatTodoRef(goal.projectSlug, child.taskNumber, seq);
      expect(task.result?.content?.[0]?.text).toContain(childTodoRef(assignment.seq + 1));
      const todo = await call(token, "todo-child", "read", { ref: childTodoRef(assignment.seq) });
      expect(todo.result?.isError, JSON.stringify(todo)).not.toBe(true);
      expect(todo.result?.content?.[0]?.text).toContain("Child review content");
      expect(todo.result?.content?.[0]?.text).not.toContain("Goal todo");
      // User decisions are the reviewed task's answered question todos.
      const decision = await call(token, "decision-child", "read", {
        ref: childTodoRef(assignment.seq + 1),
      });
      expect(decision.result?.isError, JSON.stringify(decision)).not.toBe(true);
      expect(decision.result?.content?.[0]?.text).toContain("Which storage backend?");
      expect(decision.result?.content?.[0]?.text).toContain("Use the object store");
      const question = await call(token, "goal-question", "ask_agent", {
        agent_id: goal.coordinator.wireName,
        content: "Goal colleague question",
      });
      expect(question.result?.isError, JSON.stringify(question)).not.toBe(true);
      const blocker = await call(token, "goal-blocker", "raise_blocker", {
        content: "Goal reviewer blocked",
      });
      expect(blocker.result?.isError, JSON.stringify(blocker)).not.toBe(true);
      const owned = await db
        .select()
        .from(todos)
        .where(eq(todos.createdByAgentId, reviewer.agent.id));
      expect(owned).toHaveLength(2);
      expect(owned.every((row) => row.taskId === goal.taskId)).toBe(true);
      expect(owned.find((row) => row.content === "Goal colleague question")?.targetAgentId).toBe(
        goal.coordinator.id,
      );
      // A newer terminal row naming the validator does not shadow its running pass.
      const [active] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, pass.validationId));
      if (!active) throw new Error("missing validation");
      const terminalId = ulid();
      const serial = await db.transaction((tx) =>
        allocateTaskOwnedProjectSerial(tx, child.taskId, "validation"),
      );
      await db.insert(validations).values({
        ...active,
        id: terminalId,
        number: serial.number,
        status: "cancelled",
        commandId: "terminal-latest",
        reservedRuntimeId: null,
        completedAt: new Date(),
      });
      const kept = await call(token, "late-report", "report_finding", {
        severity: "MAJOR",
        title: "Late",
        detail: "Lands on the running review",
      });
      expect(kept.result?.isError, JSON.stringify(kept)).not.toBe(true);
      expect(
        (await db.select().from(validationFindings)).map((finding) => finding.validationId),
      ).toEqual([pass.validationId]);
      // Latest-at-arrival does bind a new call to a newer running assignment.
      await db
        .update(validations)
        .set({ status: "cancelled", reservedRuntimeId: null })
        .where(eq(validations.id, pass.validationId));
      await db
        .update(validations)
        .set({ status: "running", completedAt: null })
        .where(eq(validations.id, terminalId));
      const reported = await call(token, "new-report", "report_finding", {
        severity: "MINOR",
        title: "Current",
        detail: "Latest at arrival",
      });
      expect(reported.result?.isError, JSON.stringify(reported)).not.toBe(true);
      expect(
        (await db.select().from(validationFindings)).find((finding) => finding.title === "Current")
          ?.validationId,
      ).toBe(terminalId);
      expect(
        (await complete(token, "goal-complete-old", "First child done")).result?.isError,
      ).not.toBe(true);
      const other = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        taskNumber: 3,
        taskSlug: "next-child",
      });
      await updateTaskPolicy(db, other.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
      });
      const nextTarget = await seedSubmittedResultV2(db, other.taskId);
      // The next round births a fresh instance; an asleep runtime is placeable.
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtime.runtimeId));
      const next = await openRound(db, {
        target: { kind: "result", taskId: other.taskId, ...nextTarget },
        requester: {
          kind: "goalie",
          validatorOwnerTaskId: goal.taskId,
          requesterTaskId: goal.taskId,
          requestedByAgentId: goal.coordinator.id,
        },
        passes: [{ assignment: "Next child" }],
      });
      // A retried completion replays its own result and leaves the next pass alone.
      const retry = await complete(token, "goal-complete-old", "First child done");
      expect(retry.result?.isError, JSON.stringify(retry)).not.toBe(true);
      expect(
        (
          readCoordinationText(retry.result?.content?.[0]?.text ?? "{}") as {
            validationId?: string;
          }
        ).validationId,
      ).toBe(terminalId);
      expect(
        (
          await db
            .select()
            .from(validations)
            .where(eq(validations.id, next.validations[0]?.validationId ?? ""))
        )[0]?.status,
      ).toBe("running");
      const [nextValidator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, next.validations[0]?.validatorAgentId ?? -1));
      if (!nextValidator) throw new Error("missing next validator");
      expect(nextValidator.id).not.toBe(reviewer.agent.id);
      expect(nextValidator).toMatchObject({ taskId: goal.taskId, roleId: reviewer.roleId });
      const nextToken = await signMcpJwt(
        {
          sub: nextValidator.wireName,
          task: formatTaskSessionClaimForTest(goal.taskNumber),
          projectId: goal.projectId,
          role: "worker",
          executionGeneration: nextValidator.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      expect(
        (await complete(nextToken, "goal-complete-new", "Next child done")).result?.isError,
      ).not.toBe(true);

      expect(
        (await db.select().from(agents).where(eq(agents.id, reviewer.agent.id)))[0]?.taskId,
      ).toBe(goal.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("reads the exact assigned Plan revision and refuses reports after that revision is superseded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, { taskStatus: "planning", requirePlanApproval: true });
      const submitted = await mcpSubmitPlan(
        db,
        buildMcpSession(task, "coordinator", { requirePlanApproval: true }),
        "Assigned Plan body",
        { commandId: "plan", currentPlanId: null },
      );
      const topology = await createValidatorTopology(db, task, { freezeExecution: true, count: 1 });
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("missing reviewer");
      const runtime = await createTestRuntime(db, {
        accountId: task.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, reviewer.agent.id));
      await openRound(db, {
        target: { kind: "plan", taskId: task.taskId, planId: submitted.planId },
        requester: { kind: "system", validatorOwnerTaskId: task.taskId },
        passes: [{ assignment: "Review exact Plan" }],
      });
      const [original] = await db.select().from(plans).where(eq(plans.id, submitted.planId));
      if (!original) throw new Error("missing original plan");
      await db.update(plans).set({ isCurrent: false }).where(eq(plans.id, original.id));
      await db.insert(plans).values({
        id: ulid(),
        taskId: task.taskId,
        cycle: original.cycle,
        revision: original.revision + 1,
        isCurrent: true,
        approvalStatus: "pending",
        content: "Replacement Plan body",
      });
      const [claim] = await db
        .select()
        .from(taskPlanCycleClaims)
        .where(eq(taskPlanCycleClaims.taskId, task.taskId));
      if (!claim) throw new Error("missing Plan claim");
      const token = await signMcpJwt(
        {
          sub: reviewer.agent.wireName,
          task: formatTaskSessionClaimForTest(task.taskNumber),
          projectId: task.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const assigned = await call(token, "get-assigned-plan", "read", {
        ref: formatPlanRevisionRef(task.projectSlug, claim.number, original.revision),
      });
      expect(assigned.result?.isError).not.toBe(true);
      expect(assigned.result?.content?.[0]?.text).toContain("Assigned Plan body");
      expect(materializationOf(assigned.result ?? {}).files[0]?.relativePath).toBe(
        `${task.projectSlug}/plan/${String(claim.number)}-${String(original.revision)}.md`,
      );
      const explicit = await call(token, "get-explicit-plan", "read", {
        ref: formatPlanRevisionRef(task.projectSlug, claim.number, original.revision + 1),
      });
      expect(explicit.result?.isError).not.toBe(true);
      expect(explicit.result?.content?.[0]?.text).toContain("Replacement Plan body");
      expect(materializationOf(explicit.result ?? {}).files[0]?.relativePath).toBe(
        `${task.projectSlug}/plan/${String(claim.number)}-${String(original.revision + 1)}.md`,
      );
      expect(
        (
          await call(token, "stale-plan-report", "report_finding", {
            severity: "MAJOR",
            title: "Stale",
            detail: "Superseded target",
          })
        ).result?.isError,
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
