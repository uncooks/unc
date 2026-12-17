import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import {
  SLACK_CLIENT_DEFAULT_TIMEOUT_MS,
  SLACK_CLIENT_DEFAULT_MAX_RETRIES,
  SLACK_CLIENT_MAX_RETRY_AFTER_MS,
} from "./client-policy";
export { SLACK_CLIENT_DEFAULT_MAX_RETRIES, SLACK_CLIENT_MAX_RETRY_AFTER_MS } from "./client-policy";
import type { ProviderAttemptOptions } from "../provider-registry";
import type { OutboxRow } from "../routing/registry";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { redactTelemetryString } from "@/server/tracing/redact-embed-token";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
// Minimal Slack Web API client — the first Slack HTTP surface in the codebase.
//
// Scope: only what identity + directory (W5b) needs. Inbound (W8) and the rich
// outbound/persona layer (W9) extend this; they do not replace it.
//
// Three properties this file exists to guarantee, none of them incidental:
//
//  1. **The bot token never leaves this module.** It is not logged, not put in
//     an error message, not returned by any accessor. `SlackApiError` carries
//     the method name and a normalized error code, not provider diagnostics.
//     A Slack error body can echo request parameters, so diagnostics are
//     redacted and bounded in the outbox log only; the body is never attached.
//  2. **No call can hang.** Every request carries an `AbortSignal` timeout.
//     `resolveAskUserRecipient` runs inside an MCP tool call, so an unbounded
//     `users.info` would stall a coordinator mid-question.
//  3. **Everything is injectable.** `fetch` and `sleep` are constructor deps so
//     the entire wave's test suite runs against a fake with zero network and
//     zero real timers.
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { getDb } from "@/server/db/client";
import {
  loadSlackAccountIntegration,
  persistSlackInstallationHealth,
  recordSlackAppId,
  type SlackInstallationFence,
} from "@/server/integrations/slack/provider-storage";
import type { SlackBindingContext } from "@/server/integrations/slack/access";
import { decodeSlackEntities } from "@/server/integrations/slack/blocks";
import {
  fitWorkObjectEntity,
  SLACK_MESSAGE_METADATA_MAX_BYTES,
  truncate,
} from "@/server/integrations/slack/block-text";
import type {
  SlackAccountIntegrationRuntime,
  SlackProjectBindingRuntime,
} from "@/server/integrations/slack/provider-storage";

const SLACK_API_BASE = "https://slack.com/api";
const DEFAULT_CANVAS_HTML_MAX_BYTES = 5 * 1024 * 1024;
const MAX_CANVAS_DOWNLOAD_REDIRECTS = 3;

/** A malformed or absent provider delay cannot disable the outbox rate gate. */
export function slackRetryAfterMs(value: string | null): number {
  const seconds = value === null || value.trim() === "" ? NaN : Number(value);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(seconds * 1000, SLACK_CLIENT_MAX_RETRY_AFTER_MS)
    : 1000;
}

export class SlackApiError extends Error {
  readonly method: string;
  /** Slack's `error` field (`invalid_auth`, `user_not_found`, …) or an HTTP marker. */
  readonly code: string;
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    method: string,
    code: string,
    status: number | null = null,
    retryAfterMs: number | null = null,
  ) {
    super(`slack ${method}: ${code}`);
    this.name = "SlackApiError";
    this.method = method;
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** File-scoped denials disclose a missing attachment without discarding its message. */
export const SLACK_UNAVAILABLE_FILE_ERROR_CODES = new Set([
  "file_not_found",
  "file_deleted",
  "access_denied",
  "file_access_denied",
  "file_not_visible",
  "not_visible",
]);

const STABLE_SLACK_PROVIDER_ERROR_CODES = new Set([
  ...SLACK_UNAVAILABLE_FILE_ERROR_CODES,
  "account_inactive",
  "already_reacted",
  "app_uninstalled",
  "canvas_deleted",
  "canvas_disabled_user_team",
  "canvas_editing_locked",
  "canvas_not_found",
  "canvas_too_large",
  "cannot_find_message",
  "cannot_find_service",
  "cannot_prompt",
  "cannot_unfurl_url",
  "channel_not_found",
  "fatal_error",
  "free_teams_cannot_create_non_tabbed_canvases",
  "free_teams_cannot_create_standalone_canvases",
  "free_teams_cannot_edit_standalone_canvases",
  "hash_conflict",
  "internal_error",
  "invalid_arguments",
  "invalid_auth",
  "invalid_name",
  "is_archived",
  "message_not_found",
  "missing_scope",
  "no_reaction",
  "not_in_channel",
  "not_reacted",
  "ratelimited",
  "rate_limited",
  "request_timeout",
  "service_unavailable",
  "team_added_to_org",
  "thread_not_found",
  "org_login_required",
  "token_revoked",
  "tokens_revoked",
  "user_not_found",
  "user_not_in_channel",
]);

/** Reduce Slack's untrusted `error` string to a closed, UI-safe code set. */
export function normalizeSlackProviderErrorCode(value: JsonValue | undefined): string {
  return typeof value === "string" && STABLE_SLACK_PROVIDER_ERROR_CODES.has(value)
    ? value
    : "provider_rejected";
}

export interface SlackProfile {
  display_name?: string;
  real_name?: string;
  /** Only present with the `users:read.email` scope. */
  email?: string;
  /** Self-reported, frequently blank. Slack gives identity, not org structure. */
  title?: string;
  /**
   * Avatar URLs, Slack-hosted. Parsed for the transcript's author snapshot only
   * (`author-presentation.ts`), which re-checks the host before storing one: a
   * profile field is provider state, and this one ends up as an `<img src>` in
   * a browser.
   */
  image_48?: string;
  image_72?: string;
}

export interface SlackUser {
  id: string;
  team_id?: string;
  /** Workspace handle (the thing `@`-autocomplete matches). */
  name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  /** Slack Connect participant from another organisation. */
  is_stranger?: boolean;
  profile?: SlackProfile;
  enterprise_user?: { id?: string; enterprise_id?: string };
}

export interface SlackBot {
  id: string;
  user_id?: string;
  app_id?: string;
  name?: string;
}

export interface SlackAuthTest {
  user_id: string;
  /**
   * The app's `B…` bot id. `auth.test` returns this but NOT `app_id`, which is
   * exactly why echo suppression can fall back to it: the provider-owned app id
   * stays null on a fresh install until the first outbound post caches it, and a
   * persona'd message carries `bot_id`/`app_id` but no `user` at all.
   */
  bot_id?: string;
  team_id?: string;
  /**
   * The workspace's display name, which titles a binding in settings where the
   * opaque `T…` id would otherwise. Optional: an enterprise-grid token can
   * answer without one, so anything storing it must accept null.
   */
  team?: string;
  enterprise_id?: string;
  is_enterprise_install?: boolean;
}

export interface SlackUsergroup {
  id: string;
  name?: string;
  handle?: string;
}

/**
 * One conversation as `conversations.info` describes it, reduced to the facts a
 * caller is allowed to decide on.
 *
 * The sharing flags are the reason this method exists. Slack reports external
 * sharing in three separate booleans and they do not mean the same thing:
 *
 *   * `is_ext_shared` — a Slack Connect channel; people from ANOTHER COMPANY are
 *     in it right now.
 *   * `is_pending_ext_shared` — a Connect invitation is outstanding. Nobody
 *     external is in the room yet, but they will be, and Slack Connect members
 *     get channel history when they arrive. Anything written now is written for
 *     them too.
 *   * `is_org_shared` — shared across workspaces of one Enterprise Grid org.
 *     Same company, but a workspace this binding was never installed into, whose
 *     membership no identity row here describes.
 *
 * `externallyShared` is the OR of all three, and it is deliberately wider than
 * "is a Connect channel": every caller of this is asking a fail-closed question,
 * and the cost of being wrong in the strict direction is a missing card.
 */
export interface SlackConversationInfo {
  id: string;
  /** Absent on DMs, which have no name. */
  name?: string;
  isPrivate: boolean;
  isArchived?: boolean;
  isIm: boolean;
  isMpim: boolean;
  isExtShared: boolean;
  isPendingExtShared: boolean;
  isOrgShared: boolean;
  /** `isExtShared || isPendingExtShared || isOrgShared`. Read this, not the parts. */
  externallyShared: boolean;
}

/**
 * `url` → the card Slack should draw in its place.
 *
 * Slack accepts either its legacy attachment fields or a `blocks` array per
 * URL. Only `blocks` is modelled: the rest of this codebase renders Block Kit,
 * and an attachment would be a second rendering path for one call site.
 */
export type SlackUnfurlMap = Record<string, { blocks: JsonValue[] }>;

/**
 * What `chat.unfurl` actually did.
 *
 * `false` is an ordinary outcome, not an error: the message can be gone, the
 * link can be one Slack refuses to decorate, or the unfurl opportunity can have
 * expired. See the normalization in the implementation.
 */
export interface SlackUnfurlResult {
  unfurled: boolean;
}

/**
 * One message as Slack reports it — a `conversations.replies` entry, and the
 * same shape the Events API delivers inside `event`.
 *
 * The optionality is not defensive: a persona'd bot message genuinely has no
 * `user`, a thread-opening message has no `thread_ts`, and `blocks` is absent
 * on several subtypes. Read `client.ts`'s `isSlackBotMessage` before deciding
 * who wrote one.
 */
/**
 * Slack's own unfurl of a permalink to ANOTHER Slack message, delivered inline
 * on the message that carries the link.
 *
 * Posting a permalink offers the poster "Show message" / "Only show link"; on
 * "Show message" Slack expands it here, and for a private source it first asks
 * for consent (`private_channel_prompt`). That expansion is the ONLY way the
 * quoted content ever reaches unc: the source may be a DM between two other
 * people, where the bot token can read nothing, and `link_shared` never fires
 * for `*.slack.com` because it fires only for hosts in `unfurl_domains` — which
 * is this deployment's own origin. So this field is not a convenience over
 * re-fetching; it is the whole channel.
 *
 * `author_*`, `channel_id` and `ts` describe the QUOTED message, not the one
 * being ingested — a different person, in a conversation unc is not in. The
 * renderer keeps that distinction visible; see `renderSharedMessages`.
 */
export interface SlackMessageAttachment {
  /** Set on a Slack-message unfurl. Website previews and app attachments have neither. */
  is_msg_unfurl?: boolean;
  /** The older forwarded-message shape. Read for the same reason and rendered identically. */
  is_share?: boolean;
  /** Consent was requested because the source is private — the poster granted it. */
  private_channel_prompt?: boolean;
  from_url?: string;
  /** `ts` of the QUOTED message, in its own conversation. */
  ts?: string;
  /** Where the quoted message lives. Frequently a channel unc has no access to. */
  channel_id?: string;
  author_id?: string;
  author_name?: string;
  author_subname?: string;
  /** The quoted body, already stripped of the `[date] author:` prefix `fallback` carries. */
  text?: string;
  fallback?: string;
}

export interface SlackMessage {
  /** ABSENT on persona'd bot messages — never treat presence as "is a human". */
  user?: string;
  bot_id?: string;
  app_id?: string;
  bot_profile?: JsonValue;
  /** Persona display name — present ONLY on persona'd bot messages. */
  username?: string;
  subtype?: string;
  ts?: string;
  /** Thread root. Absent on a thread-opening message, where `ts` is the root. */
  thread_ts?: string;
  text?: string;
  /** Rich-text tree. The addressing parser reads this in preference to `text`. */
  blocks?: JsonValue;
  /** Raw `file_share` metadata; the ingestion boundary normalizes it. */
  files?: JsonValue;
  /**
   * Slack's own unfurls. Only message unfurls are parsed — see
   * `toSlackMessageAttachments` for why website previews are dropped.
   */
  attachments?: SlackMessageAttachment[];
  /** Present on human-composed messages only; absent on bot messages. */
  client_msg_id?: string;
  /** Present only when the read call opts into Slack message metadata. */
  metadata?: JsonValue;
  edited?: { ts?: string; user?: string };
  channel?: string;
  channel_type?: string;
  permalink?: string;
}

export interface SlackMessageMetadata extends JsonObject {
  event_type: string;
  event_payload: Record<string, string>;
}

/**
 * One Work Object button (docs.slack.dev/messaging/work-objects-implementation,
 * "Adding actions to Work Objects", read 2026-09-29). A press arrives as an
 * ordinary `block_actions` interaction carrying `action_id` and `value`.
 */
export type SlackWorkObjectAction = Readonly<{
  text: string;
  /** Max 255 characters. */
  action_id: string;
  /** Max 2000 characters. */
  value?: string;
  style?: "primary" | "danger";
  url?: string;
  accessibility_label?: string;
}>;

/**
 * `attributes.full_size_preview`. An embed is declared on the card with
 * `is_supported` + `mime_type: "application/vnd.slack-embed"`; `preview_url`
 * belongs only in `entity.presentDetails`, and Slack loads it in a sandboxed
 * iframe only for a domain on the app's embed allow list.
 */
export type SlackWorkObjectFullSizePreview = Readonly<{
  is_supported: boolean;
  mime_type?: string;
  preview_url?: string;
}>;

export type SlackWorkObjectPayload = Readonly<{
  attributes: {
    title: { text: string };
    display_id?: string;
    display_type?: string;
    product_name?: string;
    /** Unix seconds. Slack refreshes a card only when this grows. */
    metadata_last_modified?: number;
    full_size_preview?: SlackWorkObjectFullSizePreview;
  };
  /** Entity-type fields (`status`, `description`, `date_updated`, ...). */
  fields?: JsonObject;
  custom_fields?: JsonObject[];
  display_order?: string[];
  actions?: {
    /** Up to two. */
    primary_actions?: SlackWorkObjectAction[];
    /** Up to five. */
    overflow_actions?: SlackWorkObjectAction[];
  };
}>;

/**
 * One Work Object in a message's `metadata.entities`. A posted card (as
 * opposed to an unfurl) carries no `app_unfurl_url`. `external_ref` must stay
 * stable for the object's lifetime: Slack keys related conversations on it and
 * hands it back in `entity_details_requested`.
 */
export type SlackWorkObjectEntity = Readonly<{
  entity_type: string;
  /** Required by Slack's entity schema; the card links here. */
  url: string;
  app_unfurl_url?: string;
  external_ref: { id: string; type?: string };
  entity_payload: SlackWorkObjectPayload;
}>;

/** `entity.presentDetails` metadata: an entity without `app_unfurl_url`. */
export type SlackEntityDetailsMetadata = Readonly<{
  entity_type: string;
  url: string;
  external_ref: { id: string; type?: string };
  entity_payload: SlackWorkObjectPayload;
}>;

export type SlackEntityPresentDetailsError = Readonly<{
  status:
    | "restricted"
    | "internal_error"
    | "not_found"
    | "custom"
    | "custom_partial_view"
    | "timeout"
    | "edit_error";
  custom_title?: string;
  custom_message?: string;
  message_format?: "markdown";
  actions?: SlackWorkObjectAction[];
}>;

/**
 * What Slack said about a write beyond "ok". `warnings` are Slack's own codes
 * and messages (`response_metadata.warnings`, top-level `warning`); a Work
 * Object Slack will not render comes back ok WITH a warning, so a caller that
 * only checks `ok` cannot tell a card from fallback text. `messageMetadata` is
 * the `message.metadata` Slack echoed, when it echoed one.
 */
export type SlackWriteEcho = Readonly<{
  warnings?: string[];
  messageMetadata?: JsonValue;
}>;

export interface SlackCanvasDocumentContent {
  type: "markdown";
  markdown: string;
}

export type SlackCanvasChange =
  | {
      operation: "insert_after" | "insert_before";
      section_id: string;
      document_content: SlackCanvasDocumentContent;
    }
  | { operation: "replace"; section_id?: string; document_content: SlackCanvasDocumentContent }
  | { operation: "insert_at_start" | "insert_at_end"; document_content: SlackCanvasDocumentContent }
  | { operation: "delete"; section_id: string }
  | { operation: "rename"; title_content: SlackCanvasDocumentContent };

/**
 * The section kinds `canvases.sections.lookup` will filter on.
 *
 * Only the ones unc projects are listed. The API accepts more, and warns that
 * "other types of sections exist that are not currently able to be used as a
 * type to filter on", so an unknown kind is a lookup that returns nothing rather
 * than an error.
 */
export type SlackCanvasSectionType =
  | "any_header"
  | "blockquote"
  | "h1"
  | "h2"
  | "h3"
  | "horizontal_line"
  | "list"
  | "table";

export interface SlackCanvasSection {
  id: string;
  /**
   * The blocks this section contains, when it is a container.
   *
   * Undocumented, and the only way to tie a `<table>` or `<blockquote>` in the
   * downloaded HTML — where the container itself carries NO `id` — back to the
   * id `canvases.edit` needs to delete it. Live-probed 2026-08-25.
   */
  childSectionIds?: string[];
}

/**
 * `files.info` for a Canvas, parsed but not judged. Missing arrays are `[]`,
 * missing strings `null`. Live-probed 2026-09-30: a Canvas has
 * `filetype: "quip"` and `mimetype: "application/vnd.slack-docs"`; `access` is
 * the calling token's own relation; per-user grants appear only in
 * `dm_mpdm_users_with_file_access`, since Slack has no access read method.
 */
export interface SlackCanvasFileInfo {
  id: string;
  filetype: string;
  mimetype: string;
  title: string | null;
  user: string | null;
  canvasCreatorId: string | null;
  permalink: string | null;
  channels: string[];
  groups: string[];
  ims: string[];
  /** Keys of `shares.public` and `shares.private`. */
  shareConversationIds: string[];
  hasMoreShares: boolean;
  /** `dm_mpdm_users_with_file_access`. */
  usersWithFileAccess: { userId: string; access: string }[];
  /** The calling token's relation to the file. */
  access: string | null;
  editable: boolean | null;
}

function stringList(value: JsonValue | undefined): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) => (typeof item === "string" && item.length > 0 ? [item] : []))
    : [];
}

/**
 * A `files.info` title as the canvas shows it. Slack returns it entity-escaped
 * (`a &amp; b`) while the downloaded canvas HTML decodes to `a & b`, so the raw
 * value never matches the canvas's own title heading.
 */
