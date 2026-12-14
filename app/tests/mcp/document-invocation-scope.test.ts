import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { eq } from "drizzle-orm";
import {
  agents,
  documents,
  documentRevisions,
  taskDocumentAttachments,
  tasks,
} from "@/server/db/schema";
import { authorizeRuntimeExactDocumentSource } from "@/server/engine/document-snapshots";
import { resolveAuthorizedDocumentReadTarget } from "@/server/engine/document-attachments";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  insertDocumentFixtures,
  insertTaskDocumentAttachmentFixture,
} from "../helpers/document-fixtures";
import { buildMcpSession } from "../helpers/fixtures";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it } from "vitest";
import { userApiTokens } from "@/server/db/schema";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { authenticateMcpSession } from "@/server/mcp/auth-request";
import {
  mcpToolCommandId,
  parseDocumentInvocationCallId,
  verifiedDocumentInvocationId,
  type McpInvocationScope,
} from "@/server/mcp/command-id";
import { generatePat } from "@/server/mcp/pat";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";

const INVOCATION_ID = "3f6ad0e1-9c16-4de8-915d-c3c8fcb51bad";
const CALL_ID = `doc:${INVOCATION_ID}`;
const PARSED_INVOCATION_ID = parseDocumentInvocationCallId(CALL_ID);
if (PARSED_INVOCATION_ID === null) throw new Error("test invocation id is not canonical");

beforeEach(() => {
  process.env.VITEST = "true";
});

function request(token: string, callId: string, client?: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "x-unc-mcp-call-id": callId,
      ...(client === undefined ? {} : { "x-unc-client": client }),
    },
  });
}

function commandSession(scope: McpInvocationScope) {
  return {
    agentId: 17,
    taskId: "task-db-id",
    taskKind: "regular" as const,
    invocationScope: scope,
  } satisfies Pick<ResolvedMcpSession, "agentId" | "taskId" | "taskKind" | "invocationScope">;
}

