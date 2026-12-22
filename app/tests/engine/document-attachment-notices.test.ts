import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { storeTestBlob } from "../helpers/upload-storage";
import { flushBackgroundWork } from "@/server/engine/background";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import {
  agents,
  documentProposals,
  documentRevisions,
  documents,
  goalDocumentHeads,
  tasks,
  events,
  pendingAgentInputs,
  runtimes,
  taskAttachments,
  uploads,
  type FrozenDocumentManifestEntry,
} from "@/server/db/schema";
import {
  advanceDocumentAttachmentFromAuthenticatedIngress,
  dispatchDocumentAttachmentNotices,
  grantDocumentAttachmentAsHumanInTransaction,
  grantDocumentAttachmentFromAuthenticatedIngress,
  prepareHumanDocumentAttachmentInTransaction,
  reserveDocumentAttachmentNoticesInTransaction,
  reserveUncitedDocumentAttachmentNoticesInTransaction,
  restoreCoveredAttachmentNoticesInTransaction,
  revokeDocumentAttachmentAsHuman,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";

const INCARNATION = "60000000-0000-4000-8000-000000000001";
const runtimeConnected = { value: true };
let activeDb: TestDb | null = null;
const acceptedCommands: RuntimeCommandBody[] = [];
const sendSnapshots: {
  targetAgentId: number;
  notificationId: string | null;
  triggeringEventId: string | null;
  payload: string;
  documentManifest: readonly FrozenDocumentManifestEntry[] | null;
  attachmentRevisionId: string | null;
}[] = [];

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mock = currentRuntimeConnectionMock(actual, {
    isRuntimeConnected: vi.fn(() => runtimeConnected.value),
  });
  return {
    ...mock,
    authorityForRuntime: vi.fn((runtimeId: string) =>
      runtimeConnected.value ? mock.authorityForRuntime(runtimeId) : null,
    ),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        await runSendBoundary(args);
        const command = args[1];
        acceptedCommands.push(command);
        if (command.type === "AttachUploads") {
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: `upload-${String(acceptedCommands.length)}`,
            accepted: true,
            result: {
              files: command.files.map((file) => ({
                uploadId: file.uploadId,
                path: `/runtime/${command.projectSlug}/upload/${String(command.taskNumber)}/${file.uploadId}/${file.filename}`,
              })),
            },
          };
        }
        if (command.type === "SendInput" && activeDb !== null) {
          const [pending] = await activeDb
            .select({
              targetAgentId: pendingAgentInputs.targetAgentId,
              notificationId: pendingAgentInputs.notificationId,
              triggeringEventId: pendingAgentInputs.triggeringEventId,
              payload: pendingAgentInputs.payload,
              documentManifest: pendingAgentInputs.documentManifest,
            })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, Number(command.agentId)))
            .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id))
            .limit(1);
          if (!pending) throw new Error("notice send had no reserved input");
          const revisionId = pending.documentManifest?.[0]?.revisionId ?? null;
          const [attachment] =
            revisionId === null
              ? []
              : await activeDb
                  .select({ consumedRevisionId: taskAttachments.consumedRevisionId })
                  .from(taskAttachments)
                  .where(eq(taskAttachments.consumedRevisionId, revisionId))
                  .limit(1);
          sendSnapshots.push({
            ...pending,
            attachmentRevisionId: attachment?.consumedRevisionId ?? null,
          });
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: `command-${String(acceptedCommands.length)}`,
          accepted: true,
        };
      },
    ),
  };
});

interface Fixture {
  db: TestDb;
  pglite: Parameters<typeof destroyTestDatabase>[0];
  source: Awaited<ReturnType<typeof scaffoldTask>>;
  host: Awaited<ReturnType<typeof scaffoldTask>>;
  document: Awaited<ReturnType<typeof createDocumentAsHuman>>;
}

