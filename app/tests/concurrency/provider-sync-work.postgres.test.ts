import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runCanvasMirrorLanes, runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  accountIntegrations,
  documentBindingWork,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  slackCanvasBindingState,
} from "@/server/db/schema";
import { mcpCreateDocument } from "@/server/engine/documents";
import {
  BindingWorkLeaseLostError,
  claimDueBindingWorkWithDocument,
  dispatchSystemOp,
  markBindingWork,
  ownedBindingId,
  readSystemOps,
  retireBinding,
} from "@/server/integrations/provider-sync-storage";

import { canvasTitleText } from "@/server/integrations/slack/canvas-mirror";
import type { SlackClient } from "@/server/integrations/slack/client";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  readCanvasBindingRow,
  readCanvasWorkRow,
  seedActiveCanvasBinding,
  seedPendingCreateOp,
} from "../helpers/provider";
import { seedSlackTaskChannel, seedSlackIntegration } from "../helpers/slack";

describePostgres("provider sync work races", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "provider_sync_work", schema: { kind: "app" } });
    first = await env.session("provider worker one");
    second = await env.session("provider worker two");
  }, 180_000);

  afterEach(async () => {
    await env.destroy();
  });

  async function seedProvisioning(suffix: string) {
    const scaffold = await scaffoldTask(first.db, {
      taskNumber: 9800 + suffix.length,
      taskSlug: `provider-work-${suffix}`,
    });
    const slack = await seedSlackIntegration(first.db, scaffold, {
      integration: { externalWorkspaceId: `T_${suffix}` },
    });
    await updateTaskPolicy(first.db, scaffold.taskId, {
      deliveryCode: "not_required",
    });
    const channel = `C${suffix.toUpperCase()}`;
    const ref = await seedSlackTaskChannel(first.db, scaffold, {
      channel,
      ts: "1700000000.000001",
    });
    const document = await mcpCreateDocument(
      first.db,
      buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
      {
        title: `Provider work ${suffix}`,
        kind: "canvas",
        body: "## Goal\n\nShip.",
        rationale: "Seed the provider work race.",
      },
    );
    await runCanvasSyncDrainLane(first.db);
    await requestCanvasSync(first.db, [
      { projectId: scaffold.projectId, documentId: document.id, access: false },
    ]);
    const bindingId = ownedBindingId(document.id, 1);
    await first.db
      .update(slackCanvasBindingState)
      .set({
        refId: ref.id,
      })
      .where(eq(slackCanvasBindingState.bindingId, bindingId));
    return { scaffold, slack, document, bindingId, ref };
  }

  function deps(client: SlackClient) {
    return {
      now: () => new Date(Date.now() + 120_000),
      clientFactory: () => client,
      postMessage: () =>
        Promise.resolve({ status: "posted" as const, ts: "1.1", mentionScope: "none" as const }),
    };
  }

  it("claims exactly one work row even with nested-loop candidate rescans", async () => {
    const seeded = [];
    for (const suffix of ["batch-one", "batch-two", "batch-three"])
      seeded.push(await seedProvisioning(suffix));
    await first.query("SET enable_hashjoin = off");
    await first.query("SET enable_mergejoin = off");
    await first.query("SET enable_material = off");
    const claimedIds: string[] = [];
    const claimedDocuments: string[] = [];
    for (let index = 0; index < seeded.length; index++) {
      const claimed = (
        await claimDueBindingWorkWithDocument(first.db, {
          token: `one-work-claim-${index}`,
          workKinds: ["reconcile"],
          now: new Date(Date.now() + 120_000),
          debounceMs: 2_000,
          maxWaitMs: 10_000,
          excludeWorkIds: claimedIds,
          excludeDocumentIds: claimedDocuments,
        })
      )?.work;
      expect(claimed).not.toBeNull();
      if (!claimed) throw new Error("expected one claim");
      claimedIds.push(claimed.id);
      const owner = seeded.find((row) => row.bindingId === claimed.bindingId);
      if (!owner) throw new Error("claimed an unexpected document");
      claimedDocuments.push(owner.document.id);
      const leased = await first.db
        .select()
        .from(documentBindingWork)
        .where(isNotNull(documentBindingWork.leaseToken));
      expect(new Set(leased.map((row) => row.id))).toEqual(new Set(claimedIds));
    }
  }, 180_000);

  it("lets only one of two workers claim and complete one work row", async () => {
    await seedProvisioning("single");
    const entered = barrier();
    const release = barrier();
    const client = createFakeSlackClient({ canvasId: "F_SINGLE" });
    const create = client.canvasesCreate.bind(client);
    client.canvasesCreate = async (input) => {
      entered.release();
      await release.wait;
      return create(input);
    };

    const winner = runCanvasMirrorLanes(first.db, deps(client));
    await entered.wait;
    const loser = runCanvasMirrorLanes(second.db, deps(client));
    await env.assertNotBlocked(second);
    await expect(loser).resolves.toEqual({ processed: 0 });
    expect(client.callsTo("canvases.create")).toHaveLength(0);

    release.release();
    await expect(winner).resolves.toEqual({ processed: 1 });
    expect(client.callsTo("canvases.create")).toHaveLength(1);
    const [receipts] = await first.db
      .select({ value: count() })
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.operation, "create"));
    expect(receipts?.value).toBe(1);
  }, 180_000);

  it("does not let a stale reconcile completion clear cleanup work after retirement", async () => {
    const seeded = await seedProvisioning("retire");
    const entered = barrier();
    const release = barrier();
    const client = createFakeSlackClient({ canvasId: "F_RETIRE_RACE" });
    // The pass reads the Canvas back after it records the create, so the
    // binding has its Canvas entity by the time the pass stalls.
    const download = client.canvasesDownloadHtml.bind(client);
    client.canvasesDownloadHtml = async (input) => {
      entered.release();
      await release.wait;
      return download(input);
    };

    const stale = runCanvasMirrorLanes(first.db, deps(client));
    await entered.wait;
    await expect(
      retireBinding(second.db, {
        projectId: seeded.scaffold.projectId,
        bindingId: seeded.bindingId,
        failureCode: "integration_rotated",
      }),
    ).resolves.toBe(true);
    await markBindingWork(second.db, {
      projectId: seeded.scaffold.projectId,
      bindingId: seeded.bindingId,
      workKind: "cleanup",
      targetVersion: seeded.document.version,
    });

    release.release();
    await stale;
    expect((await readCanvasBindingRow(first.db, seeded.bindingId))?.binding.state).toBe(
      "retiring",
    );
    expect(await readCanvasWorkRow(first.db, seeded.bindingId, "cleanup")).toMatchObject({
      workKind: "cleanup",
      targetVersion: seeded.document.version,
    });
  }, 180_000);

  it("parks unavailable work and resumes the same binding after reinstall", async () => {
    const seeded = await seedProvisioning("rotation");
    await seedActiveCanvasBinding(first.db, {
      accountId: seeded.scaffold.accountId,
      projectId: seeded.scaffold.projectId,
      bindingId: seeded.bindingId,
      documentId: seeded.document.id,
      documentRevisionId: seeded.document.revision.id,
      accountIntegrationId: seeded.slack.integration.id,
      projectIntegrationId: seeded.slack.binding.id,
      providerScopeId: seeded.slack.providerScopeId,
      externalId: "F_OLD_ROTATION",
      refId: seeded.ref.id,
      principal: { kind: "channel", id: "CROTATION" },
      bindingState: "live",
      seedGrant: false,
    });
    await first.db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
      .where(eq(accountIntegrations.id, seeded.slack.integration.id));
    await requestCanvasSync(first.db, [
      { projectId: seeded.scaffold.projectId, documentId: seeded.document.id, access: false },
    ]);

    const client = createFakeSlackClient();
    for (let index = 0; index < 3; index += 1) {
      await runCanvasMirrorLanes(first.db, {
        ...deps(client),
        now: () => new Date(Date.now() + (index + 1) * 60 * 60_000),
      });
    }
    expect(client.calls).toEqual([]);
    expect(await readCanvasBindingRow(first.db, seeded.bindingId)).toMatchObject({
      binding: { state: "live" },
      state: { mirrorStatus: "cleanup_unavailable" },
    });

    await first.db
      .update(accountIntegrations)
      .set({ disabledAt: null, disabledReason: null })
      .where(eq(accountIntegrations.id, seeded.slack.integration.id));
    for (let index = 0; index < 30; index += 1) {
      await runCanvasMirrorLanes(first.db, {
        ...deps(client),
        now: () => new Date(Date.now() + (index + 4) * 60 * 60_000),
      });
    }

    const resumed = await readCanvasBindingRow(first.db, seeded.bindingId);
    expect(resumed?.binding.state).toBe("live");
    expect(resumed?.state?.mirrorStatus).not.toBe("cleanup_unavailable");
    expect(client.callsTo("canvases.download").length).toBeGreaterThan(0);
    expect(client.callsTo("canvases.delete")).toHaveLength(0);
    expect(client.callsTo("canvases.create")).toHaveLength(0);
  }, 180_000);

  it("lets a lease successor join a ready create while the stale owner cannot dispatch", async () => {
    const seeded = await seedProvisioning("takeover");
    const work = await readCanvasWorkRow(first.db, seeded.bindingId);
    if (!work) throw new Error("missing reconcile work");
    await first.db
      .update(documentBindingWork)
      .set({ leaseToken: "worker-a", leaseExpiresAt: new Date("2000-01-01T00:00:00Z") })
      .where(eq(documentBindingWork.id, work.id));
    await seedPendingCreateOp(first.db, {
      accountId: seeded.scaffold.accountId,
      projectId: seeded.scaffold.projectId,
      bindingId: seeded.bindingId,
      generation: 1,
      accountIntegrationId: seeded.slack.integration.id,
      projectIntegrationId: seeded.slack.binding.id,
      providerScopeId: seeded.slack.providerScopeId,
      integrationEntityId: null,
      preparedPayload: { title: canvasTitleText(seeded.document.title) },
    });
    const [ready] = await readSystemOps(first.db, {
      projectId: seeded.scaffold.projectId,
      bindingId: seeded.bindingId,
      generation: 1,
    });
    if (!ready) throw new Error("missing ready create");

    const client: FakeSlackClient = createFakeSlackClient({ canvasId: "F_TAKEOVER" });
    await expect(runCanvasMirrorLanes(second.db, deps(client))).resolves.toEqual({ processed: 1 });
    expect(client.callsTo("canvases.create")).toHaveLength(1);
    expect(
      await first.db
        .select()
        .from(integrationActionReceipts)
        .where(
          and(
            eq(integrationActionReceipts.documentBindingId, seeded.bindingId),
            eq(integrationActionReceipts.operation, "create"),
          ),
        ),
    ).toHaveLength(1);
    expect(
      await first.db
        .select()
        .from(integrationActionReceiptSteps)
        .where(eq(integrationActionReceiptSteps.receiptId, ready.receipt.id)),
    ).toMatchObject([{ state: "confirmed" }]);

    await expect(
      first.db.transaction((tx) =>
        dispatchSystemOp(
          tx,
          { workId: work.id, token: "worker-a" },
          {
            op: ready,
            providerTargetId: null,
            providerPayload: {},
          },
        ),
      ),
    ).rejects.toThrow(BindingWorkLeaseLostError);
    expect(client.callsTo("canvases.create")).toHaveLength(1);
  }, 180_000);
});
