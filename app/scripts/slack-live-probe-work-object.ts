// `pnpm probe:slack --operation work-object`: does Slack accept, echo, update
// and delete a Work Object card posted by this app?
//
// A 200 is still not a rendering. Slack answers a post whose entity type the
// app has not declared with `ok: true`, a warning, and fallback text in the
// client. Slack echoes no entity on the write response, and
// `conversations.replies` with `include_all_metadata` returns no `entities`
// (live, 2026-09-29). It does return event metadata sent beside them (live,
// 2026-10-01). So the checks rest on Slack's warnings, the stored text and
// blocks, and the event metadata. The `post`/`update`/`delete` phases leave one
// card up between runs for a person to look at in the Slack client.
import { ulid } from "ulid";

import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import {
  SlackApiError,
  slackMessageMetadataParam,
  type SlackClient,
  type SlackMessageMetadata,
  type SlackWorkObjectEntity,
  type SlackWriteEcho,
} from "@/server/integrations/slack/client";
import { isAmbiguousSlackWriteError } from "@/server/integrations/slack/write-errors";
import {
  renderSlackResultCard,
  type RenderedSlackResultCard,
} from "@/server/integrations/slack/result-card-render";
import { resultCardActions } from "@/server/integrations/slack/result-card-action-registry";
import { registerResultCardPublicationCapabilities } from "@/server/integrations/slack/result-card-publication";
import { registerResultDisclosureActions } from "@/server/integrations/slack/result-card-disclosure";
import { resultCardWriteMessage } from "@/server/integrations/slack/result-card-outbox";
import { SLACK_MESSAGE_METADATA_MAX_BYTES } from "@/server/integrations/slack/block-text";
import type {
  ResultCardStatus,
  ResultCardView,
} from "@/server/integrations/slack/result-card-types";

export const WORK_OBJECT_PHASES = ["matrix", "post", "thread", "update", "delete"] as const;
export type WorkObjectPhase = (typeof WORK_OBJECT_PHASES)[number];

export const WORK_OBJECT_VARIANTS = [
  "task_full",
  "task_minimal",
  "task_app_unfurl_url",
  "task_with_event_metadata",
  "item_full",
  "file_full",
] as const;
export type WorkObjectVariant = (typeof WORK_OBJECT_VARIANTS)[number];

export interface WorkObjectProbeArgs {
  phase: WorkObjectPhase;
  channel: string;
  /** Origin the entity `url` lives on; Slack's embed allow list names it. */
  entityOrigin: string;
  /** Required by `update` and `delete`. */
  messageTs?: string;
  /** Echoed into printed cleanup commands only. */
  envFile?: string;
  /**
   * `conversations.history` for the one message at `ts`, with metadata. The
   * `post` and `update` phases compare what Slack stored with what was sent.
   */
  readHistory?: WorkObjectHistoryReader;
}

export interface WorkObjectHistoryMessage {
  ts?: string;
  text?: string;
  metadata?: JsonValue;
  blocks?: JsonValue;
}

export type WorkObjectHistoryReader = (
  channel: string,
  ts: string,
) => Promise<WorkObjectHistoryMessage | undefined>;

/** What `conversations.history` returned against what the write sent. */
export interface WorkObjectHistoryCheck {
  found: boolean;
  /** Equal once Slack's autolinks of bare URLs are undone. */
  textMatches: boolean;
  /**
   * The card sends no blocks, so Slack stores one `rich_text` block built from
   * non-empty text and none for empty text (live, 2026-12-03). True when that
   * is all it stored.
   */
  blocksFromText: boolean;
  /** Slack returned the `unc_outbox` event metadata the write sent. */
  eventMetadataReturned: boolean;
  /** `metadata.entities` Slack returned; live Slack has returned none. */
  storedEntityCount: number;
  storedText: string | null;
  storedBlocks: JsonValue | null;
  storedMetadata: JsonValue | null;
}

export interface WorkObjectReadBack {
  found: boolean;
  /** The probe marker in the fallback text; `update` reuses it as `external_ref.id`. */
  marker: string | null;
  eventType: string | null;
  entityCount: number;
  entityType: string | null;
  externalRefId: string | null;
  title: string | null;
  status: string | null;
  primaryActionIds: string[];
  overflowActionIds: string[];
  fullSizePreview: JsonValue | null;
  /** Every block type Slack returned, in order. Slack may synthesize some. */
  blockTypes: string[];
  metadata: JsonValue | null;
}

