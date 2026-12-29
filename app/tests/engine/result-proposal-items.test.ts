import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { tasks } from "@/server/db/schema";
import { updateTaskPolicy } from "../helpers/fixtures";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatObservationRef,
  parseDocumentTaskRefSource,
} from "@/lib/unc-ref";
import {
  documentBindings,
  documentObservations,
  documentProposals,
  events,
  integrationEntities,
  projects,
  slackResultCardProjections,
  resultAttempts,
  resultItems,
  taskAttachments,
  taskEffects,
  taskResults,
  taskStates,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { collectResultItems } from "@/server/engine/results/items";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { loadResultAttemptView } from "@/server/engine/results/view";
import { acceptResultAttempt, requestResultChangesAs } from "@/server/engine/results/review";
import type { ResultPolicy } from "@/server/engine/results/types";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { insertTaskDocumentAttachmentFixture } from "../helpers/document-fixtures";
import { seedSlackIntegration } from "../helpers/slack";

const POLICY: ResultPolicy = {
  requirement: "required",
  deliveryCode: "not_required",
  primaryKind: "itemless",
  autonomous: false,
  conversation: false,
  goalParent: false,
  validationRequired: false,
  validationDispatchable: false,
};

async function addCurrentObservation(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  input: {
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>;
    integration: Awaited<ReturnType<typeof seedSlackIntegration>>;
    documentId: string;
    revisionId: string;
    number: number;
  },
): Promise<string> {
  const entityId = ulid();
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: input.scaffold.accountId,
    providerScopeId: input.integration.providerScopeId,
    accountIntegrationId: input.integration.integration.id,
    entityKind: "document",
    externalId: `proposal-result-${String(input.number)}`,
  });
  const bindingId = ulid();
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: input.scaffold.accountId,
    projectId: input.scaffold.projectId,
    documentId: input.documentId,
    accountIntegrationId: input.integration.integration.id,
    providerScopeId: input.integration.providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: input.integration.binding.id,
    creationProvenance: "result proposal test",
    createdByUserId: input.scaffold.userId,
  });
  const observationId = ulid();
  await db.insert(documentObservations).values({
    id: observationId,
    projectId: input.scaffold.projectId,
    number: input.number,
    bindingId,
    documentId: input.documentId,
    documentRevisionId: input.revisionId,
    providerRevisionToken: `provider-${String(input.number)}`,
    cause: "fixture",
    observedAt: new Date("2026-09-17T00:00:00Z"),
    verifiedCurrentAt: new Date("2026-09-17T00:00:01Z"),
    availability: "available",
  });
  await db
    .update(documentBindings)
    .set({ currentObservationId: observationId })
    .where(eq(documentBindings.id, bindingId));
  return formatObservationRef(input.scaffold.projectSlug, "slack", input.number);
}

