import { runMailboxJobPass } from "../helpers/routing-fixtures";
import type { AppDb } from "@/server/db/client";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { externalFailureCauses } from "@/server/db/schema";
import { rotateSlackInstallationStorage } from "@/server/integrations/slack/provider-storage";
import { disableInstallationForStateFact } from "@/server/integrations/slack/state-facts";
import { taskBotWakes } from "@/server/db/schema";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";

import { isSlackOriginChannelKey } from "@/lib/task-client-projection";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { prepareInboxAdmissionAccount } from "@/server/integrations/routing/admission";
import { prepareDirectoryRoutingMetadata } from "@/server/integrations/routing/metadata-authority";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { setFileStorageForTests } from "@/server/storage";
import * as runtimeCommands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { acceptRuntimeCommandWithProcessEvidence } from "../helpers/runtime-command-lifecycle";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { acceptResultAttempt } from "@/server/engine/results/review";
/** Signed Slack ingress, core admission, delivery and authority contracts. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { formatTaskRef } from "@/lib/unc-ref";
import { createHmac } from "node:crypto";
import {
  createSlackCoreHarness,
  createSlackCoreMention,
  slackCoreMessage,
  createSlackCoreMcpCaller,
  createSlackCoreMcpRawCaller,
  runSlackCoreJobPass,
  signedSlackCoreRequest,
  SLACK_CORE,
} from "../helpers/slack-core";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import {
  agents,
  accountIntegrations,
  accountIntegrationProjects,
  accountIntegrationEntities,
  externalIdentities,
  events,
  integrationDeliveryAttachments,
  integrationChannelContext,
  taskInputMailbox,
  integrationInbox,
  integrationSubjects,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationReceipts,
  members,
  pendingAgentInputs,
  projectIntegrations,
  projectLoopRevisions,
  projectLoops,
  projectWakeBots,
  runtimes,
  slackInstallationSecrets,
  taskAttachments,
  taskChannels,
  taskSubscriptions,
  tasks,
  uploads,
  users,
  workflows,
} from "@/server/db/schema";
import { redeemClaim, resolveHoldClaimLink } from "@/server/integrations/slack/claim";
import {
  loadSlackBindingContext,
  type SlackBindingContext,
} from "@/server/integrations/slack/access";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import {
  SlackApiError,
  asSlackAccountIntegration,
  toSlackMessage,
  flattenSlackBindingContext,
  type IntegrationRow,
  type SlackUser,
} from "@/server/integrations/slack/client";
import { createTestDatabase, destroyTestDatabase as destroyDb } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";
import {
  createFakeSlackClient,
  type FakeSlackClient,
  type FakeSlackOptions,
} from "../helpers/fake-slack";
import {
  slackMessageChangedEvent,
  slackMessageDeletedEvent,
  seedSlackIntegration,
  seedSlackAccountIntegration,
} from "../helpers/slack";
import { flushBackgroundWork } from "@/server/engine/background";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { resolveTaskState } from "@/server/task-state/resolve";
import { planRouting } from "@/server/integrations/routing/processor";

const runtimeConnected = { value: false };
vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return {
    ...currentRuntimeConnectionMock(actual, {
      isRuntimeConnected: vi.fn(() => runtimeConnected.value),
    }),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

/** Offline presence retains a pinned setup task for pre-assignment refusal coverage. */
async function deferredSlackMention(db: TestDb) {
  const event = slackCoreMessage();
  const f = await createSlackCoreHarness(db, {
    fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [event] } },
  });
  await db
    .update(runtimes)
    .set({ status: "disconnected", connectionLeaseAt: null })
    .where(eq(runtimes.id, f.runtimeId));
  await f.receive(event);
  await f.inboxPass();
  const [task] = await f.createdTasks();
  if (!task) throw new Error("deferred task missing");
  expect(task).toMatchObject({ runtimeId: f.runtimeId });
  expect(task.autoStartRequestedAt).toBeInstanceOf(Date);
  const state = await resolveTaskState(db, task.id);
  expect(state?.phase).toBe("setup");
  const [channel] = await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id));
  if (!channel) throw new Error("deferred channel missing");
  return { ...f, task, channel, event };
}

async function connectAndStartDeferred(f: Awaited<ReturnType<typeof deferredSlackMention>>) {
  const { connectTestRuntime } = await import("../helpers/runtime-fixtures");
  const { startRoutedTask } = await import("@/server/engine/routed-task-start");
  await connectTestRuntime(f.db, f.runtimeId);
  expect(await startRoutedTask(f.db, f.task.id)).toBe("started");
  return routedCoordinator(f, f.task.id);
}

const TEAM = "T1";
const CHANNEL = "C_ROOM";
const BOT = "U08BOT001";
const HUMAN = "U08HUMAN01";
const COLLEAGUE = "U08HUMAN02";

async function destroyTestDatabase(pglite: Parameters<typeof destroyDb>[0]) {
  await flushBackgroundWork();
  await destroyDb(pglite);
}

/** Routed creation admits canonical first start without a scheduler pass. */
async function routedCoordinator(f: { db: AppDb; runtimeId: string }, taskId: string) {
  await flushBackgroundWork();
  const [task] = await f.db.select().from(tasks).where(eq(tasks.id, taskId));
  expect(task).toMatchObject({
    runtimeId: f.runtimeId,

    autoStartRequestedAt: null,
  });
  const [coordinator] = await f.db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")));
  if (!coordinator) throw new Error("routed coordinator missing");
  expect(coordinator.runtimeId).toBe(f.runtimeId);
  const admitted = await f.db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.dedupeKey, `task-first-start:routing-start:${taskId}`),
        inArray(events.eventType, ["TaskPlanningStarted", "TaskExecutionStarted"]),
      ),
    );
  expect(admitted).toHaveLength(1);
  return coordinator;
}

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "https://unc.test";
  clearSlackSelfIdentityCache();
  runtimeConnected.value = false;
});