async function fixture(): Promise<Fixture> {
  const { db, pglite } = await createTestDatabase();
  activeDb = db;
  const source = await scaffoldTask(db, {
    taskNumber: 1501,
    taskSlug: "notice-source",
    withWorker: false,
  });
  const runtime = await createTestRuntime(db, {
    accountId: source.accountId,
  });
  const host = await scaffoldTask(db, {
    accountId: source.accountId,
    userId: source.userId,
    taskNumber: 1502,
    taskSlug: "notice-host",
    withWorker: true,
    withRuntime: {
      coordinatorRuntimeId: runtime.runtimeId,
      workerRuntimeId: runtime.runtimeId,
    },
  });
  const topology = await createValidatorTopology(db, host, {
    count: 1,
    runtimeIds: [runtime.runtimeId],
  });
  const validator = topology.validators[0];
  if (!host.worker || !validator) throw new Error("notice recipients fixture is incomplete");
  const [fork] = await db
    .insert(agents)
    .values({
      taskId: host.taskId,
      runtimeId: runtime.runtimeId,
      roleId: host.workerRoleId,
      state: "working",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/worktrees/fork",
      branchName: "unc/notice/fork",
      wireName: "dev_2",
      instanceIndex: 2,
      pid: 404,
      turnIncarnationId: INCARNATION,
    })
    .returning();
  if (!fork) throw new Error("fork fixture is missing");
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtime.runtimeId));
  await db
    .update(agents)
    .set({ state: "working", pid: 404, turnIncarnationId: INCARNATION })
    .where(and(eq(agents.taskId, host.taskId), eq(agents.runtimeId, runtime.runtimeId)));
  await db.update(agents).set({ state: "idle" }).where(eq(agents.id, host.coordinator.id));
  const document = await createDocumentAsHuman(
    db,
    { projectId: source.projectId, userId: source.userId },
    {
      placement: "library",
      title: "Notice source",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Revision one",
      rationale: "Create the notice fixture.",
    },
  );
  return { db, pglite, source, host, document };
}

function actor(f: Fixture) {
  return { projectId: f.source.projectId, userId: f.source.userId };
}

/** Grant every document in one transaction and reserve their notices in one call. */
async function grantTogether(f: Fixture, documentIds: readonly string[]) {
  const emitted = new EmittedSystemInputs();
  const notices = await f.db.transaction(async (tx) => {
    const triggers: DocumentAttachmentNoticeTrigger[] = [];
    for (const documentId of documentIds) {
      const input = { taskId: f.host.taskId, documentId };
      await prepareHumanDocumentAttachmentInTransaction(tx, actor(f), input);
      const granted = await grantDocumentAttachmentAsHumanInTransaction(tx, actor(f), {
        ...input,
        role: "reference",
        agentAccess: "read",
      });
      if (!granted.notice) throw new Error("grant notice is missing");
      triggers.push(granted.notice);
    }
    await reserveDocumentAttachmentNoticesInTransaction(tx, triggers, emitted);
    return triggers;
  });
  await emitted.publish(f.db);
  return notices;
}

async function secondDocument(f: Fixture) {
  return createDocumentAsHuman(f.db, actor(f), {
    placement: "library",
    title: "Second notice source",
    kind: GENERAL_DOCUMENT_KIND_NAME,
    body: "# Second",
    rationale: "Batch the notice fixture.",
  });
}

function commands(type: RuntimeCommandBody["type"]): RuntimeCommandBody[] {
  return acceptedCommands.filter((command) => command.type === type);
}

beforeEach(() => {
  process.env.VITEST = "true";
  runtimeConnected.value = true;
  activeDb = null;
  acceptedCommands.length = 0;
  sendSnapshots.length = 0;
});

afterEach(() => {
  activeDb = null;
});

