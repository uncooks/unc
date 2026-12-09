import { acceptAndMergeResult } from "@/server/engine/results/member-merge";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import { deleteProjectRows } from "@/server/engine/hard-deletion";
import { startProjectHardDeletion } from "@/server/engine/hard-delete";
import { stageApplyHooks } from "@/server/engine/memory/stage-apply";
import { recoverExpiredEffectLeases } from "@/server/task-state/effects/recovery";
import { recordResultDocumentRepairOpened } from "@/server/engine/results/document-repair";
import { killEffect } from "@/server/task-state/effects/lease";
import { findCommittedCommand } from "@/server/task-state/command-outcome";
import {
  beginResultDocumentExecution,
  consumeResultDocumentExecutionProof,
  documentReleaseMergeFailureReason,
  loadDocumentApplicationOwner,
} from "@/server/engine/results/document-application-owner";
import { GoalDocumentPublicationConflictError } from "@/server/engine/results/goal-document-publication";
import {
  describeGoalDocumentPublicationRepair,
  recordGoalDocumentPublicationRepairInTransaction,
} from "@/server/engine/results/goal-document-repair";
import { applyResultDocumentProposalsInTransaction } from "@/server/engine/results/document-application";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { installLegacyTaskStatusPreset } from "../../helpers/task-state-preset";
import {
  recordResultDocumentProposalConflict,
  ResultDocumentProposalConflictError,
} from "@/server/engine/results/document-application";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import { updateTaskPolicy } from "../../helpers/fixtures";
import { actionCredentials, taskActionsContext } from "../../helpers/action-envelope";
import { taskRouter } from "@/server/trpc/routers/task";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import {
  formatDocumentProposalRef,
  formatDocumentRevisionRef,
  parseDocumentTaskRefSource,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  tasks,
  goalDocumentHeads,
  canvasSyncRequests,
  slackResultCardProjections,
  slackCanvasPublishRequests,
  memories,
  memoryStages,
  memoryKinds,
  documentBindings,
  documentChangelog,
  documentKinds,
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  events,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  pendingAgentInputs,
  resultAttempts,
  resultInputInvalidationIntents,
  resultItems,
  resultReviews,
  taskDocumentAttachments,
  taskEffects,
  taskResults,
  taskStates,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import {
  prepareProviderResultDocumentApplicationInTransaction,
  executeProviderResultDocumentApplication,
  handleResultDocumentApplyEffect,
  preflightProviderResultDocumentApplication,
  resultProviderDocumentActionId,
  type ResultProviderDocumentApplicationEffectPayload,
} from "@/server/engine/results/provider-document-application";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import * as memoryMaterialization from "@/server/engine/memory/conflict-materialization";
import {
  assertNoMemoryConflicts,
  runResultMemoryApplication,
} from "@/server/engine/results/memory-application";
import { hasActiveTaskApplication } from "@/server/engine/memory/stage-context";
import { acceptResultAttempt, requestResultChangesAs } from "@/server/engine/results/review";
import { EffectLeaseLostError } from "@/server/task-state/effects/handler-fence";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createFakeSlackClient } from "../../helpers/fake-slack";
import { seedSlackTaskChannel } from "../../helpers/slack-core";
import { claimEffects } from "@/server/task-state/effects/claim";
import { pullEditableSlackCanvas } from "@/server/integrations/slack/canvas-round-trip-service";
import * as providerEntities from "@/server/integrations/provider-entities";
import {
  mutateEditableSlackCanvas,
  type CanvasMutationOutcome,
} from "@/server/integrations/slack/canvas-mutation-service";
import {
  providerRegistry,
  type ProviderBindingIdentity,
  type ProviderDocumentResult,
  type ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { createTestDatabase, destroyTestDatabase } from "../../helpers/db";
import {
  buildMcpSession,
  childStatusEffects,
  createValidatorTopology,
  scaffoldCollabChildAdmission,
  scaffoldTask,
  type ScaffoldResult,
} from "../../helpers/fixtures";
import { completeValidationPass } from "@/server/engine/validation";
import { openRound } from "@/server/engine/validation-rounds";
import {
  drainAllResultInputInvalidationIntents,
  seedSubmittedResult,
} from "../../helpers/result-fixtures";
import { seedSlackIntegration, type SlackIntegrationFixture } from "../../helpers/slack";
import {
  seedProviderProposal,
  type ProviderProposalFixture,
} from "../../helpers/provider-proposal-fixtures";

vi.mock("@/server/engine/memory/embedding/incremental", async (original) => {
  const actual = await original<typeof import("@/server/engine/memory/embedding/incremental")>();
  const index = () =>
    Promise.resolve({
      descriptionVector: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
      chunks: [],
    });
  return { ...actual, computeMemoryIndex: index, computeMemoryIndexSafe: index };
});

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>["db"];

interface ResultFixture {
  db: TestDb;
  task: ScaffoldResult;
  documentOwner: ScaffoldResult;
  integration: SlackIntegrationFixture;
  proposals: ProviderProposalFixture[];
  resultId: string;
  attemptId: string;
  collab?: Awaited<ReturnType<typeof scaffoldCollabChildAdmission>>;
}

interface MutableRemote {
  read(
    input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
  ): Promise<ProviderDocumentResult>;
  mutate(
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      mutation: JsonValue;
      idempotencyKey: string;
    }>,
  ): Promise<ProviderDocumentResult>;
  replaceBody(contains: string, replacement: string): void;
  readonly mutationCount: number;
}

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setSlackRoutingClientFactory();
  await cleanup?.();
  cleanup = undefined;
});

function providerResultInput(fixture: ResultFixture) {
  return {
    taskId: fixture.task.taskId,
    resultId: fixture.resultId,
    attemptId: fixture.attemptId,
  };
}

function savedOutcome(documentId: string): CanvasMutationOutcome {
  return {
    kind: "saved",
    documentId,
    version: 2,
    revisionId: `revision_${ulid()}`,
    observationId: ulid(),
    appliedSteps: 1,
  };
}

function mutableRemote(proposal: ProviderProposalFixture): MutableRemote {
  let title = proposal.document.title;
  let blocks = splitMarkdownBlocks(proposal.document.body).map((markdown, index) => ({
    id: `S_${proposal.document.id}_${String(index + 1)}`,
    tag: markdown.startsWith("#") ? "h2" : "p",
    markdown,
  }));
  let changed = false;
  let sequence = 100;
  let mutations = 0;
  const fingerprint = () =>
    createHash("sha256").update(JSON.stringify({ title, blocks })).digest("hex");
  const read = (
    input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
  ): ProviderDocumentResult => ({
    scope: input.scope,
    entity: input.entity,
    providerActorExternalId: "U_PROVIDER_RESULT_TEST",
    providerRevisionToken: changed ? fingerprint() : `provider-base-${proposal.document.id}`,
    attribution: "untrusted_provider_data",
    data: {
      title,
      markdown: blocks.map((block) => block.markdown).join("\n\n"),
      exactFingerprint: changed ? fingerprint() : `provider-base-${proposal.document.id}`,
      semanticFingerprint: changed ? fingerprint() : `provider-semantic-${proposal.document.id}`,
      blocks,
      losses: [],
      unresolvedContainers: false,
    },
  });
  return {
    read: (input) => Promise.resolve(read(input)),
    mutate(input) {
      if (!isJsonObject(input.mutation)) throw new Error("invalid Canvas mutation fixture");
      const change = input.mutation.change;
      if (change === undefined || !isJsonObject(change))
        throw new Error("missing Canvas change fixture");
      mutations += 1;
      changed = true;
      if (change.operation === "rename") {
        const titleContent = change.title_content;
        if (
          titleContent === undefined ||
          !isJsonObject(titleContent) ||
          typeof titleContent.markdown !== "string"
        ) {
          throw new Error("invalid Canvas rename fixture");
        }
        title = titleContent.markdown.replace(/\\(.)/g, "$1");
      } else if (change.operation === "delete") {
        blocks = blocks.filter((block) => block.id !== change.section_id);
      } else {
        const documentContent = change.document_content;
        if (
          documentContent === undefined ||
          !isJsonObject(documentContent) ||
          typeof documentContent.markdown !== "string"
        ) {
          throw new Error("invalid Canvas body fixture");
        }
        const written = splitMarkdownBlocks(documentContent.markdown).map((markdown) => ({
          id: `S_NEW_${String(++sequence)}`,
          tag: markdown.startsWith("#") ? "h2" : "p",
          markdown,
        }));
        if (change.operation === "replace" && typeof change.section_id === "string") {
          const at = blocks.findIndex((block) => block.id === change.section_id);
          if (at < 0) throw new Error("Canvas target missing in fixture");
          const current = blocks[at];
          const [first, ...rest] = written;
          blocks.splice(
            at,
            1,
            ...(first && current ? [{ ...first, id: current.id }] : []),
            ...rest,
          );
        } else if (change.operation === "replace") {
          blocks = written;
        } else if (change.operation === "insert_at_start") {
          blocks.unshift(...written);
        } else if (
          (change.operation === "insert_before" || change.operation === "insert_after") &&
          typeof change.section_id === "string"
        ) {
          const at = blocks.findIndex((block) => block.id === change.section_id);
          if (at < 0) throw new Error("Canvas insertion target missing in fixture");
          blocks.splice(at + (change.operation === "insert_after" ? 1 : 0), 0, ...written);
        } else {
          blocks.push(...written);
        }
      }
      return Promise.resolve(read(input));
    },
    replaceBody(contains, replacement) {
      const block = blocks.find((candidate) => candidate.markdown.includes(contains));
      if (!block) throw new Error("Canvas body missing in fixture");
      block.markdown = replacement;
      changed = true;
    },
    get mutationCount() {
      return mutations;
    },
  };
}

async function seedResultFixture(
  input: {
    count?: number;
    crossProject?: boolean;
    collab?: boolean;
    extraKinds?: string[];
    proposal?: (index: number) => {
      title?: string;
      body?: string;
      kind?: string;
      promote?: boolean;
    };
    /** Runs before submission: a proposal created after it invalidates the attempt. */
    beforeSubmit?: (db: AppDb, task: Awaited<ReturnType<typeof scaffoldTask>>) => Promise<void>;
  } = {},
): Promise<ResultFixture> {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const collab = input.collab ? await scaffoldCollabChildAdmission(db) : undefined;
  const task =
    collab?.child ??
    (await scaffoldTask(db, {
      taskNumber: 28_000,
      taskSlug: "provider-result-app",
      withWorker: false,
    }));
  const documentOwner = input.crossProject
    ? await scaffoldTask(db, {
        accountId: task.accountId,
        userId: task.userId,
        taskNumber: 28_001,
        taskSlug: "provider-doc-owner",
        withWorker: false,
      })
    : task;
  const integration = await seedSlackIntegration(db, documentOwner);
  if (input.extraKinds && input.extraKinds.length > 0) {
    await db.insert(documentKinds).values(
      input.extraKinds.map((name) => ({
        id: ulid(),
        projectId: documentOwner.projectId,
        name,
        description: `${name} test kind`,
      })),
    );
  }
  const proposals: ProviderProposalFixture[] = [];
  for (let index = 1; index <= (input.count ?? 1); index += 1) {
    proposals.push(
      await seedProviderProposal(
        db,
        task,
        documentOwner,
        integration,
        index,
        input.proposal?.(index),
      ),
    );
  }
  await input.beforeSubmit?.(db, task);
  const submitted = await seedSubmittedResult(db, task.taskId, "Apply provider proposals");
  if (proposals.length)
    await db.insert(resultItems).values(
      proposals.map((proposal, position) => ({
        id: ulid(),
        projectId: task.projectId,
        attemptId: submitted.attemptId,
        position,
        registeredType: "document_proposal" as const,
        role: "primary" as const,
        title: proposal.proposal.title,
        displayMetadata: { document: proposal.resultRef },
        documentId: proposal.document.id,
        documentProposalId: proposal.proposal.id,
      })),
    );
  return { db, task, documentOwner, integration, proposals, ...submitted, collab };
}

async function ownProviderFixtureByGoal(f: ResultFixture) {
  const goalId = ulid();
  await createTaskWithLifecycle(f.db, {
    task: withTaskExecutionPolicy({
      id: goalId,
      projectId: f.task.projectId,
      number: 28005,
      slug: "provider-doc-goal",
      title: "Provider goal",
      content: "",
      createdBy: f.task.userId,
      kind: "goal",
      workflowId: f.task.workflowId,
      deliveryCode: "not_required",
      resultRequirement: "required",
    }),
    commandId: ulid(),
    ingress: "browser",
    receipt: { scope: "project", scopeId: f.task.projectId },
  });
  await f.db
    .update(tasks)
    .set({ goalTaskId: null, parentTaskId: null, relatedTaskId: goalId })
    .where(eq(tasks.id, f.task.taskId));
  return goalId;
}

async function seedRenderedCard(fixture: ResultFixture) {
  vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example.test");
  await seedSlackTaskChannel(fixture.db, fixture.task, {
    channel: "C_APPLY_SETTLEMENT",
    ts: "1700000000.000001",
  });
  await bumpResultCards(fixture.db, fixture.attemptId);
  return async () => {
    const [card] = await fixture.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.attemptId, fixture.attemptId));
    if (!card) throw new Error("Result card projection missing");
    return card;
  };
}

function realMutation(remote: MutableRemote) {
  return (db: AppDb, input: Parameters<typeof mutateEditableSlackCanvas>[1]) =>
    mutateEditableSlackCanvas(db, input, {
      readDocument: (input) => remote.read(input),
      mutateDocument: (input) => remote.mutate(input),
    });
}