export interface WorkObjectStep {
  warnings: string[];
  echoedMetadata: JsonValue | null;
  readBack: WorkObjectReadBack;
  history?: WorkObjectHistoryCheck;
  /** What a card write put in the `metadata` form value, after the client's fit. */
  sent?: WorkObjectSentCard;
}

export interface WorkObjectSentCard {
  metadataBytes: number;
  description: string | null;
}

/** The `thread` phase's messages: a pending channel's root, its card replies, and a top-level control. */
export const WORK_OBJECT_THREAD_MESSAGES = [
  "thread_root",
  "result_card_reply",
  "result_card_reply_no_actions",
  "result_card_top_level",
] as const;
export type WorkObjectThreadMessage = (typeof WORK_OBJECT_THREAD_MESSAGES)[number];

export interface WorkObjectVariantReport {
  variant: WorkObjectVariant | "result_card" | WorkObjectThreadMessage;
  ts: string | null;
  post?: WorkObjectStep;
  update?: WorkObjectStep;
  textOnlyUpdate?: WorkObjectStep;
  deleted: boolean;
  /** Slack error code of the step that stopped this variant. */
  error?: string;
  /** True when a post failed ambiguously: Slack may hold a message we have no ts for. */
  possibleResidue?: boolean;
}

export interface WorkObjectProbeReport {
  phase: WorkObjectPhase;
  /** In every fallback text this run posted; search the channel for it to find residue. */
  marker: string;
  variants: WorkObjectVariantReport[];
  permalink?: string;
  cleanupProcedure?: string;
}

export interface WorkObjectProbeResult {
  checks: { name: string; passed: boolean }[];
  cleanup: { attempted: boolean; succeeded: boolean };
  residue: boolean;
  postedTs?: string;
  cleanupCommand?: string;
  workObject: WorkObjectProbeReport;
}

interface CardState {
  marker: string;
  title: string;
  status: string;
  modified: number;
}

function actions() {
  return {
    primary_actions: [
      { text: "Accept", action_id: "wo_probe_accept", value: "probe", style: "primary" as const },
      {
        text: "Accept and publish to Canvas",
        action_id: "wo_probe_accept_publish",
        value: "probe",
      },
    ],
    overflow_actions: [
      { text: "Request changes", action_id: "wo_probe_request_changes", value: "probe" },
    ],
  };
}

export function buildWorkObjectProbeEntity(
  variant: WorkObjectVariant,
  origin: string,
  state: CardState,
): SlackWorkObjectEntity {
  const url = `${origin}/wo-probe/${state.marker}`;
  const external_ref = { id: state.marker, type: "unc_probe" };
  if (variant === "task_minimal") {
    return {
      entity_type: "slack#/entities/task",
      url,
      external_ref,
      // Slack's schema requires `fields` on a task, even empty (live probe).
      entity_payload: {
        attributes: { title: { text: state.title } },
        fields: { status: { value: state.status } },
      },
    };
  }
  const entity_type =
    variant === "item_full"
      ? "slack#/entities/item"
      : variant === "file_full"
        ? "slack#/entities/file"
        : "slack#/entities/task";
  return {
    entity_type,
    url,
    ...(variant === "task_app_unfurl_url" ? { app_unfurl_url: url } : {}),
    external_ref,
    entity_payload: {
      attributes: {
        title: { text: state.title },
        display_type: "Result",
        product_name: "unc",
        metadata_last_modified: state.modified,
        full_size_preview: { is_supported: true, mime_type: "application/vnd.slack-embed" },
      },
      // An item takes no `fields` ("invalid additional property", live probe),
      // so its status rides in `custom_fields`.
      ...(entity_type === "slack#/entities/item"
        ? {
            custom_fields: [
              { key: "status", label: "Status", value: state.status, type: "string" },
            ],
          }
        : {
            fields: {
              status: {
                value: state.status,
                tag_color: state.status === "accepted" ? "green" : "blue",
              },
              description: {
                value: `unc Work Object live probe \`${state.marker}\`. Safe to delete.`,
                format: "markdown",
              },
            },
          }),
      actions: actions(),
    },
  };
}

