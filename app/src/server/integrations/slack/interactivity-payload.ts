// Reading a Block Kit interaction payload, and talking back to one person.
//
// Extracted from `interactivity.ts` so the per-feature handlers (`ask_user`, the
// breakout open, the summary crossing) can share one set of narrowings without
// importing each other. There is nothing feature-specific here on purpose: the
// moment a reader knows what it is reading FOR, it belongs in that feature.
//
// **Every function here narrows hostile JSON.** A `block_actions` payload
// arrives signed, which proves it came from Slack and proves nothing about its
// shape: the fields inside are whatever the client last rendered, and the parts
// a human can influence — the actor, the values on buttons — are exactly the
// parts authorization must never be taken from. These readers return null rather
// than guessing, and every caller re-derives the facts it needs from the
// database.
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { isSlackResponseUrl, isSlackUserId } from "./client";

/** A non-empty string, or null. Empty is treated as absent throughout Slack's payloads. */
export function str(value: JsonValue | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function obj(value: JsonValue | undefined): JsonObject | null {
  return value != null && isJsonObject(value) ? value : null;
}

/** The Slack user who performed the interaction. */
export function actorId(payload: JsonObject): string | null {
  const user = obj(payload.user);
  const id = user ? str(user.id) : null;
  // A `B…` bot id must never be treated as a person, whatever the field is named.
  return id && isSlackUserId(id) ? id : null;
}

/** The `response_url`, only if Slack could have issued it. */
export function responseUrlOf(value: JsonValue | undefined): string | null {
  const raw = str(value);
  return raw && isSlackResponseUrl(raw) ? raw : null;
}
