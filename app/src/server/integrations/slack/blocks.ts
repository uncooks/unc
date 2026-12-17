// Who was a Slack message addressed to?
//
// ## Why this reads `blocks` and not `text`
//
// Slack's composer encodes what its autocomplete matched and leaves everything
// else alone, so the two things we care about arrive in STRUCTURALLY different
// places (confirmed against Slack):
//
//   * `@unc` — a real Slack principal — becomes a typed node in the rich-text
//     tree: `{"type":"user","user_id":"U…"}`;
//   * `@be` — one of OUR role names, which matches no Slack principal — stays
//     literal prose inside a `{"type":"text"}` run.
//
// Walk the tree and take the first mention that resolves. Slack separates
// principals from text runs, so plain text is only examined for role names
// and cannot be mistaken for an encoded Slack principal.
//
// ## The flat-`text` fallback, and its one sharp edge
//
// `blocks` is absent on some subtypes and varies on edits and attachments, so
// the flat path stays. There the classic `<(.*?)>` scan applies — and it MUST
// skip every entity that does not start with `@U`/`@W`, `!` or `#`, because a
// bare URL is stored angle-wrapped (`<https://example.com/@unc>`, verified
// live). Without that skip a link containing an at-sign addresses the bot.
//
// ## Budgets
//
// Everything here runs post-ack on attacker-supplied JSON, so the walk is
// bounded in nodes, depth and tokens rather than trusting Slack's own limits.
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { MENTION_REGEX } from "@/lib/name-regex";
import { formatSlackSharedMessage } from "@/server/engine/messages";
import type { SlackMessageAttachment } from "./client";

/** Reserved alias for the coordinator. */
export const COORDINATOR_MENTION_ALIAS = "unc";

/**
 * One addressing candidate, in document order.
 *
 * `bot` means "our app's Slack principal, or the literal `@unc`" and resolves to
 * the coordinator. `role` is a name to look up in the project's roles — it is
 * NOT trusted to exist; the router resolves tokens in order and takes the first
 * that does.
 */
export type SlackMentionToken = { kind: "bot" } | { kind: "role"; name: string };

/** Max rich-text nodes visited in one message. */
const MAX_NODES = 4_000;
/** Max nesting depth of the rich-text tree before the walk gives up. */
const MAX_DEPTH = 12;
/** Max tokens collected. Beyond this the first-that-resolves answer cannot change materially. */
const MAX_TOKENS = 32;
/** Max characters of any single text run scanned for `@role`. */
const MAX_RUN_CHARS = 8_000;
/** Max characters of flat `text` scanned on the fallback path. */
const MAX_TEXT_CHARS = 40_000;

/** Global counterpart of the shared `MENTION_REGEX` — we scan ALL mentions, not the first. */
const MENTION_REGEX_GLOBAL = new RegExp(MENTION_REGEX.source, "g");
/** `<@U012AB3CD>` / `<@W…>` / `<@U…|label>` — the only entity forms that name a user. */
const USER_ENTITY = new RegExp(`^@([UW][A-Z0-9]+)(?:\\|[^>]*)?$`);

/** Max distinct users one message can name as mentioned. */
const MAX_MENTIONED_USERS = 32;
const SLACK_USER_ID = /^[UW][A-Z0-9]+$/;

interface WalkState {
  tokens: SlackMentionToken[];
  nodes: number;
  /** Users mentioned outside inert regions, in document order. */
  users: string[];
}

function pushUser(state: WalkState, userId: string): void {
  if (
    state.users.length < MAX_MENTIONED_USERS &&
    SLACK_USER_ID.test(userId) &&
    !state.users.includes(userId)
  )
    state.users.push(userId);
}

function pushRole(state: WalkState, name: string): void {
  if (state.tokens.length >= MAX_TOKENS) return;
  // `@unc` typed as plain prose still addresses the coordinator: a human who
  // types it where the composer has nothing to autocomplete (the app not yet in
  // the channel, a copy-paste, an edit) means the same thing they mean when the
  // composer encodes it.
  state.tokens.push(
    name.toLowerCase() === COORDINATOR_MENTION_ALIAS ? { kind: "bot" } : { kind: "role", name },
  );
}