function eventMetadata(
  variant: WorkObjectVariant,
  marker: string,
): SlackMessageMetadata | undefined {
  return variant === "task_with_event_metadata"
    ? { event_type: "unc_outbound", event_payload: { probe: marker } }
    : undefined;
}

function stringAt(value: JsonValue | undefined, ...path: string[]): string | null {
  let current: JsonValue | undefined = value;
  for (const key of path) {
    if (current === undefined || !isJsonObject(current)) return null;
    current = current[key];
  }
  return typeof current === "string" ? current : null;
}

function actionIds(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((action) =>
    isJsonObject(action) && typeof action.action_id === "string" ? [action.action_id] : [],
  );
}

function customStatus(value: JsonValue | undefined): string | null {
  if (!Array.isArray(value)) return null;
  for (const field of value) {
    if (isJsonObject(field) && field.key === "status" && typeof field.value === "string") {
      return field.value;
    }
  }
  return null;
}

function emptyReadBack(): WorkObjectReadBack {
  return {
    found: false,
    marker: null,
    eventType: null,
    entityCount: 0,
    entityType: null,
    externalRefId: null,
    title: null,
    status: null,
    primaryActionIds: [],
    overflowActionIds: [],
    fullSizePreview: null,
    blockTypes: [],
    metadata: null,
  };
}

export function summarizeWorkObjectMessage(
  message: { text?: string; metadata?: JsonValue; blocks?: JsonValue } | undefined,
): WorkObjectReadBack {
  if (!message) return emptyReadBack();
  const metadata = message.metadata ?? null;
  const meta: JsonObject | null = metadata !== null && isJsonObject(metadata) ? metadata : null;
  const entities = meta && Array.isArray(meta.entities) ? meta.entities : [];
  const first = entities[0];
  const entity: JsonObject | null = first !== undefined && isJsonObject(first) ? first : null;
  const payload =
    entity?.entity_payload !== undefined && isJsonObject(entity.entity_payload)
      ? entity.entity_payload
      : null;
  const attributes =
    payload?.attributes !== undefined && isJsonObject(payload.attributes)
      ? payload.attributes
      : null;
  const entityActions =
    payload?.actions !== undefined && isJsonObject(payload.actions) ? payload.actions : null;
  return {
    found: true,
    marker: message.text?.match(/unc-wo-probe-[0-9a-z]+/)?.[0] ?? null,
    eventType: meta ? stringAt(meta, "event_type") : null,
    entityCount: entities.length,
    entityType: entity ? stringAt(entity, "entity_type") : null,
    externalRefId: entity ? stringAt(entity, "external_ref", "id") : null,
    title: attributes ? stringAt(attributes, "title", "text") : null,
    status: payload
      ? (stringAt(payload, "fields", "status", "value") ?? customStatus(payload.custom_fields))
      : null,
    primaryActionIds: actionIds(entityActions?.primary_actions),
    overflowActionIds: actionIds(entityActions?.overflow_actions),
    fullSizePreview: attributes?.full_size_preview ?? null,
    blockTypes: (Array.isArray(message.blocks) ? message.blocks : []).flatMap((block) =>
      isJsonObject(block) && typeof block.type === "string" ? [block.type] : [],
    ),
    metadata,
  };
}

async function readBack(
  client: SlackClient,
  channel: string,
  ts: string,
  threadTs?: string,
): Promise<WorkObjectReadBack> {
  if (threadTs !== undefined) {
    const reply = await client.conversationsRepliesMessage({
      channel,
      ts: threadTs,
      messageTs: ts,
      include_all_metadata: true,
    });
    return summarizeWorkObjectMessage(reply ?? undefined);
  }
  const { messages } = await client.conversationsReplies({
    channel,
    ts,
    limit: 1,
    include_all_metadata: true,
  });
  return summarizeWorkObjectMessage(messages.find((message) => message.ts === ts));
}

function step(echo: SlackWriteEcho, read: WorkObjectReadBack): WorkObjectStep {
  return {
    warnings: echo.warnings ?? [],
    echoedMetadata: echo.messageMetadata ?? null,
    readBack: read,
  };
}

function errorCode(error: Error | null): string {
  return error instanceof SlackApiError ? error.code : "unexpected";
}

function fallbackText(marker: string, title: string): string {
  return `${title} (unc Work Object live probe ${marker}, safe to delete)`;
}

