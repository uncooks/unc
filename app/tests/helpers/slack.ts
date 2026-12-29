import type { IntegrationRow, SlackUser } from "@/server/integrations/slack/client";
import { notDetachedTombstone } from "@/server/db/task-channel-identity";
import { updateTaskPolicy } from "./fixtures";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { eq, and, desc, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { dbNowPlus } from "@/server/db/sql-clock";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import {
  accountIntegrationProjects,
  accountIntegrations,
  externalIdentities,
  integrationOutbox,
  taskChannels,
  projectIntegrations,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  tasks,
  type ExternalIdentityProvenance,
} from "@/server/db/schema";
// `AppDb`, not `TestDb`: these seeders run on the PGlite lane and on the real
// PostgreSQL lane, and `AppDb` is the union of both drivers.
import type { AppDb } from "@/server/db/client";
import { taskCreationPolicy } from "@/lib/task-policy";
import type { ScaffoldResult } from "./fixtures";
import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import {
  mergeSlackBinding,
  mergeSlackInstallation,
  type SlackAccountIntegrationRuntime,
  type SlackProjectBindingRuntime,
} from "@/server/integrations/slack/provider-storage";
import { seedProviderScope } from "./provider";

type OutboxRow = typeof integrationOutbox.$inferSelect;

/**
 * Run a handler call on an outbox row the way the processor holds it: sending
 * under a fresh claim with a live lease. The row's prior claim state is
 * restored afterwards, since no settlement runs.
 */
export async function withClaimedOutboxRow<T>(
  db: AppDb,
  op: OutboxRow,
  run: (row: OutboxRow) => Promise<T>,
): Promise<T> {
  const [row] = await db
    .update(integrationOutbox)
    .set({
      status: "sending",
      claimToken: randomUUID(),
      claimExpiresAt: dbNowPlus(sql`interval '60 seconds'`),
    })
    .where(eq(integrationOutbox.id, op.id))
    .returning();
  if (!row) throw new Error("outbox row missing");
  try {
    return await run(row);
  } finally {
    await db
      .update(integrationOutbox)
      .set({ status: op.status, claimToken: op.claimToken, claimExpiresAt: op.claimExpiresAt })
      .where(eq(integrationOutbox.id, op.id));
  }
}

export interface SlackMessageMutationArgs {
  channel?: string;
  channelType?: string;
  messageTs: string;
  threadTs?: string;
  revisionTs: string;
  userId?: string;
  text?: string;
  previousText?: string;
  blocks?: JsonValue[];
  previousBlocks?: JsonValue[];
}

function nestedSlackMessage(args: {
  messageTs: string;
  threadTs?: string;
  userId: string;
  text: string;
  blocks?: JsonValue[];
}): JsonObject {
  return {
    type: "message",
    user: args.userId,
    ts: args.messageTs,
    text: args.text,
    ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
    ...(args.blocks ? { blocks: args.blocks } : {}),
  };
}

/** Build the nested event shape Slack sends for a message edit. */
export function slackMessageChangedEvent(args: SlackMessageMutationArgs): JsonObject {
  const userId = args.userId ?? "U_HUMAN";
  const current = nestedSlackMessage({
    messageTs: args.messageTs,
    threadTs: args.threadTs,
    userId,
    text: args.text ?? "edited message",
    blocks: args.blocks,
  });
  current.edited = { user: userId, ts: args.revisionTs };
  return {
    type: "message",
    subtype: "message_changed",
    hidden: true,
    channel: args.channel ?? "C_ROOM",
    channel_type: args.channelType ?? "channel",
    ts: args.revisionTs,
    event_ts: args.revisionTs,
    message: current,
    previous_message: nestedSlackMessage({
      messageTs: args.messageTs,
      threadTs: args.threadTs,
      userId,
      text: args.previousText ?? "original message",
      blocks: args.previousBlocks,
    }),
  };
}

/** Build the nested event shape Slack sends for a message deletion. */
export function slackMessageDeletedEvent(args: SlackMessageMutationArgs): JsonObject {
  const userId = args.userId ?? "U_HUMAN";
  return {
    type: "message",
    subtype: "message_deleted",
    hidden: true,
    channel: args.channel ?? "C_ROOM",
    channel_type: args.channelType ?? "channel",
    ts: args.revisionTs,
    event_ts: args.revisionTs,
    deleted_ts: args.messageTs,
    previous_message: nestedSlackMessage({
      messageTs: args.messageTs,
      threadTs: args.threadTs,
      userId,
      text: args.previousText ?? args.text ?? "deleted message",
      blocks: args.previousBlocks ?? args.blocks,
    }),
  };
}

export type SlackAccountIntegrationRow = SlackAccountIntegrationRuntime;
export type SlackBindingRow = SlackProjectBindingRuntime;

export interface SlackIntegrationFixture {
  integration: SlackAccountIntegrationRow;
  binding: SlackBindingRow;
  providerScopeId: string;
}

export interface SeedSlackIntegrationOptions {
  integration?: SlackInstallationOverrides;
  binding?: SlackBindingOverrides;
  grantDefaultProject?: boolean;
}

type SlackInstallationOverrides = Partial<
  typeof accountIntegrations.$inferInsert & typeof slackInstallationSecrets.$inferInsert
>;
type SlackBindingOverrides = Partial<
  typeof projectIntegrations.$inferInsert & typeof slackProjectBindingSettings.$inferInsert
>;

/** Seed the account-owned Slack installation. This does not create project access or a binding. */
export async function seedSlackAccountIntegration(
  db: AppDb,
  s: Pick<ScaffoldResult, "accountId" | "projectId" | "userId">,
  overrides: SlackInstallationOverrides = {},
): Promise<SlackAccountIntegrationRow> {
  const {
    externalWorkspaceId = "T1",
    externalWorkspaceName = null,
    botToken = "xoxb-test",
    signingSecret = "secret",
    botUserId = "U_BOT",
    botId = "B_BOT",
    appId = null,
    selfServeClaimEnabled = true,
    defaultProjectId = s.projectId,
    rateLimitedAt = null,
    rateLimitedMinute = null,
    lastInboundEventAt = null,
    lastInboundEventType = null,
    lastInboundEventChannelId = null,
    healthCheckedAt = new Date(),
    healthError = null,
    createdAt = new Date(),
    updatedAt = new Date(),
    ...integrationOverrides
  } = overrides;
  const storage = {
    externalWorkspaceId,
    externalWorkspaceName,
    botToken,
    signingSecret,
    botUserId,
    botId,
    appId,
    selfServeClaimEnabled,
    defaultProjectId,
    rateLimitedAt,
    rateLimitedMinute,
    lastInboundEventAt,
    lastInboundEventType,
    lastInboundEventChannelId,
    healthCheckedAt,
    healthError,
    createdAt,
    updatedAt,
  };
  const [row] = await db
    .insert(accountIntegrations)
    .values({
      id: ulid(),
      accountId: s.accountId,
      provider: "slack",
      accessMode: "selected_projects",
      displayName: "Test Slack workspace",
      createdBy: s.userId,
      createdAt: storage.createdAt,
      updatedAt: storage.updatedAt,
      ...integrationOverrides,
    })
    .returning();
  if (!row) throw new Error("seedSlackAccountIntegration: insert failed");
  const [secrets] = await db
    .insert(slackInstallationSecrets)
    .values({
      accountIntegrationId: row.id,
      accountId: row.accountId,
      provider: "slack",
      ...storage,
      ...encryptSlackInstallationSecrets(row.id, botToken, signingSecret),
    })
    .returning();
  if (!secrets) throw new Error("seedSlackAccountIntegration: secret insert failed");
  return mergeSlackInstallation(row, secrets);
}

/** Add one disposable selected-project grant. Bindings are deliberately not grants. */
export async function seedSlackProjectAccess(
  db: AppDb,
  integration: SlackAccountIntegrationRow,
  projectId: string,
): Promise<typeof accountIntegrationProjects.$inferSelect> {
  const [row] = await db
    .insert(accountIntegrationProjects)
    .values({
      accountId: integration.accountId,
      accountIntegrationId: integration.id,
      projectId,
    })
    .returning();
  if (!row) throw new Error("seedSlackProjectAccess: insert failed");
  return row;
}

/**
 * Seed one project binding for an existing account installation.
 *
 * The account row owns credentials, workspace identity and lifecycle; the
 * binding owns routing and project policy. One installation binds at most once
 * per project — `project_integrations_account_integration_project_uidx` — so a
 * suite that needs two bindings on one project needs two installations.
 *
 * The default account runtime is connected and offers `claude/sonnet`.
 * Pass `runtimeId: null` in binding overrides for a binding that needs a runtime,
 * or an existing runtime to exercise disconnected or incompatible-model routing.
 */
export async function seedSlackBinding(
  db: AppDb,
  s: Pick<ScaffoldResult, "accountId" | "projectId" | "userId" | "workflowId">,
  integration: SlackAccountIntegrationRow,
  overrides: SlackBindingOverrides = {},
): Promise<SlackBindingRow> {
  const {
    taskNotificationsEnabled = true,
    rosterScanState = "pending",
    rosterScanStartedAt = null,
    rosterScanCompletedAt = null,
    rosterScanError = null,
    rosterScanTruncated = false,
    rosterWarningsOverflow = 0,
    rosterWarnings = [],
    createdAt = new Date(),
    updatedAt = new Date(),
    runtimeId: selectedRuntimeId,
    ...bindingOverrides
  } = overrides;
  const storage = {
    taskNotificationsEnabled,
    rosterScanState,
    rosterScanStartedAt,
    rosterScanCompletedAt,
    rosterScanError,
    rosterScanTruncated,
    rosterWarningsOverflow,
    rosterWarnings,
    createdAt,
    updatedAt,
  };
  let runtimeId = selectedRuntimeId;
  if (runtimeId === undefined) {
    ({ runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    }));
    await connectTestRuntime(db, runtimeId);
  }

  const [row] = await db
    .insert(projectIntegrations)
    .values({
      id: ulid(),
      accountId: s.accountId,
      projectId: s.projectId,
      accountIntegrationId: integration.id,
      runtimeId,
      workflowId: s.workflowId,
      createdBy: s.userId,
      createdAt: storage.createdAt,
      updatedAt: storage.updatedAt,
      ...bindingOverrides,
    })
    .returning();
  if (!row) throw new Error("seedSlackBinding: insert failed");
  const [settings] = await db
    .insert(slackProjectBindingSettings)
    .values({
      projectIntegrationId: row.id,
      projectId: row.projectId,
      ...storage,
    })
    .returning();
  if (!settings) throw new Error("seedSlackBinding: settings insert failed");
  return mergeSlackBinding(row, settings);
}

