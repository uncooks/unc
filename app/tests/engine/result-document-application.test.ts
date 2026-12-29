import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { scaffoldCollabChildAdmission } from "../helpers/fixtures";
import { loadResultTaskViewById } from "@/server/engine/results/task-view";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  documentObservations,
  integrationEntities,
  memories,
  memoryKinds,
  memoryStages,
  projects,
  taskStates,
  taskResults,
} from "@/server/db/schema";
import { mcpSetTaskProgress } from "@/server/engine/goal-tools";
import { collectResultItems } from "@/server/engine/results/items";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { admitsGoalDocumentPublicationRepair } from "@/server/engine/results/goal-document-repair";
import {
  applyResultDocumentProposalsInTransaction,
  prepareResultDocumentApplicationOwner,
  preflightResultDocumentProposalApplicationInTransaction,
  resultAcceptRequiresRepositoryMerge,
} from "@/server/engine/results/document-application";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE } from "@/server/engine/messages";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  GoalDocumentStagingClosedError,
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  formatDocumentRevisionRef,
  formatDocumentProposalRef,
  parseDocumentTaskRefSource,
} from "@/lib/unc-ref";
import {
  agents,
  tasks,
  goalDocumentHeads,
  taskEffects,
  documentChangelog,
  documentBindings,
  canvasSyncRequests,
  documentKinds,
  documentProposals,
  documentRevisions,
  documents,
  events,
  pendingAgentInputs,
  resultAttempts,
  resultInputInvalidationIntents,
  resultItems,
  resultReviews,
  taskAttachments,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import {
  createDocumentAsHuman,
  promoteDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import {
  acceptResultAttempt,
  acceptResultAttemptInTransaction,
  ResultAcceptanceLeaseLostError,
  ResultDocumentProposalConflictError,
  recordResultReviewDocumentConflictAfterRollback,
  requestResultChangesAs,
  withResultReviewDocumentConflictHandling,
} from "@/server/engine/results/review";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { acceptResultAsMemberInTransaction } from "@/server/engine/results/member-decision";
import { resolveTaskState } from "@/server/task-state/resolve";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import {
  drainAllResultInputInvalidationIntents,
  seedSubmittedResult,
} from "../helpers/result-fixtures";
import { RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE } from "@/lib/result-command-attempt";
import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";

import { seedSlackTaskChannel, seedSlackIntegration } from "../helpers/slack";

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>["db"];

async function proposalSource(db: TestDb, ref: string) {
  const parsed = parseDocumentTaskRefSource(ref);
  if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
  const [source] = await db
    .select({ document: documents, proposal: documentProposals })
    .from(documents)
    .innerJoin(
      documentProposals,
      and(
        eq(documentProposals.documentId, documents.id),
        eq(documentProposals.number, parsed.proposal),
      ),
    )
    .where(eq(documents.seq, parsed.documentSequence));
  if (!source) throw new Error("proposal source missing");
  return source;
}

async function includeProposal(
  db: TestDb,
  input: {
    projectId: string;
    attemptId: string;
    ref: string;
    position?: number;
  },
) {
  const source = await proposalSource(db, input.ref);
  await db.insert(resultItems).values({
    id: ulid(),
    projectId: input.projectId,
    attemptId: input.attemptId,
    position: input.position ?? 0,
    registeredType: "document_proposal",
    role: "primary",
    title: source.proposal.title,
    displayMetadata: { document: input.ref },
    documentId: source.document.id,
    documentProposalId: source.proposal.id,
  });
  return source;
}

describe("native Result document application", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanup?.();
  });

  it("reuses only the exact transaction and attempt's prepared document owner", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "No documents");
    const input = {
      taskId: scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
    };
    const proof = await db.transaction(async (tx) => {
      const owner = await prepareResultDocumentApplicationOwner(tx, input);
      await expect(
        preflightResultDocumentProposalApplicationInTransaction(tx, input, { owner: { ...owner } }),
      ).rejects.toThrow("another transaction or attempt");
      await expect(
        preflightResultDocumentProposalApplicationInTransaction(
          tx,
          { ...input, attemptId: ulid() },
          { owner },
        ),
      ).rejects.toThrow("another transaction or attempt");
      await expect(
        preflightResultDocumentProposalApplicationInTransaction(tx, input, { owner }),
      ).resolves.toEqual({ kind: "none" });
      return owner;
    });
    await expect(
      db.transaction((tx) =>
        preflightResultDocumentProposalApplicationInTransaction(tx, input, { owner: proof }),
      ),
    ).rejects.toThrow("another transaction or attempt");
  });

  it("applies every native create proposal with revisions, changelog, decisions, and events", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2410,
      taskSlug: "native-proposal-application",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const refs = [];
    for (const [index, title] of ["Runbook", "Checklist"].entries()) {
      const created = await createDocumentProposal(
        db,
        session,
        {
          title,
          kind: "general",
          body: `# ${title}\n\nApproved content.`,
          rationale: `Create ${title.toLowerCase()}.`,
        },
        documentProposalMutationCommand(session, "create_document", index + 1),
      );
      refs.push(created.result_ref);
    }
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Apply both documents");
    for (const [position, ref] of refs.entries()) {
      const parsed = parseDocumentTaskRefSource(ref);
      if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
      const [source] = await db
        .select({ document: documents, proposal: documentProposals })
        .from(documents)
        .innerJoin(
          documentProposals,
          and(
            eq(documentProposals.documentId, documents.id),
            eq(documentProposals.number, parsed.proposal),
          ),
        )
        .where(eq(documents.seq, parsed.documentSequence));
      if (!source) throw new Error("proposal source missing");
      await db.insert(resultItems).values({
        id: ulid(),
        projectId: scaffold.projectId,
        attemptId: submitted.attemptId,
        position,
        registeredType: "document_proposal",
        role: "primary",
        title: source.proposal.title,
        displayMetadata: { document: ref },
        documentId: source.document.id,
        documentProposalId: source.proposal.id,
      });
    }

    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "accept-native-proposals",
      }),
    ).resolves.toMatchObject({ decision: "accept", replayed: false });

    const applied = await db
      .select({ proposal: documentProposals, document: documents })
      .from(documentProposals)
      .innerJoin(documents, eq(documents.id, documentProposals.documentId))
      .orderBy(asc(documents.seq));
    expect(applied).toHaveLength(2);
    expect(
      applied.map(({ proposal, document }) => ({
        proposalState: proposal.state,
        proposalRevision: proposal.appliedRevisionId,
        documentState: document.state,
        documentRevision: document.currentRevisionId,
        version: document.version,
      })),
    ).toEqual([
      expect.objectContaining({ proposalState: "applied", documentState: "live", version: 1 }),
      expect.objectContaining({ proposalState: "applied", documentState: "live", version: 1 }),
    ]);
    for (const row of applied) {
      expect(row.proposal.appliedRevisionId).toBe(row.document.currentRevisionId);
    }
    expect(await db.select().from(documentRevisions)).toHaveLength(2);
    expect(await db.select().from(documentChangelog)).toHaveLength(2);
    expect(
      (await db.select().from(events)).filter(
        (event) => event.eventType === "ResultDocumentProposalApplied",
      ),
    ).toHaveLength(2);
  });

  it("commits a Canvas sync request with an accepted attached Library proposal and provisions its binding", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://public.example");
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2419,
      taskSlug: "native-canvas-proposal",
      withWorker: false,
    });
    await seedSlackIntegration(db, scaffold);

    await seedSlackTaskChannel(db, scaffold, { channel: "CPROPOSAL", ts: "1700000000.000001" });
    const human = { projectId: scaffold.projectId, userId: scaffold.userId };
    const document = await createDocumentAsHuman(db, human, {
      placement: "library",
      title: "Library playbook",
      kind: "general",
      body: "Original content.",
      rationale: "Create the attached Library document.",
    });
    await grantDocumentAttachmentAsHuman(db, human, {
      documentId: document.id,
      taskId: scaffold.taskId,
      revisionId: document.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: document.resultRef,
        kind: CANVAS_DOCUMENT_KIND_NAME,
        body: "Accepted Canvas content.",
        rationale: "Move the shared playbook to Canvas.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Accept the Canvas proposal");
    await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposal.result_ref,
    });

    await acceptResultAttempt(db, {
      taskId: scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: scaffold.userId },
      decision: "accept",
      commandId: "accept-native-canvas-proposal",
    });

    expect(
      await db
        .select()
        .from(canvasSyncRequests)
        .where(eq(canvasSyncRequests.documentId, document.id)),
    ).toEqual([
      expect.objectContaining({
        projectId: scaffold.projectId,
        documentId: document.id,
        hostTaskId: scaffold.taskId,
      }),
    ]);
    await runCanvasSyncDrainLane(db);
    expect(
      await db.select().from(documentBindings).where(eq(documentBindings.documentId, document.id)),
    ).toEqual([
      expect.objectContaining({
        projectId: scaffold.projectId,
        documentId: document.id,
        origin: "owned",
        state: "provisioning",
      }),
    ]);
  });

  it.each(["wrapper", "transaction"] as const)(
    "preflights every proposal and leaves earlier items untouched when one base is stale (%s)",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2411,
        taskSlug: "native-proposal-stale-base",
        withWorker: false,
      });
      const session = buildMcpSession(scaffold, "coordinator");
      const createRef = await createDocumentProposal(
        db,
        session,
        {
          title: "New document",
          kind: "general",
          body: "New content.",
          rationale: "Propose a new document.",
        },
        documentProposalMutationCommand(session, "create_document", 1),
      );
      const base = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Existing document",
          kind: "general",
          body: "Base content.",
          rationale: "Create an update base.",
        },
      );
      const updateRef = await updateDocumentProposal(
        db,
        session,
        {
          ref: base.resultRef,
          body: "Proposed content.",
          rationale: "Propose an update.",
        },
        documentProposalMutationCommand(session, "update_document", 2),
      );
      await saveDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          documentId: base.id,
          version: 1,
          title: base.title,
          kind: base.kind,
          body: "A concurrent edit.",
          rationale: "Advance the current base.",
        },
      );
      const submitted = await seedSubmittedResult(db, scaffold.taskId, "Stale proposal");
      for (const [position, ref] of [createRef.result_ref, updateRef.result_ref].entries()) {
        const parsed = parseDocumentTaskRefSource(ref);
        if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
        const [source] = await db
          .select({ document: documents, proposal: documentProposals })
          .from(documents)
          .innerJoin(
            documentProposals,
            and(
              eq(documentProposals.documentId, documents.id),
              eq(documentProposals.number, parsed.proposal),
            ),
          )
          .where(eq(documents.seq, parsed.documentSequence));
        if (!source) throw new Error("proposal source missing");
        await db.insert(resultItems).values({
          id: ulid(),
          projectId: scaffold.projectId,
          attemptId: submitted.attemptId,
          position,
          registeredType: "document_proposal",
          role: "primary",
          title: source.proposal.title,
          displayMetadata: { document: ref },
          documentId: source.document.id,
          documentProposalId: source.proposal.id,
        });
      }

      const accept = async () => {
        if (mode === "wrapper")
          return acceptResultAttempt(db, {
            taskId: scaffold.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: scaffold.userId },
            decision: "accept",
            commandId: "reject-stale-native-proposal",
          });
        const state = await resolveTaskState(db, scaffold.taskId);
        const action = state?.availableActions.find(
          (action) =>
            action.kind === "accept_deliverable" && action.ownerId === submitted.attemptId,
        );
        if (!action) throw new Error("accept action missing");
        try {
          return await withNotificationPublicationTransaction(db, (tx) =>
            acceptResultAsMemberInTransaction(tx, {
              taskId: scaffold.taskId,
              ...submitted,
              actorUserId: scaffold.userId,
              commandId: "reject-stale-native-proposal",
              action: toTaskAvailableAction(action),
            }),
          );
        } catch (error) {
          if (!(error instanceof ResultDocumentProposalConflictError)) throw error;
          expect(
            await db
              .select()
              .from(resultReviews)
              .where(eq(resultReviews.attemptId, submitted.attemptId)),
          ).toHaveLength(0);
          const [attempt] = await db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId));
          expect(attempt?.state).toBe("submitted");
          await recordResultReviewDocumentConflictAfterRollback(db, error);
          throw error;
        }
      };
      await expect(accept()).rejects.toThrow("document proposal base is no longer current");

      const createParsed = parseDocumentTaskRefSource(createRef.result_ref);
      if (createParsed?.kind !== "documentProposal") throw new Error("create proposal ref missing");
      const [reserved] = await db
        .select({ document: documents, proposal: documentProposals })
        .from(documents)
        .innerJoin(documentProposals, eq(documentProposals.documentId, documents.id))
        .where(eq(documents.seq, createParsed.documentSequence));
      expect(reserved?.document).toMatchObject({ state: "reserved", currentRevisionId: null });
      expect(reserved?.proposal).toMatchObject({ state: "pending", appliedRevisionId: null });
      const [conflicted] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.documentId, base.id));
      expect(conflicted).toMatchObject({ state: "conflicted", appliedRevisionId: null });
      expect(
        (await db.select().from(events)).filter(
          (event) => event.eventType === "ResultDocumentProposalConflict",
        ),
      ).toHaveLength(1);
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId)),
      ).toEqual([{ state: "changes_requested" }]);
      const [repairReview] = await db
        .select({ feedback: resultReviews.feedback })
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, submitted.attemptId));
      expect(repairReview?.feedback).toContain(`doc get ${base.wire}`);
      expect(
        await db
          .select({ payload: pendingAgentInputs.payload })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
      ).toEqual([{ payload: repairReview?.feedback }]);
      await expect(
        acceptResultAttempt(db, {
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          decision: "accept",
          commandId: "reject-stale-native-proposal",
        }),
      ).rejects.toThrow();
      expect(
        await db
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, submitted.attemptId)),
      ).toHaveLength(1);
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
      ).toHaveLength(1);
      expect(
        (await db.select().from(events)).filter(
          (event) => event.eventType === "ResultDocumentProposalConflict",
        ),
      ).toHaveLength(1);
    },
  );

  it("applies an update only against its exact current base", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2412,
      taskSlug: "native-proposal-update",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const base = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Operations guide",
        kind: "general",
        body: "Version one.",
        rationale: "Create the exact update base.",
      },
    );
    const proposed = await updateDocumentProposal(
      db,
      session,
      {
        ref: base.resultRef,
        title: "Operations guide, approved",
        body: "Version two.",
        rationale: "Apply the reviewed update.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Apply the exact update");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });

    await acceptResultAttempt(db, {
      taskId: scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: scaffold.userId },
      decision: "accept",
      commandId: "accept-native-update",
    });

    const [document] = await db.select().from(documents).where(eq(documents.id, base.id));
    const revisions = await db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, base.id))
      .orderBy(asc(documentRevisions.version));
    const [proposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.id, source.proposal.id));
    expect(document).toMatchObject({
      state: "live",
      version: 2,
      title: "Operations guide, approved",
      body: "Version two.",
    });
    expect(revisions.map((revision) => [revision.version, revision.canonicalMarkdown])).toEqual([
      [1, "Version one."],
      [2, "Version two."],
    ]);
    expect(proposal).toMatchObject({
      state: "applied",
      baseRevisionId: base.revision.id,
      appliedRevisionId: document?.currentRevisionId,
      decidedByUserId: scaffold.userId,
    });
    expect(proposal?.decidedAt).toBeInstanceOf(Date);
  });

  it("rolls proposal revisions, decisions, and events back when acceptance loses its lease later", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2413,
      taskSlug: "native-proposal-late-rollback",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await createDocumentProposal(
      db,
      session,
      {
        title: "Rollback guide",
        kind: "general",
        body: "This must not escape the failed acceptance.",
        rationale: "Exercise late acceptance rollback.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Rollback everything");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });

    await expect(
      db.transaction((tx) =>
        acceptResultAttemptInTransaction(
          tx,
          {
            taskId: scaffold.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: scaffold.userId },
            decision: "accept",
            commandId: "late-acceptance-failure",
          },
          { beforeWrite: () => Promise.resolve("lost_lease") },
        ),
      ),
    ).rejects.toBeInstanceOf(ResultAcceptanceLeaseLostError);

    const [document] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, source.document.id));
    const [proposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.id, source.proposal.id));
    expect(document).toMatchObject({ state: "reserved", version: null, currentRevisionId: null });
    expect(proposal).toMatchObject({ state: "pending", appliedRevisionId: null, decidedAt: null });
    expect(
      await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, source.document.id)),
    ).toHaveLength(0);
    expect(
      (await db.select().from(events)).filter((event) =>
        ["ResultDocumentApplicationStarted", "ResultDocumentProposalApplied"].includes(
          event.eventType,
        ),
      ),
    ).toHaveLength(0);
    expect(
      await db.select().from(resultReviews).where(eq(resultReviews.attemptId, submitted.attemptId)),
    ).toHaveLength(0);
  });

  it("replays the accepted command without creating a second revision or outcome event", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2414,
      taskSlug: "native-proposal-replay",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await createDocumentProposal(
      db,
      session,
      {
        title: "Replay guide",
        body: "Create once.",
        rationale: "Prove acceptance replay is inert.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Accept once");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });
    const input = {
      taskId: scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user" as const, id: scaffold.userId },
      decision: "accept" as const,
      commandId: "replay-native-acceptance",
    };

    await expect(acceptResultAttempt(db, input)).resolves.toMatchObject({ replayed: false });
    await expect(acceptResultAttempt(db, input)).resolves.toMatchObject({ replayed: true });

    expect(
      await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, source.document.id)),
    ).toHaveLength(1);
    const applicationEvents = (await db.select().from(events)).filter((event) =>
      ["ResultDocumentApplicationStarted", "ResultDocumentProposalApplied"].includes(
        event.eventType,
      ),
    );
    expect(applicationEvents).toHaveLength(2);
  });

  it("refuses an unavailable required source before applying an earlier proposal", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2415,
      taskSlug: "proposal-unavailable-source",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await createDocumentProposal(
      db,
      session,
      {
        title: "Available proposal",
        body: "Must remain pending.",
        rationale: "Pair with an unavailable frozen source.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "One source vanished");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      position: 1,
      registeredType: "document_revision",
      role: "primary",
      title: "Unavailable required document",
      displayMetadata: { document: "unc://missing/documents/1/revisions/1" },
    });

    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "refuse-unavailable-source",
      }),
    ).rejects.toThrow("required document source that is unavailable");

    expect(
      await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, source.document.id)),
    ).toHaveLength(0);
    expect(
      await db.select().from(documentProposals).where(eq(documentProposals.id, source.proposal.id)),
    ).toEqual([expect.objectContaining({ state: "pending", appliedRevisionId: null })]);
  });

  it("rechecks revoked edit authority before applying an attached library proposal", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2417,
      taskSlug: "proposal-revoked-edit",
      withWorker: false,
    });
    const human = { projectId: scaffold.projectId, userId: scaffold.userId };
    const created = await createDocumentAsHuman(db, human, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Shared operations guide",
      kind: "general",
      body: "Original shared content.",
      rationale: "Create a document that will need explicit edit authority.",
    });
    const promoted = await promoteDocumentAsHuman(db, human, {
      documentId: created.id,
      version: created.version,
      rationale: "Move the guide to the library.",
    });
    await grantDocumentAttachmentAsHuman(db, human, {
      documentId: created.id,
      taskId: scaffold.taskId,
      revisionId: promoted.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await updateDocumentProposal(
      db,
      session,
      {
        ref: promoted.resultRef,
        body: "Proposed shared content.",
        rationale: "Update through the explicit attachment.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Apply attached update");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });
    await db
      .update(taskAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: scaffold.userId })
      .where(
        and(
          eq(taskAttachments.taskId, scaffold.taskId),
          eq(taskAttachments.documentId, created.id),
        ),
      );

    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "refuse-revoked-edit",
      }),
    ).rejects.toThrow("edit authority is no longer active");
    expect(
      await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, source.document.id)),
    ).toHaveLength(2);
    expect(
      await db.select().from(documentProposals).where(eq(documentProposals.id, source.proposal.id)),
    ).toEqual([expect.objectContaining({ state: "pending", appliedRevisionId: null })]);
  });

  it("rechecks read authority for a committed source after its attachment is revoked", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const sourceTask = await scaffoldTask(db, {
      taskNumber: 2420,
      taskSlug: "read-source",
      withWorker: false,
    });
    const reader = await scaffoldTask(db, {
      accountId: sourceTask.accountId,
      userId: sourceTask.userId,
      taskNumber: 2421,
      taskSlug: "revoked-reader",
      withWorker: false,
    });
    await updateTaskPolicy(db, reader.taskId, { deliveryCode: "not_required" });
    const base = await createDocumentAsHuman(
      db,
      { projectId: sourceTask.projectId, userId: sourceTask.userId },
      {
        placement: "task",
        taskId: sourceTask.taskId,
        title: "Exact frozen source",
        kind: "general",
        body: "Readable only while attached.",
        rationale: "Create a cross-project frozen source.",
      },
    );
    const attachmentId = ulid();
    await db.insert(taskAttachments).values({
      kind: "document",
      independent: true,
      id: attachmentId,
      accountId: sourceTask.accountId,
      sourceProjectId: sourceTask.projectId,
      documentId: base.id,
      taskProjectId: reader.projectId,
      taskId: reader.taskId,
      consumedRevisionId: base.revision.id,
      firstConsumedRevisionId: base.revision.id,
      role: "reference",
      agentAccess: "read",
      grantedByUserId: sourceTask.userId,
    });
    const submitted = await seedSubmittedResult(db, reader.taskId, "Read exact source");
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: reader.projectId,
      attemptId: submitted.attemptId,
      position: 0,
      registeredType: "document_revision",
      role: "primary",
      title: base.title,
      displayMetadata: { document: base.resultRef },
      documentId: base.id,
      documentRevisionId: base.revision.id,
    });
    await db
      .update(taskAttachments)
      .set({ revokedAt: new Date(), revokedByUserId: sourceTask.userId })
      .where(eq(taskAttachments.id, attachmentId));

    await expect(
      acceptResultAttempt(db, {
        taskId: reader.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: reader.userId },
        decision: "accept",
        commandId: "refuse-revoked-read",
      }),
    ).rejects.toThrow("no longer readable by this task");
    expect(
      await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, submitted.attemptId)),
    ).toEqual([{ state: "submitted" }]);
  });

  it("refuses a plain accept when repository ordering joins native proposals", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2422,
      taskSlug: "proposal-repository-handoff",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await createDocumentProposal(
      db,
      session,
      {
        title: "Ordered guide",
        body: "Apply only after repository ordering.",
        rationale: "Require the leased application engine.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Repository and document");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });
    const target = { taskId: scaffold.taskId, attemptId: submitted.attemptId };
    // Proposals alone have no merge to wait on.
    await expect(resultAcceptRequiresRepositoryMerge(db, target)).resolves.toBe(false);
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      position: 1,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: { branch: "feature/native-doc", head_sha: "a".repeat(40) },
      snapshotSourceTaskId: scaffold.taskId,
      snapshotBranch: "feature/native-doc",
      snapshotHeadSha: "a".repeat(40),
      snapshotProvider: "github",
    });
    // The predicate the views and Slack read agrees with the refusal below.
    await expect(resultAcceptRequiresRepositoryMerge(db, target)).resolves.toBe(true);

    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "repository-handoff-required",
      }),
    ).rejects.toThrow(RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE);
    expect(
      await db.select().from(documentProposals).where(eq(documentProposals.id, source.proposal.id)),
    ).toEqual([expect.objectContaining({ state: "pending", appliedRevisionId: null })]);
    expect(
      await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, source.document.id)),
    ).toHaveLength(0);
  });

  it("applies proposals on a plain accept when the repository snapshot is empty", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2423,
      taskSlug: "proposal-empty-repository",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await createDocumentProposal(
      db,
      session,
      {
        title: "Guide beside an empty branch",
        body: "Nothing to merge first.",
        rationale: "The branch has no change against its base.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const submitted = await seedSubmittedResult(
      db,
      scaffold.taskId,
      "Empty repository and document",
    );
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      position: 1,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository snapshot",
      displayMetadata: { branch: "feature/empty", head_sha: "b".repeat(40) },
      snapshotSourceTaskId: scaffold.taskId,
      snapshotBranch: "feature/empty",
      snapshotHeadSha: "b".repeat(40),
      snapshotProvider: "github",
      snapshotProviderReceipt: { source: "assigned_branch_ref", emptyDiff: true },
    });
    await expect(
      resultAcceptRequiresRepositoryMerge(db, {
        taskId: scaffold.taskId,
        attemptId: submitted.attemptId,
      }),
    ).resolves.toBe(false);

    await acceptResultAttempt(db, {
      taskId: scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: scaffold.userId },
      decision: "accept",
      commandId: "empty-repository-accept",
    });
    expect(
      await db.select().from(documentProposals).where(eq(documentProposals.id, source.proposal.id)),
    ).toEqual([expect.objectContaining({ state: "applied" })]);
  });

  it("keeps the accepting attempt current while invalidating a different frozen attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2418,
      taskSlug: "proposal-invalidation",
      withWorker: false,
    });
    const human = { projectId: scaffold.projectId, userId: scaffold.userId };
    const base = await createDocumentAsHuman(db, human, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Shared frozen guide",
      kind: "general",
      body: "Frozen version one.",
      rationale: "Create the shared frozen input.",
    });
    const reader = await scaffoldTask(db, {
      accountId: scaffold.accountId,
      userId: scaffold.userId,
      taskNumber: 2419,
      taskSlug: "frozen-reader",
      withWorker: false,
    });
    await db.insert(taskAttachments).values({
      kind: "document",
      independent: true,
      id: ulid(),
      accountId: scaffold.accountId,
      sourceProjectId: scaffold.projectId,
      documentId: base.id,
      taskProjectId: reader.projectId,
      taskId: reader.taskId,
      consumedRevisionId: base.revision.id,
      firstConsumedRevisionId: base.revision.id,
      role: "dependency",
      agentAccess: "read",
      grantedByUserId: scaffold.userId,
    });
    const other = await seedSubmittedResult(db, reader.taskId, "Frozen document consumer");
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: reader.projectId,
      attemptId: other.attemptId,
      position: 0,
      registeredType: "document_revision",
      role: "primary",
      title: base.title,
      displayMetadata: { document: base.resultRef },
      documentId: base.id,
      documentRevisionId: base.revision.id,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await updateDocumentProposal(
      db,
      session,
      {
        ref: base.resultRef,
        body: "Frozen version two.",
        rationale: "Advance the shared input atomically with acceptance.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const accepting = await seedSubmittedResult(db, scaffold.taskId, "Accept document update");
    await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: accepting.attemptId,
      ref: proposed.result_ref,
    });

    await acceptResultAttempt(db, {
      taskId: scaffold.taskId,
      resultId: accepting.resultId,
      attemptId: accepting.attemptId,
      actor: { kind: "user", id: scaffold.userId },
      decision: "accept",
      commandId: "accept-and-invalidate-other",
    });
    // Acceptance arms one intent for the applied revision and never locks the
    // other task in its own transaction; the drainer invalidates it.
    const [intent] = await db
      .select()
      .from(resultInputInvalidationIntents)
      .where(eq(resultInputInvalidationIntents.documentId, base.id));
    expect(intent).toMatchObject({
      source: "document_revision",
      excludedAttemptId: accepting.attemptId,
    });
    await drainAllResultInputInvalidationIntents(db);

    const states = await db
      .select({ id: resultAttempts.id, state: resultAttempts.state })
      .from(resultAttempts);
    expect(states).toEqual(
      expect.arrayContaining([
        { id: accepting.attemptId, state: "accepted" },
        { id: other.attemptId, state: "invalidated" },
      ]),
    );
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, reader.taskId), eq(events.eventType, "ResultInvalidated"))),
    ).toHaveLength(1);
  });

  it.each([
    {
      name: "kind",
      mutate: async (db: TestDb, source: Awaited<ReturnType<typeof proposalSource>>) => {
        await db
          .delete(documentKinds)
          .where(
            and(
              eq(documentKinds.projectId, source.document.projectId),
              eq(documentKinds.name, source.proposal.kind ?? ""),
            ),
          );
      },
      error: "unknown document kind",
    },
    {
      name: "task cycle",
      mutate: async (db: TestDb, source: Awaited<ReturnType<typeof proposalSource>>) => {
        await db
          .update(documentProposals)
          .set({ taskCycle: source.proposal.taskCycle + 1 })
          .where(eq(documentProposals.id, source.proposal.id));
      },
      error: "no longer pending for this Result attempt",
    },
  ])("rechecks current $name authority at acceptance", async ({ mutate, error }) => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2416,
      taskSlug: "proposal-current-authority",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposed = await createDocumentProposal(
      db,
      session,
      {
        title: "Authority guide",
        body: "Authority can change before review.",
        rationale: "Exercise acceptance-time authority.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Recheck authority");
    const source = await includeProposal(db, {
      projectId: scaffold.projectId,
      attemptId: submitted.attemptId,
      ref: proposed.result_ref,
    });
    await mutate(db, source);

    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: `refuse-current-${source.proposal.id}`,
      }),
    ).rejects.toThrow(error);
    expect(
      await db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, source.document.id)),
    ).toHaveLength(0);
  });
});