async function runVariant(
  client: SlackClient,
  args: WorkObjectProbeArgs,
  variant: WorkObjectVariant,
  marker: string,
): Promise<WorkObjectVariantReport> {
  const report: WorkObjectVariantReport = { variant, ts: null, deleted: false };
  const now = Math.floor(Date.now() / 1000);
  const first: CardState = {
    marker,
    title: `Probe ${variant}`,
    status: "ready_for_review",
    modified: now,
  };
  const second: CardState = {
    ...first,
    title: `Probe ${variant} (updated)`,
    status: "accepted",
    modified: now + 1,
  };
  try {
    try {
      const posted = await client.chatPostMessage({
        channel: args.channel,
        text: fallbackText(marker, first.title),
        metadata: eventMetadata(variant, marker),
        entities: [buildWorkObjectProbeEntity(variant, args.entityOrigin, first)],
        maxRetries: 0,
      });
      report.ts = posted.ts;
      report.post = step(posted, await readBack(client, args.channel, posted.ts));
    } catch (error) {
      report.error = errorCode(error instanceof Error ? error : null);
      if (error instanceof Error && isAmbiguousSlackWriteError(error))
        report.possibleResidue = true;
      return report;
    }
    const ts = report.ts;
    const updated = await client.chatUpdate({
      channel: args.channel,
      ts,
      text: fallbackText(marker, second.title),
      metadata: eventMetadata(variant, marker),
      entities: [buildWorkObjectProbeEntity(variant, args.entityOrigin, second)],
      maxRetries: 0,
    });
    report.update = step(updated, await readBack(client, args.channel, ts));
    // No metadata: Slack documents that the previous metadata is kept.
    const textOnly = await client.chatUpdate({
      channel: args.channel,
      ts,
      text: `${fallbackText(marker, second.title)}.`,
      maxRetries: 0,
    });
    report.textOnlyUpdate = step(textOnly, await readBack(client, args.channel, ts));
  } catch (error) {
    report.error = errorCode(error instanceof Error ? error : null);
  } finally {
    if (report.ts !== null) {
      try {
        await client.chatDelete({ channel: args.channel, ts: report.ts });
        report.deleted = true;
      } catch (error) {
        report.error ??= errorCode(error instanceof Error ? error : null);
      }
    }
  }
  return report;
}

function cleanupCommand(args: WorkObjectProbeArgs, ts: string): string {
  const env = args.envFile ? `--env-file ${args.envFile} ` : "";
  return `pnpm probe:slack ${env}--operation work-object --allow-write --channel ${args.channel} --phase delete --message-ts ${ts}`;
}

function residueProcedure(args: WorkObjectProbeArgs, marker: string): string {
  return `Search the channel for "${marker}", copy each message's ts, then run: ${cleanupCommand(args, "<ts>")}`;
}

function noWarning(step: WorkObjectStep | undefined): boolean {
  return step?.warnings.length === 0;
}

function withHistory(history: WorkObjectHistoryCheck | undefined): {
  history?: WorkObjectHistoryCheck;
} {
  return history === undefined ? {} : { history };
}

/** Text, blocks and event metadata must round-trip; entities are reported, never required. */
function historyChecks(
  prefix: string,
  step: WorkObjectStep | undefined,
): { name: string; passed: boolean }[] {
  const history = step?.history;
  if (!history) return [];
  return [
    { name: `${prefix}_history_found`, passed: history.found },
    { name: `${prefix}_history_text_matches`, passed: history.textMatches },
    { name: `${prefix}_history_blocks_from_text`, passed: history.blocksFromText },
    { name: `${prefix}_history_event_metadata`, passed: history.eventMetadataReturned },
  ];
}

async function probeMatrix(
  client: SlackClient,
  args: WorkObjectProbeArgs,
  marker: string,
): Promise<WorkObjectProbeResult> {
  const variants: WorkObjectVariantReport[] = [];
  for (const variant of WORK_OBJECT_VARIANTS) {
    variants.push(await runVariant(client, args, variant, marker));
  }
  const full = variants[0];
  const residue = variants.some(
    (variant) => variant.possibleResidue === true || (variant.ts !== null && !variant.deleted),
  );
  return {
    checks: [
      { name: "task_full_posted", passed: full?.post !== undefined },
      { name: "task_full_no_warning", passed: noWarning(full?.post) },
      { name: "task_full_update_no_warning", passed: noWarning(full?.update) },
      { name: "task_full_text_only_update_no_warning", passed: noWarning(full?.textOnlyUpdate) },
      { name: "all_probe_messages_deleted", passed: !residue },
    ],
    cleanup: { attempted: variants.some((variant) => variant.ts !== null), succeeded: !residue },
    residue,
    workObject: {
      phase: "matrix",
      marker,
      variants,
      ...(residue ? { cleanupProcedure: residueProcedure(args, marker) } : {}),
    },
  };
}

