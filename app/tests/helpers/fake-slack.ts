import { isJsonObject, type JsonValue, type JsonObject } from "@/lib/json-value";
import type {
  SlackAttemptOptions,
  SlackAuthTest,
  SlackCanvasFileInfo,
  SlackCanvasSection,
  SlackClient,
  SlackConversationInfo,
  SlackMessage,
  SlackMessageMetadata,
  SlackUser,
  SlackWorkObjectEntity,
  SlackUsergroup,
} from "@/server/integrations/slack/client";
import {
  SlackApiError,
  isSlackResponseUrl,
  isSlackUnfurlNothingToDoCode,
  slackMessageMetadataParam,
} from "@/server/integrations/slack/client";
import { SLACK_MESSAGE_METADATA_MAX_BYTES } from "@/server/integrations/slack/block-text";

export interface FakeSlackCall {
  method: string;
  args: JsonValue | null;
}

export type FakeSlackWriteOutcome =
  | { kind: "success" }
  | { kind: "error"; code: string; status?: number; retryAfterMs?: number }
  | { kind: "http_error"; status: number; retryAfterMs?: number }
  | { kind: "applied_then_timeout" };

export interface FakeSlackOptions {
  history?: Record<string, SlackMessage[] | SlackMessage[][]>;
  members?: Record<string, string[] | string[][]>;
  files?: Record<string, JsonObject | string>;
  allocationOutcomes?: FakeSlackWriteOutcome[];
  uploadOutcomes?: FakeSlackWriteOutcome[];
  completeOutcomes?: FakeSlackWriteOutcome[];
  filesInfoOutcomes?: FakeSlackWriteOutcome[];
  authTest?: Partial<SlackAuthTest>;
  bots?: Record<string, { id: string; user_id?: string }>;
  /** Make `auth.revoke` fail with this Slack error code. */
  authRevokeError?: string;
  /** Users resolvable by `users.info`, keyed by id. */
  users?: Record<string, SlackUser>;
  /**
   * Pages returned by `users.list`. Deliberately SEPARATE from `users` so a test
   * can model Enterprise Grid / Slack Connect honestly: a foreign-workspace user
   * is absent from every `users.list` page while still resolving via `users.info`.
   */
  listPages?: SlackUser[][];
  usergroups?: SlackUsergroup[];
  /**
   * Thread messages returned by `conversations.replies`, keyed `channel:ts`.
   * A nested array is served one PAGE per entry, so a test can exercise reply
   * pagination and the participant caps.
   */
  replies?: Record<string, SlackMessage[] | SlackMessage[][]>;
  /** Ids for which `users.info` should throw `user_not_found`. */
  unknownUsers?: string[];
  /**
   * Make `views.open` fail with this Slack error code. The real failure this
   * models is `expired_trigger_id`: the human waited, or the callback was slow,
   * and the modal can no longer be opened — which must become a message to that
   * person rather than silence.
   */
  viewsOpenError?: string;
  /** Make `views.publish` fail with this Slack error code, such as `hash_conflict`. */
  viewsPublishError?: string;
  /** Make every response URL post fail with this error code, as an expired URL does. */
  responseUrlError?: string;
  /**
   * Make `chat.postMessage` fail with this Slack error code. Used to drive the
   * post-fails-after-delivery arm, where the claim must survive so the record
   * can still be completed later.
   */
  postMessageError?: string;
  /** Per-call outcomes for `chat.postMessage`; exhausted queues fall back to normal behavior. */
  postOutcomes?: FakeSlackWriteOutcome[];
  /** Per-call `response_metadata.warnings` echoed by an accepted `chat.postMessage`. */
  postWarnings?: string[][];
  /** Per-call `response_metadata.warnings` echoed by an accepted `chat.update`. */
  updateWarnings?: string[][];
  /** `response_metadata.warnings` echoed by every accepted `entity.presentDetails`. */
  presentDetailsWarnings?: string[];
  /** Park after Slack applies a post, before its response reaches the worker. */
  afterPostMessage?: (receipt: { channel: string; ts: string }) => Promise<void>;
  postEphemeralError?: string;
  /** Make `assistant.threads.setStatus` fail with this Slack error code. */
  setStatusError?: string;
  /**
   * Make `chat.getPermalink` fail with this Slack error code.
   *
   * The permalink is decoration on a message that already carries its meaning,
   * so every caller must degrade to the link-less text rather than failing the
   * operation that wanted the link. This is the seam that proves it.
   */
  getPermalinkError?: string;
  /** Per-message permalink failures, keyed by `<channel>:<message_ts>`. */
  getPermalinkErrors?: Record<string, string>;
  /** Make `chat.update` fail with this Slack error code. */
  updateError?: string;
  /** Per-call outcomes for `chat.update`; exhausted queues fall back to normal behavior. */
  updateOutcomes?: FakeSlackWriteOutcome[];
  /** Make `chat.delete` fail with this Slack error code. */
  deleteError?: string;
  /** Per-call outcomes for `chat.delete`; exhausted queues fall back to normal behavior. */
  deleteOutcomes?: FakeSlackWriteOutcome[];
  /** Make `entity.presentDetails` fail with this Slack error code. */
  presentDetailsError?: string;
  /**
   * Conversations resolvable by `conversations.info`, keyed by channel id.
   *
   * Partial: anything omitted falls back to an ordinary internal channel, which
   * is what the vast majority of tests want and none of them should have to
   * spell out. Script `{ isExtShared: true }` to model a Slack Connect channel.
   */
  conversations?: Record<string, Partial<SlackConversationInfo>>;
  /** Cursor-paginated discovery results, independent of conversations.info. */
  conversationListPages?: { id: string; name: string; isMember: boolean }[][];
  conversationsListError?: string;
  /**
   * Make `conversations.info` fail with this Slack error code.
   *
   * `missing_scope` is the one that matters and it is not hypothetical: this app
   * holds `channels:read`/`groups:read` and NOT `im:read`, so a DM genuinely
   * answers that way. A caller asking "is it safe to disclose here" has to treat
   * an unobtainable answer as no, and this is the seam that proves it does.
   */
  conversationsInfoError?: string;
  /** Per-channel `conversations.info` failures, keyed by channel id. */
  conversationsInfoErrors?: Record<string, string>;
  /** Make `chat.unfurl` fail with this Slack error code. */
  unfurlError?: string;
  /** Canvas method failures used by mirror capability/recovery tests. */
  canvasCreateError?: string;
  canvasDeleteError?: string;
  canvasEditError?: string;
  canvasLookupError?: string;
  canvasAccessSetError?: string;
  canvasAccessDeleteError?: string;
  canvasId?: string;
  /**
   * What `canvases.sections.lookup` answers. A container entry carries the
   * `childSectionIds` the reader matches a `<table>` or `<blockquote>` on.
   */
  canvasSections?: SlackCanvasSection[];
  canvasHtml?: string;
  canvasTitle?: string;
  /**
   * Per-Canvas `files.info` answers for `filesInfoCanvas`, keyed by file id.
   * A string value is a Slack error code the call rejects with, such as
   * `file_deleted` or `not_allowed`. An id absent from the map answers
   * `file_not_found`, which is what Slack returns for a bogus id. Build entries
   * with `fakeCanvasFileInfo` or `fakeNonCanvasFileInfo`.
   */
  canvasFiles?: Record<string, FakeSlackCanvasFileInfo | string>;
  /**
   * Per-Canvas content for `canvases.sections.lookup` and `canvases.download`,
   * keyed by canvas id. Fields left out fall back to `canvasSections`,
   * `canvasHtml` and `canvasTitle`, so two imported Canvases can differ.
   */
  canvasContents?: Record<string, FakeSlackCanvasContent>;
  /** Pause `files.info` before its answer, the gate a race test parks a sweep on. */
  onCanvasFilesInfo?: (file: string) => Promise<void>;
  /** Runs after a reaction call applies. */
  afterReaction?: (call: {
    method: "add" | "remove";
    channel: string;
    timestamp: string;
    name: string;
  }) => Promise<void>;
  afterSetStatus?: (call: {
    channel_id: string;
    thread_ts: string;
    status: string;
  }) => Promise<void>;
  /** Script reaction failures in call order; undefined entries succeed and `rate_limited` is an HTTP 429. */
  reactionsAddErrors?: (string | undefined)[];
  reactionsRemoveErrors?: (string | undefined)[];
  /**
   * Record every `chat.postMessage` into an in-memory thread that
   * `conversations.replies` then serves, and let `chat.update` MUTATE it.
   *
   * OPT-IN, so no existing test changes behaviour: without it `replies` keeps
   * serving only the scripted map. W11's summary card needs it because the card
   * is spent by rewriting it buttonless, and the whole point of the re-read
   * before crossing is that it observes that rewrite — a scripted, frozen
   * thread could not tell a live card from a spent one, which is the single
   * property that makes *Cancel* binding.
   *
   * Scripted `replies` still win for any key they define.
   */
  trackPostedMessages?: boolean;
  /** Seconds component assigned to generated message timestamps. */
  postedMessageEpochSeconds?: number;
  /** Omit metadata from `conversations.replies`, including metadata stored on tracked posts. */
  stripReplyMetadata?: boolean;
  /** Pause `chat.postMessage` before its scripted outcome is applied. */
  onPost?: (args: JsonValue | null) => Promise<void>;
  /** Pause `chat.update` before its scripted outcome is applied. */
  onUpdate?: (args: JsonValue | null) => Promise<void>;
  /** Pause `chat.delete` before its scripted outcome is applied. */
  onDelete?: (args: JsonValue | null) => Promise<void>;
  /**
   * Run before `chat.postMessage` resolves — the seam a race test uses to make a
   * competing call land while this one is genuinely mid-flight, rather than
   * asserting a race it merely arranged in advance.
   */
  onPostMessage?: (args: JsonValue | null) => Promise<void>;
  /**
   * Authenticated file bodies returned by `downloadPrivateFile`, keyed by the
   * exact Slack `url_private_download`. An Error value makes that URL fail.
   */
  privateFiles?: Record<string, { bytes: Uint8Array; contentType?: string } | Error>;
  /** Pause a private download while a test releases a deterministic gate. */
  onDownloadPrivateFile?: (args: {
    url: string;
    maxBytes: number;
    declaredSize?: number;
  }) => Promise<void>;
}

