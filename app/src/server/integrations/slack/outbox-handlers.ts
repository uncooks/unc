import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import {
  admitExternalOutbox,
  confirmExternalOutboxDispatch,
  confirmExternalOutboxReconcile,
  externalOutboxClient,
  externalOutboxAttemptNow,
  slackOutboxMethods,
} from "../outbound/external-failure";
import { classifyExternalFailure, externalFailureFromError } from "@/server/external-failure";
import { withOutboxDispatchClient } from "./outbox-dispatch-client";
import { isRegisteredNoticeCleanup } from "../outbound/notice-kinds";
import { dispatchSlackDmChooserOutbox, reconcileSlackDmChooserOutbox } from "./dm-chooser-outbox";
import { dispatchHandoffCardOutbox } from "./handoff-outbox";
import { OutboxError } from "../outbound/errors";
import { readSlackBreakout } from "./channel-offer-storage";
import { openSlackBreakout } from "./breakout-open-outbox";
import { renderSlackChannelOffer } from "./channel-offer-render";
import { readSlackMentionAudience } from "./mention-audience";
import { extractSlackMentionIds } from "@/lib/slack-mentions";
import { readEntityNamesForIds } from "../entity-names";
import { escapeSlackEntities } from "./entities";
import { applySlackStatusSnapshot } from "./status-snapshot";
import { dispatchSlackUnfurlOutbox, reconcileSlackUnfurlOutbox } from "./unfurl-outbox";
import { dispatchResultCardOutbox, reconcileResultCardOutbox } from "./result-card-outbox";
import { isJsonObject, jsonStringField } from "@/lib/json-value";
import { dbNow } from "@/server/db/sql-clock";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { OutboxOpPayload } from "@/server/db/json-types";
import {
  accountIntegrations,
  integrationOutbox,
  integrationUserNotices,
  taskChannels,
} from "@/server/db/schema";
import type {
  ChannelOutboundSpec,
  DispatchOutcome,
  OutboundDestinationInput,
  OutboxHandlerContext,
  OutboxOpHandler,
  OutboxRow,
  ReconcileHandler,
} from "../routing/registry";
import { loadSlackAccountIntegration } from "./provider-storage";
import {
  defaultAccountSlackClientFactory,
  SlackApiError,
  type AccountSlackClientFactory,
  type SlackClient,
} from "./client";
import { resolveHoldClaimLink } from "./claim";
import { deriveSlackOutboxPersona, renderSlackOutboxText } from "./outbox-render";
import {
  reconcileSlackMessage,
  reconcileSlackNoticeDelete,
  slackFileShareReceipt,
  slackOutboxCoordinates,
  slackOutboxReceipt,
  slackUploadCheckpointBlocks,
  slackUploadFileId,
  type SlackOutboxCoordinates,
} from "./outbox-reconcile";
import { resolveSlackUploadSource, uploadSlackOutboxFile } from "./outbox-upload";

export const SLACK_OUTBOX_ERROR_CODES = [
  "hold_inactive",
  "upload_source_unavailable",
  "actor_unavailable",
  "channel_not_found",
  "is_archived",
  "not_in_channel",
  "message_not_found",
  "file_not_found",
  "missing_scope",
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "ratelimited",
  "rate_limited",
  "provider_rejected",
] as const;

/** Only transport-level 429 proves a retryable rejection of a write. */
function slackWriteFailure(error: Error | null): DispatchOutcome {
  if (error instanceof ExternalAdmissionSupersededError)
    return { not_sent: true, retryable: true, admissionSuperseded: true };
  const failure = error
    ? (externalFailureFromError(error)?.failure ?? classifyExternalFailure(error))
    : null;
  if (failure?.disposition === "access")
    return { rejected: true, code: error instanceof SlackApiError ? error.code : "invalid_auth" };
  if (!(error instanceof SlackApiError)) return { ambiguous: true };
  if (error.status === 429) return { rate_limited: true, retryAfterMs: error.retryAfterMs ?? 1000 };
  if (
    (error.status !== null && error.status >= 500) ||
    ["timeout", "network_error", "malformed_response"].includes(error.code)
  )
    return { ambiguous: true };
  return {
    rejected: true,
    code: SLACK_OUTBOX_ERROR_CODES.some((code) => code === error.code)
      ? error.code
      : "provider_rejected",
  };
}