/**
 * The production Result card, actions included, keyed by the probe marker. The
 * ready-for-review card carries the heaviest action set (Request changes,
 * Publish, Accept (library only), Share result), a full-length title and a long
 * multibyte summary, so its metadata lands at Slack's byte cap. The accepted
 * card stays short.
 */
export function buildResultCardProbeMessage(
  origin: string,
  marker: string,
  status: Extract<ResultCardStatus, "ready_for_review" | "accepted">,
): RenderedSlackResultCard {
  const stressed = status === "ready_for_review";
  const view: ResultCardView = {
    cardId: marker,
    attemptId: "probe",
    attemptNumber: 1,
    taskRef: "#1",
    taskTitle: stressed
      ? `Work Object live probe ${marker}, safe to delete.`.padEnd(200, " filler")
      : `Work Object live probe ${marker}, safe to delete`,
    taskUrl: `${origin}/wo-probe/${marker}`,
    status,
    hasDocumentProposals: true,
    canMemberApprove: false,
    memberAcceptAvailable: stressed,
    memberPublishAvailable: stressed,
    documents: [
      {
        documentId: "probe-document",
        title: "Launch notes",
        change: "created",
        added: 12,
        removed: 0,
        publishStatus: status === "accepted" ? "published" : null,
      },
    ],
    refId: "probe",
    summary: stressed
      ? `Work Object live probe summary. ${"漢字のテスト 🙂 ".repeat(400)}`
      : "Work Object live probe summary.",
    acceptedBy: null,
    ...(stressed ? { disclosure: { ownerUserId: "probe", state: "available" as const } } : {}),
  };
  registerResultCardPublicationCapabilities();
  registerResultDisclosureActions();
  return renderSlackResultCard(view, {
    actions: resultCardActions({
      view,
      taskId: "probe",
      generation: 1,
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
    }),
  });
}

/**
 * Slack stores a bare attempt ref as an autolink in angle brackets.
 * Labelled links (`<url|label>`) are ours and
 * stay as sent.
 */
function withoutAutolinks(text: string | null | undefined): string | null {
  return text == null ? null : text.replace(/<([^|<>]+)>/g, "$1");
}

function blockTypesOf(blocks: JsonValue | undefined): string[] {
  return (Array.isArray(blocks) ? blocks : []).flatMap((block) =>
    isJsonObject(block) && typeof block.type === "string" ? [block.type] : [],
  );
}

/** The production Result card write, the probe marker standing in for the outbox ids. */
function resultCardWrite(
  channel: string,
  marker: string,
  content: RenderedSlackResultCard,
  generation = 1,
) {
  return resultCardWriteMessage(
    {
      render: { generation, content },
      projection: { id: marker },
      createMarker: marker,
      createKey: marker,
    },
    channel,
  );
}

function sentCard(message: {
  metadata?: SlackMessageMetadata;
  entities?: SlackWorkObjectEntity[];
}): WorkObjectSentCard {
  const param = slackMessageMetadataParam(message.metadata, message.entities) ?? "{}";
  const parsed = JSON.parse(param) as JsonValue;
  const [entity] = isJsonObject(parsed) && Array.isArray(parsed.entities) ? parsed.entities : [];
  const description = stringAt(entity, "entity_payload", "fields", "description", "value");
  return { metadataBytes: Buffer.byteLength(param, "utf8"), description: description ?? null };
}

/** Slack drops metadata over its cap, so a full card must land close below it with its summary clipped, not dropped. */
const NEAR_CAP_MIN_BYTES = 3400;