describe("provider Result document application service", () => {
  it("rolls back a repair conversion whose lease expires inside the review transaction", async () => {
    const fixture = await seedResultFixture({ collab: true });
    const { db, task, collab, attemptId } = fixture;
    if (!collab) throw new Error("collab provider fixture missing");
    const acceptance = await acceptResultAttempt(db, {
      ...providerResultInput(fixture),
      actor: { kind: "agent", id: collab.parent.coordinator.id },
      decision: "accept",
      commandId: "accept-before-expired-repair",
      parentAcceptance: collab.parentAcceptance,
    });
    if (!("kind" in acceptance)) throw new Error("collab acceptance did not defer");
    const [effect] = await claimEffects(db, { effectIds: [acceptance.effectId], limit: 1 });
    if (!effect) throw new Error("application effect missing");
    const execution = await beginResultDocumentExecution(db, effect);
    if (!execution || "outcome" in execution) throw new Error("application did not start");
    const repair = {
      ...providerResultInput(fixture),
      actor: { kind: "system" as const, ingress: "git_webhook" as const },
      feedback: "Resolve the document conflict.",
      commandId: "expire-lease-in-repair",
    };
    const repairOwner = {
      effectKind: "result_document_apply" as const,
      effectId: effect.id,
      leaseToken: effect.leaseToken,
      reason: "document_repair" as const,
    };
    const loadReviews = () =>
      db.select().from(resultReviews).where(eq(resultReviews.attemptId, attemptId));
    const loadAttempt = async () =>
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0];
    const outcomes = async () =>
      (await childStatusEffects(db, task.taskId)).filter((row) => row.discriminator === effect.id);

    await expect(
      requestResultChangesAs(db, repair, {
        repairOwner,
        beforeWrite: async (tx) => {
          await tx
            .update(taskEffects)
            .set({ leaseExpiresAt: new Date(0) })
            .where(
              and(eq(taskEffects.id, effect.id), eq(taskEffects.leaseToken, effect.leaseToken)),
            );
        },
      }),
    ).rejects.toBeInstanceOf(EffectLeaseLostError);
    expect(await loadAttempt()).toMatchObject({ state: "submitted" });
    expect(await loadReviews()).toMatchObject([
      { id: effect.resultDocumentReviewId, decision: "accept", state: "pending" },
    ]);
    expect(await outcomes()).toEqual([]);

    // The failed transaction does not consume the repair identity or return its acceptance.
    await requestResultChangesAs(db, repair, { repairOwner });
    expect(await loadAttempt()).toMatchObject({ state: "changes_requested" });
    expect(await loadReviews()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: effect.resultDocumentReviewId,
          state: "abandoned",
          abandonmentCode: "converted_to_changes_requested",
        }),
        expect.objectContaining({ decision: "changes_requested", state: "committed" }),
      ]),
    );
    expect(await outcomes()).toHaveLength(1);
  });

  it.each([false, true])(
    "settles a started collab application after parent deletion (partial provider write=%s)",
    async (partialWrite) => {
      const stageId = ulid();
      const fixture = await seedResultFixture({
        collab: true,
        count: partialWrite ? 2 : 1,
        proposal: (index) => ({ body: `## Base ${String(index)}\n\nProposed ${String(index)}.` }),
        beforeSubmit: async (db, child) => {
          if (partialWrite) return;
          const kindId = ulid();
          await db.insert(memoryKinds).values({
            id: kindId,
            projectId: child.projectId,
            name: "entity",
            description: "Child entities",
          });
          await db.insert(memoryStages).values({
            id: stageId,
            projectId: child.projectId,
            ownerTaskId: child.taskId,
            cycle: 1,
            seq: 1,
            op: "create",
            baseKind: "none",
            kindId,
            description: "Proposed memory",
            content: "Requires a live acceptance.",
          });
        },
      });
      const { db, task: child, collab, resultId, attemptId, proposals } = fixture;
      const [first, second] = proposals;
      if (!collab || !first) throw new Error("collab provider fixture missing");
      const secondProposalId = second?.proposal.id;
      const { parent, parentAcceptance } = collab;
      expect(parent.projectId).not.toBe(child.projectId);

      const firstRemote = mutableRemote(first);
      const readDocument = vi.fn<MutableRemote["read"]>((input) =>
        partialWrite && input.entity.integrationEntityId === first.entityId
          ? firstRemote.read(input)
          : Promise.reject(new Error("provider read temporarily unavailable")),
      );
      const mutateDocument = vi.fn<MutableRemote["mutate"]>((input) => {
        if (!partialWrite || input.entity.integrationEntityId !== first.entityId)
          throw new Error("unexpected provider mutation");
        return firstRemote.mutate(input);
      });
      const requireProvider = providerRegistry.require.bind(providerRegistry);
      vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
        const adapter = requireProvider(provider, capability);
        return provider === "slack" ? { ...adapter, readDocument, mutateDocument } : adapter;
      });
      const acceptance = await acceptResultAttempt(db, {
        ...providerResultInput(fixture),
        actor: { kind: "agent", id: parent.coordinator.id },
        decision: "accept",
        commandId: "collab-provider-accept-before-deletion",
        parentAcceptance,
      });
      if (!("kind" in acceptance)) throw new Error("collab acceptance did not defer");
      const effectId = acceptance.effectId;
      const loadEffect = async () => {
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        if (!effect) throw new Error("collab apply effect missing");
        return effect;
      };
      const pending = await loadEffect();
      const reviewId = pending.resultDocumentReviewId;
      if (!reviewId) throw new Error("collab review missing");
      expect(pending).toMatchObject({
        state: "pending",
        resultDocumentExecutionState: "not_started",
        resultDocumentGeneration: 1,
        resultDocumentExecutionStartedAt: null,
      });
      const loadReview = async () =>
        (await db.select().from(resultReviews).where(eq(resultReviews.id, reviewId)))[0];
      const sweep = (now?: Date) => runEffectSweep(db, { effectIds: [effectId], now, limit: 1 });
      const retryTime = (effect: Awaited<ReturnType<typeof loadEffect>>) =>
        new Date(Math.max(+effect.availableAt, +(effect.retryNotBefore ?? effect.availableAt)) + 1);
      const retry = (effect: Awaited<ReturnType<typeof loadEffect>>) => sweep(retryTime(effect));

      // Memory applies before provider documents. Fail inside its write transaction
      // to cross the execution fence without committing either kind of publication.
      const failMemoryWrite = vi.fn().mockRejectedValue(new Error("memory write interrupted"));
      if (!partialWrite) stageApplyHooks.beforePhaseBCommit = failMemoryWrite;
      try {
        expect(await sweep()).toMatchObject({ claimed: 1, failed: 1, completed: 0 });
      } finally {
        delete stageApplyHooks.beforePhaseBCommit;
      }
      const started = await loadEffect();
      expect(started).toMatchObject({
        state: "pending",
        resultDocumentExecutionState: "started",
        resultDocumentGeneration: 1,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      expect(started.resultDocumentExecutionStartedAt).toBeInstanceOf(Date);
      expect(await loadReview()).toMatchObject({ state: "pending" });
      const receipts = () =>
        db
          .select()
          .from(integrationActionReceipts)
          .where(eq(integrationActionReceipts.taskId, child.taskId));
      const repairEvents = () =>
        db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, child.taskId),
              eq(events.eventType, "ResultDocumentRepairOpened"),
            ),
          );
      expect(await repairEvents()).toEqual([]);
      if (partialWrite) {
        if (!second) throw new Error("second provider proposal missing");
        expect(
          readDocument.mock.calls.map(([input]) => input.entity.integrationEntityId),
        ).toContain(second.entityId);
        expect(firstRemote.mutationCount).toBe(1);
        expect(await receipts()).toMatchObject([
          {
            idempotencyKey: resultProviderDocumentActionId(attemptId, first.proposal.id),
            state: "confirmed",
          },
        ]);
      } else {
        expect(failMemoryWrite).toHaveBeenCalledTimes(1);
        expect(await receipts()).toEqual([]);
      }

      await startProjectHardDeletion(db, [parent.projectId]);
      const drainingAt = retryTime(started);
      expect(await sweep(drainingAt)).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
      const draining = await loadEffect();
      expect(draining).toMatchObject({
        state: "pending",
        resultDocumentExecutionState: "started",
        resultDocumentGeneration: started.resultDocumentGeneration,
      });
      expect(+draining.availableAt).toBeGreaterThan(+drainingAt);
      expect(+draining.availableAt - +drainingAt).toBeLessThan(60_000);
      expect(await loadReview()).toMatchObject({ state: "pending" });
      expect(await repairEvents()).toEqual([]);

      await deleteProjectRows(db, { accountId: parent.accountId, projectId: parent.projectId });
      const woken = await loadEffect();
      expect(woken.retryNotBefore).toBeNull();
      expect(+woken.availableAt).toBeLessThan(+draining.availableAt);
      const detachedReview = await loadReview();
      expect(detachedReview).toMatchObject({
        state: "abandoned",
        abandonmentCode: "parent_deleted",
        goalieAgentId: null,
        deletedGoalieAgentId: parent.coordinator.id,
      });
      expect(detachedReview?.abandonedAt).toBeInstanceOf(Date);
      mutateDocument.mockClear();

      if (partialWrite) {
        expect(await sweep()).toMatchObject({ claimed: 1, failed: 1, completed: 0 });
        expect(await repairEvents()).toMatchObject([
          {
            payload: {
              repairKind: "partial_provider",
              confirmedProposalIds: [first.proposal.id],
              unresolvedProposalIds: [secondProposalId],
            },
          },
        ]);
        expect(await retry(await loadEffect())).toMatchObject({
          claimed: 1,
          completed: 1,
          failed: 0,
        });
      } else {
        expect(await sweep()).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      }
      expect(await loadEffect()).toMatchObject({
        state: "succeeded",
        resultDocumentExecutionState: "settled",
        resultDocumentExecutionStartedAt: started.resultDocumentExecutionStartedAt,
        resultDocumentGeneration: started.resultDocumentGeneration,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      expect(await loadReview()).toEqual(detachedReview);
      expect(mutateDocument).not.toHaveBeenCalled();
      expect(
        (await childStatusEffects(db, child.taskId)).filter(
          (row) => row.discriminator === effectId,
        ),
      ).toEqual([]);
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, attemptId)),
      ).toEqual([{ state: partialWrite ? "changes_requested" : "submitted" }]);

      if (!partialWrite) {
        expect(readDocument).not.toHaveBeenCalled();
        expect(await receipts()).toEqual([]);
        expect(
          await db.select().from(memories).where(eq(memories.projectId, child.projectId)),
        ).toEqual([]);
        expect(
          await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)),
        ).toMatchObject([{ status: "pending" }]);
        expect(
          await db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, first.proposal.id)),
        ).toMatchObject([{ state: "pending" }]);
        expect(
          await db.select().from(documents).where(eq(documents.id, first.document.id)),
        ).toMatchObject([
          { currentRevisionId: first.document.revision.id, body: first.document.body },
        ]);
        expect(
          await db.select().from(taskResults).where(eq(taskResults.id, resultId)),
        ).toMatchObject([{ state: "open", currentAttemptId: attemptId }]);
        const fresh = await acceptResultAttempt(db, {
          ...providerResultInput(fixture),
          actor: { kind: "user", id: child.userId },
          decision: "accept",
          commandId: "member-accept-after-parent-deletion",
        });
        if (!("kind" in fresh)) throw new Error("fresh member acceptance did not defer");
        expect(fresh.effectId).not.toBe(effectId);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.id, fresh.effectId)),
        ).toMatchObject([
          {
            taskId: child.taskId,
            target: attemptId,
            state: "pending",
            resultDocumentExecutionState: "not_started",
            resultDocumentGeneration: 2,
          },
        ]);
      }
    },
  );

  it("binds single-use execution proofs to the exact effect, lease and generation", async () => {
    const fixture = await seedResultFixture();
    await acceptResultAttempt(fixture.db, {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user", id: fixture.task.userId },
      decision: "accept",
      commandId: "proof-owner",
    });
    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("effect missing");
    const proof = await beginResultDocumentExecution(fixture.db, effect);
    if (!proof || "outcome" in proof) throw new Error("proof missing");
    expect(() => {
      consumeResultDocumentExecutionProof({ ...proof }, effect, "memory");
    }).toThrow();
    expect(() => {
      consumeResultDocumentExecutionProof(proof, { ...effect, id: "other-effect" }, "memory");
    }).toThrow();
    expect(() => {
      consumeResultDocumentExecutionProof(
        proof,
        { ...effect, leaseToken: "other-lease" },
        "memory",
      );
    }).toThrow();
    expect(() => {
      consumeResultDocumentExecutionProof(
        proof,
        { ...effect, resultDocumentGeneration: 90 },
        "memory",
      );
    }).toThrow();
    consumeResultDocumentExecutionProof(proof, effect, "memory");
    expect(() => {
      consumeResultDocumentExecutionProof(proof, effect, "memory");
    }).toThrow();
    consumeResultDocumentExecutionProof(proof, effect, "documents");
    expect(() => {
      consumeResultDocumentExecutionProof(proof, effect, "documents");
    }).toThrow();
  });

  it.each([
    { terminal: "succeeded" as const, trigger: "accept" },
    { terminal: "dead" as const, trigger: "accept" },
    { terminal: "succeeded" as const, trigger: "member" },
    { terminal: "dead" as const, trigger: "member" },
    { terminal: "succeeded" as const, trigger: "merge" },
    { terminal: "dead" as const, trigger: "merge" },
    { terminal: "succeeded" as const, trigger: "sweep" },
    { terminal: "dead" as const, trigger: "sweep" },
  ])(
    "resumes legacy $terminal owner through $trigger without a cause link or a new generation",
    async ({ terminal, trigger }) => {
      const fixture = await seedResultFixture({
        proposal: () => ({ body: "## Base 1\n\nLegacy recovery." }),
      });
      const accept = {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user" as const, id: fixture.task.userId },
        decision: "accept" as const,
        commandId: "legacy-original",
      };
      await acceptResultAttempt(fixture.db, accept);
      const [effect] = await claimEffects(fixture.db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!effect) throw new Error("application missing");
      await beginResultDocumentExecution(fixture.db, effect);
      const proposal = fixture.proposals[0];
      if (!proposal) throw new Error("proposal missing");
      const remote = mutableRemote(proposal);
      await expect(
        executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
          mutateProviderDocument: (db, input) =>
            mutateEditableSlackCanvas(db, input, {
              readDocument: (input) => remote.read(input),
              mutateDocument: (input) => remote.mutate(input),
              afterProviderCall: () => Promise.reject(new Error("legacy compensation after send")),
            }),
        }),
      ).rejects.toThrow("legacy compensation after send");
      await fixture.db
        .update(integrationActionReceiptSteps)
        .set({ dispatchClaimExpiresAt: new Date(0), providerDispatchLeaseUntil: new Date(0) });
      await fixture.db
        .update(taskEffects)
        .set({
          state: terminal,
          leaseToken: null,
          leaseExpiresAt: null,
          resultDocumentExecutionState: null,
          resultDocumentExecutionStartedAt: null,
          resultDocumentGeneration: null,
          resultDocumentReviewId: null,
          lastError: "legacy compensated failure",
        })
        .where(eq(taskEffects.id, effect.id));
      const [originalReview] = await fixture.db.select().from(resultReviews);
      if (!originalReview) throw new Error("original pending review missing");
      const originalIdentity = {
        taskId: accept.taskId,
        commandId: accept.commandId,
        kind: "reviewResult" as const,
        actorId: fixture.task.userId,
        requestHash: originalReview.requestHash,
      };
      const originalOutcome = await findCommittedCommand(fixture.db, originalIdentity);
      expect(originalOutcome).toMatchObject({ state: "accepted_pending", attemptId: effect.id });
      expect(
        (await loadTaskResultViews(fixture.db, fixture.task.taskId)).currentResult?.attempts[0]
          ?.documentApplicationPending,
      ).toBe(true);
      const requireProvider = providerRegistry.require.bind(providerRegistry);
      vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
        const adapter = requireProvider(provider, capability);
        if (provider !== "slack") return adapter;
        return {
          ...adapter,
          readDocument: (input) => remote.read(input),
          mutateDocument: vi.fn(() => {
            throw new Error("legacy recovery must not redispatch");
          }),
        };
      });
      if (trigger !== "sweep") {
        const fresh = { ...accept, commandId: "legacy-recovery-click" };
        const request = () =>
          trigger === "merge"
            ? acceptAndMergeResult(fixture.db, {
                projectId: fixture.task.projectId,
                taskId: fresh.taskId,
                resultId: fresh.resultId,
                attemptId: fresh.attemptId,
                actorUserId: fixture.task.userId,
                commandId: fresh.commandId,
              })
            : trigger === "member"
              ? acceptResultAsMember(fixture.db, {
                  taskId: fresh.taskId,
                  resultId: fresh.resultId,
                  attemptId: fresh.attemptId,
                  actorUserId: fixture.task.userId,
                  commandId: fresh.commandId,
                  action: {
                    kind: "accept_deliverable",
                    ownerKind: "result",
                    ownerId: fresh.attemptId,
                  },
                })
              : acceptResultAttempt(fixture.db, fresh);
        for (let replay = 0; replay < 2; replay += 1)
          await expect(request()).rejects.toMatchObject({
            refusalCode: "document_application_recovering",
            retryable: true,
          });
        expect(
          await findCommittedCommand(fixture.db, {
            taskId: fresh.taskId,
            commandId: fresh.commandId,
            kind: "reviewResult",
            actorId: fixture.task.userId,
            requestHash: "not-admitted",
          }),
        ).toBeNull();
      } else {
        expect(await recoverExpiredEffectLeases(fixture.db)).toMatchObject({ rearmed: 1 });
        expect(await recoverExpiredEffectLeases(fixture.db)).toMatchObject({ rearmed: 0 });
      }
      expect(await fixture.db.select().from(resultReviews)).toEqual([originalReview]);
      expect(await findCommittedCommand(fixture.db, originalIdentity)).toEqual(originalOutcome);
      const [rearmed] = await fixture.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      expect(rearmed).toMatchObject({
        state: "pending",
        resultDocumentGeneration: null,
        resultDocumentExecutionState: null,
      });
      const [claimed] = await claimEffects(fixture.db, { effectIds: [effect.id], limit: 1 });
      if (!claimed) throw new Error("legacy recovery not claimable");
      await expect(handleResultDocumentApplyEffect(fixture.db, claimed)).resolves.toEqual({
        outcome: "settled",
      });
      expect((await fixture.db.select().from(resultAttempts))[0]?.state).toBe("accepted");
      expect((await fixture.db.select().from(documentProposals))[0]?.state).toBe("applied");
      expect(
        await fixture.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(1);
      expect(remote.mutationCount).toBe(1);
    },
  );

  it("preserves future recovery backoff across repeated fresh commands", async () => {
    const fixture = await seedResultFixture();
    const accept = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "backoff-original",
    };
    await acceptResultAttempt(fixture.db, accept);
    const [effect] = await fixture.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "result_document_apply"));
    if (!effect) throw new Error("application missing");
    const retryAt = new Date(Date.now() + 60_000);
    await fixture.db
      .update(taskEffects)
      .set({ state: "dead", resultDocumentExecutionState: null, retryNotBefore: retryAt })
      .where(eq(taskEffects.id, effect.id));
    expect(await recoverExpiredEffectLeases(fixture.db)).toMatchObject({ rearmed: 0 });
    for (let request = 0; request < 2; request += 1)
      await expect(
        acceptResultAttempt(fixture.db, { ...accept, commandId: "backoff-fresh" }),
      ).rejects.toMatchObject({ refusalCode: "document_application_recovering" });
    const [recovered] = await fixture.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, effect.id));
    expect(recovered?.state).toBe("pending");
    expect(recovered?.availableAt).toEqual(retryAt);
    expect(await fixture.db.select().from(resultReviews)).toHaveLength(1);
  });

  it("refuses a fresh command against a live application without resetting its owner", async () => {
    const fixture = await seedResultFixture();
    const accept = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "live-original",
    };
    await acceptResultAttempt(fixture.db, accept);
    const before = await fixture.db.select().from(taskEffects);
    const reviews = await fixture.db.select().from(resultReviews);
    await expect(
      acceptResultAttempt(fixture.db, { ...accept, commandId: "live-fresh" }),
    ).rejects.toMatchObject({ refusalCode: "document_application_recovering" });
    expect(await fixture.db.select().from(taskEffects)).toEqual(before);
    expect(await fixture.db.select().from(resultReviews)).toEqual(reviews);
    expect(await recoverExpiredEffectLeases(fixture.db)).toMatchObject({ rearmed: 0 });
    expect(await fixture.db.select().from(taskEffects)).toEqual(before);
  });

  it.each([true, false])(
    "keeps only the unsuccessful legacy succeeded generation as owner (accepted=%s)",
    async (accepted) => {
      const fixture = await seedResultFixture();
      const accept = {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user" as const, id: fixture.task.userId },
        decision: "accept" as const,
        commandId: "legacy-document-application",
      };
      await acceptResultAttempt(fixture.db, accept);
      const [effect] = await fixture.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply"));
      if (!effect) throw new Error("Application missing");
      await fixture.db
        .update(taskEffects)
        .set({
          state: "succeeded",
          resultDocumentGeneration: null,
          resultDocumentExecutionState: null,
          resultDocumentExecutionStartedAt: null,
          resultDocumentReviewId: null,
          lastError: accepted ? null : "compensated before document execution",
        })
        .where(eq(taskEffects.id, effect.id));
      if (accepted) {
        await fixture.db
          .update(resultReviews)
          .set({ state: "committed" })
          .where(eq(resultReviews.commandId, accept.commandId));
        await fixture.db
          .update(resultAttempts)
          .set({ state: "accepted" })
          .where(eq(resultAttempts.id, fixture.attemptId));
      }
      const owner = await loadDocumentApplicationOwner(
        fixture.db,
        fixture.task.taskId,
        fixture.attemptId,
      );
      if (accepted) expect(owner).toBeNull();
      else {
        expect(owner?.id).toBe(effect.id);
        await expect(
          acceptResultAttempt(fixture.db, { ...accept, commandId: "legacy-retry" }),
        ).rejects.toThrow();
      }
    },
  );

  it.each(["not_started", "started", null] as const)(
    "settles dead application ownership conservatively for execution %s",
    async (state) => {
      const fixture = await seedResultFixture({
        proposal: () => ({ body: "## Body\n\nApplication death." }),
      });
      const accept = {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user" as const, id: fixture.task.userId },
        decision: "accept" as const,
        commandId: "dead-application",
      };
      await acceptResultAttempt(fixture.db, accept);
      const [effect] = await claimEffects(fixture.db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!effect?.leaseToken) throw new Error("application not claimed");
      if (state === "started") await beginResultDocumentExecution(fixture.db, effect);
      if (state === null)
        await fixture.db
          .update(taskEffects)
          .set({ resultDocumentExecutionState: null })
          .where(eq(taskEffects.id, effect.id));
      await killEffect(
        fixture.db,
        { id: effect.id, leaseToken: effect.leaseToken },
        "application owner died",
      );
      const [settled] = await fixture.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      if (state === "not_started") {
        expect(settled).toMatchObject({ state: "dead", resultDocumentExecutionState: "released" });
        await expect(
          acceptResultAttempt(fixture.db, { ...accept, commandId: "fresh-after-death" }),
        ).resolves.toMatchObject({ kind: "document_application_pending" });
      } else {
        expect(settled).toMatchObject({
          state: "pending",
          resultDocumentExecutionState: state,
          lastError: "application_reconcile_required",
        });
        await expect(
          acceptResultAttempt(fixture.db, { ...accept, commandId: "forbidden-after-death" }),
        ).rejects.toThrow();
      }
    },
  );

  it.each([
    ["converted_to_changes_requested", "changes were requested"],
    ["result_cancelled", "this Result was cancelled"],
    ["result_invalidated", "this Result is no longer current"],
    ["parent_deleted", "the parent task was deleted"],
    ["document_application_owner_dead", "document application stopped before it finished"],
    ["linked parent unavailable", "the linked parent task is unavailable"],
    [
      "Result document application effect is malformed",
      "the document application request is invalid",
    ],
    [
      "Result document application repository ownership conflicts",
      "the document application does not match the repository",
    ],
    [
      "Result document application effect has no settlement command",
      "the document application has no completion command",
    ],
    [
      "server-owned application identity conflicts",
      "the document application no longer matches this task",
    ],
    [
      "Result document application effect has no acceptance request hash",
      "the document application could not verify the acceptance request",
    ],
    [
      "Result document application acceptance identity conflicts",
      "the document application belongs to a different acceptance",
    ],
  ] as const)("uses a plain merge failure reason for %s", (code, message) => {
    expect(documentReleaseMergeFailureReason(code)).toContain(message);
  });

  it("releases an unstarted malformed generation, retains replay refusal, and admits a fresh generation", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## New body\n\nChanged." }),
    });
    const accept = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "unstarted-document-command",
    };
    await acceptResultAttempt(fixture.db, accept);
    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("application not claimed");
    expect(effect.resultDocumentExecutionState).toBe("not_started");
    await fixture.db.update(taskEffects).set({ payload: {} }).where(eq(taskEffects.id, effect.id));
    await expect(
      handleResultDocumentApplyEffect(fixture.db, { ...effect, payload: {} }),
    ).resolves.toEqual({ outcome: "settled" });
    const [review] = await fixture.db
      .select()
      .from(resultReviews)
      .where(eq(resultReviews.commandId, accept.commandId));
    expect(review?.state).toBe("abandoned");
    expect(
      await findCommittedCommand(fixture.db, {
        taskId: accept.taskId,
        commandId: accept.commandId,
        kind: "reviewResult",
        actorId: fixture.task.userId,
        requestHash: review?.requestHash ?? "",
      }),
    ).toMatchObject({ state: "refused" });
    await expect(acceptResultAttempt(fixture.db, accept)).rejects.toThrow("did not start");
    await expect(
      acceptResultAttempt(fixture.db, { ...accept, commandId: "fresh-document-command" }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    const [next] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!next) throw new Error("fresh generation not claimed");
    expect(next.resultDocumentGeneration).toBe(2);
    expect(next.originKey).not.toBe(effect.originKey);
    const target = fixture.proposals[0];
    if (!target) throw new Error("proposal missing");
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(mutableRemote(target)),
    });
    await expect(handleResultDocumentApplyEffect(fixture.db, next)).resolves.toMatchObject({
      outcome: "settled",
    });
  });

  it.each(["started", null] as const)(
    "retains a %s generation when malformed, refusing a fresh accept",
    async (executionState) => {
      const fixture = await seedResultFixture({
        proposal: () => ({ body: "## New body\n\nChanged." }),
      });
      const accept = {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user" as const, id: fixture.task.userId },
        decision: "accept" as const,
        commandId: "held-document-command",
      };
      await acceptResultAttempt(fixture.db, accept);
      const [effect] = await claimEffects(fixture.db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!effect) throw new Error("application not claimed");
      if (executionState === "started") await beginResultDocumentExecution(fixture.db, effect);
      await fixture.db
        .update(taskEffects)
        .set({
          payload: {},
          ...(executionState === null ? { resultDocumentExecutionState: null } : {}),
        })
        .where(eq(taskEffects.id, effect.id));
      await expect(
        handleResultDocumentApplyEffect(fixture.db, { ...effect, payload: {} }),
      ).resolves.toMatchObject({ outcome: "retryable" });
      await expect(
        acceptResultAttempt(fixture.db, { ...accept, commandId: "forbidden-fresh-command" }),
      ).rejects.toThrow();
      expect(
        (
          await fixture.db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.commandId, accept.commandId))
        )[0]?.state,
      ).toBe("pending");
      expect(
        await fixture.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(1);
    },
  );

  it("cancels running validation when an owner accept hands off to the document application", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Proposed\n\nChanged." }),
    });
    const readCard = await seedRenderedCard(fixture);
    const target = fixture.proposals[0];
    if (!target) throw new Error("provider proposal fixture missing");
    const topology = await createValidatorTopology(fixture.db, fixture.task, { count: 1 });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("validator fixture missing");
    const opened = await openRound(fixture.db, {
      target: {
        kind: "result",
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: fixture.task.taskId },
      passes: [{ assignment: "Review while the member accepts" }],
    });
    const pass = opened.validations[0];
    if (!pass?.todoId) throw new Error("validation pass missing");

    await expect(
      acceptResultAttempt(fixture.db, {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user", id: fixture.task.userId },
        decision: "accept",
        commandId: "accept-over-validation-handoff",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    expect(
      await fixture.db
        .select({ status: validationRounds.status, reason: validationRounds.settlementReason })
        .from(validationRounds)
        .where(eq(validationRounds.id, opened.roundId)),
    ).toEqual([
      { status: "cancelled", reason: "Validation cancelled because the Result was accepted." },
    ]);
    expect(
      await fixture.db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, pass.validationId)),
    ).toEqual([{ status: "cancelled" }]);

    // The cancelled pass can no longer settle the round against the attempt.
    await expect(
      completeValidationPass(fixture.db, {
        validationId: pass.validationId,
        todoId: pass.todoId,
        summary: "Late completion after the member accepted",
        senderAgentId: reviewer.agent.id,
        senderWire: reviewer.agent.wireName,
        commandId: "late-completion-after-accept",
      }),
    ).rejects.toThrow();
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "submitted" }]);
    // The web Result view reads the unsettled apply as "Applying changes".
    const applying = await loadTaskResultViews(fixture.db, fixture.task.taskId);
    expect(
      applying.currentResult?.attempts.map((attempt) => attempt.documentApplicationPending),
    ).toEqual([true]);

    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("provider application effect missing");
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(mutableRemote(target)),
    });
    const pendingCard = await readCard();
    expect(pendingCard.desiredRender?.entity.entity_payload.fields?.status).toMatchObject({
      value: "Applying changes",
    });
    await expect(runEffectSweep(fixture.db, { claimedEffects: [effect] })).resolves.toMatchObject({
      completed: 1,
      failed: 0,
    });
    const settledCard = await readCard();
    expect(settledCard.desiredRender?.entity.entity_payload.fields?.status).toMatchObject({
      value: "Accepted by testuser",
    });
    expect(settledCard.generation).toBe(pendingCard.generation + 1);
    await runEffectSweep(fixture.db, { kinds: ["result_document_apply"] });
    expect(await readCard()).toEqual(settledCard);
    expect(
      await fixture.db
        .select({ state: taskResults.state, cause: taskResults.acceptanceCause })
        .from(taskResults)
        .where(eq(taskResults.id, fixture.resultId)),
    ).toEqual([{ state: "accepted", cause: "member_acceptance" }]);
    const applied = await loadTaskResultViews(fixture.db, fixture.task.taskId);
    expect(
      applied.winningAcceptedResult?.attempts.map((attempt) => attempt.documentApplicationPending),
    ).toEqual([false]);
  });

  it("rejects an application frozen as a retired member override", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Proposed\n\nChanged." }),
    });
    const target = fixture.proposals[0];
    if (!target) throw new Error("provider proposal fixture missing");
    await expect(
      acceptResultAttempt(fixture.db, {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user", id: fixture.task.userId },
        decision: "accept",
        commandId: "legacy-override-resume",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });

    // The fixture freezes a `member_override` command into the effect and
    // its review row.
    const [frozen] = await fixture.db
      .select({ id: taskEffects.id, payload: taskEffects.payload })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "result_document_apply"),
          eq(taskEffects.target, fixture.attemptId),
        ),
      );
    if (!frozen) throw new Error("document application effect missing");
    const payload = frozen.payload as { acceptance: object };
    await fixture.db
      .update(taskEffects)
      .set({
        payload: {
          ...payload,
          acceptance: {
            ...payload.acceptance,
            decision: "member_override",
            overrideReason: "Ship before the reviewer returns.",
            overrideValidation: { roundId: "round-legacy-override", status: "round_not_settled" },
          },
        },
      })
      .where(eq(taskEffects.id, frozen.id));
    await fixture.db
      .update(resultReviews)
      .set({ decision: "member_override", feedback: "Ship before the reviewer returns." })
      .where(eq(resultReviews.attemptId, fixture.attemptId));

    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("provider application effect missing");
    await handleResultDocumentApplyEffect(fixture.db, effect);
    expect(
      await fixture.db
        .select({ state: taskResults.state, cause: taskResults.acceptanceCause })
        .from(taskResults)
        .where(eq(taskResults.id, fixture.resultId)),
    ).toEqual([{ state: "open", cause: null }]);
  });

  it("replays Accept and close from the frozen acceptance once the documents apply", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Proposed\n\nChanged." }),
      beforeSubmit: async (db, task) => {
        const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
        if (!row) throw new Error("task fixture missing");
        await updateTaskPolicy(db, task.taskId, {
          executionPolicy: {
            ...row.executionPolicy,
            retention: "conversation",
            resultRequirement: "optional",
          },
        });
      },
    });
    const target = fixture.proposals[0];
    if (!target) throw new Error("provider proposal fixture missing");
    const caller = taskRouter.createCaller(
      taskActionsContext(fixture.db, fixture.task.userId, fixture.task.accountId),
    );
    const { action } = await actionCredentials(
      fixture.db,
      fixture.task.taskId,
      "accept_deliverable",
    );
    const command = {
      projectId: fixture.task.projectId,
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      commandId: "checkpoint-accept-close",
      decision: "accept" as const,
      closeTask: true as const,
      action,
    };
    const admitted = await caller.reviewResult(command);
    expect(admitted).toMatchObject({
      kind: "document_application_pending",
      commandOutcome: { state: "accepted_pending", replayed: false },
    });
    const [frozen] = await fixture.db
      .select({ payload: taskEffects.payload })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "result_document_apply"),
          eq(taskEffects.target, fixture.attemptId),
        ),
      );
    expect((frozen?.payload as { acceptance?: { closeTask?: true } }).acceptance?.closeTask).toBe(
      true,
    );

    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("provider application effect missing");
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(mutableRemote(target)),
    });
    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toEqual({
      outcome: "settled",
    });
    const state = async () =>
      (
        await fixture.db.select().from(taskStates).where(eq(taskStates.taskId, fixture.task.taskId))
      )[0];
    const closed = await state();
    expect(closed).toMatchObject({ phase: "closed", outcome: "success" });
    expect(
      (await loadTaskResultViews(fixture.db, fixture.task.taskId)).winningAcceptedResult?.id,
    ).toBe(fixture.resultId);
    // The member's retry of the same browser command replays its outcome.
    const replayed = await caller.reviewResult(command);
    // Once applied, the replay reports the committed acceptance of this attempt.
    expect(replayed).toMatchObject({
      decision: "accept",
      replayed: true,
      commandOutcome: {
        commandId: command.commandId,
        kind: "reviewResult",
        replayed: true,
        state: "accepted",
        attemptId: fixture.attemptId,
      },
    });
    expect(await state()).toEqual(closed);
  });

  it("settles a deferred Accept and close as a checkpoint when a collab child reopens before it applies", async () => {
    const childId = ulid();
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Proposed\n\nChanged." }),
      beforeSubmit: async (db, task) => {
        const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
        if (!row) throw new Error("task fixture missing");
        await updateTaskPolicy(db, task.taskId, {
          kind: "collab",
          executionPolicy: {
            ...row.executionPolicy,
            retention: "conversation",
            resultRequirement: "optional",
          },
        });
        // A child that finished before the Result was submitted.
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id: childId,
            projectId: task.projectId,
            number: 28_010,
            slug: "collab-reopened-child",
            title: "Reopened child",
            content: "",
            createdBy: task.userId,
            kind: "regular",
            workflowId: task.workflowId,
            parentTaskId: task.taskId,
            deliveryCode: "not_required",
            resultRequirement: "required",
          }),
          commandId: ulid(),
          ingress: "browser",
          receipt: { scope: "project", scopeId: task.projectId },
        });
        await installLegacyTaskStatusPreset(db, childId, "completed");
      },
    });
    const target = fixture.proposals[0];
    if (!target) throw new Error("provider proposal fixture missing");
    const caller = taskRouter.createCaller(
      taskActionsContext(fixture.db, fixture.task.userId, fixture.task.accountId),
    );
    const { action } = await actionCredentials(
      fixture.db,
      fixture.task.taskId,
      "accept_deliverable",
    );
    await expect(
      caller.reviewResult({
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        commandId: "collab-checkpoint-accept-close",
        decision: "accept",
        closeTask: true,
        action,
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    // The finished child reopens after admission, before the application settles.
    const [childState] = await fixture.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, childId));
    if (!childState) throw new Error("child state missing");
    const reopened = await fixture.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: childId,
        dedupeKey: ulid(),
        previousLifecycleEventId: childState.lastLifecycleEventId,
        source: "user",
        payload: {
          type: "TaskReopened",
          previousCycle: childState.cycle,
          cycle: childState.cycle + 1,
        },
      }),
    );
    expect(reopened.applied).toBe(true);
    expect(
      await loadGoalCompletionBlockers(fixture.db, fixture.task.projectId, fixture.task.taskId),
    ).toHaveLength(1);

    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("provider application effect missing");
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(mutableRemote(target)),
    });
    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toEqual({
      outcome: "settled",
    });
    // The applied documents stand with an accepted Result; the collab stays
    // open for a member Close once its child finishes.
    expect(
      await fixture.db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, fixture.resultId)),
    ).toEqual([{ state: "accepted" }]);
    expect(
      (
        await fixture.db.select().from(taskStates).where(eq(taskStates.taskId, fixture.task.taskId))
      )[0],
    ).toMatchObject({ phase: "execute", outcome: null });
    expect((await loadTaskResultViews(fixture.db, fixture.task.taskId)).acceptedAttemptIds).toEqual(
      [fixture.attemptId],
    );
  });

  it("preflights every primary target before the first provider call", async () => {
    const fixture = await seedResultFixture({
      count: 2,
      proposal: (index) => ({ body: `## Proposed ${String(index)}\n\nChanged ${String(index)}.` }),
    });
    await fixture.db
      .update(integrationEntities)
      .set({ availability: "unavailable" })
      .where(eq(integrationEntities.id, fixture.proposals[1]?.entityId ?? ""));
    const calls: string[] = [];

    await expect(
      executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
        mutateProviderDocument: (_db, input) => {
          calls.push(input.documentId);
          return Promise.resolve(savedOutcome(input.documentId));
        },
      }),
    ).rejects.toThrow("provider document application authority or base is unavailable");
    expect(calls).toEqual([]);
  });

  it("uses owning-project provider credentials, acting-task authority, stable action ids, and item order", async () => {
    const fixture = await seedResultFixture({
      count: 2,
      crossProject: true,
      proposal: (index) => ({ body: `## Proposed ${String(index)}\n\nChanged ${String(index)}.` }),
    });
    const calls: Parameters<typeof mutateEditableSlackCanvas>[1][] = [];
    const remotes = new Map(
      fixture.proposals.map((proposal) => [proposal.document.id, mutableRemote(proposal)]),
    );
    let releaseFirst: (() => void) | undefined;
    let firstEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const running = executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      {
        mutateProviderDocument: async (_db, input) => {
          calls.push(input);
          if (calls.length === 1) {
            firstEntered?.();
            await released;
          }
          const remote = remotes.get(input.documentId);
          if (!remote) throw new Error("provider remote missing");
          return realMutation(remote)(_db, input);
        },
      },
    );
    await entered;
    expect(calls).toHaveLength(1);
    releaseFirst?.();
    const outcome = await running;

    expect(calls.map((call) => call.documentId)).toEqual(
      fixture.proposals.map((proposal) => proposal.document.id),
    );
    expect(calls.map((call) => call.commandId)).toEqual(
      fixture.proposals.map((proposal) =>
        resultProviderDocumentActionId(fixture.attemptId, proposal.proposal.id),
      ),
    );
    for (const call of calls) {
      expect(call.projectId).toBe(fixture.documentOwner.projectId);
      expect(call.actor).toEqual({
        kind: "agent",
        agentId: fixture.task.coordinator.id,
        taskId: fixture.task.taskId,
        taskProjectId: fixture.task.projectId,
        taskCycle: 1,
        executionGeneration: 0,
      });
      expect(call.excludedResultAttemptId).toBe(fixture.attemptId);
    }
    expect(outcome.plan.handoff.proposalIds).toEqual(
      fixture.proposals.map((proposal) => proposal.proposal.id),
    );
  });

  it.each(["source", "base", "kind", "grant", "read capability", "mutate capability"] as const)(
    "rejects a stale %s fence without provider I/O",
    async (fence) => {
      const fixture = await seedResultFixture({
        crossProject: fence === "grant",
        proposal: () => ({ body: "## Proposed\n\nChanged." }),
      });
      const proposal = fixture.proposals[0];
      if (!proposal) throw new Error("proposal fixture missing");
      if (fence === "source") {
        await fixture.db
          .delete(documentProposals)
          .where(eq(documentProposals.id, proposal.proposal.id));
        await fixture.db
          .delete(documentBindings)
          .where(eq(documentBindings.id, proposal.bindingId));
        await fixture.db.delete(documents).where(eq(documents.id, proposal.document.id));
      } else if (fence === "base") {
        const remote = mutableRemote(proposal);
        remote.replaceBody("Original", "A later provider edit.");
        const pulled = await pullEditableSlackCanvas(
          fixture.db,
          {
            projectId: fixture.documentOwner.projectId,
            documentId: proposal.document.id,
            actor: { kind: "system" },
            force: true,
          },
          { readDocument: (input) => remote.read(input) },
        );
        expect(pulled.kind).toBe("content_changed");
      } else if (fence === "kind") {
        await fixture.db
          .update(documentProposals)
          .set({ kind: "missing-kind" })
          .where(eq(documentProposals.id, proposal.proposal.id));
      } else if (fence === "grant") {
        await fixture.db
          .update(taskDocumentAttachments)
          .set({ revokedAt: new Date(), revokedByUserId: fixture.task.userId })
          .where(eq(taskDocumentAttachments.documentId, proposal.document.id));
      } else {
        const requireCapability = providerRegistry.require.bind(providerRegistry);
        vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
          if (capability === (fence === "read capability" ? "document_read" : "document_mutate")) {
            throw new Error("unsupported_capability");
          }
          return requireCapability(provider, capability);
        });
      }
      let calls = 0;
      await expect(
        executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
          mutateProviderDocument: (_db, input) => {
            calls += 1;
            return Promise.resolve(savedOutcome(input.documentId));
          },
        }),
      ).rejects.toThrow(
        fence === "base"
          ? "document proposal base is no longer current"
          : fence === "source"
            ? "required document source that is unavailable"
            : fence === "kind"
              ? 'unknown document kind "missing-kind" at approval'
              : fence === "grant"
                ? "document proposal edit authority is no longer active"
                : "unsupported_capability",
      );
      expect(calls).toBe(0);
    },
  );

  it("refuses an ordinary provider application after its task closes", async () => {
    const fixture = await seedResultFixture({ proposal: () => ({ kind: "general" }) });
    await fixture.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "pr_merged",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, fixture.task.taskId));
    let calls = 0;
    await expect(
      executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
        mutateProviderDocument: (_db, input) => {
          calls += 1;
          return Promise.resolve(savedOutcome(input.documentId));
        },
      }),
    ).rejects.toThrow("provider document application authority is unavailable");
    expect(calls).toBe(0);
  });

  it("confirms a kind-only proposal without content dispatch", async () => {
    const fixture = await seedResultFixture({ proposal: () => ({ kind: "general" }) });
    let calls = 0;
    const result = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      {
        mutateProviderDocument: (_db, input) => {
          calls += 1;
          return Promise.resolve(savedOutcome(input.documentId));
        },
      },
    );

    expect(calls).toBe(0);
    expect(result.confirmations).toEqual([
      {
        proposalId: fixture.proposals[0]?.proposal.id,
        documentId: fixture.proposals[0]?.document.id,
        revisionId: fixture.proposals[0]?.document.revision.id,
        observationId: fixture.proposals[0]?.observationId,
        receiptId: null,
        kindOnly: true,
      },
    ]);
    expect(
      await fixture.db
        .select({ version: documents.version, revisionId: documents.currentRevisionId })
        .from(documents)
        .where(eq(documents.id, fixture.proposals[0]?.document.id ?? "")),
    ).toEqual([
      {
        version: fixture.proposals[0]?.document.version,
        revisionId: fixture.proposals[0]?.document.revision.id,
      },
    ]);
  });

  it.each([
    {
      name: "title and kind",
      proposal: { title: "Renamed provider document", kind: "runbook" },
      metadataRevision: true,
    },
    {
      name: "body and kind",
      proposal: { body: "## Base 1\n\nProvider body update.", kind: "runbook" },
      metadataRevision: true,
    },
    {
      name: "title, body, and kind",
      proposal: {
        title: "Renamed provider runbook",
        body: "## Base 1\n\nCombined provider update.",
        kind: "runbook",
      },
      metadataRevision: true,
    },
    {
      name: "body with an unchanged kind",
      proposal: { body: "## Base 1\n\nSame-kind provider update.", kind: "general" },
      metadataRevision: false,
    },
  ])(
    "finalizes $name from the confirmed provider snapshot without redispatch",
    async ({ proposal: proposed, metadataRevision }) => {
      const fixture = await seedResultFixture({
        extraKinds: ["runbook"],
        proposal: () => proposed,
      });
      const target = fixture.proposals[0];
      if (!target) throw new Error("provider proposal fixture missing");
      const acceptance = {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user" as const, id: fixture.task.userId },
        decision: "accept" as const,
        commandId: `accept-provider-metadata-${proposed.kind}-${proposed.title ?? "body"}`,
      };
      await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toMatchObject({
        kind: "document_application_pending",
      });
      const [effect] = await claimEffects(fixture.db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!effect) throw new Error("provider application effect missing");

      const remote = mutableRemote(target);
      const providerOutcome = await executeProviderResultDocumentApplication(
        fixture.db,
        providerResultInput(fixture),
        { mutateProviderDocument: realMutation(remote) },
      );
      const confirmation = providerOutcome.confirmations[0];
      if (!confirmation?.receiptId) throw new Error("provider confirmation missing");
      const [confirmedSnapshot] = await fixture.db
        .select({
          title: documentRevisions.title,
          kind: documentRevisions.kind,
          body: documentRevisions.canonicalMarkdown,
        })
        .from(documentRevisions)
        .where(eq(documentRevisions.id, confirmation.revisionId));
      if (!confirmedSnapshot) throw new Error("confirmed provider snapshot missing");
      const revisionsAfterProvider = await fixture.db
        .select({ id: documentRevisions.id })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, target.document.id));
      const observationsAfterProvider = await fixture.db
        .select({ id: documentObservations.id })
        .from(documentObservations)
        .where(eq(documentObservations.documentId, target.document.id));

      await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(remote.mutationCount).toBeGreaterThan(0);
      const mutationCountAfterSettlement = remote.mutationCount;
      const [settled] = await fixture.db
        .select({
          title: documents.title,
          kind: documents.kind,
          body: documents.body,
          version: documents.version,
          revisionId: documents.currentRevisionId,
          observationId: documentBindings.currentObservationId,
          appliedRevisionId: documentProposals.appliedRevisionId,
          receiptObservationId: integrationActionReceipts.resultingObservationId,
        })
        .from(documents)
        .innerJoin(documentBindings, eq(documentBindings.documentId, documents.id))
        .innerJoin(documentProposals, eq(documentProposals.documentId, documents.id))
        .innerJoin(
          integrationActionReceipts,
          eq(integrationActionReceipts.id, confirmation.receiptId),
        )
        .where(eq(documents.id, target.document.id));
      expect(settled).toMatchObject({
        title: confirmedSnapshot.title,
        kind: proposed.kind,
        body: confirmedSnapshot.body,
        appliedRevisionId: settled?.revisionId,
        receiptObservationId: confirmation.observationId,
      });
      if (metadataRevision) {
        expect(settled?.revisionId).not.toBe(confirmation.revisionId);
        expect(settled?.observationId).not.toBe(confirmation.observationId);
      } else {
        expect(settled?.revisionId).toBe(confirmation.revisionId);
        expect(settled?.observationId).toBe(confirmation.observationId);
      }
      expect(
        await fixture.db
          .select({ id: documentRevisions.id })
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, target.document.id)),
      ).toHaveLength(revisionsAfterProvider.length + (metadataRevision ? 1 : 0));
      expect(
        await fixture.db
          .select({ id: documentObservations.id })
          .from(documentObservations)
          .where(eq(documentObservations.documentId, target.document.id)),
      ).toHaveLength(observationsAfterProvider.length + (metadataRevision ? 1 : 0));

      await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toMatchObject({
        decision: "accept",
        replayed: true,
      });
      expect(remote.mutationCount).toBe(mutationCountAfterSettlement);
      expect(
        await fixture.db
          .select({ id: documentRevisions.id })
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, target.document.id)),
      ).toHaveLength(revisionsAfterProvider.length + (metadataRevision ? 1 : 0));
      expect(
        await fixture.db
          .select({ id: documentObservations.id })
          .from(documentObservations)
          .where(eq(documentObservations.documentId, target.document.id)),
      ).toHaveLength(observationsAfterProvider.length + (metadataRevision ? 1 : 0));
    },
  );

  it("leaves provider metadata unapplied when the final effect lease is lost", async () => {
    const fixture = await seedResultFixture({
      extraKinds: ["runbook"],
      proposal: () => ({
        title: "Leased provider runbook",
        body: "## Base 1\n\nConfirmed before lease loss.",
        kind: "runbook",
      }),
    });
    const target = fixture.proposals[0];
    if (!target) throw new Error("provider proposal fixture missing");
    await expect(
      acceptResultAttempt(fixture.db, {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user", id: fixture.task.userId },
        decision: "accept",
        commandId: "accept-provider-metadata-lost-lease",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    const [effect] = await claimEffects(fixture.db, {
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!effect) throw new Error("provider application effect missing");
    const remote = mutableRemote(target);
    const providerOutcome = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      { mutateProviderDocument: realMutation(remote) },
    );
    const confirmation = providerOutcome.confirmations[0];
    if (!confirmation?.receiptId) throw new Error("provider confirmation missing");
    const revisionsAfterProvider = await fixture.db
      .select({ id: documentRevisions.id })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, target.document.id));
    const observationsAfterProvider = await fixture.db
      .select({ id: documentObservations.id })
      .from(documentObservations)
      .where(eq(documentObservations.documentId, target.document.id));
    await fixture.db
      .update(taskEffects)
      .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
      .where(eq(taskEffects.id, effect.id));

    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toEqual({
      outcome: "lost_lease",
    });
    expect(
      await fixture.db
        .select({ id: documentRevisions.id })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, target.document.id)),
    ).toHaveLength(revisionsAfterProvider.length);
    expect(
      await fixture.db
        .select({ id: documentObservations.id })
        .from(documentObservations)
        .where(eq(documentObservations.documentId, target.document.id)),
    ).toHaveLength(observationsAfterProvider.length);
    expect(
      await fixture.db
        .select({
          kind: documents.kind,
          revisionId: documents.currentRevisionId,
          proposalState: documentProposals.state,
          appliedRevisionId: documentProposals.appliedRevisionId,
        })
        .from(documents)
        .innerJoin(documentProposals, eq(documentProposals.documentId, documents.id))
        .where(eq(documents.id, target.document.id)),
    ).toEqual([
      {
        kind: "general",
        revisionId: confirmation.revisionId,
        proposalState: "pending",
        appliedRevisionId: null,
      },
    ]);
  });

  it("resumes finalization from the exact provider receipt without redispatching or applying native work early", async () => {
    let nativeRef: Awaited<ReturnType<typeof createDocumentProposal>> | undefined;
    const fixture = await seedResultFixture({
      extraKinds: ["runbook"],
      proposal: () => ({
        body: "## Base 1\n\nProvider-confirmed Result edit.",
        kind: "runbook",
      }),
      beforeSubmit: async (db, task) => {
        const session = buildMcpSession(task, "coordinator");
        nativeRef = await createDocumentProposal(
          db,
          session,
          {
            title: "Deferred native document",
            kind: "general",
            body: "This content must commit with Result acceptance.",
            rationale: "Exercise mixed provider and native finalization.",
          },
          documentProposalMutationCommand(session, "create_document", 20),
        );
      },
    });
    const providerProposal = fixture.proposals[0];
    if (!providerProposal) throw new Error("provider proposal fixture missing");
    if (!nativeRef) throw new Error("native proposal ref missing");
    const parsed = parseDocumentTaskRefSource(nativeRef.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("native proposal ref missing");
    const [native] = await fixture.db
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
    if (!native) throw new Error("native proposal missing");
    await fixture.db.insert(resultItems).values({
      id: ulid(),
      projectId: fixture.task.projectId,
      attemptId: fixture.attemptId,
      position: 1,
      registeredType: "document_proposal",
      role: "primary",
      title: native.proposal.title,
      displayMetadata: { document: nativeRef.result_ref },
      documentId: native.document.id,
      documentProposalId: native.proposal.id,
    });
    const acceptance = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "accept-mixed-provider-native",
    };

    await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toMatchObject({
      kind: "document_application_pending",
    });
    await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toMatchObject({
      kind: "document_application_pending",
    });
    const [claimed] = await claimEffects(fixture.db, {
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!claimed) throw new Error("provider application effect missing");

    expect(
      await fixture.db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, native.proposal.id)),
    ).toEqual([{ state: "pending" }]);
    expect(
      await fixture.db
        .select({ state: documents.state, revisionId: documents.currentRevisionId })
        .from(documents)
        .where(eq(documents.id, native.document.id)),
    ).toEqual([{ state: "reserved", revisionId: null }]);
    expect(
      (await fixture.db.select().from(resultReviews)).map((review) => ({
        commandId: review.commandId,
        state: review.state,
      })),
    ).toEqual([{ commandId: acceptance.commandId, state: "pending" }]);

    const remote = mutableRemote(providerProposal);
    const first = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      { mutateProviderDocument: realMutation(remote) },
    );
    const firstConfirmation = first.confirmations[0];
    if (!firstConfirmation?.receiptId) throw new Error("provider receipt identity missing");
    expect(remote.mutationCount).toBe(1);
    expect(
      await fixture.db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, native.proposal.id)),
    ).toEqual([{ state: "pending" }]);
    expect(
      await fixture.db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, fixture.resultId)),
    ).toEqual([{ state: "open" }]);

    let redispatches = 0;
    const replay = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      {
        mutateProviderDocument: (_db, input) => {
          redispatches += 1;
          return Promise.resolve(savedOutcome(input.documentId));
        },
      },
    );
    expect(redispatches).toBe(0);
    expect(replay.confirmations).toEqual(first.confirmations);
    expect(replay.confirmations[0]?.receiptId).toBe(firstConfirmation.receiptId);

    await expect(handleResultDocumentApplyEffect(fixture.db, claimed)).resolves.toEqual({
      outcome: "settled",
    });
    const [review] = await fixture.db.select().from(resultReviews);
    expect(review).toMatchObject({
      commandId: acceptance.commandId,
      attemptId: fixture.attemptId,
      decision: "accept",
    });
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "accepted" }]);
    expect(
      await fixture.db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, fixture.resultId)),
    ).toEqual([{ state: "accepted" }]);
    expect(
      await fixture.db
        .select({ id: documentProposals.id, state: documentProposals.state })
        .from(documentProposals)
        .where(
          // Both rows must flip in the final acceptance transaction.
          eq(documentProposals.taskId, fixture.task.taskId),
        ),
    ).toEqual(
      expect.arrayContaining([
        { id: providerProposal.proposal.id, state: "applied" },
        { id: native.proposal.id, state: "applied" },
      ]),
    );
    expect(
      await fixture.db
        .select({ state: documents.state, version: documents.version })
        .from(documents)
        .where(eq(documents.id, native.document.id)),
    ).toEqual([{ state: "live", version: 1 }]);
    const [settledProvider] = await fixture.db
      .select({
        kind: documents.kind,
        revisionId: documents.currentRevisionId,
        observationId: documentBindings.currentObservationId,
        appliedRevisionId: documentProposals.appliedRevisionId,
        receiptObservationId: integrationActionReceipts.resultingObservationId,
      })
      .from(documents)
      .innerJoin(documentBindings, eq(documentBindings.documentId, documents.id))
      .innerJoin(documentProposals, eq(documentProposals.documentId, documents.id))
      .innerJoin(
        integrationActionReceipts,
        eq(integrationActionReceipts.id, firstConfirmation.receiptId),
      )
      .where(eq(documents.id, providerProposal.document.id));
    expect(settledProvider).toMatchObject({
      kind: "runbook",
      appliedRevisionId: settledProvider?.revisionId,
      receiptObservationId: firstConfirmation.observationId,
    });
    expect(settledProvider?.revisionId).not.toBe(firstConfirmation.revisionId);
    expect(settledProvider?.observationId).not.toBe(firstConfirmation.observationId);
    expect(
      await fixture.db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.id, claimed.id)),
    ).toEqual([{ state: "succeeded" }]);
    const acceptanceEvents = (await fixture.db.select().from(events)).filter(
      (event) => event.eventType === "ResultAccepted",
    );
    const proposalEvents = (await fixture.db.select().from(events)).filter(
      (event) => event.eventType === "ResultDocumentProposalApplied",
    );
    expect(acceptanceEvents).toHaveLength(1);
    expect(proposalEvents).toHaveLength(2);

    await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toEqual({
      reviewId: review?.id,
      decision: "accept",
      actionRevision: 1,
      replayed: true,
    });
    expect(await fixture.db.select().from(resultReviews)).toHaveLength(1);
    expect(
      (await fixture.db.select().from(events)).filter(
        (event) => event.eventType === "ResultAccepted",
      ),
    ).toHaveLength(1);
    expect(remote.mutationCount).toBe(1);
    expect(
      await fixture.db
        .select({ revisionId: documents.currentRevisionId })
        .from(documents)
        .where(eq(documents.id, providerProposal.document.id)),
    ).toEqual([{ revisionId: settledProvider?.revisionId }]);
  });

  it("recovers an ambiguous write by read-back without redispatch and keeps the receipt identity exact", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nApplied after an ambiguous response." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const remote = mutableRemote(proposal);
    let crash = true;
    const mutation = (db: AppDb, input: Parameters<typeof mutateEditableSlackCanvas>[1]) =>
      mutateEditableSlackCanvas(db, input, {
        readDocument: (input) => remote.read(input),
        mutateDocument: (input) => remote.mutate(input),
        afterProviderCall: () => {
          if (!crash) return Promise.resolve();
          crash = false;
          return Promise.reject(new Error("lost response after provider applied the write"));
        },
      });

    await expect(
      executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
        mutateProviderDocument: mutation,
      }),
    ).rejects.toThrow("lost response after provider applied the write");
    expect(remote.mutationCount).toBe(1);
    expect(
      await fixture.db
        .select({ state: integrationActionReceipts.state })
        .from(integrationActionReceipts)
        .where(
          eq(
            integrationActionReceipts.idempotencyKey,
            resultProviderDocumentActionId(fixture.attemptId, proposal.proposal.id),
          ),
        ),
    ).toEqual([{ state: "ambiguous" }]);
    expect(
      (await fixture.db.select().from(events)).filter(
        (event) => event.eventType === "ResultDocumentRepairOpened",
      ),
    ).toHaveLength(0);
    expect(
      await fixture.db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, proposal.proposal.id)),
    ).toEqual([{ state: "pending" }]);
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "submitted" }]);

    const claimReconciliation = providerEntities.claimProviderActionStepReconciliation;
    let joinedLiveClaim = false;
    vi.spyOn(providerEntities, "claimProviderActionStepReconciliation").mockImplementation(
      async (tx, input) => {
        const claim = await claimReconciliation(tx, input);
        if (!claim.ownsReconciliation) {
          joinedLiveClaim = true;
          // Exercise the live-claim join, then expire the abandoned dispatch
          // inside its transaction so the next poll can recover it.
          await tx
            .update(integrationActionReceiptSteps)
            .set({ dispatchClaimExpiresAt: new Date(0) })
            .where(eq(integrationActionReceiptSteps.id, input.stepId));
        }
        return claim;
      },
    );
    const replay = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      { mutateProviderDocument: realMutation(remote) },
    );
    expect(joinedLiveClaim).toBe(true);
    expect(remote.mutationCount).toBe(1);
    expect(replay.confirmations[0]).toMatchObject({
      proposalId: proposal.proposal.id,
      documentId: proposal.document.id,
      kindOnly: false,
    });
    const [receipt] = await fixture.db
      .select()
      .from(integrationActionReceipts)
      .where(
        eq(
          integrationActionReceipts.idempotencyKey,
          resultProviderDocumentActionId(fixture.attemptId, proposal.proposal.id),
        ),
      );
    expect(receipt).toMatchObject({
      accountId: fixture.task.accountId,
      projectId: fixture.documentOwner.projectId,
      accountIntegrationId: fixture.integration.integration.id,
      projectIntegrationId: fixture.integration.binding.id,
      actorKind: "agent",
      authorizingAgentId: fixture.task.coordinator.id,
      actingTaskProjectId: fixture.task.projectId,
      taskId: fixture.task.taskId,
      taskCycle: 1,
      agentExecutionGeneration: 0,
      baseDocumentRevisionId: proposal.document.revision.id,
      baseObservationId: proposal.observationId,
      state: "confirmed",
    });
    expect(replay.confirmations[0]?.receiptId).toBe(receipt?.id);
  });

  it("replays the confirmed receipt revision after the provider document advances", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nFirst Result edit." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const remote = mutableRemote(proposal);
    const first = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      { mutateProviderDocument: realMutation(remote) },
    );
    const confirmed = first.confirmations[0];
    if (!confirmed) throw new Error("provider confirmation missing");

    remote.replaceBody("First Result edit", "A later provider edit.");
    const moved = await pullEditableSlackCanvas(
      fixture.db,
      {
        projectId: fixture.documentOwner.projectId,
        documentId: proposal.document.id,
        actor: { kind: "system" },
        force: true,
        excludedResultAttemptId: fixture.attemptId,
      },
      { readDocument: (input) => remote.read(input) },
    );
    expect(moved.kind).toBe("content_changed");
    const [current] = await fixture.db
      .select({ revisionId: documents.currentRevisionId })
      .from(documents)
      .where(eq(documents.id, proposal.document.id));
    expect(current?.revisionId).not.toBe(confirmed.revisionId);

    let redispatches = 0;
    const replay = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      {
        mutateProviderDocument: (_db, input) => {
          redispatches += 1;
          return Promise.resolve(savedOutcome(input.documentId));
        },
      },
    );
    expect(redispatches).toBe(0);
    expect(replay.confirmations).toEqual(first.confirmations);
  });

  it("merges a Slack edit that the application's own pull imports", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Proposed 1\n\nOriginal 1." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const remote = mutableRemote(proposal);
    // No pull has imported this edit, so the application's pull is the first to see it.
    remote.replaceBody("Original 1.", "Edited in Slack.");
    const applied = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      { mutateProviderDocument: realMutation(remote) },
    );
    expect(applied.confirmations).toEqual([
      expect.objectContaining({ proposalId: proposal.proposal.id, kindOnly: false }),
    ]);
    expect(remote.mutationCount).toBe(1);
    const [document] = await fixture.db
      .select({ body: documents.body, version: documents.version })
      .from(documents)
      .where(eq(documents.id, proposal.document.id));
    expect(document).toEqual({
      body: "## Proposed 1\n\nEdited in Slack.",
      version: proposal.document.version + 2,
    });
  });

  it("defers an ordinary pull during a write's read-back window so the write keeps its rationale", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Proposed 1\n\nWritten by the application." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const remote = mutableRemote(proposal);
    let concurrentReads = 0;
    let concurrent: Awaited<ReturnType<typeof pullEditableSlackCanvas>> | undefined;
    let rationale: string | undefined;
    const mutation = (db: AppDb, input: Parameters<typeof mutateEditableSlackCanvas>[1]) => {
      rationale = input.rationale;
      return mutateEditableSlackCanvas(db, input, {
        readDocument: (input) => remote.read(input),
        mutateDocument: async (input) => {
          const written = await remote.mutate(input);
          // Slack now holds the write; its step has not read it back yet.
          concurrent = await pullEditableSlackCanvas(
            fixture.db,
            {
              projectId: fixture.documentOwner.projectId,
              documentId: proposal.document.id,
              actor: { kind: "system" },
              force: true,
            },
            {
              readDocument: (input) => {
                concurrentReads += 1;
                return remote.read(input);
              },
            },
          );
          return written;
        },
      });
    };
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: mutation,
    });
    expect(concurrent).toEqual({ kind: "busy" });
    expect(concurrentReads).toBe(0);
    expect(rationale).toBeTruthy();
    const revisions = await fixture.db
      .select({ rationale: documentRevisions.rationale, body: documentRevisions.canonicalMarkdown })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, proposal.document.id))
      .orderBy(documentRevisions.version);
    expect(revisions.at(-1)).toEqual({
      rationale,
      body: "## Proposed 1\n\nWritten by the application.",
    });
    expect(revisions.map((revision) => revision.rationale)).not.toContain(
      "Import Slack Canvas read-back",
    );
  });

  it("applies a proposal based on the promoted copy of the observed revision", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nPromoted edit.", promote: true }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const [observation] = await fixture.db
      .select({ revisionId: documentObservations.documentRevisionId })
      .from(documentObservations)
      .where(eq(documentObservations.id, proposal.observationId));
    expect(observation?.revisionId).toBe(proposal.document.revision.id);
    expect(proposal.proposal.baseRevisionId).not.toBe(proposal.document.revision.id);

    const remote = mutableRemote(proposal);
    const applied = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      { mutateProviderDocument: realMutation(remote) },
    );
    expect(remote.mutationCount).toBe(1);
    expect(applied.confirmations).toEqual([
      expect.objectContaining({ proposalId: proposal.proposal.id, kindOnly: false }),
    ]);
    const [document] = await fixture.db
      .select({ body: documents.body, placement: documents.placement })
      .from(documents)
      .where(eq(documents.id, proposal.document.id));
    expect(document).toEqual({ body: "## Base 1\n\nPromoted edit.", placement: "library" });
  });

  it("settles a kind-only proposal against a promoted Canvas without repair", async () => {
    const fixture = await seedResultFixture({
      extraKinds: ["runbook"],
      proposal: () => ({ kind: "runbook", promote: true }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    expect(proposal.proposal.baseRevisionId).not.toBe(proposal.document.revision.id);
    const planned = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
    );
    expect(planned.confirmations).toEqual([
      expect.objectContaining({ proposalId: proposal.proposal.id, kindOnly: true }),
    ]);
    await expect(
      acceptResultAttempt(fixture.db, {
        ...providerResultInput(fixture),
        actor: { kind: "user", id: fixture.task.userId },
        decision: "accept",
        commandId: "accept-promoted-kind-only",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("provider application effect missing");
    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toEqual({
      outcome: "settled",
    });
    expect(
      await fixture.db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, fixture.resultId)),
    ).toEqual([{ state: "accepted" }]);
    const [document] = await fixture.db
      .select({ kind: documents.kind, placement: documents.placement })
      .from(documents)
      .where(eq(documents.id, proposal.document.id));
    expect(document).toEqual({ kind: "runbook", placement: "library" });
  });

  it("retains an earlier confirmed provider result when a later target fails", async () => {
    const fixture = await seedResultFixture({
      count: 2,
      proposal: (index) => ({ body: `## Base ${String(index)}\n\nResult edit ${String(index)}.` }),
    });
    const [firstProposal, secondProposal] = fixture.proposals;
    if (!firstProposal || !secondProposal) throw new Error("proposal fixtures missing");
    const firstRemote = mutableRemote(firstProposal);
    const secondRemote = mutableRemote(secondProposal);
    const calls: string[] = [];
    await expect(
      executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
        mutateProviderDocument: async (db, input) => {
          calls.push(input.documentId);
          if (input.documentId === firstProposal.document.id) {
            return realMutation(firstRemote)(db, input);
          }
          return {
            kind: "conflict",
            base: { title: secondProposal.document.title, body: secondProposal.document.body },
            slackLatest: { title: secondProposal.document.title, body: "provider conflict" },
            proposed: {
              title: secondProposal.proposal.title,
              body: secondProposal.proposal.canonicalMarkdown,
            },
            conflicts: [],
            latestRevisionId: secondProposal.document.revision.id,
            latestObservationId: secondProposal.observationId,
            appliedSteps: 0,
          };
        },
      }),
    ).rejects.toThrow("provider document application requires conflict repair");
    expect(calls).toEqual([firstProposal.document.id, secondProposal.document.id]);

    calls.length = 0;
    const retry = await executeProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
      {
        mutateProviderDocument: (_db, input) => {
          calls.push(input.documentId);
          return realMutation(secondRemote)(_db, input);
        },
      },
    );
    expect(calls).toEqual([secondProposal.document.id]);
    expect(retry.confirmations.map((confirmation) => confirmation.proposalId)).toEqual([
      firstProposal.proposal.id,
      secondProposal.proposal.id,
    ]);
    expect(retry.confirmations[0]?.receiptId).not.toBeNull();
  });

  it("repairs one partial provider application without redispatching confirmed content", async () => {
    const fixture = await seedResultFixture({
      count: 3,
      proposal: (index) => ({ body: `## Base ${String(index)}\n\nRepair edit ${String(index)}.` }),
    });
    const readCard = await seedRenderedCard(fixture);
    const [firstProposal, secondProposal, thirdProposal] = fixture.proposals;
    if (!firstProposal || !secondProposal || !thirdProposal) {
      throw new Error("proposal fixtures missing");
    }
    const firstRemote = mutableRemote(firstProposal);
    const secondRemote = mutableRemote(secondProposal);
    const thirdRemote = mutableRemote(thirdProposal);
    const remotes = new Map([
      [firstProposal.entityId, firstRemote],
      [secondProposal.entityId, secondRemote],
      [thirdProposal.entityId, thirdRemote],
    ]);
    const conflictingDispatches: string[] = [];
    const requireProvider = providerRegistry.require.bind(providerRegistry);
    vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
      const adapter = requireProvider(provider, capability);
      if (provider !== "slack") return adapter;
      return {
        ...adapter,
        readDocument: (input) => {
          const remote = remotes.get(input.entity.integrationEntityId);
          if (!remote) throw new Error("provider remote missing");
          if (
            input.entity.integrationEntityId !== firstProposal.entityId &&
            !conflictingDispatches.includes(input.entity.integrationEntityId)
          ) {
            conflictingDispatches.push(input.entity.integrationEntityId);
            const index = input.entity.integrationEntityId === secondProposal.entityId ? 2 : 3;
            remote.replaceBody(`Original ${String(index)}.`, "A concurrent provider edit.");
          }
          return remote.read(input);
        },
        mutateDocument: (input) => {
          const remote = remotes.get(input.entity.integrationEntityId);
          if (!remote) throw new Error("provider remote missing");
          return remote.mutate(input);
        },
      };
    });
    const acceptance = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "accept-partial-provider-repair",
    };
    await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toMatchObject({
      kind: "document_application_pending",
    });
    const [effect] = await claimEffects(fixture.db, {
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!effect) throw new Error("provider application effect missing");

    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toMatchObject({
      outcome: "retryable",
      error: "provider document application requires conflict repair",
    });
    expect(firstRemote.mutationCount).toBe(1);
    expect(conflictingDispatches).toEqual([secondProposal.entityId]);
    expect(
      (await fixture.db.select().from(events)).filter(
        (event) => event.eventType === "ResultDocumentRepairOpened",
      ),
    ).toHaveLength(1);
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "submitted" }]);

    const [confirmedReceipt] = await fixture.db
      .select()
      .from(integrationActionReceipts)
      .where(
        eq(
          integrationActionReceipts.idempotencyKey,
          resultProviderDocumentActionId(fixture.attemptId, firstProposal.proposal.id),
        ),
      );
    if (!confirmedReceipt?.resultingObservationId) {
      throw new Error("confirmed receipt read-back missing");
    }
    const [confirmedReadback] = await fixture.db
      .select({
        observationId: documentObservations.id,
        revisionId: documentObservations.documentRevisionId,
        title: documentRevisions.title,
        body: documentRevisions.canonicalMarkdown,
      })
      .from(documentObservations)
      .innerJoin(
        documentRevisions,
        eq(documentRevisions.id, documentObservations.documentRevisionId),
      )
      .where(eq(documentObservations.id, confirmedReceipt.resultingObservationId));
    expect(confirmedReceipt).toMatchObject({
      state: "confirmed",
      baseDocumentRevisionId: firstProposal.document.revision.id,
      baseObservationId: firstProposal.observationId,
    });
    expect(confirmedReadback).toMatchObject({
      observationId: confirmedReceipt.resultingObservationId,
      title: firstProposal.proposal.title,
      body: firstProposal.proposal.canonicalMarkdown,
    });

    await expect(runEffectSweep(fixture.db, { claimedEffects: [effect] })).resolves.toMatchObject({
      completed: 1,
      failed: 0,
    });
    const repairedCard = await readCard();
    expect(repairedCard.desiredRender?.entity.entity_payload.fields?.status).toMatchObject({
      value: "Changes requested",
    });
    await runEffectSweep(fixture.db, { kinds: ["result_document_apply"] });
    expect(await readCard()).toEqual(repairedCard);
    expect(firstRemote.mutationCount).toBe(1);
    expect(conflictingDispatches).toEqual([secondProposal.entityId]);
    expect(
      await fixture.db
        .select({ id: documentProposals.id, state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.taskId, fixture.task.taskId)),
    ).toEqual(
      expect.arrayContaining([
        { id: firstProposal.proposal.id, state: "applied" },
        { id: secondProposal.proposal.id, state: "conflicted" },
        { id: thirdProposal.proposal.id, state: "conflicted" },
      ]),
    );
    expect(
      await fixture.db
        .select({ appliedRevisionId: documentProposals.appliedRevisionId })
        .from(documentProposals)
        .where(eq(documentProposals.id, firstProposal.proposal.id)),
    ).toEqual([{ appliedRevisionId: confirmedReadback?.revisionId }]);
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "changes_requested" }]);
    expect(
      await fixture.db
        .select({ notificationId: pendingAgentInputs.notificationId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.task.taskId)),
    ).toHaveLength(1);
    const [confirmedDocument] = await fixture.db
      .select({ seq: documents.seq, version: documents.version })
      .from(documents)
      .where(eq(documents.id, firstProposal.document.id));
    const [unresolvedDocument] = await fixture.db
      .select({ seq: documents.seq, version: documents.version })
      .from(documents)
      .where(eq(documents.id, secondProposal.document.id));
    const [thirdUnresolvedDocument] = await fixture.db
      .select({ seq: documents.seq, version: documents.version })
      .from(documents)
      .where(eq(documents.id, thirdProposal.document.id));
    if (
      !confirmedDocument?.version ||
      !unresolvedDocument?.version ||
      !thirdUnresolvedDocument?.version
    ) {
      throw new Error("repair document revisions missing");
    }
    const session = buildMcpSession(fixture.task, "coordinator");
    const confirmedReplacement = await updateDocumentProposal(
      fixture.db,
      session,
      {
        ref: formatDocumentRevisionRef(
          fixture.task.projectSlug,
          confirmedDocument.seq,
          confirmedDocument.version,
        ),
        body: "Do not resend the confirmed provider write.",
        rationale: "Exercise confirmed repair ownership.",
      },
      documentProposalMutationCommand(session, "update_document", 40),
    );
    const unresolvedReplacement = await updateDocumentProposal(
      fixture.db,
      session,
      {
        ref: formatDocumentRevisionRef(
          fixture.task.projectSlug,
          unresolvedDocument.seq,
          unresolvedDocument.version,
        ),
        body: "Resolved provider conflict.",
        rationale: "Replace the unresolved provider proposal.",
      },
      documentProposalMutationCommand(session, "update_document", 41),
    );
    const thirdUnresolvedReplacement = await updateDocumentProposal(
      fixture.db,
      session,
      {
        ref: formatDocumentRevisionRef(
          fixture.task.projectSlug,
          thirdUnresolvedDocument.seq,
          thirdUnresolvedDocument.version,
        ),
        body: "Resolved the second provider conflict.",
        rationale: "Replace every unresolved provider proposal.",
      },
      documentProposalMutationCommand(session, "update_document", 42),
    );
    await updateTaskPolicy(fixture.db, fixture.task.taskId, { deliveryCode: "not_required" });
    await expect(
      commitResultSubmission(fixture.db, {
        taskId: fixture.task.taskId,
        projectId: fixture.task.projectId,
        coordinatorAgentId: fixture.task.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "submit-invalid-confirmed-provider-repair",
          summary: "Attempt to resend confirmed content.",
          include: [
            confirmedReplacement.result_ref,
            unresolvedReplacement.result_ref,
            thirdUnresolvedReplacement.result_ref,
          ],
        },
        repository: null,
      }),
    ).rejects.toThrow("a document repair Result cannot resend a confirmed provider document write");
    await expect(
      commitResultSubmission(fixture.db, {
        taskId: fixture.task.taskId,
        projectId: fixture.task.projectId,
        coordinatorAgentId: fixture.task.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "submit-incomplete-provider-repair",
          summary: "Replace only one of two unresolved documents.",
          include: [unresolvedReplacement.result_ref],
        },
        repository: null,
      }),
    ).rejects.toThrow("a document repair Result must replace every unresolved document proposal");
    expect(
      await fixture.db
        .select({ id: resultAttempts.id })
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, fixture.task.taskId)),
    ).toHaveLength(1);
    const replacementAttempt = await commitResultSubmission(fixture.db, {
      taskId: fixture.task.taskId,
      projectId: fixture.task.projectId,
      coordinatorAgentId: fixture.task.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "submit-valid-provider-repair",
        summary: "Replace only unresolved provider content.",
        include: [unresolvedReplacement.result_ref, thirdUnresolvedReplacement.result_ref],
      },
      repository: null,
    });
    expect(
      replacementAttempt.items
        .filter((item) => item.type === "document_proposal")
        .map((item) => item.displayMetadata.ref),
    ).toEqual([unresolvedReplacement.result_ref, thirdUnresolvedReplacement.result_ref]);
    expect(
      await fixture.db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id)),
    ).toEqual([{ state: "succeeded" }]);
  });

  it("releases only its exact receipt recovery token without clearing send evidence", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nToken fence." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal missing");
    const remote = mutableRemote(proposal);
    await expect(
      executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
        mutateProviderDocument: (db, input) =>
          mutateEditableSlackCanvas(db, input, {
            readDocument: (input) => remote.read(input),
            mutateDocument: (input) => remote.mutate(input),
            afterProviderCall: () => Promise.reject(new Error("lost provider response")),
          }),
      }),
    ).rejects.toThrow("lost provider response");
    const [step] = await fixture.db.select().from(integrationActionReceiptSteps);
    if (!step?.dispatchToken) throw new Error("step claim missing");
    const input = {
      projectId: step.projectId,
      receiptId: step.receiptId,
      stepId: step.id,
      dispatchToken: step.dispatchToken,
    };
    await expect(
      fixture.db.transaction((tx) =>
        providerEntities.releaseProviderActionStepRecoveryClaim(tx, {
          ...input,
          dispatchToken: "stale-reconciliation-token",
        }),
      ),
    ).resolves.toBe(false);
    expect((await fixture.db.select().from(integrationActionReceiptSteps))[0]).toEqual(step);
    await expect(
      fixture.db.transaction((tx) =>
        providerEntities.releaseProviderActionStepRecoveryClaim(tx, input),
      ),
    ).resolves.toBe(true);
    const [released] = await fixture.db.select().from(integrationActionReceiptSteps);
    expect({ ...released, dispatchClaimExpiresAt: step.dispatchClaimExpiresAt }).toEqual(step);
    const [claim] = await fixture.db
      .select({
        expired: sql<boolean>`${integrationActionReceiptSteps.dispatchClaimExpiresAt} <= clock_timestamp()`,
      })
      .from(integrationActionReceiptSteps);
    expect(claim?.expired).toBe(true);
    expect(remote.mutationCount).toBe(1);
  });

  it.each([
    { matching: true, existingRepair: false },
    { matching: false, existingRepair: false },
    { matching: false, existingRepair: true },
  ])(
    "recovers a dead two-document owner with confirmed + dispatch_unknown (matching=$matching, repair=$existingRepair)",
    async ({ matching, existingRepair }) => {
      const fixture = await seedResultFixture({
        count: 2,
        proposal: (index) => ({ body: `## Base ${String(index)}\n\nRecovered ${String(index)}.` }),
      });
      const [first, second] = fixture.proposals;
      if (!first || !second) throw new Error("proposals missing");
      const firstRemote = mutableRemote(first);
      const secondRemote = mutableRemote(second);
      const remotes = new Map([
        [first.entityId, firstRemote],
        [second.entityId, secondRemote],
      ]);
      const acceptance = {
        ...providerResultInput(fixture),
        actor: { kind: "user" as const, id: fixture.task.userId },
        decision: "accept" as const,
        commandId: "recover-two-documents",
      };
      await acceptResultAttempt(fixture.db, acceptance);
      const [effect] = await claimEffects(fixture.db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!effect?.leaseToken) throw new Error("application missing");
      await beginResultDocumentExecution(fixture.db, effect);
      await expect(
        executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
          mutateProviderDocument: (db, input) =>
            mutateEditableSlackCanvas(db, input, {
              readDocument: (input) => {
                const remote = remotes.get(input.entity.integrationEntityId);
                if (!remote) throw new Error("remote missing");
                return remote.read(input);
              },
              mutateDocument: (input) => {
                const remote = remotes.get(input.entity.integrationEntityId);
                if (!remote) throw new Error("remote missing");
                return remote.mutate(input);
              },
              afterProviderCall: () =>
                input.documentId === second.document.id
                  ? Promise.reject(new Error("crash before second confirmation"))
                  : Promise.resolve(),
            }),
        }),
      ).rejects.toThrow("crash before second confirmation");
      expect(
        (await fixture.db.select().from(integrationActionReceipts)).map((row) => row.state).sort(),
      ).toEqual(["ambiguous", "confirmed"]);
      expect(
        (await fixture.db.select().from(integrationActionReceiptSteps))
          .map((row) => row.state)
          .sort(),
      ).toEqual(["confirmed", "dispatch_unknown"]);
      if (!matching) secondRemote.replaceBody("Recovered 2.", "Unclassifiable concurrent content.");
      if (existingRepair)
        await fixture.db.transaction((tx) =>
          recordResultDocumentRepairOpened(tx, {
            ...providerResultInput(fixture),
            proposalRef: second.resultRef,
            reason: "Repair recorded before receipt reconciliation",
            repairKind: "partial_provider",
            confirmedProposalIds: [first.proposal.id],
            unresolvedProposalIds: [second.proposal.id],
            mergeCommitSha: null,
          }),
        );
      const requireProvider = providerRegistry.require.bind(providerRegistry);
      vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
        const adapter = requireProvider(provider, capability);
        if (provider !== "slack") return adapter;
        return {
          ...adapter,
          readDocument: (input) => {
            const remote = remotes.get(input.entity.integrationEntityId);
            if (!remote) throw new Error("remote missing");
            return remote.read(input);
          },
          mutateDocument: vi.fn(() => {
            throw new Error("recovery must not redispatch");
          }),
        };
      });
      await fixture.db
        .update(integrationActionReceiptSteps)
        .set({ dispatchClaimExpiresAt: new Date(0), providerDispatchLeaseUntil: new Date(0) });
      await killEffect(
        fixture.db,
        { id: effect.id, leaseToken: effect.leaseToken },
        "worker died after send",
      );
      await fixture.db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, effect.id));
      const [revived] = await claimEffects(fixture.db, { effectIds: [effect.id], limit: 1 });
      if (!revived) throw new Error("same generation not revived");
      expect(revived.resultDocumentGeneration).toBe(effect.resultDocumentGeneration);
      if (matching) {
        await expect(handleResultDocumentApplyEffect(fixture.db, revived)).resolves.toMatchObject({
          outcome: "settled",
        });
        expect((await fixture.db.select().from(documentProposals)).map((row) => row.state)).toEqual(
          ["applied", "applied"],
        );
        expect((await fixture.db.select().from(resultAttempts))[0]?.state).toBe("accepted");
      } else {
        for (let pass = 0; pass < 2; pass += 1)
          await expect(handleResultDocumentApplyEffect(fixture.db, revived)).resolves.toMatchObject(
            {
              outcome: "retryable",
              error: "Provider document outcome is still unknown",
            },
          );
        expect((await fixture.db.select().from(documentProposals)).map((row) => row.state)).toEqual(
          ["pending", "pending"],
        );
        expect((await fixture.db.select().from(resultAttempts))[0]?.state).toBe("submitted");
        await expect(
          acceptResultAttempt(fixture.db, {
            ...acceptance,
            commandId: "forbidden-next-generation",
          }),
        ).rejects.toThrow();
      }
      expect(firstRemote.mutationCount).toBe(1);
      expect(secondRemote.mutationCount).toBe(1);
      expect(await fixture.db.select().from(integrationActionReceiptSteps)).toHaveLength(2);
      expect(
        await fixture.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "result_document_apply")),
      ).toHaveLength(1);
      expect(
        (await fixture.db.select().from(events)).filter(
          (row) => row.eventType === "ResultDocumentRepairOpened",
        ),
      ).toHaveLength(existingRepair ? 1 : 0);
    },
  );

  it("holds the same generation when frozen ownership mismatches after external execution", async () => {
    const fixture = await seedResultFixture({
      count: 2,
      proposal: (index) => ({
        body: `## Base ${String(index)}\n\nOwnership test ${String(index)}.`,
      }),
    });
    const remotes = new Map(
      fixture.proposals.map((proposal) => [proposal.entityId, mutableRemote(proposal)]),
    );
    const requireProvider = providerRegistry.require.bind(providerRegistry);
    vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
      const adapter = requireProvider(provider, capability);
      if (provider !== "slack") return adapter;
      return {
        ...adapter,
        readDocument: (input) => {
          const remote = remotes.get(input.entity.integrationEntityId);
          if (!remote) throw new Error("remote missing");
          return remote.read(input);
        },
        mutateDocument: (input) => {
          const remote = remotes.get(input.entity.integrationEntityId);
          if (!remote) throw new Error("remote missing");
          return remote.mutate(input);
        },
      };
    });
    const acceptance = {
      ...providerResultInput(fixture),
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "mismatched-owner",
    };
    await acceptResultAttempt(fixture.db, acceptance);
    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("application missing");
    const payload = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload);
    const mismatched = {
      ...effect,
      payload: { ...payload, proposalIds: [...payload.proposalIds].reverse() },
    };
    await fixture.db
      .update(taskEffects)
      .set({ payload: mismatched.payload })
      .where(eq(taskEffects.id, effect.id));
    for (let pass = 0; pass < 2; pass += 1)
      await expect(handleResultDocumentApplyEffect(fixture.db, mismatched)).resolves.toMatchObject({
        outcome: "retryable",
        error: "Result document application effect ownership changed; reconcile original receipts",
      });
    expect([...remotes.values()].map((remote) => remote.mutationCount)).toEqual([1, 1]);
    expect(
      (await fixture.db.select().from(integrationActionReceipts)).map((row) => row.state),
    ).toEqual(["confirmed", "confirmed"]);
    expect((await fixture.db.select().from(documentProposals)).map((row) => row.state)).toEqual([
      "pending",
      "pending",
    ]);
    expect(
      (await fixture.db.select().from(events)).filter(
        (row) => row.eventType === "ResultDocumentRepairOpened",
      ),
    ).toHaveLength(0);
    await expect(
      acceptResultAttempt(fixture.db, { ...acceptance, commandId: "cannot-take-over" }),
    ).rejects.toThrow();
    expect(
      await fixture.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply")),
    ).toHaveLength(1);
  });

  it("retains a dispatch-unknown receipt without conflicting proposals or opening repair", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nUnknown provider write." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal missing");
    const remote = mutableRemote(proposal);
    let sends = 0;
    const requireProvider = providerRegistry.require.bind(providerRegistry);
    vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
      const adapter = requireProvider(provider, capability);
      if (provider !== "slack") return adapter;
      return {
        ...adapter,
        readDocument: (input) => remote.read(input),
        mutateDocument: (input) => {
          sends += 1;
          remote.replaceBody("Original 1.", "Concurrent edit after the uncertain send.");
          return remote.read(input);
        },
      };
    });
    await acceptResultAttempt(fixture.db, {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user", id: fixture.task.userId },
      decision: "accept",
      commandId: "unknown-document-write",
    });
    const [effect] = await claimEffects(fixture.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("application missing");
    for (let pass = 0; pass < 2; pass += 1)
      await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toMatchObject({
        outcome: "retryable",
        error: "Provider document outcome is still unknown",
      });
    expect(sends).toBe(1);
    expect(
      (
        await fixture.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, proposal.proposal.id))
      )[0]?.state,
    ).toBe("pending");
    expect(
      (await fixture.db.select().from(events)).filter(
        (event) => event.eventType === "ResultDocumentRepairOpened",
      ),
    ).toEqual([]);
    expect(
      (await fixture.db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]
        ?.resultDocumentExecutionState,
    ).toBe("started");
  });

  it("turns a provider conflict before the first confirmation into one repair nudge", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nProvider conflict repair." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const remote = mutableRemote(proposal);
    let dispatches = 0;
    const requireProvider = providerRegistry.require.bind(providerRegistry);
    vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
      const adapter = requireProvider(provider, capability);
      if (provider !== "slack") return adapter;
      return {
        ...adapter,
        readDocument: (input) => {
          if (dispatches === 0) {
            dispatches += 1;
            remote.replaceBody("Original 1.", "A concurrent provider edit.");
          }
          return remote.read(input);
        },
        mutateDocument: (input) => remote.mutate(input),
      };
    });
    await expect(
      acceptResultAttempt(fixture.db, {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user", id: fixture.task.userId },
        decision: "accept",
        commandId: "accept-provider-base-conflict",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    const [effect] = await claimEffects(fixture.db, {
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!effect) throw new Error("provider application effect missing");

    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toMatchObject({
      outcome: "retryable",
      error: "provider document application requires conflict repair",
    });
    await expect(handleResultDocumentApplyEffect(fixture.db, effect)).resolves.toEqual({
      outcome: "settled",
    });
    expect(dispatches).toBe(1);
    expect(
      await fixture.db
        .select({ state: documentProposals.state })
        .from(documentProposals)
        .where(eq(documentProposals.id, proposal.proposal.id)),
    ).toEqual([{ state: "conflicted" }]);
    const [nudge] = await fixture.db
      .select({ payload: pendingAgentInputs.payload })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, fixture.task.taskId));
    expect(nudge?.payload).toContain(`doc get ${proposal.document.wire}`);
    expect(
      (await fixture.db.select().from(events)).filter(
        (event) => event.eventType === "ResultDocumentRepairOpened",
      ),
    ).toHaveLength(1);
  });

  it("keeps the accepting attempt submitted while provider read-back invalidates another consumer", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nResult-owned provider edit." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("proposal fixture missing");
    const otherTask = await scaffoldTask(fixture.db, {
      accountId: fixture.task.accountId,
      userId: fixture.task.userId,
      taskNumber: 28_002,
      taskSlug: "other-result-consumer",
      withWorker: false,
    });
    // The second scaffold owns a different project. Give it exact read authority to
    // the provider document, then freeze the current provider observation in its Result.
    await fixture.db.insert(taskDocumentAttachments).values({
      id: ulid(),
      accountId: fixture.task.accountId,
      documentProjectId: fixture.documentOwner.projectId,
      documentId: proposal.document.id,
      taskProjectId: otherTask.projectId,
      taskId: otherTask.taskId,
      role: "reference",
      consumedRevisionId: proposal.document.revision.id,
      firstConsumedRevisionId: proposal.document.revision.id,
      agentAccess: "read",
      grantedByUserId: fixture.task.userId,
    });
    const other = await seedSubmittedResult(
      fixture.db,
      otherTask.taskId,
      "Consume the provider observation",
    );
    await fixture.db.insert(resultItems).values({
      id: ulid(),
      projectId: otherTask.projectId,
      attemptId: other.attemptId,
      position: 0,
      registeredType: "provider_observation",
      role: "primary",
      title: proposal.document.title,
      displayMetadata: { observationId: proposal.observationId },
      documentId: proposal.document.id,
      providerObservationId: proposal.observationId,
    });

    const remote = mutableRemote(proposal);
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(remote),
    });
    // The read-back arms intents for the committed revision and observation;
    // the drainer invalidates the other consumer outside that transaction.
    expect(
      await fixture.db
        .select({
          source: resultInputInvalidationIntents.source,
          excludedAttemptId: resultInputInvalidationIntents.excludedAttemptId,
        })
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.documentId, proposal.document.id)),
    ).toEqual(
      expect.arrayContaining([
        { source: "provider_observation", excludedAttemptId: fixture.attemptId },
      ]),
    );
    await drainAllResultInputInvalidationIntents(fixture.db);
    const states = await fixture.db
      .select({ id: resultAttempts.id, state: resultAttempts.state })
      .from(resultAttempts)
      .where(
        and(
          eq(resultAttempts.projectId, fixture.task.projectId),
          eq(resultAttempts.id, fixture.attemptId),
        ),
      );
    const [otherState] = await fixture.db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, other.attemptId));
    expect(states).toEqual([{ id: fixture.attemptId, state: "submitted" }]);
    expect(otherState?.state).toBe("invalidated");
  });

  it("refuses provider finalization when an unrelated frozen document advanced", async () => {
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nProvider-owned confirmation." }),
    });
    const proposal = fixture.proposals[0];
    if (!proposal) throw new Error("provider proposal fixture missing");
    const actor = { projectId: fixture.task.projectId, userId: fixture.task.userId };
    const unrelated = await createDocumentAsHuman(fixture.db, actor, {
      placement: "task",
      taskId: fixture.task.taskId,
      title: "Unrelated frozen document",
      kind: "general",
      body: "Revision one.",
      rationale: "Add a second frozen input.",
    });
    await fixture.db.insert(resultItems).values({
      id: ulid(),
      projectId: fixture.task.projectId,
      attemptId: fixture.attemptId,
      position: 1,
      registeredType: "document_revision",
      role: "supporting",
      title: unrelated.title,
      displayMetadata: { document: unrelated.resultRef },
      documentId: unrelated.id,
      documentRevisionId: unrelated.revision.id,
    });
    await expect(
      acceptResultAttempt(fixture.db, {
        taskId: fixture.task.taskId,
        resultId: fixture.resultId,
        attemptId: fixture.attemptId,
        actor: { kind: "user", id: fixture.task.userId },
        decision: "accept",
        commandId: "accept-provider-with-unrelated-input",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    const [effect] = await claimEffects(fixture.db, {
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!effect) throw new Error("provider application effect missing");
    await fixture.db.transaction((tx) => {
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the nested savepoint intentionally receives the outer transaction handle.
      return saveDocumentAsHuman(tx as unknown as AppDb, actor, {
        documentId: unrelated.id,
        version: unrelated.version,
        title: unrelated.title,
        kind: unrelated.kind,
        body: "Revision two.",
        rationale: "Advance the unrelated input before provider finalization.",
      });
    });

    const remote = mutableRemote(proposal);
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(remote),
    });
    const outcome = await handleResultDocumentApplyEffect(fixture.db, effect);
    expect(outcome.outcome).toBe("retryable");
    if (outcome.outcome !== "retryable") throw new Error("stale provider effect did not retry");
    expect(outcome.error).toMatch(
      /Result inputs changed since submission.*document has a newer revision/i,
    );
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "submitted" }]);
  });

  it("exposes a stable whole-Result plan without performing provider I/O", async () => {
    const fixture = await seedResultFixture({
      count: 2,
      proposal: (index) => ({ body: `## Base ${String(index)}\n\nPlanned ${String(index)}.` }),
    });
    const plan = await preflightProviderResultDocumentApplication(
      fixture.db,
      providerResultInput(fixture),
    );
    expect(plan.handoff).toEqual({
      kind: "leased_result_document_apply",
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      documentDestination: { kind: "global" },
      proposalIds: fixture.proposals.map((proposal) => proposal.proposal.id),
      providerProposalIds: fixture.proposals.map((proposal) => proposal.proposal.id),
      repositoryMergeRequired: false,
    });
  });
  it("keeps the exact publication ref through effect finalization and moves Slack task documents to the Library", async () => {
    const client = createFakeSlackClient();
    setSlackRoutingClientFactory(() => client);
    let nativeRef: Awaited<ReturnType<typeof createDocumentProposal>> | undefined;
    const fixture = await seedResultFixture({
      proposal: () => ({ body: "## Base 1\n\nPublished provider edit." }),
      beforeSubmit: async (db, task) => {
        await seedSlackTaskChannel(db, task, { channel: "CPROVIDERPUB", ts: "1700000000.000001" });
        const session = buildMcpSession(task, "coordinator");
        nativeRef = await createDocumentProposal(
          db,
          session,
          {
            title: "Native published document",
            kind: "general",
            body: "Native content accepted with the provider edit.",
            rationale: "Mix native and provider proposals under publish.",
          },
          documentProposalMutationCommand(session, "create_document", 30),
        );
      },
    });
    const providerProposal = fixture.proposals[0];
    if (!providerProposal) throw new Error("provider proposal fixture missing");
    if (!nativeRef) throw new Error("native proposal ref missing");
    const parsed = parseDocumentTaskRefSource(nativeRef.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("native proposal ref missing");
    const [native] = await fixture.db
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
    if (!native) throw new Error("native proposal missing");
    await fixture.db.insert(resultItems).values({
      id: ulid(),
      projectId: fixture.task.projectId,
      attemptId: fixture.attemptId,
      position: 1,
      registeredType: "document_proposal",
      role: "primary",
      title: native.proposal.title,
      displayMetadata: { document: nativeRef.result_ref },
      documentId: native.document.id,
      documentProposalId: native.proposal.id,
    });
    const choiceInput = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      authenticatedSurface: { kind: "web" as const, actorUserId: fixture.task.userId },
    };
    const [selected] = await prepareResultDocumentPublicationChoices(fixture.db, "slack", {
      ...choiceInput,
      requestNonce: "provider-native-selection",
    });
    const [other] = await prepareResultDocumentPublicationChoices(fixture.db, "slack", {
      ...choiceInput,
      requestNonce: "different-provider-native-selection",
    });
    if (!selected || !other) throw new Error("missing real immutable publication choices");
    const documentPublication = selected.documentPublication;
    const acceptance = {
      taskId: fixture.task.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
      actor: { kind: "user" as const, id: fixture.task.userId },
      decision: "accept" as const,
      commandId: "accept-publish-provider-native",
      documentPublication,
    };

    await expect(acceptResultAttempt(fixture.db, acceptance)).resolves.toMatchObject({
      kind: "document_application_pending",
    });
    // The pending review freezes the exact selection; changing it conflicts
    // before the effect settles.
    await expect(
      acceptResultAttempt(fixture.db, {
        ...acceptance,
        documentPublication: other.documentPublication,
      }),
    ).rejects.toThrow();
    expect(
      await fixture.db
        .select({
          state: resultReviews.state,
          documentPublication: resultReviews.documentPublication,
        })
        .from(resultReviews),
    ).toEqual([{ state: "pending", documentPublication }]);
    expect(await fixture.db.select().from(canvasSyncRequests)).toEqual([]);

    const [claimed] = await claimEffects(fixture.db, {
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!claimed) throw new Error("provider application effect missing");
    expect(claimed.payload).toMatchObject({
      acceptance: { documentPublication, actor: acceptance.actor, commandId: acceptance.commandId },
    });
    const [reserved] = await fixture.db
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
    expect(reserved).toMatchObject({
      consumedCommandId: acceptance.commandId,
      consumedActorUserId: fixture.task.userId,
    });
    expect(reserved?.consumedAt).toBeInstanceOf(Date);
    await fixture.db
      .update(slackCanvasPublishRequests)
      .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 minute'` })
      .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
    const remote = mutableRemote(providerProposal);
    await executeProviderResultDocumentApplication(fixture.db, providerResultInput(fixture), {
      mutateProviderDocument: realMutation(remote),
    });
    await expect(handleResultDocumentApplyEffect(fixture.db, claimed)).resolves.toEqual({
      outcome: "settled",
    });

    expect(
      await fixture.db
        .select({
          state: resultReviews.state,
          documentPublication: resultReviews.documentPublication,
        })
        .from(resultReviews),
    ).toEqual([{ state: "committed", documentPublication }]);
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "accepted" }]);

    // Receipt-confirmed same-kind edit: the provider write is version 2 and
    // the Library move is its own version 3 with a promote changelog row.
    expect(
      await fixture.db
        .select({
          placement: documents.placement,
          taskId: documents.taskId,
          version: documents.version,
        })
        .from(documents)
        .where(eq(documents.id, providerProposal.document.id)),
    ).toEqual([{ placement: "library", taskId: null, version: 3 }]);
    const providerLog = await fixture.db
      .select({
        version: documentChangelog.documentVersion,
        action: documentChangelog.action,
        diff: documentChangelog.diff,
      })
      .from(documentChangelog)
      .where(eq(documentChangelog.documentId, providerProposal.document.id))
      .orderBy(documentChangelog.documentVersion);
    expect(providerLog.at(-1)).toMatchObject({ version: 3, action: "promote" });
    expect(providerLog.at(-1)?.diff).toMatchObject({ placement: { old: "task", new: "library" } });
    expect(providerLog.at(-1)?.diff).not.toHaveProperty("body");
    // The move revision is excluded from the accepting attempt's invalidation.
    await drainAllResultInputInvalidationIntents(fixture.db);
    expect(
      await fixture.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.attemptId)),
    ).toEqual([{ state: "accepted" }]);

    expect(
      await fixture.db
        .select({
          placement: documents.placement,
          taskId: documents.taskId,
          version: documents.version,
        })
        .from(documents)
        .where(eq(documents.id, native.document.id)),
    ).toEqual([{ placement: "library", taskId: null, version: 1 }]);

    const requests = await fixture.db
      .select({
        documentId: canvasSyncRequests.documentId,
        projectId: canvasSyncRequests.projectId,
        hostTaskId: canvasSyncRequests.hostTaskId,
        reason: canvasSyncRequests.reason,
      })
      .from(canvasSyncRequests)
      .where(eq(canvasSyncRequests.reason, "publish"));
    expect(requests).toHaveLength(2);
    expect(requests).toEqual(
      expect.arrayContaining([
        {
          documentId: providerProposal.document.id,
          projectId: fixture.task.projectId,
          hostTaskId: fixture.task.taskId,
          reason: "publish",
        },
        {
          documentId: native.document.id,
          projectId: fixture.task.projectId,
          hostTaskId: fixture.task.taskId,
          reason: "publish",
        },
      ]),
    );
  });
});