/** The parsed `files.info` answer the fake serves. */
export type FakeSlackCanvasFileInfo = SlackCanvasFileInfo;

export interface FakeSlackCanvasContent {
  sections?: SlackCanvasSection[];
  html?: string;
  title?: string;
  /** Make `canvases.sections.lookup` for this Canvas fail with this code. */
  lookupError?: string;
  /** Make `canvases.download` for this Canvas fail with this code. */
  downloadError?: string;
}

/** Team domain and id the fake Canvas permalinks use, matching `authTest`'s default team. */
export const FAKE_CANVAS_TEAM_DOMAIN = "unc-test.slack.com";

/**
 * The Work Object status label a Result card write sent
 * (`entities[0].entity_payload.fields.status.value`), or null.
 */
export function resultCardStatusOf(call: FakeSlackCall | undefined): string | null {
  let value: JsonValue | undefined = call?.args ?? undefined;
  for (const key of ["entities", 0, "entity_payload", "fields", "status", "value"] as const) {
    if (typeof key === "number") value = Array.isArray(value) ? value[key] : undefined;
    else value = value !== undefined && isJsonObject(value) ? value[key] : undefined;
  }
  return typeof value === "string" ? value : null;
}

/** The permalink Slack gives a Canvas: `https://<domain>/docs/<team>/<file>`. */
export function fakeCanvasPermalink(
  canvasId: string,
  teamId = "T1",
  domain = FAKE_CANVAS_TEAM_DOMAIN,
): string {
  return `https://${domain}/docs/${teamId}/${canvasId}`;
}