function capChecks(
  prefix: string,
  step: WorkObjectStep | undefined,
): { name: string; passed: boolean }[] {
  const sent = step?.sent;
  return [
    {
      name: `${prefix}_metadata_near_cap`,
      passed:
        sent !== undefined &&
        sent.metadataBytes >= NEAR_CAP_MIN_BYTES &&
        sent.metadataBytes <= SLACK_MESSAGE_METADATA_MAX_BYTES,
    },
    {
      // The summary is clipped, not dropped, and the document count after it stays.
      name: `${prefix}_description_kept`,
      passed:
        sent?.description != null &&
        (sent.description.split("\n\n")[0] ?? "").endsWith("…") &&
        /\nand \d+ more$/.test(sent.description),
    },
  ];
}

async function checkHistory(
  read: WorkObjectHistoryReader | undefined,
  channel: string,
  ts: string,
  sent: { text: string },
): Promise<WorkObjectHistoryCheck | undefined> {
  if (!read) return undefined;
  const message = await read(channel, ts);
  const metadata = message?.metadata;
  const meta = metadata !== undefined && isJsonObject(metadata) ? metadata : null;
  const entities = meta && Array.isArray(meta.entities) ? meta.entities : [];
  return {
    found: message !== undefined,
    textMatches: withoutAutolinks(message?.text) === sent.text,
    blocksFromText:
      message !== undefined &&
      JSON.stringify(blockTypesOf(message.blocks)) === (sent.text === "" ? "[]" : '["rich_text"]'),
    eventMetadataReturned: meta?.event_type === "unc_outbox",
    storedEntityCount: entities.length,
    storedText: message?.text ?? null,
    storedBlocks: message?.blocks ?? null,
    storedMetadata: metadata ?? null,
  };
}

/** `conversations.history` for one message, form-encoded like every Web API read. */
export function slackHistoryReader(token: string, fetchImpl: typeof fetch = fetch) {
  return async (channel: string, ts: string): Promise<WorkObjectHistoryMessage | undefined> => {
    const response = await fetchImpl("https://slack.com/api/conversations.history", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        channel,
        latest: ts,
        oldest: ts,
        inclusive: "true",
        limit: "1",
        include_all_metadata: "true",
      }).toString(),
    });
    const body = (await response.json()) as JsonValue;
    if (!isJsonObject(body) || body.ok !== true || !Array.isArray(body.messages)) {
      throw new SlackApiError(
        "conversations.history",
        isJsonObject(body) && typeof body.error === "string" ? body.error : "malformed_response",
      );
    }
    for (const message of body.messages) {
      if (isJsonObject(message) && message.ts === ts) {
        return {
          ts,
          ...(typeof message.text === "string" ? { text: message.text } : {}),
          ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
          ...(message.blocks === undefined ? {} : { blocks: message.blocks }),
        };
      }
    }
    return undefined;
  };
}

async function probePost(
  client: SlackClient,
  args: WorkObjectProbeArgs,
  marker: string,
): Promise<WorkObjectProbeResult> {
  const report: WorkObjectVariantReport = { variant: "result_card", ts: null, deleted: false };
  const card = buildResultCardProbeMessage(args.entityOrigin, marker, "ready_for_review");
  let permalink: string | undefined;
  try {
    const message = resultCardWrite(args.channel, marker, card);
    const posted = await client.chatPostMessage(message);
    report.ts = posted.ts;
    report.post = {
      ...step(posted, await readBack(client, args.channel, posted.ts)),
      ...withHistory(await checkHistory(args.readHistory, args.channel, posted.ts, card)),
      sent: sentCard(message),
    };
    permalink = (await client.chatGetPermalink({ channel: args.channel, message_ts: posted.ts }))
      .permalink;
  } catch (error) {
    report.error = errorCode(error instanceof Error ? error : null);
    if (error instanceof Error && isAmbiguousSlackWriteError(error)) report.possibleResidue = true;
  }
  const posted = report.ts !== null;
  return {
    checks: [
      { name: "result_card_posted", passed: posted },
      { name: "result_card_no_warning", passed: noWarning(report.post) },
      ...capChecks("result_card", report.post),
      ...historyChecks("result_card_post", report.post),
    ],
    cleanup: { attempted: false, succeeded: false },
    // The card is left up on purpose; the printed command removes it.
    residue: posted || report.possibleResidue === true,
    ...(report.ts === null
      ? {}
      : { postedTs: report.ts, cleanupCommand: cleanupCommand(args, report.ts) }),
    workObject: {
      phase: "post",
      marker,
      variants: [report],
      ...(permalink === undefined ? {} : { permalink }),
      ...(report.possibleResidue ? { cleanupProcedure: residueProcedure(args, marker) } : {}),
    },
  };
}

