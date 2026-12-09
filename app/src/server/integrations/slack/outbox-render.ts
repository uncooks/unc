import type { SlackMentionRecipient } from "./mention-audience";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, roles } from "@/server/db/schema";
import { roleIconUrl } from "@/lib/role-avatar";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";

import { escapeSlackEntities } from "./entities";

const SPAN_SENTINEL = "\u0000";
const HORIZONTAL_RULE = "──────────";

const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
  breaks: false,
});

// Slack has no table syntax. Leaving this rule on turns the source into a token
// tree whose cell boundaries cannot be represented in mrkdwn. With it off, the
// table stays one softbreak-separated paragraph and therefore stays readable.
markdown.disable("table");

interface RenderState {
  readonly sourceLines: readonly string[];
  readonly spans: string[];
  /** Lowercased handle or Slack id → the audience member it pings. */
  readonly mentions: ReadonlyMap<string, string>;
  /** Slack user id → cached display name, for ids that cannot be pinged here. */
  readonly names: ReadonlyMap<string, string>;
}

interface RenderedBlock {
  kind: "list" | "other";
  text: string;
}

function protectedSpan(state: RenderState, span: string): string {
  const index = state.spans.push(span) - 1;
  return `${SPAN_SENTINEL}${String(index)}${SPAN_SENTINEL}`;
}

function tokenAttribute(token: Token, name: string): string {
  return token.attrGet(name) ?? "";
}

/**
 * The schemes Slack can open. An app-specific ref
 * means nothing in Slack, so a link
 * to it keeps only its label and an image only its alt text.
 */
const SLACK_LINK_RE = /^(?:https?:|mailto:)/i;

/** A bare upload ref in prose, as the editor serializes one without a label. */
const BARE_UPLOAD_RE =
  /(?<![\w./:-])upload:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-])/gi;

/**
 * An encoded Slack user (`<@U…>`, `<@U…|label>`, the form an agent copies from
 * its input) or an `@handle`, where a handle may also be a bare Slack id.
 */
const MENTION_TOKEN = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>|(?<![\w@./:<])@([a-zA-Z0-9_.-]+)(?![\w-])/g;

function proseText(content: string, state: RenderState): string {
  const text = content.replace(BARE_UPLOAD_RE, "attachment");
  let from = 0;
  let rendered = "";
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const encoded = match[1];
    let token: string;
    let providerUserId: string | undefined;
    if (encoded) {
      token = encoded;
      providerUserId = state.mentions.get(encoded.toLowerCase());
    } else {
      const raw = match[2] ?? "";
      const full = state.mentions.get(raw.toLowerCase());
      token = full ? raw : raw.replace(/\.+$/, "");
      providerUserId = full ?? state.mentions.get(token.toLowerCase());
    }
    const name = providerUserId ? undefined : state.names.get(token);
    if (!providerUserId && !name) continue;
    rendered += escapeSlackEntities(text.slice(from, match.index));
    rendered += providerUserId
      ? protectedSpan(state, `<@${providerUserId}>`)
      : `@${escapeSlackEntities(name ?? "")}`;
    from = encoded ? match.index + match[0].length : match.index + 1 + token.length;
  }
  return rendered + escapeSlackEntities(text.slice(from));
}

function inlineFallback(token: Token): string {
  return escapeSlackEntities(token.nesting === 0 ? token.content || token.markup : token.markup);
}

function renderInline(tokens: readonly Token[], state: RenderState): string {
  let rendered = "";
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    switch (token.type) {
      case "text":
        rendered += proseText(token.content, state);
        break;
      case "softbreak":
      case "hardbreak":
        rendered += "\n";
        break;
      case "code_inline":
        rendered += `\`${escapeSlackEntities(token.content)}\``;
        break;
      case "strong_open":
      case "strong_close":
        rendered += "*";
        break;
      case "em_open":
      case "em_close":
        rendered += "_";
        break;
      case "s_open":
      case "s_close":
        rendered += "~";
        break;
      case "link_open": {
        // `link_close` has its own token type, so find it without relying on the
        // open token's type. Links cannot overlap, only nest through their label.
        let closeIndex = index + 1;
        let depth = 1;
        for (; closeIndex < tokens.length; closeIndex += 1) {
          const candidate = tokens[closeIndex];
          if (candidate?.type === "link_open") depth += 1;
          if (candidate?.type === "link_close") depth -= 1;
          if (depth === 0) break;
        }
        const end = closeIndex < tokens.length ? closeIndex : tokens.length;
        const label = renderInline(tokens.slice(index + 1, end), { ...state, mentions: new Map() });
        const href = tokenAttribute(token, "href");
        rendered += SLACK_LINK_RE.test(href)
          ? protectedSpan(state, `<${escapeSlackEntities(href)}|${label}>`)
          : label;
        index = end;
        break;
      }
      case "image": {
        const alt = escapeSlackEntities(token.content);
        const src = tokenAttribute(token, "src");
        rendered += SLACK_LINK_RE.test(src)
          ? protectedSpan(state, `<${escapeSlackEntities(src)}|${alt}>`)
          : alt;
        break;
      }
      default:
        // This instance has no plugins, but a markdown-it upgrade must not make
        // newly introduced syntax disappear from a Slack message.
        rendered += inlineFallback(token);
        break;
    }
  }
  return rendered;
}

