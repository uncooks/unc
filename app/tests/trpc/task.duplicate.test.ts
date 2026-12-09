import { updateTaskPolicy } from "../helpers/fixtures";
import { readUploadText } from "../helpers/upload-storage";
import { resetServerEnvCache } from "@/env/server";
import os from "node:os";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { ulid } from "ulid";
import { and, eq } from "drizzle-orm";
import {
  events,
  secrets,
  tasks,
  taskCardChanges,
  taskParticipants,
  users,
  members,
  uploads,
  workflows,
} from "@/server/db/schema";
import { NO_CREDENTIAL_MESSAGE } from "@/lib/connection-label";
import { taskDocumentAttachments } from "@/server/db/schema";
import { taskRouter } from "@/server/trpc/routers/task";
import { must } from "../helpers/assert";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { executeInteractiveTaskClone } from "@/server/engine/task-clone";
import type { WebSocket } from "ws";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { parseUserSignalJson, type UserSignal } from "@/lib/user-event-wire";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";

function makeCaller(db: TestDb, userId: string, accountId: string) {
  return taskRouter.createCaller({
    db,
    session: {
      session: {
        id: "sess-test",
        userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

function observeClonePublications(identity: {
  membershipId: string;
  accountId: string;
  userId: string;
}) {
  const signals: UserSignal[] = [];
  const cache = new TaskEntityCache();
  const socket = {
    readyState: 1,
    send(data: string) {
      const signal = parseUserSignalJson(data);
      if (!signal) throw new Error("invalid user signal");
      signals.push(signal);
      // Same entity/card ingress as the user UI event provider. A cold
      // creation frame can request a heal; the complete card also installs it.
      if (signal.type === "TaskEntityChanged") cache.applyFrame(signal);
      if (signal.type === "taskCardChanged") cache.apply(signal.taskId, signal.card);
    },
  };
  registerUserSubscriber(identity, socket as never as WebSocket);
  return { signals, cache };
}

async function expectCloneCreation(
  db: TestDb,
  signals: readonly UserSignal[],
  clone: { id: string; projectId: string; cardChangeSeq: number | null },
) {
  const frames = signals.filter(
    (signal) => signal.type === "TaskEntityChanged" && signal.taskId === clone.id,
  );
  const owner = must(
    (await db.select().from(tasks).where(eq(tasks.id, clone.id)))[0],
    "clone owner",
  );
  expect(
    await db
      .select({ userId: taskParticipants.userId, role: taskParticipants.role })
      .from(taskParticipants)
      .where(eq(taskParticipants.taskId, clone.id)),
  ).toEqual([{ userId: owner.createdBy, role: "owner" }]);
  if (owner.cardChangeSeq == null) throw new Error("Clone lacks committed card version");
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({
    fromVersion: null,
    toVersion: owner.cardChangeSeq,
    entity: {
      id: clone.id,
      projectId: clone.projectId,
      phase: "setup",
      cycle: 1,
      participantUserIds: [owner.createdBy],
    },
  });
  expect(signals.filter((signal) => signal.type === "taskListChanged")).toEqual([
    { type: "taskListChanged", projectId: clone.projectId },
  ]);
  expect(signals.filter((signal) => signal.type === "taskCardChanged")).toHaveLength(1);
  expect(
    await db.select().from(taskCardChanges).where(eq(taskCardChanges.taskId, clone.id)),
  ).toHaveLength(1);
}

describe("task.duplicate", () => {
  let testDir: string;

  beforeEach(() => {
    resetUserHubForTests();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-task-duplicate-"));
    process.env.UPLOADS_DIR = testDir;
    resetServerEnvCache();
  });

  afterEach(() => {
    resetUserHubForTests();
    vi.restoreAllMocks();
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true });
    }
    delete process.env.UPLOADS_DIR;
    resetServerEnvCache();
  });

  it("publishes ordinary create/createQuick once and the draft replay not at all", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const observed = observeClonePublications(s);
      observed.cache.hydrate("open-list", "list", { projectId: s.projectId }, []);
      const caller = makeCaller(db, s.userId, s.accountId);
      const ordinary = await caller.create({
        projectId: s.projectId,
        workflowId: s.workflowId,
        slug: "ordinary-create",
        title: "Ordinary",
        content: "Final task text",
      });
      await expectCloneCreation(db, observed.signals, ordinary);
      expect(observed.cache.materialize("open-list")).toEqual([
        expect.objectContaining({ id: ordinary.id }),
      ]);
      observed.signals.length = 0;
      const request = {
        projectId: s.projectId,
        workflowId: s.workflowId,
        brief: "Quick task",
        draftId: crypto.randomUUID(),
      };
      const quick = await caller.createQuick(request);
      await expectCloneCreation(db, observed.signals, quick);
      observed.signals.length = 0;
      expect((await caller.createQuick(request)).id).toBe(quick.id);
      expect(observed.signals).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("quick-creates a collab without plan approval unless the caller asks for it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db
        .update(workflows)
        .set({ isCollabWorkflow: true })
        .where(eq(workflows.id, s.workflowId));
      const caller = makeCaller(db, s.userId, s.accountId);
      const base = { projectId: s.projectId, workflowId: s.workflowId, kind: "collab" as const };
      const omitted = await caller.createQuick({ ...base, brief: "Default collab" });
      const optedIn = await caller.createQuick({
        ...base,
        brief: "Moved collab",
        requirePlanApproval: true,
      });
      const rows = await db
        .select({
          id: tasks.id,
          approval: tasks.requirePlanApproval,
          policy: tasks.executionPolicy,
        })
        .from(tasks)
        .where(eq(tasks.projectId, s.projectId));
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(omitted.id)).toMatchObject({
        approval: false,
        policy: { startMode: "direct", planApproval: false },
      });
      expect(byId.get(optedIn.id)).toMatchObject({
        approval: true,
        policy: { startMode: "plan", planApproval: true, retention: "conversation" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("captures final creation owners and collapses one project's publications across savepoints", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const observed = observeClonePublications(s);
      const input = {
        sourceTaskId: s.taskId,
        actorUserId: s.userId,
        auditAgentId: null,
        ingress: "mcp_agent" as const,
      };
      let discardedId = "";
      const created = await db.transaction(async (tx) => {
        await expect(
          tx.transaction(async (nested) => {
            const discarded = await executeInteractiveTaskClone(nested as never as TestDb, {
              ...input,
              commandId: ulid(),
            });
            discardedId = discarded.id;
            throw new Error("discard creation");
          }),
        ).rejects.toThrow("discard creation");
        const first = await executeInteractiveTaskClone(tx as never as TestDb, {
          ...input,
          commandId: ulid(),
        });
        const second = await executeInteractiveTaskClone(tx as never as TestDb, {
          ...input,
          commandId: ulid(),
        });
        await tx.update(tasks).set({ title: "Final owner title" }).where(eq(tasks.id, first.id));
        expect(observed.signals).toEqual([]);
        return [first, second];
      });
      expect(observed.signals.filter((signal) => signal.type === "taskListChanged")).toEqual([
        { type: "taskListChanged", projectId: s.projectId },
      ]);
      for (const task of created) {
        expect(
          observed.signals.filter(
            (signal) => signal.type === "TaskEntityChanged" && signal.taskId === task.id,
          ),
        ).toHaveLength(1);
        expect(
          observed.signals.filter(
            (signal) => signal.type === "taskCardChanged" && signal.taskId === task.id,
          ),
        ).toHaveLength(1);
      }
      const first = must(created[0], "first task");
      const [committedFirst] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, first.id));
      if (committedFirst?.version == null)
        throw new Error("Created task lacks committed card version");
      expect(
        observed.signals.find(
          (signal) => signal.type === "TaskEntityChanged" && signal.taskId === first.id,
        ),
      ).toMatchObject({
        entity: { title: "Final owner title" },
        toVersion: committedFirst.version,
      });
      expect(await db.select().from(tasks).where(eq(tasks.id, discardedId))).toEqual([]);
      expect(
        await db.select().from(taskParticipants).where(eq(taskParticipants.taskId, discardedId)),
      ).toEqual([]);
      expect(
        observed.signals.some(
          (signal) =>
            (signal.type === "TaskEntityChanged" || signal.type === "taskCardChanged") &&
            signal.taskId === discardedId,
        ),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("publishes nothing when ordinary create rolls back after final capture", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const observed = observeClonePublications(s);
      const boundary = productionTaskEntityMutationBoundary(db);
      const capture = boundary.captureCommittedBatchInTransaction.bind(boundary);
      vi.spyOn(boundary, "captureCommittedBatchInTransaction").mockImplementationOnce(
        async (...args) => {
          await capture(...args);
          throw new Error("ordinary rollback");
        },
      );
      await expect(
        makeCaller(db, s.userId, s.accountId).create({
          projectId: s.projectId,
          slug: "ordinary-rollback",
          title: "Rollback",
          content: "Do not publish",
        }),
      ).rejects.toThrow("ordinary rollback");
      expect(observed.signals).toEqual([]);
      expect(await db.select().from(tasks).where(eq(tasks.slug, "ordinary-rollback"))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("copies attachments to the new task and rewrites references", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);

      // Source attachment on disk + row scoped to the source task.
      const uploadId = crypto.randomUUID();
      const uploadDir = path.join(testDir, uploadId);
      fs.mkdirSync(uploadDir, { recursive: true });
      const storedPath = path.join(uploadDir, "diagram.png");
      fs.writeFileSync(storedPath, "PNG-BYTES");

      await db.insert(uploads).values({
        id: uploadId,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "diagram.png",
        storedPath,
        sizeBytes: 9,
        mimeType: "image/png",
      });

      // Source task references the attachment in its content (full-copy path).
      await db
        .update(tasks)
        .set({
          brief: "",
          title: "Source task",
          autoStartRequestedAt: new Date(),
          content: `See [diagram](upload://${uploadId}) for details.`,
        })
        .where(eq(tasks.id, s.taskId));

      const observed = observeClonePublications(s);
      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      await expectCloneCreation(db, observed.signals, newTask);
      expect(newTask.id).not.toBe(s.taskId);
      expect(newTask.relatedTaskId).toBe(s.taskId);
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, newTask.id)))[0]?.autoStartRequestedAt,
      ).toBeNull();

      // New upload row scoped to the new task.
      const newRows = await db.select().from(uploads).where(eq(uploads.taskId, newTask.id));
      expect(newRows).toHaveLength(1);
      const copied = must(newRows[0], "new upload row");
      expect(copied.id).not.toBe(uploadId);
      expect(copied.filename).toBe("diagram.png");
      expect(copied.mimeType).toBe("image/png");
      expect(copied.draftId).toBeNull();

      // File copied on disk with the new id.
      expect(copied.storedPath).toBeNull();
      expect(copied.blobId).toBeTruthy();
      expect(await readUploadText(db, copied)).toBe("PNG-BYTES");

      // Content rewritten to reference the new id, not the old.
      expect(newTask.content).toContain(`upload://${copied.id}`);
      expect(newTask.content).not.toContain(uploadId);

      // Source task + upload untouched.
      const srcUploads = await db.select().from(uploads).where(eq(uploads.taskId, s.taskId));
      expect(srcUploads).toHaveLength(1);
      expect(must(srcUploads[0], "source upload row").id).toBe(uploadId);
      expect(fs.existsSync(storedPath)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("duplicates a brief-only quick task, copying brief attachments", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);

      const uploadId = crypto.randomUUID();
      const uploadDir = path.join(testDir, uploadId);
      fs.mkdirSync(uploadDir, { recursive: true });
      const storedPath = path.join(uploadDir, "spec.pdf");
      fs.writeFileSync(storedPath, "PDF");

      await db.insert(uploads).values({
        id: uploadId,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "spec.pdf",
        storedPath,
        sizeBytes: 3,
        mimeType: "application/pdf",
      });

      // Quick task: brief set (with attachment), content empty.
      await db
        .update(tasks)
        .set({
          brief: `Implement per [spec](upload://${uploadId}).`,
          title: "",
          content: "",
        })
        .where(eq(tasks.id, s.taskId));

      const observed = observeClonePublications(s);
      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      await expectCloneCreation(db, observed.signals, newTask);
      expect(newTask.content).toBe("");
      const newRows = await db.select().from(uploads).where(eq(uploads.taskId, newTask.id));
      expect(newRows).toHaveLength(1);
      const copied = must(newRows[0], "new upload row");
      expect(newTask.brief).toContain(`upload://${copied.id}`);
      expect(newTask.brief).not.toContain(uploadId);
      expect(await readUploadText(db, copied)).toBe("PDF");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("duplicates a task without attachments", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db
        .update(tasks)
        .set({ brief: "", title: "No attachments", content: "Just plain text." })
        .where(eq(tasks.id, s.taskId));

      const observed = observeClonePublications(s);
      observed.cache.hydrate("open-list", "list", { projectId: s.projectId }, []);
      const caller = makeCaller(db, s.userId, s.accountId);
      const request = { projectId: s.projectId, sourceTaskId: s.taskId, commandId: ulid() };
      const newTask = await caller.duplicate(request);
      expect((await caller.duplicate(request)).id).toBe(newTask.id);
      await expectCloneCreation(db, observed.signals, newTask);
      expect(observed.cache.materialize("open-list")).toEqual([
        expect.objectContaining({ id: newTask.id, title: "No attachments", phase: "setup" }),
      ]);

      expect(newTask.content).toBe("Just plain text.");
      expect(newTask.state.phase).toBe("setup");
      const newRows = await db.select().from(uploads).where(eq(uploads.taskId, newTask.id));
      expect(newRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("makes the duplicating member the sole owner without copying source participants", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const otherId = ulid();
      await db.insert(users).values({ id: otherId, name: "Other", email: `${otherId}@test.local` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: s.accountId,
        userId: otherId,
        role: "member",
        createdAt: new Date(),
      });
      await db
        .insert(taskParticipants)
        .values({ taskId: s.taskId, userId: otherId, role: "participant" });
      const request = { projectId: s.projectId, sourceTaskId: s.taskId, commandId: ulid() };
      const caller = makeCaller(db, otherId, s.accountId);
      const clone = await caller.duplicate(request);
      expect((await caller.duplicate(request)).id).toBe(clone.id);
      expect(clone.createdBy).toBe(otherId);
      expect(
        await db
          .select({ userId: taskParticipants.userId, role: taskParticipants.role })
          .from(taskParticipants)
          .where(eq(taskParticipants.taskId, clone.id)),
      ).toEqual([{ userId: otherId, role: "owner" }]);
      expect(
        await db.select().from(taskParticipants).where(eq(taskParticipants.taskId, s.taskId)),
      ).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("copies only active document grants at their consumed revision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const actor = { projectId: s.projectId, userId: s.userId };
      const document = await createDocumentAsHuman(db, actor, {
        placement: "library",
        title: "Duplicate context",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Revision one",
        rationale: "Create duplicate context.",
      });
      const granted = await grantDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      await saveDocumentAsHuman(db, actor, {
        documentId: document.id,
        version: document.version,
        title: document.title,
        kind: document.kind,
        body: "# Revision two",
        rationale: "Leave the grant sticky at revision one.",
      });
      const revokedDocument = await createDocumentAsHuman(db, actor, {
        placement: "library",
        title: "Revoked context",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Revoked",
        rationale: "Create revoked duplicate context.",
      });
      await grantDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: revokedDocument.id,
        revisionId: revokedDocument.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      await revokeDocumentAttachmentAsHuman(db, actor, {
        taskId: s.taskId,
        documentId: revokedDocument.id,
      });

      const observed = observeClonePublications(s);
      const duplicate = await makeCaller(db, s.userId, s.accountId).duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });
      await expectCloneCreation(db, observed.signals, duplicate);
      const frame = observed.signals
        .filter((signal) => signal.type === "TaskEntityChanged")
        .find((signal) => signal.taskId === duplicate.id);
      expect(frame?.lazySlices).toContain("documents");
      const rows = await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.taskId, duplicate.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        documentId: document.id,
        taskId: duplicate.id,
        consumedRevisionId: document.revision.id,
        role: "dependency",
        agentAccess: "edit",
        grantedByUserId: s.userId,
        revokedAt: null,
      });
      expect(rows[0]?.id).not.toBe(granted.attachment.id);
      const changeEvents = await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, duplicate.id),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        );
      expect(changeEvents).toHaveLength(1);
      expect(changeEvents[0]?.payload).toMatchObject({
        type: "TaskDocumentAttachmentChanged",
        operation: "grant",
        attachmentId: rows[0]?.id,
        previousRevisionRef: null,
        nextRevisionRef: document.resultRef,
        source: "interactive_duplicate",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes nothing when the duplicate transaction rolls back after frame capture", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const observed = observeClonePublications(s);
      const journal = await db.select().from(taskCardChanges);
      const boundary = productionTaskEntityMutationBoundary(db);
      const capture = boundary.captureCommittedBatchInTransaction.bind(boundary);
      vi.spyOn(boundary, "captureCommittedBatchInTransaction").mockImplementationOnce(
        async (...args) => {
          await capture(...args);
          throw new Error("rollback captured clone");
        },
      );
      await expect(
        makeCaller(db, s.userId, s.accountId).duplicate({
          projectId: s.projectId,
          sourceTaskId: s.taskId,
        }),
      ).rejects.toThrow("rollback captured clone");
      expect(observed.signals).toEqual([]);
      expect(await db.select().from(tasks).where(eq(tasks.relatedTaskId, s.taskId))).toEqual([]);
      expect(await db.select().from(taskCardChanges)).toEqual(journal);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defers clone publication through savepoints until the outer commit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const observed = observeClonePublications(s);
      const journal = await db.select().from(taskCardChanges);
      const input = {
        sourceTaskId: s.taskId,
        actorUserId: s.userId,
        auditAgentId: null,
        commandId: ulid(),
        ingress: "mcp_agent" as const,
      };
      await expect(
        db.transaction(async (tx) => {
          await executeInteractiveTaskClone(tx as never as TestDb, input);
          expect(observed.signals).toEqual([]);
          throw new Error("outer rollback");
        }),
      ).rejects.toThrow("outer rollback");
      expect(observed.signals).toEqual([]);
      expect(await db.select().from(tasks).where(eq(tasks.relatedTaskId, s.taskId))).toEqual([]);
      expect(await db.select().from(taskCardChanges)).toEqual(journal);
      const clone = await db.transaction(async (tx) => {
        const row = await executeInteractiveTaskClone(tx as never as TestDb, input);
        expect(observed.signals).toEqual([]);
        return row;
      });
      await expectCloneCreation(db, observed.signals, clone);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not commit a clone or leave per-upload staging when source copy fails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const uploadId = crypto.randomUUID();
      const missingPath = path.join(testDir, "missing", "gone.txt");
      await db.insert(uploads).values({
        id: uploadId,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "gone.txt",
        storedPath: missingPath,
        sizeBytes: 4,
        mimeType: "text/plain",
      });
      await db
        .update(tasks)
        .set({
          brief: "",
          title: "Missing attachment",
          content: `[gone](upload://${uploadId})`,
        })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      await expect(
        caller.duplicate({ projectId: s.projectId, sourceTaskId: s.taskId }),
      ).rejects.toThrow();

      expect(await db.select().from(tasks).where(eq(tasks.relatedTaskId, s.taskId))).toHaveLength(
        0,
      );
      const stagingRoot = path.join(testDir, ".clone-staging");
      expect(fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot) : []).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a committed blob attachment readable and recovers one clone on retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const uploadId = crypto.randomUUID();
      const sourceDir = path.join(testDir, uploadId);
      fs.mkdirSync(sourceDir, { recursive: true });
      const sourcePath = path.join(sourceDir, "durable.txt");
      fs.writeFileSync(sourcePath, "DURABLE");
      await db.insert(uploads).values({
        id: uploadId,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "durable.txt",
        storedPath: sourcePath,
        sizeBytes: 7,
        mimeType: "text/plain",
      });
      await db
        .update(tasks)
        .set({ brief: "", title: "Durable clone", content: `[file](upload://${uploadId})` })
        .where(eq(tasks.id, s.taskId));

      const observed = observeClonePublications(s);
      const commandId = "interactive-clone-durable-replay";
      await expect(
        executeInteractiveTaskClone(db, {
          sourceTaskId: s.taskId,
          actorUserId: s.userId,
          auditAgentId: null,
          commandId,
          ingress: "browser",
          afterCommitBeforeFinalize: () => {
            throw new Error("injected crash after clone commit");
          },
        }),
      ).rejects.toThrow("injected crash");

      const afterCrash = await db.select().from(tasks).where(eq(tasks.relatedTaskId, s.taskId));
      expect(afterCrash).toHaveLength(1);
      const clone = must(afterCrash[0], "clone");
      const [staged] = await db.select().from(uploads).where(eq(uploads.taskId, clone.id));
      expect(staged?.storedPath).toBeNull();
      expect(staged?.blobId).toBeTruthy();
      expect(staged && (await readUploadText(db, staged))).toBe("DURABLE");

      // The browser did not receive the first response, so its tRPC retry uses
      // the same command id and must recover the committed task and its
      // canonical initial transition without creating another event.
      const recovered = await makeCaller(db, s.userId, s.accountId).duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
        commandId,
      });
      expect(recovered.id).toBe(clone.id);
      await expectCloneCreation(db, observed.signals, clone);
      expect(await db.select().from(tasks).where(eq(tasks.relatedTaskId, s.taskId))).toHaveLength(
        1,
      );
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, recovered.id), eq(events.eventType, "UserCreateTask"))),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, recovered.id), eq(events.eventType, "TaskCreated"))),
      ).toHaveLength(1);
      const [finalized] = await db.select().from(uploads).where(eq(uploads.taskId, recovered.id));
      expect(finalized?.blobId).toBe(staged?.blobId);
      expect(finalized && (await readUploadText(db, finalized))).toBe("DURABLE");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("copies baseBranch and workerAgentOverrides to the duplicate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const overrides = {
        [s.coordinatorRoleId]: { type: "claude", model: "opus", effort: "high" },
      } as const;
      await db
        .update(tasks)
        .set({
          brief: "",
          title: "With setup fields",
          content: "Do the work",
          baseBranch: "release/1.2",
          workerAgentOverrides: overrides,
        })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      expect(newTask.baseBranch).toBe("release/1.2");
      expect(newTask.workerAgentOverrides).toEqual(overrides);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries null baseBranch / overrides through duplication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db
        .update(tasks)
        .set({
          brief: "",
          title: "Defaults",
          content: "Do the work",
          baseBranch: null,
          workerAgentOverrides: null,
        })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      expect(newTask.baseBranch).toBeNull();
      expect(newTask.workerAgentOverrides).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects duplicating a task that hasn't been set up", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db
        .update(tasks)
        .set({ brief: "", title: "", content: "" })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      await expect(
        caller.duplicate({ projectId: s.projectId, sourceTaskId: s.taskId }),
      ).rejects.toThrow("hasn't been set up");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("copies only attachments referenced in the copied field", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);

      const referencedId = crypto.randomUUID();
      const orphanId = crypto.randomUUID();
      for (const [id, name] of [
        [referencedId, "used.txt"],
        [orphanId, "unused.txt"],
      ] as const) {
        const dir = path.join(testDir, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), name);
        await db.insert(uploads).values({
          id,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: name,
          storedPath: path.join(dir, name),
          sizeBytes: name.length,
          mimeType: "text/plain",
        });
      }

      await db
        .update(tasks)
        .set({
          brief: "",
          title: "Partial",
          content: `Only [this](upload://${referencedId}) is referenced.`,
        })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      const newRows = await db.select().from(uploads).where(eq(uploads.taskId, newTask.id));
      expect(newRows).toHaveLength(1);
      expect(must(newRows[0], "new upload row").filename).toBe("used.txt");

      // Orphan upload stays only on the source task.
      const orphan = await db
        .select()
        .from(uploads)
        .where(and(eq(uploads.id, orphanId), eq(uploads.taskId, s.taskId)));
      expect(orphan).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("copies and rewrites bare and titled upload refs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);

      const titledId = crypto.randomUUID();
      const bareId = crypto.randomUUID();
      for (const [id, name] of [
        [titledId, "spec.pdf"],
        [bareId, "log.txt"],
      ] as const) {
        const dir = path.join(testDir, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), name);
        await db.insert(uploads).values({
          id,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: name,
          storedPath: path.join(dir, name),
          sizeBytes: name.length,
          mimeType: "text/plain",
        });
      }

      await db
        .update(tasks)
        .set({
          brief: "",
          title: "Forms",
          content: `Read [spec](upload://${titledId} "spec.pdf") and upload://${bareId}.`,
        })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      const newRows = await db.select().from(uploads).where(eq(uploads.taskId, newTask.id));
      const byName = new Map(newRows.map((row) => [row.filename, row.id]));
      const newTitled = must(byName.get("spec.pdf"), "copied titled upload");
      const newBare = must(byName.get("log.txt"), "copied bare upload");
      expect(newTask.content).toBe(
        `Read [spec](upload://${newTitled} "spec.pdf") and upload://${newBare}.`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /* ——— kind travels with workflowId (the goal pairing) ——— */

  it("duplicating a goal task yields a goal task on the same goal workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);

      // Point the source at a goal workflow and promote it to kind='goal',
      // brief-as-seed (title/content empty) — the shape createQuick produces.
      const goalWorkflowId = ulid();
      await db.insert(workflows).values({
        id: goalWorkflowId,
        projectId: s.projectId,
        name: "GW",
        coordinatorRoleId: s.coordinatorRoleId,
        isGoalWorkflow: true,
      });
      await updateTaskPolicy(db, s.taskId, {
        kind: "goal",
        workflowId: goalWorkflowId,
        title: "",
        content: "",
        brief: "Ship the thing",
        goalChildValidationEffort: { [s.workflowId]: "full" },
      });

      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      // kind copied alongside workflowId — without it the duplicate would be a
      // kind='regular' task bound to a goal workflow.
      expect(newTask.kind).toBe("goal");
      expect(newTask.workflowId).toBe(goalWorkflowId);
      expect(newTask.brief).toBe("Ship the thing");
      expect(newTask.goalChildValidationEffort).toEqual({ [s.workflowId]: "full" });
      expect(newTask.state.phase).toBe("setup");
      // Goal wiring is provisioned at startTask, never copied.
      expect(newTask).not.toHaveProperty("queueId");
      expect(newTask.goalTaskId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to duplicate a Code task when nothing can clone the repository", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db.delete(secrets).where(eq(secrets.scopeId, s.projectId));
      const caller = makeCaller(db, s.userId, s.accountId);
      await expect(
        caller.duplicate({ projectId: s.projectId, sourceTaskId: s.taskId }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: NO_CREDENTIAL_MESSAGE });
      expect(await db.select().from(tasks).where(eq(tasks.projectId, s.projectId))).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to duplicate the manager task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      // The manager task is a per-user singleton (tasks_manager_per_user_uidx),
      // so copying `kind` off one would either trip that index or mint a bogus
      // second manager.
      await updateTaskPolicy(db, s.taskId, {
        kind: "manager",
        brief: "",
        title: "Manager",
        content: "Project manager",
      });

      const caller = makeCaller(db, s.userId, s.accountId);
      await expect(
        caller.duplicate({ projectId: s.projectId, sourceTaskId: s.taskId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("duplicating a regular task keeps kind='regular'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await db
        .update(tasks)
        .set({ brief: "", title: "Regular", content: "Do the work" })
        .where(eq(tasks.id, s.taskId));

      const caller = makeCaller(db, s.userId, s.accountId);
      const newTask = await caller.duplicate({
        projectId: s.projectId,
        sourceTaskId: s.taskId,
      });

      expect(newTask.kind).toBe("regular");
      expect(newTask.workflowId).toBe(s.workflowId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
