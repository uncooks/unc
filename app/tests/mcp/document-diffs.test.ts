import { storeTestBlob } from "../helpers/upload-storage";
import type { RuntimeMaterialization } from "@/server/mcp/runtime-materialization";
import {
  materializationOf,
  renderMaterialization,
  materializationToolResult,
} from "../helpers/runtime-materialization";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { type RunTool, type ToolRegistrar } from "@/server/mcp/register-tools";
import { registerDocumentReadTools } from "@/server/mcp/tools/documents";
import { agents, events, uploads, documentRevisions, documentProposals } from "@/server/db/schema";
import { resolveDocumentDiff } from "@/server/engine/document-diffs";
import { createDocumentAsHuman } from "@/server/engine/documents";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { MAX_WRITE_AGENT_FILE_BYTES } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(actual.isRuntimeConnected) };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

interface McpResponse {
  result?: { content?: { type: string; text: string }[]; isError?: boolean };
}

describe("diff_document MCP tool", () => {
  let cleanup: (() => Promise<void>) | undefined;

  beforeEach(() => {
    process.env.VITEST = "true";
    vi.mocked(sendRuntimeCommand).mockReset();
  });

  afterEach(async () => cleanup?.());

  it("returns a descriptor with exact identities and the deterministic path", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, { taskNumber: 2401, taskSlug: "mcp-document-diff" });
    const runtime = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.taskId, scaffold.taskId));
    const session = buildMcpSession(scaffold, "coordinator");
    const approved = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Approved",
        kind: "general",
        body: "Before.",
        rationale: "Create the approved base.",
      },
    );
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: approved.resultRef, body: "After.", rationale: "Propose the edit." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const relativePath = `${scaffold.projectSlug}/doc/1/diff/revision-1-to-revision-1-proposal-1.diff`;
    const path = `/repos/agents/${String(scaffold.coordinator.id)}/${relativePath}`;
    const token = await signMcpJwt(
      {
        sub: scaffold.coordinator.wireName,
        task: formatTaskSessionClaimForTest(scaffold.taskNumber),
        projectId: scaffold.projectId,
        role: "coordinator",
        executionGeneration: 0,
      },
      getMcpJwtSecret(),
    );
    const response = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2024-11-05",
          "x-unc-client": "doc",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "diff_document", arguments: { ref: proposal.result_ref } },
        }),
      }),
    );
    const payload = (await response.json()) as McpResponse;
    expect(payload.result?.isError).not.toBe(true);
    const descriptor = materializationOf(payload.result ?? {});
    expect(descriptor.files[0]?.relativePath).toBe(relativePath);
    expect(payload.result?.content?.[0]?.text).toContain("Before.");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const body = JSON.parse(renderMaterialization(descriptor).text) as Record<string, JsonValue>;
    expect(body).toEqual({
      document_ref: approved.wire,
      from_ref: approved.resultRef,
      to_ref: proposal.result_ref,
      path,
    });
    expect(body).not.toHaveProperty("body");
    expect(body).not.toHaveProperty("patch");
    const [toolRow] = await db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "McpToolCall")));
    expect(toolRow?.payload).toMatchObject({
      type: "McpToolCall",
      tool: "diff_document",
      entityRef: {
        kind: "document",
        documentSeq: 1,
        sourceRef: proposal.result_ref,
      },
    });

    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    if (!scaffold.worker) throw new Error("diff role matrix worker missing");
    for (const runtimeSession of [
      buildMcpSession(scaffold, "coordinator", { runtimeId: runtime.runtimeId }),
      buildMcpSession(scaffold, "worker", { runtimeId: runtime.runtimeId }),
      buildMcpSession(scaffold, "worker", {
        runtimeId: runtime.runtimeId,
        isValidator: true,
      }),
      buildMcpSession(scaffold, "coordinator", {
        runtimeId: runtime.runtimeId,
        role: "manager",
        taskKind: "manager",
      }),
    ]) {
      const runtimePayload = await directDiff(db, runtimeSession, proposal.result_ref);
      expect(runtimePayload.path).toMatch(
        /\/doc\/1\/diff\/revision-1-to-revision-1-proposal-1\.diff$/,
      );
      expect(runtimePayload).not.toHaveProperty("body");

      const clientPayload = await directDiff(
        db,
        { ...runtimeSession, source: "client_mcp" },
        proposal.result_ref,
      );
      expect(clientPayload.body).toContain("Before.");
      expect(clientPayload.body).toContain("After.");
      expect(clientPayload).not.toHaveProperty("path");
    }
  });

  it("rejects a diff over the per-file limit before sending a command", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 2402,
      taskSlug: "oversize-document-diff",
    });
    const runtime = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.taskId, scaffold.taskId));
    const session = buildMcpSession(scaffold, "coordinator", { runtimeId: runtime.runtimeId });
    const approved = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Large revision",
        kind: "general",
        body: "ࠀ".repeat(174_725),
        rationale: "Create the large base revision.",
      },
    );
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: approved.resultRef,
        body: "ࠁ".repeat(174_725),
        rationale: "Replace the large revision.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const resolved = await resolveDocumentDiff(db, session, { ref: proposal.result_ref });
    const diffBytes = Buffer.byteLength(resolved.body, "utf8");
    expect(diffBytes).toBeGreaterThan(MAX_WRITE_AGENT_FILE_BYTES);
    expect(diffBytes).toBeLessThan(MAX_WRITE_AGENT_FILE_BYTES + 1024);

    await expect(directDiff(db, session, proposal.result_ref)).rejects.toThrow(
      new RegExp(
        `${String(diffBytes)} UTF-8 bytes.*diff closer revisions or read the two revisions directly`,
        "i",
      ),
    );
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("resolves added and removed operand uploads without rewriting the canonical diff", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
    const scaffold = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 2403,
      taskSlug: "upload-document-diff",
    });
    const runtime = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.taskId, scaffold.taskId));
    const session = buildMcpSession(scaffold, "coordinator", { runtimeId: runtime.runtimeId });
    const quotedFilename = 'résumé "final".txt';
    const addedId = crypto.randomUUID();
    const removedId = crypto.randomUUID();
    const blobId = await storeTestBlob(db);
    await db.insert(uploads).values(
      [
        [addedId, quotedFilename],
        [removedId, "old.txt"],
      ].map(([id, filename]) => ({
        id: id ?? "",
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        uploadedBy: scaffold.userId,
        filename: filename ?? "",
        blobId,
        sizeBytes: 3,
        mimeType: "text/plain",
      })),
    );
    const approved = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Uploads",
        kind: "general",
        body: "Keep.",
        rationale: "Create the base with a bare upload line.",
      },
    );
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: approved.resultRef,
        body: "Keep.\n\nNew.",
        rationale: "Swap the upload.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);

    await db
      .update(documentRevisions)
      .set({ canonicalMarkdown: `Keep.\n\nupload://${removedId}` })
      .where(eq(documentRevisions.id, approved.revision.id));
    await db
      .update(documentProposals)
      .set({ canonicalMarkdown: `Keep.\n\n[spec](upload://${addedId})` })
      .where(eq(documentProposals.documentId, approved.id));
    let descriptor: RuntimeMaterialization | undefined;
    const body = await directDiff(db, session, proposal.result_ref, (value) => {
      descriptor = value;
    });

    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    if (!descriptor) throw new Error("diff descriptor missing");
    expect(descriptor.uploads).toEqual([]);
    const diff = renderMaterialization(descriptor).files[0]?.content ?? "";
    expect(diff).toContain(`-upload://${removedId}`);
    expect(diff).toContain(`+[spec](upload://${addedId})`);
    expect(diff).not.toContain("file://");
    expect(body).not.toHaveProperty("uploads");
    expect(body).not.toHaveProperty("unavailable_uploads");
    const stored = await resolveDocumentDiff(db, session, { ref: proposal.result_ref });
    expect(diff).toBe(stored.body);
    vi.mocked(isRuntimeConnected).mockReset();
  });
});

async function directDiff(
  db: Parameters<typeof registerDocumentReadTools>[1],
  session: ResolvedMcpSession,
  ref: string,
  observe?: (value: RuntimeMaterialization) => void,
): Promise<Record<string, JsonValue>> {
  let callback:
    | ((input: { ref: string }) => Promise<{ content?: { type: string; text: string }[] }>)
    | undefined;
  const registrar: ToolRegistrar = {
    registerTool(name, _config, handler) {
      if (name === "diff_document") callback = handler as never;
    },
  };
  const runTool: RunTool = async (_name, _input, fn) =>
    materializationToolResult((await fn()) as JsonValue);
  registerDocumentReadTools(registrar, db, { ...session, presentation: "machine" }, runTool);
  if (!callback) throw new Error("diff_document handler missing");
  const response = await callback({ ref });
  const descriptor = session.source === "runtime" ? materializationOf(response) : undefined;
  if (descriptor) observe?.(descriptor);
  return JSON.parse(
    descriptor ? renderMaterialization(descriptor).text : (response.content?.[0]?.text ?? ""),
  ) as Record<string, JsonValue>;
}