describe("private document invocation request scope", () => {
  it("admits one canonical doc id only for an authenticated runtime doc client", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, { withWorker: false });
      const runtimeToken = await signMcpJwt(
        {
          sub: task.coordinator.wireName,
          task: formatTaskSessionClaimForTest(task.taskNumber),
          projectId: task.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const accepted = await authenticateMcpSession(request(runtimeToken, CALL_ID, "doc"));
      expect("session" in accepted).toBe(true);
      if (!("session" in accepted)) throw new Error("runtime document invocation rejected");
      expect(accepted.session.invocationScope.runtimeCallId).toBe(CALL_ID);
      expect(verifiedDocumentInvocationId(accepted.session)).toBe(INVOCATION_ID);

      for (const malformed of [
        "doc:not-a-uuid",
        `doc:${INVOCATION_ID.toUpperCase()}`,
        `doc:{${INVOCATION_ID}}`,
      ]) {
        await expect(
          authenticateMcpSession(request(runtimeToken, malformed, "doc")),
        ).resolves.toEqual({ errorCode: "invalid_doc_invocation_scope", status: 403 });
      }
      for (const client of [undefined, "mem", "Doc"]) {
        await expect(
          authenticateMcpSession(request(runtimeToken, CALL_ID, client)),
        ).resolves.toEqual({ errorCode: "invalid_doc_invocation_scope", status: 403 });
      }

      const managerTask = await ensureManagerTask(db, {
        userId: task.userId,
        projectId: task.projectId,
      });
      const managerAgent = await insertClientMcpManagerAgent(db, {
        taskId: managerTask.id,
        roleId: task.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: task.userId,
        accountId: task.accountId,
        projectId: task.projectId,
        agentId: managerAgent.id,
        label: "document scope test",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      await expect(authenticateMcpSession(request(pat.raw, CALL_ID, "doc"))).resolves.toEqual({
        errorCode: "invalid_doc_invocation_scope",
        status: 403,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("private document command identity", () => {
  it("keeps the command payload-free and limits a verified reserved id to create and update", () => {
    const session = commandSession({
      runtimeCallId: CALL_ID,
      verifiedDocumentInvocationId: PARSED_INVOCATION_ID,
      mcpSessionId: "ignored-for-runtime-call-id",
      credentialNonce: "ignored-for-runtime-call-id",
    });

    const createId = mcpToolCommandId(session, "create_document", 1);
    expect(createId).toBe(mcpToolCommandId(session, "create_document", 999));
    expect(createId).toBe(
      `mcp:create_document:${createHash("sha256")
        .update(
          JSON.stringify({
            agentId: 17,
            taskId: "task-db-id",
            toolName: "create_document",
            runtimeCallId: CALL_ID,
          }),
        )
        .digest("hex")}`,
    );
    expect(() => mcpToolCommandId(session, "update_document", "rpc-id")).not.toThrow();
    expect(() => mcpToolCommandId(session, "read", 1)).toThrow(
      "private document invocation identity is valid only for create_document or update_document",
    );
  });

  it("refuses unverified reserved ids and leaves ordinary call ids unchanged", () => {
    const unverified = commandSession({
      runtimeCallId: CALL_ID,
      mcpSessionId: null,
      credentialNonce: null,
    });
    expect(() => mcpToolCommandId(unverified, "create_document", 1)).toThrow(
      "private document invocation identity is not authenticated",
    );

    const ordinary = commandSession({
      runtimeCallId: "ordinary-call-id",
      mcpSessionId: "session-id",
      credentialNonce: "nonce",
    });
    expect(mcpToolCommandId(ordinary, "read", 7)).toBe(
      `mcp:read:${createHash("sha256")
        .update(
          JSON.stringify({
            agentId: 17,
            taskId: "task-db-id",
            toolName: "read",
            runtimeCallId: "ordinary-call-id",
          }),
        )
        .digest("hex")}`,
    );
  });
});

it("reauthorizes cross-project inherited grants for exact runtime fetches", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const child = await scaffoldTask(db, { withWorker: false });
    const goalId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: child.projectId,
        number: 2,
        slug: "inherited-source-goal",
        title: "Goal",
        content: "",
        createdBy: child.userId,
        kind: "goal",
        deliveryCode: "not_required",
        resultRequirement: "required",
        workflowId: child.workflowId,
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: child.projectId },
    });
    await db
      .update(tasks)
      .set({ goalTaskId: goalId, parentTaskId: goalId, relatedTaskId: goalId })
      .where(eq(tasks.id, child.taskId));
    const source = await scaffoldTask(db, {
      accountId: child.accountId,
      userId: child.userId,
      withWorker: false,
    });
    await insertDocumentFixtures(db, {
      id: "inherited-runtime-doc",
      placement: "library",
      projectId: source.projectId,
      seq: 1,
      title: "Source",
      body: "exact",
    });
    await db.insert(documentRevisions).values({
      id: "inherited-runtime-revision",
      projectId: source.projectId,
      documentId: "inherited-runtime-doc",
      version: 1,
      title: "Source",
      kind: "general",
      canonicalMarkdown: "exact",
      contentHash: "exact",
      rationale: "test",
      sourceKind: "user",
    });
    await db
      .update(documents)
      .set({ currentRevisionId: "inherited-runtime-revision" })
      .where(eq(documents.id, "inherited-runtime-doc"));
    await insertTaskDocumentAttachmentFixture(db, {
      id: "inherited-runtime-grant",
      grantedByUserId: child.userId,
      projectId: child.projectId,
      taskId: goalId,
      documentId: "inherited-runtime-doc",
      consumedRevisionId: "inherited-runtime-revision",
      role: "reference",
      agentAccess: "edit",
    });
    const runtime = await createTestRuntime(db, { accountId: child.accountId });
    const incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
      .where(eq(agents.id, child.coordinator.id));
    const session = buildMcpSession(child, "coordinator");
    const ref = formatDocumentRevisionRef(source.projectSlug, 1, 1);
    const target = await resolveAuthorizedDocumentReadTarget(db, session, ref);
    expect(target).toMatchObject({
      attachment: null,
      effectiveAccess: "edit",
      effectiveAttachment: { goal: { id: "inherited-runtime-grant" } },
    });
    const input = {
      taskId: child.taskId,
      agentId: child.coordinator.id,
      runtimeId: runtime.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      requiredAttachmentId: "inherited-runtime-grant",
      source: { kind: "document_revision" as const, id: "inherited-runtime-revision" },
    };
    expect(await authorizeRuntimeExactDocumentSource(db, input)).toMatchObject({ body: "exact" });
    await db
      .update(taskDocumentAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: child.userId })
      .where(eq(taskDocumentAttachments.id, "inherited-runtime-grant"));
    expect(await authorizeRuntimeExactDocumentSource(db, input)).toBeNull();
    await expect(resolveAuthorizedDocumentReadTarget(db, session, ref)).rejects.toThrow(
      "not found",
    );
  } finally {
    await destroyTestDatabase(pglite);
  }
});
