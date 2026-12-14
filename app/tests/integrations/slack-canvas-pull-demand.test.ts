import { slackExternalCall } from "@/server/integrations/slack/external-work";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import {
  createFakeSlackClient,
  fakeCanvasFileInfo,
  fakeNonCanvasFileInfo,
  fakeCanvasPermalink,
} from "../helpers/fake-slack";
import {
  createSlackCanvasImportSource,
  createSlackCoreHarness,
  signedSlackCoreRequest,
  slackCoreMessage,
  SLACK_CORE,
} from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  canvasImportRequests,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  projectLoopRevisions,
  providerScopes,
  taskChannels,
  taskSubscriptions,
  documentBindings,
  documents,
  integrationEntities,
  slackCanvasBindingState,
} from "@/server/db/schema";
import { mcpCreateDocument } from "@/server/engine/documents";
import {
  attachDirectHumanDocumentRefsInTransaction,
  prepareNormalDirectHumanDocumentRefsInTransaction,
} from "@/server/engine/document-ref-ingress";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { armCanvasImportsInTransaction } from "@/server/integrations/slack/canvas-import";
import { requestCanvasPulls } from "@/server/integrations/slack/canvas-pull-demand";
import {
  slackRoutingPayloadSchema,
  slackCoordinatesSchema,
} from "@/server/integrations/slack/routing-types";
import {
  CANVAS_PULL_MAX_FAILURE_RETRIES,
  canvasPullRetryDelayMs,
} from "@/server/integrations/slack/canvas-round-trip-service";
import type { ProviderDocumentResult } from "@/server/integrations/provider-registry";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, scaffoldTaskView } from "../helpers/fixtures";
import {
  seedExternalIdentity,
  seedSlackTaskChannel,
  seedSlackAccountIntegration,
  seedSlackIntegration,
} from "../helpers/slack";
import {
  readCanvasBindingRow,
  seedActiveCanvasBinding,
  seedProviderScope,
} from "../helpers/provider";
import {
  runCanvasImportLane,
  runCanvasPullLane,
  runCanvasSyncDrainLane,
} from "../helpers/canvas-due-work";

import { must } from "../helpers/assert";
import { loadSlackAccountIntegration } from "@/server/integrations/slack/provider-storage";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { handleSlackEventsRequest, SlackDedupeStore } from "@/server/integrations/slack/ingress";
import { materializeChannelRebind } from "@/server/integrations/outbound/channel-rebind";
import {
  freezeSlackCanvasSourceAuthority,
  readSlackCanvasChannelAuthority,
} from "@/server/integrations/slack/canvas-authority";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  try {
    for (const dispose of sourceCleanups.splice(0)) dispose();
  } finally {
    await destroyTestDatabase(pglite);
  }
});

const CANVAS = "FPULLDEMAND1";
const CHANNEL = "CCANVAS";
const ROOT_TS = "1.2";

