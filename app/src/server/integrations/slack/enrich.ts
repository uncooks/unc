import { RoutingRefusal } from "../routing/settlement-errors";
import { wrapSlackInbound, ensureInboundFailureRegistry } from "../routing/external-failure";
import { resolveSlackSelfIdentityStrict } from "./self-identity";
import { refreshCanvasPublicationDestinationNames } from "./canvas-publication-labels";
import { formatSlackInitialThreadContext } from "@/server/engine/messages";
import { renderSlackMessageTextResult, toSingleLineResult } from "./blocks";
import { isOwnSlackMessage, resolveSlackSelfIdentity } from "./echo";
import { resolveSlackAuthorPresentation } from "./author-presentation";
import { and, eq } from "drizzle-orm";
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { integrationInbox } from "@/server/db/schema";
import type { IntegrationAttachmentDescriptor } from "@/server/db/json-types";
import type { EnrichedOccurrenceProjection, InboxOccurrence } from "../routing/registry";
import {
  asSlackAccountIntegration,
  defaultAccountSlackClientFactory,
  type AccountSlackClientFactory,
  type SlackMessage,
  SlackApiError,
  SLACK_UNAVAILABLE_FILE_ERROR_CODES,
  toSlackMessage,
} from "./client";
import { loadSlackAccountIntegration } from "./provider-storage";
import { safeSlackFiles } from "./normalize";
import {
  MAX_SLACK_FILES_PER_BATCH,
  MAX_SLACK_FILES_PER_SOURCE_SCAN,
  isSlackCanvasFile,
  parseSlackFiles,
} from "./files";
import { slackFileAttachmentRef } from "./routing-attachments";

/** Bounded provider reads precede the routing transaction and never create transcript markers. */
async function precedingThreadContext(input: {
  client: ReturnType<AccountSlackClientFactory>;
  installation: Parameters<typeof asSlackAccountIntegration>[0];
  channel: string;
  threadTs: string;
  summonsTs: string;
  signal: AbortSignal;
}): Promise<string> {
  const { client, channel, threadTs, summonsTs, signal } = input;
  const collected = new Map<string, string>();
  let truncated = false;
  let cursor: string | undefined;
  try {
    const self = await resolveSlackSelfIdentity(input.installation, client);
    for (let page = 0; page < 3; page++) {
      const replies = await client.conversationsReplies(
        { channel, ts: threadTs, cursor, limit: 100, maxRetries: 0 },
        { signal },
      );
      for (const message of replies.messages) {
        if (
          !message.ts ||
          message.ts >= summonsTs ||
          collected.has(message.ts) ||
          isOwnSlackMessage(message, self)
        )
          continue;
        if (collected.size >= 200) {
          truncated = true;
          break;
        }
        const rendered = renderSlackMessageTextResult({
          message,
          botUserId: self.botUserId,
          maxChars: 40_000,
        });
        const line = toSingleLineResult(rendered.text, 400);
        if (rendered.truncated || line.truncated) truncated = true;
        collected.set(message.ts, `${message.user ?? message.bot_id ?? "unknown"}: ${line.text}`);
      }
      if (collected.size >= 200 || !replies.nextCursor) break;
      cursor = replies.nextCursor;
      if (page === 2) truncated = true;
    }
  } catch {
    if (signal.aborted) throw new Error("slack_enrichment_cancelled");
    // Discussion context is best effort; authenticated input remains deliverable.
    truncated = true;
  }
  if (!collected.size) return "";
  const lines = [...collected].sort(([a], [b]) => a.localeCompare(b)).slice(-30);
  return formatSlackInitialThreadContext({
    lines: lines.map(([, text]) => text),
    truncated: truncated || collected.size > 30,
  });
}

function descriptors(
  installationId: string,
  files: JsonObject[],
): IntegrationAttachmentDescriptor[] {
  return files.flatMap((file) => {
    const fileId = jsonStringField(file, "id");
    if (!fileId) return [];
    return [
      {
        ref: slackFileAttachmentRef(installationId, fileId),
        name: jsonStringField(file, "name") ?? fileId,
        size: typeof file.size === "number" ? file.size : 0,
        mime: jsonStringField(file, "mimetype") ?? "application/octet-stream",
      },
    ];
  });
}

