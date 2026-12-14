import { createHash } from "node:crypto";
import { z } from "zod";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import type { IntegrationCapabilityTarget } from "@/server/db/json-types";
import type { NormalizedOccurrence } from "../routing/registry";
import { signCapabilityTarget } from "../routing/capabilities";
import type { SlackAccountIntegrationRow } from "./client";
import { actorId, obj, responseUrlOf, str } from "./interactivity-payload";

/** URL controls acknowledge navigation only; decision controls require capabilities. */
export const SLACK_NAVIGATION_ACTION_IDS: ReadonlySet<string> = new Set(["unc_breakout_link"]);

export function isSlackNavigationPress(payload: JsonObject): boolean {
  return (
    payload.type === "block_actions" &&
    Array.isArray(payload.actions) &&
    payload.actions.length > 0 &&
    payload.actions.every(
      (action) =>
        isJsonObject(action) &&
        typeof action.action_id === "string" &&
        SLACK_NAVIGATION_ACTION_IDS.has(action.action_id) &&
        (action.value === undefined || action.value === ""),
    )
  );
}

const PREFIX = "unc.press.v1.";
const DM_PREFIX = "unc.dm.v1.";
const targetSchema = z.strictObject({
  kind: z.string().min(1).max(128),
  targetId: z.string().min(1).max(512),
  taskId: z.string().min(1).max(128).optional(),
  generation: z.int(),
  exp: z.int(),
  signature: z.string().max(128),
});
/** This value can be carried by a button, shortcut callback or modal private_metadata. */
export function slackCapabilityValue(
  target: Omit<IntegrationCapabilityTarget, "signature">,
): string {
  const signed = signCapabilityTarget(target);
  if (target.kind === "dm.choose" && !target.taskId && z.uuid().safeParse(target.targetId).success)
    return (
      DM_PREFIX +
      [
        target.targetId,
        target.generation.toString(36),
        target.exp.toString(36),
        signed.signature,
      ].join("~")
    );
  return PREFIX + Buffer.from(JSON.stringify(signed)).toString("base64url");
}
export function parseSlackCapabilityValue(raw: string): IntegrationCapabilityTarget | null {
  if (raw.startsWith(DM_PREFIX) && raw.length <= 150) {
    const parts = raw.slice(DM_PREFIX.length).split("~");
    const [targetId, generation, exp, signature] = parts;
    const compact = targetSchema.safeParse({
      kind: "dm.choose",
      targetId,
      generation: Number.parseInt(generation ?? "", 36),
      exp: Number.parseInt(exp ?? "", 36),
      signature,
    });
    return parts.length === 4 && compact.success && z.uuid().safeParse(targetId).success
      ? compact.data
      : null;
  }
  if (!raw.startsWith(PREFIX) || raw.length > 3000) return null;
  try {
    return targetSchema.parse(
      JSON.parse(Buffer.from(raw.slice(PREFIX.length), "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
}
export function slackCapabilityActionId(kind: string): string {
  return `unc_capability:${kind}`;
}
export function slackCapabilityMetadata(token: string): string {
  return JSON.stringify({ capability: token });
}

export interface SlackPressContext {
  triggerId: string | null;
  responseUrl: string | null;
  providerUserId: string;
  channelId: string | null;
}
export function slackPressContext(payload: JsonObject): SlackPressContext | null {
  const providerUserId = actorId(payload);
  if (!providerUserId) return null;
  let metadata: JsonObject | null = null;
  try {
    metadata = obj(JSON.parse(str(obj(payload.view)?.private_metadata) ?? "null") as JsonValue);
  } catch {
    /* Only validated Slack URLs can be used for feedback. */
  }
  return {
    providerUserId,
    channelId:
      str(obj(payload.channel)?.id) ?? str(obj(payload.container)?.channel_id) ?? str(metadata?.c),
    triggerId: str(payload.trigger_id),
    responseUrl: responseUrlOf(payload.response_url) ?? responseUrlOf(metadata?.r),
  };
}
export interface NormalizedSlackPress {
  occurrence: NormalizedOccurrence;
  transient: SlackPressContext;
}
function metadataToken(view: JsonObject | null): string | null {
  const raw = str(view?.private_metadata);
  if (!raw) return null;
  const direct = parseSlackCapabilityValue(raw);
  if (direct) return raw;
  try {
    const value: JsonValue = JSON.parse(raw) as JsonValue;
    return isJsonObject(value) ? str(value.capability) : null;
  } catch {
    return null;
  }
}

/** Only signed capability controls enter this path; legacy tokens never fall through. */
export function normalizeSlackPress(
  integration: SlackAccountIntegrationRow,
  payload: JsonObject,
  receivedAt = new Date(),
): NormalizedSlackPress | null {
  const providerUserId = actorId(payload);
  const type = str(payload.type);
  if (!providerUserId || !type) return null;
  const view = obj(payload.view);
  let raw: string | null = null;
  let actionTimestamp: string | null = null;
  let state: JsonValue = null;
  if (type === "block_actions") {
    for (const candidate of Array.isArray(payload.actions) ? payload.actions : []) {
      const action = obj(candidate);
      const value = str(action?.value) ?? str(obj(action?.selected_option)?.value);
      if (value && parseSlackCapabilityValue(value)) {
        raw = value;
        actionTimestamp = str(action?.action_ts);
        break;
      }
    }
  } else if (type === "view_submission") {
    raw = metadataToken(view);
    state = obj(view?.state)?.values ?? null;
  } else if (type === "shortcut" || type === "message_action") raw = str(payload.callback_id);
  else return null;
  const target = raw ? parseSlackCapabilityValue(raw) : null;
  if (
    !target ||
    target.kind === "breakout.attach" ||
    Buffer.byteLength(JSON.stringify(state), "utf8") > 65_535
  )
    return null;
  const transient = slackPressContext(payload);
  if (!transient) return null;
  const channelId = transient.channelId;
  const message = obj(payload.message);
  let modalThreadTs: string | null = null;
  if (type === "view_submission") {
    try {
      const metadata: JsonValue = JSON.parse(str(view?.private_metadata) ?? "null") as JsonValue;
      modalThreadTs = isJsonObject(metadata) ? str(metadata.threadTs) : null;
    } catch {
      /* Malformed private metadata cannot supply source coordinates. */
    }
  }
  const threadTs = str(message?.thread_ts) ?? str(message?.ts) ?? modalThreadTs;
  // Slack does not supply a universal interaction id. Hash its single-use trigger as transport identity.
  const occurrenceId = createHash("sha256")
    .update(
      JSON.stringify([
        type,
        providerUserId,
        actionTimestamp,
        transient.triggerId,
        str(view?.id),
        str(view?.hash),
        raw,
      ]),
    )
    .digest("hex");
  const safePayload: JsonObject = {
    interactionType: type,
    capability: { ...target },
    ...(channelId ? { channelId, channelType: channelId.startsWith("D") ? "im" : "channel" } : {}),
    ...(threadTs ? { threadTs } : {}),
    state,
    authenticatedActorProviderUserId: providerUserId,
  };
  return {
    transient,
    occurrence: {
      accountId: integration.accountId,
      provider: "slack",
      connectionKey: integration.id,
      occurrenceId: `press:${occurrenceId}`,
      payloadHash: createHash("sha256").update(JSON.stringify(safePayload)).digest("hex"),
      eventClass: "capability_press",
      receivedAt,
      routingKeys: [],
      capabilityTarget: target,
      authorityEvidence: {
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      },
      envelope: {
        provider: "slack",
        type: "slack.capability_press",
        actor: { providerUserId, isBot: false, machine: false },
        subject: {
          ...(channelId
            ? { channelId, channelType: channelId.startsWith("D") ? "im" : "channel" }
            : {}),
          ...(threadTs ? { threadTs } : {}),
        },
        receivedAt: receivedAt.toISOString(),
      },
      payload: safePayload,
    },
  };
}

/** Identity-only compatibility controls; DM choices require signed core capabilities. */
const DM_CHILD_ACTION_IDS: ReadonlySet<string> = new Set(["unc_identity_link", "result_card_link"]);
export function slackDmChildPayload(payload: JsonObject): JsonObject | null {
  if (payload.type !== "block_actions") return null;
  for (const value of Array.isArray(payload.actions) ? payload.actions : []) {
    const action = obj(value);
    const id = str(action?.action_id);
    if (action && id && DM_CHILD_ACTION_IDS.has(id)) return { ...payload, actions: [action] };
  }
  return null;
}