/**
 * The shape a pending channel gets: a plain `#N title` root, then the Result
 * card as its thread reply, which is then updated in place with the same card.
 * The card without actions replies in the same thread, and the card is also
 * posted top-level as a control. Each step keeps Slack's raw warnings. Every
 * message stays up for a person to compare in the client; the printed command
 * removes them.
 */
async function probeThread(
  client: SlackClient,
  args: WorkObjectProbeArgs,
  marker: string,
): Promise<WorkObjectProbeResult> {
  const card = buildResultCardProbeMessage(args.entityOrigin, marker, "ready_for_review");
  const { attributes, fields } = card.entity.entity_payload;
  const bare: SlackWorkObjectEntity = {
    ...card.entity,
    entity_payload: { attributes, ...(fields === undefined ? {} : { fields }) },
  };
  const reports: WorkObjectVariantReport[] = [];
  async function post(
    variant: WorkObjectThreadMessage,
    message: { entity?: SlackWorkObjectEntity; threadTs?: string },
  ): Promise<WorkObjectVariantReport> {
    const report: WorkObjectVariantReport = { variant, ts: null, deleted: false };
    reports.push(report);
    try {
      // The root carries the raw title, as production's does; a card is its render's write.
      const cardWrite = message.entity
        ? resultCardWrite(args.channel, marker, { ...card, entity: message.entity })
        : null;
      const posted = await client.chatPostMessage({
        ...(cardWrite ?? {
          channel: args.channel,
          text: card.entity.entity_payload.attributes.title.text,
          maxRetries: 0,
        }),
        ...(message.threadTs === undefined ? {} : { thread_ts: message.threadTs }),
      });
      report.ts = posted.ts;
      report.post = {
        ...step(posted, await readBack(client, args.channel, posted.ts, message.threadTs)),
        ...(cardWrite ? { sent: sentCard(cardWrite) } : {}),
      };
    } catch (error) {
      report.error = errorCode(error instanceof Error ? error : null);
      if (error instanceof Error && isAmbiguousSlackWriteError(error))
        report.possibleResidue = true;
    }
    return report;
  }
  const root = (await post("thread_root", {})).ts;
  if (root !== null) {
    const reply = await post("result_card_reply", { entity: card.entity, threadTs: root });
    if (reply.ts !== null) {
      try {
        const write = resultCardWrite(args.channel, marker, card, 2);
        const updated = await client.chatUpdate({ ...write, ts: reply.ts });
        reply.update = {
          ...step(updated, await readBack(client, args.channel, reply.ts, root)),
          sent: sentCard(write),
        };
      } catch (error) {
        reply.error = errorCode(error instanceof Error ? error : null);
      }
    }
    await post("result_card_reply_no_actions", { entity: bare, threadTs: root });
  }
  await post("result_card_top_level", { entity: card.entity });
  const byVariant = (variant: WorkObjectThreadMessage) =>
    reports.find((report) => report.variant === variant);
  // Replies first: deleting a root that has replies leaves a tombstone.
  const posted = reports.flatMap((report) => (report.ts === null ? [] : [report.ts])).reverse();
  const ambiguous = reports.some((report) => report.possibleResidue === true);
  const commands = posted.map((ts) => cleanupCommand(args, ts)).join(" && ");
  return {
    checks: [
      { name: "thread_root_posted", passed: root !== null },
      {
        name: "result_card_reply_no_warning",
        passed: noWarning(byVariant("result_card_reply")?.post),
      },
      ...capChecks("result_card_reply", byVariant("result_card_reply")?.post),
      {
        name: "result_card_reply_update_no_warning",
        passed: noWarning(byVariant("result_card_reply")?.update),
      },
      ...capChecks("result_card_reply_update", byVariant("result_card_reply")?.update),
      {
        name: "result_card_reply_no_actions_no_warning",
        passed: noWarning(byVariant("result_card_reply_no_actions")?.post),
      },
      {
        name: "result_card_top_level_no_warning",
        passed: noWarning(byVariant("result_card_top_level")?.post),
      },
      ...capChecks("result_card_top_level", byVariant("result_card_top_level")?.post),
    ],
    cleanup: { attempted: false, succeeded: false },
    residue: posted.length > 0 || ambiguous,
    ...(root === null ? {} : { postedTs: root }),
    ...(commands === "" ? {} : { cleanupCommand: commands }),
    workObject: {
      phase: "thread",
      marker,
      variants: reports,
      ...(ambiguous ? { cleanupProcedure: residueProcedure(args, marker) } : {}),
    },
  };
}