function canvasFileTitle(file: JsonObject): string | undefined {
  const title = str(file.title);
  return title === undefined ? undefined : decodeSlackEntities(title);
}

/** Parse one `files.info` file object. Throws `malformed_response` without an id. */
export function parseSlackCanvasFileInfo(value: JsonValue | undefined): SlackCanvasFileInfo {
  const file = obj(value);
  const id = file ? str(file.id) : undefined;
  if (!file || !id) throw new SlackApiError("files.info", "malformed_response");
  const shares = obj(file.shares);
  const shareConversationIds = [
    ...Object.keys(obj(shares?.public) ?? {}),
    ...Object.keys(obj(shares?.private) ?? {}),
  ];
  const usersWithFileAccess = Array.isArray(file.dm_mpdm_users_with_file_access)
    ? file.dm_mpdm_users_with_file_access.flatMap((entry) => {
        const row = obj(entry);
        const userId = row ? str(row.user_id) : undefined;
        const access = row ? str(row.access) : undefined;
        return userId && access ? [{ userId, access }] : [];
      })
    : [];
  return {
    id,
    filetype: str(file.filetype) ?? "",
    mimetype: str(file.mimetype) ?? "",
    title: canvasFileTitle(file) ?? null,
    user: str(file.user) ?? null,
    canvasCreatorId: str(file.canvas_creator_id) ?? null,
    permalink: str(file.permalink) ?? null,
    channels: stringList(file.channels),
    groups: stringList(file.groups),
    ims: stringList(file.ims),
    shareConversationIds,
    hasMoreShares: bool(file.has_more_shares) ?? false,
    usersWithFileAccess,
    access: str(file.access) ?? null,
    editable: bool(file.editable) ?? null,
  };
}

function dispatchFetch<T>(
  attempt: ProviderAttemptOptions | undefined,
  send: () => Promise<T>,
  physicalAttempt?: { started: boolean },
): Promise<T> {
  // A queued authority callback must not start after its full-call budget expires.
  const start = () => {
    attempt?.signal?.throwIfAborted();
    if (physicalAttempt) physicalAttempt.started = true;
    return send();
  };
  return attempt?.dispatch ? attempt.dispatch(start) : start();
}

/** Admission fence invoked immediately before every HTTP attempt. */
export interface SlackAttemptOptions extends ProviderAttemptOptions {
  checkWrite?: Parameters<NonNullable<ProviderAttemptOptions["dispatch"]>>[1];
}

