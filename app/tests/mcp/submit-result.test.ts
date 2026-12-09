import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { members } from "@/server/db/schema";
import { formatTaskRef } from "@/lib/unc-ref";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import { generatePat } from "@/server/mcp/pat";
import { userApiTokens, taskDocumentAttachments } from "@/server/db/schema";
import { readCoordinationText } from "../helpers/mcp-text";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { tasks, documentProposals } from "@/server/db/schema";
import { createDocumentAsHuman } from "@/server/engine/documents";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { updateDocumentProposal } from "@/server/engine/document-proposals";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import { formatDocumentProposalRef } from "@/lib/unc-ref";
import { updateTaskPolicy } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { formatDocumentRef, formatDocumentRevisionRef } from "@/lib/unc-ref";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import {
  artifacts,
  resultAttempts,
  resultItems,
  resultReviews,
  documentRevisions,
  events,
  documents,
  taskResults,
  taskStates,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask, scaffoldTaskDocumentSource } from "../helpers/fixtures";
import { insertDocumentFixtures, docClientHeaders } from "../helpers/document-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { requestResultChanges } from "@/server/engine/results/review";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";

vi.mock("@/server/engine/worktree-cleanup", () => ({
  cleanupTaskWorktrees: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/server/git/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/git/provider")>()),
  createGitProviderForProject: vi.fn(),
}));

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

beforeEach(() => {
  process.env.VITEST = "true";
});

async function callTool(token: string, name: string, args: object, machine = false) {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...docClientHeaders(name),
        ...(machine ? { "x-unc-client": "doc" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  return response.json() as Promise<{
    result?: { content: { type: string; text: string }[]; isError?: boolean };
  }>;
}

async function listTools(token: string) {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  return response.json() as Promise<{
    result?: {
      tools?: { name: string; inputSchema: { required?: string[]; properties?: object } }[];
    };
  }>;
}

function tokenFor(input: { projectId: string; taskNumber: number; coordinatorWire: string }) {
  return signMcpJwt(
    {
      sub: input.coordinatorWire,
      task: formatTaskSessionClaimForTest(input.taskNumber),
      projectId: input.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

function bodyJson(body: Awaited<ReturnType<typeof callTool>>) {
  const text = body.result?.content[0]?.text ?? "";
  // Document calls explicitly use the doc client and retain their machine response.
  return (text.startsWith("{") ? JSON.parse(text) : readCoordinationText(text)) as Record<
    string,
    object | string
  >;
}

/** A task whose coordinator runs on a runtime: a runtime `submit_result` refuses without one. */
async function scaffoldSubmittingTask(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  opts: NonNullable<Parameters<typeof scaffoldTask>[1]>,
) {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: crypto.randomUUID(),
  });
  return scaffoldTask(db, { ...opts, withRuntime: { coordinatorRuntimeId: runtimeId } });
}

let reopenSequence = 0;

/** Member change request on the submitted attempt, so the next attempt is admitted. */
async function reopenForResubmission(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  seeded: { taskId: string; userId: string },
) {
  const [open] = await db
    .select({ resultId: taskResults.id, attemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, seeded.taskId), eq(taskResults.state, "open")));
  reopenSequence += 1;
  await requestResultChanges(db, {
    taskId: seeded.taskId,
    resultId: open?.resultId ?? "",
    attemptId: open?.attemptId ?? "",
    actorUserId: seeded.userId,
    feedback: "Revise the Result.",
    commandId: `reopen-${String(reopenSequence)}`,
  });
}

async function attemptCount(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
) {
  return (await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, taskId))).length;
}