function blockSource(token: Token, state: RenderState): string {
  if (token.map) {
    const [start, end] = token.map;
    return escapeSlackEntities(state.sourceLines.slice(start, end).join("\n"));
  }
  return escapeSlackEntities(token.content || token.markup);
}

function matchingBlockClose(tokens: readonly Token[], start: number): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    depth += token.nesting;
    if (depth === 0) return index;
  }
  return tokens.length - 1;
}

function prefixQuote(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function renderCodeBlock(content: string): string {
  return `\`\`\`\n${content}${content.endsWith("\n") ? "" : "\n"}\`\`\``;
}

function joinBlocks(blocks: readonly RenderedBlock[], insideListItem: boolean): string {
  let rendered = "";
  let previousKind: RenderedBlock["kind"] | null = null;
  for (const block of blocks) {
    if (!block.text) continue;
    if (rendered) {
      rendered +=
        insideListItem && (previousKind === "list" || block.kind === "list") ? "\n" : "\n\n";
    }
    rendered += block.text;
    previousKind = block.kind;
  }
  return rendered;
}

function renderList(
  tokens: readonly Token[],
  openIndex: number,
  closeIndex: number,
  depth: number,
  state: RenderState,
): string {
  const open = tokens[openIndex];
  if (!open) return "";
  const ordered = open.type === "ordered_list_open";
  let ordinal = Number(open.attrGet("start") ?? "1");
  const items: string[] = [];
  let index = openIndex + 1;
  while (index < closeIndex) {
    const item = tokens[index];
    if (item?.type !== "list_item_open") {
      index += 1;
      continue;
    }
    const itemClose = matchingBlockClose(tokens, index);
    const body = joinBlocks(renderBlocks(tokens, index + 1, itemClose, depth + 1, state), true);
    const marker = ordered ? `${String(ordinal)}.` : "•";
    items.push(`${"  ".repeat(depth)}${marker}${body ? ` ${body}` : ""}`);
    ordinal += 1;
    index = itemClose + 1;
  }
  return items.join("\n");
}

function renderBlocks(
  tokens: readonly Token[],
  start: number,
  end: number,
  listDepth: number,
  state: RenderState,
): RenderedBlock[] {
  const blocks: RenderedBlock[] = [];
  let index = start;
  while (index < end) {
    const token = tokens[index];
    if (!token) {
      index += 1;
      continue;
    }
    if (token.type === "paragraph_open") {
      const inline = tokens[index + 1];
      blocks.push({
        kind: "other",
        text:
          inline?.type === "inline"
            ? renderInline(inline.children ?? [], state)
            : blockSource(token, state),
      });
      index += inline?.type === "inline" ? 3 : 1;
      continue;
    }
    if (token.type === "heading_open") {
      const inline = tokens[index + 1];
      const body =
        inline?.type === "inline"
          ? renderInline(inline.children ?? [], state)
          : blockSource(token, state);
      blocks.push({ kind: "other", text: `*${body}*` });
      index += inline?.type === "inline" ? 3 : 1;
      continue;
    }
    if (token.type === "bullet_list_open" || token.type === "ordered_list_open") {
      const close = matchingBlockClose(tokens, index);
      blocks.push({ kind: "list", text: renderList(tokens, index, close, listDepth, state) });
      index = close + 1;
      continue;
    }
    if (token.type === "blockquote_open") {
      const close = matchingBlockClose(tokens, index);
      const body = joinBlocks(
        renderBlocks(tokens, index + 1, close, listDepth, { ...state, mentions: new Map() }),
        false,
      );
      blocks.push({ kind: "other", text: prefixQuote(body) });
      index = close + 1;
      continue;
    }
    if (token.type === "fence" || token.type === "code_block") {
      blocks.push({ kind: "other", text: renderCodeBlock(escapeSlackEntities(token.content)) });
      index += 1;
      continue;
    }
    if (token.type === "hr") {
      blocks.push({ kind: "other", text: HORIZONTAL_RULE });
      index += 1;
      continue;
    }
    if (token.type === "inline") {
      blocks.push({ kind: "other", text: renderInline(token.children ?? [], state) });
      index += 1;
      continue;
    }
    if (token.nesting < 0) {
      index += 1;
      continue;
    }
    const close = token.nesting > 0 ? matchingBlockClose(tokens, index) : index;
    blocks.push({ kind: "other", text: blockSource(token, state) });
    index = close + 1;
  }
  return blocks;
}

/** Convert CommonMark/GFM prose to Slack's mrkdwn dialect. */
function outboxMarkdownToMrkdwn(
  text: string,
  audience: readonly SlackMentionRecipient[],
  names: ReadonlyMap<string, string>,
): { text: string; spans: string[] } {
  const source = text.replaceAll(SPAN_SENTINEL, "");
  const spans: string[] = [];
  const mentions = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const person of audience)
    for (const handle of [...person.handles, person.providerUserId]) {
      const key = handle.toLowerCase();
      const prior = mentions.get(key);
      if (prior && prior !== person.providerUserId) ambiguous.add(key);
      else mentions.set(key, person.providerUserId);
    }
  for (const key of ambiguous) mentions.delete(key);
  const state: RenderState = { sourceLines: source.split("\n"), spans, mentions, names };
  const tokens = markdown.parse(source, {});
  return { text: joinBlocks(renderBlocks(tokens, 0, tokens.length, 0, state), false), spans };
}

