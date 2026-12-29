import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { GET } from "@/app/api/task-ref-source/route";
import { eq } from "drizzle-orm";
import { agents, documentRevisions } from "@/server/db/schema";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { SignJWT } from "jose";
import { TASK_REF_SOURCE_AUDIENCE } from "@/server/engine/task-ref-source";
import { signDocumentTaskRefSourceToken } from "../helpers/task-ref-source-fixtures";
import { signUploadToken } from "@/server/engine/uploads";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

function request(token?: string): Request {
  const query = token === undefined ? "" : `?token=${encodeURIComponent(token)}`;
  return new Request(`http://localhost/api/task-ref-source${query}`);
}

async function signOwnerlessRevisionFixture(revisionId: string): Promise<string> {
  const secret = process.env.MCP_SESSION_JWT_SECRET ?? "test-mcp-jwt-secret-min-16-chars!!";
  return new SignJWT({ sourceKind: "document_revision" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(revisionId)
    .setAudience(TASK_REF_SOURCE_AUDIENCE)
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));
}

describe("document revision task-ref source capability", () => {
  it("rejects missing, wrong-audience, expired, and signature-tampered tokens", async () => {
    const revisionId = `revision_${ulid()}`;
    const authority = {
      sourceKind: "document_revision" as const,
      revisionId,
      taskId: `task_${ulid()}`,
      agentId: 42,
      runtimeId: `runtime_${ulid()}`,
      executionGeneration: 7,
      spawnIncarnationId: crypto.randomUUID(),
    };
    const valid = await signDocumentTaskRefSourceToken(authority);

    const [header, payload, signature] = valid.split(".");
    if (!header || !payload || !signature) throw new Error("signed token fixture is malformed");
    const tampered = `${header}.${payload}.${signature.startsWith("a") ? "b" : "a"}${signature.slice(1)}`;
    const expired = await signDocumentTaskRefSourceToken(authority, -60);

    expect((await GET(request())).status).toBe(401);
    expect((await GET(request(tampered))).status).toBe(401);
    expect((await GET(request(await signUploadToken(revisionId)))).status).toBe(401);
    expect((await GET(request(expired))).status).toBe(401);
    expect((await GET(request(await signOwnerlessRevisionFixture(revisionId)))).status).toBe(401);
  });

  it("serves only the revision bound to the live task, agent, runtime, generation, and incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskNumber: 912, withWorker: false });
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          executionGeneration: 3,
          turnIncarnationId: incarnation,
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      const documentId = `document_${ulid()}`;
      const revisionId = `revision_${ulid()}`;
      const body = "# Café\n\n猫 and 🧪";
      await insertDocumentFixtures(db, {
        id: documentId,
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        placement: "task",
        sourceTaskId: scaffold.taskId,
        sourceTaskNumber: scaffold.taskNumber,
        sourceTaskTitle: "d",
        currentRevisionId: revisionId,
        seq: 7,
        title: "Unicode fixture",
        body,
        createdByAgentId: scaffold.coordinator.id,
        updatedByAgentId: scaffold.coordinator.id,
      });
      await db.insert(documentRevisions).values({
        id: revisionId,
        projectId: scaffold.projectId,
        documentId,
        version: 3,
        canonicalMarkdown: body,
        contentHash: createHash("sha256").update(body).digest("hex"),
        title: "Unicode fixture",
        actorAgentId: scaffold.coordinator.id,
        actingTaskId: scaffold.taskId,
        rationale: "Route fixture",
        sourceKind: "agent",
      });

      const authority = {
        sourceKind: "document_revision" as const,
        revisionId,
        taskId: scaffold.taskId,
        agentId: scaffold.coordinator.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 3,
        spawnIncarnationId: incarnation,
      };
      const token = await signDocumentTaskRefSourceToken(authority);
      const response = await GET(request(token));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("content-disposition")).toBe('attachment; filename="7-3.md"');
      expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(body, "utf8")));
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      await expect(response.text()).resolves.toBe(body);

      const refusedAuthorities = [
        { ...authority, revisionId: `revision_${ulid()}` },
        { ...authority, taskId: `task_${ulid()}` },
        { ...authority, agentId: scaffold.coordinator.id + 100_000 },
        { ...authority, runtimeId: `runtime_${ulid()}` },
        { ...authority, executionGeneration: 2 },
        { ...authority, spawnIncarnationId: crypto.randomUUID() },
      ];
      for (const refused of refusedAuthorities) {
        const denied = await GET(request(await signDocumentTaskRefSourceToken(refused)));
        expect(denied.status).toBe(404);
      }

      await db
        .update(agents)
        .set({ executionGeneration: 4 })
        .where(eq(agents.id, scaffold.coordinator.id));
      expect((await GET(request(token))).status).toBe(404);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks cross-project attachment, revocation, and account ownership at download time", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await scaffoldTask(db, {
        taskNumber: 913,
        taskSlug: "source-capability-project",
        withWorker: false,
      });
      const host = await scaffoldTask(db, {
        accountId: source.accountId,
        userId: source.userId,
        taskNumber: 914,
        taskSlug: "host-capability-project",
        withWorker: false,
      });
      const foreign = await scaffoldTask(db, {
        taskNumber: 915,
        taskSlug: "foreign-capability-project",
        withWorker: false,
      });
      const document = await createDocumentAsHuman(
        db,
        { projectId: source.projectId, userId: source.userId },
        {
          placement: "library",
          title: "Scoped source",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "Only the attached host may download this.",
          rationale: "Create a scoped source fixture.",
        },
      );
      const foreignDocument = await createDocumentAsHuman(
        db,
        { projectId: foreign.projectId, userId: foreign.userId },
        {
          placement: "library",
          title: "Foreign source",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "Another account must stay isolated.",
          rationale: "Create a foreign source fixture.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: source.projectId, userId: source.userId },
        {
          documentId: document.id,
          taskId: host.taskId,
          revisionId: document.revision.id,
          role: "reference",
          agentAccess: "read",
        },
      );
      const runtime = await createTestRuntime(db, {
        accountId: host.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, host.coordinator.id));
      const authority = {
        sourceKind: "document_revision" as const,
        revisionId: document.revision.id,
        taskId: host.taskId,
        agentId: host.coordinator.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      };

      expect((await GET(request(await signDocumentTaskRefSourceToken(authority)))).status).toBe(
        200,
      );
      expect(
        (
          await GET(
            request(
              await signDocumentTaskRefSourceToken({
                ...authority,
                revisionId: foreignDocument.revision.id,
              }),
            ),
          )
        ).status,
      ).toBe(404);

      await revokeDocumentAttachmentAsHuman(
        db,
        { projectId: source.projectId, userId: source.userId },
        { documentId: document.id, taskId: host.taskId },
      );
      expect((await GET(request(await signDocumentTaskRefSourceToken(authority)))).status).toBe(
        404,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("honors requiredAttachmentId after revocation even when the document and task share a project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        taskNumber: 916,
        taskSlug: "same-project-attachment",
        withWorker: false,
      });
      const document = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "library",
          title: "Same-project attachment",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "The signed attachment identity remains mandatory.",
          rationale: "Exercise a scoped same-project source capability.",
        },
      );
      const granted = await grantDocumentAttachmentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          documentId: document.id,
          taskId: scaffold.taskId,
          revisionId: document.revision.id,
          role: "reference",
          agentAccess: "read",
        },
      );
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, scaffold.coordinator.id));
      const token = await signDocumentTaskRefSourceToken({
        sourceKind: "document_revision",
        revisionId: document.revision.id,
        taskId: scaffold.taskId,
        agentId: scaffold.coordinator.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        requiredAttachmentId: granted.attachment.id,
      });

      expect((await GET(request(token))).status).toBe(200);
      await revokeDocumentAttachmentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        { documentId: document.id, taskId: scaffold.taskId },
      );
      expect((await GET(request(token))).status).toBe(404);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
