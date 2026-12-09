import {
  channelAuthorityDisabled,
  finalizeTaskChannelAuthority,
} from "../outbound/channel-authority";
import { prepareSlackChannelRebind } from "./channel-rebind";
import { lockRoutingAuthorityFences } from "../routing/access-fence";
import {
  prepareNormalWorkProjectParticipants,
  lockNormalWorkProjects,
} from "@/server/db/normal-work-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  authorizeOutboundNoticeHistoricalOutcome,
  isRegisteredNoticeCleanup,
  readOutboundNotice,
} from "../outbound/notice-kinds";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { isDeepStrictEqual } from "node:util";
import { readSlackUnfurlOperation } from "./provider-storage";
import { isAccountMember } from "./identity";
import { checkSlackBreakoutSend, lockSlackBreakoutOwner } from "./breakout-authority";
import { readSlackBreakout } from "./channel-offer-storage";
import { authorizeIntegrationUserNotice } from "../outbound/user-notices";
import { readDisclosureProvenance } from "../outbound/disclosure-grants";
import { and, asc, eq, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  accountIntegrations,
  accountIntegrationProjects,
  slackProjectBindingSettings,
  projectIntegrations,
  slackInstallationSecrets,
  externalIdentities,
  integrationUserNotices,
  integrationInbox,
  integrationInboxDeliveries,
  slackDmChooserProjections,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { lockProviderSystemBindingContext } from "@/server/integrations/access";
import { loadSlackBindingContext, loadSlackBindingAuthorityContext } from "./access";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  assertSendAuthorityProof,
  mintSendAuthorityProof,
  type AuthorityKindSpec,
  type OutboundDestinationInput,
  type SendAuthorityProof,
  type ChannelRebindInput,
  type ChannelRebindPreparation,
} from "../routing/registry";
import {
  SLACK_AUTHORITY,
  SLACK_STATE_AUTHORITY,
  slackAuthorityEvidenceSchema,
  slackCoordinatesSchema,
  slackRoutingPayloadSchema,
} from "./routing-types";

export const slackAuthorityConfigSchema = z.object({ connectionId: z.string().min(1) }).strict();
export const slackFrozenAuthoritySchema = z.object({
  accountIntegrationId: z.string(),
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
  dmDedupeScope: z.string().optional(),
});
function slackDmDedupeScope(
  installationId: string,
  providerUserId: string | undefined,
  payload: JsonValue | undefined,
): JsonObject {
  const parsed = slackRoutingPayloadSchema.safeParse(payload);
  return parsed.success && parsed.data.channelType === "im" && providerUserId
    ? { dmDedupeScope: JSON.stringify([installationId, providerUserId]) }
    : {};
}
export async function readSlackRoutingInstallation(
  db: AppDb | Tx,
  accountId: string,
  installationId: string,
) {
  const [row] = await db
    .select({
      installation: {
        id: accountIntegrations.id,
        lifecycleRevision: accountIntegrations.lifecycleRevision,
        accessRevision: accountIntegrations.accessRevision,
        disabledAt: accountIntegrations.disabledAt,
      },
      secrets: {
        externalWorkspaceId: slackInstallationSecrets.externalWorkspaceId,
        healthCheckedAt: slackInstallationSecrets.healthCheckedAt,
        healthError: slackInstallationSecrets.healthError,
      },
    })
    .from(accountIntegrations)
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .where(
      and(
        eq(accountIntegrations.id, installationId),
        eq(accountIntegrations.accountId, accountId),
        eq(accountIntegrations.provider, "slack"),
      ),
    )
    .limit(1);
  return row ?? null;
}
/** One read-only discovery or post-lock resolution; never carry across lock acquisition or I/O. */
export function createSlackRoutingResolution(db: AppDb | Tx) {
  return {
    db,
    bindings: new Map<string, Promise<import("./access").SlackBindingAuthorityContext | null>>(),
    generation: 0,
  };
}
export type SlackRoutingResolution = ReturnType<typeof createSlackRoutingResolution>;

export async function readSlackRoutingBinding(
  db: AppDb | Tx,
  accountId: string,
  installationId: string,
  projectId: string,
  resolution?: SlackRoutingResolution,
): Promise<import("./access").SlackBindingAuthorityContext | null> {
  if (resolution) {
    if (resolution.db !== db)
      throw new Error("Routing resolution belongs to another database scope");
    const key = JSON.stringify([accountId, installationId, projectId]);
    let value = resolution.bindings.get(key);
    if (!value) {
      value = readSlackRoutingBinding(db, accountId, installationId, projectId);
      resolution.bindings.set(key, value);
    }
    return value;
  }
  return loadSlackBindingAuthorityContext(db, {
    accountId,
    accountIntegrationId: installationId,
    projectId,
  });
}

