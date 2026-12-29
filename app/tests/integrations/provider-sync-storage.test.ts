import { detachDocumentBindings } from "@/server/integrations/provider-binding-detach";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { slackExternalCall } from "@/server/integrations/slack/external-work";
import { SlackApiError } from "@/server/integrations/slack/client";
import { externalFailureGroups } from "@/server/external-failure/surfacing";
import { externalFailureBlockedSource } from "@/server/notices/checks/external-failure-blocked";
import { seedSlackTaskChannel } from "../helpers/slack-core";

import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  documentBindingWork,
  externalFailureCauses,
  externalFailureBlockedWork,
  projects,
  members,
  taskParticipants,
  slackCanvasBindingState,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import {
  BINDING_WORK_MAX_BACKOFF_MS,
  BindingWorkLeaseLostError,
  allocateSystemOp,
  bindingWorkId,
  canvasAccessKey,
  canvasOpKey,
  claimBindingWork,
  claimDueBindingWorkWithDocument,
  confirmSystemOp,
  dispatchSystemOp,
  restoreUnsentSystemOp,
  grantedPrincipals,
  markBindingWork,
  ownedBindingId,
  readAccessOps,
  readSystemOps,
  releaseBindingWork,
  deleteBindingWork,
  releaseFailedBindingWork,
} from "@/server/integrations/provider-sync-storage";

import { createDocumentAsHuman, promoteDocumentAsHuman } from "@/server/engine/documents";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  readCanvasBindingRow,
  readCanvasDeletionFence,
  readCanvasWorkRow,
  seedActiveCanvasBinding,
  seedCanvasSystemOp,
  seedOrderedCanvasWork,
  seedProviderDocumentBinding,
} from "../helpers/provider";
import { seedSlackIntegration, type SlackIntegrationFixture } from "../helpers/slack";

interface Fixture {
  scaffold: ScaffoldResult;
  slack: SlackIntegrationFixture;
  document: Awaited<ReturnType<typeof createDocumentAsHuman>>;
  binding: Awaited<ReturnType<typeof seedProviderDocumentBinding>>;
}

async function seedFixture(db: AppDb, suffix = "main"): Promise<Fixture> {
  const scaffold = await scaffoldTask(db, {
    taskNumber: suffix === "main" ? 8121 : 8122,
    taskSlug: `provider-storage-${suffix}`,
  });
  const slack = await seedSlackIntegration(db, scaffold);

  await db.insert(taskChannels).values({
    taskId: scaffold.taskId,
    provider: "slack",
    kind: "thread",
    logicalKey: `storage:${suffix}`,
    coordinates: {
      installationId: slack.integration.id,
      channel: `CSTORAGE${suffix.toUpperCase()}`,
      thread_ts: "1700000000.000001",
    },
    accessRevision: slack.integration.accessRevision,
    bindingRevision: slack.binding.bindingRevision,
  });
  await db
    .update(tasks)
    .set({ integrationOriginChannelKey: `storage:${suffix}` })
    .where(eq(tasks.id, scaffold.taskId));
  const document = await createDocumentAsHuman(
    db,
    { projectId: scaffold.projectId, userId: scaffold.userId },
    {
      placement: "task",
      taskId: scaffold.taskId,
      title: `Storage ${suffix}`,
      kind: CANVAS_DOCUMENT_KIND_NAME,
      body: "Storage body.",
      rationale: "Provider storage fixture.",
    },
  );
  await runCanvasSyncDrainLane(db);
  const active = await seedActiveCanvasBinding(db, {
    accountId: scaffold.accountId,
    projectId: scaffold.projectId,
    bindingId: ownedBindingId(document.id, 1),
    documentId: document.id,
    documentRevisionId: document.revision.id,
    accountIntegrationId: slack.integration.id,
    projectIntegrationId: slack.binding.id,
    providerScopeId: slack.providerScopeId,
    externalId: `F_STORAGE_${suffix.toUpperCase()}`,
    refId: `unc://project/${scaffold.projectId}/document/${document.id}`,
    principal: { kind: "channel", id: `CSTORAGE${suffix.toUpperCase()}` },
    seedGrant: false,
  });
  const binding = {
    providerScopeId: slack.providerScopeId,
    entity: active.entity,
    binding: active.binding,
  };
  return { scaffold, slack, document, binding };
}

