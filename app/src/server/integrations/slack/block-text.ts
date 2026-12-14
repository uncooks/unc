import { isJsonObject, type JsonObject } from "@/lib/json-value";
import type { SlackWorkObjectEntity } from "./client";

export const BLOCK_TEXT_MAX = 75;

/**
 * Slack ignores a message's `metadata` (event metadata plus Work Object
 * entities) above this many bytes, so the card disappears; with empty text
 * the post fails with `no_text` (live, 2026-12-04).
 */
export const SLACK_MESSAGE_METADATA_MAX_BYTES = 4000;
/** A rendered entity's bound: the rest is room for the `unc_outbox` event metadata beside it. */
export const WORK_OBJECT_ENTITY_MAX_BYTES = SLACK_MESSAGE_METADATA_MAX_BYTES - 512;

/** At most `max` UTF-16 units, ending in `…` when cut, never inside a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function plainText(text: string, max = BLOCK_TEXT_MAX): JsonObject {
  return {
    type: "plain_text",
    text: truncate(text.trim() || "(no text)", max),
    emoji: true,
  };
}

function jsonBytes(value: SlackWorkObjectEntity): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function descriptionOf(entity: SlackWorkObjectEntity): string | null {
  const field = entity.entity_payload.fields?.description;
  return field !== undefined && isJsonObject(field) && typeof field.value === "string"
    ? field.value
    : null;
}

function withDescription(
  entity: SlackWorkObjectEntity,
  value: string | null,
): SlackWorkObjectEntity {
  const fields = entity.entity_payload.fields;
  const field = fields?.description;
  if (!fields || field === undefined || !isJsonObject(field)) return entity;
  const rest: JsonObject = Object.fromEntries(
    Object.entries(fields).filter(([key]) => key !== "description"),
  );
  return {
    ...entity,
    entity_payload: {
      ...entity.entity_payload,
      fields: value === null || value === "" ? rest : { ...rest, description: { ...field, value } },
    },
  };
}

/**
 * The entity with the longest description `describe(max)` gives that keeps its
 * JSON within `maxBytes`. Only the description shrinks; an entity that fits
 * comes back as is. Bytes, not characters, are measured, so a CJK or emoji
 * description keeps the longest prefix that fits.
 */
export function fitWorkObjectEntity(
  entity: SlackWorkObjectEntity,
  maxBytes: number,
  describe?: (maxChars: number) => string | null,
): SlackWorkObjectEntity {
  if (jsonBytes(entity) <= maxBytes) return entity;
  const current = descriptionOf(entity);
  if (current === null) return entity;
  const shorten = describe ?? ((max: number) => truncate(current, max));
  let best = withDescription(entity, null);
  let low = 1;
  let high = current.length;
  while (low <= high) {
    const max = Math.floor((low + high) / 2);
    const candidate = withDescription(entity, shorten(max));
    if (jsonBytes(candidate) <= maxBytes) {
      best = candidate;
      low = max + 1;
    } else {
      high = max - 1;
    }
  }
  return best;
}