/** Explicit credential acquisition for callers constructing a Slack client. */
export function readSlackRoutingBindingRuntime(
  db: AppDb | Tx,
  accountId: string,
  installationId: string,
  projectId: string,
) {
  return loadSlackBindingContext(db, {
    accountId,
    accountIntegrationId: installationId,
    projectId,
  });
}

const channelFinalizations = new WeakMap<
  Tx,
  Map<string, { input: ChannelRebindInput; preparation: ChannelRebindPreparation }>
>();

/** Discovery shares the rebind finalizer; transaction-local eligibility never rewrites a channel. */
export async function readSlackTaskChannelAuthorization(
  db: AppDb | Tx,
  input: { accountId: string; projectId: string; channel: typeof taskChannels.$inferSelect },
  resolution?: SlackRoutingResolution,
) {
  const channel = input.channel;
  const coordinates = slackCoordinatesSchema.safeParse(channel.coordinates);
  if (
    channel.provider !== "slack" ||
    channel.status === "closed" ||
    !coordinates.success ||
    channel.accessRevision === null ||
    channel.bindingRevision === null
  )
    return null;
  const context = await readSlackRoutingBinding(
    db,
    input.accountId,
    coordinates.data.installationId,
    input.projectId,
    resolution,
  );
  if (
    !context ||
    channel.accessRevision > context.integration.accessRevision ||
    channel.bindingRevision > context.binding.bindingRevision
  )
    return null;
  const rebind: ChannelRebindInput = {
    ...input,
    bindingId: context.binding.id,
    connectionKey: coordinates.data.installationId,
  };
  if (await channelAuthorityDisabled(db, rebind, channel)) return null;
  if (
    channel.accessRevision === context.integration.accessRevision &&
    channel.bindingRevision === context.binding.bindingRevision
  )
    return { context, channel };
  if (!("$client" in db)) {
    // Read projections can inspect current eligibility without taking a new provider prefix late.
    // Actual freezing/dispatch refreshes under the one provider→task→channel finalizer.
    return {
      context,
      channel: {
        ...channel,
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      },
    };
  }
  // A finalizer may mutate admission revisions. Discard discovery values before crossing it.
  if (resolution) {
    resolution.bindings.clear();
    resolution.generation++;
  }
  return db.transaction(async (tx) => {
    await prepareNormalWorkProjectParticipants(tx, [input.projectId]);
    const preparation = prepareSlackChannelRebind(rebind);
    await lockRoutingAuthorityFences(tx, preparation.fences);
    await lockNormalWorkProjects(tx, [input.projectId]);
    await tx.select().from(tasks).where(eq(tasks.id, channel.taskId)).for(TASK_ROW_LOCK);
    const [current] = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, channel.id))
      .for("update");
    if (!current) return null;
    const finalized = await finalizeTaskChannelAuthority(tx, rebind, preparation, current);
    if ("refused" in finalized) return null;
    const currentContext = await readSlackRoutingBinding(
      tx,
      input.accountId,
      rebind.connectionKey,
      input.projectId,
    );
    return currentContext ? { context: currentContext, channel: finalized.channel } : null;
  });
}