export interface SlackClient {
  authTest(opts?: SlackAttemptOptions): Promise<SlackAuthTest>;
  /**
   * Invalidate this token at Slack. `test: true` performs Slack's dry-run
   * validation without revoking. Deliberately narrow — this is the one
   * outbound call deletion teardown makes AFTER a binding is disabled, via
   * `createSlackTeardownRevokeClient`, never through the normal
   * `assertSlackBindingEnabled`-guarded factories.
   */
  authRevoke(
    opts?: {
      test?: boolean;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ revoked: boolean }>;
  usersInfo(userId: string, opts?: SlackAttemptOptions): Promise<SlackUser>;
  botsInfo(botId: string, opts?: SlackAttemptOptions): Promise<SlackBot>;
  usersList(
    opts?: {
      cursor?: string;
      limit?: number;
      /** Only meaningful under an org-wide (Grid) install. */
      teamId?: string;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ members: SlackUser[]; nextCursor: string | null }>;
  usergroupsList(
    opts?: {
      teamId?: string;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackUsergroup[]>;
  conversationsList(
    opts?: {
      cursor?: string;
      limit?: number;
      types?: "public_channel" | "private_channel" | "public_channel,private_channel";
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{
    channels: { id: string; name: string; isMember: boolean }[];
    nextCursor: string | null;
  }>;
  conversationsReplies(
    opts: {
      channel: string;
      ts: string;
      limit?: number;
      cursor?: string;
      include_all_metadata?: boolean;
      oldest?: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ messages: SlackMessage[]; nextCursor: string | null }>;
  conversationsMembers(
    opts: { channel: string; cursor?: string; limit?: number },
    attempt?: SlackAttemptOptions,
  ): Promise<{ members: string[]; nextCursor: string | null }>;
  conversationsHistory(
    opts: {
      channel: string;
      cursor?: string;
      limit?: number;
      oldest?: string;
      include_all_metadata?: boolean;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ messages: SlackMessage[]; nextCursor: string | null }>;
  conversationsRepliesMessage(
    opts: {
      channel: string;
      ts: string;
      messageTs?: string;
      maxPages?: number;
      include_all_metadata?: boolean;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackMessage | null>;
  filesInfo(
    opts: { file: string; maxRetries?: number },
    attempt?: SlackAttemptOptions,
  ): Promise<JsonObject>;
  conversationsOpen(
    opts: {
      users: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ channelId: string }>;
  /**
   * One conversation's metadata, including the external-sharing flags.
   *
   * Scoped by conversation TYPE, which is the sharp edge here: a public channel
   * needs `channels:read`, a private one `groups:read`, and a DM or group DM
   * needs `im:read`/`mpim:read` — neither of which this app requests. So a `D…`
   * or an mpim answers `missing_scope`, and that is not a bug to route around.
   * The caller that asks this question is asking "is it safe to disclose here",
   * and an answer we cannot obtain has to read as "no". Adding `im:read` would
   * cost every customer a reinstall to make a DM unfurl work; the DM already
   * shows the person their own paste.
   *
   * A read with no side effect, so the default retry policy applies.
   */
  conversationsInfo(
    opts: {
      channel: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackConversationInfo>;
  assistantThreadsSetStatus(
    opts: {
      channel_id: string;
      thread_ts: string;
      status: string;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  chatPostMessage(
    opts: {
      channel: string;
      text: string;
      blocks?: JsonValue[];
      thread_ts?: string;
      username?: string;
      icon_url?: string;
      metadata?: SlackMessageMetadata;
      /** Work Objects, sent as `metadata.entities` beside any event metadata. */
      entities?: SlackWorkObjectEntity[];
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ ts: string; appId?: string } & SlackWriteEcho>;
  chatDelete(
    opts: {
      channel: string;
      ts: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  /** Claim delivery uses this ownership fence immediately before every retry. */
  /**
   * Post a message only one person can see.
   *
   * Nothing durable comes back — `chat.postEphemeral` returns a `message_ts`
   * that is NOT addressable: it cannot be edited, reacted to, permalinked, or
   * found again by `conversations.replies`. So this returns nothing, and every
   * caller has to be built as fire-once-and-concede rather than pretending a
   * retry could reconcile.
   *
   * Same scope as `chatPostMessage` (`chat:write`), and `retryAmbiguous: false`
   * for the same reason: a timeout may follow an accepted write, and a second
   * attempt would show the person the same thing twice.
   */
  chatPostEphemeral(
    opts: {
      channel: string;
      user: string;
      text: string;
      blocks?: JsonValue[];
      thread_ts?: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  chatPostMessageWithBeforeAttempt?(
    opts: {
      channel: string;
      text: string;
      blocks?: JsonValue[];
      thread_ts?: string;
      username?: string;
      icon_url?: string;
      metadata?: SlackMessageMetadata;
      entities?: SlackWorkObjectEntity[];
      maxRetries?: number;
    },
    beforeAttempt: () => Promise<void>,
  ): Promise<{ ts: string; appId?: string } & SlackWriteEcho>;
  /**
   * A clickable URL for one message. Requires NO new scope — live-probed
   * 2026-08-09 against the real bot token on a DM root, returning `ok:true` and
   * a `.../archives/<channel>/p<ts>` permalink under the existing installation.
   * (Evidence from the probed installation, not a claim about every binding.)
   *
   * `message_ts` is the RAW ts string Slack handed us. Passing it through any
   * numeric conversion loses precision — `1786257609.502309` does not survive a
   * double — and Slack answers `invalid_arguments`, which reads like a scope or
   * shape problem and is neither.
   *
   * Every caller must treat this as best-effort: a permalink is decoration on a
   * message whose text already carries the meaning, so a failure here must never
   * fail the operation that wanted the link.
   */
  chatGetPermalink(
    opts: {
      channel: string;
      message_ts: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ permalink: string }>;
  /**
   * Edit a message we posted. Needs only `chat:write`.
   *
   * W11 uses it to SPEND a card: the summary offer's buttons would otherwise
   * stay live in a customer's Slack forever, since nothing expires them and
   * `chat.delete` is banned by design. Rewriting the message buttonless is what
   * makes *Cancel* binding rather than decorative.
   *
   * Persona-preserving: `username`/`icon_url` set at post time survive an update
   * even though this method does not accept them (confirmed against Slack —
   * the widely-cited node-slack-sdk#944 report is stale). Passing `text` without
   * `blocks` DROPS the previous blocks, which is precisely the mechanism here.
   *
   * A WRITE, so `retryAmbiguous: false` — unlike `chat.getPermalink` above,
   * which is a read and safe to retry.
   *
   * Metadata follows Slack's `chat.update` contract (docs.slack.dev/reference/
   * methods/chat.update, read 2026-09-29): omit both `metadata` and
   * `entities` and the message keeps its previous metadata; send either and
   * it is replaced by exactly what was sent.
   */
  chatUpdate(
    opts: {
      channel: string;
      ts: string;
      text: string;
      blocks?: JsonValue[];
      metadata?: SlackMessageMetadata;
      entities?: SlackWorkObjectEntity[];
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackWriteEcho>;
  /**
   * Fill a Work Object's details panel for the one person who opened it,
   * answering an `entity_details_requested` trigger. No scope. Either
   * `metadata` or `error` is expected.
   *
   * Never retried: the trigger is single-use and short-lived, so a second
   * attempt after an ambiguous failure can only burn the time it has left.
   */
  entityPresentDetails(
    opts: {
      trigger_id: string;
      metadata?: SlackEntityDetailsMetadata;
      user_auth_required?: boolean;
      user_auth_url?: string;
      error?: SlackEntityPresentDetailsError;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackWriteEcho>;
  /**
   * Open a modal. Requires NO scope — live-probed on 2026-08-08 against the real
   * bot token: a syntactically valid but unusable `trigger_id` comes back
   * `invalid_trigger_id`, and Slack rejects on scope BEFORE it validates
   * arguments, so reaching an argument error proves the method is authorized.
   * (Evidence from the probed installation; it is not a claim about every
   * binding.)
   *
   * `trigger_id` is single-use and expires in ~3 seconds, which is why this is
   * never retried on an ambiguous failure: a retry cannot succeed, and the only
   * thing a second attempt can do is burn wall-clock the trigger does not have.
   */
  viewsOpen(
    opts: {
      trigger_id: string;
      view: JsonObject;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  /**
   * Publish one user's App Home view. No scope is required: a live probe on
   * 2026-08-21 against a standard non-Grid workspace accepted the ordinary bot
   * token. With the Home Tab toggle off Slack returned `not_enabled`, which is
   * app configuration rather than a missing scope.
   *
   * The same probe found that Slack echoed `private_metadata` verbatim and
   * returned blocks in the same count and order. Publishing with the current
   * hash succeeded and returned a new hash; a stale hash returned
   * `hash_conflict`; omitting the hash always won. This wrapper therefore
   * exposes the returned hash and never retries an ambiguous write.
   */
  viewsPublish(
    opts: {
      user_id: string;
      view: JsonObject;
      hash?: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{
    hash: string;
    /** Present when Slack echoes the submitted Home view metadata. */
    privateMetadata?: string;
  }>;
  /**
   * Reply to an interaction over its `response_url`.
   *
   * NOT a Web API method and deliberately not routed through `call()`: it takes
   * no bot token (the URL itself is the capability), posts JSON rather than a
   * form, and is usable five times within 30 minutes. It is how this app speaks
   * to one person about an interaction they started — the ephemeral is visible
   * only to them.
   */
  /**
   * `replaceOriginal` overwrites the message the button was in, rather than
   * adding a second one under it. Only safe when that original was ephemeral to
   * the presser — see the call site.
   */
  postInteractionResponse(
    opts: {
      responseUrl: string;
      text: string;
      replaceOriginal?: boolean;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  /**
   * Take the pressed message down entirely.
   *
   * The only way to remove an ephemeral: `chat.postEphemeral` returns a
   * `message_ts` that, in Slack's words, "cannot be used with `chat.update`, as
   * it does not represent an actual message written to the database". Bounded
   * by the same window as every other `response_url` use — 30 minutes from the
   * press — so a caller must expect a late attempt to fail.
   */
  deleteInteractionResponse(
    opts: {
      responseUrl: string;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  filesGetUploadURLExternal(
    opts: {
      filename: string;
      length: number;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ uploadUrl: string; fileId: string }>;
  /** Authenticated, bounded download of one Slack-hosted private file. */
  downloadPrivateFile?(
    opts: {
      url: string;
      maxBytes: number;
      declaredSize?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ bytes: Uint8Array; contentType?: string }>;
  uploadExternalFile(
    opts: {
      uploadUrl: string;
      bytes: Uint8Array;
      contentType?: string;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  filesCompleteUploadExternal(
    opts: {
      files: { id: string; title?: string }[];
      channel_id: string;
      thread_ts?: string;
      initial_comment?: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  canvasesCreate(
    opts: {
      title: string;
      document_content: SlackCanvasDocumentContent;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ canvasId: string }>;
  canvasesDelete(
    opts: {
      canvas_id: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  canvasesEdit(
    opts: {
      canvas_id: string;
      changes: [SlackCanvasChange];
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  canvasesSectionsLookup(
    opts: {
      canvas_id: string;
      criteria: { contains_text?: string; section_types?: readonly SlackCanvasSectionType[] };
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ sections: SlackCanvasSection[] }>;
  canvasesAccessSet(
    opts: {
      canvas_id: string;
      access_level: "read" | "write";
      maxRetries?: number;
    } & SlackCanvasAccessPrincipal,
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  canvasesAccessDelete(
    opts: {
      canvas_id: string;
      maxRetries?: number;
    } & SlackCanvasAccessPrincipal,
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  /** `files.info` for a Canvas id, parsed into its sharing and access fields. */
  filesInfoCanvas(
    opts: {
      file: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackCanvasFileInfo>;
  /** Download the HTML projection and current title. The token stays inside this module. */
  canvasesDownloadHtml(
    opts: {
      canvas_id: string;
      maxBytes?: number;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<{ html: string; title: string }>;
  reactionsAdd(
    opts: {
      channel: string;
      timestamp: string;
      name: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  reactionsRemove(
    opts: {
      channel: string;
      timestamp: string;
      name: string;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<void>;
  /**
   * Draw a card under a link inside SOMEBODY ELSE'S message.
   *
   * That is the whole character of this method and every rule below follows from
   * it. We are not posting; we are decorating a message a human wrote, in a
   * channel we were not addressed in, triggered by a paste rather than by anyone
   * asking us for anything. Needs `links:write` — and the manifest also needs
   * `links:read`, which is what makes Slack deliver the `link_shared` that
   * brings us here at all. Either scope alone ships an inert feature and a
   * second reinstall.
   *
   * **Fail-soft, and `retryAmbiguous: false`.** A timeout may follow an accepted
   * write. Unlike `chatPostMessage` there is no reservation row and nothing
   * durable to reconcile against, so a second attempt cannot be made safe by
   * bookkeeping — and the thing at stake is decoration on a message that already
   * says what it says. Same discipline as `chatPostEphemeral`, for the same
   * reason: concede rather than duplicate.
   *
   * **Idempotent per (channel, ts, url)** when it does land — a repeat overwrites
   * the same card rather than adding a second one, which is what makes a
   * redelivered `link_shared` harmless.
   *
   * Returns `{ unfurled: false }` rather than throwing for the outcomes that
   * mean "there is nothing here to decorate any more" — see the implementation
   * for the exact set. Everything else throws.
   */
  chatUnfurl(
    opts: {
      channel: string;
      /** The RAW `message_ts` string. Never round-trip it through a number. */
      ts: string;
      unfurls: SlackUnfurlMap;
      maxRetries?: number;
    },
    attempt?: SlackAttemptOptions,
  ): Promise<SlackUnfurlResult>;
}

export type SlackCanvasAccessPrincipal =
  | { channel_ids: [string]; user_ids?: never }
  | { user_ids: [string]; channel_ids?: never };

interface SlackOutboxDiagnosticContext {
  readonly opId: string;
  readonly op: OutboxRow["op"];
}

export interface SlackClientOptions {
  token: string;
  /** Only account clients created for a specific outbox row have this context. */
  outbox?: SlackOutboxDiagnosticContext;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  /** Called when Slack reveals the app id on an outbound message (`auth.test` omits it). */
  onAppId?: (appId: string) => Promise<void>;
}

type SlackEnvelope = JsonObject;

/** Provider diagnostics can echo credentials, including claim-link capabilities. */
function logOutboxRejection(
  context: SlackOutboxDiagnosticContext,
  method: string,
  body: SlackEnvelope,
  token: string,
): void {
  const diagnostic = (value: string): string =>
    truncate(
      sanitizeEffectDiagnostic(
        redactTelemetryString(token ? value.replaceAll(token, "[redacted]") : value),
      ),
      500,
    );
  const messages = obj(body.response_metadata)?.messages;
  console.warn("[slack-outbox] provider rejected", {
    ...context,
    method,
    rawError: typeof body.error === "string" ? diagnostic(body.error) : null,
    ...(Array.isArray(messages)
      ? {
          messages: messages
            .filter((value): value is string => typeof value === "string")
            .slice(0, 10)
            .map(diagnostic),
        }
      : {}),
  });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}

/**
 * Slackbot reports `is_bot: false`, so the `is_bot` flag alone leaks it into
 * every human-shaped code path. `is_app_user` is deliberately NOT consulted: it
 * means "has used this app", not "is a bot", and filtering on it drops real
 * humans.
 */
export function isSlackBotUser(user: Pick<SlackUser, "id" | "is_bot">): boolean {
  return user.is_bot === true || user.id === "USLACKBOT";
}

/**
 * Positive test for "this thread message was written by an app".
 *
 * The tempting inverse — "it has a `user` field, so a human wrote it" — is
 * wrong in both directions: a persona'd message (`chat.postMessage` with
 * `username`/`icon_url`) carries NO `user` field at all, and a plain bot
 * message carries `user === bot_user_id`. So we test for app-ness directly and
 * only read `user` once this returns false.
 */
export function isSlackBotMessage(message: SlackMessage): boolean {
  return (
    message.bot_id != null ||
    message.app_id != null ||
    message.bot_profile != null ||
    message.subtype === "bot_message"
  );
}

/**
 * Slack user ids start with `U` (or `W` for Enterprise Grid users). Bot ids
 * start with `B`. `conversations.replies` returns `reply_users` typed as user
 * ids that can contain a `B…` — which is exactly why nothing in this wave feeds
 * `reply_users` into identity resolution; this guard is the second line of
 * defence for any id that reaches `users.info` from a payload.
 */
export function isSlackUserId(id: string): boolean {
  return /^[UW][A-Z0-9]+$/.test(id);
}

/** Authorization may follow a canvas download redirect only across Slack-owned HTTPS hosts. */
export function isAllowedSlackFileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "slack.com" ||
      host.endsWith(".slack.com") ||
      host === "slack-files.com" ||
      host.endsWith(".slack-files.com")
    );
  } catch {
    return false;
  }
}

/**
 * Is this a `response_url` Slack could actually have issued?
 *
 * A `response_url` arrives inside a signed payload, and W10 also carries one
 * through a modal's `private_metadata` — which means it makes a round trip
 * through a value the server later reads back and POSTs to. Forging it requires
 * the signing secret, so this is not the primary defence; it is the line that
 * keeps a would-be forgery from becoming a request to an arbitrary host.
 *
 * PARSED, never prefix-matched: `https://hooks.slack.com.evil.test/x` and
 * `https://hooks.slack.com@evil.test/x` both start with the right string and
 * neither is Slack. Hostname equality and an https scheme are the check.
 */
export function isSlackResponseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.hostname === "hooks.slack.com";
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Response coercion                                                       */
/*                                                                          */
/*  Slack's payloads are JSON of a shape we do not control, so every field   */
/*  we care about is read through a typed guard rather than asserted. It is  */
/*  more code than a cast and it is the difference between a missing field   */
/*  being `undefined` and it being a lie the rest of the module believes.    */
/* ————————————————————————————————————————————————————————————————————————— */

/**
 * The `metadata` form field for a post or update: event metadata and Work
 * Object `entities` share the one JSON object Slack takes. `undefined` means
 * "send no field", which on `chat.update` keeps the previous metadata. Over
 * Slack's byte cap, each entity's description shrinks, in order, until the
 * whole value fits; event metadata, refs and actions are sent as given. This
 * is what keeps a render persisted under an older bound deliverable.
 */
export function slackMessageMetadataParam(
  metadata: SlackMessageMetadata | undefined,
  entities: readonly SlackWorkObjectEntity[] | undefined,
): string | undefined {
  if (!metadata && !entities) return undefined;
  const fitted = [...(entities ?? [])];
  const serialize = () =>
    JSON.stringify({ ...(metadata ?? {}), ...(entities ? { entities: fitted } : {}) });
  let json = serialize();
  for (const [index, entity] of fitted.entries()) {
    const over = Buffer.byteLength(json, "utf8") - SLACK_MESSAGE_METADATA_MAX_BYTES;
    if (over <= 0) break;
    fitted[index] = fitWorkObjectEntity(
      entity,
      Buffer.byteLength(JSON.stringify(entity), "utf8") - over,
    );
    json = serialize();
  }
  return json;
}

/** Slack's warnings and echoed message metadata from a successful write. */
function writeEcho(body: JsonObject): SlackWriteEcho {
  const warnings: string[] = [];
  const top = str(body.warning);
  if (top) warnings.push(...top.split(",").filter((w) => w !== ""));
  const meta = obj(body.response_metadata);
  const listed = meta?.warnings;
  if (Array.isArray(listed)) {
    for (const warning of listed) if (typeof warning === "string") warnings.push(warning);
  }
  const messages = meta?.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) if (typeof message === "string") warnings.push(message);
  }
  const message = obj(body.message);
  return {
    ...(warnings.length > 0 ? { warnings: [...new Set(warnings)] } : {}),
    ...(message?.metadata !== undefined ? { messageMetadata: message.metadata } : {}),
  };
}

function obj(value: JsonValue | undefined): JsonObject | null {
  return value != null && isJsonObject(value) ? value : null;
}

function str(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function bool(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Exported for `team_join`, which carries the full user object inline — the
 * whole point of subscribing to it is that email auto-match needs no follow-up
 * `users.info`. Same typed guard as every other Slack payload.
 */
export function toSlackUser(value: JsonValue | undefined): SlackUser {
  const raw = obj(value);
  if (!raw) return { id: "" };
  const profile = obj(raw.profile);
  const enterpriseUser = obj(raw.enterprise_user);
  return {
    id: str(raw.id) ?? "",
    team_id: str(raw.team_id),
    name: str(raw.name),
    deleted: bool(raw.deleted),
    is_bot: bool(raw.is_bot),
    is_restricted: bool(raw.is_restricted),
    is_ultra_restricted: bool(raw.is_ultra_restricted),
    is_stranger: bool(raw.is_stranger),
    profile: profile
      ? {
          display_name: str(profile.display_name),
          real_name: str(profile.real_name),
          email: str(profile.email),
          title: str(profile.title),
          image_48: str(profile.image_48),
          image_72: str(profile.image_72),
        }
      : undefined,
    enterprise_user: enterpriseUser
      ? { id: str(enterpriseUser.id), enterprise_id: str(enterpriseUser.enterprise_id) }
      : undefined,
  };
}

function toSlackUsergroup(value: JsonValue): SlackUsergroup {
  const raw = obj(value);
  if (!raw) return { id: "" };
  return { id: str(raw.id) ?? "", name: str(raw.name), handle: str(raw.handle) };
}

/** Max message unfurls read from one message; beyond this the rest are dropped. */
const MAX_MESSAGE_UNFURLS = 5;

/**
 * Keep the Slack-message unfurls, drop everything else in `attachments`.
 *
 * The array is a grab bag: website previews with `title`/`text`/`image_url`,
 * legacy app-authored attachments, and the message unfurls we want. Only the
 * last kind is quoted content a human deliberately shared into the thread, so
 * only the last kind is admitted — an arbitrary web page's meta description is
 * text a stranger controls at a URL somebody pasted, and it has no business in
 * a prompt.
 *
 * Bounded rather than trusting Slack's own limit, like every other post-ack
 * parse here: this runs on attacker-supplied JSON.
 */
function toSlackMessageAttachments(
  value: JsonValue | undefined,
): SlackMessageAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: SlackMessageAttachment[] = [];
  for (const entry of value) {
    if (parsed.length >= MAX_MESSAGE_UNFURLS) break;
    const raw = obj(entry);
    if (!raw) continue;
    const isMsgUnfurl = bool(raw.is_msg_unfurl);
    const isShare = bool(raw.is_share);
    if (isMsgUnfurl !== true && isShare !== true) continue;
    parsed.push({
      is_msg_unfurl: isMsgUnfurl,
      is_share: isShare,
      private_channel_prompt: bool(raw.private_channel_prompt),
      from_url: str(raw.from_url),
      ts: str(raw.ts),
      channel_id: str(raw.channel_id),
      author_id: str(raw.author_id),
      author_name: str(raw.author_name),
      author_subname: str(raw.author_subname),
      text: str(raw.text),
      fallback: str(raw.fallback),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

export function toSlackMessage(value: JsonValue): SlackMessage {
  const raw = obj(value);
  if (!raw) return {};
  return {
    user: str(raw.user),
    bot_id: str(raw.bot_id),
    app_id: str(raw.app_id),
    bot_profile: raw.bot_profile,
    username: str(raw.username),
    subtype: str(raw.subtype),
    ts: str(raw.ts),
    thread_ts: str(raw.thread_ts),
    text: str(raw.text),
    // This transport conversion does not interpret rich fields. The addressing
    // and file-ingestion boundaries each parse their own bounded safe subset;
    // raw file metadata is never written to an event or prompt.
    blocks: raw.blocks,
    files: raw.files,
    // The one rich field this conversion DOES interpret, and narrowly: a
    // message unfurl is the only carrier of a shared message's content, so
    // dropping it here loses the thing wholesale rather than deferring it to a
    // boundary that could parse it later.
    attachments: toSlackMessageAttachments(raw.attachments),
    client_msg_id: str(raw.client_msg_id),
    metadata: raw.metadata,
    edited: obj(raw.edited)
      ? { ts: str(obj(raw.edited)?.ts), user: str(obj(raw.edited)?.user) }
      : undefined,
    channel: str(raw.channel),
    channel_type: str(raw.channel_type),
    permalink: str(raw.permalink),
  };
}

function nextCursorOf(body: SlackEnvelope): string | null {
  const meta = obj(body.response_metadata);
  const cursor = meta ? str(meta.next_cursor) : undefined;
  return cursor && cursor.length > 0 ? cursor : null;
}

/**
 * `chat.unfurl` codes that mean "nothing left to decorate", reported as
 * `{ unfurled: false }` instead of thrown. Every one of them is terminal for
 * this (channel, ts, url) — retrying produces the same answer.
 */
const UNFURL_NOTHING_TO_DO_CODES = new Set([
  // The message carrying the link is gone.
  "cannot_find_message",
  "message_not_found",
  // Slack declines to decorate this URL, or the unfurl slot for it is spent.
  "cannot_unfurl_url",
  "cannot_prompt",
  "cannot_find_service",
]);

/**
 * Does this `chat.unfurl` error mean "there is nothing left to decorate"?
 *
 * Exported so the test fake normalizes identically. A fake that threw where
 * production returns `{ unfurled: false }` would prove a caller handles a
 * failure mode Slack never produces here.
 */
export function isSlackUnfurlNothingToDoCode(code: string): boolean {
  return UNFURL_NOTHING_TO_DO_CODES.has(code);
}

export function createSlackClient(options: SlackClientOptions): SlackClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? SLACK_CLIENT_DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? SLACK_CLIENT_DEFAULT_MAX_RETRIES;

  function requestSignal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
  }

  async function waitRetry(ms: number, signal?: AbortSignal): Promise<void> {
    if (!options.sleep) {
      await defaultSleep(ms, signal);
      return;
    }
    if (!signal) {
      await options.sleep(ms);
      return;
    }
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(new SlackApiError("retry", "timeout"));
      };
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([options.sleep(ms), cancelled]);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  async function call(
    method: string,
    params: Record<string, string>,
    callOpts?: {
      maxRetries?: number;
      retryAmbiguous?: boolean;
      beforeAttempt?: () => Promise<void>;
      signal?: AbortSignal;
      dispatch?: ProviderAttemptOptions["dispatch"];
      /** Codes the caller normalizes to success; they are not outbox rejections. */
      quietErrors?: readonly string[];
    },
  ): Promise<SlackEnvelope> {
    let attempt = 0;
    const callMaxRetries = callOpts?.maxRetries ?? maxRetries;
    for (;;) {
      callOpts?.signal?.throwIfAborted();
      // Renew/fence after any Retry-After sleep, immediately before the request.
      await callOpts?.beforeAttempt?.();
      let response: Response;
      const physicalAttempt = { started: false };
      try {
        response = await dispatchFetch(
          callOpts,
          () =>
            fetchImpl(`${SLACK_API_BASE}/${method}`, {
              method: "POST",
              headers: {
                // The one place the token is used. Never logged, never re-exposed.
                authorization: `Bearer ${options.token}`,
                // No `charset`: Slack answers every form call that names one with
                // the warning `superfluous_charset` (live probe 2026-09-29), and
                // URLSearchParams already percent-encodes UTF-8.
                "content-type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams(params).toString(),
              signal: requestSignal(callOpts?.signal),
            }),
          physicalAttempt,
        );
      } catch (err) {
        if (!physicalAttempt.started) throw err;

        // Network error / timeout. Retry the same bounded number of times as a
        // 5xx, then surface a code that says which it was.
        if (
          callOpts?.signal?.aborted ||
          callOpts?.retryAmbiguous === false ||
          attempt >= callMaxRetries
        ) {
          throw new SlackApiError(
            method,
            err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network_error",
          );
        }
        attempt += 1;
        await waitRetry(backoffMs(attempt), callOpts?.signal);
        continue;
      }

      if (response.status === 429) {
        // Tier-2 methods (`users.list`) rate-limit routinely; honour the header.
        const retryAfterMs = slackRetryAfterMs(response.headers.get("retry-after"));
        if (attempt >= callMaxRetries)
          throw new SlackApiError(method, "rate_limited", 429, retryAfterMs);
        attempt += 1;
        await waitRetry(retryAfterMs, callOpts?.signal);
        continue;
      }

      if (response.status >= 500) {
        if (
          callOpts?.signal?.aborted ||
          callOpts?.retryAmbiguous === false ||
          attempt >= callMaxRetries
        )
          throw new SlackApiError(method, `http_${String(response.status)}`, response.status);
        attempt += 1;
        await waitRetry(backoffMs(attempt), callOpts?.signal);
        continue;
      }

      if (!response.ok) {
        throw new SlackApiError(method, `http_${String(response.status)}`, response.status);
      }

      const parsed = (await response.json().catch(() => null)) as JsonValue | null;
      const body = parsed == null ? null : obj(parsed);
      if (!body) throw new SlackApiError(method, "malformed_response", response.status);
      if (body.ok !== true) {
        const code = normalizeSlackProviderErrorCode(body.error);
        if (options.outbox && !callOpts?.quietErrors?.includes(code))
          logOutboxRejection(options.outbox, method, body, options.token);
        throw new SlackApiError(method, code, response.status);
      }
      return body;
    }
  }

  function backoffMs(attempt: number): number {
    return Math.min(1000 * 2 ** (attempt - 1), 8000);
  }

  async function postChatMessage(
    opts: Parameters<SlackClient["chatPostMessage"]>[0],
    attempt?: SlackAttemptOptions,
  ) {
    const params: Record<string, string> = {
      channel: opts.channel,
      text: opts.text,
      // Never set `link_names` (it resolves `@name` in our own prose into
      // real pings), and never let Slack unfurl: a claim link
      // unfurled by Slack's servers would be fetched by an anonymous client.
      // The claim page never consumes on GET either; this is defence in depth.
      unfurl_links: "false",
      unfurl_media: "false",
    };
    // `!== undefined`, NOT truthiness — same reasoning as `oldest` above, and
    // a worse blast radius. `thread_ts` is a numeric string, and dropping it
    // does not fail: Slack accepts the call and posts to the CHANNEL ROOT.
    // That is unc appearing in the middle of a channel instead of inside the
    // thread it was talking in, visible to the customer instantly and
    // impossible to take back. An empty `thread_ts` is a bug wherever it came
    // from, so it is sent and rejected rather than quietly rewritten into a
    // different destination.
    //
    // Not a no-op like `oldest`, which is why it is stated: `""` used to land
    // in the channel and now returns a Slack error. Unreachable by
    // construction today — `threadRootTs` (`refs.ts`) returns null for an
    // empty root and the router answers "malformed" before any ref is
    // written; `parseSlackConversationRef` rejects an empty `ts` segment, so
    // `parseRef` is null and `outbound.ts` throws. The one latent path is the
    // unused `threadTs` OVERRIDE on `PostConversationMessageArgs`, which is
    // combined with `??` — that would pass `""` through, and this is what
    // catches it.
    if (opts.thread_ts !== undefined) params.thread_ts = opts.thread_ts;
    // `text` stays set even with blocks — it is the notification/fallback line
    // (push notifications and the sidebar render it), so omitting it ships a
    // message that reads as empty everywhere the blocks are not rendered.
    if (opts.blocks) params.blocks = JSON.stringify(opts.blocks);
    // Below stays truthiness: these are prose/opaque strings where empty
    // genuinely means absent, and sending them empty only earns a rejection.
    if (opts.username) params.username = opts.username;
    if (opts.icon_url) params.icon_url = opts.icon_url;
    const metadata = slackMessageMetadataParam(opts.metadata, opts.entities);
    if (metadata !== undefined) params.metadata = metadata;
    // Retry when Slack told us it did not post; never when we do not know.
    // A 429 is a definitive non-post, while timeout/network/5xx may follow an
    // accepted write and retrying those would create a second real message.
    const body = await call("chat.postMessage", params, {
      maxRetries: opts.maxRetries,
      retryAmbiguous: false,
      ...attempt,
    });
    const message = obj(body.message);
    const appId = message ? str(message.app_id) : str(body.app_id);
    if (appId && options.onAppId) {
      try {
        await options.onAppId(appId);
      } catch {
        // Posting succeeded; cache maintenance cannot change the transport outcome.
        console.warn("[slack-client] app_id_cache_failed");
      }
    }
    return { ts: typeof body.ts === "string" ? body.ts : "", appId, ...writeEcho(body) };
  }

  return {
    async authTest(opts) {
      const body = await call("auth.test", {}, opts);
      return {
        user_id: typeof body.user_id === "string" ? body.user_id : "",
        bot_id: typeof body.bot_id === "string" ? body.bot_id : undefined,
        team_id: typeof body.team_id === "string" ? body.team_id : undefined,
        team: typeof body.team === "string" ? body.team : undefined,
        enterprise_id: typeof body.enterprise_id === "string" ? body.enterprise_id : undefined,
        is_enterprise_install: body.is_enterprise_install === true,
      };
    },

    /**
     * Needs no `client_id`/`client_secret` and no special scope — the bearer
     * token itself is the only credential `auth.revoke` requires, same as
     * every other call `call()` makes. `test: true` asks Slack to validate
     * the request WITHOUT actually revoking, which is what lets a test
     * exercise this against a real token (if one is ever wired into a live
     * integration test) without destroying it.
     */
    async authRevoke(opts, attempt) {
      const params: Record<string, string> = {};
      if (opts?.test) params.test = "true";
      const body = await call("auth.revoke", params, {
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
      });
      return { revoked: body.revoked === true };
    },

    async botsInfo(botId, opts) {
      const body = await call("bots.info", { bot: botId }, opts);
      const bot = body.bot != null && isJsonObject(body.bot) ? body.bot : {};
      if (bot.id !== botId) throw new SlackApiError("bots.info", "malformed_response");
      return {
        id: botId,
        ...(typeof bot.user_id === "string" ? { user_id: bot.user_id } : {}),
        ...(typeof bot.app_id === "string" ? { app_id: bot.app_id } : {}),
        ...(typeof bot.name === "string" ? { name: bot.name } : {}),
      };
    },
    async usersInfo(userId: string, opts) {
      const body = await call("users.info", { user: userId }, opts);
      return toSlackUser(body.user);
    },

    async usersList(opts, attempt) {
      const params: Record<string, string> = {
        limit: String(opts?.limit ?? 200),
      };
      if (opts?.cursor) params.cursor = opts.cursor;
      // `team_id` is required by `users.list` under an ORG token and rejected
      // as meaningless otherwise, so the caller only supplies it for an
      // enterprise install (see `roster.ts`).
      if (opts?.teamId) params.team_id = opts.teamId;
      const body = await call("users.list", params, {
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
      });
      const members = Array.isArray(body.members) ? body.members.map(toSlackUser) : [];
      return { members, nextCursor: nextCursorOf(body) };
    },

    async usergroupsList(opts, attempt) {
      const params: Record<string, string> = {};
      if (opts?.teamId) params.team_id = opts.teamId;
      const body = await call("usergroups.list", params, {
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
      });
      return Array.isArray(body.usergroups) ? body.usergroups.map(toSlackUsergroup) : [];
    },

    async conversationsList(opts, attempt) {
      const params: Record<string, string> = {
        types: opts?.types ?? "public_channel",
        exclude_archived: "true",
        limit: String(opts?.limit ?? 200),
      };
      if (opts?.cursor) params.cursor = opts.cursor;
      const body = await call("conversations.list", params, {
        maxRetries: opts?.maxRetries,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
      });
      const channels = Array.isArray(body.channels)
        ? body.channels.flatMap((value) => {
            const channel = obj(value);
            const id = channel ? str(channel.id) : undefined;
            const name = channel ? str(channel.name) : undefined;
            return id && name ? [{ id, name, isMember: channel?.is_member === true }] : [];
          })
        : [];
      return { channels, nextCursor: nextCursorOf(body) };
    },

    async conversationsReplies(opts, attempt) {
      const params: Record<string, string> = {
        channel: opts.channel,
        ts: opts.ts,
        limit: String(opts.limit ?? 200),
      };
      if (opts.cursor) params.cursor = opts.cursor;
      if (opts.include_all_metadata !== undefined)
        params.include_all_metadata = String(opts.include_all_metadata);
      // `!== undefined`, NOT truthiness: `oldest` is a NUMERIC string, so a
      // literal "0" is a legitimate value that truthiness silently drops. What
      // it would drop it to is the failure that matters — without `oldest` this
      // call returns the NEWEST window and pages BACKWARD, and the outbound
      // repair walk depends on it to page forward from the reservation to find
      // our own just-posted message. Looking at the wrong end of a long thread
      // finds nothing and reposts into the customer's face, so this guard has to
      // fail closed.
      if (opts.oldest !== undefined) params.oldest = opts.oldest;
      const body = await call("conversations.replies", params, {
        maxRetries: opts.maxRetries,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
      });
      const messages = Array.isArray(body.messages) ? body.messages.map(toSlackMessage) : [];
      return { messages, nextCursor: nextCursorOf(body) };
    },

    async conversationsMembers(opts, attempt) {
      const params: Record<string, string> = {
        channel: opts.channel,
        limit: String(opts.limit ?? 200),
      };
      if (opts.cursor) params.cursor = opts.cursor;
      const body = await call("conversations.members", params, attempt);
      return {
        members: Array.isArray(body.members)
          ? body.members.filter((member): member is string => typeof member === "string")
          : [],
        nextCursor: nextCursorOf(body),
      };
    },
    async conversationsHistory(opts, attempt) {
      const params: Record<string, string> = {
        channel: opts.channel,
        limit: String(opts.limit ?? 100),
      };
      if (opts.cursor) params.cursor = opts.cursor;
      if (opts.oldest !== undefined) params.oldest = opts.oldest;
      params.include_all_metadata = String(opts.include_all_metadata ?? true);
      const body = await call("conversations.history", params, {
        maxRetries: opts.maxRetries,
        ...attempt,
      });
      return {
        messages: Array.isArray(body.messages) ? body.messages.map(toSlackMessage) : [],
        nextCursor: nextCursorOf(body),
      };
    },
    async conversationsRepliesMessage(opts, attempt) {
      let cursor: string | undefined;
      const maxPages = Math.max(1, Math.min(opts.maxPages ?? 5, 20));
      for (let page = 0; page < maxPages; page += 1) {
        const result = await this.conversationsReplies(
          {
            channel: opts.channel,
            ts: opts.ts,
            cursor,
            limit: 100,
            include_all_metadata: opts.include_all_metadata ?? true,
          },
          attempt,
        );
        const message = result.messages.find((entry) => entry.ts === (opts.messageTs ?? opts.ts));
        if (message) return message;
        if (!result.nextCursor) return null;
        cursor = result.nextCursor;
      }
      throw new SlackApiError("conversations.replies", "pagination_limit");
    },
    async filesInfo(opts, attempt) {
      const body = await call(
        "files.info",
        { file: opts.file },
        { maxRetries: opts.maxRetries, ...attempt },
      );
      const file = obj(body.file);
      if (!file) throw new SlackApiError("files.info", "malformed_response");
      return file;
    },
    async conversationsOpen(opts, attempt) {
      const body = await call(
        "conversations.open",
        { users: opts.users },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      const channel = obj(body.channel);
      const id = channel ? str(channel.id) : undefined;
      if (!id) throw new SlackApiError("conversations.open", "no_channel");
      return { channelId: id };
    },

    async conversationsInfo(opts, attempt) {
      const body = await call(
        "conversations.info",
        { channel: opts.channel },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      const channel = obj(body.channel);
      const id = channel ? str(channel.id) : undefined;
      if (!channel || !id) throw new SlackApiError("conversations.info", "malformed_response");
      // `=== true` on every flag, never truthiness. An ABSENT flag must read as
      // false for the boolean it names and must not widen `externallyShared` by
      // accident — but note which direction the absence pushes: Slack omits
      // these on a plain internal channel, so absent-is-false is the honest
      // reading. A channel we could not describe at all threw above.
      const isExtShared = channel.is_ext_shared === true;
      const isPendingExtShared = channel.is_pending_ext_shared === true;
      const isOrgShared = channel.is_org_shared === true;
      const name = str(channel.name);
      return {
        id,
        ...(name ? { name } : {}),
        isPrivate: channel.is_private === true,
        isArchived: channel.is_archived === true,
        isIm: channel.is_im === true,
        isMpim: channel.is_mpim === true,
        isExtShared,
        isPendingExtShared,
        isOrgShared,
        externallyShared: isExtShared || isPendingExtShared || isOrgShared,
      };
    },

    async chatUnfurl(opts, attempt) {
      try {
        await call(
          "chat.unfurl",
          {
            channel: opts.channel,
            // The raw ts string, for the same precision reason as
            // `chat.getPermalink`: `1786257609.502309` does not survive a double.
            ts: opts.ts,
            unfurls: JSON.stringify(opts.unfurls),
          },
          {
            maxRetries: opts.maxRetries,
            signal: attempt?.signal,
            beforeAttempt: attempt?.beforeAttempt,
            dispatch: attempt?.dispatch,
            retryAmbiguous: false,
          },
        );
        return { unfurled: true };
      } catch (error) {
        // The desired end state is unreachable and no retry changes that: the
        // message was deleted, the link is one Slack will not decorate, or the
        // unfurl opportunity has already passed. Normalized here rather than at
        // the call site so the API's vocabulary stays inside this module — the
        // same reason `reactions.add` swallows `already_reacted`.
        //
        // Deliberately a CLOSED list. An unrecognised code still throws, because
        // "we do not know what happened" and "there was nothing to do" are
        // different answers and only one of them is safe to report as normal.
        if (error instanceof SlackApiError && UNFURL_NOTHING_TO_DO_CODES.has(error.code)) {
          return { unfurled: false };
        }
        throw error;
      }
    },

    async chatDelete(opts, attempt) {
      await call(
        "chat.delete",
        { channel: opts.channel, ts: opts.ts },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
    },

    async assistantThreadsSetStatus(opts, attempt) {
      await call(
        "assistant.threads.setStatus",
        { channel_id: opts.channel_id, thread_ts: opts.thread_ts, status: opts.status },
        {
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
    },

    chatPostMessage(opts, attempt) {
      return postChatMessage(opts, attempt);
    },

    async chatPostEphemeral(opts, attempt) {
      const params: Record<string, string> = {
        channel: opts.channel,
        user: opts.user,
        text: opts.text,
        unfurl_links: "false",
        unfurl_media: "false",
      };
      // Same `!== undefined` rule as `postChatMessage`, and the same reason: a
      // dropped `thread_ts` does not fail, it relocates the message to the
      // channel root. Ephemeral or not, that is unc speaking somewhere it was
      // not speaking.
      if (opts.thread_ts !== undefined) params.thread_ts = opts.thread_ts;
      if (opts.blocks) params.blocks = JSON.stringify(opts.blocks);
      await call("chat.postEphemeral", params, {
        maxRetries: opts.maxRetries,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
        retryAmbiguous: false,
      });
    },

    chatPostMessageWithBeforeAttempt(opts, beforeAttempt) {
      return postChatMessage(opts, { beforeAttempt });
    },

    async chatGetPermalink(opts, attempt) {
      // Through `call()` like every other Web API method, which is what
      // form-encodes it. The probe that first reported `invalid_arguments` here
      // was hand-rolling a JSON request — Slack tolerates JSON on the write
      // methods and reports the read methods' arguments as missing, so the bug
      // read as a permission problem and was not one.
      //
      // A read with no side effect, so an ambiguous failure is safe to retry:
      // the default `retryAmbiguous` applies.
      const body = await call(
        "chat.getPermalink",
        // The raw ts string, never a number. See the interface comment.
        { channel: opts.channel, message_ts: opts.message_ts },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      const permalink = typeof body.permalink === "string" ? body.permalink : "";
      if (permalink === "") throw new SlackApiError("chat.getPermalink", "malformed_response");
      return { permalink };
    },

    async chatUpdate(opts, attempt) {
      const params: Record<string, string> = {
        channel: opts.channel,
        ts: opts.ts,
        text: opts.text,
      };
      // Sent EMPTY rather than omitted when there are no blocks. Omitting it
      // would leave the old blocks in place — and on the summary card the old
      // blocks ARE the buttons this call exists to remove.
      params.blocks = JSON.stringify(opts.blocks ?? []);
      // Omitted when neither is given, which is what keeps the message's
      // previous metadata (and so its Work Object) in place.
      const metadata = slackMessageMetadataParam(opts.metadata, opts.entities);
      if (metadata !== undefined) params.metadata = metadata;
      const body = await call("chat.update", params, {
        maxRetries: opts.maxRetries,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
        retryAmbiguous: false,
      });
      return writeEcho(body);
    },

    async entityPresentDetails(opts, attempt) {
      const params: Record<string, string> = { trigger_id: opts.trigger_id };
      if (opts.metadata) params.metadata = JSON.stringify(opts.metadata);
      if (opts.user_auth_required !== undefined)
        params.user_auth_required = opts.user_auth_required ? "true" : "false";
      if (opts.user_auth_url !== undefined) params.user_auth_url = opts.user_auth_url;
      if (opts.error) params.error = JSON.stringify(opts.error);
      const body = await call("entity.presentDetails", params, {
        maxRetries: 0,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
        retryAmbiguous: false,
      });
      return writeEcho(body);
    },

    async viewsOpen(opts, attempt) {
      // `retryAmbiguous: false` is correctness, not politeness. A `trigger_id`
      // is single-use and dies in ~3 seconds; a retry after a timeout either
      // finds it exchanged or finds it expired, and both attempts are spent
      // inside the window the human is waiting through.
      await call(
        "views.open",
        { trigger_id: opts.trigger_id, view: JSON.stringify(opts.view) },
        {
          maxRetries: 0,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
          retryAmbiguous: false,
        },
      );
    },

    async viewsPublish(opts, attempt) {
      const params: Record<string, string> = {
        user_id: opts.user_id,
        view: JSON.stringify(opts.view),
      };
      if (opts.hash !== undefined) params.hash = opts.hash;
      const body = await call("views.publish", params, {
        maxRetries: opts.maxRetries,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
        retryAmbiguous: false,
      });
      const view = obj(body.view);
      const hash = view ? str(view.hash) : undefined;
      if (!hash) throw new SlackApiError("views.publish", "malformed_response");
      const privateMetadata = view ? str(view.private_metadata) : undefined;
      return { hash, ...(privateMetadata ? { privateMetadata } : {}) };
    },

    async postInteractionResponse(opts, attempt) {
      // Checked HERE, at the request, rather than only where the URL is read
      // back: this is the function that turns a string into an outbound
      // connection, so it owns refusing one that is not Slack's.
      if (!isSlackResponseUrl(opts.responseUrl)) {
        throw new SlackApiError("response_url", "invalid_response_url");
      }
      await attempt?.beforeAttempt?.();
      let response: Response;
      const physicalAttempt = { started: false };
      try {
        response = await dispatchFetch(
          attempt,
          () =>
            fetchImpl(opts.responseUrl, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              // `replace_original` defaults to FALSE, and the default is the careful
              // one: the question message in a thread belongs to everyone, and a
              // reply about one person's button press must not rewrite it for the
              // whole channel. Only a caller whose original was ephemeral to the
              // presser alone — the DM picker — may ask to overwrite it.
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: opts.replaceOriginal === true,
                text: opts.text,
              }),
              signal: requestSignal(attempt?.signal),
            }),
          physicalAttempt,
        );
      } catch (error) {
        if (!physicalAttempt.started) throw error;

        throw new SlackApiError(
          "response_url",
          error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error",
        );
      }
      if (!response.ok) throw new SlackApiError("response_url", `http_${String(response.status)}`);
    },

    async deleteInteractionResponse(opts, attempt) {
      // Same guard, same reason as `postInteractionResponse`: this turns a
      // stored string into an outbound connection.
      if (!isSlackResponseUrl(opts.responseUrl)) {
        throw new SlackApiError("response_url", "invalid_response_url");
      }
      await attempt?.beforeAttempt?.();
      let response: Response;
      const physicalAttempt = { started: false };
      try {
        response = await dispatchFetch(
          attempt,
          () =>
            fetchImpl(opts.responseUrl, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              // `delete_original` alone. No `text`, no `response_type`: there is no
              // message left to describe.
              body: JSON.stringify({ delete_original: true }),
              signal: requestSignal(attempt?.signal),
            }),
          physicalAttempt,
        );
      } catch (error) {
        if (!physicalAttempt.started) throw error;

        throw new SlackApiError(
          "response_url",
          error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error",
        );
      }
      if (!response.ok) throw new SlackApiError("response_url", `http_${String(response.status)}`);
    },

    async filesGetUploadURLExternal(opts, attempt) {
      const body = await call(
        "files.getUploadURLExternal",
        {
          filename: opts.filename,
          length: String(opts.length),
        },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      const uploadUrl = str(body.upload_url);
      const fileId = str(body.file_id);
      if (!uploadUrl || !fileId)
        throw new SlackApiError("files.getUploadURLExternal", "malformed_response");
      return { uploadUrl, fileId };
    },

    async downloadPrivateFile(opts, attempt) {
      if (!isAllowedSlackFileUrl(opts.url)) {
        throw new SlackApiError("files.download", "invalid_download_url");
      }
      const limit = Math.max(1, Math.floor(opts.maxBytes));
      if (
        opts.declaredSize !== undefined &&
        (!Number.isSafeInteger(opts.declaredSize) ||
          opts.declaredSize < 0 ||
          opts.declaredSize > limit)
      ) {
        throw new SlackApiError("files.download", "declared_size_too_large");
      }
      {
        await attempt?.beforeAttempt?.();
        let response: Response;
        const physicalAttempt = { started: false };
        try {
          response = await dispatchFetch(
            attempt,
            () =>
              fetchImpl(opts.url, {
                method: "GET",
                headers: { authorization: `Bearer ${options.token}` },
                redirect: "manual",
                signal: requestSignal(attempt?.signal),
              }),
            physicalAttempt,
          );
        } catch (error) {
          if (!physicalAttempt.started) throw error;

          throw new SlackApiError(
            "files.download",
            error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error",
          );
        }
        if (response.status >= 300 && response.status < 400) {
          throw new SlackApiError("files.download", "unsafe_redirect", response.status);
        }
        if (!response.ok || response.body == null) {
          throw new SlackApiError("files.download", `http_${String(response.status)}`);
        }
        const headerLength = response.headers.get("content-length");
        if (headerLength != null) {
          const parsed = Number(headerLength);
          if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > limit) {
            await response.body.cancel();
            throw new SlackApiError("files.download", "response_too_large");
          }
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            total += next.value.byteLength;
            if (total > limit) {
              await reader.cancel();
              throw new SlackApiError("files.download", "response_too_large");
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
        }
        // Slack metadata is not trusted as the byte count, but a mismatch is a
        // corrupt/changed object rather than something we silently relabel.
        if (opts.declaredSize !== undefined && total !== opts.declaredSize) {
          throw new SlackApiError("files.download", "size_mismatch");
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
        return { bytes, ...(contentType ? { contentType } : {}) };
      }
    },

    async uploadExternalFile(opts, attempt) {
      if (!isAllowedSlackFileUrl(opts.uploadUrl))
        throw new SlackApiError("files.uploadExternal", "invalid_upload_url");
      await attempt?.beforeAttempt?.();
      let response: Response;
      const physicalAttempt = { started: false };
      try {
        response = await dispatchFetch(
          attempt,
          () =>
            fetchImpl(opts.uploadUrl, {
              method: "POST",
              redirect: "error",
              headers: opts.contentType ? { "content-type": opts.contentType } : undefined,
              body: opts.bytes as BodyInit,
              signal: requestSignal(attempt?.signal),
            }),
          physicalAttempt,
        );
      } catch (error) {
        if (!physicalAttempt.started) throw error;

        throw new SlackApiError(
          "files.uploadExternal",
          error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error",
        );
      }
      if (!response.ok)
        throw new SlackApiError(
          "files.uploadExternal",
          `http_${String(response.status)}`,
          response.status,
          response.status === 429 ? slackRetryAfterMs(response.headers.get("retry-after")) : null,
        );
    },

    async filesCompleteUploadExternal(opts, attempt) {
      const params: Record<string, string> = {
        files: JSON.stringify(opts.files),
        channel_id: opts.channel_id,
      };
      // `!== undefined` for the same reason as `chat.postMessage` above: a
      // dropped `thread_ts` does not fail here either, it puts the FILE in the
      // channel root. `initial_comment` stays truthiness — it is prose, and
      // empty prose is genuinely nothing to say.
      if (opts.thread_ts !== undefined) params.thread_ts = opts.thread_ts;
      if (opts.initial_comment) params.initial_comment = opts.initial_comment;
      // Same non-idempotent write rule as chat.postMessage: retry only 429.
      await call("files.completeUploadExternal", params, {
        maxRetries: opts.maxRetries,
        signal: attempt?.signal,
        beforeAttempt: attempt?.beforeAttempt,
        dispatch: attempt?.dispatch,
        retryAmbiguous: false,
      });
    },

    async canvasesCreate(opts, attempt) {
      const body = await call(
        "canvases.create",
        {
          title: opts.title,
          document_content: JSON.stringify(opts.document_content),
        },
        // There is no create idempotency key and Slack documents partial success
        // for internal/fatal errors. Never replay an ambiguous create.
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
          retryAmbiguous: false,
        },
      );
      const canvasId = str(body.canvas_id);
      if (!canvasId) throw new SlackApiError("canvases.create", "malformed_response");
      return { canvasId };
    },

    async canvasesDelete(opts, attempt) {
      await call(
        "canvases.delete",
        { canvas_id: opts.canvas_id },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
          retryAmbiguous: false,
        },
      );
    },

    async canvasesEdit(opts, attempt) {
      await call(
        "canvases.edit",
        { canvas_id: opts.canvas_id, changes: JSON.stringify(opts.changes) },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
          retryAmbiguous: false,
        },
      );
    },

    async canvasesSectionsLookup(opts, attempt) {
      const body = await call(
        "canvases.sections.lookup",
        { canvas_id: opts.canvas_id, criteria: JSON.stringify(opts.criteria) },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      const sections = Array.isArray(body.sections)
        ? body.sections.flatMap((value) => {
            const section = obj(value);
            const id = section ? str(section.id) : undefined;
            if (!id) return [];
            const children = section?.child_section_ids;
            const childSectionIds = Array.isArray(children)
              ? children.flatMap((child) => {
                  const value = str(child);
                  return value === undefined ? [] : [value];
                })
              : undefined;
            return [childSectionIds ? { id, childSectionIds } : { id }];
          })
        : [];
      return { sections };
    },

    async canvasesAccessSet(opts, attempt) {
      const principal: Record<string, string> =
        opts.channel_ids !== undefined
          ? { channel_ids: JSON.stringify(opts.channel_ids) }
          : { user_ids: JSON.stringify(opts.user_ids) };
      await call(
        "canvases.access.set",
        {
          canvas_id: opts.canvas_id,
          access_level: opts.access_level,
          ...principal,
        },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
          retryAmbiguous: false,
        },
      );
    },

    async canvasesAccessDelete(opts, attempt) {
      const principal: Record<string, string> =
        opts.channel_ids !== undefined
          ? { channel_ids: JSON.stringify(opts.channel_ids) }
          : { user_ids: JSON.stringify(opts.user_ids) };
      await call(
        "canvases.access.delete",
        { canvas_id: opts.canvas_id, ...principal },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
          retryAmbiguous: false,
        },
      );
    },

    async filesInfoCanvas(opts, attempt) {
      const body = await call(
        "files.info",
        { file: opts.file },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      return parseSlackCanvasFileInfo(body.file);
    },

    async canvasesDownloadHtml(opts, attempt) {
      const body = await call(
        "files.info",
        { file: opts.canvas_id },
        {
          maxRetries: opts.maxRetries,
          signal: attempt?.signal,
          beforeAttempt: attempt?.beforeAttempt,
          dispatch: attempt?.dispatch,
        },
      );
      const file = obj(body.file);
      const title = file ? canvasFileTitle(file) : undefined;
      if (title === undefined) throw new SlackApiError("files.info", "invalid_canvas_title");
      let url = file ? (str(file.url_private_download) ?? str(file.url_private)) : undefined;
      if (!url || !isAllowedSlackFileUrl(url)) {
        throw new SlackApiError("files.info", "invalid_canvas_download_url");
      }

      const limit = Math.max(
        1,
        Math.min(opts.maxBytes ?? DEFAULT_CANVAS_HTML_MAX_BYTES, DEFAULT_CANVAS_HTML_MAX_BYTES),
      );
      for (let redirects = 0; redirects <= MAX_CANVAS_DOWNLOAD_REDIRECTS; redirects += 1) {
        const downloadUrl = url;
        await attempt?.beforeAttempt?.();
        let response: Response;
        const physicalAttempt = { started: false };
        try {
          response = await dispatchFetch(
            attempt,
            () =>
              fetchImpl(downloadUrl, {
                method: "GET",
                headers: { authorization: `Bearer ${options.token}`, accept: "text/html" },
                redirect: "manual",
                signal: requestSignal(attempt?.signal),
              }),
            physicalAttempt,
          );
        } catch (error) {
          if (!physicalAttempt.started) throw error;

          throw new SlackApiError(
            "canvases.download",
            error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error",
          );
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location || redirects === MAX_CANVAS_DOWNLOAD_REDIRECTS) {
            throw new SlackApiError("canvases.download", "invalid_redirect");
          }
          const next = new URL(location, url).toString();
          if (!isAllowedSlackFileUrl(next))
            throw new SlackApiError("canvases.download", "unsafe_redirect");
          url = next;
          continue;
        }
        if (!response.ok || response.body == null) {
          throw new SlackApiError("canvases.download", `http_${String(response.status)}`);
        }

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            total += next.value.byteLength;
            if (total > limit) {
              await reader.cancel();
              throw new SlackApiError("canvases.download", "response_too_large");
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { html: new TextDecoder("utf-8", { fatal: false }).decode(bytes), title };
      }
      throw new SlackApiError("canvases.download", "redirect_loop");
    },

    async reactionsAdd(opts, attempt) {
      try {
        await call(
          "reactions.add",
          {
            channel: opts.channel,
            timestamp: opts.timestamp,
            name: opts.name,
          },
          {
            maxRetries: opts.maxRetries,
            signal: attempt?.signal,
            beforeAttempt: attempt?.beforeAttempt,
            dispatch: attempt?.dispatch,
            quietErrors: ["already_reacted"],
          },
        );
      } catch (error) {
        // Slack reports an idempotent repeat as ok:false. Treat it as the
        // desired end state so an event retry cannot turn harmless progress
        // cleanup into a processor failure.
        if (!(error instanceof SlackApiError && error.code === "already_reacted")) throw error;
      }
    },

    async reactionsRemove(opts, attempt) {
      try {
        await call(
          "reactions.remove",
          {
            channel: opts.channel,
            timestamp: opts.timestamp,
            name: opts.name,
          },
          {
            maxRetries: opts.maxRetries,
            signal: attempt?.signal,
            beforeAttempt: attempt?.beforeAttempt,
            dispatch: attempt?.dispatch,
            quietErrors: ["no_reaction", "not_reacted"],
          },
        );
      } catch (error) {
        // Slack has returned both codes for an already-absent reaction. Either
        // one confirms the requested end state, so normalize them here rather
        // than making every reaction caller duplicate the API quirk.
        if (
          !(
            error instanceof SlackApiError &&
            (error.code === "no_reaction" || error.code === "not_reacted")
          )
        ) {
          throw error;
        }
      }
    },
  };
}

export type SlackInstallationHealthProbe =
  | { status: "healthy"; checkedAt: Date; error: null }
  | { status: "unhealthy"; checkedAt: Date; error: string }
  | { status: "stale"; checkedAt: Date; error: "integration_lifecycle_changed" };

/** Probe stored credentials without exposing the token or provider body to a router. */
export async function probeSlackInstallationHealth(
  db: ReturnType<typeof getDb>,
  fence: SlackInstallationFence,
  checkedAt = new Date(),
  createClient: typeof createSlackAuthTestClient = createSlackAuthTestClient,
): Promise<SlackInstallationHealthProbe> {
  const integration = await loadSlackAccountIntegration(db, fence.accountIntegrationId);
  if (
    !integration ||
    integration.accountId !== fence.accountId ||
    integration.lifecycleRevision !== fence.lifecycleRevision ||
    integration.accessRevision !== fence.accessRevision ||
    integration.disabledAt !== null
  ) {
    return { status: "stale", checkedAt, error: "integration_lifecycle_changed" };
  }
  let error: string | null = null;
  let workspaceName: string | null = null;
  try {
    const authTest = await createClient({ token: integration.botToken }, integration).authTest();
    if (
      (authTest.is_enterprise_install !== true &&
        authTest.team_id !== integration.externalWorkspaceId) ||
      authTest.user_id !== integration.botUserId
    ) {
      error = "provider_identity_mismatch";
    } else {
      workspaceName = authTest.team ?? null;
    }
  } catch (cause) {
    error = cause instanceof SlackApiError ? cause.code : "provider_call_failed";
  }
  const persisted = await persistSlackInstallationHealth(db, fence, {
    checkedAt,
    error,
    workspaceName,
  });
  if (!persisted) {
    return { status: "stale", checkedAt, error: "integration_lifecycle_changed" };
  }
  return error === null
    ? { status: "healthy", checkedAt, error: null }
    : { status: "unhealthy", checkedAt, error };
}

export type AccountIntegrationRow = SlackAccountIntegrationRuntime;

export interface SlackWorkspaceRow {
  id: string;
  accountId: string;
  provider: "slack";
  externalWorkspaceId: string;
  externalWorkspaceName: string | null;
  botToken: string;
  signingSecret: string;
  botUserId: string;
  appId: string | null;
  selfServeClaimEnabled: boolean;
  lifecycleRevision: number;
  disabledAt: Date | null;
  disabledReason:
    | "uninstalled"
    | "revoked"
    | "disconnected"
    | "project_deleted"
    | "access_revoked"
    | null;
}

export type SlackAccountIntegrationRow = AccountIntegrationRow & SlackWorkspaceRow;

export function asSlackAccountIntegration(
  integration: AccountIntegrationRow,
): SlackAccountIntegrationRow {
  return {
    ...integration,
    id: integration.id,
    accountId: integration.accountId,
    provider: "slack",
    externalWorkspaceId: integration.externalWorkspaceId,
    externalWorkspaceName: integration.externalWorkspaceName,
    botToken: integration.botToken,
    signingSecret: integration.signingSecret,
    botUserId: integration.botUserId,
    appId: integration.appId,
    selfServeClaimEnabled: integration.selfServeClaimEnabled,
    lifecycleRevision: integration.lifecycleRevision,
    disabledAt: integration.disabledAt,
    disabledReason: integration.disabledReason,
  };
}

/**
 * Project-scoped Slack runtime context.
 *
 * Slack handlers address the binding by `id` and route by its project, while
 * credentials, workspace identity, health and lifecycle come from the account
 * integration that owns the installation. This flat object joins the two so a
 * handler keeps its binding-shaped API without being handed a bare binding it
 * could act on without an access check — build it from a `SlackBindingContext`
 * through `flattenSlackBindingContext`, never by hand.
 */
export interface IntegrationRow
  extends
    Omit<SlackProjectBindingRuntime, "accountIntegrationId" | "disabledAt" | "disabledReason">,
    SlackWorkspaceRow {
  accountIntegrationId: string;
  accessRevision: number;
  healthCheckedAt: Date | null;
  healthError: string | null;
  rateLimitedAt: Date | null;
  rateLimitedMinute: number | null;
  lastInboundEventAt: Date | null;
  lastInboundEventType: string | null;
  lastInboundEventChannelId: string | null;
}

export function flattenSlackBindingContext(context: SlackBindingContext): IntegrationRow {
  const { integration, binding } = context;
  return {
    ...binding,
    provider: "slack",
    accountIntegrationId: integration.id,
    accessRevision: integration.accessRevision,
    externalWorkspaceId: integration.externalWorkspaceId,
    externalWorkspaceName: integration.externalWorkspaceName,
    botToken: integration.botToken,
    signingSecret: integration.signingSecret,
    botUserId: integration.botUserId,
    appId: integration.appId,
    selfServeClaimEnabled: integration.selfServeClaimEnabled,
    lifecycleRevision: integration.lifecycleRevision,
    healthCheckedAt: integration.healthCheckedAt,
    healthError: integration.healthError,
    rateLimitedAt: integration.rateLimitedAt,
    rateLimitedMinute: integration.rateLimitedMinute,
    lastInboundEventAt: integration.lastInboundEventAt,
    lastInboundEventType: integration.lastInboundEventType,
    lastInboundEventChannelId: integration.lastInboundEventChannelId,
    disabledAt: integration.disabledAt ?? binding.disabledAt,
    disabledReason: binding.disabledReason,
  };
}

/** Client factory shape every module in this wave takes as a dependency. */
export type SlackClientFactory = (
  integration: ReturnType<typeof flattenSlackBindingContext>,
) => SlackClient;
export type AccountSlackClientFactory = (
  integration: SlackAccountIntegrationRow,
  outbox?: SlackOutboxDiagnosticContext,
) => SlackClient;

const SLACK_FAKE_ENV = "UNC_SLACK_FAKE";

export const envGatedSlackFakeScenarioEnum = ["empty", "capstone-backfill"] as const;
export type EnvGatedSlackFakeScenario = (typeof envGatedSlackFakeScenarioEnum)[number];

const slackFakeOperationEnum = [
  "authTest",
  "authRevoke",
  "usersInfo",
  "botsInfo",
  "usersList",
  "usergroupsList",
  "conversationsList",
  "conversationsReplies",
  "conversationsOpen",
  "conversationsInfo",
  "assistantThreadsSetStatus",
  "chatPostMessage",
  "chatPostEphemeral",
  "chatDelete",
  "chatGetPermalink",
  "chatUpdate",
  "entityPresentDetails",
  "viewsOpen",
  "viewsPublish",
  "postInteractionResponse",
  "deleteInteractionResponse",
  "filesGetUploadURLExternal",
  "uploadExternalFile",
  "filesCompleteUploadExternal",
  "canvasesCreate",
  "canvasesDelete",
  "canvasesEdit",
  "canvasesSectionsLookup",
  "canvasesAccessSet",
  "canvasesAccessDelete",
  "canvasesDownloadHtml",
  "filesInfoCanvas",
  "reactionsAdd",
  "reactionsRemove",
  "chatUnfurl",
] as const;
type SlackFakeOperation = (typeof slackFakeOperationEnum)[number];
type SlackFakeCounts = Record<SlackFakeOperation, number>;

export interface SanitizedSlackFakeState {
  scenario: EnvGatedSlackFakeScenario;
  /** Calls present when the test explicitly marked its baseline. */
  baseline: SlackFakeCounts;
  /** Calls since the most recent reset. */
  total: SlackFakeCounts;
  /** `total - baseline`, useful after a multi-stage serial setup. */
  delta: SlackFakeCounts;
  postedMessages: number;
  canvases: number;
  canvasAccessCalls: {
    operation: "set" | "delete";
    principal: { kind: "channel" | "user"; id: string };
  }[];
}

/**
 * A Work Object card as the fake last saw it. `entities` is a JSON copy of
 * what was sent, so a later mutation by the caller cannot rewrite history.
 */
export interface EnvGatedSlackFakeWorkObjectCard {
  channel: string;
  ts: string;
  threadTs: string | null;
  text: string;
  entities: JsonValue;
  updates: number;
  deleted: boolean;
}

export interface EnvGatedSlackFakePost {
  channel: string;
  ts: string;
  threadTs: string | null;
  text: string;
  updates: number;
  metadata?: SlackMessage["metadata"];
  blocks?: JsonValue;
}

export interface EnvGatedSlackFakePresentedDetails {
  triggerId: string;
  metadata: JsonValue | null;
  userAuthRequired: boolean;
  error: JsonValue | null;
}

export interface EnvGatedSlackFakeWorkObjects {
  cards: EnvGatedSlackFakeWorkObjectCard[];
  presentedDetails: EnvGatedSlackFakePresentedDetails[];
}

interface SlackFakeCanvas {
  humanFixture?: EnvGatedSlackHumanCanvasFixture;
  title: string;
  sectionSequence: number;
  /** `canvases.edit` calls that reached this Canvas. Human edits do not count. */
  edits: number;
  blocks: { id: string; markdown: string; rawHtml?: string }[];
}

interface SlackFakeState {
  scenario: EnvGatedSlackFakeScenario;
  counts: SlackFakeCounts;
  baseline: SlackFakeCounts;
  postSequence: number;
  viewSequence: number;
  canvasSequence: number;
  canvases: Map<string, SlackFakeCanvas>;
  humanFiles: Map<string, SlackFakeHumanFile>;
  threads: Map<string, SlackMessage[]>;
  channelMembers: Map<string, string[]>;
  /** Keyed `channel:ts`. Only messages that carried `entities` at post time. */
  workObjectCards: Map<string, EnvGatedSlackFakeWorkObjectCard>;
  /** Every posted message, Work Object or not, keyed `channel:ts`. */
  posts: Map<string, EnvGatedSlackFakePost>;
  presentedDetails: EnvGatedSlackFakePresentedDetails[];
  canvasAccessCalls: SanitizedSlackFakeState["canvasAccessCalls"];
  canvasEvidence: Map<string, SlackFakeCanvasEvidence>;
  hooks: EnvGatedSlackFakeHooks;
  canvasDownloadDelayMs: number;
  /** Slack error code every fake `canvases.create` throws while set. */
  canvasCreateFailure: EnvGatedSlackFakeCanvasCreateFailure | null;
  canvasEditFault: SlackFakeCanvasEditFaultState | null;
  postFaults: Map<string, SlackFakePostFault>;
  rootPostFaults: Map<string, SlackFakeRootPostFault>;
  resultCreateFault: {
    channel: string;
    threadTs: string | null;
    remaining: number;
    lost: number;
  } | null;
  reactions: { action: "add" | "remove"; channel: string; timestamp: string; name: string }[];
  openedViews: { triggerId: string; view: JsonValue }[];
  interactionFeedback: { channel: string; user: string; refused: boolean }[];
}

interface SlackFakeRootPostFault {
  channel: string;
  readScope?: "all" | "reconcile";
  mode: "hold_response" | "lose_response";
  matches: (marker: string) => Promise<boolean>;
  marker: string | null;
}

interface SlackFakePostFault {
  mode: "hold_response" | "lose_response";
  remaining: number;
  waiting: number;
  readWaiting: number;
  lost: number;
  released: Promise<undefined>;
  release: () => void;
}

type SlackFakeCanvasEditFaultState =
  | { mode: "lose_response"; remaining: number; lost: number }
  | { mode: "hold"; waiting: number; released: Promise<undefined>; release: () => void };

export interface EnvGatedSlackFakeHooks {
  beforeCanvasDownload?: () => Promise<void>;
  beforeCanvasEdit?: () => Promise<void>;
}

/**
 * The custom server and the Next route bundle load separate copies of this
 * module. One map on `globalThis` lets the scheduler's effect worker and the
 * routes see the same fake workspace.
 */
const SLACK_FAKE_STATES_KEY = Symbol.for("unc.slack-fake-states");
const SLACK_FAKE_ALIASES_KEY = Symbol.for("unc.slack-fake-binding-aliases");
const slackFakeAliasesHolder = globalThis as typeof globalThis & {
  [SLACK_FAKE_ALIASES_KEY]?: Map<string, string>;
};
const slackFakeAliases = (slackFakeAliasesHolder[SLACK_FAKE_ALIASES_KEY] ??= new Map<
  string,
  string
>());

/** One installed workspace is shared by its account client and every project binding. */
export function registerEnvGatedSlackFakeBinding(bindingId: string, installationId: string): void {
  if (
    process.env[SLACK_FAKE_ENV] !== "1" ||
    (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled())
  )
    throw new Error("Slack fake binding aliases are test-only");
  slackFakeAliases.set(bindingId, installationId);
  const state = envGatedSlackFakeStates.get(bindingId);
  if (state && !envGatedSlackFakeStates.has(installationId))
    envGatedSlackFakeStates.set(installationId, state);
  if (bindingId !== installationId) envGatedSlackFakeStates.delete(bindingId);
}

const slackFakeHolder = globalThis as typeof globalThis & {
  [SLACK_FAKE_STATES_KEY]?: Map<string, SlackFakeState>;
};
const envGatedSlackFakeStates = (slackFakeHolder[SLACK_FAKE_STATES_KEY] ??= new Map<
  string,
  SlackFakeState
>());

function zeroSlackFakeCounts(): SlackFakeCounts {
  return Object.fromEntries(slackFakeOperationEnum.map((name) => [name, 0])) as SlackFakeCounts;
}

function newSlackFakeState(scenario: EnvGatedSlackFakeScenario): SlackFakeState {
  return {
    scenario,
    counts: zeroSlackFakeCounts(),
    baseline: zeroSlackFakeCounts(),
    postSequence: 0,
    viewSequence: 0,
    canvasSequence: 0,
    canvases: new Map(),
    humanFiles: new Map(),
    threads: new Map(),
    channelMembers: new Map(),
    workObjectCards: new Map(),
    posts: new Map(),
    presentedDetails: [],
    canvasAccessCalls: [],
    canvasEvidence: new Map(),
    hooks: {},
    canvasDownloadDelayMs: 0,
    canvasCreateFailure: null,
    canvasEditFault: null,
    resultCreateFault: null,
    postFaults: new Map(),
    rootPostFaults: new Map(),
    reactions: [],
    openedViews: [],
    interactionFeedback: [],
  };
}

function slackFakeState(integrationId: string): SlackFakeState {
  integrationId = slackFakeAliases.get(integrationId) ?? integrationId;
  let state = envGatedSlackFakeStates.get(integrationId);
  if (!state) {
    state = newSlackFakeState("empty");
    envGatedSlackFakeStates.set(integrationId, state);
  }
  return state;
}

function countSlackFakeCall(state: SlackFakeState, operation: SlackFakeOperation): void {
  state.counts[operation] += 1;
}

function slackFakeMarkdownVisible(markdown: string): string {
  return markdown
    .split("  \n")
    .map((line) => {
      const unbolded = line.startsWith("**") && line.endsWith("**") ? line.slice(2, -2) : line;
      return unbolded.replace(/\\(.)/g, "$1").replace(/\u00a0/g, " ");
    })
    .join("\n")
    .trim();
}

function slackFakeHtmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slackFakeNewCanvasBlock(
  canvas: SlackFakeCanvas,
  markdown: string,
): { id: string; markdown: string } {
  canvas.sectionSequence += 1;
  return { id: `S_E2E_${String(canvas.sectionSequence)}`, markdown };
}

export const envGatedSlackHumanCanvasFixtureSchema = z.strictObject({
  accountId: z.string().min(1),
  projectId: z.string().min(1),
  bindingId: z.string().min(1),
  namespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  workspaceId: z.string().regex(/^[TE][A-Z0-9]{8,12}$/),
  canvasId: z.string().regex(/^F[A-Z0-9]{8,12}$/),
  requesterUserId: z.string().min(1),
  requesterExternalUserId: z.string().regex(/^U[A-Z0-9]{8,12}$/),
  botUserId: z.string().regex(/^U[A-Z0-9]{8,12}$/),
  title: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[^\u0000-\u001f\u007f]+$/),
  /** Captured human paragraph inner HTML, not rendered from the markdown/parser under test. */
  bodyHtml: z
    .string()
    .min(1)
    .max(128000)
    .refine((body) => Buffer.byteLength(body, "utf8") <= 128000),
});
export type EnvGatedSlackHumanCanvasFixture = z.infer<typeof envGatedSlackHumanCanvasFixtureSchema>;
interface SlackFakeCanvasEvidence {
  humanFixture?: EnvGatedSlackHumanCanvasFixture;
  creates: number;
  edits: number;
  reads: number;
  infoReads: number;
  deletes: number;
  accessCalls: {
    operation: "set" | "delete";
    principal: { kind: "channel" | "user"; id: string };
    accessLevel: "read" | "write" | null;
  }[];
  grants: Map<
    string,
    { principal: { kind: "channel" | "user"; id: string }; accessLevel: "read" | "write" }
  >;
}
function canvasEvidence(state: SlackFakeState, canvasId: string): SlackFakeCanvasEvidence {
  let evidence = state.canvasEvidence.get(canvasId);
  if (!evidence) {
    evidence = {
      creates: 0,
      edits: 0,
      reads: 0,
      infoReads: 0,
      deletes: 0,
      accessCalls: [],
      grants: new Map(),
    };
    state.canvasEvidence.set(canvasId, evidence);
  }
  return evidence;
}
function assertHumanCanvasFakeGate(): void {
  if (process.env.UNC_SLACK_FAKE !== "1" || !e2eFixturesEnabled())
    throw new Error("Human Canvas fixtures are capstone-test-only");
}
/** Remote state only. Repeating a namespace compares its initial immutable fixture, never rewrites edits. */
export function seedEnvGatedSlackHumanCanvas(
  installationId: string,
  input: EnvGatedSlackHumanCanvasFixture,
): { created: boolean; canvasId: string; permalink: string } {
  assertHumanCanvasFakeGate();
  input = envGatedSlackHumanCanvasFixtureSchema.parse(input);
  if (input.requesterExternalUserId === input.botUserId)
    throw new Error("Human Canvas fixture owner must not be the bot");
  const state = slackFakeState(installationId);
  const previous = state.canvases.get(input.canvasId);
  if (previous && !isDeepStrictEqual(previous.humanFixture, input))
    throw new Error("Human Canvas fixture identity conflicts");
  if (!previous && state.canvasEvidence.has(input.canvasId))
    throw new Error("Human Canvas fixture cannot resurrect a deleted Canvas");
  if (!previous) {
    state.canvases.set(input.canvasId, {
      humanFixture: { ...input },
      title: input.title,
      sectionSequence: 1,
      edits: 0,
      blocks: [{ id: "S_E2E_1", markdown: "", rawHtml: input.bodyHtml }],
    });
    canvasEvidence(state, input.canvasId).humanFixture = { ...input };
  }
  return {
    created: !previous,
    canvasId: input.canvasId,
    permalink: `https://slack.com/docs/${input.workspaceId}/${input.canvasId}`,
  };
}
/** Exact remote object only; deletion keeps its permission/call history for cleanup assertions. */
export function inspectEnvGatedSlackCanvasEvidence(installationId: string, canvasId: string) {
  assertHumanCanvasFakeGate();
  return readSlackFakeCanvasEvidence(installationId, canvasId);
}

/** Read-only in-process test evidence, independent of the database implementation. */
export function inspectEnvGatedSlackTestCanvasEvidence(installationId: string, canvasId: string) {
  if (process.env.UNC_SLACK_FAKE !== "1" || process.env.NODE_ENV !== "test")
    throw new Error("Slack Canvas test evidence is test-only");
  return readSlackFakeCanvasEvidence(installationId, canvasId);
}

function readSlackFakeCanvasEvidence(installationId: string, canvasId: string) {
  const state = envGatedSlackFakeStates.get(slackFakeAliases.get(installationId) ?? installationId);
  const evidence = state?.canvasEvidence.get(canvasId);
  if (!state || !evidence) return null;
  return {
    exists: state.canvases.has(canvasId),
    creates: evidence.creates,
    edits: evidence.edits,
    reads: evidence.reads,
    infoReads: evidence.infoReads,
    deletes: evidence.deletes,
    accessCalls: evidence.accessCalls.map((call) => ({
      ...call,
      principal: { ...call.principal },
    })),
    grantedPrincipals: [...evidence.grants.values()].map((grant) => ({
      ...grant,
      principal: { ...grant.principal },
    })),
  };
}
/** Seed-only inspection still requires the exact owning project/binding namespace. */
export function inspectEnvGatedSlackHumanCanvas(
  installationId: string,
  input: {
    accountId: string;
    projectId: string;
    bindingId: string;
    canvasId: string;
    namespace: string;
    requesterUserId: string;
  },
) {
  assertHumanCanvasFakeGate();
  const state = envGatedSlackFakeStates.get(slackFakeAliases.get(installationId) ?? installationId);
  const fixture = state?.canvasEvidence.get(input.canvasId)?.humanFixture;
  if (
    !fixture ||
    fixture.accountId !== input.accountId ||
    fixture.requesterUserId !== input.requesterUserId ||
    fixture.projectId !== input.projectId ||
    fixture.bindingId !== input.bindingId ||
    fixture.namespace !== input.namespace
  )
    throw new Error("Human Canvas fixture not found");
  return inspectEnvGatedSlackCanvasEvidence(installationId, input.canvasId);
}

export const slackHumanFileFixtureSchema = z.strictObject({
  projectId: z.string().min(1),
  bindingId: z.string().min(1),
  namespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  fileId: z.string().regex(/^F[A-Z0-9]{8,12}$/),
  ownerUserId: z.string().min(1),
  ownerProviderUserId: z.string().regex(/^U[A-Z0-9]{8,12}$/),
  filename: z.string().regex(/^[a-zA-Z0-9_-]{1,80}\.txt$/),
  text: z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value, "utf8") <= 65536),
  hold: z.boolean(),
});
interface SlackFakeHumanFile {
  fixture: z.infer<typeof slackHumanFileFixtureSchema>;
  metadata: JsonObject;
  infoReads: number;
  downloads: number;
  waiting: number;
  released?: Promise<void>;
  release?: () => void;
}
function humanFileGate(): void {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
    throw new Error("Human file fixtures are E2E-only");
}
/** External bytes only. Core checkpoints, blob publication and upload linking remain production-owned. */
export function seedEnvGatedSlackHumanFile(
  installationId: string,
  raw: z.infer<typeof slackHumanFileFixtureSchema>,
) {
  humanFileGate();
  const fixture = slackHumanFileFixtureSchema.parse(raw);
  const state = slackFakeState(installationId);
  if (state.humanFiles.has(fixture.fileId) || state.humanFiles.size >= 32)
    throw new Error("Human file fixture identity or capacity conflict");
  const metadata: JsonObject = {
    id: fixture.fileId,
    user: fixture.ownerProviderUserId,
    name: fixture.filename,
    mimetype: "text/plain",
    size: Buffer.byteLength(fixture.text, "utf8"),
    url_private_download: `https://files.slack.com/files-pri/${fixture.fileId}/download`,
  };
  const file: SlackFakeHumanFile = { fixture, metadata, infoReads: 0, downloads: 0, waiting: 0 };
  if (fixture.hold)
    file.released = new Promise<void>((resolve) => {
      file.release = resolve;
    });
  state.humanFiles.set(fixture.fileId, file);
  return { ...metadata };
}
/** Exact fixture identity only; never expose the bytes or private location to an inspector. */
export function controlEnvGatedSlackHumanFile(
  installationId: string,
  scope: Pick<
    z.infer<typeof slackHumanFileFixtureSchema>,
    "projectId" | "bindingId" | "namespace" | "fileId" | "ownerUserId" | "ownerProviderUserId"
  >,
  release = false,
) {
  humanFileGate();
  const file = slackFakeState(installationId).humanFiles.get(scope.fileId);
  if (
    !file ||
    Object.entries(scope).some(([key, value]) => file.fixture[key as keyof typeof scope] !== value)
  )
    throw new Error("Human file fixture not found");
  if (release) {
    file.release?.();
    file.release = undefined;
  }
  return {
    fileId: scope.fileId,
    infoReads: file.infoReads,
    downloads: file.downloads,
    waiting: file.waiting,
    held: file.release !== undefined,
  };
}

/** Reset one installed workspace without disturbing another installation. */
export function resetEnvGatedSlackFake(
  integrationId: string,
  scenario: EnvGatedSlackFakeScenario = "empty",
): SanitizedSlackFakeState {
  integrationId = slackFakeAliases.get(integrationId) ?? integrationId;
  const previous = envGatedSlackFakeStates.get(integrationId);
  releaseSlackFakeCanvasEditHold(previous);
  for (const file of previous?.humanFiles.values() ?? []) file.release?.();
  for (const fault of previous?.postFaults.values() ?? []) fault.release();
  envGatedSlackFakeStates.set(integrationId, newSlackFakeState(scenario));
  return inspectEnvGatedSlackFake(integrationId);
}

/** Configure one deterministic replies transcript without exposing it again. */
export function setEnvGatedSlackFakeThread(
  integrationId: string,
  input: {
    channelId: string;
    rootTs: string;
    messages: SlackMessage[];
  },
): void {
  const state = slackFakeState(integrationId);
  state.threads.set(
    `${input.channelId}:${input.rootTs}`,
    input.messages.map((message) => ({ ...message })),
  );
}

/** Hold a fake provider boundary so real public commands can prove authority races. */
export function setEnvGatedSlackFakeHooks(
  integrationId: string,
  hooks: EnvGatedSlackFakeHooks,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Slack fake hooks are test-only");
  }
  slackFakeState(integrationId).hooks = { ...hooks };
}

/** Delay subsequent fake Canvas downloads so browser tests can cross the provider boundary. */
export function setEnvGatedSlackFakeCanvasDownloadDelay(
  integrationId: string,
  delayMs: number,
): void {
  if (
    process.env[SLACK_FAKE_ENV] !== "1" ||
    (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled())
  ) {
    throw new Error("Slack fake delay is test-only");
  }
  slackFakeState(integrationId).canvasDownloadDelayMs = delayMs;
}

export const envGatedSlackFakeCanvasCreateFailures = ["canvas_too_large"] as const;
export type EnvGatedSlackFakeCanvasCreateFailure =
  (typeof envGatedSlackFakeCanvasCreateFailures)[number];

/**
 * Make every later fake `canvases.create` on this binding throw `code`, or
 * stop failing with `null`. Browser tests use it to drive a Canvas mirror into
 * a failed state no document body can reach.
 */
export function setEnvGatedSlackFakeCanvasCreateFailure(
  integrationId: string,
  code: EnvGatedSlackFakeCanvasCreateFailure | null,
): void {
  if (
    process.env[SLACK_FAKE_ENV] !== "1" ||
    (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled())
  ) {
    throw new Error("Slack fake Canvas failure is test-only");
  }
  slackFakeState(integrationId).canvasCreateFailure = code;
}

export type EnvGatedSlackFakeCanvasEditFault =
  | Readonly<{ mode: "lose_response"; remaining: number }>
  | Readonly<{ mode: "hold" }>;

export interface EnvGatedSlackFakeCanvasEditFaultState {
  mode: "lose_response" | "hold";
  /** Responses still to lose. Zero for a hold. */
  remaining: number;
  /** Edits applied whose response was lost. */
  lost: number;
  /** Edits waiting on the hold. */
  waiting: number;
}

function assertSlackFakeFaultGate(): void {
  if (
    process.env[SLACK_FAKE_ENV] !== "1" ||
    (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled())
  ) {
    throw new Error("Slack fake Canvas edit fault is test-only");
  }
}

function releaseSlackFakeCanvasEditHold(state: SlackFakeState | undefined): void {
  if (state?.canvasEditFault?.mode === "hold") state.canvasEditFault.release();
}

/**
 * Fault this binding's fake `canvases.edit`. `lose_response` applies the next
 * `remaining` edits and then throws `timeout`, as a write whose response was
 * lost. `hold` parks every edit before it applies until the fault is released
 * or replaced. `null` clears the fault and releases a hold.
 */
export function setEnvGatedSlackFakeCanvasEditFault(
  integrationId: string,
  fault: EnvGatedSlackFakeCanvasEditFault | null,
): EnvGatedSlackFakeCanvasEditFaultState | null {
  assertSlackFakeFaultGate();
  const state = slackFakeState(integrationId);
  releaseSlackFakeCanvasEditHold(state);
  if (fault === null) {
    state.canvasEditFault = null;
  } else if (fault.mode === "lose_response") {
    if (!Number.isInteger(fault.remaining) || fault.remaining < 1) {
      throw new Error("Slack fake lost responses must be a positive integer");
    }
    state.canvasEditFault = { mode: "lose_response", remaining: fault.remaining, lost: 0 };
  } else {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    state.canvasEditFault = {
      mode: "hold",
      waiting: 0,
      released: promise,
      release: () => {
        resolve(undefined);
      },
    };
  }
  return inspectEnvGatedSlackFakeCanvasEditFault(integrationId);
}

/** The binding's current fake `canvases.edit` fault, or `null`. */
export function inspectEnvGatedSlackFakeCanvasEditFault(
  integrationId: string,
): EnvGatedSlackFakeCanvasEditFaultState | null {
  const fault = slackFakeState(integrationId).canvasEditFault;
  if (!fault) return null;
  return fault.mode === "hold"
    ? { mode: "hold", remaining: 0, lost: 0, waiting: fault.waiting }
    : { mode: "lose_response", remaining: fault.remaining, lost: fault.lost, waiting: 0 };
}

/**
 * The fake Canvas as a person would read it in Slack: title and visible block
 * text, with the binding's total fake call counts.
 */
export function readEnvGatedSlackFakeCanvas(
  integrationId: string,
  canvasId: string,
): { title: string; blocks: string[]; edits: number; calls: SlackFakeCounts } {
  const state = slackFakeState(integrationId);
  const canvas = state.canvases.get(canvasId);
  if (!canvas) throw new Error("E2E Slack Canvas not found");
  return {
    title: canvas.title,
    blocks: canvas.blocks.map((block) => slackFakeMarkdownVisible(block.markdown)),
    edits: canvas.edits,
    calls: { ...state.counts },
  };
}

export type EnvGatedSlackFakeCanvasHumanEdit =
  | Readonly<{ operation: "rename"; title: string }>
  | Readonly<{ operation: "replace_matching_block"; containsText: string; markdown: string }>
  | Readonly<{ operation: "insert_at_end"; markdown: string }>
  | Readonly<{ operation: "insert_html_at_end"; html: string }>;

/** Model a person editing the remote Canvas without counting an unc API call. */
export function applyEnvGatedSlackFakeCanvasHumanEdit(
  integrationId: string,
  canvasId: string,
  edit: EnvGatedSlackFakeCanvasHumanEdit,
): void {
  const canvas = slackFakeState(integrationId).canvases.get(canvasId);
  if (!canvas) throw new Error("E2E Slack Canvas not found");
  if (edit.operation === "rename") {
    canvas.title = edit.title;
    return;
  }
  if (edit.operation === "insert_at_end") {
    canvas.blocks.push(slackFakeNewCanvasBlock(canvas, edit.markdown));
    return;
  }
  if (edit.operation === "insert_html_at_end") {
    canvas.blocks.push({ ...slackFakeNewCanvasBlock(canvas, ""), rawHtml: edit.html });
    return;
  }
  const blockIndex = canvas.blocks.findIndex((block) =>
    slackFakeMarkdownVisible(block.markdown).includes(edit.containsText),
  );
  const block = canvas.blocks[blockIndex];
  if (!block) throw new Error("E2E Slack Canvas block not found");
  canvas.blocks[blockIndex] = { id: block.id, markdown: edit.markdown };
}

/**
 * Sanitized inspection except for canvas access principals, whose kind and id
 * are the assertion target for channel-versus-DM grants. No other request
 * bodies, tokens, secrets, or remote ids leave the in-process fake.
 */
export function inspectEnvGatedSlackFake(integrationId: string): SanitizedSlackFakeState {
  const state = slackFakeState(integrationId);
  const total = { ...state.counts };
  const baseline = { ...state.baseline };
  return {
    scenario: state.scenario,
    baseline,
    total,
    delta: Object.fromEntries(
      slackFakeOperationEnum.map((name) => [name, total[name] - baseline[name]]),
    ) as SlackFakeCounts,
    postedMessages: state.postSequence,
    canvases: state.canvases.size,
    canvasAccessCalls: state.canvasAccessCalls.map((call) => ({
      operation: call.operation,
      principal: { ...call.principal },
    })),
  };
}

/** The messages posted in one thread, oldest first, with their Work Object when they have one. */
export function inspectEnvGatedSlackThread(
  integrationId: string,
  thread: { channel: string; ts: string },
): (EnvGatedSlackFakePost & { entities: JsonValue | null })[] {
  const state = slackFakeState(integrationId);
  return [...state.posts.values()]
    .filter((post) => post.channel === thread.channel && post.threadTs === thread.ts)
    .map((post) => {
      const card = state.workObjectCards.get(`${post.channel}:${post.ts}`);
      return { ...post, entities: card && !card.deleted ? jsonCopy(card.entities) : null };
    });
}

/** Work Object cards and details-panel answers, for e2e assertions on Result cards. */
export function inspectEnvGatedSlackWorkObjects(
  integrationId: string,
): EnvGatedSlackFakeWorkObjects {
  const state = slackFakeState(integrationId);
  return {
    cards: [...state.workObjectCards.values()].map((card) => ({
      ...card,
      entities: jsonCopy(card.entities),
    })),
    presentedDetails: state.presentedDetails.map((details) => ({
      ...details,
      metadata: details.metadata === null ? null : jsonCopy(details.metadata),
      error: details.error === null ? null : jsonCopy(details.error),
    })),
  };
}

/** Explicit remote membership for one synthetic workspace/channel; no permission bypass. */
export function setEnvGatedSlackChannelMembers(
  integrationId: string,
  channel: string,
  members: string[],
) {
  assertSlackFakeFaultGate();
  slackFakeState(integrationId).channelMembers.set(channel, [...members]);
}

/** Fixture transport controls stay inside the same two-key fake boundary. */
export function controlEnvGatedSlackResultCreate(
  integrationId: string,
  channel: string,
  threadTs: string | null,
) {
  assertSlackFakeFaultGate();
  slackFakeState(integrationId).resultCreateFault = { channel, threadTs, remaining: 1, lost: 0 };
}

/** Arm before enqueue, then bind only the exact task-channel root proven by the fixture's reader. */
export function controlEnvGatedSlackRootPostFault(
  integrationId: string,
  target: string,
  input?: Omit<SlackFakeRootPostFault, "marker"> | null,
) {
  assertSlackFakeFaultGate();
  const state = slackFakeState(integrationId);
  const previous = state.rootPostFaults.get(target);
  if (input !== undefined) {
    if (previous?.marker) controlEnvGatedSlackPostFault(integrationId, previous.marker, null);
    if (input === null) state.rootPostFaults.delete(target);
    else state.rootPostFaults.set(target, { ...input, marker: null });
  }
  const fault = state.rootPostFaults.get(target);
  return {
    armed: fault
      ? { mode: fault.mode, channel: fault.channel, readScope: fault.readScope ?? "all" }
      : null,
    marker: fault?.marker ?? null,
    ...(fault?.marker
      ? controlEnvGatedSlackPostFault(integrationId, fault.marker)
      : { fault: null, posts: [] }),
  };
}

/** Targets one immutable outbox marker. */
export function controlEnvGatedSlackPostFault(
  integrationId: string,
  marker: string,
  mode?: "hold_response" | "lose_response" | null,
) {
  assertSlackFakeFaultGate();
  const state = slackFakeState(integrationId);
  if (mode !== undefined) {
    state.postFaults.get(marker)?.release();
    if (mode === null) state.postFaults.delete(marker);
    else {
      const released = Promise.withResolvers<undefined>();
      state.postFaults.set(marker, {
        mode,
        remaining: 1,
        waiting: 0,
        readWaiting: 0,
        lost: 0,
        released: released.promise,
        release: () => {
          released.resolve(undefined);
        },
      });
    }
  }
  const fault = state.postFaults.get(marker);
  const posts = [...state.posts.values()].filter((post) => {
    const metadata = post.metadata;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
    const payload = metadata.event_payload;
    return (
      payload && typeof payload === "object" && !Array.isArray(payload) && payload.marker === marker
    );
  });
  return {
    fault: fault
      ? {
          mode: fault.mode,
          waiting: fault.waiting,
          readWaiting: fault.readWaiting,
          remaining: fault.remaining,
          lost: fault.lost,
        }
      : null,
    posts: posts.map((post) => ({ ts: post.ts, channel: post.channel, threadTs: post.threadTs })),
  };
}

export function inspectEnvGatedSlackCoreTransport(integrationId: string) {
  assertSlackFakeFaultGate();
  const state = slackFakeState(integrationId);
  return {
    posts: [...state.posts.values()].map((post) => ({ ...post })),
    reactions: state.reactions.map((reaction) => ({ ...reaction })),
    openedViews: state.openedViews.map((entry) => ({ ...entry, view: jsonCopy(entry.view) })),
    resultCreateFault: state.resultCreateFault ? { ...state.resultCreateFault } : null,
    interactionFeedback: state.interactionFeedback.map((entry) => ({ ...entry })),
  };
}

function jsonCopy(value: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function capstoneBackfillMessages(): SlackMessage[] {
  return [
    {
      user: "U_E2E_HUMAN",
      ts: "1700000000.000100",
      text: "Capstone thread root",
      client_msg_id: "e2e-capstone-root",
    },
    {
      user: "U_E2E_HUMAN",
      ts: "1700000000.000200",
      thread_ts: "1700000000.000100",
      text: "Earlier capstone context",
      client_msg_id: "e2e-capstone-context",
    },
  ];
}

/**
 * Runtime fake for a separately-built Playwright server. This lives in the
 * production module because `vi.mock` cannot cross that process boundary, but
 * the two-key gate makes it unreachable in an ordinary deployment: the
 * explicit switch is insufficient without Vitest or an e2e server's
 * `E2E_DB` sentinel.
 */
/**
 * A binding Slack has told us is gone (`app_uninstalled` / `tokens_revoked`)
 * refuses to build a client at all.
 *
 * The whole point of storing `disabledAt` is to fail BEFORE the API call: Slack
 * has already given us a permanent uninstall/revocation signal, so retrying the
 * dead binding cannot recover. Preserve the exact permanent reason at this one
 * choke point so callers can distinguish it from network/rate-limit failures.
 *
 * Cleared only by credential rotation
 * (`directory.rotateIntegrationCredentials`), after a fresh token has been
 * proven via `auth.test`.
 */
export function assertSlackBindingEnabled(integration: SlackWorkspaceRow): void {
  if (integration.disabledAt != null) {
    const code =
      integration.disabledReason === "revoked"
        ? "tokens_revoked"
        : integration.disabledReason === "disconnected"
          ? "integration_disabled"
          : integration.disabledReason === "project_deleted"
            ? "project_deleted"
            : "app_uninstalled";
    throw new SlackApiError("binding", code);
  }
}

function fakeSlackAuthTest(identity: {
  externalWorkspaceId: string;
  botUserId: string;
}): SlackAuthTest {
  return {
    user_id: identity.botUserId,
    bot_id: `B-${identity.botUserId}`,
    team_id: identity.externalWorkspaceId,
    team: `Workspace ${identity.externalWorkspaceId}`,
    is_enterprise_install: false,
  };
}

/** Auth checks have workspace context before an installation row exists. */
export function createSlackAuthTestClient(
  options: SlackClientOptions,
  identity: { externalWorkspaceId: string; botUserId?: string },
): Pick<SlackClient, "authTest"> {
  if (process.env[SLACK_FAKE_ENV] !== "1" || !e2eFixturesEnabled()) {
    return createSlackClient(options);
  }
  return {
    authTest: async (attempt) => {
      await attempt?.beforeAttempt?.();
      return fakeSlackAuthTest({
        externalWorkspaceId: identity.externalWorkspaceId,
        botUserId: identity.botUserId ?? "U_FAKE_BOT",
      });
    },
  };
}

/** A lost root response can hold its marker read-back until the owning test releases it. */
async function waitForFakeRootRead(
  state: SlackFakeState,
  channel: string,
  rootTs?: string,
  reconcileRequest = false,
) {
  for (const root of state.rootPostFaults.values()) {
    if (
      root.channel !== channel ||
      !root.marker ||
      (root.readScope === "reconcile" && !reconcileRequest)
    )
      continue;
    const fault = state.postFaults.get(root.marker);
    if (fault?.mode !== "lose_response" || fault.lost === 0) continue;
    if (
      rootTs &&
      ![...state.posts.values()].some((post) => {
        const metadata = post.metadata;
        const payload =
          metadata && typeof metadata === "object" && !Array.isArray(metadata)
            ? metadata.event_payload
            : null;
        return (
          (post.ts === rootTs || (root.readScope === "reconcile" && post.threadTs === rootTs)) &&
          payload &&
          typeof payload === "object" &&
          !Array.isArray(payload) &&
          payload.marker === root.marker
        );
      })
    )
      continue;
    fault.readWaiting += 1;
    try {
      await fault.released;
    } finally {
      fault.readWaiting -= 1;
    }
  }
}

export function createEnvGatedSlackClient(
  integration: SlackWorkspaceRow,
  fakeStateId = integration.id,
): SlackClient {
  assertSlackBindingEnabled(integration);
  if (process.env[SLACK_FAKE_ENV] !== "1") {
    return createSlackClient({ token: integration.botToken });
  }
  if (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled()) {
    throw new Error(
      `${SLACK_FAKE_ENV} is only available under tests or an e2e server (E2E_DB=pglite|postgres)`,
    );
  }

  const state = slackFakeState(fakeStateId);

  return {
    authTest: async (attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "authTest");
        return Promise.resolve(fakeSlackAuthTest(integration));
      });
    },
    botsInfo: async (botId, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, () => {
        countSlackFakeCall(state, "botsInfo");
        return Promise.resolve({ id: botId });
      });
    },
    usersInfo: async (userId, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "usersInfo");
        return Promise.resolve({
          id: userId,
          team_id: integration.externalWorkspaceId,
          name: "fixture-reviewer",
          profile: { display_name: "Fixture reviewer" },
        });
      });
    },
    usersList: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "usersList");
        return Promise.resolve({ members: [], nextCursor: null });
      });
    },
    usergroupsList: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "usergroupsList");
        return Promise.resolve([]);
      });
    },
    conversationsList: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "conversationsList");
        return Promise.resolve({ channels: [], nextCursor: null });
      });
    },
    conversationsReplies: async ({ channel, ts, include_all_metadata, maxRetries }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "conversationsReplies");
        await waitForFakeRootRead(
          state,
          channel,
          ts,
          include_all_metadata === true && maxRetries === 0,
        );
        const configured = state.threads.get(`${channel}:${ts}`);
        return Promise.resolve({
          messages: [
            ...(configured?.map((message) => ({ ...message })) ??
              (state.scenario === "capstone-backfill" ? capstoneBackfillMessages() : [])),
            ...[...state.posts.values()]
              .filter(
                (post) => post.channel === channel && (post.threadTs === ts || post.ts === ts),
              )
              .map((post) => ({
                ts: post.ts,
                thread_ts: post.threadTs ?? undefined,
                text: post.text,
                user: integration.botUserId,
                bot_id: `B-${integration.botUserId}`,
                app_id: integration.appId ?? "A_E2E_FAKE",
                metadata: post.metadata,
              })),
          ],
          nextCursor: null,
        });
      });
    },
    conversationsMembers: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, () => {
        return Promise.resolve({
          members: [...(state.channelMembers.get(opts.channel) ?? [integration.botUserId])],
          nextCursor: null,
        });
      });
    },
    conversationsHistory: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        await waitForFakeRootRead(state, opts.channel);
        const messages: SlackMessage[] = [...state.posts.values()]
          .filter((post) => post.channel === opts.channel)
          .map((post) => ({
            ts: post.ts,
            text: post.text,
            thread_ts: post.threadTs ?? undefined,
            user: integration.botUserId,
            bot_id: `B-${integration.botUserId}`,
            app_id: integration.appId ?? "A_E2E_FAKE",
            metadata: post.metadata,
          }));
        return Promise.resolve({ messages, nextCursor: null });
      });
    },
    async conversationsRepliesMessage(opts, attempt) {
      const result = await this.conversationsReplies(
        {
          channel: opts.channel,
          ts: opts.ts,
          include_all_metadata: opts.include_all_metadata ?? true,
        },
        attempt,
      );
      return result.messages.find((message) => message.ts === (opts.messageTs ?? opts.ts)) ?? null;
    },
    filesInfo: async ({ file: fileId }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, () => {
        const file = state.humanFiles.get(fileId);
        if (!file) throw new SlackApiError("files.info", "file_not_found");
        file.infoReads += 1;
        return Promise.resolve({ ...file.metadata });
      });
    },
    downloadPrivateFile: async ({ url, maxBytes, declaredSize }) => {
      const file = [...state.humanFiles.values()].find(
        (candidate) => candidate.metadata.url_private_download === url,
      );
      if (!file) throw new SlackApiError("files.download", "file_not_found");
      const bytes = Buffer.from(file.fixture.text, "utf8");
      if (
        bytes.byteLength > maxBytes ||
        (declaredSize !== undefined && declaredSize !== bytes.byteLength)
      )
        throw new Error("Human file download exceeds its bound");
      file.downloads += 1;
      if (file.release) {
        file.waiting += 1;
        try {
          await file.released;
        } finally {
          file.waiting -= 1;
        }
      }
      return { bytes: Uint8Array.from(bytes), contentType: "text/plain" };
    },
    conversationsOpen: async ({ users }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "conversationsOpen");
        return Promise.resolve({ channelId: `D-${users}` });
      });
    },
    conversationsInfo: async ({ channel }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "conversationsInfo");
        // An ORDINARY INTERNAL channel is the resting state here. The E2E fake
        // exists so a scripted flow runs end to end, and a fake that reported
        // external sharing would make every unfurl in E2E refuse silently — the
        // exact failure this method is meant to detect, arriving as "the feature
        // does nothing" instead of as a test failure. Tests that care about the
        // Connect refusal script it on the unit fake (`tests/helpers/fake-slack.ts`).
        return Promise.resolve({
          id: channel,
          name: `channel-${channel}`,
          isPrivate: channel.startsWith("G"),
          isArchived: false,
          isIm: channel.startsWith("D"),
          isMpim: false,
          isExtShared: false,
          isPendingExtShared: false,
          isOrgShared: false,
          externallyShared: false,
        });
      });
    },
    assistantThreadsSetStatus: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "assistantThreadsSetStatus");
        return Promise.resolve();
      });
    },
    chatPostMessage: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        const metadata = opts.metadata;
        const payload =
          metadata && typeof metadata === "object" && !Array.isArray(metadata)
            ? metadata.event_payload
            : null;
        const postMarker =
          payload && typeof payload === "object" && !Array.isArray(payload) ? payload.marker : null;
        if (typeof postMarker === "string" && postMarker.length > 0) {
          for (const fault of state.rootPostFaults.values()) {
            if (
              fault.marker === null &&
              fault.channel === opts.channel &&
              (await fault.matches(postMarker))
            ) {
              fault.marker = postMarker;
              controlEnvGatedSlackPostFault(fakeStateId, postMarker, fault.mode);
              break;
            }
          }
        }
        countSlackFakeCall(state, "chatPostMessage");
        state.postSequence += 1;
        const ts = `1700000000.${String(state.postSequence).padStart(6, "0")}`;
        state.posts.set(`${opts.channel}:${ts}`, {
          channel: opts.channel,
          ts,
          threadTs: opts.thread_ts ?? null,
          text: opts.text,
          updates: 0,
          ...(opts.metadata ? { metadata: jsonCopy(opts.metadata) } : {}),
          ...(opts.blocks ? { blocks: jsonCopy(opts.blocks) } : {}),
        });
        for (const key of state.posts.keys()) {
          if (state.posts.size <= 200) break;
          state.posts.delete(key);
        }
        if (opts.entities) {
          state.workObjectCards.set(`${opts.channel}:${ts}`, {
            channel: opts.channel,
            ts,
            threadTs: opts.thread_ts ?? null,
            text: opts.text,
            entities: jsonCopy(opts.entities),
            updates: 0,
            deleted: false,
          });
          // Keep the last 200 cards. Map order is insertion order.
          for (const key of state.workObjectCards.keys()) {
            if (state.workObjectCards.size <= 200) break;
            state.workObjectCards.delete(key);
          }
        }
        const postFault =
          typeof postMarker === "string" ? state.postFaults.get(postMarker) : undefined;
        if (postFault && postFault.remaining > 0) {
          postFault.remaining -= 1;
          if (postFault.mode === "hold_response") {
            postFault.waiting += 1;
            try {
              await postFault.released;
            } finally {
              postFault.waiting -= 1;
            }
          } else {
            postFault.lost += 1;
            throw new SlackApiError("chat.postMessage", "timeout");
          }
        }
        const fault = state.resultCreateFault;
        if (
          fault &&
          fault.channel === opts.channel &&
          fault.threadTs === (opts.thread_ts ?? null) &&
          fault.remaining > 0 &&
          opts.entities
        ) {
          fault.remaining -= 1;
          fault.lost += 1;
          throw new SlackApiError("chat.postMessage", "timeout");
        }
        return Promise.resolve({
          ts,
          appId: integration.appId ?? "A_E2E_FAKE",
        });
      });
    },
    chatPostEphemeral: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "chatPostEphemeral");
        state.interactionFeedback.push({
          channel: opts.channel,
          user: opts.user,
          refused:
            opts.text ===
            "This action is no longer available, or you do not have permission. Reopen the latest control and try again.",
        });
        if (state.interactionFeedback.length > 100) state.interactionFeedback.shift();
        // Nothing to return, and nothing to record: an ephemeral leaves no
        // addressable message behind in Slack either.
        return Promise.resolve();
      });
    },
    chatDelete: async ({ channel, ts }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "chatDelete");
        state.posts.delete(`${channel}:${ts}`);
        const card = state.workObjectCards.get(`${channel}:${ts}`);
        if (card) card.deleted = true;
        return Promise.resolve();
      });
    },
    chatGetPermalink: async ({ channel, message_ts }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "chatGetPermalink");
        return Promise.resolve({
          permalink: `https://slack.test/archives/${channel}/p${message_ts.replace(".", "")}`,
        });
      });
    },
    chatUpdate: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "chatUpdate");
        const post = state.posts.get(`${opts.channel}:${opts.ts}`);
        if (post) {
          post.text = opts.text;
          post.updates += 1;
          if (opts.metadata) post.metadata = jsonCopy(opts.metadata);
          if (opts.blocks) post.blocks = jsonCopy(opts.blocks);
        }
        const card = state.workObjectCards.get(`${opts.channel}:${opts.ts}`);
        if (card && !card.deleted) {
          card.text = opts.text;
          card.updates += 1;
          // Slack's `chat.update` rule: no metadata keeps the old; any metadata
          // replaces it, so an update with event metadata and no entities
          // leaves the message with no Work Object.
          if (opts.metadata || opts.entities) card.entities = jsonCopy(opts.entities ?? []);
        }
        return Promise.resolve({});
      });
    },
    entityPresentDetails: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "entityPresentDetails");
        state.presentedDetails.push({
          triggerId: opts.trigger_id,
          metadata: opts.metadata ? jsonCopy(opts.metadata) : null,
          userAuthRequired: opts.user_auth_required === true,
          error: opts.error ? jsonCopy(opts.error) : null,
        });
        return Promise.resolve({});
      });
    },
    viewsOpen: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "viewsOpen");
        state.openedViews.push({ triggerId: opts.trigger_id, view: jsonCopy(opts.view) });
        if (state.openedViews.length > 100) state.openedViews.shift();
        return Promise.resolve();
      });
    },
    viewsPublish: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "viewsPublish");
        state.viewSequence += 1;
        return Promise.resolve({ hash: `fake-view-hash-${String(state.viewSequence)}` });
      });
    },
    postInteractionResponse: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "postInteractionResponse");
        return Promise.resolve();
      });
    },
    deleteInteractionResponse: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "deleteInteractionResponse");
        return Promise.resolve();
      });
    },
    filesGetUploadURLExternal: async ({ filename }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "filesGetUploadURLExternal");
        return Promise.resolve({
          uploadUrl: `https://uploads.slack.test/${encodeURIComponent(filename)}`,
          fileId: "F_FAKE",
        });
      });
    },
    uploadExternalFile: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "uploadExternalFile");
        return Promise.resolve();
      });
    },
    filesCompleteUploadExternal: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "filesCompleteUploadExternal");
        return Promise.resolve();
      });
    },
    canvasesCreate: async ({ title, document_content }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesCreate");
        if (state.canvasCreateFailure !== null) {
          return Promise.reject(new SlackApiError("canvases.create", state.canvasCreateFailure));
        }
        state.canvasSequence += 1;
        const canvasId = `F_E2E_${integration.id}_${String(state.canvasSequence)}`;
        // Slack decodes the create title's HTML entities twice before storing it.
        const canvas: SlackFakeCanvas = {
          title: decodeSlackEntities(decodeSlackEntities(title)),
          sectionSequence: 0,
          edits: 0,
          blocks: [],
        };
        canvas.blocks.push(
          ...document_content.markdown
            .split("\n\n")
            .map((markdown) => slackFakeNewCanvasBlock(canvas, markdown)),
        );
        state.canvases.set(canvasId, canvas);
        canvasEvidence(state, canvasId).creates += 1;
        return Promise.resolve({ canvasId });
      });
    },
    canvasesDelete: async ({ canvas_id }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesDelete");
        const evidence = canvasEvidence(state, canvas_id);
        evidence.deletes += 1;
        state.canvases.delete(canvas_id);
        evidence.grants.clear();
        return Promise.resolve();
      });
    },
    canvasesEdit: async ({ canvas_id, changes }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesEdit");
        canvasEvidence(state, canvas_id).edits += 1;
        await state.hooks.beforeCanvasEdit?.();
        const held = state.canvasEditFault;
        if (held?.mode === "hold") {
          held.waiting += 1;
          try {
            await held.released;
          } finally {
            held.waiting -= 1;
          }
        }
        const canvas = state.canvases.get(canvas_id);
        const change = changes[0];
        if (canvas) {
          canvas.edits += 1;
          // `rename` parses markdown: escapes are consumed, entities decoded once.
          if (change.operation === "rename") {
            canvas.title = decodeSlackEntities(
              change.title_content.markdown.replace(/\\(.)/g, "$1"),
            );
          } else if (change.operation === "replace") {
            if (change.section_id === undefined) {
              canvas.blocks = change.document_content.markdown
                .split("\n\n")
                .map((markdown) => slackFakeNewCanvasBlock(canvas, markdown));
            } else {
              const sectionId = change.section_id;
              const index = canvas.blocks.findIndex((block) => block.id === sectionId);
              if (index >= 0) {
                canvas.blocks[index] = {
                  id: sectionId,
                  markdown: change.document_content.markdown,
                };
              }
            }
          } else if (change.operation === "delete") {
            const index = canvas.blocks.findIndex((block) => block.id === change.section_id);
            if (index >= 0) canvas.blocks.splice(index, 1);
          } else if (change.operation === "insert_at_start") {
            canvas.blocks.unshift(
              slackFakeNewCanvasBlock(canvas, change.document_content.markdown),
            );
          } else if (change.operation === "insert_at_end") {
            canvas.blocks.push(slackFakeNewCanvasBlock(canvas, change.document_content.markdown));
          } else if ("section_id" in change) {
            const index = canvas.blocks.findIndex((block) => block.id === change.section_id);
            if (index >= 0) {
              canvas.blocks.splice(
                index + (change.operation === "insert_after" ? 1 : 0),
                0,
                slackFakeNewCanvasBlock(canvas, change.document_content.markdown),
              );
            }
          }
        }
        const lost = state.canvasEditFault;
        if (lost?.mode === "lose_response" && lost.remaining > 0) {
          lost.remaining -= 1;
          lost.lost += 1;
          throw new SlackApiError("canvases.edit", "timeout");
        }
        return Promise.resolve();
      });
    },
    canvasesSectionsLookup: async ({ canvas_id, criteria }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesSectionsLookup");
        const canvas = state.canvases.get(canvas_id);
        const text = criteria.contains_text;
        const sections =
          canvas?.blocks
            .filter(
              (block) =>
                text === undefined || slackFakeMarkdownVisible(block.markdown).includes(text),
            )
            .map((block) => ({ id: block.id })) ?? [];
        return Promise.resolve({ sections });
      });
    },
    canvasesAccessSet: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesAccessSet");
        state.canvasAccessCalls.push({
          operation: "set",
          principal:
            opts.channel_ids !== undefined
              ? { kind: "channel", id: opts.channel_ids[0] }
              : { kind: "user", id: opts.user_ids[0] },
        });
        const evidence = canvasEvidence(state, opts.canvas_id);
        const principal =
          opts.channel_ids !== undefined
            ? { kind: "channel" as const, id: opts.channel_ids[0] }
            : { kind: "user" as const, id: opts.user_ids[0] };
        evidence.accessCalls.push({ operation: "set", principal, accessLevel: opts.access_level });
        evidence.grants.set(`${principal.kind}:${principal.id}`, {
          principal,
          accessLevel: opts.access_level,
        });
        return Promise.resolve();
      });
    },
    canvasesAccessDelete: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesAccessDelete");
        state.canvasAccessCalls.push({
          operation: "delete",
          principal:
            opts.channel_ids !== undefined
              ? { kind: "channel", id: opts.channel_ids[0] }
              : { kind: "user", id: opts.user_ids[0] },
        });
        const evidence = canvasEvidence(state, opts.canvas_id);
        const principal =
          opts.channel_ids !== undefined
            ? { kind: "channel" as const, id: opts.channel_ids[0] }
            : { kind: "user" as const, id: opts.user_ids[0] };
        evidence.accessCalls.push({ operation: "delete", principal, accessLevel: null });
        evidence.grants.delete(`${principal.kind}:${principal.id}`);
        return Promise.resolve();
      });
    },
    filesInfoCanvas: async ({ file }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "filesInfoCanvas");
        canvasEvidence(state, file).infoReads += 1;
        const canvas = state.canvases.get(file);
        if (!canvas) return Promise.reject(new SlackApiError("files.info", "file_not_found"));
        if (canvas.humanFixture) {
          const fixture = canvas.humanFixture;
          if (
            fixture.workspaceId !== integration.externalWorkspaceId ||
            fixture.botUserId !== integration.botUserId
          )
            throw new SlackApiError("files.info", "file_not_found");
          return {
            id: file,
            filetype: "quip",
            mimetype: "application/vnd.slack-docs",
            title: canvas.title,
            user: fixture.requesterExternalUserId,
            canvasCreatorId: fixture.requesterExternalUserId,
            permalink: `https://slack.com/docs/${fixture.workspaceId}/${file}`,
            channels: [],
            groups: [],
            ims: [],
            shareConversationIds: [],
            hasMoreShares: false,
            usersWithFileAccess: [
              { userId: fixture.requesterExternalUserId, access: "owner" },
              { userId: fixture.botUserId, access: "write" },
            ],
            access: "write",
            editable: true,
          };
        }
        return Promise.resolve({
          id: file,
          filetype: "quip",
          mimetype: "application/vnd.slack-docs",
          title: canvas.title,
          user: integration.botUserId,
          canvasCreatorId: integration.botUserId,
          permalink: `https://slack.test/docs/${integration.externalWorkspaceId}/${file}`,
          channels: [],
          groups: [],
          ims: [],
          shareConversationIds: [],
          hasMoreShares: false,
          usersWithFileAccess: [{ userId: integration.botUserId, access: "write" }],
          access: "owner",
          editable: true,
        });
      });
    },
    canvasesDownloadHtml: async ({ canvas_id }, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "canvasesDownloadHtml");
        canvasEvidence(state, canvas_id).reads += 1;
        await state.hooks.beforeCanvasDownload?.();
        if (state.canvasDownloadDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.canvasDownloadDelayMs));
        }
        const canvas = state.canvases.get(canvas_id);
        return {
          html: `<!doctype html><html><body>${
            canvas?.blocks
              .map(
                (block) =>
                  `<p id="${block.id}">${
                    block.rawHtml ??
                    slackFakeHtmlEscape(slackFakeMarkdownVisible(block.markdown)).replace(
                      /\n/g,
                      "<br>",
                    )
                  }</p>`,
              )
              .join("") ?? ""
          }</body></html>`,
          title: canvas?.title ?? "Untitled",
        };
      });
    },
    reactionsAdd: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "reactionsAdd");
        state.reactions.push({
          action: "add",
          channel: opts.channel,
          timestamp: opts.timestamp,
          name: opts.name,
        });
        return Promise.resolve();
      });
    },
    chatUnfurl: async (_opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "chatUnfurl");
        return Promise.resolve({ unfurled: true });
      });
    },
    reactionsRemove: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "reactionsRemove");
        state.reactions.push({
          action: "remove",
          channel: opts.channel,
          timestamp: opts.timestamp,
          name: opts.name,
        });
        return Promise.resolve();
      });
    },
    authRevoke: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      return dispatchFetch(attempt, async () => {
        countSlackFakeCall(state, "authRevoke");
        return Promise.resolve({ revoked: opts?.test !== true });
      });
    },
  };
}

