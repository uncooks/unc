import { flushBackgroundWork } from "@/server/engine/background";
import { seedSlackTaskChannel } from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { runCanvasMirrorLanes, runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies preserve production callbacks at the test boundary */
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import {
  resultAttempts,
  resultReviews,
  resultItems,
  taskEffects,
  taskChannels,
  tasks,
  documents,
  documentBindings,
  documentBindingWork,
  documentRevisions,
  documentObservations,
  documentProposals,
  integrationEntities,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  canvasSyncRequests,
  events,
} from "@/server/db/schema";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { isJsonObject, jsonValueSchema } from "@/lib/json-value";
import { requireLiveDocumentRow } from "@/server/db/live-document";
import { parseDocumentTaskRefSource, formatDocumentRevisionRef } from "@/lib/unc-ref";
import { must } from "../helpers/assert";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import {
  executeProviderResultDocumentApplication,
  handleResultDocumentApplyEffect,
  resultProviderDocumentActionId,
} from "@/server/engine/results/provider-document-application";
import { claimEffects, type ClaimedTaskEffect } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { armSlackHumanDocumentMentions } from "@/server/integrations/slack/canvas-ingress";
import { isCanvasAccessCleanupPending } from "@/server/integrations/slack/canvas-content-barrier";
import { normalizeCanvasBody } from "@/server/integrations/slack/canvas-mutation-service";
import { readCanvasMirror } from "@/server/integrations/slack/canvas-binding-state";
import {
  createEnvGatedSlackClient,
  inspectEnvGatedSlackFake,
  resetEnvGatedSlackFake,
  setEnvGatedSlackFakeHooks,
  SlackApiError,
} from "@/server/integrations/slack/client";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import * as documentApplication from "@/server/engine/results/document-application";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { ownedBindingId, readAccessOps } from "@/server/integrations/provider-sync-storage";

import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";

import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  instrumentPostgresPool,
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedActiveCanvasBinding } from "../helpers/provider";
import { nowaitProbe } from "../helpers/postgres-lock-probes";
import {
  bindTaskToSlackConversation,
  seedSlackIntegration,
  seedExternalIdentity,
} from "../helpers/slack";

interface CommitGate {
  db: AppDb;
  bodyDone: Promise<void>;
  commit(): void;
}

/**
 * Park the first transaction of `session` after its body, before COMMIT.
 * `holdIntentDrain` hides `$client`, so `withResultInputInvalidationDrain`
 * leaves the armed intents to the scheduler and the invalidation drain never
 * runs inside the test.
 */
function gateBeforeCommit(
  session: PostgresSession,
  options: { holdIntentDrain?: boolean } = {},
): CommitGate {
  const done = barrier();
  const mayCommit = barrier();
  const db = new Proxy(session.db, {
    has(source, property): boolean {
      if (options.holdIntentDrain === true && property === "$client") return false;
      return Reflect.has(source, property);
    },
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          // The due-row claim commits before the document owner transaction reaches this gate.
          if (
            result &&
            typeof result === "object" &&
            "runnable" in result &&
            "settlements" in result &&
            "at" in result
          )
            return result;
          if (
            Array.isArray(result) &&
            result.length > 0 &&
            result.every((row: object) => "claimToken" in row && "documentId" in row)
          )
            return result;
          done.release();
          await mayCommit.wait;
          return result;
        });
    },
  }) as AppDb;
  return {
    db,
    bodyDone: done.wait,
    commit: () => {
      mayCommit.release();
    },
  };
}

function expectNoDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
}