export function classifySlackWriteFailure(error: Error | null): DispatchOutcome {
  return {
    ...slackWriteFailure(error),
    external: error ? externalFailureFromError(error) : undefined,
  };
}
function marker(op: OutboxRow) {
  return { event_type: "unc_outbox", event_payload: { marker: op.marker ?? op.idempotencyKey } };
}

export interface SlackOutboundDependencies {
  loadHoldOrigin?: typeof loadIdentityHoldOrigin;
  resolveClaimLink?: (
    db: AppDb,
    holdId: string,
  ) => Promise<{ kind: "claim"; url: string } | { kind: "admin_help" } | { kind: "inactive" }>;
  resolveUploadSource?: typeof resolveSlackUploadSource;
}
/** Unavailable/overflowing read evidence falls back to a recipient-only DM, never a public post. */
async function identityOriginUsable(
  client: SlackClient,
  channel: string,
  botUserId: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const info = await client.conversationsInfo({ channel, maxRetries: 0 }, { signal });
    if (info.id !== channel || info.isArchived) return false;
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = await client.conversationsMembers({ channel, cursor, limit: 200 }, { signal });
      if (result.members.includes(botUserId)) return true;
      if (!result.nextCursor) return false;
      cursor = result.nextCursor;
    }
  } catch {
    return false;
  }
  return false;
}

