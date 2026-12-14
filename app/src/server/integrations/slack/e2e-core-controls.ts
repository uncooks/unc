import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import { isJsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  taskSubscriptions,
  integrationOutbox,
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  taskInputMailbox,
  integrationDisclosureGrants,
  resultReviews,
  slackDmChooserProjections,
  slackDmChooserChoices,
  externalIdentities,
  slackChannelOffers,
  slackResultCardProjections,
} from "@/server/db/schema";
import {
  readCoreFixtureChannels,
  readCoreFixtureEvidence,
  type CoreFixtureScope,
} from "@/server/e2e/core-channel-fixture";
import { inspectEnvGatedSlackCoreTransport, inspectEnvGatedSlackWorkObjects } from "./client";
import { verifyResultCardAction } from "./result-card-token";
import { loadSlackAccountIntegration } from "./provider-storage";
import { parseSlackCapabilityValue } from "./press-normalize";

function controls(value: JsonValue): { actionId: string; value: string }[] {
  if (Array.isArray(value)) return value.flatMap(controls);
  if (!isJsonObject(value)) return [];
  if (
    typeof value.action_id === "string" &&
    typeof value.value === "string" &&
    parseSlackCapabilityValue(value.value)
  )
    return [{ actionId: value.action_id, value: value.value }];
  return Object.values(value).flatMap(controls);
}