describe("submit_result MCP", () => {
  it("delivers a manager-task coordinator's own Library document without admitting unrelated documents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2190,
        taskSlug: "manager-document-result",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        kind: "manager",
        title: "Private manager conversation identity",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: seeded.taskNumber,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const createArgs = {
        title: "Manager report",
        body: "Durable manager answer.",
        rationale: "Deliver this conversation's report.",
      };
      const created = await callTool(token, "create_document", createArgs);
      expect(created.result?.isError).not.toBe(true);
      const ownRef = bodyJson(created).result_ref;
      expect(typeof ownRef).toBe("string");
      if (typeof ownRef !== "string") throw new Error("document revision ref missing");
      expect(bodyJson(await callTool(token, "create_document", createArgs))).toEqual(
        bodyJson(created),
      );
      const [ownDocument] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, seeded.projectId));
      expect(ownDocument).toMatchObject({
        placement: "library",
        taskId: null,
        sourceTaskId: null,
        sourceTaskNumber: null,
        sourceTaskTitle: null,
        createdByAgentId: seeded.coordinator.id,
        managerTaskId: seeded.taskId,
      });
      expect(await db.select().from(documents)).toHaveLength(1);
      expect(await db.select().from(taskDocumentAttachments)).toHaveLength(0);

      const member = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "manager-doc-viewer@example.com",
        password: "password12345",
        handle: "manager-doc-viewer",
        organizationHandle: "manager-doc-viewer-org",
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: seeded.accountId,
        userId: member.userId,
        role: "member",
        createdAt: new Date(),
      });
      const memberCtx = await createTRPCContext(member.headers);
      memberCtx.db = db;
      const memberCaller = appRouter.createCaller(memberCtx);
      const documentInput = { projectId: seeded.projectId, documentId: ownDocument?.id ?? "" };
      const privateTaskRef = formatTaskRef(seeded.projectSlug, seeded.taskNumber);
      const assertPrivateIdentityAbsent = (response: object) => {
        const serialized = JSON.stringify(response);
        expect(serialized).not.toContain("managerTaskId");
        expect(serialized).not.toContain("manager_task_id");
        expect(serialized).not.toContain(seeded.taskId);
        expect(serialized).not.toContain(privateTaskRef);
        expect(serialized).not.toContain("Private manager conversation identity");
        expect(serialized).not.toContain(`:${String(seeded.taskNumber)}`);
      };
      const publicDoc = await memberCaller.document.get(documentInput);
      expect(publicDoc.body).toContain(createArgs.body);
      const publicList = await memberCaller.document.list({ projectId: seeded.projectId });
      expect(JSON.stringify(publicList)).toContain(createArgs.title);
      const search = await memberCaller.search.everything({ query: "Durable manager answer" });
      expect(search.documents.map((row) => row.id)).toContain(ownDocument?.id);
      const sources = await memberCaller.document.sources({ projectId: seeded.projectId });
      expect(sources).toEqual([]);
      const revisions = await memberCaller.document.revisions(documentInput);
      const exact = await memberCaller.document.revision({
        ...documentInput,
        revisionId: ownDocument?.currentRevisionId ?? "",
      });
      for (const response of [publicDoc, publicList, search.documents, sources, revisions, exact]) {
        assertPrivateIdentityAbsent(response);
      }
      const filtered = await memberCaller.document.list({
        projectId: seeded.projectId,
        sourceTaskId: seeded.taskNumber,
      });
      expect(JSON.stringify(filtered)).not.toContain(createArgs.title);

      const patHost = await ensureManagerTask(db, {
        userId: member.userId,
        projectId: seeded.projectId,
      });
      const patAgent = await insertClientMcpManagerAgent(db, {
        taskId: patHost.id,
        roleId: seeded.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: member.userId,
        accountId: seeded.accountId,
        projectId: seeded.projectId,
        agentId: patAgent.id,
        label: "Library provenance",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      for (const ref of [formatDocumentRef(seeded.projectSlug, 1), ownRef]) {
        for (const machine of [false, true]) {
          const read = await callTool(pat.raw, "read", { ref }, machine);
          expect(read.result?.isError).not.toBe(true);
          expect(JSON.stringify(read)).toContain(createArgs.body);
          assertPrivateIdentityAbsent(read);
        }
      }
      for (const args of [
        { scope: "project" },
        { scope: "project", query: "Durable manager answer" },
      ]) {
        const listed = await callTool(pat.raw, "list_documents", args);
        expect(listed.result?.isError).not.toBe(true);
        expect(JSON.stringify(listed)).toContain(createArgs.title);
        assertPrivateIdentityAbsent(listed);
      }
      const nonexistentRef = formatTaskRef(seeded.projectSlug, 999999);
      for (const ref of [privateTaskRef, nonexistentRef]) {
        const taskFiltered = await callTool(pat.raw, "list_documents", { task_id: ref });
        expect(taskFiltered.result?.isError).toBe(true);
        expect(bodyJson(taskFiltered).error).toBe(`task ${ref} not found in this project`);
      }
      const patHostRef = formatTaskRef(seeded.projectSlug, patHost.number);
      for (const ref of [patHostRef, nonexistentRef]) {
        const taskFiltered = await callTool(token, "list_documents", { task_id: ref });
        expect(taskFiltered.result?.isError).toBe(true);
        expect(bodyJson(taskFiltered).error).toBe(`task ${ref} not found in this project`);
      }
      for (const [ownToken, ownTaskRef] of [
        [token, privateTaskRef],
        [pat.raw, patHostRef],
      ] as const) {
        const ownScope = await callTool(ownToken, "list_documents", { task_id: ownTaskRef });
        expect(ownScope.result?.isError).not.toBe(true);
        expect(bodyJson(ownScope)).toEqual({ documents: [] });
      }
      const patCreated = await callTool(pat.raw, "create_document", {
        ...createArgs,
        title: "PAT note",
      });
      expect(patCreated.result?.isError).not.toBe(true);
      const [patDocument] = await db
        .select()
        .from(documents)
        .where(eq(documents.createdByAgentId, patAgent.id));
      expect(patDocument).toMatchObject({
        placement: "library",
        managerTaskId: null,
        taskId: null,
        sourceTaskId: null,
        sourceTaskNumber: null,
        sourceTaskTitle: null,
      });

      const otherTaskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: otherTaskId,
          projectId: seeded.projectId,
          number: 2192,
          slug: "other-document-owner",
          title: "Other task",
          content: "",
          createdBy: seeded.userId,
          workflowId: seeded.workflowId,
          deliveryCode: "not_required",
          resultRequirement: "optional",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: seeded.projectId },
      });
      const actor = { projectId: seeded.projectId, userId: seeded.userId };
      const otherDocument = await createDocumentAsHuman(db, actor, {
        placement: "task",
        taskId: otherTaskId,
        title: "Other task note",
        kind: "general",
        body: "Other task",
        rationale: "Record another task's work.",
      });
      const [ordinaryDocument] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, otherDocument.id));
      expect(ordinaryDocument).toMatchObject({
        managerTaskId: null,
        taskId: otherTaskId,
        sourceTaskId: otherTaskId,
        sourceTaskNumber: 2192,
        sourceTaskTitle: "Other task",
      });
      const { collectResultItems } = await import("@/server/engine/results/items");
      const { resolveResultPolicy } = await import("@/server/engine/results/policy");
      await expect(
        collectResultItems(db, {
          projectId: seeded.projectId,
          taskId: otherTaskId,
          attemptId: ulid(),
          policy: await resolveResultPolicy(db, otherTaskId),
          include: [ownRef],
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).rejects.toThrow("document is unrelated to this task");
      const publicScope = await callTool(token, "list_documents", {
        task_id: formatTaskRef(seeded.projectSlug, 2192),
      });
      expect(publicScope.result?.isError).not.toBe(true);
      expect(JSON.stringify(publicScope)).toContain("Other task note");
      const humanDocument = await createDocumentAsHuman(db, actor, {
        placement: "library",
        title: "Human note",
        kind: "general",
        body: "Human",
        rationale: "Record a human note.",
      });
      const [humanRow] = await db
        .select({ managerTaskId: documents.managerTaskId })
        .from(documents)
        .where(eq(documents.id, humanDocument.id));
      expect(humanRow?.managerTaskId).toBeNull();
      for (const [index, unrelatedRef] of [
        bodyJson(patCreated).result_ref,
        otherDocument.resultRef,
        humanDocument.resultRef,
      ].entries()) {
        const refused = await callTool(token, "submit_result", {
          command_id: `unrelated-${String(index)}`,
          summary: "Attempt unrelated delivery.",
          include: [unrelatedRef],
        });
        expect(bodyJson(refused).error).toContain("document is unrelated to this task");
      }
      expect(await attemptCount(db, seeded.taskId)).toBe(0);
      const submitted = await callTool(token, "submit_result", {
        command_id: "own-manager-document",
        summary: "The report is ready.",
        include: [ownRef],
      });
      expect(bodyJson(submitted)).toMatchObject({ resultState: "open", attemptState: "submitted" });
      const items = await db
        .select()
        .from(resultItems)
        .where(eq(resultItems.projectId, seeded.projectId));
      expect(items).toEqual([
        expect.objectContaining({
          registeredType: "document_revision",
          role: "primary",
          documentId: ownDocument?.id,
          documentRevisionId: ownDocument?.currentRevisionId,
        }),
      ]);
      expect(await db.select().from(taskDocumentAttachments)).toHaveLength(0);
      const { preDeleteTaskRetentionResults } = await import("@/server/db/wave1-deletion");
      await db.transaction(async (tx) => {
        await preDeleteTaskRetentionResults(tx, [seeded.taskId]);
        await tx.delete(tasks).where(eq(tasks.id, seeded.taskId));
      });
      const [retainedDocument] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, ownDocument?.id ?? ""));
      expect(retainedDocument).toMatchObject({
        managerTaskId: null,
        placement: "library",
        body: createArgs.body,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["itemless", "not_required"],
    ["repository", "required"],
  ] as const)(
    "refuses a %s submission while the coordinator's runtime is disconnected",
    async (_kind, deliveryCode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const taskNumber = deliveryCode === "required" ? 2131 : 2130;
        const seeded = await scaffoldSubmittingTask(db, {
          withWorker: false,
          taskNumber,
          taskSlug: `sr-offline-${String(taskNumber)}`,
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, seeded.taskId, { deliveryCode, resultRequirement: "required" });
        await db.insert(artifacts).values({
          id: ulid(),
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          type: "commit",
          title: "Last head the control plane saw",
          refData: { branch: "b1", sha: "a".repeat(40), message: "Last head" },
        });
        const token = await tokenFor({
          projectId: seeded.projectId,
          taskNumber,
          coordinatorWire: seeded.coordinator.wireName,
        });
        vi.mocked(isRuntimeConnected).mockReturnValue(false);
        const refused = await callTool(token, "submit_result", {
          command_id: `disconnected-${deliveryCode}`,
          summary: "Submitted while the socket is down.",
        });
        expect(refused.result?.isError).toBe(true);
        expect(bodyJson(refused).error).toMatch(
          /your runtime is disconnected from the control plane[\s\S]*Nothing was submitted[\s\S]*call submit_result again/,
        );
        expect(await attemptCount(db, seeded.taskId)).toBe(0);
        expect(
          await db.select().from(taskResults).where(eq(taskResults.taskId, seeded.taskId)),
        ).toHaveLength(0);
      } finally {
        vi.mocked(isRuntimeConnected).mockReturnValue(true);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("requires an attached primary item for conversations and leaves lifecycle control external", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2100,
        taskSlug: "submit-result-conversation",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        kind: "collab",
        origin: "channel",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: 2100,
        coordinatorWire: seeded.coordinator.wireName,
      });

      const itemless = await callTool(token, "submit_result", {
        command_id: "conversation-itemless",
        summary: "This belongs in chat.",
      });
      expect(bodyJson(itemless).error).toContain(
        "conversational tasks use post_to_channel for replies; submit_result needs a primary item: attach the document or Slack observation that carries the output",
      );
      expect(
        await db.select().from(taskResults).where(eq(taskResults.taskId, seeded.taskId)),
      ).toHaveLength(0);

      const documentId = ulid();
      const revisionId = ulid();
      await insertDocumentFixtures(db, {
        id: documentId,
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        ...scaffoldTaskDocumentSource(seeded),
        seq: 1,
        title: "Conversation report",
        body: "Durable report body",
      });
      await db.insert(documentRevisions).values({
        id: revisionId,
        projectId: seeded.projectId,
        documentId,
        version: 1,
        canonicalMarkdown: "Durable report body",
        contentHash: `sha256:${createHash("sha256").update("Conversation report\nDurable report body").digest("hex")}`,
        title: "Conversation report",
        rationale: "Result fixture",
        sourceKind: "agent",
      });
      await db
        .update(documents)
        .set({ currentRevisionId: revisionId, version: 1 })
        .where(eq(documents.id, documentId));

      const durable = await callTool(token, "submit_result", {
        command_id: "conversation-durable",
        summary: "The durable report is ready.",
        include: [formatDocumentRevisionRef(seeded.projectSlug, 1, 1)],
      });
      expect(bodyJson(durable)).toMatchObject({
        resultState: "open",
        attemptState: "submitted",
        review: "awaiting_review",
      });
      const [state] = await db
        .select({ phase: taskStates.phase, outcome: taskStates.outcome })
        .from(taskStates)
        .where(eq(taskStates.taskId, seeded.taskId));
      expect(state).toEqual({ phase: "assess", outcome: null });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, seeded.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds an interactive itemless Other Result for member review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2106,
        taskSlug: "submit-result-interactive-other",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      expect(task?.executionPolicy.autonomous).toBe(false);
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: 2106,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const submitted = await callTool(token, "submit_result", {
        command_id: "interactive-other",
        summary: "Durable answer.",
      });
      expect(bodyJson(submitted)).toMatchObject({
        resultState: "open",
        attemptState: "submitted",
        review: "awaiting_review",
      });
      expect(
        await db.select().from(resultReviews).where(eq(resultReviews.taskId, seeded.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists and replays one autonomous itemless Other Result, and refuses a conflicting replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2101,
        taskSlug: "submit-result-other",
        coordinatorState: "working",
      });
      const [seededTask] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      if (!seededTask) throw new Error("task missing");
      // Only an automated task accepts its Result without a member.
      await updateTaskPolicy(db, seeded.taskId, {
        executionPolicy: {
          ...seededTask.executionPolicy,
          autonomous: true,
          deliveryCode: "not_required",
          resultRequirement: "optional",
        },
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: 2101,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const args = {
        command_id: "result-command-1",
        summary: "Durable answer.",
      };
      const first = await callTool(token, "submit_result", args);
      expect(bodyJson(first)).toEqual({
        resultRef: expect.stringMatching(/\/result\/\d+$/) as string,
        attemptRef: expect.stringMatching(/\/result\/\d+-1$/) as string,
        attemptNumber: 1,
        resultState: "accepted",
        attemptState: "accepted",
        items: [],
        supportingItemCount: 0,
        publication: expect.any(Object) as object,
        validation: expect.any(Object) as object,
        review: "accepted",
      });
      const replay = await callTool(token, "submit_result", args);
      expect(bodyJson(replay)).toMatchObject({ attemptNumber: 1 });
      const conflict = await callTool(token, "submit_result", {
        ...args,
        summary: "Different answer.",
      });
      expect(bodyJson(conflict).error).toMatch(/different Result submission/);

      const [acceptedResult] = await db
        .select({
          state: taskResults.state,
          acceptanceCause: taskResults.acceptanceCause,
          acceptanceActorKind: taskResults.acceptanceActorKind,
          acceptanceActorId: taskResults.acceptanceActorId,
        })
        .from(taskResults)
        .where(eq(taskResults.taskId, seeded.taskId));
      expect(acceptedResult).toEqual({
        state: "accepted",
        acceptanceCause: "automatic_acceptance",
        acceptanceActorKind: null,
        acceptanceActorId: null,
      });
      expect(
        await db.select().from(resultItems).where(eq(resultItems.projectId, seeded.projectId)),
      ).toHaveLength(0);
      const [automaticReview] = await db
        .select({
          actorUserId: resultReviews.actorUserId,
          goalieAgentId: resultReviews.goalieAgentId,
          ingress: resultReviews.ingress,
        })
        .from(resultReviews)
        .where(eq(resultReviews.taskId, seeded.taskId));
      expect(automaticReview).toEqual({
        actorUserId: null,
        goalieAgentId: null,
        ingress: "mcp_agent",
      });
      const lifecycleEvents = await db
        .select({ eventType: events.eventType })
        .from(events)
        .where(eq(events.taskId, seeded.taskId));
      expect(lifecycleEvents).toContainEqual({ eventType: "ResultAccepted" });
      const [cycleOneResult] = await db
        .select({ id: taskResults.id })
        .from(taskResults)
        .where(eq(taskResults.taskId, seeded.taskId));
      const [cycleOneAttempt] = await db
        .select({ id: resultAttempts.id })
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, seeded.taskId));

      await db
        .update(taskStates)
        .set({
          cycle: 2,
          phase: "execute",
          outcome: null,
          closureCause: null,
          finishedAt: null,
          planGate: "none",
          assessMode: "none",
        })
        .where(eq(taskStates.taskId, seeded.taskId));
      const freshCycleSubmission = await callTool(token, "submit_result", args);
      expect(bodyJson(freshCycleSubmission)).toMatchObject({ attemptNumber: 1 });
      const results = await db
        .select({ id: taskResults.id, cycle: taskResults.cycle })
        .from(taskResults)
        .where(eq(taskResults.taskId, seeded.taskId));
      const attempts = await db
        .select({
          id: resultAttempts.id,
          cycle: resultAttempts.cycle,
          commandId: resultAttempts.commandId,
        })
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, seeded.taskId));
      expect(results.map((row) => row.cycle).sort()).toEqual([1, 2]);
      expect(attempts.map((row) => row.cycle).sort()).toEqual([1, 2]);
      expect(
        attempts
          .map(({ cycle, commandId }) => ({ cycle, commandId }))
          .sort((a, b) => a.cycle - b.cycle),
      ).toEqual([
        { cycle: 1, commandId: args.command_id },
        { cycle: 2, commandId: args.command_id },
      ]);
      expect(results.find((row) => row.cycle === 2)?.id).not.toBe(cycleOneResult?.id);
      expect(attempts.find((row) => row.cycle === 2)?.id).not.toBe(cycleOneAttempt?.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("registers an exact current-task document proposal as a primary Result item", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2105,
        taskSlug: "submit-result-document-proposal",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: seeded.taskNumber,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const create = await callTool(token, "create_document", {
        title: "Proposed runbook",
        body: "# Runbook\n\nProposed steps.",
        rationale: "Submit the runbook for review.",
      });
      const proposalRef = bodyJson(create).result_ref;
      expect(proposalRef).toMatch(/\/document\/1\/proposal\/1$/);

      const submitted = await callTool(token, "submit_result", {
        command_id: "result-with-document-proposal",
        summary: "The runbook proposal is ready.",
        include: [proposalRef],
      });
      expect(bodyJson(submitted)).toMatchObject({
        resultState: "open",
        attemptState: "submitted",
        review: "awaiting_review",
      });
      const [item] = await db
        .select()
        .from(resultItems)
        .where(eq(resultItems.projectId, seeded.projectId));
      expect(item).toMatchObject({
        registeredType: "document_proposal",
        role: "primary",
        title: "Proposed runbook",
      });
      expect(item?.documentId).toBeTruthy();
      expect(item?.documentProposalId).toBeTruthy();
      expect(item?.documentRevisionId).toBeNull();
      expect(item?.displayMetadata).toMatchObject({ ref: proposalRef });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries the previous attempt's documents forward until one is excluded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2110,
        taskSlug: "submit-result-carry-forward",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: seeded.taskNumber,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const session = buildMcpSession(seeded, "coordinator");
      const propose = async (title: string, sequence: number) =>
        (
          await createDocumentProposal(
            db,
            session,
            { title, kind: "general", body: `# ${title}`, rationale: `Submit the ${title}.` },
            documentProposalMutationCommand(session, "create_document", sequence),
          )
        ).result_ref;
      const runbook = await propose("Runbook", 1);
      const checklist = await propose("Checklist", 2);
      const checklistDocument = formatDocumentRef(seeded.projectSlug, 2);
      const proposalRefs = async (attemptNumber: number) =>
        (
          await db
            .select({ ref: sql<string>`${resultItems.displayMetadata}->>'ref'` })
            .from(resultItems)
            .innerJoin(resultAttempts, eq(resultAttempts.id, resultItems.attemptId))
            .where(
              and(
                eq(resultAttempts.taskId, seeded.taskId),
                eq(resultAttempts.attemptNumber, attemptNumber),
                eq(resultItems.registeredType, "document_proposal"),
              ),
            )
            .orderBy(resultItems.position)
        ).map((row) => row.ref);

      const firstAttemptExclude = bodyJson(
        await callTool(token, "submit_result", {
          command_id: "exclude-on-first",
          summary: "Nothing to exclude yet.",
          include: [runbook],
          exclude: [checklistDocument],
        }),
      );
      expect(firstAttemptExclude.error).toContain("exclude applies to a resubmission");
      expect(await attemptCount(db, seeded.taskId)).toBe(0);

      const first = await callTool(token, "submit_result", {
        command_id: "with-proposals",
        summary: "Runbook and checklist.",
        include: [runbook, checklist],
      });
      expect(bodyJson(first)).toMatchObject({ attemptNumber: 1, attemptState: "submitted" });
      await reopenForResubmission(db, seeded);

      const carried = bodyJson(
        await callTool(token, "submit_result", {
          command_id: "code-only",
          summary: "Code fixes only.",
        }),
      );
      expect(carried).toMatchObject({
        attemptNumber: 2,
        attemptState: "submitted",
        items: [
          { type: "document_proposal", title: "Runbook", source: runbook },
          { type: "document_proposal", title: "Checklist", source: checklist },
        ],
      });
      expect(await proposalRefs(2)).toEqual([runbook, checklist]);
      await reopenForResubmission(db, seeded);

      const nothingToExclude = bodyJson(
        await callTool(token, "submit_result", {
          command_id: "exclude-unknown",
          summary: "Exclude a task.",
          exclude: [`unc://${seeded.projectSlug}/task/${String(seeded.taskNumber)}`],
        }),
      );
      expect(nothingToExclude.error).toContain("nothing to exclude");
      const both = bodyJson(
        await callTool(token, "submit_result", {
          command_id: "include-and-exclude",
          summary: "Contradiction.",
          include: [checklist],
          exclude: [checklistDocument],
        }),
      );
      expect(both.error).toContain("both included and excluded");
      expect(await attemptCount(db, seeded.taskId)).toBe(2);

      const dropped = bodyJson(
        await callTool(token, "submit_result", {
          command_id: "drop-checklist",
          summary: "The checklist is out of scope.",
          exclude: [checklistDocument],
        }),
      );
      expect(dropped).toMatchObject({ attemptNumber: 3 });
      expect(await proposalRefs(3)).toEqual([runbook]);
      await reopenForResubmission(db, seeded);

      await callTool(token, "submit_result", { command_id: "again", summary: "Again." });
      expect(await proposalRefs(4)).toEqual([runbook]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries a document revision forward and refuses it once the document moved", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2111,
        taskSlug: "submit-result-revision-carried",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const documentId = ulid();
      const revisionId = ulid();
      await insertDocumentFixtures(db, {
        id: documentId,
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        ...scaffoldTaskDocumentSource(seeded),
        seq: 1,
        title: "Report",
        body: "Report body",
      });
      await db.insert(documentRevisions).values({
        id: revisionId,
        projectId: seeded.projectId,
        documentId,
        version: 1,
        canonicalMarkdown: "Report body",
        contentHash: `sha256:${createHash("sha256").update("Report\nReport body").digest("hex")}`,
        title: "Report",
        rationale: "Result fixture",
        sourceKind: "agent",
      });
      await db
        .update(documents)
        .set({ currentRevisionId: revisionId, version: 1 })
        .where(eq(documents.id, documentId));
      const revisionRef = formatDocumentRevisionRef(seeded.projectSlug, 1, 1);
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: seeded.taskNumber,
        coordinatorWire: seeded.coordinator.wireName,
      });

      await callTool(token, "submit_result", {
        command_id: "with-revision",
        summary: "The report is ready.",
        include: [revisionRef],
      });
      await reopenForResubmission(db, seeded);
      const carried = bodyJson(
        await callTool(token, "submit_result", { command_id: "carried", summary: "Again." }),
      );
      expect(carried).toMatchObject({
        attemptNumber: 2,
        items: [{ type: "document_revision", source: revisionRef }],
      });
      await reopenForResubmission(db, seeded);

      const nextRevisionId = ulid();
      await db.insert(documentRevisions).values({
        id: nextRevisionId,
        projectId: seeded.projectId,
        documentId,
        version: 2,
        canonicalMarkdown: "Report body two",
        contentHash: `sha256:${createHash("sha256").update("Report\nReport body two").digest("hex")}`,
        title: "Report",
        rationale: "Result fixture",
        sourceKind: "agent",
      });
      await db
        .update(documents)
        .set({ currentRevisionId: nextRevisionId, version: 2 })
        .where(eq(documents.id, documentId));
      const refused = bodyJson(
        await callTool(token, "submit_result", { command_id: "stale", summary: "Stale." }),
      );
      expect(refused.error).toContain(
        `${revisionRef} was carried from attempt 2 and is refused: stale Result document revision`,
      );
      expect(await attemptCount(db, seeded.taskId)).toBe(2);

      const current = await callTool(token, "submit_result", {
        command_id: "current",
        summary: "Current report.",
        include: [formatDocumentRevisionRef(seeded.projectSlug, 1, 2)],
      });
      expect(bodyJson(current)).toMatchObject({ attemptNumber: 3 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a stored pre-exclude request hash and hashes a nonempty exclude", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2113,
        taskSlug: "submit-result-hash-compat",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: seeded.taskNumber,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const proposal = bodyJson(
        await callTool(token, "create_document", {
          title: "Runbook",
          body: "# Runbook\n\nProposed steps.",
          rationale: "Submit the runbook for review.",
        }),
      ).result_ref as string;
      const request = {
        command_id: "pre-deploy",
        summary: "The runbook is ready.",
        include: [proposal],
      };
      const first = bodyJson(await callTool(token, "submit_result", request));
      // The digest a deployment without `exclude` stored for this request.
      const legacyDigest = createHash("sha256")
        .update(
          `{"commandId":"pre-deploy","include":[${JSON.stringify(proposal)}],"structuredResult":null,"summary":"The runbook is ready."}`,
        )
        .digest("hex");
      const [stored] = await db
        .select({ requestHash: resultAttempts.requestHash })
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, seeded.taskId));
      expect(stored?.requestHash).toBe(legacyDigest);
      expect(bodyJson(await callTool(token, "submit_result", request))).toMatchObject({
        attemptRef: first.attemptRef,
      });
      expect(
        bodyJson(await callTool(token, "submit_result", { ...request, exclude: [] })),
      ).toMatchObject({ attemptRef: first.attemptRef });

      await reopenForResubmission(db, seeded);
      const excluding = {
        command_id: "drop-runbook",
        summary: "Drop the runbook.",
        exclude: [formatDocumentRef(seeded.projectSlug, 1)],
      };
      const second = bodyJson(await callTool(token, "submit_result", excluding));
      expect(second).toMatchObject({ attemptNumber: 2, items: [] });
      expect(bodyJson(await callTool(token, "submit_result", excluding))).toMatchObject({
        attemptRef: second.attemptRef,
      });
      const changed = bodyJson(
        await callTool(token, "submit_result", { ...excluding, exclude: [proposal] }),
      );
      expect(changed.error).toContain(
        "command_id already belongs to a different Result submission",
      );
      const withoutExclude = bodyJson(
        await callTool(token, "submit_result", { ...excluding, exclude: [] }),
      );
      expect(withoutExclude.error).toContain(
        "command_id already belongs to a different Result submission",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resubmits an itemless Result when no attempt carried a document", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2112,
        taskSlug: "submit-result-no-document",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: seeded.taskNumber,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const first = await callTool(token, "submit_result", {
        command_id: "itemless-1",
        summary: "First answer.",
      });
      expect(bodyJson(first)).toMatchObject({ attemptNumber: 1, attemptState: "submitted" });
      await reopenForResubmission(db, seeded);
      const second = await callTool(token, "submit_result", {
        command_id: "itemless-2",
        summary: "Second answer.",
      });
      expect(bodyJson(second)).toMatchObject({ attemptNumber: 2, attemptState: "submitted" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a stored null-structured attempt and refuses one hashed over structured output", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2102,
        taskSlug: "submit-result-legacy-hash",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: 2102,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const request = { command_id: "legacy-hash", summary: "Stored answer." };
      const first = bodyJson(await callTool(token, "submit_result", request));
      expect(first).toMatchObject({ attemptNumber: 1 });
      const legacyHash = (structuredResult: { ok: boolean } | null) =>
        createHash("sha256")
          .update(
            JSON.stringify({
              commandId: request.command_id,
              include: [],
              structuredResult,
              summary: request.summary,
            }),
          )
          .digest("hex");
      const [stored] = await db
        .select({ requestHash: resultAttempts.requestHash })
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, seeded.taskId));
      expect(stored?.requestHash).toBe(legacyHash(null));
      expect(bodyJson(await callTool(token, "submit_result", request))).toMatchObject({
        attemptRef: first.attemptRef,
      });

      await db
        .update(resultAttempts)
        .set({ requestHash: legacyHash({ ok: true }) })
        .where(eq(resultAttempts.taskId, seeded.taskId));
      expect(bodyJson(await callTool(token, "submit_result", request)).error).toContain(
        "command_id already belongs to a different Result submission",
      );
      expect(await attemptCount(db, seeded.taskId)).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits and rejects structured_result on an ordinary task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldSubmittingTask(db, {
        withWorker: false,
        taskNumber: 2103,
        taskSlug: "submit-result-strict",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, { deliveryCode: "not_required" });
      const token = await tokenFor({
        projectId: seeded.projectId,
        taskNumber: 2103,
        coordinatorWire: seeded.coordinator.wireName,
      });
      const listed = await listTools(token);
      const tool = listed.result?.tools?.find((entry) => entry.name === "submit_result");
      expect(tool?.inputSchema.required).not.toContain("expected_cycle");
      expect(tool?.inputSchema.properties).not.toHaveProperty("expected_cycle");
      expect(tool?.inputSchema.properties).not.toHaveProperty("structured_result");
      const response = await callTool(token, "submit_result", {
        command_id: "ordinary-manufactured",
        summary: "No schema.",
        structured_result: { answer: "manufactured" },
      });
      expect(response.result?.isError).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("submits a goal-tip proposal with frozen destination evidence through a goal-only edit grant", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldSubmittingTask(db, { withWorker: false, coordinatorState: "working" });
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
        slug: "submit-document-goal",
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
      .set({ goalTaskId: goalId, parentTaskId: goalId, relatedTaskId: goalId })
      .where(eq(tasks.id, s.taskId));
    const actor = { projectId: s.projectId, userId: s.userId };
    const document = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Goal base",
      kind: "general",
      body: "base",
      rationale: "test",
    });
    const grant = {
      documentId: document.id,
      taskId: goalId,
      revisionId: document.revision.id,
      role: "reference" as const,
      agentAccess: "edit" as const,
    };
    await grantDocumentAttachmentAsHuman(db, actor, grant);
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
      title: "Goal base",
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
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: formatDocumentProposalRef(s.projectSlug, 1, 1, 1),
        body: "next",
        rationale: "change tip",
      },
      documentProposalMutationCommand(session, "update_document", 30),
    );
    const token = await tokenFor({
      projectId: s.projectId,
      taskNumber: s.taskNumber,
      coordinatorWire: s.coordinator.wireName,
    });
    await revokeDocumentAttachmentAsHuman(db, actor, grant);
    const refused = await callTool(token, "submit_result", {
      command_id: "goal-doc-revoked",
      summary: "Ready",
      include: [proposal.result_ref],
    });
    expect(JSON.stringify(refused)).toContain("active edit grant");
    await grantDocumentAttachmentAsHuman(db, actor, grant);
    const submitted = await callTool(token, "submit_result", {
      command_id: "goal-doc-granted",
      summary: "Ready",
      include: [proposal.result_ref],
    });
    expect(bodyJson(submitted)).toMatchObject({ attemptState: "submitted" });
    const [item] = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.documentId, document.id));
    expect(item?.displayMetadata).toMatchObject({
      baseProposalId: headId,
      ref: proposal.result_ref,
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});