function rejection(result: PromiseSettledResult<unknown>): string {
  if (result.status === "fulfilled") throw new Error("expected a rejection");
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

function fulfilled(result: PromiseSettledResult<unknown>): void {
  if (result.status === "rejected") throw result.reason;
}

const BASE_CONFLICT = "document proposal base is no longer current";

/**
 * Accept and publish on a Slack task moves its proposal documents to the
 * Library and inserts `publish` sync requests hosted by the task. These races
 * pin what a concurrent human save, sync drain or mirror sweep observes.
 */
describePostgres("Result accept and publish races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 32_400;
  const publications = new Map<string, ResultDocumentPublicationRef>();

  beforeAll(async () => {
    // Submission arms the Slack Result card, which needs a public origin.
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    env = await createPostgresTestEnv({
      label: "result-accept-publish",
      schema: { kind: "app" },
    });
    [seed, first, second] = await Promise.all([
      env.session("accept publish seeder"),
      env.session("accept publish first"),
      env.session("accept publish second"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await flushBackgroundWork();
    vi.unstubAllEnvs();
    setTestDb(null);
    await env.destroy();
  });

  async function slackTask() {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `accept-publish-${String(taskNumber)}`,
    });
    const slack = await seedSlackIntegration(seed.db, scaffold, {
      integration: { externalWorkspaceId: `T${String(taskNumber)}` },
    });
    await bindTaskToSlackConversation(seed.db, scaffold, slack.binding);
    await updateTaskPolicy(seed.db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const channel = `CPUB${String(taskNumber)}`;
    const ref = await seedSlackTaskChannel(seed.db, scaffold, {
      channel,
      ts: "1700000000.000001",
    });
    const session = buildMcpSession(scaffold, "coordinator", {
      isSlackTask: true,
      taskDeliveryCode: "not_required",
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    return { scaffold, slack, ref, channel, session, actor };
  }

  type SlackTask = Awaited<ReturnType<typeof slackTask>>;

  async function peerTask(task: SlackTask): Promise<string> {
    const taskId = ulid();
    taskNumber += 1;
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: task.scaffold.projectId,
        number: taskNumber,
        workflowId: task.scaffold.workflowId,
        slug: `peer-${String(taskNumber)}`,
        title: "Peer task",
        content: "Mentions the proposal document from another Slack thread.",
        createdBy: task.scaffold.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `accept-publish-peer:${taskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: task.scaffold.projectId },
    });

    await seedSlackTaskChannel(
      seed.db,
      { ...task.scaffold, taskId, taskNumber },
      {
        channel: `CPEER${String(taskNumber)}`,
        ts: "1700000000.000002",
      },
    );
    return taskId;
  }

  /** One update proposal on a task-placed or attached Library document, submitted. */
  async function submittedProposal(
    task: SlackTask,
    placement: "task" | "library",
    kind: "general" | "canvas" = "general",
  ) {
    const created = await createDocumentAsHuman(seed.db, task.actor, {
      ...(placement === "task" ? { placement, taskId: task.scaffold.taskId } : { placement }),
      title: `Publish race ${placement}`,
      kind,
      body: "Revision one.",
      rationale: "Seed the accept and publish race target.",
    });
    if (placement === "library") {
      await grantDocumentAttachmentAsHuman(seed.db, task.actor, {
        documentId: created.id,
        taskId: task.scaffold.taskId,
        revisionId: created.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
    }
    return { document: created, ...(await submit(task, created.resultRef)) };
  }

  async function submit(task: SlackTask, documentRef: string) {
    const proposal = await updateDocumentProposal(
      seed.db,
      task.session,
      {
        ref: documentRef,
        body: "Revision two from the Result proposal.",
        rationale: "Race the accepted proposal.",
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
        commandId: `accept-publish-submit-${ulid()}`,
        summary: "Submit the proposal for accept and publish.",
        include: [proposal.result_ref],
      },
      repository: null,
    });
    const [choice] = await prepareResultDocumentPublicationChoices(seed.db, "slack", {
      taskId: task.scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      authenticatedSurface: { kind: "web", actorUserId: task.scaffold.userId },
      requestNonce: `publish-race-opening:${submitted.attemptId}`,
    });
    publications.set(
      submitted.attemptId,
      must(choice, "immutable publication choice missing").documentPublication,
    );
    return { submitted, proposalRef: proposal.result_ref };
  }

  function acceptAndPublish(
    db: AppDb,
    task: SlackTask,
    submitted: Awaited<ReturnType<typeof commitResultSubmission>>,
  ) {
    return acceptResultAttempt(db, {
      taskId: task.scaffold.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: task.scaffold.userId },
      decision: "accept",
      commandId: `accept-publish-${ulid()}`,
      documentPublication: must(
        publications.get(submitted.attemptId),
        "prepared publication missing",
      ),
    });
  }

  function humanSave(
    db: AppDb,
    task: SlackTask,
    document: Awaited<ReturnType<typeof createDocumentAsHuman>>,
  ) {
    return saveDocumentAsHuman(db, task.actor, {
      documentId: document.id,
      version: document.version,
      title: document.title,
      kind: document.kind,
      body: "Revision two from a human.",
      rationale: "Race the accept and publish.",
    });
  }

  async function attemptState(attemptId: string) {
    const [attempt] = await seed.db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, attemptId));
    return attempt?.state;
  }

  async function documentRow(documentId: string) {
    const [row] = await env.readCommitted<{
      version: number | null;
      placement: string;
      task_id: string | null;
      source_task_id: string | null;
      body: string;
      current_revision_id: string | null;
    }>(
      "SELECT version, placement, task_id, source_task_id, body, current_revision_id FROM documents WHERE id = $1",
      [documentId],
    );
    return row;
  }

  function requests(documentId: string) {
    return env.readCommitted<{ reason: string | null; host_task_id: string | null }>(
      "SELECT reason, host_task_id FROM canvas_sync_requests WHERE document_id = $1 ORDER BY reason NULLS FIRST, host_task_id",
      [documentId],
    );
  }

  function proposalStates(documentId: string) {
    return env.readCommitted<{ state: string }>(
      "SELECT state FROM document_proposals WHERE document_id = $1 ORDER BY number",
      [documentId],
    );
  }

  function bindings(documentId: string) {
    return env.readCommitted<{
      id: string;
      state: string;
      desired_document_revision_id: string | null;
      applied_document_revision_id: string | null;
    }>(
      "SELECT id, state, desired_document_revision_id, applied_document_revision_id FROM document_bindings WHERE document_id = $1 ORDER BY id",
      [documentId],
    );
  }

  function work(bindingId: string) {
    return env.readCommitted<{
      work_kind: string;
      target_version: number | null;
      dirty: boolean;
      abandon: boolean;
    }>(
      "SELECT work_kind, target_version, dirty_since IS NOT NULL AS dirty, abandon FROM document_binding_work WHERE binding_id = $1 ORDER BY work_kind",
      [bindingId],
    );
  }

  function sweep(db: AppDb, canvasId: string) {
    const client = createFakeSlackClient({ canvasId });
    return runCanvasMirrorLanes(db, {
      now: () => new Date(Date.now() + 120_000),
      clientFactory: () => client,
    });
  }

  // A1 and A2. Gate-first: the accept holds the task and the document, the
  // save waits and then loses on its stale version. Write-first: the save
  // commits a new revision while the accept waits; the accept's preflight
  // sees a base that is no longer current and requests changes. The save's
  // post-commit invalidation drain is held, so the accept's own conflict
  // handling is what the test observes.
  it.each([
    ["library", "gate-first"],
    ["library", "write-first"],
    ["task", "gate-first"],
    ["task", "write-first"],
  ] as const)(
    "accept and publish of a %s document vs a human save when %s",
    async (placement, order) => {
      const task = await slackTask();
      const { document, submitted } = await submittedProposal(task, placement);
      const publication = must(publications.get(submitted.attemptId), "publication missing");
      const publicationRows = await env.readCommitted(
        "SELECT * FROM slack_canvas_publication_documents WHERE request_id = $1",
        [publication.requestId],
      );
      const recordConflict = vi.spyOn(documentApplication, "recordResultDocumentProposalConflict");
      const gate = gateBeforeCommit(first, { holdIntentDrain: order === "write-first" });
      const leading =
        order === "gate-first"
          ? acceptAndPublish(gate.db, task, submitted)
          : humanSave(gate.db, task, document);
      await gate.bodyDone;
      const trace = instrumentPostgresPool(second.db.$client);
      trace.start();
      const trailing =
        order === "gate-first"
          ? humanSave(second.db, task, document)
          : acceptAndPublish(second.db, task, submitted);
      let blockers: number[] = [];
      let waiting: string | undefined;
      let waitError: Error | undefined;
      try {
        blockers = await env.waitUntilBlocked(second);
        waiting = trace.queries.at(-1)?.sql;
      } catch (error) {
        waitError = error instanceof Error ? error : new Error(String(error));
      } finally {
        gate.commit();
      }
      const settled = await Promise.allSettled([leading, trailing]);
      trace.restore();
      if (waitError) throw waitError;
      expect(blockers).toContain(first.pid);
      expect(waiting).toMatch(
        placement === "task"
          ? /from "tasks"[\s\S]*for no key update/i
          : /from "documents"[\s\S]*for update/i,
      );
      const [accept, save] =
        order === "gate-first" ? [settled[0], settled[1]] : [settled[1], settled[0]];
      expect(trace.queries.filter((query) => query.error !== undefined)).toEqual([]);
      expectNoDeadlock(accept);
      expectNoDeadlock(save);

      const row = await documentRow(document.id);
      if (order === "gate-first") {
        fulfilled(accept);
        expect(rejection(save)).toContain(
          `moved from version ${String(document.version)} to ${String(document.version + 1)}`,
        );
        expect(await attemptState(submitted.attemptId)).toBe("accepted");
        expect(row).toMatchObject({
          version: 2,
          placement: "library",
          task_id: null,
          source_task_id: placement === "task" ? task.scaffold.taskId : null,
          body: "Revision two from the Result proposal.",
        });
        expect(await requests(document.id)).toEqual([
          { reason: "publish", host_task_id: task.scaffold.taskId },
        ]);
        expect(await proposalStates(document.id)).toEqual([{ state: "applied" }]);
      } else {
        fulfilled(save);
        expect(rejection(accept)).toBe(BASE_CONFLICT);
        expect(await attemptState(submitted.attemptId)).toBe("changes_requested");
        expect(row).toMatchObject({
          version: 2,
          placement,
          task_id: placement === "task" ? task.scaffold.taskId : null,
          body: "Revision two from a human.",
        });
        expect(await requests(document.id)).toEqual([]);
        expect(await proposalStates(document.id)).toEqual([{ state: "conflicted" }]);
        expect(recordConflict).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          expect.any(documentApplication.ResultDocumentProposalConflictError),
        );
        expect(
          await env.readCommitted(
            `SELECT consumed_at, consumed_command_id, consumed_actor_user_id
               FROM slack_canvas_publish_requests WHERE id = $1`,
            [publication.requestId],
          ),
        ).toEqual([{ consumed_at: null, consumed_command_id: null, consumed_actor_user_id: null }]);
        expect(
          await env.readCommitted(
            "SELECT * FROM slack_canvas_publication_documents WHERE request_id = $1",
            [publication.requestId],
          ),
        ).toEqual(publicationRows);
        expect(publicationRows).toEqual([
          expect.objectContaining({
            applied_revision_id: null,
            binding_id: null,
            materialized_at: null,
            link_receipt: null,
          }),
        ]);
        expect(
          await env.readCommitted(
            `SELECT id FROM integration_outbox
              WHERE task_id = $1 AND payload #>> '{notice,data,requestId}' = $2`,
            [task.scaffold.taskId, publication.requestId],
          ),
        ).toEqual([]);
      }
    },
    60_000,
  );

  // B1. Another Slack task mentioned the proposal document and its request is
  // committed. The drain and the accept meet on the document row; whichever
  // commits second sees the other's rows, and one more drain settles on one
  // owned binding reconciling the accepted revision.
  it.each(["drain-first", "accept-first"] as const)(
    "accept and publish vs a sync drain of another host's mention when %s",
    async (order) => {
      const task = await slackTask();
      const { document, submitted } = await submittedProposal(task, "task");
      const peerTaskId = await peerTask(task);
      await grantDocumentAttachmentAsHuman(seed.db, task.actor, {
        documentId: document.id,
        taskId: peerTaskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      await runCanvasSyncDrainLane(seed.db);
      await requestCanvasSync(seed.db, [
        {
          projectId: task.scaffold.projectId,
          documentId: document.id,
          hostTaskId: peerTaskId,
          reason: "mention",
          access: false,
        },
      ]);

      const gate = gateBeforeCommit(first);
      const leading =
        order === "drain-first"
          ? runCanvasSyncDrainLane(gate.db)
          : acceptAndPublish(gate.db, task, submitted);
      await gate.bodyDone;
      const trailing =
        order === "drain-first"
          ? acceptAndPublish(second.db, task, submitted)
          : runCanvasSyncDrainLane(second.db);
      let blockers: number[] = [];
      try {
        blockers = await env.waitUntilBlocked(second);
      } finally {
        gate.commit();
      }
      expect(blockers).toContain(first.pid);
      const settled = await Promise.allSettled([leading, trailing]);
      settled.forEach(expectNoDeadlock);
      settled.forEach(fulfilled);
      expect(await attemptState(submitted.attemptId)).toBe("accepted");

      // Drain-first leaves the later acceptance demand queued. Accept-first
      // lets the waiting drain consume the committed frozen publication too.
      const publish = { reason: "publish", host_task_id: task.scaffold.taskId };
      const plain = { reason: null, host_task_id: null };
      expect(await requests(document.id)).toEqual(
        order === "drain-first" ? [plain, plain, publish] : [],
      );

      await runCanvasSyncDrainLane(seed.db);
      const bindingId = ownedBindingId(document.id, 1);
      expect(await requests(document.id)).toEqual([]);
      expect(await documentRow(document.id)).toMatchObject({
        version: 2,
        placement: "library",
        task_id: null,
        source_task_id: task.scaffold.taskId,
      });
      expect(await bindings(document.id)).toEqual([
        expect.objectContaining({ id: bindingId, state: "provisioning" }),
      ]);
      expect(await work(bindingId)).toEqual([
        { work_kind: "reconcile", target_version: 2, dirty: true, abandon: false },
      ]);
    },
    60_000,
  );

  async function preConversionCanvas() {
    const task = await slackTask();
    const created = await createDocumentAsHuman(seed.db, task.actor, {
      placement: "task",
      taskId: task.scaffold.taskId,
      title: "Pre-conversion Canvas",
      kind: "canvas",
      body: "Revision one.",
      rationale: "Seed an owned binding before conversion.",
    });
    await runCanvasSyncDrainLane(seed.db);
    const bindingId = ownedBindingId(created.id, 1);
    const canvasId = `FPUB${String(taskNumber)}`;
    await seedActiveCanvasBinding(seed.db, {
      accountId: task.scaffold.accountId,
      projectId: task.scaffold.projectId,
      bindingId,
      documentId: created.id,
      documentRevisionId: created.revision.id,
      accountIntegrationId: task.slack.integration.id,
      projectIntegrationId: task.slack.binding.id,
      providerScopeId: task.slack.providerScopeId,
      externalId: canvasId,
      refId: task.ref.id,
      principal: { kind: "channel", id: task.channel },
      bindingState: "provisioning",
      seedGrant: false,
    });
    const { submitted } = await submit(task, created.resultRef);
    return { task, document: created, submitted, bindingId, canvasId };
  }

  /**
   * Accept and publish on a bound document stores three requests: a plain one
   * for the accepted revision, the task's publish request, and a plain one from
   * the task's terminal transition, which now finds the document through
   * `source_task_id`.
   */
  function acceptedRequests(taskId: string) {
    return [
      { reason: null, host_task_id: null },
      { reason: null, host_task_id: null },
      { reason: "publish", host_task_id: taskId },
    ];
  }

  it("B2 drains the publish request of an accept that commits before the sweep", async () => {
    const fixture = await preConversionCanvas();
    expect(await requests(fixture.document.id)).toEqual([]);
    await acceptAndPublish(seed.db, fixture.task, fixture.submitted);
    const accepted = await documentRow(fixture.document.id);
    expect(accepted).toMatchObject({ version: 2, placement: "library" });
    expect(await requests(fixture.document.id)).toEqual(
      acceptedRequests(fixture.task.scaffold.taskId),
    );

    await sweep(first.db, fixture.canvasId);

    expect(await requests(fixture.document.id)).toEqual([]);
    expect(await bindings(fixture.document.id)).toEqual([
      {
        id: fixture.bindingId,
        state: "provisioning",
        desired_document_revision_id: accepted?.current_revision_id,
        applied_document_revision_id: fixture.document.revision.id,
      },
    ]);
    expect(await work(fixture.bindingId)).toEqual([
      { work_kind: "reconcile", target_version: 2, dirty: true, abandon: false },
    ]);
  }, 60_000);

  function workOutcome(bindingId: string) {
    return env.readCommitted<{ failure_count: number; last_error_code: string | null }>(
      `SELECT failure_count, last_error_code
         FROM document_binding_work
        WHERE binding_id = $1 AND work_kind = 'reconcile'`,
      [bindingId],
    );
  }

  function lockedRelations(pid: number) {
    return env.readCommitted<{ relation: string }>(
      `SELECT DISTINCT c.relname AS relation
         FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid = $1 AND l.granted AND l.mode = 'RowShareLock'
          AND c.relname IN ('document_bindings', 'document_binding_work', 'documents')
        ORDER BY c.relname`,
      [pid],
    );
  }

  function awaitedLocks(pid: number) {
    return env.readCommitted<{ locktype: string }>(
      `SELECT l.locktype FROM pg_locks l WHERE l.pid = $1 AND NOT l.granted`,
      [pid],
    );
  }

  /**
   * A mirror lease transaction takes the owner task's Canvas advisory lock,
   * then the binding and its work row FOR UPDATE. Acceptance takes the task,
   * every binding of the document FOR SHARE, then the document FOR UPDATE.
   * The binding is the one row both lock, so both must reach it before the
   * document.
   *
   * mirror-first parks the lease transaction at its binding-state UPDATE,
   * after those locks, and proves acceptance waits for the mirror.
   *
   * accept-first queues acceptance on the binding ahead of the mirror. When
   * the holder commits, acceptance owns the binding and goes for the
   * document. A mirror that locked the document before the binding would hold
   * it at that point and close a cycle. The sweep catches a failed pass and
   * records it on the work row, so the work row's failure fields assert the
   * mirror side.
   */
  it.each(["mirror-first", "accept-first"] as const)(
    "B2 orders accept and publish against a mirror lease transaction, %s",
    async (order) => {
      const fixture = await preConversionCanvas();
      const suffix = ulid().toLowerCase();
      const gateFunction = `accept_publish_mirror_gate_${suffix}`;
      const gateTrigger = `accept_publish_mirror_trigger_${suffix}`;
      const gateKey = `accept-publish-mirror-${suffix}`;
      const holder = await env.session(`accept publish mirror holder ${order}`);
      let holderOpen = false;
      let sweeping: Promise<unknown> | undefined;
      let accepting: Promise<unknown> | undefined;
      try {
        if (order === "mirror-first") {
          await seed.query(`
            CREATE FUNCTION ${gateFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF OLD.binding_id = '${fixture.bindingId}' THEN
                PERFORM pg_advisory_xact_lock(hashtext('${gateKey}'));
              END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER ${gateTrigger}
              BEFORE UPDATE ON slack_canvas_binding_state
              FOR EACH ROW EXECUTE FUNCTION ${gateFunction}();
          `);
          await holder.query("BEGIN");
          holderOpen = true;
          await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [gateKey]);
          sweeping = sweep(first.db, fixture.canvasId);
          expect(await env.waitUntilBlocked(first)).toEqual([holder.pid]);
          expect(await lockedRelations(first.pid)).toEqual([
            { relation: "document_binding_work" },
            { relation: "document_bindings" },
          ]);
          accepting = acceptAndPublish(second.db, fixture.task, fixture.submitted);
          expect(await env.waitUntilBlocked(second)).toEqual([first.pid]);
        } else {
          await holder.query("BEGIN");
          holderOpen = true;
          await holder.query("SELECT id FROM document_bindings WHERE id = $1 FOR UPDATE", [
            fixture.bindingId,
          ]);
          accepting = acceptAndPublish(second.db, fixture.task, fixture.submitted);
          expect(await env.waitUntilBlocked(second)).toEqual([holder.pid]);
          sweeping = sweep(first.db, fixture.canvasId);
          expect(await env.waitUntilBlocked(first)).toEqual([second.pid]);
          expect(await awaitedLocks(first.pid)).toEqual([{ locktype: "advisory" }]);
        }
        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([accepting, sweeping]);
        settled.forEach(expectNoDeadlock);
        settled.forEach(fulfilled);
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await seed.query(`DROP TRIGGER IF EXISTS ${gateTrigger} ON slack_canvas_binding_state`);
        await seed.query(`DROP FUNCTION IF EXISTS ${gateFunction}()`);
        await holder.end();
        await Promise.allSettled([accepting, sweeping]);
      }

      expect(await attemptState(fixture.submitted.attemptId)).toBe("accepted");
      const accepted = await documentRow(fixture.document.id);
      expect(accepted).toMatchObject({
        version: 2,
        placement: "library",
        task_id: null,
        source_task_id: fixture.task.scaffold.taskId,
      });
      expect(await requests(fixture.document.id)).toEqual(
        acceptedRequests(fixture.task.scaffold.taskId),
      );
      expect(await bindings(fixture.document.id)).toEqual([
        {
          id: fixture.bindingId,
          state: "provisioning",
          desired_document_revision_id: accepted?.current_revision_id,
          applied_document_revision_id: fixture.document.revision.id,
        },
      ]);
      expect(await work(fixture.bindingId)).toEqual([
        { work_kind: "reconcile", target_version: 1, dirty: true, abandon: false },
      ]);

      // The mirror pass read version 1 before acceptance committed. Its source
      // fence sees version 2 and aborts the pass before any Slack write. The
      // sweep releases that work without counting a failure.
      expect(await workOutcome(fixture.bindingId)).toEqual([
        { failure_count: 0, last_error_code: null },
      ]);

      await sweep(seed.db, fixture.canvasId);

      expect(await requests(fixture.document.id)).toEqual([]);
      expect(await bindings(fixture.document.id)).toEqual([
        {
          id: fixture.bindingId,
          state: "provisioning",
          desired_document_revision_id: accepted?.current_revision_id,
          applied_document_revision_id: fixture.document.revision.id,
        },
      ]);
      expect(await work(fixture.bindingId)).toEqual([
        { work_kind: "reconcile", target_version: 2, dirty: true, abandon: false },
      ]);
    },
    60_000,
  );

  it("accept locks the member row and leaves the project to FK checks", async () => {
    const task = await slackTask();
    const { submitted } = await submittedProposal(task, "task");
    const [member] = await env.readCommitted<{ id: string }>(
      `SELECT m.id FROM members m JOIN projects p ON p.account_id = m.organization_id
       WHERE p.id = $1 AND m.user_id = $2`,
      [task.scaffold.projectId, task.scaffold.userId],
    );
    if (!member) throw new Error("member fixture missing");

    const gate = gateBeforeCommit(first);
    const accept = acceptAndPublish(gate.db, task, submitted);
    try {
      await gate.bodyDone;
      expect(
        await nowaitProbe(second, `SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [
          task.scaffold.projectId,
        ]),
      ).toBe("acquired");
      expect(
        await nowaitProbe(second, `SELECT 1 FROM members WHERE id = $1 FOR UPDATE NOWAIT`, [
          member.id,
        ]),
      ).toBe("locked");
    } finally {
      gate.commit();
    }
    await accept;
    expect(await attemptState(submitted.attemptId)).toBe("accepted");
  }, 60_000);
});

/** Ordinary Accept can edit A's already-owned Canvas, but cannot expose new content to withdrawn B. */
describePostgres("core-only Result-proposal restrictive content barrier", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let applying: PostgresSession;
  let cleaning: PostgresSession;
  const owner = { kind: "user" as const, id: "URESULTOWNER1480" };
  const withdrawn = { kind: "channel" as const, id: "CRESULTWITHDRAW1480" };

  beforeAll(async () => {
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    vi.stubEnv("UNC_PUBLIC_URL", "https://result-canvas-race.example.test");
    env = await createPostgresTestEnv({ label: "result_canvas_barrier", schema: { kind: "app" } });
    seed = await env.session("Result barrier reader");
    applying = await env.session("Result proposal effect");
    cleaning = await env.session("Result access cleanup");
    setTestDb(seed.db);
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
    vi.unstubAllEnvs();
  });

  async function coreOwnedCanvas() {
    const scaffold = await scaffoldTask(seed.db, {
      taskNumber: 32_800,
      taskSlug: "result-provider-content-barrier",
      withWorker: false,
    });
    await updateTaskPolicy(seed.db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const integration = await seedSlackIntegration(seed.db, scaffold);
    await seedExternalIdentity(seed.db, scaffold, {
      externalUserId: owner.id,
      workspaceId: integration.integration.externalWorkspaceId,
    });
    await seed.db.insert(taskChannels).values({
      taskId: scaffold.taskId,
      provider: "slack",
      kind: "dm",
      privacy: "private",
      ownerUserId: scaffold.userId,
      logicalKey: "slack:result-barrier-owner",
      coordinates: {
        installationId: integration.integration.id,
        channel: "DRESULTOWNER1480",
        ownerProviderUserId: owner.id,
      },
      accessRevision: integration.integration.accessRevision,
      bindingRevision: integration.binding.bindingRevision,
    });
    await seed.db
      .update(tasks)
      .set({
        integrationOriginChannelKey: "slack:result-barrier-owner",
      })
      .where(eq(tasks.id, scaffold.taskId));
    const human = { projectId: scaffold.projectId, userId: scaffold.userId };
    const created = await createDocumentAsHuman(seed.db, human, {
      placement: "library",
      kind: "canvas",
      title: "Result barrier original title",
      body: "## Goal\n\nOriginal body must remain private to the current audience.",
      rationale: "Independent mapped A attachment authorizes the owned editable Canvas.",
    });
    await grantDocumentAttachmentAsHuman(seed.db, human, {
      taskId: scaffold.taskId,
      documentId: created.id,
      revisionId: created.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    await seed.db.transaction((tx) =>
      armSlackHumanDocumentMentions(tx, {
        hostTaskId: scaffold.taskId,
        documents: [
          {
            documentId: created.id,
            documentProjectId: scaffold.projectId,
            revisionId: created.revision.id,
            attachmentChanged: true,
          },
        ],
      }),
    );
    const withdrawnTaskId = ulid();
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: withdrawnTaskId,
        projectId: scaffold.projectId,
        number: 32_801,
        workflowId: scaffold.workflowId,
        slug: "result-barrier-withdrawn-reader",
        title: "Independent B Canvas reader",
        content: "Read the native attachment.",
        createdBy: scaffold.userId,
        deliveryCode: "not_required",
        resultRequirement: "optional",
        validationEffort: "off",
      }),
      commandId: ulid(),
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: withdrawnTaskId },
    });
    await installLegacyTaskStatusPreset(seed.db, withdrawnTaskId, "running");
    await seed.db
      .update(tasks)
      .set({ integrationOriginChannelKey: "slack:result-barrier-b" })
      .where(eq(tasks.id, withdrawnTaskId));
    await seed.db.insert(taskChannels).values({
      taskId: withdrawnTaskId,
      provider: "slack",
      kind: "thread",
      logicalKey: "slack:result-barrier-b",
      coordinates: {
        installationId: integration.integration.id,
        channel: withdrawn.id,
        thread_ts: "1700000000.000001",
      },
      accessRevision: integration.integration.accessRevision,
      bindingRevision: integration.binding.bindingRevision,
    });
    resetEnvGatedSlackFake(integration.binding.id);
    const fake = createEnvGatedSlackClient(integration.integration, integration.binding.id);
    const granted = new Set<string>();
    let loseGrantResponse = false;
    let pauseUnknown = false;
    let pauseDelete = false;
    const unknownEntered = barrier();
    const unknownRelease = barrier();
    const deleteEntered = barrier();
    const deleteRelease = barrier();
    const client: typeof fake = {
      ...fake,
      canvasesAccessSet: async (input, attempt) => {
        const isB = input.channel_ids?.[0] === withdrawn.id;
        if (isB && pauseUnknown) {
          unknownEntered.release();
          await unknownRelease.wait;
        }
        await fake.canvasesAccessSet(input, attempt);
        granted.add(
          input.channel_ids ? `channel:${input.channel_ids[0]}` : `user:${input.user_ids[0]}`,
        );
        if (isB && loseGrantResponse) {
          loseGrantResponse = false;
          throw new SlackApiError("canvases.access.set", "timeout");
        }
      },
      canvasesAccessDelete: async (input, attempt) => {
        if (input.channel_ids?.[0] === withdrawn.id && pauseDelete) {
          deleteEntered.release();
          await deleteRelease.wait;
        }
        await fake.canvasesAccessDelete(input, attempt);
        granted.delete(
          input.channel_ids ? `channel:${input.channel_ids[0]}` : `user:${input.user_ids[0]}`,
        );
      },
    };
    let mirrorPass = 0;
    const runMirror = (db: AppDb) => {
      const now = new Date(Date.now() + ++mirrorPass * 3_600_000);
      return runCanvasMirrorLanes(db, {
        now: () => now,
        clientFactory: () => client,
      });
    };
    let editable = false;
    for (let pass = 0; pass < 16; pass++) {
      await runMirror(seed.db);
      const work = await seed.db
        .select({
          failures: documentBindingWork.failureCount,
          error: documentBindingWork.lastErrorCode,
        })
        .from(documentBindingWork)
        .innerJoin(documentBindings, eq(documentBindings.id, documentBindingWork.bindingId))
        .where(eq(documentBindings.documentId, created.id));
      expect(
        work.every((row) => row.failures === 0),
        JSON.stringify(work),
      ).toBe(true);
      const mirror = (await readCanvasMirror(seed.db, created.id)).mirror;
      if (mirror?.status === "active" && mirror.conversionPhase === "editable") {
        editable = true;
        break;
      }
    }
    expect(editable, JSON.stringify(await readCanvasMirror(seed.db, created.id))).toBe(true);
    const [row] = await seed.db
      .select({ document: documents, binding: documentBindings, entity: integrationEntities })
      .from(documents)
      .innerJoin(documentBindings, eq(documentBindings.documentId, documents.id))
      .innerJoin(
        integrationEntities,
        eq(integrationEntities.id, documentBindings.integrationEntityId),
      )
      .where(eq(documents.id, created.id));
    if (!row?.binding.currentObservationId) throw new Error("owned Canvas is not editable");
    expect((await readCanvasMirror(seed.db, created.id)).mirror).toMatchObject({
      status: "active",
      conversionPhase: "editable",
      canvasId: row.entity.externalId,
    });
    expect(granted).toEqual(new Set([`user:${owner.id}`]));
    expect(row.document).toMatchObject({ placement: "library", taskId: null, sourceTaskId: null });
    const taskIdentities = await seed.db
      .select({ id: tasks.id, originChannelKey: tasks.integrationOriginChannelKey })
      .from(tasks)
      .where(inArray(tasks.id, [scaffold.taskId, withdrawnTaskId]));
    expect(
      Object.fromEntries(taskIdentities.map((task) => [task.id, task.originChannelKey])),
    ).toEqual({
      [scaffold.taskId]: "slack:result-barrier-owner",
      [withdrawnTaskId]: "slack:result-barrier-b",
    });
    return {
      scaffold,
      human,
      withdrawnTaskId,
      fake,
      granted,
      runMirror,
      ...row,
      document: requireLiveDocumentRow(row.document),
      fakeStateId: integration.binding.id,
      gateCleanup(unknown: boolean) {
        pauseUnknown = unknown;
        pauseDelete = true;
      },
      loseNextGrantResponse() {
        loseGrantResponse = true;
      },
      unknownEntered,
      unknownRelease,
      deleteEntered,
      deleteRelease,
    };
  }

  it.each(["confirmed grant", "grant_unknown landed remotely"] as const)(
    "keeps the same leased Result-proposal effect waiting until %s cleanup fully confirms",
    async (grantState) => {
      const row = await coreOwnedCanvas();
      const unknown = grantState === "grant_unknown landed remotely";
      const accessOps = () =>
        readAccessOps(seed.db, { projectId: row.scaffold.projectId, bindingId: row.binding.id });
      const bGrants = async () =>
        (await accessOps()).filter(
          (op) => op.receipt.principalId === withdrawn.id && op.receipt.accessIntent === "grant",
        );
      await grantDocumentAttachmentAsHuman(seed.db, row.human, {
        taskId: row.withdrawnTaskId,
        documentId: row.document.id,
        revisionId: row.document.currentRevisionId,
        role: "reference",
        agentAccess: "read",
      });
      if (unknown) row.loseNextGrantResponse();
      await row.runMirror(seed.db);
      expect(await bGrants()).toHaveLength(1);
      expect((await bGrants())[0]?.status).toBe(unknown ? "dispatch_unknown" : "confirmed");
      if (unknown) {
        // The lost-response call has returned; model expiry of only its original claim.
        const original = must((await bGrants())[0], "original unknown grant missing");
        const originalStep = must(original.step, "original unknown grant step missing");
        const originalToken = must(originalStep.dispatchToken, "original grant claim missing");
        const expired = await seed.db
          .update(integrationActionReceiptSteps)
          .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP - INTERVAL '1 millisecond'` })
          .where(
            and(
              eq(integrationActionReceiptSteps.id, originalStep.id),
              eq(integrationActionReceiptSteps.receiptId, original.receipt.id),
              eq(integrationActionReceiptSteps.dispatchToken, originalToken),
              eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
            ),
          )
          .returning();
        expect(expired).toHaveLength(1);
        const expiredStep = must(expired[0], "original grant expiry missing");
        expect(expiredStep.dispatchClaimExpiresAt).toBeInstanceOf(Date);
        expect({
          ...expiredStep,
          dispatchClaimExpiresAt: originalStep.dispatchClaimExpiresAt,
        }).toEqual(originalStep);
        expect((await bGrants())[0]?.receipt).toEqual(original.receipt);
        expect((await bGrants())[0]?.status).toBe("dispatch_unknown");
      }
      expect(row.granted).toEqual(new Set([`user:${owner.id}`, `channel:${withdrawn.id}`]));
      const session = buildMcpSession(row.scaffold, "coordinator", {
        taskDeliveryCode: "not_required",
      });
      const proposal = await updateDocumentProposal(
        seed.db,
        session,
        {
          ref: formatDocumentRevisionRef(
            row.scaffold.projectSlug,
            row.document.seq,
            row.document.version,
          ),
          title: "Result proposal title after restrictive cleanup",
          body: "## Accepted Result\n\nReviewed body written exactly once after B is absent.",
          rationale: "Accept a real provider document proposal through its durable effect.",
        },
        documentProposalMutationCommand(session, "update_document", 32_800),
      );
      const parsed = parseDocumentTaskRefSource(proposal.result_ref);
      if (parsed?.kind !== "documentProposal")
        throw new Error("provider proposal reference missing");
      const [proposalRow] = await seed.db
        .select()
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.documentId, row.document.id),
            eq(documentProposals.number, parsed.proposal),
          ),
        );
      const exactProposal = must(proposalRow, "provider proposal missing");
      const submitted = await commitResultSubmission(seed.db, {
        taskId: row.scaffold.taskId,
        projectId: row.scaffold.projectId,
        coordinatorAgentId: row.scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: `barrier-submit:${row.scaffold.taskId}`,
          summary: "Apply the exact reviewed Canvas proposal",
          include: [proposal.result_ref],
        },
        repository: null,
      });
      expect(
        await seed.db
          .select({ documentProposalId: resultItems.documentProposalId })
          .from(resultItems)
          .where(eq(resultItems.attemptId, submitted.attemptId)),
      ).toEqual([{ documentProposalId: exactProposal.id }]);
      const acceptance = {
        taskId: row.scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user" as const, id: row.scaffold.userId },
        decision: "accept" as const,
        commandId: `barrier-accept:${submitted.attemptId}`,
      };
      const admitted = await acceptResultAttempt(applying.db, acceptance);
      expect(admitted).toMatchObject({ kind: "document_application_pending" });
      if (!("kind" in admitted)) throw new Error("provider effect was not armed");
      const effectId = admitted.effectId;
      const [frozenEffect] = await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effectId));
      const frozen = must(frozenEffect, "application effect missing");
      expect(frozen.payload).toMatchObject({
        acceptance: { commandId: acceptance.commandId },
        proposalIds: [exactProposal.id],
        providerProposalIds: [exactProposal.id],
      });
      const frozenPayload = jsonValueSchema.parse(frozen.payload);
      expect(
        isJsonObject(frozenPayload) && typeof frozenPayload.acceptanceRequestHash === "string",
      ).toBe(true);
      await expect(acceptResultAttempt(seed.db, acceptance)).resolves.toEqual(admitted);
      await revokeDocumentAttachmentAsHuman(seed.db, row.human, {
        taskId: row.withdrawnTaskId,
        documentId: row.document.id,
      });
      const revisions = () =>
        seed.db
          .select({
            id: documentRevisions.id,
            version: documentRevisions.version,
            title: documentRevisions.title,
            canonicalMarkdown: documentRevisions.canonicalMarkdown,
          })
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, row.document.id))
          .orderBy(documentRevisions.version);
      const reviews = () =>
        seed.db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, submitted.attemptId));
      const demands = () =>
        seed.db
          .select()
          .from(canvasSyncRequests)
          .where(
            and(
              eq(canvasSyncRequests.projectId, row.scaffold.projectId),
              eq(canvasSyncRequests.documentId, row.document.id),
              eq(canvasSyncRequests.access, true),
            ),
          )
          .orderBy(canvasSyncRequests.id);
      const receipt = async () => {
        const [found] = await seed.db
          .select()
          .from(integrationActionReceipts)
          .where(
            eq(
              integrationActionReceipts.idempotencyKey,
              resultProviderDocumentActionId(submitted.attemptId, exactProposal.id),
            ),
          );
        const exact = must(found, "Result provider mutation receipt missing");
        const steps = await seed.db
          .select()
          .from(integrationActionReceiptSteps)
          .where(eq(integrationActionReceiptSteps.receiptId, exact.id))
          .orderBy(integrationActionReceiptSteps.sequence);
        return { receipt: exact, steps };
      };
      const beforeRevisions = await revisions();
      const beforeRemote = await row.fake.canvasesDownloadHtml({
        canvas_id: row.entity.externalId,
      });
      const beforeEdits = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
      const pendingReview = await reviews();
      expect(pendingReview).toHaveLength(1);
      expect(pendingReview[0]).toMatchObject({
        commandId: acceptance.commandId,
        state: "pending",
        documentPublication: null,
      });
      let claimPass = 0;
      const claim = async () => {
        const [effect] = await claimEffects(applying.db, {
          effectIds: [effectId],
          kinds: ["result_document_apply"],
          limit: 1,
          now: new Date(Date.now() + ++claimPass * 60_000),
        });
        return must(effect, "same application effect was not reclaimable");
      };
      async function unchangedWhileBlocked() {
        expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeEdits);
        expect(await row.fake.canvasesDownloadHtml({ canvas_id: row.entity.externalId })).toEqual(
          beforeRemote,
        );
        expect(await revisions()).toEqual(beforeRevisions);
        expect(await reviews()).toEqual(pendingReview);
        const current = await receipt();
        expect(current.steps.length).toBeGreaterThan(0);
        expect(
          current.steps.every(
            (step) =>
              step.state === "ready" && step.dispatchedAt === null && step.confirmedAt === null,
          ),
        ).toBe(true);
        expect(
          await seed.db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, row.scaffold.taskId), eq(events.eventType, "ResultAccepted")),
            ),
        ).toEqual([]);
        await assertSessionConnectionFree(applying);
        return current;
      }
      async function waitOnSameEffect(effect: ClaimedTaskEffect) {
        const before = (await demands()).length;
        const [blocked] = await Promise.allSettled([
          executeProviderResultDocumentApplication(applying.db, {
            taskId: row.scaffold.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
          }),
        ]);
        if (blocked.status !== "rejected")
          throw new Error("Result proposal bypassed restrictive access cleanup");
        if (!(blocked.reason instanceof Error)) throw new Error("non-Error Result rejection");
        const failure = blocked.reason;
        const failureDescription = JSON.stringify({
          name: failure.name,
          code: "code" in failure && typeof failure.code === "string" ? failure.code : undefined,
          message: failure.message,
          stack: failure.stack?.split("\n").slice(0, 7),
        });
        expect(isCanvasAccessCleanupPending(failure), failureDescription).toBe(true);
        expect(blocked.reason).toMatchObject({
          code: "canvas_access_cleanup_pending",
          retryable: true,
        });
        const committedDemand = await demands();
        expect(committedDemand).toHaveLength(before + 1);
        expect(committedDemand.at(-1)).toMatchObject({
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          access: true,
          hostTaskId: null,
          reason: null,
          publicationRequestId: null,
          publicationRevisionId: null,
        });
        const current = await unchangedWhileBlocked();
        const beforeWaiting = (await demands()).length;
        await expect(handleResultDocumentApplyEffect(applying.db, effect)).resolves.toEqual({
          outcome: "waiting",
          reason: "canvas_access_cleanup_pending",
        });
        expect((await demands()).length).toBe(beforeWaiting + 1);
        const beforeSweep = (await demands()).length;
        expect(await runEffectSweep(applying.db, { claimedEffects: [effect] })).toEqual({
          claimed: 1,
          completed: 0,
          failed: 0,
          ambiguous: 0,
          notImplemented: 0,
          lostLease: 0,
        });
        expect((await demands()).length).toBe(beforeSweep + 1);
        const [waiting] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effectId));
        expect(waiting).toMatchObject({
          id: effectId,
          state: "pending",
          leaseToken: null,
          payload: frozen.payload,
          retryAttempts: 0,
          retryGaveUpAt: null,
          lastError: null,
        });
        expect(await unchangedWhileBlocked()).toMatchObject({
          receipt: { id: current.receipt.id },
          steps: current.steps.map((step) => ({ id: step.id, state: "ready" })),
        });
        await expect(acceptResultAttempt(seed.db, acceptance)).resolves.toEqual(admitted);
        return current;
      }
      row.gateCleanup(unknown);
      const cleanup = row.runMirror(cleaning.db);
      const cleanupSettled = Promise.allSettled([cleanup]);
      let successfulSweep: Promise<Awaited<ReturnType<typeof runEffectSweep>>> | undefined;
      const editEntered = barrier();
      const editRelease = barrier();
      try {
        await Promise.race([
          unknown ? row.unknownEntered.wait : row.deleteEntered.wait,
          cleanup.then(() => {
            throw new Error("cleanup did not reach its external gate");
          }),
        ]);
        await assertSessionConnectionFree(cleaning);
        const ready = await waitOnSameEffect(await claim());
        if (unknown) {
          expect((await bGrants())[0]?.status).toBe("dispatch_unknown");
          row.unknownRelease.release();
          await Promise.race([
            row.deleteEntered.wait,
            cleanup.then(() => {
              throw new Error("unknown settlement skipped the revoke gate");
            }),
          ]);
          await assertSessionConnectionFree(cleaning);
          expect((await bGrants())[0]?.status).toBe("confirmed");
          expect(await waitOnSameEffect(await claim())).toMatchObject({
            receipt: { id: ready.receipt.id },
            steps: ready.steps.map((step) => ({ id: step.id, state: "ready" })),
          });
        }
        expect(row.granted.has(`channel:${withdrawn.id}`)).toBe(true);
        expect(
          (await accessOps()).filter(
            (op) => op.receipt.principalId === withdrawn.id && op.receipt.accessIntent === "revoke",
          ),
        ).toMatchObject([{ status: "dispatch_unknown" }]);
        row.deleteRelease.release();
        await cleanup;
        expect(row.granted).toEqual(new Set([`user:${owner.id}`]));
        expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeEdits);
        setEnvGatedSlackFakeHooks(row.fakeStateId, {
          beforeCanvasEdit: async () => {
            editEntered.release();
            await editRelease.wait;
          },
        });
        const resumed = await claim();
        expect(resumed.id).toBe(effectId);
        successfulSweep = runEffectSweep(applying.db, { claimedEffects: [resumed] });
        const observedSuccess = Promise.allSettled([successfulSweep]);
        await Promise.race([
          editEntered.wait,
          successfulSweep.then(() => {
            throw new Error("effect did not reach its real Canvas content dispatch");
          }),
        ]);
        await assertSessionConnectionFree(applying);
        expect(row.granted).toEqual(new Set([`user:${owner.id}`]));
        expect(await revisions()).toEqual(beforeRevisions);
        editRelease.release();
        const [settled] = await observedSuccess;
        if (settled.status !== "fulfilled")
          throw new Error("Result effect did not settle after cleanup");
        expect(settled.value).toEqual({
          claimed: 1,
          completed: 1,
          failed: 0,
          ambiguous: 0,
          notImplemented: 0,
          lostLease: 0,
        });
        const confirmed = await receipt();
        expect(confirmed.receipt.id).toBe(ready.receipt.id);
        expect(confirmed.steps.every((step) => step.state === "confirmed")).toBe(true);
        expect(confirmed.steps.map((step) => step.logicalRegionKind)).toEqual(["title", "body"]);
        expect(new Set(confirmed.steps.map((step) => step.logicalStepKey)).size).toBe(
          confirmed.steps.length,
        );
        expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(
          beforeEdits + confirmed.steps.length,
        );
        const observationIds = confirmed.steps.map((step) =>
          must(step.readBackObservationId, "confirmed step read-back missing"),
        );
        expect(new Set(observationIds).size).toBe(2);
        const observations = await seed.db
          .select()
          .from(documentObservations)
          .where(inArray(documentObservations.id, observationIds));
        expect(observations).toHaveLength(2);
        for (const observation of observations) {
          expect(observation).toMatchObject({
            bindingId: row.binding.id,
            documentId: row.document.id,
            projectId: row.scaffold.projectId,
            availability: "available",
          });
        }
        const finalRevisions = await revisions();
        expect(finalRevisions.slice(0, beforeRevisions.length)).toEqual(beforeRevisions);
        const newRevisions = finalRevisions.slice(beforeRevisions.length);
        expect(newRevisions).toHaveLength(2);
        expect(new Set(observations.map((item) => item.documentRevisionId))).toEqual(
          new Set(newRevisions.map((item) => item.id)),
        );
        const baseRevision = must(beforeRevisions.at(-1), "base revision missing");
        const renamed = must(newRevisions[0], "title read-back revision missing");
        const applied = must(newRevisions[1], "body read-back revision missing");
        expect(renamed).toMatchObject({
          version: baseRevision.version + 1,
          title: exactProposal.title,
          canonicalMarkdown: baseRevision.canonicalMarkdown,
        });
        expect(applied).toMatchObject({
          version: baseRevision.version + 2,
          title: exactProposal.title,
          canonicalMarkdown: normalizeCanvasBody(exactProposal.canonicalMarkdown),
        });
        expect(
          observationIds.map(
            (id) =>
              must(
                observations.find((item) => item.id === id),
                "step observation missing",
              ).documentRevisionId,
          ),
        ).toEqual([renamed.id, applied.id]);
        expect(confirmed.receipt.resultingObservationId).toBe(observationIds[1]);
        const [appliedProposal] = await seed.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, exactProposal.id));
        expect(appliedProposal).toMatchObject({ state: "applied", appliedRevisionId: applied.id });
        const [currentDocument] = await seed.db
          .select()
          .from(documents)
          .where(eq(documents.id, row.document.id));
        expect(currentDocument).toMatchObject({
          currentRevisionId: applied.id,
          version: applied.version,
          title: applied.title,
        });
        const afterRemote = await row.fake.canvasesDownloadHtml({
          canvas_id: row.entity.externalId,
        });
        expect(afterRemote.title).toBe(exactProposal.title);
        expect(afterRemote.html).not.toBe(beforeRemote.html);
        expect(afterRemote.html).toContain("Reviewed body written exactly once after B is absent.");
        expect(await reviews()).toMatchObject([
          {
            id: pendingReview[0]?.id,
            commandId: acceptance.commandId,
            state: "committed",
            documentPublication: null,
          },
        ]);
        const [effect] = await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effectId));
        expect(effect).toMatchObject({ state: "succeeded", payload: frozen.payload });
        const acceptedEvents = await seed.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, row.scaffold.taskId), eq(events.eventType, "ResultAccepted")),
          );
        expect(acceptedEvents).toHaveLength(1);
        await expect(acceptResultAttempt(seed.db, acceptance)).resolves.toMatchObject({
          replayed: true,
        });
        expect(await claimEffects(applying.db, { effectIds: [effectId], limit: 1 })).toEqual([]);
        const beforeReplay = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
        expect(
          await runEffectSweep(applying.db, {
            kinds: ["result_document_apply"],
            effectIds: [effectId],
            limit: 1,
          }),
        ).toEqual({
          claimed: 0,
          completed: 0,
          failed: 0,
          ambiguous: 0,
          notImplemented: 0,
          lostLease: 0,
        });
        expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeReplay);
        expect(await revisions()).toEqual(finalRevisions);
        expect(await receipt()).toEqual(confirmed);
        expect(await reviews()).toHaveLength(1);
        expect(
          await seed.db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, row.scaffold.taskId), eq(events.eventType, "ResultAccepted")),
            ),
        ).toEqual(acceptedEvents);
        expect(
          (
            await seed.db
              .select()
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, row.scaffold.taskId),
                  eq(taskEffects.effectKind, "result_document_apply"),
                ),
              )
          ).map((item) => item.id),
        ).toEqual([effectId]);
      } finally {
        row.unknownRelease.release();
        row.deleteRelease.release();
        editRelease.release();
        setEnvGatedSlackFakeHooks(row.fakeStateId, {});
        await cleanupSettled;
        if (successfulSweep) await Promise.allSettled([successfulSweep]);
      }
    },
    180_000,
  );
});