async function hasDelete(db: AppDb, inbox: InboxOccurrence): Promise<boolean> {
  const [deleted] = await db
    .select({ id: integrationInbox.id })
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, inbox.accountId),
        eq(integrationInbox.provider, inbox.provider),
        eq(integrationInbox.connectionKey, inbox.connectionKey),
        eq(integrationInbox.subjectKey, inbox.subjectKey ?? ""),
        eq(integrationInbox.isDelete, true),
      ),
    )
    .limit(1);
  return !!deleted;
}

/** Worker-only reads enrich missing transport fields without replacing authenticated content. */
export function createSlackOccurrenceEnricher(
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
): (
  db: AppDb,
  input: { inbox: InboxOccurrence; signal: AbortSignal },
) => Promise<EnrichedOccurrenceProjection> {
  return async (db, { inbox, signal }) => {
    if (!isJsonObject(inbox.payload)) throw new Error("slack_projection_invalid");
    const payload = inbox.payload;
    if (
      inbox.eventClass === "capability_press" &&
      inbox.capabilityTarget?.kind === "result.publish" &&
      inbox.capabilityTarget.taskId
    ) {
      await refreshCanvasPublicationDestinationNames(
        db,
        { taskId: inbox.capabilityTarget.taskId, accountId: inbox.accountId },
        clientFactory,
      );
    }
    if (inbox.eventClass === "capability_press" || inbox.eventType === "slack.identity_link")
      return { envelope: inbox.envelope, payload, attachments: [] };
    const message = payload.message != null && isJsonObject(payload.message) ? payload.message : {};
    const channelId = jsonStringField(payload, "channelId");
    const ts = jsonStringField(payload, "ts");
    const threadTs = jsonStringField(payload, "threadTs") ?? ts;
    if (!channelId || !ts || !threadTs) throw new Error("slack_projection_invalid");
    if (inbox.eventClass === "input_mutation") {
      return {
        envelope: inbox.envelope,
        payload,
        attachments: inbox.isDelete
          ? []
          : descriptors(inbox.connectionKey, safeSlackFiles(message.files)),
      };
    }
    const installation = await loadSlackAccountIntegration(db, inbox.connectionKey);
    if (
      !installation ||
      installation.accountId !== inbox.accountId ||
      installation.disabledAt !== null
    )
      throw new Error("slack_installation_inactive");
    const accountInstallation = asSlackAccountIntegration(installation);
    ensureInboundFailureRegistry();
    const rawClient = clientFactory(asSlackAccountIntegration(installation));
    const client = wrapSlackInbound(db, rawClient, installation, "slack_inbound_enrichment");
    // Worker recovery only affects future admissions; settled passive events stay passive.
    if (!installation.botId)
      await resolveSlackSelfIdentityStrict(db, accountInstallation, client, signal);
    const fetched = await client.conversationsRepliesMessage(
      { channel: channelId, ts: threadTs, messageTs: ts, maxPages: 5, include_all_metadata: true },
      { signal },
    );
    if (!fetched && !(await hasDelete(db, inbox))) throw new Error("slack_message_unavailable");
    const fetchedFiles = Array.isArray(fetched?.files)
      ? safeSlackFiles(fetched.files.slice(0, MAX_SLACK_FILES_PER_SOURCE_SCAN))
      : [];
    let files: JsonObject[] = Array.isArray(message.files)
      ? safeSlackFiles(message.files)
      : fetchedFiles;
    let unavailableFiles = 0;
    if (!Array.isArray(message.files)) {
      files = [];
      const seen = new Set<string>();
      for (const fetchedFile of fetchedFiles) {
        const fileId = jsonStringField(fetchedFile, "id");
        if (!fileId || seen.has(fileId)) continue;
        if (seen.size >= MAX_SLACK_FILES_PER_BATCH) break;
        seen.add(fileId);
        try {
          const metadata = await client.filesInfo({ file: fileId }, { signal });
          if (jsonStringField(metadata, "id") !== fileId)
            throw new SlackApiError("files.info", "malformed_response");
          if (isSlackCanvasFile(metadata)) continue;
          const [resolved] = parseSlackFiles([metadata]);
          if (!resolved || resolved.externalFileId !== fileId)
            throw new SlackApiError("files.info", "malformed_response");
          files.push({
            id: resolved.externalFileId,
            name: resolved.filename,
            size: resolved.sizeBytes,
            mimetype: resolved.mimeType,
          });
        } catch (error) {
          if (signal.aborted) throw new Error("slack_enrichment_cancelled");
          if (error instanceof RoutingRefusal && error.external?.failure.disposition === "unit") {
            unavailableFiles += 1;
            continue;
          }
          if (
            !(error instanceof SlackApiError) ||
            error.status === 429 ||
            (error.status !== null && error.status >= 500) ||
            !SLACK_UNAVAILABLE_FILE_ERROR_CODES.has(error.code)
          )
            throw error;
          unavailableFiles += 1;
        }
      }
    }
    const channelType = jsonStringField(payload, "channelType") ?? fetched?.channel_type ?? null;
    const url = !fetched?.edited?.ts && fetched?.permalink ? fetched.permalink : undefined;
    async function ownRootMarker(candidate: SlackMessage | null): Promise<string | undefined> {
      if (!candidate || (candidate.channel !== undefined && candidate.channel !== channelId))
        return undefined;
      const metadata =
        candidate.metadata != null && isJsonObject(candidate.metadata) ? candidate.metadata : null;
      const eventPayload =
        metadata?.event_payload != null && isJsonObject(metadata.event_payload)
          ? metadata.event_payload
          : null;
      if (metadata?.event_type !== "unc_outbox" || typeof eventPayload?.marker !== "string")
        return undefined;
      const self = await resolveSlackSelfIdentityStrict(db, accountInstallation, client, signal);
      const ownBot = isOwnSlackMessage(candidate, self);
      return ownBot ? eventPayload.marker : undefined;
    }
    let parentRootMarker = inbox.actor.isBot
      ? await ownRootMarker(toSlackMessage(message))
      : undefined;
    const ownRootEcho = Boolean(parentRootMarker);
    if (threadTs !== ts && !inbox.isDelete && !parentRootMarker) {
      const parent = await client.conversationsRepliesMessage(
        { channel: channelId, ts: threadTs, maxPages: 5, include_all_metadata: true },
        { signal },
      );
      if (!parent && !(await hasDelete(db, inbox))) throw new Error("slack_parent_unavailable");
      parentRootMarker = await ownRootMarker(parent);
    }
    const threadContext =
      threadTs !== ts && inbox.eventType === "slack.mention" && !inbox.actor.isBot
        ? await precedingThreadContext({
            client: wrapSlackInbound(db, rawClient, installation, "slack_inbound_metadata"),
            installation,
            channel: channelId,
            threadTs,
            summonsTs: ts,
            signal,
          })
        : "";
    const author =
      inbox.eventType === "slack.dm_message" && !inbox.actor.isBot
        ? await resolveSlackAuthorPresentation({
            db,
            client,
            integration: installation,
            message: toSlackMessage(message),
          })
        : null;
    return {
      envelope: {
        ...inbox.envelope,
        ...(unavailableFiles > 0
          ? {
              text: `${inbox.envelope.text ?? ""}\n\nAttachment unavailable: upload_source_unavailable`,
            }
          : {}),
        ...(url ? { url } : {}),
        subject: { ...inbox.envelope.subject, channelType },
      },
      payload: {
        ...payload,
        ...(threadContext ? { threadContext } : {}),
        ...(channelType ? { channelType } : {}),
        ...(author?.externalUserName ? { senderName: author.externalUserName } : {}),
        message: { ...message, files },
        ...(unavailableFiles > 0
          ? {
              attachmentIssues: {
                droppedCount: unavailableFiles,
                reasons: [{ reason: "upload_source_unavailable", count: unavailableFiles }],
              },
            }
          : {}),
      },
      attachments: descriptors(inbox.connectionKey, files),
      ...(parentRootMarker ? { parentRootMarker } : {}),
      ...(ownRootEcho ? { ownRootEcho: true } : {}),
    };
  };
}