async function lockProject(
  tx: Tx,
  accountId: string,
  installationId: string,
  projectId: string,
  revisions?: { lifecycleRevision: number; accessRevision: number; bindingRevision?: number },
) {
  const context = await readSlackRoutingBinding(tx, accountId, installationId, projectId);
  if (!context) return null;
  return lockProviderSystemBindingContext(tx, {
    accountIntegrationId: installationId,
    bindingId: context.binding.id,
    projectId,
    provider: "slack",
    lifecycleRevision: revisions?.lifecycleRevision ?? context.integration.lifecycleRevision,
    accessRevision: revisions?.accessRevision ?? context.integration.accessRevision,
    bindingRevision: revisions?.bindingRevision ?? context.binding.bindingRevision,
  });
}
function compatibleSendCoordinates(
  current: import("@/lib/json-value").JsonObject,
  captured: import("@/lib/json-value").JsonObject,
  kind: string,
): boolean {
  const live = slackCoordinatesSchema.safeParse(current);
  const before = slackCoordinatesSchema.safeParse(captured);
  if (!live.success || !before.success) return false;
  return (
    live.data.installationId === before.data.installationId &&
    live.data.channel === before.data.channel &&
    live.data.ownerProviderUserId === before.data.ownerProviderUserId &&
    live.data.breakoutIntentId === before.data.breakoutIntentId &&
    (live.data.thread_ts === before.data.thread_ts ||
      (kind === "channel" &&
        before.data.thread_ts === undefined &&
        live.data.thread_ts !== undefined))
  );
}
export function slackSendFence(input: OutboundDestinationInput) {
  return input.subject === "connection_user"
    ? {
        authorityKind: SLACK_AUTHORITY,
        lockOwner: input.connection.connectionKey,
        projectId: null,
        subject: "connection_user" as const,
      }
    : {
        authorityKind: SLACK_AUTHORITY,
        lockOwner: input.outboxRow.destination.connection.connectionKey,
        projectId: input.projectId,
      };
}
export function recheckSlackSendDestination(
  tx: Tx,
  input: OutboundDestinationInput,
  proof: SendAuthorityProof,
) {
  assertSendAuthorityProof(tx, input, proof);
  return input.subject === "task_user"
    ? checkSlackBreakoutSend(tx, input)
    : Promise.resolve({ ok: true as const });
}
export const slackInstallationAuthority: AuthorityKindSpec = {
  kind: SLACK_AUTHORITY,
  configSchema: slackAuthorityConfigSchema,
  async listConnections(db, input) {
    const rows = await db
      .select({
        id: accountIntegrations.id,
        workspaceName: slackInstallationSecrets.externalWorkspaceName,
        workspaceId: slackInstallationSecrets.externalWorkspaceId,
      })
      .from(accountIntegrations)
      .innerJoin(
        slackInstallationSecrets,
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
      )
      .innerJoin(
        projectIntegrations,
        and(
          eq(projectIntegrations.accountIntegrationId, accountIntegrations.id),
          eq(projectIntegrations.accountId, input.accountId),
          eq(projectIntegrations.projectId, input.projectId),
          isNull(projectIntegrations.disabledAt),
        ),
      )
      .innerJoin(
        slackProjectBindingSettings,
        eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
      )
      .leftJoin(
        accountIntegrationProjects,
        and(
          eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
          eq(accountIntegrationProjects.accountId, input.accountId),
          eq(accountIntegrationProjects.projectId, input.projectId),
        ),
      )
      .where(
        and(
          eq(accountIntegrations.accountId, input.accountId),
          eq(accountIntegrations.provider, "slack"),
          isNull(accountIntegrations.disabledAt),
          isNotNull(slackInstallationSecrets.healthCheckedAt),
          isNull(slackInstallationSecrets.healthError),
          or(
            eq(accountIntegrations.accessMode, "all_projects"),
            and(
              eq(accountIntegrations.accessMode, "selected_projects"),
              isNotNull(accountIntegrationProjects.projectId),
            ),
          ),
        ),
      )
      .orderBy(asc(accountIntegrations.displayName), asc(accountIntegrations.id));
    return rows.map((row) => ({
      key: row.id,
      label: row.workspaceName ?? row.workspaceId,
      provider: "slack",
      authorityConfig: { connectionId: row.id },
    }));
  },
  async admit(tx, { occurrence, accountId }) {
    const row = await readSlackRoutingInstallation(tx, accountId, occurrence.connectionKey);
    const evidence = slackAuthorityEvidenceSchema.safeParse(occurrence.authorityEvidence);
    if (!row || occurrence.provider !== "slack") return { refused: "connection_foreign_account" };
    if (
      !evidence.success ||
      row.installation.lifecycleRevision !== evidence.data.lifecycleRevision ||
      row.installation.accessRevision !== evidence.data.accessRevision
    )
      return { refused: "connection_changed" };
    if (
      row.installation.disabledAt ||
      !row.secrets.healthCheckedAt ||
      row.secrets.healthError !== null
    )
      return { refused: "connection_inactive" };
    return {
      frozen: {
        accountIntegrationId: row.installation.id,
        lifecycleRevision: row.installation.lifecycleRevision,
        accessRevision: row.installation.accessRevision,
        ...slackDmDedupeScope(
          row.installation.id,
          occurrence.envelope.actor.providerUserId,
          occurrence.payload,
        ),
      },
    };
  },
  fenceIdentity: ({ frozen }) => slackFrozenAuthoritySchema.parse(frozen).accountIntegrationId,
  dedupeScope: ({ frozen }) => slackFrozenAuthoritySchema.parse(frozen).dmDedupeScope,
  async lockForDestination(tx, input) {
    const parsed = slackFrozenAuthoritySchema.safeParse(input.frozen);
    if (!parsed.success) return { refused: "destination_access_revoked" };
    const locked = await lockProject(
      tx,
      input.accountId,
      parsed.data.accountIntegrationId,
      input.projectId,
      parsed.data,
    );
    return locked ? { ok: true } : { refused: "destination_access_revoked" };
  },
  async checkDestinationAccess(tx, { accessTarget, projectId }) {
    const parsed = slackFrozenAuthoritySchema.safeParse(accessTarget.frozen);
    if (accessTarget.kind !== SLACK_AUTHORITY || !parsed.success)
      return { refused: "destination_access_revoked" };
    const row = await tx
      .select({ accountId: accountIntegrations.accountId })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, parsed.data.accountIntegrationId))
      .limit(1);
    const accountId = row[0]?.accountId;
    const context = accountId
      ? await readSlackRoutingBinding(tx, accountId, parsed.data.accountIntegrationId, projectId)
      : null;
    return context &&
      context.integration.lifecycleRevision === parsed.data.lifecycleRevision &&
      context.integration.accessRevision === parsed.data.accessRevision
      ? { ok: true }
      : { refused: "destination_access_revoked" };
  },
  async validateSubscriptionConfig(tx, input) {
    const parsed = slackAuthorityConfigSchema.safeParse(input.config);
    if (!parsed.success) return { refused: "invalid_authority_config" };
    const locked = await lockProject(
      tx,
      input.accountId,
      parsed.data.connectionId,
      input.projectId,
    );
    return locked
      ? { ok: true, normalized: parsed.data, connectionKey: parsed.data.connectionId }
      : { refused: "connection_unbound" };
  },
  redactConfig(config) {
    const parsed = slackAuthorityConfigSchema.safeParse(config);
    return parsed.success ? parsed.data : {};
  },
  async testMatchAuthority(tx, input) {
    const parsed = slackAuthorityConfigSchema.safeParse(input.config);
    if (!parsed.success) return { refused: "invalid_authority_config" };
    const context = await readSlackRoutingBinding(
      tx,
      input.accountId,
      parsed.data.connectionId,
      input.projectId,
    );
    if (!context) return { refused: "connection_unbound" };
    return {
      ok: true,
      accessTarget: {
        kind: SLACK_AUTHORITY,
        frozen: {
          accountIntegrationId: context.integration.id,
          lifecycleRevision: context.integration.lifecycleRevision,
          accessRevision: context.integration.accessRevision,
          ...slackDmDedupeScope(context.integration.id, input.actor?.providerUserId, input.payload),
        },
      },
    };
  },
  async acquireSendAuthority(tx, input) {
    const destination =
      input.subject === "pre_task" ? input.destination : input.outboxRow.destination;
    if (
      input.outboxRow.accountId !== input.accountId ||
      destination.provider !== "slack" ||
      destination.connection.provider !== "slack" ||
      destination.connection.accountId !== input.accountId
    )
      return { refused: "destination_unauthorized" };
    if (input.subject === "task_user") {
      const op = input.outboxRow;
      if (
        op.subjectKind !== "task_user" ||
        !("op" in op.payload) ||
        op.payload.op !== "open_private_channel" ||
        op.op !== "open_private_channel" ||
        op.taskId !== input.taskId ||
        op.projectId !== input.projectId ||
        op.principalUserId !== input.principalUserId ||
        op.recipientProviderUserId !== input.recipientProviderUserId ||
        op.destination.connection.connectionKey !== input.connection.connectionKey
      )
        return { refused: "destination_unauthorized" };
      const row = await readSlackBreakout(tx, op.payload.intentId);
      if (!row || row.source.accessRevision === null || row.source.bindingRevision === null)
        return { refused: "destination_unauthorized" };
      const context = await readSlackRoutingBinding(
        tx,
        input.accountId,
        input.connection.connectionKey,
        input.projectId,
      );
      if (!context) return { refused: "destination_access_revoked" };
      const locked = await lockProject(
        tx,
        input.accountId,
        input.connection.connectionKey,
        input.projectId,
        {
          lifecycleRevision: context.integration.lifecycleRevision,
          accessRevision: row.source.accessRevision,
          bindingRevision: row.source.bindingRevision,
        },
      );
      if (
        !locked ||
        !(await lockSlackBreakoutOwner(tx, input, context.integration.externalWorkspaceId))
      )
        return { refused: "destination_access_revoked" };
      return mintSendAuthorityProof(tx, input);
    }
    if (input.subject === "provider_projection") {
      if (
        !isDeepStrictEqual(input.destination, input.outboxRow.destination) ||
        input.accessRevision !== input.outboxRow.accessRevision ||
        input.bindingRevision !== input.outboxRow.bindingRevision
      )
        return { refused: "destination_unauthorized" };
      const row = await readSlackUnfurlOperation(tx, input.outboxRow);
      if (!row) return { refused: "destination_unauthorized" };
      if (row.cleanup && row.desired === "restricted") {
        const [installation] = await tx
          .select()
          .from(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.id, row.accountIntegrationId),
              eq(accountIntegrations.accountId, row.accountId),
              eq(accountIntegrations.provider, "slack"),
              isNull(accountIntegrations.disabledAt),
            ),
          )
          .for("update");
        const usable = installation
          ? await readSlackRoutingInstallation(tx, row.accountId, installation.id)
          : null;
        return usable?.secrets.healthCheckedAt && !usable.secrets.healthError
          ? mintSendAuthorityProof(tx, input)
          : { refused: "destination_unauthorized" };
      }
      const locked = await lockProject(tx, row.accountId, row.accountIntegrationId, row.projectId, {
        lifecycleRevision: row.lifecycleRevision,
        accessRevision: row.accessRevision,
        bindingRevision: row.bindingRevision,
      });
      if (
        !locked ||
        locked.binding.id !== row.bindingId ||
        !locked.integration.externalWorkspaceId ||
        !(await isAccountMember(tx, row.sharerUserId, row.accountId))
      )
        return { refused: "destination_unauthorized" };
      const [mapped] = await tx
        .select({ id: externalIdentities.id })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.accountId, row.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, locked.integration.externalWorkspaceId),
            eq(externalIdentities.externalUserId, row.sharerProviderUserId),
            eq(externalIdentities.userId, row.sharerUserId),
          ),
        )
        .limit(1);
      return mapped ? mintSendAuthorityProof(tx, input) : { refused: "destination_unauthorized" };
    }
    if (input.subject === "connection_user") {
      const op = input.outboxRow;
      const installationId = input.connection.connectionKey;
      if ("notice" in input.authorization) {
        const noticeId = input.authorization.notice;
        if (
          op.subjectKind !== "connection_user" ||
          op.op !== "user_notice" ||
          op.identityHoldId ||
          op.userNoticeId !== noticeId ||
          input.originChannel !== null ||
          input.connection.accountId !== input.accountId ||
          input.connection.provider !== "slack" ||
          destination.connection.connectionKey !== installationId ||
          input.recipientProviderUserId !== op.recipientProviderUserId ||
          op.projectId ||
          op.taskId ||
          op.channelId ||
          op.deliveryId ||
          !("op" in op.payload) ||
          op.payload.op !== "user_notice" ||
          op.payload.noticeId !== noticeId
        )
          return { refused: "destination_unauthorized" };
        const [notice] = await tx
          .select()
          .from(integrationUserNotices)
          .where(eq(integrationUserNotices.id, noticeId));
        if (
          !notice ||
          notice.accountId !== input.accountId ||
          notice.provider !== "slack" ||
          notice.connectionKey !== installationId ||
          notice.recipientProviderUserId !== input.recipientProviderUserId ||
          notice.accessTarget.kind !== SLACK_AUTHORITY
        )
          return { refused: "destination_unauthorized" };
        const frozen = slackFrozenAuthoritySchema.safeParse(notice.accessTarget.frozen);
        if (!frozen.success || frozen.data.accountIntegrationId !== installationId)
          return { refused: "destination_unauthorized" };
        let usable = false;
        if (notice.sourceProjectId)
          usable = Boolean(
            await lockProject(tx, input.accountId, installationId, notice.sourceProjectId, {
              lifecycleRevision: frozen.data.lifecycleRevision,
              accessRevision: frozen.data.accessRevision,
            }),
          );
        else {
          const [installation] = await tx
            .select()
            .from(accountIntegrations)
            .where(
              and(
                eq(accountIntegrations.id, installationId),
                eq(accountIntegrations.accountId, input.accountId),
                eq(accountIntegrations.provider, "slack"),
                eq(accountIntegrations.lifecycleRevision, frozen.data.lifecycleRevision),
                isNull(accountIntegrations.disabledAt),
              ),
            )
            .for("update");
          usable = Boolean(installation);
        }
        const installation = usable
          ? await readSlackRoutingInstallation(tx, input.accountId, installationId)
          : null;
        if (
          !installation?.secrets.healthCheckedAt ||
          installation.secrets.healthError !== null ||
          !(await authorizeIntegrationUserNotice(tx, notice))
        )
          return { refused: "destination_access_revoked" };
        const [identity] = await tx
          .select({ userId: externalIdentities.userId })
          .from(externalIdentities)
          .where(
            and(
              eq(externalIdentities.accountId, input.accountId),
              eq(externalIdentities.provider, "slack"),
              eq(externalIdentities.externalWorkspaceId, installation.secrets.externalWorkspaceId),
              eq(externalIdentities.externalUserId, notice.recipientProviderUserId),
              eq(externalIdentities.userId, notice.principalUserId),
            ),
          )
          .for("share");
        return identity
          ? mintSendAuthorityProof(tx, input)
          : { refused: "destination_unauthorized" };
      }
      const holdId = input.authorization.identity_hold;
      if (
        input.connection.accountId !== input.accountId ||
        input.connection.provider !== "slack" ||
        destination.connection.connectionKey !== installationId ||
        input.recipientProviderUserId !== op.recipientProviderUserId ||
        input.originChannel !== op.originChannel ||
        holdId !== op.identityHoldId ||
        op.op !== "identity_prompt" ||
        op.subjectKind !== "connection_user" ||
        op.projectId !== null ||
        op.taskId !== null ||
        op.channelId !== null ||
        op.deliveryId !== null ||
        !("op" in op.payload) ||
        op.payload.op !== "identity_prompt" ||
        op.payload.holdId !== holdId
      )
        return { refused: "destination_unauthorized" };
      const hold = await loadIdentityHoldOrigin(tx, holdId);
      if (
        !hold ||
        hold.connection.accountId !== input.accountId ||
        hold.connection.provider !== "slack" ||
        hold.connection.connectionKey !== installationId ||
        hold.senderProviderUserId !== input.recipientProviderUserId ||
        hold.inbox.actor.isBot ||
        hold.inbox.actor.machine ||
        hold.inbox.accessTarget.kind !== SLACK_AUTHORITY
      )
        return { refused: "destination_unauthorized" };
      const frozen = slackFrozenAuthoritySchema.safeParse(hold.inbox.accessTarget.frozen);
      const origin = hold.inbox.envelope.subject.channelId;
      if (
        !frozen.success ||
        frozen.data.accountIntegrationId !== installationId ||
        (hold.inbox.eventType !== "slack.identity_link" &&
          (typeof origin !== "string" || !origin)) ||
        (input.originChannel !== null && input.originChannel !== origin)
      )
        return { refused: "destination_unauthorized" };
      const [locked] = await tx
        .select()
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, installationId),
            eq(accountIntegrations.accountId, input.accountId),
            eq(accountIntegrations.provider, "slack"),
            eq(accountIntegrations.lifecycleRevision, frozen.data.lifecycleRevision),
            isNull(accountIntegrations.disabledAt),
          ),
        )
        .for("update");
      const row = locked
        ? await readSlackRoutingInstallation(tx, input.accountId, installationId)
        : null;
      if (!row?.secrets.healthCheckedAt || row.secrets.healthError !== null)
        return { refused: "destination_access_revoked" };
      // The hold binds the immutable authenticated origin. Activity and provider usability are checked at dispatch.
      return mintSendAuthorityProof(tx, input);
    }
    const historicalNotice =
      input.subject === "task_channel" &&
      (isRegisteredNoticeCleanup(input.outboxRow) ||
        (input.purpose === "reconcile" &&
          Boolean(readOutboundNotice(input.outboxRow)?.kind.authorizeHistoricalOutcome)));
    if (
      input.subject === "task_channel" &&
      (input.outboxRow.disclosureGrantId || historicalNotice) &&
      (input.outboxRow.op === "delete" || input.purpose === "reconcile")
    ) {
      const grant = input.outboxRow.disclosureGrantId
        ? await readDisclosureProvenance(tx, input.outboxRow)
        : null;
      const noticeProof =
        historicalNotice &&
        (await authorizeOutboundNoticeHistoricalOutcome(
          tx,
          input.outboxRow,
          input.outboxRow.op === "delete" ? "delete" : "reconcile",
        ));
      const coordinates = slackCoordinatesSchema.safeParse(destination.coordinates);
      if (
        (!grant && !noticeProof) ||
        !coordinates.success ||
        coordinates.data.installationId !== destination.connection.connectionKey ||
        input.channelRow.id !== input.outboxRow.channelId ||
        input.channelRow.taskId !== input.outboxRow.taskId ||
        input.projectId !== input.outboxRow.projectId
      )
        return { refused: "destination_unauthorized" };
      const [installation] = await tx
        .select()
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, coordinates.data.installationId),
            eq(accountIntegrations.accountId, input.accountId),
            eq(accountIntegrations.provider, "slack"),
            isNull(accountIntegrations.disabledAt),
          ),
        )
        .for("update");
      const current = installation
        ? await readSlackRoutingInstallation(tx, input.accountId, installation.id)
        : null;
      if (!current?.secrets.healthCheckedAt || current.secrets.healthError !== null)
        return { refused: "destination_access_revoked" };
      return mintSendAuthorityProof(tx, input);
    }
    const coordinates = slackCoordinatesSchema.safeParse(destination.coordinates);
    if (
      !coordinates.success ||
      coordinates.data.installationId !== destination.connection.connectionKey ||
      !["channel", "thread", "dm"].includes(destination.kind) ||
      (destination.kind !== "dm" && coordinates.data.channel.startsWith("D")) ||
      (destination.kind === "thread" && !coordinates.data.thread_ts)
    )
      return { refused: "destination_unauthorized" };
    const installationId = coordinates.data.installationId;
    if (
      input.outboxRow.projectId !== input.projectId ||
      input.outboxRow.subjectKind !== input.subject ||
      (input.subject === "task_channel" &&
        (input.channelRow.provider !== "slack" ||
          input.channelRow.kind !== destination.kind ||
          (input.channelRow.status === "closed" &&
            !(
              input.outboxRow.op === "closure_notice" && input.outboxRow.laneRole === "terminal"
            )) ||
          input.channelRow.taskId !== input.outboxRow.taskId ||
          input.channelRow.id !== input.outboxRow.channelId ||
          input.channelRow.logicalKey !== destination.logicalKey ||
          !compatibleSendCoordinates(
            input.channelRow.coordinates,
            destination.coordinates,
            destination.kind,
          )))
    )
      return { refused: "destination_unauthorized" };
    const context = await readSlackRoutingBinding(
      tx,
      input.accountId,
      installationId,
      input.projectId,
    );
    if (!context) return { refused: "destination_access_revoked" };
    let locked;
    if (input.subject === "task_channel") {
      const rebind: ChannelRebindInput = {
        accountId: input.accountId,
        projectId: input.projectId,
        connectionKey: installationId,
        bindingId: context.binding.id,
        channel: input.channelRow,
      };
      const preparation = prepareSlackChannelRebind(rebind);
      await lockRoutingAuthorityFences(tx, preparation.fences);
      locked = await readSlackRoutingBinding(tx, input.accountId, installationId, input.projectId);
      if (!locked) return { refused: "destination_access_revoked" };
      if (await channelAuthorityDisabled(tx, rebind, input.channelRow))
        return { refused: "destination_access_revoked" };
      const held =
        channelFinalizations.get(tx) ??
        new Map<string, { input: ChannelRebindInput; preparation: ChannelRebindPreparation }>();
      held.set(input.outboxRow.id, { input: rebind, preparation });
      channelFinalizations.set(tx, held);
    } else {
      locked = await lockProject(tx, input.accountId, installationId, input.projectId);
      if (!locked) return { refused: "destination_access_revoked" };
    }
    const accessRevision =
      input.subject === "task_channel" ? locked.integration.accessRevision : input.accessRevision;
    const bindingRevision =
      input.subject === "task_channel" ? locked.binding.bindingRevision : input.bindingRevision;
    if (
      accessRevision == null ||
      bindingRevision == null ||
      input.outboxRow.accessRevision === null ||
      input.outboxRow.bindingRevision === null ||
      (input.subject === "task_channel"
        ? input.outboxRow.accessRevision > accessRevision ||
          input.outboxRow.bindingRevision > bindingRevision
        : input.outboxRow.accessRevision !== accessRevision ||
          input.outboxRow.bindingRevision !== bindingRevision)
    )
      return { refused: "destination_access_revoked" };
    if (destination.kind === "dm") {
      if (input.subject === "pre_task") {
        const match =
          /^(dm-chooser|dm-quote):([0-9a-f-]{36}):/.exec(input.outboxRow.idempotencyKey) ??
          /^dm-overflow:/.exec(input.outboxRow.idempotencyKey);
        const [projection] = await tx
          .select({ projection: slackDmChooserProjections, inbox: integrationInbox })
          .from(slackDmChooserProjections)
          .innerJoin(
            integrationInboxDeliveries,
            eq(integrationInboxDeliveries.id, slackDmChooserProjections.rootDeliveryId),
          )
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(
            and(
              eq(slackDmChooserProjections.rootDeliveryId, input.outboxRow.deliveryId ?? ""),
              eq(slackDmChooserProjections.accountId, input.accountId),
              eq(slackDmChooserProjections.installationId, installationId),
              eq(slackDmChooserProjections.projectId, input.projectId),
            ),
          );
        if (
          !match ||
          !projection ||
          (match[2] && match[2] !== projection.projection.id) ||
          coordinates.data.channel !== projection.projection.channelId ||
          coordinates.data.ownerProviderUserId !== projection.projection.providerUserId ||
          projection.inbox.actor.providerUserId !== projection.projection.providerUserId
        )
          return { refused: "destination_unauthorized" };
        const [owner] = await tx
          .select({ id: externalIdentities.userId })
          .from(externalIdentities)
          .where(
            and(
              eq(externalIdentities.accountId, input.accountId),
              eq(externalIdentities.provider, "slack"),
              eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
              eq(externalIdentities.externalUserId, projection.projection.providerUserId),
            ),
          );
        if (!owner) return { refused: "destination_unauthorized" };
        if (match[1] === "dm-quote" && coordinates.data.thread_ts) {
          const [root] = await tx
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, projection.projection.rootDeliveryId));
          const outcome = root?.decisionState?.outcome;
          if (outcome?.kind === "existing") {
            const [channel] = await tx
              .select()
              .from(taskChannels)
              .where(
                and(
                  eq(taskChannels.id, outcome.channelId),
                  eq(taskChannels.taskId, outcome.taskId),
                  eq(taskChannels.status, "active"),
                  eq(taskChannels.ownerUserId, owner.id),
                ),
              );
            if (!channel || !isDeepStrictEqual(channel.coordinates, destination.coordinates))
              return { refused: "destination_unauthorized" };
          }
        }
        return mintSendAuthorityProof(tx, input);
      }
      if (
        input.channelRow.privacy !== "private" ||
        !input.channelRow.ownerUserId ||
        !coordinates.data.ownerProviderUserId
      )
        return { refused: "destination_unauthorized" };
      const [owner] = await tx
        .select({ userId: externalIdentities.userId })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.accountId, input.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
            eq(externalIdentities.externalUserId, coordinates.data.ownerProviderUserId),
            eq(externalIdentities.userId, input.channelRow.ownerUserId),
          ),
        )
        .limit(1);
      if (!owner) return { refused: "destination_unauthorized" };
    }
    return mintSendAuthorityProof(tx, input);
  },
  async finalizeSendAuthority(tx, input, proof) {
    if (input.subject !== "task_channel") return proof;
    const prepared = channelFinalizations.get(tx)?.get(input.outboxRow.id);
    if (!prepared) return mintSendAuthorityProof(tx, input); // Exact historical cleanup retains its own authorization.
    if (
      !compatibleSendCoordinates(
        input.channelRow.coordinates,
        input.outboxRow.destination.coordinates,
        input.channelRow.kind,
      )
    )
      return { refused: "destination_unauthorized" };
    const closedNotice =
      input.channelRow.kind === "dm" &&
      input.outboxRow.op === "closure_notice" &&
      input.outboxRow.laneRole === "terminal";
    const finalized = await finalizeTaskChannelAuthority(
      tx,
      prepared.input,
      prepared.preparation,
      input.channelRow,
      closedNotice,
    );
    if ("refused" in finalized) return { refused: "destination_access_revoked" };
    return mintSendAuthorityProof(tx, { ...input, channelRow: finalized.channel });
  },
};
export const slackStateAuthority: AuthorityKindSpec = {
  ...slackInstallationAuthority,
  kind: SLACK_STATE_AUTHORITY,
  async admit(tx, { occurrence, accountId }) {
    const row = await readSlackRoutingInstallation(tx, accountId, occurrence.connectionKey);
    const evidence = slackAuthorityEvidenceSchema.safeParse(occurrence.authorityEvidence);
    if (
      !row ||
      occurrence.provider !== "slack" ||
      !evidence.success ||
      evidence.data.lifecycleRevision !== row.installation.lifecycleRevision
    )
      return { refused: "connection_changed" };
    return {
      frozen: {
        accountIntegrationId: row.installation.id,
        lifecycleRevision: row.installation.lifecycleRevision,
        accessRevision: row.installation.accessRevision,
      },
    };
  },
};