/** Seed the common usable installation plus its default-project binding. */
export async function seedSlackIntegration(
  db: AppDb,
  s: Pick<ScaffoldResult, "accountId" | "projectId" | "userId" | "workflowId">,
  options: SeedSlackIntegrationOptions = {},
): Promise<SlackIntegrationFixture> {
  const integration = await seedSlackAccountIntegration(db, s, options.integration);
  const providerScopeId = await seedProviderScope(db, integration);
  if (integration.accessMode === "selected_projects" && options.grantDefaultProject !== false) {
    await seedSlackProjectAccess(db, integration, s.projectId);
  }
  const binding = await seedSlackBinding(db, s, integration, options.binding);
  return { integration, binding, providerScopeId };
}

/** Attach an existing task to the project binding as a provider conversation. */
export async function bindTaskToSlackConversation(
  db: AppDb,
  s: ScaffoldResult,
  binding: SlackBindingRow,
  opts: { kind?: "regular" | "collab"; channel?: string; ts?: string } = {},
): Promise<void> {
  const channel = await seedSlackTaskChannel(db, s, {
    channel: opts.channel ?? "CTEST",
    ts: opts.ts ?? "1700000000.000001",
    bindingId: binding.id,
  });
  await updateTaskPolicy(db, s.taskId, {
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
    origin: "channel",
    integrationOriginChannelKey: channel.logicalKey,
    requirePlanApproval: false,
    ...taskCreationPolicy({ product: "other" }),
  });
}

