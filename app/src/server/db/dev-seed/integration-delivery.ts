import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { EventPayloadJson, IntegrationInputPresentationJson } from "@/server/db/json-types";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import {
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  projectIntegrations,
  taskChannels,
  tasks,
  type EventSource,
} from "@/server/db/schema";
import { insertTaskEventRowsUnpublished, mintTaskEventId } from "@/server/engine/events";
import { formatIntegrationInputSource } from "@/server/engine/messages/channels";
import { withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { formatUserWire } from "@/server/ids/wire";
import { writeEntityName } from "@/server/integrations/entity-names";
import { forgeItemChannel } from "@/server/integrations/forge/items";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { formatForAgent } from "@/server/integrations/routing/template-language/render";
import {
  createSlackInstallationStorage,
  writeSlackBindingSettingsRow,
} from "@/server/integrations/slack/provider-storage";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";

/** A display-only channel and journal fixture, with no inbound or outbound jobs. */
export async function seedIntegrationDeliveryShowcase(
  db: AppDb,
  input: {
    taskId: string;
    accountId: string;
    projectId: string;
    workflowId: string;
    userId: string;
    mappedMember: { userId: string; handle: string };
  },
): Promise<void> {
  const { taskId, accountId, projectId, workflowId, userId, mappedMember } = input;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  const [agent] = await db.select().from(agents).where(eq(agents.taskId, taskId));
  if (!task || !agent) throw new Error("Missing integration showcase task or coordinator");

  const installationId = ulid();
  const bindingId = ulid();
  const slackId = randomUUID();
  const githubId = randomUUID();
  const coordinates = {
    installationId,
    channel: "C0SHOWCASE",
    thread_ts: "1796880000.000100",
  };
  const slackKey = channelLogicalKey({
    provider: "slack",
    kind: "thread",
    destination: coordinates,
    result: false,
    triggerOrigin: false,
  });
  const github = forgeItemChannel(
    {
      provider: "github",
      accountId,
      config: { via: "pat", projectId },
      repository: {
        host: "github.com",
        id: "123456",
        fullPath: "dev-org/web-app",
        url: "https://github.com/dev-org/web-app",
      },
      lifecycleRevision: null,
      accessRevision: null,
      secretId: null,
      secretUpdatedAt: null,
    },
    { targetKind: "pr", number: 42 },
  );
  await db.transaction(async (tx) => {
    await lockAccountNotDeleting(tx, accountId);
    const now = new Date();
    await tx.insert(accountIntegrations).values({
      id: installationId,
      accountId,
      provider: "slack",
      displayName: "Dev Slack workspace",
      accessMode: "selected_projects",
      createdBy: userId,
    });
    await tx.insert(accountIntegrationProjects).values({
      accountIntegrationId: installationId,
      accountId,
      projectId,
    });
    await createSlackInstallationStorage(tx, {
      accountIntegrationId: installationId,
      accountId,
      externalWorkspaceId: "T0SHOWCASE",
      externalWorkspaceName: "Dev workspace",
      botUserId: "U0DEVSEEDBOT",
      selfServeClaimEnabled: false,
      botToken: "dev-fixture-only",
      signingSecret: randomUUID(),
      healthCheckedAt: now,
      createdAt: now,
    });
    await tx.insert(projectIntegrations).values({
      id: bindingId,
      accountId,
      projectId,
      accountIntegrationId: installationId,
      workflowId,
      createdBy: userId,
    });
    const settingsWritten = await writeSlackBindingSettingsRow(tx, {
      accountIntegrationId: installationId,
      accountId,
      lifecycleRevision: 0,
      accessRevision: 0,
      bindingId,
      bindingRevision: 0,
      projectId,
      values: {
        taskNotificationsEnabled: false,
        rosterScanState: "done",
        rosterScanTruncated: false,
        rosterWarningsOverflow: 0,
        rosterWarnings: [],
      },
      createdAt: now,
    });
    if (!settingsWritten) throw new Error("Could not write integration showcase Slack settings");
    await writeEntityName(
      tx,
      { accountIntegrationId: installationId, kind: "channel", externalId: coordinates.channel },
      "frontend",
    );
    await writeEntityName(
      tx,
      { accountIntegrationId: installationId, kind: "user", externalId: "U0SHOWCASE01" },
      "Jamie Chen",
    );
    await writeEntityName(
      tx,
      { accountIntegrationId: installationId, kind: "user", externalId: "U0SHOWCASE02" },
      "Morgan Lee",
    );
    await tx.insert(taskChannels).values([
      {
        id: slackId,
        taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: slackKey,
        coordinates,
        privacy: "public",
        status: "active",
        result: false,
        accessRevision: 0,
        bindingRevision: 0,
      },
      {
        id: githubId,
        taskId,
        provider: github.channel.provider,
        kind: github.channel.kind,
        logicalKey: github.logicalKey,
        coordinates: github.coordinates,
        privacy: "public",
        status: "active",
        result: false,
      },
    ]);
    await declareTaskEntitySources(tx, taskId, ["task_channels"]);
  });

  const slack = { id: slackId, provider: "slack", kind: "thread" };
  const pr = { id: githubId, provider: "github", kind: "pr_comment" };
  const rows: Parameters<typeof insertTaskEventRowsUnpublished>[1] = [];
  const add = (payload: EventPayloadJson, source: EventSource) => {
    const id = mintTaskEventId();
    rows.push({
      id,
      taskId,
      agentId: agent.id,
      eventType: payload.type,
      source,
      payload,
      createdAt: new Date(task.createdAt.getTime() + (rows.length + 1) * 60_000),
    });
    return id;
  };
  const inbound = (integration: IntegrationInputPresentationJson, body: string, legacy = false) => {
    const member = integration.author.kind === "member";
    const source = formatIntegrationInputSource({
      provider: integration.provider,
      sender: member
        ? { kind: "member", handle: formatUserWire(mappedMember.handle) }
        : { kind: "event", eventType: integration.eventType },
      arrival: integration.channel ? { channelId: integration.channel.id, closed: false } : null,
      ownerOnly: false,
    });
    const text = withUntrustedNotice(
      [source, formatForAgent([{ text: body, trusted: member }])].join("\n\n"),
    );
    const pendingInputId = ulid();
    const id = add(
      buildSystemInputPayload({
        kind: "integration_delivery",
        text,
        pendingInputId,
        ...(integration.author.kind === "member"
          ? { sender: { userId: integration.author.userId } }
          : {}),
        ...(legacy ? {} : { body, integration }),
      }),
      "system",
    );
    return { id, pendingInputId };
  };
  const suppress = (target: { id: string; pendingInputId: string }, reason: string) =>
    add(
      {
        type: "SystemInputSuppressed",
        pendingInputId: target.pendingInputId,
        systemInputEventIds: [target.id],
        status: "not_delivered",
        reason,
      },
      "system",
    );
  let responseId = 0;
  const prose = (text: string) =>
    add(
      { type: "AgentMessage", agentId: String(agent.id), responseId: ++responseId, text },
      "runtime",
    );
  const post = (channel: typeof slack, text: string, fileCount = 0) => {
    const opIds = Array.from({ length: fileCount + 1 }, () => randomUUID());
    add(
      {
        type: "McpToolCall",
        tool: "post_to_channel",
        args: JSON.stringify({ channel: channel.id, fileCount }),
        channelPost: {
          channelId: channel.id,
          provider: channel.provider,
          kind: channel.kind,
          text,
          fileCount,
          opIds,
        },
      },
      "agent",
    );
    return opIds[0];
  };

  inbound(
    {
      provider: "slack",
      eventType: "slack.thread_reply",
      channel: slack,
      author: { kind: "member", userId: mappedMember.userId, providerUserId: "U0SHOWCASE03" },
    },
    "Could you check the mobile sidebar before we merge? The navigation label wraps at 390px.",
  );
  prose(
    "I'll check the small-screen layout and verify the fix against the existing accessibility tests.",
  );
  post(
    slack,
    "I reproduced the wrapping at 390px. I'm testing a fix that preserves the full label and keeps the action buttons visible.",
  );
  inbound(
    {
      provider: "slack",
      eventType: "slack.thread_reply",
      channel: slack,
      author: { kind: "external", providerUserId: "U0SHOWCASE01" },
    },
    "Thanks! @U0SHOWCASE02 also noticed the keyboard focus ring is clipped when the drawer opens. Could you check that too?",
  );
  add({ type: "McpToolCall", tool: "list_channels", args: "{}" }, "agent");
  const comment = inbound(
    {
      provider: "github",
      eventType: "github.comment.created",
      channel: pr,
      author: { kind: "external", providerUserId: "1024", login: "river-dev" },
    },
    "Please include a regression test for the focus ring, and check whether the menu closes on Escape.",
  );
  suppress(comment, "dropped");
  inbound(
    {
      provider: "github",
      eventType: "github.ci",
      channel: pr,
      author: { kind: "machine" },
    },
    "CI failed: browser / mobile accessibility. The focus indicator is clipped on Chromium. 12 checks passed, 1 failed.",
  );
  const passedChecks = [
    "build / production bundle",
    "quality / lint",
    "quality / typecheck",
    "test / unit",
    "test / components",
    "browser / desktop Chromium",
    "browser / desktop Firefox",
    "browser / desktop WebKit",
    "browser / mobile navigation",
    "browser / keyboard navigation",
    "browser / contrast",
    "security / dependency audit",
  ];
  const mobileCheck = "browser / mobile accessibility";
  add(
    {
      type: "WebhookCheckCompleted",
      prNumber: 42,
      succeeded: passedChecks,
      failed: [mobileCheck],
      headSha: "a94be6628c40f9716e416def98589564f65e481d",
    },
    "system",
  );
  prose(
    "The accessibility check identified the same focus issue. I'll keep the fix isolated to the drawer.",
  );
  post(
    pr,
    "The drawer now keeps its focus indicator inside the viewport.\n\nThe regression test covers keyboard navigation, resizing, and Escape.\n\nI'm rerunning the browser checks before marking this ready for review.",
    1,
  );
  inbound(
    { provider: "webhook", eventType: "webhook.request", author: { kind: "machine" } },
    "Preview deployment completed for the mobile sidebar branch. Environment: staging.",
  );
  const schedule = inbound(
    { provider: "schedule", eventType: "schedule.tick", author: { kind: "machine" } },
    "Scheduled accessibility report: check open pull requests for regressions.",
  );
  suppress(schedule, "task_terminal");
  inbound(
    {
      provider: "slack",
      eventType: "slack.thread_reply",
      channel: slack,
      author: { kind: "external", providerUserId: "U0SHOWCASE01" },
    },
    "The staging preview looks good on my phone. Thanks for the quick turnaround!",
    true,
  );
  add(
    {
      type: "WebhookCheckCompleted",
      prNumber: 42,
      succeeded: [...passedChecks, mobileCheck],
      failed: [],
      headSha: "b625058194f791567bb327bca6cc73b81bf35469",
    },
    "system",
  );
  prose("The follow-up accessibility checks pass. I'll send the final update to the thread.");
  const failedPost = post(
    slack,
    "The mobile sidebar fix is ready for review. All accessibility checks pass.",
  );
  if (!failedPost) throw new Error("Missing seeded post identity");
  add(
    {
      type: "TaskChannelDeliveryFailed",
      channelId: slackId,
      outboxId: failedPost,
      operation: "post",
      errorCode: "provider_rejected",
    },
    "system",
  );
  await insertTaskEventRowsUnpublished(db, rows);
}