describe("goal child provider document staging", () => {
  it("never dispatches providers, creates receipts, or advances global revisions", async () => {
    const f = await seedResultFixture();
    const goalId = await ownProviderFixtureByGoal(f);
    const mutate = vi.fn();
    const execution = await executeProviderResultDocumentApplication(
      f.db,
      {
        ...providerResultInput(f),
        documentDestination: { kind: "goal_stage", goalTaskId: goalId },
      },
      { mutateProviderDocument: mutate },
    );
    expect(execution.plan.providerTargets).toEqual([]);
    expect(execution.confirmations).toEqual([]);
    expect(mutate).not.toHaveBeenCalled();
    const accept = {
      ...providerResultInput(f),
      actor: { kind: "user" as const, id: f.task.userId },
      decision: "accept" as const,
      commandId: "stage-provider-child",
    };
    await acceptResultAttempt(f.db, accept);
    await expect(acceptResultAttempt(f.db, accept)).resolves.toMatchObject({ replayed: true });
    expect(await f.db.select().from(goalDocumentHeads)).toEqual([
      expect.objectContaining({
        goalTaskId: goalId,
        proposalId: f.proposals[0]?.proposal.id,
        generation: 1,
      }),
    ]);
    expect((await f.db.select().from(documentProposals))[0]?.state).toBe("staged");
    expect((await f.db.select().from(documents))[0]).toMatchObject({
      version: 1,
      currentRevisionId: f.proposals[0]?.document.revision.id,
    });
    expect(await f.db.select().from(documentRevisions)).toHaveLength(1);
    expect(await f.db.select().from(integrationActionReceipts)).toEqual([]);
    expect(
      await f.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply")),
    ).toEqual([]);
  });
  it("refuses a frozen child destination after promotion instead of applying globally", async () => {
    const f = await seedResultFixture();
    const goalId = await ownProviderFixtureByGoal(f);
    await f.db
      .update(tasks)
      .set({ goalTaskId: null, parentTaskId: null, relatedTaskId: null })
      .where(eq(tasks.id, f.task.taskId));
    const mutate = vi.fn();
    await expect(
      executeProviderResultDocumentApplication(
        f.db,
        {
          ...providerResultInput(f),
          documentDestination: { kind: "goal_stage", goalTaskId: goalId },
        },
        { mutateProviderDocument: mutate },
      ),
    ).rejects.toThrow("destination changed");
    expect(mutate).not.toHaveBeenCalled();
    expect(await f.db.select().from(documentRevisions)).toHaveLength(1);
  });
});