/** A task-owned `canvas` document with a live editable binding and no pull due. */
const sourceCleanups: (() => void)[] = [];
async function fixture(canonicalImport = false) {
  const event = slackCoreMessage({ channel: CHANNEL, ts: ROOT_TS });
  const threadMessages = [event];
  const core = canonicalImport
    ? await createSlackCanvasImportSource(db, {
        event,
        fake: {
          members: { [CHANNEL]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] },
          replies: { [`${CHANNEL}:${ROOT_TS}`]: threadMessages },
        },
      })
    : null;
  if (core)
    sourceCleanups.push(() => {
      core.dispose();
    });
  const s = core ? await scaffoldTaskView(db, core.scaffold, core.task.id) : await scaffoldTask(db);
  const context = core
    ? await loadSlackBindingContext(db, {
        bindingId: core.sourceAuthority.installation.projectIntegrationId,
        projectId: s.projectId,
      })
    : null;
  if (core && !context) throw new Error("canonical Canvas source binding missing");
  const coordinates = core
    ? slackCoordinatesSchema.parse(core.sourceAuthority.channel.coordinates)
    : null;
  if (core && context) {
    expect(core.sourceAuthority.channel.taskId).toBe(s.taskId);
    expect(coordinates).toMatchObject({
      installationId: context.integration.id,
      channel: CHANNEL,
      thread_ts: ROOT_TS,
    });
  }
  const slack = context
    ? {
        integration: context.integration,
        binding: context.binding,
        providerScopeId: await seedProviderScope(db, context.integration),
      }
    : await seedSlackIntegration(db, s);
  await updateTaskPolicy(db, s.taskId, {
    ...(core ? {} : { integrationId: slack.binding.id }),
    deliveryCode: "not_required",
  });
  const ref = core
    ? null
    : await seedSlackTaskChannel(db, s, {
        channel: CHANNEL,
        ts: ROOT_TS,
      });
  const document = await mcpCreateDocument(
    db,
    buildMcpSession(s, "coordinator", { taskDeliveryCode: "not_required" }),
    { title: "Canvas", kind: "canvas", body: "Hello", rationale: "Seed pull demand." },
  );
  let historicalBindingId: string | undefined;
  if (core) {
    // Only the genuine source mode exercises fresh production provisioning.
    await runCanvasSyncDrainLane(db);
  } else {
    // Setup-only existing storage for lower-level scheduling, not current source admission.
    const [historical] = await db
      .insert(documentBindings)
      .values({
        id: `historical_pull_binding_${ulid()}`,
        accountId: s.accountId,
        projectId: s.projectId,
        documentId: document.id,
        accountIntegrationId: slack.integration.id,
        projectIntegrationId: slack.binding.id,
        providerScopeId: slack.providerScopeId,
        integrationEntityId: null,
        origin: "owned",
        state: "provisioning",
        desiredDocumentRevisionId: document.revision.id,
        appliedDocumentRevisionId: null,
        lifecycleRevision: slack.integration.lifecycleRevision,
        projectBindingRevision: slack.binding.bindingRevision,
        createdByUserId: s.userId,
        creationProvenance: "historical_pull_demand_fixture",
      })
      .returning();
    if (!historical) throw new Error("historical pull binding insert failed");
    historicalBindingId = historical.id;
    expect(historical.documentId).toBe(document.id);
  }
  const ownedRows = await db
    .select()
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.documentId, document.id),
        eq(documentBindings.projectId, s.projectId),
        eq(documentBindings.origin, "owned"),
      ),
    );
  expect(ownedRows).toHaveLength(1);
  const [owned] = ownedRows;
  if (!owned) throw new Error("missing binding");
  if (!core) expect(owned.id).toBe(historicalBindingId);
  expect(owned).toMatchObject({
    accountId: s.accountId,
    documentId: document.id,
    accountIntegrationId: slack.integration.id,
    projectIntegrationId: slack.binding.id,
    providerScopeId: slack.providerScopeId,
    lifecycleRevision: slack.integration.lifecycleRevision,
    projectBindingRevision: slack.binding.bindingRevision,
    desiredDocumentRevisionId: document.revision.id,
    appliedDocumentRevisionId: null,
    integrationEntityId: null,
    state: "provisioning",
    creationProvenance: core ? "slack_canvas_mirror" : "historical_pull_demand_fixture",
  });
  if (core) {
    const provisioned = await readCanvasBindingRow(db, owned.id);
    if (!provisioned?.state) throw new Error("canonical Canvas binding state missing");
    expect(provisioned.state).toMatchObject({
      bindingId: owned.id,
      projectId: s.projectId,
      generation: 1,
      mirrorStatus: "provisioning",
    });
  }
  await seedActiveCanvasBinding(db, {
    accountId: s.accountId,
    projectId: s.projectId,
    bindingId: owned.id,
    documentId: document.id,
    documentRevisionId: document.revision.id,
    accountIntegrationId: slack.integration.id,
    projectIntegrationId: slack.binding.id,
    providerScopeId: slack.providerScopeId,
    externalId: CANVAS,
    refId: ref?.id ?? null,
    principal: { kind: "channel", id: CHANNEL },
    bindingState: "live",
    conversionPhase: "editable",
    seedGrant: false,
  });
  await db
    .update(documentBindings)
    .set({ nextPullAt: null })
    .where(eq(documentBindings.id, owned.id));
  const [active] = await db
    .select({
      binding: documentBindings,
      state: slackCanvasBindingState,
      entity: integrationEntities,
    })
    .from(documentBindings)
    .innerJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .innerJoin(
      integrationEntities,
      eq(integrationEntities.id, documentBindings.integrationEntityId),
    )
    .where(eq(documentBindings.id, owned.id));
  if (!active) throw new Error("active pull binding/state/entity missing");
  expect(active.binding).toMatchObject({
    id: owned.id,
    accountId: s.accountId,
    projectId: s.projectId,
    documentId: document.id,
    accountIntegrationId: slack.integration.id,
    projectIntegrationId: slack.binding.id,
    providerScopeId: slack.providerScopeId,
    lifecycleRevision: slack.integration.lifecycleRevision,
    projectBindingRevision: slack.binding.bindingRevision,
    desiredDocumentRevisionId: document.revision.id,
    appliedDocumentRevisionId: document.revision.id,
    integrationEntityId: active.entity.id,
    origin: "owned",
    state: "live",
    nextPullAt: null,
  });
  expect(active.state).toMatchObject({
    bindingId: owned.id,
    projectId: s.projectId,
    generation: 1,
    mirrorStatus: "active",
    conversionPhase: "editable",
  });
  expect(active.entity).toMatchObject({
    accountId: s.accountId,
    accountIntegrationId: slack.integration.id,
    providerScopeId: slack.providerScopeId,
    externalId: CANVAS,
    entityKind: "document",
    availability: "available",
  });
  return {
    s,
    slack,
    ref,
    document,
    bindingId: active.binding.id,
    core,
    coordinates,
    threadMessages,
  };
}

