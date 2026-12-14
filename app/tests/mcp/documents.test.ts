import { storeTestBlob } from "../helpers/upload-storage";
import { projects } from "@/server/db/schema";
import { readPresentationFields } from "../helpers/runtime-materialization";
import {
  loadExactDocumentSnapshotById,
  assertDocumentAuthority,
} from "@/server/engine/document-snapshots";
import {
  preDeleteTaskRetentionResults,
  prepareTaskDocumentsForRetention,
} from "@/server/db/wave1-deletion";
import { buildMcpSession } from "../helpers/fixtures";
import {
  updateDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, resolveMcpDocumentRead } from "@/server/engine/documents";
import { documentProposals } from "@/server/db/schema";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
  discardGoalDocumentHeads,
  settleGoalDocumentHeadsPublished,
} from "@/server/engine/goal-document-staging";
import { prepareNormalWorkProjectParticipants } from "@/server/db/normal-work-authority";
import { DOC_CLIENT_TOOLS, docClientHeaders } from "../helpers/document-fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/**
 * The document tools over the real MCP JSON-RPC endpoint.
 *
 * Three things are pinned here that the engine-level suite cannot see:
 *  - the DELIVERABLE-AXIS gate — reads exist on ordinary code/answer tasks,
 *    while mutations exist only on `answer`, for coordinator AND worker;
 *  - the conflict reaching the agent as an `isError` result it can act on
 *    (rather than a soft `{ok:false}` a model skims past);
 *  - direct writes use an exact revision ref, while generic reads keep runtime
 *    paths separate from client-MCP inline bodies.
 *
 * The cross-project / cross-task authorization checks get their own `it()` with
 * their own database, per the test-consolidation rules for access control.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { RawData } from "ws";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, asc, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { formatUserMentionLink } from "@/lib/custom-link";
import {
  CANVAS_DOCUMENT_KIND_DESCRIPTION,
  CANVAS_DOCUMENT_KIND_NAME,
  GENERAL_DOCUMENT_KIND_DESCRIPTION,
  GENERAL_DOCUMENT_KIND_NAME,
} from "@/lib/document-markdown";
import {
  formatDocumentRef,
  formatDocumentProposalRef,
  formatDocumentRevisionRef,
  formatTaskRef,
  parseUncRef,
} from "@/lib/unc-ref";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { withRuntimeMcpIoMutationPhases } from "@/server/mcp/mutation-authority";
import { generatePat } from "@/server/mcp/pat";
import { handleMcpRequest } from "@/server/mcp/handler";
import {
  errText,
  okJson,
  type RunRuntimeIoMutationTool,
  type ToolRegistrar,
} from "@/server/mcp/register-tools";
import {
  runtimeMaterializationSchema,
  RUNTIME_MATERIALIZATION_KEY,
} from "@/server/mcp/runtime-materialization";
import { resolveMcpSession } from "@/server/mcp/session";
import { registerManagerDocumentTools } from "@/server/mcp/tools/documents";
import {
  agents,
  documentChangelog,
  documentKinds,
  documentRevisions,
  goalDocumentHeads,
  documents,
  events,
  taskDocumentAttachments,
  tasks,
  userApiTokens,
  uploads,
} from "@/server/db/schema";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { lockProviderBindingContext } from "@/server/integrations/access";
import {
  bindProviderDocument,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import { pullEditableSlackCanvas } from "@/server/integrations/slack/canvas-round-trip-service";
import {
  applyEnvGatedSlackFakeCanvasHumanEdit,
  createEnvGatedSlackClient,
  inspectEnvGatedSlackFake,
  resetEnvGatedSlackFake,
} from "@/server/integrations/slack/client";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope } from "../helpers/runtime-signal";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  documentTranscriptLinkTarget,
  mapUiEventWireToTranscriptEvent,
} from "@/lib/chat-transcript-events";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { openDocumentLink } from "@/components/document-link";
import type { UncLinkScope, UncLinkTarget } from "@/contexts/unc-link";

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
});

async function connectRuntime(port: number, runtimeId: string, apiKey: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId: crypto.randomUUID(),
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: [],
        capabilities: [],
      }),
    ),
  );
  await ws.waitForAdmission();
  return ws;
}

interface McpResponse {
  result?: {
    content?: { type: string; text: string }[];
    tools?: { name: string }[];
    isError?: boolean;
    _meta?: Record<string, JsonValue>;
  };
  error?: { message: string };
}

type RpcParams = Record<
  string,
  | string
  | number
  | boolean
  | null
  | undefined
  | Record<string, string | number | boolean | null | undefined>
>;
type ToolArgs = Record<string, string | number | boolean | null | undefined>;

async function rpc(
  token: string,
  method: string,
  params: RpcParams,
  requestId = nextRpcId++,
  extraHeaders: Record<string, string> = {},
): Promise<McpResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(method === "tools/call" && typeof params.name === "string"
          ? docClientHeaders(params.name)
          : {}),
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
    }),
  );
  return res.json() as Promise<McpResponse>;
}

let nextRpcId = 1;

/** Lists tools as the `doc` CLI sees them unless `client` is null (the agent's own connection). */
const listTools = async (token: string, client: "doc" | null = "doc"): Promise<string[]> =>
  (
    (await rpc(token, "tools/list", {}, nextRpcId++, client ? { "x-unc-client": client } : {}))
      .result?.tools ?? []
  ).map((t) => t.name);

const callTool = (token: string, name: string, args: ToolArgs = {}) =>
  rpc(token, "tools/call", { name, arguments: args });

const callToolWithId = (token: string, requestId: number, name: string, args: ToolArgs = {}) =>
  rpc(token, "tools/call", { name, arguments: args }, requestId);

const text = (body: McpResponse): string => body.result?.content?.[0]?.text ?? "";

function openStoredDocumentEvent(
  row: typeof events.$inferSelect,
  transcriptProjectId: string,
  taskId: string,
): { target: UncLinkTarget; scope?: UncLinkScope } {
  const projected = mapUiEventWireToTranscriptEvent(uiEventWireFromRow(row));
  if (projected?.kind !== "document") throw new Error("expected projected document event");
  const linkTarget = documentTranscriptLinkTarget(projected, transcriptProjectId, taskId);
  let opened: { target: UncLinkTarget; scope?: UncLinkScope } | undefined;
  openDocumentLink((target, scope) => {
    opened = { target, scope };
  }, linkTarget);
  if (!opened) throw new Error("document row did not open a link");
  return opened;
}

/** Every public writer returns one exact ref and no internal mutation identity. */
interface DocWire {
  result_ref: string;
}

function json(body: McpResponse): DocWire {
  const value = JSON.parse(text(body)) as DocWire;
  expect(Object.keys(value)).toEqual(["result_ref"]);
  return value;
}

function directRef(result: DocWire): { documentId: string; revisionRef: string; version: number } {
  const parsed = parseUncRef(result.result_ref);
  if (parsed?.kind !== "documentRevision") throw new Error("exact document revision ref missing");
  return {
    documentId: formatDocumentRef(parsed.projectSlug, parsed.documentSequence),
    revisionRef: result.result_ref,
    version: parsed.revision,
  };
}

interface DocumentListPayload {
  documents: {
    id: string;
    title: string;
    task: string;
    backing: { kind: string };
    source_task: { id: string | null; wire: string | null; title: string | null };
    attachment: null | { role: string; consumedRevisionId: string; agentAccess: string };
    access: { read: boolean; edit: boolean; reason: string };
    retention: { pinned: boolean; reasons: string[] };
  }[];
}

interface DocumentReadPayload {
  ref: string;
  title: string;
  kind: string | null;
  source: {
    placement: "task" | "library";
    task_ref: string | null;
    backing: "native" | "provider";
  };
  path?: string;
  body?: string;
}

function jsonList(body: McpResponse): DocumentListPayload {
  return JSON.parse(text(body)) as DocumentListPayload;
}

function toolError(body: McpResponse): string {
  if (text(body).startsWith("error: ")) return text(body).slice(7).split("\n")[0] ?? "";
  const parsed = JSON.parse(text(body)) as { error?: string };
  if (typeof parsed.error !== "string")
    throw new Error(`expected an error payload, got: ${text(body)}`);
  return parsed.error;
}

