import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { flushBackgroundWork } from "@/server/engine/background";
import { seedSlackTaskChannel } from "../helpers/slack";
import { createSlackCoreMention } from "../helpers/slack-core";
import { isSlackTask } from "@/server/integrations/slack/task-identity";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { formatDocumentRevisionRef, parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import {
  agents,
  accountIntegrations,
  documentBindings,
  documentProposals,
  documents,
  integrationEntities,
  projectIntegrations,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import {
  confirmProviderDocumentObservation,
  createDocumentAsHuman,
  promoteDocumentAsHuman,
} from "@/server/engine/documents";
import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";

import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import type {
  RunMutationTool,
  RunRuntimeIoMutationTool,
  RunTool,
  ToolRegistrar,
} from "@/server/mcp/register-tools";
import { registerDocumentHybridTools } from "@/server/mcp/tools/documents";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";

// The Canvas mutation service is the Slack boundary. The stand-in confirms
// exactly the proposed title and body as Slack's read-back.
vi.mock("@/server/integrations/slack/canvas-mutation-service", () => ({
  mutateEditableSlackCanvas: vi.fn(),
}));
const mutateMock = vi.mocked(mutateEditableSlackCanvas);

interface McpResponse {
  result?: {
    content?: { type: string; text: string }[];
    isError?: boolean;
    tools?: { name: string; description?: string }[];
  };
}

async function tokenFor(scaffold: Awaited<ReturnType<typeof scaffoldTask>>): Promise<string> {
  return signMcpJwt(
    {
      sub: scaffold.coordinator.wireName,
      task: formatTaskSessionClaimForTest(scaffold.taskNumber),
      projectId: scaffold.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

async function rpc(
  token: string,
  method: "tools/list" | "tools/call",
  params: Record<string, JsonValue>,
  id: number,
): Promise<McpResponse> {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        // Every request here plays the `doc` CLI, the only route by which a
        // task agent reaches the document tools.
        "x-unc-client": "doc",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
  return response.json() as Promise<McpResponse>;
}

function resultRef(response: McpResponse): string {
  expect(response.result?.isError).not.toBe(true);
  const body = JSON.parse(response.result?.content?.[0]?.text ?? "{}") as {
    result_ref?: string;
  };
  if (!body.result_ref) throw new Error("document tool returned no result_ref");
  return body.result_ref;
}

async function call(
  token: string,
  id: number,
  name: "create_document" | "update_document",
  args: Record<string, JsonValue>,
): Promise<string> {
  return resultRef(await rpc(token, "tools/call", { name, arguments: args }, id));
}

describe("Slack hybrid document tools", () => {
  it("routes Canvas writes directly and every other Slack write through proposals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 28_501,
        taskSlug: "slack-hybrid-documents",
      });
      const integration = await seedSlackIntegration(db, scaffold);
      await bindTaskToSlackConversation(db, scaffold, integration.binding);
      const token = await tokenFor(scaffold);

      const tools = (await rpc(token, "tools/list", {}, 1)).result?.tools ?? [];
      for (const name of ["create_document", "update_document"]) {
        const description = tools.find((tool) => tool.name === name)?.description;
        expect(description).toContain("scratch space synced to Slack Canvas");
        expect(description).toContain("submit_result");
        expect(description).toContain("invalidates that Result");
      }

      const canvas = await call(token, 2, "create_document", {
        title: "Slack scratchpad",
        kind: "canvas",
        body: "Draft one.",
        rationale: "Share working notes.",
      });
      expect(parseUncRef(canvas)?.kind).toBe("documentRevision");

      const canvasUpdate = await call(token, 3, "update_document", {
        ref: canvas,
        body: "Draft two.",
        rationale: "Refresh working notes.",
      });
      expect(parseUncRef(canvasUpdate)?.kind).toBe("documentRevision");

      const omittedKind = await call(token, 4, "create_document", {
        title: "Library draft",
        body: "Candidate.",
        rationale: "Propose a durable document.",
      });
      expect(parseDocumentTaskRefSource(omittedKind)?.kind).toBe("documentProposal");
      const generalKind = await call(token, 5, "create_document", {
        title: "Explicit library draft",
        kind: "general",
        body: "Candidate.",
        rationale: "Propose another durable document.",
      });
      expect(parseDocumentTaskRefSource(generalKind)?.kind).toBe("documentProposal");

      const proposalUpdate = await call(token, 6, "update_document", {
        ref: omittedKind,
        body: "Revised candidate.",
        rationale: "Revise the proposal.",
      });
      expect(parseDocumentTaskRefSource(proposalUpdate)?.kind).toBe("documentProposal");

      const canvasPromotion = await call(token, 7, "update_document", {
        ref: canvasUpdate,
        kind: "general",
        rationale: "Promote the scratchpad.",
      });
      expect(parseDocumentTaskRefSource(canvasPromotion)?.kind).toBe("documentProposal");

      const general = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Existing library document",
          kind: "general",
          body: "Original.",
          rationale: "Seed an update target.",
        },
      );
      for (const [id, args] of [
        [8, { ref: general.resultRef, body: "Changed.", rationale: "Propose an edit." }],
        [
          9,
          {
            ref: general.resultRef,
            kind: "canvas",
            rationale: "Propose moving this document to Canvas.",
          },
        ],
      ] as const) {
        expect(
          parseDocumentTaskRefSource(await call(token, id, "update_document", args))?.kind,
        ).toBe("documentProposal");
      }

      const liveRows = await db
        .select()
        .from(documents)
        .where(and(eq(documents.projectId, scaffold.projectId), eq(documents.state, "live")));
      expect(liveRows.filter((row) => row.kind === "canvas")).toHaveLength(1);
      expect(await db.select().from(documentProposals)).toHaveLength(6);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the frozen core Slack origin for hybrid writes without legacy identity, including after closure", async () => {
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreMention(db);
    try {
      await flushBackgroundWork();
      const [agent] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, f.task.id), eq(agents.roleId, f.scaffold.coordinatorRoleId)));
      if (!agent || agent.runtimeId !== f.runtimeId) throw new Error("routed coordinator missing");
      expect(f.task.integrationOriginChannelKey).toBeTruthy();
      expect(f.task.resultRequirement).toBe("optional");
      expect(await isSlackTask(db, f.task.id)).toBe(true);
      const token = await signMcpJwt(
        {
          sub: agent.wireName,
          task: formatTaskSessionClaimForTest(f.task.number),
          projectId: f.task.projectId,
          role: "coordinator",
          executionGeneration: agent.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      const tools = (await rpc(token, "tools/list", {}, 1)).result?.tools ?? [];
      expect(tools.find((tool) => tool.name === "update_document")?.description).toMatch(
        /every other write returns a proposal ref/i,
      );
      const source = await createDocumentAsHuman(
        db,
        { projectId: f.task.projectId, userId: f.scaffold.userId },
        {
          placement: "task",
          taskId: f.task.id,
          title: "Core source",
          kind: "general",
          body: "Original.",
          rationale: "Prepare a local source.",
        },
      );
      const proposed = await call(token, 2, "update_document", {
        ref: source.resultRef,
        body: "Candidate.",
        rationale: "Propose a reviewed edit.",
      });
      expect(parseDocumentTaskRefSource(proposed)?.kind).toBe("documentProposal");
      expect((await db.select().from(documents).where(eq(documents.id, source.id)))[0]?.body).toBe(
        "Original.",
      );
      await db
        .update(taskChannels)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(taskChannels.id, f.channel.id));
      expect(await isSlackTask(db, f.task.id)).toBe(true);
      await db
        .update(tasks)
        .set({
          integrationOriginChannelKey: "another-provider-origin",
          automaticResultChannelKey: null,
        })
        .where(eq(tasks.id, f.task.id));
      expect(await isSlackTask(db, f.task.id)).toBe(false);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["autonomous", "webhook"] as const)(
    "keeps core %s product-other tasks on direct document writes",
    async (source) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        await updateTaskPolicy(db, scaffold.taskId, {
          ...(source === "autonomous" ? { autonomous: true as const } : {}),
          deliveryCode: "not_required",
          resultRequirement: "optional",
        });
        await db
          .update(tasks)
          .set({ integrationOriginChannelKey: null, automaticResultChannelKey: null })
          .where(eq(tasks.id, scaffold.taskId));
        expect(await isSlackTask(db, scaffold.taskId)).toBe(false);
        const written = await call(await tokenFor(scaffold), 3, "create_document", {
          title: `Core ${source} document`,
          body: "Direct content.",
          rationale: "Keep provider-specific review policy.",
        });
        expect(parseUncRef(written)?.kind).toBe("documentRevision");
        expect(await db.select().from(documentProposals)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps required-Result Slack tasks on proposals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 28_502,
        taskSlug: "slack-required-result-documents",
      });
      await seedSlackIntegration(db, scaffold);
      await seedSlackTaskChannel(db, scaffold, { channel: "C_REQUIRED", ts: "1" });
      await updateTaskPolicy(db, scaffold.taskId, { origin: "channel" });

      const ref = await call(await tokenFor(scaffold), 10, "create_document", {
        title: "Canvas candidate",
        kind: "canvas",
        body: "Candidate.",
        rationale: "Required Results still review this write.",
      });
      expect(parseDocumentTaskRefSource(ref)?.kind).toBe("documentProposal");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("treats an MCP-backed optional task as non-Slack and still refuses direct proposal calls", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 28_503,
        taskSlug: "mcp-backed-optional-documents",
      });
      const slackFixture = await seedSlackIntegration(db, scaffold);
      const accountIntegrationId = ulid();
      await db.insert(accountIntegrations).values({
        id: accountIntegrationId,
        accountId: scaffold.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "Test MCP",
        alias: "test-mcp",
        url: "https://mcp.example.test/rpc",
        authType: "none",
        createdBy: scaffold.userId,
      });
      const projectIntegrationId = ulid();
      await db.insert(projectIntegrations).values({
        id: projectIntegrationId,
        accountId: scaffold.accountId,
        projectId: scaffold.projectId,
        accountIntegrationId,
        runtimeId: slackFixture.binding.runtimeId,
        workflowId: scaffold.workflowId,
        createdBy: scaffold.userId,
      });
      await updateTaskPolicy(db, scaffold.taskId, {
        origin: "channel",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });

      const direct = await call(await tokenFor(scaffold), 11, "create_document", {
        title: "Direct general document",
        body: "Written directly.",
        rationale: "The MCP integration is not Slack.",
      });
      expect(parseUncRef(direct)?.kind).toBe("documentRevision");

      const session = buildMcpSession(scaffold, "coordinator", {
        taskDeliveryCode: "not_required",
        isSlackTask: false,
      });
      await expect(
        createDocumentProposal(
          db,
          session,
          {
            title: "Forbidden proposal",
            body: "Must not persist.",
            rationale: "Exercise the engine admission guard.",
          },
          documentProposalMutationCommand(session, "create_document", "negative"),
        ),
      ).rejects.toThrow(/writes documents directly/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes MCP edits to a promoted live-bound Canvas", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 28_505,
        taskSlug: "slack-bound-canvas-update",
      });
      const slack = await seedSlackIntegration(db, scaffold);
      await bindTaskToSlackConversation(db, scaffold, slack.binding);
      const token = await tokenFor(scaffold);

      const created = parseUncRef(
        await call(token, 20, "create_document", {
          title: "Bound scratchpad",
          kind: "canvas",
          body: "Draft one.",
          rationale: "Share working notes.",
        }),
      );
      if (created?.kind !== "documentRevision")
        throw new Error("canvas create returned no revision");
      const [doc] = await db
        .select({ id: documents.id, version: documents.version })
        .from(documents)
        .where(
          and(
            eq(documents.projectId, scaffold.projectId),
            eq(documents.seq, created.documentSequence),
          ),
        );
      if (!doc || doc.version === null) throw new Error("canvas document missing");
      await runCanvasSyncDrainLane(db);

      const entityId = `entity_${ulid()}`;
      await db.insert(integrationEntities).values({
        id: entityId,
        accountId: scaffold.accountId,
        providerScopeId: slack.providerScopeId,
        accountIntegrationId: slack.integration.id,
        entityKind: "document",
        externalId: `F-${ulid()}`,
      });
      // The Canvas create queued a provisioning binding. Stand in for the
      // mirror finishing its Slack create: the binding goes live on an entity.
      const [binding] = await db
        .update(documentBindings)
        .set({ state: "live", integrationEntityId: entityId })
        .where(eq(documentBindings.documentId, doc.id))
        .returning({ id: documentBindings.id });
      if (!binding) throw new Error("canvas create queued no binding");
      const bindingId = binding.id;
      const observed = await confirmProviderDocumentObservation(db, {
        projectId: scaffold.projectId,
        documentId: doc.id,
        bindingId,
        expectedDocumentVersion: doc.version,
        expectedLifecycleRevision: 0,
        expectedBindingRevision: 0,
        title: "Bound scratchpad",
        markdown: "Draft one.",
        rationale: "Slack read-back.",
        cause: "test",
        observedAt: new Date("2026-09-01T10:00:00.000Z"),
      });
      const promoted = await promoteDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          documentId: doc.id,
          version: observed.document.version,
          rationale: "Keep the shared Canvas in the Library.",
        },
      );
      expect(promoted.placement).toBe("library");
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          documentId: doc.id,
          taskId: scaffold.taskId,
          revisionId: promoted.revision.id,
          role: "dependency",
          agentAccess: "edit",
        },
      );
      const promotedObserved = await confirmProviderDocumentObservation(db, {
        projectId: scaffold.projectId,
        documentId: doc.id,
        bindingId,
        expectedDocumentVersion: promoted.version,
        expectedLifecycleRevision: 0,
        expectedBindingRevision: 0,
        title: promoted.title,
        markdown: promoted.body,
        rationale: "Slack read-back after promotion.",
        cause: "test",
        observedAt: new Date("2026-09-01T10:30:00.000Z"),
      });
      expect(
        await db.select().from(documentBindings).where(eq(documentBindings.id, bindingId)),
      ).toEqual([expect.objectContaining({ state: "live", documentId: doc.id })]);
      mutateMock.mockReset();
      mutateMock.mockImplementation(async (mutateDb, input) => {
        const [current] = await mutateDb
          .select({ version: documents.version })
          .from(documents)
          .where(eq(documents.id, input.documentId));
        if (!current || current.version === null) throw new Error("live document missing");
        const confirmed = await confirmProviderDocumentObservation(mutateDb, {
          projectId: input.projectId,
          documentId: input.documentId,
          bindingId,
          expectedDocumentVersion: current.version,
          expectedLifecycleRevision: 0,
          expectedBindingRevision: 0,
          title: input.proposed.title,
          markdown: input.proposed.body,
          rationale: input.rationale ?? "Canvas write.",
          cause: "test",
          observedAt: new Date("2026-09-01T11:00:00.000Z"),
        });
        return {
          kind: "saved" as const,
          documentId: input.documentId,
          version: confirmed.document.version,
          revisionId: confirmed.document.revision.id,
          observationId: confirmed.observationId,
          appliedSteps: 1,
        };
      });

      // A runtime-I/O runner needs a connected runtime; these runners call the
      // tool body straight against the test database.
      const session = buildMcpSession(scaffold, "coordinator", {
        isSlackTask: true,
        taskOrigin: "channel",
        taskDeliveryCode: "not_required",
      });
      let update:
        | ((input: Record<string, JsonValue>, extra: { requestId: string }) => Promise<object>)
        | undefined;
      const registrar = {
        registerTool(name: string, _config: object, callback: typeof update) {
          if (name === "update_document") update = callback;
          return {};
        },
      } as ToolRegistrar;
      const runTool: RunTool = async (_name, _input, fn) => (await fn()) as never;
      const runMutation: RunMutationTool = async (_name, _input, fn, options) => {
        const result = await fn(db);
        await options?.postCommit?.(db);
        return result as never;
      };
      const runIo: RunRuntimeIoMutationTool = async (_name, _input, fn) =>
        (await fn(db, {} as never, () => undefined)) as never;
      registerDocumentHybridTools(registrar, db, session, runTool, runMutation, runIo);
      const updateDocument = async (args: Record<string, JsonValue>, requestId: string) => {
        if (!update) throw new Error("update_document handler missing");
        const result = (await update(args, { requestId })) as { result_ref?: string };
        if (!result.result_ref) throw new Error("update_document returned no result_ref");
        return result.result_ref;
      };

      const base = promotedObserved.document.version;
      const explicitKind = await updateDocument(
        {
          ref: formatDocumentRevisionRef(created.projectSlug, created.documentSequence, base),
          kind: "canvas",
          body: "Draft two.",
          rationale: "Repeat the current kind.",
        },
        "explicit-kind",
      );
      expect(parseUncRef(explicitKind)).toMatchObject({
        kind: "documentRevision",
        revision: base + 1,
      });
      const omittedKind = await updateDocument(
        { ref: explicitKind, body: "Draft three.", rationale: "Inherit the current kind." },
        "omitted-kind",
      );
      expect(parseUncRef(omittedKind)).toMatchObject({
        kind: "documentRevision",
        revision: base + 2,
      });
      expect(mutateMock).toHaveBeenCalledTimes(2);

      const kindProposal = await updateDocument(
        { ref: omittedKind, kind: "general", rationale: "Promote the scratchpad." },
        "promotion",
      );
      expect(parseDocumentTaskRefSource(kindProposal)?.kind).toBe("documentProposal");
      expect(mutateMock).toHaveBeenCalledTimes(2);
      const [live] = await db
        .select({ kind: documents.kind, body: documents.body, version: documents.version })
        .from(documents)
        .where(eq(documents.id, doc.id));
      expect(live).toEqual({ kind: "canvas", body: "Draft three.", version: base + 2 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a direct Canvas update when its kind changes after routing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 28_504,
        taskSlug: "slack-kind-race",
      });
      const integration = await seedSlackIntegration(db, scaffold);
      await bindTaskToSlackConversation(db, scaffold, integration.binding);
      const created = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Canvas race",
          kind: "canvas",
          body: "Original.",
          rationale: "Seed the race target.",
        },
      );
      const session = buildMcpSession(scaffold, "coordinator", {
        isSlackTask: true,
        taskOrigin: "channel",
        taskDeliveryCode: "not_required",
      });
      let update:
        | ((input: Record<string, JsonValue>, extra: { requestId: string }) => Promise<object>)
        | undefined;
      const registrar = {
        registerTool(name: string, _config: object, callback: typeof update) {
          if (name === "update_document") update = callback;
          return {};
        },
      } as ToolRegistrar;
      const runTool: RunTool = async (_name, _input, fn) => (await fn()) as never;
      const runMutation: RunMutationTool = async (_name, _input, fn) => {
        await db.update(documents).set({ kind: "general" }).where(eq(documents.id, created.id));
        return (await fn(db)) as never;
      };
      const runIo: RunRuntimeIoMutationTool = () =>
        Promise.reject(new Error("native Canvas race must not use the provider runner"));
      registerDocumentHybridTools(registrar, db, session, runTool, runMutation, runIo);
      if (!update) throw new Error("update_document handler missing");

      await expect(
        update(
          {
            ref: created.resultRef,
            body: "Raced update.",
            rationale: "Catch a kind change after route selection.",
          },
          { requestId: "kind-race" },
        ),
      ).rejects.toThrow("document update target changed; read it again and retry");
      expect(
        (
          await db
            .select({ body: documents.body })
            .from(documents)
            .where(eq(documents.id, created.id))
        )[0]?.body,
      ).toBe("Original.");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