/** Put protected Slack link/image spans back after whole-string mention encoding. */
function restoreOutboxSpans(text: string, spans: string[]): string {
  return text.replace(
    /\u0000(\d+)\u0000/g,
    (_whole, rawIndex: string) => spans[Number(rawIndex)] ?? "",
  );
}

/** Truncate placeholder text without cutting a protected Slack span. */
function truncateOutboxProtectedSpans(
  text: string,
  spans: string[],
  maxChars: number,
  omissionNotice: string,
): string {
  if (maxChars < 1 || omissionNotice.length >= maxChars) {
    throw new Error("Invalid protected text budget");
  }
  // Slack applies the cap to the restored string, not the shorter NUL
  // placeholders, so every span's final length counts here.
  if (restoreOutboxSpans(text, spans).length <= maxChars) return text;

  const contentBudget = maxChars - omissionNotice.length;
  const placeholders = /\u0000(\d+)\u0000/g;
  let renderedLength = 0;
  let sourceIndex = 0;
  let truncated = "";
  for (const match of text.matchAll(placeholders)) {
    const matchIndex = match.index;
    const plain = text.slice(sourceIndex, matchIndex);
    const remaining = contentBudget - renderedLength;
    if (plain.length > remaining) {
      return `${truncated}${plain.slice(0, remaining)}${omissionNotice}`;
    }
    truncated += plain;
    renderedLength += plain.length;

    const span = spans[Number(match[1])] ?? "";
    if (span.length > contentBudget - renderedLength) {
      return `${truncated}${omissionNotice}`;
    }
    truncated += match[0];
    renderedLength += span.length;
    sourceIndex = matchIndex + match[0].length;
  }

  const remaining = contentBudget - renderedLength;
  return `${truncated}${text.slice(sourceIndex, sourceIndex + remaining)}${omissionNotice}`;
}

/**
 * Render untrusted prose without enabling Slack's broadcast or user entities.
 *
 * Only `audience` members become pings, by handle or by their Slack id in
 * either form. Any other Slack id with an entry in `names` prints as inert
 * `@name`.
 */
export function renderSlackOutboxText(
  source: string,
  audience: readonly SlackMentionRecipient[] = [],
  options: { maxChars?: number; omissionNotice?: string; names?: ReadonlyMap<string, string> } = {},
): string {
  const rendered = outboxMarkdownToMrkdwn(source, audience, options.names ?? new Map());
  const text = truncateOutboxProtectedSpans(
    rendered.text,
    rendered.spans,
    options.maxChars ?? 39_000,
    options.omissionNotice ?? "\n[message truncated]",
  );
  return restoreOutboxSpans(text, rendered.spans) || " ";
}

/** The only impersonation fields come from the actor's role on this task. */
export async function deriveSlackOutboxPersona(db: AppDb, agentId: number, taskId: string) {
  const [row] = await db
    .select({
      roleId: roles.id,
      name: roles.name,
      avatarVariant: roles.avatarVariant,
      avatarImage: roles.avatarImage,
    })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(and(eq(agents.id, agentId), eq(agents.taskId, taskId)))
    .limit(1);
  if (!row) throw new Error("actor_unavailable");
  const origin = resolveUsableExternalPublicOrigin();
  return {
    username:
      row.name
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) || "unc",
    ...(origin ? { icon_url: roleIconUrl(origin, row) } : {}),
  };
}
