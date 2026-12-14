import { wrapSlackInbound, ensureInboundFailureRegistry } from "../routing/external-failure";
import type { SlackAccountIntegrationRuntime } from "./provider-storage";
// Who wrote this Slack message, as the TRANSCRIPT should show them.
//
// This is a display snapshot and nothing else. Authorization keys on
// `external_identities` (`identity.ts`) and never on anything here — the two
// fields this module produces are a name and a picture, both provider state,
// both attacker-controllable in the sense that anyone can set their own Slack
// profile.
//
// ## Why a snapshot at all, when `directory-cache.ts` says not to persist
//
// That file's rule is about IDENTITY: a Slack display name must not become a
// stale second source of truth for who somebody is. The transcript has the
// opposite requirement — it renders history, and a message shown next month
// should carry the name and face the room saw when it was written, not a
// re-resolution that is one rename away from misattributing it. Participant
// resolution (`participants.ts`) still answers "who is in this room" live.
//
// ## Cost
//
// One CACHED `users.info` per distinct human per five minutes, and it is spent
// only after routing has decided to persist the message — never for traffic we
// drop. Bot authors cost nothing: `username` and `bot_profile.icons` ride the
// event payload itself.
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { isSlackBotMessage, isSlackUserId, type SlackClient, type SlackMessage } from "./client";
import { resolveSlackUserCached } from "./directory-cache";
import { sanitizeDisplayName, slackUserDisplayName } from "./display-name";

export interface SlackAuthorPresentation {
  /** Sanitized Slack display name at ingest time. */
  externalUserName?: string;
  /** Slack-hosted avatar URL at ingest time. */
  externalUserImage?: string;
}

/**
 * Hosts an avatar URL may come from.
 *
 * The URL arrives inside a Slack API response rather than out of message text,
 * but it is still a value a workspace can influence, and it ends up as an
 * `<img src>` in every viewer's browser — an arbitrary origin there is an
 * outbound request (and a tracking pixel) on behalf of a reader who only opened
 * a task. Slack serves avatars from its own CDN and falls back to Gravatar for
 * users who never uploaded one; anything else is dropped and the row degrades
 * to initials.
 */
const AVATAR_HOSTS = [".slack-edge.com", ".slack.com", "secure.gravatar.com"];

export function slackAvatarUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  const allowed = AVATAR_HOSTS.some((suffix) =>
    suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix,
  );
  return allowed ? url.toString() : undefined;
}

function present(name: string | undefined, image: string | undefined): SlackAuthorPresentation {
  const clean = name ? sanitizeDisplayName(name) : "";
  const avatar = slackAvatarUrl(image);
  return {
    ...(clean ? { externalUserName: clean } : {}),
    ...(avatar ? { externalUserImage: avatar } : {}),
  };
}

/** `bot_profile.icons.image_72` off the raw event payload. No API call. */
function botIcon(botProfile: JsonObject | undefined): string | undefined {
  const icons = botProfile?.icons;
  if (icons === undefined || !isJsonObject(icons)) return undefined;
  return jsonStringField(icons, "image_72") ?? jsonStringField(icons, "image_48") ?? undefined;
}

/**
 * Resolve the author snapshot for one inbound message.
 *
 * FAIL-SOFT by contract: every failure returns an empty snapshot, because the
 * caller is on the routing path and a missing avatar must never cost a human
 * their message. The transcript degrades to the mapped unc member, then to the
 * raw Slack id.
 */
export async function resolveSlackAuthorPresentation(args: {
  db: AppDb;
  client: SlackClient;
  integration: SlackAccountIntegrationRuntime;
  message: SlackMessage;
}): Promise<SlackAuthorPresentation> {
  const { message } = args;
  if (isSlackBotMessage(message)) {
    const botProfile =
      message.bot_profile !== undefined && isJsonObject(message.bot_profile)
        ? message.bot_profile
        : undefined;
    const name =
      message.username ??
      (botProfile ? (jsonStringField(botProfile, "name") ?? undefined) : undefined);
    return present(name, botIcon(botProfile));
  }
  const userId = message.user;
  if (!userId || !isSlackUserId(userId)) return {};
  try {
    ensureInboundFailureRegistry();
    const client = wrapSlackInbound(
      args.db,
      args.client,
      args.integration,
      "slack_inbound_metadata",
    );
    const user = await resolveSlackUserCached(args.db, client, args.integration.id, userId);
    return present(slackUserDisplayName(user), user.profile?.image_72 ?? user.profile?.image_48);
  } catch (error) {
    console.warn(
      `[slack-author] profile resolution failed (${error instanceof Error ? error.name : "unknown"}) — rendering without a Slack name`,
    );
    return {};
  }
}
