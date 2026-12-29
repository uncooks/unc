import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { insertFixtureCredential } from "../helpers/fixture-authority";
import {
  foldExpiringCanvasGrantReceipts,
  lockCanvasAccessRetentionOwners,
} from "@/server/integrations/slack/canvas-access-retention";
import { flushBackgroundWork } from "@/server/engine/background";
import { dispatchFakeSlackAttempt } from "../helpers/fake-slack";
import { seedSlackTaskChannel } from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasMirrorLanes, runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies preserve production callbacks at the test boundary */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { must } from "../helpers/assert";
import { formatDocumentRevisionRef } from "@/lib/unc-ref";
import type { JsonValue } from "@/lib/json-value";
import type { Tx } from "@/server/task-state/tx";
import {
  beginCanvasProviderDispatch,
  canvasProviderAttempt,
  canvasDispatchCredentialFence,
} from "@/server/integrations/slack/canvas-dispatch";
import { claimEditableCanvasPulls } from "@/server/integrations/slack/canvas-round-trip-service";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import {
  seedProjectFixture,
  insertTaskWithBaselineState,
  loadBaselineLifecycleEvent,
  insertPendingEffect,
  expireLease,
} from "../helpers/postgres-task-state";
import {
  assertProviderDispatchLease,
  beginProviderDispatchLease,
  ProviderDispatchLeaseExpired,
  type ProviderDispatchLease,
  prepareProviderDispatchAccount,
  PROVIDER_DISPATCH_MARGIN_MS,
  SLACK_PROVIDER_CALL_MAX_MS,
} from "@/server/db/provider-dispatch-lease";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  prepareHardDelete,
  settleHardDelete,
  markAccountHardDeletionStarted,
  startProjectHardDeletion,
  type HardDeleteScope,
} from "@/server/engine/hard-delete";
import { claimEffects, type ClaimedTaskEffect } from "@/server/task-state/effects/claim";
import { completeEffect, failEffect, markDispatched } from "@/server/task-state/effects/lease";
import { ulid } from "ulid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { ProviderEntityError } from "@/server/integrations/provider-entities";
import {
  CANVAS_MIRROR_DEBOUNCE_MS,
  CANVAS_MIRROR_MAX_WAIT_MS,
} from "@/server/integrations/slack/canvas-mirror";
import { canvasBindingWorkJob } from "@/server/integrations/slack/due-work/canvas";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  accountIntegrations,
  projects,
  documents,
  members,
  users,
  resultAttempts,
  slackCanvasPublishRequests,
  slackCanvasPublicationDocuments,
  taskAttachments,
  documentBindings,
  integrationEntities,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationOutbox,
  integrationUserNotices,
  taskChannels,
  taskSubscriptions,
  tasks,
  taskStates,
} from "@/server/db/schema";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman, mcpCreateDocument } from "@/server/engine/documents";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import { readCanvasPublicationEvidence } from "@/server/integrations/slack/canvas-publication-proof";
import { mapIdentityByAdmin } from "@/server/integrations/slack/identity";
import { resolveMcpSession } from "@/server/mcp/session";
import { getMcpJwtSecret, signMcpJwt, verifyMcpJwt } from "@/server/mcp/auth";
import { dispatchTaskEffectsAndWait } from "@/server/trpc/e2e-task-effects";
import * as slackTransport from "@/server/integrations/slack/client";
import { drainDueJob, drainRetentionJobs } from "../helpers/drain-due-job";
import {
  allocateAccessOp,
  claimBindingWork,
  ownedBindingId,
  providerScopeIdentity,
  type SystemOpTarget,
} from "@/server/integrations/provider-sync-storage";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";

import { flattenSlackBindingContext, SlackApiError } from "@/server/integrations/slack/client";
import { slackCoordinatesSchema } from "@/server/integrations/slack/routing-types";
import { channelRoutingKey } from "@/server/integrations/routing/channels";
import { withCanvasTaskLocks } from "@/server/integrations/slack/canvas-lock";
import { appRouter } from "@/server/trpc/router";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { resolveTaskState } from "@/server/task-state/resolve";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { buildMcpSession, scaffoldTask, scaffoldTaskView } from "../helpers/fixtures";
import {
  createSlackCanvasImportSource,
  createSlackCoreHarness,
  slackCoreMessage,
  SLACK_CORE,
} from "../helpers/slack-core";
import {
  readCanvasAccessEntitlements,
  withCanvasAccessState,
} from "@/server/integrations/slack/canvas-access-entitlements";
import * as canvasAccess from "@/server/integrations/slack/canvas-access-entitlements";
import * as syncStorage from "@/server/integrations/provider-sync-storage";
import { isJsonObject, jsonValueSchema } from "@/lib/json-value";
import { resolveCanvasBindingHost } from "@/server/integrations/slack/canvas-binding-state";
import { refreshCanvasPublicationDestinationNames } from "@/server/integrations/slack/canvas-publication-labels";
import { closeTaskChannel } from "@/server/integrations/outbound/channels";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import {
  barrier,
  withProviderLeaseClock,
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type Barrier,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  readCanvasBindingRow,
  seedActiveCanvasBinding,
  seedCanvasSystemOp,
} from "../helpers/provider";
import {
  bindTaskToSlackConversation,
  seedSlackBinding,
  seedSlackIntegration,
  seedSlackProjectAccess,
} from "../helpers/slack";

interface CommitGate {
  db: AppDb;
  bodyDone: Promise<void>;
  commit(): void;
}