/**
 * Teardown-only client builder that skips `assertSlackBindingEnabled`'s
 * outbound guard, deliberately. Every other factory in this module refuses
 * to build a client for a disabled binding — a disabled binding must never
 * post to Slack again. Revocation is the one exception: deletion teardown
 * (`revokeSlackBindingToken`, `terminal.ts`) calls this STRICTLY AFTER
 * `disableSlackBinding` has already stamped `disabledAt`, precisely so the
 * token being revoked here is never reachable through the normal guarded
 * path in the interim. Revoking is what turns "unc stopped using this
 * token" into "this token stopped working" — the actual teardown goal — and
 * that requires making exactly this one call on an otherwise-disabled
 * binding. Still respects `UNC_SLACK_FAKE` so the e2e gate never makes a
 * live network call.
 */
export function createSlackTeardownRevokeClient(
  integration: SlackWorkspaceRow,
): Pick<SlackClient, "authRevoke"> {
  if (process.env[SLACK_FAKE_ENV] !== "1") {
    return createSlackClient({ token: integration.botToken });
  }
  if (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled()) {
    throw new Error(
      `${SLACK_FAKE_ENV} is only available under tests or an e2e server (E2E_DB=pglite|postgres)`,
    );
  }
  const state = slackFakeState(integration.id);
  return {
    authRevoke: async (opts, attempt) => {
      await attempt?.beforeAttempt?.();
      countSlackFakeCall(state, "authRevoke");
      return Promise.resolve({ revoked: opts?.test !== true });
    },
  };
}

