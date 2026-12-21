import { withSlackExternalClient } from "@/server/integrations/slack/external-work";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import {
  runCanvasMirrorLanes,
  runCanvasImportLane,
  runCanvasPullLane,
} from "../helpers/canvas-due-work";
/**
 * Slack Canvas import from thread links, fake-backed. The pure parser cases live
 * in slack-canvas-representation.test.ts.
 *
 * Ingress runs through signed Events API and core admission, so every arming case also
 * proves the router, create-summon and DM wiring. The processor runs through
 * `runCanvasImportLane`, or `runCanvasMirrorLanes` where the sweep hook
 * is the claim under test. Race claims live in
 * tests/concurrency/canvas-import.postgres.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { isJsonObject, jsonStringField, type JsonObject, type JsonValue } from "@/lib/json-value";
import { resetServerEnvCache } from "@/env/server";
import {
  integrationInbox,
  integrationInboxDeliveries,
  agents,
  canvasImportRequests,
  canvasSyncRequests,
  documentBindings,
  documentObservations,
  documents,
  members,
  projectIntegrations,
  integrationOutbox,
  taskAttachments,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { drainRetentionJobs } from "../helpers/drain-due-job";
import {
  loadSlackBindingContext,
  type SlackBindingContext,
} from "@/server/integrations/slack/access";
import { MAX_CANVAS_IMPORT_ATTEMPTS } from "@/server/integrations/slack/canvas-import";

import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import {
  readSlackCanvasWithClient,
  slackCanvasMutationChange,
} from "@/server/integrations/slack/canvas-provider-adapter";

import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { parseSlackFileSources } from "@/server/integrations/slack/files";
import { createSlackCoreHarness, SLACK_CORE } from "../helpers/slack-core";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import type {
  ProviderBindingIdentity,
  ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { getProjectForUser } from "@/server/trpc/access";
import { projectRouter } from "@/server/trpc/routers/project";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTaskView, type ScaffoldResult } from "../helpers/fixtures";
import {
  createFakeSlackClient,
  fakeCanvasFileInfo,
  fakeCanvasPermalink,
  fakeNonCanvasFileInfo,
  type FakeSlackCanvasFileInfo,
  type FakeSlackClient,
} from "../helpers/fake-slack";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { slackMessageChangedEvent, slackMessageDeletedEvent } from "../helpers/slack";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => false),
    runtimeHasCapability: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

/**
 * Project deletion calls `cleanupProjectCanvasMirrors` without a client
 * factory. Route it to the test's fake so a Canvas call made during deletion
 * is recorded rather than sent.
 */
let deletionClient: FakeSlackClient | null = null;
vi.mock("@/server/integrations/slack/canvas-mirror", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/integrations/slack/canvas-mirror")>();
  return {
    ...actual,
    cleanupProjectCanvasMirrors: (
      ...args: Parameters<typeof actual.cleanupProjectCanvasMirrors>
    ) => {
      const [db, projectId, options] = args;
      const client = deletionClient;
      return actual.cleanupProjectCanvasMirrors(db, projectId, {
        ...options,
        ...(client ? { clientFactory: () => client } : {}),
      });
    },
  };
});

/**
 * The bot's `files.info` relation on a human-made Canvas, from live samples.
 * A can-edit share gives `write`. A view-only share gives `read` with
 * `editable: true`, so `editable` never decides write access.
 */
const HUMAN_CANVAS_BOT_WRITE_ACCESS = "write";
const HUMAN_CANVAS_BOT_READ_ACCESS = "read";

const TEAM = SLACK_CORE.workspaceId;
const CHANNEL = "CIMPORT01";
const OTHER_CHANNEL = "CELSEWHERE1";
const ROOT_TS = "1800000000.000100";
const DM = "D0UNCIMP01";
const BOT = SLACK_CORE.botUserId;
const HUMAN = SLACK_CORE.humanUserId;
const STRANGER = "U08STRANGE";
const CANVAS_OWNER = "U08OWNER01";
const CANVAS_A = "F0CANVASA1";
const CANVAS_B = "F0CANVASB1";

const FORBIDDEN_CANVAS_METHODS = [
  "canvases.create",
  "canvases.edit",
  "canvases.access.set",
  "canvases.access.delete",
  "canvases.delete",
] as const;