function target(f: Fixture, generation = 1) {
  return {
    accountId: f.scaffold.accountId,
    projectId: f.scaffold.projectId,
    bindingId: f.binding.binding.id,
    generation,
    accountIntegrationId: f.slack.integration.id,
    projectIntegrationId: f.slack.binding.id,
    providerScopeId: f.binding.providerScopeId,
    integrationEntityId: f.binding.entity.id,
    target: f.binding.entity.externalId,
    targetKind: "external" as const,
    lifecycleRevision: f.slack.integration.lifecycleRevision,
    accessRevision: f.slack.integration.accessRevision,
    projectBindingRevision: f.slack.binding.bindingRevision,
    documentBindingRevision: f.binding.binding.documentBindingRevision,
  };
}

describe("provider sync storage", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  it("merges marks without shortening backoff, taking the lease, or resetting failures", async () => {
    const f = await seedFixture(db);
    const dirtySince = new Date("2026-09-01T00:00:00Z");
    const writtenAt = new Date("2026-09-01T00:00:01Z");
    const nextAttemptAt = new Date("2026-09-02T00:00:00Z");
    const leaseExpiresAt = new Date("2099-09-02T00:00:00Z");
    await db
      .update(documentBindingWork)
      .set({
        dirtySince,
        writtenAt,
        targetVersion: 1,
        nextAttemptAt,
        failureCount: 4,
        leaseToken: "held-token",
        leaseExpiresAt,
      })
      .where(eq(documentBindingWork.bindingId, f.binding.binding.id));

    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 2,
      abandon: true,
    });
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 3,
    });

    expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
      dirtySince,
      targetVersion: 3,
      abandon: true,
      nextAttemptAt,
      failureCount: 4,
      leaseToken: "held-token",
      leaseExpiresAt,
    });
  });

  it("claims one row through debounce or max wait", async () => {
    const first = await seedFixture(db, "main");
    const second = await seedFixture(db, "other");
    const now = new Date();
    await db
      .delete(documentBindingWork)
      .where(
        inArray(documentBindingWork.bindingId, [
          first.binding.binding.id,
          second.binding.binding.id,
        ]),
      );
    await seedOrderedCanvasWork(db, [
      {
        id: bindingWorkId(first.binding.binding.id, "reconcile"),
        projectId: first.scaffold.projectId,
        bindingId: first.binding.binding.id,
        workKind: "reconcile",
        dirtySince: new Date(now.getTime() - 1_000),
        writtenAt: new Date(now.getTime() - 1_000),
        targetVersion: 1,
      },
      {
        id: bindingWorkId(second.binding.binding.id, "reconcile"),
        projectId: second.scaffold.projectId,
        bindingId: second.binding.binding.id,
        workKind: "reconcile",
        dirtySince: new Date(now.getTime() - 61_000),
        writtenAt: new Date(now.getTime() - 1_000),
        targetVersion: 1,
      },
    ]);

    const claimed = (
      await claimDueBindingWorkWithDocument(db, {
        token: "claim-one",
        workKinds: ["reconcile"],
        now,
        debounceMs: 10_000,
        maxWaitMs: 60_000,
      })
    )?.work;
    expect(claimed?.bindingId).toBe(second.binding.binding.id);
    expect(
      await claimDueBindingWorkWithDocument(db, {
        token: "claim-two",
        workKinds: ["reconcile"],
        now,
        debounceMs: 10_000,
        maxWaitMs: 60_000,
      }),
    ).toBeNull();
    expect((await readCanvasWorkRow(db, second.binding.binding.id))?.leaseExpiresAt).toBeInstanceOf(
      Date,
    );
    const continuation = new Date(now.getTime() + 70_000);
    const firstWork = await claimBindingWork(db, {
      token: "schedule-continuation",
      bindingId: first.binding.binding.id,
      workKind: "reconcile",
    });
    if (!firstWork) throw new Error("Missing binding work");
    await expect(
      releaseBindingWork(
        db,
        { workId: firstWork.id, token: "schedule-continuation" },
        { nextAttemptAt: continuation },
      ),
    ).resolves.toBe("released");
    expect(await readCanvasWorkRow(db, first.binding.binding.id)).toMatchObject({
      nextAttemptAt: continuation,
      leaseToken: null,
    });
    const claimContinuation = (at: Date) =>
      claimDueBindingWorkWithDocument(db, {
        token: "claim-continuation",
        workKinds: ["reconcile"],
        now: at,
        debounceMs: 10_000,
        maxWaitMs: 60_000,
        excludeWorkIds: claimed ? [claimed.id] : [],
      });
    await expect(claimContinuation(new Date(continuation.getTime() - 1))).resolves.toBeNull();
    await expect(claimContinuation(continuation)).resolves.toMatchObject({
      work: { bindingId: first.binding.binding.id },
      documentId: first.document.id,
    });
  });

  it.each(["release", "clear", "delete", "failure", "superseded"] as const)(
    "projects release-time block state in the existing %s statement",
    async (kind) => {
      const f = await seedFixture(db);
      await markBindingWork(db, {
        projectId: f.scaffold.projectId,
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
        targetVersion: 1,
      });
      const firstFailedAt = new Date(Date.now() - 60_000);
      if (kind === "superseded")
        await db
          .update(documentBindingWork)
          .set({ failureCount: 10, firstFailedAt, lastErrorCode: "prior_failure" })
          .where(eq(documentBindingWork.bindingId, f.binding.binding.id));
      const claimed = await claimBindingWork(db, {
        token: "observed-release",
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
      });
      if (!claimed) throw new Error("missing work");
      const fence = { workId: claimed.id, token: "observed-release" };
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        const result = await counter.run(
          {
            key: JSON.stringify([
              f.scaffold.accountId,
              "slack",
              `integration:${f.slack.integration.id}`,
              "slack_canvas_sync:canvases.edit",
              `slack:${f.slack.integration.id}`,
            ]),
            lease: `observed-release:${f.slack.integration.accessRevision}`,
          },
          () =>
            kind === "delete"
              ? deleteBindingWork(db, fence, { observeExternalBlock: true })
              : kind === "failure"
                ? releaseFailedBindingWork(
                    db,
                    fence,
                    { failureCount: 0, claimedWrittenAt: claimed.writtenAt, now: new Date() },
                    { observeExternalBlock: true },
                  )
                : releaseBindingWork(db, fence, {
                    observeExternalBlock: true,
                    preserveFailure: kind === "superseded",
                    ...(kind === "clear"
                      ? { clear: { writtenAt: claimed.writtenAt, version: 1 } }
                      : {}),
                  }),
        );
        expect(counter.counts()).toMatchObject({
          statements: 1,
          writes: 1,
          reads: 0,
          locks: 0,
          transactions: 0,
          savepoints: 0,
        });
        expect(result.externalBlocked).toBe(false);
        expect(result.result).toBe(
          kind === "clear"
            ? "cleared"
            : kind === "release" || kind === "superseded"
              ? "released"
              : true,
        );
        if (kind === "superseded")
          expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
            failureCount: 10,
            firstFailedAt,
            lastErrorCode: "prior_failure",
          });
      } finally {
        restore();
      }
    },
  );
  it("clears only a consumed mark and resets failures on a non-clearing release", async () => {
    const f = await seedFixture(db);
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 1,
    });
    const claimed = await claimBindingWork(db, {
      token: "clear-token",
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
    });
    expect(
      await releaseBindingWork(
        db,
        { workId: claimed?.id ?? "missing", token: "clear-token" },
        { clear: { writtenAt: claimed?.writtenAt ?? null, version: 1 } },
      ),
    ).toBe("cleared");
    expect(await readCanvasWorkRow(db, f.binding.binding.id)).toBeNull();

    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 2,
    });
    const second = await claimBindingWork(db, {
      token: "release-token",
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
    });
    await db
      .update(documentBindingWork)
      .set({ failureCount: 8 })
      .where(eq(documentBindingWork.id, second?.id ?? "missing"));
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 3,
    });
    expect(
      await releaseBindingWork(
        db,
        { workId: second?.id ?? "missing", token: "release-token" },
        { clear: { writtenAt: second?.writtenAt ?? null, version: 3 } },
      ),
    ).toBe("released");
    expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
      targetVersion: 3,
      failureCount: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    });
  });

  it.each([true, false])(
    "settles failed binding work at a permanent refusal or the 24h deadline (permanent=%s)",
    async (permanent) => {
      const f = await seedFixture(db);
      const now = new Date();
      await markBindingWork(db, {
        projectId: f.scaffold.projectId,
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
        targetVersion: 1,
      });
      const work = await claimBindingWork(db, {
        token: "bounded",
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
      });
      if (!work) throw new Error("missing work");
      await releaseFailedBindingWork(
        db,
        { workId: work.id, token: "bounded" },
        {
          failureCount: 1,
          claimedWrittenAt: work.writtenAt,
          now,
          terminal: permanent,
          firstFailedAt: permanent ? now : new Date(now.getTime() - 86400000),
        },
      );
      expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
        nextAttemptAt: null,
        dirtySince: null,
        lastErrorCode: "external_cause_blocked",
      });
    },
  );
  it.each(["task", "library"] as const)(
    "surfaces Canvas access failures at their %s document scope",
    async (placement) => {
      const f = await seedFixture(db);
      if (placement === "library")
        await promoteDocumentAsHuman(
          db,
          { projectId: f.scaffold.projectId, userId: f.scaffold.userId },
          {
            documentId: f.document.id,
            version: f.document.version,
            rationale: "Keep a project-level failure for a Library document",
          },
        );
      if (placement === "task") {
        await createDocumentAsHuman(
          db,
          { projectId: f.scaffold.projectId, userId: f.scaffold.userId },
          {
            placement: "task",
            taskId: f.scaffold.taskId,
            title: "Sibling Canvas",
            kind: CANVAS_DOCUMENT_KIND_NAME,
            body: "Sibling body",
            rationale: "Exercise sibling failure links",
          },
        );
        await runCanvasSyncDrainLane(db);
      }
      await markBindingWork(db, {
        projectId: f.scaffold.projectId,
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
        targetVersion: 1,
      });
      const [work] = await db
        .select()
        .from(documentBindingWork)
        .where(eq(documentBindingWork.bindingId, f.binding.binding.id));
      if (!work) throw new Error("missing work");
      await expect(
        slackExternalCall(
          db,
          f.slack.integration,
          "slack_canvas_sync",
          "canvases.edit",
          () => Promise.reject(new SlackApiError("private", "invalid_auth")),
          {
            workKind: "document_binding_work",
            workId: work.id,
            projectId: f.scaffold.projectId,
            taskId: placement === "task" ? f.scaffold.taskId : null,
          },
        ),
      ).rejects.toThrow();
      const links = await db.select().from(externalFailureBlockedWork);
      expect(links.map((link) => link.workKind)).toEqual(
        expect.arrayContaining(["document_binding_work", "document_bindings"]),
      );
      expect(
        links.every(
          (link) =>
            link.projectId === f.scaffold.projectId &&
            link.taskId === (placement === "task" ? f.scaffold.taskId : null),
        ),
      ).toBe(true);
      if (placement === "task") expect(links.length).toBeGreaterThanOrEqual(4);
      await db
        .update(members)
        .set({ role: "member" })
        .where(
          and(
            eq(members.organizationId, f.scaffold.accountId),
            eq(members.userId, f.scaffold.userId),
          ),
        );
      await db
        .insert(taskParticipants)
        .values({ taskId: f.scaffold.taskId, userId: f.scaffold.userId, role: "participant" })
        .onConflictDoNothing();
      const notices = await externalFailureBlockedSource.run({
        db,
        userId: f.scaffold.userId,
        accountId: f.scaffold.accountId,
        now: new Date(),
      });
      if (placement === "task") {
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({
          key: `externalFailureBlocked:${f.scaffold.accountId}:slack:task:${f.scaffold.taskId}`,
        });
        // Participants reach the task through the bar's Open task link alone.
        expect(notices[0]?.action).toBeUndefined();
        expect(notices[0]?.href).toBeTruthy();
      } else {
        expect(notices).toEqual([]);
        await db
          .update(members)
          .set({ role: "owner" })
          .where(
            and(
              eq(members.organizationId, f.scaffold.accountId),
              eq(members.userId, f.scaffold.userId),
            ),
          );
        expect(
          await externalFailureGroups(db, f.scaffold.accountId, f.scaffold.userId),
        ).toMatchObject([
          {
            key: `externalFailureBlocked:${f.scaffold.accountId}:slack:project:${f.scaffold.projectId}`,
            href: null,
          },
        ]);
      }
    },
  );
  it("keeps pending-unblock binding work ineligible until its link is cleared", async () => {
    const f = await seedFixture(db);
    const now = new Date();
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 1,
    });
    const [work] = await db
      .select()
      .from(documentBindingWork)
      .where(eq(documentBindingWork.bindingId, f.binding.binding.id));
    if (!work) throw new Error("missing work");
    await db.insert(externalFailureCauses).values({
      id: "pending-unblock-cause",
      accountId: f.scaffold.accountId,
      system: "slack",
      scopeKey: "integration:test",
      credentialKey: "slack:test",
      workKind: "slack_canvas_sync:files.info",
    });
    await db.insert(externalFailureBlockedWork).values({
      causeId: "pending-unblock-cause",
      workKind: "document_binding_work",
      workId: work.id,
      blockedAt: now,
      unblockPendingAt: now,
      unblockEpisode: 1,
    });
    expect(
      await claimBindingWork(db, {
        token: "manual",
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
      }),
    ).toBeNull();
    expect(
      await claimDueBindingWorkWithDocument(db, {
        token: "due",
        workKinds: ["reconcile"],
        now,
        debounceMs: 0,
        maxWaitMs: 0,
      }),
    ).toBeNull();
    await db
      .delete(externalFailureBlockedWork)
      .where(eq(externalFailureBlockedWork.causeId, "pending-unblock-cause"));
    expect(
      await claimBindingWork(db, {
        token: "revived",
        bindingId: f.binding.binding.id,
        workKind: "reconcile",
      }),
    ).not.toBeNull();
  });
  it("caps failed-work backoff", async () => {
    const f = await seedFixture(db);
    const now = new Date("2026-09-29T10:00:00Z");
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 1,
    });
    const failed = await claimBindingWork(db, {
      token: "failed-token",
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
    });
    expect(
      await releaseFailedBindingWork(
        db,
        { workId: failed?.id ?? "missing", token: "failed-token" },
        {
          failureCount: 99,
          claimedWrittenAt: failed?.writtenAt ?? null,
          now,
          errorCode: "provider_error",
        },
      ),
    ).toBe(true);
    expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
      failureCount: 100,
      nextAttemptAt: new Date(now.getTime() + BINDING_WORK_MAX_BACKOFF_MS),
      lastErrorCode: "provider_error",
    });
  });

  it("releases a failed pass due now when a mark landed during its lease, keeping the failure count", async () => {
    const f = await seedFixture(db);
    const now = new Date("2026-09-29T10:00:00Z");
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 1,
    });
    await db
      .update(documentBindingWork)
      .set({ failureCount: 5, writtenAt: new Date("2026-09-29T09:00:00Z") })
      .where(eq(documentBindingWork.bindingId, f.binding.binding.id));
    const failed = await claimBindingWork(db, {
      token: "failed-token",
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
    });
    // The drain marks and wakes the row while the pass holds its lease.
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 2,
    });
    expect(
      await releaseFailedBindingWork(
        db,
        { workId: failed?.id ?? "missing", token: "failed-token" },
        {
          failureCount: failed?.failureCount ?? 0,
          claimedWrittenAt: failed?.writtenAt ?? null,
          now,
          errorCode: "provider_error",
        },
      ),
    ).toBe(true);
    expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
      failureCount: 6,
      nextAttemptAt: null,
      targetVersion: 2,
      leaseToken: null,
      lastErrorCode: "provider_error",
    });
  });

  it("uses stable operation and access keys and joins open work before advancing ordinals", async () => {
    const f = await seedFixture(db);
    expect(canvasOpKey("binding", 2, "replace", 3)).toBe("canvas-op:binding:2:replace:3");
    expect(canvasAccessKey("binding", 2, { kind: "channel", id: "C1" }, 3)).toBe(
      "canvas-access:binding:2:channel:C1:3",
    );
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 1,
    });
    const work = await claimBindingWork(db, {
      token: "op-token",
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
    });
    const fence = { workId: work?.id ?? "missing", token: "op-token" };
    const created = await db.transaction((tx) =>
      allocateSystemOp(tx, fence, {
        target: target(f),
        operation: "create",
        providerOperation: "canvases.create",
        payload: { title: "Create" },
      }),
    );
    expect(created.joined).toBe(false);
    expect(created.op.receipt.operationOrdinal).toBe(0);
    const joined = await db.transaction((tx) =>
      allocateSystemOp(tx, fence, {
        target: target(f),
        operation: "delete",
        providerOperation: "canvases.delete",
        payload: {},
      }),
    );
    expect(joined).toMatchObject({ joined: true });
    expect(joined.op.receipt.id).toBe(created.op.receipt.id);

    let dispatched = await db.transaction((tx) =>
      dispatchSystemOp(tx, fence, {
        op: created.op,
        providerTargetId: f.binding.entity.externalId,
        providerPayload: { canvas_id: f.binding.entity.externalId },
      }),
    );
    expect(dispatched.ownsDispatch).toBe(true);
    let restored = await db.transaction((tx) => restoreUnsentSystemOp(tx, fence, dispatched.op));
    expect(restored).toMatchObject({
      status: "ready",
      receipt: { id: created.op.receipt.id },
      step: { id: dispatched.op.step?.id, state: "ready", dispatchedAt: null },
    });
    restored = await db.transaction((tx) =>
      (async () => {
        const { joinSystemOp } = await import("@/server/integrations/provider-sync-storage");
        return joinSystemOp(tx, fence, restored);
      })(),
    );
    dispatched = await db.transaction((tx) =>
      dispatchSystemOp(tx, fence, {
        op: restored,
        providerTargetId: f.binding.entity.externalId,
        providerPayload: { canvas_id: f.binding.entity.externalId },
      }),
    );
    expect(dispatched.ownsDispatch).toBe(true);
    expect(dispatched.op.receipt.id).toBe(created.op.receipt.id);

    await db.transaction((tx) =>
      confirmSystemOp(tx, fence, {
        op: dispatched.op,
        confirmedProviderIdentity: f.binding.entity.externalId,
      }),
    );
    const next = await db.transaction((tx) =>
      allocateSystemOp(tx, fence, {
        target: target(f),
        operation: "create",
        providerOperation: "canvases.create",
        payload: { title: "Create again" },
      }),
    );
    expect(next).toMatchObject({ joined: false });
    expect(next.op.receipt.operationOrdinal).toBe(1);
  });

  it("rejects allocation, dispatch, and confirmation after lease loss", async () => {
    const f = await seedFixture(db);
    await markBindingWork(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
      targetVersion: 1,
    });
    const work = await claimBindingWork(db, {
      token: "worker-a",
      bindingId: f.binding.binding.id,
      workKind: "reconcile",
    });
    const fence = { workId: work?.id ?? "missing", token: "worker-a" };
    const allocated = await db.transaction((tx) =>
      allocateSystemOp(tx, fence, {
        target: target(f),
        operation: "replace",
        providerOperation: "canvases.edit",
        payload: { markdown: "replace" },
      }),
    );
    await db
      .update(documentBindingWork)
      .set({ leaseToken: "worker-b", leaseExpiresAt: new Date("2099-01-01T00:00:00Z") })
      .where(eq(documentBindingWork.id, fence.workId));

    await expect(
      db.transaction((tx) =>
        allocateSystemOp(tx, fence, {
          target: target(f),
          operation: "delete",
          providerOperation: "canvases.delete",
          payload: {},
        }),
      ),
    ).rejects.toBeInstanceOf(BindingWorkLeaseLostError);
    await expect(
      db.transaction((tx) =>
        dispatchSystemOp(tx, fence, {
          op: allocated.op,
          providerTargetId: f.binding.entity.externalId,
          providerPayload: {},
        }),
      ),
    ).rejects.toBeInstanceOf(BindingWorkLeaseLostError);
    await expect(
      db.transaction((tx) =>
        confirmSystemOp(tx, fence, {
          op: allocated.op,
          confirmedProviderIdentity: f.binding.entity.externalId,
        }),
      ),
    ).rejects.toBeInstanceOf(BindingWorkLeaseLostError);
  });

  it("derives grants across ready, unknown, revoke, and superseded receipts", async () => {
    const f = await seedFixture(db);
    const common = {
      accountId: f.scaffold.accountId,
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      generation: 1,
      accountIntegrationId: f.slack.integration.id,
      projectIntegrationId: f.slack.binding.id,
      providerScopeId: f.binding.providerScopeId,
      integrationEntityId: f.binding.entity.id,
      target: f.binding.entity.externalId,
    } as const;
    await seedCanvasSystemOp(db, {
      ...common,
      boundary: "ready",
      principal: { kind: "channel", id: "C_READY" },
      intent: "grant",
    });
    await seedCanvasSystemOp(db, {
      ...common,
      boundary: "dispatch_unknown",
      principal: { kind: "channel", id: "C_UNKNOWN" },
      intent: "grant",
    });
    await seedCanvasSystemOp(db, {
      ...common,
      boundary: "confirmed",
      principal: { kind: "channel", id: "C_REVOKE" },
      intent: "grant",
      ordinal: 0,
    });
    await seedCanvasSystemOp(db, {
      ...common,
      boundary: "ready",
      principal: { kind: "channel", id: "C_REVOKE" },
      intent: "revoke",
      ordinal: 1,
    });
    await seedCanvasSystemOp(db, {
      ...common,
      boundary: "confirmed",
      principal: { kind: "user", id: "U_SUPERSEDED" },
      intent: "grant",
      ordinal: 0,
    });
    await seedCanvasSystemOp(db, {
      ...common,
      boundary: "superseded",
      principal: { kind: "user", id: "U_SUPERSEDED" },
      intent: "revoke",
      ordinal: 1,
    });

    const ops = await readAccessOps(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
    });
    expect(
      grantedPrincipals(ops)
        .map((principal) => principal.id)
        .sort(),
    ).toEqual(["C_REVOKE", "C_UNKNOWN", "U_SUPERSEDED"]);
  });

  it.each(["grant_pending", "editable"] as const)(
    "pins imported and %s bindings while detaching and arming unpinned owned work",
    async (conversionPhase) => {
      const f = await seedFixture(db);
      await seedProviderDocumentBinding(db, {
        integration: f.slack.integration,
        projectId: f.scaffold.projectId,
        projectIntegrationId: f.slack.binding.id,
        documentId: f.document.id,
        externalId: "F_PINNED_IMPORTED",
        entity: { id: "entity-pinned-imported" },
        binding: {
          id: "binding-pinned-imported",
          state: "removed",
          origin: "imported",
          removedAt: new Date(),
          creationProvenance: "storage_test",
        },
      });
      await seedProviderDocumentBinding(db, {
        integration: f.slack.integration,
        projectId: f.scaffold.projectId,
        projectIntegrationId: f.slack.binding.id,
        documentId: f.document.id,
        externalId: "F_PINNED_CONVERTED",
        entity: { id: "entity-pinned-converted" },
        binding: {
          id: "binding-pinned-converted",
          state: "removed",
          origin: "owned",
          removedAt: new Date(),
          creationProvenance: "storage_test",
        },
      });
      await db.insert(slackCanvasBindingState).values({
        bindingId: "binding-pinned-converted",
        projectId: f.scaffold.projectId,
        generation: 2,
        mirrorStatus: "active",
        conversionPhase,
      });

      const result = await db.transaction((tx) =>
        detachDocumentBindings(tx, {
          projectId: f.scaffold.projectId,
          documentId: f.document.id,
          targetVersion: f.document.version,
          abandon: true,
        }),
      );
      expect(result).toEqual({
        detached: [f.binding.binding.id],
        pinned: ["binding-pinned-converted", "binding-pinned-imported"],
      });
      expect((await readCanvasBindingRow(db, f.binding.binding.id))?.binding).toMatchObject({
        documentId: null,
        desiredDocumentRevisionId: null,
        appliedDocumentRevisionId: null,
      });
      expect(await readCanvasWorkRow(db, f.binding.binding.id)).toMatchObject({
        abandon: true,
        targetVersion: f.document.version,
      });
    },
  );

  it("creates binding state and work only when the cheap mark check is eligible", async () => {
    const scaffold = await scaffoldTask(db, {
      taskNumber: 8130,
      taskSlug: "provider-storage-mark",
    });
    await seedSlackIntegration(db, scaffold);

    await seedSlackTaskChannel(db, scaffold, { channel: "CSTORAGEMARK", ts: "1700000000.000001" });
    const eligible = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Eligible mark",
        kind: CANVAS_DOCUMENT_KIND_NAME,
        body: "Eligible.",
        rationale: "Test eligible marking.",
      },
    );
    await runCanvasSyncDrainLane(db);
    const bindingId = `canvas_binding_${eligible.id}_1`;
    expect(await readCanvasBindingRow(db, bindingId)).toMatchObject({
      binding: { state: "provisioning", integrationEntityId: null },
      state: { generation: 1, mirrorStatus: "provisioning" },
    });
    expect(await readCanvasWorkRow(db, bindingId)).toMatchObject({
      targetVersion: eligible.version,
      workKind: "reconcile",
    });

    const ineligible = await createDocumentAsHuman(
      db,
      { projectId: scaffold.projectId, userId: scaffold.userId },
      {
        placement: "task",
        taskId: scaffold.taskId,
        title: "Ineligible mark",
        kind: "general",
        body: "Ineligible.",
        rationale: "Test deletion fence.",
      },
    );
    const fence = new Date();
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: fence })
      .where(eq(projects.id, scaffold.projectId));
    expect(await readCanvasDeletionFence(db, scaffold.projectId)).toEqual(fence);
    await requestCanvasSync(db, [
      { projectId: scaffold.projectId, documentId: ineligible.id, access: false },
    ]);
    expect(await readCanvasBindingRow(db, `canvas_binding_${ineligible.id}_1`)).toBeNull();
  });

  it("raw recovery seeds cover every operation boundary", async () => {
    const f = await seedFixture(db);
    let ordinal = 0;
    for (const operation of ["create", "replace", "rename", "delete"] as const) {
      for (const boundary of ["ready", "dispatch_unknown", "confirmed"] as const) {
        await seedCanvasSystemOp(db, {
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          bindingId: f.binding.binding.id,
          generation: 9,
          boundary,
          accountIntegrationId: f.slack.integration.id,
          projectIntegrationId: f.slack.binding.id,
          providerScopeId: f.binding.providerScopeId,
          integrationEntityId: f.binding.entity.id,
          target: f.binding.entity.externalId,
          operation,
          ordinal,
        });
        ordinal += 1;
      }
    }
    const ops = await readSystemOps(db, {
      projectId: f.scaffold.projectId,
      bindingId: f.binding.binding.id,
      generation: 9,
    });
    expect(ops.map((op) => op.status)).toEqual([
      "ready",
      "dispatch_unknown",
      "confirmed",
      "ready",
      "dispatch_unknown",
      "confirmed",
      "ready",
      "dispatch_unknown",
      "confirmed",
      "ready",
      "dispatch_unknown",
      "confirmed",
    ]);
  });
});