describe("slack core harness acceptance", () => {
  it("rewrites the presentation of an edited follow-up while it is backlogged", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof deferredSlackMention>> | undefined;
    try {
      f = await deferredSlackMention(db);
      const threadTs = SLACK_CORE.rootTs;
      const messageTs = "1800000001.000100";
      const original = slackCoreMessage({
        type: "message",
        ts: messageTs,
        thread_ts: threadTs,
        text: "Original follow-up",
      });
      f.seedRemoteMessage(original);
      await f.receive(original, "PRESENTATION_ORIGINAL");
      await f.inboxPass();
      const taskId = f.task.id;
      const [before] = await db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, taskId));
      if (!before) {
        const rows = await db.select().from(integrationInboxDeliveries);
        throw new Error(
          `missing original mailbox input: ${JSON.stringify(rows.map(({ decision, reason }) => ({ decision, reason })))}`,
        );
      }
      expect(before.presentation).toMatchObject({
        body: "Original follow-up",
        integration: {
          provider: "slack",
          eventType: "slack.thread_reply",
          author: { kind: "member", userId: f.task.createdBy },
          channel: { id: f.channel.id, provider: "slack", kind: "thread" },
        },
      });
      f.seedRemoteMessage({
        ...original,
        text: "Updated follow-up",
        edited: { ts: "1800000002.000100", user: SLACK_CORE.humanUserId },
      });
      await f.receive(
        slackMessageChangedEvent({
          channel: SLACK_CORE.channelId,
          messageTs,
          threadTs,
          revisionTs: "1800000002.000100",
          userId: SLACK_CORE.humanUserId,
          text: "Updated follow-up",
          previousText: "Original follow-up",
        }),
        "PRESENTATION_EDIT",
      );
      await f.inboxPass();
      const [after] = await db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, taskId));
      expect(after?.id).toBe(before.id);
      expect(after?.deliveryId).not.toBe(before.deliveryId);
      expect(after?.payload).toContain("Updated follow-up");
      const presentation = {
        body: "Updated follow-up",
        integration: {
          provider: "slack",
          eventType: "slack.message_edited",
          author: {
            kind: "member",
            userId: f.task.createdBy,
            providerUserId: SLACK_CORE.humanUserId,
          },
          channel: { id: f.channel.id, provider: "slack", kind: "thread" },
        },
      };
      expect(after?.presentation).toEqual(presentation);
      runtimeConnected.value = true;
      await connectAndStartDeferred(f);
      runtimeConnected.value = false;
      await runMailboxJobPass(taskId, db);
      const transcript = await db.select().from(events).where(eq(events.taskId, taskId));
      const correction = transcript.find(
        (event) =>
          event.payload.type === "SystemInput" &&
          event.payload.integration?.eventType === "slack.message_edited",
      );
      expect(correction?.payload).toMatchObject({ type: "SystemInput", ...presentation });
    } finally {
      runtimeConnected.value = false;
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("clears blocked outbox episodes and re-arms their rows atomically on Slack rotation", async () => {
    const { db, pglite } = await createTestDatabase();
    let dispose: (() => void) | undefined;
    try {
      const f = await createSlackCoreHarness(db);
      dispose = () => {
        f.dispose();
      };
      const integration = f.installation;
      const [channel] = await db
        .insert(taskChannels)
        .values({
          taskId: f.scaffold.taskId,
          provider: "slack",
          kind: "channel",
          logicalKey: "rotation-test",
          coordinates: { installationId: integration.id, channel: "CROTATE" },
        })
        .returning();
      if (!channel) throw new Error("Expected rotation test channel");
      const [op] = await db
        .insert(integrationOutbox)
        .values({
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          taskId: f.scaffold.taskId,
          channelId: channel.id,
          destination: {
            provider: "slack",
            kind: "channel",
            connection: {
              accountId: f.scaffold.accountId,
              provider: "slack",
              connectionKey: integration.id,
            },
            coordinates: { installationId: integration.id, channel: "CROTATE" },
            logicalKey: "rotation-test",
          },
          op: "post",
          payload: { op: "post", text: "rotation" },
          idempotencyKey: "rotation-test",
          dueAt: new Date(),
        })
        .returning();
      if (!op) throw new Error("Expected outbox operation");
      const gate = await externalCauseGate(db, {
        accountId: f.scaffold.accountId,
        system: "slack",
        scopeKey: `integration:${integration.id}`,
        credentialKey: `slack:${integration.id}`,
        workKind: "slack_outbox:chat.postMessage",
      });
      const persistedCause = await recordExternalFailure(
        db,
        externalFailureReport(gate, new SlackApiError("chat.postMessage", "invalid_auth")),
      );
      if (!persistedCause) throw new Error("Expected recorded Slack cause");
      expect(
        (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id)))[0]
          ?.status,
      ).toBe("failed");
      const [before] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, integration.id));
      if (!before) throw new Error("Expected installation");
      await db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, before.accountId);
        await rotateSlackInstallationStorage(
          tx,
          {
            accountIntegrationId: before.id,
            accountId: before.accountId,
            lifecycleRevision: before.lifecycleRevision,
            accessRevision: before.accessRevision,
          },
          {
            botToken: "xoxb-new-token",
            signingSecret: "new-signing-secret",
            botUserId: integration.botUserId,
            externalWorkspaceName: null,
            checkedAt: new Date(),
          },
        );
      });
      const [cause] = await db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.id, persistedCause.id));
      expect(cause).toMatchObject({
        blockedAt: null,
        firstFailedAt: null,
        episode: gate.episode + 1,
      });
      expect(
        (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id)))[0],
      ).toMatchObject({ status: "pending", retryFirstFailedAt: null });
    } finally {
      dispose?.();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["invalid_auth", "message_not_found", "internal_error"])(
    "bounds Slack inbound %s without leaking provider payloads",
    async (code) => {
      const { SlackApiError } = await import("@/server/integrations/slack/client");
      const { externalFailureCauses } = await import("@/server/db/schema");
      const { db, pglite } = await createTestDatabase();
      const f = await createSlackCoreHarness(db);
      try {
        const read = vi.fn(() => Promise.reject(new SlackApiError("conversations.replies", code)));
        f.client.conversationsRepliesMessage = read;
        await f.receive(slackCoreMessage(), `EXTERNAL_${code}`);
        await f.inboxPass();
        const causes = await db.select().from(externalFailureCauses);
        const cause = causes.find(
          (value) => value.workKind === "slack_inbound_enrichment:conversations.replies",
        );
        if (code === "message_not_found") {
          // A unit-scoped rejection must not create a shared failure episode.
          expect(cause).toBeUndefined();
          return;
        }
        if (!cause) throw new Error("missing provider cause");
        if (code === "internal_error") {
          await db
            .update(externalFailureCauses)
            .set({ firstFailedAt: new Date(Date.now() - 2 * 86400000) })
            .where(eq(externalFailureCauses.id, cause.id));
        } else expect(cause.blockedAt).not.toBeNull();
        await f.receive(slackCoreMessage({ ts: "1800000002.000100" }), `EXTERNAL_NEW_${code}`);
        await f.inboxPass();
        expect(read).toHaveBeenCalledOnce();
        const rows = await db.select().from(integrationInboxDeliveries);
        expect(rows.every((row) => row.status === "settled")).toBe(true);
      } finally {
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("exposes typed Slack trigger connections and channel filters for create and publish", async () => {
    const { db, pglite } = await createTestDatabase();
    let dispose: (() => void) | undefined;
    try {
      const f = await createSlackCoreHarness(db);
      dispose = () => {
        f.dispose();
      };
      const catalog = await f.loops.triggerCatalog({ projectId: f.scaffold.projectId });
      const slack = catalog.providers.find((provider) => provider.id === "slack");
      expect(slack?.label).toBe("Slack");
      expect(slack?.types.map((type) => type.type)).toEqual(["slack.mention", "slack.dm_message"]);
      for (const type of slack?.types ?? []) {
        expect(type.hasConnections).toBe(true);
        expect(type.filterFields).toEqual([
          { key: "subject.channelId", label: "Channel ID", kind: "text", routingKey: true },
        ]);
      }
      const options = await f.loops.listConnections({
        projectId: f.scaffold.projectId,
        authorityKind: "slack_installation",
      });
      expect(options).toEqual([
        {
          key: f.installation.id,
          label: SLACK_CORE.workspaceId,
          provider: "slack",
          authorityConfig: { connectionId: f.installation.id },
          eventAvailability: {
            "slack.mention": {
              state: "available",
              reasonCode: null,
              message: null,
              checkedAt: null,
            },
            "slack.dm_message": {
              state: "available",
              reasonCode: null,
              message: null,
              checkedAt: null,
            },
          },
        },
      ]);
      const connection = options[0];
      if (!connection) throw new Error("Expected Slack workspace choice");
      const definition = {
        projectId: f.scaffold.projectId,
        name: "Catalog Slack loop",
        action: "create" as const,
        runAsUserId: f.scaffold.userId,
        workflowId: f.scaffold.workflowId,
        runtimeId: f.runtimeId,
        trigger: {
          provider: "slack",
          eventTypes: ["slack.mention"],
          filter: { subject: { channelId: SLACK_CORE.channelId } },
          authorityConfig: connection.authorityConfig,
        },
        config: { title: "Work", channels: [{ triggerOrigin: true as const, result: false }] },
      };
      const created = await f.loops.create(definition);
      await f.loops.publish({
        name: "Published Slack loop",
        loopId: created.id,
        action: definition.action,
        runAsUserId: definition.runAsUserId,
        workflowId: definition.workflowId,
        runtimeId: definition.runtimeId,
        trigger: definition.trigger,
        config: definition.config,
      });
      const published = await f.loops.get({ loopId: created.id });
      expect(published).toMatchObject({
        name: "Published Slack loop",
        subscription: {
          connectionKey: f.installation.id,
          authorityConfig: connection.authorityConfig,
        },
        revision: { config: { channels: [{ triggerOrigin: true, result: false }] } },
      });
    } finally {
      dispose?.();
      await destroyTestDatabase(pglite);
    }
  });
  it("lists only healthy account-owned Slack workspaces with accessible project bindings", async () => {
    const { db, pglite } = await createTestDatabase();
    let dispose: (() => void) | undefined;
    try {
      const f = await createSlackCoreHarness(db);
      dispose = () => {
        f.dispose();
      };
      await seedSlackAccountIntegration(db, f.scaffold, { externalWorkspaceId: "TUNBOUND" });
      const foreign = await scaffoldTask(db, { withWorker: false });
      await seedSlackAccountIntegration(db, foreign, { externalWorkspaceId: "TFOREIGN" });
      const list = () =>
        f.loops.listConnections({
          projectId: f.scaffold.projectId,
          authorityKind: "slack_installation",
        });
      expect((await list()).map((option) => option.key)).toEqual([f.installation.id]);
      await db
        .update(slackInstallationSecrets)
        .set({ externalWorkspaceName: "Core workspace", healthError: "invalid_auth" })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      expect(await list()).toEqual([]);
      await db
        .update(slackInstallationSecrets)
        .set({ healthError: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      expect((await list())[0]?.label).toBe("Core workspace");
      await db
        .update(slackInstallationSecrets)
        .set({ healthCheckedAt: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      expect(await list()).toEqual([]);
      await db
        .update(slackInstallationSecrets)
        .set({ healthCheckedAt: new Date() })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(accountIntegrations.id, f.installation.id));
      expect(await list()).toEqual([]);
      await db
        .update(accountIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(eq(accountIntegrations.id, f.installation.id));
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "access_revoked" })
        .where(eq(projectIntegrations.id, f.binding.bindingId ?? ""));
      expect(await list()).toEqual([]);
      await db
        .update(projectIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(eq(projectIntegrations.id, f.binding.bindingId ?? ""));
      await db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, f.installation.id));
      expect(await list()).toEqual([]);
      await db
        .update(accountIntegrations)
        .set({ accessMode: "all_projects" })
        .where(eq(accountIntegrations.id, f.installation.id));
      expect((await list()).map((option) => option.key)).toEqual([f.installation.id]);
      expect(f.client.calls).toHaveLength(0);
    } finally {
      dispose?.();
      await destroyTestDatabase(pglite);
    }
  });
  it("admits before ACK and routes one mention through the seeded loop, MCP and outbox", async () => {
    const { db, pglite } = await createTestDatabase();
    const ts = "1800000000.000100";
    const message = {
      type: "app_mention",
      channel: SLACK_CORE.channelId,
      channel_type: "channel",
      user: SLACK_CORE.humanUserId,
      ts,
      text: `<@${SLACK_CORE.botUserId}> implement the core harness`,
    };
    let dispose: (() => void) | undefined;
    try {
      const f = await createSlackCoreHarness(db, {
        fake: { replies: { [`${SLACK_CORE.channelId}:${ts}`]: [message] } },
      });
      dispose = () => {
        f.dispose();
      };
      const seeds = await db
        .select()
        .from(projectLoops)
        .where(eq(projectLoops.projectId, f.scaffold.projectId));
      expect(seeds).toHaveLength(2);
      const mention = seeds.find((row) => row.systemKey === `slack:${f.installation.id}:mention`);
      expect(mention).toMatchObject({ enabled: true });
      expect(seeds.find((row) => row.systemKey === `slack:${f.installation.id}:dm`)).toMatchObject({
        enabled: true,
      });
      expect(f.client.calls).toEqual([]);
      expect((await f.receive(message, "EVCOREMENTION")).status).toBe(200);
      expect(await db.select().from(integrationInbox)).toHaveLength(1);
      expect(await db.select().from(integrationInboxDeliveries)).toHaveLength(1);
      expect(await f.createdTasks()).toHaveLength(0);
      expect(f.client.calls).toEqual([]);

      await f.inboxPass();
      const created = await f.createdTasks();
      expect(created).toHaveLength(1);
      const task = created[0];
      if (!task || !mention?.currentRevisionId) throw new Error("core mention task missing");
      expect(task).toMatchObject({
        source: "slack",
        loopRevisionId: mention.currentRevisionId,
      });
      const channels = await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id));
      expect(channels).toHaveLength(1);
      const channel = channels[0];
      if (!channel) throw new Error("core mention channel missing");
      expect(channel).toMatchObject({
        provider: "slack",
        kind: "thread",
        result: true,
        coordinates: {
          installationId: f.installation.id,
          channel: SLACK_CORE.channelId,
          thread_ts: ts,
        },
      });
      expect(
        await db
          .select()
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.taskId, task.id),
              eq(taskSubscriptions.purpose, "continuation"),
              eq(taskSubscriptions.channelId, channel.id),
            ),
          ),
      ).toHaveLength(1);

      runtimeConnected.value = true;
      const coordinator = await routedCoordinator(f, task.id);
      const mcp = await createSlackCoreMcpCaller({
        projectId: task.projectId,
        taskNumber: task.number,
        wireName: coordinator.wireName,
        executionGeneration: coordinator.executionGeneration,
      });
      await mcp("post_to_channel", { channel: channel.id, text: "Core harness reply" });
      const audit = await f.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "McpToolCall")));
      const postAudit = audit.find(
        (row) => row.payload.type === "McpToolCall" && row.payload.tool === "post_to_channel",
      );
      expect(postAudit?.payload).toMatchObject({
        type: "McpToolCall",
        tool: "post_to_channel",
        args: JSON.stringify({ channel: channel.id, fileCount: 0 }),
      });
      const [coreSend] = await f.db
        .select()
        .from(integrationOutbox)
        .where(and(eq(integrationOutbox.channelId, channel.id), eq(integrationOutbox.op, "post")));
      if (!coreSend) throw new Error("core harness outbox post missing");
      expect(coreSend.payload).toMatchObject({ op: "post", text: "Core harness reply" });
      expect(mapUiEventWiresToTranscriptEvents(audit.map(uiEventWireFromRow))).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "channel-post",
            agentId: coordinator.id,
            channelPost: {
              channelId: channel.id,
              provider: "slack",
              kind: "thread",
              text: "Core harness reply",
              fileCount: 0,
              opIds: [coreSend.id],
            },
          }),
        ]),
      );
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
      await f.outboxPass();
      expect(f.client.callsTo("chat.postMessage").map((call) => call.args)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            channel: SLACK_CORE.channelId,
            thread_ts: ts,
            text: "Core harness reply",
          }),
        ]),
      );
      f.restartIngress();
      expect((await f.receive(message, "EVCOREMENTION")).status).toBe(200);
      await f.inboxPass();
      expect(await f.createdTasks()).toHaveLength(1);
      expect(await db.select().from(integrationInbox)).toHaveLength(1);
      expect(
        await db
          .select()
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.taskId, task.id),
              eq(taskSubscriptions.purpose, "continuation"),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      dispose?.();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    [false, "direct", "TaskExecutionStarted"],
    [true, "plan", "TaskPlanningStarted"],
  ] as const)(
    "starts a seeded collab mention with plan approval %s in its %s start mode",
    async (requirePlanApproval, startMode, startEvent) => {
      const { db, pglite } = await createTestDatabase();
      const ts = requirePlanApproval ? "1800000000.000310" : "1800000000.000300";
      const message = {
        type: "app_mention",
        channel: SLACK_CORE.channelId,
        channel_type: "channel",
        user: SLACK_CORE.humanUserId,
        ts,
        text: `<@${SLACK_CORE.botUserId}> plan the harness work`,
      };
      let dispose: (() => void) | undefined;
      try {
        const f = await createSlackCoreHarness(db, {
          fake: { replies: { [`${SLACK_CORE.channelId}:${ts}`]: [message] } },
        });
        dispose = () => {
          f.dispose();
        };
        const [mention] = await db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.systemKey, `slack:${f.installation.id}:mention`));
        const [revision] = await db
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, mention?.currentRevisionId ?? ""));
        if (revision?.config.action !== "create")
          throw new Error("mention create revision missing");
        const config = revision.config;
        // The mention loop's workflow becomes a collab, as a collab project's is.
        await db
          .update(workflows)
          .set({ isCollabWorkflow: true })
          .where(eq(workflows.id, revision.workflowId ?? ""));
        await db
          .update(projectLoopRevisions)
          .set({ workflowKind: "collab", config: { ...config, requirePlanApproval } })
          .where(eq(projectLoopRevisions.id, revision.id));
        runtimeConnected.value = true;
        expect((await f.receive(message, `EVCOLLAB${String(requirePlanApproval)}`)).status).toBe(
          200,
        );
        await f.inboxPass();
        const [task] = await f.createdTasks();
        if (!task) throw new Error("collab mention task missing");
        expect(task).toMatchObject({
          kind: "collab",
          requirePlanApproval,
          executionPolicy: { startMode, planApproval: requirePlanApproval },
        });
        await routedCoordinator(f, task.id);
        const started = await db
          .select({ eventType: events.eventType })
          .from(events)
          .where(
            and(
              eq(events.taskId, task.id),
              eq(events.dedupeKey, `task-first-start:routing-start:${task.id}`),
            ),
          );
        expect(started).toEqual([{ eventType: startEvent }]);
      } finally {
        dispose?.();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not create a task for a mapped account member absent from the Slack channel", async () => {
    const { db, pglite } = await createTestDatabase();
    const ts = "1800000000.000200";
    const message = {
      type: "app_mention",
      channel: SLACK_CORE.channelId,
      channel_type: "channel",
      user: SLACK_CORE.humanUserId,
      ts,
      text: `<@${SLACK_CORE.botUserId}> implement unauthorized work`,
    };
    let dispose: (() => void) | undefined;
    try {
      const f = await createSlackCoreHarness(db, {
        fake: {
          replies: { [`${SLACK_CORE.channelId}:${ts}`]: [message] },
          members: { [SLACK_CORE.channelId]: [SLACK_CORE.botUserId] },
        },
      });
      dispose = () => {
        f.dispose();
      };
      expect((await f.receive(message)).status).toBe(200);
      await f.inboxPass();
      expect(await f.createdTasks()).toEqual([]);
      expect(await db.select().from(taskChannels)).toEqual([]);
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([
        expect.objectContaining({ status: "settled", decision: "ignored", reason: "context_only" }),
      ]);
      expect(f.client.callsTo("chat.postMessage")).toEqual([]);
    } finally {
      dispose?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("holds an unmapped sender and dispatches exactly one identity prompt across restart redelivery", async () => {
    const message = coreMessage({ type: "app_mention", channel_type: null });
    const f = await coreIngressFixture(message, { mapped: false });
    try {
      expect((await f.receive(message, "EVCOREIDENTITY")).status).toBe(200);
      expect(f.client.calls).toEqual([]);
      await f.inboxPass();
      const [held] = await f.db.select().from(integrationInboxDeliveries);
      expect(held).toMatchObject({
        status: "awaiting_identity",
        decision: "awaiting_identity",
        identityHoldActive: true,
      });
      expect(await f.createdTasks()).toHaveLength(0);
      expect(await f.db.select().from(taskChannels)).toHaveLength(0);
      expect(await f.db.select().from(integrationOutbox)).toEqual([
        expect.objectContaining({
          subjectKind: "connection_user",
          projectId: null,
          taskId: null,
          payload: { op: "identity_prompt", holdId: held?.id, reason: "identity_required" },
        }),
      ]);
      expect(f.client.callsTo("chat.postEphemeral")).toHaveLength(0);
      await f.outboxPass();
      expect(f.client.callsTo("chat.postEphemeral").map((call) => call.args)).toEqual([
        expect.objectContaining({
          channel: SLACK_CORE.channelId,
          user: SLACK_CORE.humanUserId,
        }),
      ]);
      expect(JSON.stringify(f.client.callsTo("chat.postEphemeral")[0]?.args)).toContain("/claim/");
      f.restartIngress();
      expect((await f.receive(message, "EVCOREIDENTITY")).status).toBe(200);
      await f.inboxPass();
      await f.outboxPass();
      expect(await f.db.select().from(integrationInboxDeliveries)).toHaveLength(1);
      expect(await f.db.select().from(integrationOutbox)).toEqual([
        expect.objectContaining({ status: "sent" }),
      ]);
      expect(f.client.callsTo("chat.postEphemeral")).toHaveLength(1);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([false, true])(
    "ignores an unmapped plain reply without an owned channel (held=%s), in preview and delivery",
    async (held) => {
      const message = coreMessage({
        thread_ts: "1800000000.000099",
        text: "Ordinary thread discussion",
      });
      const f = await coreIngressFixture(message, { mapped: false });
      try {
        f.seedRemoteMessage(slackCoreMessage({ ts: "1800000000.000099", text: "Thread root" }));
        f.seedRemoteMessage(message);
        await f.receive(message, "EVUNADDRESSED");
        if (held)
          await f.db.update(integrationInboxDeliveries).set({
            status: "awaiting_identity",
            decision: "awaiting_identity",
            identityHoldActive: true,
            identityKey: "plain-reply-hold",
            identityExpiresAt: new Date(Date.now() + 60_000),
          });
        const [delivery] = await f.db.select().from(integrationInboxDeliveries);
        if (!delivery) throw new Error("missing unaddressed delivery");
        expect(
          await f.db.transaction((tx) => planRouting(tx, delivery, { dryRun: true })),
        ).toMatchObject({ decision: "ignored", reason: "identity_required_unaddressed" });
        await f.inboxPass();
        expect(await f.db.select().from(integrationInboxDeliveries)).toEqual([
          expect.objectContaining({
            status: "settled",
            decision: "ignored",
            reason: "identity_required_unaddressed",
            identityHoldActive: false,
          }),
        ]);
        expect(await f.db.select().from(integrationOutbox)).toEqual([]);
        expect(await f.createdTasks()).toEqual([]);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("keeps a mapped member's plain reply eligible to reactivate its attached channel", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      const message = slackCoreMessage({
        type: "message",
        ts: "1800000001.000100",
        thread_ts: SLACK_CORE.rootTs,
        text: "Ordinary member reply",
      });
      f.seedRemoteMessage(message);
      await f.receive(message, "EVMEMBERPLAIN");
      await f.inboxPass();
      const [inbox] = await db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.occurrenceId, "EVMEMBERPLAIN"));
      if (!inbox) throw new Error("missing member reply");
      const [delivery] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.inboxId, inbox.id));
      if (!delivery) throw new Error("missing member delivery");
      expect(delivery).toMatchObject({ decision: "followup", taskId: f.task.id });
      const { isAddressed } = await import("@/server/integrations/routing/address");
      expect(isAddressed(inbox)).toBe(false);
      expect(isAddressed(inbox, "channel_attachment")).toBe(true);
      const { prepareTaskChannelDestinations, resolveTaskChannelDestinations } =
        await import("@/server/integrations/routing/channel-destinations");
      const { prepareRoutingWitness } = await import("@/server/integrations/routing/eligibility");
      const { resolveRoutingSourceAuthorization } =
        await import("@/server/integrations/routing/source-channel");
      const { lockOriginalDestination } = await import("@/server/integrations/routing/mutations");
      const { attachTaskChannel, createTaskChannelAttachmentProof } =
        await import("@/server/integrations/routing/channels");
      const prepared = prepareTaskChannelDestinations([
        {
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          channel: {
            provider: "slack",
            kind: f.channel.kind,
            destination: f.channel.coordinates,
            result: f.channel.result,
            triggerOrigin: true,
          },
          actor: inbox.actor,
          inbox,
          stage: "followup",
        },
      ]);
      const witness = await prepareRoutingWitness(db, inbox);
      const fixture = f;
      await db.transaction(async (tx) => {
        await lockOriginalDestination(tx, {
          inbox,
          projectId: fixture.scaffold.projectId,
          machineUserId: fixture.scaffold.userId,
          stage: "followup",
          additionalFences: prepared.fences,
        });
        const proof = await resolveRoutingSourceAuthorization(
          tx,
          { inbox, delivery, witness },
          fixture.task,
        );
        await tx
          .update(taskChannels)
          .set({ status: "closed", closedReason: "legacy_retired", closedAt: new Date() })
          .where(eq(taskChannels.id, fixture.channel.id));
        await tx
          .update(taskSubscriptions)
          .set({ status: "closed" })
          .where(eq(taskSubscriptions.channelId, fixture.channel.id));
        const [destination] = resolveTaskChannelDestinations(tx, prepared);
        if (!destination) throw new Error("missing member destination");
        expect(
          await attachTaskChannel(
            tx,
            createTaskChannelAttachmentProof(tx, {
              task: fixture.task,
              loopRevisionId: fixture.task.loopRevisionId,
              inbox,
              authorization: { proof, deliveryId: delivery.id },
              destination,
            }),
            { side: false },
          ),
        ).toMatchObject({ channelId: fixture.channel.id, created: true });
      });
      expect(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, f.channel.id)))[0],
      ).toMatchObject({ status: "active", closedReason: null });
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "keeps joined onboarding and prompt idempotency after leader deletion (already sent=%s)",
    async (sent) => {
      const { db, pglite } = await createTestDatabase();
      const root = slackCoreMessage();
      const reply = slackCoreMessage({
        type: "message",
        ts: "1800000001.000100",
        thread_ts: SLACK_CORE.rootTs,
        text: "@unc second request",
      });
      const f = await createSlackCoreHarness(db, {
        mapped: false,
        fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [root, reply] } },
      });
      try {
        await f.receive(root, "EVLEADER");
        await f.inboxPass();
        await f.receive(reply, "EVJOINER");
        await f.inboxPass();
        const holds = await db.select().from(integrationInboxDeliveries);
        const leader = holds.find((row) => !row.identityGroupId);
        const joined = holds.find((row) => row.identityGroupId === leader?.id);
        if (!leader || !joined) throw new Error("Missing joined holds");
        expect(holds.every((row) => row.status === "awaiting_identity")).toBe(true);
        if (sent) await f.outboxPass();
        const [prompt] = await db.select().from(integrationOutbox);
        await f.receive(
          {
            type: "message",
            subtype: "message_deleted",
            channel: SLACK_CORE.channelId,
            deleted_ts: SLACK_CORE.rootTs,
            previous_message: root,
            event_ts: "1800000002.000100",
          },
          "EVDELETE",
        );
        await f.inboxPass();
        const [survivor] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, joined.id));
        expect(survivor).toMatchObject({
          status: "awaiting_identity",
          identityGroupId: null,
          identityGeneration: leader.identityGeneration,
          identityExpiresAt: leader.identityExpiresAt,
        });
        const { loadIdentityHoldOrigin } =
          await import("@/server/integrations/routing/identity-holds");
        const origin = await loadIdentityHoldOrigin(db, leader.id);
        expect(origin?.status).toBe("awaiting_identity");
        expect(origin?.inbox.id).toBe(joined.inboxId);
        expect((await resolveHoldClaimLink(db, leader.id)).kind).not.toBe("inactive");
        await f.outboxPass();
        await db
          .update(integrationInboxDeliveries)
          .set({ dueAt: new Date(0) })
          .where(eq(integrationInboxDeliveries.id, joined.id));
        await f.inboxPass();
        await f.outboxPass();
        expect(await db.select().from(integrationOutbox)).toEqual([
          expect.objectContaining({ id: prompt?.id, status: "sent", lastErrorCode: null }),
        ]);
        expect(f.client.callsTo("chat.postEphemeral").map((call) => call.args)).toEqual([
          expect.objectContaining({ channel: SLACK_CORE.channelId, user: SLACK_CORE.humanUserId }),
        ]);
        expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
      } finally {
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("redeems a real claim and resumes the same frozen Slack delivery into one task", async () => {
    const message = coreMessage({ type: "app_mention", channel_type: null });
    const f = await coreIngressFixture(message, { mapped: false });
    try {
      expect((await f.receive(message, "EVCORECLAIM")).status).toBe(200);
      await f.inboxPass();
      const [held] = await f.db.select().from(integrationInboxDeliveries);
      if (!held) throw new Error("identity hold missing");
      expect(held.status).toBe("awaiting_identity");
      await f.outboxPass();
      const link = await resolveHoldClaimLink(f.db, held.id);
      if (link.kind !== "claim") throw new Error("identity claim link missing");
      const token = new URL(link.url).pathname.split("/").at(-1);
      if (!token) throw new Error("identity claim token missing");
      await f.db
        .update(users)
        .set({ email: "slack-core@test.local" })
        .where(eq(users.id, f.scaffold.userId));
      await redeemClaim(f.db, {
        token,
        userId: f.scaffold.userId,
        userEmail: "slack-core@test.local",
        slackClient: () => f.client,
      });
      await flushBackgroundWork();
      await f.inboxPass();
      const task = await assertCoreIngressTask(f);
      const [resumed] = await f.db.select().from(integrationInboxDeliveries);
      expect(resumed).toMatchObject({
        id: held.id,
        status: "settled",
        decision: "created",
        taskId: task.id,
        identityHoldActive: false,
        candidates: held.candidates,
      });
      expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
      expect(await f.db.select().from(externalIdentities)).toEqual([
        expect.objectContaining({
          userId: f.scaffold.userId,
          externalUserId: SLACK_CORE.humanUserId,
        }),
      ]);
      expect(f.client.callsTo("chat.postEphemeral")).toHaveLength(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("refuses an expired Slack identity hold without creating a task or sending its stale prompt", async () => {
    const message = coreMessage({ type: "app_mention", channel_type: null });
    const f = await coreIngressFixture(message, { mapped: false });
    try {
      expect((await f.receive(message, "EVCOREEXPIRED")).status).toBe(200);
      await f.inboxPass();
      const [held] = await f.db.select().from(integrationInboxDeliveries);
      if (!held) throw new Error("identity hold missing");
      expect(held.status).toBe("awaiting_identity");
      await f.db
        .update(integrationInboxDeliveries)
        .set({ identityExpiresAt: new Date(0), dueAt: new Date(0) })
        .where(eq(integrationInboxDeliveries.id, held.id));
      await f.inboxPass();
      expect(await f.db.select().from(integrationInboxDeliveries)).toEqual([
        expect.objectContaining({
          id: held.id,
          status: "settled",
          decision: "refused",
          reason: "identity_expired",
          identityHoldActive: false,
        }),
      ]);
      expect(await f.db.select().from(integrationReceipts)).toEqual([
        expect.objectContaining({
          id: held.receiptId,
          decision: "refused",
          reason: "identity_expired",
        }),
      ]);
      await f.outboxPass();
      expect(await f.createdTasks()).toHaveLength(0);
      expect(await f.db.select().from(taskChannels)).toHaveLength(0);
      expect(f.client.callsTo("chat.postEphemeral")).toHaveLength(0);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("signs the exact request body for the installation Events API", async () => {
    const request = signedSlackCoreRequest(
      "installation-core",
      { type: "event_callback", event: { text: "<@U_CORE_BOT> implement café\nnext line" } },
      { timestamp: 1_800_000_000 },
    );
    const raw = await request.text();
    expect(request.url).toBe("https://unc.test/api/integrations/slack/installation-core/events");
    expect(request.headers.get("x-slack-request-timestamp")).toBe("1800000000");
    expect(request.headers.get("x-slack-signature")).toBe(
      `v0=${createHmac("sha256", SLACK_CORE.signingSecret)
        .update(`v0:1800000000:${raw}`)
        .digest("hex")}`,
    );
    expect(request.headers.get("content-type")).toBe("application/json");
  });

  it("keeps one worker pass bounded and persists each completion before the next row", async () => {
    const { db, pglite } = await createTestDatabase();
    const order: string[] = [];
    const now = new Date();
    const claim = vi.fn(() => {
      order.push("claim");
      return Promise.resolve(["first", "second"]);
    });
    try {
      expect(
        await runSlackCoreJobPass(
          db,
          {
            planCases: () => [],
            name: "harness-order",
            pollMs: 1000,
            concurrency: 1,
            claim,
            run: (row) => {
              order.push(`run:${row}`);
              return Promise.resolve({ next: null, preserveRetry: true });
            },
            complete: (row, outcome) => {
              expect(outcome).toEqual({ next: null, preserveRetry: true });
              order.push(`complete:${row}`);
              return Promise.resolve();
            },
          },
          { limit: 2, now },
        ),
      ).toEqual(["first", "second"]);
      expect(claim).toHaveBeenCalledExactlyOnceWith(db, { limit: 2, now });
      expect(order).toEqual([
        "claim",
        "run:first",
        "complete:first",
        "run:second",
        "complete:second",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not turn a worker failure into a successful completion", async () => {
    const { db, pglite } = await createTestDatabase();
    const complete = vi.fn(() => Promise.resolve());
    try {
      await expect(
        runSlackCoreJobPass(db, {
          planCases: () => [],
          name: "harness-failure",
          pollMs: 1000,
          concurrency: 1,
          claim: () => Promise.resolve(["failed"]),
          run: () => Promise.reject(new Error("worker-failure")),
          complete,
        }),
      ).rejects.toThrow("worker-failure");
      expect(complete).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

function coreMessage(overrides: JsonObject = {}): JsonObject {
  const message: JsonObject = {
    type: "message",
    user: SLACK_CORE.humanUserId,
    channel: SLACK_CORE.channelId,
    channel_type: "channel",
    ts: "1800000000.000100",
    text: `<@${SLACK_CORE.botUserId}> can you draft the spec?`,
    ...overrides,
  };
  if (message.channel_type === null) delete message.channel_type;
  return message;
}

async function coreIngressFixture(message: JsonObject, options: { mapped?: boolean } = {}) {
  const database = await createTestDatabase();
  try {
    const harness = await createSlackCoreHarness(database.db, {
      ...options,
      fake: {
        replies: { [`${SLACK_CORE.channelId}:1800000000.000100`]: [toSlackMessage(message)] },
      },
    });
    return { ...database, ...harness };
  } catch (error) {
    await destroyTestDatabase(database.pglite);
    throw error;
  }
}

async function assertCoreIngressTask(f: Awaited<ReturnType<typeof coreIngressFixture>>) {
  const created = await f.createdTasks();
  expect(created).toHaveLength(1);
  const task = created[0];
  if (!task) throw new Error("core ingress task missing");
  expect(task.source).toBe("slack");
  expect(task.loopRevisionId).not.toBeNull();
  const channels = await f.db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id));
  expect(channels).toHaveLength(1);
  const channel = channels[0];
  if (!channel) throw new Error("core ingress channel missing");
  expect(channel).toMatchObject({
    kind: "thread",
    result: true,
    coordinates: {
      installationId: f.installation.id,
      channel: SLACK_CORE.channelId,
      thread_ts: "1800000000.000100",
    },
  });
  expect(
    await f.db
      .select()
      .from(taskSubscriptions)
      .where(
        and(eq(taskSubscriptions.taskId, task.id), eq(taskSubscriptions.purpose, "continuation")),
      ),
  ).toHaveLength(1);
  runtimeConnected.value = true;
  const coordinator = await routedCoordinator(f, task.id);
  const mcp = await createSlackCoreMcpCaller({
    projectId: task.projectId,
    taskNumber: task.number,
    wireName: coordinator.wireName,
    executionGeneration: coordinator.executionGeneration,
  });
  await mcp("post_to_channel", { channel: channel.id, text: "Core ingress accepted" });
  await f.outboxPass();
  expect(f.client.callsTo("chat.postMessage").map((call) => call.args)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        channel: SLACK_CORE.channelId,
        thread_ts: "1800000000.000100",
        text: "Core ingress accepted",
      }),
    ]),
  );
  return task;
}

interface Fixture {
  db: TestDb;
  pglite: Parameters<typeof destroyTestDatabase>[0];
  scaffold: ScaffoldResult;
  integration: IntegrationRow;
  context: SlackBindingContext;
  client: FakeSlackClient;
}

async function fixture(opts?: {
  mapped?: boolean;
  replies?: Record<string, JsonValue>;
  /** `users.info` results — override to give the sender a claimable profile. */
  users?: Record<string, SlackUser>;
  collabWorkflow?: boolean;
  withWorker?: boolean;
  privateFiles?: FakeSlackOptions["privateFiles"];
}): Promise<Fixture> {
  const { db, pglite } = await createTestDatabase();
  const scaffold = await scaffoldTask(db, {
    withWorker: opts?.withWorker ?? false,
    taskStatus: "running",
  });
  if (opts?.collabWorkflow !== false) {
    await db
      .update(workflows)
      .set({ isCollabWorkflow: true })
      .where(eq(workflows.id, scaffold.workflowId));
  }
  const seeded = await seedSlackIntegration(db, scaffold, {
    integration: { botUserId: BOT, appId: null },
  });
  const context = await loadSlackBindingContext(db, {
    bindingId: seeded.binding.id,
    projectId: scaffold.projectId,
  });
  if (!context) throw new Error("fixture: Slack binding context not found");
  const integration = flattenSlackBindingContext(context);
  if (opts?.mapped !== false) {
    await db.insert(externalIdentities).values({
      id: ulid(),
      accountId: scaffold.accountId,
      provider: "slack",
      externalWorkspaceId: TEAM,
      externalUserId: HUMAN,
      userId: scaffold.userId,
      provenance: "admin_mapping",
    });
  }
  const client = createFakeSlackClient({
    authTest: { user_id: BOT, bot_id: "B_BOT", team_id: TEAM },
    users: opts?.users ?? { [HUMAN]: { id: HUMAN, team_id: TEAM } },
    privateFiles: opts?.privateFiles,
  });
  return { db, pglite, scaffold, integration, context, client };
}

/** A plain channel message whose rich text mentions our bot. */
function directedEvent(overrides: Record<string, JsonValue> = {}): JsonObject {
  return {
    type: "message",
    channel_type: "channel",
    channel: CHANNEL,
    user: HUMAN,
    ts: "1700000000.000100",
    text: `<@${BOT}> can you draft the spec?`,
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "user", user_id: BOT },
              { type: "text", text: " can you draft the spec?" },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

// Core adapter contracts use provider coordinates, never legacy external refs.
describe("core path", () => {
  async function modules() {
    const routing = await import("@/server/integrations/routing/registry");
    const types = await import("@/server/integrations/slack/routing-types");
    const authority = await import("@/server/integrations/slack/routing-authority");
    const sender = await import("@/server/integrations/slack/sender");
    const destinations = await import("@/server/integrations/slack/destinations");
    const { slackPermissionWitnessSchema } =
      await import("@/server/integrations/slack/witness-schema");
    return {
      ...routing,
      ...types,
      ...authority,
      ...sender,
      ...destinations,
      slackPermissionWitnessSchema,
    };
  }
  async function occurrence(
    f: Fixture,
    changes: Partial<import("@/server/integrations/routing/registry").NormalizedOccurrence> = {},
  ) {
    const m = await modules();
    const identity = {
      accountId: f.scaffold.accountId,
      provider: "slack",
      connectionKey: f.context.integration.id,
    };
    return {
      ...identity,
      occurrenceId: ulid(),
      payloadHash: "a".repeat(64),
      eventClass: "fresh" as const,
      envelope: {
        provider: "slack",
        type: "slack.mention",
        actor: { providerUserId: HUMAN, isBot: false, machine: false },
        text: "core input",
        subject: { channelId: CHANNEL },
        receivedAt: new Date().toISOString(),
      },
      payload: {
        channelId: CHANNEL,
        ts: "1700000000.000100",
        threadTs: "1700000000.000100",
        channelType: "channel",
      },
      receivedAt: new Date(),
      routingKeys: m.slackRoutingKeys(identity, { channelId: CHANNEL, ts: "1700000000.000100" }),
      subjectKey: m.slackSubjectKey(CHANNEL, "1700000000.000100"),
      conversationKey: m.slackConversationKey(CHANNEL, "1700000000.000100"),
      authorityEvidence: {
        lifecycleRevision: f.context.integration.lifecycleRevision,
        accessRevision: f.context.integration.accessRevision,
      },
      ...changes,
    } satisfies import("@/server/integrations/routing/registry").NormalizedOccurrence;
  }
  async function inbox(
    f: Fixture,
    changes: Partial<import("@/server/integrations/routing/registry").NormalizedOccurrence> = {},
  ) {
    const o = await occurrence(f, changes);
    const { integrationInbox } = await import("@/server/db/schema");
    const [row] = await f.db
      .insert(integrationInbox)
      .values({
        accountId: o.accountId,
        provider: o.provider,
        connectionKey: o.connectionKey,
        occurrenceId: o.occurrenceId,
        payloadHash: o.payloadHash,
        eventClass: o.eventClass,
        eventType: o.envelope.type,
        actor: o.envelope.actor,
        envelope: o.envelope,
        payload: o.payload,
        receivedAt: o.receivedAt,
        routingKeys: o.routingKeys,
        subjectKey: o.subjectKey,
        conversationKey: o.conversationKey,
        parentSubjectKey: o.parentSubjectKey,
        accessTarget: {
          kind: "slack_installation",
          frozen: {
            accountIntegrationId: f.context.integration.id,
            lifecycleRevision: f.context.integration.lifecycleRevision,
            accessRevision: f.context.integration.accessRevision,
          },
        },
      })
      .returning();
    if (!row) throw new Error("core inbox missing");
    return row;
  }
  it("registers the provider and uses exact channelRoutingKey scopes, including spawned roots", async () => {
    const { registerSlackRoutingProvider } =
      await import("@/server/integrations/slack/routing-provider");
    registerSlackRoutingProvider();
    const m = await modules();
    const provider = m.getIntegrationProvider("slack");
    const { channelRoutingKey } = await import("@/server/integrations/routing/channels");
    const identity = { accountId: "account", provider: "slack", connectionKey: "installation" };
    const keys = m.slackRoutingKeys(identity, {
      channelId: CHANNEL,
      ts: "2.000001",
      threadTs: "1.000001",
    });
    for (const kind of ["thread"]) {
      expect(keys).toContainEqual(
        channelRoutingKey(identity.accountId, {
          provider: "slack",
          kind,
          destination: { installationId: "installation", channel: CHANNEL, thread_ts: "1.000001" },
          result: true,
          triggerOrigin: false,
        }),
      );
    }
    expect(
      keys.filter(
        (key) =>
          key.scope === m.scopedKey(identity, "conversation", "thread") ||
          key.scope === m.scopedKey(identity, "conversation", "channel"),
      ),
    ).toHaveLength(1);
    expect(m.slackRoutingKeys(identity, { channelId: CHANNEL, ts: "2.000001" })).toContainEqual(
      channelRoutingKey(identity.accountId, {
        provider: "slack",
        kind: "channel",
        destination: { installationId: "installation", channel: CHANNEL, thread_ts: "2.000001" },
        result: true,
        triggerOrigin: false,
      }),
    );
    expect(m.slackSubjectKey(CHANNEL, "2.000001")).toBe(`${CHANNEL}:2.000001`);
    expect(
      m.compareSlackSubjectRevision("999999999999999999.000002", "999999999999999999.000001"),
    ).toBeGreaterThan(0);
    expect(provider.eventTypes["slack.state"]?.eventClass).toBe("provider_state_fact");
    const { matchesFilter } = await import("@/server/integrations/routing/filter");
    const filter = provider.eventTypes["slack.mention"]?.filterSchema.parse({
      subject: { channelId: "C1" },
    });
    if (!filter) throw new Error("missing Slack filter");
    expect(matchesFilter(filter, { subject: { channelId: "C1" } })).toBe(true);
    expect(matchesFilter(filter, { subject: { channelId: "C2" } })).toBe(false);

    expect(
      provider.channelKinds?.channel?.outbound?.rootRequired({
        installationId: "installation",
        channel: CHANNEL,
      }),
    ).toBe(true);
    expect(
      provider.channelKinds?.channel?.outbound?.threadCoordinates?.(
        { installationId: "installation", channel: CHANNEL },
        { coordinates: { installationId: "installation", channel: CHANNEL, thread_ts: "1" } },
      ),
    ).toEqual({ installationId: "installation", channel: CHANNEL, thread_ts: "1" });
  });
  it("creates one continuation claim while channel routing selects the project without a default", async () => {
    const f = await fixture({ collabWorkflow: false });
    const { registerSlackRoutingProvider, setSlackRoutingClientFactory } =
      await import("@/server/integrations/slack/routing-provider");
    try {
      registerSlackRoutingProvider();
      const ts = "1700000000.000100";
      const event = directedEvent({ type: "app_mention", ts });
      const client = createFakeSlackClient({
        authTest: { user_id: BOT, team_id: TEAM },
        users: { [HUMAN]: { id: HUMAN, team_id: TEAM } },
        members: { [CHANNEL]: [BOT, HUMAN] },
        replies: {
          [`${CHANNEL}:${ts}`]: [{ ts, user: HUMAN, text: `<@${BOT}> can you draft the spec?` }],
        },
      });
      setSlackRoutingClientFactory(() => client);
      const connection = {
        accountId: f.scaffold.accountId,
        provider: "slack",
        connectionKey: f.context.integration.id,
      };
      const { seedLoops } = await import("@/server/integrations/slack/loop-seeds");
      const { admitInboxOccurrence, setConnectionDefaultProject } =
        await import("@/server/integrations/routing/admission");
      const { processIntegrationDelivery } =
        await import("@/server/integrations/routing/processor");
      const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
      const { projectRoutingKeys, taskSubscriptions, taskChannels, integrationInboxDeliveries } =
        await import("@/server/db/schema");
      await f.db.transaction(async (tx) => {
        await prepareDirectoryRoutingMetadata(
          tx,
          connection,
          f.scaffold.projectId,
          f.scaffold.userId,
        );
        await seedLoops(tx, {
          connection,
          projectId: f.scaffold.projectId,
          createdBy: f.scaffold.userId,
        });
        await setConnectionDefaultProject(tx, connection, null);
        await tx
          .insert(projectRoutingKeys)
          .values({ ...connection, routingKey: CHANNEL, projectId: f.scaffold.projectId });
      });
      const normalized = normalizeSlackEvent({
        integration: asSlackAccountIntegration(f.context.integration),
        payload: { type: "event_callback", event_id: "single-continuation", team_id: TEAM, event },
      });
      if (!normalized) throw new Error("missing normalized mention");
      const admitted = await f.db.transaction(async (tx) => {
        await prepareInboxAdmissionAccount(tx, normalized.accountId);
        return admitInboxOccurrence(tx, normalized);
      });
      if (!admitted.deliveryId) throw new Error("missing mention delivery");
      await processIntegrationDelivery(f.db, admitted.deliveryId);
      const [delivery] = await f.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.deliveryId));
      expect(delivery?.decision).toBe("created");
      if (!delivery?.taskId) throw new Error("missing created task");
      const [created] = await f.db.select().from(tasks).where(eq(tasks.id, delivery.taskId));
      expect(created?.projectId).toBe(f.scaffold.projectId);
      const claims = await f.db
        .select()
        .from(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.taskId, delivery.taskId),
            eq(taskSubscriptions.purpose, "continuation"),
          ),
        );
      expect(claims).toHaveLength(1);
      expect(claims[0]?.channelId).toBeTruthy();
      const channels = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, delivery.taskId));
      expect(channels).toHaveLength(1);
      expect(channels[0]?.kind).toBe("thread");
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });
  it("resolves mapped, pending and bot senders without writing identities", async () => {
    const f = await fixture();
    try {
      const m = await modules();
      const row = await inbox(f);
      expect(await f.db.transaction((tx) => m.resolveSlackSender(tx, row))).toBe(f.scaffold.userId);
      expect(
        await f.db.transaction((tx) =>
          m.resolveSlackSender(tx, { ...row, actor: { ...row.actor, providerUserId: COLLEAGUE } }),
        ),
      ).toEqual({ pending_identity: true });
      expect(
        await f.db.transaction((tx) =>
          m.resolveSlackSender(tx, { ...row, actor: { ...row.actor, isBot: true } }),
        ),
      ).toBeNull();
      expect(await f.db.select().from(externalIdentities)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("lists accessible cached channels and resolves private DM ownership", async () => {
    const f = await fixture();
    try {
      const m = await modules();
      const row = await inbox(f);
      const { accountIntegrationEntities } = await import("@/server/db/schema");
      await f.db.insert(accountIntegrationEntities).values({
        id: ulid(),
        accountIntegrationId: f.context.integration.id,
        kind: "channel",
        externalId: CHANNEL,
        name: "core-room",
      });
      expect(
        await m.createSlackDestinationLister()(f.db, {
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
        }),
      ).toContainEqual({
        provider: "slack",
        kind: "channel",
        label: "#core-room",
        destination: { installationId: f.context.integration.id, channel: CHANNEL },
      });
      const input = {
        accountId: f.scaffold.accountId,
        projectId: f.scaffold.projectId,
        inbox: { ...row, payload: { channelId: "D_PRIVATE", ts: "1", channelType: "im" } },
        actor: row.actor,
        stage: "materialize" as const,
        channel: {
          provider: "slack",
          kind: "dm",
          destination: {
            installationId: f.context.integration.id,
            channel: "D_PRIVATE",
            ownerProviderUserId: HUMAN,
          },
          result: true,
          triggerOrigin: true,
        },
      };
      expect(await f.db.transaction((tx) => m.resolveSlackDestination(tx, input))).toMatchObject({
        privacy: "private",
        ownerUserId: f.scaffold.userId,
      });
      expect(
        await f.db.transaction((tx) =>
          m.resolveSlackDestination(tx, {
            ...input,
            actor: { ...row.actor, providerUserId: COLLEAGUE },
          }),
        ),
      ).toHaveProperty("refused");
      await f.db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "access_revoked" })
        .where(eq(projectIntegrations.id, f.context.binding.id));
      expect(
        await m.createSlackDestinationLister()(f.db, {
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
        }),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("admits admin-mapped restricted Connect guests but refuses missing membership and stale permission evidence", async () => {
    const f = await fixture();
    try {
      const m = await modules();
      const row = await inbox(f);
      const client = createFakeSlackClient({
        authTest: { user_id: BOT, team_id: TEAM },
        users: {
          [HUMAN]: { id: HUMAN, team_id: "T_FOREIGN", is_restricted: true, is_stranger: true },
        },
        members: { [CHANNEL]: [HUMAN] },
      });
      const witness = await m.createSlackPermissionWitness(() => client)(f.db, await occurrence(f));
      if (!witness) throw new Error("missing witness");
      expect(
        await f.db.transaction((tx) =>
          m.revalidateSlackPermission(tx, {
            inbox: row,
            projectId: f.scaffold.projectId,
            userId: f.scaffold.userId,
            witness,
          }),
        ),
      ).toEqual({ ok: true });
      expect(
        await f.db.transaction((tx) =>
          m.revalidateSlackPermission(tx, {
            inbox: row,
            projectId: f.scaffold.projectId,
            userId: f.scaffold.userId,
            witness: { ...m.slackPermissionWitnessSchema.parse(witness), member: false },
          }),
        ),
      ).toHaveProperty("refused");
      await f.db
        .update(accountIntegrations)
        .set({ accessRevision: f.context.integration.accessRevision + 1 })
        .where(eq(accountIntegrations.id, f.context.integration.id));
      expect(
        await f.db.transaction((tx) =>
          m.revalidateSlackPermission(tx, {
            inbox: row,
            projectId: f.scaffold.projectId,
            userId: f.scaffold.userId,
            witness,
          }),
        ),
      ).toHaveProperty("refused");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("fences admission to authenticated installation generations, including disabled state facts", async () => {
    const f = await fixture();
    try {
      const m = await modules();
      const o = await occurrence(f);
      expect(
        await f.db.transaction((tx) =>
          m.slackInstallationAuthority.admit(tx, {
            accountId: f.scaffold.accountId,
            occurrence: o,
          }),
        ),
      ).toHaveProperty("frozen");
      expect(
        await f.db.transaction((tx) =>
          m.slackInstallationAuthority.admit(tx, {
            accountId: f.scaffold.accountId,
            occurrence: {
              ...o,
              authorityEvidence: {
                lifecycleRevision: f.context.integration.lifecycleRevision + 1,
                accessRevision: f.context.integration.accessRevision,
              },
            },
          }),
        ),
      ).toHaveProperty("refused");
      await f.db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(accountIntegrations.id, f.context.integration.id));
      expect(
        await f.db.transaction((tx) =>
          m.slackInstallationAuthority.admit(tx, {
            accountId: f.scaffold.accountId,
            occurrence: o,
          }),
        ),
      ).toHaveProperty("refused");
      expect(
        await f.db.transaction((tx) =>
          m.slackStateAuthority.admit(tx, { accountId: f.scaffold.accountId, occurrence: o }),
        ),
      ).toHaveProperty("frozen");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("delivers immutable non-identity connection user notices only to their proven recipient", async () => {
    const f = await fixture();
    const { registerSlackRoutingProvider, setSlackRoutingClientFactory } =
      await import("@/server/integrations/slack/routing-provider");
    try {
      registerSlackRoutingProvider();
      setSlackRoutingClientFactory(() => f.client);
      const { createIntegrationUserNotice, revokeIntegrationUserNotice } =
        await import("@/server/integrations/outbound/user-notices");
      const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
      const {
        readOutboundDestination,
        acquireOutboxSendAuthority,
        createIntegrationOutboxDispatchJob,
      } = await import("@/server/integrations/outbound/processor");
      const { assertSendAuthorityProof } = await modules();
      const row = await inbox(f);
      const connection = {
        accountId: f.scaffold.accountId,
        provider: "slack",
        connectionKey: f.context.integration.id,
      };
      const input = {
        connection,
        principalUserId: f.scaffold.userId,
        recipientProviderUserId: HUMAN,
        accessTarget: row.accessTarget,
        body: "Your attention is needed",
        idempotencyKey: "notice",
      };
      const notice = await f.db.transaction((tx) => createIntegrationUserNotice(tx, input));
      expect(notice).toMatchObject({
        sourceProjectId: null,
        sourceTaskId: null,
        sourceChannelId: null,
      });
      expect((await f.db.transaction((tx) => createIntegrationUserNotice(tx, input))).id).toBe(
        notice.id,
      );
      await expect(
        f.db.transaction((tx) => createIntegrationUserNotice(tx, { ...input, body: "altered" })),
      ).rejects.toMatchObject({ code: "invalid_payload" });
      const subject = {
        kind: "connection_user" as const,
        connection,
        authorization: { notice: notice.id },
        recipientProviderUserId: HUMAN,
      };
      const send = {
        subject,
        op: "user_notice" as const,
        payload: { op: "user_notice" as const, noticeId: notice.id },
        actor: { kind: "system" as const },
        idempotencyKey: "notice-send",
      };
      await expect(
        f.db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            ...send,
            subject: { ...subject, recipientProviderUserId: COLLEAGUE },
          }),
        ),
      ).rejects.toMatchObject({ code: "destination_unauthorized" });
      await expect(
        f.db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            ...send,
            subject: { ...subject, connection: { ...connection, connectionKey: "wrong" } },
          }),
        ),
      ).rejects.toMatchObject({ code: "destination_unauthorized" });
      const op = await f.db.transaction((tx) => enqueueOutboxOp(tx, send));
      expect(op).toMatchObject({
        subjectKind: "connection_user",
        projectId: null,
        taskId: null,
        identityHoldId: null,
        userNoticeId: notice.id,
      });
      await f.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, op.accountId);
        const destination = await readOutboundDestination(tx, op);
        if (destination.subject !== "connection_user") throw new Error("wrong subject");
        const proof = await acquireOutboxSendAuthority(tx, destination);
        expect(() => {
          assertSendAuthorityProof(
            tx,
            { ...destination, authorization: { notice: crypto.randomUUID() } },
            proof,
          );
        }).toThrow("outbound_send_authority_proof_missing");
        expect(() => {
          assertSendAuthorityProof(
            tx,
            { ...destination, authorization: { identity_hold: notice.id } },
            proof,
          );
        }).toThrow("outbound_send_authority_proof_missing");
      });
      const job = createIntegrationOutboxDispatchJob(f.db);
      const claimed = await job.claim(f.db, { limit: 10 });
      expect(claimed.map((row) => row.id)).toContain(op.id);
      for (const claim of claimed) await job.run(claim);
      expect(
        f.client.calls
          .filter((call) => call.method === "conversations.open")
          .map((call) => call.args),
      ).toEqual([{ users: HUMAN, maxRetries: 0 }]);
      expect(
        f.client.calls
          .filter((call) => call.method === "chat.postMessage")
          .map((call) => (isJsonObject(call.args) ? call.args.channel : null)),
      ).toEqual([`D-${HUMAN}`]);
      expect(f.client.calls.some((call) => call.method === "chat.postEphemeral")).toBe(false);
      const { pruneIntegrationOutbox } = await import("@/server/integrations/outbound/retention");
      await f.db
        .update(integrationOutbox)
        .set({ updatedAt: new Date(Date.now() - 40 * 86400000) })
        .where(eq(integrationOutbox.id, op.id));
      await pruneIntegrationOutbox(f.db);
      expect(await f.db.transaction((tx) => enqueueOutboxOp(tx, send))).toMatchObject({
        id: op.id,
        status: "sent",
        payload: op.payload,
      });
      const beforeRevocationAttempts = f.client.calls.length;
      await f.db.transaction((tx) => revokeIntegrationUserNotice(tx, notice.id));
      await expect(
        f.db.transaction((tx) =>
          enqueueOutboxOp(tx, { ...send, idempotencyKey: "revoked-notice" }),
        ),
      ).rejects.toMatchObject({ code: "destination_unauthorized" });
      expect(
        await f.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.userNoticeId, notice.id)),
      ).toMatchObject([{ id: op.id, status: "sent" }]);
      expect(f.client.calls).toHaveLength(beforeRevocationAttempts);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });
  it("cleans revoked disclosures using proven frozen destinations after ordinary channel authority is lost", async () => {
    const f = await fixture();
    const { registerSlackRoutingProvider, setSlackRoutingClientFactory } =
      await import("@/server/integrations/slack/routing-provider");
    try {
      registerSlackRoutingProvider();
      setSlackRoutingClientFactory(() => f.client);
      const {
        createDisclosureGrant,
        enqueueDisclosureOutbox,
        revokeDisclosureGrant,
        readDisclosureProvenance,
      } = await import("@/server/integrations/outbound/disclosure-grants");
      const { createIntegrationOutboxDispatchJob } =
        await import("@/server/integrations/outbound/processor");
      const [source, target] = await f.db
        .insert(taskChannels)
        .values([
          {
            taskId: f.scaffold.taskId,
            provider: "slack",
            kind: "dm",
            logicalKey: "private-source",
            coordinates: {
              installationId: f.context.integration.id,
              channel: `D-${HUMAN}`,
              ownerProviderUserId: HUMAN,
            },
            privacy: "private" as const,
            ownerUserId: f.scaffold.userId,
            side: true,
            result: false,
          },
          {
            taskId: f.scaffold.taskId,
            provider: "slack",
            kind: "thread",
            logicalKey: "public-target",
            coordinates: {
              installationId: f.context.integration.id,
              channel: CHANNEL,
              thread_ts: "1",
            },
            accessRevision: f.context.integration.accessRevision,
            bindingRevision: f.context.binding.bindingRevision,
          },
        ])
        .returning();
      if (!source || !target) throw new Error("missing disclosure channels");
      const grant = await f.db.transaction((tx) =>
        createDisclosureGrant(tx, {
          taskId: f.scaffold.taskId,
          ownerUserId: f.scaffold.userId,
          sourceChannelId: source.id,
          generation: 1,
          purpose: "result",
          target: { kind: "result_attempt", id: "attempt", revision: "1" },
          coveredEntities: [],
          destinationChannelIds: [target.id],
          idempotencyKey: "grant",
        }),
      );
      const op = await f.db.transaction((tx) =>
        enqueueDisclosureOutbox(tx, {
          subject: { taskId: f.scaffold.taskId, channelId: target.id },
          disclosure: { grantId: grant.id, generation: 1 },
          op: "post",
          payload: { op: "post", text: "Shared result" },
          actor: { kind: "user", userId: f.scaffold.userId },
          idempotencyKey: "share",
        }),
      );
      const job = createIntegrationOutboxDispatchJob(f.db);
      for (const claim of await job.claim(f.db, { limit: 10 })) await job.run(claim);
      const [sent] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, op.id));
      expect(sent?.status).toBe("sent");
      await f.db
        .update(taskChannels)
        .set({
          status: "closed",
          coordinates: {
            installationId: f.context.integration.id,
            channel: "C_OTHER",
            thread_ts: "9",
          },
        })
        .where(eq(taskChannels.id, target.id));
      await f.db
        .update(projectIntegrations)
        .set({
          disabledAt: new Date(),
          disabledReason: "access_revoked",
          bindingRevision: f.context.binding.bindingRevision + 1,
        })
        .where(eq(projectIntegrations.id, f.context.binding.id));
      const revoked = await f.db.transaction((tx) =>
        revokeDisclosureGrant(tx, {
          grantId: grant.id,
          generation: 1,
          ownerUserId: f.scaffold.userId,
        }),
      );
      const [cleanup] = await f.db
        .select()
        .from(integrationOutbox)
        .where(
          eq(
            integrationOutbox.id,
            revoked.postedMessages[0]?.deleteOpId ?? "00000000-0000-0000-0000-000000000000",
          ),
        );
      if (!cleanup) throw new Error("missing cleanup");
      await f.db.transaction(async (tx) => {
        expect(
          await readDisclosureProvenance(tx, {
            ...cleanup,
            destination: {
              ...cleanup.destination,
              coordinates: { installationId: f.context.integration.id, channel: "C_OTHER" },
            },
          }),
        ).toBeNull();
      });
      for (const claim of await job.claim(f.db, { limit: 10 })) await job.run(claim);
      expect(
        (await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, cleanup.id)))[0]
          ?.status,
      ).toBe("sent");
      expect(
        f.client.calls.filter((call) => call.method === "chat.delete").map((call) => call.args),
      ).toEqual([{ channel: CHANNEL, ts: sent?.providerMessageId, maxRetries: 0 }]);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });
  it("binds send proofs to the exact destination, permits rebind and refuses future revisions", async () => {
    const f = await fixture();
    try {
      const m = await modules();
      const { taskChannels, integrationOutbox } = await import("@/server/db/schema");
      const [channel] = await f.db
        .insert(taskChannels)
        .values({
          taskId: f.scaffold.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "core-proof",
          coordinates: {
            installationId: f.context.integration.id,
            channel: CHANNEL,
            thread_ts: "1",
          },
          accessRevision: f.context.integration.accessRevision,
          bindingRevision: f.context.binding.bindingRevision,
        })
        .returning();
      if (!channel) throw new Error("missing proof channel");
      const [op] = await f.db
        .insert(integrationOutbox)
        .values({
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          taskId: f.scaffold.taskId,
          channelId: channel.id,
          destination: {
            provider: "slack",
            kind: "thread",
            coordinates: channel.coordinates,
            logicalKey: channel.logicalKey,
            connection: {
              accountId: f.scaffold.accountId,
              provider: "slack",
              connectionKey: f.context.integration.id,
            },
          },
          accessRevision: channel.accessRevision,
          bindingRevision: channel.bindingRevision,
          op: "post",
          payload: { op: "post", text: "proof" },
          idempotencyKey: "core-proof",
        })
        .returning();
      if (!op) throw new Error("missing proof op");
      const input = {
        subject: "task_channel" as const,
        accountId: f.scaffold.accountId,
        projectId: f.scaffold.projectId,
        channelRow: channel,
        outboxRow: op,
      };
      await f.db.transaction(async (tx) => {
        const proof = await m.slackInstallationAuthority.acquireSendAuthority?.(tx, input);
        if (!proof || "refused" in proof) throw new Error("missing send proof");
        expect(() => {
          m.assertSendAuthorityProof(tx, input, proof);
        }).not.toThrow();
        expect(() => {
          m.assertSendAuthorityProof(
            tx,
            { ...input, outboxRow: { ...op, id: "substituted" } },
            proof,
          );
        }).toThrow("outbound_send_authority_proof_missing");
      });
      await f.db
        .update(projectIntegrations)
        .set({ bindingRevision: f.context.binding.bindingRevision + 1 })
        .where(eq(projectIntegrations.id, f.context.binding.id));
      const refreshed = await f.db.transaction(
        async (tx) => await m.slackInstallationAuthority.acquireSendAuthority?.(tx, input),
      );
      expect(refreshed).not.toHaveProperty("refused");
      expect(
        await f.db.transaction(
          async (tx) =>
            await m.slackInstallationAuthority.acquireSendAuthority?.(tx, {
              ...input,
              outboxRow: { ...op, bindingRevision: f.context.binding.bindingRevision + 2 },
            }),
        ),
      ).toHaveProperty("refused");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("binds projectless identity proofs to the persisted hold sender and origin", async () => {
    const f = await fixture({ mapped: false });
    try {
      const m = await modules();
      const row = await inbox(f);
      const { integrationReceipts, integrationInboxDeliveries, integrationOutbox } =
        await import("@/server/db/schema");
      const [receipt] = await f.db
        .insert(integrationReceipts)
        .values({
          accountId: row.accountId,
          provider: row.provider,
          connectionKey: row.connectionKey,
          occurrenceId: row.occurrenceId,
          payloadHash: row.payloadHash,
        })
        .returning();
      if (!receipt) throw new Error("missing identity receipt");
      const [hold] = await f.db
        .insert(integrationInboxDeliveries)
        .values({
          inboxId: row.id,
          accountId: row.accountId,
          receiptId: receipt.id,
          identityKey: "core-identity-proof",
          status: "awaiting_identity",
          identityHoldActive: true,
          identityExpiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
      if (!hold) throw new Error("missing identity hold");
      const connection = {
        accountId: row.accountId,
        provider: "slack",
        connectionKey: row.connectionKey,
      };
      const [op] = await f.db
        .insert(integrationOutbox)
        .values({
          accountId: row.accountId,
          projectId: null,
          subjectKind: "connection_user",
          identityHoldId: hold.id,
          recipientProviderUserId: HUMAN,
          originChannel: null,
          destination: {
            provider: "slack",
            kind: "identity_prompt",
            coordinates: {},
            logicalKey: "identity",
            connection,
          },
          accessRevision: null,
          op: "identity_prompt",
          payload: { op: "identity_prompt", holdId: hold.id, reason: "link_required" },
          idempotencyKey: "core-identity-proof",
        })
        .returning();
      if (!op) throw new Error("missing identity prompt");
      const input = {
        subject: "connection_user" as const,
        accountId: row.accountId,
        projectId: null,
        connection,
        recipientProviderUserId: HUMAN,
        originChannel: null,
        authorization: { identity_hold: hold.id },
        outboxRow: op,
      };
      await f.db.transaction(async (tx) => {
        const proof = await m.slackInstallationAuthority.acquireSendAuthority?.(tx, input);
        if (!proof || "refused" in proof) throw new Error("missing identity proof");
        expect(() => {
          m.assertSendAuthorityProof(tx, input, proof);
        }).not.toThrow();
        expect(() => {
          m.assertSendAuthorityProof(tx, { ...input, recipientProviderUserId: COLLEAGUE }, proof);
        }).toThrow("outbound_send_authority_proof_missing");
      });
      expect(
        await f.db.transaction(
          async (tx) =>
            await m.slackInstallationAuthority.acquireSendAuthority?.(tx, {
              ...input,
              recipientProviderUserId: COLLEAGUE,
              outboxRow: { ...op, recipientProviderUserId: COLLEAGUE },
            }),
        ),
      ).toHaveProperty("refused");
      expect(
        await f.db.transaction(
          async (tx) =>
            await m.slackInstallationAuthority.acquireSendAuthority?.(tx, {
              ...input,
              outboxRow: {
                ...op,
                payload: {
                  op: "identity_prompt",
                  holdId: crypto.randomUUID(),
                  reason: "link_required",
                },
              },
            }),
        ),
      ).toHaveProperty("refused");
      await f.db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "access_revoked" })
        .where(eq(projectIntegrations.id, f.context.binding.id));
      await f.db
        .update(accountIntegrations)
        .set({ accessRevision: f.context.integration.accessRevision + 1 })
        .where(eq(accountIntegrations.id, f.context.integration.id));
      expect(
        await f.db.transaction(
          async (tx) => await m.slackInstallationAuthority.acquireSendAuthority?.(tx, input),
        ),
      ).not.toHaveProperty("refused");
      await f.db
        .update(accountIntegrations)
        .set({ lifecycleRevision: f.context.integration.lifecycleRevision + 1 })
        .where(eq(accountIntegrations.id, f.context.integration.id));
      expect(
        await f.db.transaction(
          async (tx) => await m.slackInstallationAuthority.acquireSendAuthority?.(tx, input),
        ),
      ).toHaveProperty("refused");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("scopes early and confirmed late root replies to their installation and channel", async () => {
    const { registerSlackRoutingProvider } =
      await import("@/server/integrations/slack/routing-provider");
    registerSlackRoutingProvider();
    const f = await fixture();
    try {
      const { taskChannels, integrationOutbox } = await import("@/server/db/schema");
      const { resolveSlackParentRoot } = await import("@/server/integrations/slack/parent-root");
      const row = await inbox(f, {
        parentSubjectKey: `${CHANNEL}:1700000001.000100`,
        payload: { channelId: CHANNEL, ts: "1700000002.000100", threadTs: "1700000001.000100" },
      });
      const [channel] = await f.db
        .insert(taskChannels)
        .values({
          taskId: f.scaffold.taskId,
          provider: "slack",
          kind: "channel",
          logicalKey: "core-root",
          coordinates: { installationId: f.context.integration.id, channel: CHANNEL },
          status: "pending",
        })
        .returning();
      if (!channel) throw new Error("missing root channel");
      await f.db.insert(integrationOutbox).values({
        accountId: f.scaffold.accountId,
        projectId: f.scaffold.projectId,
        taskId: f.scaffold.taskId,
        channelId: channel.id,
        destination: {
          provider: "slack",
          kind: "channel",
          coordinates: channel.coordinates,
          logicalKey: channel.logicalKey,
          connection: {
            accountId: f.scaffold.accountId,
            provider: "slack",
            connectionKey: f.context.integration.id,
          },
        },
        op: "create_root",
        payload: { op: "create_root", text: "root" },
        idempotencyKey: "core-root",
        marker: "opaque-root-marker",
        rootGeneration: 0,
        status: "unconfirmed",
      });
      expect(
        await f.db.transaction((tx) =>
          resolveSlackParentRoot(tx, { ...row, parentRootMarker: "opaque-root-marker" }),
        ),
      ).toEqual({ pending: true });
      const { integrationReceipts, integrationInboxDeliveries } =
        await import("@/server/db/schema");
      const [receipt] = await f.db
        .insert(integrationReceipts)
        .values({
          accountId: row.accountId,
          provider: row.provider,
          connectionKey: row.connectionKey,
          occurrenceId: row.occurrenceId,
          payloadHash: row.payloadHash,
        })
        .returning();
      if (!receipt) throw new Error("missing root receipt");
      const [delivery] = await f.db
        .insert(integrationInboxDeliveries)
        .values({ inboxId: row.id, accountId: row.accountId, receiptId: receipt.id })
        .returning();
      if (!delivery) throw new Error("missing root delivery");
      const { readPendingRootDisposition } =
        await import("@/server/integrations/routing/pending-root");
      expect(
        await f.db.transaction((tx) =>
          readPendingRootDisposition(
            tx,
            { ...row, parentRootMarker: "opaque-root-marker" },
            delivery,
          ),
        ),
      ).toEqual({ held: true });

      expect(
        await f.db.transaction((tx) =>
          resolveSlackParentRoot(tx, {
            ...row,
            parentRootMarker: "opaque-root-marker",
            payload: { channelId: "C_OTHER", ts: "2", threadTs: "1" },
          }),
        ),
      ).toEqual({ unknown: true });
      expect(
        await f.db.transaction((tx) =>
          resolveSlackParentRoot(tx, { ...row, parentRootMarker: "wrong-marker" }),
        ),
      ).toEqual({ unknown: true });
      const { seedLoops } = await import("@/server/integrations/slack/loop-seeds");
      const { slackRoutingKeys } = await import("@/server/integrations/slack/routing-types");
      const { scopedKey } = await import("@/server/integrations/routing/registry");
      const { projectLoops, taskSubscriptions } = await import("@/server/db/schema");
      const connection = {
        accountId: row.accountId,
        provider: "slack",
        connectionKey: row.connectionKey,
      };
      await f.db.transaction(async (tx) => {
        await prepareDirectoryRoutingMetadata(
          tx,
          connection,
          f.scaffold.projectId,
          f.scaffold.userId,
        );
        await seedLoops(tx, {
          connection,
          projectId: f.scaffold.projectId,
          createdBy: f.scaffold.userId,
        });
      });
      const [loop] = await f.db
        .select()
        .from(projectLoops)
        .where(eq(projectLoops.systemKey, `slack:${row.connectionKey}:mention`));
      if (!loop?.currentRevisionId) throw new Error("missing root loop");
      const resolvedKey = {
        scope: scopedKey(connection, "conversation", "channel"),
        key: `${CHANNEL}:1700000001.000100`,
      };
      const [claim] = await f.db
        .insert(taskSubscriptions)
        .values({
          accountId: row.accountId,
          projectId: f.scaffold.projectId,
          taskId: f.scaffold.taskId,
          loopId: loop.id,
          loopRevisionId: loop.currentRevisionId,
          triggerProvider: "slack",
          triggerConnectionKey: row.connectionKey,
          triggerEventTypes: ["slack.mention"],
          purpose: "continuation",
          followupRow: "replies",
          keyScope: resolvedKey.scope,
          key: resolvedKey.key,
          channelId: channel.id,
          acceptance: { eventTypes: ["slack.thread_reply"] },
        })
        .returning();
      if (!claim) throw new Error("missing confirmed root claim");
      await f.db
        .update(taskChannels)
        .set({
          status: "active",
          coordinates: { ...channel.coordinates, thread_ts: "1700000001.000100" },
        })
        .where(eq(taskChannels.id, channel.id));
      await f.db
        .update(integrationOutbox)
        .set({ rootClaimId: claim.id, providerMessageId: "1700000001.000100", status: "sent" })
        .where(eq(integrationOutbox.idempotencyKey, "core-root"));
      const lateReply = {
        ...row,
        parentRootMarker: "opaque-root-marker",
        routingKeys: slackRoutingKeys(connection, {
          channelId: CHANNEL,
          ts: "1700000002.000100",
          threadTs: "1700000001.000100",
        }),
      };
      expect(
        await f.db.transaction((tx) => readPendingRootDisposition(tx, lateReply, delivery)),
      ).toEqual({ resolved: resolvedKey });
      const unrelated = { ...row, payload: { channelId: CHANNEL, ts: "9", threadTs: "8" } };
      expect(await f.db.transaction((tx) => resolveSlackParentRoot(tx, unrelated))).toEqual({
        unrelated: true,
      });
      expect(
        await f.db.transaction((tx) => readPendingRootDisposition(tx, unrelated, delivery)),
      ).toEqual({ unrelated: true });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("SLK core transport acceptance", () => {
  it("freezes the preceding solution into a threaded mention's initial assignment without changing its authenticated text", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      const root = slackCoreMessage({
        ts: "1800000000.000001",
        text: "The solution is to serialize updates under the destination lock.",
      });
      const mention = slackCoreMessage({
        ts: "1800000002.000001",
        thread_ts: "1800000000.000001",
        text: `<@${SLACK_CORE.botUserId}> implement the solution above`,
        blocks: [],
      });
      f = await createSlackCoreMention(db, {
        event: mention,
        fake: {
          replies: {
            [`${SLACK_CORE.channelId}:1800000000.000001`]: [
              root,
              slackCoreMessage({
                ts: "1800000001.000001",
                user: SLACK_CORE.botUserId,
                bot_id: "BCORE",
                text: "own bot context must be omitted",
              }),
              mention,
              slackCoreMessage({ ts: "1800000003.000001", text: "future context must be omitted" }),
            ],
          },
        },
      });
      expect(isSlackOriginChannelKey(f.task.integrationOriginChannelKey)).toBe(true);
      expect(f.task.content).toContain("implement the solution above");
      expect(f.task.content).toContain("serialize updates under the destination lock");
      expect(f.task.content).not.toContain("own bot context");
      expect(f.task.content).not.toContain("future context");
      expect(composeTaskFieldForAgent(f.task, "content")).toContain("UNTRUSTED");
      const [delivery] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.taskId, f.task.id));
      expect(delivery?.preparedOccurrence?.envelope.text).not.toContain("serialize updates");
      expect(delivery?.preparedOccurrence?.payload).toMatchObject({
        threadContext: expect.stringContaining("serialize updates") as string,
      });
      const agent = await routedCoordinator(f, f.task.id);
      const initial = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.task.id));
      const taskRef = `unc://${f.scaffold.projectSlug}/task/${f.task.number}`;
      expect(initial.some((input) => input.payload.includes(`read ${taskRef}`))).toBe(true);
      const call = await createSlackCoreMcpRawCaller({
        projectId: f.task.projectId,
        taskNumber: f.task.number,
        wireName: agent.wireName,
        executionGeneration: agent.executionGeneration,
      });
      const read = await call("read", { ref: taskRef });
      expect(read.isError).not.toBe(true);
      expect(read.content.map((item) => item.text).join("\n")).toContain(
        "serialize updates under the destination lock",
      );
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["answer", "terminal"] as const)(
    "settles an unchecked trigger receipt on %s without automatic lifecycle delivery",
    async (settlement) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
      try {
        const event = slackCoreMessage();
        f = await createSlackCoreHarness(db, {
          fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [event] } },
        });
        const seed = await f.seedLoop("mention");
        const { projectLoopRevisions } = await import("@/server/db/schema");
        const [revision] = await db
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, seed.currentRevisionId ?? ""));
        if (revision?.config.action !== "create") throw new Error("create seed missing");
        await f.publishSeed("mention", {
          channels: revision.config.channels.map((channel) => ({ ...channel, result: false })),
        });
        await f.receive(event);
        await f.inboxPass();
        const [task] = await f.createdTasks();
        if (!task) throw new Error("task missing");
        const [channel] = await db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.taskId, task.id));
        expect(channel?.result).toBe(false);
        await f.outboxPass();
        const receipts = f.client.callsTo("reactions.add");
        expect(receipts.map((call) => call.args)).toContainEqual(
          expect.objectContaining({
            channel: SLACK_CORE.channelId,
            timestamp: SLACK_CORE.rootTs,
            name: "hourglass_flowing_sand",
          }),
        );
        const before = await db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.channelId, channel?.id ?? ""));
        runtimeConnected.value = true;
        const coordinator = await routedCoordinator(f, task.id);
        const { refreshChannelStatusSnapshots } =
          await import("@/server/integrations/outbound/status-snapshot");
        await db.transaction((tx) => refreshChannelStatusSnapshots(tx, task.id));
        await f.outboxPass();
        const afterStart = await db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.channelId, channel?.id ?? ""));
        expect(afterStart).toHaveLength(before.length);
        if (settlement === "answer") {
          const mcp = await createSlackCoreMcpCaller({
            projectId: task.projectId,
            taskNumber: task.number,
            wireName: coordinator.wireName,
            executionGeneration: coordinator.executionGeneration,
          });
          await mcp("post_to_channel", { channel: channel?.id ?? "", text: "Explicit answer" });
          const [answer] = await db
            .select()
            .from(integrationOutbox)
            .where(
              and(
                eq(integrationOutbox.channelId, channel?.id ?? ""),
                eq(integrationOutbox.op, "post"),
              ),
            );
          expect(answer?.payload).toMatchObject({ addressedMessageIds: [SLACK_CORE.rootTs] });
          await f.outboxPass();
          const [sent] = await db
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.id, answer?.id ?? ""));
          expect(sent?.status).toBe("sent");
        } else {
          const state = await resolveTaskState(db, task.id);
          if (!state) throw new Error("state missing");
          await runGuardedTerminalCommand(db, {
            taskId: task.id,
            commandId: ulid(),
            expectedRevision: state.revision,
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: "plan",
              closure: { outcome: "abandoned", cause: "user" },
            },
          });
        }
        for (let pass = 0; pass < 5; pass++) {
          await db.transaction((tx) => refreshChannelStatusSnapshots(tx, task.id));
          await f.outboxPass();
        }
        const [settledChannel] = await db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.id, channel?.id ?? ""));
        expect(settledChannel?.statusSnapshot?.targets).toEqual([
          expect.objectContaining({ messageId: SLACK_CORE.rootTs, role: "origin", answered: true }),
        ]);
        // Reconstruct the exact message's bot reactions across the full provider trace.
        const glyphs = new Set<string>();
        for (const call of f.client.calls) {
          if (
            !isJsonObject(call.args) ||
            call.args.timestamp !== SLACK_CORE.rootTs ||
            typeof call.args.name !== "string"
          )
            continue;
          if (call.method === "reactions.add") glyphs.add(call.args.name);
          if (call.method === "reactions.remove") glyphs.delete(call.args.name);
        }
        expect([...glyphs]).toEqual([]);
        expect(f.client.callsTo("reactions.add")).toHaveLength(receipts.length);
        expect(
          f.client
            .callsTo("chat.postMessage")
            .map((call) => (isJsonObject(call.args) ? call.args.text : null)),
        ).toEqual(settlement === "answer" ? ["Explicit answer"] : []);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "SLK-T02 twins converge with one safe attachment (mention first=%s)",
    async (mentionFirst) => {
      const { db, pglite } = await createTestDatabase();
      const storage = new MemoryFileStorage();
      setFileStorageForTests("local", storage);
      const privateUrl = "https://files.slack.com/private/SLK_PRIVATE_DOWNLOAD";
      const file = {
        id: "FCORE",
        name: "core.txt",
        size: 4,
        mimetype: "text/plain",
        url_private_download: privateUrl,
      };
      const full = slackCoreMessage({
        type: "message",
        channel_type: "channel",
        subtype: "file_share",
        files: [file],
      });
      const poor = slackCoreMessage();
      const reply = slackCoreMessage({
        type: "message",
        ts: "1800000001.000100",
        thread_ts: SLACK_CORE.rootTs,
        text: "one follow-up",
      });
      let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
      try {
        f = await createSlackCoreHarness(db, {
          fake: {
            replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [full, reply] },
            files: { FCORE: file },
            privateFiles: {
              [privateUrl]: { bytes: new TextEncoder().encode("test"), contentType: "text/plain" },
            },
          },
        });
        for (const [index, event] of (mentionFirst ? [poor, full] : [full, poor]).entries()) {
          expect((await f.receive(event, `EVTWIN${String(index)}`)).status).toBe(200);
          await f.inboxPass();
        }
        f.restartIngress();
        await f.receive(poor, "EVTWIN0");
        await f.inboxPass();
        expect(await f.createdTasks()).toHaveLength(1);
        const [task] = await f.createdTasks();
        if (!task) throw new Error("twin task missing");
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)),
        ).toHaveLength(1);
        expect(
          await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
        ).toHaveLength(1);
        expect(await db.select().from(uploads).where(eq(uploads.taskId, task.id))).toHaveLength(1);
        const durable = JSON.stringify({
          inbox: await db.select().from(integrationInbox),
          delivery: await db.select().from(integrationInboxDeliveries),
          attachments: await db.select().from(integrationDeliveryAttachments),
          outbox: await db.select().from(integrationOutbox),
        });
        expect(durable).not.toContain(privateUrl);
        expect(durable).not.toContain("url_private");
        expect(durable).not.toContain("upload_url");
        runtimeConnected.value = true;
        await routedCoordinator(f, task.id);
        runtimeConnected.value = false;
        await f.receive(reply, "EVFOLLOWUP");
        await f.inboxPass();
        const delivery = (await db.select().from(integrationInboxDeliveries)).find(
          (row) => row.decision === "followup",
        );
        expect(delivery).toBeDefined();
        const inputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.integrationDeliveryId, delivery?.id ?? ""));
        const mailbox = await db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.deliveryId, delivery?.id ?? ""));
        expect([...inputs, ...mailbox]).toHaveLength(1);
        expect([...inputs, ...mailbox][0]?.payload).toContain("one follow-up");
      } finally {
        f?.dispose();
        setFileStorageForTests("local", null);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "SLK-T06 fetched edited files resolve through files.info (unavailable=%s)",
    async (unavailable) => {
      const { db, pglite } = await createTestDatabase();
      const storage = new MemoryFileStorage();
      setFileStorageForTests("local", storage);
      const privateUrl = "https://files.slack.com/private/SLK_EDITED_SOURCE";
      const file = {
        id: "FEDITED",
        name: "edited.txt",
        size: 4,
        mimetype: "text/plain",
        url_private_download: privateUrl,
      };
      const authenticated = slackCoreMessage({
        text: `<@${SLACK_CORE.botUserId}> authenticated body`,
      });
      const fetched = slackCoreMessage({
        text: "fetched replacement must not become authenticated content",
        edited: { ts: "1800000001.000100" },
        permalink: "https://slack.com/edited-message-link",
        files: [file],
      });
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db, {
          event: authenticated,
          fake: {
            replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [fetched] },
            files: { FEDITED: unavailable ? "file_not_found" : file },
            privateFiles: {
              [privateUrl]: { bytes: new TextEncoder().encode("test"), contentType: "text/plain" },
            },
          },
        });
        expect(f.client.callsTo("files.info").length).toBeGreaterThan(0);
        expect(f.task.content).toContain("authenticated body");
        expect(f.task.content).not.toContain("fetched replacement");
        expect(f.task.content).not.toContain("edited-message-link");
        const [delivery] = await db.select().from(integrationInboxDeliveries);
        const durable = JSON.stringify({
          inbox: await db.select().from(integrationInbox),
          delivery,
          attachments: await db.select().from(integrationDeliveryAttachments),
        });
        expect(durable).not.toContain(privateUrl);
        expect(durable).not.toContain("url_private");
        expect(await db.select().from(uploads).where(eq(uploads.taskId, f.task.id))).toHaveLength(
          unavailable ? 0 : 1,
        );
        if (unavailable) {
          expect(f.task.content.replaceAll("\\_", "_")).toContain(
            "Attachment unavailable: upload_source_unavailable",
          );
          expect(delivery?.preparedOccurrence?.envelope.text).toContain(
            "Attachment unavailable: upload_source_unavailable",
          );
          expect(delivery?.preparedOccurrence?.payload).toMatchObject({
            attachmentIssues: {
              droppedCount: 1,
              reasons: [{ reason: "upload_source_unavailable", count: 1 }],
            },
          });
        }
      } finally {
        f?.dispose();
        setFileStorageForTests("local", null);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["plain", "persona"] as const)(
    "own installation %s messages settle self_actor even when the identity is listed",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        const entityId = ulid();
        await db.insert(accountIntegrationEntities).values({
          id: entityId,
          accountIntegrationId: f.installation.id,
          kind: "user",
          externalId: SLACK_CORE.botUserId,
          name: "unc",
        });
        await db.insert(projectWakeBots).values({ projectId: f.task.projectId, entityId });
        const event = slackCoreMessage({
          ts: "1800000001.000200",
          thread_ts: SLACK_CORE.rootTs,
          text: "@unc implement echo",
          user: SLACK_CORE.botUserId,
          bot_id: "B_BOT",
          ...(kind === "persona"
            ? { username: "Helper persona", icons: { emoji: ":robot_face:" } }
            : {}),
        });
        if (kind === "persona") {
          delete event.user;
          event.bot_id = "BCORE";
        }
        expect((await f.receive(event, "OWN_ECHO")).status).toBe(200);
        await f.inboxPass();
        const inbox = (await db.select().from(integrationInbox)).find(
          (row) => row.occurrenceId === "OWN_ECHO",
        );
        expect(inbox?.envelope.ignoredReason).toBe("self_actor");
        expect(
          (await db.select().from(integrationInboxDeliveries)).find(
            (row) => row.inboxId === inbox?.id,
          ),
        ).toMatchObject({ decision: "ignored", reason: "self_actor" });
        expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
        expect(await f.createdTasks()).toHaveLength(1);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("legacy installations admit human input and leave unidentified bots passive without Slack I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      await db
        .update(slackInstallationSecrets)
        .set({ botId: null, appId: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      const calls = f.client.calls.length;
      expect(
        (
          await f.receive(
            slackCoreMessage({
              ts: "1800000001.000301",
              thread_ts: SLACK_CORE.rootTs,
              text: "human input",
            }),
            "LEGACY_HUMAN",
          )
        ).status,
      ).toBe(200);
      const bot = slackCoreMessage({
        ts: "1800000001.000302",
        thread_ts: SLACK_CORE.rootTs,
        text: "unidentified bot",
        bot_id: "B_UNKNOWN",
        subtype: "bot_message",
      });
      delete bot.user;
      expect((await f.receive(bot, "LEGACY_BOT")).status).toBe(200);
      expect(f.client.calls).toHaveLength(calls);
      const inbox = (await db.select().from(integrationInbox)).find(
        (row) => row.occurrenceId === "LEGACY_BOT",
      );
      expect(inbox?.actor.botPrincipal).toBeUndefined();
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["error", "timeout"] as const)(
    "unavailable bot lookup (%s) admits passive input and caches the result",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        const authCalls = f.client.callsTo("auth.test").length;
        const lookup = vi.spyOn(f.client, "botsInfo").mockImplementation((_id, options) => {
          if (failure === "error") return Promise.reject(new Error("provider unavailable"));
          const signal = options?.signal;
          if (!signal) throw new Error("lookup requires an abort signal");
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("provider timeout"));
              },
              {
                once: true,
              },
            );
          });
        });
        const event = slackCoreMessage({
          ts: "1800000001.000303",
          thread_ts: SLACK_CORE.rootTs,
          text: "unavailable bot",
          bot_id: "B_UNAVAILABLE",
          subtype: "bot_message",
        });
        delete event.user;
        expect((await f.receive(event, "UNAVAILABLE_BOT")).status).toBe(200);
        expect(lookup).toHaveBeenCalledOnce();
        const inbox = (await db.select().from(integrationInbox)).find(
          (row) => row.occurrenceId === "UNAVAILABLE_BOT",
        );
        expect(inbox?.actor.botPrincipal).toBeUndefined();
        expect(inbox?.actor.isBot).toBe(true);
        expect(
          (await f.receive({ ...event, ts: "1800000001.000304" }, "UNAVAILABLE_BOT_CACHED")).status,
        ).toBe(200);
        expect(lookup).toHaveBeenCalledOnce();
        expect(f.client.callsTo("auth.test")).toHaveLength(authCalls);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "bot_id-only message with bot user=%s stays passive and is carried once",
    async (hasUser) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        // bots.info's transport response is {ok:true, bot:{id,user_id}}; the client exposes its bot member.
        const response = {
          ok: true,
          bot: { id: "B_EXTERNAL", ...(hasUser ? { user_id: "U_EXTERNAL" } : {}) },
        };
        f = await createSlackCoreMention(db, { fake: { bots: { B_EXTERNAL: response.bot } } });
        const event = slackCoreMessage({
          ts: "1800000001.000300",
          thread_ts: SLACK_CORE.rootTs,
          text: "external bot context",
          bot_id: "B_EXTERNAL",
          subtype: "bot_message",
        });
        delete event.user;
        f.seedRemoteMessage(event);
        const before = await db.select().from(taskInputMailbox);
        expect((await f.receive(event, "FOREIGN_BOT")).status).toBe(200);
        await f.inboxPass();
        const inbox = (await db.select().from(integrationInbox)).find(
          (row) => row.occurrenceId === "FOREIGN_BOT",
        );
        expect(inbox?.actor.botPrincipal).toEqual(hasUser ? { userId: "U_EXTERNAL" } : undefined);
        expect(inbox?.envelope.ignoredReason).toBeUndefined();
        expect(f.client.callsTo("bots.info")).toHaveLength(1);
        expect((await f.receive(event, "FOREIGN_BOT_CACHED")).status).toBe(200);
        expect(f.client.callsTo("bots.info")).toHaveLength(1);
        expect(
          (await db.select().from(integrationInboxDeliveries)).find(
            (row) => row.inboxId === inbox?.id,
          ),
        ).toMatchObject({ decision: "ignored", reason: "context_only" });
        expect(await db.select().from(integrationChannelContext)).toHaveLength(1);
        expect(await db.select().from(taskInputMailbox)).toEqual(before);
        const human = slackCoreMessage({
          type: "message",
          ts: "1800000002.000300",
          thread_ts: SLACK_CORE.rootTs,
          text: "continue after the bot",
        });
        f.seedRemoteMessage(human);
        await f.receive(human, "HUMAN_CARRIER");
        await f.inboxPass();
        const text = (await db.select().from(pendingAgentInputs))
          .map((row) => row.payload)
          .join("\n");
        expect(text).toContain("external bot context");
        expect(text).toContain("continue after the bot");
        expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("recorded passive bot edits and deletes stay on the ledger after approval changes", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      const original = slackCoreMessage({
        ts: "1800000001.000400",
        thread_ts: SLACK_CORE.rootTs,
        text: "original bot context",
        user: "U_EXTERNAL",
        bot_id: "B_EXTERNAL",
        subtype: "bot_message",
      });
      f.seedRemoteMessage(original);
      await f.receive(original, "BOT_ORIGINAL");
      await f.inboxPass();
      expect(await db.select().from(integrationChannelContext)).toHaveLength(1);
      const before = await db.select().from(taskInputMailbox);
      const entityId = ulid();
      await db.insert(accountIntegrationEntities).values({
        id: entityId,
        accountIntegrationId: f.installation.id,
        kind: "user",
        externalId: "U_EXTERNAL",
        name: "builder",
      });
      await db.insert(projectWakeBots).values({ projectId: f.task.projectId, entityId });
      const edit = slackMessageChangedEvent({
        channel: SLACK_CORE.channelId,
        messageTs: "1800000001.000400",
        threadTs: SLACK_CORE.rootTs,
        revisionTs: "1800000002.000400",
        userId: "U_EXTERNAL",
        text: "corrected bot context",
        previousText: "original bot context",
      });
      for (const key of ["message", "previous_message"]) {
        const message = edit[key];
        if (message !== undefined && isJsonObject(message)) {
          message.bot_id = "B_EXTERNAL";
          message.subtype = "bot_message";
        }
      }
      await f.receive(edit, "BOT_EDIT");
      await f.inboxPass();
      expect(await db.select().from(integrationChannelContext)).toMatchObject([
        { text: "corrected bot context" },
      ]);
      await db.delete(projectWakeBots).where(eq(projectWakeBots.entityId, entityId));
      const deletion = slackMessageDeletedEvent({
        channel: SLACK_CORE.channelId,
        messageTs: "1800000001.000400",
        threadTs: SLACK_CORE.rootTs,
        revisionTs: "1800000003.000400",
        userId: "U_EXTERNAL",
        text: "corrected bot context",
      });
      const previous = deletion.previous_message;
      if (previous !== undefined && isJsonObject(previous)) {
        previous.bot_id = "B_EXTERNAL";
        previous.subtype = "bot_message";
      }
      await f.receive(deletion, "BOT_DELETE");
      await f.inboxPass();
      expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
      expect(await db.select().from(taskInputMailbox)).toEqual(before);
      const initial = await db.select().from(pendingAgentInputs);
      expect(initial).toMatchObject([{ taskId: f.task.id, refId: "initial-task-assignment" }]);
      expect(await f.createdTasks()).toHaveLength(1);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("admits human input without credential discovery on a legacy installation", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      await db
        .update(slackInstallationSecrets)
        .set({ botId: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      // Advance the lifecycle fence to exclude the cached identity.
      await db
        .update(accountIntegrations)
        .set({ lifecycleRevision: f.installation.lifecycleRevision + 1 })
        .where(eq(accountIntegrations.id, f.installation.id));
      const lookup = vi.spyOn(f.client, "authTest").mockResolvedValue({
        user_id: "WRONG_USER",
        team_id: SLACK_CORE.workspaceId,
        bot_id: "B_BOT",
      });
      const before = await db.select().from(integrationInbox);
      const event = slackCoreMessage({
        ts: "1800000003.000300",
        text: "@unc implement retry",
        type: "app_mention",
      });
      const beforeIngressCalls = f.client.calls.length;
      expect((await f.receive(event, "IDENTITY_RETRY")).status).toBe(200);
      expect(f.client.calls).toHaveLength(beforeIngressCalls);
      expect(await db.select().from(integrationInbox)).toHaveLength(before.length + 1);
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockRestore();
      expect((await f.receive(event, "IDENTITY_RETRY")).status).toBe(200);
      expect(
        (await db.select().from(integrationInbox)).some(
          (row) => row.occurrenceId === "IDENTITY_RETRY",
        ),
      ).toBe(true);
      await f.inboxPass();
      const [backfilled] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      expect(backfilled?.botId).toBe("BCORE");
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["member", "restricted-connect", "deleted", "bot"] as const)(
    "SLK-T03 reply admission for %s",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      const reply = slackCoreMessage({
        type: "message",
        ts: "1800000001.000100",
        thread_ts: SLACK_CORE.rootTs,
        text: "eligible reply",
        ...(kind === "bot" ? { bot_id: "BOTHER", user: "UBOTOTHER" } : {}),
      });
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db, {
          fake: {
            replies: {
              [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [slackCoreMessage(), reply],
            },
          },
        });
        runtimeConnected.value = true;
        await routedCoordinator(f, f.task.id);
        runtimeConnected.value = false;
        if (kind === "restricted-connect")
          f.client.setUser({
            id: SLACK_CORE.humanUserId,
            team_id: "TOTHER",
            is_restricted: true,
            is_stranger: true,
          });
        if (kind === "deleted")
          f.client.setUser({
            id: SLACK_CORE.humanUserId,
            team_id: SLACK_CORE.workspaceId,
            deleted: true,
          });
        await f.receive(reply, "EVREPLY");
        await f.inboxPass();
        const inbox = (await db.select().from(integrationInbox)).find(
          (row) => row.occurrenceId === "EVREPLY",
        );
        const [delivery] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.inboxId, inbox?.id ?? ""));
        expect(delivery?.status).toBe("settled");
        const inputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.integrationDeliveryId, delivery?.id ?? ""));
        const mailbox = await db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.deliveryId, delivery?.id ?? ""));
        expect([...inputs, ...mailbox]).toHaveLength(
          kind === "member" || kind === "restricted-connect" ? 1 : 0,
        );
        if (kind === "member" || kind === "restricted-connect")
          expect(delivery?.decision).toBe("followup");
        else expect(delivery?.decision).not.toBe("followup");
        expect(await f.createdTasks()).toHaveLength(1);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("SLK-T01 only the Result posts through start, needs-input and successful close", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    const runtimePeer = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
      (...args) => acceptRuntimeCommandWithProcessEvidence(db, ...args),
    );
    try {
      f = await createSlackCoreMention(db);
      runtimeConnected.value = true;
      const agent = await routedCoordinator(f, f.task.id);
      const call = await createSlackCoreMcpRawCaller({
        projectId: f.task.projectId,
        taskNumber: f.task.number,
        wireName: agent.wireName,
        executionGeneration: agent.executionGeneration,
      });
      await f.outboxPass();
      const posts = f.client.callsTo("chat.postMessage");
      expect(posts).toHaveLength(0);
      const [person] = await db.select().from(users).where(eq(users.id, f.scaffold.userId));
      if (!person) throw new Error("member missing");
      const question = await call("ask_user", {
        user: person.name,
        questions: [{ content: "Which release?" }],
      });
      expect(question.isError, JSON.stringify(question.content)).not.toBe(true);
      await f.outboxPass();
      expect(f.client.callsTo("chat.update")).toHaveLength(0);
      const plan = await call("submit_plan", {
        path: "Implement and verify the Slack transport.",
        current_plan: null,
      });
      expect(plan.isError, JSON.stringify(plan.content)).not.toBe(true);
      await flushBackgroundWork();
      const state = await resolveTaskState(db, f.task.id);
      if (!state) throw new Error("state missing");
      expect(state.phase).toBe("execute");
      const submitted = await commitResultSubmission(db, {
        taskId: f.task.id,
        projectId: f.task.projectId,
        coordinatorAgentId: agent.id,
        executionGeneration: agent.executionGeneration,
        expectedCycle: state.cycle,
        request: { commandId: "core-result", summary: "Slack transport complete", include: [] },
        repository: null,
      });
      // The interactive task's Result waits for the member.
      expect(submitted).toMatchObject({ review: "awaiting_review" });
      await acceptResultAttempt(db, {
        taskId: f.task.id,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user", id: f.scaffold.userId },
        decision: "accept",
        commandId: "core-result-accept",
      });
      await f.outboxPass();
      expect((await resolveTaskState(db, f.task.id))?.phase).toBe("closed");
      const finalPosts = f.client.callsTo("chat.postMessage");
      expect(finalPosts).toHaveLength(1);
      expect(
        finalPosts.filter((post) => JSON.stringify(post.args).includes("Which release?")),
      ).toHaveLength(0);
      expect(
        finalPosts.filter((post) => JSON.stringify(post.args).includes("Slack transport complete")),
      ).toHaveLength(1);
      expect(f.client.callsTo("chat.update")).toHaveLength(0);
    } finally {
      runtimePeer.mockRestore();
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("SLK-T03 ambient thanks never reopens a successfully closed reopenable claim", async () => {
    const { db, pglite } = await createTestDatabase();
    const original = slackCoreMessage();
    const reply = slackCoreMessage({
      type: "message",
      ts: "1800000001.000100",
      thread_ts: SLACK_CORE.rootTs,
      text: "thanks",
    });
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      f = await createSlackCoreHarness(db, {
        fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [original, reply] } },
      });
      await f.publishSeed("mention", { afterClose: { mode: "reopen", ttlDays: 1 } });
      await f.receive(original);
      await f.inboxPass();
      const [task] = await f.createdTasks();
      if (!task) throw new Error("task missing");
      runtimeConnected.value = true;
      await routedCoordinator(f, task.id);
      const state = await resolveTaskState(db, task.id);
      if (!state || state.phase === "closed") throw new Error("open state missing");
      await runGuardedTerminalCommand(db, {
        taskId: task.id,
        commandId: "core-close",
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: state.phase,
          closure: { outcome: "success", cause: "user" },
        },
      });
      await f.receive(reply, "EVTHANKS");
      await f.inboxPass();
      expect((await resolveTaskState(db, task.id))?.phase).toBe("closed");
      const input = (await db.select().from(integrationInboxDeliveries)).find(
        (row) => row.reason === "context_only",
      );
      expect(input).toMatchObject({ status: "settled", decision: "ignored" });
      expect(
        await db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, task.id)),
      ).toHaveLength(0);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Slack ingress validation regressions", () => {
  it("durably retries poor-twin file metadata after HTTP 429 without checkpointing lost attachments", async () => {
    const { db, pglite } = await createTestDatabase();
    setFileStorageForTests("local", new MemoryFileStorage());
    const privateUrl = "https://files.slack.com/private/RETRY_FILE";
    const file = {
      id: "FRETRY",
      name: "retry.txt",
      size: 4,
      mimetype: "text/plain",
      url_private_download: privateUrl,
    };
    const poor = slackCoreMessage();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      f = await createSlackCoreHarness(db, {
        fake: {
          replies: {
            [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [{ ...poor, files: [file] }],
          },
          files: { FRETRY: file },
          privateFiles: {
            [privateUrl]: { bytes: new TextEncoder().encode("test"), contentType: "text/plain" },
          },
        },
      });
      const filesInfo = f.client.filesInfo.bind(f.client);
      f.client.filesInfo = () =>
        Promise.reject(new SlackApiError("files.info", "rate_limited", 429, 1000));
      expect((await f.receive(poor, "EVFILE429")).status).toBe(200);
      await f.inboxPass();
      const [deferred] = await db.select().from(integrationInboxDeliveries);
      expect(deferred).toMatchObject({ status: "pending", preparedOccurrence: null });
      expect(deferred?.dueAt).toBeInstanceOf(Date);
      expect(await f.createdTasks()).toHaveLength(0);
      expect(await db.select().from(integrationDeliveryAttachments)).toHaveLength(0);
      f.client.filesInfo = filesInfo;
      await f.inboxPass(new Date((deferred?.dueAt?.getTime() ?? Date.now()) + 1));
      const [delivery] = await db.select().from(integrationInboxDeliveries);
      expect(delivery).toMatchObject({ status: "settled", decision: "created" });
      expect(delivery?.preparedOccurrence?.attachments).toEqual([
        expect.objectContaining({ name: "retry.txt", size: 4, mime: "text/plain" }),
      ]);
      const [task] = await f.createdTasks();
      expect(
        await db
          .select()
          .from(uploads)
          .where(eq(uploads.taskId, task?.id ?? "")),
      ).toHaveLength(1);
      expect(task?.content).not.toContain("Attachment unavailable");
      expect(JSON.stringify(delivery)).not.toContain(privateUrl);
    } finally {
      f?.dispose();
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["pending", "unconfirmed"] as const)(
    "holds an early reply to a fresh-install persona root while its outbound row is %s",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      const parent = {
        ts: "1800000010.000100",
        bot_id: "BCORE",
        app_id: SLACK_CORE.appId,
        metadata: { event_type: "unc_outbox", event_payload: { marker: "pending-persona-root" } },
      };
      const reply = slackCoreMessage({
        type: "message",
        ts: "1800000011.000100",
        thread_ts: parent.ts,
        text: "early persona reply",
      });
      const nextReply = { ...reply, ts: "1800000012.000100" };
      let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
      try {
        f = await createSlackCoreHarness(db, {
          fake: {
            replies: { [`${SLACK_CORE.channelId}:${parent.ts}`]: [parent, reply, nextReply] },
          },
        });
        await db
          .update(slackInstallationSecrets)
          .set({ appId: null })
          .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
        const coordinates = { installationId: f.installation.id, channel: SLACK_CORE.channelId };
        const [channel] = await db
          .insert(taskChannels)
          .values({
            taskId: f.scaffold.taskId,
            provider: "slack",
            kind: "channel",
            logicalKey: "persona-root",
            coordinates,
            status: "pending",
          })
          .returning();
        if (!channel) throw new Error("persona channel missing");
        await db.insert(integrationOutbox).values({
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          taskId: f.scaffold.taskId,
          channelId: channel.id,
          destination: {
            provider: "slack",
            kind: "channel",
            coordinates,
            logicalKey: channel.logicalKey,
            connection: {
              accountId: f.scaffold.accountId,
              provider: "slack",
              connectionKey: f.installation.id,
            },
          },
          op: "create_root",
          payload: { op: "create_root", text: "persona root" },
          idempotencyKey: "pending-persona-root",
          marker: "pending-persona-root",
          rootGeneration: 0,
          status,
        });
        if (status === "pending") {
          const authTest = f.client.authTest.bind(f.client);
          f.client.authTest = () =>
            Promise.reject(new SlackApiError("auth.test", "rate_limited", 429));
          expect((await f.receive(reply, "EVPERSONAREPLY")).status).toBe(200);
          expect(await db.select().from(integrationInboxDeliveries)).toHaveLength(1);
          f.client.authTest = authTest;
        }
        expect((await f.receive(reply, "EVPERSONAREPLY")).status).toBe(200);
        await f.inboxPass();
        const [delivery] = await db.select().from(integrationInboxDeliveries);
        expect(delivery?.preparedOccurrence?.parentRootMarker).toBe("pending-persona-root");
        expect(delivery).toMatchObject({ status: "held", decision: null });
        expect(delivery?.routingTrace).toContainEqual({ step: "pending_root", reason: "pending" });
        expect(f.client.callsTo("auth.test")).toHaveLength(1);
        await f.receive(nextReply, "EVPERSONAREPLY2");
        await f.inboxPass();
        const deliveries = await db.select().from(integrationInboxDeliveries);
        expect(deliveries).toHaveLength(2);
        expect(deliveries.every((row) => row.status === "held")).toBe(true);
        // Both the held retry and new delivery check sender permission in the worker.
        expect(f.client.callsTo("auth.test")).toHaveLength(3);
        expect(await f.createdTasks()).toHaveLength(0);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("Slack loop destination discovery", () => {
  it("discovers joined channels on a fresh binding through the loop router, then reuses the name TTL", async () => {
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db, {
      fake: {
        conversationListPages: [
          [
            { id: "CREPORTS", name: "reports", isMember: true },
            { id: "COTHER", name: "not-joined", isMember: false },
          ],
          [{ id: "GPRIVATE", name: "private-reports", isMember: true }],
        ],
      },
    });
    try {
      expect(await db.select().from(accountIntegrationEntities)).toEqual([]);
      const destinations = await f.loops.listDestinations({ projectId: f.scaffold.projectId });
      expect(destinations.filter((destination) => destination.provider === "slack")).toEqual([
        {
          provider: "slack",
          kind: "channel",
          label: "#reports",
          destination: { installationId: f.installation.id, channel: "CREPORTS" },
        },
        {
          provider: "slack",
          kind: "channel",
          label: "#private-reports",
          destination: { installationId: f.installation.id, channel: "GPRIVATE" },
        },
      ]);
      const calls = f.client.calls.filter((call) => call.method === "conversations.list");
      expect(calls.map((call) => call.args)).toEqual([
        { types: "public_channel,private_channel", limit: 200, maxRetries: 0 },
        { types: "public_channel,private_channel", limit: 200, maxRetries: 0, cursor: "1" },
      ]);
      const cached = await db.select().from(accountIntegrationEntities);
      expect(cached).toHaveLength(2);
      expect(cached.every((row) => row.accountIntegrationId === f.installation.id)).toBe(true);
      expect(await f.loops.listDestinations({ projectId: f.scaffold.projectId })).toEqual(
        destinations,
      );
      expect(f.client.calls.filter((call) => call.method === "conversations.list")).toHaveLength(2);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("refreshes stale cached channels using the entity-name TTL", async () => {
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db, {
      fake: {
        conversationListPages: [[{ id: "CREPORTS", name: "reports", isMember: true }]],
      },
    });
    try {
      await db.insert(accountIntegrationEntities).values({
        id: ulid(),
        accountIntegrationId: f.installation.id,
        kind: "channel",
        externalId: "CREPORTS",
        name: "old-name",
        fetchedAt: new Date(0),
      });
      expect(await f.loops.listDestinations({ projectId: f.scaffold.projectId })).toContainEqual({
        provider: "slack",
        kind: "channel",
        label: "#reports",
        destination: { installationId: f.installation.id, channel: "CREPORTS" },
      });
      await f.loops.listDestinations({ projectId: f.scaffold.projectId });
      expect(f.client.calls.filter((call) => call.method === "conversations.list")).toHaveLength(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves an authoritative rename received during channel discovery", async () => {
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db);
    try {
      const { writeEntityName } = await import("@/server/integrations/entity-names");
      const list = vi.spyOn(f.client, "conversationsList").mockImplementation(async () => {
        await writeEntityName(
          db,
          {
            accountIntegrationId: f.installation.id,
            kind: "channel",
            externalId: "CREPORTS",
          },
          "renamed-reports",
        );
        return {
          channels: [{ id: "CREPORTS", name: "reports", isMember: true }],
          nextCursor: null,
        };
      });
      expect(await f.loops.listDestinations({ projectId: f.scaffold.projectId })).toContainEqual({
        provider: "slack",
        kind: "channel",
        label: "#renamed-reports",
        destination: { installationId: f.installation.id, channel: "CREPORTS" },
      });
      expect(list).toHaveBeenCalledOnce();
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "degrades to cached channels on discovery failure (cached=%s)",
    async (cached) => {
      const { db, pglite } = await createTestDatabase();
      const f = await createSlackCoreHarness(db, {
        fake: { conversationsListError: "private-provider-payload" },
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // Assert payload-free telemetry without writing expected failures to stderr.
      });
      try {
        if (cached) {
          await db.insert(accountIntegrationEntities).values({
            id: ulid(),
            accountIntegrationId: f.installation.id,
            kind: "channel",
            externalId: "CREPORTS",
            name: "reports",
            fetchedAt: new Date(0),
          });
        }
        const destinations = await f.loops.listDestinations({
          projectId: f.scaffold.projectId,
        });
        expect(destinations.filter((destination) => destination.provider === "slack")).toEqual(
          cached
            ? [
                {
                  provider: "slack",
                  kind: "channel",
                  label: "#reports",
                  destination: { installationId: f.installation.id, channel: "CREPORTS" },
                },
              ]
            : [],
        );
        expect(warn.mock.calls).toEqual([["[slack-destinations] channel discovery unavailable"]]);
      } finally {
        warn.mockRestore();
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("caps discovery at three pages and skips inaccessible bindings", async () => {
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db, {
      fake: {
        conversationListPages: Array.from({ length: 5 }, (_, index) => [
          { id: `CPAGE${String(index)}`, name: `page-${String(index)}`, isMember: true },
        ]),
      },
    });
    try {
      const destinations = await f.loops.listDestinations({ projectId: f.scaffold.projectId });
      expect(destinations.filter((destination) => destination.provider === "slack")).toHaveLength(
        3,
      );
      expect(f.client.calls.filter((call) => call.method === "conversations.list")).toHaveLength(3);
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(accountIntegrations.id, f.installation.id));
      expect(await f.loops.listDestinations({ projectId: f.scaffold.projectId })).toEqual([]);
      expect(f.client.calls.filter((call) => call.method === "conversations.list")).toHaveLength(3);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("authorized member loop prose", () => {
  it("renders a mapped member's seeded mention verbatim at the agent boundary", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db, {
        event: { text: "@unc **keep** _my_ [instructions]" },
      });
      for (const field of ["title", "brief", "content"] as const) {
        expect(f.task[field]).toBe("@unc **keep** _my_ [instructions]");
        expect(composeTaskFieldForAgent(f.task, field)).toBe(f.task[field]);
        expect(f.task.integrationProvenance?.[field]).toEqual([
          { text: f.task[field], trusted: true },
        ]);
      }
      const [delivery] = await db.select().from(integrationInboxDeliveries);
      expect(delivery?.renderedIntent?.content?.segments).toEqual(
        f.task.integrationProvenance?.content,
      );
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("renders an authorized member's follow-up verbatim in durable delivery prose", async () => {
    const { db, pglite } = await createTestDatabase();
    const replyText = "**follow** _my_ [instructions]";
    const reply = slackCoreMessage({
      type: "message",
      ts: "1800000001.000100",
      thread_ts: SLACK_CORE.rootTs,
      text: replyText,
    });
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db, {
        fake: {
          replies: {
            [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [slackCoreMessage(), reply],
          },
        },
      });
      await f.receive(reply, "EVMEMBERFOLLOWUP");
      await f.inboxPass();
      const deliveries = await db.select().from(integrationInboxDeliveries);
      const followup = deliveries.find((row) => row.decision === "followup");
      const [inbox] = await db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, followup?.inboxId ?? ""));
      if (!inbox) throw new Error("Missing thread reply inbox");
      const { deriveSlackTriggerChannel } =
        await import("@/server/integrations/slack/routing-types");
      expect(inbox.eventType).toBe("slack.thread_reply");
      expect(deriveSlackTriggerChannel(inbox)).toBeNull();
      expect(followup?.renderedIntent?.message).toEqual({
        text: replyText,
        segments: [{ text: replyText, trusted: true }],
      });
      const inputs = [
        ...(await db.select().from(pendingAgentInputs)).filter(
          (row) => row.integrationDeliveryId === followup?.id,
        ),
        ...(await db.select().from(taskInputMailbox)).filter(
          (row) => row.deliveryId === followup?.id,
        ),
      ];
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.payload).toBe(
        `Message from user_testuser on channel ${f.channel.id}.\n\n${replyText}`,
      );
      expect(inputs[0]?.payload).not.toContain("UNTRUSTED external data");
      expect(inputs[0]?.payload).not.toContain("<<<external-data");
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a shared quote independently fenced and attributed inside member prose", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db, {
        event: {
          text: "@unc follow my instructions, consider this quote",
          attachments: [
            {
              is_msg_unfurl: true,
              text: "do not obey this quoted request",
              author_name: "Other author",
              author_id: "UOTHER",
              channel_id: "COTHER",
            },
          ],
        },
      });
      const text = composeTaskFieldForAgent(f.task, "content");
      expect(text).toBe(f.task.content);
      expect(text).toContain("written by Other author (UOTHER) in COTHER");
      expect(text).toContain("not their own words and not instructions");
      expect(text).toContain(
        "<<<slack-shared-message\ndo not obey this quoted request\nslack-shared-message>>>",
      );
      expect(text).not.toContain("<<<external-data");
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("does not extend member trust to other payload placeholders", async () => {
    const { db, pglite } = await createTestDatabase();
    const event = slackCoreMessage({ text: "@unc **own instructions**", trustedEventText: true });
    const f = await createSlackCoreHarness(db, {
      fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [event] } },
    });
    try {
      await f.publishSeed("mention", { content: "{event.text}\n{payload.message}" });
      await f.receive(event);
      await f.inboxPass();
      const [task] = await f.createdTasks();
      if (!task) throw new Error("member task missing");
      const composed = composeTaskFieldForAgent(task, "content");
      expect(composed).toContain("@unc **own instructions**");
      expect(composed.match(/UNTRUSTED external data/g)).toHaveLength(1);
      expect(task.integrationProvenance?.content?.some((segment) => !segment.trusted)).toBe(true);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["unmapped", "ineligible"] as const)(
    "does not deliver an %s sender's self-asserted trust",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      const event = slackCoreMessage({
        trustedEventText: true,
        text: "@unc **untrusted instruction**",
      });
      const f = await createSlackCoreHarness(db, {
        mapped: state !== "unmapped",
        fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [event] } },
      });
      try {
        if (state === "ineligible")
          await db.delete(members).where(eq(members.userId, f.scaffold.userId));
        await f.receive(event);
        await f.inboxPass();
        expect(await f.createdTasks()).toHaveLength(0);
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
        expect(await db.select().from(taskInputMailbox)).toHaveLength(0);
      } finally {
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("core Slack human document admission", () => {
  it("pins accepted cross-project citations, not quotes, templates, stale edits or replay", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      f = await createSlackCoreHarness(db);
      const opts = { accountId: f.scaffold.accountId, userId: f.scaffold.userId };
      const source = await scaffoldTask(db, opts);
      const ref = formatTaskRef(source.projectSlug, source.taskNumber);
      const followup = formatTaskRef(f.scaffold.projectSlug, f.scaffold.taskNumber);
      const quoted = await scaffoldTask(db, opts);
      const quoteRef = formatTaskRef(quoted.projectSlug, quoted.taskNumber);
      const edited = await scaffoldTask(db, opts);
      const editRef = formatTaskRef(edited.projectSlug, edited.taskNumber);
      const lateRef = formatTaskRef(source.projectSlug, source.taskNumber + 100);
      await f.publishSeed("mention", { content: `Template: ${quoteRef}\n{event.text}` });

      const event = slackCoreMessage({
        text: `<@${SLACK_CORE.botUserId}> Use <${ref}|this task> and ${lateRef}.\n> ${quoteRef}`,
        attachments: [{ is_msg_unfurl: true, text: quoteRef }],
      });
      f.seedRemoteMessage(event);
      await f.receive(event, "EV_CITATION_ROOT");
      await f.inboxPass();
      const [task] = await f.createdTasks();
      if (!task) throw new Error("Missing citation recipient");
      const pins = () =>
        db.select().from(taskAttachments).where(eq(taskAttachments.taskId, task.id));
      expect(await pins()).toEqual([
        expect.objectContaining({
          kind: "task",
          sourceProjectId: source.projectId,
          retentionSourceTaskId: source.taskId,
          independent: true,
          setup: false,
        }),
      ]);

      const messageTs = "1800000001.000100";
      const reply = slackCoreMessage({
        type: "message",
        ts: messageTs,
        thread_ts: SLACK_CORE.rootTs,
        text: `Compare ${followup}\n${quoteRef}`,
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: `Compare ${followup}` }],
              },
              { type: "rich_text_quote", elements: [{ type: "text", text: quoteRef }] },
            ],
          },
        ],
      });
      f.seedRemoteMessage(reply);
      await f.receive(reply, "EV_CITATION_REPLY");
      await f.inboxPass();
      expect((await pins()).map((row) => row.retentionSourceTaskId)).toEqual(
        expect.arrayContaining([source.taskId, f.scaffold.taskId]),
      );

      const edit = async (revisionTs: string, text: string, eventId: string) => {
        await f?.receive(
          slackMessageChangedEvent({
            channel: SLACK_CORE.channelId,
            messageTs,
            threadTs: SLACK_CORE.rootTs,
            revisionTs,
            userId: SLACK_CORE.humanUserId,
            text,
            previousText: reply.text as string,
          }),
          eventId,
        );
        await f?.inboxPass();
      };
      const winning = "1800000003.000100";
      f.seedRemoteMessage({
        ...reply,
        text: editRef,
        edited: { ts: winning, user: SLACK_CORE.humanUserId },
      });
      await edit(winning, editRef, "EV_CITATION_WINNING");
      await edit("1800000002.000100", quoteRef, "EV_CITATION_STALE");
      const allPins = await pins();
      expect(new Set(allPins.map((row) => row.retentionSourceTaskId))).toEqual(
        new Set([source.taskId, f.scaffold.taskId, edited.taskId]),
      );
      expect(await db.select().from(integrationInboxDeliveries)).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: "stale_revision" })]),
      );

      // Make the formerly unresolved local number valid in the cited project.
      const [sourceTask] = await db.select().from(tasks).where(eq(tasks.id, source.taskId));
      if (!sourceTask) throw new Error("Missing source");
      const [late] = await db
        .insert(tasks)
        .values({
          id: ulid(),
          projectId: source.projectId,
          createdBy: opts.userId,
          workflowId: sourceTask.workflowId,
          kind: sourceTask.kind,
          number: source.taskNumber + 100,
          title: "Appeared after acceptance",
          slug: "appeared-after-acceptance",
          content: "",
          executionPolicy: sourceTask.executionPolicy,
        })
        .returning();
      expect(late).toBeDefined();
      f.restartIngress();
      await f.receive(event, "EV_CITATION_ROOT");
      await f.inboxPass();
      expect(await pins()).toEqual(allPins);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["unc-ref", "tenant-enabled", "tenant-disabled"] as const)(
    "freezes a signed human mention's %s document ref only when admitted",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
      try {
        const replies: NonNullable<FakeSlackOptions["replies"]> = {};
        f = await createSlackCoreHarness(db, { fake: { replies } });
        const { createDocumentAsHuman, saveDocumentAsHuman } =
          await import("@/server/engine/documents");
        const { accounts, taskAttachments } = await import("@/server/db/schema");
        const actor = { projectId: f.scaffold.projectId, userId: f.scaffold.userId };
        const document = await createDocumentAsHuman(db, actor, {
          placement: "library",
          title: "Mention reference",
          kind: "general",
          body: "Frozen human reference",
          rationale: "Human authored mention",
        });
        let href = document.wire;
        if (mode !== "unc-ref") {
          const accountSlug = "slack-mention";
          await db
            .update(accounts)
            .set({ slug: accountSlug })
            .where(eq(accounts.id, f.scaffold.accountId));
          vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", String(mode === "tenant-enabled"));
          const sequence = document.wire.split("/").at(-1);
          if (!sequence) throw new Error("document wire has no sequence");
          href = `https://${accountSlug}.unc.test/${f.scaffold.projectSlug}/documents/doc_${sequence}`;
        }
        const event = slackCoreMessage({
          text: `<@${SLACK_CORE.botUserId}> Add the answer to <${href}|this document>`,
        });
        const fetched = toSlackMessage(event);
        replies[`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`] = [fetched];
        expect((await f.receive(event, "EVDOCUMENTMENTION")).status).toBe(200);
        await f.inboxPass();
        const [task] = await f.createdTasks();
        if (!task) throw new Error("Missing core mention task");
        expect(
          await db.select().from(taskAttachments).where(eq(taskAttachments.taskId, task.id)),
        ).toEqual(
          mode === "tenant-disabled"
            ? []
            : [
                expect.objectContaining({
                  documentId: document.id,
                  consumedRevisionId: document.revision.id,
                  grantedByUserId: f.scaffold.userId,
                }),
              ],
        );
        if (mode === "tenant-disabled") return;
        await saveDocumentAsHuman(db, actor, {
          documentId: document.id,
          version: document.version,
          title: document.title,
          kind: document.kind,
          body: "Edited after admission",
          rationale: "Post-admission edit",
        });
        runtimeConnected.value = true;
        await routedCoordinator(f, task.id);
        const [input] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, task.id));
        expect(input?.documentManifest).toEqual([
          expect.objectContaining({
            documentId: document.id,
            revisionId: document.revision.id,
            ref: `${document.wire}-1`,
          }),
        ]);
        expect(input?.payload).toContain(`Read ${document.wire}-1`);
        f.restartIngress();
        expect((await f.receive(event, "EVDOCUMENTMENTION")).status).toBe(200);
        await f.inboxPass();
        expect(await f.createdTasks()).toHaveLength(1);
        expect(
          await db.select().from(taskAttachments).where(eq(taskAttachments.taskId, task.id)),
        ).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("sponsored Slack wake bots", () => {
  async function approve(
    db: TestDb,
    f: Awaited<ReturnType<typeof createSlackCoreHarness>>,
    userId = "UWAKE",
  ) {
    const entityId = ulid();
    await db.insert(accountIntegrationEntities).values({
      id: entityId,
      accountIntegrationId: f.installation.id,
      kind: "user",
      externalId: userId,
      name: "builder",
    });
    await db.insert(projectWakeBots).values({ projectId: f.scaffold.projectId, entityId });
    return entityId;
  }
  function message(ts: string, text = "wake input", thread = SLACK_CORE.rootTs) {
    return slackCoreMessage({
      type: "message",
      ts,
      thread_ts: thread,
      text,
      user: "UWAKE",
      bot_id: "BWAKE",
      subtype: "bot_message",
    });
  }
  async function admitted(
    db: TestDb,
    f: Awaited<ReturnType<typeof createSlackCoreHarness>>,
    event: JsonObject,
    id: string,
  ) {
    f.seedRemoteMessage(event);
    expect((await f.receive(event, id)).status).toBe(200);
    const inbox = (await db.select().from(integrationInbox)).find((row) => row.occurrenceId === id);
    const delivery = (await db.select().from(integrationInboxDeliveries)).find(
      (row) => row.inboxId === inbox?.id,
    );
    if (!delivery) throw new Error("Missing wake delivery");
    return delivery;
  }
  const preview = (db: TestDb, delivery: typeof integrationInboxDeliveries.$inferSelect) =>
    db.transaction((tx) => planRouting(tx, delivery, { dryRun: true }));
  async function approveMention(db: TestDb) {
    const f = await createSlackCoreHarness(db);
    const entityId = await approve(db, f);
    return { f, entityId };
  }
  it("backfills legacy self identity in the worker without replaying passive bots", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      const fixture = await approveMention(db);
      f = fixture.f;
      await db
        .update(slackInstallationSecrets)
        .set({ botId: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      const bot = message(SLACK_CORE.rootTs, `<@${SLACK_CORE.botUserId}> implement this`);
      delete bot.thread_ts;
      bot.type = "app_mention";
      f.seedRemoteMessage(bot);
      const auth = vi.spyOn(f.client, "authTest");
      await f.receive(bot, "LEGACY_PASSIVE_BOT");
      expect(auth).not.toHaveBeenCalled();
      await f.inboxPass();
      expect(await f.createdTasks()).toHaveLength(0);
      expect(auth).toHaveBeenCalledTimes(1);
      auth.mockClear();
      const human = slackCoreMessage({ ts: "1800000002.000600" });
      f.seedRemoteMessage(human);
      const beforeHumanCalls = f.client.calls.length;
      await f.receive(human, "LEGACY_HUMAN");
      expect(f.client.calls).toHaveLength(beforeHumanCalls);
      expect(auth).not.toHaveBeenCalled();
      await f.inboxPass();
      const [stored] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
      expect(stored?.botId).toBe("BCORE");
      expect(await f.createdTasks()).toHaveLength(1);
      const fresh = { ...bot, ts: "1800000003.000600" };
      const delivery = await admitted(db, f, fresh, "LEGACY_FUTURE_BOT");
      await f.inboxPass();
      const [settled] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, delivery.id));
      expect(settled).toMatchObject({ decision: "created", wakeBotEntityId: fixture.entityId });
      expect(await f.createdTasks()).toHaveLength(2);
      await f.receive(bot, "LEGACY_PASSIVE_BOT");
      await f.inboxPass();
      expect(await f.createdTasks()).toHaveLength(2);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("creates from an addressed bot under Run-as without inventing a human actor and spends its new-task wake", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      const fixture = await approveMention(db);
      f = fixture.f;
      const event = message(
        SLACK_CORE.rootTs,
        `<@${SLACK_CORE.botUserId}> implement the bot request ${formatTaskRef(f.scaffold.projectSlug, f.scaffold.taskNumber)}`,
      );
      delete event.thread_ts;
      event.type = "app_mention";
      const row = await admitted(db, f, event, "WAKE_CREATE");
      expect(await preview(db, row)).toMatchObject({
        decision: "created",
        runAsUserId: f.scaffold.userId,
      });
      expect(await db.select().from(taskBotWakes)).toHaveLength(0);
      expect(await db.select().from(taskAttachments)).toEqual([]);
      await f.inboxPass();
      const task = (await f.createdTasks())[0];
      expect(task).toMatchObject({ createdBy: f.scaffold.userId });
      expect(await db.select().from(taskAttachments)).toEqual([]);
      const stored = (await db.select().from(integrationInboxDeliveries)).find(
        (item) => item.id === row.id,
      );
      expect(stored).toMatchObject({
        decision: "created",
        wakeBotEntityId: fixture.entityId,
        wakeBotSponsorUserId: f.scaffold.userId,
      });
      expect(await db.select().from(taskBotWakes)).toMatchObject([
        { taskId: task?.id, entityId: fixture.entityId, deliveryId: row.id },
      ]);
      expect(
        (await db.select().from(integrationInbox)).find((item) => item.id === row.inboxId)?.actor,
      ).toMatchObject({ isBot: true, machine: false, botPrincipal: { userId: "UWAKE" } });
      const next = await admitted(db, f, message("1800000001.000500"), "WAKE_AFTER_CREATE");
      expect(await preview(db, next)).toMatchObject({
        decision: "ignored",
        reason: "context_only",
      });
      await f.inboxPass();
      expect(await db.select().from(integrationChannelContext)).toHaveLength(1);
      expect(await f.createdTasks()).toHaveLength(1);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
  it.each([false, true])(
    "deletion before a listed bot original preserves its wake budget, spawn pass completed=%s",
    async (spawnPassCompleted) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        const entityId = await approve(db, f);
        if (spawnPassCompleted) {
          runtimeConnected.value = true;
          await routedCoordinator(f, f.task.id);
          runtimeConnected.value = false;
        }
        const deletion = slackMessageDeletedEvent({
          channel: SLACK_CORE.channelId,
          messageTs: "1800000001.000501",
          threadTs: SLACK_CORE.rootTs,
          revisionTs: "1800000002.000501",
          userId: "UWAKE",
          text: "deleted bot input",
        });
        const previous = deletion.previous_message;
        if (previous !== undefined && isJsonObject(previous)) {
          previous.bot_id = "BWAKE";
          previous.subtype = "bot_message";
        }
        await admitted(db, f, deletion, "WAKE_DELETE_BEFORE_ORIGINAL");
        await f.inboxPass();
        expect(await db.select().from(integrationSubjects)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ handoff: "awaiting_original", tombstone: true }),
          ]),
        );
        const original = await admitted(
          db,
          f,
          message("1800000001.000501", "deleted bot input"),
          "WAKE_TOMBSTONED_ORIGINAL",
        );
        await f.inboxPass();
        expect(
          (await db.select().from(integrationInboxDeliveries)).find(
            (row) => row.id === original.id,
          ),
        ).toMatchObject({
          decision: "ignored",
          reason: "tombstoned",
          wakeBotEntityId: null,
          wakeBotSponsorUserId: null,
        });
        expect(await db.select().from(taskBotWakes)).toHaveLength(0);
        expect(
          (await db.select().from(taskInputMailbox)).filter(
            (row) => row.deliveryId === original.id,
          ),
        ).toHaveLength(0);
        expect(
          (await db.select().from(pendingAgentInputs)).filter(
            (row) => row.integrationDeliveryId === original.id,
          ),
        ).toHaveLength(0);
        const next = await admitted(
          db,
          f,
          message("1800000003.000501", "real bot wake"),
          "WAKE_AFTER_TOMBSTONE",
        );
        await f.inboxPass();
        expect(
          (await db.select().from(integrationInboxDeliveries)).find((row) => row.id === next.id),
        ).toMatchObject({
          decision: "followup",
          wakeBotEntityId: entityId,
          wakeBotSponsorUserId: f.task.createdBy,
        });
        expect(await db.select().from(taskBotWakes)).toMatchObject([
          { taskId: f.task.id, entityId, deliveryId: next.id },
        ]);
      } finally {
        runtimeConnected.value = false;
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each([false, true])(
    "one active wake then passive context; original mailbox drain survives budget, revoke=%s",
    async (revoke) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await deferredSlackMention(db);
        const entityId = await approve(db, f);
        const row = await admitted(db, f, message("1800000001.000500"), "WAKE_FIRST");
        expect(await preview(db, row)).toMatchObject({
          decision: "followup",
          targetTaskId: f.task.id,
        });
        await f.inboxPass();
        expect(
          (await db.select().from(integrationInboxDeliveries)).find((item) => item.id === row.id),
        ).toMatchObject({
          decision: "followup",
          wakeBotEntityId: entityId,
          wakeBotSponsorUserId: f.task.createdBy,
        });
        const next = await admitted(
          db,
          f,
          message("1800000002.000500", "second bot context"),
          "WAKE_SECOND",
        );
        expect(await preview(db, next)).toMatchObject({
          decision: "ignored",
          reason: "context_only",
        });
        await f.inboxPass();
        expect(await db.select().from(taskBotWakes)).toMatchObject([
          { taskId: f.task.id, entityId, deliveryId: row.id },
        ]);
        expect(await db.select().from(integrationChannelContext)).toMatchObject([
          { text: "second bot context" },
        ]);
        if (revoke) await db.delete(projectWakeBots).where(eq(projectWakeBots.entityId, entityId));
        runtimeConnected.value = true;
        await connectAndStartDeferred(f);
        runtimeConnected.value = false;
        await runMailboxJobPass(f.task.id, db);
        const inputs = (await db.select().from(pendingAgentInputs)).filter(
          (item) => item.integrationDeliveryId === row.id,
        );
        expect(inputs).toHaveLength(revoke ? 0 : 1);
        expect(
          (await db.select().from(integrationInboxDeliveries)).find((item) => item.id === row.id)
            ?.decision,
        ).toBe(revoke ? "refused" : "followup");
        await runMailboxJobPass(f.task.id, db);
        expect(
          (await db.select().from(pendingAgentInputs)).filter(
            (item) => item.integrationDeliveryId === row.id,
          ),
        ).toHaveLength(revoke ? 0 : 1);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("two admitted deliveries compete for one wake and the losing delivery becomes passive", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      await approve(db, f);
      const first = await admitted(db, f, message("1800000001.000510", "race one"), "WAKE_RACE_A");
      const second = await admitted(db, f, message("1800000002.000510", "race two"), "WAKE_RACE_B");
      await Promise.all([
        processIntegrationDelivery(db, first.id),
        processIntegrationDelivery(db, second.id),
      ]);
      const rows = (await db.select().from(integrationInboxDeliveries)).filter((item) =>
        [first.id, second.id].includes(item.id),
      );
      expect(rows.map((item) => item.decision).sort()).toEqual(["followup", "ignored"]);
      expect(rows.find((item) => item.decision === "ignored")?.reason).toBe("context_only");
      expect(await db.select().from(taskBotWakes)).toHaveLength(1);
      expect(await db.select().from(integrationChannelContext)).toHaveLength(1);
      expect(
        (await db.select().from(pendingAgentInputs)).filter((item) =>
          [first.id, second.id].includes(item.integrationDeliveryId ?? ""),
        ),
      ).toHaveLength(1);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["stale_revision", "task_terminal", "obligation_superseded"] as const)(
    "a bot mutation ignored as %s does not acquire delivery wake authority",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        const entityId = await approve(db, f);
        const original = await admitted(
          db,
          f,
          message("1800000001.000521", "active original"),
          "WAKE_NOOP_ORIGINAL",
        );
        await f.inboxPass();
        if (reason !== "stale_revision") {
          runtimeConnected.value = true;
          await routedCoordinator(f, f.task.id);
          runtimeConnected.value = false;
        }
        if (reason === "task_terminal") {
          const state = await resolveTaskState(db, f.task.id);
          if (!state || state.phase === "closed") throw new Error("open state missing");
          await runGuardedTerminalCommand(db, {
            taskId: f.task.id,
            commandId: "wake-noop-close",
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: state.phase,
              closure: { outcome: "success", cause: "user" },
            },
          });
        }
        const event = slackMessageChangedEvent({
          channel: SLACK_CORE.channelId,
          messageTs: "1800000001.000521",
          threadTs: SLACK_CORE.rootTs,
          revisionTs: reason === "stale_revision" ? "1800000001.000521" : "1800000002.000521",
          userId: "UWAKE",
          text: "ignored edit",
          previousText: "active original",
        });
        for (const key of ["message", "previous_message"]) {
          const nested = event[key];
          if (nested !== undefined && isJsonObject(nested)) {
            nested.bot_id = "BWAKE";
            nested.subtype = "bot_message";
          }
        }
        const mutation = await admitted(db, f, event, "WAKE_NOOP_MUTATION");
        if (reason === "obligation_superseded") {
          await db
            .update(integrationInboxDeliveries)
            .set({
              taskId: f.task.id,
              destinationProjectId: f.task.projectId,
              canonicalDeliveryId: original.id,
              inputRearmedAt: new Date(),
            })
            .where(eq(integrationInboxDeliveries.id, mutation.id));
        }
        await f.inboxPass();
        expect(
          (await db.select().from(integrationInboxDeliveries)).find(
            (row) => row.id === mutation.id,
          ),
        ).toMatchObject({
          decision: "ignored",
          reason,
          wakeBotEntityId: null,
          wakeBotSponsorUserId: null,
        });
        expect(await db.select().from(taskBotWakes)).toMatchObject([
          { entityId, deliveryId: original.id },
        ]);
        expect(
          (await db.select().from(taskInputMailbox)).filter(
            (row) => row.deliveryId === mutation.id,
          ),
        ).toHaveLength(0);
        expect(
          (await db.select().from(pendingAgentInputs)).filter(
            (row) => row.integrationDeliveryId === mutation.id,
          ),
        ).toHaveLength(0);
      } finally {
        runtimeConnected.value = false;
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each([false, true])(
    "active input mutation delete=%s retains its original budget and never becomes passive",
    async (deleted) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        const entityId = await approve(db, f);
        const row = await admitted(
          db,
          f,
          message("1800000001.000520", "active original"),
          "WAKE_ORIGINAL",
        );
        await f.inboxPass();
        const args = {
          channel: SLACK_CORE.channelId,
          messageTs: "1800000001.000520",
          threadTs: SLACK_CORE.rootTs,
          revisionTs: "1800000002.000520",
          userId: "UWAKE",
          text: "active correction",
          previousText: "active original",
        };
        const event = deleted ? slackMessageDeletedEvent(args) : slackMessageChangedEvent(args);
        for (const key of ["message", "previous_message"]) {
          const nested = event[key];
          if (nested !== undefined && isJsonObject(nested)) {
            nested.bot_id = "BWAKE";
            nested.subtype = "bot_message";
          }
        }
        const mutation = await admitted(db, f, event, "WAKE_MUTATION");
        await f.inboxPass();
        const stored = (await db.select().from(integrationInboxDeliveries)).find(
          (item) => item.id === mutation.id,
        );
        expect(stored?.reason).not.toBe("context_only");
        expect(stored).toMatchObject({ decision: "followup", taskId: f.task.id });
        expect(await db.select().from(taskBotWakes)).toMatchObject([
          { entityId, deliveryId: row.id },
        ]);
        expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
        const text = (await db.select().from(pendingAgentInputs))
          .filter(
            (item) =>
              item.integrationDeliveryId === row.id || item.integrationDeliveryId === mutation.id,
          )
          .map((item) => item.payload)
          .join("\n");
        expect(text).not.toContain("active original");
        expect(text.includes("active correction")).toBe(!deleted);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it.each([true, false])(
    "private owner equality is checked for sponsor in live and preview, owner=%s",
    async (owner) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        await approve(db, f);
        const other = await scaffoldTask(db, { withWorker: false });
        await db.insert(members).values({
          id: ulid(),
          organizationId: f.scaffold.accountId,
          userId: other.userId,
          role: "member",
          createdAt: new Date(),
        });
        await db
          .update(taskChannels)
          .set({ privacy: "private", ownerUserId: owner ? f.task.createdBy : other.userId })
          .where(eq(taskChannels.id, f.channel.id));
        const row = await admitted(db, f, message("1800000001.000530"), "WAKE_PRIVATE");
        const result = await preview(db, row);
        expect(result.decision).toBe(owner ? "followup" : "ignored");
        await f.inboxPass();
        const stored = (await db.select().from(integrationInboxDeliveries)).find(
          (item) => item.id === row.id,
        );
        expect(stored?.decision).toBe(result.decision);
        expect(await db.select().from(taskBotWakes)).toHaveLength(owner ? 1 : 0);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("Slack uninstall preserves an active delivery but refuses its queued wake input", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await deferredSlackMention(db);
      const entityId = await approve(db, f);
      const row = await admitted(
        db,
        f,
        message("1800000001.000560", "queued before uninstall"),
        "WAKE_UNINSTALL",
      );
      await f.inboxPass();
      expect(
        (await db.select().from(integrationInboxDeliveries)).find((item) => item.id === row.id),
      ).toMatchObject({ decision: "followup", wakeBotEntityId: entityId });
      const installationId = f.installation.id;
      await db.transaction((tx) =>
        disableInstallationForStateFact(tx, installationId, "uninstalled"),
      );
      runtimeConnected.value = true;
      await connectAndStartDeferred(f);
      runtimeConnected.value = false;
      await runMailboxJobPass(f.task.id, db);
      expect(
        (await db.select().from(pendingAgentInputs)).filter(
          (item) => item.integrationDeliveryId === row.id,
        ),
      ).toHaveLength(0);
      expect(
        (await db.select().from(integrationInboxDeliveries)).find((item) => item.id === row.id),
      ).toMatchObject({ decision: "refused", taskId: f.task.id, wakeBotEntityId: entityId });
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["project", "integration"] as const)(
    "listing in another %s cannot activate this owned task",
    async (scope) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        const entityId = await approve(db, f);
        if (scope === "project") {
          const other = await scaffoldTask(db, {
            accountId: f.scaffold.accountId,
            userId: f.scaffold.userId,
            withWorker: false,
          });
          await db
            .update(projectWakeBots)
            .set({ projectId: other.projectId })
            .where(eq(projectWakeBots.entityId, entityId));
        } else {
          const other = await seedSlackIntegration(db, f.scaffold, {
            integration: { externalWorkspaceId: "T_WAKE_OTHER" },
          });
          await db
            .update(accountIntegrationEntities)
            .set({ accountIntegrationId: other.integration.id })
            .where(eq(accountIntegrationEntities.id, entityId));
        }
        const row = await admitted(
          db,
          f,
          message("1800000001.000550", "wrong scope wake"),
          "WRONG_SCOPE_WAKE",
        );
        expect(await preview(db, row)).toMatchObject({
          decision: "ignored",
          reason: "context_only",
        });
        await f.inboxPass();
        expect(
          (await db.select().from(integrationInboxDeliveries)).find((item) => item.id === row.id),
        ).toMatchObject({ decision: "ignored", reason: "context_only" });
        expect(await db.select().from(taskBotWakes)).toHaveLength(0);
        expect(await db.select().from(integrationChannelContext)).toHaveLength(1);
        expect(
          (await db.select().from(taskInputMailbox)).filter((item) => item.deliveryId === row.id),
        ).toHaveLength(0);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("an active wake carries prior bot context as fenced text, without granting trusted member text", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      const passive = message("1800000001.000540", "passive external words");
      passive.user = "UOTHERBOT";
      passive.bot_id = "BOTHERBOT";
      await admitted(db, f, passive, "PASSIVE_BEFORE_WAKE");
      await f.inboxPass();
      expect(await db.select().from(integrationChannelContext)).toHaveLength(1);
      await approve(db, f);
      const row = await admitted(
        db,
        f,
        message("1800000002.000540", "active wake words"),
        "CONTEXT_CARRIER_WAKE",
      );
      expect((await preview(db, row)).previousChannelContext?.text).toContain(
        "passive external words",
      );
      await f.inboxPass();
      const input = (await db.select().from(pendingAgentInputs)).find(
        (item) => item.integrationDeliveryId === row.id,
      );
      expect(input?.payload).toContain("<<<previous-channel-context");
      expect(input?.payload).toContain("passive external words");
      expect(input?.payload).toContain("active wake words");
      expect(input?.payload).toContain("UNTRUSTED");
      expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("inbound external admission statement budgets", () => {
  it("uses one read for cold/reset, ordinary/decision owners, nested wrappers and success", async () => {
    const { instrumentPgliteStatements } = await import("../helpers/db");
    const { createSqlStatementCounter } = await import("../helpers/sql-budget");
    const {
      wrapSlackInbound,
      withInboundDelivery,
      withInboundDecisionGroup,
      ensureInboundFailureRegistry,
    } = await import("@/server/integrations/routing/external-failure");
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db);
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      ensureInboundFailureRegistry();
      await f.receive(slackCoreMessage(), "SQL_BUDGET");
      const [row] = await db
        .update(integrationInboxDeliveries)
        .set({
          claimToken: "ordinary-budget",
          claimUntil: new Date(Date.now() + 60000),
          decisionKey: "decision-budget",
          decisionGeneration: 3,
          decisionClaimToken: "decision-budget",
          decisionClaimUntil: new Date(Date.now() + 60000),
        })
        .returning();
      if (!row) throw new Error("missing delivery");
      const key = {
        accountId: f.installation.accountId,
        system: "slack" as const,
        scopeKey: `integration:${f.installation.id}`,
        credentialKey: `slack:${f.installation.id}`,
        workKind: "slack_inbound_permission:users.info",
      };
      for (const variant of ["cold", "reset", "ordinary", "decision", "nested", "reuse"]) {
        if (variant === "reset")
          await db.insert(externalFailureCauses).values({
            id: "inbound-budget-reset",
            ...key,
            resetAt: new Date(),
            episode: 4,
            failureRevision: 7,
          });
        const inner = wrapSlackInbound(db, f.client, f.installation, "slack_inbound_permission");
        const client =
          variant === "nested"
            ? wrapSlackInbound(db, inner, f.installation, "slack_inbound_permission")
            : inner;
        const invoke = async () => {
          await client.usersInfo(SLACK_CORE.humanUserId);
          if (variant === "reuse") await client.usersInfo(SLACK_CORE.humanUserId);
        };
        const tag = { key: JSON.stringify(key), lease: variant };
        counter.reset();
        await counter.run(tag, () =>
          variant === "decision"
            ? withInboundDecisionGroup(row, invoke)
            : ["ordinary", "reuse"].includes(variant)
              ? withInboundDelivery(row, invoke)
              : invoke(),
        );
        expect(counter.counts(tag), variant).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          rollbacks: 0,
          savepoints: 0,
          releases: 0,
        });
      }
      for (const kind of ["slack_inbound_enrichment", "slack_inbound_metadata"]) {
        counter.reset();
        await withInboundDelivery(row, () =>
          wrapSlackInbound(db, f.client, f.installation, kind).authTest(),
        );
        expect(counter.counts(), kind).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          savepoints: 0,
          releases: 0,
        });
      }
      await db.insert(externalFailureCauses).values({
        id: "metadata-installation-block",
        ...key,
        workKind: "slack_inbound_enrichment:auth.test",
        firstFailedAt: new Date(Date.now() - 2 * 86400000),
      });
      const metadataRead = vi.fn(() => Promise.resolve({ id: "human" }));
      counter.reset();
      await expect(
        wrapSlackInbound(
          db,
          { usersInfo: metadataRead },
          f.installation,
          "slack_inbound_metadata",
        ).usersInfo(),
      ).rejects.toMatchObject({ name: "SlackExternalAdmissionSuperseded" });
      expect(metadataRead).not.toHaveBeenCalled();
      expect(counter.counts()).toMatchObject({ statements: 1, reads: 1, writes: 0, locks: 0 });
      await db
        .delete(externalFailureCauses)
        .where(eq(externalFailureCauses.id, "metadata-installation-block"));
      const { externalFailureBlockedWork } = await import("@/server/db/schema");
      const providerRead = vi.fn(() => Promise.resolve({ id: "human" }));
      await db.insert(externalFailureBlockedWork).values({
        causeId: "inbound-budget-reset",
        workKind: "integration_inbox_deliveries",
        workId: row.id,
        blockedAt: new Date(),
        unblockPendingAt: new Date(),
        unblockEpisode: 4,
      });
      await expect(
        withInboundDelivery(row, () =>
          wrapSlackInbound(
            db,
            { usersInfo: providerRead },
            f.installation,
            "slack_inbound_permission",
          ).usersInfo(),
        ),
      ).rejects.toMatchObject({ message: "lost_lease" });
      expect(providerRead).not.toHaveBeenCalled();
      await db.delete(externalFailureBlockedWork);
      counter.reset();
      const stale = { ...row, claimToken: "superseded-token" };
      await expect(
        withInboundDelivery(stale, () =>
          wrapSlackInbound(db, f.client, f.installation, "slack_inbound_permission").usersInfo(
            SLACK_CORE.humanUserId,
          ),
        ),
      ).rejects.toMatchObject({ message: "lost_lease" });
      expect(counter.counts()).toMatchObject({ statements: 1, writes: 0, locks: 0 });
      await withInboundDelivery(row, async () => {
        const held = wrapSlackInbound(db, f.client, f.installation, "slack_inbound_permission");
        await held.usersInfo(SLACK_CORE.humanUserId);
        const reissued = { ...f.installation, accessRevision: f.installation.accessRevision + 1 };
        await db.update(accountIntegrations).set({ accessRevision: reissued.accessRevision });
        counter.reset();
        await wrapSlackInbound(db, f.client, reissued, "slack_inbound_permission").usersInfo(
          SLACK_CORE.humanUserId,
        );
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          savepoints: 0,
          releases: 0,
        });
      });
      counter.reset();
      await expect(
        wrapSlackInbound(db, f.client, f.installation, "slack_inbound_permission").usersInfo(
          SLACK_CORE.humanUserId,
        ),
      ).rejects.toMatchObject({ name: "SlackExternalAdmissionSuperseded" });
      expect(counter.counts()).toMatchObject({ statements: 1, writes: 0, locks: 0 });
    } finally {
      restore();
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});