export interface SeedExternalIdentityArgs {
  externalUserId: string;
  userId?: string;
  workspaceId?: string;
  provenance?: ExternalIdentityProvenance;
  mappedByUserId?: string | null;
  membershipGrantedAt?: Date | null;
}

/** Map a Slack workspace identity to an account member. */
export async function seedExternalIdentity(
  db: AppDb,
  s: ScaffoldResult,
  args: SeedExternalIdentityArgs,
): Promise<typeof externalIdentities.$inferSelect> {
  const [row] = await db
    .insert(externalIdentities)
    .values({
      id: ulid(),
      accountId: s.accountId,
      provider: "slack",
      externalWorkspaceId: args.workspaceId ?? "T1",
      externalUserId: args.externalUserId,
      userId: args.userId ?? s.userId,
      provenance: args.provenance ?? "admin_mapping",
      mappedByUserId: args.mappedByUserId,
      membershipGrantedAt: args.membershipGrantedAt,
    })
    .returning();
  if (!row) throw new Error("seedExternalIdentity: insert failed");
  return row;
}

/** Native Canvas fixture destination on the provider-neutral channel contract. */
export async function seedSlackTaskChannel(
  db: AppDb,
  scaffold: ScaffoldResult,
  args: {
    channel: string;
    ts: string;
    ownerUserId?: string | null;
    closedAt?: Date | null;
    side?: boolean;
    result?: boolean;
    bindingId?: string;
  },
) {
  const [binding] = await db
    .select({
      binding: projectIntegrations,
      installation: accountIntegrations,
      workspaceId: slackInstallationSecrets.externalWorkspaceId,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .where(
      and(
        eq(projectIntegrations.projectId, scaffold.projectId),
        isNull(projectIntegrations.disabledAt),
        ...(args.bindingId ? [eq(projectIntegrations.id, args.bindingId)] : []),
      ),
    )
    .orderBy(desc(projectIntegrations.createdAt), desc(projectIntegrations.id));
  if (!binding) throw new Error("canvas_fixture_binding_missing");
  const logicalKey = `slack:${binding.installation.id}:${args.channel}:${args.ts}`;
  const dm = args.channel.startsWith("D");
  const [owner] = dm
    ? await db
        .select()
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.userId, args.ownerUserId ?? scaffold.userId),
            eq(externalIdentities.accountId, scaffold.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, binding.workspaceId),
          ),
        )
    : [];
  const [channel] = await db
    .insert(taskChannels)
    .values({
      taskId: scaffold.taskId,
      side: args.side ?? false,
      result: args.result ?? true,
      provider: "slack",
      kind: dm ? "dm" : "thread",
      logicalKey,
      coordinates: {
        installationId: binding.installation.id,
        channel: args.channel,
        thread_ts: args.ts,
        ...(owner ? { ownerProviderUserId: owner.externalUserId } : {}),
      },
      privacy: dm ? "private" : "public",
      ownerUserId: dm ? (args.ownerUserId ?? scaffold.userId) : null,
      accessRevision: binding.installation.accessRevision,
      bindingRevision: binding.binding.bindingRevision,
      ...(args.closedAt ? { status: "closed" as const, closedAt: args.closedAt } : {}),
    })
    .onConflictDoUpdate({
      target: [taskChannels.taskId, taskChannels.logicalKey],
      targetWhere: notDetachedTombstone(taskChannels),
      set: { closedAt: args.closedAt ?? null, status: args.closedAt ? "closed" : "active" },
    })
    .returning();
  if (!channel) throw new Error("canvas_fixture_channel_missing");
  if (!args.side)
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: logicalKey })
      .where(eq(tasks.id, scaffold.taskId));
  return channel;
}
/** A stored core delivery attachment, upload and artifact share one blob and task. */
export async function seedCoreProviderUpload(db: AppDb, s: ScaffoldResult) {
  const { integration } = await seedSlackIntegration(db, s);
  const uploadId = await writeUpload(db, {
    projectId: s.projectId,
    taskId: s.taskId,
    uploadedBy: null,
    filename: "provider.txt",
    mimeType: "text/plain",
    body: Buffer.from("provider bytes"),
  });
  const [upload] = await db.select().from(uploads).where(eq(uploads.id, uploadId));
  if (!upload?.blobId) throw new Error("upload missing");
  const artifact = await insertArtifact(db, {
    id: ulid(),
    taskId: s.taskId,
    type: "text",
    title: "provider.txt",
    blobId: upload.blobId,
    refData: { filename: upload.filename, mimeType: upload.mimeType },
  });
  const scope = {
    accountId: s.accountId,
    provider: "slack",
    connectionKey: integration.id,
    occurrenceId: ulid(),
    payloadHash: "0".repeat(64),
  };
  const [receipt] = await db
    .insert(integrationReceipts)
    .values({ ...scope, taskId: s.taskId, decision: "followup" })
    .returning();
  if (!receipt) throw new Error("receipt missing");
  const actor = { providerUserId: "UTEST", isBot: false, machine: false };
  const [inbox] = await db
    .insert(integrationInbox)
    .values({
      ...scope,
      eventClass: "fresh",
      eventType: "slack.thread_reply",
      actor,
      envelope: {
        provider: "slack",
        type: "slack.thread_reply",
        actor,
        subject: {},
        receivedAt: new Date().toISOString(),
      },
      payload: {},
      receivedAt: new Date(),
      accessTarget: { kind: "slack_installation", frozen: {} },
    })
    .returning();
  if (!inbox) throw new Error("inbox missing");
  const [delivery] = await db
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: inbox.id,
      accountId: s.accountId,
      receiptId: receipt.id,
      taskId: s.taskId,
      destinationProjectId: s.projectId,
      status: "settled",
      decision: "followup",
      settledAt: new Date(),
    })
    .returning();
  if (!delivery) throw new Error("delivery missing");
  const [blob] = await db.select().from(fileBlobs).where(eq(fileBlobs.id, upload.blobId));
  if (!blob) throw new Error("blob missing");
  const [checkpoint] = await db
    .insert(integrationDeliveryAttachments)
    .values({
      deliveryId: delivery.id,
      index: 0,
      descriptor: {
        ref: "slack-file:provider",
        name: upload.filename,
        mime: upload.mimeType,
        size: upload.sizeBytes,
      },
      status: "stored",
      attachmentId: uploadId,
      storageKey: blob.objectKey,
    })
    .returning();
  if (!checkpoint) throw new Error("attachment missing");
  return { upload, artifact, checkpoint, delivery };
}