function scanTextRun(state: WalkState, text: string): void {
  const bounded = text.length > MAX_RUN_CHARS ? text.slice(0, MAX_RUN_CHARS) : text;
  MENTION_REGEX_GLOBAL.lastIndex = 0;
  for (;;) {
    const match = MENTION_REGEX_GLOBAL.exec(bounded);
    if (!match) break;
    const name = match[1];
    if (name) pushRole(state, name);
    if (state.tokens.length >= MAX_TOKENS) break;
  }
}

function walkRichTextNode(
  state: WalkState,
  node: JsonValue,
  botUserId: string,
  depth: number,
): void {
  if (depth > MAX_DEPTH || state.nodes >= MAX_NODES || state.tokens.length >= MAX_TOKENS) return;
  if (Array.isArray(node)) {
    for (const child of node) walkRichTextNode(state, child, botUserId, depth + 1);
    return;
  }
  if (!isJsonObject(node)) return;
  state.nodes += 1;

  const type = typeof node.type === "string" ? node.type : "";
  // Quoted and preformatted content is context somebody is citing, not a live
  // address to unc. The entire subtree is inert, including typed user nodes.
  if (type === "rich_text_quote" || type === "rich_text_preformatted") return;
  // Slack may style both text and typed user nodes as inline code. The entire
  // styled node is content, never live addressing.
  const style = node.style !== undefined && isJsonObject(node.style) ? node.style : null;
  if (style?.code === true) return;
  if (type === "user") {
    // The whole point of parsing the tree: a Slack principal with a clean field,
    // no regex, no decoding. Every OTHER user node is a human being pinged —
    // inert as far as addressing unc goes.
    if (typeof node.user_id === "string" && node.user_id === botUserId) {
      if (state.tokens.length < MAX_TOKENS) state.tokens.push({ kind: "bot" });
    }
    if (typeof node.user_id === "string") pushUser(state, node.user_id);
    return;
  }
  if (type === "text") {
    // Slack represents inline code as an ordinary text node with style.code.
    // Treat it like the preformatted container rather than turning pasted
    // identifiers such as @types/node into addressing candidates.
    if (typeof node.text === "string") scanTextRun(state, node.text);
    return;
  }
  // `usergroup`, `channel`, `broadcast` (@here/@channel/@everyone), `link`,
  // `emoji`, `date`, … — typed nodes that are NOT addressing and whose contents
  // are deliberately never regex-scanned. A link whose URL contains "@unc", or
  // an emoji named `unc`, must not address anyone.
  if (type !== "" && type !== "rich_text" && !type.startsWith("rich_text_")) return;

  const elements = node.elements;
  if (Array.isArray(elements)) {
    for (const child of elements) walkRichTextNode(state, child, botUserId, depth + 1);
  }
}

function collectFromBlocks(blocks: JsonValue, botUserId: string): WalkState | null {
  if (!Array.isArray(blocks)) return null;
  const state: WalkState = { tokens: [], nodes: 0, users: [] };
  let sawRichText = false;
  for (const block of blocks) {
    if (!isJsonObject(block)) continue;
    if (block.type !== "rich_text") continue;
    sawRichText = true;
    const elements = block.elements;
    if (Array.isArray(elements)) {
      for (const element of elements) walkRichTextNode(state, element, botUserId, 1);
    }
  }
  // No rich-text block at all (a bot posting `section` blocks, an unusual
  // subtype) means the tree carries no addressing information — fall back to
  // `text` rather than silently reporting "nobody was mentioned".
  return sawRichText ? state : null;
}