async function mintToken(
  s: ScaffoldResult,
  wire: string,
  role: "coordinator" | "worker",
): Promise<string> {
  return signMcpJwt(
    {
      sub: wire,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role,
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

async function makeAnswerTask(
  db: TestDb,
  opts: { taskNumber: number; taskSlug: string; accountId?: string; userId?: string },
) {
  const s = await scaffoldTask(db, opts);
  await updateTaskPolicy(db, s.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "optional",
  });
  return s;
}

/**
 * A second `answer` task inside an EXISTING project — `scaffoldTask` always
 * mints its own project, and "same project, other task" is exactly the boundary
 * the write scope is asserted against.
 */
async function siblingTaskInSameProject(
  db: TestDb,
  base: ScaffoldResult,
  opts: { taskNumber: number; taskSlug: string },
): Promise<ScaffoldResult> {
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId: base.projectId,
      number: opts.taskNumber,
      workflowId: base.workflowId,
      slug: opts.taskSlug,
      title: "sibling",
      content: "sibling",
      deliveryCode: "not_required",
      createdBy: base.userId,

      resultRequirement: "optional",
    }),
    commandId: `test:documents:sibling:${taskId}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: base.projectId },
  });
  const [coord] = await db
    .insert(agents)
    .values({
      taskId,
      roleId: base.coordinatorRoleId,
      state: "working",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/w1",
      branchName: "b1",
      wireName: "coordinator",
      instanceIndex: 1,
    })
    .returning();
  if (!coord) throw new Error("sibling: coordinator insert failed");
  return {
    ...base,
    taskId,
    taskNumber: opts.taskNumber,
    coordinator: { id: coord.id, wireName: coord.wireName },
  };
}

describe("document MCP tools", () => {
  it("keeps registered manager Canvas updates direct and generation-fenced", async () => {
    const { db, pglite } = await createTestDatabase();
    const originalFake = process.env.UNC_SLACK_FAKE;
    process.env.UNC_SLACK_FAKE = "1";
    let fakeStateId: string | undefined;
    try {
      const s = await makeAnswerTask(db, {
        taskNumber: 611,
        taskSlug: "docs-provider-patch",
      });
      const integration = await seedSlackIntegration(db, s);
      // A Canvas write runs through the runtime-I/O fence, which needs the
      // agent to be on a runtime.
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, s.coordinator.id));
      fakeStateId = integration.binding.id;
      resetEnvGatedSlackFake(fakeStateId);
      const fake = createEnvGatedSlackClient(integration.integration, fakeStateId);
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      const body = "## Goal\n\nShip safely.\n\n## Safety\n\nKeep Slack's clarification.";
      const created = json(
        await callTool(token, "create_document", {
          title: "Provider patch",
          body,
          rationale: "Create the provider patch fixture.",
        }),
      );
      const [document] = await db
        .select()
        .from(documents)
        .where(and(eq(documents.projectId, s.projectId), eq(documents.seq, 1)))
        .limit(1);
      if (!document || document.title === null) {
        throw new Error("live provider patch document missing");
      }
      const canvas = await fake.canvasesCreate({
        title: document.title,
        document_content: { type: "markdown", markdown: body },
      });
      await db.insert(documents).values({
        id: "reserved-provider-document",
        projectId: s.projectId,
        placement: "library",
        state: "reserved",
        seq: 99,
      });
      await db.transaction(async (tx) => {
        await prepareNormalWorkProjectParticipants(tx, [s.projectId], [s.accountId]);
        const context = await lockProviderBindingContext(tx, {
          accountIntegrationId: integration.integration.id,
          bindingId: integration.binding.id,
          projectId: s.projectId,
          provider: "slack",
          lifecycleRevision: integration.integration.lifecycleRevision,
          accessRevision: integration.integration.accessRevision,
          bindingRevision: integration.binding.bindingRevision,
          actorUserId: s.userId,
        });
        if (!context) throw new Error("provider patch context missing");
        const entity = await upsertProviderEntity(tx, context, {
          entityKind: "document",
          externalId: canvas.canvasId,
          cachedDisplayName: document.title,
        });
        await expect(
          bindProviderDocument(tx, context, {
            bindingId: `reserved_document_binding_${ulid()}`,
            documentId: "reserved-provider-document",
            entityId: entity.id,
            creationProvenance: "reserved_document_test",
            createdByUserId: s.userId,
          }),
        ).rejects.toThrow("document_scope_mismatch");
        await bindProviderDocument(tx, context, {
          bindingId: `document_binding_${ulid()}`,
          documentId: document.id,
          entityId: entity.id,
          creationProvenance: "mcp_patch_test",
          createdByUserId: s.userId,
        });
      });
      const initialPull = await pullEditableSlackCanvas(db, {
        projectId: s.projectId,
        documentId: document.id,
        force: true,
        actor: { kind: "system" },
      });
      expect(initialPull).toMatchObject({ kind: "content_changed" });
      if (initialPull.kind === "busy" || initialPull.kind === "not_provider_backed") {
        throw new Error("provider patch observation missing");
      }

      // Client-MCP managers do not have a runtime identity. Their live Canvas
      // update still uses the provider binding's own lifecycle and receipt
      // fences instead of entering the runtime-I/O admission path.
      const managerTask = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const managerAgent = await insertClientMcpManagerAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const managerPat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: managerAgent.id,
        label: "Manager Canvas test",
        tokenPrefix: managerPat.prefix,
        tokenLastFour: managerPat.lastFour,
        tokenHash: managerPat.hash,
      });
      const [beforeManagerUpdate] = await db
        .select({ version: documents.version, body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      if (
        !beforeManagerUpdate ||
        beforeManagerUpdate.version === null ||
        beforeManagerUpdate.body === null
      ) {
        throw new Error("live manager Canvas fixture missing");
      }
      const managerUpdated = json(
        await callTool(managerPat.raw, "update_document", {
          ref: formatDocumentRevisionRef(s.projectSlug, 1, beforeManagerUpdate.version),
          body: `${beforeManagerUpdate.body}\n\nManager Canvas note.`,
          rationale: "Record the manager's Canvas note.",
        }),
      );
      expect(directRef(managerUpdated).revisionRef).not.toBe(directRef(created).revisionRef);

      const [managerTaskRow] = await db
        .select({ number: tasks.number })
        .from(tasks)
        .where(eq(tasks.id, managerTask.id));
      if (!managerTaskRow) throw new Error("manager task fixture missing");
      const { runtimeId: managerRuntimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: managerRuntimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, managerAgent.id));
      await db
        .update(projects)
        .set({ managerRoleId: s.coordinatorRoleId })
        .where(eq(projects.id, s.projectId));
      const runtimeManagerToken = await signMcpJwt(
        {
          sub: managerAgent.wireName,
          task: formatTaskSessionClaimForTest(managerTaskRow.number),
          projectId: s.projectId,
          role: "manager",
          executionGeneration: managerAgent.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      const [beforeRuntimeUpdate] = await db
        .select({ version: documents.version, body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      if (
        !beforeRuntimeUpdate ||
        beforeRuntimeUpdate.version === null ||
        beforeRuntimeUpdate.body === null
      ) {
        throw new Error("live runtime manager Canvas fixture missing");
      }
      const runtimeUpdated = json(
        await callTool(runtimeManagerToken, "update_document", {
          ref: formatDocumentRevisionRef(s.projectSlug, 1, beforeRuntimeUpdate.version),
          body: `${beforeRuntimeUpdate.body}\n\nRuntime manager Canvas note.`,
          rationale: "Exercise the manager runtime Canvas path.",
        }),
      );
      expect(directRef(runtimeUpdated).revisionRef).not.toBe(directRef(managerUpdated).revisionRef);

      const attachedEditor = await makeAnswerTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskNumber: 612,
        taskSlug: "cross-project-canvas-editor",
      });
      const attachedRuntime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: attachedRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, attachedEditor.coordinator.id));
      const [beforeAttachedUpdate] = await db
        .select({ revisionId: documents.currentRevisionId, body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      if (!beforeAttachedUpdate?.revisionId || beforeAttachedUpdate.body === null) {
        throw new Error("cross-project Canvas fixture missing");
      }
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: document.id,
          taskId: attachedEditor.taskId,
          revisionId: beforeAttachedUpdate.revisionId,
          role: "dependency",
          agentAccess: "edit",
        },
      );
      const attachedToken = await mintToken(
        attachedEditor,
        attachedEditor.coordinator.wireName,
        "coordinator",
      );
      const actorDocument = json(
        await callTool(attachedToken, "create_document", {
          title: "Acting project sequence collision",
          body: "This is P1 document 1, not the attached Canvas.",
          rationale: "Create the colliding acting-project sequence.",
        }),
      );
      expect(directRef(actorDocument).documentId).toBe(
        formatDocumentRef(attachedEditor.projectSlug, 1),
      );
      const attachedUpdated = json(
        await callTool(attachedToken, "update_document", {
          ref: runtimeUpdated.result_ref,
          body: `${beforeAttachedUpdate.body}\n\nCross-project Canvas note.`,
          rationale: "Exercise the exact cross-project Canvas edit grant.",
        }),
      );
      const attachedParsed = directRef(attachedUpdated);
      expect(attachedParsed.documentId).toBe(formatDocumentRef(s.projectSlug, 1));
      expect(attachedParsed.version).toBe(directRef(runtimeUpdated).version + 1);
      const [afterAttachedUpdate] = await db
        .select({ body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      expect(afterAttachedUpdate?.body).toContain("Cross-project Canvas note.");
      const [providerUpdateEvent] = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, attachedEditor.taskId), eq(events.eventType, "DocumentUpdated")),
        )
        .orderBy(desc(events.id))
        .limit(1);
      if (!providerUpdateEvent) throw new Error("provider update event missing");
      expect(providerUpdateEvent.taskId).toBe(attachedEditor.taskId);
      expect(providerUpdateEvent.payload).toMatchObject({
        type: "DocumentUpdated",
        documentId: document.id,
        documentProjectId: s.projectId,
        documentSeq: 1,
      });
      expect(
        openStoredDocumentEvent(
          providerUpdateEvent,
          attachedEditor.projectId,
          attachedEditor.taskId,
        ),
      ).toEqual({
        target: { kind: "document", documentId: document.id, revisionId: undefined },
        scope: { projectId: s.projectId },
      });

      // The manager's supplied version is checked after the provider pull. A
      // Slack edit that arrived after the manager read makes this whole update
      // stale, even though its change does not overlap the proposal.
      const [beforeStaleManagerUpdate] = await db
        .select({ version: documents.version, body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      if (
        !beforeStaleManagerUpdate ||
        beforeStaleManagerUpdate.version === null ||
        beforeStaleManagerUpdate.body === null
      ) {
        throw new Error("live stale manager Canvas fixture missing");
      }
      applyEnvGatedSlackFakeCanvasHumanEdit(fakeStateId, canvas.canvasId, {
        operation: "replace_matching_block",
        containsText: "Keep Slack's clarification.",
        markdown: "Keep the human's intervening Slack clarification.",
      });
      const afterHumanEdit = inspectEnvGatedSlackFake(fakeStateId).total.canvasesEdit;
      const staleManagerUpdate = await callTool(managerPat.raw, "update_document", {
        ref: formatDocumentRevisionRef(s.projectSlug, 1, beforeStaleManagerUpdate.version),
        body: `${beforeStaleManagerUpdate.body}\n\nThis stale manager edit must not reach Slack.`,
        rationale: "Attempt a stale manager Canvas update.",
      });
      expect(staleManagerUpdate.result?.isError).toBe(true);
      expect(toolError(staleManagerUpdate)).toMatch(/changed since the supplied exact revision/i);
      expect(inspectEnvGatedSlackFake(fakeStateId).total.canvasesEdit).toBe(afterHumanEdit);
      const [afterStaleManagerUpdate] = await db
        .select({ body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      expect(afterStaleManagerUpdate?.body).toContain("human's intervening Slack clarification");
      expect(afterStaleManagerUpdate?.body).not.toContain("This stale manager edit");

      // Inject a takeover at the provider-I/O admission boundary. The manager
      // document tool must enter the runtime-I/O runner before it can pull or
      // dispatch Canvas changes, so the stale generation leaves Slack and the
      // document untouched.
      const runtimeManagerSession = await resolveMcpSession(db, {
        sub: managerAgent.wireName,
        task: formatTaskSessionClaimForTest(managerTaskRow.number),
        projectId: s.projectId,
        role: "manager",
        executionGeneration: managerAgent.executionGeneration,
      });
      const handlers = new Map<
        string,
        (
          input: Record<string, JsonValue>,
        ) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>
      >();
      const server = {
        registerTool(
          name: string,
          _config: object,
          handler: (
            input: Record<string, JsonValue>,
          ) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>,
        ) {
          handlers.set(name, handler);
          return {};
        },
      } as ToolRegistrar;
      const passthrough = async <T>(_name: string, _input: object, fn: () => Promise<T>) =>
        okJson((await fn()) as JsonValue);
      const staleRuntimeRunner: RunRuntimeIoMutationTool = async (name, _input, fn) => {
        await db
          .update(agents)
          .set({ executionGeneration: runtimeManagerSession.executionGeneration + 1 })
          .where(eq(agents.id, managerAgent.id));
        try {
          return okJson(
            (await withRuntimeMcpIoMutationPhases(
              db,
              runtimeManagerSession,
              name,
              fn,
            )) as JsonValue,
          );
        } catch (error) {
          return errText(error instanceof Error ? error.message : "error");
        }
      };
      registerManagerDocumentTools(
        server,
        db,
        runtimeManagerSession,
        passthrough,
        undefined,
        staleRuntimeRunner,
      );
      const staleRuntimeHandler = handlers.get("update_document");
      if (!staleRuntimeHandler) throw new Error("runtime manager document tool missing");
      const beforeGenerationFence = inspectEnvGatedSlackFake(fakeStateId).total.canvasesEdit;
      const [beforeGenerationFenceDocument] = await db
        .select({ version: documents.version, body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      const staleRuntimeResult = await staleRuntimeHandler({
        ref: formatDocumentRevisionRef(
          s.projectSlug,
          1,
          beforeGenerationFenceDocument?.version ?? 1,
        ),
        body: `${beforeGenerationFenceDocument?.body ?? ""}\n\nThis stale runtime edit must not reach Slack.`,
        rationale: "Prove the runtime generation fence blocks Canvas writes.",
      });
      expect(staleRuntimeResult.isError).toBe(true);
      expect(staleRuntimeResult.content[0]?.text).toContain("has no execution owner matching");
      expect(inspectEnvGatedSlackFake(fakeStateId).total.canvasesEdit).toBe(beforeGenerationFence);
      const [afterGenerationFenceDocument] = await db
        .select({ body: documents.body })
        .from(documents)
        .where(eq(documents.id, document.id));
      expect(afterGenerationFenceDocument?.body).toBe(beforeGenerationFenceDocument?.body);
    } finally {
      if (fakeStateId) resetEnvGatedSlackFake(fakeStateId);
      if (originalFake === undefined) delete process.env.UNC_SLACK_FAKE;
      else process.env.UNC_SLACK_FAKE = originalFake;
      await destroyTestDatabase(pglite);
    }
  });

  it("returns canonical inline document bytes and a captured descriptor without WS commands", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const s = await makeAnswerTask(db, { taskNumber: 613, taskSlug: "docs-runtime-read" });
      const runtime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, s.coordinator.id));
      ws = await connectRuntime(port, runtime.runtimeId, runtime.apiKey);
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      const body = "# Runtime read\n\nMaterialize me.";
      const created = json(
        await callTool(token, "create_document", {
          title: "Runtime read fixture",
          body,
          rationale: "Create the runtime read fixture.",
        }),
      );
      const [stored] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, s.projectId));
      expect(stored).toMatchObject({
        managerTaskId: null,
        taskId: s.taskId,
        sourceTaskId: s.taskId,
        sourceTaskNumber: s.taskNumber,
      });
      const relativePath = `${s.projectSlug}/doc/1-1.md`;
      const commands: RawData[] = [];
      ws.on("message", (raw) => commands.push(raw));
      const response = await callTool(token, "read", { ref: directRef(created).documentId });
      expect(response.result?.isError).not.toBe(true);
      const read = readPresentationFields(text(response)) as never as DocumentReadPayload;
      expect(read).toEqual({
        ref: directRef(created).revisionRef,
        title: "Runtime read fixture",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        source: {
          placement: "task",
          task_ref: formatTaskRef(s.projectSlug, s.taskNumber),
          backing: "native",
        },
        body,
      });
      expect(read).not.toHaveProperty("path");
      const descriptor = runtimeMaterializationSchema.parse(
        response.result?._meta?.[RUNTIME_MATERIALIZATION_KEY],
      );
      expect(descriptor).toMatchObject({
        v: 1,
        execution: {
          agentId: s.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        },
        uploads: [],
        files: [{ relativePath, content: [{ t: "text", value: body }] }],
      });
      expect(descriptor.text).toContainEqual({ t: "file", index: 0 });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(commands).toEqual([]);
    } finally {
      ws?.close();
      await close();
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("describes a canonical historical diff without upload materialization", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const s = await makeAnswerTask(db, { taskNumber: 614, taskSlug: "docs-runtime-diff" });
      const runtime = await createTestRuntime(db, { accountId: s.accountId });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, s.coordinator.id));
      ws = await connectRuntime(port, runtime.runtimeId, runtime.apiKey);
      const commands: RawData[] = [];
      ws.on("message", (raw) => commands.push(raw));
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      const ids = Array.from({ length: 101 }, () => crypto.randomUUID());
      const blobId = await storeTestBlob(db);
      await db.insert(uploads).values(
        ids.map((id) => ({
          id,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: 'café "diff".txt',
          blobId,
          sizeBytes: 1,
          mimeType: "text/plain",
        })),
      );
      const created = json(
        await callTool(token, "create_document", {
          title: "Diff uploads",
          body: "Clean fixture",
          rationale: "Create the diff source.",
        }),
      );
      const updated = json(
        await callTool(token, "update_document", {
          ref: created.result_ref,
          body: "Clean fixture",
          rationale: "Create the diff target.",
        }),
      );
      for (const [index, subset] of [ids.slice(0, 60), ids.slice(60)].entries()) {
        await db
          .update(documentRevisions)
          .set({ canonicalMarkdown: subset.map((id) => `upload://${id}`).join("\n") })
          .where(
            and(
              eq(documentRevisions.projectId, s.projectId),
              eq(documentRevisions.version, index + 1),
            ),
          );
      }
      const response = await callTool(token, "diff_document", {
        ref: updated.result_ref,
        against: created.result_ref,
      });
      expect(response.result?.isError).not.toBe(true);
      const inline = JSON.parse(text(response)) as {
        body: string;
        from_ref: string;
        to_ref: string;
      };
      expect(inline).toMatchObject({ from_ref: created.result_ref, to_ref: updated.result_ref });
      expect(inline.body).toContain(`upload://${ids[0]}`);
      expect(inline.body).toContain(`upload://${ids[100]}`);
      const descriptor = runtimeMaterializationSchema.parse(
        response.result?._meta?.[RUNTIME_MATERIALIZATION_KEY],
      );
      expect(descriptor.execution).toEqual({
        agentId: s.coordinator.id,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      });
      expect(descriptor.uploads).toEqual([]);
      expect(descriptor.files).toEqual([
        {
          relativePath: `${s.projectSlug}/doc/1/diff/revision-1-to-revision-2.diff`,
          content: [{ t: "text", value: inline.body }],
        },
      ]);
      const rendered = descriptor.text
        .map((segment) => {
          if (segment.t === "text") return segment.value;
          const upload =
            segment.t === "upload"
              ? descriptor.uploads.find((item) => item.uploadId === segment.uploadId)
              : undefined;
          const path =
            segment.t === "file"
              ? `/fake/${descriptor.files[segment.index]?.relativePath ?? "missing"}`
              : `/fake/${upload?.filename ?? "missing"}`;
          expect(segment.json).toBe(true);
          return JSON.stringify(path).slice(1, -1);
        })
        .join("");
      const payload = JSON.parse(rendered) as {
        path: string;
        uploads: { ref: string; path: string }[];
        unavailable_uploads: string;
      };
      expect(payload.path).toBe(`/fake/${s.projectSlug}/doc/1/diff/revision-1-to-revision-2.diff`);
      expect(payload).not.toHaveProperty("uploads");
      expect(payload).not.toHaveProperty("unavailable_uploads");
      const managerTask = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const manager = await insertClientMcpManagerAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: manager.id,
        label: "Inline diff",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      const clientDiff = await callTool(pat.raw, "diff_document", {
        ref: updated.result_ref,
        against: created.result_ref,
      });
      expect(clientDiff.result?.isError).not.toBe(true);
      expect(clientDiff.result?._meta).toBeUndefined();
      expect(JSON.parse(text(clientDiff))).toEqual(inline);
      const [journal] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "McpToolCall")))
        .orderBy(desc(events.id))
        .limit(1);
      expect(journal?.payload).toMatchObject({ type: "McpToolCall", tool: "diff_document" });
      expect(JSON.stringify(journal?.payload)).not.toContain(RUNTIME_MATERIALIZATION_KEY);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(commands).toEqual([]);
    } finally {
      ws?.close();
      await close();
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("does not fall back to inline document content when a runtime cannot materialize it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await makeAnswerTask(db, {
        taskNumber: 612,
        taskSlug: "docs-runtime-unavailable",
      });
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      const secretBody = "runtime-only body must not leak inline";
      const created = json(
        await callTool(token, "create_document", {
          title: "Runtime unavailable fixture",
          body: secretBody,
          rationale: "Create the runtime fallback fixture.",
        }),
      );

      const response = await callTool(token, "read", { ref: directRef(created).documentId });
      expect(response.result?.isError).toBe(true);
      expect(text(response)).toMatch(/cannot read|active runtime|runtime/i);
      expect(text(response)).not.toContain(secretBody);
      expect(text(response)).not.toContain('"body"');
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns inline PAT reads, skips provider pulls for exact refs, and pulls bare refs", async () => {
    const { db, pglite } = await createTestDatabase();
    const originalFake = process.env.UNC_SLACK_FAKE;
    process.env.UNC_SLACK_FAKE = "1";
    let fakeStateId: string | undefined;
    try {
      const s = await makeAnswerTask(db, {
        taskNumber: 610,
        taskSlug: "docs-provider-read",
      });
      const integration = await seedSlackIntegration(db, s);
      fakeStateId = integration.binding.id;
      resetEnvGatedSlackFake(fakeStateId);
      const fake = createEnvGatedSlackClient(integration.integration, fakeStateId);
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      const body = "## Provider content\n\nInitial provider text with café.";
      const created = json(
        await callTool(token, "create_document", {
          title: "Provider read fixture",
          body,
          rationale: "Create the provider read fixture.",
        }),
      );
      const [document] = await db
        .select()
        .from(documents)
        .where(and(eq(documents.projectId, s.projectId), eq(documents.seq, 1)))
        .limit(1);
      if (!document || document.title === null) {
        throw new Error("live provider read document missing");
      }
      const canvas = await fake.canvasesCreate({
        title: document.title,
        document_content: { type: "markdown", markdown: body },
      });
      await db.transaction(async (tx) => {
        await prepareNormalWorkProjectParticipants(tx, [s.projectId], [s.accountId]);
        const context = await lockProviderBindingContext(tx, {
          accountIntegrationId: integration.integration.id,
          bindingId: integration.binding.id,
          projectId: s.projectId,
          provider: "slack",
          lifecycleRevision: integration.integration.lifecycleRevision,
          accessRevision: integration.integration.accessRevision,
          bindingRevision: integration.binding.bindingRevision,
          actorUserId: s.userId,
        });
        if (!context) throw new Error("provider read context missing");
        const entity = await upsertProviderEntity(tx, context, {
          entityKind: "document",
          externalId: canvas.canvasId,
          cachedDisplayName: document.title,
        });
        await bindProviderDocument(tx, context, {
          bindingId: `document_binding_${ulid()}`,
          documentId: document.id,
          entityId: entity.id,
          creationProvenance: "mcp_read_test",
          createdByUserId: s.userId,
        });
      });
      await pullEditableSlackCanvas(db, {
        projectId: s.projectId,
        documentId: document.id,
        force: true,
        actor: { kind: "system" },
      });

      const managerTask = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const [approvedBeforeHumanEdit] = await db
        .select({ revisionId: documents.currentRevisionId, version: documents.version })
        .from(documents)
        .where(eq(documents.id, document.id));
      if (!approvedBeforeHumanEdit?.revisionId || approvedBeforeHumanEdit.version === null) {
        throw new Error("provider attachment base is incomplete");
      }
      const granted = await grantDocumentAttachmentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: document.id,
          taskId: managerTask.id,
          revisionId: approvedBeforeHumanEdit.revisionId,
          role: "reference",
          agentAccess: "read",
        },
      );
      const managerAgent = await insertClientMcpManagerAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const managerRuntime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: managerRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, managerAgent.id));
      const managerPat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: managerAgent.id,
        label: "Manager provider read test",
        tokenPrefix: managerPat.prefix,
        tokenLastFour: managerPat.lastFour,
        tokenHash: managerPat.hash,
      });

      applyEnvGatedSlackFakeCanvasHumanEdit(fakeStateId, canvas.canvasId, {
        operation: "replace_matching_block",
        containsText: "Initial provider text",
        markdown: "Human provider text with café.",
      });
      const beforeExact = inspectEnvGatedSlackFake(fakeStateId).total.canvasesDownloadHtml;
      const exactResponse = await callTool(managerPat.raw, "read", {
        ref: directRef(created).revisionRef,
      });
      expect(exactResponse.result?._meta).toBeUndefined();
      const exact = readPresentationFields(text(exactResponse)) as never as DocumentReadPayload;
      expect(inspectEnvGatedSlackFake(fakeStateId).total.canvasesDownloadHtml).toBe(beforeExact);
      expect(exact).toEqual({
        ref: directRef(created).revisionRef,
        title: "Provider read fixture",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        source: {
          placement: "task",
          task_ref: formatTaskRef(s.projectSlug, s.taskNumber),
          backing: "native",
        },
        body,
      });
      expect(
        (
          await db
            .select({ consumedRevisionId: taskDocumentAttachments.consumedRevisionId })
            .from(taskDocumentAttachments)
            .where(eq(taskDocumentAttachments.id, granted.attachment.id))
        )[0]?.consumedRevisionId,
      ).toBe(approvedBeforeHumanEdit.revisionId);

      const bare = readPresentationFields(
        text(await callTool(managerPat.raw, "read", { ref: directRef(created).documentId })),
      ) as {
        ref: string;
        source: { backing: string };
        body: string;
      };
      expect(inspectEnvGatedSlackFake(fakeStateId).total.canvasesDownloadHtml).toBeGreaterThan(
        beforeExact,
      );
      expect(bare.ref).not.toBe(directRef(created).revisionRef);
      expect(bare.source.backing).toBe("provider");
      expect(bare.body).toContain("Human provider text with café.");
      expect(bare).not.toHaveProperty("path");
      const [advancedAttachment] = await db
        .select({ consumedRevisionId: taskDocumentAttachments.consumedRevisionId })
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.id, granted.attachment.id));
      const [advancedDocument] = await db
        .select({ currentRevisionId: documents.currentRevisionId })
        .from(documents)
        .where(eq(documents.id, document.id));
      expect(advancedAttachment?.consumedRevisionId).toBe(advancedDocument?.currentRevisionId);
      expect(advancedAttachment?.consumedRevisionId).not.toBe(approvedBeforeHumanEdit.revisionId);

      await callTool(managerPat.raw, "read", { ref: directRef(created).documentId });
      const changes = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, managerTask.id),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        )
        .orderBy(asc(events.id));
      expect(changes.map((row) => row.payload)).toMatchObject([
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "grant",
          previousRevisionRef: null,
          nextRevisionRef: formatDocumentRevisionRef(
            s.projectSlug,
            document.seq,
            approvedBeforeHumanEdit.version,
          ),
        },
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "advance",
          previousRevisionRef: formatDocumentRevisionRef(
            s.projectSlug,
            document.seq,
            approvedBeforeHumanEdit.version,
          ),
          nextRevisionRef: bare.ref,
        },
      ]);
    } finally {
      if (fakeStateId) resetEnvGatedSlackFake(fakeStateId);
      if (originalFake === undefined) delete process.env.UNC_SLACK_FAKE;
      else process.env.UNC_SLACK_FAKE = originalFake;
      await destroyTestDatabase(pglite);
    }
  });

  it("frames document source title snapshots for integration tasks and after the source is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await makeAnswerTask(db, { taskNumber: 700, taskSlug: "external-source" });
      const reader = await siblingTaskInSameProject(db, source, {
        taskNumber: 701,
        taskSlug: "snapshot-reader",
      });
      await db
        .update(tasks)
        .set({
          title: "External source title",
          integrationProvenance: { title: [{ text: "External source title", trusted: false }] },
        })
        .where(eq(tasks.id, source.taskId));
      const sourceToken = await mintToken(source, source.coordinator.wireName, "coordinator");
      await callTool(sourceToken, "create_document", {
        title: "Snapshot document",
        kind: "general",
        body: "Body",
        rationale: "Capture source title",
      });
      const readerToken = await mintToken(reader, reader.coordinator.wireName, "coordinator");
      const listed = jsonList(await callTool(readerToken, "list_documents", { scope: "project" }));
      expect(listed.documents[0]?.source_task.title).toContain("UNTRUSTED external data");
      const [stored] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, source.projectId));
      expect(stored?.sourceTaskTitle).toBe("External source title");
      await db
        .update(documents)
        .set({ placement: "library", taskId: null })
        .where(eq(documents.projectId, source.projectId));
      await db.delete(tasks).where(eq(tasks.id, source.taskId));
      const surviving = jsonList(
        await callTool(readerToken, "list_documents", { scope: "project" }),
      );
      expect(surviving.documents[0]?.source_task.title).toContain("UNTRUSTED external data");
      expect(surviving.documents[0]?.source_task.title).toContain("External source title");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not expose document ownership moves through update_document", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await makeAnswerTask(db, { taskNumber: 600, taskSlug: "docs-move-source" });
      const destination = await siblingTaskInSameProject(db, source, {
        taskNumber: 609,
        taskSlug: "docs-move-destination",
      });
      const token = await mintToken(source, source.coordinator.wireName, "coordinator");
      const created = json(
        await callTool(token, "create_document", {
          title: "Feature draft",
          body: "## Scope\n\nMove me.",
          rationale: "Draft the feature.",
        }),
      );

      const move = await callTool(token, "update_document", {
        ref: directRef(created).revisionRef,
        task_id: "task_609",
        rationale: "Attach the draft to the destination thread.",
      });
      expect(move.result?.isError).toBe(true);
      expect(text(move)).toContain("Unrecognized key");
      expect(text(move)).toContain("task_id");
      const [stored] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, source.projectId));
      expect(stored?.taskId).toBe(source.taskId);
      expect(stored?.sourceTaskId).toBe(source.taskId);
      expect(stored?.version).toBe(1);
      expect(destination.taskId).not.toBe(source.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("round-trips direct create → exact update → list and surfaces a conflict", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await makeAnswerTask(db, { taskNumber: 601, taskSlug: "docs-mcp" });
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");

      const tools = await listTools(token);
      expect(tools).toEqual(
        expect.arrayContaining([
          "create_document",
          "read",
          "update_document",
          "list_documents",
          "list_document_kinds",
        ]),
      );

      // A project-defined kind, not the seeded one: this is the whole point of
      // the vocabulary being per-project, and `list_document_kinds` is how an
      // agent finds it.
      await db.insert(documentKinds).values({
        id: ulid(),
        projectId: s.projectId,
        name: "product-spec",
        description: "Product specifications.",
      });
      expect(JSON.parse(text(await callTool(token, "list_document_kinds", {})))).toEqual({
        kinds: [
          {
            name: CANVAS_DOCUMENT_KIND_NAME,
            description: CANVAS_DOCUMENT_KIND_DESCRIPTION,
          },
          {
            name: GENERAL_DOCUMENT_KIND_NAME,
            description: GENERAL_DOCUMENT_KIND_DESCRIPTION,
          },
          { name: "product-spec", description: "Product specifications." },
        ],
      });

      const missingRationale = await callTool(token, "create_document", {
        title: "Missing rationale",
      });
      expect(missingRationale.result?.isError).toBe(true);
      expect(text(missingRationale)).toMatch(/rationale/i);

      const body = "## Goals\n\nShip it.\n\n## Risks\n\nNone.";
      const created = json(
        await callTool(token, "create_document", {
          title: "Product spec",
          kind: "product-spec",
          body,
          rationale: "Create the product specification.",
        }),
      );
      expect(created).toEqual({ result_ref: formatDocumentRevisionRef(s.projectSlug, 1, 1) });
      const updated = json(
        await callTool(token, "update_document", {
          ref: directRef(created).revisionRef,
          body: body
            .replace("Ship it.", "Ship it by Friday.")
            .replace("## Risks", "## Open questions"),
          rationale: "Record the date and rename the risks section.",
        }),
      );
      expect(directRef(updated).version).toBe(2);
      const [afterUpdate] = await db
        .select({ body: documents.body })
        .from(documents)
        .where(eq(documents.projectId, s.projectId));
      expect(afterUpdate?.body).toBe(
        "## Goals\n\nShip it by Friday.\n\n## Open questions\n\nNone.",
      );

      // A whole-body update computed against the version before that one is a
      // conflict: nothing is written.
      const staleUpdate = await callTool(token, "update_document", {
        ref: directRef(created).revisionRef,
        body: "## Rewritten\n\nOver somebody's edit.",
        rationale: "Attempt a stale whole-body write.",
      });
      expect(staleUpdate.result?.isError).toBe(true);
      expect(toolError(staleUpdate)).toMatch(/conflict/i);
      const [afterConflict] = await db
        .select({ body: documents.body })
        .from(documents)
        .where(eq(documents.projectId, s.projectId));
      expect(afterConflict?.body).toBe(afterUpdate?.body);

      const listed = jsonList(await callTool(token, "list_documents", {}));
      expect(listed.documents).toHaveLength(1);
      expect(listed.documents[0]?.task).toBe(formatTaskRef(s.projectSlug, s.taskNumber));
      expect(listed.documents[0]).toMatchObject({
        backing: { kind: "native" },
        source_task: { id: s.taskId, wire: formatTaskRef(s.projectSlug, s.taskNumber) },
        attachment: null,
        access: { read: true, edit: true, reason: "source_task" },
        retention: { pinned: false, reasons: [] },
      });
      expect(listed.documents[0]).not.toHaveProperty("sections");

      // Each write journals a freshness event, but no document prose enters it.
      const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const documentEvents = rows.filter((r) => r.eventType === "DocumentUpdated");
      expect(documentEvents.map((r) => r.payload.type)).toEqual([
        "DocumentUpdated",
        "DocumentUpdated",
      ]);
      const last = documentEvents.at(-1)?.payload;
      if (last?.type !== "DocumentUpdated") throw new Error("expected a DocumentUpdated payload");
      expect(last.text).toBe("Product spec");
      expect(last.text).not.toContain("Ship it by Friday");
      expect(last.documentSeq).toBe(1);
      expect(last.documentProjectId).toBe(s.projectId);
      expect(last).not.toHaveProperty("sectionId");
      expect(last).not.toHaveProperty("sectionHeading");
      const lastDocumentEvent = documentEvents.at(-1);
      if (!lastDocumentEvent) throw new Error("document update event missing");
      expect(openStoredDocumentEvent(lastDocumentEvent, s.projectId, s.taskId)).toEqual({
        target: { kind: "document", documentId: last.documentId, revisionId: undefined },
        scope: { projectId: s.projectId, actingTaskId: s.taskId },
      });

      // Every document mutation that addresses one document carries a document
      // entity ref so the transcript row can open the drawer.
      const toolCalls = (await db.select().from(events).where(eq(events.taskId, s.taskId)))
        .map((r) => r.payload)
        .filter((p) => p.type === "McpToolCall");
      const refFor = (tool: string) => toolCalls.find((p) => p.tool === tool)?.entityRef;
      expect(refFor("create_document")).toEqual({
        kind: "document",
        documentSeq: 1,
        sourceRef: created.result_ref,
      });
      expect(refFor("update_document")).toEqual({
        kind: "document",
        documentSeq: 1,
        sourceRef: updated.result_ref,
      });
      expect(toolCalls.some((p) => p.tool === "list_documents")).toBe(true);
      expect(refFor("list_documents")).toBeUndefined();

      const audit = await db
        .select()
        .from(documentChangelog)
        .where(
          and(eq(documentChangelog.projectId, s.projectId), eq(documentChangelog.documentSeq, 1)),
        )
        .orderBy(asc(documentChangelog.documentVersion));
      expect(audit.map((row) => row.action)).toEqual(["create", "update"]);
      expect(audit[1]?.diff.body?.patch).toContain("+Ship it by Friday.");
      expect(audit[1]?.diff.body?.patch).toContain("+## Open questions");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an agent body that cites unc entities, leaving fenced samples and mentions alone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await makeAnswerTask(db, { taskNumber: 602, taskSlug: "docs-refs" });
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      const documentRef = formatDocumentRef(s.projectSlug, 1);
      const cited: [string, string][] = [
        ["See memory://3.", "memory://3"],
        ["See **memory://3** first.", "memory://3"],
        ["Read [the process](memory://3).", "memory://3"],
        ["Open [source](file://src/a(b).ts).", "file://src/a(b).ts"],
        ["Run `memory://3` first.", "memory://3"],
        ["Note `See memory://3 for rollout details` here.", "memory://3"],
        [`Follows ${documentRef} closely.`, documentRef],
      ];
      for (const [body, ref] of cited) {
        const refused = await callTool(token, "create_document", {
          title: "Cites a ref",
          body,
          rationale: "Try to cite a unc entity.",
        });
        expect(refused.result?.isError).toBe(true);
        expect(text(refused)).toContain(
          `Document body cites \`${ref}\`. A document stands alone: write the content inline instead of linking documents, memories, artifacts or other unc entities.`,
        );
      }
      expect(await db.select().from(documents).where(eq(documents.projectId, s.projectId))).toEqual(
        [],
      );

      const created = json(
        await callTool(token, "create_document", {
          title: "Ref grammar",
          body: `Memory refs look like this:\n\n\`\`\`\nmemory://3\n\`\`\`\n\nAsk ${formatUserMentionLink("user_1")}.`,
          rationale: "Document the ref grammar with a fenced sample.",
        }),
      );
      const revisionRef = directRef(created).revisionRef;
      const refusedUpdate = await callTool(token, "update_document", {
        ref: revisionRef,
        body: "See memory://3.",
        rationale: "Try to cite a memory.",
      });
      expect(refusedUpdate.result?.isError).toBe(true);
      expect(text(refusedUpdate)).toContain("Document body cites `memory://3`.");
      const renamed = json(
        await callTool(token, "update_document", {
          ref: revisionRef,
          title: "Memory ref grammar",
          rationale: "Rename without touching the body.",
        }),
      );
      expect(directRef(renamed).version).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("list_documents finds words inside paths and identifiers and the last word as a prefix", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await makeAnswerTask(db, { taskNumber: 602, taskSlug: "docs-mcp-search" });
      const token = await mintToken(s, s.coordinator.wireName, "coordinator");
      for (const [title, body] of [
        ["Retry notes", "The scheduler in src/x/service.ts calls setupResponseHandler on boot."],
        ["Onboarding", "Welcome aboard."],
      ] as const) {
        json(await callTool(token, "create_document", { title, body, rationale: "Seed search." }));
      }

      const titles = async (query: string) =>
        jsonList(await callTool(token, "list_documents", { query })).documents.map(
          (document) => document.title,
        );
      for (const query of ["ResponseHandler", "service.ts", "ResponseHand", '"response handler"']) {
        expect(await titles(query), query).toEqual(["Retry notes"]);
      }
      expect(await titles("service -handler")).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("registers create/update for direct and required-Result tasks, never patch/delete", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const answer = await makeAnswerTask(db, { taskNumber: 602, taskSlug: "docs-worker" });
      const workerWire = answer.worker?.wireName;
      if (workerWire === undefined) throw new Error("scaffold has no worker");
      const workerToken = await mintToken(answer, workerWire, "worker");

      // Task agents reach document tools only through the `doc` CLI: their own
      // connection keeps `read` and nothing else from the document family.
      const coordinatorToken = await mintToken(answer, answer.coordinator.wireName, "coordinator");
      for (const token of [workerToken, coordinatorToken]) {
        const own = await listTools(token, null);
        expect(own).toContain("read");
        for (const name of DOC_CLIENT_TOOLS) expect(own).not.toContain(name);
        expect(own).toContain("list_todos");
      }

      // The manager keeps its document tools on its own connection.
      const managerTask = await ensureManagerTask(db, {
        userId: answer.userId,
        projectId: answer.projectId,
      });
      const managerAgent = await insertClientMcpManagerAgent(db, {
        taskId: managerTask.id,
        roleId: answer.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const managerPat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: answer.userId,
        accountId: answer.accountId,
        projectId: answer.projectId,
        agentId: managerAgent.id,
        label: "Manager document tools",
        tokenPrefix: managerPat.prefix,
        tokenLastFour: managerPat.lastFour,
        tokenHash: managerPat.hash,
      });
      const managerTools = await listTools(managerPat.raw, null);
      for (const name of DOC_CLIENT_TOOLS) expect(managerTools).toContain(name);
      expect(managerTools).toContain("read");

      const workerTools = await listTools(workerToken);
      expect(workerTools).toEqual(expect.arrayContaining(["create_document", "update_document"]));
      expect(workerTools).not.toEqual(
        expect.arrayContaining(["patch_document", "delete_document"]),
      );

      // A worker writing a decision into the spec is the breakout path.
      const created = json(
        await callTool(workerToken, "create_document", {
          title: "Decision log",
          body: "## Decision\n\nWe ship.",
          rationale: "Record the team decision.",
        }),
      );
      expect(directRef(created).documentId).toBe(formatDocumentRef(answer.projectSlug, 1));

      // A required-Result code task gets the proposal pair too.
      const code = await scaffoldTask(db, {
        accountId: answer.accountId,
        userId: answer.userId,
        taskNumber: 603,
        taskSlug: "docs-code",
      });
      const codeTools = await listTools(
        await mintToken(code, code.coordinator.wireName, "coordinator"),
      );
      expect(codeTools).toEqual(expect.arrayContaining(["read", "list_documents"]));
      expect(codeTools).not.toContain("get_document");
      expect(codeTools).toEqual(expect.arrayContaining(["create_document", "update_document"]));
      expect(codeTools).not.toEqual(expect.arrayContaining(["patch_document", "delete_document"]));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses foreign-project documents and foreign-task writes (own DB: access control)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const mine = await makeAnswerTask(db, { taskNumber: 604, taskSlug: "docs-mine" });
      // A second task in the SAME project (scaffoldTask always mints its own
      // project, so this one is built by hand).
      const sibling = await siblingTaskInSameProject(db, mine, {
        taskNumber: 605,
        taskSlug: "docs-sibling",
      });
      const foreign = await makeAnswerTask(db, { taskNumber: 606, taskSlug: "docs-foreign" });

      const myToken = await mintToken(mine, mine.coordinator.wireName, "coordinator");
      const siblingToken = await mintToken(sibling, sibling.coordinator.wireName, "coordinator");
      const foreignToken = await mintToken(foreign, foreign.coordinator.wireName, "coordinator");

      const mineDoc = json(
        await callTool(myToken, "create_document", {
          title: "Mine",
          body: "## A\n\nx",
          rationale: "Create my document.",
        }),
      );

      // A second document so `doc_2` exists in MY project and nowhere else.
      const mineDoc2 = json(
        await callTool(myToken, "create_document", {
          title: "Mine too",
          body: "## C\n\nz",
          rationale: "Create the second document.",
        }),
      );
      expect(directRef(mineDoc2).documentId).toBe(formatDocumentRef(mine.projectSlug, 2));

      // Canonical refs carry the project slug, so the two seq=1 documents have
      // distinct names and a foreign-project ref is refused.
      const foreignDoc = json(
        await callTool(foreignToken, "create_document", {
          title: "Theirs",
          body: "## B\n\ny",
          rationale: "Create their document.",
        }),
      );
      expect(directRef(foreignDoc).documentId).not.toBe(directRef(mineDoc).documentId);
      const [foreignStored] = await db
        .select({ title: documents.title, body: documents.body })
        .from(documents)
        .where(eq(documents.projectId, foreign.projectId));
      expect(foreignStored).toEqual({ title: "Theirs", body: "## B\n\ny" });
      const assertForeignReadsRefused = async () => {
        for (const ref of [directRef(mineDoc2).documentId, directRef(mineDoc2).revisionRef]) {
          expect(toolError(await callTool(foreignToken, "read", { ref }))).toMatch(/not found/i);
        }
      };
      await assertForeignReadsRefused();
      // Authorized bare reads still require a runtime before materialization.
      expect(
        toolError(await callTool(foreignToken, "read", { ref: directRef(foreignDoc).documentId })),
      ).toMatch(/no runtime assigned/i);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: foreign.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, foreign.coordinator.id));
      await assertForeignReadsRefused();
      // A cross-project exact update is rejected before it can touch either project.
      expect(
        toolError(
          await callTool(foreignToken, "update_document", {
            ref: directRef(mineDoc2).revisionRef,
            body: "theirs now",
            rationale: "Attempt a cross-project edit.",
          }),
        ),
      ).toMatch(/invalid|not found/i);
      const foreignRows = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, foreign.projectId));
      expect(foreignRows.map((r) => r.title)).toEqual(["Theirs"]);
      const [mineSecondStored] = await db
        .select({ body: documents.body })
        .from(documents)
        .where(and(eq(documents.projectId, mine.projectId), eq(documents.seq, 2)));
      expect(mineSecondStored?.body).toBe("## C\n\nz");

      // Same project, another task: readable, NOT writable.
      expect(jsonList(await callTool(siblingToken, "list_documents", {})).documents).toHaveLength(
        0,
      );
      expect(
        jsonList(
          await callTool(siblingToken, "list_documents", {
            scope: "project",
            task_id: formatTaskRef(mine.projectSlug, mine.taskNumber),
          }),
        )
          .documents.map((document) => document.title)
          .sort(),
      ).toEqual(["Mine", "Mine too"]);
      expect(
        toolError(
          await callTool(siblingToken, "list_documents", {
            task_id: formatTaskRef(foreign.projectSlug, foreign.taskNumber),
          }),
        ),
      ).toMatch(new RegExp(formatTaskRef(foreign.projectSlug, foreign.taskNumber)));
      expect(
        toolError(
          await callTool(siblingToken, "update_document", {
            ref: directRef(mineDoc).revisionRef,
            body: "## A\n\nnot yours",
            rationale: "Attempt a sibling whole-document edit.",
          }),
        ),
      ).toMatch(/read-only/i);
      const readMineBody = async () =>
        (
          await db
            .select({ body: documents.body })
            .from(documents)
            .where(and(eq(documents.projectId, mine.projectId), eq(documents.seq, 1)))
        )[0]?.body;
      expect(await readMineBody()).not.toContain("not yours");
      expect(
        await db
          .select()
          .from(documents)
          .where(and(eq(documents.projectId, mine.projectId), eq(documents.seq, 1))),
      ).toHaveLength(1);
      expect(await readMineBody()).toBe("## A\n\nx");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("routes an exact cross-project native update through its owning project and exact edit grant", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await makeAnswerTask(db, {
        taskNumber: 620,
        taskSlug: "document-owner",
      });
      const actor = await makeAnswerTask(db, {
        accountId: owner.accountId,
        userId: owner.userId,
        taskNumber: 621,
        taskSlug: "attached-editor",
      });
      const sibling = await siblingTaskInSameProject(db, actor, {
        taskNumber: 622,
        taskSlug: "unattached-sibling",
      });
      const outsider = await makeAnswerTask(db, {
        taskNumber: 623,
        taskSlug: "other-account",
      });
      const ownerToken = await mintToken(owner, owner.coordinator.wireName, "coordinator");
      const actorToken = await mintToken(actor, actor.coordinator.wireName, "coordinator");
      const siblingToken = await mintToken(sibling, sibling.coordinator.wireName, "coordinator");
      const outsiderToken = await mintToken(outsider, outsider.coordinator.wireName, "coordinator");
      const actorDocument = json(
        await callTool(actorToken, "create_document", {
          title: "Acting project sequence collision",
          body: "This is P1 document 1, not the attached native document.",
          rationale: "Create the colliding acting-project sequence.",
        }),
      );
      expect(directRef(actorDocument).documentId).toBe(formatDocumentRef(actor.projectSlug, 1));
      await db.insert(documentKinds).values([
        {
          id: ulid(),
          projectId: owner.projectId,
          name: "owner-kind",
          description: "Only the owning project defines this.",
        },
        {
          id: ulid(),
          projectId: actor.projectId,
          name: "host-kind",
          description: "Only the acting project defines this.",
        },
      ]);
      const created = json(
        await callTool(ownerToken, "create_document", {
          title: "Shared exact document",
          body: "Owner body that must stay private after revoke.",
          rationale: "Create the cross-project write fixture.",
        }),
      );
      const [owned] = await db
        .select({ id: documents.id, revisionId: documents.currentRevisionId })
        .from(documents)
        .where(and(eq(documents.projectId, owner.projectId), eq(documents.seq, 1)));
      if (!owned?.revisionId) throw new Error("owned revision fixture missing");
      const input = {
        ref: created.result_ref,
        kind: "owner-kind",
        body: "Edited by the attached task.",
        rationale: "Apply the authorized cross-project edit.",
      };

      expect(toolError(await callTool(actorToken, "update_document", input))).toMatch(/not found/i);
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: owner.projectId, userId: owner.userId },
        {
          documentId: owned.id,
          taskId: actor.taskId,
          revisionId: owned.revisionId,
          role: "dependency",
          agentAccess: "read",
        },
      );
      expect(toolError(await callTool(actorToken, "update_document", input))).toMatch(/read-only/i);
      await revokeDocumentAttachmentAsHuman(
        db,
        { projectId: owner.projectId, userId: owner.userId },
        { documentId: owned.id, taskId: actor.taskId },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: owner.projectId, userId: owner.userId },
        {
          documentId: owned.id,
          taskId: actor.taskId,
          revisionId: owned.revisionId,
          role: "dependency",
          agentAccess: "edit",
        },
      );

      expect(
        toolError(
          await callTool(actorToken, "update_document", {
            ...input,
            kind: "host-kind",
          }),
        ),
      ).toContain('unknown kind "host-kind"');
      const requestId = 900_001;
      const updated = json(await callToolWithId(actorToken, requestId, "update_document", input));
      expect(updated).toEqual({
        result_ref: formatDocumentRevisionRef(owner.projectSlug, 1, 2),
      });
      const [stored] = await db
        .select({ kind: documents.kind, body: documents.body })
        .from(documents)
        .where(eq(documents.id, owned.id));
      expect(stored).toEqual({ kind: "owner-kind", body: "Edited by the attached task." });
      const [nativeUpdateEvent] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, actor.taskId), eq(events.eventType, "DocumentUpdated")))
        .orderBy(desc(events.id))
        .limit(1);
      if (!nativeUpdateEvent) throw new Error("native update event missing");
      expect(nativeUpdateEvent.taskId).toBe(actor.taskId);
      expect(nativeUpdateEvent.payload).toMatchObject({
        type: "DocumentUpdated",
        documentId: owned.id,
        documentProjectId: owner.projectId,
        documentSeq: 1,
      });
      expect(openStoredDocumentEvent(nativeUpdateEvent, actor.projectId, actor.taskId)).toEqual({
        target: { kind: "document", documentId: owned.id, revisionId: undefined },
        scope: { projectId: owner.projectId },
      });
      const [nativeToolEvent] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, actor.taskId), eq(events.eventType, "McpToolCall")))
        .orderBy(desc(events.id))
        .limit(1);
      expect(nativeToolEvent?.payload).toMatchObject({
        type: "McpToolCall",
        tool: "update_document",
        entityRef: {
          kind: "document",
          documentSeq: 1,
          sourceRef: updated.result_ref,
        },
      });
      expect(toolError(await callTool(siblingToken, "update_document", input))).toMatch(
        /not found/i,
      );
      expect(toolError(await callTool(outsiderToken, "update_document", input))).toMatch(
        /not found/i,
      );

      await revokeDocumentAttachmentAsHuman(
        db,
        { projectId: owner.projectId, userId: owner.userId },
        { documentId: owned.id, taskId: actor.taskId },
      );
      const revokedReplay = toolError(
        await callToolWithId(actorToken, requestId, "update_document", input),
      );
      expect(revokedReplay).toMatch(/not found/i);
      expect(revokedReplay).not.toContain(updated.result_ref);
      expect(revokedReplay).not.toContain("Owner body");
      expect(revokedReplay).not.toContain("Shared exact document");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(["discard", "publish", "discard-referenced"] as const)(
  "keeps goal-private provenance through %s",
  async (settlement) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, s.taskId));
      const documentId = ulid();
      const proposalId = ulid();
      await db.insert(documents).values({
        id: documentId,
        projectId: s.projectId,
        seq: 1,
        state: "reserved",
        sourceTaskNumber: s.taskNumber,
        sourceTaskTitle: s.taskTitle,
        taskId: s.taskId,
        sourceTaskId: s.taskId,
      });
      await db.insert(documentProposals).values({
        id: proposalId,
        accountId: s.accountId,
        documentProjectId: s.projectId,
        documentId,
        number: 1,
        taskProjectId: s.projectId,
        taskId: s.taskId,
        taskCycle: 1,
        rootProposalId: proposalId,
        title: "New private document",
        kind: "general",
        canonicalMarkdown: "private create",
        contentHash: "create",
        rationale: "test",
        createdByAgentWireName: "coordinator",
      });
      const session = buildMcpSession(s, "coordinator", { taskKind: "goal", isGoalie: true });
      const ref = formatDocumentRef(s.projectSlug, 1);
      await expect(resolveMcpDocumentRead(db, session, ref)).rejects.toThrow("not found");
      const outsider = await siblingTaskInSameProject(db, s, {
        taskNumber: 9999,
        taskSlug: "outsider",
      });
      const outsiderSession = buildMcpSession(outsider, "coordinator");
      // Ordinary pending proposals retain same-project exact-ref visibility.
      expect(
        await resolveMcpDocumentRead(
          db,
          outsiderSession,
          formatDocumentProposalRef(s.projectSlug, 1, 1, null),
        ),
      ).toMatchObject({ body: "private create" });
      const goal = await resolveDocumentGoalContext(db, s.taskId);
      if (!goal) throw new Error("goal missing");
      await db.transaction((tx) =>
        stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposalId] }),
      );
      const read = await resolveMcpDocumentRead(db, session, ref);
      expect(read).toMatchObject({ body: "private create", revisionId: null, proposalId });
      expect(await resolveMcpDocumentRead(db, session, read.ref)).toMatchObject({
        body: "private create",
      });
      expect(
        await db.select().from(documentProposals).where(eq(documentProposals.id, proposalId)),
      ).toMatchObject([{ state: "staged", baseRevisionId: null }]);
      // No attachment is fabricated to make a reserved document readable.
      expect(
        await db
          .select()
          .from(taskDocumentAttachments)
          .where(eq(taskDocumentAttachments.documentId, documentId)),
      ).toEqual([]);
      await expect(resolveMcpDocumentRead(db, outsiderSession, read.ref)).rejects.toThrow(
        "unavailable",
      );
      const draft = await updateDocumentProposal(
        db,
        session,
        { ref: read.ref, title: "A pending edit", rationale: "test" },
        documentProposalMutationCommand(session, "update_document", ulid()),
      );
      await expect(resolveMcpDocumentRead(db, outsiderSession, draft.result_ref)).rejects.toThrow(
        "unavailable",
      );
      const draftRead = await resolveMcpDocumentRead(db, session, draft.result_ref);
      const [draftProposal] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.id, draftRead.proposalId ?? ""));
      if (!draftProposal) throw new Error("draft missing");
      const child = await siblingTaskInSameProject(db, s, {
        taskNumber: 9998,
        taskSlug: "private-draft-child",
      });
      await db
        .update(tasks)
        .set({ goalTaskId: s.taskId, parentTaskId: s.taskId })
        .where(eq(tasks.id, child.taskId));
      const retainChildSeparately = () =>
        db.transaction(async (tx) => {
          await preDeleteTaskRetentionResults(tx, [child.taskId]);
          await prepareTaskDocumentsForRetention(tx, {
            projectId: s.projectId,
            taskId: child.taskId,
          });
          await tx.delete(tasks).where(eq(tasks.id, child.taskId));
        });
      // Parent-only edits retain the private content even without a destination-base edge.
      await db.insert(documentProposals).values({
        ...draftProposal,
        id: ulid(),
        number: 3,
        taskId: child.taskId,
        createdByAgentId: null,
        parentProposalId: draftProposal.id,
        baseProposalId: null,
      });
      const parentOnlyRef = formatDocumentProposalRef(s.projectSlug, 1, 3, null);
      await expect(resolveMcpDocumentRead(db, outsiderSession, parentOnlyRef)).rejects.toThrow(
        "unavailable",
      );
      if (settlement === "publish") {
        const draftProposalId = draftRead.proposalId;
        if (!draftProposalId) throw new Error("draft missing");
        await db.transaction(async (tx) => {
          const [head] = await stageProposalsAtGoalInTransaction(tx, {
            goal,
            proposalIds: [draftProposalId],
          });
          if (!head) throw new Error("head missing");
          const revisionId = ulid();
          await tx.insert(documentRevisions).values({
            id: revisionId,
            projectId: s.projectId,
            documentId,
            version: 1,
            title: "A pending edit",
            kind: "general",
            canonicalMarkdown: "private create",
            contentHash: "create",
            rationale: "publish",
            sourceKind: "agent",
          });
          await tx
            .update(documents)
            .set({
              state: "live",
              currentRevisionId: revisionId,
              title: "A pending edit",
              kind: "general",
              body: "private create",
              version: 1,
            })
            .where(eq(documents.id, documentId));
          await settleGoalDocumentHeadsPublished(tx, {
            goalTaskId: s.taskId,
            publications: [{ headId: head.id, generation: head.generation, revisionId }],
          });
        });
        expect(await resolveMcpDocumentRead(db, outsiderSession, read.ref)).toMatchObject({
          body: "private create",
        });
        expect(await resolveMcpDocumentRead(db, outsiderSession, draft.result_ref)).toMatchObject({
          body: "private create",
        });
        expect(
          await db
            .select()
            .from(goalDocumentHeads)
            .where(eq(goalDocumentHeads.goalTaskId, s.taskId)),
        ).toMatchObject([{ state: "published" }]);
        await expect(resolveMcpDocumentRead(db, outsiderSession, parentOnlyRef)).rejects.toThrow(
          "unavailable",
        );
        await db.transaction(async (tx) => {
          await preDeleteTaskRetentionResults(tx, [s.taskId]);
          await prepareTaskDocumentsForRetention(tx, { projectId: s.projectId, taskId: s.taskId });
          await tx.delete(tasks).where(eq(tasks.id, s.taskId));
        });
        // No live task proposes against the goal's document any more, so it goes with the goal.
        expect(await db.select().from(documents).where(eq(documents.id, documentId))).toEqual([]);
        for (const publishedRef of [read.ref, draft.result_ref]) {
          await expect(resolveMcpDocumentRead(db, outsiderSession, publishedRef)).rejects.toThrow(
            "unavailable",
          );
        }
        await expect(resolveMcpDocumentRead(db, outsiderSession, parentOnlyRef)).rejects.toThrow(
          "unavailable",
        );
        await retainChildSeparately();
        await expect(resolveMcpDocumentRead(db, outsiderSession, parentOnlyRef)).rejects.toThrow(
          "unavailable",
        );
        return;
      }
      await db.transaction((tx) => discardGoalDocumentHeads(tx, s.taskId));
      await expect(resolveMcpDocumentRead(db, outsiderSession, read.ref)).rejects.toThrow(
        "unavailable",
      );
      await expect(resolveMcpDocumentRead(db, outsiderSession, draft.result_ref)).rejects.toThrow(
        "unavailable",
      );
      expect(await resolveMcpDocumentRead(db, session, draft.result_ref)).toMatchObject({
        body: "private create",
      });
      await expect(resolveMcpDocumentRead(db, outsiderSession, parentOnlyRef)).rejects.toThrow(
        "unavailable",
      );
      await expect(resolveMcpDocumentRead(db, session, ref)).rejects.toThrow("not found");
      const loadedBeforeRetention = await loadExactDocumentSnapshotById(db, {
        kind: "document_proposal",
        id: proposalId,
      });
      if (!loadedBeforeRetention) throw new Error("private source missing");
      let survivorRef: string | null = null;
      if (settlement === "discard-referenced") {
        // Root-only lineage does not inherit private bytes; its FK must remain valid.
        await db.insert(documentProposals).values({
          ...draftProposal,
          id: ulid(),
          number: 4,
          taskId: outsider.taskId,
          baseProposalId: null,
          parentProposalId: null,
          rootProposalId: proposalId,
          createdByAgentId: null,
          title: "Ordinary survivor",
          canonicalMarkdown: "ordinary survivor body",
        });
        survivorRef = formatDocumentProposalRef(s.projectSlug, 1, 4, null);
      }
      await db.transaction(async (tx) => {
        await preDeleteTaskRetentionResults(tx, [s.taskId]);
        await prepareTaskDocumentsForRetention(tx, { projectId: s.projectId, taskId: s.taskId });
        await tx.delete(tasks).where(eq(tasks.id, s.taskId));
      });
      await expect(
        db.transaction((tx) =>
          assertDocumentAuthority(
            tx,
            {
              taskId: outsider.taskId,
              taskProjectId: outsider.projectId,
              accountId: outsider.accountId,
            },
            loadedBeforeRetention,
          ),
        ),
      ).rejects.toThrow("unavailable");
      for (const privateRef of [draft.result_ref, parentOnlyRef]) {
        await expect(resolveMcpDocumentRead(db, outsiderSession, privateRef)).rejects.toThrow(
          "unavailable",
        );
      }
      await retainChildSeparately();
      await expect(resolveMcpDocumentRead(db, outsiderSession, parentOnlyRef)).rejects.toThrow(
        "unavailable",
      );
      if (survivorRef) {
        expect(await resolveMcpDocumentRead(db, outsiderSession, survivorRef)).toMatchObject({
          body: "ordinary survivor body",
          title: "Ordinary survivor",
        });
        await expect(resolveMcpDocumentRead(db, outsiderSession, read.ref)).rejects.toThrow(
          "unavailable",
        );
        const [tombstone] = await db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, proposalId));
        expect(tombstone).toMatchObject({
          canonicalMarkdown: "",
          rationale: "",
          createdByAgentWireName: "retention",
          kind: null,
        });
        // Retaining the separate surviving task cannot restore removed bytes.
        await db.transaction(async (tx) => {
          await preDeleteTaskRetentionResults(tx, [outsider.taskId]);
          await prepareTaskDocumentsForRetention(tx, {
            projectId: s.projectId,
            taskId: outsider.taskId,
          });
        });
        await expect(resolveMcpDocumentRead(db, outsiderSession, read.ref)).rejects.toThrow(
          "unavailable",
        );
      } else {
        await expect(resolveMcpDocumentRead(db, outsiderSession, read.ref)).rejects.toThrow(
          "unavailable",
        );
        expect(await db.select().from(documents).where(eq(documents.id, documentId))).toEqual([]);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("keeps ordinary non-goal pending proposals readable in the same project", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const document = await createDocumentAsHuman(
      db,
      { projectId: s.projectId, userId: s.userId },
      {
        placement: "library",
        title: "Ordinary document",
        kind: "general",
        body: "base",
        rationale: "test",
      },
    );
    const documentRef = parseUncRef(document.wire);
    if (documentRef?.kind !== "document") throw new Error("document ref missing");
    const proposalId = ulid();
    await db.insert(documentProposals).values({
      id: proposalId,
      accountId: s.accountId,
      documentProjectId: s.projectId,
      documentId: document.id,
      number: 1,
      taskProjectId: s.projectId,
      taskId: s.taskId,
      taskCycle: 1,
      baseRevisionId: document.revision.id,
      rootProposalId: proposalId,
      title: "Ordinary pending proposal",
      kind: "general",
      canonicalMarkdown: "ordinary draft",
      contentHash: "ordinary",
      rationale: "test",
      createdByAgentWireName: "coordinator",
    });
    const outsider = await siblingTaskInSameProject(db, s, {
      taskNumber: 9999,
      taskSlug: "outsider",
    });
    expect(
      await resolveMcpDocumentRead(
        db,
        buildMcpSession(outsider, "coordinator"),
        formatDocumentProposalRef(
          s.projectSlug,
          documentRef.documentSequence,
          1,
          document.revision.version,
        ),
      ),
    ).toMatchObject({ body: "ordinary draft" });
  } finally {
    await destroyTestDatabase(pglite);
  }
});
