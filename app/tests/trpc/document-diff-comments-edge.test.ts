import { afterEach, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { ulid } from "ulid";
import { formatResultAttemptRef } from "@/lib/unc-ref";
import { getAuth } from "@/server/auth/auth";
import {
  documentProposals,
  events,
  members,
  pendingAgentInputs,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

describe("document diff comment edge contracts", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => cleanup?.());

  it("keeps older task-attributed proposal and revision targets commentable", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-comments-history@example.com",
      password: "password12345",
      handle: "document-comments-history",
      organizationHandle: "document-comments-history-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2601,
      taskSlug: "document-comments-history",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const firstProposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Historic proposal",
        kind: "general",
        body: "First proposal body.",
        rationale: "Create the proposal lineage.",
      },
      documentProposalMutationCommand(session, "create_document", 101),
    );
    await updateDocumentProposal(
      db,
      session,
      {
        ref: firstProposal.result_ref,
        body: "Newer proposal body.",
        rationale: "Move the sidebar target forward.",
      },
      documentProposalMutationCommand(session, "update_document", 102),
    );

    const actor = { projectId: task.projectId, userId: identity.userId };
    const firstRevision = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: task.taskId,
      title: "Historic revision",
      kind: "general",
      body: "First approved body.",
      rationale: "Create the task document.",
    });
    await saveDocumentAsHuman(db, actor, {
      documentId: firstRevision.id,
      version: firstRevision.version,
      title: firstRevision.title,
      kind: firstRevision.kind,
      body: "Newer approved body.",
      rationale: "Move the approved document forward.",
    });

    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    await expect(
      caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "comments-on-old-proposal",
        target: { kind: "proposal_diff", proposalRef: firstProposal.result_ref },
        comments: [
          {
            field: "body",
            side: "after",
            quote: "First proposal body.",
            body: "This older proposal still needs a note.",
          },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(
      caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "comments-on-old-revision",
        target: {
          kind: "revision_diff",
          documentRef: firstRevision.wire,
          fromRef: null,
          toRef: firstRevision.resultRef,
        },
        comments: [
          {
            field: "body",
            side: "after",
            line: 1,
            quote: "First approved body.",
            body: "The create edge remains reviewable.",
          },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });

    expect(
      await db.select().from(events).where(eq(events.eventType, "UserDocumentDiffComments")),
    ).toHaveLength(2);
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(2);
  });

  it("replays recorded cross-project evidence after grant revocation but rejects fresh work", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-comments-grant@example.com",
      password: "password12345",
      handle: "document-comments-grant",
      organizationHandle: "document-comments-grant-org",
    });
    const source = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2602,
      taskSlug: "document-comments-grant-source",
      withWorker: false,
    });
    const host = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2603,
      taskSlug: "document-comments-grant-host",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: identity.userId },
      {
        placement: "library",
        title: "Shared source",
        kind: "general",
        body: "Approved shared body.",
        rationale: "Create the cross-project source.",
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
      {
        ref: document.resultRef,
        body: "Proposed shared body.",
        rationale: "Propose a cross-project update.",
      },
      documentProposalMutationCommand(session, "update_document", 103),
    );
    const [proposalRow] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.taskId, host.taskId));
    if (!proposalRow) throw new Error("cross-project proposal fixture missing");
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({
      id: resultId,
      projectId: host.projectId,
      taskId: host.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId: host.projectId,
      taskId: host.taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId: host.coordinator.id,
      commandId: "cross-project-result-attempt",
      summary: "Cross-project proposal",
      requestHash: "c".repeat(64),
      validationRequired: false,
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: host.projectId,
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
    const request = {
      projectId: host.projectId,
      taskId: host.taskId,
      commandId: "cross-project-comment",
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body" as const,
          side: "after" as const,
          quote: "Proposed shared body.",
          body: "Clarify the shared update.",
        },
      ],
    };

    // Comments anchor to the revised document only.
    const beforeSide = {
      ...request.comments[0],
      side: "before",
    } as never;
    await expect(
      caller.document.submitDiffComments({
        ...request,
        commandId: "cross-project-before-side",
        comments: [beforeSide],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const first = await caller.document.submitDiffComments(request);
    await caller.document.revoke({
      projectId: source.projectId,
      documentId: document.id,
      taskId: host.taskId,
    });
    await expect(caller.document.submitDiffComments(request)).resolves.toEqual({
      ok: true,
      eventId: first.eventId,
      replayed: true,
    });
    await expect(
      caller.document.submitDiffComments({
        ...request,
        comments: [
          {
            field: "body",
            side: "after",
            quote: "Proposed shared body.",
            body: "Changed replay body.",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller.document.submitDiffComments({
        ...request,
        commandId: "cross-project-comment-after-revoke",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Document diff target is unavailable",
    });
    await expect(
      caller.document.submitDiffComments({
        ...request,
        commandId: "cross-project-result-context-after-revoke",
        resultAttemptRef: formatResultAttemptRef(host.projectSlug, 1, 1),
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Document diff target is unavailable",
    });
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserDocumentDiffComments")),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(like(pendingAgentInputs.notificationId, "document-diff-comments:%")),
    ).toHaveLength(1);

    await db
      .delete(members)
      .where(
        and(
          eq(members.organizationId, identity.organizationId),
          eq(members.userId, identity.userId),
        ),
      );
    await expect(caller.document.submitDiffComments(request)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Document diff target is unavailable",
    });
  });

  it("requires the exact current submitted Result attempt and gives context no read authority", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-comments-result-matrix@example.com",
      password: "password12345",
      handle: "document-comments-result-matrix",
      organizationHandle: "document-comments-result-matrix-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2604,
      taskSlug: "document-comments-result-matrix",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Result proposal",
        kind: "general",
        body: "Review the exact attempt.",
        rationale: "Create Result context.",
      },
      documentProposalMutationCommand(session, "create_document", 104),
    );
    const uncontainedProposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Uncontained proposal",
        kind: "general",
        body: "This proposal is not in the Result.",
        rationale: "Test exact item containment.",
      },
      documentProposalMutationCommand(session, "create_document", 108),
    );
    const [proposalRow] = await db
      .select()
      .from(documentProposals)
      .where(
        and(
          eq(documentProposals.taskId, task.taskId),
          eq(documentProposals.title, "Result proposal"),
        ),
      );
    if (!proposalRow) throw new Error("proposal fixture missing");
    const resultId = ulid();
    const oldAttemptId = ulid();
    const currentAttemptId = ulid();
    await db.insert(taskResults).values({
      id: resultId,
      projectId: task.projectId,
      taskId: task.taskId,
      cycle: 1,
      number: 1,
    });
    await db.insert(resultAttempts).values([
      {
        id: oldAttemptId,
        projectId: task.projectId,
        taskId: task.taskId,
        resultId,
        cycle: 1,
        attemptNumber: 1,
        coordinatorAgentId: task.coordinator.id,
        commandId: "old-result-attempt",
        summary: "Old attempt",
        requestHash: "a".repeat(64),
        validationRequired: false,
      },
      {
        id: currentAttemptId,
        projectId: task.projectId,
        taskId: task.taskId,
        resultId,
        cycle: 1,
        attemptNumber: 2,
        coordinatorAgentId: task.coordinator.id,
        commandId: "current-result-attempt",
        summary: "Current attempt",
        requestHash: "b".repeat(64),
        validationRequired: false,
      },
    ]);
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: task.projectId,
      attemptId: currentAttemptId,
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
    await db.update(taskResults).set({ currentAttemptId }).where(eq(taskResults.id, resultId));

    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const baseRequest = {
      projectId: task.projectId,
      taskId: task.taskId,
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body" as const,
          side: "after" as const,
          quote: "Review the exact attempt.",
          body: "Keep this state-neutral.",
        },
      ],
    };

    await expect(
      caller.document.submitDiffComments({
        ...baseRequest,
        commandId: "stale-existing-attempt",
        resultAttemptRef: formatResultAttemptRef(task.projectSlug, 1, 1),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, currentAttemptId));
    await expect(
      caller.document.submitDiffComments({
        ...baseRequest,
        commandId: "terminal-current-attempt",
        resultAttemptRef: formatResultAttemptRef(task.projectSlug, 1, 2),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db
      .update(resultAttempts)
      .set({ state: "submitted" })
      .where(eq(resultAttempts.id, currentAttemptId));
    await expect(
      caller.document.submitDiffComments({
        ...baseRequest,
        commandId: "uncontained-proposal-context",
        target: { kind: "proposal_diff", proposalRef: uncontainedProposal.result_ref },
        resultAttemptRef: formatResultAttemptRef(task.projectSlug, 1, 2),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db
      .update(taskStates)
      .set({ phase: "assess", assessMode: "deliverable" })
      .where(eq(taskStates.taskId, task.taskId));
    const beforeReviewState = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.taskId))
      .then((rows) => rows[0]);
    const attemptRef = formatResultAttemptRef(task.projectSlug, 1, 2);
    await expect(
      caller.document.submitDiffComments({
        ...baseRequest,
        commandId: "current-result-attempt-comment",
        resultAttemptRef: attemptRef,
      }),
    ).resolves.toMatchObject({ ok: true, replayed: false });
    expect(
      await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, currentAttemptId)),
    ).toEqual([{ state: "submitted" }]);
    expect(
      await db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, proposalRow.id)),
    ).toEqual([{ state: "pending" }]);
    expect(
      await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.taskId))
        .then((rows) => rows[0]),
    ).toEqual(beforeReviewState);
  });

  it("keeps a closed task closed and records comments without queuing a delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-comments-closed@example.com",
      password: "password12345",
      handle: "document-comments-closed",
      organizationHandle: "document-comments-closed-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2605,
      taskSlug: "document-comments-closed",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Closed task proposal",
        kind: "general",
        body: "Comment after closure.",
        rationale: "Create before task closure.",
      },
      documentProposalMutationCommand(session, "create_document", 105),
    );
    const finishedAt = new Date("2026-09-17T12:00:00.000Z");
    await db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "user",
        finishedAt,
        assessMode: "none",
      })
      .where(eq(taskStates.taskId, task.taskId));
    const beforeState = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.taskId))
      .then((rows) => rows[0]);
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const submitted = await caller.document.submitDiffComments({
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "closed-task-comment",
      target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body",
          side: "after",
          quote: "Comment after closure.",
          body: "This must not reopen the task.",
        },
      ],
    });

    expect(submitted).toMatchObject({ ok: true, replayed: false, undelivered: "task_closed" });
    // A retry after a lost response reports the same refusal.
    expect(
      await caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "closed-task-comment",
        target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
        comments: [
          {
            field: "body",
            side: "after",
            quote: "Comment after closure.",
            body: "This must not reopen the task.",
          },
        ],
      }),
    ).toEqual({ ...submitted, replayed: true });
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.taskId)),
    ).toEqual([]);
    expect(
      await db
        .select({ eventType: events.eventType })
        .from(events)
        .where(
          and(eq(events.taskId, task.taskId), like(events.eventType, "%DocumentDiffComments")),
        ),
    ).toEqual([{ eventType: "UserDocumentDiffComments" }]);
    expect(
      await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.taskId))
        .then((rows) => rows[0]),
    ).toEqual(beforeState);
    expect(
      await db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.taskId, task.taskId)),
    ).toEqual([{ state: "pending" }]);
  });

  it("does not fall back from a missing exact source and projects the comments without command fields", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-comments-missing-source@example.com",
      password: "password12345",
      handle: "document-comments-missing-source",
      organizationHandle: "document-comments-missing-source-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2606,
      taskSlug: "document-comments-missing",
      withWorker: false,
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: task.projectId, userId: identity.userId },
      {
        placement: "task",
        taskId: task.taskId,
        title: "Exact source only",
        kind: "general",
        body: "Existing revision body.",
        rationale: "Create the available revision.",
      },
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    await expect(
      caller.document.submitDiffComments({
        projectId: task.projectId,
        taskId: task.taskId,
        commandId: "missing-exact-source",
        target: {
          kind: "revision_diff",
          documentRef: document.wire,
          fromRef: document.resultRef,
          toRef: `${document.wire}-2`,
        },
        comments: [
          {
            field: "body",
            side: "after",
            quote: "Never stored",
            body: "Do not resolve this to the current revision.",
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Document diff target is unavailable",
    });
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserDocumentDiffComments")),
    ).toHaveLength(0);
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);

    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Public audit",
        kind: "general",
        body: "Private quote source.",
        rationale: "Create an audit target.",
      },
      documentProposalMutationCommand(session, "create_document", 106),
    );
    await caller.document.submitDiffComments({
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "public-audit-projection",
      target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body",
          side: "after",
          line: 1,
          quote: "SECRET_QUOTE",
          body: "SECRET_COMMENT_BODY",
        },
      ],
    });
    const [audit] = await db
      .select()
      .from(events)
      .where(eq(events.eventType, "UserDocumentDiffComments"));
    if (!audit) throw new Error("comment audit missing");
    if (audit.payload.type !== "UserDocumentDiffComments") {
      throw new Error("wrong comment audit payload");
    }
    expect(Object.keys(audit.payload).sort()).toEqual([
      "commandId",
      "commentCount",
      "comments",
      "requestHash",
      "target",
      "type",
      "userId",
    ]);
    expect(audit.payload).toMatchObject({
      commandId: "public-audit-projection",
      commentCount: 1,
    });
    expect(audit.payload.requestHash).toMatch(/^[0-9a-f]{64}$/);
    const publicEvent = uiEventWireFromRow(audit);
    expect(publicEvent.payload).toEqual({
      type: "UserDocumentDiffComments",
      userId: identity.userId,
      target: { kind: "proposal_diff", proposalRef: proposal.result_ref },
      commentCount: 1,
      comments: [
        {
          field: "body",
          side: "after",
          line: 1,
          quote: "SECRET_QUOTE",
          body: "SECRET_COMMENT_BODY",
        },
      ],
    });
    const publicJson = JSON.stringify(publicEvent);
    expect(publicJson).not.toContain("public-audit-projection");
    expect(publicJson).not.toContain("requestHash");
  });

  it("serializes concurrent duplicate submissions to one event and one pending input", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "document-comments-concurrent@example.com",
      password: "password12345",
      handle: "document-comments-concurrent",
      organizationHandle: "document-comments-concurrent-org",
    });
    const task = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskNumber: 2607,
      taskSlug: "document-comments-concurrent",
      withWorker: false,
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Concurrent comments",
        kind: "general",
        body: "One durable input.",
        rationale: "Create the concurrent target.",
      },
      documentProposalMutationCommand(session, "create_document", 107),
    );
    const context = await createTRPCContext(identity.headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const request = {
      projectId: task.projectId,
      taskId: task.taskId,
      commandId: "concurrent-document-comments",
      target: { kind: "proposal_diff" as const, proposalRef: proposal.result_ref },
      comments: [
        {
          field: "body" as const,
          side: "after" as const,
          quote: "One durable input.",
          body: "Deliver this once.",
        },
      ],
    };
    const outcomes = await Promise.all([
      caller.document.submitDiffComments(request),
      caller.document.submitDiffComments(request),
    ]);

    expect(outcomes.map((outcome) => outcome.replayed).sort()).toEqual([false, true]);
    expect(new Set(outcomes.map((outcome) => outcome.eventId))).toHaveLength(1);
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserDocumentDiffComments")),
    ).toHaveLength(1);
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
  });
});