/** Addressable flat prose excludes quoted lines and inline/fenced code. */
export function slackAddressableText(text: string): string {
  return text
    .slice(0, MAX_TEXT_CHARS)
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*(?:`|(?=\n|$))/g, " ")
    .split("\n")
    .filter((line) => !/^\s*(?:>|&gt;)/.test(line))
    .join("\n");
}

/**
 * Flat-`text` fallback.
 *
 * Splits the string into entities (`<…>`) and the prose between them. Only
 * `@U…`/`@W…` entities are read (a user id); `!subteam`, `!here`, `!channel`,
 * `!everyone` and `#C…` are recognised-and-ignored; **everything else is
 * skipped entirely**, which is what keeps `<https://example.com/@unc>` from
 * addressing the coordinator. Only the prose BETWEEN entities is scanned for
 * `@role`.
 */
function collectFromText(text: string, botUserId: string): WalkState {
  const state: WalkState = { tokens: [], nodes: 0, users: [] };
  const bounded = slackAddressableText(text);
  let index = 0;
  for (;;) {
    const open = bounded.indexOf("<", index);
    if (open === -1) break;
    const close = bounded.indexOf(">", open + 1);
    if (close === -1) break;
    scanTextRun(state, bounded.slice(index, open));
    const entity = bounded.slice(open + 1, close);
    const user = USER_ENTITY.exec(entity);
    if (user?.[1] === botUserId && state.tokens.length < MAX_TOKENS) {
      state.tokens.push({ kind: "bot" });
    }
    if (user?.[1]) pushUser(state, user[1]);
    index = close + 1;
    if (state.tokens.length >= MAX_TOKENS) return state;
  }
  scanTextRun(state, bounded.slice(index));
  return state;
}

export interface SlackAddressing {
  /** Addressing candidates in document order — resolve them in order, first win. */
  tokens: SlackMentionToken[];
  /** True when the tokens came from the rich-text tree rather than flat `text`. */
  fromBlocks: boolean;
}

/**
 * Extract addressing candidates from one inbound message.
 *
 * Pure and DB-free on purpose: "is `be` a role on this project" and "which agent
 * is that" are the router's questions, and keeping them out of here is what lets
 * the parser be tested exhaustively against real payload shapes.
 */
export function parseSlackAddressing(args: {
  message: { text?: string; blocks?: JsonValue };
  botUserId: string;
}): SlackAddressing {
  const fromBlocks =
    args.message.blocks != null ? collectFromBlocks(args.message.blocks, args.botUserId) : null;
  if (fromBlocks) return { tokens: fromBlocks.tokens, fromBlocks: true };
  return {
    tokens: collectFromText(args.message.text ?? "", args.botUserId).tokens,
    fromBlocks: false,
  };
}

/**
 * The Slack users one message actually mentions, in document order.
 *
 * Same authority as addressing: the rich-text tree when there is one, the
 * addressable flat text otherwise. A user id inside a quote, a code span or a
 * preformatted block is somebody's example, not a mention. That matters because
 * a mention makes its target a member of the conversation who may be pinged.
 */
export function slackMentionedUserIds(message: { text?: string; blocks?: JsonValue }): string[] {
  const fromBlocks = message.blocks != null ? collectFromBlocks(message.blocks, "") : null;
  return (fromBlocks ?? collectFromText(message.text ?? "", "")).users;
}

/**
 * Control characters that must never survive into a prompt or a stored payload.
 * Tab and newline are kept — they are ordinary message formatting.
 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * The fence markers a caller wraps untrusted Slack prose in.
 *
 * Whoever applies a delimiter owns escaping it — the same rule
 * `renderParticipantLines` follows when it strips guillemets from a Slack
 * display name. Without this, a user types `slack-message>>>` and the rest of
 * their message is outside the fence, reading to the agent as system-authored
 * prose. Neutralised (not deleted) so the text still says what it said.
 *
 * Applied to EVERY message, including the ones delivered unfenced. A member's
 * message is not fenced on its own, and it is still concatenated into
 * `<<<slack-thread` excerpts and `tasks.content` next to messages that are. The
 * fence a person can break is not always their own.
 */
const FENCE_MARKERS =
  /(<<<slack-(?:message|thread|shared-message)|slack-(?:message|thread|shared-message)>>>)/g;

function neutralizeFenceMarkers(value: string): string {
  return value.replace(FENCE_MARKERS, (m) => m.replaceAll("<", "\u2039").replaceAll(">", "\u203a"));
}

/**
 * Slack escapes exactly three characters in message text (`&`, `<`, `>`), so an
 * agent otherwise reads `&amp;` verbatim. Decoded AFTER entity parsing, never
 * before: decoding first would let a typed `&lt;@U…&gt;` turn into a real
 * mention entity.
 */
export function decodeSlackEntities(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/**
 * Reference candidates come from the sender's rich-text tree when present,
 * never its fallback, files, attachments, or a displayed link label.
 */
export function slackAuthoredReferenceText(message: { text?: string; blocks?: JsonValue }): string {
  let rich = false;
  let nodes = 0;
  let text = "";
  const append = (value: string) => {
    text += value.slice(0, MAX_TEXT_CHARS - text.length);
  };
  const walk = (node: JsonValue, depth: number) => {
    if (depth > MAX_DEPTH || nodes++ >= MAX_NODES || text.length >= MAX_TEXT_CHARS) return;
    if (!isJsonObject(node)) return;
    const style = node.style !== undefined && isJsonObject(node.style) ? node.style : null;
    if (
      node.type === "rich_text_quote" ||
      node.type === "rich_text_preformatted" ||
      style?.code === true
    ) {
      append(" ");
      return;
    }
    if (node.type === "text" && typeof node.text === "string") {
      append(node.text);
    } else if (node.type === "link" && typeof node.url === "string") {
      append(/^(?:unc|https):\/\/[^\s<>|]+$/.test(node.url) ? ` <${node.url}> ` : " ");
    } else if (
      typeof node.type === "string" &&
      (node.type === "rich_text" || node.type.startsWith("rich_text_")) &&
      Array.isArray(node.elements)
    ) {
      for (const child of node.elements) {
        if (nodes >= MAX_NODES || text.length >= MAX_TEXT_CHARS) break;
        walk(child, depth + 1);
      }
      if (node.type === "rich_text_section") append("\n");
    } else {
      append(" ");
    }
  };
  if (Array.isArray(message.blocks)) {
    for (const block of message.blocks) {
      if (!isJsonObject(block) || block.type !== "rich_text") continue;
      rich = true;
      walk(block, 0);
      if (nodes >= MAX_NODES || text.length >= MAX_TEXT_CHARS) break;
    }
  }
  if (!rich) {
    const raw = message.text ?? "";
    const bounded =
      raw.length > MAX_TEXT_CHARS
        ? raw.slice(0, MAX_TEXT_CHARS).replace(/<[^<>\n]*$|\S+$/, "")
        : raw;
    // Drop transport labels before decoding entities so escaped angle signs in
    // a label cannot turn the tail of that label into prose.
    text = decodeSlackEntities(
      bounded.replace(/<([^<>\s|]+)\|[^<>]*>/g, (_, target: string) =>
        /^(?:unc|https):\/\//.test(target) ? `<${target}>` : " ",
      ),
    );
    const restOfMessageQuote = /^\s*>>>/m.exec(text);
    if (restOfMessageQuote) text = text.slice(0, restOfMessageQuote.index);
  } else if (text.length >= MAX_TEXT_CHARS || nodes >= MAX_NODES) {
    text = text.slice(0, MAX_TEXT_CHARS - 1).replace(/<[^<>\n]*$|\S+$/, "");
  }
  return text.replace(CONTROL_CHARS, " ").replace(/\r\n?/g, "\n");
}

/**
 * Render an inbound message as text an agent can read: the sender's prose, then
 * any Slack message the sender shared into it.
 *
 * The prose half is deliberately minimal. Whether a caller fences it depends on
 * who typed it, so that half assumes nothing; `neutralizeFenceMarkers` runs on
 * every message either way, because unfenced text still ends up concatenated
 * beside fenced text in a thread excerpt. The one rewrite is our own encoded
 * mention (`<@U_BOT>` → `@unc`), because leaving a raw Slack id in the payload
 * makes the agent's own quoting of the message unreadable.
 *
 * ## Other people keep their encoded `<@U…>`, and that is the decision
 *
 * Provider ids remain stable in agent input. Web transcript rendering resolves
 * names from account_integration_entities through task.slackMentionNames, so a
 * rename changes presentation without rewriting stored message content.
 *
 * The shared-message half makes the opposite call and always fences — its author
 * is somebody else entirely. `renderSharedMessages` has the reasoning.
 */
export interface RenderedSlackMessageText {
  text: string;
  truncated: boolean;
}

function renderProse(raw: string, botUserId: string): string {
  const withAlias = botUserId
    ? raw.replaceAll(
        new RegExp(`<@${escapeForRegex(botUserId)}(?:\\|[^>]*)?>`, "g"),
        `@${COORDINATOR_MENTION_ALIAS}`,
      )
    : raw;
  return neutralizeFenceMarkers(
    decodeSlackEntities(withAlias.replace(CONTROL_CHARS, " ").replace(/\r\n?/g, "\n")),
  ).trim();
}

/** Max characters kept from ONE shared message's body. */
const SHARED_MESSAGE_TEXT_MAX = 20_000;
/** Max characters of author name / channel id echoed into the quote header. */
const SHARED_MESSAGE_LABEL_MAX = 120;

/**
 * Render Slack's message unfurls as quoted context.
 *
 * ## Why this is content and not metadata
 *
 * A human who picks "Show message" on a permalink is saying "read this". The
 * body is right there in the event, and for a private source it is the only
 * copy unc will ever have: the bot token cannot read a DM between two other
 * people, so there is nothing to re-fetch and no scope that would change that.
 * Dropping it left the agent holding a bare URL it could only decline.
 *
 * ## Why it gets its own fence, always
 *
 * The quote's author is NOT the person who posted it — a different human, in a
 * conversation unc is not in and whose trust this code never resolves. So the
 * block is fenced unconditionally, even inside a principal's unfenced payload,
 * for the same reason `read_thread` fences a whole thread: one unattributed
 * speaker is enough. `neutralizeFenceMarkers` owns the delimiters on both the
 * body and the header fields, so nothing quoted can close its own fence, and a
 * poster who types `<<<slack-shared-message` into their own message gets the
 * same treatment — the block is unforgeable from either side.
 *
 * Truncation is announced INSIDE the block rather than raising the caller's
 * `truncated` flag: a shared quote has its own truncation notice, distinct
 * from any bound on the sender's message.
 */
function renderSharedMessages(
  attachments: readonly SlackMessageAttachment[],
  botUserId: string,
): string[] {
  const blocks: string[] = [];
  for (const attachment of attachments) {
    if (attachment.is_msg_unfurl !== true && attachment.is_share !== true) continue;
    // `text` is the body alone; `fallback` is the same body behind a
    // `[date] author:` prefix Slack builds for notifications. Prefer the clean
    // one and keep the other as the fallback it is named for.
    const rawBody = attachment.text ?? attachment.fallback ?? "";
    if (rawBody.trim().length === 0) continue;
    const overlong = rawBody.length > SHARED_MESSAGE_TEXT_MAX;
    const body = renderProse(
      overlong ? rawBody.slice(0, SHARED_MESSAGE_TEXT_MAX - 1) : rawBody,
      botUserId,
    );
    if (body.length === 0) continue;
    // Profile text and channel ids, both attacker-influenced: single-lined,
    // capped and fence-neutralised before they touch a server-authored line.
    const name = toSingleLine(
      attachment.author_name ?? attachment.author_subname ?? "",
      SHARED_MESSAGE_LABEL_MAX,
    );
    const authorId = toSingleLine(attachment.author_id ?? "", SHARED_MESSAGE_LABEL_MAX);
    const who =
      name && authorId ? `${name} (${authorId})` : name || authorId || "an unidentified user";
    const where = toSingleLine(attachment.channel_id ?? "", SHARED_MESSAGE_LABEL_MAX);
    blocks.push(
      formatSlackSharedMessage({
        who,
        channel: where || null,
        body,
        truncatedAt: overlong ? SHARED_MESSAGE_TEXT_MAX : null,
      }),
    );
  }
  return blocks;
}

export function renderSlackMessageTextResult(args: {
  message: { text?: string; attachments?: readonly SlackMessageAttachment[] };
  botUserId: string;
  maxChars: number;
}): RenderedSlackMessageText {
  const raw = args.message.text ?? "";
  const truncated = raw.length > args.maxChars;
  const bounded = truncated ? `${raw.slice(0, args.maxChars - 1)}…` : raw;
  const prose = renderProse(bounded, args.botUserId);
  const shared = renderSharedMessages(args.message.attachments ?? [], args.botUserId);
  return {
    // The person's own words first, then what they pointed at. A message whose
    // whole content is the shared quote ("@unc do you see this?" with an empty
    // text is possible on an edit) still reads correctly with an empty first
    // part, which is why this joins rather than concatenates.
    text: [...(prose.length > 0 ? [prose] : []), ...shared].join("\n\n"),
    truncated,
  };
}

export function renderSlackMessageText(args: {
  message: { text?: string; attachments?: readonly SlackMessageAttachment[] };
  botUserId: string;
  maxChars: number;
}): string {
  return renderSlackMessageTextResult(args).text;
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Single-line, control-stripped, fence-safe, length-capped — for titles and log lines. */
export function toSingleLineResult(value: string, maxChars: number): RenderedSlackMessageText {
  const flat = neutralizeFenceMarkers(value.replace(CONTROL_CHARS, " "))
    .replace(/\s+/g, " ")
    .trim();
  const truncated = flat.length > maxChars;
  return { text: truncated ? `${flat.slice(0, maxChars - 1)}…` : flat, truncated };
}

export function toSingleLine(value: string, maxChars: number): string {
  return toSingleLineResult(value, maxChars).text;
}
