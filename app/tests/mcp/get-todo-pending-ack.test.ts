import { readCoordinationText } from "../helpers/mcp-text";
import { materializationOf, renderMaterialization } from "../helpers/runtime-materialization";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  pendingInputCancellations,
  todos,
  runtimes,
} from "@/server/db/schema";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { sweepPendingInputCancellations } from "@/server/engine/pending-input-cancellations";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/commands", { spy: true });
import { acceptRuntimeCommand, checkedRuntimeCommandMock } from "../helpers/runtime-command-mocks";

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockImplementation(checkedRuntimeCommandMock(acceptRuntimeCommand));
  process.env.VITEST = "true";
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean };
}

let requestId = 0;

async function callTool(
  token: string,
  toolName: string,
  args: Record<string, string | number | boolean> = {},
): Promise<McpToolResponse> {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(["assign", "ask_agent"].includes(toolName) ? { "x-unc-client": "workers" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++requestId,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return response.json() as Promise<McpToolResponse>;
}

function getText(body: McpToolResponse): string {
  return body.result?.content[0]?.text ?? "";
}

describe("get_todo pending-input acknowledgement", () => {
  it.each([false, true])(
    "acknowledges a claimed answer once with summary_only=%s",
    async (summaryOnly) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          coordinatorState: "working",
          workerState: "working",
          taskNumber: 110,
        });
        if (!s.worker) throw new Error("expected worker");
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        const incarnation = crypto.randomUUID();
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: `test:${runtimeId}`,
            activeConnectionSeq: 1,
            connectionLeaseAt: new Date(),
          })
          .where(eq(runtimes.id, runtimeId));
        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: incarnation })
          .where(eq(agents.id, s.coordinator.id));
        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(110),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const todoId = ulid();
        await db.insert(todos).values({
          id: todoId,
          taskId: s.taskId,
          seq: 1,
          content: "Which version?",
          kind: "question",
          targetType: "agent",
          targetAgentId: s.worker.id,
          createdByAgentId: s.coordinator.id,
          completed: true,
          completedAt: new Date(),
          resolution: "Use v4.2",
        });
        const deliveryAttemptId = crypto.randomUUID();
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          kind: "question_answered",
          refId: todoId,
          payload: "Use v4.2",
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: incarnation,
        });
        for (let i = 0; i < 2; i++) {
          const read = await callTool(token, "get_todo", { id: 1, summary_only: summaryOnly });
          expect(read.result?.isError).not.toBe(true);
          expect(getText(read)).toContain("completed: true");
        }
        expect(await db.select().from(pendingAgentInputs)).toEqual([]);
        const cancellations = await db.select().from(pendingInputCancellations);
        expect(cancellations).toHaveLength(1);
        expect(cancellations[0]).toMatchObject({
          agentId: s.coordinator.id,
          runtimeId,
          deliveryAttemptId,
          spawnIncarnationId: incarnation,
        });
        vi.mocked(sendRuntimeCommand).mockClear();
        await sweepPendingInputCancellations(db, {
          runtimeId,
          authority: sessionAuthority(runtimeId, `test:${runtimeId}`, 1),
        });
        const cancels = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter((call) => call[1].type === "CancelQueuedInput");
        expect(cancels).toHaveLength(1);
        expect(cancels[0]?.[1]).toEqual({
          type: "CancelQueuedInput",
          agentId: String(s.coordinator.id),
          deliveryAttemptId,
          spawnIncarnationId: incarnation,
        });
        expect(await db.select().from(pendingInputCancellations)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("clears only queued todo inputs addressed to the reader", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 110,
        taskSlug: "task-110",
        coordinatorState: "working",
        workerState: "working",
      });
      if (!s.worker) throw new Error("expected worker");
      const worker = s.worker;
      const runtime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));

      const coordinatorToken = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(110),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const workerToken = await signMcpJwt(
        {
          sub: s.worker.wireName,
          task: formatTaskSessionClaimForTest(110),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // Another agent's read must not clear the target's queued directive.
      // The target's full read clears only the matching question, preserving a
      // semantically different pending row that happens to share its ref id.
      const asked = await callTool(coordinatorToken, "ask_agent", {
        agent_id: s.worker.wireName,
        content: "Which version should we use?",
      });
      const questionSeq = (readCoordinationText(getText(asked)) as { id: number }).id;
      const [question] = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, s.taskId), eq(todos.seq, questionSeq)))
        .limit(1);
      if (!question) throw new Error("expected question todo");
      const expectDuplicateRejected = async () => {
        const duplicate = await callTool(coordinatorToken, "ask_agent", {
          agent_id: worker.wireName,
          content: "Any update?",
        });
        expect(duplicate.result?.isError).toBe(true);
        expect((readCoordinationText(getText(duplicate)) as { error: string }).error).toBe(
          `You already have an outstanding question for this colleague: todo #${questionSeq}. Continue independent work or end your turn; their response will be delivered when ready.`,
        );
        const matching = await db
          .select()
          .from(todos)
          .where(
            and(
              eq(todos.taskId, s.taskId),
              eq(todos.createdByAgentId, s.coordinator.id),
              eq(todos.targetAgentId, worker.id),
              eq(todos.kind, "question"),
            ),
          );
        expect(matching).toHaveLength(1);
      };
      await expectDuplicateRejected();

      // A different recipient and a different caller have independent question slots.
      const [workerRow] = await db.select().from(agents).where(eq(agents.id, worker.id));
      if (!workerRow) throw new Error("expected worker row");
      const [peer] = await db
        .insert(agents)
        .values({
          taskId: s.taskId,
          roleId: s.workerRoleId,
          wireName: "peer",
          agentConfig: workerRow.agentConfig,
          worktreePath: "/w3",
          branchName: "b3",
          instanceIndex: 2,
          state: "working",
        })
        .returning();
      if (!peer) throw new Error("expected peer");
      const otherRecipient = await callTool(coordinatorToken, "ask_agent", {
        agent_id: peer.wireName,
        content: "Can you check independently?",
      });
      expect(otherRecipient.result?.isError).not.toBe(true);
      const otherCaller = await callTool(workerToken, "ask_agent", {
        agent_id: peer.wireName,
        content: "Which file?",
      });
      expect(otherCaller.result?.isError).not.toBe(true);

      const independentAssignment = await callTool(coordinatorToken, "assign", {
        agent_id: s.worker.wireName,
        content: "Independent assignment",
      });
      expect(independentAssignment.result?.isError, getText(independentAssignment)).not.toBe(true);
      const assignmentId = (readCoordinationText(getText(independentAssignment)) as { id: number })
        .id;
      const finished = await callTool(workerToken, "finish_assignment", {
        id: assignmentId,
        outcome: "Checked",
      });
      expect(finished.result?.isError).not.toBe(true);
      const blocker = await callTool(workerToken, "raise_blocker", { content: "Need a decision" });
      const blockerId = (readCoordinationText(getText(blocker)) as { id: number }).id;
      const resolved = await callTool(coordinatorToken, "resolve_blocker", {
        id: blockerId,
        resolution: "Proceed",
      });
      expect(resolved.result?.isError).not.toBe(true);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.worker.id,
        payload: "unrelated cascade notice",
        kind: "blocker_cascade_ready",
        refId: question.id,
      });

      await callTool(coordinatorToken, "get_todo", { id: questionSeq });
      let queued = await db
        .select({ kind: pendingAgentInputs.kind })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.worker.id),
            eq(pendingAgentInputs.refId, question.id),
          ),
        );
      expect(queued.map((row) => row.kind).sort()).toEqual(["blocker_cascade_ready", "question"]);

      const workerRead = getText(await callTool(workerToken, "get_todo", { id: questionSeq }));
      expect(workerRead).toContain("Which version should we use?");
      queued = await db
        .select({ kind: pendingAgentInputs.kind })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.worker.id),
            eq(pendingAgentInputs.refId, question.id),
          ),
        );
      expect(queued.map((row) => row.kind)).toEqual(["blocker_cascade_ready"]);

      // The same completed-todo read acknowledges the queued answer generated
      // by the real answer_question path.
      await callTool(workerToken, "answer_question", {
        id: questionSeq,
        answer: "Use v4.2",
      });
      const answerBeforeRead = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
            eq(pendingAgentInputs.kind, "question_answered"),
            eq(pendingAgentInputs.refId, question.id),
          ),
        );
      expect(answerBeforeRead).toHaveLength(1);
      await expectDuplicateRejected();
      const pendingAnswer = answerBeforeRead[0];
      if (!pendingAnswer) throw new Error("expected pending answer");
      // Delivery alone is not consumption.
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: crypto.randomUUID(),
          sentSpawnIncarnationId: crypto.randomUUID(),
        })
        .where(eq(pendingAgentInputs.id, pendingAnswer.id));
      await expectDuplicateRejected();
      // Reading as the recipient does not consume the caller's answer.
      await callTool(workerToken, "get_todo", { id: questionSeq });
      await expectDuplicateRejected();

      const answerRead = getText(await callTool(coordinatorToken, "get_todo", { id: questionSeq }));
      expect(answerRead).toContain("resolution:\nUse v4.2");
      const answerAfterRead = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
            eq(pendingAgentInputs.kind, "question_answered"),
            eq(pendingAgentInputs.refId, question.id),
          ),
        );
      expect(answerAfterRead).toHaveLength(0);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "unrelated",
        kind: "blocker_cascade_ready",
        refId: question.id,
      });
      const nextQuestion = await callTool(coordinatorToken, "ask_agent", {
        agent_id: s.worker.wireName,
        content: "Now the next question",
      });
      expect(nextQuestion.result?.isError).not.toBe(true);

      // summary_only also acknowledges a directive whose body the target
      // already holds.
      const assigned = await callTool(coordinatorToken, "assign", {
        agent_id: s.worker.wireName,
        content: "Check the release notes",
      });
      const assignmentSeq = (readCoordinationText(getText(assigned)) as { id: number }).id;
      const [assignment] = await db
        .select({ id: todos.id })
        .from(todos)
        .where(and(eq(todos.taskId, s.taskId), eq(todos.seq, assignmentSeq)))
        .limit(1);
      if (!assignment) throw new Error("expected assignment todo");

      const assignmentPoll = getText(
        await callTool(workerToken, "get_todo", { id: assignmentSeq, summary_only: true }),
      );
      expect(assignmentPoll).toMatch(/^completed: false$/m);
      const assignmentPending = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.worker.id),
            eq(pendingAgentInputs.kind, "assignment"),
            eq(pendingAgentInputs.refId, assignment.id),
          ),
        );
      expect(assignmentPending).toHaveLength(0);

      // Validation results may target the current coordinator after their
      // original creator was deleted. The pending row's target, not creator
      // identity, determines whether this completed response is cleared.
      const fallbackTodoId = ulid();
      const fallbackSeq = assignmentSeq + 1;
      await db.insert(todos).values({
        id: fallbackTodoId,
        taskId: s.taskId,
        seq: fallbackSeq,
        content: "Review the implementation",
        completed: true,
        completedAt: new Date(),
        resolution: "No findings",
        createdByAgentId: null,
        kind: "question",
        targetType: "agent",
        targetAgentId: s.worker.id,
      });
      await db.insert(pendingAgentInputs).values([
        {
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "validation answer",
          kind: "question_answered",
          refId: fallbackTodoId,
        },
        {
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "unrelated same-ref notice",
          kind: "blocker_cascade_ready",
          refId: fallbackTodoId,
        },
      ]);

      const answerPoll = getText(
        await callTool(coordinatorToken, "get_todo", { id: fallbackSeq, summary_only: true }),
      );
      expect(answerPoll).toContain("resolution:\nNo findings");
      const fallbackPending = await db
        .select({ kind: pendingAgentInputs.kind })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
            eq(pendingAgentInputs.refId, fallbackTodoId),
          ),
        );
      expect(fallbackPending.map((row) => row.kind)).toEqual(["blocker_cascade_ready"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("describes assignment content and long non-self resolutions for the proxy", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 111,
        taskSlug: "task-111",
        coordinatorState: "working",
        workerState: "working",
      });
      if (!s.worker) throw new Error("expected worker");
      const runtime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));
      const workerToken = await signMcpJwt(
        {
          sub: s.worker.wireName,
          task: formatTaskSessionClaimForTest(111),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      await db.insert(todos).values([
        {
          id: ulid(),
          taskId: s.taskId,
          seq: 1,
          content: "Assigned body",
          kind: "assignment",
          targetType: "agent",
          targetAgentId: s.worker.id,
        },
        {
          id: ulid(),
          taskId: s.taskId,
          seq: 2,
          content: "Question body",
          completed: true,
          completedAt: new Date(),
          resolution: "r".repeat(500),
          kind: "question",
          targetType: "agent",
          targetAgentId: s.worker.id,
        },
      ]);

      const assignmentResult = await callTool(workerToken, "get_todo", { id: 1 });
      const assignmentDescriptor = materializationOf(assignmentResult.result ?? {});
      expect(getText(assignmentResult)).toContain("Assigned body");
      expect(assignmentDescriptor.files[0]?.relativePath).toBe(`${s.projectSlug}/todo/111/1.md`);
      expect(renderMaterialization(assignmentDescriptor).files[0]?.content).toBe("Assigned body");
      const answerResult = await callTool(workerToken, "get_todo", { id: 2 });
      expect(getText(answerResult)).toContain("r".repeat(500));
      const descriptor = materializationOf(answerResult.result ?? {});
      expect(descriptor.files[0]?.relativePath).toBe(`${s.projectSlug}/todo/111/2.resolution.md`);
      expect(renderMaterialization(descriptor).files[0]?.content).toBe("r".repeat(500));
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
