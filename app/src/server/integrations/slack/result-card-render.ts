/**
 * Slack message for one Result card: no message text, and the Work Object
 * task entity that carries the title, the summary and document lines, the
 * status and the action buttons, bounded by Slack's metadata cap. Slack
 * validates the task schema live: `entity_payload.fields` is required.
 */
import type { JsonValue } from "@/lib/json-value";
import {
  RESULT_CANVAS_REFUSAL_LABELS,
  RESULT_CARD_PUBLISH_STATUS_LABELS,
  RESULT_CARD_STATUS_LABELS,
} from "@/lib/result-card-labels";
import type { SlackWorkObjectEntity } from "./client";
import { fitWorkObjectEntity, truncate, WORK_OBJECT_ENTITY_MAX_BYTES } from "./block-text";
import type { ResultCardDocument, ResultCardStatus, ResultCardView } from "./result-card-types";

export const RESULT_CARD_ENTITY_TYPE = "slack#/entities/task";
export const RESULT_CARD_EXTERNAL_REF_TYPE = "result_card";

const TITLE_MAX = 200;
/** One acceptor name in the status field, before the `Accepted by ` prefix. */
const ACCEPTOR_NAME_MAX = 80;
/** Slack's limit on a section block's text, used as the description's bound. */
const SECTION_TEXT_MAX = 3000;
/** One document's title in a line, before escaping. */
const DOCUMENT_TITLE_MAX = 150;

export { RESULT_CARD_PUBLISH_STATUS_LABELS, RESULT_CARD_STATUS_LABELS };

const STATUS_TAG_COLORS: Record<ResultCardStatus, string> = {
  submitted: "gray",
  approved_awaiting_goal: "yellow",
  validating: "blue",
  validation_unavailable: "yellow",
  validation_cancelled: "blue",
  validation_failed: "red",
  ready_for_review: "blue",
  changes_requested: "yellow",
  document_application_pending: "blue",
  accepted: "green",
  cancelled: "gray",
};

export interface RenderedSlackResultCard {
  /** Always empty: the card carries the title, so the message adds no line above it. */
  text: string;
  entity: SlackWorkObjectEntity;
  blocks?: JsonValue[];
}

function escapeMarkdown(value: string): string {
  return value.replaceAll("\\", "\\\\").replace(/([`*_[\]{}()#+|>~<\-])/g, "\\$1");
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** `created, +12 -0` or `updated, +3 -1`, then the publish status when set. */
function documentSummary(document: ResultCardDocument): string {
  const counts = `${document.change}, +${String(document.added)} -${String(document.removed)}`;
  if (document.publishFailureReason)
    return `${counts}, ${RESULT_CANVAS_REFUSAL_LABELS[document.publishFailureReason]}`;
  return document.publishStatus === null
    ? counts
    : `${counts}, ${RESULT_CARD_PUBLISH_STATUS_LABELS[document.publishStatus]}`;
}

function documentTitle(document: ResultCardDocument): string {
  return truncate(singleLine(document.title), DOCUMENT_TITLE_MAX);
}

/**
 * As many document lines as fit in `max` characters, in order, then
 * `and K more` for the rest. The lines are the first N documents, so the same
 * view always renders the same text.
 */
function boundedDocumentText(lines: readonly string[], max: number): string {
  const more = (count: number): string => `and ${String(count)} more`;
  let text = "";
  for (const [index, line] of lines.entries()) {
    const next = text === "" ? line : `${text}\n${line}`;
    const rest = lines.length - index - 1;
    const tail = rest > 0 ? `\n${more(rest)}` : "";
    if (next.length + tail.length > max) {
      const remaining = more(lines.length - index);
      return truncate(text === "" ? remaining : `${text}\n${remaining}`, max);
    }
    text = next;
  }
  return truncate(text, max);
}

/**
 * The summary, then one line per document, within `max` characters. A long
 * summary is clipped short of the room `and N more` needs, so a card with
 * documents always says how many it has.
 */
function describeResultCard(view: ResultCardView, max: number): string | null {
  const lines = view.documents.map(
    (document) => `- ${escapeMarkdown(documentTitle(document))}: ${documentSummary(document)}`,
  );
  const summaryRoom =
    max - (lines.length === 0 ? 0 : `\n\nand ${String(lines.length)} more`.length);
  const trimmed = view.summary.trim();
  const summary = trimmed === "" || summaryRoom <= 0 ? null : truncate(trimmed, summaryRoom);
  const documentRoom = max - (summary === null ? 0 : summary.length + 2);
  const documentText =
    lines.length === 0 || documentRoom <= 0 ? null : boundedDocumentText(lines, documentRoom);
  if (summary === null) return documentText;
  return documentText === null ? summary : `${summary}\n\n${documentText}`;
}

/** `#N title`, the card title. A pending channel's plain root takes it raw as its text. */
function resultCardTitle(view: Pick<ResultCardView, "taskRef" | "taskTitle">): string {
  return truncate(`${view.taskRef} ${singleLine(view.taskTitle)}`, TITLE_MAX);
}

/**
 * The card shows each fact once: the title, the summary then one line per
 * document in the description, and the status field, which names the acceptor
 * once accepted. The description shrinks until the entity fits Slack's message
 * metadata cap beside its event metadata; Slack drops an oversized card. The
 * message has no text of its own (an empty-text Work Object post renders as the
 * card alone, live 2026-12-03). An owner-only context block can explain
 * excluded disclosure destinations.
 */
export function renderSlackResultCard(
  view: ResultCardView,
  /** The buttons, from the action registry (`resultCardActions`). */
  options: { actions: NonNullable<SlackWorkObjectEntity["entity_payload"]["actions"]> | null },
): RenderedSlackResultCard {
  const title = resultCardTitle(view);
  const description = describeResultCard(view, SECTION_TEXT_MAX);
  const { actions } = options;
  const entity: SlackWorkObjectEntity = {
    entity_type: RESULT_CARD_ENTITY_TYPE,
    url: view.taskUrl,
    external_ref: { id: view.cardId, type: RESULT_CARD_EXTERNAL_REF_TYPE },
    entity_payload: {
      attributes: {
        title: { text: title },
        full_size_preview: { is_supported: true, mime_type: "application/vnd.slack-embed" },
      },
      fields: {
        status: {
          value: statusLabel(view),
          tag_color: STATUS_TAG_COLORS[view.status],
        },
        ...(description === null
          ? {}
          : { description: { value: description, format: "markdown" } }),
      },
      ...(actions ? { actions } : {}),
    },
  };
  return {
    text: "",
    entity: fitWorkObjectEntity(entity, WORK_OBJECT_ENTITY_MAX_BYTES, (max) =>
      describeResultCard(view, max),
    ),
    ...(view.disclosure?.exclusion
      ? {
          blocks: [
            {
              type: "context",
              elements: [{ type: "plain_text", text: view.disclosure.exclusion }],
            },
          ],
        }
      : {}),
  };
}

/**
 * `Accepted by <name>` once an acceptor is known. A Work Object field is plain
 * text, so a mapped Slack user shows by their unc name, never as a mention.
 */
function statusLabel(view: Pick<ResultCardView, "status" | "acceptedBy">): string {
  const label = RESULT_CARD_STATUS_LABELS[view.status];
  if (view.status !== "accepted" || !view.acceptedBy) return label;
  return `${label} by ${truncate(singleLine(view.acceptedBy.name), ACCEPTOR_NAME_MAX)}`;
}