/**
 * A human-created Canvas as `files.info` reports it, from the live probe of
 * 2026-09-30. The owner is `ownerUserId` and is always listed in
 * `usersWithFileAccess` with write access, as Slack does. Nothing is shared
 * into any conversation. The bot holds `botAccess`, which defaults to `write`
 * because a Canvas a human made is never owned by the bot.
 */
export function fakeCanvasFileInfo(
  canvasId: string,
  overrides: Partial<FakeSlackCanvasFileInfo> & {
    ownerUserId?: string;
    teamId?: string;
    botAccess?: string | null;
  } = {},
): FakeSlackCanvasFileInfo {
  const { ownerUserId, teamId, botAccess, ...rest } = overrides;
  const owner = ownerUserId ?? "U_CANVAS_OWNER";
  return {
    id: canvasId,
    filetype: "quip",
    mimetype: "application/vnd.slack-docs",
    title: `Canvas ${canvasId}`,
    user: owner,
    canvasCreatorId: owner,
    permalink: fakeCanvasPermalink(canvasId, teamId),
    channels: [],
    groups: [],
    ims: [],
    shareConversationIds: [],
    hasMoreShares: false,
    usersWithFileAccess: [{ userId: owner, access: "write" }],
    access: botAccess === undefined ? "write" : botAccess,
    editable: true,
    ...rest,
  };
}

/** A plain uploaded file: `files.info` answers, but it is no Canvas. */
export function fakeNonCanvasFileInfo(
  fileId: string,
  overrides: Partial<FakeSlackCanvasFileInfo> = {},
): FakeSlackCanvasFileInfo {
  return fakeCanvasFileInfo(fileId, {
    filetype: "pdf",
    mimetype: "application/pdf",
    title: "report.pdf",
    permalink: `https://${FAKE_CANVAS_TEAM_DOMAIN}/files/U_CANVAS_OWNER/${fileId}/report.pdf`,
    ...overrides,
  });
}

export interface FakeSlackClient extends SlackClient {
  reactions: Map<string, Set<string>>;
  composerStatuses: Map<string, string>;
  calls: FakeSlackCall[];
  callsTo(method: string): FakeSlackCall[];
  /** Mutate a user in place (e.g. flip `deleted` between two resolutions). */
  setUser(user: SlackUser): void;
  /** Replace a Canvas's `files.info` answer, or its error code, between sweeps. */
  setCanvasFile(fileId: string, info: FakeSlackCanvasFileInfo | string | undefined): void;
  /** Model a person editing a Canvas in Slack: replace its served content. */
  setCanvasContent(canvasId: string, content: FakeSlackCanvasContent | undefined): void;
}

function jsonCopy(value: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * The blocks Slack stores for a write. A post or update sent without blocks is
 * stored with one `rich_text` block built from non-empty text (live,
 * 2026-10-01), and with none for empty text (live, 2026-12-03).
 */
function storedBlocks(opts: { text: string; blocks?: JsonValue[] }): JsonValue[] {
  if (opts.blocks && opts.blocks.length > 0) return opts.blocks;
  if (opts.text === "") return [];
  return [
    {
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: [{ type: "text", text: opts.text }] }],
    },
  ];
}

/**
 * The single `metadata` object Slack stores for a post or update: event
 * metadata and Work Object `entities` share it, as the real client's form value
 * sends them. An empty result means none. Above Slack's byte cap the metadata
 * is ignored, with the warnings Slack returns (live, 2026-12-04).
 */
function sentMetadata(opts: {
  metadata?: SlackMessageMetadata;
  entities?: SlackWorkObjectEntity[];
}): { metadata?: JsonValue; oversized?: string[] } {
  const param = slackMessageMetadataParam(opts.metadata, opts.entities);
  if (param === undefined) return {};
  const bytes = Buffer.byteLength(param, "utf8");
  if (bytes > SLACK_MESSAGE_METADATA_MAX_BYTES) {
    return {
      oversized: [
        "metadata_too_large",
        `[WARN] The size of the message's metadata is ${String(bytes)} bytes. The total size of a message's metadata should not exceed ${String(SLACK_MESSAGE_METADATA_MAX_BYTES)} bytes. The message metadata will be ignored as a result.`,
      ],
    };
  }
  const merged = JSON.parse(param) as JsonValue;
  return isJsonObject(merged) && Object.keys(merged).length > 0 ? { metadata: merged } : {};
}

/** Slack message timestamps remain unique across fake client instances and retries. */
let fakeTsSeq = 0;
let fakeFileSeq = 0;

