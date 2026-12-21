import { fixtureCodePin } from "../helpers/fixtures";
import {
  createParticipationPeer,
  expectTaskParticipation,
  participationContext,
} from "../helpers/task-participation";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { resultDocumentRevisionDiff } from "@/components/result-items";
import { formatResultAttemptRef } from "@/lib/unc-ref";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  documentProposals,
  events,
  pendingAgentInputs,
  projects,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import {
  createDocumentAsHuman,
  mcpUpdateNativeDocument,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";
import { buildMcpSession, scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { revisionResultFixture, submitRevisionResult } from "../helpers/revision-result-fixtures";

describe("document diff comments", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => cleanup?.());

  it("admits only the creator to comment on a private manager-task diff", async () => {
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
    const source = await scaffoldTask(db, {
      accountId: task.accountId,
      userId: task.userId,
      withWorker: false,
    });
    const cited = await citableDocument(db, { projectId: source.projectId, userId: task.userId });
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, source.projectId));
    const comment = {
      field: "title" as const,
      side: "after" as const,
      quote: "Manager proposal",
      body: "Clarify the title.",
    };
    const input = {
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "manager-diff-comment",
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
      comments: [comment],
    };

    const withCitation = {
      ...input,
      comments: [{ ...comment, body: `Follow ${cited.wire}.` }],
    };
    const unavailable = {
      code: "NOT_FOUND",
      message: "Document diff target is unavailable",
    };
    await expect(
      peer.document.submitDiffComments({ ...withCitation, taskId: ulid() }),
    ).rejects.toMatchObject(unavailable);
    await expect(peer.document.submitDiffComments(withCitation)).rejects.toMatchObject(unavailable);
    await expect(creator.document.submitDiffComments(withCitation)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.taskId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, task.taskId), eq(events.eventType, "UserDocumentDiffComments")),
        ),
    ).toEqual([]);
    await expect(creator.document.submitDiffComments(input)).resolves.toMatchObject({
      ok: true,
      replayed: false,
    });
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, task.projectId));
    await expect(
      creator.document.submitDiffComments({ ...input, commandId: "deleting-host-diff-comment" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("records one audit event that is the transcript turn and one exact pending message on replay", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-comments@example.com",
      password: "password12345",
      handle: "document-diff-comments",
      organizationHandle: "document-diff-comments-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2501,
      taskSlug: "document-diff-comments",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Deployment guide",
        kind: "general",
        body: "# Deploy\n\nShip it.",
        rationale: "Draft the guide.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const peerId = await createParticipationPeer(db, task.accountId);
    const caller = appRouter.createCaller(participationContext(db, peerId, task.accountId));
    const beforeState = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.taskId))
      .then((rows) => rows[0]);
    const request = {
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "document-comments-1",
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body" as const,
          side: "after" as const,
          line: 3,
          quote: "Ship it.",
          body: "Name the environment.",
        },
        {
          field: "title" as const,
          side: "after" as const,
          quote: "Deployment guide",
          body: "Use the service name.",
        },
      ],
    };

    const outsider = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-comments-outsider@example.com",
      password: "password12345",
      handle: "document-diff-comments-outsider",
      organizationHandle: "document-diff-comments-outsider-org",
    });
    const outsiderContext = await createTRPCContext(outsider.headers);
    outsiderContext.db = db;
    await expect(
      appRouter.createCaller(outsiderContext).document.submitDiffComments(request),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(caller.document.submitDiffComments(request)).resolves.toMatchObject({
      ok: true,
      replayed: false,
    });
    await expectTaskParticipation(db, task.taskId, task.userId, [peerId]);
    const [audit] = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, task.taskId), eq(events.eventType, "UserDocumentDiffComments")));
    expect(audit?.payload).toMatchObject({
      type: "UserDocumentDiffComments",
      userId: peerId,
      commandId: request.commandId,
      target: request.target,
      commentCount: 2,
      comments: request.comments,
    });
    if (!audit) throw new Error("document comment audit event missing");
    expect(audit.payload).toMatchObject({
      requestHash: hashTaskStatePayload({
        projectId: request.projectId,
        taskId: request.taskId,
        target: request.target,
        comments: request.comments,
      }),
    });
    const wire = uiEventWireFromRow(audit);
    expect(wire.payload).toEqual({
      type: "UserDocumentDiffComments",
      userId: peerId,
      target: request.target,
      commentCount: 2,
      comments: request.comments,
    });
    // The audit row is the person's turn; the coordinator's copy is recorded
    // once beside it, linked to its pending row.
    const recorded = await db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, task.taskId), eq(events.eventType, "SystemInput")));
    const queued = await db
      .select({ id: pendingAgentInputs.id, payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, task.taskId));
    expect(recorded).not.toHaveLength(0);
    expect(
      recorded.map(({ payload }) =>
        payload.type === "SystemInput" ? [payload.pendingInputId, payload.text] : null,
      ),
    ).toEqual(queued.map((row) => [row.id, row.payload]));
    expect(mapUiEventWiresToTranscriptEvents([wire])).toEqual([
      expect.objectContaining({
        kind: "user-act",
        variant: "document-commented",
        documentTarget: request.target,
        documentComments: request.comments,
      }),
    ]);
    const [pending] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, task.taskId));
    expect(pending).toMatchObject({
      targetAgentId: task.coordinator.id,
      notificationId: `document-diff-comments:${audit.id}`,
      triggeringEventId: audit.id,
      refId: audit.id,
      payload: `The user commented on document proposal ${proposal.result_ref}:\n\n[1] body, line 3\n> Ship it.\n\nName the environment.\n\n[2] title\n> Deployment guide\n\nUse the service name.`,
    });

    await expect(caller.document.submitDiffComments(request)).resolves.toMatchObject({
      ok: true,
      eventId: audit.id,
      replayed: true,
    });
    await expect(
      caller.document.submitDiffComments({ ...request, feedback: "  " }),
    ).resolves.toMatchObject({
      ok: true,
      eventId: audit.id,
      replayed: true,
    });
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserDocumentDiffComments")),
    ).toHaveLength(1);
    // The replay adds neither a second delivery nor a second transcript row.
    expect(await db.select().from(events).where(eq(events.eventType, "SystemInput"))).toHaveLength(
      1,
    );
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
    await expectTaskParticipation(db, task.taskId, task.userId, [peerId]);
    const changedComment = request.comments[0];
    if (!changedComment) throw new Error("comment fixture missing");
    await expect(
      caller.document.submitDiffComments({
        ...request,
        comments: [{ ...changedComment, body: "Different body." }],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const afterState = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.taskId))
      .then((rows) => rows[0]);
    expect(afterState).toEqual(beforeState);
    expect(
      await db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.taskId, task.taskId)),
    ).toEqual([{ state: "pending" }]);
  });

  it("accepts general feedback alone, grants its references, and binds replay to its content", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const task = await scaffoldTask(db, { withWorker: false });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      { title: "Guide", kind: "general", body: "Guide body.", rationale: "Draft." },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const caller = appRouter.createCaller(participationContext(db, task.userId, task.accountId));
    const cited = await citableDocument(db, { projectId: task.projectId, userId: task.userId });
    const request = {
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "general-feedback",
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
      comments: [],
    };
    await expect(caller.document.submitDiffComments(request)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.document.submitDiffComments({ ...request, feedback: "  " }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.document.submitDiffComments({ ...request, feedback: "a".repeat(8193) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const feedback = `Follow ${cited.wire}.`;
    const result = await caller.document.submitDiffComments({
      ...request,
      feedback: `  ${feedback}  `,
    });
    const [audit] = await db.select().from(events).where(eq(events.id, result.eventId));
    if (!audit) throw new Error("feedback audit event missing");
    expect(audit.payload).toMatchObject({
      type: "UserDocumentDiffComments",
      commentCount: 0,
      comments: [],
      feedback,
    });
    expect(await attachedDocumentIds(db, task.taskId)).toContain(cited.id);
    const wire = uiEventWireFromRow(audit);
    expect(wire.payload).toMatchObject({ commentCount: 0, feedback });
    expect(mapUiEventWiresToTranscriptEvents([wire])).toMatchObject([
      { kind: "user-act", variant: "document-commented", feedback },
    ]);
    const [queued] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.triggeringEventId, audit.id));
    expect(queued?.payload).toBe(
      `The user commented on document proposal ${proposal.result_ref}:\n\nAdditional feedback:\n\n${feedback}`,
    );
    await expect(
      caller.document.submitDiffComments({ ...request, feedback }),
    ).resolves.toMatchObject({ eventId: result.eventId, replayed: true });
    await expect(
      caller.document.submitDiffComments({ ...request, feedback: "Different" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const combined = await caller.document.submitDiffComments({
      ...request,
      commandId: "combined-feedback",
      comments: [{ field: "body", side: "after", quote: "Guide body.", body: "Clarify." }],
      feedback: "Overall note",
    });
    const [combinedAudit] = await db.select().from(events).where(eq(events.id, combined.eventId));
    expect(combinedAudit?.payload).toMatchObject({ commentCount: 1, feedback: "Overall note" });
    const [combinedQueue] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.triggeringEventId, combined.eventId));
    expect(combinedQueue?.payload).toContain(
      "[1] body\n> Guide body.\n\nClarify.\n\nAdditional feedback:\n\nOverall note",
    );
  });

  it("grants the documents comment bodies cite", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-grant@example.com",
      password: "password12345",
      handle: "document-diff-grant",
      organizationHandle: "document-diff-grant-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2502,
      taskSlug: "document-diff-grant",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      { title: "Guide", kind: "general", body: "# Guide\n\nShip it.", rationale: "Draft." },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const cited = await citableDocument(db, { projectId: task.projectId, userId: identity.userId });
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    await appRouter.createCaller(context).document.submitDiffComments({
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "document-comments-grant",
      target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body",
          side: "after",
          line: 3,
          quote: "Ship it.",
          body: `Follow ${cited.wire}.`,
        },
      ],
    });
    expect(await attachedDocumentIds(db, task.taskId)).toEqual([cited.id]);
  });

  it("requires a current cross-project attachment for the exact proposal", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-revoked@example.com",
      password: "password12345",
      handle: "document-diff-revoked",
      organizationHandle: "document-diff-revoked-org",
    });
    const source = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2502,
      taskSlug: "document-diff-source",
      withWorker: false,
    });
    const host = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2503,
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
        body: "Approved body.",
        rationale: "Create shared source.",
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
      role: "dependency",
      agentAccess: "edit",
    });
    const session = buildMcpSession(host, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, body: "Proposed body.", rationale: "Update shared source." },
      documentProposalMutationCommand(session, "update_document", 2),
    );
    await caller.document.revoke({
      projectId: source.projectId,
      documentId: document.id,
      taskId: host.taskId,
    });

    await expect(
      caller.document.submitDiffComments({
        projectId: host.projectId,
        taskId: host.taskId,
        commandId: "document-comments-revoked",
        target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
        comments: [
          {
            field: "body",
            side: "after",
            quote: "Proposed",
            body: `Revise this: ${document.resultRef}`,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await attachedDocumentIds(db, host.taskId)).toEqual([]);
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserDocumentDiffComments")),
    ).toHaveLength(0);
  });

  it("accepts only a revision history edge attributed to the task", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-revision-comments@example.com",
      password: "password12345",
      handle: "document-revision-comments",
      organizationHandle: "document-revision-comments-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2505,
      taskSlug: "document-revision-comments",
      withWorker: false,
    });
    const actor = { projectId: task.projectId, userId: identity.userId };
    const created = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: task.taskId,
      title: "Task guide",
      kind: "general",
      body: "First revision.",
      rationale: "Create task guide.",
    });
    const updated = await saveDocumentAsHuman(db, actor, {
      documentId: created.id,
      version: created.version,
      title: created.title,
      kind: created.kind,
      body: "Second revision.",
      rationale: "Update task guide.",
    });
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    await expect(
      caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "document-revision-comments-1",
        target: {
          kind: "revision_diff",
          documentRef: created.wire,
          fromRef: created.resultRef,
          toRef: updated.resultRef,
        },
        comments: [
          {
            field: "body",
            side: "after",
            line: 1,
            quote: "Second revision.",
            body: "Explain why.",
          },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });
    const [pending] = await db
      .select({ payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, task.taskId));
    expect(pending?.payload).toBe(
      `The user commented on document diff ${created.resultRef} -> ${updated.resultRef}:\n\n[1] body, line 1\n> Second revision.\n\nExplain why.`,
    );

    const library = await createDocumentAsHuman(db, actor, {
      placement: "library",
      title: "Library guide",
      kind: "general",
      body: "Library revision.",
      rationale: "Create library guide.",
    });
    await expect(
      caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "document-revision-comments-unattributed",
        target: {
          kind: "revision_diff",
          documentRef: library.wire,
          fromRef: null,
          toRef: library.resultRef,
        },
        comments: [
          {
            field: "body",
            side: "after",
            quote: "Library revision.",
            body: "This task cannot claim it.",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("validates exact Result context without changing Result or task state", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-result-comments@example.com",
      password: "password12345",
      handle: "document-result-comments",
      organizationHandle: "document-result-comments-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2504,
      taskSlug: "document-result-comments",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Review guide",
        kind: "general",
        body: "Review this.",
        rationale: "Create Result proposal.",
      },
      documentProposalMutationCommand(session, "create_document", 3),
    );
    const [proposalRow] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.taskId, task.taskId));
    if (!proposalRow) throw new Error("proposal fixture missing");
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
      commandId: "submit-document-result",
      summary: "Document Result",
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
      title: proposalRow.title,
      displayMetadata: {
        kind: "document_proposal",
        ref: proposal.result_ref,
        contentHash: proposalRow.contentHash,
      },
      documentId: proposalRow.documentId,
      documentProposalId: proposalRow.id,
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));
    const attemptRef = formatResultAttemptRef(task.projectSlug, 1, 1);
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const beforeState = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.taskId))
      .then((rows) => rows[0]);

    await expect(
      caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "document-result-comments-stale",
        target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
        resultAttemptRef: formatResultAttemptRef(task.projectSlug, 1, 2),
        comments: [{ field: "body", side: "after", quote: "Review", body: "Add detail." }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await caller.document.submitDiffComments({
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "document-result-comments-1",
      target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
      resultAttemptRef: attemptRef,
      comments: [{ field: "body", side: "after", quote: "Review", body: "Add detail." }],
    });
    const [pending] = await db
      .select({ payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, task.taskId));
    expect(pending?.payload).toBe(
      `The user commented on document proposal ${proposal.result_ref} while reviewing ${attemptRef}. The Result remains pending and has not been rejected:\n\n[1] body\n> Review\n\nAdd detail.`,
    );
    expect(
      await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attemptId)),
    ).toEqual([{ state: "submitted" }]);
    expect(
      await db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.taskId, task.taskId)),
    ).toEqual([{ state: "pending" }]);
    expect(
      await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.taskId))
        .then((rows) => rows[0]),
    ).toEqual(beforeState);
  });
  it("comments on the frozen Result revision pair without changing review state", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "revision-result-comments@example.com",
      password: "password12345",
      handle: "revision-result-comments",
      organizationHandle: "revision-result-comments-org",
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
      commandId: "frozen-revision-feedback",
      resultAttemptRef: submitted.attemptRef,
      target: {
        kind: "revision_diff" as const,
        documentRef: f.first.wire,
        fromRef: f.first.resultRef,
        toRef: f.current.resultRef,
      },
      comments: [
        {
          field: "body" as const,
          side: "after" as const,
          line: 1,
          quote: "Final",
          body: "Explain the final choice.",
        },
      ],
    };
    for (const target of [
      { ...request.target, fromRef: f.second.resultRef },
      { ...request.target, fromRef: null },
      { ...request.target, toRef: f.second.resultRef },
    ]) {
      await expect(
        caller.document.submitDiffComments({ ...request, target }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await expect(
      caller.document.submitDiffComments({
        ...request,
        resultAttemptRef: formatResultAttemptRef(f.task.projectSlug, 1, 2),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const otherTask = await caller.task.create({
      projectId: f.task.projectId,
      workflowId: f.task.workflowId,
      slug: "other-revision-comment-owner",
      title: "Other owner",
      content: "Separate task",
      deliverable: "answer",
    });
    await expect(
      caller.document.submitDiffComments({ ...request, taskId: otherTask.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    const beforeResults = await db.select().from(taskResults);
    const beforeAttempts = await db.select().from(resultAttempts);
    const beforeState = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, f.task.taskId));
    await expect(caller.document.submitDiffComments(request)).resolves.toMatchObject({
      ok: true,
      replayed: false,
    });
    await expect(caller.document.submitDiffComments(request)).resolves.toMatchObject({
      ok: true,
      replayed: true,
    });
    expect(await db.select().from(taskResults)).toEqual(beforeResults);
    expect(await db.select().from(resultAttempts)).toEqual(beforeAttempts);
    expect(await db.select().from(taskStates).where(eq(taskStates.taskId, f.task.taskId))).toEqual(
      beforeState,
    );
    const audits = await db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, f.task.taskId), eq(events.eventType, "UserDocumentDiffComments")),
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.payload).toMatchObject({
      resultAttemptRef: submitted.attemptRef,
      target: request.target,
      commentCount: 1,
      comments: request.comments,
    });
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.task.taskId));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.payload).toContain(`${f.first.resultRef} -> ${f.current.resultRef}`);
    expect(inputs[0]?.payload).toContain(`while reviewing ${submitted.attemptRef}`);
    expect(inputs[0]?.payload).toContain("The Result remains pending and has not been rejected");

    const nextAttemptId = ulid();
    await db.insert(resultAttempts).values({
      id: nextAttemptId,
      projectId: f.task.projectId,
      taskId: f.task.taskId,
      resultId: submitted.resultId,
      cycle: 1,
      attemptNumber: 2,
      commandId: "superseding-revision-attempt",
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
    const readRequest = {
      projectId: request.projectId,
      taskId: request.taskId,
      target: request.target,
      resultAttemptRef: request.resultAttemptRef,
    };
    await expect(caller.document.diff(readRequest)).resolves.toMatchObject({
      fromRef: f.first.resultRef,
      toRef: f.current.resultRef,
    });
    await expect(
      caller.document.submitDiffComments({ ...request, commandId: "historical-revision-feedback" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.task.taskId)),
    ).toEqual(inputs);
  });
  it("reads and comments on a task-created revision from its frozen empty base", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "revision-result-empty-base@example.com",
      password: "password12345",
      handle: "revision-result-empty",
      organizationHandle: "revision-result-empty-org",
    });
    const f = await revisionResultFixture(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
    });
    const own = await createDocumentAsHuman(db, f.actor, {
      placement: "task",
      taskId: f.task.taskId,
      title: "Created output",
      kind: "general",
      body: "Created content",
      rationale: "Create new Result output.",
    });
    const submitted = await submitRevisionResult(db, f, "empty-base-result", [own.resultRef]);
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const request = {
      projectId: f.task.projectId,
      taskId: f.task.taskId,
      resultAttemptRef: submitted.attemptRef,
      target: {
        kind: "revision_diff" as const,
        documentRef: own.wire,
        fromRef: null,
        toRef: own.resultRef,
      },
    };
    await expect(caller.document.diff(request)).resolves.toMatchObject({
      from: null,
      fromRef: null,
      to: { body: "Created content" },
      resultAttemptRef: submitted.attemptRef,
    });
    await expect(
      caller.document.diff({ ...request, target: { ...request.target, fromRef: own.resultRef } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.document.submitDiffComments({
        ...request,
        commandId: "empty-base-feedback",
        comments: [
          {
            field: "body",
            side: "after",
            line: 1,
            quote: "Created content",
            body: "Describe the output.",
          },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });
    const [attempt] = await db
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, submitted.attemptId));
    expect(attempt?.state).toBe("submitted");
  });
  it.each([false, true])(
    "posts renamed Result revision comments with task-created base=%s and refuses other pairs",
    async (taskCreated) => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const identity = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "renamed-revision-comments@example.com",
        password: "password12345",
        handle: "renamed-revision-comments",
        organizationHandle: "renamed-revision-comments-org",
      });
      const f = await revisionResultFixture(db, {
        accountId: identity.organizationId,
        userId: identity.userId,
      });
      const document = taskCreated
        ? await createDocumentAsHuman(db, f.actor, {
            placement: "task",
            taskId: f.task.taskId,
            title: "Created evidence",
            kind: "general",
            body: "Final created content",
            rationale: "Create task output.",
          })
        : f.current;
      const submitted = await submitRevisionResult(db, f, "renamed-comments-submit", [
        document.resultRef,
      ]);
      const slug = "renamed-revision-comments";
      await db.update(projects).set({ slug }).where(eq(projects.id, f.task.projectId));
      const context = await createTRPCContext(identity.headers);
      context.db = db;
      const caller = appRouter.createCaller(context);
      const view = await loadTaskResultViews(db, f.task.taskId);
      const attempt = view.currentResult?.attempts.at(-1);
      const item = attempt?.items.find((item) => item.type === "document_revision");
      if (!attempt || !item) throw new Error("renamed comment Result item missing");
      const target = resultDocumentRevisionDiff(item);
      if (!target) throw new Error("renamed comment diff target missing");
      const renamed = (ref: string) =>
        ref.replace(`unc://${f.task.projectSlug}/`, `unc://${slug}/`);
      const request = {
        projectId: f.task.projectId,
        taskId: f.task.taskId,
        resultAttemptRef: attempt.ref,
        commandId: "renamed-revision-feedback",
        target: { kind: "revision_diff" as const, ...target },
        comments: [
          {
            field: "body" as const,
            side: "after" as const,
            line: 1,
            quote: "Final",
            body: "Explain this choice.",
          },
        ],
      };
      expect(target.fromRef).toBe(taskCreated ? null : renamed(f.first.resultRef));
      const beforeAttempts = await db.select().from(resultAttempts);
      const beforeResults = await db.select().from(taskResults);
      const beforeItems = await db.select().from(resultItems);
      await expect(
        caller.document.submitDiffComments({
          ...request,
          target: {
            ...request.target,
            fromRef: taskCreated ? renamed(document.resultRef) : renamed(f.second.resultRef),
          },
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.document.submitDiffComments({ ...request, resultAttemptRef: submitted.attemptRef }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      await expect(caller.document.submitDiffComments(request)).resolves.toMatchObject({
        ok: true,
        replayed: false,
      });
      await expect(caller.document.submitDiffComments(request)).resolves.toMatchObject({
        ok: true,
        replayed: true,
      });
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.task.taskId));
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.payload).toContain(renamed(document.resultRef));
      expect(inputs[0]?.payload).toContain(`while reviewing ${attempt.ref}`);
      expect(inputs[0]?.payload).not.toContain(`unc://${f.task.projectSlug}/`);
      expect(await db.select().from(resultAttempts)).toEqual(beforeAttempts);
      expect(await db.select().from(taskResults)).toEqual(beforeResults);
      expect(await db.select().from(resultItems)).toEqual(beforeItems);
    },
  );
  it("delivers revision comments through an inherited goal grant until it is revoked", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-diff-goal-grant@example.com",
      password: "password12345",
      handle: "document-diff-goal-grant",
      organizationHandle: "document-diff-goal-grant-org",
    });
    const source = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2506,
      taskSlug: "document-diff-goal-source",
      withWorker: false,
    });
    const goal = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2507,
      taskSlug: "document-diff-goal",
      withWorker: false,
    });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const childId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        ...(await fixtureCodePin(db, goal.projectId)),
        id: childId,
        projectId: goal.projectId,
        number: 2508,
        slug: "document-diff-goal-child",
        title: "Child",
        content: "Work",
        createdBy: identity.userId,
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
    const child = { ...goal, taskId: childId, taskNumber: 2508 };
    const document = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: identity.userId },
      {
        placement: "library",
        title: "Shared guide",
        kind: "general",
        body: "Approved body.",
        rationale: "Create shared source.",
      },
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    await caller.document.attach({
      projectId: source.projectId,
      documentId: document.id,
      taskId: goal.taskId,
      revisionId: document.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    const [childAgent] = await db
      .insert(agents)
      .values({
        taskId: child.taskId,
        roleId: goal.coordinatorRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/tmp/document-diff-goal-child",
        branchName: "document-diff-goal-child",
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning();
    if (!childAgent) throw new Error("child agent missing");
    const childSession = buildMcpSession(child, "coordinator", {
      agent: { id: childAgent.id, wireName: childAgent.wireName, roleId: goal.coordinatorRoleId },
      taskDeliveryCode: "not_required",
    });
    const written = await mcpUpdateNativeDocument(
      db,
      childSession,
      {
        ref: document.resultRef,
        body: "Written body.",
        rationale: "Write through the goal grant.",
      },
      documentProposalMutationCommand(childSession, "update_document", 1),
    );
    const request = (commandId: string) => ({
      projectId: child.projectId,
      taskId: child.taskId,
      commandId,
      target: {
        kind: "revision_diff" as const,
        documentRef: document.wire,
        fromRef: document.resultRef,
        toRef: written.result_ref,
      },
      comments: [
        { field: "body" as const, side: "after" as const, quote: "Written", body: "Why?" },
      ],
    });
    const { projectId, taskId, target } = request("read");
    await expect(caller.document.diff({ projectId, taskId, target })).resolves.toMatchObject({
      to: { body: "Written body." },
    });
    await expect(
      caller.document.submitDiffComments(request("goal-grant-comments")),
    ).resolves.toMatchObject({ ok: true, replayed: false });
    const delivered = await db
      .select({ taskId: pendingAgentInputs.taskId })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, child.taskId));
    expect(delivered).toHaveLength(1);

    await caller.document.revoke({
      projectId: source.projectId,
      documentId: document.id,
      taskId: goal.taskId,
    });
    await expect(
      caller.document.submitDiffComments(request("goal-grant-comments-revoked")),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