describe("coordinator document attachment notices", () => {
  it("commits the source event, attachment, and exact coordinator reservation before input", async () => {
    const f = await fixture();
    try {
      const result = await grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
        revisionId: f.document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      if (!result.notice) throw new Error("grant notice is missing");
      // The coordinator's SendInput ACK settles outside the delivery pass.
      await flushBackgroundWork();

      const [event] = await f.db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, f.host.taskId),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        );
      expect(result.notice.notificationId).toBe(`document-attachment:${event?.id}`);
      expect(acceptedCommands.map((command) => command.type)).toEqual(["SendInput"]);
      expect(commands("AttachUploads")).toEqual([]);
      expect(commands("SendInput")).toEqual([
        expect.objectContaining({ agentId: String(f.host.coordinator.id) }),
      ]);
      expect(sendSnapshots).toHaveLength(1);
      expect(sendSnapshots[0]).toMatchObject({
        targetAgentId: f.host.coordinator.id,
        notificationId: result.notice.notificationId,
        triggeringEventId: event?.id,
        attachmentRevisionId: f.document.revision.id,
      });
      expect(sendSnapshots[0]?.documentManifest).toHaveLength(1);
      expect(sendSnapshots[0]?.documentManifest?.[0]).toMatchObject({
        revisionId: f.document.revision.id,
        ref: f.document.resultRef,
      });
      expect(sendSnapshots[0]?.documentManifest?.[0]?.relativePath).toMatch(/\/doc\/\d+-\d+\.md$/);
      expect(sendSnapshots[0]?.payload.match(/\[file\]\(file:\/\//g)).toHaveLength(1);
      expect(sendSnapshots[0]?.payload).not.toContain("## Attached documents");
      const [claimed] = await f.db.select().from(pendingAgentInputs);
      expect(claimed).toMatchObject({
        notificationId: result.notice.notificationId,
        sentSpawnIncarnationId: INCARNATION,
      });
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      const [sent] = commands("SendInput");
      if (sent?.type !== "SendInput") throw new Error("notice SendInput is missing");
      expect(claimed?.deliveryAttemptId).toBe(sent.deliveryAttemptId);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("sends a frozen historical document read ref without file or upload commands", async () => {
    const f = await fixture();
    try {
      const uploadId = crypto.randomUUID();
      const missingId = crypto.randomUUID();
      await f.db.insert(uploads).values({
        id: uploadId,
        projectId: f.source.projectId,
        taskId: f.source.taskId,
        uploadedBy: f.source.userId,
        filename: "spec.txt",
        blobId: await storeTestBlob(f.db),
        sizeBytes: 4,
        mimeType: "text/plain",
      });
      const document = await createDocumentAsHuman(f.db, actor(f), {
        placement: "task",
        taskId: f.source.taskId,
        title: "Upload source",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "Historical document fixture.",
        rationale: "Create the document fixture.",
      });

      await f.db
        .update(documentRevisions)
        .set({
          canonicalMarkdown: `See [spec](upload://${uploadId}) and [gone](upload://${missingId}).`,
        })
        .where(eq(documentRevisions.id, document.revision.id));

      await grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });

      expect(acceptedCommands.map((command) => command.type)).toEqual(["SendInput"]);
      expect(commands("AttachUploads")).toEqual([]);
      const [sent] = commands("SendInput");
      if (sent?.type !== "SendInput") throw new Error("notice SendInput missing");
      expect(sent.text).toContain(document.resultRef);
      expect(sent.text).toMatch(/\bread\b/i);
      expect(sent.text).not.toContain("file://");
      expect(sent.text).not.toContain(`upload://${uploadId}`);
      expect(sent.text).not.toContain(`upload://${missingId}`);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("queues one immutable event-derived reservation while the runtime is unavailable", async () => {
    const f = await fixture();
    try {
      runtimeConnected.value = false;
      const result = await grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
        revisionId: f.document.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      if (!result.notice) throw new Error("grant notice is missing");

      const rows = await f.db.select().from(pendingAgentInputs);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: result.notice.notificationId,
        targetAgentId: f.host.coordinator.id,
        notificationId: result.notice.notificationId,
      });
      expect(rows[0]?.documentManifest).toHaveLength(1);
      expect(rows[0]?.documentManifest?.[0]).toMatchObject({
        revisionId: f.document.revision.id,
        ref: f.document.resultRef,
      });
      expect(rows[0]?.documentManifest?.[0]?.relativePath).toMatch(/\/doc\/\d+-\d+\.md$/);
      expect(
        await f.db
          .select({ wireName: agents.wireName })
          .from(pendingAgentInputs)
          .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId)),
      ).toEqual([{ wireName: "coordinator" }]);
      expect(acceptedCommands).toEqual([]);

      // The attachment notice is prose the coordinator reads. Nothing else
      // renders it, so the reservation writes the transcript row and hands it
      // to the caller to publish after the commit.
      const attachmentNotices = await f.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.host.taskId), eq(events.eventType, "SystemInput")));
      expect(attachmentNotices).toHaveLength(1);
      const noticePayload = attachmentNotices[0]?.payload;
      if (noticePayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      expect(noticePayload.kind).toBe("document_attachment_notice");
      // The row records the instruction the coordinator receives, not the
      // queued file link.
      expect(rows[0]?.payload).toContain("file://");
      expect(noticePayload.text).toContain(
        `read ${f.document.resultRef} for the attached document`,
      );
      expect(noticePayload.text).not.toContain("file://");
      expect(attachmentNotices[0]?.agentId).toBe(f.host.coordinator.id);
      const [noticeEvent] = attachmentNotices;
      const noticeWire = noticeEvent ? uiEventWireFromRowOrNull(noticeEvent) : null;
      if (!noticeWire) throw new Error("missing notice wire");
      expect(mapUiEventWireToTranscriptEvent(noticeWire)).toMatchObject({
        kind: "system",
        inputKind: "document_attachment_notice",
        text: noticePayload.text,
      });

      const notice = result.notice;
      await f.db.transaction((tx) =>
        reserveDocumentAttachmentNoticesInTransaction(tx, [notice], new EmittedSystemInputs()),
      );
      expect(await f.db.select().from(pendingAgentInputs)).toHaveLength(1);
      // The replay reserved nothing new, so it emitted no second row either.
      expect(
        await f.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.host.taskId), eq(events.eventType, "SystemInput"))),
      ).toHaveLength(1);

      const revisionTwo = await saveDocumentAsHuman(f.db, actor(f), {
        documentId: f.document.id,
        version: f.document.version,
        title: f.document.title,
        kind: f.document.kind,
        body: "# Revision two",
        rationale: "Create a mismatched replay target.",
      });
      const mismatch: DocumentAttachmentNoticeTrigger = {
        ...result.notice,
        nextRevisionRef: revisionTwo.resultRef,
      };
      await expect(
        f.db.transaction((tx) =>
          reserveDocumentAttachmentNoticesInTransaction(tx, [mismatch], new EmittedSystemInputs()),
        ),
      ).rejects.toThrow(/does not match replay/i);
      expect(await f.db.select().from(pendingAgentInputs)).toEqual(rows);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("does not notify for a sticky grant, no-op advance, or revoke", async () => {
    const f = await fixture();
    try {
      runtimeConnected.value = false;
      const granted = await grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
        revisionId: f.document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      await expect(
        grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
          taskId: f.host.taskId,
          documentId: f.document.id,
          revisionId: f.document.revision.id,
          role: "dependency",
          agentAccess: "edit",
        }),
      ).resolves.toMatchObject({ changed: false, notice: null });

      const revisionTwo = await saveDocumentAsHuman(f.db, actor(f), {
        documentId: f.document.id,
        version: f.document.version,
        title: f.document.title,
        kind: f.document.kind,
        body: "# Revision two",
        rationale: "Advance the notice fixture.",
      });
      const advanced = await advanceDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
        revisionId: revisionTwo.revision.id,
        expectedConsumedRevisionId: f.document.revision.id,
      });
      await expect(
        advanceDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
          taskId: f.host.taskId,
          documentId: f.document.id,
          revisionId: revisionTwo.revision.id,
          expectedConsumedRevisionId: f.document.revision.id,
        }),
      ).resolves.toMatchObject({ changed: false, notice: null });
      await revokeDocumentAttachmentAsHuman(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
      });

      expect(granted.notice).not.toBeNull();
      expect(advanced.notice).not.toBeNull();
      expect(
        (await f.db.select().from(pendingAgentInputs)).map((row) => row.notificationId),
      ).toEqual([granted.notice?.notificationId, advanced.notice?.notificationId]);
      expect(acceptedCommands).toEqual([]);
      // Grant and advance both reach the chat as the read instruction the
      // coordinator receives for their own revision.
      const noticeTexts = (
        await f.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.host.taskId), eq(events.eventType, "SystemInput")))
          .orderBy(asc(events.id))
      ).map((event) => {
        const wire = uiEventWireFromRowOrNull(event);
        const projected = wire ? mapUiEventWireToTranscriptEvent(wire) : null;
        return projected?.kind === "system" ? projected.text : null;
      });
      expect(noticeTexts).toHaveLength(2);
      expect(noticeTexts[0]).toContain(`read ${f.document.resultRef} for the attached document`);
      expect(noticeTexts[1]).toContain(`read ${revisionTwo.resultRef} for the attached document`);
      for (const text of noticeTexts) expect(text).not.toContain("file://");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["relative", "agent-dir"] as const)(
    "recovers a queued %s-path notice exactly once",
    async (pathForm) => {
      const f = await fixture();
      try {
        runtimeConnected.value = false;
        const result = await grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
          taskId: f.host.taskId,
          documentId: f.document.id,
          revisionId: f.document.revision.id,
          role: "reference",
          agentAccess: "read",
        });
        if (!result.notice) throw new Error("grant notice is missing");
        const [queued] = await f.db.select().from(pendingAgentInputs);
        const relativePath = queued?.documentManifest?.[0]?.relativePath;
        if (!queued || !relativePath) throw new Error("queued frozen manifest is missing");
        const payload =
          pathForm === "relative"
            ? queued.payload
            : queued.payload.replace(
                `file://${relativePath}`,
                `file://$UNC_AGENT_DIR/${relativePath}`,
              );
        expect(payload).toContain(
          pathForm === "relative"
            ? `file://${relativePath}`
            : `file://$UNC_AGENT_DIR/${relativePath}`,
        );
        await f.db
          .update(pendingAgentInputs)
          .set({ payload })
          .where(eq(pendingAgentInputs.id, queued.id));

        runtimeConnected.value = true;
        await dispatchDocumentAttachmentNotices(f.db, [result.notice]);
        await dispatchDocumentAttachmentNotices(f.db, [result.notice]);

        expect(commands("AttachUploads")).toEqual([]);
        expect(commands("SendInput")).toHaveLength(1);
        const [claimed] = await f.db.select().from(pendingAgentInputs);
        expect(claimed).toMatchObject({
          notificationId: result.notice.notificationId,
          sentSpawnIncarnationId: INCARNATION,
        });
        expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
        const [sent] = commands("SendInput");
        if (sent?.type !== "SendInput") throw new Error("notice SendInput is missing");
        expect(claimed?.deliveryAttemptId).toBe(sent.deliveryAttemptId);
        expect(sent.text).toContain(`read ${f.document.resultRef} for the attached document`);
        expect(sent.text).not.toContain("file://");
        expect(claimed?.payload).toBe(payload);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("reserves and sends one notice for documents granted in one producer call", async () => {
    const f = await fixture();
    try {
      const second = await secondDocument(f);
      const notices = await grantTogether(f, [f.document.id, second.id]);
      expect(notices).toHaveLength(2);

      const rows = await f.db.select().from(pendingAgentInputs);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        notificationId: notices[0]?.notificationId,
        kind: "document_attachment_notice",
      });
      expect(rows[0]?.documentManifest?.map((entry) => entry.ref)).toEqual([
        f.document.resultRef,
        second.resultRef,
      ]);

      await dispatchDocumentAttachmentNotices(f.db, notices);
      await flushBackgroundWork();
      const sent = commands("SendInput");
      expect(sent).toHaveLength(1);
      const [frame] = sent;
      if (frame?.type !== "SendInput") throw new Error("notice SendInput is missing");
      expect(frame.text).toContain(`read ${f.document.resultRef} for the attached document`);
      expect(frame.text).toContain(`read ${second.resultRef} for the attached document`);
      expect(frame.text).not.toContain("file://");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("refuses a queued batch whose document was revoked and keeps the other grant", async () => {
    const f = await fixture();
    try {
      runtimeConnected.value = false;
      const second = await secondDocument(f);
      const notices = await grantTogether(f, [f.document.id, second.id]);
      const [head] = await f.db
        .select({ createdAt: pendingAgentInputs.createdAt })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, notices[0]?.notificationId ?? ""));
      if (!head) throw new Error("queued batch is missing");
      await f.db.insert(pendingAgentInputs).values({
        id: "batch-ordinary-tail",
        taskId: f.host.taskId,
        targetAgentId: f.host.coordinator.id,
        payload: "ordinary input after refused batch",
        kind: "document_attachment_notice",
        createdAt: new Date(head.createdAt.getTime() + 1),
      });
      await revokeDocumentAttachmentAsHuman(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
      });

      runtimeConnected.value = true;
      await dispatchPendingInputsForAgent(f.db, f.host.coordinator.id);

      expect(commands("SendInput")).toEqual([
        expect.objectContaining({ text: "ordinary input after refused batch" }),
      ]);
      expect(
        (await f.db.select({ id: pendingAgentInputs.id }).from(pendingAgentInputs)).map(
          (row) => row.id,
        ),
      ).toEqual(["batch-ordinary-tail"]);
      const active = await f.db
        .select({ documentId: taskAttachments.documentId })
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, f.host.taskId),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        );
      expect(active).toEqual([{ documentId: second.id }]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("retires a revoked queued notice and lets the ordinary tail progress", async () => {
    const f = await fixture();
    try {
      runtimeConnected.value = false;
      const result = await grantDocumentAttachmentFromAuthenticatedIngress(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
        revisionId: f.document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      if (!result.notice) throw new Error("grant notice is missing");
      const [head] = await f.db
        .select({ createdAt: pendingAgentInputs.createdAt })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, result.notice.notificationId));
      if (!head) throw new Error("queued notice is missing");
      await f.db.insert(pendingAgentInputs).values({
        id: "notice-ordinary-tail",
        taskId: f.host.taskId,
        targetAgentId: f.host.coordinator.id,
        payload: "ordinary input after revoked notice",
        kind: "document_attachment_notice",
        createdAt: new Date(head.createdAt.getTime() + 1),
      });
      await revokeDocumentAttachmentAsHuman(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
      });

      runtimeConnected.value = true;
      await dispatchPendingInputsForAgent(f.db, f.host.coordinator.id);

      expect(commands("AttachUploads")).toEqual([]);
      expect(commands("SendInput")).toEqual([
        expect.objectContaining({ text: "ordinary input after revoked notice" }),
      ]);
      const remaining = await f.db
        .select({
          id: pendingAgentInputs.id,
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
        })
        .from(pendingAgentInputs);
      expect(remaining.map((row) => row.id)).toEqual(["notice-ordinary-tail"]);
      expect(remaining[0]?.deliveryAttemptId).toEqual(expect.any(String));
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

/** Grant in one transaction, then reserve against the input that write queues. */
async function grantCited(
  f: Fixture,
  documentIds: readonly string[],
  citations: Parameters<typeof reserveUncitedDocumentAttachmentNoticesInTransaction>[3],
) {
  const emitted = new EmittedSystemInputs();
  const result = await f.db.transaction(async (tx) => {
    const triggers: DocumentAttachmentNoticeTrigger[] = [];
    for (const documentId of documentIds) {
      const input = { taskId: f.host.taskId, documentId };
      await prepareHumanDocumentAttachmentInTransaction(tx, actor(f), input);
      const granted = await grantDocumentAttachmentAsHumanInTransaction(tx, actor(f), {
        ...input,
        role: "reference",
        agentAccess: "read",
      });
      if (!granted.notice) throw new Error("grant notice is missing");
      triggers.push(granted.notice);
    }
    const covered = await reserveUncitedDocumentAttachmentNoticesInTransaction(
      tx,
      triggers,
      emitted,
      citations,
    );
    return { triggers, covered };
  });
  await emitted.publish(f.db);
  return result;
}

const bareRef = (revisionRef: string) => revisionRef.replace(/-\d+$/, "");

async function noticeRefs(f: Fixture) {
  const rows = await f.db
    .select({ documentManifest: pendingAgentInputs.documentManifest })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.kind, "document_attachment_notice"));
  return rows.flatMap((row) => row.documentManifest?.map((entry) => entry.ref) ?? []);
}

