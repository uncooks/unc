import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedMcpSecrets } from "../helpers/secrets";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { formatTaskRef } from "@/lib/unc-ref";
import { getAuth } from "@/server/auth/auth";
import {
  accountIntegrations,
  documentBindings,
  documentChangelog,
  documentKinds,
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  events,
  members,
  projectIntegrations,
  slackCanvasBindingState,
  tasks,
  taskDocumentAttachments,
} from "@/server/db/schema";
import {
  loadDocumentAuthorityProjections,
  sweepReleasedDocuments,
} from "@/server/engine/documents";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { seedSlackIntegration } from "../helpers/slack";

describe("document router — protected project reads", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let project: ScaffoldResult;
  let sibling: ScaffoldResult;
  let siblingTask: { id: string; number: number; title: string };
  let foreign: ScaffoldResult;
  let caller: ReturnType<typeof appRouter.createCaller>;
  let memberCaller: ReturnType<typeof appRouter.createCaller>;
  let memberUserId: string;
  let foreignCaller: ReturnType<typeof appRouter.createCaller>;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const auth = await getAuth();
    const mine = await signUpAndCreateOrganization({
      auth,
      email: "documents-reader@example.com",
      password: "password12345",
      handle: "documents-reader",
      organizationHandle: "documents-org",
    });
    project = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId: mine.userId,
      taskNumber: 41,
    });
    sibling = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId: mine.userId,
      taskNumber: 42,
    });
    siblingTask = { id: ulid(), number: 42, title: "Sibling task" };
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: siblingTask.id,
        projectId: project.projectId,
        workflowId: project.workflowId,
        number: siblingTask.number,
        slug: "document-sibling",
        title: siblingTask.title,
        content: "Sibling document owner",
        requirePlanApproval: false,
        createdBy: mine.userId,
      }),
    );
    await seedTaskOwners(db);
    const ctx = await createTRPCContext(mine.headers);
    ctx.db = db;
    caller = appRouter.createCaller(ctx);

    const ordinaryMember = await signUpAndCreateOrganization({
      auth,
      email: "documents-member@example.com",
      password: "password12345",
      handle: "documents-member",
      organizationHandle: "documents-member-org",
    });
    await db.insert(members).values({
      id: ulid(),
      organizationId: mine.organizationId,
      userId: ordinaryMember.userId,
      role: "member",
      createdAt: new Date(),
    });
    memberUserId = ordinaryMember.userId;
    const memberCtx = await createTRPCContext(ordinaryMember.headers);
    memberCtx.db = db;
    memberCaller = appRouter.createCaller(memberCtx);

    const outsider = await signUpAndCreateOrganization({
      auth,
      email: "documents-outsider@example.com",
      password: "password12345",
      handle: "documents-outsider",
      organizationHandle: "documents-outsider-org",
    });
    foreign = await scaffoldTask(db, {
      accountId: outsider.organizationId,
      userId: outsider.userId,
      taskNumber: 51,
    });
    const foreignCtx = await createTRPCContext(outsider.headers);
    foreignCtx.db = db;
    foreignCaller = appRouter.createCaller(foreignCtx);
  });

  afterAll(async () => destroyTestDatabase(pglite));

  async function insertDocument(args: {
    id: string;
    seq: number;
    title: string;
    taskId?: string;
    projectId?: string;
    updatedAt?: Date;
    placement?: "task" | "library";
    body?: string;
    kind?: string;
  }) {
    const at = args.updatedAt ?? new Date("2026-08-09T12:00:00.000Z");
    const taskId = args.taskId ?? project.taskId;
    const projectId = args.projectId ?? project.projectId;
    const body = args.body ?? "";
    const [sourceTask] = await db
      .select({ number: tasks.number, title: tasks.title })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (!sourceTask) throw new Error(`Task fixture ${taskId} is missing`);
    const revisionId = `revision-fixture-${args.id}`;
    await insertDocumentFixtures(db, {
      id: args.id,
      projectId,
      taskId,
      placement: args.placement ?? "task",
      seq: args.seq,
      kind: args.kind ?? GENERAL_DOCUMENT_KIND_NAME,
      title: args.title,
      body,
      sourceTaskId: taskId,
      sourceTaskNumber: sourceTask.number,
      sourceTaskTitle: sourceTask.title,
      currentRevisionId: revisionId,
      createdAt: at,
      updatedAt: at,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      projectId,
      documentId: args.id,
      version: 1,
      canonicalMarkdown: body,
      contentHash: `md5:${"0".repeat(32)}`,
      title: args.title,
      rationale: "Router fixture",
      sourceKind: "backfill",
      createdAt: at,
    });
  }

  it("hides reserved document identities from ordinary reads", async () => {
    await db.insert(documents).values({
      id: "doc-reserved",
      projectId: project.projectId,
      placement: "library",
      state: "reserved",
      seq: 999,
    });

    const listed = await caller.document.list({
      projectId: project.projectId,
      query: "reserved",
    });
    expect(listed.items).toEqual([]);
    expect(
      await caller.document.listAttachable({
        projectId: project.projectId,
        query: "reserved",
      }),
    ).toEqual([]);
    await expect(
      caller.document.get({ projectId: project.projectId, documentId: "doc-reserved" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.revision({
        projectId: project.projectId,
        documentId: "doc-reserved",
        revisionId: "revision-reserved",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("requires exactly one attachment scope", async () => {
    type Input = Parameters<typeof caller.document.listAttachable>[0];

    await expect(caller.document.listAttachable({} as Input)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.document.listAttachable({
        projectId: project.projectId,
        taskId: project.taskId,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("does not disclose foreign-account titles or honor a revoked membership", async () => {
    const foreignTitle = `Foreign title ${ulid()}`;
    const membershipTitle = `Membership title ${ulid()}`;
    await insertDocument({
      id: `doc-foreign-${ulid()}`,
      seq: 701,
      title: foreignTitle,
      taskId: foreign.taskId,
      projectId: foreign.projectId,
      placement: "library",
    });
    await insertDocument({
      id: `doc-membership-${ulid()}`,
      seq: 702,
      title: membershipTitle,
      taskId: sibling.taskId,
      projectId: sibling.projectId,
      placement: "library",
    });

    expect(
      await caller.document.listAttachable({
        projectId: project.projectId,
        query: foreignTitle,
      }),
    ).toEqual([]);

    const revoked = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `documents-revoked-${ulid()}@example.com`,
      password: "password12345",
      handle: `documents-revoked-${ulid()}`,
      organizationHandle: `documents-revoked-org-${ulid()}`,
    });
    const membershipId = ulid();
    await db.insert(members).values({
      id: membershipId,
      organizationId: project.accountId,
      userId: revoked.userId,
      role: "member",
      createdAt: new Date(),
    });
    const revokedCtx = await createTRPCContext(revoked.headers);
    revokedCtx.db = db;
    const revokedCaller = appRouter.createCaller(revokedCtx);
    expect(
      await revokedCaller.document.listAttachable({
        taskId: project.taskId,
        query: membershipTitle,
      }),
    ).toEqual([
      expect.objectContaining({
        projectId: sibling.projectId,
        title: membershipTitle,
      }),
    ]);

    await db.delete(members).where(eq(members.id, membershipId));
    await expect(
      revokedCaller.document.listAttachable({
        taskId: project.taskId,
        query: membershipTitle,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps another member's manager task out of document writes and task-scoped lists", async () => {
    const manager = await scaffoldTask(db, {
      accountId: project.accountId,
      userId: project.userId,
      taskNumber: 1,
    });
    const managerId = manager.taskId;
    await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, managerId));
    const visibleId = ulid();
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: visibleId,
        projectId: manager.projectId,
        workflowId: manager.workflowId,
        number: 50,
        slug: "document-visible-sibling",
        title: "Visible sibling",
        content: "",
        requirePlanApproval: false,
        createdBy: project.userId,
      }),
    );
    await seedTaskOwners(db);
    const library = await memberCaller.document.create({
      projectId: manager.projectId,
      placement: "library",
      title: "Member library note",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "note",
      rationale: "Manager privacy fixture",
    });

    await expect(
      memberCaller.document.create({
        projectId: manager.projectId,
        placement: "task",
        taskId: managerId,
        title: "Intrusion",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        rationale: "Manager privacy fixture",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      memberCaller.document.attach({
        projectId: manager.projectId,
        documentId: library.id,
        taskId: managerId,
        revisionId: library.revisionId,
        role: "reference",
        agentAccess: "edit",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.taskId, managerId)),
    ).toEqual([]);
    await expect(
      memberCaller.document.list({ projectId: manager.projectId, actingTaskId: managerId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      memberCaller.document.list({
        projectId: manager.projectId,
        actingTaskId: visibleId,
        taskId: managerId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await caller.document.attach({
      projectId: manager.projectId,
      documentId: library.id,
      taskId: managerId,
      revisionId: library.revisionId,
      role: "reference",
      agentAccess: "read",
    });
    const created = await caller.document.create({
      projectId: manager.projectId,
      placement: "task",
      taskId: managerId,
      title: "Creator note",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      rationale: "Manager privacy fixture",
    });
    const listed = await caller.document.list({
      projectId: manager.projectId,
      actingTaskId: visibleId,
      taskId: managerId,
    });
    expect(listed.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([library.id, created.id]),
    );

    // The caller's own workflow-less PAT host is hidden from browser writes but
    // stays reachable for internal grants.
    const patHost = await ensureManagerTask(db, {
      userId: project.userId,
      projectId: manager.projectId,
    });
    await expect(
      caller.document.create({
        projectId: manager.projectId,
        placement: "task",
        taskId: patHost.id,
        title: "PAT host note",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        rationale: "Manager privacy fixture",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.attach({
        projectId: manager.projectId,
        documentId: library.id,
        taskId: patHost.id,
        revisionId: library.revisionId,
        role: "reference",
        agentAccess: "read",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const internal = await grantDocumentAttachmentAsHuman(
      db,
      { projectId: manager.projectId, userId: project.userId },
      {
        documentId: library.id,
        taskId: patHost.id,
        revisionId: library.revisionId,
        role: "reference",
        agentAccess: "read",
      },
    );
    expect(internal.attachment).toMatchObject({ documentId: library.id });
  });

  it("exposes cross-project attachment routes only to members of the task account", async () => {
    const documentId = `doc-cross-project-${ulid()}`;
    await insertDocument({
      id: documentId,
      seq: 700,
      title: "Cross project attachable sentinel",
      taskId: sibling.taskId,
      projectId: sibling.projectId,
      placement: "library",
      body: "Visible only inside the shared account.",
    });
    const revisionId = `revision-fixture-${documentId}`;

    const attachable = await caller.document.listAttachable({
      taskId: project.taskId,
      query: "Cross project attachable sentinel",
    });
    expect(attachable).toEqual([
      expect.objectContaining({
        documentId,
        projectId: sibling.projectId,
        projectSlug: sibling.projectSlug,
        currentRevisionId: revisionId,
        attachmentId: null,
        consumedRevisionId: null,
      }),
    ]);
    expect(
      await caller.document.listAttachable({
        projectId: project.projectId,
        query: "Cross project attachable sentinel",
      }),
    ).toEqual(attachable);
    await expect(
      foreignCaller.document.listAttachable({
        taskId: project.taskId,
        query: "Cross project attachable sentinel",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      foreignCaller.document.listAttachable({
        projectId: project.projectId,
        query: "Cross project attachable sentinel",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const first = await caller.document.attach({
      projectId: sibling.projectId,
      documentId,
      taskId: project.taskId,
      revisionId,
      role: "reference",
      agentAccess: "read",
    });
    const repeated = await memberCaller.document.attach({
      projectId: sibling.projectId,
      documentId,
      taskId: project.taskId,
      revisionId,
      role: "dependency",
      agentAccess: "edit",
    });
    expect(repeated).toEqual(first);
    expect(repeated).toMatchObject({
      role: "reference",
      agentAccess: "read",
      consumedRevisionId: revisionId,
    });
    await expect(
      foreignCaller.document.updateAttachmentAccess({
        projectId: sibling.projectId,
        documentId,
        taskId: project.taskId,
        role: "dependency",
        agentAccess: "edit",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const updated = await memberCaller.document.updateAttachmentAccess({
      projectId: sibling.projectId,
      documentId,
      taskId: project.taskId,
      role: "dependency",
      agentAccess: "edit",
    });
    expect(updated).toMatchObject({
      id: first.id,
      role: "dependency",
      agentAccess: "edit",
      consumedRevisionId: revisionId,
    });
    expect(
      (
        await caller.task.documentsSlice({
          projectId: project.projectId,
          taskId: project.taskId,
        })
      ).attachments,
    ).toContainEqual(
      expect.objectContaining({
        id: first.id,
        documentId,
        documentProjectId: sibling.projectId,
        documentRef: `unc://${sibling.projectSlug}/document/700`,
        revisionRef: `unc://${sibling.projectSlug}/document/700-1`,
      }),
    );

    const revoked = await caller.document.revoke({
      projectId: sibling.projectId,
      documentId,
      taskId: project.taskId,
    });
    expect(revoked).toMatchObject({
      changed: true,
      notice: {
        operation: "revoke",
        previousRevisionRef: `unc://${sibling.projectSlug}/document/700-1`,
        nextRevisionRef: null,
      },
    });
    await expect(
      caller.document.revoke({
        projectId: sibling.projectId,
        documentId,
        taskId: project.taskId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("counts live documents per Docs pane group and filters the list by kind", async () => {
    const ids = ["doc-group-general", "doc-group-notes-a", "doc-group-notes-b", "doc-group-task"];
    const kindId = ulid();
    await db.insert(documentKinds).values({
      id: kindId,
      projectId: project.projectId,
      name: "notes",
      description: "Notes",
    });
    try {
      await insertDocument({ id: "doc-group-general", seq: 9001, title: "Handbook" });
      await insertDocument({ id: "doc-group-notes-a", seq: 9002, title: "Note A", kind: "notes" });
      await insertDocument({ id: "doc-group-notes-b", seq: 9003, title: "Note B", kind: "notes" });
      await insertDocument({ id: "doc-group-task", seq: 9004, title: "Task spec" });
      await db
        .update(documents)
        .set({ placement: "library", taskId: null })
        .where(
          inArray(documents.id, ["doc-group-general", "doc-group-notes-a", "doc-group-notes-b"]),
        );

      expect(await caller.document.groupCounts({ projectId: project.projectId })).toEqual({
        library: [
          { kind: GENERAL_DOCUMENT_KIND_NAME, count: 1 },
          { kind: "notes", count: 2 },
        ],
        task: 1,
      });
      expect(
        (
          await caller.document.list({
            projectId: project.projectId,
            placement: "library",
            kind: "notes",
          })
        ).items.map((item) => item.title),
      ).toEqual(["Note B", "Note A"]);
      await expect(
        foreignCaller.document.groupCounts({ projectId: project.projectId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await db.delete(documents).where(inArray(documents.id, ids));
      await db.delete(documentKinds).where(eq(documentKinds.id, kindId));
    }
  });

  it("lists metadata across source tasks and preserves frozen provenance after task deletion", async () => {
    const disposableTask = { id: ulid(), number: 43, title: "Disposable task" };
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: disposableTask.id,
        projectId: project.projectId,
        workflowId: project.workflowId,
        number: disposableTask.number,
        slug: "document-disposable",
        title: disposableTask.title,
        content: "Disposable document owner",
        requirePlanApproval: false,
        createdBy: project.userId,

        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: "test:document-disposable:create",
      ingress: "browser",

      receipt: { scope: "project", scopeId: project.projectId },
    });
    await insertDocument({
      id: "doc-metadata-task",
      seq: 1,
      title: "Task spec",
      taskId: disposableTask.id,
    });
    await insertDocument({
      id: "doc-metadata-project",
      seq: 2,
      title: "Project handbook",
      taskId: siblingTask.id,
    });

    const before = await caller.document.list({ projectId: project.projectId });
    expect(before.items.map((item) => item.title)).toEqual(["Project handbook", "Task spec"]);
    expect(before.items[0]?.task).toEqual(siblingTask);
    expect(before.items[1]?.task).toEqual(disposableTask);
    expect(before.items[0]).not.toHaveProperty("body");
    expect(before.items[0]).not.toHaveProperty("sectionCount");
    expect(before.items[1]).toMatchObject({
      backing: { kind: "native" },
      attachment: null,
      access: { read: true, edit: false, reason: "read_only" },
      retention: { pinned: false, reasons: [] },
    });

    const taskOnly = await caller.document.list({
      projectId: project.projectId,
      taskId: disposableTask.id,
    });
    expect(taskOnly.items.map((item) => item.title)).toEqual(["Task spec"]);
    expect(taskOnly.items[0]).toMatchObject({
      access: { read: true, edit: true, reason: "source_task" },
    });

    await db
      .update(documents)
      .set({ placement: "library", taskId: null })
      .where(eq(documents.id, "doc-metadata-project"));
    await caller.document.attach({
      projectId: project.projectId,
      documentId: "doc-metadata-project",
      taskId: disposableTask.id,
      revisionId: "revision-fixture-doc-metadata-project",
      role: "dependency",
      agentAccess: "edit",
    });
    const attachedTaskList = await caller.document.list({
      projectId: project.projectId,
      taskId: disposableTask.id,
    });
    expect(attachedTaskList.items.map((item) => item.title)).toEqual([
      "Project handbook",
      "Task spec",
    ]);
    expect(attachedTaskList.items[0]).toMatchObject({
      attachment: {
        role: "dependency",
        consumedRevisionId: "revision-fixture-doc-metadata-project",
        agentAccess: "edit",
      },
      access: { read: true, edit: true, reason: "attachment" },
      retention: { pinned: true, reasons: ["attachment"] },
    });
    expect(
      (
        await caller.document.list({
          projectId: project.projectId,
          sourceTaskId: formatTaskRef(project.projectSlug, siblingTask.number),
        })
      ).items.map((item) => item.title),
    ).toEqual(["Project handbook"]);
    expect(
      (
        await caller.document.list({ projectId: project.projectId, placement: "library" })
      ).items.map((item) => item.title),
    ).toEqual(["Project handbook"]);
    expect(
      (
        await caller.document.list({
          projectId: project.projectId,
          actingTaskId: disposableTask.id,
          access: "edit",
        })
      ).items.map((item) => item.title),
    ).toEqual(["Project handbook", "Task spec"]);
    expect(
      (await caller.document.list({ projectId: project.projectId, retention: "pinned" })).items.map(
        (item) => item.title,
      ),
    ).toEqual(["Project handbook"]);
    expect(
      (await caller.document.list({ projectId: project.projectId, query: "handbook" })).items.map(
        (item) => item.title,
      ),
    ).toEqual(["Project handbook"]);
    await expect(
      caller.document.list({ projectId: project.projectId, access: "edit" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const slack = await seedSlackIntegration(db, project, {
      integration: { externalWorkspaceId: "T_DOCUMENT_LIST" },
    });
    const canvas = await seedProviderDocumentBinding(db, {
      integration: slack.integration,
      projectId: project.projectId,
      projectIntegrationId: slack.binding.id,
      documentId: "doc-metadata-project",
      externalId: "F-canvas",
      entity: { id: "doc-metadata-canvas-entity" },
      binding: {
        id: "doc-metadata-canvas-binding",
        origin: "owned",
        state: "provisioning",
        desiredDocumentRevisionId: "revision-fixture-doc-metadata-project",
        appliedDocumentRevisionId: "revision-fixture-doc-metadata-project",
        creationProvenance: "canvas_fixture",
      },
    });
    await db.insert(slackCanvasBindingState).values({
      bindingId: canvas.binding.id,
      projectId: project.projectId,
      generation: 1,
      mirrorStatus: "active",
      refId: "slack-main-ref",
    });
    const canvasRows = await caller.document.list({
      projectId: project.projectId,
      backing: "canvas",
    });
    expect(canvasRows.items).toHaveLength(1);
    expect(canvasRows.items[0]).toMatchObject({
      title: "Project handbook",
      backing: { kind: "native" },
      canvasMirror: {
        status: "active",
        integrationId: slack.binding.id,
        integrationName: slack.integration.displayName,
        refId: "slack-main-ref",
        canvasId: "F-canvas",
        mirroredVersion: 1,
      },
    });
    await caller.document.detach({
      projectId: project.projectId,
      documentId: "doc-metadata-project",
      taskId: disposableTask.id,
    });

    await db.delete(tasks).where(eq(tasks.id, disposableTask.id));
    const after = await caller.document.list({ projectId: project.projectId });
    expect(after.items.map((item) => item.title)).toEqual(["Project handbook", "Task spec"]);
    expect(after.items[1]?.task).toBeNull();
    expect(after.items[1]?.sourceTask).toEqual({
      id: null,
      wire: formatTaskRef(project.projectSlug, 43),
      title: "Disposable task",
      deleted: true,
    });
    expect(
      (
        await caller.document.list({
          projectId: project.projectId,
          sourceTaskId: 43,
        })
      ).items.map((item) => item.title),
    ).toEqual(["Task spec"]);
    expect(
      await caller.document.get({
        projectId: project.projectId,
        documentId: "doc-metadata-task",
      }),
    ).toMatchObject({
      sourceTask: {
        id: null,
        wire: formatTaskRef(project.projectSlug, 43),
        title: "Disposable task",
        deleted: true,
      },
    });

    const newerDocumentIds = Array.from(
      { length: 50 },
      (_, index) => `doc-newer-source-option-${String(index)}`,
    );
    const newerAt = new Date("2026-08-10T12:00:00.000Z");
    await insertDocumentFixtures(
      db,
      newerDocumentIds.map((id, index) => ({
        id,
        projectId: project.projectId,
        taskId: siblingTask.id,
        placement: "task" as const,
        seq: 1_000 + index,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: `Newer source document ${String(index)}`,
        body: "",
        sourceTaskId: siblingTask.id,
        sourceTaskNumber: siblingTask.number,
        sourceTaskTitle: siblingTask.title,
        currentRevisionId: `revision-${id}`,
        createdAt: newerAt,
        updatedAt: newerAt,
      })),
    );
    await db.insert(documentRevisions).values(
      newerDocumentIds.map((id) => ({
        id: `revision-${id}`,
        projectId: project.projectId,
        documentId: id,
        version: 1,
        canonicalMarkdown: "",
        contentHash: `md5:${"0".repeat(32)}`,
        title: id,
        rationale: "Source option pagination fixture",
        sourceKind: "backfill" as const,
        createdAt: newerAt,
      })),
    );
    expect(
      (await caller.document.list({ projectId: project.projectId, limit: 50 })).items.some(
        (item) => item.id === "doc-metadata-task",
      ),
    ).toBe(false);
    expect(await caller.document.sources({ projectId: project.projectId })).toContainEqual({
      id: null,
      number: 43,
      wire: formatTaskRef(project.projectSlug, 43),
      title: "Disposable task",
      deleted: true,
    });
    await db.delete(documents).where(inArray(documents.id, newerDocumentIds));
  });

  it("projects provider identity, entity, observation verification, and live-binding filters", async () => {
    await insertDocument({
      id: "doc-provider-metadata",
      seq: 3,
      title: "Notion launch brief",
      taskId: siblingTask.id,
      placement: "library",
    });
    await createTestRuntime(db, {
      id: "document-provider-queue",
      accountId: project.accountId,
      name: "Document provider",
    });
    await db.insert(accountIntegrations).values({
      id: "document-provider-installation",
      accountId: project.accountId,
      provider: "mcp",
      mcpTransport: "http",
      displayName: "Notion workspace",
      alias: "notion",
      url: "https://mcp.notion.example.test",
      authType: "bearer",
    });
    await seedMcpSecrets(db, {
      accountId: project.accountId,
      integrationId: "document-provider-installation",
      bearerToken: "notion-test-token",
    });
    await db.insert(projectIntegrations).values({
      id: "document-provider-project-binding",
      accountId: project.accountId,
      projectId: project.projectId,
      accountIntegrationId: "document-provider-installation",
      runtimeId: "document-provider-queue",
      workflowId: project.workflowId,
      createdBy: project.userId,
    });
    await seedProviderDocumentBinding(db, {
      integration: {
        id: "document-provider-installation",
        accountId: project.accountId,
        provider: "mcp",
        displayName: "Notion workspace",
      },
      projectId: project.projectId,
      projectIntegrationId: "document-provider-project-binding",
      documentId: "doc-provider-metadata",
      externalId: "page-launch-brief",
      entity: {
        id: "document-provider-entity",
        entityKind: "notion_page",
        cachedDisplayName: "Launch brief",
      },
      binding: {
        id: "document-provider-binding",
        origin: "imported",
        creationProvenance: "provider_import",
        createdByUserId: project.userId,
      },
    });
    await db.insert(documentObservations).values({
      id: "document-provider-observation",
      projectId: project.projectId,
      number: 10001,
      bindingId: "document-provider-binding",
      documentId: "doc-provider-metadata",
      documentRevisionId: "revision-fixture-doc-provider-metadata",
      providerRevisionToken: "notion-revision-7",
      cause: "provider_import",
      observedAt: new Date("2026-08-30T12:00:00.000Z"),
      verifiedCurrentAt: new Date("2026-08-30T12:00:00.000Z"),
      availability: "available",
    });
    await db
      .update(documentBindings)
      .set({ currentObservationId: "document-provider-observation" })
      .where(eq(documentBindings.id, "document-provider-binding"));

    const providerRows = await caller.document.list({
      projectId: project.projectId,
      backing: "provider",
      verification: "verified",
    });
    expect(providerRows.items).toHaveLength(1);
    expect(providerRows.items[0]).toMatchObject({
      title: "Notion launch brief",
      backing: {
        kind: "provider",
        provider: "mcp",
        integrationName: "Notion workspace",
        entityKind: "notion_page",
        entityExternalId: "page-launch-brief",
        entityDisplayName: "Launch brief",
        creationProvenance: "provider_import",
        observationId: "document-provider-observation",
        documentRevisionId: "revision-fixture-doc-provider-metadata",
        observedAt: new Date("2026-08-30T12:00:00.000Z"),
        verifiedCurrentAt: new Date("2026-08-30T12:00:00.000Z"),
        providerRevisionToken: "notion-revision-7",
        availability: "available",
      },
      retention: { pinned: true, reasons: ["provider"] },
    });

    const unverifiedRevisionId = "revision-provider-current-unverified";
    await db.insert(documentRevisions).values({
      id: unverifiedRevisionId,
      projectId: project.projectId,
      documentId: "doc-provider-metadata",
      version: 2,
      canonicalMarkdown: "# Notion launch brief\n\nProvider update.",
      contentHash: `md5:${"1".repeat(32)}`,
      title: "Notion launch brief",
      rationale: "Provider update without current verification",
      sourceKind: "provider",
      createdAt: new Date("2026-08-31T12:00:00.000Z"),
    });
    await db
      .update(documents)
      .set({
        version: 2,
        currentRevisionId: unverifiedRevisionId,
        updatedAt: new Date("2026-08-31T12:00:00.000Z"),
      })
      .where(eq(documents.id, "doc-provider-metadata"));
    await db.insert(documentObservations).values({
      id: "document-provider-observation-unverified",
      projectId: project.projectId,
      number: 10002,
      bindingId: "document-provider-binding",
      documentId: "doc-provider-metadata",
      documentRevisionId: unverifiedRevisionId,
      providerRevisionToken: "notion-revision-8",
      cause: "provider_refresh",
      observedAt: new Date("2026-08-31T12:00:00.000Z"),
      verifiedCurrentAt: null,
      availability: "available",
    });
    await db
      .update(documentBindings)
      .set({ currentObservationId: "document-provider-observation-unverified" })
      .where(eq(documentBindings.id, "document-provider-binding"));

    const unverifiedRows = await caller.document.list({
      projectId: project.projectId,
      backing: "provider",
      verification: "unverified",
    });
    expect(unverifiedRows.items).toHaveLength(1);
    expect(unverifiedRows.items[0]?.backing).toMatchObject({
      kind: "provider",
      observationId: "document-provider-observation-unverified",
      documentRevisionId: unverifiedRevisionId,
      providerRevisionToken: "notion-revision-8",
      availability: "available",
      verifiedCurrentAt: null,
    });

    const frozenRevision = await caller.document.revision({
      projectId: project.projectId,
      documentId: "doc-provider-metadata",
      revisionId: "revision-fixture-doc-provider-metadata",
    });
    expect(frozenRevision.backing).toMatchObject({
      kind: "provider",
      observationId: "document-provider-observation",
      documentRevisionId: "revision-fixture-doc-provider-metadata",
      providerRevisionToken: "notion-revision-7",
      availability: "available",
      verifiedCurrentAt: new Date("2026-08-30T12:00:00.000Z"),
    });
  });

  it("enforces bounds and paginates the full updatedAt DESC + seq DESC order without gaps or duplicates", async () => {
    const same = new Date("2026-08-09T15:00:00.000Z");
    const older = new Date("2026-08-09T14:00:00.000Z");
    for (const [seq, at] of [
      [10, same],
      [11, same],
      [12, same],
      [13, older],
      [14, older],
    ] as const) {
      await insertDocument({
        id: `doc-page-${String(seq)}`,
        seq,
        title: `Page ${String(seq)}`,
        taskId: siblingTask.id,
        updatedAt: at,
      });
    }

    const seen: number[] = [];
    let cursor: { updatedAt: Date; seq: number } | undefined;
    do {
      const page = await caller.document.list({
        projectId: project.projectId,
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...page.items.filter((item) => item.seq >= 10).map((item) => item.seq));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual([12, 11, 10, 14, 13]);
    expect(new Set(seen).size).toBe(seen.length);

    await expect(
      caller.document.list({ projectId: project.projectId, limit: 0 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.document.list({ projectId: project.projectId, limit: 101 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const capped = await caller.document.list({ projectId: project.projectId, limit: 100 });
    expect(capped.items.length).toBeLessThanOrEqual(100);
  });

  it("finds words inside paths and identifiers and the last word as a prefix", async () => {
    await insertDocument({
      id: "doc-search-code",
      seq: 20,
      title: "Retry notes",
      taskId: siblingTask.id,
      body: "The scheduler in src/x/service.ts calls setupResponseHandler on boot.",
    });
    await insertDocument({
      id: "doc-search-other",
      seq: 21,
      title: "Onboarding",
      taskId: siblingTask.id,
      body: "Welcome aboard.",
    });

    for (const query of ["ResponseHandler", "service.ts", "ResponseHand", '"response handler"']) {
      const listed = await caller.document.list({ projectId: project.projectId, query });
      expect(
        listed.items.map((item) => item.title),
        query,
      ).toEqual(["Retry notes"]);
    }
    expect(
      (
        await caller.document.list({ projectId: project.projectId, query: "service -handler" })
      ).items.map((item) => item.title),
    ).toEqual([]);
  });

  it("keeps authority projection query count constant for one and many documents", async () => {
    await insertDocument({
      id: "doc-volume",
      seq: 99,
      title: "Maximum body volume",
      placement: "library",
      body: Array.from(
        { length: 2_000 },
        (_, index) => `## Heading ${String(index)}\n\nBounded projection fixture.`,
      ).join("\n\n"),
    });
    const rows = await db
      .select({
        id: documents.id,
        projectId: documents.projectId,
        placement: documents.placement,
        sourceTaskId: documents.sourceTaskId,
        retentionState: documents.retentionState,
      })
      .from(documents)
      .where(eq(documents.projectId, project.projectId));
    expect(rows.length).toBeGreaterThan(5);

    const one = observeTestDatabase(pglite);
    await loadDocumentAuthorityProjections(one.db, rows.slice(0, 1), siblingTask.id);
    const many = observeTestDatabase(pglite);
    const projections = await loadDocumentAuthorityProjections(many.db, rows, siblingTask.id);
    expect(many.queries.length).toBe(one.queries.length);
    expect(projections.get("doc-volume")).toMatchObject({ backing: { kind: "native" } });
    // The projection never reads the body: it answers what is true ABOUT a
    // document, and a 2,000-heading body must not be fetched to say so.
    expect(many.queries.some((query) => query.sql.includes('"documents"."body"'))).toBe(false);
  });

  it("gets by exactly one id or seq with the whole body and task metadata", async () => {
    await insertDocument({
      id: "doc-readable",
      seq: 30,
      title: "Readable",
      taskId: siblingTask.id,
      body: "# First\n\nEarlier.\n\n## Second\n\nLater.",
    });

    const byId = await caller.document.get({
      projectId: project.projectId,
      documentId: "doc-readable",
    });
    const bySeq = await caller.document.get({ projectId: project.projectId, seq: 30 });
    expect(bySeq.id).toBe(byId.id);
    expect(byId.body).toBe("# First\n\nEarlier.\n\n## Second\n\nLater.");
    expect(byId).not.toHaveProperty("sections");
    expect(byId).not.toHaveProperty("markdown");
    expect(byId.revision).toMatchObject({ id: "revision-fixture-doc-readable", version: 1 });
    expect(byId.task).toEqual(siblingTask);

    await expect(caller.document.get({ projectId: project.projectId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.document.get({ projectId: project.projectId, documentId: "doc-readable", seq: 30 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // `documents.seq` is a Postgres `integer`. Unclamped, this reached
    // `eq(documents.seq, …)` and Postgres raised "value out of range for type
    // integer" — a 500 where the answer is a validation error, and not the
    // NOT_FOUND an unknown seq gets either. Arbitrary typed Markdown reaches
    // this input through the document link protocol.
    await expect(
      caller.document.get({ projectId: project.projectId, seq: 2147483648 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.document.get({ projectId: project.projectId, seq: 2147483647 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("fences ids and per-project seqs and requires project membership", async () => {
    await insertDocument({
      id: "doc-foreign",
      seq: 30,
      title: "Foreign",
      taskId: foreign.taskId,
      projectId: foreign.projectId,
    });
    await expect(
      caller.document.get({ projectId: project.projectId, documentId: "doc-foreign" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.get({ projectId: sibling.projectId, seq: 30 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      foreignCaller.document.list({ projectId: project.projectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      foreignCaller.document.get({ projectId: project.projectId, seq: 30 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("lets an ordinary member exact-version save the body and delete Library documents", async () => {
    await insertDocument({
      id: "doc-human-update",
      seq: 40,
      title: "Human update",
      taskId: siblingTask.id,
      placement: "library",
      body: "## Stable\n\nBefore.\n\n## Remove\n\nGone.",
    });
    // The save below moves the document onto a second kind, so the project has
    // to have one — that is what makes it a kind CHANGE and not a no-op.
    await db.insert(documentKinds).values({
      id: ulid(),
      projectId: project.projectId,
      name: "tech-spec",
      description: "Technical specifications.",
    });

    await expect(
      foreignCaller.document.update({
        projectId: project.projectId,
        documentId: "doc-human-update",
        version: 1,
        title: "Foreign overwrite",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "",
        rationale: "This caller is not a project member.",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      memberCaller.document.update({
        projectId: project.projectId,
        documentId: "doc-human-update",
        version: 1,
        title: "Human update",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "## Flow\n\n```mermaid\nflowchart TD\n  A -->\n```",
        rationale: "A broken diagram is refused.",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringMatching(
        /^`body` has mermaid diagrams that do not parse:\n- diagram 1 \(line 3\)/,
      ) as string,
    });

    const saved = await memberCaller.document.update({
      projectId: project.projectId,
      documentId: "doc-human-update",
      version: 1,
      title: "Human update renamed",
      kind: "tech-spec",
      // Trailing whitespace and CRLF are the editor's, not the document's:
      // the stored body is the normalized spelling.
      body: "## Stable\r\n\r\nAfter.  \r\n\r\n## Added\r\n\r\nNew.\n\n",
      rationale: "Apply the reviewed editor save.",
    });
    expect(saved.version).toBe(2);
    expect(saved.body).toBe("## Stable\n\nAfter.\n\n## Added\n\nNew.");
    expect(saved).not.toHaveProperty("sections");
    const reread = await memberCaller.document.get({
      projectId: project.projectId,
      documentId: "doc-human-update",
    });
    expect(reread.body).toBe(saved.body);
    expect(reread.revision.version).toBe(2);
    // An exact revision says whether it is still the head, so a drawer opened
    // on it can badge it historical once the document moves on.
    const exactRevision = (revisionId: string) =>
      memberCaller.document.revision({
        projectId: project.projectId,
        documentId: "doc-human-update",
        revisionId,
      });
    await expect(exactRevision("revision-fixture-doc-human-update")).resolves.toMatchObject({
      version: 1,
      current: false,
    });
    await expect(exactRevision(reread.revision.id)).resolves.toMatchObject({
      version: 2,
      current: true,
    });

    await expect(
      memberCaller.document.update({
        projectId: project.projectId,
        documentId: "doc-human-update",
        version: 1,
        title: "Stale",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "",
        rationale: "This stale save must fail.",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      memberCaller.document.delete({
        projectId: project.projectId,
        documentId: "doc-human-update",
        version: 1,
        rationale: "This stale deletion must fail.",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await insertDocument({
      id: "doc-human-task-delete-refused",
      seq: 41,
      title: "Task document cannot be user-deleted",
      taskId: siblingTask.id,
    });
    await expect(
      memberCaller.document.delete({
        projectId: project.projectId,
        documentId: "doc-human-task-delete-refused",
        version: 1,
        rationale: "A direct mutation must not bypass Library placement.",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "only Library documents can be deleted by a project member",
    });
    expect(
      await db.select().from(documents).where(eq(documents.id, "doc-human-task-delete-refused")),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, "doc-human-task-delete-refused")),
    ).toHaveLength(0);

    const deleted = await memberCaller.document.delete({
      projectId: project.projectId,
      documentId: "doc-human-update",
      version: saved.version,
      rationale: "The project member requested deletion.",
    });
    expect(deleted).toEqual({ ok: true, id: "doc-human-update", seq: 40, released: false });
    expect(
      await db.select().from(documents).where(eq(documents.id, "doc-human-update")),
    ).toHaveLength(0);
  });

  it("releases an attachment-pinned Library document, then sweeps it with its revoked attachment rows but keeps the task event audit", async () => {
    const documentId = `doc-revoked-delete-${ulid()}`;
    await insertDocument({
      id: documentId,
      seq: 44,
      title: "Revoked attachment deletion",
      taskId: siblingTask.id,
      placement: "library",
    });
    const revisionId = `revision-fixture-${documentId}`;

    const attachment = await memberCaller.document.attach({
      projectId: project.projectId,
      documentId,
      taskId: project.taskId,
      revisionId,
      role: "reference",
      agentAccess: "read",
    });
    await expect(
      memberCaller.document.delete({
        projectId: project.projectId,
        documentId,
        version: 1,
        rationale: "Hide it; the attachment keeps it readable.",
      }),
    ).resolves.toEqual({ ok: true, id: documentId, seq: 44, released: true });
    const [released] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(released).toMatchObject({
      retentionState: "released",
      releasedByUserId: memberUserId,
      releaseRationale: "Hide it; the attachment keeps it readable.",
      version: 1,
    });
    expect(released?.releasedAt).toBeInstanceOf(Date);
    expect(
      await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, documentId)),
    ).toHaveLength(0);
    const library = await memberCaller.document.list({ projectId: project.projectId });
    expect(library.items.map((item) => item.id)).not.toContain(documentId);
    const attached = await memberCaller.document.list({
      projectId: project.projectId,
      taskId: project.taskId,
    });
    expect(attached.items.map((item) => item.id)).toContain(documentId);
    await expect(
      memberCaller.document.get({ projectId: project.projectId, documentId }),
    ).resolves.toMatchObject({
      released: { rationale: "Hide it; the attachment keeps it readable." },
    });
    await expect(
      memberCaller.document.delete({
        projectId: project.projectId,
        documentId,
        version: 1,
        rationale: "",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Document 44 was already deleted from the Library",
    });
    // The sweep is project-wide: earlier cases leave orphaned task documents it may take.
    await sweepReleasedDocuments(db);
    expect(await db.select().from(documents).where(eq(documents.id, documentId))).toHaveLength(1);

    await memberCaller.document.revoke({
      projectId: project.projectId,
      documentId,
      taskId: project.taskId,
    });
    const auditBeforeDelete = await db
      .select({ id: events.id, payload: events.payload })
      .from(events)
      .where(eq(events.taskId, project.taskId));
    const attachmentAuditBeforeDelete = auditBeforeDelete.filter(
      (event) =>
        event.payload.type === "TaskDocumentAttachmentChanged" &&
        event.payload.attachmentId === attachment.id,
    );
    expect(attachmentAuditBeforeDelete).toHaveLength(2);

    await expect(sweepReleasedDocuments(db)).resolves.toBe(1);

    expect(await db.select().from(documents).where(eq(documents.id, documentId))).toEqual([]);
    expect(
      await db
        .select({
          action: documentChangelog.action,
          version: documentChangelog.documentVersion,
          userId: documentChangelog.userId,
          rationale: documentChangelog.rationale,
        })
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, documentId)),
    ).toEqual([
      {
        action: "delete",
        version: 2,
        userId: memberUserId,
        rationale: "Hide it; the attachment keeps it readable.",
      },
    ]);
    expect(
      await db
        .select()
        .from(taskDocumentAttachments)
        .where(eq(taskDocumentAttachments.id, attachment.id)),
    ).toEqual([]);
    expect(await db.select().from(tasks).where(eq(tasks.id, project.taskId))).toHaveLength(1);
    const auditAfterDelete = await db
      .select({ id: events.id, payload: events.payload })
      .from(events)
      .where(eq(events.taskId, project.taskId));
    expect(
      auditAfterDelete
        .filter(
          (event) =>
            event.payload.type === "TaskDocumentAttachmentChanged" &&
            event.payload.attachmentId === attachment.id,
        )
        .map((event) => event.id),
    ).toEqual(attachmentAuditBeforeDelete.map((event) => event.id));
  });

  it("filters retention by live-task proposals only", async () => {
    const detachedId = `doc-detached-proposal-${ulid()}`;
    const liveId = `doc-live-proposal-${ulid()}`;
    for (const [index, id] of [detachedId, liveId].entries()) {
      await insertDocument({
        id,
        seq: 46 + index,
        title: id,
        taskId: siblingTask.id,
        placement: "library",
      });
      await db.insert(documentProposals).values({
        id: `${id}-proposal`,
        accountId: project.accountId,
        documentProjectId: project.projectId,
        documentId: id,
        number: 1,
        taskProjectId: project.projectId,
        taskId: id === liveId ? project.taskId : null,
        taskCycle: 1,
        baseRevisionId: `revision-fixture-${id}`,
        rootProposalId: `${id}-proposal`,
        title: "Proposed",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        canonicalMarkdown: "Proposed text.",
        contentHash: `sha256:${"6".repeat(64)}`,
        rationale: "Retention filter fixture.",
        createdByAgentWireName: "coordinator",
      });
    }
    const listed = async (retention: "pinned" | "unpinned") =>
      (await caller.document.list({ projectId: project.projectId, retention, limit: 100 })).items
        .filter((item) => item.id === detachedId || item.id === liveId)
        .map((item) => ({ id: item.id, retention: item.retention }));

    expect(await listed("pinned")).toEqual([
      { id: liveId, retention: { pinned: true, reasons: ["proposal"] } },
    ]);
    expect(await listed("unpinned")).toEqual([
      { id: detachedId, retention: { pinned: false, reasons: [] } },
    ]);
  });

  it("allows only admins/owners to read retained document changelog rows", async () => {
    const ownerRows = await caller.document.changelog({
      projectId: project.projectId,
      documentId: "doc-human-update",
    });
    expect(ownerRows.map((row) => row.action)).toEqual(["delete", "update"]);
    expect(ownerRows[0]).toMatchObject({
      documentId: null,
      documentIdSnapshot: "doc-human-update",
      rationale: "The project member requested deletion.",
    });
    // The update row carries the body change as a unified patch.
    const patch = ownerRows[1]?.diff.body?.patch ?? "";
    expect(patch).toContain("-Before.");
    expect(patch).toContain("+After.");
    expect(ownerRows[1]?.diff).not.toHaveProperty("sections");
    await expect(
      memberCaller.document.changelog({
        projectId: project.projectId,
        documentId: "doc-human-update",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      foreignCaller.document.changelog({
        projectId: project.projectId,
        documentId: "doc-human-update",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(
      await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, "doc-human-update")),
    ).toHaveLength(2);
  });
});