describe("staged memories in the Result application pipeline", () => {
  async function stage(f: ResultFixture, changed = false) {
    await updateTaskPolicy(f.db, f.task.taskId, {
      deliveryCode: "not_required",
      validationEffort: "off",
    });
    const kindId = ulid(),
      stageId = ulid();
    await f.db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: f.task.projectId, name: "entity", description: "Entities" });
    const [state] = await f.db
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.task.taskId));
    if (!state) throw new Error("state missing");
    const memoryId = changed ? ulid() : null;
    if (memoryId)
      await f.db.insert(memories).values({
        id: memoryId,
        projectId: f.task.projectId,
        seq: 901,
        kindId,
        description: "Base memory",
        content: "current",
        version: 2,
      });
    await f.db.insert(memoryStages).values({
      id: stageId,
      projectId: f.task.projectId,
      ownerTaskId: f.task.taskId,
      cycle: state.cycle,
      seq: 901,
      kindId,
      memoryId,
      op: changed ? "update" : "create",
      baseKind: changed ? "shared" : "none",
      baseVersion: changed ? 1 : null,
      baseDescription: changed ? "Base memory" : null,
      baseContent: changed ? "base" : null,
      baseKindId: changed ? kindId : null,
      baseVisibility: changed ? 7 : null,
      description: "Base memory",
      content: "proposed",
    });
    return stageId;
  }
  function acceptance(f: ResultFixture) {
    return {
      taskId: f.task.taskId,
      resultId: f.resultId,
      attemptId: f.attemptId,
      actor: { kind: "user" as const, id: f.task.userId },
      decision: "accept" as const,
      commandId: "accept-memory-result",
    };
  }
  it("hands off memory-only work, freezes the manifest and closes only after publication", async () => {
    const f = await seedResultFixture({ count: 0 });
    const stageId = await stage(f);
    const admitted = await acceptResultAttempt(f.db, acceptance(f));
    expect(admitted).toMatchObject({ kind: "document_application_pending" });
    expect(await hasActiveTaskApplication(f.db, f.task.taskId)).toBe(true);
    expect(await f.db.select().from(memories)).toEqual([]);
    const [effect] = await claimEffects(f.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("application missing");
    expect(effect.payload).toMatchObject({
      memory: {
        ownerTaskId: f.task.taskId,
        destination: "shared",
        manifest: [{ stageId, revision: 1 }],
      },
    });
    await expect(handleResultDocumentApplyEffect(f.db, effect)).resolves.toEqual({
      outcome: "settled",
    });
    expect(
      (await f.db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
    ).toMatchObject({ status: "applied", revision: 2 });
    expect(
      (await f.db.select().from(taskStates).where(eq(taskStates.taskId, f.task.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "success" });
    expect((await f.db.select().from(memories))[0]).toMatchObject({
      seq: 901,
      content: "proposed",
    });
  });
  it("records one fenced conflict and notice before provider documents run", async () => {
    const f = await seedResultFixture();
    const stageId = await stage(f, true);
    const materialize = vi
      .spyOn(memoryMaterialization, "armMemoryConflictMaterialize")
      .mockResolvedValue(undefined);
    await acceptResultAttempt(f.db, acceptance(f));
    const [effect] = await claimEffects(f.db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("application missing");
    await expect(handleResultDocumentApplyEffect(f.db, effect)).resolves.toEqual({
      outcome: "settled",
    });
    expect(
      (await f.db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
    ).toMatchObject({ status: "conflict", revision: 2 });
    expect(
      (await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attemptId)))[0]
        ?.state,
    ).toBe("changes_requested");
    expect(await f.db.select().from(integrationActionReceipts)).toEqual([]);
    expect(materialize).toHaveBeenCalledTimes(1);
    expect(
      await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.task.taskId)),
    ).toHaveLength(1);
    await expect(assertNoMemoryConflicts(f.db, f.task.taskId)).rejects.toThrow(/memory:\/\/901/);
  });
  it.each([false, true])(
    "keeps memories first and recovers a losing child effect against the exact goal tip (recorded=%s)",
    async (recorded) => {
      const f = await seedResultFixture();
      const goalId = await ownProviderFixtureByGoal(f);
      const stageId = await stage(f);
      await acceptResultAttempt(f.db, acceptance(f));
      const [effect] = await claimEffects(f.db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect) throw new Error("effect missing");
      expect(effect.payload).toMatchObject({
        documentDestination: { kind: "goal_stage", goalTaskId: goalId },
        providerProposalIds: [],
      });
      expect(await f.db.select().from(goalDocumentHeads)).toEqual([]);
      const loser = f.proposals[0];
      if (!loser) throw new Error("proposal missing");
      const [source] = await f.db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.id, loser.proposal.id));
      if (!source) throw new Error("proposal row missing");
      const winnerId = ulid();
      await f.db.insert(documentProposals).values({
        ...source,
        id: winnerId,
        number: source.number + 1,
        taskId: goalId,
        rootProposalId: winnerId,
        canonicalMarkdown: "goal winner",
        contentHash: "winner",
      });
      const goal = await resolveDocumentGoalContext(f.db, f.task.taskId);
      if (!goal) throw new Error("goal missing");
      await f.db.transaction((tx) =>
        stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [winnerId] }),
      );
      if (recorded) {
        await runResultMemoryApplication(
          f.db,
          effect,
          effect.payload as ResultProviderDocumentApplicationEffectPayload,
        );
        let conflict: ResultDocumentProposalConflictError | undefined;
        try {
          await executeProviderResultDocumentApplication(f.db, {
            ...providerResultInput(f),
            documentDestination: { kind: "goal_stage", goalTaskId: goalId },
          });
        } catch (error) {
          if (!(error instanceof ResultDocumentProposalConflictError)) throw error;
          conflict = error;
        }
        if (!conflict) throw new Error("goal conflict missing");
        await recordResultDocumentProposalConflict(f.db, conflict);
        expect(
          (await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attemptId)))[0]
            ?.state,
        ).toBe("submitted");
      }
      await expect(handleResultDocumentApplyEffect(f.db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect(
        (await f.db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0]?.status,
      ).toBe("applied");
      expect(
        (await f.db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attemptId)))[0]
          ?.state,
      ).toBe("changes_requested");
      expect(
        (
          await f.db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, loser.proposal.id))
        )[0]?.state,
      ).toBe("conflicted");
      expect((await f.db.select().from(goalDocumentHeads))[0]).toMatchObject({
        proposalId: winnerId,
        generation: 1,
      });
      expect(
        (
          await f.db.select().from(resultReviews).where(eq(resultReviews.attemptId, f.attemptId))
        ).some((review) =>
          review.feedback?.includes(
            formatDocumentProposalRef(f.task.projectSlug, 1, source.number + 1, 1),
          ),
        ),
      ).toBe(true);
      expect(await f.db.select().from(integrationActionReceipts)).toEqual([]);
      expect(await f.db.select().from(documentRevisions)).toHaveLength(1);
      await expect(handleResultDocumentApplyEffect(f.db, effect)).resolves.toEqual({
        outcome: "lost_lease",
      });
    },
  );
});

