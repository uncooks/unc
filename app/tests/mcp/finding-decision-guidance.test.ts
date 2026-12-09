import type { WebSocket } from "ws";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { taskEntityChangeFrameSchema } from "@/lib/task-entity-frame";
/* eslint-disable @typescript-eslint/no-restricted-types -- MCP capture server callback erasure */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodType } from "zod";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import {
  findingDecisions,
  tasks,
  todos,
  users,
  validations,
  validationFindings,
} from "@/server/db/schema";
import { gateToolDiagrams } from "@/server/mcp/diagram-gate";
import { reportFinding } from "@/server/engine/findings";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import { registerGoalieTools } from "@/server/mcp/tools/goalie";
import { registerAskUserTool } from "@/server/mcp/tools/ask-user";
import { registerValidatorTools } from "@/server/mcp/tools/validator";
import { okJson, type RunTool, type RunMutationTool } from "@/server/mcp/register-tools";
import { buildMcpSession, makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import copy from "../fixtures/finding-decision-copy.json";

type Handler = (
  input: object,
  extra: { requestId: string },
) => Promise<{
  content: { type: string; text?: string }[];
}>;
function capture() {
  const entries = new Map<
    string,
    { description: string; inputSchema: Record<string, ZodType>; handler: Handler }
  >();
  const server = {
    registerTool(
      name: string,
      meta: { description: string; inputSchema: Record<string, ZodType> },
      handler: Handler,
    ) {
      entries.set(name, { ...meta, handler });
    },
  } as unknown as McpServer;
  return { server, entries };
}

describe("finding decision tools", () => {
  it("describes one response path for every role and leaves unrelated questions available", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "working",
      });
      const session = buildMcpSession(scaffold, "coordinator");
      const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as never);
      const runMutation: RunMutationTool = async (_name, _input, fn, options) => {
        const committed = await fn(db);
        await options?.postCommit?.(db);
        return okJson(committed as never);
      };
      const coordinator = capture();
      await registerCoordinatorTools(coordinator.server, db, session, runTool, runMutation);
      expect(coordinator.entries.get("finding_decision")?.description).toBe(copy.coordinatorTool);
      expect(coordinator.entries.get("finding_decision")?.inputSchema.comment?.description).toBe(
        copy.comment,
      );
      expect(coordinator.entries.get("ask_user")?.description).toBe(copy.askUserTool);
      const goalie = capture();
      registerGoalieTools(goalie.server, { ...session, isGoalie: true }, runMutation);
      expect(goalie.entries.get("finding_decision")?.description).toBe(copy.goalieTool);
      registerAskUserTool(goalie.server, { ...session, isGoalie: true }, runMutation);
      expect(goalie.entries.get("ask_user")?.description).toBe(copy.goalieAskUserTool);
      const goalChild = capture();
      registerAskUserTool(
        goalChild.server,
        { ...session, isGoalie: false, goalEscalationTaskId: "goal" },
        runMutation,
      );
      expect(goalChild.entries.get("ask_user")?.description).toBe(
        copy.askUserTool.replace(
          " To ask for access to documents, use request_document_access.",
          "",
        ),
      );
      const validator = capture();
      registerValidatorTools(validator.server, db, session, runTool, runMutation);
      expect(validator.entries.get("report_finding")?.description).toBe(copy.validatorTool);
      expect(validator.entries.get("report_finding")?.inputSchema.needs_decision?.description).toBe(
        copy.needsDecision,
      );

      if (!scaffold.worker) throw new Error("worker fixture missing");
      await makeWorkerValidator(db, scaffold.workerRoleId);
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        number: 91005,
        kind: "result",
        status: "running",
        validatorAgentId: scaffold.worker.id,
      });
      const finding = await reportFinding(db, {
        validationId,
        callerAgentId: scaffold.worker.id,
        commandId: "report",
        title: "New scope",
        detail: "Proposal",
        severity: "MINOR",
      });
      // Escalation waits for the pass to settle.
      await db
        .update(validations)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(validations.id, validationId));
      const findingRef = `unc://${scaffold.projectSlug}/validation/91005/1`;
      const findingTool = coordinator.entries.get("finding_decision");
      if (!findingTool) throw new Error("finding tool missing");
      const gated = capture();
      await registerCoordinatorTools(
        gateToolDiagrams(gated.server),
        db,
        session,
        runTool,
        runMutation,
      );
      await expect(
        gated.entries.get("finding_decision")?.handler(
          {
            ref: findingRef,
            decision: "wont_fix",
            comment: "Out of scope:\n\n```mermaid\nflowchart TD\n  A -->\n```",
          },
          { requestId: "broken-diagram" },
        ),
      ).rejects.toThrow("`comment` has mermaid diagrams that do not parse");
      expect(await db.select().from(findingDecisions)).toEqual([]);
      const boundary = productionTaskEntityMutationBoundary(db);
      await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, scaffold.taskId)),
        scaffold.taskId,
      );
      const [before] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, scaffold.taskId));
      const frames: string[] = [];
      const socket = {
        readyState: 1,
        send: (data: string) => {
          frames.push(data);
        },
      } as unknown as WebSocket;
      registerUiTaskSubscriber(scaffold.taskId, socket, "verbose", {
        membershipId: scaffold.membershipId,
        accountId: scaffold.accountId,
        userId: scaffold.userId,
        projectId: scaffold.projectId,
      });
      const result = await findingTool.handler(
        {
          ref: findingRef,
          decision: "needs_decision",
          comment: "Authorize the change?",
          options: ["Make the change.", "Keep the current scope."],
        },
        { requestId: "scope" },
      );
      const [after] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, scaffold.taskId));
      expect(after?.version).toBeGreaterThan(before?.version ?? 0);
      const published = frames.flatMap((text) => {
        const frame = taskEntityChangeFrameSchema.safeParse(JSON.parse(text));
        return frame.success ? [frame.data] : [];
      });
      expect(published).toHaveLength(1);
      expect(published[0]?.lazySlices).toEqual(
        expect.arrayContaining(["findings", "validation", "validationTargets"]),
      );
      expect(published[0]?.toVersion).toBe(after?.version);
      expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
        _brand: "__unc_with_meta__",
        data: { ref: findingRef, decision: "needs_decision", guidance: copy.successGuidance },
        meta: { entityRef: { kind: "validation", validationId } },
      });
      expect(await db.select().from(todos).where(eq(todos.taskId, scaffold.taskId))).toHaveLength(
        0,
      );
      const [user] = await db.select().from(users).where(eq(users.id, scaffold.userId));
      if (!user) throw new Error("user fixture missing");
      const ask = coordinator.entries.get("ask_user");
      if (!ask) throw new Error("ask_user missing");
      await ask.handler(
        {
          user: `user_${user.name}`,
          questions: [{ content: "Which unrelated environment should I use?" }],
        },
        { requestId: "unrelated" },
      );
      expect(await db.select().from(todos).where(eq(todos.taskId, scaffold.taskId))).toEqual([
        expect.objectContaining({
          kind: "question",
          content: "Which unrelated environment should I use?",
        }),
      ]);
      expect(
        await db.select().from(validationFindings).where(eq(validationFindings.id, finding.id)),
      ).toEqual([expect.objectContaining({ decisionStatus: "pending" })]);
    } finally {
      resetUiHubForTests();
      await destroyTestDatabase(pglite);
    }
  });
});