async function probeUpdate(
  client: SlackClient,
  args: WorkObjectProbeArgs & { messageTs: string },
  marker: string,
): Promise<WorkObjectProbeResult> {
  const before = await readBack(client, args.channel, args.messageTs);
  // Keep the posted `external_ref`: Slack keys the object's identity on it.
  // Replies return no entities, and the card's text is empty, so the marker
  // comes from the `unc_outbox` event metadata the post sent beside it.
  const kept =
    before.externalRefId ??
    stringAt(before.metadata ?? undefined, "event_payload", "marker") ??
    before.marker ??
    marker;
  const card = buildResultCardProbeMessage(args.entityOrigin, kept, "accepted");
  const report: WorkObjectVariantReport = {
    variant: "result_card",
    ts: args.messageTs,
    deleted: false,
  };
  try {
    const updated = await client.chatUpdate({
      ...resultCardWrite(args.channel, kept, card, 2),
      ts: args.messageTs,
    });
    report.update = {
      ...step(updated, await readBack(client, args.channel, args.messageTs)),
      ...withHistory(await checkHistory(args.readHistory, args.channel, args.messageTs, card)),
    };
  } catch (error) {
    report.error = errorCode(error instanceof Error ? error : null);
  }
  return {
    checks: [
      { name: "result_card_updated", passed: report.update !== undefined },
      { name: "result_card_update_no_warning", passed: noWarning(report.update) },
      { name: "result_card_kept_external_ref", passed: kept !== marker },
      ...historyChecks("result_card_update", report.update),
    ],
    cleanup: { attempted: false, succeeded: false },
    residue: true,
    postedTs: args.messageTs,
    cleanupCommand: cleanupCommand(args, args.messageTs),
    workObject: { phase: "update", marker: kept, variants: [report] },
  };
}

const DELETE_READ_ATTEMPTS = 8;
const DELETE_READ_DELAY_MS = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeDelete(
  client: SlackClient,
  args: WorkObjectProbeArgs & { messageTs: string },
  marker: string,
): Promise<WorkObjectProbeResult> {
  const report: WorkObjectVariantReport = {
    variant: "task_full",
    ts: args.messageTs,
    deleted: false,
  };
  try {
    await client.chatDelete({ channel: args.channel, ts: args.messageTs });
    report.deleted = true;
  } catch (error) {
    report.error = errorCode(error instanceof Error ? error : null);
  }
  let stillThere = false;
  // Slack can serve a just-deleted message for a moment (live, 2026-10-01), so
  // the read retries before calling it residue.
  for (let attempt = 0; report.deleted && attempt < DELETE_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await sleep(DELETE_READ_DELAY_MS);
    try {
      stillThere = (await readBack(client, args.channel, args.messageTs)).found;
    } catch (error) {
      // A deleted root answers `thread_not_found`; anything else is unknown.
      const code = errorCode(error instanceof Error ? error : null);
      stillThere = code !== "thread_not_found" && code !== "message_not_found";
    }
    if (!stillThere) break;
  }
  const gone = report.deleted && !stillThere;
  return {
    checks: [{ name: "probe_message_deleted", passed: gone }],
    cleanup: { attempted: true, succeeded: gone },
    residue: !gone,
    workObject: { phase: "delete", marker, variants: [report] },
  };
}

export async function probeWorkObject(
  client: SlackClient,
  args: WorkObjectProbeArgs,
): Promise<WorkObjectProbeResult> {
  const marker = `unc-wo-probe-${ulid().toLowerCase()}`;
  switch (args.phase) {
    case "matrix":
      return probeMatrix(client, args, marker);
    case "post":
      return probePost(client, args, marker);
    case "thread":
      return probeThread(client, args, marker);
    case "update":
    case "delete": {
      const messageTs = args.messageTs;
      if (messageTs === undefined) throw new Error("message_ts_required");
      return args.phase === "update"
        ? probeUpdate(client, { ...args, messageTs }, marker)
        : probeDelete(client, { ...args, messageTs }, marker);
    }
  }
}