/** Scriptable `SlackClient` — every test in this wave runs against this, never the network. */
export function createFakeSlackClient(options: FakeSlackOptions = {}): FakeSlackClient {
  const calls: FakeSlackCall[] = [];
  const reactions = new Map<string, Set<string>>();
  const composerStatuses = new Map<string, string>();
  const users = new Map<string, SlackUser>(Object.entries(options.users ?? {}));
  const unknown = new Set(options.unknownUsers ?? []);
  const listPages = options.listPages ?? [];
  const replies = options.replies ?? {};
  const canvasFiles = new Map<string, FakeSlackCanvasFileInfo | string>(
    Object.entries(options.canvasFiles ?? {}),
  );
  const canvasContents = new Map<string, FakeSlackCanvasContent>(
    Object.entries(options.canvasContents ?? {}),
  );
  /** `channel:threadRoot` → the messages this fake has actually posted. */
  const tracked = new Map<string, SlackMessage[]>();
  const files = new Map<string, JsonObject | string>(Object.entries(options.files ?? {}));
  const posted = new Map<string, SlackMessage[]>();
  let allocationIndex = 0;
  let uploadIndex = 0;
  let completeIndex = 0;
  let filesInfoIndex = 0;
  let reactionAddIndex = 0;
  let reactionRemoveIndex = 0;
  let viewHashSequence = 0;
  let postOutcomeIndex = 0;
  let updateOutcomeIndex = 0;
  let deleteOutcomeIndex = 0;

  function nextWriteOutcome(
    outcomes: FakeSlackWriteOutcome[] | undefined,
    index: number,
    fallbackError: string | undefined,
  ): FakeSlackWriteOutcome {
    return (
      outcomes?.[index] ??
      (fallbackError ? { kind: "error", code: fallbackError } : { kind: "success" })
    );
  }

  function throwBeforeApply(method: string, outcome: FakeSlackWriteOutcome): void {
    if (outcome.kind === "error")
      throw new SlackApiError(
        method,
        outcome.code,
        outcome.status ?? 200,
        outcome.retryAfterMs ?? null,
      );
    if (outcome.kind === "http_error")
      throw new SlackApiError(
        method,
        `http_${String(outcome.status)}`,
        outcome.status,
        outcome.retryAfterMs ?? (outcome.status === 429 ? 1000 : null),
      );
  }

  function throwAfterApply(method: string, outcome: FakeSlackWriteOutcome): void {
    if (outcome.kind === "applied_then_timeout") {
      throw new SlackApiError(method, "timeout");
    }
  }

  const client: FakeSlackClient = {
    reactions,
    composerStatuses,
    calls,
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    setUser(user) {
      users.set(user.id, user);
    },
    setCanvasFile(fileId, info) {
      if (info === undefined) canvasFiles.delete(fileId);
      else canvasFiles.set(fileId, info);
    },
    setCanvasContent(canvasId, content) {
      if (content === undefined) canvasContents.delete(canvasId);
      else canvasContents.set(canvasId, content);
    },

    async filesInfoCanvas(opts) {
      calls.push({ method: "files.info", args: { file: opts.file } });
      if (options.onCanvasFilesInfo) await options.onCanvasFilesInfo(opts.file);
      const scripted = canvasFiles.get(opts.file) ?? "file_not_found";
      if (typeof scripted === "string") throw new SlackApiError("files.info", scripted);
      // A copy, so a caller that mutates the answer cannot change the next one.
      return JSON.parse(JSON.stringify(scripted)) as FakeSlackCanvasFileInfo;
    },

    authTest() {
      calls.push({ method: "auth.test", args: null });
      return Promise.resolve({
        user_id: options.authTest?.user_id ?? "U_BOT",
        // Echo suppression's fallback when `integration.appId` is null.
        bot_id: options.authTest?.bot_id ?? "B_BOT",
        team_id: options.authTest?.team_id ?? "T1",
        // No default: absent is the honest resting state, since Slack may
        // answer without a name and a binding then has none to store.
        team: options.authTest?.team,
        enterprise_id: options.authTest?.enterprise_id,
        is_enterprise_install: options.authTest?.is_enterprise_install ?? false,
      });
    },

    authRevoke(opts) {
      calls.push({ method: "auth.revoke", args: opts ?? null });
      if (options.authRevokeError) {
        return Promise.reject(new SlackApiError("auth.revoke", options.authRevokeError));
      }
      return Promise.resolve({ revoked: opts?.test !== true });
    },

    botsInfo(botId) {
      calls.push({ method: "bots.info", args: { botId } });
      return Promise.resolve(options.bots?.[botId] ?? { id: botId });
    },
    usersInfo(userId) {
      calls.push({ method: "users.info", args: { userId } });
      if (unknown.has(userId)) {
        return Promise.reject(new SlackApiError("users.info", "user_not_found"));
      }
      const user = users.get(userId);
      if (!user) return Promise.reject(new SlackApiError("users.info", "user_not_found"));
      return Promise.resolve(user);
    },

    usersList(opts) {
      calls.push({ method: "users.list", args: opts ?? {} });
      const index = opts?.cursor ? Number(opts.cursor) : 0;
      const page = listPages[index] ?? [];
      const nextCursor = index + 1 < listPages.length ? String(index + 1) : null;
      return Promise.resolve({ members: page, nextCursor });
    },

    usergroupsList(opts) {
      calls.push({ method: "usergroups.list", args: opts ?? {} });
      return Promise.resolve(options.usergroups ?? []);
    },

    conversationsList(opts) {
      calls.push({ method: "conversations.list", args: opts ?? {} });
      if (options.conversationsListError) {
        return Promise.reject(
          new SlackApiError("conversations.list", options.conversationsListError),
        );
      }
      const pages = options.conversationListPages ?? [];
      const index = opts?.cursor ? Number(opts.cursor) : 0;
      return Promise.resolve({
        channels: pages[index] ?? [],
        nextCursor: index + 1 < pages.length ? String(index + 1) : null,
      });
    },

    conversationsReplies(opts) {
      calls.push({ method: "conversations.replies", args: opts });
      const scripted = replies[`${opts.channel}:${opts.ts}`];
      // Scripted first, always: a test that describes a thread means it. The
      // recorded thread only answers keys nothing scripted.
      const entry = scripted ?? tracked.get(`${opts.channel}:${opts.ts}`) ?? [];
      const pages: SlackMessage[][] = Array.isArray(entry[0])
        ? (entry as SlackMessage[][])
        : [entry as SlackMessage[]];
      const index = opts.cursor ? Number(opts.cursor) : 0;
      const messages = (pages[index] ?? []).filter(
        (message) =>
          opts.oldest === undefined || message.ts === undefined || message.ts >= opts.oldest,
      );
      return Promise.resolve({
        messages: messages.map(({ metadata, ...message }) => ({
          ...message,
          ...(options.stripReplyMetadata || metadata === undefined
            ? {}
            : opts.include_all_metadata
              ? { metadata }
              : isJsonObject(metadata) && typeof metadata.event_type === "string"
                ? { metadata: { event_type: metadata.event_type } }
                : {}),
        })),
        nextCursor: index + 1 < pages.length ? String(index + 1) : null,
      });
    },

    conversationsMembers(opts) {
      calls.push({ method: "conversations.members", args: opts });
      const entry = options.members?.[opts.channel] ?? [options.authTest?.user_id ?? "U_BOT"];
      const pages = Array.isArray(entry[0]) ? (entry as string[][]) : [entry as string[]];
      const index = opts.cursor ? Number(opts.cursor) : 0;
      return Promise.resolve({
        members: pages[index] ?? [],
        nextCursor: index + 1 < pages.length ? String(index + 1) : null,
      });
    },
    conversationsHistory(opts) {
      calls.push({ method: "conversations.history", args: opts });
      const entry = options.history?.[opts.channel] ?? posted.get(opts.channel) ?? [];
      const pages = Array.isArray(entry[0])
        ? (entry as SlackMessage[][])
        : [entry as SlackMessage[]];
      const index = opts.cursor ? Number(opts.cursor) : 0;
      const messages = (pages[index] ?? []).filter(
        (message) => opts.oldest === undefined || (message.ts ?? "") >= opts.oldest,
      );
      return Promise.resolve({
        messages: messages.map(({ metadata, ...message }) => ({
          ...message,
          ...(opts.include_all_metadata && !options.stripReplyMetadata ? { metadata } : {}),
        })),
        nextCursor: index + 1 < pages.length ? String(index + 1) : null,
      });
    },
    async conversationsRepliesMessage(opts, attempt) {
      let cursor: string | undefined;
      for (let page = 0; page < (opts.maxPages ?? 5); page += 1) {
        const result = await this.conversationsReplies(
          {
            channel: opts.channel,
            ts: opts.ts,
            cursor,
            include_all_metadata: opts.include_all_metadata ?? true,
          },
          attempt,
        );
        const message = result.messages.find(
          (message) => message.ts === (opts.messageTs ?? opts.ts),
        );
        if (message) return message;
        if (!result.nextCursor) return null;
        cursor = result.nextCursor;
      }
      throw new SlackApiError("conversations.replies", "pagination_limit");
    },
    filesInfo(opts) {
      calls.push({ method: "files.info", args: opts });
      const outcome = nextWriteOutcome(options.filesInfoOutcomes, filesInfoIndex++, undefined);
      throwBeforeApply("files.info", outcome);
      const file = files.get(opts.file) ?? "file_not_found";
      if (typeof file === "string") return Promise.reject(new SlackApiError("files.info", file));
      throwAfterApply("files.info", outcome);
      return Promise.resolve(structuredClone(file));
    },
    conversationsOpen(opts) {
      calls.push({ method: "conversations.open", args: opts });
      return Promise.resolve({ channelId: `D-${opts.users}` });
    },

    conversationsInfo(opts) {
      calls.push({ method: "conversations.info", args: opts });
      const error =
        options.conversationsInfoErrors?.[opts.channel] ?? options.conversationsInfoError;
      if (error) {
        return Promise.reject(new SlackApiError("conversations.info", error));
      }
      const scripted = options.conversations?.[opts.channel] ?? {};
      const isExtShared = scripted.isExtShared ?? false;
      const isPendingExtShared = scripted.isPendingExtShared ?? false;
      const isOrgShared = scripted.isOrgShared ?? false;
      return Promise.resolve({
        id: scripted.id ?? opts.channel,
        name: scripted.name ?? `channel-${opts.channel}`,
        isPrivate: scripted.isPrivate ?? opts.channel.startsWith("G"),
        isArchived: scripted.isArchived ?? false,
        isIm: scripted.isIm ?? opts.channel.startsWith("D"),
        isMpim: scripted.isMpim ?? false,
        isExtShared,
        isPendingExtShared,
        isOrgShared,
        // DERIVED, never taken from the script. The real client computes this
        // from the three flags, and a fake that let a test set it independently
        // could pass a caller that reads `externallyShared` while production
        // reads the parts, or the reverse.
        externallyShared: isExtShared || isPendingExtShared || isOrgShared,
      });
    },

    async assistantThreadsSetStatus(opts) {
      calls.push({ method: "assistant.threads.setStatus", args: opts });
      if (options.setStatusError) {
        return Promise.reject(
          new SlackApiError("assistant.threads.setStatus", options.setStatusError),
        );
      }
      composerStatuses.set(`${opts.channel_id}:${opts.thread_ts}`, opts.status);
      await options.afterSetStatus?.(opts);
    },

    chatPostEphemeral(opts) {
      // Recorded but NOT filed into `postedMessages`: an ephemeral is invisible
      // to `conversations.replies` in real Slack, and a fake that let a test
      // find one would hide exactly the crash-repair gap that forces every
      // caller to settle terminally on send.
      calls.push({ method: "chat.postEphemeral", args: { ...opts } });
      if (options.postEphemeralError) {
        return Promise.reject(new SlackApiError("chat.postEphemeral", options.postEphemeralError));
      }
      return Promise.resolve();
    },

    async chatPostMessage(opts) {
      const args: JsonValue = {
        ...opts,
        ...(opts.blocks ? { blocks: opts.blocks } : {}),
        ...(opts.entities ? { entities: jsonCopy(opts.entities) } : {}),
      };
      calls.push({ method: "chat.postMessage", args });
      const outcome = nextWriteOutcome(
        options.postOutcomes,
        postOutcomeIndex,
        options.postMessageError,
      );
      const postWarnings = options.postWarnings?.[postOutcomeIndex];
      postOutcomeIndex += 1;
      // Awaited BEFORE the result is produced, so a competing call scheduled
      // here overlaps a post that has genuinely not returned yet.
      if (options.onPost) await options.onPost(args);
      if (options.onPostMessage) await options.onPostMessage(args);
      throwBeforeApply("chat.postMessage", outcome);
      const { metadata: storedMetadata, oversized } = sentMetadata(opts);
      // Slack ignores oversized metadata; a post left with no text and no
      // blocks then fails with `no_text`, which the client reports as
      // `provider_rejected` (live, 2026-12-04).
      if (oversized && storedBlocks(opts).length === 0) {
        throw new SlackApiError("chat.postMessage", "provider_rejected");
      }
      const metadataField = storedMetadata === undefined ? {} : { metadata: storedMetadata };
      const warnings = [...(postWarnings ?? []), ...(oversized ?? [])];
      fakeTsSeq += 1;
      const ts = `${String(options.postedMessageEpochSeconds ?? 1_700_000_000)}.${String(
        fakeTsSeq,
      ).padStart(6, "0")}`;
      const history = posted.get(opts.channel) ?? [];
      history.push({
        ts,
        text: opts.text,
        channel: opts.channel,
        bot_id: options.authTest?.bot_id ?? "B_BOT",
        user: options.authTest?.user_id ?? "U_BOT",
        app_id: "A_FAKE",
        ...(opts.thread_ts ? { thread_ts: opts.thread_ts } : {}),
        ...metadataField,
      });
      posted.set(opts.channel, history);
      if (options.trackPostedMessages) {
        // Filed under the THREAD ROOT, which is how `conversations.replies` is
        // addressed. A root post files under its own ts.
        const root = opts.thread_ts ?? ts;
        const thread = tracked.get(`${opts.channel}:${root}`) ?? [];
        thread.push({
          ts,
          text: opts.text,
          bot_id: options.authTest?.bot_id ?? "B_BOT",
          user: options.authTest?.user_id ?? "U_BOT",
          app_id: "A_FAKE",
          channel: opts.channel,
          ...(opts.thread_ts === undefined ? {} : { thread_ts: opts.thread_ts }),
          blocks: storedBlocks(opts),
          ...metadataField,
          ...(opts.username === undefined ? {} : { username: opts.username }),
        });
        tracked.set(`${opts.channel}:${root}`, thread);
      }
      await options.afterPostMessage?.({ channel: opts.channel, ts });
      throwAfterApply("chat.postMessage", outcome);
      return { ts, ...(warnings.length > 0 ? { warnings } : {}) };
    },

    async chatDelete(opts) {
      const args: JsonValue = { ...opts };
      calls.push({ method: "chat.delete", args });
      const outcome = nextWriteOutcome(
        options.deleteOutcomes,
        deleteOutcomeIndex,
        options.deleteError,
      );
      deleteOutcomeIndex += 1;
      if (options.onDelete) await options.onDelete(args);
      throwBeforeApply("chat.delete", outcome);
      for (const thread of [...tracked.values(), posted.get(opts.channel) ?? []]) {
        const index = thread.findIndex(
          (message) =>
            message.ts === opts.ts &&
            (message.channel === undefined || message.channel === opts.channel),
        );
        if (index !== -1) thread.splice(index, 1);
      }
      throwAfterApply("chat.delete", outcome);
    },

    async chatUpdate(opts) {
      const args: JsonValue = {
        ...opts,
        ...(opts.blocks ? { blocks: opts.blocks } : {}),
        ...(opts.entities ? { entities: jsonCopy(opts.entities) } : {}),
      };
      calls.push({
        method: "chat.update",
        args,
      });
      const outcome = nextWriteOutcome(
        options.updateOutcomes,
        updateOutcomeIndex,
        options.updateError,
      );
      const updateWarnings = options.updateWarnings?.[updateOutcomeIndex];
      updateOutcomeIndex += 1;
      if (options.onUpdate) await options.onUpdate(args);
      throwBeforeApply("chat.update", outcome);
      // An oversized update succeeds and stores the message without metadata,
      // blank when its text is empty (live, 2026-12-04).
      const { metadata: sent, oversized } = sentMetadata(opts);
      const warnings = [...(updateWarnings ?? []), ...(oversized ?? [])];
      // Mutate the recorded message in place, so a later `conversations.replies`
      // observes the edit exactly as Slack would. `text` without `blocks` is
      // stored as one `rich_text` block, which replaces every earlier block,
      // the summary card's actions block included. That spends a summary card.
      for (const [key, thread] of [
        ...tracked,
        [`${opts.channel}:history`, posted.get(opts.channel) ?? []] as const,
      ]) {
        if (!key.startsWith(`${opts.channel}:`)) continue;
        const index = thread.findIndex((message) => message.ts === opts.ts);
        if (index === -1) continue;
        const previous = thread[index];
        if (!previous) continue;
        // Slack's `chat.update` metadata rule: omitted keeps the previous
        // metadata, anything sent replaces it, and an empty object removes it.
        const replaced = opts.metadata !== undefined || opts.entities !== undefined;
        const { metadata: previousMetadata, ...rest } = previous;
        const next = replaced ? sent : previousMetadata;
        thread[index] = {
          ...rest,
          text: opts.text,
          blocks: storedBlocks(opts),
          ...(next === undefined ? {} : { metadata: next }),
        };
      }
      throwAfterApply("chat.update", outcome);
      return warnings.length > 0 ? { warnings } : {};
    },

    entityPresentDetails(opts) {
      calls.push({ method: "entity.presentDetails", args: jsonCopy(opts) });
      if (options.presentDetailsError) {
        return Promise.reject(
          new SlackApiError("entity.presentDetails", options.presentDetailsError),
        );
      }
      return Promise.resolve(
        options.presentDetailsWarnings?.length ? { warnings: options.presentDetailsWarnings } : {},
      );
    },

    chatGetPermalink(opts) {
      calls.push({ method: "chat.getPermalink", args: opts });
      const error =
        options.getPermalinkErrors?.[`${opts.channel}:${opts.message_ts}`] ??
        options.getPermalinkError;
      if (error) {
        return Promise.reject(new SlackApiError("chat.getPermalink", error));
      }
      // Shaped like the real thing, including the `p<ts-without-dot>` fragment,
      // so a test that asserts on the text is asserting on a realistic string.
      return Promise.resolve({
        permalink: `https://unc-test.slack.com/archives/${opts.channel}/p${opts.message_ts.replace(".", "")}`,
      });
    },

    viewsOpen(opts) {
      calls.push({ method: "views.open", args: { trigger_id: opts.trigger_id, view: opts.view } });
      if (options.viewsOpenError) {
        return Promise.reject(new SlackApiError("views.open", options.viewsOpenError));
      }
      return Promise.resolve();
    },

    viewsPublish(opts) {
      calls.push({
        method: "views.publish",
        args: {
          user_id: opts.user_id,
          view: opts.view,
          ...(opts.hash === undefined ? {} : { hash: opts.hash }),
        },
      });
      if (options.viewsPublishError) {
        return Promise.reject(new SlackApiError("views.publish", options.viewsPublishError));
      }
      viewHashSequence += 1;
      return Promise.resolve({ hash: `fake-view-hash-${String(viewHashSequence)}` });
    },

    deleteInteractionResponse(opts) {
      calls.push({ method: "response_url.delete", args: opts });
      // Same refusal as the real client, for the same reason as below.
      if (!isSlackResponseUrl(opts.responseUrl)) {
        return Promise.reject(new SlackApiError("response_url", "invalid_response_url"));
      }
      return Promise.resolve();
    },

    postInteractionResponse(opts) {
      calls.push({ method: "response_url", args: opts });
      // The real client refuses a non-Slack URL at the request. The fake must
      // too, or a test that ships a lookalike URL would pass here and fail only
      // in production.
      if (!isSlackResponseUrl(opts.responseUrl)) {
        return Promise.reject(new SlackApiError("response_url", "invalid_response_url"));
      }
      if (options.responseUrlError) {
        return Promise.reject(new SlackApiError("response_url", options.responseUrlError));
      }
      return Promise.resolve();
    },

    async downloadPrivateFile(opts) {
      calls.push({ method: "files.downloadPrivate", args: opts });
      if (options.onDownloadPrivateFile) await options.onDownloadPrivateFile(opts);
      const scripted = options.privateFiles?.[opts.url];
      if (scripted instanceof Error) throw scripted;
      if (!scripted) {
        throw new SlackApiError("files.downloadPrivate", "file_not_found");
      }
      return {
        bytes: new Uint8Array(scripted.bytes),
        ...(scripted.contentType ? { contentType: scripted.contentType } : {}),
      };
    },

    filesGetUploadURLExternal(opts) {
      calls.push({ method: "files.getUploadURLExternal", args: opts });
      const outcome = nextWriteOutcome(options.allocationOutcomes, allocationIndex++, undefined);
      throwBeforeApply("files.getUploadURLExternal", outcome);
      const fileId = `F_FAKE_${String(++fakeFileSeq)}`;
      files.set(fileId, {
        id: fileId,
        name: opts.filename,
        size: opts.length,
        shares: {},
        uploaded: false,
      });
      throwAfterApply("files.getUploadURLExternal", outcome);
      return Promise.resolve({ uploadUrl: `https://uploads.slack.test/${fileId}`, fileId });
    },
    uploadExternalFile(opts) {
      calls.push({
        method: "files.uploadExternal",
        args: {
          uploadUrl: opts.uploadUrl,
          length: opts.bytes.byteLength,
          ...(opts.contentType ? { contentType: opts.contentType } : {}),
        },
      });
      const outcome = nextWriteOutcome(options.uploadOutcomes, uploadIndex++, undefined);
      throwBeforeApply("files.uploadExternal", outcome);
      const fileId = opts.uploadUrl.split("/").at(-1) ?? "";
      const file = files.get(fileId);
      if (file && typeof file !== "string") file.uploaded = true;
      throwAfterApply("files.uploadExternal", outcome);
      return Promise.resolve();
    },
    filesCompleteUploadExternal(opts) {
      calls.push({ method: "files.completeUploadExternal", args: opts });
      const outcome = nextWriteOutcome(options.completeOutcomes, completeIndex++, undefined);
      throwBeforeApply("files.completeUploadExternal", outcome);
      for (const { id } of opts.files) {
        const file = files.get(id);
        if (file && typeof file !== "string")
          file.shares = {
            public: {
              [opts.channel_id]: [
                {
                  ts: `1700000000.${String(++fakeTsSeq).padStart(6, "0")}`,
                  ...(opts.thread_ts ? { thread_ts: opts.thread_ts } : {}),
                },
              ],
            },
          };
      }
      throwAfterApply("files.completeUploadExternal", outcome);
      return Promise.resolve();
    },

    canvasesCreate(opts) {
      calls.push({
        method: "canvases.create",
        args: JSON.parse(JSON.stringify(opts)) as JsonValue,
      });
      if (options.canvasCreateError) {
        return Promise.reject(new SlackApiError("canvases.create", options.canvasCreateError));
      }
      return Promise.resolve({ canvasId: options.canvasId ?? "F_CANVAS_FAKE" });
    },

    canvasesDelete(opts) {
      calls.push({ method: "canvases.delete", args: opts });
      if (options.canvasDeleteError) {
        return Promise.reject(new SlackApiError("canvases.delete", options.canvasDeleteError));
      }
      return Promise.resolve();
    },

    canvasesEdit(opts) {
      calls.push({ method: "canvases.edit", args: JSON.parse(JSON.stringify(opts)) as JsonValue });
      if (options.canvasEditError) {
        return Promise.reject(new SlackApiError("canvases.edit", options.canvasEditError));
      }
      return Promise.resolve();
    },

    canvasesSectionsLookup(opts) {
      calls.push({
        method: "canvases.sections.lookup",
        args: {
          canvas_id: opts.canvas_id,
          criteria: {
            ...(opts.criteria.contains_text === undefined
              ? {}
              : { contains_text: opts.criteria.contains_text }),
            ...(opts.criteria.section_types === undefined
              ? {}
              : { section_types: [...opts.criteria.section_types] }),
          },
        },
      });
      const content = canvasContents.get(opts.canvas_id);
      const lookupError = content?.lookupError ?? options.canvasLookupError;
      if (lookupError) {
        return Promise.reject(new SlackApiError("canvases.sections.lookup", lookupError));
      }
      return Promise.resolve({ sections: content?.sections ?? options.canvasSections ?? [] });
    },

    canvasesAccessSet(opts) {
      calls.push({
        method: "canvases.access.set",
        args: JSON.parse(JSON.stringify(opts)) as JsonValue,
      });
      if (options.canvasAccessSetError) {
        return Promise.reject(
          new SlackApiError("canvases.access.set", options.canvasAccessSetError),
        );
      }
      return Promise.resolve();
    },

    canvasesAccessDelete(opts) {
      calls.push({
        method: "canvases.access.delete",
        args: JSON.parse(JSON.stringify(opts)) as JsonValue,
      });
      if (options.canvasAccessDeleteError) {
        return Promise.reject(
          new SlackApiError("canvases.access.delete", options.canvasAccessDeleteError),
        );
      }
      return Promise.resolve();
    },

    canvasesDownloadHtml(opts) {
      calls.push({ method: "canvases.download", args: opts });
      const content = canvasContents.get(opts.canvas_id);
      if (content?.downloadError) {
        return Promise.reject(new SlackApiError("canvases.download", content.downloadError));
      }
      return Promise.resolve({
        html: content?.html ?? options.canvasHtml ?? "<!doctype html><html><body></body></html>",
        title: content?.title ?? options.canvasTitle ?? "Untitled",
      });
    },

    async reactionsAdd(opts) {
      calls.push({ method: "reactions.add", args: opts });
      const code = options.reactionsAddErrors?.[reactionAddIndex++];
      if (code === "rate_limited")
        return Promise.reject(new SlackApiError("reactions.add", code, 429, 1000));
      if (code && code !== "already_reacted")
        return Promise.reject(new SlackApiError("reactions.add", code));
      const key = `${opts.channel}:${opts.timestamp}`;
      const owned = reactions.get(key) ?? new Set<string>();
      owned.add(opts.name);
      reactions.set(key, owned);
      await options.afterReaction?.({ method: "add", ...opts });
    },

    chatUnfurl(opts) {
      calls.push({
        method: "chat.unfurl",
        args: { channel: opts.channel, ts: opts.ts, unfurls: opts.unfurls },
      });
      if (options.unfurlError) {
        // Through the same normalization as the real client: a code in the
        // nothing-to-do set has to come back `{ unfurled: false }` here too, or
        // a test would prove the caller handles a throw that production never
        // produces.
        return isSlackUnfurlNothingToDoCode(options.unfurlError)
          ? Promise.resolve({ unfurled: false })
          : Promise.reject(new SlackApiError("chat.unfurl", options.unfurlError));
      }
      return Promise.resolve({ unfurled: true });
    },

    async reactionsRemove(opts) {
      calls.push({ method: "reactions.remove", args: opts });
      const code = options.reactionsRemoveErrors?.[reactionRemoveIndex++];
      if (code === "rate_limited")
        return Promise.reject(new SlackApiError("reactions.remove", code, 429, 1000));
      if (code && code !== "no_reaction" && code !== "not_reacted") {
        return Promise.reject(new SlackApiError("reactions.remove", code));
      }
      reactions.get(`${opts.channel}:${opts.timestamp}`)?.delete(opts.name);
      await options.afterReaction?.({ method: "remove", ...opts });
    },
  };
  client.chatPostMessage = dispatchFakeSlackAttempt(client.chatPostMessage.bind(client));
  client.chatUpdate = dispatchFakeSlackAttempt(client.chatUpdate.bind(client));
  client.chatDelete = dispatchFakeSlackAttempt(client.chatDelete.bind(client));
  client.canvasesCreate = dispatchFakeSlackAttempt(client.canvasesCreate.bind(client));
  client.canvasesEdit = dispatchFakeSlackAttempt(client.canvasesEdit.bind(client));
  client.canvasesDelete = dispatchFakeSlackAttempt(client.canvasesDelete.bind(client));
  client.canvasesSectionsLookup = dispatchFakeSlackAttempt(
    client.canvasesSectionsLookup.bind(client),
  );
  client.canvasesAccessSet = dispatchFakeSlackAttempt(client.canvasesAccessSet.bind(client));
  client.canvasesAccessDelete = dispatchFakeSlackAttempt(client.canvasesAccessDelete.bind(client));
  client.canvasesDownloadHtml = dispatchFakeSlackAttempt(client.canvasesDownloadHtml.bind(client));
  client.filesInfoCanvas = dispatchFakeSlackAttempt(client.filesInfoCanvas.bind(client));
  return client;
}

/** Fake state changes and call capture occur at the same physical boundary as HTTP. */
export function dispatchFakeSlackAttempt<A, T>(
  original: (input: A, attempt?: SlackAttemptOptions) => Promise<T>,
): (input: A, attempt?: SlackAttemptOptions) => Promise<T> {
  return async (input, attempt) => {
    await attempt?.beforeAttempt?.();
    attempt?.signal?.throwIfAborted();
    const send = () => original(input, attempt ? { signal: attempt.signal } : undefined);
    return attempt?.dispatch ? attempt.dispatch(send) : send();
  };
}
