import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { must } from "../helpers/assert";
import type { Tx } from "@/server/task-state/tx";
import { createSlackCanvasImportSource } from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { seedActiveCanvasBinding, seedProviderScope } from "../helpers/provider";
import { createFakeSlackClient, fakeCanvasPermalink } from "../helpers/fake-slack";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { markBindingWork, releaseBindingWork } from "@/server/integrations/provider-sync-storage";
import {
  canvasBindingWorkLeaseColumns,
  claimCanvasBindingWork,
} from "@/server/integrations/slack/canvas-mirror";
import {
  canvasSyncDrainJob,
  canvasPullJob,
  canvasImportJob,
  canvasBindingWorkJob,
} from "@/server/integrations/slack/due-work/canvas";
import {
  canvasLeaseAttempt,
  withCanvasLeaseClient,
} from "@/server/integrations/slack/due-work/canvas-lease";
import { createSlackClient, SlackApiError } from "@/server/integrations/slack/client";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  armCanvasImportsInTransaction,
  claimCanvasImportRequests,
  runClaimedCanvasImport,
} from "@/server/integrations/slack/canvas-import";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import { mcpCreateDocument } from "@/server/engine/documents";
import {
  canvasImportRequests,
  canvasSyncRequests,
  documentBindings,
  documentBindingWork,
  documentSyncDrains,
  documents,
  accountIntegrations,
  projectIntegrations,
  slackProjectBindingSettings,
  externalIdentityClaims,
} from "@/server/db/schema";
import { type AppDb } from "@/server/db/client";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, describe, vi } from "vitest";
import { dueWorkOutcome } from "@/server/scheduler/due-work";
import { runHousekeepingJob } from "../helpers/slack-housekeeping";
import { STALE_RUNNING_MS } from "@/server/integrations/slack/roster";
import { SlackHousekeepingLeaseLostError } from "@/server/integrations/slack/due-work/housekeeping-lease";
import {
  slackRosterScanJob,
  slackBindingTeardownJob,
  slackInstallationTeardownJob,
  slackIdentityClaimExpiryJob,
} from "@/server/integrations/slack/due-work/housekeeping";
import { armRosterScan } from "@/server/integrations/slack/due-work/arm";