interface Fixture {
  db: TestDb;
  pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  host: ScaffoldResult;
  context: SlackBindingContext;
  client: FakeSlackClient;
  core: Awaited<ReturnType<typeof createSlackCoreHarness>>;
  remoteMessages: Record<string, JsonObject[]>;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Canvas HTML as `canvases.download` serves it: a title heading plus one `<p>` per paragraph. */
function canvasHtml(title: string, paragraphs: readonly string[]): string {
  const body = paragraphs
    .map((text, index) => `<p id="S_P${String(index + 1)}">${escapeHtml(text)}</p>`)
    .join("");
  return `<html><body><h1 id="S_TITLE">${escapeHtml(title)}</h1>${body}</body></html>`;
}

function setCanvasBody(
  client: FakeSlackClient,
  canvasId: string,
  title: string,
  paragraphs: readonly string[],
): void {
  client.setCanvasContent(canvasId, { title, html: canvasHtml(title, paragraphs) });
}

/** A human-made Canvas shared into the task channel, as the processor sees it. */
function humanCanvas(
  canvasId: string,
  overrides: Partial<FakeSlackCanvasFileInfo> = {},
): FakeSlackCanvasFileInfo {
  return fakeCanvasFileInfo(canvasId, {
    ownerUserId: CANVAS_OWNER,
    teamId: TEAM,
    botAccess: HUMAN_CANVAS_BOT_WRITE_ACCESS,
    channels: [CHANNEL],
    shareConversationIds: [CHANNEL],
    ...overrides,
  });
}

/** A Canvas unc's bot created: it owns it, as every probe sample shows. */
function botCanvas(
  canvasId: string,
  overrides: Partial<FakeSlackCanvasFileInfo> = {},
): FakeSlackCanvasFileInfo {
  return fakeCanvasFileInfo(canvasId, {
    ownerUserId: BOT,
    teamId: TEAM,
    botAccess: "owner",
    channels: [CHANNEL],
    shareConversationIds: [CHANNEL],
    ...overrides,
  });
}

async function enableOwnerCleanup() {
  const connection = await import("@/server/runtime/connection");
  const commands = await import("@/server/runtime/commands");
  const { checkedSpyOn, acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
  const { onTestFinished } = await import("vitest");
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(
    acceptRuntimeCommand,
  );
  onTestFinished(() => {
    send.mockRestore();
    vi.mocked(connection.isRuntimeConnected).mockReturnValue(false);
  });
}
async function fixture(): Promise<Fixture> {
  const { db, pglite } = await createTestDatabase();
  const initial: JsonObject = {
    type: "app_mention",
    channel: CHANNEL,
    user: HUMAN,
    ts: ROOT_TS,
    text: `<@${BOT}> start Canvas import`,
  };
  const remoteMessages: Record<string, JsonObject[]> = { [`${CHANNEL}:${ROOT_TS}`]: [initial] };
  const core = await createSlackCoreHarness(db, {
    fake: {
      replies: remoteMessages,
      authTest: { user_id: BOT, bot_id: "B_BOT", team_id: TEAM },
      members: { [CHANNEL]: [BOT, HUMAN] },
      users: { [STRANGER]: { id: STRANGER, team_id: TEAM } },
    },
  });
  const response = await core.receive(initial);
  expect(response.status).toBe(200);
  await core.inboxPass();
  const [task] = await core.createdTasks();
  if (!task || !core.binding.bindingId) throw new Error("core import task missing");
  await core.startTask(task.id);
  const host = await scaffoldTaskView(db, core.scaffold, task.id);
  const context = await loadSlackBindingContext(db, {
    bindingId: core.binding.bindingId,
    projectId: host.projectId,
  });
  if (!context) throw new Error("Canvas import fixture binding missing");
  return { db, pglite, host, context, client: core.client, core, remoteMessages };
}

function processImports(f: Fixture) {
  return runCanvasImportLane(f.db, { clientFactory: () => f.client });
}

type LinkForm = "labelled" | "bare";

function linkNode(canvasId: string, form: LinkForm, url?: string): JsonObject {
  return form === "labelled"
    ? { type: "link", url: url ?? fakeCanvasPermalink(canvasId, TEAM), text: "the canvas" }
    : { type: "canvas", file_id: canvasId };
}

function linkText(canvasId: string, form: LinkForm, url?: string): string {
  const target = url ?? fakeCanvasPermalink(canvasId, TEAM);
  return form === "labelled" ? `<${target}|the canvas>` : `<${target}>`;
}

interface LinkEventOptions {
  form?: LinkForm;
  root?: boolean;
  user?: string;
  botId?: string;
  channel?: string;
  /** Override the link URL (both the block node and the text). */
  url?: string;
  /** Omit rich-text blocks, so only the flat-text fallback can see the link. */
  textOnly?: boolean;
  extra?: Record<string, JsonValue>;
}

/** A human thread reply (or channel summons) linking Canvases, shaped like Slack's event. */
function linkEvent(ts: string, canvasIds: readonly string[], options: LinkEventOptions = {}) {
  const form = options.form ?? "labelled";
  const root = options.root ?? false;
  const user = options.user ?? HUMAN;
  const nodes: JsonValue[] = [{ type: "text", text: "please import " }];
  for (const canvasId of canvasIds) {
    nodes.push(linkNode(canvasId, form, options.url), { type: "text", text: " " });
  }
  const prefix: JsonValue[] = root
    ? [
        { type: "user", user_id: BOT },
        { type: "text", text: " " },
      ]
    : [];
  const text = `please import ${canvasIds.map((id) => linkText(id, form, options.url)).join(" ")}`;
  const event: JsonObject = {
    type: "message",
    channel_type: "channel",
    channel: options.channel ?? CHANNEL,
    user,
    ts,
    ...(root ? {} : { thread_ts: ROOT_TS }),
    ...(options.botId ? { bot_id: options.botId, subtype: "bot_message" } : {}),
    text: root ? `<@${BOT}> ${text}` : text,
    ...(options.textOnly
      ? {}
      : {
          blocks: [
            {
              type: "rich_text",
              elements: [{ type: "rich_text_section", elements: [...prefix, ...nodes] }],
            },
          ],
        }),
    ...options.extra,
  };
  return event;
}

let eventSequence = 0;

async function deliver(f: Fixture, event: JsonObject) {
  eventSequence += 1;
  if (typeof event.channel === "string" && typeof event.ts === "string") {
    const root = typeof event.thread_ts === "string" ? event.thread_ts : event.ts;
    (f.remoteMessages[`${event.channel}:${root}`] ??= []).push(event);
  }
  const eventId = `Ev-canvas-import-${String(eventSequence)}`;
  expect((await f.core.receive(event, eventId)).status).toBe(200);
  await f.core.inboxPass();
  const rows = await f.db
    .select({ inbox: integrationInbox, delivery: integrationInboxDeliveries })
    .from(integrationInbox)
    .leftJoin(
      integrationInboxDeliveries,
      eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
    )
    .where(eq(integrationInbox.occurrenceId, eventId));
  return rows[0]?.delivery?.decision ?? "ignored";
}

async function requestsFor(db: TestDb, taskId?: string) {
  return db
    .select()
    .from(canvasImportRequests)
    .where(taskId ? eq(canvasImportRequests.hostTaskId, taskId) : undefined)
    .orderBy(asc(canvasImportRequests.createdAt), asc(canvasImportRequests.id));
}

async function onlyRequest(db: TestDb, taskId?: string) {
  const rows = await requestsFor(db, taskId);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("missing Canvas import request");
  return row;
}

async function canvasDocuments(db: TestDb, projectId: string) {
  return db
    .select()
    .from(documents)
    .where(and(eq(documents.projectId, projectId), eq(documents.kind, CANVAS_DOCUMENT_KIND_NAME)));
}

async function allBindings(db: TestDb) {
  return db.select().from(documentBindings).orderBy(asc(documentBindings.createdAt));
}

/** Observe the core outbox's frozen notice source, including reposts of the same request. */
async function importNotices(db: TestDb, purpose?: string) {
  const ops = await db
    .select()
    .from(integrationOutbox)
    .orderBy(asc(integrationOutbox.createdAt), asc(integrationOutbox.id));
  const notices = [];
  for (const op of ops) {
    const notice = op.payload.notice;
    if (notice?.kind !== "slack.canvas_import" || !isJsonObject(notice.data)) continue;
    const requestId = jsonStringField(notice.data, "requestId");
    const inboxId = jsonStringField(notice.data, "inboxId");
    if (!requestId || !inboxId) throw new Error("Canvas notice source missing");
    const [request] = await db
      .select()
      .from(canvasImportRequests)
      .where(eq(canvasImportRequests.id, requestId));
    const [inbox] = await db
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.id, inboxId));
    if (!request || !inbox) throw new Error("Canvas notice authority missing");
    const reason = jsonStringField(notice.data, "reason");
    notices.push({
      id: op.id,
      purpose:
        reason === "overflow" ? "canvas-import-overflow" : `canvas-import:${request.canvasId}`,
      taskId: op.taskId,
      channelId: jsonStringField(inbox.envelope.subject, "channelId"),
      messageTs: jsonStringField(inbox.envelope.subject, "ts"),
      threadTs: jsonStringField(inbox.envelope.subject, "threadTs"),
      body: "text" in op.payload ? op.payload.text : null,
    });
  }
  return notices.filter((notice) => purpose === undefined || notice.purpose === purpose);
}

/** Simulate elapsed physical-call high-waters, independently of scheduler time. */
async function elapseImportCalls(db: TestDb) {
  for (const table of [canvasImportRequests, documentBindings, integrationOutbox]) {
    await db
      .update(table)
      .set({ providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'` });
  }
}

async function makeDue(db: TestDb): Promise<void> {
  await db
    .update(canvasImportRequests)
    .set({ nextAttemptAt: sql`date_trunc('milliseconds', now()) - interval '1 second'` })
    .where(eq(canvasImportRequests.state, "pending"));
}

function forbiddenCalls(client: FakeSlackClient) {
  return client.calls.filter((call) =>
    (FORBIDDEN_CANVAS_METHODS as readonly string[]).includes(call.method),
  );
}

/** Deliver one labelled link to the host thread and run the processor once. */
async function importViaThread(
  f: Fixture,
  canvasId: string,
  info: FakeSlackCanvasFileInfo | string,
  ts = "1800000100.000100",
) {
  f.client.setCanvasFile(canvasId, info);
  expect(await deliver(f, linkEvent(ts, [canvasId]))).toBe("followup");
  await processImports(f);
  return onlyRequest(f.db, f.host.taskId);
}

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "https://unc.test";
  resetServerEnvCache();
  clearSlackSelfIdentityCache();
  deletionClient = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  setSlackRoutingClientFactory();
});

