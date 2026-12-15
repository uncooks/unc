import {
  activeDocumentTaskAttachmentSql,
  activeTaskAttachmentSql,
} from "@/server/db/task-attachment-rows";
import { resetServerEnvCache } from "@/env/server";
import { reclaimStoredFiles, storeTestBlob, storedBlobExists } from "../helpers/upload-storage";
import os from "node:os";
import fs from "fs";
import fsPromises from "fs/promises";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";

import { formatTaskRef } from "@/lib/unc-ref";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { getAuth } from "@/server/auth/auth";
import { documentRevisions, projects, taskAttachments, tasks, uploads } from "@/server/db/schema";
import { createDocumentAsHuman } from "@/server/engine/documents";
import * as documentRefIngress from "@/server/engine/document-ref-ingress";
import { purgeDetachedTaskUploads } from "@/server/engine/upload-detach";
import { createWireframe } from "@/server/engine/wireframes";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

let fixtureNumber = 0;

async function setupFixture(db: TestDb) {
  fixtureNumber += 1;
  const suffix = String(fixtureNumber);
  const identity = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `setup-detach-${suffix}@example.com`,
    password: "password12345",
    handle: `setup-detach-${suffix}`,
    organizationHandle: `setup-detach-${suffix}`,
  });
  const host = await scaffoldTask(db, {
    accountId: identity.organizationId,
    userId: identity.userId,
    taskNumber: 1,
    taskSlug: `host-${suffix}`,
    taskStatus: "created",
    withWorker: false,
  });
  const document = await createDocumentAsHuman(
    db,
    { projectId: host.projectId, userId: identity.userId },
    {
      placement: "library",
      title: `Detach document ${suffix}`,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Body",
      rationale: "Setup detach coverage.",
    },
  );
  const ctx = await createTRPCContext(identity.headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), identity, host, document };
}

type Fixture = Awaited<ReturnType<typeof setupFixture>>;

function update(f: Fixture, fields: { brief?: string; content?: string; uploadIds?: string[] }) {
  return f.caller.task.update({ projectId: f.host.projectId, taskId: f.host.taskId, ...fields });
}

