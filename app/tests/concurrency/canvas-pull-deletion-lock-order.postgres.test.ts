import { remirrorCanvasDocument } from "@/server/integrations/slack/canvas-mirror";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { dispatchFakeSlackAttempt } from "../helpers/fake-slack";
import { createSlackCanvasImportSource, seedSlackTaskChannel } from "../helpers/slack-core";
import { must } from "../helpers/assert";
import { randomUUID } from "node:crypto";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasMirrorLanes, runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies preserve production callbacks at the test boundary */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import {
  documentBindings,
  documentObservations,
  slackCanvasBindingState,
  tasks,
} from "@/server/db/schema";
import { prepareTaskDocumentsForRetention } from "@/server/db/wave1-deletion";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import {
  confirmProviderDocumentObservation,
  createDocumentAsHuman,
  deleteDocumentAsHuman,
  mcpCreateDocument,
  promoteDocumentAsHuman,
} from "@/server/engine/documents";
import { lockProviderBindingContext } from "@/server/integrations/access";
import {
  bindProviderDocument,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import {
  allocateAccessOp,
  allocateSystemOp,
  claimBindingWork,
  markBindingWork,
  ownedBindingId,
  readAccessOps,
  readSystemOps,
  type SystemOpTarget,
} from "@/server/integrations/provider-sync-storage";
import type {
  ProviderBindingIdentity,
  ProviderDocumentResult,
  ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";

import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";

import {
  pullEditableSlackCanvas,
  type CanvasPullOutcome,
} from "@/server/integrations/slack/canvas-round-trip-service";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { buildMcpSession, scaffoldTask, scaffoldTaskView } from "../helpers/fixtures";
import {
  barrier,
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import {
  deadlockCount,
  expectRowLockWait,
  installTriggerGate,
  nowaitProbe,
} from "../helpers/postgres-lock-probes";

interface CommitGate {
  db: AppDb;
  bodyDone: Promise<void>;
  commit: () => void;
}

/** Hold a production transaction after its body so its full lock set stays observable. */
function gateBeforeCommit(session: PostgresSession): CommitGate {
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

/**
 * An editable Canvas pull commits its observation under the Canvas lock, then
 * the binding, then the document: the order document deletion and task
 * retention detach bindings in. Each case parks deletion on the binding row
 * while the pull's read-back finishes, so the pull commit reaches its locks
 * with deletion already holding the Canvas lock. A pull that locked the
 * document before the binding would close a cycle there and PostgreSQL would
 * abort one side with 40P01.
 */
vi.mock("@/server/runtime/connection", async (original) => {
  const { checkedCommandWithAckMock, acceptCommandWithAck } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/connection")>()),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
  };
});

describePostgres("editable Canvas pull commit vs document deletion", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let puller: PostgresSession;
  let deleter: PostgresSession;
  let gate: PostgresSession;
  let mirror: PostgresSession;
  /** Barriers a failed case must still open so teardown is not left waiting. */
  let openBarriers: { release(): void }[] = [];

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "canvas_pull_delete", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    puller = await env.session("Canvas pull");
    deleter = await env.session("document deleter");
    gate = await env.session("binding gate");
    mirror = await env.session("Canvas mirror");
    setTestDb(seeder.db);
  }, 180_000);

  afterEach(async () => {
    for (const open of openBarriers) open.release();
    openBarriers = [];
    await gate.query("ROLLBACK").catch(() => undefined);
    setTestDb(null);
    await env.destroy();
  });

  /**
   * An editable Canvas: a live binding with a current observation. Every such
   * binding pins its document (imported here, owned ones once conversion
   * reaches `grant_pending`), since its observations hold the binding to it.
   */
  async function seedEditableCanvas(
    taskNumber: number,
    owned = false,
    placement: "library" | "task" = "task",
  ) {
    const scaffold = await scaffoldTask(seeder.db, {
      taskNumber,
      taskSlug: `canvas-pull-delete-${String(taskNumber)}`,
      withWorker: false,
    });
    const integration = await seedSlackIntegration(seeder.db, scaffold);
    await bindTaskToSlackConversation(seeder.db, scaffold, integration.binding);
    const ref = await seedSlackTaskChannel(seeder.db, scaffold, {
      channel: owned ? `CALLOCATION${String(taskNumber)}` : `C_PULL_DELETE_${String(taskNumber)}`,
      ts: "1700000000.000001",
    });
    const session = buildMcpSession(scaffold, "coordinator", {
      taskDeliveryCode: "not_required",
    });
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const input = {
      title: "Pull versus delete",
      body: "## Goal\n\nShip safely.",
      rationale: "Seed the pull and delete race.",
    };
    const created =
      placement === "library"
        ? await createDocumentAsHuman(seeder.db, actor, {
            ...input,
            placement,
            kind: "general",
          })
        : await mcpCreateDocument(seeder.db, session, input);
    const blocks = splitMarkdownBlocks(created.body).map((markdown, index) => ({
      id: `S_${String(index + 1)}`,
      tag: markdown.startsWith("#") ? "h2" : "p",
      markdown,
    }));
    const bindingId = `document_binding_pull_delete_${String(taskNumber)}`;
    const observationId = `document_observation_pull_delete_${String(taskNumber)}`;
    const canvasId = owned
      ? `FLOCKALLOC${String(taskNumber)}`
      : `F_PULL_DELETE_${String(taskNumber)}`;
    await seeder.db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, scaffold.accountId);
      const context = await lockProviderBindingContext(tx, {
        accountIntegrationId: integration.integration.id,
        bindingId: integration.binding.id,
        projectId: scaffold.projectId,
        provider: "slack",
        lifecycleRevision: integration.integration.lifecycleRevision,
        accessRevision: integration.integration.accessRevision,
        bindingRevision: integration.binding.bindingRevision,
        actorUserId: scaffold.userId,
      });
      if (!context) throw new Error("provider context fixture missing");
      const entity = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: canvasId,
        cachedDisplayName: "Pull versus delete",
      });
      await bindProviderDocument(tx, context, {
        bindingId,
        documentId: created.id,
        entityId: entity.id,
        creationProvenance: "canvas_mirror_conversion",
        createdByUserId: scaffold.userId,
      });
      await tx.insert(documentObservations).values({
        id: observationId,
        projectId: scaffold.projectId,
        number: 10_001,
        bindingId,
        documentId: created.id,
        documentRevisionId: created.revision.id,
        providerRevisionToken: "exact-fixture",
        providerContentHash: "semantic-fixture",
        providerMetadata: {
          exactFingerprint: "exact-fixture",
          semanticFingerprint: "semantic-fixture",
          blocks,
          losses: [],
          unresolvedContainers: false,
        },
        cause: "canvas_mirror_conversion",
        observedAt: new Date(),
        verifiedCurrentAt: new Date(),
        availability: "available",
      });
      await tx
        .update(documentBindings)
        .set({
          currentObservationId: observationId,
          ...(owned
            ? {
                origin: "owned" as const,
                desiredDocumentRevisionId: created.revision.id,
                appliedDocumentRevisionId: created.revision.id,
              }
            : {}),
        })
        .where(eq(documentBindings.id, bindingId));
      if (owned) {
        await tx.insert(slackCanvasBindingState).values({
          bindingId,
          projectId: scaffold.projectId,
          mirrorStatus: "active",
          conversionPhase: "editable",
          refId: ref.id,
        });
      }
    });
    return { scaffold, session, actor, created, bindingId, integration, canvasId, ref };
  }

  it("real remirror acquires final provider UPDATE before project binding and work ownership", async () => {
    const seeded = await seedEditableCanvas(38_501, true);
    // An unstarted owned binding enters handoff without a preceding delete-op
    // allocation, so the observed prefix belongs to handOffToNextBinding itself.
    await seeder.db
      .update(documentBindings)
      .set({ state: "provisioning", integrationEntityId: null, currentObservationId: null })
      .where(eq(documentBindings.id, seeded.bindingId));
    await seeder.db
      .delete(documentObservations)
      .where(eq(documentObservations.bindingId, seeded.bindingId));
    const before = await deadlockCount(env, [mirror, gate]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM account_integrations WHERE id=$1 FOR SHARE", [
      seeded.integration.integration.id,
    ]);
    const remirror = remirrorCanvasDocument(
      mirror.db,
      seeded.scaffold.projectId,
      seeded.created.id,
    );
    const settled = Promise.allSettled([remirror]);
    try {
      await env.waitUntilBlocked(mirror, { operation: remirror });
      // A SHARE-first caller reaches the lease's UPDATE upgrade with its project
      // binding already owned. UPDATE-first must wait before acquiring that row.
      expect(
        await nowaitProbe(
          puller,
          "SELECT id FROM project_integrations WHERE id=$1 FOR UPDATE NOWAIT",
          [seeded.integration.binding.id],
        ),
      ).toBe("acquired");
      await gate.query("COMMIT");
      await expect(remirror).resolves.toBe("restarted");
      expect(await deadlockCount(env, [mirror, gate])).toBe(before);
    } finally {
      await gate.query("ROLLBACK");
      await settled;
    }
  });

  it("owns the observation task before waiting for actor authority", async () => {
    const seeded = await seedEditableCanvas(38_500);
    const statements: string[] = [];
    const writer = await env.session("observation actor order", {
      onQuery: (query) => statements.push(query.toLowerCase()),
    });
    const probe = await env.session("observation task probe");
    const beforeDeadlocks = await deadlockCount(env, [writer, gate]);
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
      seeded.scaffold.coordinator.id,
    ]);
    const confirmation = confirmProviderDocumentObservation(writer.db, {
      projectId: seeded.scaffold.projectId,
      documentId: seeded.created.id,
      bindingId: seeded.bindingId,
      expectedDocumentVersion: seeded.created.version,
      expectedLifecycleRevision: seeded.integration.integration.lifecycleRevision,
      expectedAccessRevision: seeded.integration.integration.accessRevision,
      expectedBindingRevision: seeded.integration.binding.bindingRevision,
      expectedAccountIntegrationId: seeded.integration.integration.id,
      expectedProjectIntegrationId: seeded.integration.binding.id,
      authorityActor: {
        kind: "agent",
        taskId: seeded.scaffold.taskId,
        taskCycle: 1,
        agentId: seeded.scaffold.coordinator.id,
        executionGeneration: seeded.session.executionGeneration,
      },
      title: seeded.created.title,
      markdown: "Provider evidence after the exact actor fence.",
      rationale: "Task ownership precedes actor authority.",
      cause: "lock_order_test",
      observedAt: new Date(),
    });
    const outcome = Promise.allSettled([confirmation]);
    try {
      expect(await env.waitUntilBlocked(writer, { operation: confirmation })).toContain(gate.pid);
      // An actor SHARE cannot be upgraded after the agent: task ownership must
      // already exclude a peer SHARE reader while this actor is still waiting.
      expect(
        await nowaitProbe(probe, "SELECT id FROM tasks WHERE id = $1 FOR SHARE NOWAIT", [
          seeded.scaffold.taskId,
        ]),
      ).toBe("locked");
      const taskLock = statements.findIndex(
        (query) => query.includes('from "tasks"') && query.includes("for no key update"),
      );
      const actorLock = statements.findIndex(
        (query) => query.includes('from "agents"') && query.includes("for share"),
      );
      expect(taskLock).toBeGreaterThanOrEqual(0);
      expect(actorLock).toBeGreaterThan(taskLock);
      await gate.query("COMMIT");
      expect((await outcome).map((result) => result.status)).toEqual(["fulfilled"]);
      expect(await deadlockCount(env, [writer, gate])).toBe(beforeDeadlocks);
    } finally {
      await gate.query("ROLLBACK").catch(() => undefined);
      await outcome;
    }
  });

  function changedRead(
    input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
  ): ProviderDocumentResult {
    const markdown = "## Goal\n\nShip safely, edited in Slack.";
    return {
      scope: input.scope,
      entity: input.entity,
      providerActorExternalId: "U_CANVAS_REMOTE",
      providerRevisionToken: "exact-remote-edit",
      attribution: "untrusted_provider_data",
      data: {
        title: "Pull versus delete",
        markdown,
        exactFingerprint: "exact-remote-edit",
        semanticFingerprint: "semantic-remote-edit",
        blocks: splitMarkdownBlocks(markdown).map((block, index) => ({
          id: `S_${String(index + 1)}`,
          tag: block.startsWith("#") ? "h2" : "p",
          markdown: block,
        })),
        losses: [],
        unresolvedContainers: false,
      },
    };
  }

  /**
   * Start a pull, hold it in its provider read, and park `startDeletion` on the
   * binding row behind a key-share lock. Let the pull reach its own commit
   * locks, then open the gate and settle both.
   */
  async function racePullAgainst<T>(
    seeded: Awaited<ReturnType<typeof seedEditableCanvas>>,
    startDeletion: () => Promise<T>,
    documentProbe?: PostgresSession,
  ) {
    const reading = barrier();
    const finishRead = barrier();
    openBarriers.push(reading, finishRead);
    const pull = pullEditableSlackCanvas(
      puller.db,
      {
        projectId: seeded.scaffold.projectId,
        documentId: seeded.created.id,
        force: true,
        actor: { kind: "system" },
      },
      {
        readDocument: async (input) => {
          reading.release();
          await finishRead.wait;
          return changedRead(input);
        },
      },
    );
    let pending: Promise<unknown> = Promise.allSettled([pull]);
    let gateOpen = false;
    try {
      await reading.wait;
      await gate.query("BEGIN");
      gateOpen = true;
      await gate.query("SELECT id FROM document_bindings WHERE id = $1 FOR KEY SHARE", [
        seeded.bindingId,
      ]);
      const deletion = startDeletion();
      const settled = Promise.allSettled([pull, deletion]);
      pending = settled;
      await expectRowLockWait(
        env,
        deleter,
        gate,
        { table: "document_bindings", ids: [seeded.bindingId] },
        { operation: deletion },
      );
      if (documentProbe) {
        expect(
          await nowaitProbe(
            documentProbe,
            "SELECT id FROM documents WHERE id = $1 FOR UPDATE NOWAIT",
            [seeded.created.id],
          ),
          "the document must be unlocked while deletion waits on the binding",
        ).toBe("acquired");
      }

      finishRead.release();
      // The pull commit queues behind deletion on the Canvas lock or binding.
      expect(await env.waitUntilBlocked(puller, { operation: pull })).toContain(deleter.pid);
      await gate.query("COMMIT");
      gateOpen = false;

      const [pulled, deleted] = await settled;
      return { pulled, deleted };
    } finally {
      finishRead.release();
      if (gateOpen) await gate.query("ROLLBACK");
      await pending;
    }
  }

  function expectNoDeadlock<T>(result: PromiseSettledResult<T>): void {
    if (result.status === "fulfilled") return;
    const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
    // A refusal is an application error. A PostgreSQL code (40P01 above all)
    // would mean the two transactions crossed.
    expect(pgErrorInfo(error)).toEqual({ message: error.message });
  }

  async function readState(documentId: string, bindingId: string) {
    const [document] = await env.readCommitted<{ version: number; task_id: string | null }>(
      "SELECT version, task_id FROM documents WHERE id = $1",
      [documentId],
    );
    const [binding] = await env.readCommitted<{
      document_id: string | null;
      current_observation_id: string | null;
    }>("SELECT document_id, current_observation_id FROM document_bindings WHERE id = $1", [
      bindingId,
    ]);
    const observations = await env.readCommitted<{ id: string }>(
      "SELECT id FROM document_observations WHERE binding_id = $1 AND cause = 'canvas_pull'",
      [bindingId],
    );
    return { document, binding, pullObservationIds: observations.map((row) => row.id) };
  }

  /** The pull committed its observation after deletion let go of the binding. */
  function expectPulledAfter(
    seeded: Awaited<ReturnType<typeof seedEditableCanvas>>,
    pulled: PromiseSettledResult<CanvasPullOutcome>,
    state: Awaited<ReturnType<typeof readState>>,
  ) {
    expect(pulled).toMatchObject({ status: "fulfilled", value: { kind: "content_changed" } });
    expect(state.document?.version).toBe(seeded.created.version + 1);
    expect(state.binding?.document_id).toBe(seeded.created.id);
    expect(state.pullObservationIds).toHaveLength(1);
    expect(state.binding?.current_observation_id).toBe(state.pullObservationIds[0]);
  }

  /** A real mirror lease: receipt allocation itself must discover and lock the Canvas owner. */
  async function claimPullAllocation(seeded: Awaited<ReturnType<typeof seedEditableCanvas>>) {
    await markBindingWork(seeder.db, {
      projectId: seeded.scaffold.projectId,
      bindingId: seeded.bindingId,
      workKind: "reconcile",
      targetVersion: seeded.created.version,
    });
    const token = randomUUID();
    const work = await claimBindingWork(seeder.db, {
      token,
      bindingId: seeded.bindingId,
      workKind: "reconcile",
    });
    if (!work) throw new Error("missing claimed allocation work");
    const [binding] = await seeder.db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.id, seeded.bindingId));
    if (!binding?.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
      throw new Error("missing allocation binding scope");
    const target: SystemOpTarget = {
      accountId: binding.accountId,
      projectId: binding.projectId,
      bindingId: binding.id,
      generation: 1,
      accountIntegrationId: binding.accountIntegrationId,
      projectIntegrationId: binding.projectIntegrationId,
      providerScopeId: binding.providerScopeId,
      integrationEntityId: binding.integrationEntityId,
      lifecycleRevision: binding.lifecycleRevision,
      projectBindingRevision: binding.projectBindingRevision,
      target: seeded.canvasId,
      targetKind: "external",
    };
    return { fence: { workId: work.id, token }, target };
  }

  async function expectWaitingOnCanvas(waiter: PostgresSession, holder: PostgresSession) {
    // Match the actual advisory key, not merely a later row lock on the same backend.
    expect(
      await env.readCommitted<{ waiting: number }>(
        `
      SELECT count(*)::int AS waiting
        FROM pg_locks waiting
        JOIN pg_locks held
          ON held.locktype = waiting.locktype
         AND held.classid = waiting.classid
         AND held.objid = waiting.objid
         AND held.objsubid = waiting.objsubid
       WHERE waiting.pid = $1 AND NOT waiting.granted
         AND held.pid = $2 AND held.granted
         AND waiting.locktype = 'advisory'`,
        [waiter.pid, holder.pid],
      ),
    ).toEqual([{ waiting: 1 }]);
  }

  it.each([
    ["access", "allocation"],
    ["access", "pull"],
    ["content", "allocation"],
    ["content", "pull"],
  ] as const)(
    "content_changed pull and real %s allocation acquire Canvas before installation (%s wins)",
    async (kind, first) => {
      const taskNumber = 9720 + (kind === "access" ? 0 : 2) + (first === "pull" ? 1 : 0);
      const seeded = await seedEditableCanvas(taskNumber, true);
      const claim = await claimPullAllocation(seeded);
      const readAllocationInventory = async () => {
        const target = { projectId: seeded.scaffold.projectId, bindingId: seeded.bindingId };
        const [access, content] = await Promise.all([
          readAccessOps(seeder.db, target),
          readSystemOps(seeder.db, target),
        ]);
        return { access, content };
      };
      const probe = await env.session("installation SHARE probe");
      const initialDeadlocks = await deadlockCount(env, [puller, mirror]);
      const reading = barrier(),
        finishRead = barrier();
      openBarriers.push(reading, finishRead);
      const winnerGate = await installTriggerGate(
        deleter,
        first === "allocation" ? "integration_action_receipts" : "document_observations",
        "INSERT",
        first === "allocation"
          ? `NEW.document_binding_id = '${seeded.bindingId}'`
          : `NEW.binding_id = '${seeded.bindingId}' AND NEW.cause = 'canvas_pull'`,
        "AFTER",
      );
      await winnerGate.close();
      const allocate = () =>
        mirror.db.transaction((tx) =>
          kind === "access"
            ? allocateAccessOp(tx, claim.fence, {
                target: claim.target,
                principal: { kind: "channel", id: `CALLOCATION${String(taskNumber)}` },
                intent: "grant",
                providerOperation: "canvases.access.set",
                payload: {
                  canvas_id: seeded.canvasId,
                  access_level: "write",
                  channel_ids: [`CALLOCATION${String(taskNumber)}`],
                },
              })
            : allocateSystemOp(tx, claim.fence, {
                target: claim.target,
                operation: "rename",
                providerOperation: "canvases.edit",
                payload: {
                  canvas_id: seeded.canvasId,
                  changes: [{ operation: "rename", title: "Pull versus delete" }],
                },
              }),
        );
      // The real content_changed path must call confirmProviderDocumentObservation.
      // Only the external read is replaced; neither operation receives a test-only prelock.
      const pull = pullEditableSlackCanvas(
        puller.db,
        {
          projectId: seeded.scaffold.projectId,
          documentId: seeded.created.id,
          force: true,
          actor: { kind: "system" },
        },
        {
          readDocument: async (input) => {
            reading.release();
            await finishRead.wait;
            return changedRead(input);
          },
        },
      );
      const pulled = Promise.allSettled([pull]);
      let allocation: ReturnType<typeof allocate> | undefined;
      let allocated:
        | Promise<PromiseSettledResult<Awaited<ReturnType<typeof allocate>>>[]>
        | undefined;
      try {
        await Promise.race([
          reading.wait,
          pull.then(() => {
            throw new Error("pull settled before provider read");
          }),
        ]);
        await assertSessionConnectionFree(puller);
        await gate.query("BEGIN");
        // This independent holder establishes queue order; allocation must take this key itself.
        await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, $2::bigint))", [
          seeded.scaffold.taskId,
          0x43414e56,
        ]);
        if (first === "allocation") {
          allocation = allocate();
          allocated = Promise.allSettled([allocation]);
          expect(await env.waitUntilBlocked(mirror, { operation: allocation })).toContain(gate.pid);
          await expectWaitingOnCanvas(mirror, gate);
          finishRead.release();
          expect(await env.waitUntilBlocked(puller, { operation: pull })).toContain(gate.pid);
        } else {
          finishRead.release();
          expect(await env.waitUntilBlocked(puller, { operation: pull })).toContain(gate.pid);
          await expectWaitingOnCanvas(puller, gate);
          allocation = allocate();
          allocated = Promise.allSettled([allocation]);
          expect(await env.waitUntilBlocked(mirror, { operation: allocation })).toContain(gate.pid);
        }
        await expectWaitingOnCanvas(puller, gate);
        await expectWaitingOnCanvas(mirror, gate);
        // In particular, content_changed must not hold installation UPDATE while awaiting Canvas.
        expect(
          await nowaitProbe(
            probe,
            "SELECT id FROM account_integrations WHERE id = $1 FOR SHARE NOWAIT",
            [seeded.integration.integration.id],
          ),
        ).toBe("acquired");
        await gate.query("COMMIT");
        const winner = first === "allocation" ? mirror : puller;
        const loser = first === "allocation" ? puller : mirror;
        expect(
          await env.waitUntilBlocked(winner, {
            operation: first === "allocation" ? allocation : pull,
          }),
        ).toContain(deleter.pid);
        expect(
          await env.waitUntilBlocked(loser, {
            operation: first === "allocation" ? pull : allocation,
          }),
        ).toContain(winner.pid);
        await expectWaitingOnCanvas(loser, winner);
        expect(
          await nowaitProbe(
            probe,
            "SELECT id FROM account_integrations WHERE id = $1 FOR SHARE NOWAIT",
            [seeded.integration.integration.id],
          ),
        ).toBe("locked");
        // The winner is still uncommitted; both the revision and receipt remain invisible.
        expect((await readState(seeded.created.id, seeded.bindingId)).document?.version).toBe(
          seeded.created.version,
        );
        expect(await readAllocationInventory()).toEqual({ access: [], content: [] });
      } finally {
        finishRead.release();
        await gate.query("ROLLBACK").catch(() => undefined);
        await winnerGate.open();
        await pulled;
        if (allocated) await allocated;
        await winnerGate.drop();
      }
      const [pullResult] = await pulled;
      expect(pullResult).toMatchObject({
        status: "fulfilled",
        value: { kind: "content_changed", semanticChanged: true },
      });
      if (pullResult.status !== "fulfilled" || pullResult.value.kind !== "content_changed")
        throw new Error("expected successful changed pull");
      const allocationResult = must(
        (await must(allocated, "allocation did not start"))[0],
        "allocation outcome missing",
      );
      expect(allocationResult).toMatchObject({
        status: "fulfilled",
        value: { joined: false, op: { status: "ready" } },
      });
      if (allocationResult.status !== "fulfilled")
        throw new Error("expected successful raw allocation");
      const { documentRevisionId, observationId } = pullResult.value;
      expectPulledAfter(seeded, pullResult, await readState(seeded.created.id, seeded.bindingId));
      expect(
        await env.readCommitted(
          "SELECT id, version, canonical_markdown FROM document_revisions WHERE document_id = $1 AND version > $2",
          [seeded.created.id, seeded.created.version],
        ),
      ).toEqual([
        {
          id: documentRevisionId,
          version: seeded.created.version + 1,
          canonical_markdown: "## Goal\n\nShip safely, edited in Slack.",
        },
      ]);
      expect(
        await env.readCommitted(
          "SELECT id, document_revision_id, cause FROM document_observations WHERE binding_id = $1 AND cause = 'canvas_pull'",
          [seeded.bindingId],
        ),
      ).toEqual([
        { id: observationId, document_revision_id: documentRevisionId, cause: "canvas_pull" },
      ]);
      const inventory = await readAllocationInventory();
      const ops = inventory[kind];
      expect(inventory[kind === "access" ? "content" : "access"]).toEqual([]);
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({
        status: "ready",
        receipt: {
          id: allocationResult.value.op.receipt.id,
          actorKind: "system",
          accountIntegrationId: seeded.integration.integration.id,
          documentBindingId: seeded.bindingId,
          target: seeded.canvasId,
        },
        step: { state: "ready", dispatchToken: claim.fence.token, dispatchedAt: null },
      });
      expect(
        await env.readCommitted(
          "SELECT dispatch_token, dispatch_claim_expires_at > CURRENT_TIMESTAMP AS valid FROM integration_action_receipt_steps WHERE receipt_id = $1",
          [allocationResult.value.op.receipt.id],
        ),
      ).toEqual([{ dispatch_token: claim.fence.token, valid: true }]);
      expect(
        await env.readCommitted(
          "SELECT lease_token, lease_expires_at > CURRENT_TIMESTAMP AS valid FROM document_binding_work WHERE id = $1",
          [claim.fence.workId],
        ),
      ).toEqual([{ lease_token: claim.fence.token, valid: true }]);
      expect(
        await env.readCommitted(
          "SELECT pull_lease_token, pull_lease_expires_at, pull_failure_count FROM document_bindings WHERE id = $1",
          [seeded.bindingId],
        ),
      ).toEqual([{ pull_lease_token: null, pull_lease_expires_at: null, pull_failure_count: 0 }]);
      const invalidations = await env.readCommitted<{
        id: string;
        source: string;
        revision_id: string | null;
        observation_id: string | null;
      }>(
        "SELECT id, source, revision_id, observation_id FROM result_input_invalidation_intents WHERE document_id = $1 ORDER BY id",
        [seeded.created.id],
      );
      expect(
        invalidations.filter(
          (intent) =>
            intent.source === "document_revision" && intent.revision_id === documentRevisionId,
        ),
      ).toHaveLength(1);
      expect(
        invalidations.filter(
          (intent) =>
            intent.source === "provider_observation" && intent.observation_id === observationId,
        ),
      ).toHaveLength(1);
      const replay = await pullEditableSlackCanvas(
        puller.db,
        {
          projectId: seeded.scaffold.projectId,
          documentId: seeded.created.id,
          force: true,
          actor: { kind: "system" },
        },
        { readDocument: (input) => Promise.resolve(changedRead(input)) },
      );
      expect(replay).toMatchObject({
        kind: "unchanged",
        documentRevisionId,
        observationId,
        semanticChanged: false,
      });
      expectPulledAfter(seeded, pullResult, await readState(seeded.created.id, seeded.bindingId));
      expect(
        await env.readCommitted(
          "SELECT id, source, revision_id, observation_id FROM result_input_invalidation_intents WHERE document_id = $1 ORDER BY id",
          [seeded.created.id],
        ),
      ).toEqual(invalidations);
      expect(await readAllocationInventory()).toEqual(inventory);
      expect(await deadlockCount(env, [puller, mirror])).toBe(initialDeadlocks);
    },
    180_000,
  );

  it("serializes an editable pull commit with document deletion's binding detach", async () => {
    const seeded = await seedEditableCanvas(9711, false, "library");
    const probe = await env.session("document lock probe");
    const settled = await racePullAgainst(
      seeded,
      () =>
        deleteDocumentAsHuman(deleter.db, seeded.actor, {
          documentId: seeded.created.id,
          version: seeded.created.version,
          rationale: "Delete while Slack is read back.",
        }),
      probe,
    );
    expectNoDeadlock(settled.pulled);
    expectNoDeadlock(settled.deleted);
    // Deletion queued first on the binding. The live provider binding keeps
    // deletion from proceeding, and the pull commits after the refusal.
    expect(settled.deleted.status).toBe("rejected");
    expect(
      settled.deleted.status === "rejected" && settled.deleted.reason instanceof Error
        ? settled.deleted.reason.message
        : null,
    ).toMatch(/provider-backed/);
    const state = await readState(seeded.created.id, seeded.bindingId);
    expectPulledAfter(seeded, settled.pulled, state);
    // Deletion at the pulled version still follows the pin rules.
    await expect(
      deleteDocumentAsHuman(deleter.db, seeded.actor, {
        documentId: seeded.created.id,
        version: seeded.created.version + 1,
        rationale: "Delete after the pull.",
      }),
    ).rejects.toThrow(/provider-backed/);
  }, 180_000);

  it("serializes an editable pull commit with task-retention document preparation", async () => {
    const seeded = await seedEditableCanvas(9712);
    const settled = await racePullAgainst(seeded, () =>
      deleter.db.transaction(async (tx) => {
        // Retention's order: Canvas lock, task row, then bindings and documents.
        await lockCanvasTaskInTransaction(tx, seeded.scaffold.taskId);
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, seeded.scaffold.taskId))
          .for("update");
        await prepareTaskDocumentsForRetention(tx, {
          projectId: seeded.scaffold.projectId,
          taskId: seeded.scaffold.taskId,
        });
      }),
    );
    expectNoDeadlock(settled.pulled);
    expectNoDeadlock(settled.deleted);
    expect(settled.deleted.status).toBe("fulfilled");
    // The pinned document survives retention without its expiring owner, and
    // the pull lands on it afterwards.
    const state = await readState(seeded.created.id, seeded.bindingId);
    expect(state.document?.task_id).toBeNull();
    expectPulledAfter(seeded, settled.pulled, state);
  }, 180_000);
  /**
   * A one-way mirror binding in `provisioning`: the task is bound to a Slack
   * conversation and its document has reconcile work for a Canvas that does
   * not exist yet.
   */
  async function seedOneWayMirror(taskNumber: number, placement: "task" | "library") {
    const suffix = `mirror${String(taskNumber)}`;
    const scaffold = await scaffoldTask(seeder.db, {
      taskNumber,
      taskSlug: `canvas-mirror-delete-${String(taskNumber)}`,
    });
    await seedSlackIntegration(seeder.db, scaffold, {
      integration: { externalWorkspaceId: `T_${suffix}` },
    });
    await updateTaskPolicy(seeder.db, scaffold.taskId, {
      deliveryCode: "not_required",
    });
    const channel = `C${suffix.toUpperCase()}`;
    const ref = await seedSlackTaskChannel(seeder.db, scaffold, {
      channel,
      ts: "1700000000.000001",
    });
    const session = buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" });
    const created = await mcpCreateDocument(seeder.db, session, {
      title: "Mirror versus delete",
      body: "## Goal\n\nShip.",
      kind: CANVAS_DOCUMENT_KIND_NAME,
      rationale: "Seed the mirror and delete race.",
    });
    // A Canvas created in a Slack task requests sync; the drain provisions it.
    await runCanvasSyncDrainLane(seeder.db);
    const bindingId = ownedBindingId(created.id, 1);
    await seeder.db
      .update(slackCanvasBindingState)
      .set({ refId: ref.id })
      .where(eq(slackCanvasBindingState.bindingId, bindingId));
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const document =
      placement === "library"
        ? await promoteDocumentAsHuman(seeder.db, actor, {
            documentId: created.id,
            version: created.version,
            rationale: "Keep the mirrored document in the Library.",
          })
        : created;
    return { scaffold, actor, created: document, bindingId };
  }

  it("serializes a mirror pass's lease commit with document deletion's binding detach", async () => {
    const seeded = await seedOneWayMirror(9713, "library");
    const client = createFakeSlackClient({ canvasId: "F_MIRROR_DELETE" });
    const creating = barrier();
    const finishCreate = barrier();
    openBarriers.push(creating, finishCreate);
    const create = client.canvasesCreate.bind(client);
    client.canvasesCreate = dispatchFakeSlackAttempt(async (input) => {
      creating.release();
      await finishCreate.wait;
      return create(input);
    });
    const deps = {
      now: () => new Date(Date.now() + 120_000),
      clientFactory: () => client,
      postMessage: () =>
        Promise.resolve({ status: "posted" as const, ts: "1.1", mentionScope: "none" as const }),
    };

    // The pass holds its reconcile lease across the Slack create.
    const sweep = runCanvasMirrorLanes(mirror.db, deps);
    await creating.wait;

    // Park the pass's commit of the create on its own work row.
    await gate.query("BEGIN");
    await gate.query("SELECT id FROM document_binding_work WHERE binding_id = $1 FOR UPDATE", [
      seeded.bindingId,
    ]);
    finishCreate.release();
    expect(await env.waitUntilBlocked(mirror)).toContain(gate.pid);

    // Detach rearms the work row, but first waits on the pass's binding lock.
    // Reversing the pass's lock order would let deletion take the binding
    // and close a cycle when the work gate opens.
    const deletion = deleteDocumentAsHuman(deleter.db, seeded.actor, {
      documentId: seeded.created.id,
      version: seeded.created.version,
      rationale: "Delete while the Canvas is created.",
    });
    expect(await env.waitUntilBlocked(deleter)).toContain(mirror.pid);
    await gate.query("COMMIT");

    const [swept, deleted] = await Promise.allSettled([sweep, deletion]);
    expectNoDeadlock(swept);
    expectNoDeadlock(deleted);
    expect(deleted).toMatchObject({ status: "fulfilled", value: { released: false } });
    expect(swept).toMatchObject({ status: "fulfilled", value: { processed: 1 } });

    // The create committed before deletion detached the binding, which does
    // not pin, so cleanup knows the Canvas. A deadlocked pass would have left
    // the create `dispatch_unknown` and no entity on the binding.
    const [document] = await env.readCommitted<{ id: string }>(
      "SELECT id FROM documents WHERE id = $1",
      [seeded.created.id],
    );
    expect(document).toBeUndefined();
    const [binding] = await env.readCommitted<{
      document_id: string | null;
      integration_entity_id: string | null;
    }>("SELECT document_id, integration_entity_id FROM document_bindings WHERE id = $1", [
      seeded.bindingId,
    ]);
    expect(binding?.document_id).toBeNull();
    expect(binding?.integration_entity_id).not.toBeNull();
    const ops = await readSystemOps(seeder.db, {
      projectId: seeded.scaffold.projectId,
      bindingId: seeded.bindingId,
    });
    expect(ops.filter((op) => op.receipt.operation === "create").map((op) => op.status)).toEqual([
      "confirmed",
    ]);

    // Later sweeps delete the orphaned Canvas.
    for (let pass = 1; pass <= 5; pass += 1) {
      const { processed } = await runCanvasMirrorLanes(mirror.db, {
        ...deps,
        now: () => new Date(Date.now() + 3_600_000 * pass),
      });
      if (processed === 0) break;
    }
    expect(client.callsTo("canvases.delete").map((call) => call.args)).toEqual([
      { canvas_id: "F_MIRROR_DELETE" },
    ]);
  }, 180_000);

  it.each(["drain", "delete"] as const)(
    "serializes a sync-request drain with document deletion when %s commits first",
    async (first) => {
      const seeded = await seedOneWayMirror(first === "drain" ? 9714 : 9715, "library");
      await requestCanvasSync(seeder.db, [
        { projectId: seeded.scaffold.projectId, documentId: seeded.created.id, access: false },
      ]);

      const leader = first === "drain" ? mirror : deleter;
      const follower = first === "drain" ? deleter : mirror;
      const leaderGate = gateBeforeCommit(leader);
      const probe = await env.session("binding lock probe");
      const deletion = (db: AppDb) =>
        deleteDocumentAsHuman(db, seeded.actor, {
          documentId: seeded.created.id,
          version: seeded.created.version,
          rationale: "Delete while a sync request is drained.",
        });

      await gate.query("BEGIN");
      let gateOpen = true;
      let pending: Promise<unknown> | undefined;
      try {
        await gate.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [seeded.created.id]);
        const leading =
          first === "drain" ? runCanvasSyncDrainLane(leaderGate.db) : deletion(leaderGate.db);
        pending = Promise.allSettled([leading]);
        await expectRowLockWait(
          env,
          leader,
          gate,
          { table: "documents", ids: [seeded.created.id] },
          { operation: leading },
        );
        expect(
          await nowaitProbe(
            probe,
            "SELECT id FROM document_bindings WHERE id = $1 FOR UPDATE NOWAIT",
            [seeded.bindingId],
          ),
          "the leader must lock the binding before waiting on the document",
        ).toBe("locked");

        await gate.query("COMMIT");
        gateOpen = false;
        // Hold the leader's full lock set and check the existing commit order.
        await Promise.race([leaderGate.bodyDone, leading]);
        const trailing =
          first === "drain" ? deletion(follower.db) : runCanvasSyncDrainLane(follower.db);
        const settled = Promise.allSettled([leading, trailing]);
        pending = settled;
        expect(await env.waitUntilBlocked(follower, { operation: trailing })).toContain(leader.pid);
        leaderGate.commit();

        const [leadingOutcome, trailingOutcome] = await settled;
        expectNoDeadlock(leadingOutcome);
        expectNoDeadlock(trailingOutcome);
        const [drained, deleted] =
          first === "drain" ? [leadingOutcome, trailingOutcome] : [trailingOutcome, leadingOutcome];
        expect(drained.status).toBe("fulfilled");
        expect(deleted).toMatchObject({ status: "fulfilled", value: { released: false } });
      } finally {
        if (gateOpen) await gate.query("ROLLBACK");
        leaderGate.commit();
        await pending;
      }
      expect(
        await env.readCommitted("SELECT id FROM documents WHERE id = $1", [seeded.created.id]),
      ).toEqual([]);
      expect(
        await env.readCommitted("SELECT document_id, state FROM document_bindings WHERE id = $1", [
          seeded.bindingId,
        ]),
      ).toEqual([{ document_id: null, state: "provisioning" }]);
      expect(
        await env.readCommitted(
          "SELECT work_kind, abandon FROM document_binding_work WHERE binding_id = $1",
          [seeded.bindingId],
        ),
      ).toEqual([{ work_kind: "reconcile", abandon: false }]);
      expect(
        await env.readCommitted("SELECT id FROM canvas_sync_requests WHERE document_id = $1", [
          seeded.created.id,
        ]),
      ).toEqual([]);
    },
    180_000,
  );

  it.each(["drain", "retention"] as const)(
    "serializes a sync-request drain with task retention when %s commits first",
    async (first) => {
      const seeded = await seedOneWayMirror(first === "drain" ? 9716 : 9717, "task");
      await requestCanvasSync(seeder.db, [
        { projectId: seeded.scaffold.projectId, documentId: seeded.created.id, access: false },
      ]);
      const drainGate = gateBeforeCommit(mirror);
      const retentionGate = gateBeforeCommit(deleter);
      openBarriers.push({ release: drainGate.commit }, { release: retentionGate.commit });
      const retain = (db: AppDb) =>
        db.transaction(async (tx) => {
          await lockCanvasTaskInTransaction(tx, seeded.scaffold.taskId);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, seeded.scaffold.taskId))
            .for("update");
          await prepareTaskDocumentsForRetention(tx, {
            projectId: seeded.scaffold.projectId,
            taskId: seeded.scaffold.taskId,
          });
        });

      let drain: Promise<unknown>;
      let retaining: Promise<unknown>;
      if (first === "drain") {
        drain = runCanvasSyncDrainLane(drainGate.db);
        await drainGate.bodyDone;
        retaining = retain(deleter.db);
        expect(await env.waitUntilBlocked(deleter)).toContain(mirror.pid);
        drainGate.commit();
      } else {
        retaining = retain(retentionGate.db);
        await retentionGate.bodyDone;
        drain = runCanvasSyncDrainLane(mirror.db);
        expect(await env.waitUntilBlocked(mirror)).toContain(deleter.pid);
        retentionGate.commit();
      }
      const settled = await Promise.allSettled([drain, retaining]);
      settled.forEach(expectNoDeadlock);
      expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
      expect(
        await env.readCommitted("SELECT id FROM documents WHERE id = $1", [seeded.created.id]),
      ).toEqual([]);
      expect(
        await env.readCommitted("SELECT document_id FROM document_bindings WHERE id = $1", [
          seeded.bindingId,
        ]),
      ).toEqual([{ document_id: null }]);
      expect(
        await env.readCommitted(
          "SELECT work_kind, abandon FROM document_binding_work WHERE binding_id = $1",
          [seeded.bindingId],
        ),
      ).toEqual([{ work_kind: "reconcile", abandon: true }]);
      expect(
        await env.readCommitted("SELECT id FROM canvas_sync_requests WHERE document_id = $1", [
          seeded.created.id,
        ]),
      ).toEqual([]);
    },
    180_000,
  );

  it("R10 keeps a Library document consistent when its first binding insert races deletion", async () => {
    const core = await createSlackCanvasImportSource(seeder.db);
    await core.startTask(core.task.id);
    const scaffold = await scaffoldTaskView(seeder.db, core.scaffold, core.task.id);
    const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
    const document = await createDocumentAsHuman(seeder.db, actor, {
      placement: "library",
      title: "First binding versus delete",
      kind: "general",
      body: "Mentioned from Slack.",
      rationale: "Seed first-binding deletion race.",
    });
    await grantDocumentAttachmentAsHuman(seeder.db, actor, {
      documentId: document.id,
      taskId: scaffold.taskId,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    await core.messageSource(scaffold.taskId, "1800000001.000200", `Read ${document.resultRef}`);
    core.dispose();

    const drainGate = gateBeforeCommit(mirror);
    const drain = runCanvasSyncDrainLane(drainGate.db);
    await drainGate.bodyDone;
    const deletion = deleteDocumentAsHuman(deleter.db, actor, {
      documentId: document.id,
      version: document.version,
      rationale: "Delete while the first Canvas binding commits.",
    });
    expect(await env.waitUntilBlocked(deleter)).toContain(mirror.pid);
    drainGate.commit();

    const [drained, deleted] = await Promise.allSettled([drain, deletion]);
    expectNoDeadlock(drained);
    expectNoDeadlock(deleted);
    expect(drained).toMatchObject({ status: "fulfilled", value: 1 });
    // The attachment pins it, so the member delete releases it from the Library
    // and leaves the new mirror binding and its work as the drain wrote them.
    expect(deleted).toMatchObject({ status: "fulfilled", value: { released: true } });
    expect(
      await env.readCommitted(
        "SELECT id, state, retention_state, release_rationale FROM documents WHERE id = $1",
        [document.id],
      ),
    ).toEqual([
      {
        id: document.id,
        state: "live",
        retention_state: "released",
        release_rationale: "Delete while the first Canvas binding commits.",
      },
    ]);
    expect(
      await env.readCommitted(
        "SELECT document_id, origin, state FROM document_bindings WHERE document_id = $1",
        [document.id],
      ),
    ).toEqual([{ document_id: document.id, origin: "owned", state: "provisioning" }]);
    expect(
      await env.readCommitted(
        "SELECT work_kind, target_version, abandon FROM document_binding_work WHERE binding_id = $1",
        [ownedBindingId(document.id, 1)],
      ),
    ).toEqual([{ work_kind: "reconcile", target_version: 1, abandon: false }]);
    expect(
      await env.readCommitted("SELECT id FROM canvas_sync_requests WHERE document_id = $1", [
        document.id,
      ]),
    ).toEqual([]);
  }, 180_000);
});