describe("goal document provider publication authority", () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    "uses the goal actor/cycle and exact manifest receipt across retries (retained=%s, repair=%s)",
    async (retained, repair) => {
      const f = await seedResultFixture({
        extraKinds: retained ? ["policy"] : [],
        proposal: () => ({
          body: "## Base 1\n\nGoal publication.",
          ...(retained ? { kind: "policy" } : {}),
        }),
      });
      const goalId = await ownProviderFixtureByGoal(f);
      const proposal = f.proposals[0];
      if (!proposal) throw new Error("proposal missing");
      await f.db
        .update(documentProposals)
        .set({ taskCycle: 7 })
        .where(eq(documentProposals.id, proposal.proposal.id));
      const goal = await resolveDocumentGoalContext(f.db, f.task.taskId);
      if (!goal) throw new Error("goal missing");
      await f.db.transaction((tx) =>
        stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposal.proposal.id] }),
      );
      const [goalie] = await f.db
        .insert(agents)
        .values({
          taskId: goalId,
          roleId: f.task.coordinatorRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "",
          wireName: "coordinator",
        })
        .returning();
      if (!goalie) throw new Error("goal actor missing");
      await installLegacyTaskStatusPreset(f.db, goalId, "running");
      const submitted = await seedSubmittedResult(f.db, goalId, "Publish goal heads");
      const remote = mutableRemote(proposal);
      let selectedProposalId = proposal.proposal.id;
      if (repair) {
        remote.replaceBody("Original", "Global edit");
        await pullEditableSlackCanvas(
          f.db,
          {
            projectId: f.documentOwner.projectId,
            documentId: proposal.document.id,
            actor: { kind: "system" },
            force: true,
          },
          { readDocument: (input) => remote.read(input) },
        );
        const [current] = await f.db
          .select()
          .from(documents)
          .where(eq(documents.id, proposal.document.id));
        const [head] = await f.db.select().from(goalDocumentHeads);
        if (!current?.currentRevisionId || !head) throw new Error("repair source missing");
        const error = new GoalDocumentPublicationConflictError({
          taskId: goalId,
          ...submitted,
          entry: {
            goalTaskId: goalId,
            headId: head.id,
            documentId: head.documentId,
            proposalId: head.proposalId,
            generation: head.generation,
          },
          currentRevisionId: current.currentRevisionId,
        });
        const refs = await describeGoalDocumentPublicationRepair(f.db, error);
        if (!refs) throw new Error("repair refs missing");
        await f.db.transaction((tx) =>
          recordGoalDocumentPublicationRepairInTransaction(tx, error, refs),
        );
        selectedProposalId = ulid();
        await f.db.insert(documentProposals).values({
          ...proposal.proposal,
          id: selectedProposalId,
          number: 2,
          taskId: goalId,
          taskCycle: 1,
          createdByAgentId: goalie.id,
          rootProposalId: selectedProposalId,
          baseRevisionId: current.currentRevisionId,
          baseProposalId: head.proposalId,
          canonicalMarkdown: "## Base 1\n\nGlobal edit plus goal publication.",
          contentHash: "merged-goal-repair",
        });
        await f.db.insert(resultItems).values({
          id: ulid(),
          projectId: f.task.projectId,
          attemptId: submitted.attemptId,
          position: 0,
          registeredType: "document_proposal",
          role: "primary",
          title: proposal.proposal.title,
          displayMetadata: {},
          documentId: proposal.document.id,
          documentProposalId: selectedProposalId,
        });
      }
      if (retained) {
        await f.db
          .update(documentProposals)
          .set({ taskId: null, createdByAgentId: null })
          .where(eq(documentProposals.id, proposal.proposal.id));
        await f.db
          .update(documents)
          .set({ taskId: null, sourceTaskId: null, placement: "library" })
          .where(eq(documents.id, proposal.document.id));
      }
      await f.db.insert(resultReviews).values({
        id: ulid(),
        projectId: f.task.projectId,
        taskId: goalId,
        ...submitted,
        decision: "accept",
        actorUserId: f.task.userId,
        ingress: "browser",
        commandId: "publish-goal-heads",
        requestHash: "f".repeat(64),
        actionRevision: 1,
        state: "pending",
      });
      await f.db.transaction((tx) =>
        prepareProviderResultDocumentApplicationInTransaction(tx, {
          projectId: f.task.projectId,
          taskId: goalId,
          ...submitted,
          eventSource: "user",
          eventAgentId: null,
          acceptance: {
            taskId: goalId,
            ...submitted,
            actor: { kind: "user", id: f.task.userId },
            decision: "accept",
            commandId: "publish-goal-heads",
          },
          acceptanceRequestHash: "f".repeat(64),
        }),
      );
      const [effect] = await claimEffects(f.db, { kinds: ["result_document_apply"], limit: 1 });
      if (!effect?.leaseToken) throw new Error("goal publication effect missing");
      const frozen = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload);
      expect(frozen.goalDocumentActor).toEqual({
        agentId: goalie.id,
        cycle: 1,
        acceptingUserId: f.task.userId,
      });
      expect(frozen.proposalIds).toEqual([selectedProposalId]);
      if (!repair)
        expect(
          await f.db
            .select()
            .from(resultItems)
            .where(eq(resultItems.attemptId, submitted.attemptId)),
        ).toEqual([]);
      const input = {
        taskId: goalId,
        ...submitted,
        goalDocumentManifest: frozen.goalDocumentManifest,
        goalDocumentActor: frozen.goalDocumentActor,
        resultDocumentEffectLease: {
          effectId: effect.id,
          leaseToken: effect.leaseToken,
          projectId: f.task.projectId,
          taskId: goalId,
          ...submitted,
        },
      };
      const first = await executeProviderResultDocumentApplication(f.db, input, {
        mutateProviderDocument: realMutation(remote),
      });
      const writes = remote.mutationCount;
      const replay = await executeProviderResultDocumentApplication(f.db, input, {
        mutateProviderDocument: realMutation(remote),
      });
      expect(remote.mutationCount).toBe(writes);
      expect(replay.confirmations).toEqual(first.confirmations);
      const [receipt] = await f.db.select().from(integrationActionReceipts);
      const entry = frozen.goalDocumentManifest?.[0];
      expect(receipt).toMatchObject({
        taskId: goalId,
        taskCycle: 1,
        authorizingAgentId: goalie.id,
        idempotencyKey: `result-goal-document-apply:${submitted.attemptId}:${entry?.headId}:1`,
      });
      const published = await f.db.transaction((tx) =>
        applyResultDocumentProposalsInTransaction(
          tx,
          {
            taskId: goalId,
            ...submitted,
            decidedByUserId: f.task.userId,
            eventSource: "user",
            eventAgentId: null,
          },
          {
            providerConfirmations: replay.confirmations,
            goalDocumentManifest: frozen.goalDocumentManifest,
            goalDocumentActor: frozen.goalDocumentActor,
          },
        ),
      );
      expect(published.kind).toBe("applied");
      expect((await f.db.select().from(goalDocumentHeads))[0]?.state).toBe("published");
      const revisions = await f.db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, proposal.document.id))
        .orderBy(documentRevisions.version);
      if (!repair)
        expect(revisions.at(-1)?.rationale).toContain(`source task: #${String(f.task.taskNumber)}`);
      if (repair)
        expect(
          await f.db
            .select()
            .from(events)
            .where(eq(events.eventType, "GoalDocumentPublicationRepairSettled")),
        ).toHaveLength(1);
      expect(revisions.at(-1)?.rationale).toContain("Proposal author: coordinator");
      expect(
        (
          await f.db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, proposal.proposal.id))
        )[0],
      ).toMatchObject({
        state: "applied",
        taskCycle: 7,
        taskId: retained ? null : f.task.taskId,
        createdByAgentWireName: "coordinator",
      });
    },
  );
});