export const defaultSlackClientFactory: SlackClientFactory = (integration) => {
  assertSlackBindingEnabled(integration);
  if (process.env[SLACK_FAKE_ENV] === "1") {
    registerEnvGatedSlackFakeBinding(integration.id, integration.accountIntegrationId);
    return createEnvGatedSlackClient(integration, integration.accountIntegrationId);
  }
  return createSlackClient({
    token: integration.botToken,
    onAppId: async (appId) => {
      if (integration.appId != null) return;
      await recordSlackAppId(
        getDb(),
        {
          accountIntegrationId: integration.accountIntegrationId,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
        appId,
      );
    },
  });
};

// Provider defaults capture this binding during module evaluation. A function
// declaration is initialized before the static provider graph evaluates.
export function defaultAccountSlackClientFactory(
  integration: SlackAccountIntegrationRow,
  outbox?: SlackOutboxDiagnosticContext,
): SlackClient {
  assertSlackBindingEnabled(integration);
  if (process.env[SLACK_FAKE_ENV] === "1") return createEnvGatedSlackClient(integration);
  return createSlackClient({
    token: integration.botToken,
    outbox,
    onAppId: async (appId) => {
      if (integration.appId != null) return;
      await recordSlackAppId(
        getDb(),
        {
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
        appId,
      );
    },
  });
}