describe("slack-canvas-due-work", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    for (const dispose of sourceCleanups.splice(0)) dispose();
    await destroyTestDatabase(pglite);
  });
  const sourceCleanups: (() => void)[] = [];
  async function fixture(canonicalImport = false) {
    const core = canonicalImport
      ? await createSlackCanvasImportSource(db, {
          event: { channel: "CCANVAS", ts: "1.2" },
          fake: { members: { CCANVAS: ["UCOREBOT", "UCOREHUMAN"] } },
        })
      : null;
    if (core)
      sourceCleanups.push(() => {
        core.dispose();
      });
    const s = core?.scaffold ?? (await scaffoldTask(db));
    const context = core
      ? await loadSlackBindingContext(db, {
          bindingId: core.sourceAuthority.installation.projectIntegrationId,
          projectId: s.projectId,
        })
      : null;
    if (core && !context) throw new Error("canonical Canvas source binding missing");
    const slack = context
      ? {
          integration: context.integration,
          binding: context.binding,
          providerScopeId: await seedProviderScope(db, context.integration),
        }
      : await seedSlackIntegration(db, s);
    await updateTaskPolicy(db, s.taskId, {
      deliveryCode: "not_required",
    });
    const ref = await seedSlackTaskChannel(db, s, {
      channel: "CCANVAS",
      ts: "1.2",
    });
    const document = await mcpCreateDocument(
      db,
      buildMcpSession(s, "coordinator", { taskDeliveryCode: "not_required" }),
      { title: "Canvas", kind: "canvas", body: "Hello", rationale: "Seed lane demand." },
    );
    return { s, slack, ref, document, core };
  }
  /** Insert a committed producer write between the drain's snapshot and its owner transaction. */
  function beforeTransaction(run: () => Promise<void>): AppDb {
    let armed = true;
    const root: AppDb = db;
    return new Proxy(root, {
      get(target, property, receiver) {
        if (property !== "transaction")
          return Reflect.get(target, property, receiver) as AppDb[keyof AppDb];
        return async <T>(
          callback: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<T>,
        ): Promise<T> => {
          if (armed) {
            armed = false;
            await run();
          }
          return target.transaction(callback);
        };
      },
    });
  }

  it("keeps a request inserted after the drain snapshot due after token-fenced completion", async () => {
    const f = await fixture();
    const job = canvasSyncDrainJob(
      beforeTransaction(() =>
        requestCanvasSync(db, [
          {
            projectId: f.s.projectId,
            documentId: f.document.id,
            hostTaskId: f.s.taskId,
            access: true,
          },
        ]),
      ),
    );
    // Claim on the root so the injected transaction is the document drain, after the claim commits.
    const [claimed] = await job.claim(db, { limit: 1 });
    if (!claimed) throw new Error("missing sync claim");
    await job.run(claimed);
    await job.complete(claimed, dueWorkOutcome(null));
    expect(await db.select().from(canvasSyncRequests)).toHaveLength(1);
    expect((await db.select().from(documentSyncDrains))[0]).toMatchObject({ claimToken: null });
    expect((await db.select().from(documentSyncDrains))[0]?.dueAt).toBeInstanceOf(Date);
    expect(await db.select().from(documentBindings)).toHaveLength(1);
  });

  it("rolls back the document drain when the final work-row token has changed", async () => {
    await fixture();
    const job = canvasSyncDrainJob(
      beforeTransaction(async () => {
        await db
          .update(documentSyncDrains)
          .set({ claimToken: "replacement", claimUntil: new Date(Date.now() + 300_000) });
      }),
    );
    const [claimed] = await job.claim(db, { limit: 1 });
    if (!claimed) throw new Error("missing sync claim");
    await expect(job.run(claimed)).rejects.toThrow("lease lost");
    await job.complete(claimed, dueWorkOutcome(null));
    expect(await db.select().from(documentBindings)).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toHaveLength(1);
    expect((await db.select().from(documentSyncDrains))[0]?.claimToken).toBe("replacement");
  });

  it("retains a newer binding-work version and dirty mark after an older claimed version settles", async () => {
    const f = await fixture();
    await runCanvasSyncDrainLane(db);
    const [claim] = await claimCanvasBindingWork(db, {
      limit: 1,
      now: new Date(Date.now() + 120_000),
    });
    if (!claim) throw new Error("missing binding-work claim");
    await markBindingWork(db, {
      projectId: f.s.projectId,
      bindingId: claim.bindingId,
      workKind: "reconcile",
      targetVersion: 2,
    });
    expect(
      await releaseBindingWork(
        db,
        { workId: claim.id, token: claim.leaseToken ?? "" },
        { clear: { writtenAt: claim.writtenAt, version: 1 } },
      ),
    ).toBe("released");
    expect((await db.select().from(documentBindingWork))[0]).toMatchObject({
      targetVersion: 2,
      leaseToken: null,
    });
  });

  it.each(["claim failure", "abort"] as const)(
    "returns the committed canvas prefix after %s",
    async (mode) => {
      const f = await fixture();
      await mcpCreateDocument(
        db,
        buildMcpSession(f.s, "coordinator", { taskDeliveryCode: "not_required" }),
        {
          title: "Second Canvas",
          kind: "canvas",
          body: "Second",
          rationale: "Seed second lane item.",
        },
      );
      await runCanvasSyncDrainLane(db);
      const controller = new AbortController();
      const failure = new Error(mode);
      const onPartialError = vi.fn();
      const tx = db.transaction.bind(db);
      let transactions = 0;
      const connection: AppDb = new Proxy(db, {
        get(target, property, receiver) {
          if (property !== "transaction")
            return Reflect.get(target, property, receiver) as AppDb[keyof AppDb];
          return async <T>(callback: (transaction: Tx) => Promise<T>): Promise<T> => {
            transactions++;
            if (transactions === 2 && mode === "claim failure") throw failure;
            const result = await tx(callback);
            if (transactions === 1 && mode === "abort") controller.abort(failure);
            return result;
          };
        },
      });
      const claims = await canvasBindingWorkJob(db).claim(
        connection,
        { limit: 2, now: new Date(Date.now() + 120_000), onPartialError },
        controller.signal,
      );
      expect(claims).toHaveLength(1);
      expect(onPartialError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(transactions).toBe(mode === "abort" ? 1 : 2);
      const rows = await db.select().from(documentBindingWork);
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.leaseToken !== null)).toEqual(claims);
    },
  );

  it("rolls back the first canvas lease when its owner lookup fails", async () => {
    await fixture();
    await runCanvasSyncDrainLane(db);
    const failure = new Error("owner lookup failed");
    const onPartialError = vi.fn();
    const connection: AppDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction")
          return Reflect.get(target, property, receiver) as AppDb[keyof AppDb];
        return <T>(callback: (transaction: Tx) => Promise<T>) =>
          target.transaction((tx) =>
            callback(
              new Proxy(tx, {
                get(underlying, method, txReceiver) {
                  if (method === "select")
                    return (fields: Parameters<Tx["select"]>[0]) => {
                      if ("documentId" in fields) throw failure;
                      return underlying.select(fields);
                    };
                  return Reflect.get(underlying, method, txReceiver) as Tx[keyof Tx];
                },
              }),
            ),
          );
      },
    });
    await expect(
      canvasBindingWorkJob(db).claim(connection, {
        limit: 1,
        now: new Date(Date.now() + 120_000),
        onPartialError,
      }),
    ).rejects.toBe(failure);
    expect(onPartialError).not.toHaveBeenCalled();
    expect(await db.select().from(documentBindingWork)).toMatchObject([
      { leaseToken: null, leaseExpiresAt: null },
    ]);
  });

  it("returns an expired canvas binding lease without resetting failures or touching a new token", async () => {
    await fixture();
    await runCanvasSyncDrainLane(db);
    const job = canvasBindingWorkJob(db);
    const now = new Date(Date.now() + 120_000);
    const first = must((await job.claim(db, { limit: 1, now }))[0], "first claim");
    const read = async () =>
      must(
        (
          await db.select().from(documentBindingWork).where(eq(documentBindingWork.id, first.id))
        )[0],
        "work",
      );
    const release = must(job.release?.(first)[0], "release");
    await db
      .update(documentBindingWork)
      .set({
        leaseExpiresAt: new Date(0),
        failureCount: 2,
        firstFailedAt: new Date(1),
        lastErrorCode: "test_failure",
      })
      .where(eq(documentBindingWork.id, first.id));
    await db.transaction(release);
    const released = await read();
    expect(released.nextAttemptAt).toBeInstanceOf(Date);
    expect(released).toMatchObject({
      leaseToken: null,
      leaseExpiresAt: null,
      failureCount: 2,
      firstFailedAt: new Date(1),
      lastErrorCode: "test_failure",
    });
    const second = must((await job.claim(db, { limit: 1, now }))[0], "second claim");
    expect(second.leaseToken).not.toBe(first.leaseToken);
    const replaced = await read();
    await db.transaction(release);
    expect(await read()).toEqual(replaced);
  });

  it("a producer rearming a failed import survives the stale worker and receives no stale Slack call", async () => {
    const f = await fixture(true);
    const context = await loadSlackBindingContext(db, {
      bindingId: f.slack.binding.id,
      projectId: f.s.projectId,
    });
    if (!context) throw new Error("missing binding context");
    if (!f.core) throw new Error("canonical import source fixture missing");
    const core = f.core;
    const armImport = async (messageTs: string, canvasId = "FIMPORT") => {
      const sourceAuthority = await core.messageSource(
        core.task.id,
        messageTs,
        `import <${fakeCanvasPermalink(canvasId, core.installation.externalWorkspaceId)}|the canvas>`,
      );
      await db.transaction((tx) =>
        armCanvasImportsInTransaction(tx, {
          context,
          hostTaskId: sourceAuthority.channel.taskId,
          requestedByUserId: sourceAuthority.userId,
          requesterExternalUserId: sourceAuthority.externalUserId,
          sourceRefId: null,
          sourceAuthority,
          channelId: "CCANVAS",
          messageTs,
          threadTs: "1.2",
          refs: [{ canvasId, teamProven: true }],
        }),
      );
    };
    await armImport("2.3");
    const [claim] = await claimCanvasImportRequests(db, { limit: 1 });
    if (!claim) throw new Error("missing import claim");
    await db
      .update(canvasImportRequests)
      .set({ state: "failed", leaseToken: "another" })
      .where(eq(canvasImportRequests.id, claim.id));
    await armImport("2.4");
    const fake = createFakeSlackClient();
    await runClaimedCanvasImport(db, claim, { clientFactory: () => fake });
    expect(fake.calls).toEqual([]);
    expect((await db.select().from(canvasImportRequests))[0]).toMatchObject({
      state: "pending",
      leaseToken: null,
      attempts: 0,
    });

    await armImport("2.5", "FSECOND");
    await db.update(canvasImportRequests).set({ attempts: 2 });
    const job = canvasImportJob(db);
    const claims = await job.claim(db, { limit: 2 });
    expect(claims).toHaveLength(2);
    const first = must(claims[0], "first import");
    const sibling = must(claims[1], "sibling import");
    expect(first.leaseToken).toBe(sibling.leaseToken);
    const read = async (id: string) =>
      must(
        (await db.select().from(canvasImportRequests).where(eq(canvasImportRequests.id, id)))[0],
        "import",
      );
    const release = must(job.release?.(first)[0], "release");
    await db
      .update(canvasImportRequests)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(canvasImportRequests.id, first.id));
    await db.transaction(release);
    expect(await read(first.id)).toMatchObject({
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: first.nextAttemptAt,
      attempts: first.attempts,
    });
    expect(await read(sibling.id)).toEqual(sibling);
    const second = must((await job.claim(db, { limit: 2 }))[0], "reclaimed import");
    expect(second.id).toBe(first.id);
    expect(second.leaseToken).not.toBe(first.leaseToken);
    await db.transaction(release);
    expect(await read(first.id)).toEqual(second);
  });

  it("pull completion preserves an earlier producer deadline and expired pull claims recover with a NULL deadline", async () => {
    const { owned, seeded } = await pullFixture();
    await db
      .update(documentBindings)
      .set({ nextPullAt: null, pullLeaseToken: "expired", pullLeaseExpiresAt: new Date(0) })
      .where(eq(documentBindings.id, owned.id));
    const due = new Date(Date.now() - 1000);
    const job = canvasPullJob(db, {
      readDocument: async ({ scope, entity }) => {
        await db
          .update(documentBindings)
          .set({ nextPullAt: due })
          .where(eq(documentBindings.id, owned.id));
        return {
          scope,
          entity,
          providerActorExternalId: "U1",
          providerRevisionToken: "first",
          attribution: "untrusted_provider_data",
          data: {
            title: "Canvas",
            markdown: "Hello",
            exactFingerprint: "first",
            semanticFingerprint: "semantic",
            blocks: [{ id: "p", tag: "p", markdown: "Hello" }],
            losses: [],
            unresolvedContainers: false,
          },
        };
      },
    });
    const [claim] = await job.claim(db, { limit: 1 });
    if (!claim) throw new Error("missing expired pull claim");
    await job.run(claim);
    expect(
      (
        await db.select().from(documentBindings).where(eq(documentBindings.id, seeded.binding.id))
      )[0],
    ).toMatchObject({ pullLeaseToken: null, nextPullAt: due });
    expect((await db.select().from(documents))[0]?.body).toBe("Hello");
  });

  it("returns an expired pull by restoring its due date, without touching a new token", async () => {
    const { owned } = await pullFixture();
    const scope = eq(documentBindings.id, owned.id);
    await db
      .update(documentBindings)
      .set({ nextPullAt: new Date(0) })
      .where(scope);
    const read = async () =>
      must((await db.select().from(documentBindings).where(scope))[0], "binding");
    const job = canvasPullJob(db);
    const first = must((await job.claim(db, { limit: 1 }))[0], "first pull");
    const release = must(job.release?.(first)[0], "release");
    await db
      .update(documentBindings)
      .set({ pullLeaseExpiresAt: new Date(0) })
      .where(scope);
    await db.transaction(release);
    const released = await read();
    expect(released.nextPullAt).toBeInstanceOf(Date);
    expect(released).toMatchObject({
      pullLeaseToken: null,
      pullLeaseExpiresAt: null,
      pullFailureCount: first.binding.pullFailureCount,
    });
    const second = must((await job.claim(db, { limit: 1 }))[0], "second pull");
    expect(second.binding.pullLeaseToken).not.toBe(first.binding.pullLeaseToken);
    const replaced = await read();
    await db.transaction(release);
    expect(await read()).toEqual(replaced);
  });

  async function pullFixture() {
    const f = await fixture();
    await runCanvasSyncDrainLane(db);
    const [owned] = await db.select().from(documentBindings);
    if (!owned) throw new Error("missing binding");
    const seeded = await seedActiveCanvasBinding(db, {
      accountId: f.s.accountId,
      projectId: f.s.projectId,
      bindingId: owned.id,
      documentId: f.document.id,
      documentRevisionId: f.document.revision.id,
      accountIntegrationId: f.slack.integration.id,
      projectIntegrationId: f.slack.binding.id,
      providerScopeId: f.slack.providerScopeId,
      externalId: "FPULL",
      refId: f.ref.id,
      principal: { kind: "channel", id: "CCANVAS" },
      bindingState: "live",
      conversionPhase: "editable",
      seedGrant: false,
    });
    return { f, owned, seeded };
  }

  it("rechecks a Canvas HTTP retry after Retry-After crosses lease loss", async () => {
    await fixture();
    await runCanvasSyncDrainLane(db);
    const [claim] = await claimCanvasBindingWork(db, {
      limit: 1,
      now: new Date(Date.now() + 120_000),
    });
    if (!claim) throw new Error("missing work claim");
    let requests = 0;
    const client = withCanvasLeaseClient(
      createSlackClient({
        token: "secret",
        maxRetries: 1,
        fetchImpl: () => {
          requests += 1;
          return Promise.resolve(
            new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "60" },
            }),
          );
        },
        sleep: async () => {
          await db
            .update(documentBindingWork)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(documentBindingWork.id, claim.id));
        },
      }),
      canvasLeaseAttempt(db, canvasBindingWorkLeaseColumns, claim.id, claim.leaseToken ?? ""),
    );
    await expect(
      client.canvasesSectionsLookup({ canvas_id: "F1", criteria: { section_types: ["table"] } }),
    ).rejects.toThrow("lease lost");
    expect(requests).toBe(1);
    expect((await db.select().from(documentBindingWork))[0]?.leaseToken).toBe(claim.leaseToken);
  });

  it.each(["replaced", "expired"])(
    "fences a content-changing pull commit after its lease is %s",
    async (loss) => {
      const { owned, f } = await pullFixture();
      await db
        .update(documentBindings)
        .set({ nextPullAt: new Date(0) })
        .where(eq(documentBindings.id, owned.id));
      const job = canvasPullJob(db, {
        readDocument: async ({ scope, entity }) => {
          await db
            .update(documentBindings)
            .set(
              loss === "replaced"
                ? { pullLeaseToken: "replacement", nextPullAt: new Date(0) }
                : { pullLeaseExpiresAt: new Date(0) },
            )
            .where(eq(documentBindings.id, owned.id));
          return {
            scope,
            entity,
            providerActorExternalId: "U1",
            providerRevisionToken: "changed",
            attribution: "untrusted_provider_data",
            data: {
              title: "Changed",
              markdown: "Changed",
              exactFingerprint: "changed",
              semanticFingerprint: "changed",
              blocks: [{ id: "p", tag: "p", markdown: "Changed" }],
              losses: [],
              unresolvedContainers: false,
            },
          };
        },
      });
      const [claim] = await job.claim(db, { limit: 1 });
      if (!claim) throw new Error("missing pull claim");
      await expect(job.run(claim)).rejects.toThrow("provider binding changed");
      expect(
        (await db.select().from(documents).where(eq(documents.id, f.document.id)))[0],
      ).toMatchObject({ body: "Hello", version: 1 });
      const [binding] = await db
        .select()
        .from(documentBindings)
        .where(eq(documentBindings.id, owned.id));
      expect(binding?.pullLeaseToken).toBe(
        loss === "replaced" ? "replacement" : claim.binding.pullLeaseToken,
      );
    },
  );
});