describe("Result document proposal items", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => cleanup?.());

  it.each(["revision", "observation"] as const)(
    "submits inherited %s evidence without changing goal consumption and refuses revoked grants",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const child = await scaffoldTask(db, { taskNumber: 2388, withWorker: false });
      const goal = { ...child, taskId: ulid() };
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: goal.taskId,
          projectId: goal.projectId,
          number: 2387,
          slug: "evidence-goal",
          title: "Evidence goal",
          content: "",
          createdBy: goal.userId,
          kind: "goal",
          workflowId: goal.workflowId,
          deliveryCode: "not_required",
          resultRequirement: "required",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: goal.projectId },
      });
      await db.update(tasks).set({ relatedTaskId: goal.taskId }).where(eq(tasks.id, child.taskId));
      await updateTaskPolicy(db, child.taskId, {
        resultRequirement: "required",
        deliveryCode: "not_required",
        validationEffort: "off",
      });
      const human = { projectId: goal.projectId, userId: goal.userId };
      const document = await createDocumentAsHuman(db, human, {
        placement: "library",
        title: "Inherited evidence",
        kind: "general",
        body: "Evidence",
        rationale: "Goal source",
      });
      await grantDocumentAttachmentAsHuman(db, human, {
        taskId: goal.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const ref =
        kind === "revision"
          ? document.resultRef
          : await addCurrentObservation(db, {
              scaffold: child,
              integration: await seedSlackIntegration(db, child),
              documentId: document.id,
              revisionId: document.revision.id,
              number: 2388,
            });
      const before = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.documentId, document.id));
      const submit = (commandId: string) =>
        commitResultSubmission(db, {
          taskId: child.taskId,
          projectId: child.projectId,
          coordinatorAgentId: child.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: { commandId, summary: "Inherited evidence", include: [ref] },
          repository: null,
        });
      const submitted = await submit("inherited-evidence");
      expect(
        await db.select().from(resultItems).where(eq(resultItems.attemptId, submitted.attemptId)),
      ).toEqual([
        expect.objectContaining({
          registeredType: kind === "revision" ? "document_revision" : "provider_observation",
          documentId: document.id,
        }),
      ]);
      expect(
        await db.select().from(taskAttachments).where(eq(taskAttachments.documentId, document.id)),
      ).toEqual(before);
      await requestResultChangesAs(db, {
        taskId: child.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: child.userId },
        feedback: "Recheck evidence",
        commandId: "recheck-inherited-evidence",
      });
      await revokeDocumentAttachmentAsHuman(db, human, {
        taskId: goal.taskId,
        documentId: document.id,
      });
      await expect(submit("revoked-inherited-evidence")).rejects.toThrow("unrelated to this task");
    },
  );

  it("resolves explicit canonical proposals for distinct documents as frozen PRIMARY items", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2390,
      taskSlug: "result-proposal-primary",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const created = await createDocumentProposal(
      db,
      session,
      {
        title: "Reviewed runbook",
        kind: "general",
        body: "# Runbook\n\nShip it.",
        rationale: "Submit the reviewed runbook.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const other = await createDocumentProposal(
      db,
      session,
      {
        title: "Release notes",
        kind: "general",
        body: "# Release",
        rationale: "Submit a second document.",
      },
      documentProposalMutationCommand(session, "create_document", 2),
    );

    const items = await collectResultItems(db, {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      attemptId: "attempt-result-proposal-primary",
      policy: POLICY,
      include: [created.result_ref, other.result_ref],
      exclude: [],
      previousAttempt: null,
      repository: null,
      expectedCycle: 1,
    });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      position: 0,
      registeredType: "document_proposal",
      role: "primary",
      title: "Reviewed runbook",
      displayMetadata: {
        ref: created.result_ref,
      },
    });
    expect(items[0]?.displayMetadata.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(items[0]?.documentId).toBeTruthy();
    expect(items[0]?.documentProposalId).toBeTruthy();
    expect(items[1]).toMatchObject({
      position: 1,
      registeredType: "document_proposal",
      role: "primary",
      title: "Release notes",
      displayMetadata: { ref: other.result_ref },
    });
  });

  it("rejects a proposal combined with its committed revision in either order", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2392,
      taskSlug: "proposal-evidence-conflict",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const approved = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Approved runbook",
        kind: "general",
        body: "approved",
        rationale: "Create the approved base.",
      },
    );
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: approved.resultRef,
        body: "proposed",
        rationale: "Propose the reviewed change.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const expected = `Result includes proposal ${proposal.result_ref} and ${approved.resultRef} for the same document ${approved.wire}. A document proposal cannot be combined with committed evidence for that document.`;

    for (const include of [
      [proposal.result_ref, approved.resultRef],
      [approved.resultRef, proposal.result_ref],
    ]) {
      await expect(
        collectResultItems(db, {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          attemptId: "attempt-result-proposal-evidence-conflict",
          policy: POLICY,
          include,
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).rejects.toThrow(expected);
    }
  });

  it("rejects duplicate, parent-child, reverse, and sibling proposal selections", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2391,
      taskSlug: "result-proposal-conflicts",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const root = await createDocumentProposal(
      db,
      session,
      {
        title: "Create proposal",
        kind: "general",
        body: "root",
        rationale: "Create the document.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const child = await updateDocumentProposal(
      db,
      session,
      { ref: root.result_ref, body: "child", rationale: "First alternative." },
      documentProposalMutationCommand(session, "update_document", 2),
    );
    const sibling = await updateDocumentProposal(
      db,
      session,
      { ref: root.result_ref, body: "sibling", rationale: "Second alternative." },
      documentProposalMutationCommand(session, "update_document", 3),
    );
    const parsed = parseDocumentTaskRefSource(root.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal fixture ref missing");
    const documentRef = formatDocumentRef(scaffold.projectSlug, parsed.documentSequence);
    const expected = `Result includes more than one proposal for ${documentRef}. Include exactly one proposal per document.`;

    for (const include of [
      [root.result_ref, root.result_ref],
      [root.result_ref, child.result_ref],
      [child.result_ref, root.result_ref],
      [child.result_ref, sibling.result_ref],
    ]) {
      await expect(
        collectResultItems(db, {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          attemptId: "attempt-result-proposal-conflicts",
          policy: POLICY,
          include,
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).rejects.toThrow(expected);
    }
  });

  it("allows committed evidence beside a proposal only when it belongs to another document", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2394,
      taskSlug: "proposal-evidence-matrix",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposedDocument = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Proposed document",
        kind: "general",
        body: "committed A",
        rationale: "Create proposal source A.",
      },
    );
    const otherDocument = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Other document",
        kind: "general",
        body: "committed B",
        rationale: "Create independent evidence B.",
      },
    );
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: proposedDocument.resultRef,
        body: "proposed A",
        rationale: "Propose A.",
      },
      documentProposalMutationCommand(session, "update_document", 20),
    );
    const integration = await seedSlackIntegration(db, scaffold);
    const proposedObservation = await addCurrentObservation(db, {
      scaffold,
      integration,
      documentId: proposedDocument.id,
      revisionId: proposedDocument.revision.id,
      number: 23_941,
    });
    const otherObservation = await addCurrentObservation(db, {
      scaffold,
      integration,
      documentId: otherDocument.id,
      revisionId: otherDocument.revision.id,
      number: 23_942,
    });

    await expect(
      collectResultItems(db, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        attemptId: "attempt-proposal-observation-conflict",
        policy: POLICY,
        include: [proposal.result_ref, proposedObservation],
        exclude: [],
        previousAttempt: null,
        repository: null,
        expectedCycle: 1,
      }),
    ).rejects.toThrow("A document proposal cannot be combined with committed evidence");

    const withProposal = await collectResultItems(db, {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      attemptId: "attempt-proposal-other-evidence",
      policy: POLICY,
      include: [proposal.result_ref, otherDocument.resultRef, otherObservation],
      exclude: [],
      previousAttempt: null,
      repository: null,
      expectedCycle: 1,
    });
    expect(withProposal.map((item) => item.registeredType)).toEqual([
      "document_proposal",
      "document_revision",
      "provider_observation",
    ]);
    expect(new Set(withProposal.map((item) => item.documentId))).toEqual(
      new Set([proposedDocument.id, otherDocument.id]),
    );

    const evidenceOnly = await collectResultItems(db, {
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      attemptId: "attempt-revision-observation-unchanged",
      policy: POLICY,
      include: [otherDocument.resultRef, otherObservation],
      exclude: [],
      previousAttempt: null,
      repository: null,
      expectedCycle: 1,
    });
    expect(evidenceOnly.map((item) => item.registeredType)).toEqual([
      "document_revision",
      "provider_observation",
    ]);
  });

  it("keeps source-project identity for attached proposals and rechecks task, cycle, and edit grant", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const target = await scaffoldTask(db, {
      taskNumber: 2395,
      taskSlug: "cross-project-proposal-target",
      withWorker: false,
    });
    const source = await scaffoldTask(db, {
      accountId: target.accountId,
      userId: target.userId,
      taskNumber: 2396,
      taskSlug: "cross-project-proposal-source",
      withWorker: false,
    });
    const sourceDocument = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: source.userId },
      {
        placement: "library",
        title: "Shared runbook",
        kind: "general",
        body: "shared base",
        rationale: "Create a cross-project source.",
      },
    );
    const [attachment] = await insertTaskDocumentAttachmentFixture(db, {
      id: ulid(),
      projectId: target.projectId,
      documentId: sourceDocument.id,
      taskId: target.taskId,
      role: "dependency",
      consumedRevisionId: sourceDocument.revision.id,
      agentAccess: "edit",
      grantedByUserId: target.userId,
    });
    if (!attachment) throw new Error("cross-project attachment fixture missing");
    const session = buildMcpSession(target, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: sourceDocument.resultRef,
        body: "shared proposal",
        rationale: "Propose through the edit grant.",
      },
      documentProposalMutationCommand(session, "update_document", 30),
    );
    const parsed = parseDocumentTaskRefSource(proposal.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal fixture ref missing");
    const [proposalRow] = await db
      .select()
      .from(documentProposals)
      .where(
        and(
          eq(documentProposals.documentId, sourceDocument.id),
          eq(documentProposals.number, parsed.proposal),
        ),
      );
    if (!proposalRow) throw new Error("proposal fixture row missing");

    const collect = () =>
      collectResultItems(db, {
        projectId: target.projectId,
        taskId: target.taskId,
        attemptId: "attempt-cross-project-proposal",
        policy: POLICY,
        include: [proposal.result_ref],
        exclude: [],
        previousAttempt: null,
        repository: null,
        expectedCycle: 1,
      });
    const [item] = await collect();
    expect(item).toMatchObject({
      documentId: sourceDocument.id,
      documentProposalId: proposalRow.id,
      displayMetadata: {
        ref: proposal.result_ref,
        contentHash: proposalRow.contentHash,
      },
    });
    expect(proposal.result_ref).toContain(`unc://${source.projectSlug}/document/`);

    await db
      .update(taskAttachments)
      .set({ revokedAt: new Date("2026-09-17T01:00:00Z"), revokedByUserId: target.userId })
      .where(eq(taskAttachments.id, attachment.id));
    await expect(collect()).rejects.toThrow("an active edit grant is required");
    await db
      .update(taskAttachments)
      .set({ revokedAt: null, revokedByUserId: null })
      .where(eq(taskAttachments.id, attachment.id));

    await db
      .update(documentProposals)
      .set({ taskId: null })
      .where(eq(documentProposals.id, proposalRow.id));
    await expect(collect()).rejects.toThrow("unrelated to this task cycle");
    await db
      .update(documentProposals)
      .set({ taskId: target.taskId, taskCycle: 2 })
      .where(eq(documentProposals.id, proposalRow.id));
    await expect(collect()).rejects.toThrow("unrelated to this task cycle");
  });

  it("rolls back every Result projection when proposal evidence collides", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2397,
      taskSlug: "proposal-collision-rollback",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Collision source",
        kind: "general",
        body: "committed",
        rationale: "Create collision source.",
      },
    );
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: document.resultRef, body: "proposal", rationale: "Create collision." },
      documentProposalMutationCommand(session, "update_document", 40),
    );
    const before = {
      results: await db.select().from(taskResults).where(eq(taskResults.taskId, scaffold.taskId)),
      attempts: await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, scaffold.taskId)),
      items: await db.select().from(resultItems),
      events: await db.select().from(events).where(eq(events.taskId, scaffold.taskId)),
      cards: await db
        .select()
        .from(slackResultCardProjections)
        .innerJoin(tasks, eq(tasks.id, slackResultCardProjections.taskId))
        .where(eq(tasks.projectId, scaffold.projectId)),
      effects: await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId)),
    };

    await expect(
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "proposal-collision-rollback",
          summary: "Must roll back",
          include: [proposal.result_ref, document.resultRef],
        },
        repository: null,
      }),
    ).rejects.toThrow("A document proposal cannot be combined with committed evidence");

    expect(
      await db.select().from(taskResults).where(eq(taskResults.taskId, scaffold.taskId)),
    ).toEqual(before.results);
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, scaffold.taskId)),
    ).toEqual(before.attempts);
    expect(await db.select().from(resultItems)).toEqual(before.items);
    expect(await db.select().from(events).where(eq(events.taskId, scaffold.taskId))).toEqual(
      before.events,
    );
    expect(
      await db
        .select()
        .from(slackResultCardProjections)
        .innerJoin(tasks, eq(tasks.id, slackResultCardProjections.taskId))
        .where(eq(tasks.projectId, scaffold.projectId)),
    ).toEqual(before.cards);
    expect(
      await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId)),
    ).toEqual(before.effects);
  });

  it("renders a frozen proposal item after its source disappears but refuses the ref again", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2398,
      taskSlug: "proposal-frozen-history",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Frozen proposal",
        kind: "general",
        body: "frozen body",
        rationale: "Submit an exact proposal.",
      },
      documentProposalMutationCommand(session, "create_document", 50),
    );
    const parsed = parseDocumentTaskRefSource(proposal.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal fixture ref missing");
    const [proposalRow] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.number, parsed.proposal));
    if (!proposalRow) throw new Error("proposal fixture row missing");
    const submitted = await commitResultSubmission(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "proposal-frozen-history",
        summary: "Frozen proposal Result",
        include: [proposal.result_ref],
      },
      repository: null,
    });
    expect(submitted.items).toEqual([
      expect.objectContaining({
        position: 0,
        type: "document_proposal",
        role: "primary",
        title: "Frozen proposal",
        displayMetadata: {
          ref: proposal.result_ref,
          contentHash: proposalRow.contentHash,
          baseProposalId: null,
        },
      }),
    ]);

    await db.delete(documentProposals).where(eq(documentProposals.id, proposalRow.id));
    const [orphaned] = await db
      .select()
      .from(resultItems)
      .where(eq(resultItems.attemptId, submitted.attemptId));
    expect(orphaned).toMatchObject({
      registeredType: "document_proposal",
      documentId: null,
      documentProposalId: null,
      displayMetadata: {
        ref: proposal.result_ref,
        contentHash: proposalRow.contentHash,
      },
    });
    const historical = await loadResultAttemptView(db, {
      taskId: scaffold.taskId,
      attemptId: submitted.attemptId,
      validationRequired: false,
    });
    expect(historical.items).toEqual([
      expect.objectContaining({
        position: 0,
        type: "document_proposal",
        role: "primary",
        title: "Frozen proposal",
        source: "source unavailable",
        displayMetadata: {
          ref: proposal.result_ref,
          contentHash: proposalRow.contentHash,
          baseProposalId: null,
        },
      }),
    ]);
    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "accept-missing-proposal",
      }),
    ).rejects.toThrow("Result contains a required document source that is unavailable");
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, submitted.attemptId));
    await db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    await expect(
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "new-attempt-missing-proposal",
          summary: "Must not reuse a missing proposal",
          include: [proposal.result_ref],
        },
        repository: null,
      }),
    ).rejects.toThrow(`Result document proposal not found: ${proposal.result_ref}`);
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, scaffold.taskId)),
    ).toHaveLength(1);
  });

  it("reuses a pending proposal from a changes_requested attempt but not from a submitted one", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2399,
      taskSlug: "proposal-attempt-reuse",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await createDocumentProposal(
      db,
      session,
      {
        title: "Reused proposal",
        kind: "general",
        body: "A changes_requested attempt cannot own this proposal.",
        rationale: "Exercise proposal Result ownership.",
      },
      documentProposalMutationCommand(session, "create_document", 51),
    );
    const submit = (commandId: string) =>
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId, summary: commandId, include: [proposal.result_ref] },
        repository: null,
      });
    const first = await submit("proposal-first-attempt");

    // The submitted attempt still owns the proposal.
    await expect(
      collectResultItems(db, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        attemptId: ulid(),
        policy: POLICY,
        include: [proposal.result_ref],
        exclude: [],
        previousAttempt: null,
        repository: null,
        expectedCycle: 1,
      }),
    ).rejects.toThrow(
      `document proposal already belongs to a Result attempt: ${proposal.result_ref}`,
    );

    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, first.attemptId));
    await db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    const second = await submit("proposal-second-attempt");
    expect(second.attemptNumber).toBe(2);
    expect(second.items).toEqual([
      expect.objectContaining({
        type: "document_proposal",
        role: "primary",
        displayMetadata: expect.objectContaining({ ref: proposal.result_ref }) as Record<
          string,
          string
        >,
      }),
    ]);
  });

  it("refuses a carried proposal whose base moved and drops it when excluded", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2398,
      taskSlug: "carried-proposal-stale-base",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const base = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Runbook",
      kind: "general",
      body: "Revision one.",
      rationale: "Seed revision one.",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: base.resultRef, body: "Change on revision one.", rationale: "Propose on one." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submit = (commandId: string, exclude: string[] = []) =>
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId, summary: commandId, include: [], exclude },
        repository: null,
      });
    const first = await commitResultSubmission(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "with-proposal", summary: "Runbook", include: [proposal.result_ref] },
      repository: null,
    });
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, first.attemptId));
    await db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    await saveDocumentAsHuman(db, actor, {
      documentId: base.id,
      version: base.version,
      title: base.title,
      kind: base.kind,
      body: "Revision two.",
      rationale: "Another task published revision two.",
    });
    const baseRef = parseDocumentTaskRefSource(base.resultRef);
    if (baseRef?.kind !== "documentRevision") throw new Error("document fixture ref missing");
    const documentRef = formatDocumentRef(scaffold.projectSlug, baseRef.documentSequence);

    await expect(submit("carried-stale")).rejects.toThrow(
      `${proposal.result_ref} was carried from attempt 1 and is refused: document proposal ${proposal.result_ref} is based on revision 1`,
    );
    await expect(submit("carried-stale-2")).rejects.toThrow("list the document in `exclude`");
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, scaffold.taskId)),
    ).toHaveLength(1);

    const excluded = await submit("excluded", [documentRef]);
    expect(excluded.attemptNumber).toBe(2);
    expect(excluded.items).toEqual([]);
  });

  it("carries a proposal under the current slug after its project is renamed", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2400,
      taskSlug: "carried-renamed-project",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const base = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Runbook",
        kind: "general",
        body: "Revision one.",
        rationale: "Seed revision one.",
      },
    );
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: base.resultRef, body: "Change on revision one.", rationale: "Propose on one." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const first = await commitResultSubmission(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "with-proposal", summary: "Runbook", include: [proposal.result_ref] },
      repository: null,
    });
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, first.attemptId));
    await db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    const renamed = `${scaffold.projectSlug}-r`;
    await db.update(projects).set({ slug: renamed }).where(eq(projects.id, scaffold.projectId));
    const baseRef = parseDocumentTaskRefSource(base.resultRef);
    if (baseRef?.kind !== "documentRevision") throw new Error("document fixture ref missing");

    const second = await commitResultSubmission(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "carried", summary: "Carried", include: [] },
      repository: null,
    });
    expect(second.items).toEqual([
      expect.objectContaining({
        type: "document_proposal",
        displayMetadata: expect.objectContaining({
          ref: formatDocumentProposalRef(renamed, baseRef.documentSequence, 1, base.version),
        }) as Record<string, string>,
      }),
    ]);
  });

  it("requires excluding a carried proposal whose source project is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const target = await scaffoldTask(db, {
      taskNumber: 2401,
      taskSlug: "carry-target",
      withWorker: false,
    });
    const source = await scaffoldTask(db, {
      accountId: target.accountId,
      userId: target.userId,
      taskNumber: 2402,
      taskSlug: "carry-source",
      withoutCheckout: true,
      withWorker: false,
    });
    await updateTaskPolicy(db, target.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const base = await createDocumentAsHuman(
      db,
      { projectId: source.projectId, userId: source.userId },
      {
        placement: "library",
        title: "Shared guide",
        kind: "general",
        body: "Guide",
        rationale: "Initial guide.",
      },
    );
    await insertTaskDocumentAttachmentFixture(db, {
      id: ulid(),
      projectId: target.projectId,
      documentId: base.id,
      taskId: target.taskId,
      role: "dependency",
      consumedRevisionId: base.revision.id,
      agentAccess: "edit",
      grantedByUserId: target.userId,
    });
    const session = buildMcpSession(target, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: base.resultRef, body: "Changed guide", rationale: "Guide change." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submit = (commandId: string, exclude: string[] = []) =>
      commitResultSubmission(db, {
        taskId: target.taskId,
        projectId: target.projectId,
        coordinatorAgentId: target.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId,
          summary: commandId,
          include: commandId === "first" ? [proposal.result_ref] : [],
          exclude,
        },
        repository: null,
      });
    const first = await submit("first");
    await requestResultChangesAs(db, {
      taskId: target.taskId,
      resultId: first.resultId,
      attemptId: first.attemptId,
      actor: { kind: "user", id: target.userId },
      feedback: "Revise the code.",
      commandId: "changes",
    });
    await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
      target: { kind: "project", accountId: source.accountId, projectId: source.projectId },
      actorUserId: source.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const baseRef = parseDocumentTaskRefSource(base.resultRef);
    if (baseRef?.kind !== "documentRevision") throw new Error("document fixture ref missing");
    const documentRef = formatDocumentRef(source.projectSlug, baseRef.documentSequence);

    await expect(submit("silent")).rejects.toThrow(
      `Attempt 1 included ${documentRef} through ${proposal.result_ref}, which is deleted and cannot carry into this attempt.`,
    );
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, target.taskId)),
    ).toHaveLength(1);

    const excluded = await submit("excluded", [proposal.result_ref, proposal.result_ref]);
    expect(excluded.attemptNumber).toBe(2);
    expect(excluded.items).toEqual([]);
  });

  it("excludes a carried observation only by its own project's ref", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2399,
      taskSlug: "carried-observation-exclude",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const document = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Report",
        kind: "general",
        body: "Report.",
        rationale: "Seed the observed document.",
      },
    );
    const integration = await seedSlackIntegration(db, scaffold);
    const observation = await addCurrentObservation(db, {
      scaffold,
      integration,
      documentId: document.id,
      revisionId: document.revision.id,
      number: 1,
    });
    const submit = (commandId: string, exclude: string[] = []) =>
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId, summary: commandId, include: [], exclude },
        repository: null,
      });
    const first = await commitResultSubmission(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: "with-observation", summary: "Report", include: [observation] },
      repository: null,
    });
    await db
      .update(resultAttempts)
      .set({ state: "changes_requested" })
      .where(eq(resultAttempts.id, first.attemptId));
    await db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));

    await expect(submit("wrong-project", ["unc://unrelated-project/slack/1"])).rejects.toThrow(
      "nothing to exclude: the previous Result attempt has no document named by unc://unrelated-project/slack/1",
    );
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, scaffold.taskId)),
    ).toHaveLength(1);

    const excluded = await submit("own-project", [observation]);
    expect(excluded.attemptNumber).toBe(2);
    expect(excluded.items).toEqual([]);
  });

  it("requires a fresh proposal or an exclusion after a native base conflict", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2397,
      taskSlug: "native-conflict-resubmission",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const base = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Runbook",
      kind: "general",
      body: "Revision one.",
      rationale: "Seed revision one.",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      { ref: base.resultRef, body: "Change on revision one.", rationale: "Propose on one." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const submit = (commandId: string, include: string[]) =>
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId, summary: commandId, include },
        repository: null,
      });
    const first = await submit("with-proposal", [proposal.result_ref]);
    const revisionTwo = await saveDocumentAsHuman(db, actor, {
      documentId: base.id,
      version: base.version,
      title: base.title,
      kind: base.kind,
      body: "Revision two.",
      rationale: "A human advances the document.",
    });
    await expect(
      acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: first.resultId,
        attemptId: first.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "accept-conflicting-proposal",
      }),
    ).rejects.toThrow("document proposal base is no longer current");
    const [conflicted] = await db
      .select({ state: documentProposals.state })
      .from(documentProposals)
      .where(eq(documentProposals.documentId, base.id));
    expect(conflicted?.state).toBe("conflicted");
    const [attemptOne] = await db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, first.attemptId));
    expect(attemptOne?.state).toBe("changes_requested");
    await db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));

    const baseRef = parseDocumentTaskRefSource(base.resultRef);
    if (baseRef?.kind !== "documentRevision") throw new Error("document fixture ref missing");
    const documentRef = formatDocumentRef(scaffold.projectSlug, baseRef.documentSequence);
    await expect(submit("without-document", [])).rejects.toThrow(
      `Attempt 1 included ${documentRef} through ${proposal.result_ref}, which is conflicted and cannot carry into this attempt.`,
    );
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, scaffold.taskId)),
    ).toHaveLength(1);

    // An exclusion satisfies the obligation.
    await expect(
      collectResultItems(db, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        attemptId: ulid(),
        policy: POLICY,
        include: [],
        exclude: [documentRef],
        previousAttempt: { id: first.attemptId, attemptNumber: 1, repairUnresolvedProposalIds: [] },
        repository: null,
        expectedCycle: 1,
      }),
    ).resolves.toEqual([]);

    const fresh = await updateDocumentProposal(
      db,
      session,
      { ref: revisionTwo.resultRef, body: "Change on revision two.", rationale: "Re-propose." },
      documentProposalMutationCommand(session, "update_document", 2),
    );
    const second = await submit("fresh-proposal", [fresh.result_ref]);
    expect(second.attemptNumber).toBe(2);
    expect(second.items).toEqual([
      expect.objectContaining({
        type: "document_proposal",
        displayMetadata: expect.objectContaining({ ref: fresh.result_ref }) as Record<
          string,
          string
        >,
      }),
    ]);
  });

  it("requires a pending proposal owned by the exact task cycle", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2393,
      taskSlug: "result-proposal-lifecycle",
      withWorker: false,
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const created = await createDocumentProposal(
      db,
      session,
      {
        title: "Lifecycle proposal",
        kind: "general",
        body: "pending",
        rationale: "Exercise admission.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const parsed = parseDocumentTaskRefSource(created.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal fixture ref missing");
    const [proposal] = await db
      .select({ id: documentProposals.id })
      .from(documentProposals)
      .where(eq(documentProposals.number, parsed.proposal));
    if (!proposal) throw new Error("proposal fixture missing");
    await db
      .update(documentProposals)
      .set({ taskCycle: 2 })
      .where(eq(documentProposals.id, proposal.id));

    await expect(
      collectResultItems(db, {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        attemptId: "attempt-result-proposal-cycle",
        policy: POLICY,
        include: [created.result_ref],
        exclude: [],
        previousAttempt: null,
        repository: null,
        expectedCycle: 1,
      }),
    ).rejects.toThrow(`document proposal is unrelated to this task cycle: ${created.result_ref}`);
  });

  it("refuses doc update and submit_result on a proposal whose base is no longer current", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const scaffold = await scaffoldTask(db, {
      taskNumber: 2394,
      taskSlug: "result-proposal-stale-base",
      withWorker: false,
    });
    await updateTaskPolicy(db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const base = await createDocumentAsHuman(db, actor, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Agent messages",
      kind: "general",
      body: "Revision one.",
      rationale: "Seed revision one.",
    });
    const session = buildMcpSession(scaffold, "coordinator");
    const onRevisionOne = await updateDocumentProposal(
      db,
      session,
      { ref: base.resultRef, body: "Change on revision one.", rationale: "Propose on one." },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    const revisionTwo = await saveDocumentAsHuman(db, actor, {
      documentId: base.id,
      version: base.version,
      title: base.title,
      kind: base.kind,
      body: "Revision two.",
      rationale: "Another task published revision two.",
    });
    const baseRef = parseDocumentTaskRefSource(base.resultRef);
    if (baseRef?.kind !== "documentRevision") throw new Error("document fixture ref missing");
    const documentRef = formatDocumentRef(scaffold.projectSlug, baseRef.documentSequence);

    await expect(
      updateDocumentProposal(
        db,
        session,
        { ref: base.resultRef, body: "Again on one.", rationale: "Stale revision ref." },
        documentProposalMutationCommand(session, "update_document", 2),
      ),
    ).rejects.toThrow(
      `${base.resultRef} is based on revision 1, but ${documentRef} is at revision 2. Run \`doc get ${documentRef}\``,
    );
    await expect(
      updateDocumentProposal(
        db,
        session,
        { ref: onRevisionOne.result_ref, body: "Child on one.", rationale: "Stale parent." },
        documentProposalMutationCommand(session, "update_document", 3),
      ),
    ).rejects.toThrow(`${onRevisionOne.result_ref} is based on revision 1`);
    expect(
      await db
        .select({ id: documentProposals.id })
        .from(documentProposals)
        .where(eq(documentProposals.documentId, base.id)),
    ).toHaveLength(1);

    await expect(
      commitResultSubmission(db, {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "proposal-stale-base",
          summary: "Stale proposal",
          include: [onRevisionOne.result_ref],
        },
        repository: null,
      }),
    ).rejects.toThrow(
      `document proposal ${onRevisionOne.result_ref} is based on revision 1, but ${documentRef} is at revision 2. Run \`doc get ${documentRef}\` and apply your change to the current revision with \`doc update\`, then submit the Result with the new proposal.`,
    );
    expect(
      await db.select().from(resultAttempts).where(eq(resultAttempts.taskId, scaffold.taskId)),
    ).toHaveLength(0);

    const onRevisionTwo = await updateDocumentProposal(
      db,
      session,
      { ref: revisionTwo.resultRef, body: "Change on revision two.", rationale: "Re-propose." },
      documentProposalMutationCommand(session, "update_document", 4),
    );
    const submitted = await commitResultSubmission(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "proposal-current-base",
        summary: "Current proposal",
        include: [onRevisionTwo.result_ref],
      },
      repository: null,
    });
    expect(submitted.items).toEqual([
      expect.objectContaining({ type: "document_proposal", role: "primary" }),
    ]);
  });
});
