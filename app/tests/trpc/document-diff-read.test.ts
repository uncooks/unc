import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { resultDocumentProposalRef, resultDocumentRevisionDiff } from "@/components/result-items";
import { formatDocumentProposalRef, formatResultAttemptRef } from "@/lib/unc-ref";
import { getAuth } from "@/server/auth/auth";
import {
  documentChangelog,
  documentProposals,
  documents,
  members,
  projects,
  resultAttempts,
  resultItems,
  taskAttachments,
  taskResults,
  tasks,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import {
  createDocumentAsHuman,
  mcpCreateDocument,
  mcpUpdateDocument,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { pullEditableSlackCanvas } from "@/server/integrations/slack/canvas-round-trip-service";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  buildMcpSession,
  scaffoldTask,
  seedTaskOwners,
  signUpAndCreateOrganization,
} from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createParticipationPeer, participationContext } from "../helpers/task-participation";
import { revisionResultFixture, submitRevisionResult } from "../helpers/revision-result-fixtures";

vi.mock("@/server/integrations/slack/canvas-round-trip-service", () => ({
  pullEditableSlackCanvas: vi.fn(),
}));

const pullCanvas = vi.mocked(pullEditableSlackCanvas);

describe("browser document diff reads", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    pullCanvas.mockReset();
    await cleanup?.();
  });

  it("honors manager visibility and the host project deletion fence", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const task = await scaffoldTask(db, { withWorker: false });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      { title: "Manager proposal", kind: "general", body: "Private", rationale: "Draft it." },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, task.taskId));
    const peerId = await createParticipationPeer(db, task.accountId);
    const peer = appRouter.createCaller(participationContext(db, peerId, task.accountId));
    const creator = appRouter.createCaller(participationContext(db, task.userId, task.accountId));
    const input = {
      projectId: task.projectId,
      taskId: task.taskId,
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
    };
    await expect(peer.document.diff(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: `Task ${task.taskId} not found in project ${task.projectId}`,
    });
    await expect(creator.document.diff(input)).resolves.toMatchObject({
      to: { title: "Manager proposal" },
    });
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, task.projectId));
    await expect(creator.document.diff(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: `Task ${task.taskId} not found in project ${task.projectId}`,
    });
  });

  it("resolves reserved and live proposals to their persisted task without side effects", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-proposal-context@example.com",
      password: "password12345",
      handle: "document-proposal-context",
      organizationHandle: "document-proposal-context-org",
    });
    const createTask = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2691,
      taskSlug: "proposal-create-owner",
      withWorker: false,
    });
    const createSession = buildMcpSession(createTask, "coordinator");
    const created = await createDocumentProposal(
      db,
      createSession,
      { title: "Reserved", kind: "general", body: "Draft.", rationale: "Draft it." },
      documentProposalMutationCommand(createSession, "create_document", 91),
    );

    const source = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2692,
      taskSlug: "proposal-live-source",
      withWorker: false,
    });
    const host = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2693,
      taskSlug: "proposal-live-owner",
      withWorker: false,
    });
    const liveDocument = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: identity.userId },
      {
        placement: "library",
        title: "Live",
        kind: "general",
        body: "Revision one.",
        rationale: "Create it.",
      },
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const attachment = await caller.document.attach({
      projectId: source.projectId,
      documentId: liveDocument.id,
      taskId: host.taskId,
      revisionId: liveDocument.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    const current = await saveDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: identity.userId },
      {
        documentId: liveDocument.id,
        version: liveDocument.version,
        title: liveDocument.title,
        kind: liveDocument.kind,
        body: "Revision two.",
        rationale: "Move the source ahead of the attachment.",
      },
    );
    const hostSession = buildMcpSession(host, "coordinator");
    const updated = await updateDocumentProposal(
      db,
      hostSession,
      { ref: current.resultRef, body: "Proposed.", rationale: "Propose it." },
      documentProposalMutationCommand(hostSession, "update_document", 92),
    );
    const newest = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2694,
      taskSlug: "newest-unrelated-task",
      withWorker: false,
    });
    const [beforeAttachment] = await db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.id, attachment.id));
    const [beforeDocument] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, liveDocument.id));
    const [beforeProposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.taskId, host.taskId));

    await expect(
      caller.document.proposalContext({
        proposalRef: created.result_ref,
        contextProjectId: newest.projectId,
      }),
    ).resolves.toEqual({ projectId: createTask.projectId, taskId: createTask.taskId });
    await expect(
      caller.document.proposalContext({
        proposalRef: updated.result_ref,
        contextProjectId: newest.projectId,
      }),
    ).resolves.toEqual({ projectId: host.projectId, taskId: host.taskId });

    const [afterAttachment] = await db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.id, attachment.id));
    const [afterDocument] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, liveDocument.id));
    const [afterProposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.taskId, host.taskId));
    expect(afterAttachment).toEqual(beforeAttachment);
    expect(afterDocument).toEqual(beforeDocument);
    expect(afterProposal).toEqual(beforeProposal);
    expect(afterAttachment?.consumedRevisionId).toBe(liveDocument.revision.id);
    expect(afterAttachment?.consumedRevisionId).not.toBe(current.revision.id);
    expect(pullCanvas).not.toHaveBeenCalled();

    await db.update(documents).set({ sourceTaskId: null }).where(eq(documents.id, liveDocument.id));
    await db.delete(tasks).where(eq(tasks.id, source.taskId));
    await expect(
      caller.document.proposalContext({ proposalRef: updated.result_ref }),
    ).resolves.toEqual({ projectId: host.projectId, taskId: host.taskId });
  });

  it("does not disclose missing or wrong-account proposals and refuses ambiguous slugs", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const owner = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "proposal-context-owner@example.com",
      password: "password12345",
      handle: "proposal-context-owner",
      organizationHandle: "proposal-context-owner-org",
    });
    const stranger = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "proposal-context-stranger@example.com",
      password: "password12345",
      handle: "proposal-context-stranger",
      organizationHandle: "proposal-context-stranger-org",
    });
    const first = await scaffoldTask(db, {
      accountId: owner.organizationId,
      userId: owner.userId,
      taskNumber: 2711,
      taskSlug: "proposal-context-first",
      withWorker: false,
    });
    const firstSession = buildMcpSession(first, "coordinator");
    const firstProposal = await createDocumentProposal(
      db,
      firstSession,
      { title: "First", kind: "general", body: "First.", rationale: "Create first." },
      documentProposalMutationCommand(firstSession, "create_document", 111),
    );
    const ownerContext = await createTRPCContext(owner.headers);
    ownerContext.db = db;
    const ownerCaller = appRouter.createCaller(ownerContext);
    const strangerContext = await createTRPCContext(stranger.headers);
    strangerContext.db = db;
    const strangerCaller = appRouter.createCaller(strangerContext);

    await expect(
      strangerCaller.document.proposalContext({ proposalRef: firstProposal.result_ref }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      ownerCaller.document.proposalContext({
        proposalRef: formatDocumentProposalRef(first.projectSlug, 1, 999),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      ownerCaller.document.proposalContext({
        proposalRef: firstProposal.result_ref,
        contextProjectId: "missing-project",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const second = await scaffoldTask(db, {
      accountId: stranger.organizationId,
      userId: stranger.userId,
      taskNumber: 2712,
      taskSlug: "proposal-context-second",
      withWorker: false,
    });
    await db
      .update(projects)
      .set({ slug: first.projectSlug })
      .where(eq(projects.id, second.projectId));
    const secondSession = buildMcpSession(
      { ...second, projectSlug: first.projectSlug },
      "coordinator",
    );
    const secondProposal = await createDocumentProposal(
      db,
      secondSession,
      { title: "Second", kind: "general", body: "Second.", rationale: "Create second." },
      documentProposalMutationCommand(secondSession, "create_document", 112),
    );
    expect(secondProposal.result_ref).toBe(firstProposal.result_ref);
    await expect(
      ownerCaller.document.proposalContext({
        proposalRef: firstProposal.result_ref,
        contextProjectId: second.projectId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.insert(members).values({
      id: ulid(),
      organizationId: stranger.organizationId,
      userId: owner.userId,
      role: "member",
      createdAt: new Date(),
    });

    await expect(
      ownerCaller.document.proposalContext({ proposalRef: firstProposal.result_ref }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      ownerCaller.document.proposalContext({
        proposalRef: firstProposal.result_ref,
        contextProjectId: first.projectId,
      }),
    ).resolves.toEqual({ projectId: first.projectId, taskId: first.taskId });
  });

  it("refuses malformed, cross-document, wrong-base, and deleted-task identities", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "proposal-context-identity@example.com",
      password: "password12345",
      handle: "proposal-context-identity",
      organizationHandle: "proposal-context-identity-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2713,
      taskSlug: "proposal-context-identity",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: task.projectId, userId: identity.userId },
      {
        placement: "task",
        taskId: task.taskId,
        title: "Identity",
        kind: "general",
        body: "Approved.",
        rationale: "Create identity base.",
      },
    );
    const otherDocument = await createDocumentAsHuman(
      db,
      { projectId: task.projectId, userId: identity.userId },
      {
        placement: "task",
        taskId: task.taskId,
        title: "Other",
        kind: "general",
        body: "Other.",
        rationale: "Create another identity.",
      },
    );
    const session = buildMcpSession(task, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, body: "Proposed.", rationale: "Propose identity update." },
      documentProposalMutationCommand(session, "update_document", 113),
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const documentIdentities = await db
      .select({ id: documents.id, seq: documents.seq })
      .from(documents)
      .where(eq(documents.projectId, task.projectId));
    const documentIdentity = documentIdentities.find((row) => row.id === document.id);
    const otherIdentity = documentIdentities.find((row) => row.id === otherDocument.id);
    if (!documentIdentity || !otherIdentity) throw new Error("document identity fixture missing");
    const crossDocumentRef = formatDocumentProposalRef(
      task.projectSlug,
      otherIdentity.seq,
      1,
      document.version,
    );
    const wrongBaseRef = formatDocumentProposalRef(
      task.projectSlug,
      documentIdentity.seq,
      1,
      document.version + 1,
    );

    await expect(
      caller.document.proposalContext({ proposalRef: "not-a-proposal-ref" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.document.proposalContext({ proposalRef: crossDocumentRef }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.proposalContext({ proposalRef: wrongBaseRef }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await db
      .update(documentProposals)
      .set({ taskId: null, createdByAgentId: null })
      .where(
        and(
          eq(documentProposals.taskId, task.taskId),
          eq(documentProposals.documentId, document.id),
        ),
      );
    await db
      .update(documents)
      .set({ taskId: null, sourceTaskId: null })
      .where(eq(documents.projectId, task.projectId));
    await db.delete(tasks).where(eq(tasks.id, task.taskId));
    await expect(
      caller.document.proposalContext({ proposalRef: proposal.result_ref }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("returns a cumulative proposal diff bound to its exact Result attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-read@example.com",
      password: "password12345",
      handle: "document-diff-read",
      organizationHandle: "document-diff-read-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2701,
      taskSlug: "document-diff-read",
      withWorker: false,
    });
    const approved = await createDocumentAsHuman(
      db,
      { projectId: task.projectId, userId: identity.userId },
      {
        placement: "task",
        taskId: task.taskId,
        title: "Approved title",
        kind: "general",
        body: "Approved body.",
        rationale: "Create the approved base.",
      },
    );
    const session = buildMcpSession(task, "coordinator");
    const first = await updateDocumentProposal(
      db,
      session,
      { ref: approved.resultRef, title: "Proposed title", rationale: "Change the title." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const leaf = await updateDocumentProposal(
      db,
      session,
      { ref: first.result_ref, body: "Proposed body.", rationale: "Change the body." },
      documentProposalMutationCommand(session, "update_document", 2),
    );
    const [proposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.taskId, task.taskId))
      .then((rows) => rows.filter((row) => row.number === 2));
    if (!proposal) throw new Error("proposal fixture missing");
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({
      id: resultId,
      projectId: task.projectId,
      taskId: task.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId: task.projectId,
      taskId: task.taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId: task.coordinator.id,
      commandId: "document-diff-read-result",
      summary: "Review the document proposal.",
      requestHash: "a".repeat(64),
      validationRequired: false,
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: task.projectId,
      attemptId,
      position: 1,
      registeredType: "document_proposal",
      role: "primary",
      title: proposal.title,
      displayMetadata: {
        kind: "document_proposal",
        ref: leaf.result_ref,
        contentHash: proposal.contentHash,
      },
      documentId: proposal.documentId,
      documentProposalId: proposal.id,
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));
    const resultAttemptRef = formatResultAttemptRef(task.projectSlug, 1, 1);
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const request = {
      projectId: task.projectId,
      taskId: task.taskId,
      target: { kind: "proposal_diff" as const, proposalRef: leaf.result_ref },
      resultAttemptRef,
    };

    const read = await caller.document.diff(request);

    const fields = read.fields.map((field) =>
      field.field === "body"
        ? { field: field.field, before: field.before, after: field.after }
        : field,
    );
    expect({ ...read, fields }).toEqual({
      target: { kind: "proposal_diff", proposalRef: leaf.result_ref },
      resultAttemptRef,
      documentRef: approved.wire,
      fromRef: approved.resultRef,
      toRef: leaf.result_ref,
      document: {
        projectSlug: task.projectSlug,
        sequence: 1,
        placement: "task",
        sourceTaskRef: `unc://${task.projectSlug}/task/${String(task.taskNumber)}`,
        backing: "native",
      },
      from: {
        ref: approved.resultRef,
        sourceKind: "document_revision",
        title: "Approved title",
        kind: "general",
        body: "Approved body.",
      },
      to: {
        ref: leaf.result_ref,
        sourceKind: "document_proposal",
        title: "Proposed title",
        kind: "general",
        body: "Proposed body.",
      },
      fields: [
        { field: "title", before: "Approved title", after: "Proposed title" },
        {
          field: "body",
          before: "Approved body.",
          after: "Proposed body.",
        },
      ],
    });
    const bodyField = read.fields.find((field) => field.field === "body");
    expect(bodyField?.field === "body" ? bodyField.patch : null).toContain(
      `+++ ${leaf.result_ref}`,
    );
    expect(JSON.stringify(read)).not.toContain(proposal.id);

    await db
      .update(resultAttempts)
      .set({ state: "accepted" })
      .where(eq(resultAttempts.id, attemptId));
    await db
      .update(taskResults)
      .set({
        state: "accepted",
        acceptanceActorKind: "user",
        acceptanceActorId: identity.userId,
        acceptanceCause: "member_acceptance",
        acceptedAt: new Date(),
      })
      .where(eq(taskResults.id, resultId));
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      resultAttemptRef,
      toRef: leaf.result_ref,
    });

    await db
      .update(taskResults)
      .set({
        state: "open",
        acceptanceActorKind: null,
        acceptanceActorId: null,
        acceptanceCause: null,
        acceptedAt: null,
      })
      .where(eq(taskResults.id, resultId));
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, attemptId));
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      resultAttemptRef,
      toRef: leaf.result_ref,
    });

    await db
      .update(resultAttempts)
      .set({ state: "invalidated" })
      .where(eq(resultAttempts.id, attemptId));
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      resultAttemptRef,
      toRef: leaf.result_ref,
    });
    await expect(
      caller.document.diff({
        ...request,
        resultAttemptRef: formatResultAttemptRef(task.projectSlug, 1, 999),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.diff({
        ...request,
        target: { kind: "proposal_diff", proposalRef: first.result_ref },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const currentAttemptId = ulid();
    await db.insert(resultAttempts).values({
      id: currentAttemptId,
      projectId: task.projectId,
      taskId: task.taskId,
      resultId,
      cycle: 1,
      attemptNumber: 2,
      coordinatorAgentId: task.coordinator.id,
      commandId: "document-diff-read-current-result",
      summary: "A newer attempt without the frozen proposal.",
      requestHash: "b".repeat(64),
      validationRequired: false,
    });
    await db.update(taskResults).set({ currentAttemptId }).where(eq(taskResults.id, resultId));

    await expect(caller.document.diff(request)).resolves.toMatchObject({
      resultAttemptRef,
      toRef: leaf.result_ref,
    });
    await expect(
      caller.document.diff({
        ...request,
        resultAttemptRef: formatResultAttemptRef(task.projectSlug, 1, 2),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await db.delete(documentProposals).where(eq(documentProposals.id, proposal.id));
    await expect(caller.document.diff(request)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reads reserved create proposals from empty and omits unchanged revision fields", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-create@example.com",
      password: "password12345",
      handle: "document-diff-create",
      organizationHandle: "document-diff-create-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2702,
      taskSlug: "document-diff-create",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const created = await createDocumentProposal(
      db,
      session,
      { title: "New guide", kind: "general", body: "First body.", rationale: "Draft it." },
      documentProposalMutationCommand(session, "create_document", 3),
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);

    const createRead = await caller.document.diff({
      projectId: task.projectId,
      taskId: task.taskId,
      target: { kind: "proposal_diff", proposalRef: created.result_ref },
    });
    expect(createRead.from).toBeNull();
    expect(createRead.fromRef).toBeNull();
    expect(createRead.fields.map((field) => field.field)).toEqual(["title", "kind", "body"]);

    const approved = await createDocumentAsHuman(
      db,
      { projectId: task.projectId, userId: identity.userId },
      {
        placement: "task",
        taskId: task.taskId,
        title: "Stable title",
        kind: "general",
        body: "Before.",
        rationale: "Create history.",
      },
    );
    const updated = await saveDocumentAsHuman(
      db,
      { projectId: task.projectId, userId: identity.userId },
      {
        documentId: approved.id,
        version: approved.version,
        title: approved.title,
        kind: approved.kind,
        body: "After.",
        rationale: "Change only the body.",
      },
    );
    const revisionRead = await caller.document.diff({
      projectId: task.projectId,
      taskId: task.taskId,
      target: {
        kind: "revision_diff",
        documentRef: approved.wire,
        fromRef: approved.resultRef,
        toRef: updated.resultRef,
      },
    });
    expect(revisionRead.fields).toHaveLength(1);
    expect(revisionRead.fields[0]).toMatchObject({
      field: "body",
      before: "Before.",
      after: "After.",
    });
  });

  it("requires the proposal task lineage and a current cross-project attachment", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-attachment@example.com",
      password: "password12345",
      handle: "document-diff-attachment",
      organizationHandle: "document-diff-attachment-org",
    });
    const source = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2703,
      taskSlug: "document-diff-source",
      withWorker: false,
    });
    const host = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2704,
      taskSlug: "document-diff-host",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: identity.userId },
      {
        placement: "library",
        title: "Shared guide",
        kind: "general",
        body: "Approved.",
        rationale: "Create a shared guide.",
      },
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    await caller.document.attach({
      projectId: source.projectId,
      documentId: document.id,
      taskId: host.taskId,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    const session = buildMcpSession(host, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, body: "Proposed.", rationale: "Propose a shared update." },
      documentProposalMutationCommand(session, "update_document", 4),
    );
    const request = {
      projectId: host.projectId,
      taskId: host.taskId,
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
    };
    await expect(
      caller.document.proposalContext({ proposalRef: proposal.result_ref }),
    ).resolves.toEqual({ projectId: host.projectId, taskId: host.taskId });
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      fromRef: document.resultRef,
      toRef: proposal.result_ref,
    });

    await caller.document.revoke({
      projectId: source.projectId,
      documentId: document.id,
      taskId: host.taskId,
    });
    await expect(
      caller.document.proposalContext({ proposalRef: proposal.result_ref }),
    ).resolves.toEqual({ projectId: host.projectId, taskId: host.taskId });
    await expect(caller.document.diff(request)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.diff({ ...request, projectId: source.projectId, taskId: source.taskId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("reads only the frozen non-adjacent revision pair of the exact Result attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "revision-result-diff-read@example.com",
      password: "password12345",
      handle: "revision-result-read",
      organizationHandle: "revision-result-read-org",
    });
    const f = await revisionResultFixture(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
    });
    const submitted = await submitRevisionResult(db, f);
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const request = {
      projectId: f.task.projectId,
      taskId: f.task.taskId,
      resultAttemptRef: submitted.attemptRef,
      target: {
        kind: "revision_diff" as const,
        documentRef: f.first.wire,
        fromRef: f.first.resultRef,
        toRef: f.current.resultRef,
      },
    };
    const read = await caller.document.diff(request);
    expect(read).toMatchObject({
      resultAttemptRef: submitted.attemptRef,
      fromRef: f.first.resultRef,
      toRef: f.current.resultRef,
      from: { body: f.first.body },
      to: { body: f.current.body },
      fields: [{ field: "body", before: f.first.body, after: f.current.body }],
    });
    const body = read.fields.find((field) => field.field === "body");
    expect(body?.field === "body" ? body.patch : null).toContain("-Original");
    expect(body?.field === "body" ? body.patch : null).not.toContain("Middle");
    for (const target of [
      { ...request.target, fromRef: f.second.resultRef },
      { ...request.target, fromRef: null },
      { ...request.target, toRef: f.second.resultRef },
    ]) {
      await expect(caller.document.diff({ ...request, target })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
    await expect(
      caller.document.diff({ ...request, resultAttemptRef: undefined }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const otherTask = await caller.task.create({
      projectId: f.task.projectId,
      workflowId: f.task.workflowId,
      slug: "other-revision-result-owner",
      title: "Other Result owner",
      content: "Separate task",
      deliverable: "answer",
    });
    await expect(caller.document.diff({ ...request, taskId: otherTask.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const nextAttemptId = ulid();
    await db.insert(resultAttempts).values({
      id: nextAttemptId,
      projectId: f.task.projectId,
      taskId: f.task.taskId,
      resultId: submitted.resultId,
      cycle: 1,
      attemptNumber: 2,
      commandId: "next-revision-attempt",
      summary: "A different attempt",
      requestHash: "b".repeat(64),
      validationRequired: false,
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: nextAttemptId })
      .where(eq(taskResults.id, submitted.resultId));
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, submitted.attemptId));
    await expect(
      caller.document.diff({
        ...request,
        resultAttemptRef: formatResultAttemptRef(f.task.projectSlug, 1, 2),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.document.diff(request)).resolves.toEqual(read);
    await saveDocumentAsHuman(db, f.actor, {
      documentId: f.first.id,
      version: f.current.version,
      title: "Later document title",
      kind: "general",
      body: "Later live body",
      rationale: "Advance beyond historical Result evidence.",
    });
    await expect(caller.document.diff(request)).resolves.toEqual(read);
  });
  it("opens the frozen Result revision diff from the task view after a project rename", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "renamed-revision-diff@example.com",
      password: "password12345",
      handle: "renamed-revision-diff",
      organizationHandle: "renamed-revision-diff-org",
    });
    const f = await revisionResultFixture(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
    });
    const submitted = await submitRevisionResult(db, f);
    const stored = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.attemptId, submitted.attemptId));
    const slug = "renamed-revision-diff";
    await db.update(projects).set({ slug }).where(eq(projects.id, f.task.projectId));
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const view = await loadTaskResultViews(db, f.task.taskId);
    const attempt = view.currentResult?.attempts.at(-1);
    const item = attempt?.items.find((item) => item.type === "document_revision");
    if (!attempt || !item) throw new Error("renamed revision Result item missing");
    const target = resultDocumentRevisionDiff(item);
    if (!target) throw new Error("renamed revision diff target missing");
    expect(
      resultDocumentRevisionDiff({ ...item, displayMetadata: { document: f.current.resultRef } }),
    ).toEqual(target);
    const renamed = (ref: string) => ref.replace(`unc://${f.task.projectSlug}/`, `unc://${slug}/`);
    expect(target).toEqual({
      documentRef: renamed(f.first.wire),
      fromRef: renamed(f.first.resultRef),
      toRef: renamed(f.current.resultRef),
    });
    const request = {
      projectId: f.task.projectId,
      taskId: f.task.taskId,
      resultAttemptRef: attempt.ref,
      target: { kind: "revision_diff" as const, ...target },
    };
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      fromRef: target.fromRef,
      toRef: target.toRef,
      from: { body: f.first.body },
      to: { body: f.current.body },
    });
    await expect(
      caller.document.diff({
        ...request,
        target: { ...request.target, fromRef: renamed(f.second.resultRef) },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.diff({
        ...request,
        target: { ...request.target, toRef: f.current.resultRef },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await db.select().from(resultItems).where(eq(resultItems.attemptId, submitted.attemptId)),
    ).toEqual(stored);
  });

  it("opens a Result proposal diff from the task view after a project rename", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "renamed-proposal-diff@example.com",
      password: "password12345",
      handle: "renamed-proposal-diff",
      organizationHandle: "renamed-proposal-diff-org",
    });
    const f = await revisionResultFixture(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
    });
    const session = buildMcpSession(f.task, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: f.current.resultRef,
        body: "Proposed after review.",
        rationale: "Propose revision four.",
      },
      documentProposalMutationCommand(session, "update_document", 301),
    );
    const submitted = await submitRevisionResult(db, f, "renamed-proposal-submit", [
      proposal.result_ref,
    ]);
    const stored = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.attemptId, submitted.attemptId));
    const slug = "renamed-proposal-diff";
    await db.update(projects).set({ slug }).where(eq(projects.id, f.task.projectId));
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const view = await loadTaskResultViews(db, f.task.taskId);
    const attempt = view.currentResult?.attempts.at(-1);
    const item = attempt?.items.find((item) => item.type === "document_proposal");
    if (!attempt || !item) throw new Error("renamed proposal Result item missing");
    const proposalRef = resultDocumentProposalRef(item);
    if (!proposalRef) throw new Error("renamed proposal diff target missing");
    expect(
      resultDocumentProposalRef({ ...item, displayMetadata: { ref: proposal.result_ref } }),
    ).toBe(proposalRef);
    expect(proposalRef).toBe(
      proposal.result_ref.replace(`unc://${f.task.projectSlug}/`, `unc://${slug}/`),
    );
    const request = {
      projectId: f.task.projectId,
      taskId: f.task.taskId,
      resultAttemptRef: attempt.ref,
      target: { kind: "proposal_diff" as const, proposalRef },
    };
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      fromRef: f.current.resultRef.replace(`unc://${f.task.projectSlug}/`, `unc://${slug}/`),
      toRef: proposalRef,
      to: { body: "Proposed after review." },
    });
    await expect(
      caller.document.diff({
        ...request,
        target: { ...request.target, proposalRef: proposal.result_ref },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await db.select().from(resultItems).where(eq(resultItems.attemptId, submitted.attemptId)),
    ).toEqual(stored);
  });
  it("reads revisions the task wrote by create, update, patch and a human save, and no others", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-task-writes@example.com",
      password: "password12345",
      handle: "document-diff-task-writes",
      organizationHandle: "document-diff-task-writes-org",
    });
    const writer = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2711,
      taskSlug: "document-diff-writer",
      withWorker: false,
    });
    const other = { projectId: writer.projectId, taskId: ulid() };
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: other.taskId,
        projectId: writer.projectId,
        workflowId: writer.workflowId,
        number: 2712,
        slug: "document-diff-other",
        title: "Other task",
        content: "Did not write the notes.",
        requirePlanApproval: false,
        createdBy: identity.userId,
      }),
    );
    await seedTaskOwners(db);
    const session = buildMcpSession(writer, "coordinator", { taskDeliveryCode: "not_required" });
    const created = await mcpCreateDocument(db, session, {
      title: "Task notes",
      kind: "general",
      body: "One.",
      rationale: "Create task notes.",
    });
    const updated = await mcpUpdateDocument(db, session, {
      document_id: created.wire,
      version: created.version,
      body: "Two.",
      rationale: "Update task notes.",
    });
    const patched = await mcpUpdateDocument(db, session, {
      document_id: created.wire,
      version: updated.version,
      body: "Three.",
      rationale: "Patch task notes.",
    });
    await db
      .update(documentChangelog)
      .set({ action: "patch" })
      .where(
        and(
          eq(documentChangelog.documentIdSnapshot, created.id),
          eq(documentChangelog.documentVersion, patched.version),
        ),
      );
    const saved = await saveDocumentAsHuman(
      db,
      { projectId: writer.projectId, userId: identity.userId },
      {
        documentId: created.id,
        version: patched.version,
        title: patched.title,
        kind: patched.kind,
        body: "Four.",
        rationale: "Edit task notes by hand.",
      },
    );
    expect([created, updated, patched, saved].map((view) => view.version)).toEqual([1, 2, 3, 4]);
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const documentRef = created.wire;
    const revisions = [created, updated, patched, saved].map((view) => view.resultRef);
    const revision = (version: number) => revisions[version - 1] ?? "";
    const read = (task: { projectId: string; taskId: string }, from: number | null, to: number) =>
      caller.document.diff({
        projectId: task.projectId,
        taskId: task.taskId,
        target: {
          kind: "revision_diff",
          documentRef,
          fromRef: from === null ? null : revision(from),
          toRef: revision(to),
        },
      });

    await expect(read(writer, null, 1)).resolves.toMatchObject({ toRef: revision(1) });
    await expect(read(writer, 1, 2)).resolves.toMatchObject({ to: { body: "Two." } });
    await expect(read(writer, 2, 3)).resolves.toMatchObject({ to: { body: "Three." } });
    await expect(read(writer, 3, 4)).resolves.toMatchObject({ to: { body: "Four." } });
    await expect(read(writer, 1, 3)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(read(writer, 1, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(read(other, 2, 3)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