/** Only existing stored renders and fake transport observations; never mint controls here. */
export async function inspectSlackCoreControls(db: AppDb, scope: CoreFixtureScope) {
  const owned = await readCoreFixtureChannels(db, scope);
  if (!owned) return null;
  const coreOnly = await readCoreFixtureEvidence(db, scope);
  if (!coreOnly) return null;
  const ids = owned.channels.map((channel) => channel.id);
  const deliveries = await db
    .select({
      id: integrationInboxDeliveries.id,
      status: integrationInboxDeliveries.status,
      decision: integrationInboxDeliveries.decision,
      reason: integrationInboxDeliveries.reason,
      taskId: integrationInboxDeliveries.taskId,
      decisionGroupId: integrationInboxDeliveries.decisionGroupId,
      decisionGeneration: integrationInboxDeliveries.decisionGeneration,
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.accountId, scope.accountId),
        eq(integrationInbox.provider, "slack"),
        eq(integrationInbox.connectionKey, owned.binding.accountIntegrationId),
        or(
          eq(integrationInboxDeliveries.createProjectId, scope.projectId),
          eq(integrationInboxDeliveries.destinationProjectId, scope.projectId),
          eq(integrationInboxDeliveries.taskId, scope.taskId),
        ),
        or(
          ...owned.channels.map((channel) =>
            and(
              sql`${integrationInbox.payload}->>'channelId' = ${channel.coordinates.channel}`,
              or(
                sql`${integrationInbox.payload}->>'threadTs' is not distinct from ${channel.coordinates.thread_ts ?? null}`,
                channel.kind === "dm" &&
                  channel.privacy === "private" &&
                  channel.ownerUserId === scope.userId
                  ? and(
                      sql`${integrationInbox.payload}->>'channelType' = 'im'`,
                      sql`${integrationInbox.payload}->>'threadTs' is null`,
                      sql`${integrationInbox.actor}->>'providerUserId' = ${channel.coordinates.ownerProviderUserId ?? null}`,
                    )
                  : undefined,
              ),
            ),
          ),
        ),
      ),
    );
  const deliveryIds = deliveries.map((delivery) => delivery.id);
  const pending = await db
    .select({
      id: pendingAgentInputs.id,
      deliveryId: pendingAgentInputs.integrationDeliveryId,
      targetAgentId: pendingAgentInputs.targetAgentId,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      claimed: sql<boolean>`${pendingAgentInputs.dispatchClaimedAt} is not null`,
    })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, scope.taskId),
        inArray(pendingAgentInputs.integrationDeliveryId, deliveryIds),
      ),
    );
  const mailbox = await db
    .select({
      id: taskInputMailbox.id,
      deliveryId: taskInputMailbox.deliveryId,
      sourceChannelIds: taskInputMailbox.sourceChannelIds,
      drained: sql<boolean>`${taskInputMailbox.drainedAt} is not null`,
      claimed: sql<boolean>`${taskInputMailbox.claimToken} is not null`,
    })
    .from(taskInputMailbox)
    .where(
      and(
        eq(taskInputMailbox.taskId, scope.taskId),
        inArray(taskInputMailbox.deliveryId, deliveryIds),
      ),
    );
  const projections = await db
    .select()
    .from(slackResultCardProjections)
    .where(
      and(
        eq(slackResultCardProjections.taskId, scope.taskId),
        inArray(slackResultCardProjections.channelId, ids),
      ),
    );
  const offers = await db
    .select()
    .from(slackChannelOffers)
    .where(
      and(
        eq(slackChannelOffers.taskId, scope.taskId),
        inArray(slackChannelOffers.sourceChannelId, ids),
      ),
    );
  const outbox = await db
    .select({
      id: integrationOutbox.id,
      op: integrationOutbox.op,
      laneRole: integrationOutbox.laneRole,
      status: integrationOutbox.status,
      failureCode: integrationOutbox.lastErrorCode,
      channelId: integrationOutbox.channelId,
      providerMessageId: integrationOutbox.providerMessageId,
      addressedMessageIds: sql<
        string[]
      >`coalesce(${integrationOutbox.payload}->'addressedMessageIds', '[]'::jsonb)`,
    })
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.accountId, scope.accountId),
        eq(integrationOutbox.projectId, scope.projectId),
        eq(integrationOutbox.taskId, scope.taskId),
        inArray(integrationOutbox.channelId, ids),
      ),
    );
  const grants = await db
    .select({
      id: integrationDisclosureGrants.id,
      purpose: integrationDisclosureGrants.purpose,
      scope: integrationDisclosureGrants.scope,
      revokedAt: integrationDisclosureGrants.revokedAt,
    })
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.taskId, scope.taskId),
        eq(integrationDisclosureGrants.ownerUserId, scope.userId),
        inArray(integrationDisclosureGrants.sourceChannelId, ids),
      ),
    );
  const reviews = await db
    .select({
      id: resultReviews.id,
      attemptId: resultReviews.attemptId,
      decision: resultReviews.decision,
    })
    .from(resultReviews)
    .where(eq(resultReviews.taskId, scope.taskId))
    .orderBy(asc(resultReviews.createdAt));
  const fake = inspectEnvGatedSlackCoreTransport(owned.binding.accountIntegrationId);
  const installation = await loadSlackAccountIntegration(db, owned.binding.accountIntegrationId);
  if (!installation) return null;
  const dmRows = await db
    .select({ projection: slackDmChooserProjections, op: integrationOutbox })
    .from(slackDmChooserProjections)
    .innerJoin(
      externalIdentities,
      and(
        eq(externalIdentities.accountId, scope.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, installation.externalWorkspaceId),
        eq(externalIdentities.externalUserId, slackDmChooserProjections.providerUserId),
        eq(externalIdentities.userId, scope.userId),
      ),
    )
    .innerJoin(integrationOutbox, eq(integrationOutbox.id, slackDmChooserProjections.createOpId))
    .where(
      and(
        eq(slackDmChooserProjections.installationId, owned.binding.accountIntegrationId),
        eq(slackDmChooserProjections.projectId, scope.projectId),
        eq(slackDmChooserProjections.accountId, scope.accountId),
      ),
    )
    .orderBy(asc(slackDmChooserProjections.createdAt), asc(slackDmChooserProjections.id));
  const dmChoosers = [];
  for (const { projection, op } of dmRows) {
    if (
      !owned.channels.some(
        (channel) =>
          channel.privacy === "private" && channel.coordinates.channel === projection.channelId,
      )
    )
      continue;
    const choices = await db
      .select()
      .from(slackDmChooserChoices)
      .where(eq(slackDmChooserChoices.projectionId, projection.id));
    const message = fake.posts.find(
      (post) => post.channel === projection.channelId && post.ts === op.providerMessageId,
    );
    dmChoosers.push({
      id: projection.id,
      generation: projection.generation,
      rootDeliveryId: projection.rootDeliveryId,
      messageTs: message?.ts ?? null,
      choices: (message?.blocks ? controls(message.blocks) : []).flatMap((control) => {
        const target = parseSlackCapabilityValue(control.value);
        const choice = choices.find((choice) => choice.id === target?.targetId);
        return choice ? [{ ...control, kind: choice.outcome.kind }] : [];
      }),
    });
  }
  const dmNotices = [];
  for (const { projection } of dmRows) {
    if (
      !owned.channels.some(
        (channel) =>
          channel.kind === "dm" &&
          channel.privacy === "private" &&
          channel.coordinates.channel === projection.channelId &&
          channel.ownerUserId === scope.userId,
      )
    )
      continue;
    const notices = await db
      .select({
        id: integrationOutbox.id,
        providerMessageId: integrationOutbox.providerMessageId,
        idempotencyKey: integrationOutbox.idempotencyKey,
        destination: integrationOutbox.destination,
      })
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.accountId, scope.accountId),
          eq(integrationOutbox.projectId, scope.projectId),
          eq(integrationOutbox.deliveryId, projection.rootDeliveryId),
          eq(integrationOutbox.op, "post"),
          eq(integrationOutbox.status, "sent"),
        ),
      );
    for (const notice of notices) {
      if (
        !notice.idempotencyKey.startsWith("dm-overflow:") ||
        notice.destination.coordinates.installationId !== owned.binding.accountIntegrationId ||
        notice.destination.coordinates.channel !== projection.channelId
      )
        continue;
      const post = fake.posts.find(
        (post) => post.channel === projection.channelId && post.ts === notice.providerMessageId,
      );
      if (post)
        dmNotices.push({
          rootDeliveryId: projection.rootDeliveryId,
          opId: notice.id,
          channel: post.channel,
          ts: post.ts,
          text: post.text,
        });
    }
  }

  const posts = fake.posts.filter((post) =>
    owned.channels.some(
      (channel) =>
        channel.coordinates.channel === post.channel &&
        ((Boolean(channel.coordinates.thread_ts) &&
          channel.coordinates.thread_ts === post.threadTs) ||
          outbox.some(
            (op) =>
              op.channelId === channel.id &&
              op.status === "sent" &&
              op.providerMessageId === post.ts,
          )),
    ),
  );
  const targetIds = new Set([
    ...projections.map((projection) => projection.id),
    ...offers.map((offer) => offer.id),
  ]);
  const modals = fake.openedViews.flatMap(({ triggerId, view }) => {
    if (!isJsonObject(view) || typeof view.private_metadata !== "string") return [];
    let metadata: JsonValue;
    try {
      metadata = JSON.parse(view.private_metadata) as JsonValue;
    } catch {
      return [];
    }
    if (!isJsonObject(metadata) || typeof metadata.capability !== "string") return [];
    const target = parseSlackCapabilityValue(metadata.capability);
    if (!target || !targetIds.has(target.targetId.split(":")[0] ?? "")) return [];
    // Transient response URLs/trigger IDs never leave the fixture. Only the same owner's test opener is eligible.
    if (!triggerId.startsWith(`e2e:${scope.userId}:`)) return [];
    const blocks = Array.isArray(view.blocks) ? view.blocks : [];
    const publicationOptions = blocks.flatMap((block) => {
      if (!isJsonObject(block) || block.block_id !== "publication") return [];
      const element = block.element ?? null;
      if (
        !isJsonObject(element) ||
        element.action_id !== "destination" ||
        !Array.isArray(element.options)
      )
        return [];
      return element.options.flatMap((option) => {
        if (
          !isJsonObject(option) ||
          typeof option.value !== "string" ||
          !z.uuid().safeParse(option.value).success
        )
          return [];
        const text = option.text ?? null;
        return isJsonObject(text) && typeof text.text === "string"
          ? [{ requestId: option.value, label: text.text }]
          : [];
      });
    });
    const { capability, threadTs } = metadata;
    return [
      {
        callbackId: typeof view.callback_id === "string" ? view.callback_id : "",
        publicationOptions,
        publicationConfirmationText: publicationOptions.length
          ? blocks
              .flatMap((block) => {
                if (!isJsonObject(block) || block.type !== "section") return [];
                const text = block.text ?? null;
                return isJsonObject(text) && typeof text.text === "string" ? [text.text] : [];
              })
              .join("\n\n")
          : null,
        privateMetadata: JSON.stringify({
          capability,
          threadTs,
          c: typeof metadata.c === "string" ? metadata.c : null,
        }),
      },
    ];
  });
  const subscriptions = await db
    .select({
      id: taskSubscriptions.id,
      channelId: taskSubscriptions.channelId,
      purpose: taskSubscriptions.purpose,
      status: taskSubscriptions.status,
      closedAt: taskSubscriptions.closedAt,
      closedEventId: taskSubscriptions.closedEventId,
      closureReason: taskSubscriptions.closureReason,
      expiresAt: taskSubscriptions.expiresAt,
      hardExpiresAt: taskSubscriptions.hardExpiresAt,
    })
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.taskId, scope.taskId),
        eq(taskSubscriptions.projectId, scope.projectId),
        eq(taskSubscriptions.accountId, scope.accountId),
        inArray(taskSubscriptions.channelId, ids),
      ),
    )
    .orderBy(asc(taskSubscriptions.id));
  return {
    subscriptions,
    coreOnly,
    ingress: {
      deliveries: deliveries.map(({ reason, ...delivery }) => ({
        ...delivery,
        reason: reason && /^[a-z][a-z0-9_]{0,95}$/.test(reason) ? reason : null,
      })),
      pending,
      mailbox: mailbox
        .filter((row) => row.sourceChannelIds.every((id) => ids.includes(id)))
        .map(({ sourceChannelIds: _sources, ...row }) => row),
    },
    channels: owned.channels.map(
      ({ id, provider, kind, coordinates, side, privacy, status, result, statusSnapshot }) => ({
        id,
        provider,
        kind,
        coordinates,
        side,
        privacy,
        status,
        result,
        receiptTargets: (statusSnapshot?.targets ?? []).map(
          ({ messageId, deliveryId, role, answered, state }) => ({
            messageId,
            deliveryId,
            role,
            answered,
            state,
          }),
        ),
      }),
    ),
    projections: projections.map((projection) => ({
      id: projection.id,
      generation: projection.generation,
      queuedGeneration: projection.queuedGeneration,
      refreshRequested: projection.refreshRequested,
      purpose: projection.purpose,
      lastOpId: projection.lastOpId,
      attemptId: projection.attemptId,
      channelId: projection.channelId,
      messageTs: projection.messageTs,
      controls: projection.desiredRender ? controls(projection.desiredRender.entity) : [],
    })),
    offers: offers.map((offer) => {
      const posted = outbox.find((row) => row.id === offer.outboxId);
      const message = posts.find((post) => post.ts === posted?.providerMessageId);
      return {
        id: offer.id,
        kind: offer.kind,
        state: offer.state,
        grantId: offer.grantId,
        sourceChannelId: offer.sourceChannelId,
        messageTs: message?.ts ?? null,
        controls: message?.blocks ? controls(message.blocks) : [],
      };
    }),
    rootControls: owned.channels.flatMap((channel) => {
      if (!channel.side || channel.privacy !== "private" || channel.ownerUserId !== scope.userId)
        return [];
      const root = posts.find(
        (post) =>
          post.channel === channel.coordinates.channel && post.ts === channel.coordinates.thread_ts,
      );
      return root?.blocks
        ? [
            {
              id: channel.id,
              sourceChannelId: channel.id,
              messageTs: root.ts,
              controls: controls(root.blocks),
            },
          ]
        : [];
    }),
    dmChoosers,
    dmNotices,
    identityLinkControls: inspectEnvGatedSlackWorkObjects(
      owned.binding.accountIntegrationId,
    ).presentedDetails.flatMap((entry) => {
      if (
        !entry.triggerId.startsWith(`${scope.taskId}:`) ||
        !entry.error ||
        !isJsonObject(entry.error) ||
        !Array.isArray(entry.error.actions)
      )
        return [];
      return entry.error.actions.flatMap((action) => {
        if (
          !isJsonObject(action) ||
          action.action_id !== "result_card_link" ||
          typeof action.value !== "string"
        )
          return [];
        const target = verifyResultCardAction(action.value);
        return target?.action === "link" &&
          projections.some(
            (projection) =>
              projection.id === target.cardId &&
              projection.attemptId === target.attemptId &&
              projection.channelId === target.refId,
          )
          ? [{ triggerId: entry.triggerId, actionId: action.action_id, value: action.value }]
          : [];
      });
    }),
    modals,
    grants: grants.map(({ scope, ...grant }) => ({ ...grant, scopeKind: scope.kind })),
    refusedCount: fake.interactionFeedback.filter(
      (entry) =>
        entry.refused &&
        owned.channels.some((channel) => channel.coordinates.channel === entry.channel),
    ).length,
    reviews,
    outbox: outbox.map((row) => ({
      ...row,
      addressedMessageIds: Array.isArray(row.addressedMessageIds)
        ? row.addressedMessageIds.filter(
            (id) =>
              typeof id === "string" &&
              owned.channels.some(
                (channel) =>
                  channel.id === row.channelId &&
                  channel.statusSnapshot?.targets.some((target) => target.messageId === id),
              ),
          )
        : [],
      confirmed: row.status === "sent" && row.providerMessageId !== null,
    })),
    resultCreateFault:
      fake.resultCreateFault &&
      owned.channels.some(
        (channel) => channel.coordinates.channel === fake.resultCreateFault?.channel,
      )
        ? fake.resultCreateFault
        : null,
    reactions: fake.reactions.filter((reaction) =>
      owned.channels.some(
        (channel) =>
          channel.coordinates.channel === reaction.channel &&
          (channel.coordinates.thread_ts === reaction.timestamp ||
            channel.statusSnapshot?.targets.some(
              (target) => target.messageId === reaction.timestamp,
            )),
      ),
    ),
    messages: posts.map(({ channel, ts, threadTs, text }) => ({ channel, ts, threadTs, text })),
  };
}
