// Is this message one of OURS?
//
// This is the check that fails silently in the worst way if it is written the
// obvious way, so the rule is stated first: **key on `bot_id` / `app_id`, never
// on `user`.**
//
// Persona'd and plain bot messages have different shapes (confirmed against Slack):
//
//   | field         | persona'd (`username` set) | plain bot message |
//   |---------------|----------------------------|-------------------|
//   | `subtype`     | `"bot_message"`            | absent            |
//   | `user`        | **ABSENT**                 | the bot user id   |
//   | `bot_profile` | absent                     | present           |
//   | `bot_id`/`app_id` | present                | present           |
//
// Every worker reply and every breakout message is persona'd, so a
// `user === bot_user_id` filter fails on EXACTLY the traffic it exists to catch
// and re-ingests our own posts as new tasks — a loop that looks like the app
// talking to itself.
//
// `integration.appId` is null on a fresh binding (`auth.test` does not return
// `app_id`; only the first outbound post caches it), which is why `bot_id` from
// `auth.test` is the fallback rather than an optimisation.

import {
  isSlackBotMessage,
  type SlackClient,
  type SlackMessage,
  type SlackWorkspaceRow,
} from "./client";

/** How long a resolved self-identity is reused before `auth.test` runs again. */
const SELF_TTL_MS = 60 * 60 * 1000;

export interface SlackSelfIdentity {
  botUserId: string;
  /** `B…`. From `auth.test`; null only when the call failed. */
  botId: string | null;
  /** `A…`. From the binding row; null until an outbound post or an inbound echo caches it. */
  appId: string | null;
}

interface CacheEntry {
  value: SlackSelfIdentity;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Test seam — the cache is process-global, so suites must be able to clear it. */
export function clearSlackSelfIdentityCache(): void {
  cache.clear();
}

/** Drop one installation's cached identity after an atomic credential rotation. */
export function invalidateSlackSelfIdentityCache(accountIntegrationId: string): void {
  cache.delete(accountIntegrationId);
}

function selfIdentityCacheKey(integration: SlackWorkspaceRow): string {
  if ("accountIntegrationId" in integration) {
    const accountIntegrationId = integration.accountIntegrationId;
    if (typeof accountIntegrationId !== "string" || accountIntegrationId.length === 0) {
      throw new Error("slack_binding_missing_account_integration");
    }
    return accountIntegrationId;
  }
  return integration.id;
}

/**
 * Resolve (and cache) who WE are in this workspace.
 *
 * Best-effort by construction: if `auth.test` fails we still return the
 * `botUserId` and `appId` we already hold, because suppression on a partial
 * identity is strictly better than no suppression, and the caller's own
 * "bot-authored messages are never directed" fence is what keeps a miss from
 * turning into a task.
 */
export async function resolveSlackSelfIdentity(
  integration: SlackWorkspaceRow,
  client: SlackClient,
  now: () => number = Date.now,
): Promise<SlackSelfIdentity> {
  const cacheKey = selfIdentityCacheKey(integration);
  const cached = cache.get(cacheKey);
  // An installation whose `appId` was cached since we last looked is a cheap win, and
  // ignoring it would keep suppression on the weaker key for an hour.
  if (
    cached &&
    cached.expiresAt > now() &&
    (cached.value.appId ?? null) === (integration.appId ?? null)
  ) {
    return cached.value;
  }
  let botId: string | null = null;
  try {
    botId = (await client.authTest()).bot_id ?? null;
  } catch (error) {
    console.warn(
      `[slack-echo] auth.test for integration ${cacheKey} failed (${error instanceof Error ? error.name : "unknown"}) — suppressing on app_id/bot_user_id only`,
    );
  }
  const value: SlackSelfIdentity = {
    botUserId: integration.botUserId,
    botId,
    appId: integration.appId,
  };
  cache.set(cacheKey, { value, expiresAt: now() + SELF_TTL_MS });
  return value;
}

/** Is this message one WE posted? */
export function isOwnSlackMessage(message: SlackMessage, self: SlackSelfIdentity): boolean {
  if (self.appId != null && message.app_id === self.appId) return true;
  if (self.botId != null && message.bot_id === self.botId) return true;
  // Last resort, and ONLY for a message already proven bot-authored: a plain
  // (non-persona'd) bot message of ours carries `user === bot_user_id`. Reading
  // `user` on its own would be the bug this module exists to prevent.
  return isSlackBotMessage(message) && message.user === self.botUserId;
}
