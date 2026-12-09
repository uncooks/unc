import { reclaimStoredFiles } from "../helpers/upload-storage";
import { resetServerEnvCache } from "@/env/server";
import os from "node:os";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { eq } from "drizzle-orm";
import {
  accounts,
  documentRevisions,
  members,
  projects,
  tasks,
  uploads,
  users,
} from "@/server/db/schema";
import { seedCoreProviderUpload } from "../helpers/slack";
import type { AppDb } from "@/server/db/client";
import { ulid } from "ulid";
import { uploadRouter } from "@/server/trpc/routers/upload";
import { taskRouter } from "@/server/trpc/routers/task";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

function taskActionsContext(db: AppDb, userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test-action-envelope",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: `${userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describe("uploadRouter", () => {
  let testDir: string;

  beforeEach(() => {
    // Create a temporary directory for test uploads
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-upload-router-"));
    process.env.UPLOADS_DIR = testDir;
    resetServerEnvCache();
  });

  afterEach(() => {
    // Clean up test uploads directory
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true });
    }
    delete process.env.UPLOADS_DIR;
    resetServerEnvCache();
  });

  it("viewer scopes metadata to membership and keeps unsafe previews download-only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const caller = uploadRouter.createCaller(taskActionsContext(db, s.userId, s.accountId));
      const outsider = uploadRouter.createCaller(taskActionsContext(db, "outsider", s.accountId));
      for (const [filename, mimeType, type] of [
        ["image.png", "image/png", "screenshot"],
        ["notes.md", "text/markdown", "markdown"],
        ["changes.patch", "text/plain", "diff"],
        ["script.html", "text/html", "file"],
        ["image.svg", "image/svg+xml", "file"],
        ["binary.bin", "application/octet-stream", "file"],
      ] as const) {
        const id = crypto.randomUUID();
        await db.insert(uploads).values({
          id,
          projectId: s.projectId,
          taskId: s.taskId,
          filename,
          mimeType,
          sizeBytes: 10,
          storedPath: "/tmp/viewer",
          uploadedBy: s.userId,
        });
        expect(await caller.viewer({ id })).toMatchObject({
          id,
          filename,
          type,
          taskId: s.taskId,
          projectId: s.projectId,
        });
        await expect(outsider.viewer({ id })).rejects.toThrow("Upload not found");
      }
      await expect(caller.viewer({ id: "missing" })).rejects.toThrow("Upload not found");
      const id = crypto.randomUUID();
      await db.insert(uploads).values({
        id,
        projectId: s.projectId,
        draftId: "draft-viewer",
        filename: "draft.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        storedPath: "/tmp/draft",
        uploadedBy: s.userId,
      });
      expect(await caller.viewer({ id })).toMatchObject({ type: "text", taskId: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hides another user's manager-task uploads from list and delete, and fences deletion", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const teammateId = ulid();
      await db
        .insert(users)
        .values({ id: teammateId, name: "mate", email: `${teammateId}@t.local` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: s.accountId,
        userId: teammateId,
        role: "member",
        createdAt: new Date(),
      });
      const creator = uploadRouter.createCaller(taskActionsContext(db, s.userId, s.accountId));
      const teammate = uploadRouter.createCaller(taskActionsContext(db, teammateId, s.accountId));
      const insert = async (filename: string) => {
        const id = crypto.randomUUID();
        await db.insert(uploads).values({
          id,
          projectId: s.projectId,
          taskId: s.taskId,
          filename,
          mimeType: "text/plain",
          sizeBytes: 1,
          storedPath: "/tmp/manager-upload",
          uploadedBy: s.userId,
        });
        return id;
      };
      const secret = await insert("secret.png");
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, s.taskId));

      const listInput = { projectId: s.projectId, taskId: s.taskId };
      expect(await teammate.list(listInput)).toEqual([]);
      expect((await creator.list(listInput)).map((row) => row.filename)).toEqual(["secret.png"]);
      // Produced and handed-off files stay project-visible.
      expect(await teammate.viewer({ id: secret })).toMatchObject({ id: secret });
      await expect(teammate.delete({ id: secret })).rejects.toThrow("Upload not found");
      expect(await db.select().from(uploads).where(eq(uploads.id, secret))).toHaveLength(1);
      expect(await creator.delete({ id: secret })).toEqual({ ok: true });

      const doomed = await insert("doomed.txt");
      const provider = await seedCoreProviderUpload(db, s);
      await db
        .update(accounts)
        .set({ deletionStartedAt: new Date() })
        .where(eq(accounts.id, s.accountId));
      await expect(creator.viewer({ id: doomed })).rejects.toThrow("Upload not found");
      await expect(creator.delete({ id: doomed })).rejects.toThrow("Upload not found");
      await expect(creator.delete({ id: provider.upload.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await db.select().from(uploads).where(eq(uploads.id, doomed))).toHaveLength(1);
      await db
        .update(accounts)
        .set({ deletionStartedAt: null })
        .where(eq(accounts.id, s.accountId));
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, s.projectId));
      await expect(creator.delete({ id: doomed })).rejects.toThrow("Upload not found");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("list with taskId", () => {
    it("returns rows in createdAt order", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);

        // Insert uploads at different times
        const id1 = crypto.randomUUID();
        const id2 = crypto.randomUUID();
        const id3 = crypto.randomUUID();
        const now = new Date();

        await db.insert(uploads).values([
          {
            id: id1,
            projectId: s.projectId,
            taskId: s.taskId,
            uploadedBy: s.userId,
            filename: "file1.txt",
            storedPath: "/tmp/f1.txt",
            sizeBytes: 100,
            mimeType: "text/plain",
            createdAt: new Date(now.getTime() - 2000), // 2s ago
          },
          {
            id: id2,
            projectId: s.projectId,
            taskId: s.taskId,
            uploadedBy: s.userId,
            filename: "file2.txt",
            storedPath: "/tmp/f2.txt",
            sizeBytes: 200,
            mimeType: "text/plain",
            createdAt: new Date(now.getTime() - 1000), // 1s ago
          },
          {
            id: id3,
            projectId: s.projectId,
            taskId: s.taskId,
            uploadedBy: s.userId,
            filename: "file3.txt",
            storedPath: "/tmp/f3.txt",
            sizeBytes: 300,
            mimeType: "text/plain",
            createdAt: now,
          },
          {
            // A setup save removed its last pill: readable, never listed.
            id: crypto.randomUUID(),
            projectId: s.projectId,
            taskId: s.taskId,
            uploadedBy: s.userId,
            filename: "detached.txt",
            storedPath: "/tmp/detached.txt",
            sizeBytes: 50,
            mimeType: "text/plain",
            createdAt: now,
            detachedAt: now,
          },
        ]);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = uploadRouter.createCaller(ctx);
        const results = await caller.list({
          projectId: s.projectId,
          taskId: s.taskId,
        });

        expect(results).toHaveLength(3);
        expect(results[0]?.id).toBe(id1);
        expect(results[1]?.id).toBe(id2);
        expect(results[2]?.id).toBe(id3);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("requires exactly one of taskId/draftId", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = uploadRouter.createCaller(ctx);

        // Neither taskId nor draftId
        await expect(
          caller.list({
            projectId: s.projectId,
          }),
        ).rejects.toThrow("Exactly one of taskId or draftId is required");

        // Both taskId and draftId
        await expect(
          caller.list({
            projectId: s.projectId,
            taskId: s.taskId,
            draftId: crypto.randomUUID(),
          }),
        ).rejects.toThrow("Exactly one of taskId or draftId is required");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("list with draftId", () => {
    it("returns draft rows scoped correctly", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const draftId = crypto.randomUUID();
        const id1 = crypto.randomUUID();
        const id2 = crypto.randomUUID();

        await db.insert(uploads).values([
          {
            id: id1,
            projectId: s.projectId,
            draftId,
            uploadedBy: s.userId,
            filename: "draft1.txt",
            storedPath: "/tmp/d1.txt",
            sizeBytes: 100,
            mimeType: "text/plain",
          },
          {
            id: id2,
            projectId: s.projectId,
            draftId,
            uploadedBy: s.userId,
            filename: "draft2.txt",
            storedPath: "/tmp/d2.txt",
            sizeBytes: 200,
            mimeType: "text/plain",
          },
        ]);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = uploadRouter.createCaller(ctx);
        const results = await caller.list({
          projectId: s.projectId,
          draftId,
        });

        expect(results).toHaveLength(2);
        expect(results.map((r) => r.id).sort()).toEqual([id1, id2].sort());
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("delete", () => {
    it("removes row and deletes file from disk", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const uploadId = crypto.randomUUID();

        // Create a test file
        const uploadDir = path.join(testDir, uploadId);
        fs.mkdirSync(uploadDir, { recursive: true });
        const filePath = path.join(uploadDir, "test.txt");
        fs.writeFileSync(filePath, "test content");

        await db.insert(uploads).values({
          id: uploadId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "test.txt",
          storedPath: filePath,
          sizeBytes: 12,
          mimeType: "text/plain",
        });

        expect(fs.existsSync(filePath)).toBe(true);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = uploadRouter.createCaller(ctx);
        const result = await caller.delete({ id: uploadId });
        expect(result.ok).toBe(true);

        expect(fs.existsSync(filePath)).toBe(true);
        await reclaimStoredFiles(db);
        expect(fs.existsSync(filePath)).toBe(false);

        // Verify row is deleted
        const rows = await db.select().from(uploads).where(eq(uploads.id, uploadId));
        expect(rows).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("forbids non-uploader non-member", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const uploadId = crypto.randomUUID();

        const otherUserId = crypto.randomUUID();

        await db.insert(uploads).values({
          id: uploadId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "test.txt",
          storedPath: "/tmp/test.txt",
          sizeBytes: 12,
          mimeType: "text/plain",
        });

        // Try to delete as a different user not in the account
        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: otherUserId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: otherUserId,
              name: "other",
              email: "other@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = uploadRouter.createCaller(ctx);
        await expect(caller.delete({ id: uploadId })).rejects.toThrow("Upload not found");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("deletes an upload despite a historical document citation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const uploadId = crypto.randomUUID();
        const filePath = path.join(testDir, uploadId, "spec.txt");
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, "spec");
        await db.insert(uploads).values({
          id: uploadId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "spec.txt",
          storedPath: filePath,
          sizeBytes: 4,
          mimeType: "text/plain",
        });
        const doc = await createDocumentAsHuman(
          db,
          { projectId: s.projectId, userId: s.userId },
          {
            placement: "task",
            taskId: s.taskId,
            title: "Cites the upload",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "Historical fixture",
            rationale: "Upload delete guard coverage.",
          },
        );
        await db
          .update(documentRevisions)
          .set({ canonicalMarkdown: `upload://${uploadId}` })
          .where(eq(documentRevisions.id, doc.revision.id));
        const caller = uploadRouter.createCaller({
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        });

        await expect(caller.delete({ id: uploadId })).resolves.toEqual({ ok: true });
        expect(await db.select().from(uploads).where(eq(uploads.id, uploadId))).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("task.createQuick with draftId", () => {
    it("promotes draft uploads to the new task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const draftId = crypto.randomUUID();
        const uploadId = crypto.randomUUID();

        // Pre-insert a draft upload
        await db.insert(uploads).values({
          id: uploadId,
          projectId: s.projectId,
          draftId,
          uploadedBy: s.userId,
          filename: "draft.txt",
          storedPath: "/tmp/draft.txt",
          sizeBytes: 100,
          mimeType: "text/plain",
        });

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskRouter.createCaller(ctx);
        const newTask = await caller.createQuick({
          projectId: s.projectId,
          brief: `New task with [draft.txt](upload://${uploadId})`,
          workflowId: s.workflowId,
          draftId,
        });

        expect(newTask.id).toBeDefined();

        // Verify the upload was promoted to the task
        const rows = await db.select().from(uploads).where(eq(uploads.id, uploadId));
        expect(rows).toHaveLength(1);
        expect(rows[0]?.taskId).toBe(newTask.id);
        expect(rows[0]?.draftId).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves other drafts untouched", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const draftId1 = crypto.randomUUID();
        const draftId2 = crypto.randomUUID();
        const uploadId1 = crypto.randomUUID();
        const uploadId2 = crypto.randomUUID();

        // Insert two draft uploads
        await db.insert(uploads).values([
          {
            id: uploadId1,
            projectId: s.projectId,
            draftId: draftId1,
            uploadedBy: s.userId,
            filename: "draft1.txt",
            storedPath: "/tmp/draft1.txt",
            sizeBytes: 100,
            mimeType: "text/plain",
          },
          {
            id: uploadId2,
            projectId: s.projectId,
            draftId: draftId2,
            uploadedBy: s.userId,
            filename: "draft2.txt",
            storedPath: "/tmp/draft2.txt",
            sizeBytes: 100,
            mimeType: "text/plain",
          },
        ]);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskRouter.createCaller(ctx);
        await caller.createQuick({
          projectId: s.projectId,
          brief: `New task [draft1.txt](upload://${uploadId1})`,
          workflowId: s.workflowId,
          draftId: draftId1,
        });

        // Verify uploadId1 was promoted
        const row1 = await db.select().from(uploads).where(eq(uploads.id, uploadId1));
        expect(row1[0]?.taskId).toBeDefined();
        expect(row1[0]?.draftId).toBeNull();

        // Verify uploadId2 remains in draftId2
        const row2 = await db.select().from(uploads).where(eq(uploads.id, uploadId2));
        expect(row2[0]?.draftId).toBe(draftId2);
        expect(row2[0]?.taskId).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("deletes draft uploads whose pill left the brief", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const draftId = crypto.randomUUID();
        const keptId = crypto.randomUUID();
        const removedId = crypto.randomUUID();
        const removedDir = path.join(testDir, removedId);
        fs.mkdirSync(removedDir, { recursive: true });
        const removedPath = path.join(removedDir, "removed.txt");
        fs.writeFileSync(removedPath, "bytes");
        await db.insert(uploads).values([
          {
            id: keptId,
            projectId: s.projectId,
            draftId,
            uploadedBy: s.userId,
            filename: "kept.txt",
            storedPath: path.join(testDir, keptId, "kept.txt"),
            sizeBytes: 5,
            mimeType: "text/plain",
          },
          {
            id: removedId,
            projectId: s.projectId,
            draftId,
            uploadedBy: s.userId,
            filename: "removed.txt",
            storedPath: removedPath,
            sizeBytes: 5,
            mimeType: "text/plain",
          },
        ]);

        const caller = taskRouter.createCaller({
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        });
        const task = await caller.createQuick({
          projectId: s.projectId,
          brief: `Keep [kept.txt](upload://${keptId})`,
          workflowId: s.workflowId,
          draftId,
        });

        const [kept] = await db.select().from(uploads).where(eq(uploads.id, keptId));
        expect(kept?.taskId).toBe(task.id);
        expect(await db.select().from(uploads).where(eq(uploads.id, removedId))).toHaveLength(0);
        expect(fs.existsSync(removedPath)).toBe(true);
        await reclaimStoredFiles(db);
        expect(fs.existsSync(removedPath)).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("sweeps drafts older than 24h", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const draftId = crypto.randomUUID();
        const staleUploadId = crypto.randomUUID();

        // Create a test file for the stale upload
        const uploadDir = path.join(testDir, staleUploadId);
        fs.mkdirSync(uploadDir, { recursive: true });
        const staleFilePath = path.join(uploadDir, "stale.txt");
        fs.writeFileSync(staleFilePath, "stale content");

        // Insert an old draft upload (> 24h)
        const cutoffTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
        await db.insert(uploads).values({
          id: staleUploadId,
          projectId: s.projectId,
          draftId: crypto.randomUUID(),
          uploadedBy: s.userId,
          filename: "stale.txt",
          storedPath: staleFilePath,
          sizeBytes: 100,
          mimeType: "text/plain",
          createdAt: cutoffTime,
        });

        expect(fs.existsSync(staleFilePath)).toBe(true);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskRouter.createCaller(ctx);
        await caller.createQuick({
          projectId: s.projectId,
          brief: "New task triggers sweep",
          workflowId: s.workflowId,
          draftId,
        });

        // Verify stale row is deleted
        const rows = await db.select().from(uploads).where(eq(uploads.id, staleUploadId));
        expect(rows).toHaveLength(0);

        expect(fs.existsSync(staleFilePath)).toBe(true);
        await reclaimStoredFiles(db);
        expect(fs.existsSync(staleFilePath)).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