describe("attachment notices the coordinator-bound input already carries", () => {
  it("withholds only the notice of an exact revision both texts cite readably", async () => {
    const f = await fixture();
    try {
      const second = await secondDocument(f);
      const third = await createDocumentAsHuman(f.db, actor(f), {
        placement: "library",
        title: "Stale cited",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# One",
        rationale: "Cite an older revision.",
      });
      const thirdTwo = await saveDocumentAsHuman(f.db, actor(f), {
        documentId: third.id,
        version: third.version,
        title: third.title,
        kind: third.kind,
        body: "# Two",
        rationale: "Make the cited revision stale.",
      });
      const text = `See ${f.document.resultRef}, the [second](https://example.test/doc) and ${third.resultRef}.`;
      const { triggers, covered } = await grantCited(f, [f.document.id, second.id, third.id], {
        authoredText: text,
        delivered: { targetAgentId: f.host.coordinator.id, text },
      });

      expect(covered).toEqual([{ trigger: triggers[0], revisionId: f.document.revision.id }]);
      expect(await noticeRefs(f)).toEqual([second.resultRef, thirdTwo.resultRef]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps the notice when the input cites the ref only in code, or goes to another agent", async () => {
    const f = await fixture();
    try {
      const second = await secondDocument(f);
      const authored = `Read ${f.document.resultRef} and ${second.resultRef}.`;
      const codeOnly = await grantCited(f, [f.document.id], {
        authoredText: authored,
        delivered: {
          targetAgentId: f.host.coordinator.id,
          text: `Read \`${f.document.resultRef}\`.`,
        },
      });
      expect(codeOnly.covered).toEqual([]);
      if (!f.host.worker) throw new Error("worker fixture is missing");
      const worker = await grantCited(f, [second.id], {
        authoredText: authored,
        delivered: { targetAgentId: f.host.worker.id, text: authored },
      });
      expect(worker.covered).toEqual([]);
      expect(await noticeRefs(f)).toEqual([f.document.resultRef, second.resultRef]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("lets a bare ref stand in only while the attached revision is current", async () => {
    const f = await fixture();
    try {
      const second = await secondDocument(f);
      const current = `Read ${bareRef(second.resultRef)}.`;
      const cited = await grantCited(f, [second.id], {
        authoredText: current,
        delivered: { targetAgentId: f.host.coordinator.id, text: current },
      });
      expect(cited.covered).toHaveLength(1);

      // The grant pins revision one; the bare ref reads revision two.
      const trigger = await f.db.transaction(async (tx) => {
        const input = { taskId: f.host.taskId, documentId: f.document.id };
        await prepareHumanDocumentAttachmentInTransaction(tx, actor(f), input);
        const granted = await grantDocumentAttachmentAsHumanInTransaction(tx, actor(f), {
          ...input,
          role: "reference",
          agentAccess: "read",
        });
        if (!granted.notice) throw new Error("grant notice is missing");
        return granted.notice;
      });
      await saveDocumentAsHuman(f.db, actor(f), {
        documentId: f.document.id,
        version: f.document.version,
        title: f.document.title,
        kind: f.document.kind,
        body: "# Revision two",
        rationale: "Move the bare ref past the attached revision.",
      });
      const text = `Read ${bareRef(f.document.resultRef)}.`;
      const covered = await f.db.transaction((tx) =>
        reserveUncitedDocumentAttachmentNoticesInTransaction(
          tx,
          [trigger],
          new EmittedSystemInputs(),
          { authoredText: text, delivered: { targetAgentId: f.host.coordinator.id, text } },
        ),
      );
      expect(covered).toEqual([]);
      expect(await noticeRefs(f)).toEqual([f.document.resultRef]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps the notice of a bare ref a goal's staged tip shadows", async () => {
    const f = await fixture();
    try {
      const second = await secondDocument(f);
      const [document] = await f.db.select().from(documents).where(eq(documents.id, second.id));
      if (!document) throw new Error("document missing");
      await f.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, f.host.taskId));
      const proposalId = ulid();
      await f.db.insert(documentProposals).values({
        id: proposalId,
        accountId: f.host.accountId,
        documentProjectId: document.projectId,
        documentId: second.id,
        number: 1,
        taskProjectId: f.host.projectId,
        taskId: f.host.taskId,
        taskCycle: 1,
        rootProposalId: proposalId,
        title: "Staged",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        canonicalMarkdown: "# Staged",
        contentHash: "staged",
        rationale: "Goal contribution",
        createdByAgentWireName: "coordinator",
        state: "staged",
        decidedAt: new Date(),
      });
      await f.db.insert(goalDocumentHeads).values({
        id: ulid(),
        goalTaskId: f.host.taskId,
        stagedInCycle: 1,
        documentProjectId: document.projectId,
        documentId: second.id,
        proposalId,
      });
      const text = `Read ${bareRef(second.resultRef)}.`;
      const { covered } = await grantCited(f, [second.id], {
        authoredText: text,
        delivered: { targetAgentId: f.host.coordinator.id, text },
      });
      expect(covered).toEqual([]);
      expect(await noticeRefs(f)).toEqual([second.resultRef]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("restores a withheld notice while its attachment holds the revision, and retires it after a revoke", async () => {
    const f = await fixture();
    try {
      runtimeConnected.value = false;
      const second = await secondDocument(f);
      const text = `Read ${f.document.resultRef} and ${second.resultRef}.`;
      const { covered } = await grantCited(f, [f.document.id, second.id], {
        authoredText: text,
        delivered: { targetAgentId: f.host.coordinator.id, text },
      });
      expect(covered).toHaveLength(2);
      expect(await noticeRefs(f)).toEqual([]);
      await revokeDocumentAttachmentAsHuman(f.db, actor(f), {
        taskId: f.host.taskId,
        documentId: f.document.id,
      });

      const emitted = new EmittedSystemInputs();
      await f.db.transaction((tx) =>
        restoreCoveredAttachmentNoticesInTransaction(tx, covered, emitted),
      );
      expect(emitted.size).toBe(1);
      expect(await noticeRefs(f)).toEqual([second.resultRef]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