async function binding(id: string) {
  const [row] = await db.select().from(documentBindings).where(eq(documentBindings.id, id));
  if (!row) throw new Error("missing binding");
  return row;
}

function canvasRead(markdown: string, fingerprint: string) {
  return ({
    scope,
    entity,
  }: Pick<ProviderDocumentResult, "scope" | "entity">): Promise<ProviderDocumentResult> =>
    Promise.resolve({
      scope,
      entity,
      providerActorExternalId: "U1",
      providerRevisionToken: fingerprint,
      attribution: "untrusted_provider_data",
      data: {
        title: "Canvas",
        markdown,
        exactFingerprint: fingerprint,
        semanticFingerprint: `semantic-${fingerprint}`,
        blocks: [{ id: "p", tag: "p", markdown }],
        losses: [],
        unresolvedContainers: false,
      },
    } satisfies ProviderDocumentResult);
}

const later = () => new Date(Date.now() + 1_000);

describe("canvas pull scheduling", () => {
  it("pull readDocument costs one healthy admission with no ledger writes or locks", async () => {
    const f = await fixture();
    const captured = must(
      await loadSlackAccountIntegration(db, f.slack.integration.id),
      "installation missing",
    );
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    let calls = 0;
    try {
      await counter.run(
        {
          key: JSON.stringify([
            captured.accountId,
            "slack",
            `integration:${captured.id}`,
            "slack_canvas_sync:readDocument",
            `slack:${captured.id}`,
          ]),
          lease: `pull:${captured.accessRevision}`,
        },
        () =>
          slackExternalCall(
            db,
            captured,
            "slack_canvas_sync",
            "readDocument",
            () => {
              calls++;
              return Promise.resolve("read");
            },
            { workKind: "document_bindings", workId: f.bindingId, leaseToken: "pull-count" },
          ),
      );
      expect(calls).toBe(1);
      expect(counter.counts()).toMatchObject({
        statements: 1,
        reads: 1,
        writes: 0,
        locks: 0,
        transactions: 0,
        savepoints: 0,
      });
    } finally {
      restore();
    }
  });

  it("retries a failed pull with doubling delays and stops after the cap", () => {
    expect([1, 2, 3, 4, 5].map(canvasPullRetryDelayMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000,
    ]);
    expect(canvasPullRetryDelayMs(CANVAS_PULL_MAX_FAILURE_RETRIES + 1)).toBeNull();
    expect(canvasPullRetryDelayMs(0)).toBeNull();
  });

  it("a successful pull schedules no next pull", async () => {
    const f = await fixture();
    await db
      .update(documentBindings)
      .set({ nextPullAt: new Date(0) })
      .where(eq(documentBindings.id, f.bindingId));
    const { processed } = await runCanvasPullLane(db, later(), {
      readDocument: canvasRead("Hello", "first"),
    });
    expect(processed).toBe(1);
    expect(await binding(f.bindingId)).toMatchObject({
      pullLeaseToken: null,
      nextPullAt: null,
      pullFailureCount: 0,
    });
  });

  it("a failed pull backs off by its failure count, then waits for demand", async () => {
    const f = await fixture();
    const fail = () => Promise.reject(new Error("slack down"));
    await db
      .update(documentBindings)
      .set({ nextPullAt: new Date(0), pullFailureCount: 2 })
      .where(eq(documentBindings.id, f.bindingId));
    const before = Date.now();
    await runCanvasPullLane(db, later(), { readDocument: fail });
    const retried = await binding(f.bindingId);
    expect(retried.pullFailureCount).toBe(3);
    const delay = (retried.nextPullAt?.getTime() ?? 0) - before;
    expect(delay).toBeGreaterThanOrEqual(120_000 - 5_000);
    expect(delay).toBeLessThanOrEqual(120_000 + 5_000);

    await db
      .update(documentBindings)
      .set({ nextPullAt: new Date(0), pullFailureCount: CANVAS_PULL_MAX_FAILURE_RETRIES })
      .where(eq(documentBindings.id, f.bindingId));
    await runCanvasPullLane(db, later(), { readDocument: fail });
    expect(await binding(f.bindingId)).toMatchObject({
      nextPullAt: null,
      pullFailureCount: CANVAS_PULL_MAX_FAILURE_RETRIES + 1,
    });
  });
});

