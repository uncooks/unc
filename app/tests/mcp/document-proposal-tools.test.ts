import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { buildMcpSession } from "../helpers/fixtures";
import { tasks } from "@/server/db/schema";
import { formatDocumentProposalRef } from "@/lib/unc-ref";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import {
  updateDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { updateTaskPolicy } from "../helpers/fixtures";
import { docClientHeaders } from "../helpers/document-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import type { JsonValue } from "@/lib/json-value";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { dedupeTaskOutcomeToolCalls } from "@/lib/chat-transcript-groups";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import {
  activateDocumentToolNavigation,
  documentToolNavigation,
} from "@/lib/transcript-entity-navigation";
import { documentProposals, documents, events, userApiTokens } from "@/server/db/schema";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { resolveBrowserDocumentProposalContext } from "@/server/engine/document-diff-reads";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { generatePat } from "@/server/mcp/pat";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpResponse {
  result?: { content?: { type: string; text: string }[]; isError?: boolean };
}

async function callTool(input: {
  token: string;
  name: "create_document" | "update_document";
  args: Record<string, JsonValue>;
  requestId: number;
  invocationId?: string;
}): Promise<McpResponse> {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${input.token}`,
        "mcp-protocol-version": "2024-11-05",
        ...docClientHeaders(input.name),
        ...(input.invocationId
          ? {
              "x-unc-client": "doc",
              "x-unc-mcp-call-id": `doc:${input.invocationId}`,
            }
          : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: input.requestId,
        method: "tools/call",
        params: { name: input.name, arguments: input.args },
      }),
    }),
  );
  return response.json() as Promise<McpResponse>;
}

function payload(response: McpResponse): { result_ref: string } {
  expect(response.result?.isError).not.toBe(true);
  const value = JSON.parse(response.result?.content?.[0]?.text ?? "{}") as Record<
    string,
    JsonValue
  >;
  expect(Object.keys(value)).toEqual(["result_ref"]);
  expect(typeof value.result_ref).toBe("string");
  return value as { result_ref: string };
}

function errorText(response: McpResponse): string {
  expect(response.result?.isError).toBe(true);
  return response.result?.content?.[0]?.text ?? "";
}

describe("registered document proposal tools", () => {
  it("keeps a cross-project proposal update on its exact owning ref through the verbose tool row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const actor = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2228,
        taskSlug: "proposal-cross-project-actor",
        coordinatorState: "working",
      });
      const owner = await scaffoldTask(db, {
        withWorker: false,
        accountId: actor.accountId,
        userId: actor.userId,
        taskNumber: 2229,
        taskSlug: "proposal-cross-project-owner",
        coordinatorState: "working",
      });
      const token = await signMcpJwt(
        {
          sub: actor.coordinator.wireName,
          task: formatTaskSessionClaimForTest(actor.taskNumber),
          projectId: actor.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const actorCreated = payload(
        await callTool({
          token,
          name: "create_document",
          args: {
            title: "Acting project document one",
            body: "P1 body.",
            rationale: "Reserve the colliding P1 document sequence.",
          },
          requestId: 20,
        }),
      );
      expect(parseDocumentTaskRefSource(actorCreated.result_ref)).toMatchObject({
        projectSlug: actor.projectSlug,
        documentSequence: 1,
      });

      const owned = await createDocumentAsHuman(
        db,
        { projectId: owner.projectId, userId: actor.userId },
        {
          placement: "task",
          taskId: owner.taskId,
          title: "Owning project document one",
          kind: "general",
          body: "P2 base.",
          rationale: "Create the attached P2 document.",
        },
      );
      expect(parseDocumentTaskRefSource(owned.resultRef)).toMatchObject({
        projectSlug: owner.projectSlug,
        documentSequence: 1,
      });
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: owner.projectId, userId: actor.userId },
        {
          documentId: owned.id,
          taskId: actor.taskId,
          revisionId: owned.revision.id,
          role: "dependency",
          agentAccess: "edit",
        },
      );

      const firstUpdate = payload(
        await callTool({
          token,
          name: "update_document",
          args: {
            ref: owned.resultRef,
            body: "P2 proposal one.",
            rationale: "Propose the attached document edit.",
          },
          requestId: 21,
        }),
      );
      const secondUpdate = payload(
        await callTool({
          token,
          name: "update_document",
          args: {
            ref: firstUpdate.result_ref,
            body: "P2 proposal two.",
            rationale: "Revise the exact attached document proposal.",
          },
          requestId: 22,
        }),
      );
      expect(parseDocumentTaskRefSource(secondUpdate.result_ref)).toMatchObject({
        kind: "documentProposal",
        projectSlug: owner.projectSlug,
        documentSequence: 1,
        proposal: 2,
      });

      const taskEvents = await db
        .select()
        .from(events)
        .where(eq(events.taskId, actor.taskId))
        .orderBy(asc(events.id));
      expect(taskEvents.filter((row) => row.eventType === "DocumentUpdated")).toEqual([]);
      const toolRows = taskEvents.filter((row) => row.eventType === "McpToolCall");
      expect(toolRows).toHaveLength(3);
      expect(toolRows[0]?.payload).toMatchObject({
        type: "McpToolCall",
        tool: "create_document",
        entityRef: {
          kind: "document",
          documentSeq: 1,
          sourceRef: actorCreated.result_ref,
        },
      });
      expect(toolRows[2]?.payload).toMatchObject({
        type: "McpToolCall",
        tool: "update_document",
        entityRef: {
          kind: "document",
          documentSeq: 1,
          sourceRef: secondUpdate.result_ref,
        },
      });

      const persisted = toolRows[2];
      if (!persisted) throw new Error("persisted update tool row missing");
      const wire = uiEventWireFromRow(persisted);
      expect(wire.payload).toMatchObject({
        type: "McpToolCall",
        entityRef: { sourceRef: secondUpdate.result_ref },
      });
      const projected = mapUiEventWireToTranscriptEvent(wire);
      if (projected?.kind !== "tool" || projected.entityRef?.kind !== "document") {
        throw new Error("document tool row did not project");
      }
      expect(dedupeTaskOutcomeToolCalls([projected])).toEqual([projected]);
      expect(
        isVisibleAtVerbosity({ eventType: "McpToolCall", tool: projected.tool }, "verbose"),
      ).toBe(true);

      const navigation = documentToolNavigation(
        projected.entityRef,
        actor.projectId,
        actor.taskId,
        new Map([
          [actor.projectId, { accountSlug: "shared-account", projectSlug: actor.projectSlug }],
          [owner.projectId, { accountSlug: "shared-account", projectSlug: owner.projectSlug }],
        ]),
      );
      expect(navigation).toEqual({
        kind: "proposal",
        proposalRef: secondUpdate.result_ref,
        contextProjectId: actor.projectId,
      });
      if (!navigation) throw new Error("proposal navigation missing");
      const openProposal = vi.fn();
      await activateDocumentToolNavigation(navigation, {
        resolveProposalContext: (input) =>
          resolveBrowserDocumentProposalContext(db, {
            userId: actor.userId,
            ...input,
          }),
        openProposal,
        openRevision: vi.fn(),
      });
      expect(openProposal).toHaveBeenCalledWith({
        projectId: actor.projectId,
        taskId: actor.taskId,
        proposalRef: secondUpdate.result_ref,
      });
      expect(secondUpdate.result_ref).toContain(
        `unc://${owner.projectSlug}/document/1-1/proposal/2`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists and replays required-Result proposals under one verified doc invocation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2230,
        taskSlug: "registered-document-proposal",
        coordinatorState: "working",
      });
      const token = await signMcpJwt(
        {
          sub: task.coordinator.wireName,
          task: formatTaskSessionClaimForTest(task.taskNumber),
          projectId: task.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const createArgs = {
        title: "Release notes",
        kind: "general",
        body: "# Release\n\nCandidate.",
        rationale: "Propose the release notes.",
      };
      const createInvocation = "18c3d63d-376b-4ec5-b984-2e2b89d236c4";

      const first = payload(
        await callTool({
          token,
          name: "create_document",
          args: createArgs,
          requestId: 1,
          invocationId: createInvocation,
        }),
      );
      const replay = payload(
        await callTool({
          token,
          name: "create_document",
          args: createArgs,
          requestId: 999,
          invocationId: createInvocation,
        }),
      );
      expect(replay).toEqual(first);
      expect(parseDocumentTaskRefSource(first.result_ref)).toMatchObject({
        kind: "documentProposal",
        proposal: 1,
        baseRevision: null,
      });

      const [reserved] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, task.projectId));
      expect(reserved).toMatchObject({
        state: "reserved",
        currentRevisionId: null,
        title: null,
        body: null,
        version: null,
      });
      if (!reserved) throw new Error("reserved document missing");
      expect(
        await db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.documentId, reserved.id)),
      ).toHaveLength(1);

      expect(
        errorText(
          await callTool({
            token,
            name: "create_document",
            args: { ...createArgs, body: "Changed under the same invocation." },
            requestId: 2,
            invocationId: createInvocation,
          }),
        ),
      ).toMatch(/already used with different arguments/i);

      const child = payload(
        await callTool({
          token,
          name: "update_document",
          args: {
            ref: first.result_ref,
            body: "# Release\n\nReady.",
            rationale: "Revise the proposal without restating its title or kind.",
          },
          requestId: 3,
          invocationId: "e28f5010-5de7-4c38-a1e6-3a16cb8a620c",
        }),
      );
      expect(parseDocumentTaskRefSource(child.result_ref)).toMatchObject({
        kind: "documentProposal",
        proposal: 2,
        baseRevision: null,
      });
      const proposals = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.documentId, reserved.id))
        .orderBy(asc(documentProposals.number));
      expect(proposals).toHaveLength(2);
      expect(proposals[1]).toMatchObject({
        parentProposalId: proposals[0]?.id,
        rootProposalId: proposals[0]?.id,
        title: createArgs.title,
        kind: createArgs.kind,
        canonicalMarkdown: "# Release\n\nReady.",
      });
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, task.taskId), eq(events.eventType, "DocumentMutationOutcome")),
          ),
      ).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits direct native conversation and manager writes with exact-only results", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const conversation = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2231,
        taskSlug: "registered-direct-document",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, conversation.taskId, {
        kind: "collab",
        origin: "channel",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const token = await signMcpJwt(
        {
          sub: conversation.coordinator.wireName,
          task: formatTaskSessionClaimForTest(conversation.taskNumber),
          projectId: conversation.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const createArgs = {
        title: "Conversation answer",
        body: "Approved body.",
        rationale: "Persist the conversation answer directly.",
      };
      const createInvocation = "0d2cf1e3-07d5-48f2-aa0e-f88e3b6a119f";
      const created = payload(
        await callTool({
          token,
          name: "create_document",
          args: createArgs,
          requestId: 10,
          invocationId: createInvocation,
        }),
      );
      expect(
        payload(
          await callTool({
            token,
            name: "create_document",
            args: createArgs,
            requestId: 11,
            invocationId: createInvocation,
          }),
        ),
      ).toEqual(created);

      const [conversationDocument] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, conversation.projectId));
      expect(conversationDocument).toMatchObject({
        state: "live",
        placement: "task",
        taskId: conversation.taskId,
        body: createArgs.body,
        version: 1,
      });
      expect(await db.select().from(documentProposals)).toEqual([]);

      const updated = payload(
        await callTool({
          token,
          name: "update_document",
          args: {
            ref: created.result_ref,
            title: "Conversation answer, final",
            rationale: "Commit the final title directly.",
          },
          requestId: 12,
          invocationId: "fc1bf965-34e1-4583-b6eb-e3a84937f0f1",
        }),
      );
      expect(updated.result_ref).not.toBe(created.result_ref);
      const [afterUpdate] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, conversationDocument?.id ?? ""));
      expect(afterUpdate).toMatchObject({ title: "Conversation answer, final", version: 2 });

      const managerTask = await ensureManagerTask(db, {
        userId: conversation.userId,
        projectId: conversation.projectId,
      });
      const manager = await seedClientMcpAgent(db, {
        taskId: managerTask.id,
        roleId: conversation.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: conversation.userId,
        accountId: conversation.accountId,
        projectId: conversation.projectId,
        agentId: manager.id,
        label: "direct document test",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      const managerCreated = payload(
        await callTool({
          token: pat.raw,
          name: "create_document",
          args: {
            title: "Library note",
            body: "Manager-owned body.",
            rationale: "Create a library document.",
          },
          requestId: 80,
        }),
      );
      expect(managerCreated.result_ref).toMatch(/\/document\/2-1$/);
      const rows = await db
        .select({ placement: documents.placement, taskId: documents.taskId })
        .from(documents)
        .where(eq(documents.projectId, conversation.projectId))
        .orderBy(asc(documents.seq));
      expect(rows).toEqual([
        { placement: "task", taskId: conversation.taskId },
        { placement: "library", taskId: null },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("updates the exact current goal head through only the goal edit grant and inherits its destination base", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
    await updateTaskPolicy(db, s.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const goalId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: s.projectId,
        number: 2,
        slug: "proposal-goal",
        title: "Goal",
        content: "",
        createdBy: s.userId,
        kind: "goal",
        workflowId: s.workflowId,
        deliveryCode: "not_required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: s.projectId },
    });
    await db
      .update(tasks)
      .set({ relatedTaskId: goalId, goalTaskId: goalId, parentTaskId: goalId })
      .where(eq(tasks.id, s.taskId));
    const document = await createDocumentAsHuman(
      db,
      { projectId: s.projectId, userId: s.userId },
      {
        placement: "library",
        title: "Goal source",
        kind: "general",
        body: "base",
        rationale: "test",
      },
    );
    await grantDocumentAttachmentAsHuman(
      db,
      { projectId: s.projectId, userId: s.userId },
      {
        documentId: document.id,
        taskId: goalId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      },
    );
    const headId = ulid();
    await db.insert(documentProposals).values({
      id: headId,
      accountId: s.accountId,
      documentProjectId: s.projectId,
      documentId: document.id,
      number: 1,
      taskProjectId: s.projectId,
      taskId: goalId,
      taskCycle: 1,
      baseRevisionId: document.revision.id,
      rootProposalId: headId,
      title: "Goal source",
      kind: "general",
      canonicalMarkdown: "tip",
      contentHash: "tip",
      rationale: "test",
      createdByAgentWireName: "coordinator",
    });
    const goal = await resolveDocumentGoalContext(db, s.taskId);
    if (!goal) throw new Error("goal missing");
    await db.transaction((tx) =>
      stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [headId] }),
    );
    const session = buildMcpSession(s, "coordinator");
    const headRef = formatDocumentProposalRef(s.projectSlug, 1, 1, 1);
    const update = (ref: string, id: number) =>
      updateDocumentProposal(
        db,
        session,
        { ref, body: "next", rationale: "extend tip" },
        documentProposalMutationCommand(session, "update_document", id),
      );
    await expect(update(document.wire, 1)).rejects.toThrow("exact");
    await expect(update(document.resultRef, 2)).rejects.toThrow(headRef);
    const next = await update(headRef, 3);
    const [proposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.number, 2));
    expect(proposal).toMatchObject({
      baseProposalId: headId,
      baseRevisionId: document.revision.id,
      taskId: s.taskId,
      state: "pending",
    });
    const chain = await update(next.result_ref, 4);
    const [descendant] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.number, 3));
    expect(descendant).toMatchObject({ baseProposalId: headId, parentProposalId: proposal?.id });
    if (!proposal) throw new Error("proposal missing");
    await db.transaction((tx) =>
      stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposal.id] }),
    );
    await expect(update(headRef, 5)).rejects.toThrow(next.result_ref);
    await expect(update(chain.result_ref, 6)).rejects.toThrow(next.result_ref);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