export function createSlackOutbound(
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
  dependencies: SlackOutboundDependencies = {},
) {
  async function load(
    destination: OutboundDestinationInput,
    ctx: Pick<OutboxHandlerContext, "db"> &
      Partial<Pick<OutboxHandlerContext, "signal" | "dispatch">>,
    row: OutboxRow = destination.outboxRow,
  ) {
    const installationId =
      destination.subject === "connection_user" || destination.subject === "task_user"
        ? destination.connection.connectionKey
        : slackOutboxCoordinates(destination).installationId;
    const installation = await loadSlackAccountIntegration(ctx.db, installationId);
    if (!installation || installation.accountId !== destination.accountId)
      throw new SlackApiError("outbox", "invalid_auth");
    return {
      installation,
      client: externalOutboxClient(
        ctx.db,
        row,
        withOutboxDispatchClient(clientFactory(installation, { opId: row.id, op: row.op }), ctx),
        slackOutboxMethods,
        {
          credentialFingerprint: JSON.stringify([
            installation.id,
            installation.lifecycleRevision,
            installation.accessRevision,
          ]),
          expectedGeneration: [
            {
              actual: sql`EXISTS (SELECT 1 FROM ${accountIntegrations}
              WHERE ${accountIntegrations.id} = ${installation.id}
                AND ${accountIntegrations.accountId} = ${installation.accountId}
                AND ${accountIntegrations.lifecycleRevision} = ${installation.lifecycleRevision}
                AND ${accountIntegrations.accessRevision} = ${installation.accessRevision})`,
              expected: true,
            },
          ],
        },
      ),
    };
  }

  async function renderText(
    client: SlackClient,
    op: OutboxRow,
    coordinates: SlackOutboxCoordinates,
    ctx: OutboxHandlerContext,
    text: string,
  ): Promise<string> {
    if (op.disclosureGrantId || op.op === "result_card" || !/@[A-Za-z0-9_]/.test(text))
      return renderSlackOutboxText(text);
    const ids = extractSlackMentionIds(text);
    const audience = await readSlackMentionAudience(
      ctx.db,
      client,
      op,
      coordinates,
      ctx.signal,
      ids,
    );
    // Names are presentation: a failed read prints the ids, never fails the post.
    const names = await readEntityNamesForIds(ctx.db, {
      accountIntegrationId: coordinates.installationId,
      kind: "user",
      externalIds: ids,
    }).catch(() => new Map<string, string>());
    return renderSlackOutboxText(text, audience, { names });
  }

  async function post(
    client: SlackClient,
    op: OutboxRow,
    coordinates: SlackOutboxCoordinates,
    ctx: OutboxHandlerContext,
    text: string,
    persona = false,
  ): Promise<DispatchOutcome> {
    const identity =
      persona && op.actor?.kind === "agent" && op.taskId
        ? await deriveSlackOutboxPersona(ctx.db, op.actor.agentId, op.taskId)
        : {};
    const offer = await renderSlackChannelOffer(ctx.db, op);
    // An automatic Result root is the card title, escaped like the card's own message text.
    const renderedText =
      offer?.text ??
      (op.op === "create_root" && op.payload.automaticResult === true
        ? escapeSlackEntities(text)
        : await renderText(client, op, coordinates, ctx, text));
    const result = await client.chatPostMessage(
      {
        channel: coordinates.channel,
        ...(coordinates.thread_ts ? { thread_ts: coordinates.thread_ts } : {}),
        text: renderedText,
        ...(offer ? { blocks: offer.blocks } : {}),
        metadata: marker(op),
        ...identity,
        maxRetries: 0,
      },
      { signal: ctx.signal },
    );
    if (!result.ts) return { ambiguous: true };
    return {
      sent: true,
      providerMessageId: result.ts,
      receipt: slackOutboxReceipt(coordinates, result.ts, op.op === "create_root"),
    };
  }

  async function status(
    state: OutboxOpPayload,
    destination: OutboundDestinationInput,
    ctx: OutboxHandlerContext,
    row: OutboxRow = destination.outboxRow,
  ): Promise<DispatchOutcome> {
    if (!("op" in state) || state.op !== "status" || destination.subject !== "task_channel")
      return { rejected: true, code: "channel_op_unsupported" };
    const { client } = await load(destination, ctx, row);
    const snapshot = state.snapshot ?? destination.channelRow.statusSnapshot;
    if (snapshot) await applySlackStatusSnapshot(ctx.db, client, destination, snapshot, ctx);
    return { sent: true };
  }

  const handler: OutboxOpHandler = {
    async dispatch(op, destination, ctx) {
      try {
        const payload = op.payload;
        if (!("op" in payload)) return { rejected: true, code: "channel_op_unsupported" };
        if (payload.op === "open_private_channel") {
          const { client, installation } = await load(destination, ctx, op);
          const opened = await openSlackBreakout({ op, destination, ctx, client, installation });
          return { sent: true, ...opened };
        }
        if (payload.op === "identity_prompt") {
          if (
            destination.subject !== "connection_user" ||
            !("identity_hold" in destination.authorization) ||
            payload.holdId !== destination.authorization.identity_hold
          )
            return { rejected: true, code: "destination_unauthorized" };
          const hold = await (dependencies.loadHoldOrigin ?? loadIdentityHoldOrigin)(
            ctx.db,
            payload.holdId,
          );
          const [clock] = await ctx.db
            .select({ now: dbNow().mapWith(integrationOutbox.createdAt) })
            .from(integrationOutbox)
            .where(eq(integrationOutbox.id, op.id))
            .limit(1);
          if (
            !hold ||
            !clock ||
            hold.status !== "awaiting_identity" ||
            !hold.expiresAt ||
            hold.expiresAt <= clock.now
          )
            return { rejected: true, code: "hold_inactive" };
          if (
            hold.holdId !== payload.holdId ||
            hold.connection.accountId !== destination.accountId ||
            hold.connection.provider !== "slack" ||
            hold.connection.connectionKey !== destination.connection.connectionKey ||
            hold.senderProviderUserId !== destination.recipientProviderUserId ||
            hold.inbox.accountId !== destination.accountId ||
            hold.inbox.provider !== "slack" ||
            hold.inbox.connectionKey !== hold.connection.connectionKey ||
            hold.inbox.actor.providerUserId !== hold.senderProviderUserId ||
            hold.inbox.actor.isBot ||
            hold.inbox.actor.machine
          )
            return { rejected: true, code: "destination_unauthorized" };
          const { client, installation } = await load(destination, ctx, op);
          const frozen = hold.inbox.accessTarget.frozen;
          if (
            hold.inbox.accessTarget.kind !== "slack_installation" ||
            !isJsonObject(frozen) ||
            frozen.accountIntegrationId !== installation.id ||
            frozen.lifecycleRevision !== installation.lifecycleRevision ||
            installation.disabledAt ||
            !installation.healthCheckedAt ||
            installation.healthError
          )
            return { rejected: true, code: "destination_access_revoked" };
          const origin = isJsonObject(hold.inbox.payload)
            ? jsonStringField(hold.inbox.payload, "channelId")
            : null;
          const usable = origin
            ? await identityOriginUsable(client, origin, installation.botUserId, ctx.signal)
            : false;
          const link = await (dependencies.resolveClaimLink ?? resolveHoldClaimLink)(
            ctx.db,
            payload.holdId,
          );
          if (link.kind === "inactive") return { rejected: true, code: "hold_inactive" };
          const text =
            link.kind === "claim"
              ? `Link your Slack account to unc: <${link.url}|link your Slack account to unc>.`
              : "Ask an unc administrator to link your Slack account to unc.";
          if (usable && origin) {
            try {
              await client.chatPostEphemeral(
                { channel: origin, user: hold.senderProviderUserId, text, maxRetries: 0 },
                { signal: ctx.signal },
              );
              return { sent: true };
            } catch (error) {
              if (
                !(error instanceof SlackApiError) ||
                ![
                  "channel_not_found",
                  "not_in_channel",
                  "is_archived",
                  "user_not_in_channel",
                ].includes(error.code) ||
                (error.status !== null && error.status >= 500)
              )
                throw error;
            }
          }
          const dm = await client.conversationsOpen(
            { users: destination.recipientProviderUserId, maxRetries: 0 },
            { signal: ctx.signal },
          );
          const sent = await client.chatPostMessage(
            { channel: dm.channelId, text, maxRetries: 0 },
            { signal: ctx.signal },
          );
          return sent.ts ? { sent: true, providerMessageId: sent.ts } : { ambiguous: true };
        }
        if (payload.op === "user_notice") {
          if (
            destination.subject !== "connection_user" ||
            !("notice" in destination.authorization) ||
            destination.authorization.notice !== payload.noticeId
          )
            return { rejected: true, code: "destination_unauthorized" };
          const [notice] = await ctx.db
            .select()
            .from(integrationUserNotices)
            .where(eq(integrationUserNotices.id, payload.noticeId));
          if (
            !notice ||
            notice.revokedAt ||
            (notice.expiresAt && notice.expiresAt <= externalOutboxAttemptNow(op)) ||
            notice.connectionKey !== destination.connection.connectionKey ||
            notice.accountId !== destination.accountId ||
            notice.recipientProviderUserId !== destination.recipientProviderUserId
          )
            return { rejected: true, code: "destination_unauthorized" };
          const { client, installation } = await load(destination, ctx, op);
          const frozen = notice.accessTarget.frozen;
          if (
            notice.accessTarget.kind !== "slack_installation" ||
            !isJsonObject(frozen) ||
            frozen.accountIntegrationId !== installation.id ||
            frozen.lifecycleRevision !== installation.lifecycleRevision ||
            installation.disabledAt ||
            !installation.healthCheckedAt ||
            installation.healthError
          )
            return { rejected: true, code: "destination_access_revoked" };
          const dm = await client.conversationsOpen(
            { users: notice.recipientProviderUserId, maxRetries: 0 },
            { signal: ctx.signal },
          );
          const sent = await client.chatPostMessage(
            {
              channel: dm.channelId,
              text: renderSlackOutboxText(notice.body),
              metadata: marker(op),
              maxRetries: 0,
            },
            { signal: ctx.signal },
          );
          return sent.ts ? { sent: true, providerMessageId: sent.ts } : { ambiguous: true };
        }
        if (destination.subject === "connection_user" || destination.subject === "task_user")
          return { rejected: true, code: "destination_unauthorized" };
        const coordinates = slackOutboxCoordinates(destination);
        if (payload.op === "status") return await status(payload, destination, ctx, op);
        const { client } = await load(destination, ctx, op);
        if (payload.op === "unfurl") return await dispatchSlackUnfurlOutbox({ client, op, ctx });
        if (payload.op === "closure_notice") {
          if (
            destination.subject !== "task_channel" ||
            destination.channelRow.privacy !== "private" ||
            !coordinates.thread_ts
          )
            return { rejected: true, code: "destination_unauthorized" };
          let link: string | null = null;
          const [successor] = await ctx.db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, payload.successorChannelId));
          const [root] = op.dependsOnOpId
            ? await ctx.db
                .select()
                .from(integrationOutbox)
                .where(eq(integrationOutbox.id, op.dependsOnOpId))
            : [];
          if (
            payload.linkAllowed &&
            successor &&
            root?.status === "sent" &&
            root.op === "create_root" &&
            root.channelId === successor.id &&
            root.rootGeneration === payload.successorRootGeneration &&
            root.providerMessageId &&
            successor.rootGeneration === payload.successorRootGeneration &&
            successor.taskId === op.taskId &&
            successor.privacy === "private" &&
            successor.ownerUserId === destination.channelRow.ownerUserId &&
            successor.provider === "slack" &&
            jsonStringField(successor.coordinates, "installationId") === coordinates.installationId
          ) {
            const successorChannel = jsonStringField(root.receipt?.coordinates ?? {}, "channel");
            if (successorChannel)
              try {
                const result = await client.chatGetPermalink(
                  { channel: successorChannel, message_ts: root.providerMessageId, maxRetries: 0 },
                  { signal: ctx.signal },
                );
                if (/^https:\/\/[^<>|\s]+$/.test(result.permalink)) link = result.permalink;
              } catch {
                /* A pointer without a link still explains the closure. */
              }
          }
          return await post(
            client,
            op,
            coordinates,
            ctx,
            link ? `Continued in a new thread: ${link}` : "Continued in a new thread.",
          );
        }
        const dm = await dispatchSlackDmChooserOutbox({ client, op, coordinates, ctx });
        if (dm) return dm;
        const handoff = await dispatchHandoffCardOutbox({ client, op, coordinates, ctx });
        if (handoff) return handoff;
        const card = await dispatchResultCardOutbox({ client, op, coordinates, ctx });
        if (card) return card;
        if (payload.op === "post" || payload.op === "create_root" || payload.op === "result_card")
          return await post(
            client,
            op,
            coordinates,
            ctx,
            payload.text,
            payload.op !== "result_card",
          );
        if (payload.op === "update") {
          const offer = await renderSlackChannelOffer(ctx.db, op);
          const providerMessageId = offer?.providerMessageId ?? payload.providerMessageId;
          await client.chatUpdate(
            {
              channel: coordinates.channel,
              ts: providerMessageId,
              text: offer?.text ?? (await renderText(client, op, coordinates, ctx, payload.text)),
              ...(offer ? { blocks: offer.blocks } : {}),
              maxRetries: 0,
            },
            { signal: ctx.signal },
          );
          return {
            sent: true,
            providerMessageId,
            receipt: slackOutboxReceipt(coordinates, providerMessageId),
          };
        }
        if (payload.op === "delete") {
          try {
            if (payload.redactText) {
              await client.chatUpdate(
                {
                  channel: coordinates.channel,
                  ts: payload.providerMessageId,
                  text: payload.redactText,
                  blocks: [],
                  maxRetries: 0,
                },
                { signal: ctx.signal },
              );
            } else {
              await client.chatDelete(
                { channel: coordinates.channel, ts: payload.providerMessageId, maxRetries: 0 },
                { signal: ctx.signal },
              );
            }
          } catch (error) {
            if (!(error instanceof SlackApiError) || error.code !== "message_not_found")
              throw error;
          }
          return { sent: true };
        }
        if (payload.op === "reaction") {
          try {
            const opts = {
              channel: coordinates.channel,
              timestamp: payload.providerMessageId,
              name: payload.reaction,
              maxRetries: 0,
            };
            if (payload.remove) await client.reactionsRemove(opts, { signal: ctx.signal });
            else await client.reactionsAdd(opts, { signal: ctx.signal });
          } catch (error) {
            if (
              !(error instanceof SlackApiError) ||
              !(payload.remove ? ["no_reaction", "not_reacted"] : ["already_reacted"]).includes(
                error.code,
              )
            )
              throw error;
          }
          return { sent: true };
        }
        if (payload.op === "upload") {
          if (slackUploadCheckpointBlocks(op)) return { ambiguous: true };
          const source = await (dependencies.resolveUploadSource ?? resolveSlackUploadSource)(
            ctx.db,
            op,
            ctx.signal,
          );
          if (!source) return { rejected: true, code: "upload_source_unavailable" };
          return await uploadSlackOutboxFile({ client, op, coordinates, ctx, source });
        }
        return { rejected: true, code: "channel_op_unsupported" };
      } catch (error) {
        if (error instanceof ExternalAdmissionSupersededError)
          return classifySlackWriteFailure(error);
        if ("op" in op.payload && op.payload.op === "open_private_channel") {
          try {
            const row = await readSlackBreakout(ctx.db, op.payload.intentId);
            if (row) {
              const { client } = await load(destination, ctx, op);
              await client.chatPostEphemeral(
                {
                  channel: jsonStringField(row.source.coordinates, "channel") ?? "",
                  user: row.intent.providerUserId,
                  text: "Your DM thread could not be opened. Press Continue in DM again, or ask an admin to retry it from task chat.",
                  maxRetries: 0,
                },
                { signal: ctx.signal },
              );
            }
          } catch {
            /* Failure feedback does not change the durable operation outcome. */
          }
        }
        if (error instanceof OutboxError) return { rejected: true, code: error.code };
        return classifySlackWriteFailure(error instanceof Error ? error : null);
      }
    },
  };
  const reconcile: ReconcileHandler = {
    async reconcile(op, destination, ctx) {
      if (destination.subject === "connection_user") return { unknown: true };
      try {
        if (destination.subject === "task_user") {
          const { client, installation } = await load(destination, ctx, op);
          return {
            found: true,
            ...(await openSlackBreakout({ op, destination, ctx, client, installation })),
          };
        }
        const coordinates = slackOutboxCoordinates(destination);
        const { client, installation } = await load(destination, ctx, op);
        if (op.op === "delete" && isRegisteredNoticeCleanup(op))
          return await reconcileSlackNoticeDelete({ client, op, coordinates, signal: ctx.signal });
        if (op.op === "unfurl")
          return await reconcileSlackUnfurlOutbox({ db: ctx.db, client, op, signal: ctx.signal });
        if (op.op === "upload") {
          const fileId = slackUploadFileId(ctx.providerCheckpoint);
          if (!fileId) return { unknown: true };
          const file = await client.filesInfo(
            { file: fileId, maxRetries: 0 },
            { signal: ctx.signal },
          );
          if (file.id !== fileId) return { unknown: true };
          const receipt = slackFileShareReceipt(file, coordinates);
          return receipt ? { found: true, providerMessageId: fileId, receipt } : { unknown: true };
        }
        const self = await client.authTest({ signal: ctx.signal });
        const dm = await reconcileSlackDmChooserOutbox({
          db: ctx.db,
          client,
          op,
          coordinates,
          self: { botId: self.bot_id ?? null, appId: installation.appId },
          signal: ctx.signal,
        });
        if (dm) return dm;
        const card = await reconcileResultCardOutbox({
          db: ctx.db,
          client,
          op,
          coordinates,
          self: { botId: self.bot_id ?? null, appId: installation.appId },
          signal: ctx.signal,
        });
        if (card) return card;
        if (!["post", "create_root", "status", "result_card", "closure_notice"].includes(op.op))
          return { unknown: true };
        return await reconcileSlackMessage({
          client,
          op,
          coordinates,
          self: { botId: self.bot_id ?? null, appId: installation.appId },
          signal: ctx.signal,
        });
      } catch (error) {
        const outcome = classifySlackWriteFailure(error instanceof Error ? error : null);
        // A failed evidence lookup cannot disprove an earlier ambiguous write.
        if (outcome.admissionSuperseded)
          return { not_sent: true, retryable: true, admissionSuperseded: true };
        return "rate_limited" in outcome ? outcome : { unknown: true, external: outcome.external };
      }
    },
  };
  const inPlaceStatus: NonNullable<ChannelOutboundSpec["inPlaceStatus"]> = {
    maxProcessingMs: 40_000,
    async applyLatest(state, _seq, destination, ctx) {
      try {
        return await confirmExternalOutboxDispatch({
          dispatch: (op, target, context) => status(op.payload, target, context, op),
        }).dispatch({ ...destination.outboxRow, payload: state }, destination, ctx);
      } catch (error) {
        return classifySlackWriteFailure(error instanceof Error ? error : null);
      }
    },
  };
  return {
    externalAdmission: admitExternalOutbox,
    handlers: {
      create_root: confirmExternalOutboxDispatch(handler),
      closure_notice: confirmExternalOutboxDispatch(handler),
      post: confirmExternalOutboxDispatch(handler),
      update: confirmExternalOutboxDispatch(handler),
      delete: confirmExternalOutboxDispatch(handler),
      reaction: confirmExternalOutboxDispatch(handler),
      status: confirmExternalOutboxDispatch(handler),
      upload: confirmExternalOutboxDispatch(handler),
      result_card: confirmExternalOutboxDispatch(handler),
      open_private_channel: confirmExternalOutboxDispatch(handler),
      unfurl: confirmExternalOutboxDispatch(handler),
    },
    reconcile: confirmExternalOutboxReconcile(reconcile),
    inPlaceStatus,
    identityPromptHandler: confirmExternalOutboxDispatch(handler),
  };
}