describe("requestCanvasPulls", () => {
  it("arms the live bindings of named documents and leaves other bindings alone", async () => {
    const f = await fixture();
    await requestCanvasPulls(db, { documentIds: ["document_unrelated"] });
    expect((await binding(f.bindingId)).nextPullAt).toBeNull();

    await db
      .update(documentBindings)
      .set({ state: "retiring" })
      .where(eq(documentBindings.id, f.bindingId));
    await requestCanvasPulls(db, { documentIds: [f.document.id] });
    expect((await binding(f.bindingId)).nextPullAt).toBeNull();

    await db
      .update(documentBindings)
      .set({ state: "live" })
      .where(eq(documentBindings.id, f.bindingId));
    await requestCanvasPulls(db, { documentIds: [f.document.id] });
    expect((await binding(f.bindingId)).nextPullAt?.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("arms a task's owned documents after its transaction commits, never on rollback", async () => {
    const f = await fixture();
    await expect(
      db.transaction(async (tx) => {
        await requestCanvasPulls(tx, { taskId: f.s.taskId });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect((await binding(f.bindingId)).nextPullAt).toBeNull();

    await db.transaction(async (tx) => {
      await requestCanvasPulls(tx, { taskId: f.s.taskId });
      // The producer's transaction takes no binding row lock or write.
      const [row] = await tx
        .select({ nextPullAt: documentBindings.nextPullAt })
        .from(documentBindings)
        .where(eq(documentBindings.id, f.bindingId));
      expect(row?.nextPullAt).toBeNull();
    });
    expect((await binding(f.bindingId)).nextPullAt).not.toBeNull();
  });

  it("a human document mention arms its Canvas", async () => {
    const f = await fixture();
    await db.transaction(async (tx) => {
      const refsInput = {
        kind: "direct_human_message",
        normalizedText: f.document.resultRef,
        selectedDocumentRefs: [f.document.resultRef],
        urlPolicy: null,
        userId: f.s.userId,
        taskId: f.s.taskId,
        unresolvable: "throw",
      } satisfies Parameters<typeof prepareNormalDirectHumanDocumentRefsInTransaction>[1];
      const prepared = await prepareNormalDirectHumanDocumentRefsInTransaction(tx, refsInput);
      await attachDirectHumanDocumentRefsInTransaction(tx, {
        ...refsInput,
        prepared,
        emitted: new EmittedSystemInputs(),
      });
    });
    expect((await binding(f.bindingId)).nextPullAt).not.toBeNull();
  });

  it("a Slack link to a bound Canvas arms its pull", async () => {
    const f = await fixture(true);
    const context = await loadSlackBindingContext(db, {
      bindingId: f.slack.binding.id,
      projectId: f.s.projectId,
    });
    if (!context) throw new Error("missing binding context");
    if (!f.core) throw new Error("canonical import source fixture missing");
    if (!f.coordinates) throw new Error("canonical import source coordinates missing");
    const core = f.core;
    const coordinates = f.coordinates;
    const armLink = async (canvasId: string, messageTs: string) => {
      const text = `import <${fakeCanvasPermalink(canvasId, core.installation.externalWorkspaceId)}|the canvas>`;
      f.threadMessages.push(
        slackCoreMessage({
          type: "message",
          channel_type: "channel",
          channel: coordinates.channel,
          thread_ts: coordinates.thread_ts ?? messageTs,
          ts: messageTs,
          text,
        }),
      );
      const sourceAuthority = await core.messageSource(core.task.id, messageTs, text);
      await db.transaction((tx) =>
        armCanvasImportsInTransaction(tx, {
          context,
          hostTaskId: sourceAuthority.channel.taskId,
          requestedByUserId: sourceAuthority.userId,
          requesterExternalUserId: sourceAuthority.externalUserId,
          sourceRefId: null,
          sourceAuthority,
          channelId: coordinates.channel,
          messageTs,
          threadTs: coordinates.thread_ts ?? messageTs,
          refs: [{ canvasId, teamProven: true }],
        }),
      );
    };
    await armLink("FOTHERCANVAS", "2.3");
    expect((await binding(f.bindingId)).nextPullAt).toBeNull();
    await armLink(CANVAS, "2.4");
    expect((await binding(f.bindingId)).nextPullAt).not.toBeNull();
  });

  it("demand during an in-flight pull survives its completion and reads the edit", async () => {
    const f = await fixture();
    await db
      .update(documentBindings)
      .set({ nextPullAt: new Date(0) })
      .where(eq(documentBindings.id, f.bindingId));
    const first = canvasRead("Hello", "first");
    await runCanvasPullLane(db, later(), {
      readDocument: async (input) => {
        const read = await first(input);
        // A person edits the Canvas and mentions it after this download.
        await requestCanvasPulls(db, { documentIds: [f.document.id] });
        return read;
      },
    });
    const settled = await binding(f.bindingId);
    expect(settled.pullLeaseToken).toBeNull();
    expect(settled.nextPullAt).not.toBeNull();

    const { processed } = await runCanvasPullLane(db, later(), {
      readDocument: canvasRead("Edited in Slack", "second"),
    });
    expect(processed).toBe(1);
    const [document] = await db.select().from(documents).where(eq(documents.id, f.document.id));
    expect(document?.body).toContain("Edited in Slack");
    expect((await binding(f.bindingId)).nextPullAt).toBeNull();
  });
});

describe("canonical Canvas import installation replacement", () => {
  it.each(["failed", "pending", "done"] as const)(
    "refreshes the entire failed source snapshot, retaining a %s request's exact dedup identity",
    async (state) => {
      const canvasId = "F0REARMA1";
      const workspaceA = "T0REARM01";
      const workspaceB = "T0REARM02";
      const channelB = "CREARMB";
      const rootB = "1800000001.000100";
      const messageB = "1800000001.000200";
      const humanB = "UREARMHUMAN";
      const botB = "UREARMBOT";
      const secretB = "rearm-B-signing-secret";
      const initial = slackCoreMessage({
        text: `<@${SLACK_CORE.botUserId}> import <${fakeCanvasPermalink(canvasId, workspaceA)}|canvas>`,
      });
      const core = await createSlackCoreHarness(db, {
        workspaceId: workspaceA,
        fake: {
          replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [initial] },
          canvasFiles: {
            [canvasId]:
              state === "failed"
                ? fakeNonCanvasFileInfo(canvasId)
                : fakeCanvasFileInfo(canvasId, {
                    ownerUserId: SLACK_CORE.humanUserId,
                    teamId: workspaceA,
                  }),
          },
        },
      });
      sourceCleanups.push(() => {
        core.dispose();
      });
      const installationB = await seedSlackAccountIntegration(db, core.scaffold, {
        externalWorkspaceId: workspaceB,
        appId: "AREARMB",
        botUserId: botB,
        signingSecret: secretB,
        defaultProjectId: null,
      });
      const grantB = await core.directory.grantProjectAccess({
        accountIntegrationId: installationB.id,
        projectId: core.scaffold.projectId,
        accessRevision: installationB.accessRevision,
        binding: { runtimeId: core.runtimeId, workflowId: core.scaffold.workflowId },
      });
      const currentB = must(await loadSlackAccountIntegration(db, installationB.id), "B missing");
      const bindingB = must(grantB.bindingId, "B project binding missing");
      expect(currentB.id).not.toBe(core.installation.id);
      expect(bindingB).not.toBe(core.binding.bindingId);
      await seedExternalIdentity(db, core.scaffold, {
        externalUserId: humanB,
        workspaceId: workspaceB,
      });
      const reply = slackCoreMessage({
        type: "message",
        channel_type: "channel",
        channel: channelB,
        thread_ts: rootB,
        ts: messageB,
        user: humanB,
        text: `import <${fakeCanvasPermalink(canvasId, workspaceB)}|canvas>`,
      });
      // The literal B destination references this existing human-owned Slack thread.
      const root = slackCoreMessage({
        type: "message",
        channel_type: "channel",
        channel: channelB,
        ts: rootB,
        user: humanB,
        text: "Replacement installation thread",
      });
      const fakeB = createFakeSlackClient({
        authTest: { team_id: workspaceB, user_id: botB },
        users: { [humanB]: { id: humanB, team_id: workspaceB, deleted: false, is_bot: false } },
        members: { [channelB]: [humanB, botB] },
        replies: { [`${channelB}:${rootB}`]: [root, reply] },
        canvasFiles: {
          [canvasId]: fakeCanvasFileInfo(canvasId, { ownerUserId: humanB, teamId: workspaceB }),
        },
      });
      const byInstallation = (installation: { id: string; accountIntegrationId?: string }) =>
        (installation.accountIntegrationId ?? installation.id) === installationB.id
          ? fakeB
          : core.client;
      setSlackRoutingClientFactory(byInstallation);
      const loop = await core.seedLoop("mention");
      const [revision] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, must(loop.currentRevisionId, "seed head missing")));
      const config = must(revision, "seed revision missing").config;
      if (config.action !== "create") throw new Error("create loop required");
      const { action, trigger, ...createConfig } = config;
      await core.loops.publish({
        loopId: loop.id,
        name: loop.name,
        action,
        runAsUserId: core.scaffold.userId,
        workflowId: core.scaffold.workflowId,
        runtimeId: core.runtimeId,
        trigger: {
          provider: "slack",
          eventTypes: ["slack.mention"],
          authorityConfig: { connectionId: core.installation.id },
          filter: trigger.filter,
          conditions: trigger.conditions,
        },
        config: {
          ...createConfig,
          channels: [
            { triggerOrigin: true, result: true },
            {
              provider: "slack",
              kind: "thread",
              triggerOrigin: false,
              result: false,
              destination: {
                installationId: installationB.id,
                channel: channelB,
                thread_ts: rootB,
              },
            },
          ],
        },
      });
      expect((await core.receive(initial)).status).toBe(200);
      await core.inboxPass();
      const host = must((await core.createdTasks())[0], "canonical host missing");
      const channels = await db.select().from(taskChannels).where(eq(taskChannels.taskId, host.id));
      const sourceA = must(
        channels.find((row) => row.coordinates.installationId === core.installation.id),
        "materialized A channel missing",
      );
      const sourceB = must(
        channels.find((row) => row.coordinates.installationId === currentB.id),
        "materialized B channel missing",
      );
      expect(sourceB.status).toBe("active");
      const continuations = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.channelId, sourceB.id));
      expect(continuations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId: host.id,
            purpose: "continuation",
            triggerConnectionKey: currentB.id,
          }),
        ]),
      );
      const requests = () =>
        db.select().from(canvasImportRequests).where(eq(canvasImportRequests.hostTaskId, host.id));
      expect(await requests()).toHaveLength(1);
      if (state !== "pending") await runCanvasImportLane(db, { clientFactory: byInstallation });
      const original = must((await requests())[0], "original request missing");
      expect(original).toMatchObject({
        state,
        accountIntegrationId: core.installation.id,
        projectIntegrationId: core.binding.bindingId,
        externalWorkspaceId: workspaceA,
      });
      expect(original.sourceAuthority).toMatchObject({
        channel: { id: sourceA.id, taskId: host.id },
        installation: {
          accountIntegrationId: core.installation.id,
          projectIntegrationId: core.binding.bindingId,
          externalWorkspaceId: workspaceA,
        },
      });
      if (state === "failed") expect(original.failureCode).toBe("not_a_canvas");
      if (state === "done") expect(original.outcome).toBe("imported");
      const notices = async () =>
        (await db.select().from(integrationOutbox))
          .filter((row) => row.op === "post" && row.payload.notice?.kind === "slack.canvas_import")
          .map(({ id, payload, channelId, idempotencyKey }) => ({
            id,
            payload,
            channelId,
            idempotencyKey,
          }));
      const originalNotices = await notices();
      expect(originalNotices).toHaveLength(state === "failed" ? 1 : 0);

      await core.directory.revokeProjectAccess({
        accountIntegrationId: core.installation.id,
        projectId: core.scaffold.projectId,
        accessRevision: core.installation.accessRevision,
      });
      await materializeChannelRebind(db, must(core.binding.bindingId, "A binding missing"));
      expect(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, sourceA.id)))[0]?.status,
      ).toBe("closed");
      expect(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, sourceB.id)))[0]?.status,
      ).toBe("active");
      const originalDocuments = await db.select().from(documents);
      const originalBindings = await db.select().from(documentBindings);
      const after: (() => void | Promise<void>)[] = [];
      expect(
        (
          await handleSlackEventsRequest(
            signedSlackCoreRequest(
              currentB.id,
              {
                type: "event_callback",
                team_id: workspaceB,
                api_app_id: "AREARMB",
                event_id: ulid(),
                event: reply,
              },
              { signingSecret: secretB },
            ),
            currentB.id,
            {
              db,
              after: (work) => {
                after.push(work);
              },
              dedupe: new SlackDedupeStore(),
              pressClientFactory: byInstallation,
            },
          )
        ).status,
      ).toBe(200);
      for (const work of after) await work();
      await core.inboxPass();
      const admissions = await db
        .select({ inbox: integrationInbox, delivery: integrationInboxDeliveries })
        .from(integrationInbox)
        .innerJoin(
          integrationInboxDeliveries,
          eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
        )
        .where(eq(integrationInbox.connectionKey, currentB.id));
      const admitted = must(
        admissions.find(
          ({ inbox }) => slackRoutingPayloadSchema.parse(inbox.payload).ts === messageB,
        ),
        "new B delivery missing",
      );
      expect(admitted.delivery).toMatchObject({
        status: "settled",
        decision: "followup",
        taskId: host.id,
      });
      expect(admitted.inbox).toMatchObject({
        eventClass: "fresh",
        actor: { providerUserId: humanB, isBot: false, machine: false },
      });
      const authority = must(
        await readSlackCanvasChannelAuthority(db, {
          taskId: host.id,
          channelId: sourceB.id,
          actorUserId: core.scaffold.userId,
        }),
        "live B authority missing",
      );
      const frozen = freezeSlackCanvasSourceAuthority(authority, {
        inboxId: admitted.inbox.id,
        deliveryId: admitted.delivery.id,
        externalUserId: humanB,
      });
      const refreshed = await requests();
      expect(refreshed).toHaveLength(1);
      if (state !== "failed") {
        expect(refreshed[0]).toEqual(original);
        expect(await db.select().from(documents)).toEqual(originalDocuments);
        expect(await db.select().from(documentBindings)).toEqual(originalBindings);
      } else {
        expect(refreshed[0]).toMatchObject({
          id: original.id,
          state: "pending",
          attempts: 0,
          outcome: null,
          failureCode: null,
          leaseToken: null,
          leaseExpiresAt: null,
          documentId: null,
          bindingId: null,
          accountIntegrationId: currentB.id,
          projectIntegrationId: bindingB,
          externalWorkspaceId: workspaceB,
          sourceAuthority: frozen,
          requestedByUserId: core.scaffold.userId,
          requesterExternalUserId: humanB,
          channelId: channelB,
          messageTs: messageB,
          threadTs: rootB,
        });
        expect(refreshed[0]?.sourceAuthority?.inboxId).not.toBe(original.sourceAuthority?.inboxId);
        await runCanvasImportLane(db, { clientFactory: byInstallation });
        const imported = must((await requests())[0], "replacement import missing");
        expect(imported).toMatchObject({
          id: original.id,
          state: "done",
          outcome: "imported",
          failureCode: null,
        });
        const [binding] = await db
          .select()
          .from(documentBindings)
          .where(eq(documentBindings.id, must(imported.bindingId, "imported binding missing")));
        expect(binding).toMatchObject({
          accountIntegrationId: currentB.id,
          projectIntegrationId: bindingB,
          documentId: imported.documentId,
        });
        const [entity] = await db
          .select()
          .from(integrationEntities)
          .where(
            eq(
              integrationEntities.id,
              must(binding?.integrationEntityId, "imported entity missing"),
            ),
          );
        expect(entity).toMatchObject({ accountIntegrationId: currentB.id, externalId: canvasId });
        const [scope] = await db
          .select()
          .from(providerScopes)
          .where(eq(providerScopes.id, must(entity?.providerScopeId, "scope missing")));
        expect(scope?.externalScopeId).toBe(workspaceB);
        expect(fakeB.callsTo("files.info").length).toBeGreaterThan(0);
      }
      expect(await notices()).toEqual(originalNotices);
    },
  );
});