import { writeUpload } from "@/server/storage/uploads";
import { insertArtifact } from "@/server/engine/artifacts";
import {
  integrationInbox,
  integrationReceipts,
  integrationInboxDeliveries,
  integrationDeliveryAttachments,
  fileBlobs,
  uploads,
} from "@/server/db/schema";

/** Seed the delivery checkpoint that the self-serve claim allocator consumes. */
export async function seedSlackClaimHold(
  db: AppDb,
  integration: Pick<
    IntegrationRow,
    | "accountId"
    | "accountIntegrationId"
    | "lifecycleRevision"
    | "accessRevision"
    | "externalWorkspaceId"
  >,
  sender: SlackUser,
  channel = "C1",
) {
  const occurrenceId = ulid();
  const scope = {
    accountId: integration.accountId,
    provider: "slack",
    connectionKey: integration.accountIntegrationId,
    occurrenceId,
    payloadHash: "0".repeat(64),
  };
  const [receipt] = await db.insert(integrationReceipts).values(scope).returning();
  if (!receipt) throw new Error("receipt missing");
  const actor = { providerUserId: sender.id, isBot: false, machine: false };
  const [inbox] = await db
    .insert(integrationInbox)
    .values({
      ...scope,
      eventClass: "fresh",
      eventType: "slack.mention",
      actor,
      envelope: {
        provider: "slack",
        type: "slack.mention",
        actor,
        subject: { channel },
        receivedAt: new Date().toISOString(),
      },
      conversationKey: `${channel}:1`,
      payload: {},
      receivedAt: new Date(),
      accessTarget: { kind: "slack_installation", frozen: {} },
    })
    .returning();
  if (!inbox) throw new Error("inbox missing");
  const expiresAt = new Date(Date.now() + 86_400_000);
  const [delivery] = await db
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: inbox.id,
      accountId: integration.accountId,
      receiptId: receipt.id,
      status: "awaiting_identity",
      identityHoldActive: true,
      identityKey: `${integration.accountIntegrationId}:${sender.id}:${channel}`,
      identityExpiresAt: expiresAt,
    })
    .returning();
  if (!delivery) throw new Error("delivery missing");
  const witness = {
    installationId: integration.accountIntegrationId,
    accountId: integration.accountId,
    lifecycleRevision: integration.lifecycleRevision,
    accessRevision: integration.accessRevision,
    workspaceId: integration.externalWorkspaceId,
    providerUserId: sender.id,
    channelId: channel,
    member: true,
    authTest: { user_id: "U_BOT", team_id: integration.externalWorkspaceId },
  };
  const { armIdentityPending, resolveHoldClaimLink } =
    await import("@/server/integrations/slack/claim");
  const { slackPermissionWitnessSchema } =
    await import("@/server/integrations/slack/witness-schema");
  const arm = (user: SlackUser = sender) =>
    db.transaction((tx) =>
      armIdentityPending(tx, {
        inbox,
        delivery,
        holdId: delivery.id,
        generation: 0,
        expiresAt,
        witness: slackPermissionWitnessSchema.parse({ ...witness, user }),
      }),
    );
  return { delivery, inbox, arm, link: () => resolveHoldClaimLink(db, delivery.id) };
}