describe("goal child Result document staging", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
  });

  async function setup() {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const child = await scaffoldTask(db, { withWorker: false, taskNumber: 3010 });
    const goalId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: child.projectId,
        number: 3011,
        slug: "document-goal",
        title: "Document goal",
        content: "",
        createdBy: child.userId,
        kind: "goal",
        workflowId: child.workflowId,
        deliveryCode: "not_required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: child.projectId },
    });
    await db
      .update(tasks)
      .set({ goalTaskId: null, parentTaskId: null, relatedTaskId: goalId })
      .where(eq(tasks.id, child.taskId));
    const human = { projectId: child.projectId, userId: child.userId };
    const document = await createDocumentAsHuman(db, human, {
      placement: "library",
      title: "Goal document",
      kind: "general",
      body: "base",
      rationale: "test",
    });
    const grant = {
      documentId: document.id,
      taskId: goalId,
      revisionId: document.revision.id,
      role: "reference" as const,
      agentAccess: "edit" as const,
    };
    await grantDocumentAttachmentAsHuman(db, human, grant);
    const session = buildMcpSession(child, "coordinator");
    const exactBase = formatDocumentRevisionRef(child.projectSlug, 1, document.version);
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: exactBase, body: "first", rationale: "first child" },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submitted = await seedSubmittedResult(db, child.taskId, "First child");
    const source = await includeProposal(db, {
      projectId: child.projectId,
      attemptId: submitted.attemptId,
      ref: proposal.result_ref,
    });
    const acceptance = {
      taskId: child.taskId,
      ...submitted,
      actor: { kind: "user" as const, id: child.userId },
      decision: "accept" as const,
      commandId: "accept-first-goal-child",
    };
    return {
      db,
      child,
      goalId,
      human,
      document,
      grant,
      session,
      proposal,
      source,
      acceptance,
      exactBase,
    };
  }

  it("includes an inherited goal attachment as exact revision evidence", async () => {
    const f = await setup();
    await expect(
      collectResultItems(f.db, {
        projectId: f.child.projectId,
        taskId: f.child.taskId,
        attemptId: ulid(),
        policy: await resolveResultPolicy(f.db, f.child.taskId),
        include: [f.exactBase],
        exclude: [],
        previousAttempt: null,
        repository: null,
        expectedCycle: 1,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        registeredType: "document_revision",
        documentRevisionId: f.document.revision.id,
      }),
    ]);
  });

  it("stages without revisions, replays, conflicts only the later child, and advances after rebase", async () => {
    const f = await setup();
    const secondId = ulid();
    await createTaskWithLifecycle(f.db, {
      task: withTaskExecutionPolicy({
        id: secondId,
        projectId: f.child.projectId,
        number: 3012,
        slug: "second-document-child",
        title: "Second child",
        content: "",
        createdBy: f.child.userId,
        workflowId: f.child.workflowId,
        goalTaskId: null,
        parentTaskId: null,
        relatedTaskId: f.goalId,
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: f.child.projectId },
    });
    await updateTaskPolicy(f.db, secondId, {
      resultRequirement: "required",
      validationEffort: "off",
    });
    await installLegacyTaskStatusPreset(f.db, secondId, "running");
    const [agent] = await f.db
      .insert(agents)
      .values({
        taskId: secondId,
        roleId: f.child.coordinatorRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
      })
      .returning();
    if (!agent) throw new Error("second agent missing");
    const second = {
      ...f.child,
      taskId: secondId,
      taskNumber: 3012,
      coordinator: { id: agent.id, wireName: agent.wireName },
    };
    const secondSession = buildMcpSession(second, "coordinator");
    const loser = await updateDocumentProposal(
      f.db,
      secondSession,
      { ref: f.exactBase, body: "second", rationale: "second child" },
      documentProposalMutationCommand(secondSession, "update_document", 2),
    );
    const secondSubmitted = await seedSubmittedResult(f.db, secondId, "Second child");
    const loserSource = await includeProposal(f.db, {
      projectId: f.child.projectId,
      attemptId: secondSubmitted.attemptId,
      ref: loser.result_ref,
    });
    await acceptResultAttempt(f.db, f.acceptance);
    await expect(acceptResultAttempt(f.db, f.acceptance)).resolves.toMatchObject({
      replayed: true,
    });
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([
      expect.objectContaining({
        goalTaskId: f.goalId,
        proposalId: f.source.proposal.id,
        generation: 1,
        state: "pending",
      }),
    ]);
    expect(await f.db.select().from(documentRevisions)).toHaveLength(1);
    expect(
      (await f.db.select().from(documents).where(eq(documents.id, f.document.id)))[0],
    ).toMatchObject({ currentRevisionId: f.document.revision.id, version: 1, body: "base" });
    expect(
      await f.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply")),
    ).toEqual([]);
    const secondAcceptance = {
      taskId: secondId,
      ...secondSubmitted,
      actor: { kind: "user" as const, id: f.child.userId },
      decision: "accept" as const,
      commandId: "accept-second-goal-child",
    };
    // The runtime-I/O acceptance phase commits its exact writer freeze before
    // the document CAS transaction can discover a competing goal tip.
    await f.db
      .update(agents)
      .set({
        goalAcceptanceFreezeToken: `goal-acceptance:${secondId}:result_attempt:${secondSubmitted.attemptId}`,
        goalAcceptanceFreezeStopConfirmedAt: new Date(),
        intentionalStopAt: new Date(),
        stopReason: "goal acceptance freeze",
      })
      .where(eq(agents.id, agent.id));
    await expect(acceptResultAttempt(f.db, secondAcceptance)).rejects.toThrow(
      f.proposal.result_ref,
    );
    expect((await f.db.select().from(agents).where(eq(agents.id, agent.id)))[0]).toMatchObject({
      goalAcceptanceFreezeToken: null,
      goalAcceptanceFreezeStopConfirmedAt: null,
      intentionalStopAt: null,
      stopReason: null,
    });
    expect(
      (
        await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, secondSubmitted.attemptId))
      )[0]?.state,
    ).toBe("changes_requested");
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, loserSource.proposal.id))
      )[0]?.state,
    ).toBe("conflicted");
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, f.source.proposal.id))
      )[0]?.state,
    ).toBe("staged");
    const [feedback] = await f.db
      .select()
      .from(resultReviews)
      .where(eq(resultReviews.attemptId, secondSubmitted.attemptId));
    expect(feedback?.feedback).toContain(
      `is not based on the current goal tip ${f.proposal.result_ref}. Run \`doc get ${f.proposal.result_ref}\``,
    );
    expect(
      await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, secondId)),
    ).toEqual([expect.objectContaining({ payload: feedback?.feedback })]);
    const rebased = await updateDocumentProposal(
      f.db,
      secondSession,
      { ref: f.proposal.result_ref, body: "first and second", rationale: "Rebase" },
      documentProposalMutationCommand(secondSession, "update_document", 3),
    );
    const replacement = await commitResultSubmission(f.db, {
      taskId: secondId,
      projectId: second.projectId,
      coordinatorAgentId: agent.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "rebased-result", summary: "Rebased", include: [rebased.result_ref] },
      repository: null,
    });
    await acceptResultAttempt(f.db, {
      ...secondAcceptance,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
      commandId: "accept-rebased-child",
    });
    const rebasedSource = await proposalSource(f.db, rebased.result_ref);
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([
      expect.objectContaining({ proposalId: rebasedSource.proposal.id, generation: 2 }),
    ]);
    const goal = await resolveDocumentGoalContext(f.db, f.child.taskId);
    if (!goal) throw new Error("goal missing");
    await f.db.transaction((tx) =>
      stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [f.source.proposal.id] }),
    );
    expect((await f.db.select().from(goalDocumentHeads))[0]?.generation).toBe(2);
    expect(await f.db.select().from(documentRevisions)).toHaveLength(1);
  });

  it.each(["current", "unrelated"])(
    "releases only the %s attempt freeze and preserves a different stop reason",
    async (owner) => {
      const f = await setup();
      const attemptId = owner === "current" ? f.acceptance.attemptId : ulid();
      const token = `goal-acceptance:${f.child.taskId}:result_attempt:${attemptId}`;
      const stoppedAt = new Date();
      await f.db
        .update(agents)
        .set({
          goalAcceptanceFreezeToken: token,
          goalAcceptanceFreezeStopConfirmedAt: stoppedAt,
          intentionalStopAt: stoppedAt,
          stopReason: "user stop",
        })
        .where(eq(agents.id, f.child.coordinator.id));
      await requestResultChangesAs(
        f.db,
        { ...f.acceptance, feedback: "Revise the document", commandId: "release-exact-freeze" },
        { feedback: "none" },
      );
      expect(
        (await f.db.select().from(agents).where(eq(agents.id, f.child.coordinator.id)))[0],
      ).toMatchObject({
        goalAcceptanceFreezeToken: owner === "current" ? null : token,
        goalAcceptanceFreezeStopConfirmedAt: owner === "current" ? null : stoppedAt,
        intentionalStopAt: stoppedAt,
        stopReason: "user stop",
      });
    },
  );

  it("validates every base before staging any head", async () => {
    const f = await setup();
    const second = await createDocumentAsHuman(f.db, f.human, {
      placement: "library",
      title: "Second goal doc",
      kind: "general",
      body: "base",
      rationale: "test",
    });
    await grantDocumentAttachmentAsHuman(f.db, f.human, {
      ...f.grant,
      documentId: second.id,
      revisionId: second.revision.id,
    });
    const staleId = ulid();
    await f.db.insert(documentProposals).values({
      ...f.source.proposal,
      id: staleId,
      documentId: second.id,
      number: 1,
      rootProposalId: staleId,
      baseRevisionId: second.revision.id,
    });
    await saveDocumentAsHuman(f.db, f.human, {
      documentId: second.id,
      version: second.version,
      title: second.title,
      kind: second.kind,
      body: "new global base",
      rationale: "human update",
    });
    await f.db.insert(resultItems).values({
      id: ulid(),
      projectId: f.child.projectId,
      attemptId: f.acceptance.attemptId,
      position: 1,
      role: "primary",
      registeredType: "document_proposal",
      title: "Second goal doc",
      displayMetadata: {},
      documentId: second.id,
      documentProposalId: staleId,
    });
    await expect(acceptResultAttempt(f.db, f.acceptance)).rejects.toThrow(
      "base is no longer current",
    );
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([]);
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, f.source.proposal.id))
      )[0]?.state,
    ).toBe("pending");
    expect(
      (await f.db.select().from(documentProposals).where(eq(documentProposals.id, staleId)))[0]
        ?.state,
    ).toBe("conflicted");
  });

  it("refuses ordinary member staging into a terminal owning goal without changing proposals", async () => {
    const f = await setup();
    await f.db.transaction((tx) =>
      claimTaskCloseTransition(tx, f.goalId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
      }),
    );
    const refused = acceptResultAttempt(f.db, f.acceptance);
    await expect(refused).rejects.toBeInstanceOf(GoalDocumentStagingClosedError);
    await expect(refused).rejects.toMatchObject({
      name: "GoalDocumentStagingClosedError",
      message: GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE,
      safePublicMessage: undefined,
      failure: false,
    });
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([]);
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, f.source.proposal.id))
      )[0]?.state,
    ).toBe("pending");
    expect(
      (
        await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.acceptance.attemptId))
      )[0]?.state,
    ).toBe("submitted");
    expect(
      (await f.db.select().from(documents).where(eq(documents.id, f.document.id)))[0],
    ).toMatchObject({ body: "base", version: 1 });
  });

  it("refuses a revoked goal-only edit grant before acceptance", async () => {
    const f = await setup();
    await revokeDocumentAttachmentAsHuman(f.db, f.human, f.grant);
    await expect(acceptResultAttempt(f.db, f.acceptance)).rejects.toThrow(
      /edit authority is no longer active/,
    );
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([]);
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, f.source.proposal.id))
      )[0]?.state,
    ).toBe("pending");
    expect(
      (
        await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.acceptance.attemptId))
      )[0]?.state,
    ).toBe("submitted");
  });

  it("requires one final proposal per document and writes no partial heads", async () => {
    const f = await setup();
    const otherId = ulid();
    await f.db.insert(documentProposals).values({
      ...f.source.proposal,
      id: otherId,
      number: f.source.proposal.number + 1,
      rootProposalId: otherId,
    });
    const input = {
      taskId: f.child.taskId,
      resultId: f.acceptance.resultId,
      attemptId: f.acceptance.attemptId,
    };
    // A Result item and its older frozen application can name different tips.
    await f.db.insert(taskEffects).values({
      id: ulid(),
      taskId: input.taskId,
      target: input.attemptId,
      effectKind: "result_document_apply",
      originCycle: 1,
      state: "dead",
      payload: { proposalIds: [otherId] },
    });
    await expect(
      f.db.transaction((tx) =>
        applyResultDocumentProposalsInTransaction(tx, {
          ...input,
          decidedByUserId: f.child.userId,
          eventSource: "user",
          eventAgentId: null,
        }),
      ),
    ).rejects.toThrow("one final proposal per document");
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([]);
    const [attempt] = await f.db
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, f.acceptance.attemptId));
    expect(attempt?.state).toBe("submitted");
  });
  it.each([false, true])(
    "publishes a staged head absent Result items without child live links (retained=%s)",
    async (retained) => {
      const f = await setup();
      await acceptResultAttempt(f.db, f.acceptance);
      await f.db.insert(agents).values({
        taskId: f.goalId,
        roleId: f.child.coordinatorRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
      });
      await installLegacyTaskStatusPreset(f.db, f.goalId, "running");
      const goalResult = await seedSubmittedResult(f.db, f.goalId, "Publish goal documents");
      await f.db.insert(resultReviews).values({
        id: ulid(),
        projectId: f.child.projectId,
        taskId: f.goalId,
        ...goalResult,
        decision: "accept",
        actorUserId: f.child.userId,
        ingress: "browser",
        commandId: "native-goal-publication",
        requestHash: "f".repeat(64),
        actionRevision: 1,
        state: "pending",
      });
      if (retained)
        await f.db
          .update(documentProposals)
          .set({ taskId: null, createdByAgentId: null })
          .where(eq(documentProposals.id, f.source.proposal.id));
      const input = {
        taskId: f.goalId,
        ...goalResult,
        decidedByUserId: f.child.userId,
        eventSource: "user" as const,
        eventAgentId: null,
      };
      const admitted = await f.db.transaction((tx) =>
        applyResultDocumentProposalsInTransaction(tx, input),
      );
      if (admitted.kind !== "handoff_required") throw new Error("goal publication handoff missing");
      expect(admitted.handoff.goalDocumentManifest).toEqual([
        expect.objectContaining({
          goalTaskId: f.goalId,
          documentId: f.document.id,
          proposalId: f.source.proposal.id,
          generation: 1,
        }),
      ]);
      expect(
        await f.db
          .select()
          .from(resultItems)
          .where(eq(resultItems.attemptId, goalResult.attemptId)),
      ).toEqual([]);
      const applied = await f.db.transaction((tx) =>
        applyResultDocumentProposalsInTransaction(tx, input, {
          providerConfirmations: [],
          goalDocumentManifest: admitted.handoff.goalDocumentManifest,
          goalDocumentActor: admitted.handoff.goalDocumentActor,
        }),
      );
      expect(applied.kind).toBe("applied");
      expect((await f.db.select().from(goalDocumentHeads))[0]?.state).toBe("published");
      expect(
        (
          await f.db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, f.source.proposal.id))
        )[0],
      ).toMatchObject({
        state: "applied",
        taskId: retained ? null : f.child.taskId,
        createdByAgentWireName: "coordinator",
      });
      const revisions = await f.db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, f.document.id))
        .orderBy(asc(documentRevisions.version));
      expect(revisions).toHaveLength(2);
      expect(revisions[1]).toMatchObject({
        actingTaskId: f.goalId,
        actorAgentId: retained ? null : f.child.coordinator.id,
      });
      expect(revisions[1]?.rationale).toContain(`source task: #${String(f.child.taskNumber)}`);
      expect(revisions[1]?.rationale).toContain("Proposal author: coordinator");
    },
  );

  it("settles every superseded staged proposal in the published head lineage", async () => {
    const f = await setup();
    await acceptResultAttempt(f.db, f.acceptance);
    const nextId = ulid();
    await f.db.insert(documentProposals).values({
      ...f.source.proposal,
      id: nextId,
      number: 2,
      baseProposalId: f.source.proposal.id,
      rootProposalId: nextId,
      canonicalMarkdown: "final tip",
    });
    const goal = await resolveDocumentGoalContext(f.db, f.child.taskId);
    if (!goal) throw new Error("goal missing");
    await f.db.transaction((tx) =>
      stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [nextId] }),
    );
    await f.db.insert(agents).values({
      taskId: f.goalId,
      roleId: f.child.coordinatorRoleId,
      state: "unknown",
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "",
      branchName: "",
      wireName: "coordinator",
    });
    await installLegacyTaskStatusPreset(f.db, f.goalId, "running");
    const goalResult = await seedSubmittedResult(f.db, f.goalId, "Publish final tip");
    await f.db.insert(resultReviews).values({
      id: ulid(),
      projectId: f.child.projectId,
      taskId: f.goalId,
      ...goalResult,
      decision: "accept",
      actorUserId: f.child.userId,
      ingress: "browser",
      commandId: "native-goal-publication-lineage",
      requestHash: "f".repeat(64),
      actionRevision: 1,
      state: "pending",
    });
    const input = {
      taskId: f.goalId,
      ...goalResult,
      decidedByUserId: f.child.userId,
      eventSource: "user" as const,
      eventAgentId: null,
    };
    const admitted = await f.db.transaction((tx) =>
      applyResultDocumentProposalsInTransaction(tx, input),
    );
    if (admitted.kind !== "handoff_required") throw new Error("handoff missing");
    const published = await f.db.transaction((tx) =>
      applyResultDocumentProposalsInTransaction(tx, input, {
        providerConfirmations: [],
        goalDocumentManifest: admitted.handoff.goalDocumentManifest,
        goalDocumentActor: admitted.handoff.goalDocumentActor,
      }),
    );
    if (published.kind !== "applied") throw new Error("publication missing");
    expect(
      await f.db
        .select({ state: documentProposals.state, revision: documentProposals.appliedRevisionId })
        .from(documentProposals)
        .where(eq(documentProposals.documentId, f.document.id)),
    ).toEqual([
      { state: "applied", revision: published.revisions[0]?.revisionId },
      { state: "applied", revision: published.revisions[0]?.revisionId },
    ]);
  });
  it("records global drift only on the goal, admits exact repair, and retires it on publication", async () => {
    const f = await setup();
    await acceptResultAttempt(f.db, f.acceptance);
    const [goalie] = await f.db
      .insert(agents)
      .values({
        taskId: f.goalId,
        roleId: f.child.coordinatorRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
      })
      .returning();
    if (!goalie) throw new Error("goalie missing");
    await installLegacyTaskStatusPreset(f.db, f.goalId, "running");
    await updateTaskPolicy(f.db, f.goalId, { resultRequirement: "required" });
    const session = buildMcpSession(
      { ...f.child, taskId: f.goalId, taskNumber: 3011, coordinator: goalie },
      "coordinator",
    );
    const goalResult = await seedSubmittedResult(f.db, f.goalId, "Publish goal documents");
    const changed = await saveDocumentAsHuman(f.db, f.human, {
      documentId: f.document.id,
      version: f.document.version,
      title: f.document.title,
      kind: f.document.kind,
      body: "global change",
      rationale: "global drift",
    });
    const currentRef = formatDocumentRevisionRef(
      f.child.projectSlug,
      f.source.document.seq,
      changed.version,
    );
    const repairArgs = {
      ref: currentRef,
      body: "global change plus staged change",
      rationale: "merge staged tip",
    };
    await expect(
      updateDocumentProposal(
        f.db,
        session,
        repairArgs,
        documentProposalMutationCommand(session, "update_document", 70),
      ),
    ).rejects.toThrow("goal tip");
    const [head] = await f.db.select().from(goalDocumentHeads);
    if (!head) throw new Error("head missing");
    const rogueId = ulid();
    await f.db.insert(documentProposals).values({
      ...f.source.proposal,
      id: rogueId,
      number: 2,
      taskId: f.goalId,
      createdByAgentId: goalie.id,
      rootProposalId: rogueId,
      baseRevisionId: changed.revision.id,
      baseProposalId: head.proposalId,
    });
    const policy = await resolveResultPolicy(f.db, f.goalId);
    const rogueRef = formatDocumentProposalRef(
      f.child.projectSlug,
      f.source.document.seq,
      2,
      changed.version,
    );
    await expect(
      collectResultItems(f.db, {
        projectId: f.child.projectId,
        taskId: f.goalId,
        attemptId: ulid(),
        policy,
        include: [rogueRef],
        exclude: [],
        previousAttempt: null,
        repository: null,
        expectedCycle: 1,
      }),
    ).rejects.toThrow("goal tip");
    const input = {
      taskId: f.goalId,
      ...goalResult,
      decidedByUserId: null,
      eventSource: "system" as const,
      eventAgentId: null,
    };
    const run = () =>
      withResultReviewDocumentConflictHandling(f.db, () =>
        f.db.transaction((tx) => applyResultDocumentProposalsInTransaction(tx, input)),
      );
    await expect(run()).rejects.toThrow("goal requires document repair");
    await expect(run()).rejects.toThrow("Result attempt is stale");
    expect(
      (
        await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, goalResult.attemptId))
      )[0]?.state,
    ).toBe("changes_requested");
    expect(
      (
        await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.acceptance.attemptId))
      )[0]?.state,
    ).toBe("accepted");
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, f.source.proposal.id))
      )[0],
    ).toMatchObject({ state: "staged", taskId: f.child.taskId });
    expect((await f.db.select().from(goalDocumentHeads))[0]).toEqual(head);
    const records = await f.db
      .select()
      .from(events)
      .where(eq(events.eventType, "GoalDocumentPublicationRepairOpened"));
    expect(records).toHaveLength(1);
    expect(records[0]?.payload).toMatchObject({
      goalTaskId: f.goalId,
      headId: head.id,
      headProposalId: head.proposalId,
      headGeneration: head.generation,
      currentRevisionId: changed.revision.id,
    });
    const [review] = await f.db
      .select()
      .from(resultReviews)
      .where(eq(resultReviews.attemptId, goalResult.attemptId));
    expect(review?.feedback).toContain(`doc get ${currentRef}`);
    expect(review?.feedback).toContain(f.proposal.result_ref);
    expect(review?.feedback).toContain(`doc update ${currentRef}`);
    const repaired = await updateDocumentProposal(
      f.db,
      session,
      repairArgs,
      documentProposalMutationCommand(session, "update_document", 71),
    );
    const source = await proposalSource(f.db, repaired.result_ref);
    expect(source.proposal).toMatchObject({
      baseRevisionId: changed.revision.id,
      baseProposalId: head.proposalId,
      taskId: f.goalId,
    });
    const descendant = await updateDocumentProposal(
      f.db,
      session,
      { ref: repaired.result_ref, body: "final merged content", rationale: "finish repair" },
      documentProposalMutationCommand(session, "update_document", 72),
    );
    const selected = await proposalSource(f.db, descendant.result_ref);
    expect(selected.proposal.baseProposalId).toBe(head.proposalId);
    const state = await resolveTaskState(f.db, f.goalId);
    if (!state) throw new Error("goal state missing");
    await mcpSetTaskProgress(
      f.db,
      { ...session, isGoalie: true, scopeTaskId: f.goalId, scopeProjectId: f.child.projectId },
      {
        pct: 100,
        note: "Repair ready",
        expected_cycle: state.cycle,
        expected_revision: state.revision,
      },
      { commandId: "goal-repair-ready" },
    );
    const replacement = await commitResultSubmission(f.db, {
      taskId: f.goalId,
      projectId: f.child.projectId,
      coordinatorAgentId: goalie.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "goal-document-repair-resubmission",
        summary: "Merged global and staged content",
        include: [descendant.result_ref],
      },
      repository: null,
    });
    const replacementInput = {
      ...input,
      resultId: replacement.resultId,
      attemptId: replacement.attemptId,
    };
    const frozen = await f.db.transaction((tx) =>
      applyResultDocumentProposalsInTransaction(tx, replacementInput),
    );
    if (frozen.kind !== "handoff_required") throw new Error("handoff missing");
    expect(frozen.handoff.goalDocumentManifest).toEqual([
      {
        goalTaskId: f.goalId,
        headId: head.id,
        documentId: f.document.id,
        proposalId: head.proposalId,
        generation: head.generation,
        publicationProposalId: selected.proposal.id,
      },
    ]);
    const result = await f.db.transaction((tx) =>
      applyResultDocumentProposalsInTransaction(tx, replacementInput, {
        providerConfirmations: [],
        goalDocumentManifest: frozen.handoff.goalDocumentManifest,
        goalDocumentActor: frozen.handoff.goalDocumentActor,
      }),
    );
    expect(result.kind).toBe("applied");
    expect(
      (
        await f.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, f.source.proposal.id))
      )[0]?.state,
    ).toBe("applied");
    expect(
      (await f.db.select().from(documents).where(eq(documents.id, f.document.id)))[0]?.body,
    ).toBe("final merged content");
    expect(
      await f.db
        .select()
        .from(events)
        .where(eq(events.eventType, "GoalDocumentPublicationRepairSettled")),
    ).toHaveLength(1);
    const [publishedHead] = await f.db.select().from(goalDocumentHeads);
    expect(
      await admitsGoalDocumentPublicationRepair(f.db, {
        taskId: f.goalId,
        head: publishedHead ?? null,
        document: source.document,
        baseRevisionId: changed.revision.id,
        baseProposalId: head.proposalId,
      }),
    ).toBe(false);
  });
});