async function activeDocumentAttachments(db: TestDb, f: Fixture) {
  return db
    .select({ documentId: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.taskId, f.host.taskId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    );
}

async function insertUpload(db: TestDb, f: Fixture) {
  const id = crypto.randomUUID();
  const blobId = await storeTestBlob(db, "bytes");
  await db.insert(uploads).values({
    id,
    projectId: f.host.projectId,
    taskId: f.host.taskId,
    uploadedBy: f.identity.userId,
    filename: "file.txt",
    blobId,
    sizeBytes: 5,
    mimeType: "text/plain",
  });
  return { id, blobId, pill: `[file.txt](upload://${id})` };
}

async function detachedAt(db: TestDb, id: string) {
  const [row] = await db
    .select({ detachedAt: uploads.detachedAt })
    .from(uploads)
    .where(eq(uploads.id, id));
  return row?.detachedAt;
}

function wireframeDocument(title: string) {
  return wireframeDocumentSchema.parse({
    version: 1,
    title,
    rootId: "form",
    elements: [
      { id: "form", type: "container", parent: null, name: title, x: 0, y: 0, w: 800, h: 600 },
    ],
  });
}

describe("setup edits detach removed pills", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let dir: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-uploads-detach-"));
    vi.stubEnv("UPLOADS_DIR", dir);
    resetServerEnvCache();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    resetServerEnvCache();
    fs.rmSync(dir, { recursive: true, force: true });
    await destroyTestDatabase(pglite);
  });

  it("revokes a document whose last pill left brief and content, and regrants on undo", async () => {
    const f = await setupFixture(db);
    const pill = `[Doc](${f.document.wire})`;
    await update(f, { brief: `See ${pill}`, content: `Also ${pill}` });
    expect(await activeDocumentAttachments(db, f)).toEqual([{ documentId: f.document.id }]);

    // Still in content: stays attached.
    await update(f, { brief: "See nothing" });
    expect(await activeDocumentAttachments(db, f)).toHaveLength(1);

    // The only pill in content goes: the field saves as "" and the grant goes.
    const cleared = await update(f, { content: "" });
    expect(cleared.content).toBe("");
    expect(await activeDocumentAttachments(db, f)).toHaveLength(0);

    await update(f, { content: `Also ${pill}` });
    expect(await activeDocumentAttachments(db, f)).toEqual([{ documentId: f.document.id }]);
  });

  it.each([true, false])(
    "keeps a document after setup release when manual grant comes first: %s",
    async (manualFirst) => {
      const f = await setupFixture(db);
      const pill = `[Doc](${f.document.wire})`;
      const attach = () =>
        f.caller.document.attach({
          projectId: f.host.projectId,
          taskId: f.host.taskId,
          documentId: f.document.id,
          revisionId: f.document.revision.id,
          role: "dependency",
          agentAccess: "read",
        });
      if (manualFirst) await attach();
      await update(f, { brief: `See ${pill}` });
      if (!manualFirst) await attach();

      const [before] = await db
        .select()
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, f.host.taskId),
            eq(taskAttachments.documentId, f.document.id),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        );
      expect(before).toMatchObject({
        setup: true,
        independent: true,
        agentAccess: manualFirst ? "read" : "edit",
        role: manualFirst ? "dependency" : "reference",
        consumedRevisionId: f.document.revision.id,
      });
      await update(f, { brief: "No document in setup" });
      const [after] = await db
        .select()
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, f.host.taskId),
            eq(taskAttachments.documentId, f.document.id),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        );
      expect(after).toEqual({ ...before, setup: false });
    },
  );

  it.each(["brief", "content"] as const)(
    "does not admit an unsubmitted %s citation that becomes resolvable",
    async (field) => {
      const f = await setupFixture(db);
      const source = await scaffoldTask(db, {
        accountId: f.identity.organizationId,
        userId: f.identity.userId,
        withWorker: false,
      });
      const ref = formatTaskRef(source.projectSlug, 2);
      const otherField = field === "brief" ? "content" : "brief";
      const grants = () =>
        db
          .select({
            kind: taskAttachments.kind,
            setup: taskAttachments.setup,
            independent: taskAttachments.independent,
            source: taskAttachments.retentionSourceTaskId,
          })
          .from(taskAttachments)
          .where(
            and(
              eq(taskAttachments.taskId, f.host.taskId),
              activeTaskAttachmentSql(taskAttachments),
            ),
          );

      await update(f, { [field]: ref });
      expect(await grants()).toEqual([]);
      // The exact task number is now resolvable, but this save submits only the other field.
      await db.update(tasks).set({ number: 2 }).where(eq(tasks.id, source.taskId));
      await update(f, { [otherField]: "Unrelated change" });
      expect(await grants()).toEqual([]);

      await update(f, { [field]: ref, [otherField]: ref });
      const expected = [{ kind: "task", setup: true, independent: false, source: source.taskId }];
      expect(await grants()).toEqual(expected);
      await update(f, { [field]: "" });
      expect(await grants()).toEqual(expected);
      await update(f, { [otherField]: "" });
      expect(await grants()).toEqual([]);
    },
  );

  it.each(["> Background", "```text\nBackground"])(
    "keeps Content's setup citations independent of Brief Markdown: %s",
    async (brief) => {
      const f = await setupFixture(db);
      const source = await scaffoldTask(db, {
        accountId: f.identity.organizationId,
        userId: f.identity.userId,
        withWorker: false,
      });
      const wireframe = await createWireframe({
        db,
        actor: { kind: "human", projectId: f.host.projectId, userId: f.identity.userId },
        document: wireframeDocument("Setup layout"),
        command: { id: ulid(), requestHash: "a".repeat(64) },
        rationale: "Fixture",
      });
      const content = [
        formatTaskRef(source.projectSlug, source.taskNumber),
        f.document.wire,
        wireframe.ref,
      ].join(" ");
      const setupKinds = () =>
        db
          .select({ kind: taskAttachments.kind, independent: taskAttachments.independent })
          .from(taskAttachments)
          .where(
            and(
              eq(taskAttachments.taskId, f.host.taskId),
              eq(taskAttachments.setup, true),
              activeTaskAttachmentSql(taskAttachments),
            ),
          )
          .orderBy(taskAttachments.kind);
      const expected = ["document", "task", "wireframe"].map((kind) => ({
        kind,
        independent: false,
      }));

      await update(f, { content });
      expect(await setupKinds()).toEqual(expected);
      await update(f, { brief });
      expect(await setupKinds()).toEqual(expected);

      await update(f, { content: "" });
      expect(await setupKinds()).toEqual([]);
      await update(f, { brief, content });
      expect(await setupKinds()).toEqual(expected);
    },
  );

  it("deletes the wireframe attachment row when its pill leaves the text", async () => {
    const f = await setupFixture(db);
    const wireframe = await createWireframe({
      db,
      actor: { kind: "human", projectId: f.host.projectId, userId: f.identity.userId },
      document: wireframeDocument("Detach"),
      command: { id: ulid(), requestHash: "a".repeat(64) },
      rationale: "Fixture",
    });
    const rows = () =>
      db
        .select({ wireframeId: taskAttachments.wireframeId })
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, f.host.taskId));

    await update(f, { content: `Layout [Detach](${wireframe.ref})` });
    expect(await rows()).toEqual([{ wireframeId: wireframe.wireframeId }]);
    await update(f, { content: "Layout" });
    expect(await rows()).toHaveLength(0);
    await update(f, { content: `Layout [Detach](${wireframe.ref})` });
    expect(await rows()).toEqual([{ wireframeId: wireframe.wireframeId }]);
  });

  it("detaches removed uploads, restores them on undo, and purges the rest after setup", async () => {
    const f = await setupFixture(db);
    const inherited = await insertUpload(db, f);
    await update(f, { brief: `Brief ${inherited.pill}` });

    await update(f, { brief: "Brief" });
    expect(await detachedAt(db, inherited.id)).toBeInstanceOf(Date);
    const listed = await f.caller.upload.list({
      projectId: f.host.projectId,
      taskId: f.host.taskId,
    });
    expect(listed.map((row) => row.id)).not.toContain(inherited.id);

    // Undo + save without uploadIds still restores it.
    await update(f, { brief: `Brief ${inherited.pill}` });
    expect(await detachedAt(db, inherited.id)).toBeNull();

    // Uploaded into the editor and removed before any save: the text is
    // unchanged, the client reports its id.
    const fresh = await insertUpload(db, f);
    await update(f, { brief: `Brief ${inherited.pill}`, uploadIds: [fresh.id] });
    expect(await detachedAt(db, fresh.id)).toBeInstanceOf(Date);
    expect(await detachedAt(db, inherited.id)).toBeNull();

    await purgeDetachedTaskUploads(db, f.host.taskId);
    expect(await db.select().from(uploads).where(eq(uploads.id, fresh.id))).toHaveLength(0);
    expect(await storedBlobExists(db, fresh.blobId)).toBe(true);
    await reclaimStoredFiles(db);
    expect(await storedBlobExists(db, fresh.blobId)).toBe(false);
    expect(await storedBlobExists(db, inherited.blobId)).toBe(true);
    expect(await db.select().from(uploads).where(eq(uploads.id, inherited.id))).toHaveLength(1);
  });

  it("purges a detached upload despite a document citation", async () => {
    const f = await setupFixture(db);
    const moved = await insertUpload(db, f);
    await update(f, { brief: `Brief ${moved.pill}` });
    await update(f, { brief: "Brief" });
    expect(await detachedAt(db, moved.id)).toBeInstanceOf(Date);

    await db
      .update(documentRevisions)
      .set({ canonicalMarkdown: `# Body\n\n${moved.pill}` })
      .where(eq(documentRevisions.documentId, f.document.id));
    await purgeDetachedTaskUploads(db, f.host.taskId);

    expect(await db.select().from(uploads).where(eq(uploads.id, moved.id))).toEqual([]);
    expect(await storedBlobExists(db, moved.blobId)).toBe(true);
  });

  it("removes detached rows without local filesystem deletion", async () => {
    const f = await setupFixture(db);
    const stuck = await insertUpload(db, f);
    await update(f, { brief: "Brief", uploadIds: [stuck.id] });
    const rm = vi.spyOn(fsPromises, "rm").mockRejectedValue(new Error("denied"));
    try {
      await purgeDetachedTaskUploads(db, f.host.taskId);
      expect(rm).not.toHaveBeenCalled();
      expect(await db.select().from(uploads).where(eq(uploads.id, stuck.id))).toHaveLength(0);
      expect(await storedBlobExists(db, stuck.blobId)).toBe(true);
    } finally {
      rm.mockRestore();
    }
  });

  it("detaches an upload despite a document citation", async () => {
    const f = await setupFixture(db);
    const cited = await insertUpload(db, f);
    await db
      .update(documentRevisions)
      .set({ canonicalMarkdown: `# Body\n\n${cited.pill}` })
      .where(eq(documentRevisions.documentId, f.document.id));
    await update(f, { brief: `Brief ${cited.pill}` });
    await update(f, { brief: "Brief" });
    expect(await detachedAt(db, cited.id)).toBeInstanceOf(Date);

    // Uploads absent from brief/content and editor ownership remain untouched.
    const documentUpload = await insertUpload(db, f);
    await update(f, { brief: "Brief again" });
    expect(await detachedAt(db, documentUpload.id)).toBeNull();
  });

  it("lets a setup edit remove a citation while its source project is deleting", async () => {
    const f = await setupFixture(db);
    const source = await scaffoldTask(db, {
      accountId: f.identity.organizationId,
      userId: f.identity.userId,
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: f.identity.userId },
      {
        placement: "library",
        title: "Deleting project's document",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Body",
        rationale: "Cover setup reconciliation while project deletion drains.",
      },
    );
    await update(f, { brief: `See ${document.wire} and ${f.document.wire}.` });
    expect(await activeDocumentAttachments(db, f)).toEqual(
      expect.arrayContaining([{ documentId: document.id }, { documentId: f.document.id }]),
    );

    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, source.projectId));

    const edited = await update(f, { brief: "No document citations" });
    expect(edited.brief).toBe("No document citations");
    // Deletion owns the first row; the live project's setup grant is still revoked normally.
    expect(await activeDocumentAttachments(db, f)).toEqual([{ documentId: document.id }]);
  });

  it("revokes a cross-project document and rejects a revoke the prelock did not cover", async () => {
    const f = await setupFixture(db);
    const home = await scaffoldTask(db, {
      accountId: f.identity.organizationId,
      userId: f.identity.userId,
      taskNumber: 1,
      taskSlug: `home-${f.host.taskId}`,
      withWorker: false,
    });
    const other = await createDocumentAsHuman(
      db,
      { projectId: home.projectId, userId: f.identity.userId },
      {
        placement: "library",
        title: "Cross-project document",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "# Body",
        rationale: "Cross-project revoke coverage.",
      },
    );
    const pill = `[Other](${other.wire})`;
    await update(f, { content: `See ${pill}` });
    expect(await activeDocumentAttachments(db, f)).toEqual([{ documentId: other.id }]);
    await update(f, { content: "See nothing" });
    expect(await activeDocumentAttachments(db, f)).toHaveLength(0);

    // A concurrent edit adds the pill after this edit's prelock read the text.
    const prepare = documentRefIngress.discoverDirectHumanTaskRefsInTransaction;
    const spy = vi
      .spyOn(documentRefIngress, "discoverDirectHumanTaskRefsInTransaction")
      .mockImplementationOnce(async (tx, input) => {
        const prepared = await prepare(tx, input);
        await tx
          .update(tasks)
          .set({ content: `See ${pill}` })
          .where(eq(tasks.id, f.host.taskId));
        return prepared;
      });
    try {
      await expect(update(f, { content: "Edited" })).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      spy.mockRestore();
    }
    const [row] = await db
      .select({ content: tasks.content })
      .from(tasks)
      .where(eq(tasks.id, f.host.taskId));
    expect(row?.content).toBe("See nothing");
  });
});