describe("importing a linked Canvas", () => {
  it("import files.info costs one healthy admission with no ledger writes or locks", async () => {
    const f = await fixture();
    try {
      const raw = createFakeSlackClient({
        canvasFiles: { [CANVAS_A]: fakeCanvasFileInfo(CANVAS_A) },
      });
      const client = withSlackExternalClient(
        f.db,
        f.context.integration,
        "slack_canvas_import",
        raw,
      );
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(f.pglite, counter);
      try {
        await counter.run(
          {
            key: JSON.stringify([
              f.context.integration.accountId,
              "slack",
              `integration:${f.context.integration.id}`,
              "slack_canvas_import:files.info",
              `slack:${f.context.integration.id}`,
            ]),
            lease: `import:${f.context.integration.accessRevision}`,
          },
          () => client.filesInfoCanvas({ file: CANVAS_A }),
        );
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          savepoints: 0,
        });
        expect(raw.callsTo("files.info")).toHaveLength(1);
      } finally {
        restore();
      }
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["labelled", "bare"] as const)(
    "a %s link imports one canvas document with an imported live binding",
    async (form) => {
      const f = await fixture();
      try {
        f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A, { title: "Launch plan" }));
        setCanvasBody(f.client, CANVAS_A, "Launch plan", ["Ship on Friday."]);
        expect(await deliver(f, linkEvent("1800000101.000100", [CANVAS_A], { form }))).toBe(
          "followup",
        );
        const armed = await onlyRequest(f.db, f.host.taskId);
        expect(armed).toMatchObject({
          state: "pending",
          canvasId: CANVAS_A,
          requestedByUserId: f.host.userId,
          requesterExternalUserId: HUMAN,
          channelId: CHANNEL,
          messageTs: "1800000101.000100",
          threadTs: ROOT_TS,
          externalWorkspaceId: TEAM,
          attempts: 0,
        });
        // Arming never calls Slack. Only the sweep does.
        expect(f.client.callsTo("files.info")).toEqual([]);

        await runCanvasMirrorLanes(f.db, { clientFactory: () => f.client });

        const request = await onlyRequest(f.db, f.host.taskId);
        const docs = await canvasDocuments(f.db, f.host.projectId);
        expect(docs).toHaveLength(1);
        const [doc] = docs;
        if (!doc) throw new Error("imported Canvas document is missing");
        expect(doc).toMatchObject({
          taskId: f.host.taskId,
          sourceTaskId: f.host.taskId,
          title: "Launch plan",
          version: 1,
        });
        expect(doc.body ?? "").toContain("Ship on Friday.");
        const bindings = await allBindings(f.db);
        expect(bindings).toHaveLength(1);
        const [binding] = bindings;
        if (!binding) throw new Error("imported binding is missing");
        expect(binding).toMatchObject({
          documentId: doc.id,
          origin: "imported",
          state: "live",
          creationProvenance: "slack_canvas_link",
          createdByUserId: f.host.userId,
        });
        expect(binding.currentObservationId).not.toBeNull();
        // The import read is the first pull; later pulls come from demand.
        expect(binding.nextPullAt).toBeNull();
        const [observation] = await f.db
          .select()
          .from(documentObservations)
          .where(eq(documentObservations.id, binding.currentObservationId ?? ""));
        expect(observation).toMatchObject({
          bindingId: binding.id,
          documentId: doc.id,
          documentRevisionId: doc.currentRevisionId,
          availability: "available",
        });
        expect(observation?.verifiedCurrentAt).not.toBeNull();
        expect(request).toMatchObject({
          state: "done",
          outcome: "imported",
          documentId: doc.id,
          bindingId: binding.id,
          failureCode: null,
          leaseToken: null,
        });
        // Imported documents never arm an owned mirror.
        expect(
          await f.db
            .select()
            .from(canvasSyncRequests)
            .where(eq(canvasSyncRequests.documentId, doc.id)),
        ).toEqual([]);
        expect(forbiddenCalls(f.client)).toEqual([]);
        expect(await importNotices(f.db)).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("two different Canvases import as two documents with their own content", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A));
      f.client.setCanvasFile(CANVAS_B, humanCanvas(CANVAS_B));
      setCanvasBody(f.client, CANVAS_A, "Alpha", ["Alpha body."]);
      setCanvasBody(f.client, CANVAS_B, "Beta", ["Beta body."]);
      await deliver(f, linkEvent("1800000102.000100", [CANVAS_A, CANVAS_B]));
      await processImports(f);
      const docs = await canvasDocuments(f.db, f.host.projectId);
      expect(
        docs.map((doc) => [doc.title, (doc.body ?? "").includes(`${doc.title} body.`)]).sort(),
      ).toEqual([
        ["Alpha", true],
        ["Beta", true],
      ]);
      expect((await requestsFor(f.db)).map((row) => row.outcome)).toEqual(["imported", "imported"]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("an empty Canvas title imports as Untitled", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasContent(CANVAS_A, { title: "", html: canvasHtml("", ["Body only."]) });
      await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A, { title: null }));
      const [doc] = await canvasDocuments(f.db, f.host.projectId);
      expect(doc?.title).toBe("Untitled");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a repeated link, in one message or a later one, keeps one request, document and binding", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A));
      // The same Canvas as a labelled link and a bare paste in one message.
      const event = linkEvent("1800000103.000100", [CANVAS_A]);
      const blocks = event.blocks as JsonObject[];
      const section = (blocks[0]?.elements as JsonObject[])[0];
      (section?.elements as JsonValue[]).push({ type: "canvas", file_id: CANVAS_A });
      await deliver(f, event);
      expect(await requestsFor(f.db)).toHaveLength(1);

      // A later message before the sweep leaves the pending row as it is.
      await deliver(f, linkEvent("1800000104.000100", [CANVAS_A], { form: "bare" }));
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "pending",
        messageTs: "1800000103.000100",
      });
      await processImports(f);

      // A later message after the import leaves the done row as it is.
      await deliver(f, linkEvent("1800000105.000100", [CANVAS_A]));
      await processImports(f);
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "done",
        outcome: "imported",
        messageTs: "1800000103.000100",
      });
      expect(await canvasDocuments(f.db, f.host.projectId)).toHaveLength(1);
      expect(await allBindings(f.db)).toHaveLength(1);
      expect(f.client.callsTo("files.info")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("arming at ingress", () => {
  it("arms from the task-creating summons and from a flat-text-only reply", async () => {
    const f = await fixture();
    try {
      expect(await deliver(f, linkEvent("1800000200.000100", [CANVAS_A], { root: true }))).toBe(
        "created",
      );
      const created = (await f.core.createdTasks()).find((task) => task.id !== f.host.taskId);
      if (!created) throw new Error("summons did not create a task");
      expect(await onlyRequest(f.db, created.id)).toMatchObject({
        canvasId: CANVAS_A,
        messageTs: "1800000200.000100",
        threadTs: "1800000200.000100",
      });

      expect(await deliver(f, linkEvent("1800000201.000100", [CANVAS_B], { textOnly: true }))).toBe(
        "followup",
      );
      expect(await onlyRequest(f.db, f.host.taskId)).toMatchObject({ canvasId: CANVAS_B });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("arms from a new DM, whose flat text is the only source", async () => {
    const f = await fixture();
    try {
      const dmSeed = await f.core.seedLoop("dm");
      await f.core.loops.setEnabled({ loopId: dmSeed.id, enabled: true });
      const outcome = await deliver(f, {
        type: "message",
        channel_type: "im",
        channel: DM,
        user: HUMAN,
        ts: "1800000210.000100",
        text: `import ${linkText(CANVAS_A, "labelled")} please`,
      });
      expect(outcome).toBe("created");
      expect(await requestsFor(f.db)).toEqual([
        expect.objectContaining({
          canvasId: CANVAS_A,
          channelId: DM,
          requesterExternalUserId: HUMAN,
        }),
      ]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("never arms for bot messages, unmapped senders, or links only in attachments and unfurls", async () => {
    const f = await fixture();
    try {
      await expect(
        deliver(
          f,
          linkEvent("1800000300.000100", [CANVAS_A], { botId: "B_OTHER", user: "U08OBOT01" }),
        ),
      ).resolves.toBe("ignored");
      // unc's own bot, as an agent reply posted through the installation.
      await deliver(f, linkEvent("1800000301.000100", [CANVAS_A], { botId: "B_BOT", user: BOT }));
      await expect(
        deliver(f, linkEvent("1800000302.000100", [CANVAS_A], { user: STRANGER })),
      ).resolves.toBe("ignored");
      await expect(
        deliver(f, {
          type: "message",
          channel_type: "channel",
          channel: CHANNEL,
          user: HUMAN,
          ts: "1800000303.000100",
          thread_ts: ROOT_TS,
          text: "see the unfurl",
          attachments: [
            {
              from_url: fakeCanvasPermalink(CANVAS_A, TEAM),
              original_url: fakeCanvasPermalink(CANVAS_A, TEAM),
              file_id: CANVAS_A,
              title: "Canvas",
              fallback: linkText(CANVAS_A, "labelled"),
              id: 1,
            },
          ],
        }),
      ).resolves.toBe("followup");
      expect(await requestsFor(f.db)).toEqual([]);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("ignores links from another team or a non-Slack host, and links inside quotes or code", async () => {
    const f = await fixture();
    try {
      await deliver(
        f,
        linkEvent("1800000310.000100", [CANVAS_A], {
          url: fakeCanvasPermalink(CANVAS_A, "T0FOREIGN1"),
        }),
      );
      await deliver(
        f,
        linkEvent("1800000311.000100", [CANVAS_A], {
          url: `https://slack.com.evil.test/docs/${TEAM}/${CANVAS_A}`,
        }),
      );
      await deliver(f, {
        ...linkEvent("1800000312.000100", [CANVAS_A]),
        blocks: [
          {
            type: "rich_text",
            elements: [
              { type: "rich_text_quote", elements: [linkNode(CANVAS_A, "labelled")] },
              { type: "rich_text_preformatted", elements: [linkNode(CANVAS_B, "labelled")] },
              {
                type: "rich_text_section",
                elements: [{ ...linkNode(CANVAS_B, "labelled"), style: { code: true } }],
              },
            ],
          },
        ],
      });
      expect(await requestsFor(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("arms the first 10 of 12 distinct refs and posts one overflow notice", async () => {
    const f = await fixture();
    try {
      const ids = Array.from({ length: 12 }, (_, i) => `F0OVERFL${String(i).padStart(2, "0")}`);
      await deliver(f, linkEvent("1800000400.000100", ids));
      expect((await requestsFor(f.db)).map((row) => row.canvasId).sort()).toEqual(
        ids.slice(0, 10).sort(),
      );
      const overflow = await importNotices(f.db, "canvas-import-overflow");
      expect(overflow).toHaveLength(1);
      expect(overflow[0]).toMatchObject({
        taskId: f.host.taskId,
        channelId: CHANNEL,
        messageTs: "1800000400.000100",
        threadTs: ROOT_TS,
      });
      expect(overflow[0]?.body).toContain("2 links were not imported");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("uses the singular when exactly one link overflows", async () => {
    const f = await fixture();
    try {
      const ids = Array.from({ length: 11 }, (_, i) => `F0OVERFL${String(i).padStart(2, "0")}`);
      await deliver(f, linkEvent("1800000401.000100", ids));
      const [overflow] = await importNotices(f.db, "canvas-import-overflow");
      expect(overflow?.body).toContain("1 link was not imported");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("arms exactly 10 refs with no overflow notice", async () => {
    const f = await fixture();
    try {
      const ids = Array.from({ length: 10 }, (_, i) => `F0EXACT0${String(i).padStart(2, "0")}`);
      await deliver(f, linkEvent("1800000402.000100", ids));
      expect(await requestsFor(f.db)).toHaveLength(10);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("arms a Grid-host link on the bound team", async () => {
    const f = await fixture();
    try {
      await deliver(
        f,
        linkEvent("1800000403.000100", [CANVAS_A], {
          url: fakeCanvasPermalink(CANVAS_A, TEAM, "acme.enterprise.slack.com"),
        }),
      );
      expect(await onlyRequest(f.db)).toMatchObject({ canvasId: CANVAS_A });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a message edit or delete leaves the request and binding untouched", async () => {
    const f = await fixture();
    try {
      const before = await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A));
      const bindingsBefore = await allBindings(f.db);
      // The unfurl edit Slack sends, which also adds a second Canvas link.
      await deliver(
        f,
        slackMessageChangedEvent({
          channel: CHANNEL,
          messageTs: "1800000100.000100",
          threadTs: ROOT_TS,
          revisionTs: "1800000150.000100",
          userId: HUMAN,
          text: `edited ${linkText(CANVAS_B, "labelled")}`,
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [linkNode(CANVAS_A, "labelled"), linkNode(CANVAS_B, "labelled")],
                },
              ],
            },
          ],
        }),
      );
      await deliver(
        f,
        slackMessageDeletedEvent({
          channel: CHANNEL,
          messageTs: "1800000100.000100",
          threadTs: ROOT_TS,
          revisionTs: "1800000160.000100",
          userId: HUMAN,
        }),
      );
      expect(await requestsFor(f.db)).toEqual([before]);
      expect(await allBindings(f.db)).toEqual(bindingsBefore);
      const docs = await canvasDocuments(f.db, f.host.projectId);
      expect(docs).toHaveLength(1);
      expect(docs[0]?.state).toBe("live");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("bare Canvas pastes and the team proof", () => {
  const FOREIGN_TEAM = "T0FOREIGN1";

  /** Slack's shape for a bare paste: a `canvas` node, with the URL only in flat text. */
  function bareEvent(ts: string, canvasId: string, text: string): JsonObject {
    return {
      type: "message",
      channel_type: "channel",
      channel: CHANNEL,
      user: HUMAN,
      ts,
      thread_ts: ROOT_TS,
      text,
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "please import " },
                { type: "canvas", file_id: canvasId },
              ],
            },
          ],
        },
      ],
    };
  }

  it("a same-team bare paste arms one team-proven request", async () => {
    const f = await fixture();
    try {
      const text = `please import <${fakeCanvasPermalink(CANVAS_A, TEAM)}>`;
      expect(await deliver(f, bareEvent("1800000350.000100", CANVAS_A, text))).toBe("followup");
      const request = await onlyRequest(f.db, f.host.taskId);
      expect(request).toMatchObject({ canvasId: CANVAS_A, state: "pending", teamProven: true });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a foreign-team bare paste arms nothing and posts no notice, even after a sweep", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasFile(CANVAS_A, "file_not_found");
      const text = `please import <${fakeCanvasPermalink(CANVAS_A, FOREIGN_TEAM)}>`;
      expect(await deliver(f, bareEvent("1800000351.000100", CANVAS_A, text))).toBe("followup");
      expect(await requestsFor(f.db)).toEqual([]);
      await runCanvasMirrorLanes(f.db, { clientFactory: () => f.client });
      expect(await requestsFor(f.db)).toEqual([]);
      expect(await importNotices(f.db)).toEqual([]);
      expect(f.client.callsTo("files.info")).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  async function armUnproven(f: Fixture, ts: string) {
    expect(await deliver(f, bareEvent(ts, CANVAS_A, "please import"))).toBe("followup");
    const armed = await onlyRequest(f.db, f.host.taskId);
    expect(armed).toMatchObject({ canvasId: CANVAS_A, state: "pending", teamProven: false });
    expect(f.client.callsTo("files.info")).toEqual([]);
  }

  it("an unproven paste whose permalink names a foreign team fails quietly", async () => {
    const f = await fixture();
    try {
      await armUnproven(f, "1800000352.000100");
      f.client.setCanvasFile(
        CANVAS_A,
        humanCanvas(CANVAS_A, { permalink: fakeCanvasPermalink(CANVAS_A, FOREIGN_TEAM) }),
      );
      await processImports(f);
      expect(await onlyRequest(f.db, f.host.taskId)).toMatchObject({
        state: "failed",
        failureCode: "team_unproven",
        documentId: null,
      });
      expect(await importNotices(f.db)).toEqual([]);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    ["no permalink", humanCanvas(CANVAS_A, { permalink: null })],
    ["a files.info error", "file_not_found"],
  ] as const)("an unproven paste with %s fails quietly", async (_label, info) => {
    const f = await fixture();
    try {
      await armUnproven(f, "1800000353.000100");
      f.client.setCanvasFile(CANVAS_A, info);
      await processImports(f);
      expect(await onlyRequest(f.db, f.host.taskId)).toMatchObject({
        state: "failed",
        failureCode: "team_unproven",
      });
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("an unproven paste whose permalink names the bound team imports", async () => {
    const f = await fixture();
    try {
      await armUnproven(f, "1800000354.000100");
      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A, { title: "Launch plan" }));
      setCanvasBody(f.client, CANVAS_A, "Launch plan", ["Ship on Friday."]);
      await processImports(f);
      const request = await onlyRequest(f.db, f.host.taskId);
      expect(request).toMatchObject({ state: "done", outcome: "imported" });
      const docs = await canvasDocuments(f.db, f.host.projectId);
      expect(docs).toHaveLength(1);
      expect(docs[0]?.id).toBe(request.documentId);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("an unproven paste proven by its permalink keeps the existing failure notices", async () => {
    const f = await fixture();
    try {
      await armUnproven(f, "1800000355.000100");
      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A, { access: "read" }));
      await processImports(f);
      expect(await onlyRequest(f.db, f.host.taskId)).toMatchObject({
        state: "failed",
        failureCode: "read_only",
      });
      expect(await importNotices(f.db)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("unreadable Canvases", () => {
  it.each(["file_not_found", "file_deleted", "not_allowed"])(
    "%s posts exactly one notice and creates no document",
    async (code) => {
      const f = await fixture();
      try {
        const request = await importViaThread(f, CANVAS_A, code);
        expect(request).toMatchObject({ state: "failed", failureCode: code, documentId: null });
        await makeDue(f.db);
        await processImports(f);
        const notices = await importNotices(f.db);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({
          purpose: `canvas-import:${CANVAS_A}`,
          taskId: f.host.taskId,
          channelId: CHANNEL,
          messageTs: "1800000100.000100",
          threadTs: ROOT_TS,
        });
        expect(notices[0]?.body).toContain("can't read it");
        expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
        expect(await allBindings(f.db)).toEqual([]);
        expect(f.client.callsTo("canvases.download")).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([
    ["an uploaded PDF", fakeNonCanvasFileInfo(CANVAS_A)],
    ["a quip file with a foreign mimetype", humanCanvas(CANVAS_A, { mimetype: "text/html" })],
    ["a slack-docs file that is no quip", humanCanvas(CANVAS_A, { filetype: "html" })],
    [
      "a Canvas whose permalink names another team",
      humanCanvas(CANVAS_A, { permalink: fakeCanvasPermalink(CANVAS_A, "T0FOREIGN1") }),
    ],
    ["a Canvas with no permalink", humanCanvas(CANVAS_A, { permalink: null })],
    ["an answer for another file id", humanCanvas(CANVAS_B)],
  ] as const)("%s posts one notice and creates no document", async (_label, info) => {
    const f = await fixture();
    try {
      const request = await importViaThread(f, CANVAS_A, info);
      expect(request).toMatchObject({ state: "failed", failureCode: "not_a_canvas" });
      expect(await importNotices(f.db)).toHaveLength(1);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a definitive download error fails with one notice and no document", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasContent(CANVAS_A, { downloadError: "canvas_not_found" });
      const request = await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A));
      expect(request).toMatchObject({ state: "failed", failureCode: "canvas_not_found" });
      expect(await importNotices(f.db)).toHaveLength(1);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a transient error backs off on the DB clock, then fails with one notice after the attempt budget", async () => {
    const f = await fixture();
    try {
      const first = await importViaThread(f, CANVAS_A, "ratelimited");
      expect(first).toMatchObject({ state: "pending", attempts: 1, failureCode: "ratelimited" });
      const [{ delay } = { delay: 0 }] = await f.db
        .select({
          delay: sql<number>`extract(epoch from ${canvasImportRequests.nextAttemptAt} - ${canvasImportRequests.updatedAt})::float8`,
        })
        .from(canvasImportRequests);
      expect(delay).toBeCloseTo(30, 0);
      // Not due yet: another sweep leaves the row alone.
      await processImports(f);
      expect(f.client.callsTo("files.info")).toHaveLength(1);

      for (let attempt = 2; attempt <= MAX_CANVAS_IMPORT_ATTEMPTS; attempt += 1) {
        await makeDue(f.db);
        await processImports(f);
      }
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "failed",
        failureCode: "ratelimited",
      });
      expect(f.client.callsTo("files.info")).toHaveLength(MAX_CANVAS_IMPORT_ATTEMPTS);
      expect(await importNotices(f.db)).toHaveLength(1);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a transient download error backs off without a notice", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasContent(CANVAS_A, { downloadError: "timeout" });
      const request = await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A));
      expect(request).toMatchObject({ state: "pending", attempts: 1, failureCode: "timeout" });
      expect(await importNotices(f.db)).toEqual([]);

      f.client.setCanvasContent(CANVAS_A, {
        title: "Recovered",
        html: canvasHtml("Recovered", ["Ok."]),
      });
      await makeDue(f.db);
      await processImports(f);
      expect(await onlyRequest(f.db)).toMatchObject({ state: "done", outcome: "imported" });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("requester access", () => {
  it.each([
    [
      "shared into the conversation's channel list",
      { channels: [CHANNEL], shareConversationIds: [] },
    ],
    [
      "shared into the conversation by a private share",
      { channels: [], shareConversationIds: [CHANNEL] },
    ],
    [
      "shared into a private channel",
      { channels: [], groups: [CHANNEL], shareConversationIds: [] },
    ],
    [
      "owned by the requester",
      { channels: [], shareConversationIds: [], user: HUMAN, canvasCreatorId: HUMAN },
    ],
    [
      "granted to the requester explicitly",
      {
        channels: [],
        shareConversationIds: [],
        usersWithFileAccess: [
          { userId: CANVAS_OWNER, access: "write" },
          { userId: HUMAN, access: "read" },
        ],
      },
    ],
  ] satisfies [string, Partial<FakeSlackCanvasFileInfo>][])(
    "imports when %s",
    async (_label, overrides) => {
      const f = await fixture();
      try {
        const request = await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A, overrides));
        expect(request).toMatchObject({ state: "done", outcome: "imported" });
        expect(await canvasDocuments(f.db, f.host.projectId)).toHaveLength(1);
        expect(await importNotices(f.db)).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([
    ["no share, owner or grant", {}],
    ["no share, owner or grant while Slack says more shares exist", { hasMoreShares: true }],
    [
      "shared only into another channel",
      { channels: [OTHER_CHANNEL], shareConversationIds: [OTHER_CHANNEL] },
    ],
    [
      "granted only to someone else",
      { usersWithFileAccess: [{ userId: STRANGER, access: "write" }] },
    ],
  ] satisfies [string, Partial<FakeSlackCanvasFileInfo>][])(
    "posts one no-access notice and imports nothing with %s",
    async (_label, overrides) => {
      const f = await fixture();
      try {
        const request = await importViaThread(
          f,
          CANVAS_A,
          humanCanvas(CANVAS_A, {
            channels: [],
            shareConversationIds: [],
            usersWithFileAccess: [{ userId: CANVAS_OWNER, access: "write" }],
            ...overrides,
          }),
        );
        expect(request).toMatchObject({ state: "failed", failureCode: "no_access" });
        const notices = await importNotices(f.db);
        expect(notices).toHaveLength(1);
        expect(notices[0]?.body).toContain("confirm you have access");
        expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
        expect(await allBindings(f.db)).toEqual([]);
        expect(f.client.callsTo("canvases.download")).toEqual([]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([
    ["view-only", HUMAN_CANVAS_BOT_READ_ACCESS],
    ["an unknown relation", "commenter"],
    ["no relation", null],
  ] as const)("posts one read_only notice when the bot has %s access", async (_label, access) => {
    const f = await fixture();
    try {
      const request = await importViaThread(
        f,
        CANVAS_A,
        humanCanvas(CANVAS_A, { access, editable: access === null ? null : true }),
      );
      expect(request).toMatchObject({ state: "failed", failureCode: "read_only" });
      const notices = await importNotices(f.db);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.body).toContain("edit access");
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("reposting after a no-access failure re-arms from the new message and imports", async () => {
    const f = await fixture();
    try {
      const failed = await importViaThread(
        f,
        CANVAS_A,
        humanCanvas(CANVAS_A, { channels: [], shareConversationIds: [] }),
      );
      expect(failed).toMatchObject({ state: "failed", failureCode: "no_access" });

      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A));
      await deliver(f, linkEvent("1800000500.000100", [CANVAS_A], { form: "bare" }));
      const rearmed = await onlyRequest(f.db);
      expect(rearmed).toMatchObject({
        id: failed.id,
        state: "pending",
        attempts: 0,
        failureCode: null,
        leaseToken: null,
        messageTs: "1800000500.000100",
      });
      await processImports(f);
      expect(await onlyRequest(f.db)).toMatchObject({ state: "done", outcome: "imported" });
      expect(await canvasDocuments(f.db, f.host.projectId)).toHaveLength(1);
      expect(await importNotices(f.db)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a second failure after a repost notices on the new message", async () => {
    const f = await fixture();
    try {
      await importViaThread(f, CANVAS_A, "file_not_found");
      await deliver(f, linkEvent("1800000510.000100", [CANVAS_A]));
      await processImports(f);
      const notices = await importNotices(f.db, `canvas-import:${CANVAS_A}`);
      expect(notices.map((notice) => notice.messageTs)).toEqual([
        "1800000100.000100",
        "1800000510.000100",
      ]);
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "failed",
        failureCode: "file_not_found",
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("one message with two failing links posts one notice per link", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasFile(CANVAS_A, "file_not_found");
      f.client.setCanvasFile(CANVAS_B, "file_deleted");
      await deliver(f, linkEvent("1800000520.000100", [CANVAS_A, CANVAS_B]));
      await processImports(f);
      expect((await importNotices(f.db)).map((notice) => notice.purpose).sort()).toEqual([
        `canvas-import:${CANVAS_A}`,
        `canvas-import:${CANVAS_B}`,
      ]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("a Canvas that already backs a document", () => {
  /** The bot's owned mirror of a canvas document, live on `canvasId`. */
  async function seedOwnedMirror(f: Fixture, canvasId: string) {
    const doc = await createDocumentAsHuman(
      f.db,
      { projectId: f.host.projectId, userId: f.host.userId },
      {
        placement: "library",
        title: "Owned mirror",
        kind: CANVAS_DOCUMENT_KIND_NAME,
        body: "Mirrored body.",
        rationale: "Seed an owned Canvas mirror.",
      },
    );
    const seeded = await seedProviderDocumentBinding(f.db, {
      integration: {
        id: f.context.integration.id,
        accountId: f.context.integration.accountId,
        provider: "slack",
        externalWorkspaceId: TEAM,
        externalWorkspaceName: f.context.integration.externalWorkspaceName,
      },
      projectId: f.host.projectId,
      projectIntegrationId: f.context.binding.id,
      documentId: doc.id,
      externalId: canvasId,
      binding: {
        state: "live",
        origin: "owned",
        desiredDocumentRevisionId: doc.revision.id,
        appliedDocumentRevisionId: doc.revision.id,
      },
    });
    return { doc, binding: seeded.binding };
  }

  async function attachmentsFor(db: TestDb, taskId: string) {
    return db.select().from(taskAttachments).where(eq(taskAttachments.taskId, taskId));
  }

  it("a second task's link attaches the first task's import, with no second binding or document", async () => {
    const f = await fixture();
    try {
      await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A));
      const [imported] = await canvasDocuments(f.db, f.host.projectId);
      const [binding] = await allBindings(f.db);
      const downloads = f.client.callsTo("canvases.download").length;

      expect(await deliver(f, linkEvent("1800000600.000100", [CANVAS_A], { root: true }))).toBe(
        "created",
      );
      const second = (await f.core.createdTasks()).find((task) => task.id !== f.host.taskId);
      if (!second || !imported || !binding) throw new Error("attach fixture is incomplete");
      await processImports(f);

      expect(await onlyRequest(f.db, second.id)).toMatchObject({
        state: "done",
        outcome: "attached",
        documentId: imported.id,
        bindingId: binding.id,
      });
      expect(await canvasDocuments(f.db, f.host.projectId)).toHaveLength(1);
      expect(await allBindings(f.db)).toHaveLength(1);
      expect(await attachmentsFor(f.db, second.id)).toEqual([
        expect.objectContaining({
          documentId: imported.id,
          role: "reference",
          agentAccess: "edit",
        }),
      ]);
      // Attach reads no Canvas content.
      expect(f.client.callsTo("canvases.download")).toHaveLength(downloads);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a link to unc's own mirror attaches that document", async () => {
    const f = await fixture();
    try {
      const mirror = await seedOwnedMirror(f, CANVAS_A);
      const request = await importViaThread(f, CANVAS_A, botCanvas(CANVAS_A));
      expect(request).toMatchObject({
        state: "done",
        outcome: "attached",
        documentId: mirror.doc.id,
        bindingId: mirror.binding.id,
      });
      expect(await allBindings(f.db)).toHaveLength(1);
      expect((await allBindings(f.db))[0]?.origin).toBe("owned");
      expect(await attachmentsFor(f.db, f.host.taskId)).toEqual([
        expect.objectContaining({ documentId: mirror.doc.id }),
      ]);
      expect(forbiddenCalls(f.client)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a requester who lost membership before the attach gets a notice and no attachment", async () => {
    const f = await fixture();
    try {
      await seedOwnedMirror(f, CANVAS_A);
      f.client.setCanvasFile(CANVAS_A, botCanvas(CANVAS_A));
      await deliver(f, linkEvent("1800000610.000100", [CANVAS_A]));
      await f.db.execute(sql`set session_replication_role = replica`);
      try {
        await f.db.delete(members).where(eq(members.id, f.host.membershipId));
        await processImports(f);
      } finally {
        await f.db.execute(sql`set session_replication_role = origin`);
      }
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "failed",
        failureCode: "source_authority_changed",
      });
      expect(await importNotices(f.db)).toHaveLength(0);
      expect(await attachmentsFor(f.db, f.host.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a bot-created Canvas with no binding defers, then attaches once its binding appears", async () => {
    const f = await fixture();
    try {
      const deferred = await importViaThread(f, CANVAS_A, botCanvas(CANVAS_A));
      expect(deferred).toMatchObject({
        state: "pending",
        attempts: 1,
        failureCode: "bot_canvas_unbound",
      });
      expect(deferred.nextAttemptAt.getTime() - deferred.updatedAt.getTime()).toBe(30_000);
      expect(f.client.callsTo("canvases.download")).toEqual([]);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);

      const mirror = await seedOwnedMirror(f, CANVAS_A);
      await makeDue(f.db);
      await processImports(f);
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "done",
        outcome: "attached",
        documentId: mirror.doc.id,
      });
      expect(await allBindings(f.db)).toHaveLength(1);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a bot-created Canvas that never gets a binding fails with one notice after the attempt budget", async () => {
    const f = await fixture();
    try {
      await importViaThread(f, CANVAS_A, botCanvas(CANVAS_A));
      for (let attempt = 2; attempt <= MAX_CANVAS_IMPORT_ATTEMPTS; attempt += 1) {
        await makeDue(f.db);
        await processImports(f);
      }
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "failed",
        failureCode: "bot_canvas_unbound",
      });
      expect(await importNotices(f.db)).toHaveLength(1);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
      expect(f.client.callsTo("canvases.download")).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a bound bot-created Canvas the requester can't access posts a notice and attaches nothing", async () => {
    const f = await fixture();
    try {
      await seedOwnedMirror(f, CANVAS_A);
      const request = await importViaThread(
        f,
        CANVAS_A,
        botCanvas(CANVAS_A, {
          channels: [OTHER_CHANNEL],
          shareConversationIds: [OTHER_CHANNEL],
          usersWithFileAccess: [{ userId: BOT, access: "write" }],
        }),
      );
      expect(request).toMatchObject({ state: "failed", failureCode: "no_access" });
      expect(await importNotices(f.db)).toHaveLength(1);
      expect(await attachmentsFor(f.db, f.host.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a Canvas bound under another Slack workspace imports independently", async () => {
    const f = await fixture();
    try {
      const other = await createDocumentAsHuman(
        f.db,
        { projectId: f.host.projectId, userId: f.host.userId },
        {
          placement: "library",
          title: "Other workspace",
          kind: CANVAS_DOCUMENT_KIND_NAME,
          body: "Other.",
          rationale: "Seed a Canvas bound under another scope.",
        },
      );
      await seedProviderDocumentBinding(f.db, {
        integration: {
          id: f.context.integration.id,
          accountId: f.context.integration.accountId,
          provider: "slack",
          externalWorkspaceId: "T0OTHERWS1",
          externalWorkspaceName: null,
        },
        projectId: f.host.projectId,
        projectIntegrationId: f.context.binding.id,
        documentId: other.id,
        externalId: CANVAS_A,
        binding: { state: "live", origin: "imported" },
      });
      const request = await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A));
      expect(request).toMatchObject({ state: "done", outcome: "imported" });
      expect(request.documentId).not.toBe(other.id);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("authority and claim fences", () => {
  it("a disabled binding fails the request quietly with no Slack call and no notice", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A));
      await deliver(f, linkEvent("1800000700.000100", [CANVAS_A]));
      await f.db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(projectIntegrations.id, f.context.binding.id));
      // Ingress resolves the author through Slack; the processor must not call it at all.
      const ingressCalls = f.client.calls.length;
      await processImports(f);
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "failed",
        failureCode: "binding_unavailable",
      });
      expect(f.client.calls.slice(ingressCalls)).toEqual([]);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a claim re-leased by another worker mid-flight settles nothing: no document, binding or notice", async () => {
    const f = await fixture();
    try {
      await deliver(f, linkEvent("1800000710.000100", [CANVAS_A]));
      const client = createFakeSlackClient({
        authTest: { user_id: BOT, team_id: TEAM },
        canvasFiles: { [CANVAS_A]: humanCanvas(CANVAS_A) },
        // Worker B's claim lands while worker A is in Slack I/O.
        onCanvasFilesInfo: async () => {
          await f.db.update(canvasImportRequests).set({
            leaseToken: "worker-b",
            leaseExpiresAt: sql`date_trunc('milliseconds', now()) + interval '2 minutes'`,
          });
        },
      });
      await runCanvasImportLane(f.db, { clientFactory: () => client });
      expect(await onlyRequest(f.db)).toMatchObject({ state: "pending", leaseToken: "worker-b" });
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a stale claim that would fail posts no notice", async () => {
    const f = await fixture();
    try {
      await deliver(f, linkEvent("1800000711.000100", [CANVAS_A]));
      const client = createFakeSlackClient({
        authTest: { user_id: BOT, team_id: TEAM },
        canvasFiles: { [CANVAS_A]: "file_deleted" },
        onCanvasFilesInfo: async () => {
          await f.db.update(canvasImportRequests).set({ leaseToken: "worker-b" });
        },
      });
      await runCanvasImportLane(f.db, { clientFactory: () => client });
      expect(await onlyRequest(f.db)).toMatchObject({ state: "pending" });
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a request deleted mid-flight by retention creates no document, binding or notice", async () => {
    const f = await fixture();
    try {
      await deliver(f, linkEvent("1800000712.000100", [CANVAS_A]));
      const client = createFakeSlackClient({
        authTest: { user_id: BOT, team_id: TEAM },
        canvasFiles: { [CANVAS_A]: humanCanvas(CANVAS_A) },
        onCanvasFilesInfo: async () => {
          await f.db.delete(canvasImportRequests);
        },
      });
      await runCanvasImportLane(f.db, { clientFactory: () => client });
      expect(await requestsFor(f.db)).toEqual([]);
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a requester removed from the account fails on the first attempt, quietly, and creates nothing", async () => {
    const f = await fixture();
    try {
      f.client.setCanvasFile(CANVAS_A, humanCanvas(CANVAS_A));
      await deliver(f, linkEvent("1800000720.000100", [CANVAS_A]));
      await f.db.execute(sql`set session_replication_role = replica`);
      try {
        await f.db.delete(members).where(eq(members.id, f.host.membershipId));
        await makeDue(f.db);
        await processImports(f);
      } finally {
        await f.db.execute(sql`set session_replication_role = origin`);
      }
      expect(await canvasDocuments(f.db, f.host.projectId)).toEqual([]);
      expect(await allBindings(f.db)).toEqual([]);
      expect(await onlyRequest(f.db)).toMatchObject({
        state: "failed",
        failureCode: "source_authority_changed",
        attempts: 0,
      });
      expect(await importNotices(f.db)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("the imported Canvas after import", () => {
  async function importedCanvas(f: Fixture) {
    setCanvasBody(f.client, CANVAS_A, "Shared plan", ["First draft."]);
    await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A, { title: "Shared plan" }));
    const [doc] = await canvasDocuments(f.db, f.host.projectId);
    const [binding] = await allBindings(f.db);
    if (!doc || !binding?.currentObservationId) throw new Error("import did not complete");
    return { doc, binding, observationId: binding.currentObservationId };
  }

  function readDocument(f: Fixture) {
    return (input: { scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }) =>
      readSlackCanvasWithClient(f.client, BOT, input.scope, input.entity);
  }

  it("an agent edit pushes through the editable mutation and a Slack edit pulls back", async () => {
    const f = await fixture();
    try {
      const { doc, observationId } = await importedCanvas(f);
      const [coordinator] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.host.coordinator.id));
      const [task] = await f.db.select().from(tasks).where(eq(tasks.id, f.host.taskId));
      if (!coordinator || !task) throw new Error("agent fixture missing");
      const [state] = await f.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.host.taskId));

      const pushed = await mutateEditableSlackCanvas(
        f.db,
        {
          projectId: f.host.projectId,
          documentId: doc.id,
          baseRevisionId: doc.currentRevisionId ?? "",
          baseObservationId: observationId,
          commandId: "canvas-import-agent-edit",
          proposed: {
            title: doc.title ?? "",
            body: (doc.body ?? "").replace("First draft.", "Agent draft."),
          },
          actor: {
            kind: "agent",
            agentId: coordinator.id,
            taskId: f.host.taskId,
            taskProjectId: f.host.projectId,
            taskCycle: state?.cycle ?? 0,
            executionGeneration: coordinator.executionGeneration,
          },
        },
        {
          readDocument: readDocument(f),
          mutateDocument: async (input) => {
            const change = slackCanvasMutationChange(input.mutation);
            await f.client.canvasesEdit({ canvas_id: input.entity.externalId, changes: [change] });
            setCanvasBody(f.client, input.entity.externalId, "Shared plan", ["Agent draft."]);
            return readSlackCanvasWithClient(f.client, BOT, input.scope, input.entity);
          },
        },
      );
      expect(pushed).toMatchObject({ kind: "saved", documentId: doc.id });
      const edits = f.client.callsTo("canvases.edit");
      expect(edits).toHaveLength(1);
      expect(edits[0]?.args).toMatchObject({ canvas_id: CANVAS_A });

      // A person edits the Canvas in Slack; the editable pull brings it back.
      setCanvasBody(f.client, CANVAS_A, "Shared plan", ["Human draft."]);
      await f.db
        .update(documentBindings)
        .set({ nextPullAt: sql`date_trunc('milliseconds', now()) - interval '1 second'` })
        .where(eq(documentBindings.documentId, doc.id));
      await runCanvasPullLane(f.db, new Date(Date.now() + 60_000), {
        readDocument: readDocument(f),
      });
      const [pulled] = await f.db.select().from(documents).where(eq(documents.id, doc.id));
      expect(pulled?.body).toContain("Human draft.");
      expect(pulled?.body).not.toContain("Agent draft.");

      // The only write to the imported Canvas is the agent's own edit.
      const writes = forbiddenCalls(f.client);
      expect(writes.map((call) => call.method)).toEqual(["canvases.edit"]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([false, true])(
    "repairs attachment bodies across rename and multiple read-backs (remote change: %s)",
    async (remoteChange) => {
      const f = await fixture();
      try {
        const refs = ["upload://12345678-1234-1234-1234-123456789abc", "unc://unc/artifact/1"];
        setCanvasBody(f.client, CANVAS_A, "Shared plan", [...refs, "Keep."]);
        await importViaThread(f, CANVAS_A, humanCanvas(CANVAS_A, { title: "Shared plan" }));
        const [doc] = await canvasDocuments(f.db, f.host.projectId);
        const [binding] = await allBindings(f.db);
        if (!doc?.currentRevisionId || !binding?.currentObservationId)
          throw new Error("missing import");
        if (remoteChange)
          setCanvasBody(f.client, CANVAS_A, "Shared plan", [...refs, "Keep.", "Remote prose."]);
        const input = {
          projectId: f.host.projectId,
          documentId: doc.id,
          baseRevisionId: doc.currentRevisionId,
          baseObservationId: binding.currentObservationId,
          commandId: "repair-attachments",
          actor: { kind: "user" as const, userId: f.host.userId },
          proposed: { title: "Repaired", body: "Keep." },
        };
        let paragraphs = [...refs, "Keep.", ...(remoteChange ? ["Remote prose."] : [])].map(
          (text, index) => ({ id: `S_P${index + 1}`, text }),
        );
        let steps = 0;
        await expect(
          mutateEditableSlackCanvas(
            f.db,
            { ...input, proposed: { title: "Bad", body: refs.join("\n") } },
            { readDocument: readDocument(f) },
          ),
        ).rejects.toThrow("cannot contain");
        expect(f.client.callsTo("canvases.edit")).toHaveLength(0);
        const result = await mutateEditableSlackCanvas(f.db, input, {
          readDocument: readDocument(f),
          mutateDocument: async (request) => {
            const change = slackCanvasMutationChange(request.mutation);
            await f.client.canvasesEdit({ canvas_id: CANVAS_A, changes: [change] });
            steps++;
            if (change.operation === "delete")
              paragraphs = paragraphs.filter((paragraph) => paragraph.id !== change.section_id);
            else expect(change.operation).toBe("rename");
            f.client.setCanvasContent(CANVAS_A, {
              title: "Repaired",
              html: `<html><body><h1 id="S_TITLE">Repaired</h1>${paragraphs.map((paragraph) => `<p id="${paragraph.id}">${escapeHtml(paragraph.text)}</p>`).join("")}</body></html>`,
            });
            return readSlackCanvasWithClient(f.client, BOT, request.scope, request.entity);
          },
        });
        expect(result.kind).toBe("saved");
        expect(steps).toBeGreaterThanOrEqual(3);
        const [saved] = await canvasDocuments(f.db, f.host.projectId);
        expect(saved?.body).not.toContain("upload://");
        expect(saved?.body).not.toContain("/artifact/");
        expect(saved?.title).toBe("Repaired");
        if (remoteChange) expect(saved?.body).toContain("Remote prose.");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("stops before another operation when a remote edit adds an attachment to the merged target", async () => {
    const f = await fixture();
    try {
      const { doc, observationId } = await importedCanvas(f);
      let steps = 0;
      const input = {
        projectId: f.host.projectId,
        documentId: doc.id,
        baseRevisionId: doc.currentRevisionId ?? "",
        baseObservationId: observationId,
        commandId: "remote-attachment",
        actor: { kind: "user" as const, userId: f.host.userId },
        proposed: { title: "Renamed", body: "Clean replacement." },
      };
      await expect(
        mutateEditableSlackCanvas(f.db, input, {
          readDocument: readDocument(f),
          mutateDocument: async (request) => {
            steps++;
            await f.client.canvasesEdit({
              canvas_id: CANVAS_A,
              changes: [slackCanvasMutationChange(request.mutation)],
            });
            setCanvasBody(f.client, CANVAS_A, "Renamed", ["First draft.", "unc://unc/artifact/42"]);
            return readSlackCanvasWithClient(f.client, BOT, request.scope, request.entity);
          },
        }),
      ).rejects.toThrow("cannot contain");
      expect(steps).toBe(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("task retention keeps the document and live binding and never touches the Canvas", async () => {
    const f = await fixture();
    await enableOwnerCleanup();
    try {
      const { doc, binding } = await importedCanvas(f);
      // A second, still pending request for the same host is retention's to delete.
      f.client.setCanvasFile(CANVAS_B, "ratelimited");
      await deliver(f, linkEvent("1800000800.000100", [CANVAS_B]));
      await processImports(f);
      expect(await requestsFor(f.db, f.host.taskId)).toHaveLength(2);

      const finishedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000);
      await f.db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          planGate: "none",
          assessMode: "none",
          finishedAt,
        })
        .where(eq(taskStates.taskId, f.host.taskId));
      await elapseImportCalls(f.db);
      expect((await drainRetentionJobs(f.db)).tasksDeleted).toBe(1);
      await runCanvasMirrorLanes(f.db, { clientFactory: () => f.client });

      expect(await requestsFor(f.db)).toEqual([]);
      const [kept] = await f.db.select().from(documents).where(eq(documents.id, doc.id));
      expect(kept).toMatchObject({ taskId: null, sourceTaskId: null });
      expect(kept?.state).toBe("live");
      expect(await allBindings(f.db)).toEqual([
        expect.objectContaining({ id: binding.id, state: "live", origin: "imported" }),
      ]);
      expect(forbiddenCalls(f.client)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("project deletion removes the requests and never touches the Canvas", async () => {
    const f = await fixture();
    await enableOwnerCleanup();
    try {
      await importedCanvas(f);
      f.client.setCanvasFile(CANVAS_B, "ratelimited");
      await deliver(f, linkEvent("1800000810.000100", [CANVAS_B]));
      deletionClient = f.client;
      const caller = projectRouter.createCaller({
        db: f.db,
        session: {
          session: {
            id: "sess-canvas-import",
            userId: f.host.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
            token: "test",
            createdAt: new Date(),
            updatedAt: new Date(),
            activeOrganizationId: f.host.accountId,
          },
          user: {
            id: f.host.userId,
            name: "testuser",
            email: "test@test.local",
            emailVerified: true,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      });
      const input = { accountId: f.host.accountId, id: f.host.projectId };
      await expect(caller.deleteForAccount(input)).resolves.toEqual({ status: "deleting" });
      await expect(getProjectForUser(f.db, f.host.userId, f.host.projectId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await elapseImportCalls(f.db);
      await expect(caller.deleteForAccount(input)).resolves.toEqual({ status: "deleted" });
      expect(await requestsFor(f.db)).toEqual([]);
      expect(forbiddenCalls(f.client)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("Canvas files in a message", () => {
  it("drops a Canvas file object from file staging and keeps ordinary files", () => {
    const canvasFile: JsonObject = {
      id: CANVAS_A,
      name: "unc_import_probe",
      title: "unc import probe",
      filetype: "quip",
      mimetype: "application/vnd.slack-docs",
      pretty_type: "Canvas",
      size: 118,
      url_private: `https://files.slack.com/files-pri/${TEAM}-${CANVAS_A}/canvas`,
      url_private_download: `https://files.slack.com/files-pri/${TEAM}-${CANVAS_A}/download/canvas`,
    };
    const pdf: JsonObject = {
      id: "F0REPORT01",
      name: "report.pdf",
      filetype: "pdf",
      mimetype: "application/pdf",
      size: 10,
      url_private_download: "https://files.slack.com/files-pri/T-F0REPORT01/download/report.pdf",
    };
    const [source] = parseSlackFileSources([
      { key: { channelId: CHANNEL, messageTs: "1.000001" }, files: [canvasFile, pdf] },
    ]).sources;
    expect(source?.files.map((file) => file.externalFileId)).toEqual(["F0REPORT01"]);
    // Skipped, never reported as a dropped attachment.
    expect(source?.attachmentIssues ?? null).toBeNull();

    const [onlyCanvas] = parseSlackFileSources([
      {
        key: { channelId: CHANNEL, messageTs: "1.000002" },
        files: [{ ...canvasFile, filetype: "html" }],
      },
    ]).sources;
    expect(onlyCanvas?.files ?? []).toEqual([]);
  });

  it("a thread reply carrying the Canvas in files downloads nothing and still arms the link", async () => {
    const f = await fixture();
    try {
      const url = `https://files.slack.com/files-pri/${TEAM}-${CANVAS_A}/download/canvas`;
      await deliver(
        f,
        linkEvent("1800000900.000100", [CANVAS_A], {
          extra: {
            files: [
              {
                id: CANVAS_A,
                name: "probe",
                filetype: "quip",
                mimetype: "application/vnd.slack-docs",
                size: 118,
                url_private_download: url,
              },
            ],
          },
        }),
      );
      expect(f.client.callsTo("files.downloadPrivate")).toEqual([]);
      expect(await onlyRequest(f.db)).toMatchObject({ canvasId: CANVAS_A });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("Canvas read section lookups", () => {
  async function lookupsFor(html: string): Promise<string[]> {
    const kinds: string[] = [];
    const client = createFakeSlackClient();
    client.canvasesDownloadHtml = () => Promise.resolve({ html, title: "Plan" });
    client.canvasesSectionsLookup = (opts) => {
      kinds.push(...(opts.criteria.section_types ?? []));
      return Promise.resolve({ sections: [] });
    };
    await readSlackCanvasWithClient(
      client,
      "UBOT",
      {} as ProviderBindingIdentity,
      { externalId: "FLOOKUP1" } as ProviderEntityIdentity,
    );
    return kinds;
  }

  it("skips canvases.sections.lookup when the HTML has no anonymous container", async () => {
    expect(
      await lookupsFor(`<html><body><h1 id="T">Plan</h1><p id="P1">Text</p></body></html>`),
    ).toEqual([]);
  });

  it("looks up only the container kinds the HTML contains", async () => {
    expect(
      await lookupsFor(
        `<html><body><h1 id="T">Plan</h1><table><tr><td id="C1">a</td></tr></table></body></html>`,
      ),
    ).toEqual(["table"]);
  });
});