describe("slack-housekeeping-due-work", () => {
  const NOW = new Date("2030-01-01T00:00:00.000Z");
  const DAY = 86_400_000;
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });
  async function fixture() {
    const s = await scaffoldTask(db, { withWorker: false });
    const f = await seedSlackIntegration(db, s);

    return { ...s, ...f };
  }

  it("defers a historical fresh running roster walk, then takes it over at the stale deadline", async () => {
    const f = await fixture();
    const startedAt = at(-60_000);
    await db
      .update(slackProjectBindingSettings)
      .set({ rosterScanState: "running", rosterScanStartedAt: startedAt })
      .where(eq(slackProjectBindingSettings.projectIntegrationId, f.binding.id));
    await armRosterScan(db, [f.integration.id], NOW);
    const fake = createFakeSlackClient();
    let clock = NOW;
    const job = slackRosterScanJob(db, {
      now: () => clock,
      clientFactory: () => fake,
      sleep: () => Promise.resolve(),
    });
    await runHousekeepingJob(db, job, clock);
    expect(fake.calls).toEqual([]);
    const expected = new Date(startedAt.getTime() + STALE_RUNNING_MS);
    expect(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id))
      )[0]?.rosterScanDueAt,
    ).toEqual(expected);
    expect((await db.select().from(slackProjectBindingSettings))[0]?.rosterScanStartedAt).toEqual(
      startedAt,
    );
    clock = expected;
    await runHousekeepingJob(db, job, clock);
    expect(fake.callsTo("users.list")).toHaveLength(1);
    expect((await db.select().from(slackProjectBindingSettings))[0]?.rosterScanState).toBe("done");
  });

  it("recovers an installation claim interrupted before the pending binding walk starts", async () => {
    const f = await fixture();
    await armRosterScan(db, [f.integration.id], NOW);
    const job = slackRosterScanJob(db, {
      now: () => at(300_001),
      clientFactory: () => createFakeSlackClient(),
      sleep: () => Promise.resolve(),
    });
    const [abandoned] = await job.claim(db, { limit: 1, now: NOW });
    expect(abandoned?.row.rosterScanDueAt).toBeNull();
    await runHousekeepingJob(db, job, at(300_001));
    await runHousekeepingJob(db, job, at(301_001));
    expect((await db.select().from(slackProjectBindingSettings))[0]?.rosterScanState).toBe("done");
    expect(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id))
      )[0]?.rosterClaimToken,
    ).toBeNull();
  });

  it("preserves roster demand armed during the workspace HTTP walk", async () => {
    const f = await fixture();
    await armRosterScan(db, [f.integration.id], NOW);
    const base = createFakeSlackClient();
    const job = slackRosterScanJob(db, {
      now: () => NOW,
      sleep: () => Promise.resolve(),
      clientFactory: () => ({
        ...base,
        usersList: async (payload, attempt) => {
          await armRosterScan(db, [f.integration.id], at(500));
          return base.usersList(payload, attempt);
        },
      }),
    });
    await runHousekeepingJob(db, job, NOW);
    expect(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id))
      )[0]?.rosterScanDueAt,
    ).toEqual(at(500));
  });

  it("retries a roster walk that failed with a transient provider error", async () => {
    const f = await fixture();
    await armRosterScan(db, [f.integration.id], NOW);
    const base = createFakeSlackClient();
    let failNext = true;
    const job = slackRosterScanJob(db, {
      now: () => NOW,
      sleep: () => Promise.resolve(),
      clientFactory: () => ({
        ...base,
        usersList: (payload, attempt) => {
          if (failNext) {
            failNext = false;
            return Promise.reject(new SlackApiError("users.list", "http_503", 503));
          }
          return base.usersList(payload, attempt);
        },
      }),
    });
    await expect(runHousekeepingJob(db, job, NOW)).rejects.toBeInstanceOf(SlackApiError);
    expect((await db.select().from(slackProjectBindingSettings))[0]).toMatchObject({
      rosterScanState: "error",
      rosterScanError: "http_503",
    });
    const retryAt = (
      await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, f.integration.id))
    )[0]?.rosterScanDueAt;
    if (!retryAt) throw new Error("roster retry demand missing");
    await runHousekeepingJob(db, job, retryAt);
    expect(base.callsTo("users.list")).toHaveLength(1);
    expect((await db.select().from(slackProjectBindingSettings))[0]).toMatchObject({
      rosterScanState: "done",
      rosterScanError: null,
    });
  });

  it("re-claims a stranded error binding on the next producer demand", async () => {
    const f = await fixture();
    await db
      .update(slackProjectBindingSettings)
      .set({ rosterScanState: "error", rosterScanError: "http_503", rosterScanCompletedAt: NOW })
      .where(eq(slackProjectBindingSettings.projectIntegrationId, f.binding.id));
    await armRosterScan(db, [f.integration.id], NOW);
    const fake = createFakeSlackClient();
    const job = slackRosterScanJob(db, {
      now: () => NOW,
      clientFactory: () => fake,
      sleep: () => Promise.resolve(),
    });
    await runHousekeepingJob(db, job, NOW);
    expect(fake.callsTo("users.list")).toHaveLength(1);
    expect((await db.select().from(slackProjectBindingSettings))[0]?.rosterScanState).toBe("done");
  });

  it("abandons Retry-After admission on lease expiry without failing or heartbeating the binding", async () => {
    const f = await fixture();
    await armRosterScan(db, [f.integration.id], NOW);
    let clock = NOW;
    let requests = 0;
    const client = createSlackClient({
      token: "secret",
      maxRetries: 1,
      fetchImpl: () => {
        requests += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify(
              requests === 1
                ? { ok: true, user_id: "U_BOT", team_id: "T1" }
                : { ok: false, error: "ratelimited" },
            ),
            {
              status: requests === 1 ? 200 : 429,
              headers: { "content-type": "application/json", "retry-after": "60" },
            },
          ),
        );
      },
      sleep: () => {
        clock = at(300_001);
        return Promise.resolve();
      },
    });
    const job = slackRosterScanJob(db, { now: () => clock, clientFactory: () => client });
    const [item] = await job.claim(db, { limit: 1, now: NOW });
    if (!item) throw new Error("missing claim");
    await expect(job.run(item)).rejects.toBeInstanceOf(SlackHousekeepingLeaseLostError);
    expect(requests).toBe(2);
    expect((await db.select().from(slackProjectBindingSettings))[0]).toMatchObject({
      rosterScanState: "running",
      rosterScanStartedAt: NOW,
      rosterScanCompletedAt: null,
      rosterScanError: null,
    });
  });

  it("binding teardown settlement preserves producer demand on the same binding", async () => {
    const f = await fixture();
    await db
      .update(projectIntegrations)
      .set({
        disabledAt: NOW,
        disabledReason: "uninstalled",
        teardownPendingAt: NOW,
        teardownNextAttemptAt: NOW,
      })
      .where(eq(projectIntegrations.id, f.binding.id));
    const job = slackBindingTeardownJob(db, { now: () => NOW });
    const [item] = await job.claim(db, { limit: 1, now: NOW });
    if (!item) throw new Error("missing claim");
    await db
      .update(projectIntegrations)
      .set({
        teardownNextAttemptAt: mergeDueDemandForColumn(
          projectIntegrations.teardownNextAttemptAt,
          sql`${at(500)}::timestamptz`,
        ),
      })
      .where(eq(projectIntegrations.id, f.binding.id));
    const nextDueAt = await job.run(item);
    await job.complete(item, dueWorkOutcome(nextDueAt));
    expect((await db.select().from(projectIntegrations))[0]).toMatchObject({
      teardownPendingAt: null,
      teardownNextAttemptAt: at(500),
    });
  });

  it("installation teardown preserves producer demand and binding completion arms it", async () => {
    const f = await fixture();
    await db
      .update(accountIntegrations)
      .set({
        disabledAt: NOW,
        disabledReason: "uninstalled",
        teardownPendingAt: NOW,
        teardownNextAttemptAt: NOW,
      })
      .where(eq(accountIntegrations.id, f.integration.id));
    const job = slackInstallationTeardownJob(db, { now: () => NOW });
    const [item] = await job.claim(db, { limit: 1, now: NOW });
    if (!item) throw new Error("missing claim");
    await db
      .update(accountIntegrations)
      .set({
        teardownNextAttemptAt: mergeDueDemandForColumn(
          accountIntegrations.teardownNextAttemptAt,
          sql`${at(500)}::timestamptz`,
        ),
      })
      .where(eq(accountIntegrations.id, f.integration.id));
    const nextDueAt = await job.run(item);
    await job.complete(item, dueWorkOutcome(nextDueAt));
    expect(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id))
      )[0],
    ).toMatchObject({
      teardownPendingAt: null,
      teardownNextAttemptAt: at(500),
    });

    await db
      .update(accountIntegrations)
      .set({ teardownPendingAt: NOW })
      .where(eq(accountIntegrations.id, f.integration.id));
    await db
      .update(projectIntegrations)
      .set({
        disabledAt: NOW,
        disabledReason: "uninstalled",
        teardownPendingAt: NOW,
        teardownNextAttemptAt: NOW,
      })
      .where(eq(projectIntegrations.id, f.binding.id));
    await runHousekeepingJob(db, slackBindingTeardownJob(db, { now: () => NOW }), NOW);
    expect(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id))
      )[0]?.teardownNextAttemptAt,
    ).toEqual(NOW);
  });

  it("rechecks the installation lease after revoke HTTP before clearing teardown state", async () => {
    const f = await fixture();
    await db
      .update(accountIntegrations)
      .set({
        disabledAt: NOW,
        disabledReason: "disconnected",
        teardownPendingAt: NOW,
        teardownNextAttemptAt: NOW,
      })
      .where(eq(accountIntegrations.id, f.integration.id));
    const job = slackInstallationTeardownJob(db, {
      now: () => NOW,
      revokeClientFactory: () => ({
        authRevoke: async () => {
          await db
            .update(accountIntegrations)
            .set({ teardownClaimToken: "replacement", teardownClaimUntil: at(300_000) })
            .where(eq(accountIntegrations.id, f.integration.id));
          return { revoked: true };
        },
      }),
    });
    const [item] = await job.claim(db, { limit: 1, now: NOW });
    if (!item) throw new Error("missing claim");
    await expect(job.run(item)).rejects.toBeInstanceOf(SlackHousekeepingLeaseLostError);
    expect(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id))
      )[0]?.teardownPendingAt,
    ).toEqual(NOW);
  });

  it("identity expiry uses consumedAt before expiresAt and bounds its batch", async () => {
    const f = await fixture();
    const base = {
      accountId: f.accountId,
      accountIntegrationId: f.integration.id,
      provider: "slack" as const,
      externalWorkspaceId: "T1",
      email: null,
      expiresAt: at(-30 * DAY),
    };
    await db.insert(externalIdentityClaims).values([
      { ...base, id: "recent", externalUserId: "U1", tokenHash: "a", consumedAt: NOW },
      { ...base, id: "old", externalUserId: "U2", tokenHash: "b", consumedAt: at(-8 * DAY) },
      { ...base, id: "expired", externalUserId: "U3", tokenHash: "c", consumedAt: null },
    ]);
    const job = slackIdentityClaimExpiryJob();
    expect(await job.claim(db, { limit: 1, now: NOW })).toHaveLength(1);
    expect(await db.select().from(externalIdentityClaims)).toHaveLength(2);
    expect(await job.claim(db, { limit: 64, now: NOW })).toHaveLength(1);
    expect((await db.select().from(externalIdentityClaims))[0]?.id).toBe("recent");
    expect(await job.claim(db, { limit: 64, now: at(7 * DAY) })).toEqual(["recent"]);
  });
});
