import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { fixtureCodePin } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { afterEach, describe, expect, it } from "vitest";
import { and, desc, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import {
  formatDocumentProposalRef,
  formatDocumentRevisionRef,
  parseDocumentTaskRefSource,
} from "@/lib/unc-ref";
import {
  documentChangelog,
  goalDocumentHeads,
  tasks,
  documentProposals,
  documentRevisions,
  documents,
  members,
  projectLinks,
  taskAttachments,
  taskStates,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import {
  createDocumentAsHuman,
  mcpUpdateDocument,
  promoteDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { loadTaskDocumentSidebarItems } from "@/server/engine/task-document-sidebar";
import { appRouter } from "@/server/trpc/router";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

async function sidebar(db: TestDb, scaffold: ScaffoldResult, limit?: number) {
  return loadTaskDocumentSidebarItems(db, {
    userId: scaffold.userId,
    projectId: scaffold.projectId,
    taskId: scaffold.taskId,
    limit,
  });
}

async function proposalRow(db: TestDb, ref: string) {
  const parsed = parseDocumentTaskRefSource(ref);
  if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
  const [row] = await db
    .select({ proposal: documentProposals })
    .from(documentProposals)
    .innerJoin(documents, eq(documents.id, documentProposals.documentId))
    .where(
      and(
        eq(documentProposals.number, parsed.proposal),
        eq(documents.seq, parsed.documentSequence),
      ),
    );
  if (!row) throw new Error("proposal row missing");
  return row.proposal;
}

async function applyProposalFixture(
  db: TestDb,
  scaffold: ScaffoldResult,
  ref: string,
  decidedAt: Date,
) {
  const proposal = await proposalRow(db, ref);
  const [current] = await db
    .select({ version: documentRevisions.version })
    .from(documentRevisions)
    .where(eq(documentRevisions.documentId, proposal.documentId))
    .orderBy(desc(documentRevisions.version));
  const [document] = await db
    .select({ seq: documents.seq })
    .from(documents)
    .where(eq(documents.id, proposal.documentId));
  if (!document) throw new Error("proposal document missing");
  const version = current ? current.version + 1 : 1;
  const revisionId = `revision_${ulid()}`;
  await db.insert(documentRevisions).values({
    id: revisionId,
    projectId: proposal.documentProjectId,
    documentId: proposal.documentId,
    version,
    canonicalMarkdown: proposal.canonicalMarkdown,
    contentHash: proposal.contentHash,
    title: proposal.title,
    kind: proposal.kind,
    actorUserId: scaffold.userId,
    actingTaskId: scaffold.taskId,
    rationale: proposal.rationale,
    sourceKind: "user",
    createdAt: decidedAt,
  });
  await db
    .update(documents)
    .set({
      state: "live",
      currentRevisionId: revisionId,
      title: proposal.title,
      kind: proposal.kind ?? "general",
      body: proposal.canonicalMarkdown,
      version,
      updatedAt: decidedAt,
    })
    .where(eq(documents.id, proposal.documentId));
  await db
    .update(documentProposals)
    .set({
      state: "applied",
      appliedRevisionId: revisionId,
      decidedByUserId: scaffold.userId,
      decidedAt,
    })
    .where(eq(documentProposals.id, proposal.id));
  return {
    proposal,
    revisionId,
    version,
    ref: formatDocumentRevisionRef(scaffold.projectSlug, document.seq, version),
  };
}

describe("task document sidebar projection", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => cleanup?.());

  it("keeps create descendants created and orders pending proposals before direct history", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2701,
      taskSlug: "sidebar-projection-order",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const first = await createDocumentProposal(
      db,
      session,
      {
        title: "Proposed runbook",
        kind: "general",
        body: "First draft",
        rationale: "Draft the runbook",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const descendant = await updateDocumentProposal(
      db,
      session,
      {
        ref: first.result_ref,
        title: "Proposed runbook revised",
        body: "Second draft",
        rationale: "Revise the draft",
      },
      documentProposalMutationCommand(session, "update_document", 2),
    );
    const direct = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Direct notes",
        kind: "general",
        body: "One",
        rationale: "Create direct notes",
      },
    );
    await saveDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        documentId: direct.id,
        version: direct.version,
        title: direct.title,
        kind: direct.kind,
        body: "Two",
        rationale: "Update direct notes",
      },
    );

    const rows = await loadTaskDocumentSidebarItems(db, {
      userId: scaffold.userId,
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
    });

    expect(rows).not.toBeNull();
    expect(rows?.map((row) => [row.title, row.status, row.target.kind])).toEqual([
      ["Proposed runbook revised", "created", "proposal_diff"],
      ["Direct notes", "updated", "revision_diff"],
    ]);
    expect(rows?.[0]?.target).toEqual({
      kind: "proposal_diff",
      proposalRef: descendant.result_ref,
    });
    expect(rows?.[1]?.target).toMatchObject({
      kind: "revision_diff",
      fromRef: direct.resultRef,
    });
  });

  it("falls back to the consumed attachment after an update proposal is rejected", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2702,
      taskSlug: "sidebar-rejected-fallback",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "library",
        title: "Attached handbook",
        kind: "general",
        body: "Approved",
        rationale: "Create the handbook",
      },
    );
    await grantDocumentAttachmentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        documentId: document.id,
        taskId: scaffold.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      },
    );
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await updateDocumentProposal(
      db,
      session,
      {
        ref: document.resultRef,
        body: "Unapproved",
        rationale: "Propose a handbook update",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const parsed = parseDocumentTaskRefSource(proposed.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
    await db
      .update(documentProposals)
      .set({ state: "rejected", decidedAt: new Date("2026-09-17T12:00:00Z") })
      .where(
        and(
          eq(documentProposals.documentId, document.id),
          eq(documentProposals.number, parsed.proposal),
        ),
      );

    const before = await db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.taskId, scaffold.taskId));
    const rows = await loadTaskDocumentSidebarItems(db, {
      userId: scaffold.userId,
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
    });
    const after = await db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.taskId, scaffold.taskId));

    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      title: "Attached handbook",
      status: "attached",
      target: {
        kind: "revision",
        documentId: document.id,
        revisionId: document.revision.id,
        ref: document.resultRef,
      },
    });
    expect(after).toEqual(before);
  });

  it("shows a new update proposal above its accepted create and keeps the exact proposal target", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2703,
      taskSlug: "sidebar-accepted-create-update",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const created = await createDocumentProposal(
      db,
      session,
      {
        title: "Accepted runbook",
        kind: "general",
        body: "Version one",
        rationale: "Create the runbook",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const applied = await applyProposalFixture(
      db,
      scaffold,
      created.result_ref,
      new Date("2026-09-17T10:00:00Z"),
    );
    const updated = await updateDocumentProposal(
      db,
      session,
      {
        ref: applied.ref,
        title: "Current runbook",
        body: "Version two",
        rationale: "Update the accepted runbook",
      },
      documentProposalMutationCommand(session, "update_document", 2),
    );

    expect(await sidebar(db, scaffold)).toEqual([
      expect.objectContaining({
        title: "Current runbook",
        status: "updated",
        target: { kind: "proposal_diff", proposalRef: updated.result_ref },
      }),
    ]);
  });

  it("chooses the newest pending sibling deterministically when timestamps tie", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2704,
      taskSlug: "sidebar-proposal-siblings",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "library",
        title: "Sibling base",
        kind: "general",
        body: "Base",
        rationale: "Create the sibling base",
      },
    );
    await grantDocumentAttachmentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        documentId: document.id,
        taskId: scaffold.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      },
    );
    const session = buildMcpSession(scaffold, "coordinator");
    const first = await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, title: "Sibling A", rationale: "First sibling" },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const second = await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, title: "Sibling B", rationale: "Second sibling" },
      documentProposalMutationCommand(session, "update_document", 2),
    );
    const firstRow = await proposalRow(db, first.result_ref);
    const secondRow = await proposalRow(db, second.result_ref);
    const tiedAt = new Date("2026-09-17T11:00:00Z");
    await db
      .update(documentProposals)
      .set({ createdAt: tiedAt })
      .where(inArray(documentProposals.id, [firstRow.id, secondRow.id]));

    const expected = firstRow.id > secondRow.id ? first : second;
    expect((await sidebar(db, scaffold))?.[0]).toMatchObject({
      title: expected === first ? "Sibling A" : "Sibling B",
      target: { kind: "proposal_diff", proposalRef: expected.result_ref },
    });
  });

  it("ignores a pending proposal from an earlier cycle and falls back to the consumed revision", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2705,
      taskSlug: "sidebar-current-cycle",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "library",
        title: "Cycle handbook",
        kind: "general",
        body: "Consumed",
        rationale: "Create the cycle fixture",
      },
    );
    await grantDocumentAttachmentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        documentId: document.id,
        taskId: scaffold.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      },
    );
    const session = buildMcpSession(scaffold, "coordinator");
    await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, body: "Stale", rationale: "Create a stale proposal" },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    await db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, scaffold.taskId));

    const rows = await sidebar(db, scaffold);
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({ title: "Cycle handbook", status: "attached" });
    expect(rows?.[0]?.target).toEqual({
      kind: "revision",
      documentId: document.id,
      revisionId: document.revision.id,
      ref: document.resultRef,
    });
  });

  it("falls through every terminal proposal state to applied history or an attachment", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2706,
      taskSlug: "sidebar-terminal-matrix",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const states = ["rejected", "cancelled", "invalidated", "conflicted"] as const;
    const expectedTitles: string[] = [];

    for (const [index, state] of states.entries()) {
      const appliedBase = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "library",
          title: `Applied ${state}`,
          kind: "general",
          body: "Base",
          rationale: "Create an applied fallback base",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          documentId: appliedBase.id,
          taskId: scaffold.taskId,
          revisionId: appliedBase.revision.id,
          role: "reference",
          agentAccess: "edit",
        },
      );
      const appliedProposal = await updateDocumentProposal(
        db,
        session,
        {
          ref: appliedBase.resultRef,
          title: `Applied winner ${state}`,
          body: "Applied",
          rationale: "Create the applied fallback",
        },
        documentProposalMutationCommand(session, "update_document", index * 4 + 1),
      );
      const applied = await applyProposalFixture(
        db,
        scaffold,
        appliedProposal.result_ref,
        new Date(`2026-09-17T12:0${String(index)}:00Z`),
      );
      const terminalOverApplied = await updateDocumentProposal(
        db,
        session,
        {
          ref: applied.ref,
          title: `Terminal ${state}`,
          rationale: "Create the terminal proposal",
        },
        documentProposalMutationCommand(session, "update_document", index * 4 + 2),
      );
      const terminalAppliedRow = await proposalRow(db, terminalOverApplied.result_ref);
      await db
        .update(documentProposals)
        .set({ state, decidedAt: new Date(`2026-09-17T13:0${String(index)}:00Z`) })
        .where(eq(documentProposals.id, terminalAppliedRow.id));
      expectedTitles.push(`Applied winner ${state}`);

      const attachedBase = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "library",
          title: `Attached winner ${state}`,
          kind: "general",
          body: "Attached",
          rationale: "Create an attachment fallback",
        },
      );
      await grantDocumentAttachmentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          documentId: attachedBase.id,
          taskId: scaffold.taskId,
          revisionId: attachedBase.revision.id,
          role: "reference",
          agentAccess: "edit",
        },
      );
      const terminalOverAttachment = await updateDocumentProposal(
        db,
        session,
        {
          ref: attachedBase.resultRef,
          title: `Hidden ${state}`,
          rationale: "Create another terminal proposal",
        },
        documentProposalMutationCommand(session, "update_document", index * 4 + 3),
      );
      const terminalAttachmentRow = await proposalRow(db, terminalOverAttachment.result_ref);
      await db
        .update(documentProposals)
        .set({ state, decidedAt: new Date(`2026-09-17T14:0${String(index)}:00Z`) })
        .where(eq(documentProposals.id, terminalAttachmentRow.id));
      expectedTitles.push(`Attached winner ${state}`);
    }

    const rows = await sidebar(db, scaffold);
    expect(rows).toHaveLength(states.length * 2);
    expect(rows?.map((row) => row.title).sort()).toEqual(expectedTitles.sort());
    expect(rows?.filter((row) => row.status === "updated")).toHaveLength(states.length);
    expect(rows?.filter((row) => row.status === "attached")).toHaveLength(states.length);
    expect(rows?.some((row) => row.title.startsWith("Terminal "))).toBe(false);
    expect(rows?.some((row) => row.title.startsWith("Hidden "))).toBe(false);
  });

  it("requires a live cross-project grant, creates no project link, and isolates accounts", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const source = await scaffoldTask(db, {
      taskNumber: 2707,
      taskSlug: "sidebar-cross-project-source",
      withWorker: false,
    });
    const host = await scaffoldTask(db, {
      accountId: source.accountId,
      userId: source.userId,
      taskNumber: 2708,
      taskSlug: "sidebar-cross-project-host",
      withWorker: false,
    });
    const foreign = await scaffoldTask(db, {
      taskNumber: 2709,
      taskSlug: "sidebar-foreign-account",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: source.userId },
      {
        placement: "library",
        title: "Cross-project handbook",
        kind: "general",
        body: "Shared only by an explicit grant",
        rationale: "Create a cross-project fixture",
      },
    );

    expect(await sidebar(db, host)).toEqual([]);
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
    expect(await db.select().from(projectLinks)).toEqual([]);
    expect(await sidebar(db, host)).toEqual([
      expect.objectContaining({
        projectId: source.projectId,
        title: "Cross-project handbook",
        status: "attached",
      }),
    ]);
    expect(
      await loadTaskDocumentSidebarItems(db, {
        userId: foreign.userId,
        projectId: host.projectId,
        taskId: host.taskId,
      }),
    ).toBeNull();
    expect(
      await loadTaskDocumentSidebarItems(db, {
        userId: source.userId,
        projectId: foreign.projectId,
        taskId: foreign.taskId,
      }),
    ).toBeNull();

    await revokeDocumentAttachmentAsHuman(
      db,
      { projectId: source.projectId, userId: source.userId },
      { documentId: document.id, taskId: host.taskId },
    );
    expect(await sidebar(db, host)).toEqual([]);
  });

  it("uses exact adjacent revisions, skips unprovable history, and does not call promotion an edit", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2710,
      taskSlug: "sidebar-direct-history",
      withWorker: false,
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const created = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Conversation draft",
      kind: "general",
      body: "One",
      rationale: "Create a direct history fixture",
    });
    const second = await saveDocumentAsHuman(db, actor, {
      documentId: created.id,
      version: created.version,
      title: created.title,
      kind: created.kind,
      body: "Two",
      rationale: "Write revision two",
    });
    const third = await mcpUpdateDocument(db, buildMcpSession(scaffold, "coordinator"), {
      document_id: created.wire,
      version: second.version,
      body: "Three",
      rationale: "Write revision three",
    });
    expect(
      await db
        .update(documentChangelog)
        .set({ action: "patch" })
        .where(
          and(
            eq(documentChangelog.documentIdSnapshot, created.id),
            eq(documentChangelog.documentVersion, third.version),
          ),
        )
        .returning({ action: documentChangelog.action }),
    ).toEqual([{ action: "patch" }]);

    expect(await sidebar(db, scaffold)).toEqual([
      expect.objectContaining({
        status: "updated",
        target: {
          kind: "revision_diff",
          documentRef: created.wire,
          fromRef: second.resultRef,
          toRef: third.resultRef,
        },
      }),
    ]);
    await db.delete(documentRevisions).where(eq(documentRevisions.id, second.revision.id));
    const fallback = await sidebar(db, scaffold);
    expect(fallback).toHaveLength(1);
    expect(fallback?.[0]).toMatchObject({ title: "Conversation draft", status: "created" });
    expect(fallback?.[0]?.target).toEqual({
      kind: "revision_diff",
      documentRef: created.wire,
      fromRef: null,
      toRef: created.resultRef,
    });
    await db.delete(documents).where(eq(documents.id, created.id));

    const promotable = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Promoted conversation note",
      kind: "general",
      body: "Keep the original conversation history",
      rationale: "Create a promotion fixture",
    });
    const promoted = await promoteDocumentAsHuman(db, actor, {
      documentId: promotable.id,
      version: promotable.version,
      rationale: "Move the note to the library",
    });
    const rows = await sidebar(db, scaffold);
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      title: "Promoted conversation note",
      status: "created",
      target: {
        kind: "revision_diff",
        fromRef: null,
        toRef: promotable.resultRef,
      },
    });
    expect(rows?.[0]?.target).not.toMatchObject({ toRef: promoted.resultRef });
  });

  it("orders groups globally, breaks activity ties by document ref, and applies limit last", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2711,
      taskSlug: "sidebar-global-order",
      withWorker: false,
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const tied = [];
    for (const title of ["Tie first", "Tie second"] as const) {
      tied.push(
        await createDocumentAsHuman(db, actor, {
          placement: "task",
          taskId: scaffold.taskId,
          title,
          kind: "general",
          body: title,
          rationale: "Create a deterministic ordering fixture",
        }),
      );
    }
    const tieAt = new Date("2026-09-17T15:00:00Z");
    await db
      .update(documentChangelog)
      .set({ createdAt: tieAt })
      .where(
        inArray(
          documentChangelog.documentIdSnapshot,
          tied.map((row) => row.id),
        ),
      );
    expect((await sidebar(db, scaffold))?.map((row) => row.title)).toEqual([
      "Tie first",
      "Tie second",
    ]);

    const attached = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Newest attachment",
      kind: "general",
      body: "Attachment",
      rationale: "Create the attachment group fixture",
    });
    await grantDocumentAttachmentAsHuman(db, actor, {
      documentId: attached.id,
      taskId: scaffold.taskId,
      revisionId: attached.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const pending = await updateDocumentProposal(
      db,
      session,
      {
        ref: tied[1]?.resultRef ?? "",
        title: "Old pending winner",
        rationale: "Create the pending group fixture",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const pendingRow = await proposalRow(db, pending.result_ref);
    await db
      .update(documentProposals)
      .set({ createdAt: new Date("2026-09-17T09:00:00Z") })
      .where(eq(documentProposals.id, pendingRow.id));

    const rows = await sidebar(db, scaffold);
    expect(rows?.map((row) => row.title)).toEqual([
      "Old pending winner",
      "Tie first",
      "Newest attachment",
    ]);
    expect(await sidebar(db, scaffold, 1)).toEqual([
      expect.objectContaining({ title: "Old pending winner", status: "updated" }),
    ]);
  });

  it("keeps a fixed read-only query budget for one and many documents", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2712,
      taskSlug: "sidebar-query-budget",
      withWorker: false,
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Budget one",
      kind: "general",
      body: "One",
      rationale: "Create one query budget fixture",
    });
    const one = observeTestDatabase(pglite);
    expect(await sidebar(one.db, scaffold)).toHaveLength(1);
    const oneQueryCount = one.queries.length;

    for (const title of ["Budget two", "Budget three", "Budget four"] as const) {
      await createDocumentAsHuman(db, actor, {
        placement: "task",
        taskId: scaffold.taskId,
        title,
        kind: "general",
        body: title,
        rationale: "Create another query budget fixture",
      });
    }
    const before = {
      proposals: await db.select().from(documentProposals),
      changes: await db.select().from(documentChangelog),
      attachments: await db.select().from(taskAttachments),
    };
    const many = observeTestDatabase(pglite);
    expect(await sidebar(many.db, scaffold)).toHaveLength(4);
    expect(many.queries).toHaveLength(oneQueryCount);
    expect(many.queries).toHaveLength(4);
    expect(many.queries.every((query) => /^select\b/i.test(query.sql.trim()))).toBe(true);
    expect({
      proposals: await db.select().from(documentProposals),
      changes: await db.select().from(documentChangelog),
      attachments: await db.select().from(taskAttachments),
    }).toEqual(before);
  });

  it("enforces owner membership and router input bounds without disclosing task existence", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const owner = await scaffoldTask(db, {
      taskNumber: 2713,
      taskSlug: "sidebar-router-auth",
      withWorker: false,
    });
    const outsider = await scaffoldTask(db, {
      taskNumber: 2714,
      taskSlug: "sidebar-router-outsider",
      withWorker: false,
    });
    await createDocumentAsHuman(
      db,
      { projectId: owner.projectId, userId: owner.userId },
      {
        placement: "task",
        taskId: owner.taskId,
        title: "Authorized row",
        kind: "general",
        body: "Visible to the owner",
        rationale: "Create an authorization fixture",
      },
    );
    const caller = (userId: string | null) =>
      appRouter.createCaller({
        db,
        session: userId === null ? null : { user: { id: userId }, session: {} },
        headers: new Headers(),
      } as never);

    await expect(
      caller(owner.userId)
        .task.documentsSlice({
          projectId: owner.projectId,
          taskId: owner.taskId,
        })
        .then((result) => result.documentSidebar),
    ).resolves.toHaveLength(1);
    await expect(
      caller(outsider.userId).task.documentsSlice({
        projectId: owner.projectId,
        taskId: owner.taskId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller(owner.userId).task.documentsSlice({
        projectId: outsider.projectId,
        taskId: owner.taskId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller(null).task.documentsSlice({ projectId: owner.projectId, taskId: owner.taskId }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await db.delete(members).where(eq(members.id, owner.membershipId));
    await expect(
      caller(owner.userId).task.documentsSlice({
        projectId: owner.projectId,
        taskId: owner.taskId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("keeps child staged attribution, resolves inherited tips, and lets goal pending proposals win", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const goal = await scaffoldTask(db, { taskNumber: 2720, withWorker: false });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const children: ScaffoldResult[] = [];
    for (const number of [2721, 2722, 2723]) {
      const id = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          ...(await fixtureCodePin(db, goal.projectId)),
          id,
          projectId: goal.projectId,
          number,
          slug: `sidebar-child-${String(number)}`,
          title: "Child",
          content: "Work",
          createdBy: goal.userId,
          workflowId: goal.workflowId,
          deliveryCode: "not_required",
          resultRequirement: "required",
          goalTaskId: goal.taskId,
          parentTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: goal.projectId },
      });
      children.push({ ...goal, taskId: id, taskNumber: number });
    }
    const [first, second, observer] = children;
    if (!first || !second || !observer) throw new Error("children missing");
    const actor = { projectId: goal.projectId, userId: goal.userId };
    const document = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Approved",
      kind: "general",
      body: "Base",
      rationale: "Base",
    });
    await grantDocumentAttachmentAsHuman(db, actor, {
      documentId: document.id,
      taskId: goal.taskId,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    const insertStaged = async (
      owner: ScaffoldResult,
      number: number,
      title: string,
      baseProposalId: string | null,
    ) => {
      const id = ulid();
      await db.insert(documentProposals).values({
        id,
        accountId: goal.accountId,
        documentProjectId: goal.projectId,
        documentId: document.id,
        number,
        taskProjectId: goal.projectId,
        taskId: owner.taskId,
        taskCycle: 1,
        baseRevisionId: document.revision.id,
        baseProposalId,
        rootProposalId: id,
        title,
        kind: "general",
        canonicalMarkdown: title,
        contentHash: title,
        rationale: title,
        createdByAgentWireName: "coordinator",
        state: "staged",
        decidedAt: new Date(),
      });
      return {
        id,
        ref: formatDocumentProposalRef(goal.projectSlug, 1, number, document.version),
      };
    };
    const firstProposal = await insertStaged(first, 1, "First contribution", null);
    const headId = ulid();
    await db.insert(goalDocumentHeads).values({
      id: headId,
      goalTaskId: goal.taskId,
      stagedInCycle: 1,
      documentProjectId: goal.projectId,
      documentId: document.id,
      proposalId: firstProposal.id,
    });
    expect((await sidebar(db, goal))?.[0]).toMatchObject({
      title: "First contribution",
      status: "updated",
      target: { kind: "proposal_diff", proposalRef: firstProposal.ref },
    });
    expect((await sidebar(db, observer))?.[0]).toMatchObject({
      title: "First contribution",
      status: "attached",
      target: { kind: "proposal_diff", proposalRef: firstProposal.ref },
    });
    const secondProposal = await insertStaged(second, 2, "Current goal tip", firstProposal.id);
    await db
      .update(goalDocumentHeads)
      .set({ proposalId: secondProposal.id, generation: 2 })
      .where(eq(goalDocumentHeads.id, headId));
    expect((await sidebar(db, first))?.[0]).toMatchObject({
      title: "First contribution",
      target: { kind: "proposal_diff", proposalRef: firstProposal.ref },
    });
    expect((await sidebar(db, second))?.[0]).toMatchObject({
      title: "Current goal tip",
      status: "updated",
      target: { kind: "proposal_diff", proposalRef: secondProposal.ref },
    });
    expect((await sidebar(db, goal))?.[0]).toMatchObject({
      title: "Current goal tip",
      target: { kind: "proposal_diff", proposalRef: secondProposal.ref },
    });
    expect((await sidebar(db, observer))?.[0]).toMatchObject({
      title: "Current goal tip",
      status: "attached",
      target: { kind: "proposal_diff", proposalRef: secondProposal.ref },
    });
    const pendingId = ulid();
    await db.insert(documentProposals).values({
      id: pendingId,
      accountId: goal.accountId,
      documentProjectId: goal.projectId,
      documentId: document.id,
      number: 3,
      taskProjectId: goal.projectId,
      taskId: goal.taskId,
      taskCycle: 1,
      baseRevisionId: document.revision.id,
      baseProposalId: secondProposal.id,
      rootProposalId: pendingId,
      title: "Goal pending wins",
      kind: "general",
      canonicalMarkdown: "Pending",
      contentHash: "pending",
      rationale: "Pending",
      createdByAgentWireName: "coordinator",
      createdAt: new Date("2020-01-01"),
    });
    expect((await sidebar(db, goal))?.[0]).toMatchObject({
      title: "Goal pending wins",
      target: {
        kind: "proposal_diff",
        proposalRef: formatDocumentProposalRef(goal.projectSlug, 1, 3, document.version),
      },
    });
    await db
      .update(taskStates)
      .set({ cycle: 2 })
      .where(inArray(taskStates.taskId, [goal.taskId, first.taskId]));
    expect((await sidebar(db, goal))?.[0]).toMatchObject({
      title: "Current goal tip",
      target: { kind: "proposal_diff", proposalRef: secondProposal.ref },
    });
    expect((await sidebar(db, first))?.[0]).toMatchObject({
      title: "First contribution",
      target: { kind: "proposal_diff", proposalRef: firstProposal.ref },
    });
    const before = await db.select().from(taskAttachments);
    await sidebar(db, observer);
    expect(await db.select().from(taskAttachments)).toEqual(before);
    await db
      .update(tasks)
      .set({ promotedToBacklogAt: new Date() })
      .where(eq(tasks.id, first.taskId));
    expect(await sidebar(db, first)).toEqual([]);
    await db
      .update(taskAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: goal.userId })
      .where(eq(taskAttachments.taskId, goal.taskId));
    expect(await sidebar(db, observer)).toEqual([]);
  });

  it("projects reserved create heads without a global revision and scopes inherited cross-project tips", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const goal = await scaffoldTask(db, { taskNumber: 2724, withWorker: false });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const source = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: 2725,
      withWorker: false,
    });
    const childId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        ...(await fixtureCodePin(db, goal.projectId)),
        id: childId,
        projectId: goal.projectId,
        number: 2726,
        slug: "cross-project-sidebar-child",
        title: "Child",
        content: "Work",
        createdBy: goal.userId,
        workflowId: goal.workflowId,
        deliveryCode: "not_required",
        resultRequirement: "required",
        goalTaskId: goal.taskId,
        parentTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: goal.projectId },
    });
    const child = { ...goal, taskId: childId };
    const external = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: source.userId },
      {
        placement: "library",
        title: "External approved",
        kind: "general",
        body: "Global",
        rationale: "Base",
      },
    );
    await grantDocumentAttachmentAsHuman(
      db,
      { projectId: source.projectId, userId: goal.userId },
      {
        documentId: external.id,
        taskId: goal.taskId,
        revisionId: external.revision.id,
        role: "reference",
        agentAccess: "read",
      },
    );
    const proposedId = ulid();
    await db.insert(documentProposals).values({
      id: proposedId,
      accountId: goal.accountId,
      documentProjectId: source.projectId,
      documentId: external.id,
      number: 1,
      taskProjectId: goal.projectId,
      taskId: goal.taskId,
      taskCycle: 1,
      baseRevisionId: external.revision.id,
      rootProposalId: proposedId,
      title: "External goal tip",
      kind: "general",
      canonicalMarkdown: "Private",
      contentHash: "private",
      rationale: "Private",
      createdByAgentWireName: "coordinator",
      state: "staged",
      decidedAt: new Date(),
    });
    await db.insert(goalDocumentHeads).values({
      id: ulid(),
      goalTaskId: goal.taskId,
      stagedInCycle: 1,
      documentProjectId: source.projectId,
      documentId: external.id,
      proposalId: proposedId,
    });
    expect((await sidebar(db, child))?.[0]).toMatchObject({
      title: "External goal tip",
      status: "attached",
      projectId: source.projectId,
      target: {
        kind: "proposal_diff",
        proposalRef: formatDocumentProposalRef(source.projectSlug, 1, 1, external.version),
      },
    });
    const reservedId = ulid();
    const createId = ulid();
    await db.insert(documents).values({
      id: reservedId,
      projectId: goal.projectId,
      placement: "library",
      seq: 1,
      state: "reserved",
    });
    await db.insert(documentProposals).values({
      id: createId,
      accountId: goal.accountId,
      documentProjectId: goal.projectId,
      documentId: reservedId,
      number: 1,
      taskProjectId: goal.projectId,
      taskId: childId,
      taskCycle: 1,
      rootProposalId: createId,
      title: "Private create",
      kind: "general",
      canonicalMarkdown: "Create",
      contentHash: "create",
      rationale: "Create",
      createdByAgentWireName: "coordinator",
      state: "staged",
      decidedAt: new Date(),
    });
    await db.insert(goalDocumentHeads).values({
      id: ulid(),
      goalTaskId: goal.taskId,
      stagedInCycle: 1,
      documentProjectId: goal.projectId,
      documentId: reservedId,
      proposalId: createId,
    });
    expect((await sidebar(db, goal))?.find((row) => row.title === "Private create")).toMatchObject({
      status: "created",
      target: {
        kind: "proposal_diff",
        proposalRef: formatDocumentProposalRef(goal.projectSlug, 1, 1, null),
      },
    });
    expect((await sidebar(db, child))?.find((row) => row.title === "Private create")).toMatchObject(
      { status: "created", target: { kind: "proposal_diff" } },
    );
    await db
      .update(taskAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: goal.userId })
      .where(eq(taskAttachments.taskId, goal.taskId));
    expect((await sidebar(db, child))?.some((row) => row.projectId === source.projectId)).toBe(
      false,
    );
    expect((await sidebar(db, goal))?.some((row) => row.projectId === source.projectId)).toBe(
      false,
    );
    expect(
      (await db.select().from(documentProposals).where(eq(documentProposals.id, createId)))[0]
        ?.state,
    ).toBe("staged");
    expect(
      (await db.select().from(documents).where(eq(documents.id, reservedId)))[0]?.currentRevisionId,
    ).toBeNull();
  });
});
