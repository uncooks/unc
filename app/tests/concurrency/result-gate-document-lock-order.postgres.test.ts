import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { recoverExpiredEffectLeases } from "@/server/task-state/effects/recovery";
import { deadlockCount } from "../helpers/postgres-lock-probes";
import { prepareNormalWorkProjectParticipants } from "@/server/db/normal-work-authority";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  documentBindings,
  documentProposals,
  documents,
  resultAttempts,
  tasks,
  taskEffects,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { assertMemberMergeAcceptanceGates } from "@/server/engine/results/acceptance-gates";
import {
  frozenResultInputBindingIds,
  loadFrozenResultItems,
} from "@/server/engine/results/invalidation";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import {
  confirmProviderDocumentObservation,
  createDocumentAsHuman,
  deleteDocumentAsHuman,
  promoteDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import { handleResultDocumentApplyEffect } from "@/server/engine/results/provider-document-application";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { lockProviderBindingContext } from "@/server/integrations/access";
import {
  bindProviderDocument,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import { ownedBindingId } from "@/server/integrations/provider-sync-storage";
import { markCanvasBindingDirty } from "@/server/integrations/slack/canvas-binding-state";

import { killEffect } from "@/server/task-state/effects/lease";
import { claimEffects } from "@/server/task-state/effects/claim";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";

type Submitted = Awaited<ReturnType<typeof commitResultSubmission>>;

function expectNoDeadlock(result: PromiseRejectedResult | { status: "fulfilled" }): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
}

/**
 * Result submission and acceptance hold the task before their frozen inputs.
 * For proposals on a Canvas-bound document, the input order is binding then
 * document. Deletion and provider commits use the same binding/document order.
 *
 * Each test uses a third transaction to park one contender at the second row.
 * The blocker graph therefore proves which earlier row each contender holds.
 */
describePostgres("Result gate vs Canvas document writers", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let gate: PostgresSession;
  let writer: PostgresSession;
  let taskNumber = 31_700;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "result-gate-document-lock-order",
      schema: { kind: "app" },
    });
    [seed, holder, gate, writer] = await Promise.all([
      env.session("result gate seeder"),
      env.session("barrier holder"),
      env.session("Result gate"),
      env.session("document writer"),
    ]);
  }, 180_000);

  afterAll(async () => {
    await holder.query("ROLLBACK").catch(() => undefined);
    await env.destroy();
  });

  async function requiredSlackTask(_slug: string) {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `gate-${String(taskNumber)}`,
    });
    const slack = await seedSlackIntegration(seed.db, scaffold, {
      integration: { externalWorkspaceId: `T_${String(taskNumber)}` },
    });
    await bindTaskToSlackConversation(seed.db, scaffold, slack.binding);
    await updateTaskPolicy(seed.db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const session = buildMcpSession(scaffold, "coordinator", {
      isSlackTask: true,
      taskDeliveryCode: "not_required",
    });
    return { scaffold, slack, session };
  }

  async function nativeProposalFixture(slug: string, placement: "task" | "library" = "task") {
    const task = await requiredSlackTask(slug);
    const actor = { projectId: task.scaffold.projectId, userId: task.scaffold.userId };
    const created = await createDocumentAsHuman(seed.db, actor, {
      placement: "task",
      taskId: task.scaffold.taskId,
      title: "Canvas Result gate",
      kind: "canvas",
      body: "Revision one.",
      rationale: "Create the lock-order target.",
    });
    await runCanvasSyncDrainLane(seed.db);
    const document =
      placement === "library"
        ? await promoteDocumentAsHuman(seed.db, actor, {
            documentId: created.id,
            version: created.version,
            rationale: "Keep the Canvas in the Library.",
          })
        : created;
    if (placement === "library") {
      await grantDocumentAttachmentAsHuman(seed.db, actor, {
        documentId: document.id,
        taskId: task.scaffold.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
    }
    await markCanvasBindingDirty(seed.db, {
      projectId: task.scaffold.projectId,
      documentId: document.id,
    });
    const bindingId = ownedBindingId(document.id, 1);
    const [binding] = await seed.db
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(eq(documentBindings.id, bindingId));
    if (!binding) throw new Error("Canvas binding fixture missing");
    const proposal = await updateDocumentProposal(
      seed.db,
      task.session,
      {
        ref: document.resultRef,
        body: "Revision two from the Result proposal.",
        rationale: "Exercise Result proposal preflight.",
      },
      documentProposalMutationCommand(task.session, "update_document", ulid()),
    );
    return { ...task, actor, document, bindingId, proposalRef: proposal.result_ref };
  }

  async function submitProposal(scaffold: ScaffoldResult, proposalRef: string): Promise<Submitted> {
    return commitResultSubmission(gate.db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `result-gate-${ulid()}`,
        summary: "Apply the Canvas document proposal.",
        include: [proposalRef],
      },
      repository: null,
    });
  }

  function acceptProposal(scaffold: ScaffoldResult, submitted: Submitted) {
    return acceptResultAttempt(gate.db, {
      taskId: scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: scaffold.userId },
      decision: "accept",
      commandId: `accept-result-${ulid()}`,
    });
  }

  async function attemptState(attemptId: string) {
    const [attempt] = await seed.db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    return attempt?.state;
  }

  async function holdDocument(documentId: string): Promise<void> {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [documentId]);
  }

  async function holdBinding(bindingId: string): Promise<void> {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM document_bindings WHERE id = $1 FOR UPDATE", [bindingId]);
  }

  it("member admission rejects a binding attached after discovery before locking its input rows", async () => {
    const fixture = await nativeProposalFixture("member-merge-discovery");
    const submitted = await submitProposal(fixture.scaffold, fixture.proposalRef);
    const [existing] = await seed.db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.id, fixture.bindingId));
    if (!existing) throw new Error("expected an attached Result input");
    const lateBindingId = `result-gate-late-${ulid()}`;
    try {
      await gate.db.transaction(async (tx) => {
        const frozenItems = await loadFrozenResultItems(tx, submitted.attemptId);
        const bindingIds = new Set(await frozenResultInputBindingIds(tx, frozenItems));
        expect(bindingIds).toEqual(new Set([fixture.bindingId]));
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, fixture.scaffold.taskId))
          .for(TASK_ROW_LOCK);
        const [attempt] = await tx
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId))
          .for(TASK_ROW_LOCK);
        if (!attempt) throw new Error("submitted attempt is missing");
        await writer.db.insert(documentBindings).values({
          ...existing,
          id: lateBindingId,
          integrationEntityId: null,
          currentObservationId: null,
          state: "provisioning",
          origin: "imported",
        });
        await holdBinding(lateBindingId);
        await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
        await expect(
          assertMemberMergeAcceptanceGates(tx, attempt, { frozenItems, bindingIds }),
        ).rejects.toThrow("gained an input binding while its merge was being locked");
      });
    } finally {
      await holder.query("ROLLBACK");
    }
    expect(await attemptState(submitted.attemptId)).toBe("submitted");
  });

  it.each(["gate-first", "deletion-first"] as const)(
    "serializes proposal submission and Canvas document deletion when %s",
    async (order) => {
      const fixture = await nativeProposalFixture(`submit-delete-${order}`, "library");
      await holdDocument(fixture.document.id);
      let submission: ReturnType<typeof submitProposal>;
      let deletion: ReturnType<typeof deleteDocumentAsHuman>;
      let holderOpen = true;
      if (order === "gate-first") {
        submission = submitProposal(fixture.scaffold, fixture.proposalRef);
        expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
        deletion = deleteDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          rationale: "Race Result submission.",
        });
        expect(await env.waitUntilBlocked(writer)).toContain(gate.pid);
      } else {
        deletion = deleteDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          rationale: "Race Result submission.",
        });
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        submission = submitProposal(fixture.scaffold, fixture.proposalRef);
        expect(await env.waitUntilBlocked(gate)).toContain(writer.pid);
      }

      try {
        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([submission, deletion]);
        for (const outcome of settled) expectNoDeadlock(outcome);
        if (settled[0].status !== "fulfilled") throw settled[0].reason;
        expect(settled[1]).toMatchObject({ status: "fulfilled", value: { released: true } });
        expect(await attemptState(settled[0].value.attemptId)).toBe("submitted");
        const [document] = await seed.db
          .select({
            id: documents.id,
            version: documents.version,
            retained: documents.retentionState,
          })
          .from(documents)
          .where(eq(documents.id, fixture.document.id));
        expect(document).toEqual({
          id: fixture.document.id,
          version: fixture.document.version,
          retained: "released",
        });
        expect(
          await seed.db
            .select({ documentId: documentBindings.documentId })
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId)),
        ).toEqual([{ documentId: fixture.document.id }]);
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.allSettled([submission, deletion]);
      }
    },
    30_000,
  );

  it.each(["gate-first", "deletion-first"] as const)(
    "serializes proposal acceptance and Canvas document deletion when %s",
    async (order) => {
      const fixture = await nativeProposalFixture(`accept-delete-${order}`, "library");
      const submitted = await commitResultSubmission(seed.db, {
        taskId: fixture.scaffold.taskId,
        projectId: fixture.scaffold.projectId,
        coordinatorAgentId: fixture.scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: `accept-delete-submit-${ulid()}`,
          summary: "Submit the Canvas proposal before the deletion race.",
          include: [fixture.proposalRef],
        },
        repository: null,
      });
      await holdDocument(fixture.document.id);
      let acceptance: ReturnType<typeof acceptProposal>;
      let deletion: ReturnType<typeof deleteDocumentAsHuman>;
      let holderOpen = true;
      if (order === "gate-first") {
        acceptance = acceptProposal(fixture.scaffold, submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
        deletion = deleteDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          rationale: "Race Result acceptance.",
        });
        expect(await env.waitUntilBlocked(writer)).toContain(gate.pid);
      } else {
        deletion = deleteDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          rationale: "Race Result acceptance.",
        });
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        acceptance = acceptProposal(fixture.scaffold, submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(writer.pid);
      }

      try {
        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([acceptance, deletion]);
        for (const outcome of settled) expectNoDeadlock(outcome);
        if (settled[0].status !== "fulfilled") throw settled[0].reason;
        if (order === "gate-first") {
          const outcome = settled[1];
          if (outcome.status !== "rejected") throw new Error("Expected stale-version refusal");
          expect(outcome.reason instanceof Error ? outcome.reason.message : null).toMatch(
            /^conflict: document .* moved from version/,
          );
        } else {
          expect(settled[1]).toMatchObject({ status: "fulfilled", value: { released: true } });
        }
        expect(await attemptState(submitted.attemptId)).toBe("accepted");
        const [document] = await seed.db
          .select({ version: documents.version, retained: documents.retentionState })
          .from(documents)
          .where(eq(documents.id, fixture.document.id));
        expect(document).toEqual({
          version: fixture.document.version + 1,
          retained: order === "gate-first" ? "ordinary" : "released",
        });
        expect(
          await seed.db
            .select({ documentId: documentBindings.documentId })
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId)),
        ).toEqual([{ documentId: fixture.document.id }]);
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.allSettled([acceptance, deletion]);
      }
    },
    30_000,
  );

  it.each(["gate-first", "binding-first", "write-first"] as const)(
    "serializes native proposal preflight and a human save when %s",
    async (order) => {
      const fixture = await nativeProposalFixture(`accept-save-${order}`);
      const submitted = await commitResultSubmission(seed.db, {
        taskId: fixture.scaffold.taskId,
        projectId: fixture.scaffold.projectId,
        coordinatorAgentId: fixture.scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: `accept-save-submit-${ulid()}`,
          summary: "Submit the proposal before the human save race.",
          include: [fixture.proposalRef],
        },
        repository: null,
      });
      const beforeDeadlocks = await deadlockCount(env, [gate, writer]);
      let acceptance: ReturnType<typeof acceptProposal>;
      let saving: ReturnType<typeof saveDocumentAsHuman>;
      let holderOpen = true;
      if (order === "gate-first") {
        await holdDocument(fixture.document.id);
        acceptance = acceptProposal(fixture.scaffold, submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
        saving = saveDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          title: fixture.document.title,
          kind: fixture.document.kind,
          body: "Revision two from a human.",
          rationale: "Race Result proposal application.",
        });
        expect(await env.waitUntilBlocked(writer)).not.toHaveLength(0);
      } else if (order === "binding-first") {
        await holdBinding(fixture.bindingId);
        acceptance = acceptProposal(fixture.scaffold, submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
        saving = saveDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          title: fixture.document.title,
          kind: fixture.document.kind,
          body: "Revision two from a human.",
          rationale: "Race Result proposal application.",
        });
        // Task ownership precedes document writes, even while acceptance waits at a binding.
        expect(await env.waitUntilBlocked(writer)).toContain(gate.pid);
        const [saved] = await seed.db
          .select({ version: documents.version })
          .from(documents)
          .where(eq(documents.id, fixture.document.id));
        expect(saved?.version).toBe(fixture.document.version);
      } else {
        await holdDocument(fixture.document.id);
        saving = saveDocumentAsHuman(writer.db, fixture.actor, {
          documentId: fixture.document.id,
          version: fixture.document.version,
          title: fixture.document.title,
          kind: fixture.document.kind,
          body: "Revision two from a human.",
          rationale: "Hold the writer task before Result acceptance.",
        });
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        acceptance = acceptProposal(fixture.scaffold, submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(writer.pid);
      }

      try {
        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([acceptance, saving]);
        for (const outcome of settled) expectNoDeadlock(outcome);
        if (order !== "write-first") {
          expect(settled[0].status).toBe("fulfilled");
          expect(settled[1].status).toBe("rejected");
          expect(await attemptState(submitted.attemptId)).toBe("accepted");
        } else {
          expect(settled[1].status).toBe("fulfilled");
          if (settled[0].status !== "rejected") throw new Error("acceptance applied a stale base");
          expect(String(settled[0].reason)).toContain(
            "document proposal base is no longer current",
          );
          expect(await attemptState(submitted.attemptId)).not.toBe("accepted");
        }
        expect(await deadlockCount(env, [gate, writer])).toBe(beforeDeadlocks);
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.allSettled([acceptance, saving]);
      }
    },
    30_000,
  );

  async function providerProposalFixture(slug: string) {
    const task = await requiredSlackTask(slug);
    const actor = { projectId: task.scaffold.projectId, userId: task.scaffold.userId };
    const original = await createDocumentAsHuman(seed.db, actor, {
      placement: "task",
      taskId: task.scaffold.taskId,
      title: "Provider Result gate",
      kind: "canvas",
      body: "Provider revision one.",
      rationale: "Create the provider lock-order target.",
    });
    const bindingId = `document_binding_result_gate_${ulid().toLowerCase()}`;
    await seed.db.transaction(async (tx) => {
      await prepareNormalWorkProjectParticipants(
        tx,
        [task.scaffold.projectId],
        [task.scaffold.accountId],
      );
      const context = await lockProviderBindingContext(tx, {
        accountIntegrationId: task.slack.integration.id,
        bindingId: task.slack.binding.id,
        projectId: task.scaffold.projectId,
        provider: "slack",
        lifecycleRevision: task.slack.integration.lifecycleRevision,
        accessRevision: task.slack.integration.accessRevision,
        bindingRevision: task.slack.binding.bindingRevision,
        actorUserId: task.scaffold.userId,
      });
      if (!context) throw new Error("provider context fixture missing");
      const entity = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: `F_RESULT_GATE_${String(taskNumber)}`,
        cachedDisplayName: original.title,
      });
      await bindProviderDocument(tx, context, {
        bindingId,
        documentId: original.id,
        entityId: entity.id,
        creationProvenance: "result_gate_test",
        createdByUserId: task.scaffold.userId,
      });
    });
    const baseline = await confirmProviderDocumentObservation(seed.db, {
      projectId: task.scaffold.projectId,
      documentId: original.id,
      bindingId,
      expectedDocumentVersion: original.version,
      expectedLifecycleRevision: task.slack.integration.lifecycleRevision,
      expectedBindingRevision: task.slack.binding.bindingRevision,
      title: original.title,
      markdown: "Provider revision two.",
      rationale: "Seed the current provider observation.",
      cause: "result_gate_test",
      observedAt: new Date(),
    });
    const proposal = await updateDocumentProposal(
      seed.db,
      task.session,
      {
        ref: baseline.document.resultRef,
        body: "Provider revision three from the Result proposal.",
        rationale: "Exercise provider proposal preflight.",
      },
      documentProposalMutationCommand(task.session, "update_document", ulid()),
    );
    const submitted = await commitResultSubmission(seed.db, {
      taskId: task.scaffold.taskId,
      projectId: task.scaffold.projectId,
      coordinatorAgentId: task.scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `provider-race-submit-${ulid()}`,
        summary: "Submit the provider-backed proposal.",
        include: [proposal.result_ref],
      },
      repository: null,
    });
    return { ...task, actor, document: baseline.document, bindingId, submitted };
  }

  it.each(["gate-first", "write-first"] as const)(
    "serializes provider proposal preflight and a provider pull commit when %s",
    async (order) => {
      const fixture = await providerProposalFixture(`accept-provider-${order}`);
      const providerWrite = () =>
        confirmProviderDocumentObservation(writer.db, {
          projectId: fixture.scaffold.projectId,
          documentId: fixture.document.id,
          bindingId: fixture.bindingId,
          expectedDocumentVersion: fixture.document.version,
          expectedLifecycleRevision: fixture.slack.integration.lifecycleRevision,
          expectedBindingRevision: fixture.slack.binding.bindingRevision,
          title: fixture.document.title,
          markdown: "Provider revision three from a concurrent pull.",
          rationale: "Race Result proposal preflight.",
          cause: "result_gate_race",
          observedAt: new Date(),
        });
      await holdDocument(fixture.document.id);
      let acceptance: ReturnType<typeof acceptProposal>;
      let writing: ReturnType<typeof providerWrite>;
      let holderOpen = true;
      if (order === "gate-first") {
        acceptance = acceptProposal(fixture.scaffold, fixture.submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
        writing = providerWrite();
        expect(await env.waitUntilBlocked(writer)).toContain(gate.pid);
      } else {
        writing = providerWrite();
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        acceptance = acceptProposal(fixture.scaffold, fixture.submitted);
        expect(await env.waitUntilBlocked(gate)).toContain(writer.pid);
      }

      try {
        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([acceptance, writing]);
        for (const outcome of settled) expectNoDeadlock(outcome);
        if (order === "gate-first") {
          expect(settled[0]).toMatchObject({
            status: "fulfilled",
            value: { kind: "document_application_pending" },
          });
          if (settled[0].status !== "fulfilled" || !("kind" in settled[0].value)) {
            throw new Error("provider application effect missing");
          }
          const [effect] = await claimEffects(seed.db, {
            kinds: ["result_document_apply"],
            effectIds: [settled[0].value.effectId],
            limit: 1,
          });
          if (!effect) throw new Error("provider application effect was not claimable");
          await expect(handleResultDocumentApplyEffect(seed.db, effect)).resolves.toMatchObject({
            outcome: "retryable",
          });
          await expect(handleResultDocumentApplyEffect(seed.db, effect)).resolves.toEqual({
            outcome: "settled",
          });
          const [proposal] = await seed.db
            .select({ state: documentProposals.state })
            .from(documentProposals)
            .where(eq(documentProposals.taskId, fixture.scaffold.taskId));
          expect(proposal?.state).toBe("conflicted");
        } else {
          expect(settled[0].status).toBe("rejected");
          expect(await attemptState(fixture.submitted.attemptId)).toBe("changes_requested");
        }
        if (settled[1].status !== "fulfilled") throw settled[1].reason;
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.allSettled([acceptance, writing]);
      }
    },
    30_000,
  );

  it("admits exactly one new document generation after an unstarted owner dies", async () => {
    const fixture = await providerProposalFixture("generation-race");
    const first = await acceptProposal(fixture.scaffold, fixture.submitted);
    if (!("kind" in first)) throw new Error("Document application was not armed");
    const [claimed] = await claimEffects(seed.db, {
      kinds: ["result_document_apply"],
      effectIds: [first.effectId],
      limit: 1,
    });
    if (!claimed) throw new Error("Document application was not claimable");
    await killEffect(
      seed.db,
      { id: claimed.id, leaseToken: claimed.leaseToken },
      "owner died before execution",
    );

    const input = {
      taskId: fixture.scaffold.taskId,
      resultId: fixture.submitted.resultId,
      attemptId: fixture.submitted.attemptId,
      actor: { kind: "user" as const, id: fixture.scaffold.userId },
      decision: "accept" as const,
    };
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.scaffold.taskId]);
    const firstCommandId = `generation-race-${ulid()}`;
    const secondCommandId = `generation-race-${ulid()}`;
    const accepting = acceptResultAttempt(gate.db, { ...input, commandId: firstCommandId });
    expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
    const competing = acceptResultAttempt(writer.db, { ...input, commandId: secondCommandId });
    const settled = Promise.allSettled([accepting, competing]);
    try {
      expect(await env.waitUntilBlocked(writer)).toContain(gate.pid);
      await holder.query("COMMIT");
      const outcomes = await settled;
      outcomes.forEach(expectNoDeadlock);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
      const generations = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, fixture.scaffold.taskId),
            eq(taskEffects.effectKind, "result_document_apply"),
            eq(taskEffects.target, fixture.submitted.attemptId),
          ),
        );
      expect(generations).toHaveLength(2);
      expect(generations.find((effect) => effect.id === first.effectId)).toMatchObject({
        state: "dead",
        resultDocumentGeneration: 1,
        resultDocumentExecutionState: "released",
      });
      const live = generations.filter(
        (effect) => effect.resultDocumentExecutionState !== "released",
      );
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        resultDocumentGeneration: 2,
        resultDocumentExecutionState: "not_started",
      });
      const liveEffect = live[0];
      if (!liveEffect) throw new Error("New generation missing");
      const commandId = outcomes[0].status === "fulfilled" ? firstCommandId : secondCommandId;
      await expect(acceptResultAttempt(seed.db, { ...input, commandId })).resolves.toMatchObject({
        kind: "document_application_pending",
        effectId: liveEffect.id,
      });
    } finally {
      await holder.query("ROLLBACK");
      await settled;
    }
  }, 30_000);

  it("a sweep passes over a legacy recovery click without changing generation or dispatch history", async () => {
    const fixture = await providerProposalFixture("legacy-recovery-race");
    const first = await acceptProposal(fixture.scaffold, fixture.submitted);
    if (!("kind" in first)) throw new Error("application missing");
    const dispatchedAt = new Date("2026-01-01T00:00:00Z");
    await seed.db
      .update(taskEffects)
      .set({
        state: "dead",
        resultDocumentExecutionState: null,
        resultDocumentGeneration: null,
        resultDocumentReviewId: null,
        dispatchedAt,
        ambiguousAt: dispatchedAt,
        retryGaveUpAt: dispatchedAt,
        lastError: "legacy compensated owner",
      })
      .where(eq(taskEffects.id, first.effectId));
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.scaffold.taskId]);
    const input = {
      taskId: fixture.scaffold.taskId,
      resultId: fixture.submitted.resultId,
      attemptId: fixture.submitted.attemptId,
      actor: { kind: "user" as const, id: fixture.scaffold.userId },
      decision: "accept" as const,
      commandId: "legacy-recovery-race-click",
    };
    const click = acceptResultAttempt(gate.db, input);
    const clickOutcome = click.catch((error: Error) => error);
    expect(await env.waitUntilBlocked(gate)).toContain(holder.pid);
    try {
      expect((await recoverExpiredEffectLeases(writer.db)).rearmed).toBe(0);
      await holder.query("COMMIT");
      expect(await clickOutcome).toMatchObject({
        refusalCode: "document_application_recovering",
        retryable: true,
      });
      const effects = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, fixture.scaffold.taskId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        );
      expect(effects).toHaveLength(1);
      expect(effects[0]).toMatchObject({
        id: first.effectId,
        state: "pending",
        resultDocumentGeneration: null,
        resultDocumentExecutionState: null,
        dispatchedAt,
        ambiguousAt: dispatchedAt,
        lastError: "application_reconcile_required",
      });
      await expect(acceptResultAttempt(seed.db, input)).rejects.toMatchObject({
        refusalCode: "document_application_recovering",
      });
      expect(
        await seed.db.select().from(taskEffects).where(eq(taskEffects.id, first.effectId)),
      ).toEqual(effects);
    } finally {
      await holder.query("ROLLBACK");
      await clickOutcome;
    }
  }, 30_000);
});