describe("collab parent Result document authority", () => {
  it("accepts native Other documents in the child project with typed parent evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldCollabChildAdmission(db);
      const proposal = await createDocumentProposal(
        db,
        buildMcpSession(f.child, "coordinator"),
        {
          title: "Child handbook",
          kind: "general",
          body: "# Child handbook",
          rationale: "Child outcome",
        },
        documentProposalMutationCommand(
          buildMcpSession(f.child, "coordinator"),
          "create_document",
          1,
        ),
      );
      const submitted = await seedSubmittedResult(db, f.child.taskId, "Publish child handbook");
      const source = await includeProposal(db, {
        projectId: f.child.projectId,
        attemptId: submitted.attemptId,
        ref: proposal.result_ref,
      });
      const input = {
        taskId: f.child.taskId,
        ...submitted,
        actor: { kind: "agent" as const, id: f.parent.coordinator.id },
        decision: "accept" as const,
        commandId: "collab-native-accept",
        parentAcceptance: f.parentAcceptance,
      };
      await acceptResultAttempt(db, input);
      expect(
        (await db.select().from(documents).where(eq(documents.id, source.document.id)))[0],
      ).toMatchObject({ projectId: f.child.projectId, state: "live" });
      expect(
        await db.select().from(documents).where(eq(documents.projectId, f.parent.projectId)),
      ).toEqual([]);
      expect(
        (await db.select().from(taskResults).where(eq(taskResults.id, submitted.resultId)))[0],
      ).toMatchObject({ state: "accepted", acceptanceCause: "parent_acceptance" });
      expect((await db.select().from(resultReviews))[0]).toMatchObject({
        parentAcceptance: f.parentAcceptance,
        owningGoalTaskId: null,
        goalieAgentId: f.parent.coordinator.id,
        state: "committed",
      });
      await expect(acceptResultAttempt(db, input)).resolves.toMatchObject({ replayed: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the committed review and frozen coordinator when the parent project is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { parent, child, parentAcceptance } = await scaffoldCollabChildAdmission(db);
      const submitted = await seedSubmittedResult(
        db,
        child.taskId,
        "Accepted by the collab parent",
      );
      const input = {
        taskId: child.taskId,
        ...submitted,
        actor: { kind: "agent" as const, id: parent.coordinator.id },
        decision: "accept" as const,
        commandId: "collab-accept-before-parent-deletion",
        parentAcceptance,
      };
      const accepted = await acceptResultAttempt(db, input);
      if ("kind" in accepted) throw new Error("expected a committed review");
      const readReview = async () =>
        (await db.select().from(resultReviews).where(eq(resultReviews.id, accepted.reviewId)))[0];
      expect(await readReview()).toMatchObject({
        goalieAgentId: parent.coordinator.id,
        state: "committed",
      });

      await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
        target: { kind: "project", accountId: parent.accountId, projectId: parent.projectId },
        actorUserId: parent.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });

      expect(await db.select().from(agents).where(eq(agents.id, parent.coordinator.id))).toEqual(
        [],
      );
      expect(await readReview()).toMatchObject({
        goalieAgentId: null,
        deletedGoalieAgentId: parent.coordinator.id,
        taskId: child.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        commandId: input.commandId,
        decision: "accept",
        state: "committed",
        parentAcceptance,
      });
      expect(
        await db.select().from(taskResults).where(eq(taskResults.id, submitted.resultId)),
      ).toMatchObject([{ taskId: child.taskId, state: "accepted" }]);
      const resultView = await loadResultTaskViewById(db, {
        projectId: child.projectId,
        resultId: submitted.resultId,
      });
      expect(resultView?.attempts[0]?.reviews).toMatchObject([
        { id: accepted.reviewId, actor: "deleted coordinator" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["parent closes", "parent project is deleted"] as const)(
    "releases a pending provider application without publishing if the %s",
    async (exit) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldCollabChildAdmission(db);
        const document = await createDocumentAsHuman(
          db,
          { projectId: f.child.projectId, userId: f.child.userId },
          {
            placement: "task",
            taskId: f.child.taskId,
            title: "Child provider handbook",
            kind: "general",
            body: "Original",
            rationale: "Provider base",
          },
        );
        const integration = await seedSlackIntegration(db, f.child);
        const entityId = ulid();
        const bindingId = ulid();
        const observationId = ulid();
        await db.insert(integrationEntities).values({
          id: entityId,
          accountId: f.child.accountId,
          providerScopeId: integration.providerScopeId,
          accountIntegrationId: integration.integration.id,
          entityKind: "document",
          externalId: "F_COLLAB_CHILD",
        });
        await db.insert(documentBindings).values({
          id: bindingId,
          accountId: f.child.accountId,
          projectId: f.child.projectId,
          documentId: document.id,
          accountIntegrationId: integration.integration.id,
          providerScopeId: integration.providerScopeId,
          integrationEntityId: entityId,
          projectIntegrationId: integration.binding.id,
          creationProvenance: "linked child fixture",
          createdByUserId: f.child.userId,
        });
        await db.insert(documentObservations).values({
          id: observationId,
          projectId: f.child.projectId,
          number: 1,
          bindingId,
          documentId: document.id,
          documentRevisionId: document.revision.id,
          providerRevisionToken: "child-base",
          cause: "fixture",
          observedAt: new Date(),
          verifiedCurrentAt: new Date(),
          availability: "available",
        });
        await db
          .update(documentBindings)
          .set({ currentObservationId: observationId })
          .where(eq(documentBindings.id, bindingId));
        const session = buildMcpSession(f.child, "coordinator");
        const proposal = await updateDocumentProposal(
          db,
          session,
          {
            ref: document.resultRef,
            body: "Parent-approved edit",
            rationale: "Child provider outcome",
          },
          documentProposalMutationCommand(session, "update_document", 1),
        );
        const submitted = await seedSubmittedResult(
          db,
          f.child.taskId,
          "Publish provider child edit",
        );
        await includeProposal(db, {
          projectId: f.child.projectId,
          attemptId: submitted.attemptId,
          ref: proposal.result_ref,
        });
        const acceptance = {
          taskId: f.child.taskId,
          ...submitted,
          actor: { kind: "agent" as const, id: f.parent.coordinator.id },
          decision: "accept" as const,
          commandId: "collab-provider-accept",
          parentAcceptance: f.parentAcceptance,
        };
        const memoryKindId = ulid();
        const memoryStageId = ulid();
        await db.insert(memoryKinds).values({
          id: memoryKindId,
          projectId: f.child.projectId,
          name: "entity",
          description: "Child entities",
        });
        await db.insert(memoryStages).values({
          id: memoryStageId,
          projectId: f.child.projectId,
          ownerTaskId: f.child.taskId,
          cycle: 1,
          seq: 1,
          op: "create",
          baseKind: "none",
          kindId: memoryKindId,
          description: "Parent-approved memory",
          content: "Only apply under a live parent acceptance.",
        });
        const pending = await acceptResultAttempt(db, acceptance);
        if (!("kind" in pending)) throw new Error("accept did not hand off to the apply effect");
        const effectId = pending.effectId;
        const readEffect = async () =>
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0];
        const readReview = async () =>
          (
            await db
              .select()
              .from(resultReviews)
              .where(eq(resultReviews.commandId, acceptance.commandId))
          )[0];
        expect(await readEffect()).toMatchObject({
          state: "pending",
          resultDocumentExecutionState: "not_started",
          payload: { acceptance: { parentAcceptance: f.parentAcceptance } },
        });
        expect(await readReview()).toMatchObject({ state: "pending" });

        if (exit === "parent closes") {
          // Commit the parent close before dispatching its cascade, so the apply
          // guard sees a closed parent and an otherwise current child attempt.
          await db.transaction((tx) =>
            claimTaskCloseTransition(tx, f.parent.taskId, {
              status: "cancelled",
              cause: "user",
              commandId: "close-collab-parent",
              ingress: "browser",
              eagerDevNotification: false,
            }),
          );
          expect(
            await db
              .select({ phase: taskStates.phase })
              .from(taskStates)
              .where(eq(taskStates.taskId, f.parent.taskId)),
          ).toEqual([{ phase: "closed" }]);
        } else {
          await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
            target: {
              kind: "project",
              accountId: f.parent.accountId,
              projectId: f.parent.projectId,
            },
            actorUserId: f.parent.userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
          expect(
            await db
              .select({ id: projects.id })
              .from(projects)
              .where(eq(projects.id, f.parent.projectId)),
          ).toEqual([]);
          const detached = await readReview();
          expect(detached).toMatchObject({
            state: "abandoned",
            abandonmentCode: "parent_deleted",
            goalieAgentId: null,
            deletedGoalieAgentId: f.parent.coordinator.id,
          });
          expect(detached?.abandonedAt).toBeInstanceOf(Date);
        }

        await runEffectSweep(db, { effectIds: [effectId] });
        const abandoned = await readReview();
        expect(abandoned?.state).toBe("abandoned");
        expect(abandoned?.abandonedAt).toBeInstanceOf(Date);
        expect(
          (await db.select().from(memoryStages).where(eq(memoryStages.id, memoryStageId)))[0],
        ).toMatchObject({ status: "pending" });
        expect(
          await db.select().from(memories).where(eq(memories.projectId, f.child.projectId)),
        ).toEqual([]);
        expect((await db.select().from(documentProposals))[0]?.state).toBe("pending");
        expect(
          (await db.select().from(documents).where(eq(documents.id, document.id)))[0]
            ?.currentRevisionId,
        ).toBe(document.revision.id);
        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state,
        ).toBe("submitted");
        expect(await readEffect()).toMatchObject({
          state: "dead",
          resultDocumentExecutionState: "released",
          resultDocumentExecutionStartedAt: null,
        });
        if (exit === "parent project is deleted") {
          expect(
            await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.child.taskId)),
          ).toEqual([{ id: f.child.taskId }]);
          expect(
            await db.select().from(taskResults).where(eq(taskResults.id, submitted.resultId)),
          ).toMatchObject([
            { taskId: f.child.taskId, state: "open", currentAttemptId: submitted.attemptId },
          ]);
          const fresh = await acceptResultAttempt(db, {
            taskId: f.child.taskId,
            ...submitted,
            actor: { kind: "user", id: f.child.userId },
            decision: "accept",
            commandId: "fresh-member-accept",
          });
          if (!("kind" in fresh)) throw new Error("fresh member accept did not hand off");
          expect(fresh.effectId).not.toBe(effectId);
          expect(
            await db.select().from(taskEffects).where(eq(taskEffects.id, fresh.effectId)),
          ).toMatchObject([
            {
              taskId: f.child.taskId,
              target: submitted.attemptId,
              resultDocumentGeneration: 2,
              resultDocumentExecutionState: "not_started",
            },
          ]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