/** Hold a production transaction after its body so its full lock set stays observable. */
function gateBeforeCommit(
  session: PostgresSession,
  when?: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<boolean>,
): CommitGate {
  const done = barrier();
  const mayCommit = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          // The due-row claim commits before the document owner transaction reaches this gate.
          if (
            Array.isArray(result) &&
            result.length > 0 &&
            result.every((row: object) => "claimToken" in row && "documentId" in row)
          )
            return result;
          if (when && !(await when(tx))) return result;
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
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

function rejectionOf(result: PromiseSettledResult<unknown>): Error {
  if (result.status === "fulfilled") throw new Error("expected a rejection");
  return result.reason instanceof Error ? result.reason : new Error(String(result.reason));
}

/**
 * Canvas access is the set of every candidate task's open refs. These
 * specs race the access reconcile pass against the writers that change that
 * set, and the pass's lease and allocation transactions against the final
 * project deletion transaction, on real PostgreSQL.
 */
describePostgres("Canvas access reconcile races", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let mirror: PostgresSession;
  let writer: PostgresSession;
  let gate: PostgresSession;
  let control: PostgresSession;
  let taskNumber = 12_000;
  /** Barriers a failed case must still open so teardown is not left waiting. */
  let openBarriers: Barrier[] = [];
  let coreDisposals: (() => void)[] = [];

  beforeEach(async () => {
    env = await createPostgresTestEnv({
      label: "canvas_access_reconcile",
      schema: { kind: "app" },
    });
    seeder = await env.session("access seeder");
    mirror = await env.session("access mirror pass");
    writer = await env.session("access set writer");
    gate = await env.session("access row gate");
    control = await env.session("access trigger control");
    setTestDb(seeder.db);
  }, 180_000);

  afterEach(async () => {
    for (const open of openBarriers) open.release();
    openBarriers = [];
    for (const dispose of coreDisposals) dispose();
    coreDisposals = [];
    await gate.query("ROLLBACK").catch(() => undefined);
    await control.query("ROLLBACK").catch(() => undefined);
    setTestDb(null);
    await env.destroy();
  });

  function hold(): Barrier {
    const b = barrier();
    openBarriers.push(b);
    return b;
  }

  /**
   * A live, editable Canvas owned by task A (project X, channel CA), attached
   * to task B (project Y, same Slack installation, channel CB). A's grant is
   * confirmed unless `ownerGranted: false`; B's grant is seeded only with
   * `hostGranted`. Without `withHost` there is no task B.
   */
  async function seedAccessCanvas(
    opts: { withHost?: boolean; ownerGranted?: boolean; hostGranted?: boolean } = {},
  ) {
    const withHost = opts.withHost ?? true;
    taskNumber += 1;
    const owner = await scaffoldTask(seeder.db, {
      withoutCheckout: true,
      repository: false,
      taskNumber,
      taskSlug: `canvas-access-owner-${String(taskNumber)}`,
      withWorker: false,
    });
    const slack = await seedSlackIntegration(seeder.db, owner);
    await bindTaskToSlackConversation(seeder.db, owner, slack.binding, {
      channel: `CACCA${String(taskNumber)}`,
      ts: "1700000000.000001",
    });
    await updateTaskPolicy(seeder.db, owner.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "optional",
    });
    const ownerChannel = `CACCA${String(taskNumber)}`;
    const ownerRef = await seedSlackTaskChannel(seeder.db, owner, {
      channel: ownerChannel,
      ts: "1700000000.000001",
    });
    const session = buildMcpSession(owner, "coordinator", { taskDeliveryCode: "not_required" });
    const document = await mcpCreateDocument(seeder.db, session, {
      title: "Access race Canvas",
      kind: "canvas",
      body: "Initial body.",
      rationale: "Seed an access race Canvas.",
    });
    await runCanvasSyncDrainLane(seeder.db);
    const bindingId = ownedBindingId(document.id, 1);
    const actor = { projectId: owner.projectId, userId: owner.userId };

    let host: Awaited<ReturnType<typeof scaffoldTask>> | null = null;
    let hostBindingId: string | null = null;
    const hostChannel = `CACCB${String(taskNumber)}`;
    if (withHost) {
      taskNumber += 1;
      host = await scaffoldTask(seeder.db, {
        withoutCheckout: true,
        accountId: owner.accountId,
        userId: owner.userId,
        taskNumber,
        taskSlug: `canvas-access-host-${String(taskNumber)}`,
        withWorker: false,
      });
      await seedSlackProjectAccess(seeder.db, slack.integration, host.projectId);
      const hostBinding = await seedSlackBinding(seeder.db, host, slack.integration);
      hostBindingId = hostBinding.id;
      await bindTaskToSlackConversation(seeder.db, host, hostBinding, {
        channel: hostChannel,
        ts: "1700000000.000002",
      });
      const hostRef = await seedSlackTaskChannel(seeder.db, host, {
        channel: hostChannel,
        ts: "1700000000.000002",
      });
      // The owner's channel remains the newest automatic destination.
      await seeder.query("UPDATE task_channels SET created_at = $1 WHERE id = $2", [
        new Date("2020-01-01T00:00:00.000Z"),
        hostRef.id,
      ]);
      await grantDocumentAttachmentAsHuman(seeder.db, actor, {
        documentId: document.id,
        taskId: host.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
    }

    const canvasId = `FACC${String(taskNumber)}`;
    const seeded = await seedActiveCanvasBinding(seeder.db, {
      accountId: owner.accountId,
      projectId: owner.projectId,
      bindingId,
      documentId: document.id,
      documentRevisionId: document.revision.id,
      accountIntegrationId: slack.integration.id,
      projectIntegrationId: slack.binding.id,
      providerScopeId: slack.providerScopeId,
      externalId: canvasId,
      refId: ownerRef.id,
      principal: { kind: "channel", id: ownerChannel },
      bindingState: "live",
      conversionPhase: "editable",
      seedGrant: opts.ownerGranted ?? true,
    });
    if (opts.hostGranted) {
      await seedCanvasSystemOp(seeder.db, {
        accountId: owner.accountId,
        projectId: owner.projectId,
        bindingId,
        generation: 1,
        boundary: "confirmed",
        accountIntegrationId: slack.integration.id,
        projectIntegrationId: slack.binding.id,
        providerScopeId: slack.providerScopeId,
        integrationEntityId: seeded.entity.id,
        target: canvasId,
        principal: { kind: "channel", id: hostChannel },
        intent: "grant",
      });
    }
    // Every hook above armed the document; the work row is due.
    await runCanvasSyncDrainLane(seeder.db);
    return {
      owner,
      host,
      hostBindingId,
      slack,
      actor,
      document,
      bindingId,
      canvasId,
      entityId: seeded.entity.id,
      ownerChannel,
      hostChannel,
    };
  }

  type AccessFixture = Awaited<ReturnType<typeof seedAccessCanvas>>;

  function sweepWith(client: FakeSlackClient, db: AppDb, offsetMs = 120_000) {
    return runCanvasMirrorLanes(db, {
      now: () => new Date(Date.now() + offsetMs),
      clientFactory: () => client,
    });
  }

  /** Drain what the writers armed and sweep until quiet, on a clock past every backoff. */
  async function settle(
    client: FakeSlackClient,
    observer?: {
      beforePass(pass: number): Promise<void>;
      afterPass(pass: number): Promise<void>;
    },
  ) {
    const passes: { pass: number; drain: number; processed: number }[] = [];
    for (let pass = 1; pass <= 6; pass += 1) {
      await observer?.beforePass(pass);
      const drain = await runCanvasSyncDrainLane(seeder.db);
      const { processed } = await sweepWith(client, seeder.db, 3_600_000 * pass);
      passes.push({ pass, drain, processed });
      await observer?.afterPass(pass);
    }
    return passes;
  }

  async function elapseCompletedCanvasCalls(bindingId: string) {
    await seeder.query(
      `UPDATE integration_action_receipt_steps s SET dispatch_claim_expires_at=clock_timestamp()-interval '1 second', provider_dispatch_lease_until=clock_timestamp()-interval '1 second'
      FROM integration_action_receipts r WHERE r.id=s.receipt_id AND r.document_binding_id=$1`,
      [bindingId],
    );
    for (const table of ["document_bindings", "document_binding_work"])
      await seeder.query(
        `UPDATE ${table} SET provider_dispatch_lease_until=clock_timestamp()-interval '1 second' WHERE ${table === "document_bindings" ? "id" : "binding_id"}=$1`,
        [bindingId],
      );
  }

  async function finishProjectDeletion(fixture: AccessFixture, client: FakeSlackClient) {
    const { cleanupProjectCanvasMirrors } =
      await import("@/server/integrations/slack/canvas-mirror");
    await cleanupProjectCanvasMirrors(seeder.db, fixture.owner.projectId, {
      clientFactory: () => client,
    });
    // Only the settled provider calls' leases end; the deletion clock is untouched.
    await elapseCompletedCanvasCalls(fixture.bindingId);
    await drainDueJob(seeder.db, "hard-deletion-completion", new Date(Date.now() + 10 * 60_000));
  }

  /** Every access call as `method:principal`, in call order. */
  function accessCalls(client: FakeSlackClient): string[] {
    return client.calls
      .filter((call) => call.method.startsWith("canvases.access"))
      .map((call) => {
        const args = call.args as { channel_ids?: string[]; user_ids?: string[] };
        return `${call.method}:${args.channel_ids?.[0] ?? args.user_ids?.[0] ?? "?"}`;
      });
  }

  /** The committed access ledger of a binding, by principal then ordinal. */
  function accessLedger(bindingId: string) {
    return env.readCommitted<{
      principal: string;
      intent: string;
      ordinal: number;
      status: string;
    }>(
      `SELECT r.principal_kind || ':' || r.principal_id AS principal,
              r.access_intent AS intent,
              r.access_ordinal AS ordinal,
              COALESCE(s.state::text, 'no_step') AS status
         FROM integration_action_receipts r
         LEFT JOIN integration_action_receipt_steps s
           ON s.receipt_id = r.id AND s.project_id = r.project_id AND s.sequence = 1
        WHERE r.document_binding_id = $1 AND r.access_key IS NOT NULL
        ORDER BY principal, ordinal`,
      [bindingId],
    );
  }

  /** Pause the fake's `canvases.access.set` for one principal until released. */
  function pauseAccessSet(client: FakeSlackClient, principal: string) {
    const gate = accessGate(principal);
    const original = client.canvasesAccessSet.bind(client);
    client.canvasesAccessSet = dispatchFakeSlackAttempt(async (opts) => {
      await gate.at(opts);
      return original(opts);
    });
    return gate.handle;
  }

  function pauseAccessDelete(client: FakeSlackClient, principal: string) {
    const gate = accessGate(principal);
    const original = client.canvasesAccessDelete.bind(client);
    client.canvasesAccessDelete = dispatchFakeSlackAttempt(async (opts) => {
      await gate.at(opts);
      return original(opts);
    });
    return gate.handle;
  }

  /** Park the first access call for `principal` until `proceed`. */
  function accessGate(principal: string) {
    const reached = hold();
    const proceed = hold();
    return {
      at: async (opts: { channel_ids?: string[]; user_ids?: string[] }) => {
        if (opts.channel_ids?.[0] === principal || opts.user_ids?.[0] === principal) {
          reached.release();
          await proceed.wait;
        }
      },
      handle: {
        reached: reached.wait,
        proceed: () => {
          proceed.release();
        },
      },
    };
  }

  async function archiveForRetention(taskId: string): Promise<void> {
    await seeder.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "user",
        planGate: "none",
        assessMode: "none",
        finishedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000),
      })
      .where(eq(taskStates.taskId, taskId));
  }

  /** Production deletion includes the shared preparation and high-water settlement. */
  function finalProjectDeletion(
    db: AppDb,
    { accountId, projectId, userId }: AccessFixture["owner"],
  ) {
    const transport = vi
      .spyOn(slackTransport, "defaultSlackClientFactory")
      .mockImplementation(() => createFakeSlackClient());
    return createRemoteDeletion(db, repositoryDeletionOwner(db))
      .remove({
        target: { kind: "project", accountId, projectId },
        actorUserId: userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      })
      .finally(() => {
        transport.mockRestore();
      });
  }

  async function projectRowsLeft(fixture: AccessFixture) {
    const [row] = await env.readCommitted<{
      bindings: number;
      work: number;
      receipts: number;
      steps: number;
    }>(
      `SELECT (SELECT count(*)::int FROM document_bindings WHERE id = $1) AS bindings,
              (SELECT count(*)::int FROM document_binding_work WHERE binding_id = $1) AS work,
              (SELECT count(*)::int FROM integration_action_receipts WHERE document_binding_id = $1 OR project_id = $2) AS receipts,
              (SELECT count(*)::int FROM integration_action_receipt_steps WHERE project_id = $2) AS steps`,
      [fixture.bindingId, fixture.owner.projectId],
    );
    return row;
  }

  /** Internal journal fixtures: production creation, claiming and authority establish the lease. */
  async function dispatchEffectFixture() {
    const project = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, project, { number: 1 });
    const lifecycleEventId = await loadBaselineLifecycleEvent(seeder, taskId);
    const effectId = await insertPendingEffect(seeder, {
      taskId,
      lifecycleEventId,
      kind: "queue_hint",
      target: "dispatch-lease-proof",
    });
    const effect = must(
      (
        await claimEffects(mirror.db, {
          lane: "db",
          effectIds: [effectId],
          limit: 1,
        })
      )[0],
      "provider lease effect was not claimed",
    );
    expect(effect.id).toBe(effectId);
    return { project, taskId, effect };
  }

  async function beginEffectAttempt(
    fixture: Awaited<ReturnType<typeof dispatchEffectFixture>>,
    effect: ClaimedTaskEffect,
    maxCallMs: number,
  ) {
    return mirror.db.transaction(async (tx) => {
      await prepareProviderDispatchAccount(tx, fixture.project.accountId);
      await lockNormalWorkProjects(tx, [fixture.project.projectId]);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId))
        .for(TASK_ROW_LOCK);
      return beginProviderDispatchLease(
        tx,
        {
          kind: "effect",
          id: effect.id,
          leaseToken: effect.leaseToken,
        },
        maxCallMs,
      );
    });
  }

  async function committedEffectLease(effectId: string) {
    return must(
      (
        await env.readCommitted<{
          state: string;
          lease_token: string | null;
          lease_expires_at: string | null;
          dispatched_at: string | null;
          provider_dispatch_started_at: string;
          provider_dispatch_lease_until: string;
        }>(
          `SELECT state, lease_token, lease_expires_at, dispatched_at,
              provider_dispatch_started_at::text, provider_dispatch_lease_until::text
         FROM task_effects WHERE id = $1`,
          [effectId],
        )
      )[0],
      "committed effect missing",
    );
  }

  /** Use the registered deletion preparation and guard, never an imitation lease predicate. */
  function settleDispatchScope(scope: HardDeleteScope) {
    return writer.db.transaction(async (tx) => {
      await prepareHardDelete(tx, scope);
      return settleHardDelete(tx, scope);
    });
  }

  function effectDeletionScope(fixture: Awaited<ReturnType<typeof dispatchEffectFixture>>) {
    return { taskIds: [fixture.taskId], projectIds: [fixture.project.projectId] };
  }

  it("repair preflight owns a failed op against another Retry and a real worker claim, then sends once", async () => {
    const { registerFixtureOutboundProvider, fixtureOutboundControls, outboundBarrier } =
      await import("../helpers/fixture-provider-outbound");
    const { getIntegrationProvider, registerIntegrationProvider } =
      await import("@/server/integrations/routing/registry");
    const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
    const { createIntegrationOutboxDispatchJob } =
      await import("@/server/integrations/outbound/processor");
    registerFixtureOutboundProvider();
    fixtureOutboundControls.reset();
    const s = await scaffoldTask(seeder.db, { withoutCheckout: true, withWorker: false });
    const key = randomUUID(),
      provider = `repair-lease-${randomUUID()}`;
    await insertFixtureCredential(seeder.db, {
      id: key,
      projectId: s.projectId,
      label: "Repair race",
    });
    const base = must(
      getIntegrationProvider("fixture-outbound").channelKinds?.plain,
      "outbound fixture missing",
    );
    const spec = must(base.outbound, "outbound spec missing");
    const preflight = outboundBarrier();
    let refusing = true;
    let pause = true;
    registerIntegrationProvider({
      id: provider,
      source: "webhook",
      eventTypes: {},
      channelKinds: {
        plain: {
          ...base,
          outbound: {
            ...spec,
            handlers: {
              ...spec.handlers,
              post: {
                dispatch(op, input, ctx) {
                  return must(
                    ctx.dispatch,
                    "physical dispatch boundary missing",
                  )(() =>
                    must(spec.handlers.post, "post handler missing").dispatch(op, input, ctx),
                  );
                },
              },
            },
            errorCodes: ["preflight_blocked"],
            async prepareSend() {
              if (refusing) return { refused: "preflight_blocked" };
              if (pause) await preflight.wait();
              return { evidence: { current: true } };
            },
          },
        },
      },
    });
    const [channel] = await seeder.db
      .insert(taskChannels)
      .values({
        taskId: s.taskId,
        provider,
        kind: "plain",
        coordinates: { connectionKey: key, conversation: "repair" },
        logicalKey: `repair:${key}`,
        result: false,
      })
      .returning();
    const op = await seeder.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId: must(channel, "repair channel missing").id },
        op: "post",
        payload: { op: "post", text: "Repair" },
        actor: { kind: "system" },
        idempotencyKey: ulid(),
      }),
    );
    const worker = createIntegrationOutboxDispatchJob(mirror.db);
    for (const claimed of await worker.claim(mirror.db, { limit: 10 })) await worker.run(claimed);
    expect(
      await env.readCommitted("SELECT status FROM integration_outbox WHERE id=$1", [op.id]),
    ).toEqual([{ status: "failed" }]);
    refusing = false;
    const repair = privateLineageAdmin(writer.db, s.accountId, s.userId).integrationOutbox.retry({
      opId: op.id,
    });
    const observed = Promise.allSettled([repair]);
    try {
      await Promise.race([
        preflight.reached,
        repair.then(() => {
          throw new Error("repair did not reach preflight");
        }),
      ]);
      await assertSessionConnectionFree(writer);
      expect(
        await env.readCommitted(
          "SELECT claim_token IS NOT NULL AS claimed, provider_dispatch_lease_until > clock_timestamp() AS leased FROM integration_outbox WHERE id=$1",
          [op.id],
        ),
      ).toEqual([{ claimed: true, leased: true }]);
      await expect(
        privateLineageAdmin(control.db, s.accountId, s.userId).integrationOutbox.retry({
          opId: op.id,
        }),
      ).rejects.toThrow(/another repair or delivery worker holds it/);
      expect(await worker.claim(mirror.db, { limit: 10 })).toEqual([]);
      expect(fixtureOutboundControls.calls).toHaveLength(0);
    } finally {
      pause = false;
      preflight.release();
    }
    await repair;
    const competing = createIntegrationOutboxDispatchJob(control.db);
    const claims = await Promise.all([
      worker.claim(mirror.db, { limit: 10 }),
      competing.claim(control.db, { limit: 10 }),
    ]);
    expect(claims.flat().map((row) => row.id)).toEqual([op.id]);
    for (const row of claims[0]) await worker.run(row);
    for (const row of claims[1]) await competing.run(row);
    expect(await observed).toMatchObject([{ status: "fulfilled" }]);
    expect(fixtureOutboundControls.calls.map((row) => row.id)).toEqual([op.id]);
    expect(
      await env.readCommitted("SELECT status FROM integration_outbox WHERE id=$1", [op.id]),
    ).toEqual([{ status: "sent" }]);
  }, 180_000);

  it("dispatch lease P1 retains older A through shorter B, retry, claim release and known completion", async () => {
    const fixture = await dispatchEffectFixture();
    const a = await beginEffectAttempt(fixture, fixture.effect, SLACK_PROVIDER_CALL_MAX_MS);
    const admission = await mirror.db.transaction(async (tx) => {
      await prepareProviderDispatchAccount(tx, fixture.project.accountId);
      await lockNormalWorkProjects(tx, [fixture.project.projectId]);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId))
        .for(TASK_ROW_LOCK);
      return assertProviderDispatchLease(tx, a, fixture.project);
    });
    expect(typeof admission.original).toBe("boolean");
    expect(admission.original).toBe(false);
    const original = await committedEffectLease(fixture.effect.id);
    expect(new Date(original.provider_dispatch_lease_until).getTime()).toBe(
      new Date(a.deadlineAt).getTime() + PROVIDER_DISPATCH_MARGIN_MS,
    );
    const dispatched = await markDispatched(mirror.db, {
      id: fixture.effect.id,
      leaseToken: fixture.effect.leaseToken,
    });
    if (dispatched.outcome !== "applied")
      throw new Error("first attempt dispatch marker lost its lease");
    expect((await committedEffectLease(fixture.effect.id)).dispatched_at).not.toBeNull();
    const retried = await failEffect(mirror.db, {
      effect: dispatched.effect,
      leaseToken: fixture.effect.leaseToken,
      error: "controlled provider attempt failure",
      reconciliation: null,
    });
    expect(retried).toMatchObject({ outcome: "applied", classification: "pending" });
    expect(await committedEffectLease(fixture.effect.id)).toMatchObject({
      state: "pending",
      lease_token: null,
      lease_expires_at: null,
      dispatched_at: null,
      provider_dispatch_lease_until: original.provider_dispatch_lease_until,
    });
    const second = must(
      (
        await claimEffects(mirror.db, {
          lane: "db",
          effectIds: [fixture.effect.id],
          limit: 1,
          now: await effectRetryClock(mirror.db, { effectIds: [fixture.effect.id] }),
        })
      )[0],
      "retry did not reclaim exact effect",
    );
    expect(second.id).toBe(fixture.effect.id);
    expect(second.leaseToken).not.toBe(fixture.effect.leaseToken);
    const b = await beginEffectAttempt(fixture, second, 1_000);
    expect(new Date(b.deadlineAt).getTime()).toBeLessThan(new Date(a.deadlineAt).getTime());
    expect(await committedEffectLease(second.id)).toMatchObject({
      provider_dispatch_lease_until: original.provider_dispatch_lease_until,
    });
    expect(
      await completeEffect(mirror.db, { id: second.id, leaseToken: second.leaseToken }),
    ).toMatchObject({ outcome: "applied" });
    expect(await committedEffectLease(second.id)).toMatchObject({
      state: "succeeded",
      lease_token: null,
      lease_expires_at: null,
      provider_dispatch_lease_until: original.provider_dispatch_lease_until,
    });
    expect(await settleDispatchScope(effectDeletionScope(fixture))).toEqual({
      status: "deferred",
      reason: "cleanup_unavailable",
    });
    expect(
      await completeEffect(mirror.db, {
        id: fixture.effect.id,
        leaseToken: fixture.effect.leaseToken,
      }),
    ).toEqual({ outcome: "lost_lease" });
    expect(await committedEffectLease(second.id)).toMatchObject({
      provider_dispatch_lease_until: original.provider_dispatch_lease_until,
    });
  }, 180_000);

  it("dispatch lease P2 blocks deletion independently of expired claims and terminal bookkeeping", async () => {
    const fixture = await dispatchEffectFixture();
    await beginEffectAttempt(fixture, fixture.effect, SLACK_PROVIDER_CALL_MAX_MS);
    const original = await committedEffectLease(fixture.effect.id);
    await expireLease(seeder, fixture.effect.id);
    expect(await settleDispatchScope(effectDeletionScope(fixture))).toEqual({
      status: "deferred",
      reason: "cleanup_unavailable",
    });
    expect(
      await completeEffect(mirror.db, {
        id: fixture.effect.id,
        leaseToken: fixture.effect.leaseToken,
      }),
    ).toMatchObject({ outcome: "applied" });
    expect(await committedEffectLease(fixture.effect.id)).toMatchObject({
      state: "succeeded",
      lease_token: null,
      lease_expires_at: null,
      provider_dispatch_lease_until: original.provider_dispatch_lease_until,
    });
    expect(await settleDispatchScope(effectDeletionScope(fixture))).toEqual({
      status: "deferred",
      reason: "cleanup_unavailable",
    });
    // Exact test-owned expiry setup, not evidence of any remote outcome.
    const expired = await seeder.query<{ id: string }>(
      `UPDATE task_effects SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second'
        WHERE id = $1 AND provider_dispatch_lease_until::text = $2 RETURNING id`,
      [fixture.effect.id, original.provider_dispatch_lease_until],
    );
    expect(expired).toEqual([{ id: fixture.effect.id }]);
    expect(await settleDispatchScope(effectDeletionScope(fixture))).toEqual({ status: "ready" });
  }, 180_000);

  it("dispatch lease P3 uses the database wall clock and the separate strict SQL boundary contract", async () => {
    const fixture = await dispatchEffectFixture();
    await beginEffectAttempt(fixture, fixture.effect, SLACK_PROVIDER_CALL_MAX_MS);
    const original = await committedEffectLease(fixture.effect.id);
    expect(
      await completeEffect(mirror.db, {
        id: fixture.effect.id,
        leaseToken: fixture.effect.leaseToken,
      }),
    ).toMatchObject({ outcome: "applied" });
    expect(await settleDispatchScope(effectDeletionScope(fixture))).toEqual({
      status: "deferred",
      reason: "cleanup_unavailable",
    });
    // One materialized DB timestamp proves the SQL operator contract. It does not
    // claim two separate volatile production-guard clock reads occur at equality.
    expect(
      await seeder.query<{ equal_active: boolean; future_active: boolean; past_active: boolean }>(
        `WITH boundary AS MATERIALIZED (SELECT clock_timestamp() AS at)
       SELECT coalesce(at > at, false) AS equal_active,
              coalesce(at + interval '1 microsecond' > at, false) AS future_active,
              coalesce(at - interval '1 microsecond' > at, false) AS past_active FROM boundary`,
      ),
    ).toEqual([{ equal_active: false, future_active: true, past_active: false }]);
    const expired = await seeder.query<{ id: string }>(
      `UPDATE task_effects SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second'
        WHERE id = $1 AND provider_dispatch_lease_until::text = $2 RETURNING id`,
      [fixture.effect.id, original.provider_dispatch_lease_until],
    );
    expect(expired).toEqual([{ id: fixture.effect.id }]);
    expect(await settleDispatchScope(effectDeletionScope(fixture))).toEqual({ status: "ready" });
  }, 180_000);

  it("dispatch lease P6 includes an account with zero projects and its null-project outbox owner", async () => {
    const accountId = `lease-only-account-${ulid()}`;
    const userId = `lease-only-user-${ulid()}`;
    await seeder.query(
      "INSERT INTO accounts (id, slug, created_at) VALUES ($1, $1, clock_timestamp())",
      [accountId],
    );
    await seeder.query("INSERT INTO users (id, name, email) VALUES ($1, $1, $2)", [
      userId,
      `${userId}@example.com`,
    ]);
    const noticeId = randomUUID();
    const outboxId = randomUUID();
    const token = ulid();
    // Internal owner fixtures only: no normal send authority or provider outcome is fabricated.
    await seeder.db.insert(integrationUserNotices).values({
      id: noticeId,
      accountId,
      provider: "slack",
      connectionKey: "lease-only-connection",
      principalUserId: userId,
      recipientProviderUserId: "U_LEASE_ONLY",
      accessTarget: { kind: "connection", frozen: { accountId } },
      body: "Account-only journal fixture",
      idempotencyKey: noticeId,
    });
    await seeder.db.insert(integrationOutbox).values({
      id: outboxId,
      accountId,
      projectId: null,
      taskId: null,
      subjectKind: "connection_user",
      recipientProviderUserId: "U_LEASE_ONLY",
      userNoticeId: noticeId,
      destination: {
        provider: "slack",
        kind: "user",
        logicalKey: "lease-only-user",
        connection: { accountId, provider: "slack", connectionKey: "lease-only-connection" },
        coordinates: { user: "U_LEASE_ONLY" },
      },
      op: "user_notice",
      payload: { op: "user_notice", noticeId },
      idempotencyKey: outboxId,
      status: "sending",
      claimToken: token,
      claimExpiresAt: sql`clock_timestamp() + interval '5 minutes'`,
    });
    const lease = await mirror.db.transaction(async (tx) => {
      await prepareProviderDispatchAccount(tx, accountId);
      return beginProviderDispatchLease(
        tx,
        { kind: "outbox", id: outboxId, claimToken: token },
        SLACK_PROVIDER_CALL_MAX_MS,
      );
    });
    expect(lease).toMatchObject({ accountId, projectId: null });
    const admission = await mirror.db.transaction(async (tx) => {
      await prepareProviderDispatchAccount(tx, accountId);
      return assertProviderDispatchLease(tx, lease, { accountId });
    });
    expect(typeof admission.original).toBe("boolean");
    expect(admission.original).toBe(false);
    expect(
      await env.readCommitted<{ count: number }>(
        "SELECT count(*)::int AS count FROM projects WHERE account_id = $1",
        [accountId],
      ),
    ).toEqual([{ count: 0 }]);
    const scope = { accountIds: [accountId], taskIds: [], projectIds: [] };
    expect(await settleDispatchScope(scope)).toEqual({
      status: "deferred",
      reason: "cleanup_unavailable",
    });
    const changed = await seeder.query<{ id: string }>(
      `UPDATE integration_outbox SET status = 'failed', claim_token = NULL, claim_expires_at = NULL
        WHERE id = $1 AND claim_token = $2 RETURNING id`,
      [outboxId, token],
    );
    expect(changed).toEqual([{ id: outboxId }]);
    expect(await settleDispatchScope(scope)).toEqual({
      status: "deferred",
      reason: "cleanup_unavailable",
    });
    const expired = await seeder.query<{ id: string }>(
      `UPDATE integration_outbox SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second'
        WHERE id = $1 AND account_id = $2 RETURNING id`,
      [outboxId, accountId],
    );
    expect(expired).toEqual([{ id: outboxId }]);
    expect(await settleDispatchScope(scope)).toEqual({ status: "ready" });
  }, 180_000);

  /** P4/P5 own native documents through an actual signed, routed core occurrence. */
  async function seedCanonicalDispatchCanvas() {
    taskNumber += 1;
    const ownerChannel = `CDISPATCH${String(taskNumber)}`;
    const rootTs = "1800000000.000100";
    const event = slackCoreMessage({ channel: ownerChannel, ts: rootTs });
    const core = await createSlackCanvasImportSource(seeder.db, {
      event,
      fake: {
        members: { [ownerChannel]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] },
        replies: { [`${ownerChannel}:${rootTs}`]: [event] },
      },
    }).catch(async (error: unknown) => {
      // Failure-only admission evidence excludes provider payloads and message text.
      const admission = await seeder.query<{
        inbox_id: string;
        delivery_id: string | null;
        status: string | null;
        decision: string | null;
        reason: string | null;
      }>(
        `SELECT i.id AS inbox_id, d.id AS delivery_id, d.status, d.decision, d.reason
           FROM integration_inbox i
           LEFT JOIN integration_inbox_deliveries d ON d.inbox_id = i.id
          WHERE i.provider = 'slack'
          ORDER BY i.created_at, i.id`,
      );
      console.error("dispatch_canvas_admission_failed", JSON.stringify(admission));
      throw error;
    });
    coreDisposals.push(() => {
      core.dispose();
    });
    expect(core.channel.status).toBe("active");
    expect(core.sourceAuthority.channel.id).toBe(core.channel.id);
    expect(core.sourceAuthority.inboxId).toBeTruthy();
    expect(core.sourceAuthority.deliveryId).toBeTruthy();
    await flushBackgroundWork();
    const owner = await scaffoldTaskView(seeder.db, core.scaffold, core.task.id);
    const [agent] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, owner.coordinator.id));
    if (!agent || agent.runtimeId !== core.runtimeId) throw new Error("routed coordinator missing");
    expect(owner.coordinator.id).toBe(agent.id);
    await updateTaskPolicy(seeder.db, owner.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "optional",
    });
    const session = buildMcpSession(owner, "coordinator", {
      agent,
      runtimeId: core.runtimeId,
      taskOrigin: "channel",
      taskDeliveryCode: "not_required",
    });
    const document = await mcpCreateDocument(seeder.db, session, {
      title: "Dispatch lease native Canvas",
      kind: "canvas",
      body: "Initial body.",
      rationale: "Exercise the actual core-channel dispatch lease boundary.",
    });
    await runCanvasSyncDrainLane(seeder.db);
    // Discover the binding the real drain created; no synthetic owner or generation.
    const created = await seeder.db
      .select()
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.documentId, document.id),
          eq(documentBindings.projectId, owner.projectId),
          eq(documentBindings.origin, "owned"),
          ne(documentBindings.state, "removed"),
        ),
      );
    expect(created).toHaveLength(1);
    const binding = must(created[0], "canonical native Canvas drain did not create its binding");
    const state = must(
      (await readCanvasBindingRow(seeder.db, binding.id))?.state,
      "canonical Canvas generation is missing",
    );
    const context = must(
      await loadSlackBindingContext(seeder.db, {
        bindingId: core.sourceAuthority.installation.projectIntegrationId,
        projectId: owner.projectId,
      }),
      "canonical Canvas installation context is missing",
    );
    expect(binding.accountIntegrationId).toBe(context.integration.id);
    expect(binding.projectIntegrationId).toBe(context.binding.id);
    const providerScopeId = must(binding.providerScopeId, "canonical Canvas scope is missing");
    const canvasId = `FDISPATCH${String(taskNumber)}`;
    // Only physical provider entity/editable state is seeded, after legitimate
    // provisioning. The initial access grant must come from the real sweep.
    const seeded = await seedActiveCanvasBinding(seeder.db, {
      accountId: owner.accountId,
      projectId: owner.projectId,
      bindingId: binding.id,
      documentId: document.id,
      documentRevisionId: document.revision.id,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      providerScopeId,
      externalId: canvasId,
      refId: null,
      principal: { kind: "channel", id: ownerChannel },
      generation: state.generation,
      bindingState: "live",
      conversionPhase: "editable",
      seedGrant: false,
    });
    expect(seeded.grant).toBeNull();
    await runCanvasSyncDrainLane(seeder.db);
    async function closeOwnerChannel(db: AppDb) {
      const before = must(
        (
          await env.readCommitted<{ count: number }>(
            "SELECT count(*)::int AS count FROM canvas_sync_requests WHERE document_id = $1",
            [document.id],
          )
        )[0],
        "pre-close demand count missing",
      );
      await withCanvasAccessState(
        db,
        seeded.binding,
        canvasId,
        async (tx) => {
          await closeTaskChannel(tx, core.channel.id, "channel_archived");
        },
        { additionalAuthorityFences: [canvasDispatchCredentialFence(seeded.binding)] },
      );
      const closed = must(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, core.channel.id)))[0],
        "closed core channel missing",
      );
      expect(closed.status).toBe("closed");
      expect(
        await env.readCommitted<{ count: number }>(
          "SELECT count(*)::int AS count FROM canvas_sync_requests WHERE document_id = $1",
          [document.id],
        ),
      ).toEqual([{ count: before.count + 1 }]);
    }
    return {
      owner,
      document,
      bindingId: binding.id,
      canvasId,
      ownerChannel,
      generation: state.generation,
      slack: { integration: context.integration, binding: context.binding, providerScopeId },
      closeOwnerChannel,
    };
  }

  it("dispatch lease precision classifies fresh and recovery action starts within one millisecond", async () => {
    const fixture = await seedCanonicalDispatchCanvas();
    const claim = await claimForAllocation(fixture);
    const binding = must(
      (await readCanvasBindingRow(seeder.db, fixture.bindingId))?.binding,
      "precision binding missing",
    );
    const options = {
      workFence: claim.fence,
      allocationFence: true,
      additionalAuthorityFences: [canvasDispatchCredentialFence(binding)],
    };
    // Allocate and journal uncertainty through production; no provider write or confirmation.
    const dispatched = await withCanvasAccessState(
      mirror.db,
      binding,
      fixture.canvasId,
      async (tx) => {
        await lockNormalWorkProjects(tx, [fixture.owner.projectId]);
        const allocated = await syncStorage.allocateSystemOp(tx, claim.fence, {
          target: { ...claim.target, generation: fixture.generation },
          operation: "replace",
          providerOperation: "canvases.edit",
          payload: { canvas_id: fixture.canvasId, changes: [] },
        });
        expect(allocated.joined).toBe(false);
        return syncStorage.dispatchSystemOp(tx, claim.fence, {
          op: allocated.op,
          providerTargetId: fixture.canvasId,
          providerPayload: { canvas_id: fixture.canvasId, changes: [] },
          maxCallMs: 120_000,
        });
      },
      options,
    );
    expect(dispatched.ownsDispatch).toBe(true);
    expect(dispatched.op.status).toBe("dispatch_unknown");
    const actualLease = must(dispatched.op.dispatchLease, "action dispatch lease missing");
    const step = must(dispatched.op.step, "action dispatch step missing");
    expect(actualLease.startedAt).toMatch(/\.\d{6}Z$/);
    expect(actualLease.deadlineAt).toMatch(/\.\d{6}Z$/);
    const assertLease = (lease: ProviderDispatchLease, at?: string) =>
      withCanvasAccessState(
        mirror.db,
        binding,
        fixture.canvasId,
        (tx) =>
          at === undefined
            ? assertProviderDispatchLease(tx, lease, fixture.owner)
            : withProviderLeaseClock(tx, at, () =>
                assertProviderDispatchLease(tx, lease, fixture.owner),
              ),
        options,
      );

    // Controlled journal-time fixture, relative to the DB clock. These exact
    // microseconds are not a fake production clock or remote outcome evidence.
    const timing = must(
      (
        await seeder.query<{
          started_at: string;
          deadline_at: string;
          recovery_started_at: string;
          recovery_deadline_at: string;
          dispatched_at: string;
          equality_deadline_at: string;
          high_water: string;
          same_millisecond: boolean;
          expired_started_at: string;
          expired_deadline_at: string;
        }>(
          `WITH origin AS MATERIALIZED (
             SELECT date_trunc('second', clock_timestamp()) - interval '1 second' AS at
           ), changed AS (
             UPDATE integration_action_receipt_steps
                SET provider_dispatch_started_at = origin.at + interval '0.123100 seconds',
                    dispatched_at = origin.at + interval '0.123500 seconds',
                    provider_dispatch_lease_until = origin.at + interval '125.123100 seconds'
               FROM origin
              WHERE id = $1 AND receipt_id = $2 AND dispatch_token = $3
                AND state = 'dispatch_unknown' AND confirmed_at IS NULL
              RETURNING provider_dispatch_started_at AS start, dispatched_at AS dispatch,
                        provider_dispatch_lease_until AS high_water
           ) SELECT
             to_char(start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at,
             to_char((start + interval '120 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline_at,
             to_char((dispatch + interval '0.000400 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recovery_started_at,
             to_char((dispatch + interval '60.000400 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recovery_deadline_at,
             to_char(dispatch AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS dispatched_at,
             to_char((dispatch + interval '60 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS equality_deadline_at,
             to_char(high_water AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS high_water,
             date_trunc('milliseconds', start) = date_trunc('milliseconds', dispatch)
               AND date_trunc('milliseconds', dispatch) = date_trunc('milliseconds', dispatch + interval '0.000400 seconds') AS same_millisecond,
             to_char((start - interval '2 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_started_at,
             to_char((start - interval '1 second') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_deadline_at
             FROM changed`,
          [step.id, dispatched.op.receipt.id, claim.fence.token],
        )
      )[0],
      "controlled action timing missing",
    );
    expect(timing.same_millisecond).toBe(true);
    expect(timing.started_at).toMatch(/\.123100Z$/);
    expect(timing.dispatched_at).toMatch(/\.123500Z$/);
    expect(timing.recovery_started_at).toMatch(/\.123900Z$/);
    expect(timing.high_water).toMatch(/\.123100Z$/);
    const a: ProviderDispatchLease = {
      ...actualLease,
      startedAt: timing.started_at,
      deadlineAt: timing.deadline_at,
    };
    expect(await assertLease(a)).toMatchObject({ original: false, freshActionStep: true });

    // The same valid older lease loses freshness when the persisted current
    // attempt changes, even though the older high-water still covers its budget.
    expect(
      await seeder.query<{ id: string }>(
        `UPDATE integration_action_receipt_steps SET provider_dispatch_started_at = $2::timestamptz
          WHERE id = $1 AND dispatch_token = $3 RETURNING id`,
        [step.id, timing.recovery_started_at, claim.fence.token],
      ),
    ).toEqual([{ id: step.id }]);
    expect(await assertLease(a)).toMatchObject({ original: false, freshActionStep: false });
    const recovery: ProviderDispatchLease = {
      ...a,
      startedAt: timing.recovery_started_at,
      deadlineAt: timing.recovery_deadline_at,
    };
    expect(await assertLease(recovery)).toMatchObject({ original: true, freshActionStep: false });

    // Exact equality remains fresh; recovery requires strict start > dispatch.
    expect(
      await seeder.query<{ id: string }>(
        `UPDATE integration_action_receipt_steps SET provider_dispatch_started_at = dispatched_at
          WHERE id = $1 AND dispatch_token = $2 RETURNING id`,
        [step.id, claim.fence.token],
      ),
    ).toEqual([{ id: step.id }]);
    expect(
      await assertLease({
        ...a,
        startedAt: timing.dispatched_at,
        deadlineAt: timing.equality_deadline_at,
      }),
    ).toMatchObject({ original: false, freshActionStep: true });

    if (a.owner.kind !== "action_step") throw new Error("action precision owner mismatch");
    await expect(
      assertLease({ ...a, owner: { ...a.owner, dispatchToken: ulid() } }),
    ).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);
    await expect(
      assertLease({ ...a, owner: { ...a.owner, receiptId: `receipt_${ulid()}` } }),
    ).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);
    await expect(assertLease({ ...a, accountId: `other-${ulid()}` })).rejects.toBeInstanceOf(
      ProviderDispatchLeaseExpired,
    );
    await expect(assertLease({ ...a, deadlineAt: a.startedAt })).rejects.toBeInstanceOf(
      ProviderDispatchLeaseExpired,
    );
    await expect(
      assertLease({
        ...a,
        startedAt: timing.expired_started_at,
        deadlineAt: timing.expired_deadline_at,
      }),
    ).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);

    const shorter = await withCanvasAccessState(
      mirror.db,
      binding,
      fixture.canvasId,
      (tx) => beginProviderDispatchLease(tx, a.owner, 1_000),
      options,
    );
    expect(shorter.startedAt).toMatch(/\.\d{6}Z$/);
    expect(shorter.deadlineAt).toMatch(/\.\d{6}Z$/);
    expect(
      await env.readCommitted<{
        exact_start: boolean;
        exact_duration: boolean;
        earlier_deadline: boolean;
        later_start: boolean;
        high_water: string;
        state: string;
        receipt_state: string;
        confirmed_at: string | null;
        confirmed_provider_identity: string | null;
      }>(
        `SELECT provider_dispatch_started_at = $2::timestamptz AS exact_start,
                $3::timestamptz - $2::timestamptz = interval '1 second' AS exact_duration,
                $3::timestamptz < $4::timestamptz AS earlier_deadline,
                provider_dispatch_started_at > $5::timestamptz AS later_start,
                to_char(provider_dispatch_lease_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS high_water,
                s.state, r.state AS receipt_state, s.confirmed_at::text, r.confirmed_provider_identity
           FROM integration_action_receipt_steps s
           JOIN integration_action_receipts r ON r.id = s.receipt_id
          WHERE s.id = $1`,
        [step.id, shorter.startedAt, shorter.deadlineAt, a.deadlineAt, a.startedAt],
      ),
    ).toEqual([
      {
        exact_start: true,
        exact_duration: true,
        earlier_deadline: true,
        later_start: true,
        high_water: timing.high_water,
        state: "dispatch_unknown",
        receipt_state: "ambiguous",
        confirmed_at: null,
        confirmed_provider_identity: null,
      },
    ]);
    expect(await assertLease(a)).toMatchObject({ original: false, freshActionStep: false });
    // Validate the short attempt at its explicit DB start.
    expect(await assertLease(shorter, shorter.startedAt)).toMatchObject({
      original: true,
      freshActionStep: false,
    });
    // Exact sub-millisecond deadline survives the app layer's millisecond Date projection.
    await withCanvasAccessState(
      mirror.db,
      binding,
      fixture.canvasId,
      async (tx) => {
        await tx.execute(sql`SAVEPOINT precision_boundary`);
        try {
          const micro = await tx.execute<{ deadline: string; before: string; after: string }>(sql`
          SELECT
            to_char((${a.startedAt}::timestamptz + interval '800 microseconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline,
            to_char((${a.startedAt}::timestamptz + interval '799 microseconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS before,
            to_char((${a.startedAt}::timestamptz + interval '801 microseconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS after
        `);
          const boundary = must(micro.rows[0], "boundary timing missing");
          const lease = { ...a, deadlineAt: boundary.deadline };
          await tx
            .update(integrationActionReceiptSteps)
            .set({
              providerDispatchStartedAt: sql`${lease.startedAt}::timestamptz`,
              providerDispatchLeaseUntil: sql`${lease.deadlineAt}::timestamptz + (${PROVIDER_DISPATCH_MARGIN_MS} * interval '1 millisecond')`,
            })
            .where(eq(integrationActionReceiptSteps.id, step.id));
          const stored = must(
            (
              await tx
                .select()
                .from(integrationActionReceiptSteps)
                .where(eq(integrationActionReceiptSteps.id, step.id))
            )[0],
            "boundary step missing",
          );
          // Drizzle Date truncates .123900 to .123; production reads coverage as exact SQL text.
          expect(must(stored.providerDispatchStartedAt, "start missing").toISOString()).toMatch(
            /\.123Z$/,
          );
          expect(
            must(stored.providerDispatchLeaseUntil, "high-water missing").toISOString(),
          ).toMatch(/\.123Z$/);
          expect(lease.deadlineAt).toMatch(/\.123900Z$/);
          const exact = await tx.execute<{ startedAt: string; deadlineAt: string }>(sql`
            SELECT
              to_char(provider_dispatch_started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startedAt",
              to_char((provider_dispatch_lease_until - (${PROVIDER_DISPATCH_MARGIN_MS} * interval '1 millisecond'))
                AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "deadlineAt"
            FROM integration_action_receipt_steps WHERE id = ${step.id}
          `);
          const roundTripped = { ...lease, ...must(exact.rows[0], "exact stored timing missing") };
          expect(roundTripped).toEqual(lease);
          const check = () => assertProviderDispatchLease(tx, roundTripped, fixture.owner);
          const valid = await withProviderLeaseClock(tx, boundary.before, check);
          expect(valid).toMatchObject({
            remainingMs: 0.001,
            original: false,
            freshActionStep: true,
          });
          await expect(withProviderLeaseClock(tx, boundary.deadline, check)).rejects.toBeInstanceOf(
            ProviderDispatchLeaseExpired,
          );
          await expect(withProviderLeaseClock(tx, boundary.after, check)).rejects.toBeInstanceOf(
            ProviderDispatchLeaseExpired,
          );
        } finally {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT precision_boundary`);
          await tx.execute(sql`RELEASE SAVEPOINT precision_boundary`);
        }
      },
      options,
    );

    expect(
      await seeder.query<{ id: string }>(
        `UPDATE integration_action_receipt_steps
            SET dispatch_claim_expires_at = clock_timestamp() - interval '1 second'
          WHERE id = $1 AND dispatch_token = $2 RETURNING id`,
        [step.id, claim.fence.token],
      ),
    ).toEqual([{ id: step.id }]);
    await expect(assertLease(a)).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);
  }, 180_000);

  type DispatchCanvasFixture = Pick<AccessFixture, "bindingId" | "canvasId" | "ownerChannel">;

  /** The fake transport honors the real production socket gate for these lease races. */
  function gatedAccessClient(fixture: DispatchCanvasFixture, beforeRevoke?: () => Promise<void>) {
    const client = createFakeSlackClient({ canvasId: fixture.canvasId });
    const grant = client.canvasesAccessSet.bind(client);
    const revoke = client.canvasesAccessDelete.bind(client);
    client.canvasesAccessSet = (input, attempt) => {
      if (!attempt?.dispatch) throw new Error("grant has no production physical gate");
      attempt.signal?.throwIfAborted();
      return attempt.dispatch(() => grant(input));
    };
    client.canvasesAccessDelete = async (input, attempt) => {
      if (!attempt?.dispatch) throw new Error("revoke has no production physical gate");
      await beforeRevoke?.();
      attempt.signal?.throwIfAborted();
      return attempt.dispatch(() => revoke(input));
    };
    return client;
  }

  async function committedPullLease(bindingId: string) {
    return must(
      (
        await env.readCommitted<{
          id: string;
          pull_lease_token: string | null;
          pull_lease_expires_at: string | null;
          provider_dispatch_started_at: string;
          provider_dispatch_lease_until: string;
        }>(
          `SELECT id, pull_lease_token, pull_lease_expires_at::text,
              provider_dispatch_started_at::text, provider_dispatch_lease_until::text
         FROM document_bindings WHERE id = $1`,
          [bindingId],
        )
      )[0],
      "committed pull lease missing",
    );
  }

  async function prepareNormalPullAttempt(fixture: DispatchCanvasFixture) {
    // A due-time fixture is not a claim: the actual production claimer must win it.
    const due = await seeder.query<{ id: string }>(
      `UPDATE document_bindings SET next_pull_at = clock_timestamp() - interval '1 second'
        WHERE id = $1 AND pull_lease_token IS NULL RETURNING id`,
      [fixture.bindingId],
    );
    expect(due).toEqual([{ id: fixture.bindingId }]);
    const pull = must(
      (await claimEditableCanvasPulls(mirror.db, { limit: 20 })).find(
        (row) => row.binding.id === fixture.bindingId,
      ),
      "normal pull claim missing",
    );
    const lease = await beginCanvasProviderDispatch(
      mirror.db,
      pull.binding,
      fixture.canvasId,
      {
        kind: "canvas_pull",
        id: fixture.bindingId,
        leaseToken: must(pull.binding.pullLeaseToken, "pull token missing"),
      },
      {
        accountIntegrationId: pull.integration.id,
        projectIntegrationId: pull.projectBinding.id,
        lifecycleRevision: pull.integration.lifecycleRevision,
        accessRevision: pull.integration.accessRevision,
        bindingRevision: pull.projectBinding.bindingRevision,
      },
    );
    const committed = await committedPullLease(fixture.bindingId);
    expect(committed.pull_lease_token).toBe(pull.binding.pullLeaseToken);
    expect(new Date(committed.provider_dispatch_lease_until).getTime()).toBe(
      new Date(lease.deadlineAt).getTime() + PROVIDER_DISPATCH_MARGIN_MS,
    );
    return { pull, lease, committed };
  }

  function committedRestrictiveStep(fixture: DispatchCanvasFixture) {
    return env.readCommitted<{
      receipt_id: string;
      step_id: string;
      state: string;
      account_integration_id: string;
      project_integration_id: string;
      provider_scope_id: string;
      document_binding_id: string;
      access_generation: number;
      principal_id: string;
      provider_target_id: string;
      provider_payload: JsonValue;
      provider_payload_hash: string;
      logical_intent: JsonValue;
      provider_dispatch_lease_until: string;
    }>(
      `SELECT r.id AS receipt_id, s.id AS step_id, s.state,
               r.account_integration_id, r.project_integration_id, r.provider_scope_id,
               r.document_binding_id, r.access_generation, r.principal_id,
               s.provider_target_id, s.provider_payload, s.provider_payload_hash, s.logical_intent,
               s.provider_dispatch_lease_until::text
          FROM integration_action_receipts r JOIN integration_action_receipt_steps s ON s.receipt_id = r.id
         WHERE r.document_binding_id = $1 AND r.access_intent = 'revoke'
           AND r.principal_kind = 'channel' AND r.principal_id = $2
         ORDER BY r.access_ordinal`,
      [fixture.bindingId, fixture.ownerChannel],
    );
  }

  /** Call-through tracing of exported seams; no authority or provider result is replaced. */
  function observeInitialAccess(fixture: Awaited<ReturnType<typeof seedCanonicalDispatchCanvas>>) {
    const events: { pass: number; boundary: number | null; event: string; data: JsonValue }[] = [];
    let pass = 0;
    let boundarySequence = 0;
    const boundaries: number[] = [];
    const restorers: (() => void)[] = [];
    const record = (event: string, data: JsonValue) => {
      events.push({ pass, boundary: boundaries.at(-1) ?? null, event, data });
    };
    const relevant = (op: syncStorage.SystemOp) =>
      op.receipt.documentBindingId === fixture.bindingId &&
      op.receipt.principalKind === "channel" &&
      op.receipt.principalId === fixture.ownerChannel;
    const opSummary = (op: syncStorage.SystemOp) => ({
      id: op.receipt.id,
      status: op.status,
      ordinal: op.receipt.accessOrdinal,
      principalKind: op.receipt.principalKind,
      principalId: op.receipt.principalId,
      intent: op.receipt.accessIntent,
      stepId: op.step?.id ?? null,
      stepState: op.step?.state ?? null,
    });
    const inventorySummary = (
      inventory: Awaited<ReturnType<typeof canvasAccess.readCanvasAccessInventory>>,
    ) => ({
      operations: inventory.operations.map((op) => {
        const unknown = inventory.operations
          .filter(
            (other) =>
              canvasAccess.sameCanvasPhysicalPrincipal(op, other) &&
              other.status === "dispatch_unknown",
          )
          .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
        return {
          ...opSummary(op),
          unknownSamePhysicalCount: unknown.length,
          unknownSelectedSelf: unknown[0]?.receipt.id === op.receipt.id,
        };
      }),
      effectiveAccess: inventory.effectiveAccess.map((entry) => ({
        principalKind: entry.principal.kind,
        principalId: entry.principal.id,
        confirmed: entry.confirmed,
        unresolved: entry.unresolved,
        outstanding: entry.outstanding,
      })),
      readyGrantCount: inventory.readyGrants.length,
      outstandingCount: inventory.outstanding.length,
      bindingAuthorizes: inventory.authorizingBindingIds.includes(fixture.bindingId),
    });
    const actual = {
      withState: canvasAccess.withCanvasAccessState,
      readState: canvasAccess.readCanvasAccessState,
      inventory: canvasAccess.readCanvasAccessInventory,
      witnessMatches: canvasAccess.canvasAccessWitnessMatches,
      oppositeWitness: canvasAccess.canvasAccessOppositeWitness,
      samePhysicalPrincipal: canvasAccess.sameCanvasPhysicalPrincipal,
      allocate: syncStorage.allocateAccessOp,
      join: syncStorage.joinSystemOp,
      dispatch: syncStorage.dispatchSystemOp,
      recovery: syncStorage.leaseSystemOpRecovery,
      supersede: syncStorage.supersedeSystemOp,
    };
    async function tracedState<T>(
      db: syncStorage.SyncDb,
      binding: canvasAccess.CanvasEntitlementBinding,
      canvasId: string | null,
      run: (
        tx: Tx,
        state: Awaited<ReturnType<typeof canvasAccess.readCanvasAccessState>>,
      ) => Promise<T>,
      options: canvasAccess.CanvasAccessLockOptions = {},
    ): Promise<T> {
      if (binding.id !== fixture.bindingId || canvasId !== fixture.canvasId)
        return actual.withState(db, binding, canvasId, run, options);
      return actual.withState(
        db,
        binding,
        canvasId,
        async (tx, state) => {
          const boundary = ++boundarySequence;
          boundaries.push(boundary);
          const desiredHas = (kind: string | null, id: string | null) =>
            state.entitlements.desired.some(
              (principal) => principal.kind === kind && principal.id === id,
            );
          const frozenEntityPresent = "integrationEntityId" in binding;
          const frozenEntity = frozenEntityPresent ? binding.integrationEntityId : undefined;
          record("locked_state_enter", {
            desiredHasTarget: desiredHas("channel", fixture.ownerChannel),
            restrictive:
              state.inventory.outstanding.some((entry) => !desiredHas(entry.kind, entry.id)) ||
              state.inventory.readyGrants.some(
                (op) =>
                  op.receipt.principalKind !== null &&
                  op.receipt.principalId !== null &&
                  !desiredHas(op.receipt.principalKind, op.receipt.principalId),
              ),
            frozenEntityPresent,
            entityMatches:
              frozenEntityPresent &&
              state.inventory.bindings.find((owner) => owner.id === binding.id)
                ?.integrationEntityId === frozenEntity,
            inventory: inventorySummary(state.inventory),
          });
          try {
            const result = await run(tx, state);
            record("locked_state_return", {});
            return result;
          } catch (error) {
            record("locked_state_throw", {
              accessCallSkipped: error instanceof Error && error.name === "AccessCallSkipped",
            });
            throw error;
          } finally {
            boundaries.pop();
          }
        },
        options,
      );
    }
    const retain = (restore: () => void) => {
      restorers.push(restore);
    };
    const stateSpy = vi
      .spyOn(canvasAccess, "withCanvasAccessState")
      .mockImplementation(tracedState);
    retain(() => {
      stateSpy.mockClear();
      stateSpy.mockRestore();
    });
    const readSpy = vi
      .spyOn(canvasAccess, "readCanvasAccessState")
      .mockImplementation(async (...args) => {
        const result = await actual.readState(...args);
        if (args[1].id === fixture.bindingId && args[2] === fixture.canvasId)
          record("read_state_return", {
            desiredHasTarget: result.entitlements.desired.some(
              (principal) => principal.kind === "channel" && principal.id === fixture.ownerChannel,
            ),
            inventory: inventorySummary(result.inventory),
          });
        return result;
      });
    retain(() => {
      readSpy.mockClear();
      readSpy.mockRestore();
    });
    const inventorySpy = vi
      .spyOn(canvasAccess, "readCanvasAccessInventory")
      .mockImplementation(async (...args) => {
        const result = await actual.inventory(...args);
        if (args[1].id === fixture.bindingId && args[2] === fixture.canvasId)
          record("inventory_return", inventorySummary(result));
        return result;
      });
    retain(() => {
      inventorySpy.mockClear();
      inventorySpy.mockRestore();
    });
    const witnessSpy = vi
      .spyOn(canvasAccess, "canvasAccessWitnessMatches")
      .mockImplementation((op, operations) => {
        const result = actual.witnessMatches(op, operations);
        if (relevant(op)) {
          const logical = op.step?.logicalIntent;
          const witness = logical && isJsonObject(logical) ? logical.settledOppositeEffect : null;
          const expected = actual.oppositeWitness(op, operations);
          const unknown = operations
            .filter(
              (other) =>
                actual.samePhysicalPrincipal(op, other) && other.status === "dispatch_unknown",
            )
            .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
          record("witness_matches_return", {
            op: opSummary(op),
            matches: result,
            unknownCount: unknown.length,
            unknownSelectedSelf: unknown[0]?.receipt.id === op.receipt.id,
            witnessPresent: witness !== null && witness !== undefined && isJsonObject(witness),
            versionMatches:
              witness !== null &&
              witness !== undefined &&
              isJsonObject(witness) &&
              witness.version === expected.version,
            intentMatches:
              witness !== null &&
              witness !== undefined &&
              isJsonObject(witness) &&
              witness.intent === expected.intent,
            digestMatches:
              witness !== null &&
              witness !== undefined &&
              isJsonObject(witness) &&
              witness.digest === expected.digest,
          });
        }
        return result;
      });
    retain(() => {
      witnessSpy.mockClear();
      witnessSpy.mockRestore();
    });
    const oppositeSpy = vi
      .spyOn(canvasAccess, "canvasAccessOppositeWitness")
      .mockImplementation((op, operations) => {
        const result = actual.oppositeWitness(op, operations);
        if (
          op.receipt.target === fixture.canvasId &&
          op.receipt.principalKind === "channel" &&
          op.receipt.principalId === fixture.ownerChannel
        )
          record("opposite_witness_return", { version: result.version, intent: result.intent });
        return result;
      });
    retain(() => {
      oppositeSpy.mockClear();
      oppositeSpy.mockRestore();
    });
    const allocateSpy = vi
      .spyOn(syncStorage, "allocateAccessOp")
      .mockImplementation(async (...args) => {
        const result = await actual.allocate(...args);
        if (relevant(result.op))
          record("allocate_return", {
            op: opSummary(result.op),
            joined: result.joined,
            witnessPresent: args[2].settledOppositeEffect !== undefined,
          });
        return result;
      });
    retain(() => {
      allocateSpy.mockClear();
      allocateSpy.mockRestore();
    });
    const joinSpy = vi.spyOn(syncStorage, "joinSystemOp").mockImplementation(async (...args) => {
      const result = await actual.join(...args);
      if (relevant(result)) record("join_return", { op: opSummary(result) });
      return result;
    });
    retain(() => {
      joinSpy.mockClear();
      joinSpy.mockRestore();
    });
    const dispatchSpy = vi
      .spyOn(syncStorage, "dispatchSystemOp")
      .mockImplementation(async (...args) => {
        if (relevant(args[2].op)) record("dispatch_enter", { op: opSummary(args[2].op) });
        const result = await actual.dispatch(...args);
        if (relevant(result.op))
          record("dispatch_return", {
            op: opSummary(result.op),
            ownsDispatch: result.ownsDispatch,
          });
        return result;
      });
    retain(() => {
      dispatchSpy.mockClear();
      dispatchSpy.mockRestore();
    });
    const recoverySpy = vi
      .spyOn(syncStorage, "leaseSystemOpRecovery")
      .mockImplementation(async (...args) => {
        const result = await actual.recovery(...args);
        if (relevant(result)) record("recovery_return", { op: opSummary(result) });
        return result;
      });
    retain(() => {
      recoverySpy.mockClear();
      recoverySpy.mockRestore();
    });
    const supersedeSpy = vi
      .spyOn(syncStorage, "supersedeSystemOp")
      .mockImplementation(async (...args) => {
        const result = await actual.supersede(...args);
        if (relevant(args[2]))
          record("supersede_return", {
            before: opSummary(args[2]),
            after: result ? opSummary(result) : null,
          });
        return result;
      });
    retain(() => {
      supersedeSpy.mockClear();
      supersedeSpy.mockRestore();
    });
    async function snapshot(event: string) {
      const binding = must(
        (
          await seeder.db
            .select()
            .from(documentBindings)
            .where(eq(documentBindings.id, fixture.bindingId))
        )[0],
        "trace binding missing",
      );
      record(event, inventorySummary(await actual.inventory(seeder.db, binding, fixture.canvasId)));
    }
    return {
      events,
      async beforePass(number: number) {
        pass = number;
        await snapshot("before_pass");
      },
      async afterPass() {
        await snapshot("after_pass");
      },
      dispose() {
        for (const restore of restorers.reverse()) restore();
      },
    };
  }

  /** Read-only evidence at the unchanged initial-grant boundary; never arms work. */
  async function initialGrantFailureSnapshot(
    fixture: Awaited<ReturnType<typeof seedCanonicalDispatchCanvas>>,
    clockScope: "account" | "project",
    client: FakeSlackClient,
    passes: Awaited<ReturnType<typeof settle>>,
    trace: ReturnType<typeof observeInitialAccess>["events"],
  ) {
    const queries = [
      `SELECT clock_timestamp() AS observed_at, b.id, b.account_id, b.project_id,
       b.document_id, b.account_integration_id, b.project_integration_id,
       b.provider_scope_id, b.integration_entity_id, b.state, b.origin,
       b.failure_code, b.project_binding_revision, b.document_binding_revision,
       b.binding_revision, b.lifecycle_revision,
       b.desired_document_revision_id, b.applied_document_revision_id,
       b.pull_lease_token IS NOT NULL AS pull_claimed, b.pull_lease_expires_at,
       b.next_pull_at, b.provider_dispatch_started_at, b.provider_dispatch_lease_until,
       s.generation, s.mirror_status, s.conversion_phase, s.ref_id,
       s.link_pending, s.next_probe_at, e.external_id, e.provider_scope_id AS entity_scope_id
  FROM document_bindings b
  LEFT JOIN slack_canvas_binding_state s ON s.binding_id = b.id
  LEFT JOIN integration_entities e ON e.id = b.integration_entity_id
 WHERE b.id = $1`,
      `SELECT w.id, w.binding_id, w.project_id, w.work_kind,
       w.dirty_since, w.written_at, w.target_version, w.abandon,
       w.next_attempt_at, w.failure_count, w.last_error_code,
       w.lease_token IS NOT NULL AS claimed, w.lease_expires_at,
       w.provider_dispatch_started_at, w.provider_dispatch_lease_until
  FROM document_binding_work w WHERE w.binding_id = $1 ORDER BY w.work_kind, w.id`,
      `SELECT d.document_id, d.due_at, d.retry_attempts, d.retry_not_before,
       d.retry_first_failed_at, d.retry_gave_up_at,
       d.retry_last_error IS NOT NULL AS has_retry_error,
       d.claim_token IS NOT NULL AS claimed, d.claim_until
  FROM document_sync_drains d JOIN document_bindings b ON b.document_id = d.document_id
 WHERE b.id = $1`,
      `SELECT r.id, r.document_id, r.project_id, r.host_task_id, r.reason,
       r.publication_request_id, r.publication_revision_id, r.access, r.created_at
  FROM canvas_sync_requests r JOIN document_bindings b ON b.document_id = r.document_id
 WHERE b.id = $1 ORDER BY r.id`,
      `SELECT r.id, r.document_binding_id, r.account_integration_id,
       r.project_integration_id, r.provider_scope_id, r.integration_entity_id,
       r.state AS receipt_state, r.access_generation, r.principal_kind, r.principal_id,
       r.access_intent, r.access_ordinal,
       s.id AS step_id, s.sequence, s.state AS step_state,
       s.dispatch_token IS NOT NULL AS dispatch_claimed, s.dispatch_claim_expires_at,
       s.provider_dispatch_started_at, s.provider_dispatch_lease_until,
       s.dispatched_at, s.confirmed_at
  FROM integration_action_receipts r
  LEFT JOIN integration_action_receipt_steps s
    ON s.receipt_id = r.id AND s.project_id = r.project_id
 WHERE r.document_binding_id = $1
 ORDER BY r.access_generation, r.principal_kind, r.principal_id, r.access_ordinal, s.sequence`,
    ];
    const storage = [];
    for (const query of queries) {
      storage.push(await env.readCommitted<Record<string, unknown>>(query, [fixture.bindingId]));
    }
    const binding = must(
      (
        await seeder.db
          .select()
          .from(documentBindings)
          .where(eq(documentBindings.id, fixture.bindingId))
      )[0],
      "diagnostic binding missing",
    );
    const entitlements = await readCanvasAccessEntitlements(seeder.db, binding);
    const hosts = [];
    for (const taskId of entitlements.taskIds) {
      const host = await resolveCanvasBindingHost(seeder.db, binding.projectId, taskId);
      hosts.push({
        taskId,
        present: host !== null,
        scopeMatches:
          host !== null &&
          providerScopeIdentity({
            id: host.sourceInstallation.accountIntegrationId,
            accountId: host.sourceInstallation.accountId,
            provider: "slack",
            externalWorkspaceId: host.sourceInstallation.externalWorkspaceId,
          }).id === binding.providerScopeId,
      });
    }
    const authority = await env.readCommitted<Record<string, unknown>>(
      `SELECT d.state AS document_state, d.task_id AS owner_task_id, d.source_task_id,
              t.id AS task_id, ts.phase, ts.outcome,
              t.integration_origin_channel_key AS origin_logical_key,
              origin_channel.privacy AS origin_privacy,
              c.id AS channel_id, c.logical_key, c.kind, c.status, c.privacy,
              c.access_revision = ai.access_revision AS channel_access_revision_matches,
              c.binding_revision = pi.binding_revision AS channel_binding_revision_matches,
              ai.lifecycle_revision = $2 AS captured_installation_lifecycle_matches,
              ai.access_revision = $3 AS captured_installation_access_matches,
              pi.binding_revision = $4 AS captured_project_binding_matches,
              a.deletion_started_at IS NOT NULL AS account_deleting,
              p.canvas_deletion_started_at IS NOT NULL AS project_deleting
         FROM document_bindings b
         JOIN documents d ON d.id = b.document_id AND d.project_id = b.project_id
         JOIN projects p ON p.id = b.project_id JOIN accounts a ON a.id = p.account_id
         LEFT JOIN tasks t ON t.id IN (d.task_id, d.source_task_id)
         LEFT JOIN task_states ts ON ts.task_id = t.id
         LEFT JOIN task_channels c ON c.task_id = t.id
         LEFT JOIN task_channels origin_channel
           ON origin_channel.task_id = t.id
          AND origin_channel.logical_key = t.integration_origin_channel_key
         LEFT JOIN account_integrations ai ON ai.id = b.account_integration_id
         LEFT JOIN project_integrations pi ON pi.id = b.project_integration_id
        WHERE b.id = $1 ORDER BY t.id, c.id`,
      [
        fixture.bindingId,
        fixture.slack.integration.lifecycleRevision,
        fixture.slack.integration.accessRevision,
        fixture.slack.binding.bindingRevision,
      ],
    );
    const methods: Record<string, number> = {};
    for (const call of client.calls) methods[call.method] = (methods[call.method] ?? 0) + 1;
    console.error(
      "dispatch_canvas_initial_grant_failed",
      JSON.stringify({
        stage: "after_same_six_pass_initial_settle",
        clockScope,
        bindingId: binding.id,
        passes,
        trace,
        methods,
        storage,
        authority,
        hosts,
        entitlements: {
          documentOwnerTaskId: entitlements.documentOwnerTaskId,
          documentSourceTaskId: entitlements.documentSourceTaskId,
          taskIds: entitlements.taskIds,
          desired: entitlements.desired.map(({ kind, id }) => ({ kind, id })),
          reasons: entitlements.reasons.map(({ key, principal, grant, channel, publication }) => ({
            key,
            principal: { kind: principal.kind, id: principal.id },
            grant,
            channelId: channel.id,
            channelStatus: channel.status,
            publicationPresent: publication !== null,
          })),
        },
      }),
    );
  }

  it("read credentials recover on the next attempt after rotation and fence an already prepared read", async () => {
    const fixture = await seedCanonicalDispatchCanvas();
    const client = gatedAccessClient(fixture);
    await settle(client);
    const before = await prepareNormalPullAttempt(fixture);
    const stale = await canvasProviderAttempt(
      mirror.db,
      before.pull.binding,
      fixture.canvasId,
      before.lease,
    );
    await writer.query(
      "UPDATE account_integrations SET lifecycle_revision = lifecycle_revision + 1, access_revision = access_revision + 1 WHERE id = $1",
      [fixture.slack.integration.id],
    );
    await writer.query(
      "UPDATE project_integrations SET binding_revision = binding_revision + 1 WHERE id = $1",
      [fixture.slack.binding.id],
    );
    let reads = 0;
    const read = () => {
      reads += 1;
      return Promise.resolve("read");
    };
    await expect(must(stale.dispatch, "stale read gate missing")(read)).rejects.toBeInstanceOf(
      ProviderDispatchLeaseExpired,
    );
    expect(reads).toBe(0);
    await expect(
      beginCanvasProviderDispatch(
        mirror.db,
        before.pull.binding,
        fixture.canvasId,
        before.lease.owner,
        before.lease.canvasReadCredential,
      ),
    ).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);
    await seeder.query(
      "UPDATE document_bindings SET pull_lease_token = NULL, pull_lease_expires_at = NULL WHERE id = $1 AND pull_lease_token = $2",
      [fixture.bindingId, before.pull.binding.pullLeaseToken],
    );
    const after = await prepareNormalPullAttempt(fixture);
    const fresh = await canvasProviderAttempt(
      mirror.db,
      after.pull.binding,
      fixture.canvasId,
      after.lease,
    );
    await expect(must(fresh.dispatch, "fresh read gate missing")(read)).resolves.toBe("read");
    expect(reads).toBe(1);
    await expect(must(stale.dispatch, "stale read gate missing")(read)).rejects.toBeInstanceOf(
      ProviderDispatchLeaseExpired,
    );
    expect(reads).toBe(1);
  }, 180_000);

  it("dispatch lease P4 refuses paused normal physical starts after either clock but permits exact original cleanup", async () => {
    for (const clockScope of ["account", "project"] as const) {
      const fixture = await seedCanonicalDispatchCanvas();
      const cleanupReached = hold();
      const cleanupMayStart = hold();
      const client = gatedAccessClient(fixture, async () => {
        cleanupReached.release();
        await cleanupMayStart.wait;
      });
      const observer = observeInitialAccess(fixture);
      let initialPasses: Awaited<ReturnType<typeof settle>>;
      try {
        initialPasses = await settle(client, observer);
      } finally {
        observer.dispose();
      }
      if (client.callsTo("canvases.access.set").length !== 1) {
        await initialGrantFailureSnapshot(
          fixture,
          clockScope,
          client,
          initialPasses,
          observer.events,
        );
      }
      expect(client.callsTo("canvases.access.set")).toHaveLength(1);
      expect(await accessLedger(fixture.bindingId)).toEqual([
        {
          principal: `channel:${fixture.ownerChannel}`,
          intent: "grant",
          ordinal: 0,
          status: "confirmed",
        },
      ]);
      const normal = await prepareNormalPullAttempt(fixture);
      const admission = await withCanvasAccessState(
        mirror.db,
        normal.pull.binding,
        fixture.canvasId,
        (tx) => assertProviderDispatchLease(tx, normal.lease, fixture.owner),
        {
          additionalAuthorityFences: [canvasDispatchCredentialFence(normal.pull.binding)],
        },
      );
      expect(typeof admission.original).toBe("boolean");
      expect(admission.original).toBe(false);
      const attempt = await canvasProviderAttempt(
        mirror.db,
        normal.pull.binding,
        fixture.canvasId,
        normal.lease,
      );
      if (!attempt.dispatch) throw new Error("normal pull physical gate missing");
      // Positive control: this exact lease and production gate can initiate before the clock.
      const readsBeforeControl = client.callsTo("canvases.download").length;
      await attempt.dispatch(() => client.canvasesDownloadHtml({ canvas_id: fixture.canvasId }));
      const readsBeforeClock = client.callsTo("canvases.download").length;
      expect(readsBeforeClock).toBe(readsBeforeControl + 1);
      await fixture.closeOwnerChannel(writer.db);
      const cleanup = sweepWith(client, mirror.db);
      const observedCleanup = Promise.allSettled([cleanup]);
      let before: Awaited<ReturnType<typeof committedRestrictiveStep>>[number] | undefined;
      const normalReached = hold();
      const normalMayStart = hold();
      let observedNormal:
        | Promise<
            PromiseSettledResult<Awaited<ReturnType<FakeSlackClient["canvasesDownloadHtml"]>>>[]
          >
        | undefined;
      let refusedPhysicalStarts = 0;
      try {
        await Promise.race([
          cleanupReached.wait,
          observedCleanup.then(() => {
            throw new Error("cleanup ended before reaching its physical gate");
          }),
        ]);
        await assertSessionConnectionFree(mirror);
        before = must(
          (await committedRestrictiveStep(fixture))[0],
          "committed restrictive step missing",
        );
        expect(before).toMatchObject({
          state: "dispatch_unknown",
          account_integration_id: fixture.slack.integration.id,
          project_integration_id: fixture.slack.binding.id,
          provider_scope_id: fixture.slack.providerScopeId,
          document_binding_id: fixture.bindingId,
          access_generation: fixture.generation,
          principal_id: fixture.ownerChannel,
          provider_target_id: fixture.canvasId,
          provider_payload: { canvas_id: fixture.canvasId, channel_ids: [fixture.ownerChannel] },
        });
        expect(before.logical_intent).toMatchObject({
          action: "revoke",
          settledOppositeEffect: { version: 1, intent: "grant" },
        });
        const pendingNormal = (async () => {
          normalReached.release();
          await normalMayStart.wait;
          if (!attempt.dispatch) throw new Error("paused normal physical gate missing");
          return attempt.dispatch(() => {
            refusedPhysicalStarts += 1;
            return client.canvasesDownloadHtml({ canvas_id: fixture.canvasId });
          });
        })();
        observedNormal = Promise.allSettled([pendingNormal]);
        await normalReached.wait;
        if (clockScope === "account")
          await writer.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, fixture.owner.accountId),
          );
        else await startProjectHardDeletion(writer.db, [fixture.owner.projectId]);
        normalMayStart.release();
        await expect(pendingNormal).rejects.toMatchObject({
          code: clockScope === "account" ? "account_deletion_started" : "project_deletion_started",
        });
        expect(refusedPhysicalStarts).toBe(0);
        expect(client.callsTo("canvases.download")).toHaveLength(readsBeforeClock);
        expect(await committedPullLease(fixture.bindingId)).toEqual(normal.committed);
        // The restrictive receipt was already committed; its exact original physical
        // target, credential, generation and opposite-effect witness survive the clock.
      } finally {
        normalMayStart.release();
        cleanupMayStart.release();
        await observedNormal;
        await observedCleanup;
      }
      const settledCleanup = must((await observedCleanup)[0], "cleanup settlement missing");
      if (settledCleanup.status === "rejected") throw settledCleanup.reason;
      expect(client.callsTo("canvases.access.delete")).toHaveLength(1);
      expect(await committedRestrictiveStep(fixture)).toEqual([
        {
          ...must(before, "restrictive identity was not observed before the clock"),
          state: "confirmed",
        },
      ]);
      expect(await accessLedger(fixture.bindingId)).toEqual([
        {
          principal: `channel:${fixture.ownerChannel}`,
          intent: "grant",
          ordinal: 0,
          status: "confirmed",
        },
        {
          principal: `channel:${fixture.ownerChannel}`,
          intent: "revoke",
          ordinal: 1,
          status: "confirmed",
        },
      ]);
    }
  }, 180_000);

  it("dispatch lease P5 retains a prior committed lease when the real post-send authority transaction rolls back", async () => {
    const fixture = await seedCanonicalDispatchCanvas();
    const client = gatedAccessClient(fixture);
    await settle(client);
    expect(client.callsTo("canvases.access.set")).toHaveLength(1);
    expect(await accessLedger(fixture.bindingId)).toEqual([
      {
        principal: `channel:${fixture.ownerChannel}`,
        intent: "grant",
        ordinal: 0,
        status: "confirmed",
      },
    ]);
    const normal = await prepareNormalPullAttempt(fixture);
    const socketQueries: string[] = [];
    const socket = await env.session("post-send rollback physical authority", {
      onQuery: (query) => {
        socketQueries.push(query);
      },
    });
    const responseMayFinish = hold();
    const injectedFailure = new Error("test post-send transaction rollback");
    let physicalStarts = 0;
    let physicalResponse: ReturnType<FakeSlackClient["canvasesDownloadHtml"]> | undefined;
    // Delegate the complete real transaction and its actual Tx identity. Throw only
    // after production invokes the synchronous send, before Drizzle can COMMIT.
    const rollbackAfterSend: AppDb = new Proxy(socket.db, {
      get(source, property, receiver): unknown {
        if (property !== "transaction") return Reflect.get(source, property, receiver);
        return <T>(body: (tx: Tx) => Promise<T>): Promise<T> =>
          socket.db.transaction(async (tx) => {
            const result = await body(tx);
            if (physicalStarts !== 0) throw injectedFailure;
            return result;
          });
      },
    });
    const attempt = await canvasProviderAttempt(
      rollbackAfterSend,
      normal.pull.binding,
      fixture.canvasId,
      normal.lease,
    );
    if (!attempt.dispatch) throw new Error("rollback physical gate missing");
    const readsBeforeSend = client.callsTo("canvases.download").length;
    try {
      await expect(
        attempt.dispatch(() => {
          physicalStarts += 1;
          const started = client.canvasesDownloadHtml({ canvas_id: fixture.canvasId });
          physicalResponse = started.then(async (result) => {
            await responseMayFinish.wait;
            return result;
          });
          return physicalResponse;
        }),
      ).rejects.toBe(injectedFailure);
      expect(physicalStarts).toBe(1);
      expect(client.callsTo("canvases.download")).toHaveLength(readsBeforeSend + 1);
      expect(socketQueries.filter((query) => query.toLowerCase() === "rollback")).toHaveLength(1);
      expect(socketQueries.filter((query) => query.toLowerCase() === "commit")).toEqual([]);
      await assertSessionConnectionFree(socket);
      expect(await committedPullLease(fixture.bindingId)).toEqual(normal.committed);
      expect(
        await settleDispatchScope({
          taskIds: [fixture.owner.taskId],
          projectIds: [fixture.owner.projectId],
        }),
      ).toEqual({ status: "deferred", reason: "cleanup_unavailable" });
      expect(await committedPullLease(fixture.bindingId)).toEqual(normal.committed);
    } finally {
      responseMayFinish.release();
      await physicalResponse;
    }
    expect(physicalResponse).toBeDefined();
  }, 180_000);

  /* ——————————————————— access set writers vs the reconcile pass ——————————————————— */

  it("R1 starts from a settled set: both desired channels granted, no call", async () => {
    const fixture = await seedAccessCanvas({ hostGranted: true });
    const client = createFakeSlackClient({ canvasId: fixture.canvasId });
    await settle(client);
    expect(accessCalls(client)).toEqual([]);
    expect(await accessLedger(fixture.bindingId)).toEqual([
      {
        principal: `channel:${fixture.ownerChannel}`,
        intent: "grant",
        ordinal: 0,
        status: "confirmed",
      },
      {
        principal: `channel:${fixture.hostChannel}`,
        intent: "grant",
        ordinal: 0,
        status: "confirmed",
      },
    ]);
  }, 180_000);

  it("expiry takes the physical entity before either owner and skips a locked sibling before touching the receipt", async () => {
    const fixture = await seedAccessCanvas();
    const host = must(fixture.host, "expiry peer project missing");
    const siblingId = `detached:${fixture.bindingId}`;
    await seeder.db.insert(documentBindings).values({
      id: siblingId,
      accountId: fixture.owner.accountId,
      projectId: host.projectId,
      projectIntegrationId: fixture.hostBindingId,
      accountIntegrationId: fixture.slack.integration.id,
      providerScopeId: fixture.slack.providerScopeId,
      integrationEntityId: fixture.entityId,
      state: "retiring",
      creationProvenance: "expiry_physical_peer_test",
    });
    const [grant] = await syncStorage.readAccessOps(seeder.db, {
      projectId: fixture.owner.projectId,
      bindingId: fixture.bindingId,
    });
    const receipt = must(grant, "expiry candidate grant missing").receipt;

    await gate.query("BEGIN");
    await gate.query("SELECT id FROM integration_entities WHERE id = $1 FOR UPDATE", [
      fixture.entityId,
    ]);
    await writer.db.transaction(async (tx) => {
      expect(await lockCanvasAccessRetentionOwners(tx, receipt.id)).toBe(false);
      await control.query("SELECT id FROM document_bindings WHERE id = $1 FOR UPDATE NOWAIT", [
        fixture.bindingId,
      ]);
    });
    await gate.query("COMMIT");

    await gate.query("BEGIN");
    await gate.query("SELECT id FROM document_bindings WHERE id = $1 FOR UPDATE", [siblingId]);
    await writer.db.transaction(async (tx) => {
      expect(await lockCanvasAccessRetentionOwners(tx, receipt.id)).toBe(false);
      await control.query(
        "SELECT id FROM integration_action_receipts WHERE id = $1 FOR UPDATE NOWAIT",
        [receipt.id],
      );
    });
    await gate.query("COMMIT");

    await writer.db.transaction(async (tx) => {
      expect(await lockCanvasAccessRetentionOwners(tx, receipt.id)).toBe(true);
      await tx
        .select({ id: integrationActionReceipts.id })
        .from(integrationActionReceipts)
        .where(eq(integrationActionReceipts.id, receipt.id))
        .for("update");
      expect(await foldExpiringCanvasGrantReceipts(tx, [receipt.id])).toBe(true);
      await tx
        .delete(integrationActionReceipts)
        .where(eq(integrationActionReceipts.id, receipt.id));
    });
    expect(
      (await readCanvasBindingRow(seeder.db, fixture.bindingId))?.state?.accessGrants,
    ).toMatchObject([{ target: fixture.canvasId, id: fixture.ownerChannel, state: "confirmed" }]);
  }, 180_000);

  type Writer = "ref close" | "attachment revoke";

  async function runWriter(db: AppDb, fixture: AccessFixture, kind: Writer) {
    if (!fixture.host) throw new Error("fixture has no host");
    if (kind === "ref close") {
      const channels = await db
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, fixture.host.taskId),
            ne(taskChannels.status, "closed"),
            sql`${taskChannels.coordinates}->>'channel' = ${fixture.hostChannel}`,
          ),
        );
      expect(channels).toHaveLength(1);
      await withCanvasTaskLocks(db, [fixture.host.taskId], async (tx) => {
        for (const channel of channels) await closeTaskChannel(tx, channel.id, "channel_archived");
      });
      return;
    }
    await revokeDocumentAttachmentAsHuman(db, fixture.actor, {
      documentId: fixture.document.id,
      taskId: fixture.host.taskId,
    });
  }

  it.each([
    ["ref close", "writer"],
    ["ref close", "pass"],
    ["attachment revoke", "writer"],
    ["attachment revoke", "pass"],
  ] as const)(
    "R2 settles the host channel after a %s when the %s goes first",
    async (kind, firstSide) => {
      const fixture = await seedAccessCanvas({ hostGranted: false });
      const client = createFakeSlackClient({ canvasId: fixture.canvasId });
      let pass: Promise<unknown>;
      let written: Promise<unknown>;

      if (firstSide === "writer") {
        // The writer holds its Canvas or document lock uncommitted. The pass
        // queues behind it on a production lock, then sees B out of the set.
        const writerGate = gateBeforeCommit(writer);
        written = runWriter(writerGate.db, fixture, kind);
        await writerGate.bodyDone;
        pass = sweepWith(client, mirror.db);
        expect(await env.waitUntilBlocked(mirror)).toContain(writer.pid);
        writerGate.commit();
      } else {
        // The pass decided to grant B and is inside the Slack call. The writer
        // commits meanwhile and arms the next pass, which revokes B.
        const paused = pauseAccessSet(client, fixture.hostChannel);
        pass = sweepWith(client, mirror.db);
        await paused.reached;
        written = runWriter(writer.db, fixture, kind);
        await written;
        paused.proceed();
      }

      const settled = await Promise.allSettled([pass, written]);
      settled.forEach(expectNoDeadlock);
      for (const result of settled) if (result.status === "rejected") throw result.reason;
      await settle(client);

      const owner = {
        principal: `channel:${fixture.ownerChannel}`,
        intent: "grant",
        ordinal: 0,
        status: "confirmed",
      };
      if (firstSide === "writer") {
        // The parked pass read its context before the writer committed, so it
        // allocated a grant of B. The call's fence re-derived the set without
        // B, sent nothing and superseded the receipt. The pass asks for B
        // once, so exactly one superseded B grant is left.
        expect(accessCalls(client)).toEqual([]);
        expect(await accessLedger(fixture.bindingId)).toEqual([
          owner,
          {
            principal: `channel:${fixture.hostChannel}`,
            intent: "grant",
            ordinal: 0,
            status: "superseded",
          },
        ]);
      } else {
        expect(accessCalls(client)).toEqual([
          `canvases.access.set:${fixture.hostChannel}`,
          `canvases.access.delete:${fixture.hostChannel}`,
        ]);
        expect(await accessLedger(fixture.bindingId)).toEqual([
          owner,
          {
            principal: `channel:${fixture.hostChannel}`,
            intent: "grant",
            ordinal: 0,
            status: "confirmed",
          },
          {
            principal: `channel:${fixture.hostChannel}`,
            intent: "revoke",
            ordinal: 1,
            status: "confirmed",
          },
        ]);
      }
      expect(
        await env.readCommitted("SELECT id FROM canvas_sync_requests WHERE document_id = $1", [
          fixture.document.id,
        ]),
      ).toEqual([]);
    },
    180_000,
  );

  /**
   * A grant whose Slack call timed out may still land. When its principal
   * leaves the set, the pass sends that grant again through its own receipt
   * until Slack confirms it, and only then revokes through a new receipt, so
   * the revoke is the last change Slack applies.
   *
   * The fake holds the first grant of B while the attachment revoke commits,
   * then answers `timeout` and applies that grant right after the next access
   * call for B completes: Slack serializes changes to one Canvas, and a
   * confirmed call proves the earlier request has been processed.
   *
   * Run once against the pass that supersedes the timed-out grant and revokes
   * at once, the final Slack state assertion fired: B was granted again after
   * its confirmed revoke.
   */
  it("R4 settles a timed-out grant through its receipt before it revokes the principal", async () => {
    const fixture = await seedAccessCanvas({ hostGranted: false });
    const client = createFakeSlackClient({ canvasId: fixture.canvasId });
    const host = fixture.hostChannel;
    const slackGrants = new Set([fixture.ownerChannel]);
    const hostEvents: string[] = [];
    const reached = hold();
    const proceed = hold();
    let firstHostSet = true;
    let lateGrant: (() => void) | null = null;
    const landLate = (channel: string | undefined) => {
      if (channel !== host || !lateGrant) return;
      const land = lateGrant;
      lateGrant = null;
      land();
    };
    const originalSet = client.canvasesAccessSet.bind(client);
    client.canvasesAccessSet = dispatchFakeSlackAttempt(async (opts) => {
      const channel = opts.channel_ids?.[0];
      await originalSet(opts);
      if (channel === host && firstHostSet) {
        firstHostSet = false;
        reached.release();
        await proceed.wait;
        lateGrant = () => {
          slackGrants.add(host);
          hostEvents.push("late grant applied");
        };
        throw new SlackApiError("canvases.access.set", "timeout");
      }
      if (channel) slackGrants.add(channel);
      if (channel === host) hostEvents.push("grant applied");
      landLate(channel);
    });
    const originalDelete = client.canvasesAccessDelete.bind(client);
    client.canvasesAccessDelete = dispatchFakeSlackAttempt(async (opts) => {
      const channel = opts.channel_ids?.[0];
      await originalDelete(opts);
      if (channel) slackGrants.delete(channel);
      if (channel === host) hostEvents.push("revoke applied");
      landLate(channel);
    });

    const pass = sweepWith(client, mirror.db);
    await reached.wait;
    await runWriter(writer.db, fixture, "attachment revoke");
    proceed.release();
    const [swept] = await Promise.allSettled([pass]);
    expectNoDeadlock(swept);
    const timedOut = await accessLedger(fixture.bindingId);
    expect(timedOut.filter((row) => row.principal === `channel:${host}`)).toEqual([
      { principal: `channel:${host}`, intent: "grant", ordinal: 0, status: "dispatch_unknown" },
    ]);

    await elapseCompletedCanvasCalls(fixture.bindingId);
    await settle(client);

    // Slack's last change for B is the revoke.
    expect(slackGrants).toEqual(new Set([fixture.ownerChannel]));
    expect(hostEvents.at(-1)).toBe("revoke applied");
    const hostCalls = client.calls.filter(
      (call) =>
        call.method.startsWith("canvases.access") &&
        (call.args as { channel_ids?: string[] }).channel_ids?.[0] === host,
    );
    expect(hostCalls.map((call) => call.method)).toEqual([
      "canvases.access.set",
      "canvases.access.set",
      "canvases.access.delete",
    ]);
    expect(hostCalls[1]?.args).toEqual(hostCalls[0]?.args);
    expect(await accessLedger(fixture.bindingId)).toEqual([
      {
        principal: `channel:${fixture.ownerChannel}`,
        intent: "grant",
        ordinal: 0,
        status: "confirmed",
      },
      { principal: `channel:${host}`, intent: "grant", ordinal: 0, status: "confirmed" },
      { principal: `channel:${host}`, intent: "revoke", ordinal: 1, status: "confirmed" },
    ]);
  }, 180_000);

  it.each(["retention", "pass"] as const)(
    "R3 revokes a retained owner's channel and grants the host when %s goes first",
    async (firstSide) => {
      const fixture = await seedAccessCanvas({ hostGranted: false });
      await archiveForRetention(fixture.owner.taskId);
      const client = createFakeSlackClient({ canvasId: fixture.canvasId });
      const admitRetention = async () => {
        const result = await drainDueJob(writer.db, "task-data-retention");
        expect(result.failed).toBe(1);
        expect(result.errors.map((error) => error.message)).toEqual([
          "retention_authority_changed",
        ]);
      };
      if (firstSide === "retention") {
        await admitRetention();
        await sweepWith(client, mirror.db);
      } else {
        const paused = pauseAccessDelete(client, fixture.ownerChannel);
        const pass = sweepWith(client, mirror.db);
        await paused.reached;
        try {
          await admitRetention();
        } finally {
          paused.proceed();
        }
        await pass;
      }
      await settle(client);
      await elapseCompletedCanvasCalls(fixture.bindingId);
      const suffix = ulid().toLowerCase();
      const fn = `canvas_access_retention_gate_${suffix}`,
        trigger = `canvas_access_retention_trigger_${suffix}`,
        key = `retention-${suffix}`;
      let retained: Promise<{ tasksDeleted: number }> | undefined;
      try {
        await seeder.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id='${fixture.owner.taskId}' THEN PERFORM pg_advisory_xact_lock(hashtext('${key}')); END IF; RETURN OLD; END $$;
        CREATE TRIGGER ${trigger} BEFORE DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION ${fn}();`);
        await control.query("BEGIN");
        await control.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
        retained = drainRetentionJobs(writer.db, new Date(Date.now() + 60_000));
        void Promise.allSettled([retained]);
        expect(await env.waitUntilBlocked(writer)).toEqual([control.pid]);
        expect(
          await env.readCommitted("SELECT id FROM tasks WHERE id=$1", [fixture.owner.taskId]),
        ).toHaveLength(1);
        await control.query("COMMIT");
        expect(await retained).toMatchObject({ tasksDeleted: 1 });
      } finally {
        await control.query("ROLLBACK").catch(() => undefined);
        if (retained) await Promise.allSettled([retained]);
        await seeder.query(
          `DROP TRIGGER IF EXISTS ${trigger} ON tasks; DROP FUNCTION IF EXISTS ${fn}()`,
        );
      }

      expect(
        await env.readCommitted<{ task_id: string | null }>(
          "SELECT task_id FROM documents WHERE id = $1",
          [fixture.document.id],
        ),
      ).toEqual([{ task_id: null }]);
      // A closed task adds nothing to the desired set, so in both orders the
      // revoke half removes A before any pass grants B.
      expect(accessCalls(client)).toEqual([
        `canvases.access.delete:${fixture.ownerChannel}`,
        `canvases.access.set:${fixture.hostChannel}`,
      ]);
      expect(await accessLedger(fixture.bindingId)).toEqual([
        {
          principal: `channel:${fixture.ownerChannel}`,
          intent: "grant",
          ordinal: 0,
          status: "confirmed",
        },
        {
          principal: `channel:${fixture.ownerChannel}`,
          intent: "revoke",
          ordinal: 1,
          status: "confirmed",
        },
        {
          principal: `channel:${fixture.hostChannel}`,
          intent: "grant",
          ordinal: 0,
          status: "confirmed",
        },
      ]);
    },
    180_000,
  );

  /**
   * A pass holds the reconcile lease and is inside B's grant call. An admin
   * revokes the project access that contributed B, and the drain marks and
   * wakes the work row under the lease. Then the call fails. Without the
   * release rule for marks under a lease, the failed release writes a backoff
   * of 2^10 seconds over the wake, so the next sweep, three minutes on, finds
   * nothing due and B keeps access for seventeen minutes.
   */
  it("R5 a superseded credential response preserves failure history and promptly drains eligibility", async () => {
    const fixture = await seedAccessCanvas({ hostGranted: false });
    if (!fixture.host) throw new Error("fixture has no host");
    const client = createFakeSlackClient({ canvasId: fixture.canvasId });
    await seeder.query(
      `UPDATE document_binding_work SET failure_count = 10, next_attempt_at = NULL
        WHERE binding_id = $1 AND work_kind = 'reconcile'`,
      [fixture.bindingId],
    );

    // The pass decided to grant B; its call parks, then fails once.
    const gate = accessGate(fixture.hostChannel);
    const original = client.canvasesAccessSet.bind(client);
    let failed = false;
    client.canvasesAccessSet = dispatchFakeSlackAttempt(async (opts) => {
      await gate.at(opts);
      if (!failed && opts.channel_ids?.[0] === fixture.hostChannel) {
        failed = true;
        throw new SlackApiError("canvases.access.set", "internal_error");
      }
      return original(opts);
    });
    const [before] = await env.readCommitted<{ failure_count: number }>(
      `SELECT failure_count FROM document_binding_work WHERE binding_id=$1 AND work_kind='reconcile'`,
      [fixture.bindingId],
    );
    if (!before) throw new Error("work missing before provider call");
    const pass = sweepWith(client, mirror.db);
    await gate.handle.reached;

    const [integration] = await seeder.db
      .select({ accessRevision: accountIntegrations.accessRevision })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, fixture.slack.integration.id));
    if (!integration) throw new Error("installation missing");
    await appRouter
      .createCaller({
        db: writer.db,
        session: { user: { id: fixture.owner.userId }, session: {} },
        headers: new Headers(),
      } as never)
      .directory.revokeProjectAccess({
        accountIntegrationId: fixture.slack.integration.id,
        projectId: fixture.host.projectId,
        accessRevision: integration.accessRevision,
      });
    expect(await runCanvasSyncDrainLane(writer.db)).toBe(1);
    const epochBeforeResponse = await seeder.query(
      `SELECT epoch FROM external_failure_credential_epochs WHERE account_id=$1 AND credential_key=$2`,
      [fixture.owner.accountId, `slack:${fixture.slack.integration.id}`],
    );
    gate.handle.proceed();
    await pass;
    expect(failed).toBe(true);

    // Flow 8: an older held credential's response cannot charge the current generation.
    expect(
      await env.readCommitted<{ failure_count: number; short_retry: boolean }>(
        `SELECT failure_count, next_attempt_at IS NOT NULL
        AND next_attempt_at <= clock_timestamp()+interval '1 second'
        AND next_attempt_at >= clock_timestamp()-interval '1 second' AS short_retry
       FROM document_binding_work WHERE binding_id=$1 AND work_kind='reconcile'`,
        [fixture.bindingId],
      ),
    ).toEqual([{ failure_count: before.failure_count, short_retry: true }]);
    expect(
      await seeder.query(
        `SELECT id FROM external_failure_causes WHERE account_id=$1 AND credential_key=$2`,
        [fixture.owner.accountId, `slack:${fixture.slack.integration.id}`],
      ),
    ).toEqual([]);
    expect(
      await seeder.query(
        `SELECT epoch FROM external_failure_credential_epochs WHERE account_id=$1 AND credential_key=$2`,
        [fixture.owner.accountId, `slack:${fixture.slack.integration.id}`],
      ),
    ).toEqual(epochBeforeResponse);

    // The short superseded cadence must not impose the history's long provider backoff.
    await elapseCompletedCanvasCalls(fixture.bindingId);
    await sweepWith(client, seeder.db, 180_000);
    const calls = accessCalls(client);
    expect(calls.at(-1)).toBe(`canvases.access.delete:${fixture.hostChannel}`);
    expect(
      (await accessLedger(fixture.bindingId)).filter(
        (row) => row.principal === `channel:${fixture.hostChannel}` && row.intent === "revoke",
      ),
    ).toEqual([expect.objectContaining({ status: "confirmed" })]);
  }, 180_000);

  /* ——————————————————— the lease and allocation vs final project deletion ——————————————————— */

  /**
   * The barrier. A document owned by the doomed project: the final deletion
   * transaction and the access pass's lease transactions share its binding
   * and work rows. The pass's grant confirm takes the owner's Canvas lock,
   * the binding and then the work row (`lockBindingWorkLease`); a gate holding
   * the work row parks it there. Deletion takes the project graph, tasks and
   * entities, then waits on the binding the lease holds: a production lock,
   * so `pg_blocking_pids(deleter)` is the pass. The confirm only updates
   * receipt and step rows, so once the gate opens it commits and deletion
   * goes on.
   *
   * With `lockBindingWorkLease` reversed to work-then-binding, the confirm
   * queues on the gate holding only the Canvas lock, deletion takes the
   * binding, reaches `DELETE document_binding_work` and queues behind the
   * confirm; the gate opens, the confirm gets the work row and wants the
   * binding: 40P01. Run once with the order reversed, the final deletion
   * transaction was the deadlock victim and `expectNoDeadlock(deleted)` failed.
   *
   * The access call completes before cleanup and its high-water settlement permit cascade.
   */
  it("the barrier queues the final project deletion behind a parked access confirm's binding lock", async () => {
    const fixture = await seedAccessCanvas({ withHost: false, ownerGranted: false });
    const client = createFakeSlackClient({ canvasId: fixture.canvasId });
    const paused = pauseAccessSet(client, fixture.ownerChannel);
    const pass = sweepWith(client, mirror.db);
    await paused.reached;

    await gate.query("BEGIN");
    await gate.query("SELECT id FROM document_binding_work WHERE binding_id = $1 FOR UPDATE", [
      fixture.bindingId,
    ]);
    paused.proceed();
    expect(await env.waitUntilBlocked(mirror)).toEqual([gate.pid]);

    const deletion = finalProjectDeletion(writer.db, fixture.owner);
    expect(await env.waitUntilBlocked(writer)).toEqual([mirror.pid]);
    await gate.query("COMMIT");

    const [swept, deleted] = await Promise.allSettled([pass, deletion]);
    expectNoDeadlock(swept);
    expectNoDeadlock(deleted);
    expect(deleted).toEqual({ status: "fulfilled", value: { status: "deleting" } });
    expect(swept.status).toBe("fulfilled");
    expect(client.callsTo("canvases.access.set")).toHaveLength(1);
    await finishProjectDeletion(fixture, client);
    expect(await projectRowsLeft(fixture)).toEqual({ bindings: 0, work: 0, receipts: 0, steps: 0 });
  }, 180_000);

  async function claimForAllocation(fixture: Pick<AccessFixture, "bindingId" | "canvasId">) {
    const token = ulid();
    const claimed = await claimBindingWork(seeder.db, {
      token,
      bindingId: fixture.bindingId,
      workKind: "reconcile",
    });
    if (!claimed) throw new Error("reconcile work not claimable");
    const row = await readCanvasBindingRow(seeder.db, fixture.bindingId);
    const binding = row?.binding;
    if (!binding?.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
      throw new Error("binding scope missing");
    const target: SystemOpTarget = {
      accountId: binding.accountId,
      projectId: binding.projectId,
      bindingId: binding.id,
      generation: 1,
      accountIntegrationId: binding.accountIntegrationId,
      projectIntegrationId: binding.projectIntegrationId,
      providerScopeId: binding.providerScopeId,
      integrationEntityId: binding.integrationEntityId,
      target: fixture.canvasId,
      targetKind: "external",
      lifecycleRevision: binding.lifecycleRevision,
      projectBindingRevision: binding.projectBindingRevision,
    };
    return { fence: { workId: claimed.id, token }, target };
  }

  function allocateGrant(
    db: AppDb,
    fixture: AccessFixture,
    claim: Awaited<ReturnType<typeof claimForAllocation>>,
  ) {
    return db.transaction((tx) =>
      allocateAccessOp(tx, claim.fence, {
        target: claim.target,
        principal: { kind: "channel", id: fixture.ownerChannel },
        intent: "grant",
        providerOperation: "canvases.access.set",
        payload: {
          canvas_id: fixture.canvasId,
          access_level: "write",
          channel_ids: [fixture.ownerChannel],
        },
      }),
    );
  }

  /**
   * Deletion first. The final deletion transaction holds the project graph
   * (installation, project binding and project rows FOR UPDATE) and every
   * binding, work and receipt row of the project, uncommitted. An allocation
   * under a lease claimed before it takes the owner's Canvas lock, waits on
   * the allocation fence's `account_integrations FOR SHARE`, then finds the
   * project row gone and aborts with `ProjectDeletionFenceLostError`.
   * Without the fence the allocation waits on the binding instead and fails
   * with a lost lease: deletion never waits on the allocation in this order,
   * so this order has no deadlock either way. Run once with the fence
   * removed, the allocation failed with `BindingWorkLeaseLostError` and the
   * error name assertion fired.
   */
  it("A1 aborts an allocation that starts while the final project deletion is open", async () => {
    const fixture = await seedAccessCanvas({ withHost: false, ownerGranted: false });
    const claim = await claimForAllocation(fixture);
    const deleterGate = gateBeforeCommit(writer, async (tx) => {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, fixture.owner.projectId));
      return !project;
    });
    const deletion = finalProjectDeletion(deleterGate.db, fixture.owner).then(async (outcome) => {
      if (outcome.status !== "deleting") throw new Error(JSON.stringify(outcome));
      await elapseCompletedCanvasCalls(fixture.bindingId);
      return drainDueJob(
        deleterGate.db,
        "hard-deletion-completion",
        new Date(Date.now() + 10 * 60_000),
      );
    });
    await Promise.race([
      deleterGate.bodyDone,
      deletion.then((outcome) => {
        throw new Error("Deletion returned before cascade: " + JSON.stringify(outcome));
      }),
    ]);
    const allocation = allocateGrant(mirror.db, fixture, claim);
    expect(await env.waitUntilBlocked(mirror)).toContain(writer.pid);
    deleterGate.commit();

    const [allocated, deleted] = await Promise.allSettled([allocation, deletion]);
    expectNoDeadlock(allocated);
    // No live provider lease or unknown step holds the project, so deletion commits at once.
    expect(deleted.status).toBe("fulfilled");
    const error = rejectionOf(allocated);
    expect(error.name).toBe("ProjectDeletionFenceLostError");
    expect(await projectRowsLeft(fixture)).toEqual({ bindings: 0, work: 0, receipts: 0, steps: 0 });
  }, 180_000);

  /**
   * Allocation first. The allocation takes the owner's Canvas lock, its fence
   * locks (installation, project binding and project FOR SHARE), the binding
   * and the work row, and is parked at its receipt insert. The final deletion transaction waits on the
   * fence's installation row, before it holds anything the allocation needs.
   * Released, the allocation commits its receipt and deletion removes it with
   * the rest of the project.
   *
   * Without the fence, deletion instead takes the graph and reaches the
   * binding the allocation holds; the receipt insert's FK check then needs
   * `project_integrations` KEY SHARE against deletion's FOR UPDATE: 40P01.
   * Run once with the fence removed, one of the two transactions failed with
   * 40P01 and `expectNoDeadlock` fired.
   */
  it("A2 queues the final project deletion behind an allocation's fence locks", async () => {
    const fixture = await seedAccessCanvas({ withHost: false, ownerGranted: false });
    const claim = await claimForAllocation(fixture);
    const suffix = ulid().toLowerCase();
    const fn = `canvas_access_allocate_gate_${suffix}`;
    const trigger = `canvas_access_allocate_trigger_${suffix}`;
    const key = `canvas-access-allocate-${suffix}`;
    let allocation!: Promise<unknown>;
    let deletion!: Promise<unknown>;
    try {
      await seeder.query(`
        CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.document_binding_id = '${fixture.bindingId}' THEN
            PERFORM pg_advisory_xact_lock(hashtext('${key}'));
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER ${trigger} BEFORE INSERT ON integration_action_receipts
          FOR EACH ROW EXECUTE FUNCTION ${fn}();
      `);
      await control.query("BEGIN");
      await control.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
      allocation = allocateGrant(mirror.db, fixture, claim);
      expect(await env.waitUntilBlocked(mirror)).toEqual([control.pid]);

      deletion = finalProjectDeletion(writer.db, fixture.owner);
      expect(await env.waitUntilBlocked(writer)).toContain(mirror.pid);
      await control.query("COMMIT");
      const settled = await Promise.allSettled([allocation, deletion]);
      settled.forEach(expectNoDeadlock);
      expect(settled[0].status).toBe("fulfilled");
      expect(settled[1]).toEqual({ status: "fulfilled", value: { status: "deleting" } });
      expect(await allocation).toMatchObject({ joined: false, op: { status: "ready" } });
    } finally {
      await control.query("ROLLBACK").catch(() => undefined);
      await seeder.query(`DROP TRIGGER IF EXISTS ${trigger} ON integration_action_receipts`);
      await seeder.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
    await finishProjectDeletion(fixture, createFakeSlackClient({ canvasId: fixture.canvasId }));
    expect(await projectRowsLeft(fixture)).toEqual({ bindings: 0, work: 0, receipts: 0, steps: 0 });
  }, 180_000);
  interface PrivateCreateTrace {
    pass: number;
    stages: { pass: number; stage: string; nonemptyCanvasId?: boolean }[];
  }

  /** Keep diagnostic output payload-free, including Drizzle's query-bearing message. */
  function privateCreateError(diagnostic: { stage: string; error: Error | null }) {
    const error = diagnostic.error;
    let sqlCode: string | null = null;
    let constraint: string | null = null;
    let cause: unknown = error;
    for (let depth = 0; depth < 5 && cause instanceof Error; depth++) {
      const db = describeDbError(cause);
      if (db?.code && /^[0-9A-Z]{5}$/.test(db.code)) {
        sqlCode = db.code;
        constraint =
          db.constraint && /^[A-Za-z0-9_]{1,128}$/.test(db.constraint) ? db.constraint : null;
        break;
      }
      cause = cause.cause;
    }
    const callsites = (error?.stack ?? "")
      .split("\n")
      .filter((line) =>
        /^\s+at (?:async )?(?:[A-Za-z0-9_.$<>]+ )?\(?(?:file:\/\/)?[^()\s?#]+\.(?:[cm]?[jt]s|tsx):\d+:\d+\)?$/.test(
          line,
        ),
      )
      .slice(0, 12)
      .map((line) => line.trim());
    return {
      stage: diagnostic.stage,
      name: error && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(error.name) ? error.name : null,
      nonError: error === null,
      typedCode:
        error instanceof SlackApiError || error instanceof ProviderEntityError ? error.code : null,
      sqlCode,
      constraint,
      callsites,
    };
  }

  const privateRootErrorCodes = [
    "ambiguous",
    "not_sent",
    "lease_expired",
    "lease_lost",
    "destination_revoked",
    "destination_disabled",
    "destination_deleted",
    "destination_project_mismatch",
    "destination_unauthorized",
    "destination_access_revoked",
    "disclosure_revoked",
    "channel_not_found",
    "channel_closed",
    "channel_not_postable",
    "unsupported_op",
    "invalid_payload",
    "outbox_failed",
    "root_dismissed",
    "provider_rejected",
    "rate_limited",
    "prepare_timeout",
    "origin_channel_only",
    "hold_inactive",
    "missing_scope",
    "invalid_auth",
    "token_revoked",
    "account_inactive",
    "ratelimited",
    "timeout",
    "network_error",
    "malformed_response",
    "not_found",
    "unknown",
    "reconcile_failed",
  ];

  /** Only fixed labels cross this boundary; never inspect messages, causes or payloads. */
  function privatePhysicalGateError(error: unknown, sendCallbackBegan: boolean) {
    const diagnostic: {
      stage: "physical_gate";
      constructor: string | null;
      name: string | null;
      code: string | null;
      nonError: boolean;
      sendCallbackBegan: boolean;
    } = {
      stage: "physical_gate",
      constructor: null,
      name: null,
      code: null,
      nonError: true,
      sendCallbackBegan,
    };
    const names = [
      "Error",
      "TypeError",
      "RangeError",
      "ReferenceError",
      "SyntaxError",
      "AbortError",
      "TimeoutError",
      "AggregateError",
      "OutboxPreparationRefusal",
      "OutboxPreparationRetry",
      "OutboundNoticeDiscoveryChanged",
      "OutboxError",
      "SlackApiError",
      "ProviderEntityError",
      "CanvasLeaseLostError",
      "DrizzleQueryError",
      "DatabaseError",
      "PostgresError",
    ];
    try {
      if (error instanceof Error) {
        diagnostic.nonError = false;
        diagnostic.constructor = names.includes(error.constructor.name)
          ? error.constructor.name
          : "other";
        diagnostic.name = names.includes(error.name) ? error.name : "other";
        if ("code" in error && typeof error.code === "string")
          diagnostic.code = privateRootErrorCodes.includes(error.code) ? error.code : "other";
      }
    } catch {
      // A diagnostic property getter must not replace the original rejection.
    }
    return diagnostic;
  }

  interface PrivateRootTarget {
    accountId: string;
    projectId: string;
    taskId: string;
    channelId: string;
    publicChannel: string;
    rootGeneration: number;
    bindingId: string;
    bindingGeneration: number;
    requestId: string;
  }

  /** Pause only the selected real root, before the production physical transaction starts. */
  function privateRootPause() {
    const reached = hold();
    const resume = hold();
    let target: PrivateRootTarget | null = null;
    let entered = false;
    let rootIdentity: { id: string; marker: string } | null = null;
    let pauseFailure: Error | null = null;
    let selectedAttempt: slackTransport.SlackAttemptOptions | undefined;
    let firstPhysicalGateError: ReturnType<typeof privatePhysicalGateError> | null = null;
    const observation = {
      chatPostEntries: 0,
      jsonParsed: 0,
      targetMatched: 0,
      unthreaded: 0,
      markerPresent: 0,
      exactRootQueries: 0,
      exactRootRows: 0,
      ready: false,
      failed: false,
    };
    return {
      observation: () => ({ ...observation }),
      diagnosticTarget: () =>
        rootIdentity && target
          ? { id: rootIdentity.id, rootGeneration: target.rootGeneration }
          : null,
      get firstPhysicalGateError() {
        return firstPhysicalGateError;
      },
      physicalGateRejected(
        attempt: slackTransport.SlackAttemptOptions,
        error: unknown,
        sendCallbackBegan: boolean,
      ) {
        if (attempt === selectedAttempt && firstPhysicalGateError === null)
          firstPhysicalGateError = privatePhysicalGateError(error, sendCallbackBegan);
      },
      arm(input: PrivateRootTarget) {
        expect(target).toBeNull();
        target = input;
      },
      async ready() {
        await reached.wait;
        if (pauseFailure) throw pauseFailure;
        return must(rootIdentity, "selected root pause has no durable identity");
      },
      release: () => {
        resume.release();
      },
      async beforeDispatch(
        method: string,
        payload: unknown,
        attempt?: slackTransport.SlackAttemptOptions,
      ) {
        if (!target || entered || method !== "chatPostMessage") return;
        observation.chatPostEntries += 1;
        const parsed = jsonValueSchema.safeParse(payload);
        if (!parsed.success || !isJsonObject(parsed.data)) return;
        observation.jsonParsed += 1;
        if (parsed.data.channel !== target.publicChannel) return;
        observation.targetMatched += 1;
        if (parsed.data.thread_ts !== undefined) return;
        observation.unthreaded += 1;
        const metadata = parsed.data.metadata;
        if (
          !metadata ||
          !isJsonObject(metadata) ||
          metadata.event_type !== "unc_outbox" ||
          !metadata.event_payload ||
          !isJsonObject(metadata.event_payload) ||
          typeof metadata.event_payload.marker !== "string"
        )
          return;
        const marker = metadata.event_payload.marker;
        observation.markerPresent += 1;
        try {
          observation.exactRootQueries += 1;
          const rows = await env.readCommitted<{
            id: string;
            marker: string;
            status: string;
            root_generation: number;
            claim_present: boolean;
            dispatch_started: boolean;
            dispatch_lease_live: boolean;
            attempts: number;
            root_claim_present: boolean;
            root_claim_matches: boolean;
            channel_status: string;
            thread_ts: string | null;
            generation_matches: boolean;
            provider_identity_present: boolean;
            receipt_present: boolean;
          }>(
            `SELECT o.id,o.marker,o.status,o.root_generation,o.attempts,
                    o.claim_token IS NOT NULL AS claim_present,
                    o.provider_dispatch_started_at IS NOT NULL AS dispatch_started,
                    COALESCE(o.provider_dispatch_lease_until>clock_timestamp(),false) AS dispatch_lease_live,
                    claim.id IS NOT NULL AS root_claim_present,
                    COALESCE(claim.task_id=o.task_id AND claim.channel_id=o.channel_id
                      AND claim.acceptance->>'pendingRootMarker'=o.marker,false) AS root_claim_matches,
                    c.status AS channel_status,c.coordinates->>'thread_ts' AS thread_ts,
                    COALESCE(s.generation=$9 AND p.binding_generation=s.generation,false) AS generation_matches,
                    o.provider_message_id IS NOT NULL AS provider_identity_present,
                    o.receipt IS NOT NULL AS receipt_present
               FROM integration_outbox o
               JOIN task_channels c ON c.id=o.channel_id AND c.task_id=o.task_id
               LEFT JOIN task_subscriptions claim ON claim.id=o.root_claim_id
               JOIN slack_canvas_publication_documents p ON p.id::text=o.payload->'notice'->'data'->>'associationId'
               JOIN slack_canvas_binding_state s ON s.binding_id=p.binding_id AND s.project_id=p.document_project_id
              WHERE o.account_id=$1 AND o.project_id=$2 AND o.task_id=$3 AND o.channel_id=$4
                AND o.op='create_root' AND o.root_generation=$5 AND o.marker=$6
                AND o.payload->'notice'->>'kind'='slack.canvas_link'
                AND p.request_id=$7 AND p.binding_id=$8
                AND o.payload->'notice'->'data'->>'bindingGeneration'=$9::text`,
            [
              target.accountId,
              target.projectId,
              target.taskId,
              target.channelId,
              target.rootGeneration,
              marker,
              target.requestId,
              target.bindingId,
              target.bindingGeneration,
            ],
          );
          observation.exactRootRows += rows.length;
          // Other public messages cannot consume this one-shot selected-root barrier.
          if (rows.length === 0) return;
          expect(rows).toHaveLength(1);
          const row = must(rows[0], "prepared root row missing");
          expect(attempt?.dispatch, "selected root must use its real physical gate").toBeTypeOf(
            "function",
          );
          expect(row).toMatchObject({
            status: "sending",
            root_generation: target.rootGeneration,
            claim_present: true,
            dispatch_started: true,
            dispatch_lease_live: true,
            attempts: 1,
            root_claim_present: true,
            root_claim_matches: true,
            channel_status: "pending",
            thread_ts: null,
            generation_matches: true,
            provider_identity_present: false,
            receipt_present: false,
          });
          entered = true;
          observation.ready = true;
          rootIdentity = { id: row.id, marker: row.marker };
          selectedAttempt = attempt;
          reached.release();
          await resume.wait;
        } catch (error) {
          observation.failed = true;
          pauseFailure = error instanceof Error ? error : new Error("selected root barrier failed");
          reached.release();
          throw error;
        }
      },
    };
  }

  /** Only external transports are adapted; every supplied production physical gate is called. */
  function gatePrivateLineageTransport<T extends slackTransport.SlackClient>(
    client: T,
    physicalCalls: string[],
    createTrace?: PrivateCreateTrace,
    beforeDispatch?: (
      method: string,
      payload: unknown,
      attempt?: slackTransport.SlackAttemptOptions,
    ) => Promise<void>,
    onPhysicalGateRejected?: (
      attempt: slackTransport.SlackAttemptOptions,
      error: unknown,
      sendCallbackBegan: boolean,
    ) => void,
  ): T {
    const methods = [
      "authTest",
      "usersInfo",
      "usersList",
      "usergroupsList",
      "conversationsList",
      "conversationsMembers",
      "conversationsInfo",
      "conversationsHistory",
      "conversationsOpen",
      "conversationsReplies",
      "filesInfo",
      "chatPostMessage",
      "chatPostEphemeral",
      "chatUpdate",
      "chatDelete",
      "chatGetPermalink",
      "viewsOpen",
      "viewsPublish",
      "reactionsAdd",
      "reactionsRemove",
      "assistantThreadsSetStatus",
      "entityPresentDetails",
      "canvasesCreate",
      "canvasesEdit",
      "canvasesDelete",
      "canvasesSectionsLookup",
      "canvasesDownloadHtml",
      "canvasesAccessSet",
      "canvasesAccessDelete",
      "filesInfoCanvas",
    ] as const satisfies readonly (keyof slackTransport.SlackClient)[];
    for (const method of methods) {
      const transport: unknown = Reflect.get(client, method);
      if (typeof transport !== "function") continue;
      Reflect.set(client, method, async (...args: unknown[]): Promise<unknown> => {
        const observeCreate = (stage: string, nonemptyCanvasId?: boolean) => {
          if (method === "canvasesCreate" && createTrace)
            createTrace.stages.push({
              pass: createTrace.pass,
              stage,
              ...(nonemptyCanvasId === undefined ? {} : { nonemptyCanvasId }),
            });
        };
        observeCreate("method_entered");
        const last = args.at(-1);
        const attempt =
          last !== null &&
          typeof last === "object" &&
          ("dispatch" in last || "beforeAttempt" in last || "signal" in last)
            ? (last as slackTransport.SlackAttemptOptions)
            : undefined;
        let sendCallbackBegan = false;
        const send = async () => {
          sendCallbackBegan = true;
          observeCreate("real_dispatch_callback_reached");
          physicalCalls.push(method);
          try {
            const value: unknown = Reflect.apply(
              transport,
              client,
              attempt ? args.slice(0, -1) : args,
            );
            const result = await value;
            observeCreate(
              "inner_send_resolved",
              result !== null &&
                typeof result === "object" &&
                "canvasId" in result &&
                typeof result.canvasId === "string" &&
                result.canvasId.length > 0,
            );
            return result;
          } catch (error) {
            observeCreate("inner_send_rejected");
            throw error;
          }
        };
        await attempt?.beforeAttempt?.();
        attempt?.signal?.throwIfAborted();
        await beforeDispatch?.(method, args[0], attempt);
        if (attempt?.dispatch) {
          try {
            return await attempt.dispatch(send);
          } catch (error) {
            try {
              onPhysicalGateRejected?.(attempt, error, sendCallbackBegan);
            } catch {
              // Observation cannot replace the original physical-gate rejection.
            }
            throw error;
          }
        }
        if (method.startsWith("canvases") || method === "filesInfoCanvas")
          throw new Error(`private lineage ${method} has no production physical gate`);
        return send();
      });
    }
    return client;
  }

  function privateLineageAdmin(db: AppDb, accountId: string, userId: string) {
    const now = new Date();
    return appRouter.createCaller({
      db,
      session: {
        session: {
          id: ulid(),
          userId,
          token: "private-lineage-admin",
          expiresAt: new Date(now.getTime() + 86_400_000),
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: accountId,
        },
        user: {
          id: userId,
          name: "Canvas administrator",
          email: `${userId}@example.com`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
  }

  /**
   * Real signed owner-private admission, native proposal and explicit public publication.
   * No legacy refs, fake attachments, confirmed-access seeds or manually dirtied work.
   * Closed-lineage fixtures explicitly close the conversation before their removal baseline.
   */
  async function nativePrivateLineage() {
    const dm = "DPRIVATE1480";
    const publicChannel = "CPUBLIC1480";
    const message = slackCoreMessage({
      type: "message",
      channel_type: "im",
      channel: dm,
      text: "Maintain the rollout Canvas privately, then publish the reviewed revision.",
    });
    const core = await createSlackCoreHarness(seeder.db, {
      mapped: false,
      fake: {
        replies: { [`${dm}:${SLACK_CORE.rootTs}`]: [message] },
        members: {
          [dm]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId],
          [publicChannel]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId],
        },
      },
    });
    const physicalCalls: string[] = [];
    const createTrace: PrivateCreateTrace = { pass: 0, stages: [] };
    let firstError: ReturnType<typeof privateCreateError> | null = null;
    let observeInitialCreate = true;
    let observeQuiescence = false;
    let firstQuiescenceError: ReturnType<typeof privateCreateError> | null = null;
    let lastMirrorNow: Date | null = null;
    const recordTestFailure = (diagnostic: { stage: string; error: Error | null }) => {
      if (observeInitialCreate && firstError === null) firstError = privateCreateError(diagnostic);
      if (observeQuiescence && firstQuiescenceError === null)
        firstQuiescenceError = privateCreateError(diagnostic);
    };
    const rootPause = privateRootPause();
    gatePrivateLineageTransport(
      core.client,
      physicalCalls,
      createTrace,
      (method, payload, attempt) => rootPause.beforeDispatch(method, payload, attempt),
      (attempt, error, sendCallbackBegan) => {
        rootPause.physicalGateRejected(attempt, error, sendCallbackBegan);
      },
    );
    const previousFake = process.env.UNC_SLACK_FAKE;
    process.env.UNC_SLACK_FAKE = "1";
    const createTransport = slackTransport.createEnvGatedSlackClient;
    const transportFactory = vi
      .spyOn(slackTransport, "createEnvGatedSlackClient")
      .mockImplementation((...args) =>
        gatePrivateLineageTransport(
          createTransport(...args),
          physicalCalls,
          createTrace,
          (method, payload, attempt) => rootPause.beforeDispatch(method, payload, attempt),
          (attempt, error, sendCallbackBegan) => {
            rootPause.physicalGateRejected(attempt, error, sendCallbackBegan);
          },
        ),
      );
    const dispose = () => {
      transportFactory.mockRestore();
      slackTransport.resetEnvGatedSlackFake(core.installation.id);
      if (previousFake === undefined) delete process.env.UNC_SLACK_FAKE;
      else process.env.UNC_SLACK_FAKE = previousFake;
      core.dispose();
    };
    try {
      const memberUserId = ulid();
      const memberId = ulid();
      await seeder.db.insert(users).values({
        id: memberUserId,
        name: "Removable Canvas owner",
        email: `${memberUserId}@example.com`,
        emailVerified: true,
      });
      await seeder.db.insert(members).values({
        id: memberId,
        userId: memberUserId,
        organizationId: core.scaffold.accountId,
        role: "member",
        createdAt: new Date(),
      });
      expect(memberUserId).not.toBe(core.scaffold.userId);
      await mapIdentityByAdmin(seeder.db, {
        accountId: core.scaffold.accountId,
        provider: "slack",
        externalWorkspaceId: SLACK_CORE.workspaceId,
        externalUserId: SLACK_CORE.humanUserId,
        userId: memberUserId,
        actorUserId: core.scaffold.userId,
      });
      const admin = privateLineageAdmin(seeder.db, core.scaffold.accountId, core.scaffold.userId);
      const workflow = must(
        await admin.workflow.create({
          projectId: core.scaffold.projectId,
          name: "Private-Canvas-collaboration",
          coordinatorRoleId: core.scaffold.coordinatorRoleId,
          roleIds: [],
          isGoalWorkflow: false,
          isCollabWorkflow: true,
        }),
        "fresh collaboration workflow missing",
      );
      expect(workflow.id).not.toBe(core.scaffold.workflowId);
      const seed = await core.loops.get({ loopId: (await core.seedLoop("dm")).id });
      const revision = must(seed.revision, "actual DM seed revision missing");
      if (revision.config.action !== "create") throw new Error("DM seed must create a task");
      const { action, trigger, ...config } = revision.config;
      await core.loops.publish({
        loopId: seed.id,
        name: seed.name,
        action,
        runAsUserId: core.scaffold.userId,
        workflowId: workflow.id,
        runtimeId: core.runtimeId,
        trigger: {
          provider: "slack",
          eventTypes: ["slack.dm_message"],
          authorityConfig: { connectionId: core.installation.id },
          filter: trigger.filter,
          conditions: trigger.conditions,
        },
        config: {
          ...config,
          product: "other",
          requirePlanApproval: false,
          validationEffort: "off",
          channels: [
            { triggerOrigin: true, result: true },
            {
              provider: "slack",
              kind: "channel",
              triggerOrigin: false,
              result: true,
              destination: { installationId: core.installation.id, channel: publicChannel },
            },
          ],
        },
      });
      await core.loops.setEnabled({
        loopId: (await core.seedLoop("dm")).id,
        enabled: true,
      });
      expect((await core.receive(message, `EVPRIVATE${ulid()}`)).status).toBe(200);
      await core.inboxPass();
      const created = await core.createdTasks();
      expect(created).toHaveLength(1);
      const task = must(created[0], "signed private ingress did not create its task");
      const channels = await seeder.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, task.id));
      const origin = must(
        channels.find((row) => row.kind === "dm"),
        "real private origin missing",
      );
      const destination = must(
        channels.find((row) => row.coordinates.channel === publicChannel),
        "published loop did not admit its public Result destination",
      );
      expect(origin).toMatchObject({ privacy: "private", ownerUserId: memberUserId });
      expect(destination).toMatchObject({ privacy: "public", status: "pending", result: true });
      expect(task).toMatchObject({
        workflowId: workflow.id,
        kind: "collab",
        resultRequirement: "optional",
        integrationOriginChannelKey: origin.logicalKey,
      });
      await flushBackgroundWork();
      const owner = await scaffoldTaskView(seeder.db, core.scaffold, task.id);
      const [agent] = await seeder.db
        .select()
        .from(agents)
        .where(eq(agents.id, owner.coordinator.id));
      if (!agent || agent.runtimeId !== core.runtimeId)
        throw new Error("routed coordinator missing");
      const secret = getMcpJwtSecret();
      const token = await signMcpJwt(
        {
          sub: agent.wireName,
          task: `task_${String(task.number)}`,
          projectId: task.projectId,
          role: "coordinator",
          executionGeneration: agent.executionGeneration,
        },
        secret,
      );
      const session = await resolveMcpSession(seeder.db, await verifyMcpJwt(token, secret));
      expect(session.isSlackTask).toBe(true);
      expect(session.taskState.phase).toBe("execute");
      const context = must(
        await loadSlackBindingContext(seeder.db, {
          bindingId: must(core.binding.bindingId, "real project binding missing"),
          projectId: task.projectId,
        }),
        "private Canvas installation missing",
      );
      slackTransport.registerEnvGatedSlackFakeBinding(context.binding.id, core.installation.id);
      slackTransport.resetEnvGatedSlackFake(core.installation.id);
      const canvasClient = slackTransport.createEnvGatedSlackClient(
        flattenSlackBindingContext(context),
        core.installation.id,
      );
      // The owned provider object is created by actual mirror work, not by a remote seed.
      for (const name of [
        "canvasesCreate",
        "canvasesEdit",
        "canvasesDelete",
        "canvasesSectionsLookup",
        "canvasesDownloadHtml",
        "canvasesAccessSet",
        "canvasesAccessDelete",
        "filesInfoCanvas",
      ] as const)
        Reflect.set(core.client, name, canvasClient[name].bind(canvasClient));
      const human = { projectId: task.projectId, userId: memberUserId };
      const document = await createDocumentAsHuman(seeder.db, human, {
        placement: "task",
        taskId: task.id,
        title: "Membership withdrawal rollout",
        kind: "canvas",
        body: "Enable staff first.",
        rationale: "The owner creates the actual task document before its Result proposal.",
      });
      const readDocument = async () =>
        must(
          (await seeder.db.select().from(documents).where(eq(documents.id, document.id)))[0],
          "native document missing",
        );
      const binding = async () =>
        must(
          (
            await seeder.db
              .select()
              .from(documentBindings)
              .where(
                and(
                  eq(documentBindings.documentId, document.id),
                  eq(documentBindings.origin, "owned"),
                  ne(documentBindings.state, "removed"),
                ),
              )
          )[0],
          "actual owned Canvas binding missing",
        );
      const initialSnapshots: {
        pass: number;
        processed: number;
        binding: Record<string, unknown>[];
        create: Record<string, unknown>[];
        work: Record<string, unknown>[];
        fakeCreates: number;
        physicalCounts: Record<string, number>;
      }[] = [];
      async function pass(at?: Date) {
        if (observeInitialCreate) createTrace.pass += 1;
        const { processed } = await runCanvasMirrorLanes(seeder.db, {
          now: () => {
            const now = at ?? new Date(Date.now() + 120_000);
            lastMirrorNow = now;
            return now;
          },
          clientFactory: () => core.client,
        });
        await core.outboxPass();
        await core.reconcilePass();
        if (observeInitialCreate) {
          const binding = await env.readCommitted<Record<string, unknown>>(
            `SELECT b.id,b.state,b.integration_entity_id,e.external_id,s.generation,
                    s.mirror_status,s.conversion_phase,
                    b.provider_dispatch_started_at IS NOT NULL AS dispatch_started,
                    b.provider_dispatch_lease_until IS NOT NULL AS dispatch_lease_present
               FROM document_bindings b LEFT JOIN integration_entities e ON e.id=b.integration_entity_id
               LEFT JOIN slack_canvas_binding_state s ON s.binding_id=b.id
              WHERE b.document_id=$1 AND b.project_id=$2 ORDER BY b.id`,
            [document.id, task.projectId],
          );
          const create = await env.readCommitted<Record<string, unknown>>(
            `SELECT r.id,r.state AS receipt_state,r.document_binding_id,
                    r.confirmed_provider_identity IS NOT NULL AS confirmed_identity_present,
                    s.id AS step_id,s.state AS step_state,
                    s.dispatched_at IS NOT NULL AS dispatched,s.confirmed_at IS NOT NULL AS confirmed,
                    s.provider_dispatch_started_at IS NOT NULL AS dispatch_started,
                    s.provider_dispatch_lease_until IS NOT NULL AS dispatch_lease_present
               FROM integration_action_receipts r
               LEFT JOIN integration_action_receipt_steps s ON s.receipt_id=r.id AND s.project_id=r.project_id
              WHERE r.document_binding_id IN (SELECT id FROM document_bindings WHERE document_id=$1 AND project_id=$2)
                AND r.operation='create' ORDER BY r.id,s.sequence`,
            [document.id, task.projectId],
          );
          const work = await env.readCommitted<Record<string, unknown>>(
            `SELECT w.id,w.work_kind,w.failure_count,w.last_error_code,
                    w.lease_token IS NOT NULL AS claimed,
                    w.provider_dispatch_started_at IS NOT NULL AS dispatch_started,
                    w.provider_dispatch_lease_until IS NOT NULL AS dispatch_lease_present
               FROM document_binding_work w JOIN document_bindings b ON b.id=w.binding_id
              WHERE b.document_id=$1 AND b.project_id=$2 ORDER BY w.id`,
            [document.id, task.projectId],
          );
          const physicalCounts: Record<string, number> = {};
          for (const method of physicalCalls)
            physicalCounts[method] = (physicalCounts[method] ?? 0) + 1;
          initialSnapshots.push({
            pass: createTrace.pass,
            processed,
            binding,
            create,
            work,
            fakeCreates: slackTransport.inspectEnvGatedSlackFake(core.installation.id).total
              .canvasesCreate,
            physicalCounts,
          });
        }
      }
      for (let round = 0; round < 8; round++) await pass();
      observeInitialCreate = false;
      const emitInitialCreateFailure = () => {
        console.error(
          "private_lineage_initial_create_failed",
          JSON.stringify({
            firstError,
            createStages: createTrace.stages,
            passes: initialSnapshots,
          }),
        );
      };
      const initialBinding = await binding();
      const initialState = must(
        (await readCanvasBindingRow(seeder.db, initialBinding.id))?.state,
        "real Canvas generation missing",
      );
      if (initialBinding.state !== "live" || initialState.conversionPhase !== "editable")
        emitInitialCreateFailure();
      expect(initialBinding.state).toBe("live");
      expect(initialState.conversionPhase).toBe("editable");
      const entity = must(
        (
          await seeder.db
            .select()
            .from(integrationEntities)
            .where(
              eq(
                integrationEntities.id,
                must(initialBinding.integrationEntityId, "mirror binding has no provider entity"),
              ),
            )
        )[0],
        "actual Canvas entity missing",
      );
      const canvasId = entity.externalId;
      const evidence = () =>
        must(
          slackTransport.inspectEnvGatedSlackTestCanvasEvidence(core.installation.id, canvasId),
          "per-Canvas remote evidence missing",
        );
      const ownerGrantPresent = evidence().grantedPrincipals.some(
        (entry) =>
          entry.principal.kind === "user" &&
          entry.principal.id === SLACK_CORE.humanUserId &&
          entry.accessLevel === "write",
      );
      if (evidence().creates !== 1 || !ownerGrantPresent) emitInitialCreateFailure();
      expect(evidence().creates).toBe(1);
      expect(evidence().grantedPrincipals).toContainEqual(
        expect.objectContaining({
          principal: { kind: "user", id: SLACK_CORE.humanUserId },
          accessLevel: "write",
        }),
      );
      const activity = () =>
        seeder.query<{ requests: number; drains: number; work: number; outbox: number }>(
          `
        SELECT
          (SELECT count(*)::int FROM canvas_sync_requests WHERE document_id = $1) AS requests,
          (SELECT count(*)::int FROM document_sync_drains WHERE document_id = $1
            AND (due_at IS NOT NULL OR claim_token IS NOT NULL)) AS drains,
          (SELECT count(*)::int FROM document_binding_work WHERE binding_id = $2) AS work,
          (SELECT count(*)::int FROM integration_outbox WHERE task_id = $3
            AND status IN ('pending', 'sending', 'unconfirmed', 'failed')) AS outbox`,
          [document.id, initialBinding.id, task.id],
        );
      return {
        core,
        memberId,
        memberUserId,
        task,
        origin,
        destination,
        document,
        canvasId,
        initialBinding,
        initialState,
        physicalCalls,
        evidence,
        activity,
        pass,
        readDocument,
        session,
        agent,
        publicChannel,
        rootPause,
        dispose,
        diagnostics: {
          get lastMirrorNow() {
            return lastMirrorNow;
          },
          get firstQuiescenceError() {
            return firstQuiescenceError;
          },
          observe: recordTestFailure,
          checkpoint(at: Date) {
            lastMirrorNow = at;
          },
          begin() {
            observeQuiescence = true;
            firstQuiescenceError = null;
          },
          end() {
            observeQuiescence = false;
          },
        },
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  /** Preparing a choice does not consume it; acceptance still waits for document application. */
  async function preparePrivatePublication(
    native: Awaited<ReturnType<typeof nativePrivateLineage>>,
    body = "Enable staff first.\n\nPause if errors double.",
    expectedAttachmentId: string | null = null,
  ) {
    const {
      core,
      memberUserId,
      task,
      destination,
      document,
      initialBinding,
      readDocument,
      session,
      agent,
      pass,
      activity,
      diagnostics,
    } = native;
    const proposalBase = await readDocument();
    expect(proposalBase.state).toBe("live");
    const proposalBaseVersion = must(proposalBase.version, "live Canvas base version missing");
    const proposal = await updateDocumentProposal(
      seeder.db,
      session,
      {
        ref: formatDocumentRevisionRef(
          core.scaffold.projectSlug,
          proposalBase.seq,
          proposalBaseVersion,
        ),
        body,
        rationale:
          "Submit the owner's reviewed rollout change through native proposal authorization.",
      },
      documentProposalMutationCommand(session, "update_document", ulid()),
    );
    const submitted = await commitResultSubmission(seeder.db, {
      taskId: task.id,
      projectId: task.projectId,
      coordinatorAgentId: agent.id,
      executionGeneration: agent.executionGeneration,
      expectedCycle: session.taskState.cycle,
      request: {
        commandId: `private-lineage-submit:${ulid()}`,
        summary: "Reviewed rollout change.",
        include: [proposal.result_ref],
      },
      repository: null,
    });
    await refreshCanvasPublicationDestinationNames(
      seeder.db,
      { taskId: task.id, accountId: core.scaffold.accountId },
      () => core.client,
    );
    const choices = await prepareResultDocumentPublicationChoices(seeder.db, "slack", {
      taskId: task.id,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      authenticatedSurface: { kind: "web", actorUserId: memberUserId },
      requestNonce: ulid(),
    });
    const requests = await seeder.db
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.attemptId, submitted.attemptId));
    const selected = must(
      requests.find((row) => row.selectedDestinationTaskChannelId === destination.id),
      "real prepared public choice missing",
    );
    const choice = must(
      choices.find((row) => row.documentPublication.requestId === selected.id),
      "prepared choice does not match its actual public destination",
    );
    expect(choice.confirmationText).toContain("as a live Canvas.");
    expect(choice.confirmationText).toContain("Later edits stay in sync.");
    expect(choice.label).toMatch(/^#/);
    expect(choice.confirmationText).toContain(`to ${choice.label} as a live Canvas.`);
    const acceptInput = {
      taskId: task.id,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user" as const, id: memberUserId },
      decision: "accept" as const,
      commandId: `private-lineage-accept:${ulid()}`,
      documentPublication: choice.documentPublication,
    };
    const accept = () => acceptResultAttempt(seeder.db, acceptInput);
    async function apply() {
      const observedApplications = await dispatchTaskEffectsAndWait(seeder.db, {
        taskId: task.id,
        kinds: ["result_document_apply"],
        limit: 20,
      });
      const application = observedApplications.filter(
        (effect) => effect.target === submitted.attemptId,
      );
      expect(application).toHaveLength(1);
      expect(application[0]).toMatchObject({ state: "succeeded", leaseToken: null });
      expect(
        (
          await seeder.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId))
        )[0]?.state,
      ).toBe("accepted");
      const acceptedDocument = await readDocument();
      // The real core-origin isSlackTask feeds provider application moveToLibrary.
      expect(acceptedDocument).toMatchObject({
        placement: "library",
        taskId: null,
        sourceTaskId: task.id,
      });
      expect(
        await seeder.db
          .select()
          .from(taskAttachments)
          .where(eq(taskAttachments.documentId, document.id)),
      ).toEqual(
        expectedAttachmentId === null
          ? []
          : [expect.objectContaining({ id: expectedAttachmentId })],
      );
    }
    const scope = {
      taskId: task.id,
      attemptId: submitted.attemptId,
      documentId: document.id,
      documentProjectId: task.projectId,
      documentPublication: choice.documentPublication,
    };
    const publication = () => readCanvasPublicationEvidence(seeder.db, scope);
    async function readDiagnostic() {
      const mirrorAt = diagnostics.lastMirrorNow?.toISOString() ?? null;
      const clocks = await env.readCommitted<{ db_clock: string }>(
        "SELECT clock_timestamp()::text AS db_clock",
      );
      const work = await env.readCommitted<Record<string, unknown>>(
        `SELECT w.work_kind,w.target_version,w.abandon,
                w.dirty_since::text,w.written_at::text,w.next_attempt_at::text,w.lease_expires_at::text,
                w.lease_token IS NOT NULL AS claimed,
                COALESCE(w.lease_token IS NOT NULL AND w.lease_expires_at > clock_timestamp(),false) AS lease_live_by_db,
                COALESCE(w.next_attempt_at IS NULL OR w.next_attempt_at <= clock_timestamp(),false) AS due_by_db,
                COALESCE(w.next_attempt_at IS NULL OR w.next_attempt_at <= $4::timestamptz,false) AS due_by_last_mirror,
                COALESCE(w.written_at IS NULL OR w.dirty_since IS NULL
                  OR w.written_at <= $4::timestamptz - interval '2 seconds'
                  OR w.dirty_since <= $4::timestamptz - interval '10 seconds',false) AS debounce_or_max_wait_by_last_mirror,
                w.failure_count,w.failure_count>0 AS has_failures,
                w.last_error_code IS NOT NULL AS error_present,
                CASE WHEN w.last_error_code IS NULL THEN NULL
                     WHEN w.last_error_code IN ('missing_scope','invalid_auth','not_authed','token_revoked',
                       'account_inactive','timeout','ratelimited','canvas_not_found','Error',
                       'ProviderEntityError','CanvasLeaseLostError','unknown') THEN w.last_error_code
                     ELSE 'other' END AS known_error_code
           FROM document_binding_work w JOIN document_bindings b ON b.id=w.binding_id AND b.project_id=w.project_id
          WHERE ($1::text IS NOT NULL) AND w.project_id=$2 AND (b.document_id=$3 OR b.document_id IN (SELECT id FROM documents WHERE task_id=$5 OR source_task_id=$5))
          ORDER BY w.work_kind,w.id LIMIT 5`,
        [initialBinding.id, task.projectId, document.id, mirrorAt, task.id],
      );
      const mirrorState = await env.readCommitted<Record<string, unknown>>(
        `SELECT b.state,s.generation,s.mirror_status,s.conversion_phase,s.link_pending,
                b.desired_document_revision_id IS NOT NULL AS desired_revision_present,
                b.applied_document_revision_id IS NOT NULL AS applied_revision_present,
                d.current_revision_id IS NOT NULL AS current_revision_present,
                COALESCE(b.desired_document_revision_id=d.current_revision_id,false) AS desired_is_current,
                COALESCE(b.applied_document_revision_id=d.current_revision_id,false) AS applied_is_current,
                COALESCE(b.desired_document_revision_id=b.applied_document_revision_id,false) AS desired_is_applied,
                d.version,d.task_id IS NULL AS detached,d.source_task_id=$4 AS source_task_matches,
                d.placement='library' AS in_library
           FROM document_bindings b JOIN documents d ON d.id=b.document_id AND d.project_id=b.project_id
           LEFT JOIN slack_canvas_binding_state s ON s.binding_id=b.id AND s.project_id=b.project_id
          WHERE b.id=$1 AND b.project_id=$2 AND d.id=$3 LIMIT 1`,
        [initialBinding.id, task.projectId, document.id, task.id],
      );
      const association = await env.readCommitted<Record<string, unknown>>(
        `SELECT r.consumed_at IS NOT NULL AS consumed,
                r.selected_destination_task_channel_id=$4 AS selected_destination_matches,
                p.binding_id=$2 AS binding_matches,p.binding_generation,
                COALESCE(p.binding_generation=s.generation,false) AS generation_matches,
                p.link_receipt IS NOT NULL AS link_receipt_present,
                COALESCE(p.link_receipt->>'channelId'=$4::text,false) AS link_channel_matches,
                COALESCE(p.applied_revision_id=d.current_revision_id,false) AS applied_is_current,
                CASE WHEN p.refusal_code IN ('conflicting_canvas_installations','incompatible_canvas_binding')
                  THEN p.refusal_code WHEN p.refusal_code IS NULL THEN NULL ELSE 'other' END AS refusal_code
           FROM slack_canvas_publish_requests r
           JOIN slack_canvas_publication_documents p ON p.request_id=r.id
           JOIN documents d ON d.id=p.document_id AND d.project_id=p.document_project_id
           LEFT JOIN slack_canvas_binding_state s ON s.binding_id=p.binding_id
          WHERE r.id=$1 AND p.document_id=$3 AND p.document_project_id=$5
          ORDER BY p.id LIMIT 4`,
        [selected.id, initialBinding.id, document.id, destination.id, task.projectId],
      );
      const notices = await env.readCommitted<Record<string, unknown>>(
        `SELECT o.status,o.op,o.last_error_code AS error_code,o.payload->'notice'->>'kind' AS notice_kind,
                o.root_generation,o.sent_at IS NOT NULL AS sent,
                o.provider_message_id IS NOT NULL AS provider_identity_present,
                o.receipt IS NOT NULL AS receipt_present,
                COALESCE(o.payload->'notice'->'data'->>'bindingGeneration'=p.binding_generation::text,false) AS generation_matches,
                deletion.status AS withdrawal_status,
                deletion.provider_identity_present AS withdrawal_identity_present,
                deletion.receipt_present AS withdrawal_receipt_present
           FROM integration_outbox o
           JOIN slack_canvas_publication_documents p ON p.id::text=o.payload->'notice'->'data'->>'associationId'
           LEFT JOIN LATERAL (
             SELECT x.status,x.provider_message_id IS NOT NULL AS provider_identity_present,
                    x.receipt IS NOT NULL AS receipt_present
               FROM integration_outbox x
              WHERE x.account_id=o.account_id AND x.task_id=o.task_id AND x.channel_id=o.channel_id
                AND x.op='delete' AND x.payload->'notice'->>'kind'='slack.canvas_link_delete'
                AND x.payload->'notice'->'data'->>'sourceOutboxId'=o.id::text
              ORDER BY x.created_at,x.id LIMIT 1
           ) deletion ON true
          WHERE p.request_id=$1 AND p.document_id=$2 AND p.binding_id=$3
            AND o.task_id=$4 AND o.channel_id=$5 AND o.project_id=$6
            AND o.payload->'notice'->'data'->>'bindingId'=$3
            AND o.payload->'notice'->'data'->>'requestId'=$1::text
            AND o.payload->'notice'->>'kind' IN ('slack.canvas_link','slack.canvas_sync')
          ORDER BY o.created_at,o.id LIMIT 8`,
        [selected.id, document.id, initialBinding.id, task.id, destination.id, task.projectId],
      );
      const roots = await env.readCommitted<Record<string, unknown>>(
        `SELECT o.id IS NOT NULL AS root_present,o.status,o.root_generation,
                c.status AS channel_status,c.root_generation AS channel_root_generation,
                COALESCE(c.coordinates->>'thread_ts'<>'',false) AS thread_present,
                o.root_generation=c.root_generation AS generation_matches,
                o.marker IS NOT NULL AS marker_present,o.claim_token IS NOT NULL AS claimed,
                COALESCE(o.claim_expires_at>clock_timestamp(),false) AS claim_live_by_db,
                o.provider_dispatch_started_at IS NOT NULL AS dispatch_started,
                COALESCE(o.provider_dispatch_lease_until>clock_timestamp(),false) AS dispatch_lease_live_by_db,
                CASE WHEN o.payload->'notice'->>'kind' IN ('slack.canvas_link','slack.canvas_sync')
                  THEN o.payload->'notice'->>'kind' WHEN o.payload->'notice' IS NULL THEN NULL
                  ELSE 'other' END AS notice_kind,
                o.provider_message_id IS NOT NULL AS provider_identity_present,
                o.receipt IS NOT NULL AS receipt_present,o.root_claim_id IS NOT NULL AS root_claim_present,
                o.sent_at IS NOT NULL AS sent
           FROM task_channels c LEFT JOIN integration_outbox o
             ON o.channel_id=c.id AND o.task_id=c.task_id AND o.account_id=$1
                AND o.project_id=$2 AND o.op='create_root'
          WHERE c.task_id=$3 AND c.id=$4
          ORDER BY o.root_generation,o.id LIMIT 4`,
        [core.scaffold.accountId, task.projectId, task.id, destination.id],
      );
      const committedActivity = await env.readCommitted<{
        requests: number;
        drains: number;
        work: number;
        outbox: number;
      }>(
        `SELECT
          (SELECT count(*)::int FROM canvas_sync_requests WHERE document_id=$1) AS requests,
          (SELECT count(*)::int FROM document_sync_drains WHERE document_id=$1
            AND (due_at IS NOT NULL OR claim_token IS NOT NULL)) AS drains,
          (SELECT count(*)::int FROM document_binding_work WHERE binding_id=$2) AS work,
          (SELECT count(*)::int FROM integration_outbox WHERE task_id=$3
            AND status IN ('pending','sending','unconfirmed','failed')) AS outbox`,
        [document.id, initialBinding.id, task.id],
      );
      return {
        activity: committedActivity,
        dbClock: clocks[0]?.db_clock ?? null,
        wallClock: new Date().toISOString(),
        lastMirrorClock: mirrorAt,
        firstError: diagnostics.firstQuiescenceError,
        work,
        mirrorState,
        association,
        notices,
        roots,
      };
    }
    async function logQuiescenceFailure() {
      try {
        const target = native.rootPause.diagnosticTarget();
        const selectedRoot = target
          ? await env.readCommitted<Record<string, unknown>>(
              `SELECT o.status,
                      CASE WHEN o.last_error_code IS NULL THEN NULL
                        WHEN o.last_error_code IN (SELECT jsonb_array_elements_text($7::jsonb)) THEN o.last_error_code
                        ELSE 'other' END AS last_error_code,
                      o.reconcile_attempts,o.reconcile_due_at::text,o.retry_after::text,
                      o.reconcile_retry_after::text,
                      CASE WHEN o.reconcile_last_error_code IS NULL THEN NULL
                        WHEN o.reconcile_last_error_code IN (SELECT jsonb_array_elements_text($7::jsonb)) THEN o.reconcile_last_error_code
                        ELSE 'other' END AS reconcile_last_error_code,
                      o.claim_token IS NOT NULL AS claimed,
                      COALESCE(o.claim_expires_at>clock_timestamp(),false) AS claim_live_by_db,
                      o.reconcile_claim_token IS NOT NULL AS reconcile_claimed,
                      COALESCE(o.reconcile_claim_expires_at>clock_timestamp(),false) AS reconcile_claim_live_by_db,
                      o.provider_dispatch_started_at IS NOT NULL AS dispatch_started,
                      o.provider_dispatch_lease_until IS NOT NULL AS dispatch_highwater_present,
                      COALESCE(o.provider_dispatch_lease_until>clock_timestamp(),false) AS dispatch_highwater_live_by_db
                 FROM integration_outbox o
                WHERE o.id=$1 AND o.account_id=$2 AND o.project_id=$3 AND o.task_id=$4
                  AND o.channel_id=$5 AND o.root_generation=$6 AND o.op='create_root'
                LIMIT 1`,
              [
                target.id,
                core.scaffold.accountId,
                task.projectId,
                task.id,
                destination.id,
                target.rootGeneration,
                JSON.stringify(privateRootErrorCodes),
              ],
            )
          : [];
        console.error(
          "private_lineage_quiescence_failed",
          JSON.stringify({
            ...(await readDiagnostic()),
            firstPhysicalGateError: native.rootPause.firstPhysicalGateError,
            selectedRoot,
          }),
        );
      } catch (error) {
        // Diagnostics must not replace the original strict quiescence failure.
        console.error(
          "private_lineage_quiescence_diagnostic_unavailable",
          JSON.stringify(
            privateCreateError({
              stage: "binding_work",
              error: error instanceof Error ? error : null,
            }),
          ),
        );
      }
    }
    async function quiesce() {
      diagnostics.begin();
      try {
        for (let round = 0; round < 12; round++) {
          await pass();
          const [counts] = await activity();
          if (
            counts?.requests === 0 &&
            counts.drains === 0 &&
            counts.work === 0 &&
            counts.outbox === 0
          )
            return;
        }
        await logQuiescenceFailure();
        throw new Error(`private lineage did not quiesce: ${JSON.stringify(await activity())}`);
      } finally {
        diagnostics.end();
      }
    }
    return {
      ...native,
      selected,
      choice,
      submitted,
      acceptInput,
      accept,
      apply,
      publication,
      quiesce,
      readDiagnostic,
      replay: accept,
    };
  }

  /** Applied publication with a closed source conversation and a pending selected public root. */
  async function closedPendingPrivateLineage() {
    const native = await nativePrivateLineage();
    try {
      const prepared = await preparePrivatePublication(native);
      await prepared.accept();
      await prepared.apply();
      await closePrivateConversation(prepared);
      return prepared;
    } catch (error) {
      native.dispose();
      throw error;
    }
  }

  async function closePrivateConversation(fixture: PreparedPrivateLineage) {
    const state = must(await resolveTaskState(seeder.db, fixture.task.id), "source state missing");
    expect(state.phase).toBe("execute");
    const action = must(
      state.availableActions.find((candidate) => candidate.kind === "close_conversation"),
      "accepted optional Result must leave member conversation closure available",
    );
    await closeConversationAsMember(seeder.db, {
      projectId: fixture.task.projectId,
      taskId: fixture.task.id,
      userId: fixture.memberUserId,
      commandId: `private-lineage-close:${ulid()}`,
      action,
    });
    expect(await resolveTaskState(seeder.db, fixture.task.id)).toMatchObject({
      phase: "closed",
      outcome: "success",
    });
    const { entitlements } = await canvasAccess.readCanvasAccessState(
      seeder.db,
      fixture.initialBinding,
      fixture.canvasId,
    );
    expect(entitlements.desired).not.toContainEqual({ kind: "user", id: SLACK_CORE.humanUserId });
  }

  /** The positive baseline requires actual same-generation root materialization and strict quiet. */
  async function acceptedPrivateLineage() {
    const fixture = await closedPendingPrivateLineage();
    const {
      core,
      memberId,
      memberUserId,
      task,
      origin,
      destination,
      document,
      canvasId,
      initialBinding,
      physicalCalls,
      evidence,
      activity,
      pass,
      quiesce,
      publication,
      readDocument,
      replay,
      dispose,
      publicChannel,
    } = fixture;
    try {
      await quiesce();
      // Explicit accepted publication owns public root creation; private admission does not.
      const activeDestination = must(
        (await seeder.db.select().from(taskChannels).where(eq(taskChannels.id, destination.id)))[0],
        "accepted public destination missing",
      );
      expect(activeDestination).toMatchObject({
        id: destination.id,
        taskId: task.id,
        privacy: "public",
        status: "active",
        result: true,
        rootGeneration: destination.rootGeneration,
      });
      const publicCoordinates = slackCoordinatesSchema.parse(activeDestination.coordinates);
      expect(publicCoordinates).toMatchObject({
        installationId: core.installation.id,
        channel: publicChannel,
      });
      const publicRootTs = must(publicCoordinates.thread_ts, "accepted public root thread missing");
      expect(publicRootTs).toMatch(/^\d+\.\d+$/);
      const roots = await seeder.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, core.scaffold.accountId),
            eq(integrationOutbox.projectId, task.projectId),
            eq(integrationOutbox.taskId, task.id),
            eq(integrationOutbox.channelId, activeDestination.id),
            eq(integrationOutbox.op, "create_root"),
            eq(integrationOutbox.rootGeneration, activeDestination.rootGeneration),
          ),
        );
      expect(roots).toHaveLength(1);
      const root = must(roots[0], "accepted public root outbox missing");
      expect(root).toMatchObject({
        status: "sent",
        providerMessageId: publicRootTs,
        lastErrorCode: null,
      });
      expect(root.sentAt).not.toBeNull();
      const receipt = must(root.receipt, "sent public root lacks returned receipt");
      expect(slackCoordinatesSchema.parse(receipt.coordinates)).toMatchObject({
        installationId: core.installation.id,
        channel: publicChannel,
        thread_ts: publicRootTs,
      });
      expect(receipt.providerReceipt).toEqual({ channel: publicChannel, ts: publicRootTs });
      const rootMarker = must(root.marker, "sent public root lacks marker");
      const rootClaim = must(
        (
          await seeder.db
            .select()
            .from(taskSubscriptions)
            .where(
              eq(
                taskSubscriptions.id,
                must(root.rootClaimId, "sent public root lacks its real claim"),
              ),
            )
        )[0],
        "confirmed public root claim missing",
      );
      const publicKey = must(
        channelRoutingKey(core.scaffold.accountId, {
          provider: activeDestination.provider,
          kind: activeDestination.kind,
          destination: activeDestination.coordinates,
          result: false,
          triggerOrigin: false,
        }),
        "materialized public routing key missing",
      );
      expect(rootClaim).toMatchObject({
        taskId: task.id,
        channelId: activeDestination.id,
        purpose: "continuation",
        followupRow: "replies",
        keyScope: publicKey.scope,
        key: publicKey.key,
      });
      expect(rootClaim.acceptance.pendingRootMarker).toBe(rootMarker);
      expect(rootClaim.status).not.toBe("pending_root");
      expect(
        core.client
          .callsTo("chat.postMessage")
          .some(
            ({ args }) =>
              isJsonObject(args) &&
              args.channel === publicChannel &&
              args.thread_ts === undefined &&
              args.metadata !== undefined &&
              isJsonObject(args.metadata) &&
              args.metadata.event_type === "unc_outbox" &&
              args.metadata.event_payload !== undefined &&
              isJsonObject(args.metadata.event_payload) &&
              args.metadata.event_payload.marker === rootMarker,
          ),
      ).toBe(true);
      expect(
        slackTransport.readEnvGatedSlackFakeCanvas(core.installation.id, canvasId).blocks,
      ).toEqual(["Enable staff first.", "Pause if errors double."]);
      const proof = must(
        (await publication()).confirmedPublicationProof,
        "selected public publication lacks proof",
      );
      expect(proof).toMatchObject({
        bindingId: initialBinding.id,
        canvasId,
        selectedPrincipal: { kind: "channel", id: publicChannel },
        channelId: destination.id,
      });
      const association = must(
        (
          await seeder.db
            .select()
            .from(slackCanvasPublicationDocuments)
            .where(eq(slackCanvasPublicationDocuments.id, proof.associationId))
        )[0],
        "retained association missing",
      );
      expect(association).toMatchObject({
        documentId: document.id,
        actorUserId: memberUserId,
        bindingId: initialBinding.id,
      });
      // The explicitly closed native source grants no USER; removal tests CHANNEL only.
      expect(evidence().grantedPrincipals).toEqual([
        expect.objectContaining({
          principal: { kind: "channel", id: publicChannel },
          accessLevel: "write",
        }),
      ]);
      const quietCalls = physicalCalls.length;
      await pass();
      expect(physicalCalls).toHaveLength(quietCalls);
      expect(await activity()).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 0 }]);
      expect((await readDocument()).sourceTaskId).toBe(task.id);
      // The native private origin stays the task's source after acceptance.
      expect(
        (await seeder.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]
          ?.integrationOriginChannelKey,
      ).toBe(origin.logicalKey);
      return {
        core,
        memberId,
        memberUserId,
        task,
        origin,
        destination: activeDestination,
        document,
        canvasId,
        proof,
        initialBinding,
        physicalCalls,
        evidence,
        activity,
        pass,
        quiesce,
        publication,
        readDocument,
        replay,
        dispose,
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  type NativePrivateLineage = Awaited<ReturnType<typeof nativePrivateLineage>>;
  type PreparedPrivateLineage = Awaited<ReturnType<typeof preparePrivatePublication>>;

  async function createPrivateSibling(native: NativePrivateLineage, title: string, body: string) {
    const document = await createDocumentAsHuman(
      seeder.db,
      { projectId: native.task.projectId, userId: native.memberUserId },
      {
        placement: "task",
        taskId: native.task.id,
        title,
        kind: "canvas",
        body,
        rationale: "Private content excluded from the current Result publication.",
      },
    );
    for (let round = 0; round < 8; round++) await native.pass();
    const initialBinding = must(
      (
        await seeder.db
          .select()
          .from(documentBindings)
          .where(eq(documentBindings.documentId, document.id))
      )[0],
      "private sibling binding missing",
    );
    const initialState = must(
      (await readCanvasBindingRow(seeder.db, initialBinding.id))?.state,
      "private sibling generation missing",
    );
    const entity = must(
      (
        await seeder.db
          .select()
          .from(integrationEntities)
          .where(
            eq(
              integrationEntities.id,
              must(initialBinding.integrationEntityId, "sibling entity id missing"),
            ),
          )
      )[0],
      "private sibling entity missing",
    );
    const canvasId = entity.externalId;
    return {
      ...native,
      document,
      initialBinding,
      initialState,
      canvasId,
      readDocument: async () =>
        must(
          (await seeder.db.select().from(documents).where(eq(documents.id, document.id)))[0],
          "private sibling missing",
        ),
      evidence: () =>
        must(
          slackTransport.inspectEnvGatedSlackTestCanvasEvidence(
            native.core.installation.id,
            canvasId,
          ),
          "private sibling evidence missing",
        ),
    };
  }

  async function expectUnpublishedPrivateCanvas(
    fixture: NativePrivateLineage,
    body: string,
    privateOwner: boolean,
  ) {
    const state = await canvasAccess.readCanvasAccessState(
      seeder.db,
      fixture.initialBinding,
      fixture.canvasId,
    );
    expect(state.entitlements.desired).not.toContainEqual({
      kind: "channel",
      id: fixture.publicChannel,
    });
    expect(state.entitlements.reasons).not.toContainEqual(
      expect.objectContaining({ principal: { kind: "channel", id: fixture.publicChannel } }),
    );
    expect(
      await seeder.db
        .select()
        .from(slackCanvasPublicationDocuments)
        .where(eq(slackCanvasPublicationDocuments.documentId, fixture.document.id)),
    ).toEqual([]);
    // Remote read/write authority is the ACL actually sent through the production dispatch gate.
    expect(fixture.evidence().grantedPrincipals).toEqual(
      privateOwner
        ? [{ principal: { kind: "user", id: SLACK_CORE.humanUserId }, accessLevel: "write" }]
        : [],
    );
    expect(fixture.evidence().accessCalls).not.toContainEqual(
      expect.objectContaining({
        operation: "set",
        principal: { kind: "channel", id: fixture.publicChannel },
      }),
    );
    expect(
      await env.readCommitted(
        `SELECT id FROM integration_action_receipts WHERE document_binding_id=$1
        AND principal_kind='channel' AND principal_id=$2 AND access_intent='grant'`,
        [fixture.initialBinding.id, fixture.publicChannel],
      ),
    ).toEqual([]);
    expect(
      slackTransport.readEnvGatedSlackFakeCanvas(fixture.core.installation.id, fixture.canvasId)
        .blocks,
    ).toEqual([body]);
  }

  /** Follow all task documents and their persisted scheduler retry checkpoints. */
  function trackPrivateLineageDocuments(native: NativePrivateLineage) {
    const pass = native.pass;
    native.pass = async () => {
      const [checkpoint] = await seeder.query<{ due_at: Date | null }>(
        `SELECT min(w.next_attempt_at) AS due_at FROM document_binding_work w
       JOIN document_bindings b ON b.id=w.binding_id JOIN documents d ON d.id=b.document_id
       WHERE d.task_id=$1 OR d.source_task_id=$1`,
        [native.task.id],
      );
      // Advance only the scheduler to the recorded retry checkpoint; physical SEND uses the DB clock.
      await pass(
        new Date(Math.max(Date.now() + 120_000, (checkpoint?.due_at?.getTime() ?? 0) + 1)),
      );
    };
    native.activity = () =>
      seeder.query<{ requests: number; drains: number; work: number; outbox: number }>(
        `WITH owned AS (SELECT id FROM documents WHERE task_id=$1 OR source_task_id=$1)
     SELECT
      (SELECT count(*)::int FROM canvas_sync_requests WHERE document_id IN (SELECT id FROM owned)) AS requests,
      (SELECT count(*)::int FROM document_sync_drains WHERE document_id IN (SELECT id FROM owned)
        AND (due_at IS NOT NULL OR claim_token IS NOT NULL)) AS drains,
      (SELECT count(*)::int FROM document_binding_work w JOIN document_bindings b ON b.id=w.binding_id
        WHERE b.document_id IN (SELECT id FROM owned)) AS work,
      (SELECT count(*)::int FROM integration_outbox WHERE task_id=$1
        AND status IN ('pending','sending','unconfirmed','failed')) AS outbox`,
        [native.task.id],
      );
  }

  function privatePublicWrites(fixture: NativePrivateLineage) {
    return [
      ...fixture.core.client.callsTo("chat.postMessage"),
      ...fixture.core.client.callsTo("chat.update"),
    ].filter(({ args }) => isJsonObject(args) && args.channel === fixture.publicChannel);
  }

  async function expectPrivatePublicRootAbsent(fixture: NativePrivateLineage) {
    expect(privatePublicWrites(fixture)).toEqual([]);
    const rows = await env.readCommitted<{
      status: string;
      thread_ts: string | null;
      delivered_roots: number;
    }>(
      `SELECT c.status,c.coordinates->>'thread_ts' AS thread_ts,
              (SELECT count(*)::int FROM integration_outbox o
                WHERE o.task_id=c.task_id AND o.channel_id=c.id AND o.op='create_root'
                  AND (o.status='sent' OR o.provider_message_id IS NOT NULL OR o.receipt IS NOT NULL))
                AS delivered_roots
         FROM task_channels c WHERE c.task_id=$1 AND c.id=$2`,
      [fixture.task.id, fixture.destination.id],
    );
    expect(rows).toHaveLength(1);
    const destination = must(rows[0], "pending public destination missing");
    expect(destination.status).not.toBe("active");
    expect(destination.thread_ts).toBeNull();
    expect(destination.delivered_roots).toBe(0);
  }

  async function expectNoPrivatePublicAdmission(fixture: NativePrivateLineage) {
    await expectPrivatePublicRootAbsent(fixture);
    expect(fixture.evidence().grantedPrincipals).not.toContainEqual(
      expect.objectContaining({ principal: { kind: "channel", id: fixture.publicChannel } }),
    );
    expect(fixture.evidence().accessCalls).not.toContainEqual(
      expect.objectContaining({
        operation: "set",
        principal: { kind: "channel", id: fixture.publicChannel },
      }),
    );
    const notices = await env.readCommitted<{ count: number }>(
      `SELECT count(*)::int AS count FROM integration_outbox
        WHERE task_id=$1 AND channel_id=$2
          AND (op='create_root' OR payload->'notice'->>'kind' IN ('slack.canvas_link','slack.canvas_sync'))`,
      [fixture.task.id, fixture.destination.id],
    );
    expect(notices).toEqual([{ count: 0 }]);
    const state = await canvasAccess.readCanvasAccessState(
      seeder.db,
      fixture.initialBinding,
      fixture.canvasId,
    );
    expect(state.entitlements.desired).not.toContainEqual({
      kind: "channel",
      id: fixture.publicChannel,
    });
    if (
      state.entitlements.desired.some(
        (principal) => principal.kind === "user" && principal.id === SLACK_CORE.humanUserId,
      )
    )
      expect(fixture.evidence().grantedPrincipals).toContainEqual(
        expect.objectContaining({
          principal: { kind: "user", id: SLACK_CORE.humanUserId },
          accessLevel: "write",
        }),
      );
  }

  function pendingWithdrawalState(fixture: PreparedPrivateLineage) {
    return env.readCommitted<{
      member_present: boolean;
      destination_closed: boolean;
      access_demands: number;
      drain_armed: boolean;
    }>(
      `SELECT EXISTS(SELECT 1 FROM members WHERE id=$1) AS member_present,
              EXISTS(SELECT 1 FROM task_channels c
                JOIN slack_canvas_publish_requests r ON r.selected_destination_task_channel_id=c.id
                WHERE r.id=$4 AND c.status='closed') AS destination_closed,
              (SELECT count(*)::int FROM canvas_sync_requests
                WHERE project_id=$2 AND document_id=$3 AND access=true) AS access_demands,
              EXISTS(SELECT 1 FROM document_sync_drains WHERE document_id=$3
                AND due_at IS NOT NULL) AS drain_armed`,
      [fixture.memberId, fixture.task.projectId, fixture.document.id, fixture.selected.id],
    );
  }

  function pendingPrivateRootEvidence(fixture: PreparedPrivateLineage) {
    const evidence = fixture.evidence();
    const principal = (kind: "user" | "channel", id: string) => ({
      granted: evidence.grantedPrincipals.filter(
        (entry) => entry.principal.kind === kind && entry.principal.id === id,
      ).length,
      set: evidence.accessCalls.filter(
        (entry) =>
          entry.operation === "set" && entry.principal.kind === kind && entry.principal.id === id,
      ).length,
      deleted: evidence.accessCalls.filter(
        (entry) =>
          entry.operation === "delete" &&
          entry.principal.kind === kind &&
          entry.principal.id === id,
      ).length,
    });
    return {
      ownerUser: principal("user", SLACK_CORE.humanUserId),
      selectedChannel: principal("channel", fixture.publicChannel),
      physicalPublicPosts: fixture.core.client
        .callsTo("chat.postMessage")
        .filter(({ args }) => isJsonObject(args) && args.channel === fixture.publicChannel).length,
    };
  }

  function beginPendingPrivateRoot(fixture: PreparedPrivateLineage) {
    fixture.rootPause.arm({
      accountId: fixture.core.scaffold.accountId,
      projectId: fixture.task.projectId,
      taskId: fixture.task.id,
      channelId: fixture.destination.id,
      publicChannel: fixture.publicChannel,
      rootGeneration: fixture.destination.rootGeneration,
      bindingId: fixture.initialBinding.id,
      bindingGeneration: fixture.initialState.generation,
      requestId: fixture.selected.id,
    });
    const before = pendingPrivateRootEvidence(fixture);
    const paused = fixture.rootPause.ready();
    let preparationPasses = 0;
    const progressKey = (snapshot: Awaited<ReturnType<typeof fixture.readDiagnostic>>) =>
      JSON.stringify({
        evidence: pendingPrivateRootEvidence(fixture),
        activity: snapshot.activity,
        mirrorState: snapshot.mirrorState,
        association: snapshot.association,
        notices: snapshot.notices,
        roots: snapshot.roots.map((root) => ({
          present: root.root_present,
          status: root.status,
          generation: root.root_generation,
          channelStatus: root.channel_status,
          threadPresent: root.thread_present,
          noticeKind: root.notice_kind,
          providerIdentityPresent: root.provider_identity_present,
          receiptPresent: root.receipt_present,
          rootClaimPresent: root.root_claim_present,
          sent: root.sent,
        })),
      });
    fixture.diagnostics.begin();
    const running = (async () => {
      let previousProgress = progressKey(await fixture.readDiagnostic());
      for (let round = 0; round < 12; round++) {
        // A paused physical attempt owns its current pass; never start another preparation pass.
        if (fixture.rootPause.observation().ready) {
          await paused;
          return;
        }
        preparationPasses += 1;
        const pass = fixture.pass();
        let outcome: "paused" | "completed";
        try {
          outcome = await Promise.race([
            paused.then(() => "paused" as const),
            pass.then(() => "completed" as const),
          ]);
        } catch (error) {
          await pass.catch(() => undefined);
          throw error;
        }
        if (outcome === "paused" || fixture.rootPause.observation().ready) {
          // This resolves only after the caller releases the exact gate and its current pass settles.
          await pass;
          return;
        }
        await pass;
        await expectPrivatePublicRootAbsent(fixture);
        expect(pendingPrivateRootEvidence(fixture).physicalPublicPosts).toBe(
          before.physicalPublicPosts,
        );
        const snapshot = await fixture.readDiagnostic();
        expect(
          snapshot.firstError,
          "preparation must not continue through a mirror error",
        ).toBeNull();
        expect(
          snapshot.work.length,
          "unpaused preparation must retain real due work",
        ).toBeGreaterThan(0);
        for (const work of snapshot.work)
          expect(work).toMatchObject({
            abandon: false,
            claimed: false,
            lease_live_by_db: false,
            due_by_last_mirror: true,
            debounce_or_max_wait_by_last_mirror: true,
            failure_count: 0,
            has_failures: false,
            error_present: false,
            known_error_code: null,
          });
        expect(
          snapshot.roots.every((root) => root.root_present === false || root.status === "pending"),
          "an unpaused root must not be sent, failed or ambiguous",
        ).toBe(true);
        const progress = progressKey(snapshot);
        expect(
          progress,
          "preparation must change actual access or durable preparation state",
        ).not.toBe(previousProgress);
        previousProgress = progress;
      }
      throw new Error(
        "private lineage preparation did not reach its selected root physical gate within 12 passes",
      );
    })().finally(() => {
      fixture.diagnostics.end();
    });
    void running.catch(() => undefined);
    const ready = (async () => {
      let root: { id: string; marker: string };
      try {
        root = await Promise.race([
          paused,
          running.then(() => {
            throw new Error(
              "private lineage preparation ended without its selected root physical gate",
            );
          }),
        ]);
      } catch (error) {
        try {
          const after = pendingPrivateRootEvidence(fixture);
          console.error(
            "private_lineage_pending_root_failed",
            JSON.stringify({
              stage: "root_preparation_not_paused",
              preparationPasses,
              before,
              after,
              transport: {
                ...fixture.rootPause.observation(),
                physicalSends: after.physicalPublicPosts - before.physicalPublicPosts,
              },
              ...(await fixture.readDiagnostic()),
            }),
          );
        } catch (diagnosticError) {
          try {
            console.error(
              "private_lineage_pending_root_diagnostic_unavailable",
              JSON.stringify({
                stage: "root_preparation_not_paused",
                preparationPasses,
                error: privateCreateError({
                  stage: "binding_work",
                  error: diagnosticError instanceof Error ? diagnosticError : null,
                }),
              }),
            );
          } catch {
            // Preserve the original preparation failure if diagnostic output fails.
          }
        }
        throw error;
      }
      await assertSessionConnectionFree(seeder);
      await expectPrivatePublicRootAbsent(fixture);
      expect(fixture.evidence().grantedPrincipals).toEqual([
        expect.objectContaining({
          principal: { kind: "channel", id: fixture.publicChannel },
          accessLevel: "write",
        }),
      ]);
      const state = await canvasAccess.readCanvasAccessState(
        seeder.db,
        fixture.initialBinding,
        fixture.canvasId,
      );
      expect(state.inventory.effectiveAccess).toContainEqual(
        expect.objectContaining({
          accountId: fixture.initialBinding.accountId,
          accountIntegrationId: fixture.initialBinding.accountIntegrationId,
          providerScopeId: fixture.initialBinding.providerScopeId,
          target: fixture.canvasId,
          principal: { kind: "channel", id: fixture.publicChannel },
          confirmed: true,
        }),
      );
      expect((await fixture.publication()).confirmedPublicationProof).toBeNull();
      return root;
    })();
    void ready.catch(() => undefined);
    return { ready, running };
  }

  interface WithdrawalRootSnapshot {
    id: string;
    marker: string | null;
    root_claim_id: string | null;
    association_id: string | null;
    immutable_hash: string;
    row_hash: string;
    status: string;
    attempts: number;
    root_generation: number;
    exact_notice: boolean;
    last_error_code: string | null;
    reconcile_attempts: number;
    reconcile_last_error_code: string | null;
    retry_first_failed_at: string | null;
    reconcile_first_failed_at: string | null;
    dispatch_started_at: string | null;
    dispatch_until: string | null;
    start_not_before: boolean;
    highwater_not_shortened: boolean;
    unclaimed: boolean;
    reconcile_unclaimed: boolean;
    no_retry: boolean;
    no_delivery: boolean;
    due_at: string | null;
  }

  function withdrawalOutboxInventory(fixture: PreparedPrivateLineage) {
    return env.readCommitted<{
      id: string;
      row_hash: string;
      status: string;
      selected_destination: boolean;
    }>(
      `SELECT o.id,md5(to_jsonb(o)::text) AS row_hash,o.status,
              COALESCE(o.task_id=$1 AND o.channel_id=$2,false) AS selected_destination
         FROM integration_outbox o ORDER BY o.id`,
      [fixture.task.id, fixture.destination.id],
    );
  }

  async function readWithdrawalRoot(
    fixture: PreparedPrivateLineage,
    id: string,
    previous?: WithdrawalRootSnapshot,
  ) {
    const rows = await env.readCommitted<WithdrawalRootSnapshot>(
      `SELECT o.id,o.marker,o.root_claim_id,
              o.payload->'notice'->'data'->>'associationId' AS association_id,
              md5((to_jsonb(o)-ARRAY['status','due_at','claim_token','claim_expires_at',
                'last_error_code','retry_after','reconcile_due_at','reconcile_claim_token',
                'reconcile_claim_expires_at','reconcile_attempts','reconcile_retry_after',
                'reconcile_last_error_code','retry_first_failed_at','reconcile_first_failed_at',
                'provider_dispatch_started_at','provider_dispatch_lease_until','updated_at','attempts'])::text) AS immutable_hash,
              md5(to_jsonb(o)::text) AS row_hash,o.status,o.attempts,o.root_generation,
              EXISTS(SELECT 1 FROM slack_canvas_publication_documents p
                WHERE p.id::text=o.payload->'notice'->'data'->>'associationId'
                  AND p.request_id=$7 AND p.binding_id=$8 AND p.binding_generation=$9
                  AND o.payload->'notice'->>'kind'='slack.canvas_link'
                  AND o.payload->'notice'->'data'->>'requestId'=$7::text
                  AND o.payload->'notice'->'data'->>'bindingId'=$8
                  AND o.payload->'notice'->'data'->>'bindingGeneration'=$9::text) AS exact_notice,
              o.last_error_code,o.reconcile_attempts,o.reconcile_last_error_code,
              o.retry_first_failed_at::text,o.reconcile_first_failed_at::text,
              o.provider_dispatch_started_at::text AS dispatch_started_at,
              o.provider_dispatch_lease_until::text AS dispatch_until,
              COALESCE($10::timestamptz IS NULL OR o.provider_dispatch_started_at >= $10::timestamptz,false) AS start_not_before,
              COALESCE($11::timestamptz IS NULL OR o.provider_dispatch_lease_until >= $11::timestamptz,false) AS highwater_not_shortened,
              o.claim_token IS NULL AND o.claim_expires_at IS NULL AS unclaimed,
              o.reconcile_claim_token IS NULL AND o.reconcile_claim_expires_at IS NULL AS reconcile_unclaimed,
              o.due_at::text AS due_at,
              (o.status IN ('failed','superseded','sent') OR (o.due_at IS NULL AND o.retry_after IS NULL))
                AND o.reconcile_due_at IS NULL AND o.reconcile_retry_after IS NULL AS no_retry,
              o.provider_message_id IS NULL AND o.receipt IS NULL AND o.sent_at IS NULL AS no_delivery
         FROM integration_outbox o
        WHERE o.id=$1 AND o.account_id=$2 AND o.project_id=$3 AND o.task_id=$4
          AND o.channel_id=$5 AND o.root_generation=$6 AND o.op='create_root'`,
      [
        id,
        fixture.core.scaffold.accountId,
        fixture.task.projectId,
        fixture.task.id,
        fixture.destination.id,
        fixture.destination.rootGeneration,
        fixture.selected.id,
        fixture.initialBinding.id,
        fixture.initialState.generation,
        previous?.dispatch_started_at ?? null,
        previous?.dispatch_until ?? null,
      ],
    );
    expect(rows).toHaveLength(1);
    return must(rows[0], "original selected withdrawal root missing");
  }

  async function capturePendingPrivateRoot(
    fixture: PreparedPrivateLineage,
    identity: { id: string; marker: string },
  ) {
    const root = await readWithdrawalRoot(fixture, identity.id);
    expect(root.marker === identity.marker, "paused root must retain its actual marker").toBe(true);
    expect(root.root_claim_id !== null && root.association_id !== null).toBe(true);
    expect(root.exact_notice).toBe(true);
    expect(root.status).toBe("sending");
    expect(root.attempts).toBe(1);
    expect(root.dispatch_started_at !== null && root.dispatch_until !== null).toBe(true);
    expect(root.no_delivery).toBe(true);
    const inventory = await withdrawalOutboxInventory(fixture);
    expect(
      inventory.every(
        (row) =>
          row.id === root.id ||
          (!row.selected_destination && (row.status === "sent" || row.status === "superseded")),
      ),
      "only unchanged terminal historical outbox rows may accompany the selected root",
    ).toBe(true);
    return { root, inventory };
  }

  type CapturedWithdrawalRoot = Awaited<ReturnType<typeof capturePendingPrivateRoot>>;

  async function expectRetainedWithdrawalRoot(
    fixture: PreparedPrivateLineage,
    baseline: CapturedWithdrawalRoot,
  ) {
    const root = await readWithdrawalRoot(fixture, baseline.root.id);
    // Compare secrets/identities internally; assertion output must never print the marker or row.
    expect(root.row_hash === baseline.root.row_hash, "retained original root changed").toBe(true);
    expect(
      JSON.stringify(await withdrawalOutboxInventory(fixture)) ===
        JSON.stringify(baseline.inventory),
      "complete outbox inventory changed beyond the settled original root baseline",
    ).toBe(true);
    expect(root.status).toBe("failed");
    expect(root.last_error_code).toBe(baseline.root.last_error_code);
    expect(root.reconcile_attempts).toBe(0);
    expect(root.unclaimed && root.reconcile_unclaimed && root.no_retry && root.no_delivery).toBe(
      true,
    );
    expect(root.exact_notice).toBe(true);
    expect(
      await env.readCommitted<{ root_generation: number }>(
        "SELECT root_generation FROM task_channels WHERE task_id=$1 AND id=$2",
        [fixture.task.id, fixture.destination.id],
      ),
    ).toEqual([{ root_generation: fixture.destination.rootGeneration }]);
    await expectPrivatePublicRootAbsent(fixture);
  }

  async function expectWithdrawalQueues(fixture: PreparedPrivateLineage) {
    expect(await fixture.activity()).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 1 }]);
    expect(
      await env.readCommitted<{ requests: number; drains: number; work: number; outbox: number }>(
        `SELECT (SELECT count(*)::int FROM canvas_sync_requests) AS requests,
                (SELECT count(*)::int FROM document_sync_drains
                  WHERE due_at IS NOT NULL OR claim_token IS NOT NULL) AS drains,
                (SELECT count(*)::int FROM document_binding_work) AS work,
                (SELECT count(*)::int FROM integration_outbox
                  WHERE status IN ('pending','sending','unconfirmed','failed')) AS outbox`,
      ),
    ).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 1 }]);
  }

  interface WithdrawalWork {
    id: string;
    binding_id: string;
    project_id: string;
    work_kind: string;
    target_version: number | null;
    next_attempt_at: string | null;
    dirty_since: string | null;
    written_at: string | null;
    stable_hash: string;
    abandon: boolean;
    failure_count: number;
    error_present: boolean;
    claimed: boolean;
    lease_present: boolean;
    lease_live_by_db: boolean;
    due_by_observation: boolean;
    debounce_eligible: boolean;
    claim_matches: boolean;
  }

  function readWithdrawalWork(at: Date, expectedToken?: string) {
    return env.readCommitted<WithdrawalWork>(
      `SELECT w.id,w.binding_id,w.project_id,w.work_kind,w.target_version,
              w.next_attempt_at::text,w.dirty_since::text,w.written_at::text,
              md5(jsonb_build_array(w.id,w.binding_id,w.project_id,w.work_kind,w.target_version,
                w.next_attempt_at,w.dirty_since,w.written_at,w.abandon,w.failure_count,w.last_error_code)::text) AS stable_hash,
              w.abandon,w.failure_count,w.last_error_code IS NOT NULL AS error_present,
              w.lease_token IS NOT NULL AS claimed,w.lease_expires_at IS NOT NULL AS lease_present,
              COALESCE(w.lease_expires_at>clock_timestamp(),false) AS lease_live_by_db,
              w.next_attempt_at IS NULL OR w.next_attempt_at <= $1::timestamptz AS due_by_observation,
              w.written_at IS NULL OR w.dirty_since IS NULL
                OR w.written_at <= $1::timestamptz - ($2 * interval '1 millisecond')
                OR w.dirty_since <= $1::timestamptz - ($3 * interval '1 millisecond') AS debounce_eligible,
              COALESCE(w.lease_token=$4::text,false) AS claim_matches
         FROM document_binding_work w ORDER BY w.id`,
      [
        at.toISOString(),
        CANVAS_MIRROR_DEBOUNCE_MS,
        CANVAS_MIRROR_MAX_WAIT_MS,
        expectedToken ?? null,
      ],
    );
  }

  async function readWithdrawalContext(fixture: PreparedPrivateLineage) {
    const { entitlements } = await canvasAccess.readCanvasAccessState(
      seeder.db,
      fixture.initialBinding,
      fixture.canvasId,
    );
    const describeReason = (reason: (typeof entitlements.reasons)[number]) => ({
      kind: reason.publication ? "publication" : "native",
      grant: reason.grant,
      selectedChannel: reason.channel.id === fixture.destination.id,
      originalChannel: reason.channel.id === fixture.origin.id,
      privacy: reason.channel.privacy,
      status: reason.channel.status,
    });
    const candidates = [...entitlements.reasons].sort((a, b) => {
      const rank = (reason: typeof a) =>
        reason.publication
          ? 0
          : reason.channel.taskId === entitlements.documentOwnerTaskId
            ? 1
            : reason.channel.taskId === entitlements.documentSourceTaskId
              ? 2
              : 3;
      return rank(a) - rank(b) || a.key.localeCompare(b.key);
    });
    const phases = await env.readCommitted<{ phase: string; outcome: string | null }>(
      "SELECT phase,outcome FROM task_states WHERE task_id=$1",
      [fixture.task.id],
    );
    return {
      phases,
      reasons: entitlements.reasons.map(describeReason),
      desired: entitlements.desired.map((principal) => ({
        kind: principal.kind,
        selectedPublic: principal.kind === "channel" && principal.id === fixture.publicChannel,
        originalOwner: principal.kind === "user" && principal.id === SLACK_CORE.humanUserId,
      })),
      selectedContext: candidates[0] ? describeReason(candidates[0]) : null,
    };
  }

  /** A definite pre-send refusal retries the same row and rechecks withdrawn authority. */
  async function convergePendingPrivateWithdrawal(
    fixture: PreparedPrivateLineage,
    captured: CapturedWithdrawalRoot,
  ) {
    let checkpointUsed = false;
    let checkpointContext: Awaited<ReturnType<typeof readWithdrawalContext>> | null = null;
    let checkpointWork: WithdrawalWork | null = null;
    fixture.diagnostics.begin();
    try {
      let root = await readWithdrawalRoot(fixture, captured.root.id, captured.root);
      expect(
        root.immutable_hash === captured.root.immutable_hash,
        "original root identity changed",
      ).toBe(true);
      expect(root.start_not_before && root.highwater_not_shortened).toBe(true);
      expect(root.status).toBe("pending");
      expect(root.attempts).toBe(1);
      expect(root.last_error_code).toBe("not_sent");
      expect(root.retry_first_failed_at).not.toBeNull();
      expect(root.reconcile_first_failed_at).toBeNull();
      expect(root.reconcile_attempts).toBe(0);
      expect(root.unclaimed && root.reconcile_unclaimed && root.no_delivery).toBe(true);
      expect(root.no_retry).toBe(false);
      expect(fixture.rootPause.firstPhysicalGateError?.sendCallbackBegan).toBe(false);
      const physicalCalls = fixture.physicalCalls.length;
      await fixture.core.outboxPass(
        new Date(must(root.due_at, "unsent root retry is not scheduled")),
      );
      root = await readWithdrawalRoot(fixture, captured.root.id, captured.root);
      expect(root.immutable_hash === captured.root.immutable_hash).toBe(true);
      expect(root.start_not_before && root.highwater_not_shortened).toBe(true);
      expect(root.status).toBe("failed");
      expect(root.reconcile_attempts).toBe(0);
      expect(root.attempts).toBeLessThanOrEqual(2);
      expect(root.unclaimed && root.reconcile_unclaimed && root.no_retry && root.no_delivery).toBe(
        true,
      );
      expect(fixture.physicalCalls).toHaveLength(physicalCalls);
      const inventory = await withdrawalOutboxInventory(fixture);
      expect(
        JSON.stringify(inventory.filter((row) => row.id !== root.id)) ===
          JSON.stringify(captured.inventory.filter((row) => row.id !== root.id)),
        "unrelated historical outbox rows must not change or appear",
      ).toBe(true);
      const baseline = { root, inventory };
      for (let round = 0; round < 12; round++) {
        await expectRetainedWithdrawalRoot(fixture, baseline);
        expect(fixture.diagnostics.firstQuiescenceError).toBeNull();
        const counts = must((await fixture.activity())[0], "withdrawal activity missing");
        expect(counts.outbox).toBe(1);
        if (counts.requests === 0 && counts.drains === 0 && counts.work === 0) {
          await expectWithdrawalQueues(fixture);
          return baseline;
        }
        const observedAt = must(
          fixture.diagnostics.lastMirrorNow,
          "mirror scheduler observation missing",
        );
        const work = await readWithdrawalWork(observedAt);
        expect(
          work.every(
            (row) =>
              row.binding_id === fixture.initialBinding.id &&
              row.project_id === fixture.task.projectId,
          ),
          "negative cleanup cannot drive unrelated binding work",
        ).toBe(true);
        if (
          counts.requests === 0 &&
          counts.drains === 0 &&
          work.length === 1 &&
          !work[0]?.due_by_observation
        ) {
          expect(
            await env.readCommitted<{ requests: number; drains: number }>(
              `SELECT (SELECT count(*)::int FROM canvas_sync_requests) AS requests,
                      (SELECT count(*)::int FROM document_sync_drains
                        WHERE due_at IS NOT NULL OR claim_token IS NOT NULL) AS drains`,
            ),
          ).toEqual([{ requests: 0, drains: 0 }]);
          checkpointWork = must(work[0], "parked withdrawal work missing");
          expect(checkpointUsed).toBe(false);
          expect(
            checkpointWork.binding_id === fixture.initialBinding.id &&
              checkpointWork.project_id === fixture.task.projectId,
          ).toBe(true);
          expect(checkpointWork.work_kind).toBe("reconcile");
          expect(checkpointWork.target_version).toBe((await fixture.readDocument()).version);
          expect(
            checkpointWork.abandon ||
              checkpointWork.error_present ||
              checkpointWork.claimed ||
              checkpointWork.lease_present ||
              checkpointWork.lease_live_by_db,
          ).toBe(false);
          expect(checkpointWork.failure_count).toBe(0);
          const due = new Date(
            must(checkpointWork.next_attempt_at, "parked repair has no due checkpoint"),
          );
          expect(Number.isFinite(due.getTime())).toBe(true);
          const eligible = await readWithdrawalWork(due);
          expect(eligible).toHaveLength(1);
          const exact = must(eligible[0], "observed repair work disappeared");
          expect(exact.stable_hash === checkpointWork.stable_hash).toBe(true);
          expect(exact.due_by_observation && exact.debounce_eligible).toBe(true);
          const live = await env.readCommitted<{ count: number }>(
            `SELECT count(*)::int AS count FROM integration_action_receipt_steps s
               JOIN integration_action_receipts r ON r.id=s.receipt_id AND r.project_id=s.project_id
              WHERE r.document_binding_id=$1 AND s.state IN ('ready','dispatch_unknown')
                AND s.dispatch_token IS NOT NULL AND s.dispatch_claim_expires_at>clock_timestamp()`,
            [fixture.initialBinding.id],
          );
          expect(live).toEqual([{ count: 0 }]);
          checkpointContext = await readWithdrawalContext(fixture);
          fixture.diagnostics.checkpoint(due);
          const job = canvasBindingWorkJob(seeder.db, {
            now: () => due,
            clientFactory: () => fixture.core.client,
          });
          const claimed = await job.claim(seeder.db, { limit: 1, now: due });
          expect(claimed).toHaveLength(1);
          const claim = must(claimed[0], "observed due repair was not claimed");
          expect(
            claim.id === exact.id &&
              claim.bindingId === exact.binding_id &&
              claim.projectId === exact.project_id,
          ).toBe(true);
          expect(claim.workKind).toBe(exact.work_kind);
          expect(claim.targetVersion).toBe(exact.target_version);
          const token = must(claim.leaseToken, "observed due repair has no claim token");
          const held = await readWithdrawalWork(due, token);
          expect(held).toHaveLength(1);
          expect(
            held[0]?.stable_hash === exact.stable_hash &&
              held[0].claimed &&
              held[0].claim_matches &&
              held[0].lease_live_by_db,
          ).toBe(true);
          checkpointUsed = true;
          const outcome = await executeDueWorkItem(job, claim, (error) => {
            fixture.diagnostics.observe({ stage: "binding_work", error });
          });
          expect("retryable" in outcome).toBe(false);
          expect(fixture.diagnostics.firstQuiescenceError).toBeNull();
          await expectRetainedWithdrawalRoot(fixture, baseline);
          await expectWithdrawalQueues(fixture);
          expect(await readWithdrawalWork(due)).toEqual([]);
          return baseline;
        }
        await fixture.pass();
      }
      await expectRetainedWithdrawalRoot(fixture, baseline);
      expect(fixture.diagnostics.firstQuiescenceError).toBeNull();
      await expectWithdrawalQueues(fixture);
      return baseline;
    } catch (error) {
      try {
        const current = await readWithdrawalRoot(fixture, captured.root.id);
        const safeCode = (code: string | null) =>
          code === null || privateRootErrorCodes.includes(code) ? code : "other";
        console.error(
          "private_lineage_withdrawal_failed",
          JSON.stringify({
            ...(await fixture.readDiagnostic()),
            firstPhysicalGateError: fixture.rootPause.firstPhysicalGateError,
            checkpointUsed,
            checkpointContext,
            checkpointWork: checkpointWork && {
              workKind: checkpointWork.work_kind,
              targetVersion: checkpointWork.target_version,
              nextAttemptAt: checkpointWork.next_attempt_at,
              dirtySince: checkpointWork.dirty_since,
              writtenAt: checkpointWork.written_at,
              failureCount: checkpointWork.failure_count,
              claimed: checkpointWork.claimed,
            },
            retainedRoot: {
              status: current.status,
              attempts: current.attempts,
              lastErrorCode: safeCode(current.last_error_code),
              reconcileAttempts: current.reconcile_attempts,
              reconcileLastErrorCode: safeCode(current.reconcile_last_error_code),
              unclaimed: current.unclaimed,
              reconcileUnclaimed: current.reconcile_unclaimed,
              noRetry: current.no_retry,
              noDelivery: current.no_delivery,
            },
          }),
        );
      } catch {
        console.error("private_lineage_withdrawal_diagnostic_unavailable");
      }
      throw error;
    } finally {
      fixture.diagnostics.end();
    }
  }

  async function expectPendingPrivateWithdrawal(
    fixture: PreparedPrivateLineage,
    retainedRoot: CapturedWithdrawalRoot,
  ) {
    await expectPrivatePublicRootAbsent(fixture);
    expect(fixture.evidence().grantedPrincipals).toEqual([]);
    expect(fixture.evidence().accessCalls).toContainEqual({
      operation: "delete",
      principal: { kind: "channel", id: fixture.publicChannel },
      accessLevel: null,
    });
    const revoked = await env.readCommitted<{ count: number }>(
      `SELECT count(*)::int AS count FROM integration_action_receipts r
         JOIN integration_action_receipt_steps s ON s.receipt_id=r.id AND s.project_id=r.project_id
        WHERE r.document_binding_id=$1 AND r.project_id=$2 AND r.target=$3
          AND r.principal_kind='channel' AND r.principal_id=$4 AND r.access_intent='revoke'
          AND r.state='confirmed' AND s.state='confirmed' AND s.provider_target_id=$3`,
      [fixture.initialBinding.id, fixture.task.projectId, fixture.canvasId, fixture.publicChannel],
    );
    expect(must(revoked[0], "confirmed selected access revoke missing").count).toBeGreaterThan(0);
    expect(
      slackTransport.readEnvGatedSlackFakeCanvas(fixture.core.installation.id, fixture.canvasId)
        .blocks,
    ).toEqual(["Enable staff first.", "Pause if errors double."]);
    expect((await fixture.publication()).confirmedPublicationProof).toBeNull();
    expect(await fixture.readDocument()).toMatchObject({
      placement: "library",
      taskId: null,
      sourceTaskId: fixture.task.id,
    });
    await expectWithdrawalQueues(fixture);
    await expectRetainedWithdrawalRoot(fixture, retainedRoot);
    const quiet = fixture.physicalCalls.length;
    const evidence = fixture.evidence();
    await fixture.replay();
    await fixture.pass();
    expect(fixture.physicalCalls).toHaveLength(quiet);
    expect(fixture.evidence()).toEqual(evidence);
    await expectWithdrawalQueues(fixture);
    await expectRetainedWithdrawalRoot(fixture, retainedRoot);
    await expectPrivatePublicRootAbsent(fixture);
    expect((await fixture.publication()).confirmedPublicationProof).toBeNull();
  }

  it("a pending attached destination needs consumed publication and applied content before its Canvas root", async () => {
    const native = await nativePrivateLineage();
    try {
      await native.pass();
      await expectNoPrivatePublicAdmission(native);
      expect(native.evidence().grantedPrincipals).toContainEqual(
        expect.objectContaining({
          principal: { kind: "user", id: SLACK_CORE.humanUserId },
          accessLevel: "write",
        }),
      );
      expect(
        await env.readCommitted<{ count: number }>(
          "SELECT count(*)::int AS count FROM slack_canvas_publish_requests WHERE task_id=$1",
          [native.task.id],
        ),
      ).toEqual([{ count: 0 }]);

      const prepared = await preparePrivatePublication(native);
      expect(
        await env.readCommitted<{ consumed: boolean }>(
          "SELECT consumed_at IS NOT NULL AS consumed FROM slack_canvas_publish_requests WHERE id=$1",
          [prepared.selected.id],
        ),
      ).toEqual([{ consumed: false }]);
      await native.pass();
      await expectNoPrivatePublicAdmission(native);
      expect(native.evidence().grantedPrincipals).toContainEqual(
        expect.objectContaining({
          principal: { kind: "user", id: SLACK_CORE.humanUserId },
          accessLevel: "write",
        }),
      );

      const acceptance = await prepared.accept();
      expect(acceptance).toMatchObject({ kind: "document_application_pending" });
      expect(
        await env.readCommitted<{ consumed: boolean; applied: number; pending_effects: number }>(
          `SELECT r.consumed_at IS NOT NULL AS consumed,
                (SELECT count(*)::int FROM slack_canvas_publication_documents p
                  WHERE p.request_id=r.id AND p.applied_revision_id IS NOT NULL) AS applied,
                (SELECT count(*)::int FROM task_effects e WHERE e.task_id=r.task_id
                  AND e.target=r.attempt_id::text AND e.effect_kind='result_document_apply'
                  AND e.state='pending') AS pending_effects
           FROM slack_canvas_publish_requests r WHERE r.id=$1`,
          [prepared.selected.id],
        ),
      ).toEqual([{ consumed: true, applied: 0, pending_effects: 1 }]);
      await native.pass();
      await expectNoPrivatePublicAdmission(native);
      expect((await prepared.publication()).confirmedPublicationProof).toBeNull();
    } finally {
      native.dispose();
    }
  }, 180_000);

  it.each(["close", "publish sibling"] as const)(
    "private sibling audiences stay document-scoped across checkpoints and %s",
    async (ending) => {
      const native = await nativePrivateLineage();
      trackPrivateLineageDocuments(native);
      try {
        const secret = "SECRET unrelated private notes";
        const sibling = await createPrivateSibling(native, "Unpublished private notes", secret);
        await expectUnpublishedPrivateCanvas(sibling, secret, true);
        const first = await preparePrivatePublication(native);
        await first.accept();
        await first.apply();
        await first.quiesce();
        expect((await first.publication()).confirmedPublicationProof).not.toBeNull();
        expect((await resolveTaskState(seeder.db, native.task.id))?.phase).toBe("execute");
        await expectUnpublishedPrivateCanvas(sibling, secret, true);

        const laterSecret = "SECRET created after public root activation";
        const later = await createPrivateSibling(native, "Later unpublished notes", laterSecret);
        await expectUnpublishedPrivateCanvas(later, laterSecret, true);
        // Editing a Library document requires an explicit per-document edit attachment.
        const editGrant = await grantDocumentAttachmentAsHuman(
          seeder.db,
          { projectId: native.task.projectId, userId: native.memberUserId },
          {
            documentId: native.document.id,
            taskId: native.task.id,
            role: "reference",
            agentAccess: "edit",
          },
        );
        const second = await preparePrivatePublication(
          native,
          "Second reviewed checkpoint.",
          editGrant.attachment.id,
        );
        await second.accept();
        await second.apply();
        await second.quiesce();
        await expectUnpublishedPrivateCanvas(sibling, secret, true);
        await expectUnpublishedPrivateCanvas(later, laterSecret, true);
        expect((await second.publication()).confirmedPublicationProof).not.toBeNull();

        if (ending === "close") {
          await closePrivateConversation(second);
          await second.quiesce();
          await expectUnpublishedPrivateCanvas(sibling, secret, false);
          await expectUnpublishedPrivateCanvas(later, laterSecret, false);
          await second.replay();
          await second.pass();
          await expectUnpublishedPrivateCanvas(sibling, secret, false);
          await expectUnpublishedPrivateCanvas(later, laterSecret, false);
        } else {
          const publishedSibling = await preparePrivatePublication(
            sibling,
            `${secret}\n\nApproved for public publication.`,
          );
          await publishedSibling.accept();
          await publishedSibling.apply();
          const beforeSiblingSend = await canvasAccess.readCanvasAccessState(
            seeder.db,
            sibling.initialBinding,
            sibling.canvasId,
          );
          expect(
            beforeSiblingSend.entitlements.reasons.filter(
              (reason) =>
                reason.principal.kind === "channel" &&
                reason.principal.id === native.publicChannel &&
                reason.publication === null,
            ),
          ).toEqual([]);
          await publishedSibling.quiesce();
          expect((await publishedSibling.publication()).confirmedPublicationProof).not.toBeNull();
          expect(sibling.evidence().grantedPrincipals).toContainEqual({
            principal: { kind: "channel", id: native.publicChannel },
            accessLevel: "write",
          });
          await expectUnpublishedPrivateCanvas(later, laterSecret, true);
          await privateLineageAdmin(
            writer.db,
            native.core.scaffold.accountId,
            native.core.scaffold.userId,
          ).member.remove({ accountId: native.core.scaffold.accountId, memberId: native.memberId });
          try {
            await publishedSibling.quiesce();
          } catch (error) {
            console.error(
              "private_lineage_multidocument_outbox",
              JSON.stringify(
                await env.readCommitted(
                  `SELECT status,op,last_error_code,payload->'notice'->>'kind' AS notice_kind,
                payload->'notice'->'data'->>'reasonKey' AS reason_key
                FROM integration_outbox WHERE task_id=$1 AND status IN ('pending','sending','unconfirmed','failed')`,
                  [native.task.id],
                ),
              ),
            );
            throw error;
          }
          await expectUnpublishedPrivateCanvas(later, laterSecret, false);
          // Published documents retain only their own materialized public audience, never the removed owner.
          for (const published of [native, sibling])
            expect(published.evidence().grantedPrincipals).toEqual([
              { principal: { kind: "channel", id: native.publicChannel }, accessLevel: "write" },
            ]);
          const quiet = native.physicalCalls.length;
          await publishedSibling.replay();
          await publishedSibling.pass();
          expect(native.physicalCalls).toHaveLength(quiet);
          await expectUnpublishedPrivateCanvas(later, laterSecret, false);
        }
      } finally {
        native.dispose();
      }
    },
    180_000,
  );

  it.each(["compact", "delete"] as const)(
    "materialized document audience survives outbox %s and ends on destination revoke",
    async (transportEnding) => {
      const native = await nativePrivateLineage();
      trackPrivateLineageDocuments(native);
      try {
        const secret = "SECRET never published through retained transport";
        const sibling = await createPrivateSibling(native, "Retention-private sibling", secret);
        const first = await preparePrivatePublication(native);
        await first.accept();
        await first.apply();
        await first.quiesce();
        const edit = await grantDocumentAttachmentAsHuman(
          seeder.db,
          { projectId: native.task.projectId, userId: native.memberUserId },
          {
            documentId: native.document.id,
            taskId: native.task.id,
            role: "reference",
            agentAccess: "edit",
          },
        );
        const second = await preparePrivatePublication(
          native,
          "Retained second checkpoint.",
          edit.attachment.id,
        );
        await second.accept();
        await second.apply();
        await second.quiesce();
        const links = await seeder.query<{ id: string; op: string }>(
          `SELECT id,op FROM integration_outbox WHERE task_id=$1 AND channel_id=$2
           AND payload->'notice'->>'kind'='slack.canvas_link' AND status='sent'
           ORDER BY created_at,id`,
          [native.task.id, native.destination.id],
        );
        const root = must(
          links.find((row) => row.op === "create_root"),
          "materialized root missing",
        );
        const post = must(
          links.find((row) => row.op === "post"),
          "second checkpoint link missing",
        );
        await privateLineageAdmin(
          writer.db,
          native.core.scaffold.accountId,
          native.core.scaffold.userId,
        ).member.remove({ accountId: native.core.scaffold.accountId, memberId: native.memberId });
        await second.quiesce();
        const associations = () =>
          seeder.db
            .select()
            .from(slackCanvasPublicationDocuments)
            .where(
              and(
                eq(slackCanvasPublicationDocuments.documentId, native.document.id),
                inArray(slackCanvasPublicationDocuments.requestId, [
                  first.selected.id,
                  second.selected.id,
                ]),
              ),
            );
        expect(await associations()).toHaveLength(2);
        for (const association of await associations()) {
          expect(association.materializedAt).toBeInstanceOf(Date);
          expect(association.linkReceipt).toBeNull();
        }
        const { pruneIntegrationOutbox } = await import("@/server/integrations/outbound/retention");
        await pruneIntegrationOutbox(seeder.db, {
          now: new Date(Date.now() + 31 * 86_400_000),
          limit: 1000,
        });
        expect(
          await seeder.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, post.id)),
        ).toEqual([]);
        const [compacted] = await seeder.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, root.id));
        expect(compacted?.payload).toEqual({ compacted: true });
        if (transportEnding === "delete") {
          // Stronger transport-independence probe: even the compacted root receipt is disposable.
          await seeder.db.delete(integrationOutbox).where(eq(integrationOutbox.id, root.id));
          expect(
            await seeder.db
              .select()
              .from(integrationOutbox)
              .where(eq(integrationOutbox.id, root.id)),
          ).toEqual([]);
        }
        const { requestCanvasSync } =
          await import("@/server/integrations/slack/canvas-sync-requests");
        await requestCanvasSync(
          seeder.db,
          [native, sibling].map(({ document }) => ({
            documentId: document.id,
            projectId: native.task.projectId,
            access: true,
          })),
        );
        await second.quiesce();
        const publicGrant = {
          principal: { kind: "channel", id: native.publicChannel },
          accessLevel: "write",
        };
        expect(native.evidence().grantedPrincipals).toEqual([publicGrant]);
        const { entitlements } = await canvasAccess.readCanvasAccessState(
          seeder.db,
          native.initialBinding,
          native.canvasId,
        );
        expect(entitlements.desired).toEqual([publicGrant.principal]);
        await expectUnpublishedPrivateCanvas(sibling, secret, false);
        await withCanvasAccessState(
          writer.db,
          native.initialBinding,
          native.canvasId,
          (tx) => closeTaskChannel(tx, native.destination.id, "channel_archived"),
          { additionalAuthorityFences: [canvasDispatchCredentialFence(native.initialBinding)] },
        );
        await second.quiesce();
        expect(native.evidence().grantedPrincipals).toEqual([]);
        expect(
          (
            await canvasAccess.readCanvasAccessState(
              seeder.db,
              native.initialBinding,
              native.canvasId,
            )
          ).entitlements.desired,
        ).toEqual([]);
        await expectUnpublishedPrivateCanvas(sibling, secret, false);
        const quiet = native.physicalCalls.length;
        await second.replay();
        await second.pass();
        expect(native.physicalCalls).toHaveLength(quiet);
        expect(native.evidence().grantedPrincipals).toEqual([]);
        expect(await second.activity()).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 0 }]);
      } finally {
        native.dispose();
      }
    },
    180_000,
  );

  it("optional Result acceptance preserves private authority until membership loss, independently of public destination closure", async () => {
    const native = await nativePrivateLineage();
    try {
      const fixture = await preparePrivatePublication(native);
      await fixture.accept();
      await fixture.apply();
      await fixture.quiesce();
      expect(await resolveTaskState(seeder.db, fixture.task.id)).toMatchObject({
        phase: "execute",
        outcome: null,
      });
      const privateGrant = {
        principal: { kind: "user", id: SLACK_CORE.humanUserId },
        accessLevel: "write",
      };
      expect(fixture.evidence().grantedPrincipals).toEqual(
        expect.arrayContaining([
          privateGrant,
          { principal: { kind: "channel", id: fixture.publicChannel }, accessLevel: "write" },
        ]),
      );
      expect((await fixture.publication()).confirmedPublicationProof).not.toBeNull();

      await withCanvasAccessState(
        writer.db,
        fixture.initialBinding,
        fixture.canvasId,
        (tx) => closeTaskChannel(tx, fixture.destination.id, "channel_archived"),
        { additionalAuthorityFences: [canvasDispatchCredentialFence(fixture.initialBinding)] },
      );
      await fixture.quiesce();
      expect(fixture.evidence().grantedPrincipals).toEqual([privateGrant]);
      expect(fixture.evidence().accessCalls).not.toContainEqual(
        expect.objectContaining({ operation: "delete", principal: privateGrant.principal }),
      );
      expect((await fixture.publication()).confirmedPublicationProof).toBeNull();

      await privateLineageAdmin(
        writer.db,
        fixture.core.scaffold.accountId,
        fixture.core.scaffold.userId,
      ).member.remove({ accountId: fixture.core.scaffold.accountId, memberId: fixture.memberId });
      await fixture.quiesce();
      expect(fixture.evidence().grantedPrincipals).toEqual([]);
      expect(fixture.evidence().accessCalls).toContainEqual({
        operation: "delete",
        principal: privateGrant.principal,
        accessLevel: null,
      });
      const { entitlements } = await canvasAccess.readCanvasAccessState(
        seeder.db,
        fixture.initialBinding,
        fixture.canvasId,
      );
      expect(entitlements.desired).toEqual([]);
      expect((await resolveTaskState(seeder.db, fixture.task.id))?.phase).toBe("execute");
      expect(
        slackTransport.readEnvGatedSlackFakeCanvas(fixture.core.installation.id, fixture.canvasId)
          .blocks,
      ).toEqual(["Enable staff first.", "Pause if errors double."]);

      const quiet = fixture.physicalCalls.length;
      const evidence = fixture.evidence();
      await fixture.replay();
      await fixture.pass();
      expect(fixture.physicalCalls).toHaveLength(quiet);
      expect(fixture.evidence()).toEqual(evidence);
      expect((await fixture.publication()).confirmedPublicationProof).toBeNull();
      expect(await fixture.activity()).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 0 }]);
    } finally {
      native.dispose();
    }
  }, 180_000);

  it("destination closure before the pending selected root SEND blocks content and cleans access without resurrection", async () => {
    const fixture = await closedPendingPrivateLineage();
    const revokeGate = gateBeforeCommit(writer);
    let revoking: Promise<unknown> | undefined;
    let running: Promise<void> | undefined;
    try {
      const paused = beginPendingPrivateRoot(fixture);
      running = paused.running;
      const originalRoot = await capturePendingPrivateRoot(fixture, await paused.ready);
      const quiet = fixture.physicalCalls.length;
      expect(await pendingWithdrawalState(fixture)).toEqual([
        { member_present: true, destination_closed: false, access_demands: 0, drain_armed: false },
      ]);
      revoking = withCanvasAccessState(
        revokeGate.db,
        fixture.initialBinding,
        fixture.canvasId,
        (tx) => closeTaskChannel(tx, fixture.destination.id, "channel_archived"),
        { additionalAuthorityFences: [canvasDispatchCredentialFence(fixture.initialBinding)] },
      );
      void revoking.catch(() => undefined);
      await Promise.race([
        revokeGate.bodyDone,
        revoking.then(() => {
          throw new Error("destination closure completed without its precommit gate");
        }),
      ]);
      expect(await pendingWithdrawalState(fixture)).toEqual([
        { member_present: true, destination_closed: false, access_demands: 0, drain_armed: false },
      ]);
      expect(fixture.physicalCalls).toHaveLength(quiet);
      fixture.rootPause.release();
      expect(await env.waitUntilBlocked(seeder, { operation: running })).toContain(writer.pid);
      expect(privatePublicWrites(fixture)).toEqual([]);
      revokeGate.commit();
      await expect(revoking).resolves.toBeUndefined();
      await running;
      const committed = must(
        (await pendingWithdrawalState(fixture))[0],
        "committed destination withdrawal missing",
      );
      expect(committed).toMatchObject({
        member_present: true,
        destination_closed: true,
        drain_armed: true,
      });
      expect(committed.access_demands).toBeGreaterThan(0);
      await expectPrivatePublicRootAbsent(fixture);
      const retainedRoot = await convergePendingPrivateWithdrawal(fixture, originalRoot);
      await expectPendingPrivateWithdrawal(fixture, retainedRoot);
    } finally {
      revokeGate.commit();
      fixture.rootPause.release();
      await Promise.allSettled([...(revoking ? [revoking] : []), ...(running ? [running] : [])]);
      fixture.dispose();
    }
  }, 180_000);

  it("member removal before the pending selected root SEND atomically wakes cleanup without public content or resurrection", async () => {
    const fixture = await closedPendingPrivateLineage();
    const removalGate = gateBeforeCommit(writer);
    let removal: Promise<unknown> | undefined;
    let running: Promise<void> | undefined;
    try {
      const paused = beginPendingPrivateRoot(fixture);
      running = paused.running;
      const originalRoot = await capturePendingPrivateRoot(fixture, await paused.ready);
      const quiet = fixture.physicalCalls.length;
      expect(await pendingWithdrawalState(fixture)).toEqual([
        { member_present: true, destination_closed: false, access_demands: 0, drain_armed: false },
      ]);
      removal = privateLineageAdmin(
        removalGate.db,
        fixture.core.scaffold.accountId,
        fixture.core.scaffold.userId,
      ).member.remove({ accountId: fixture.core.scaffold.accountId, memberId: fixture.memberId });
      void removal.catch(() => undefined);
      await Promise.race([
        removalGate.bodyDone,
        removal.then(() => {
          throw new Error("member removal completed without its precommit gate");
        }),
      ]);
      expect(await pendingWithdrawalState(fixture)).toEqual([
        { member_present: true, destination_closed: false, access_demands: 0, drain_armed: false },
      ]);
      expect(fixture.physicalCalls).toHaveLength(quiet);
      fixture.rootPause.release();
      expect(await env.waitUntilBlocked(seeder, { operation: running })).toContain(writer.pid);
      expect(privatePublicWrites(fixture)).toEqual([]);
      removalGate.commit();
      await expect(removal).resolves.toEqual({ removed: true });
      await running;
      const committed = must(
        (await pendingWithdrawalState(fixture))[0],
        "committed member withdrawal missing",
      );
      expect(committed.member_present).toBe(false);
      expect(committed.drain_armed).toBe(true);
      expect(committed.access_demands).toBeGreaterThan(0);
      const exact = await env.readCommitted<{
        document_id: string;
        project_id: string;
        access: boolean;
      }>("SELECT document_id,project_id,access FROM canvas_sync_requests ORDER BY id");
      expect(exact).toHaveLength(committed.access_demands);
      expect(
        exact.every(
          (row) =>
            row.document_id === fixture.document.id &&
            row.project_id === fixture.task.projectId &&
            row.access,
        ),
      ).toBe(true);
      await expectPrivatePublicRootAbsent(fixture);
      const retainedRoot = await convergePendingPrivateWithdrawal(fixture, originalRoot);
      await expectPendingPrivateWithdrawal(fixture, retainedRoot);
    } finally {
      removalGate.commit();
      fixture.rootPause.release();
      await Promise.allSettled([...(removal ? [removal] : []), ...(running ? [running] : [])]);
      fixture.dispose();
    }
  }, 180_000);

  it("membership removal alone wakes a quiescent detached Library lineage and withdraws its selected public access/link atomically", async () => {
    const fixture = await acceptedPrivateLineage();
    const removalGate = gateBeforeCommit(writer);
    let removal: Promise<unknown> | undefined;
    try {
      const beforeCalls = fixture.physicalCalls.length;
      expect(await fixture.activity()).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 0 }]);
      expect(fixture.evidence().grantedPrincipals).not.toContainEqual(
        expect.objectContaining({ principal: { kind: "user", id: SLACK_CORE.humanUserId } }),
      );
      const committed = () =>
        env.readCommitted<{
          member_present: boolean;
          access_demands: number;
          drain_armed: boolean;
        }>(
          `
        SELECT EXISTS(SELECT 1 FROM members WHERE id = $1) AS member_present,
          (SELECT count(*)::int FROM canvas_sync_requests
            WHERE project_id = $2 AND document_id = $3 AND access = true) AS access_demands,
          EXISTS(SELECT 1 FROM document_sync_drains WHERE document_id = $3
            AND due_at IS NOT NULL) AS drain_armed`,
          [fixture.memberId, fixture.task.projectId, fixture.document.id],
        );
      expect(await committed()).toEqual([
        { member_present: true, access_demands: 0, drain_armed: false },
      ]);
      removal = privateLineageAdmin(
        removalGate.db,
        fixture.core.scaffold.accountId,
        fixture.core.scaffold.userId,
      ).member.remove({ accountId: fixture.core.scaffold.accountId, memberId: fixture.memberId });
      await Promise.race([
        removalGate.bodyDone,
        removal.then(() => {
          throw new Error("member removal completed without its precommit gate");
        }),
      ]);
      expect(await committed()).toEqual([
        { member_present: true, access_demands: 0, drain_armed: false },
      ]);
      expect(fixture.physicalCalls).toHaveLength(beforeCalls);
      removalGate.commit();
      await expect(removal).resolves.toEqual({ removed: true });
      const after = must((await committed())[0], "committed removal/demand observation missing");
      expect(after.member_present).toBe(false);
      expect(after.drain_armed).toBe(true);
      expect(after.access_demands).toBeGreaterThan(0);
      const exact = await env.readCommitted<{
        document_id: string;
        project_id: string;
        access: boolean;
      }>("SELECT document_id, project_id, access FROM canvas_sync_requests ORDER BY id");
      expect(exact.length).toBe(after.access_demands);
      expect(
        exact.every(
          (row) =>
            row.document_id === fixture.document.id &&
            row.project_id === fixture.task.projectId &&
            row.access,
        ),
      ).toBe(true);
      expect(fixture.physicalCalls).toHaveLength(beforeCalls);
      expect(
        (
          await seeder.db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, fixture.destination.id))
        )[0]?.status,
      ).toBe("active");
      await fixture.quiesce();
      expect(fixture.evidence().grantedPrincipals).toEqual([]);
      expect(
        slackTransport.readEnvGatedSlackFakeCanvas(fixture.core.installation.id, fixture.canvasId)
          .blocks,
      ).toEqual(["Enable staff first.", "Pause if errors double."]);
      expect(fixture.evidence().accessCalls).toContainEqual(
        expect.objectContaining({
          operation: "delete",
          principal: { kind: "channel", id: fixture.destination.coordinates.channel },
        }),
      );
      expect(
        fixture.core.client
          .callsTo("chat.delete")
          .some(
            ({ args }) =>
              args !== null &&
              typeof args === "object" &&
              !Array.isArray(args) &&
              args.channel === fixture.destination.coordinates.channel &&
              args.ts === fixture.proof.providerMessageId,
          ),
      ).toBe(true);
      expect((await fixture.publication()).confirmedPublicationProof).toBeNull();
      expect(await fixture.readDocument()).toMatchObject({
        placement: "library",
        taskId: null,
        sourceTaskId: fixture.task.id,
      });
      const quiet = fixture.physicalCalls.length;
      const evidence = fixture.evidence();
      await fixture.replay();
      await fixture.pass();
      expect(fixture.physicalCalls).toHaveLength(quiet);
      expect(fixture.evidence()).toEqual(evidence);
      expect(await fixture.activity()).toEqual([{ requests: 0, drains: 0, work: 0, outbox: 0 }]);
      expect(
        (
          await seeder.db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, fixture.destination.id))
        )[0]?.status,
      ).toBe("active");
    } finally {
      removalGate.commit();
      if (removal) await Promise.allSettled([removal]);
      fixture.dispose();
    }
  }, 180_000);
});
