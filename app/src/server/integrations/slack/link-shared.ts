import { getUrlPolicy } from "@/server/routing/url-policy";
import { parseAppUrl, parseTenantHost } from "@/lib/tenant-host";
import { isJsonObject, jsonStringField, type JsonValue } from "@/lib/json-value";
import { parseEntityPath, type ParsedEntityPath } from "@/lib/entity-urls";
import { isSlackUserId } from "./client";
import { MAX_LINKS, MAX_LINK_URL_LENGTH } from "./state-payload";

export interface LinkSharedEvent {
  channel: string;
  user: string;
  messageTs: string;
  urls: string[];
}

/**
 * Is this URL one of ours, and what does it name?
 *
 * Query and fragment are ignored rather than rejected: `?tab=plan` is a real
 * link to the same task, and the unfurl map is keyed by the URL string Slack
 * sent, so the card still lands on the right link. Userinfo is rejected: a
 * credential-bearing URL is never ours to retain, even when its origin matches.
 */
export function parseUncUrl(rawUrl: string, origin: string): ParsedEntityPath | null {
  const policy = { ...getUrlPolicy(), canonicalOrigin: origin };
  const url = parseAppUrl(rawUrl, policy);
  if (!url) return null;
  const target = parseEntityPath(url.canonicalPath);
  if (url.origin === origin) return target;
  const tenantSlug = parseTenantHost(new URL(url.origin).host, policy);
  return target?.accountSlug === tenantSlug ? target : null;
}

/**
 * Read the parts of a posted-message `link_shared` we act on, keeping only our own entity links.
 *
 * `message_ts`, NOT `ts` — `link_shared` is the one subscribed event that names
 * its message differently. A composer preview (`source: "composer"`, channel
 * `COMPOSER`) describes an unposted draft with a synthetic `message_ts`: there is
 * nothing to decorate and the draft must not be retained, so it is dropped here.
 * Posted messages carry `source: "conversations_history"` (or none) and may
 * carry an `unfurl_id` too, which is not a draft signal.
 */
export function readLinkSharedEvent(
  event: Record<string, JsonValue>,
  origin: string,
): LinkSharedEvent | null {
  const channel = jsonStringField(event, "channel");
  const user = jsonStringField(event, "user");
  const messageTs = jsonStringField(event, "message_ts");
  const source = jsonStringField(event, "source");
  if (!channel || !user || !messageTs) return null;
  if (channel === "COMPOSER" || (source !== null && source !== "conversations_history"))
    return null;
  if (!isSlackUserId(user)) return null;

  const rawLinks = Array.isArray(event.links) ? event.links : [];
  const urls: string[] = [];
  const dropped = new Set<string>();
  for (const raw of rawLinks) {
    if (!isJsonObject(raw)) continue;
    const url = jsonStringField(raw, "url");
    if (!url || url.length > MAX_LINK_URL_LENGTH || !parseUncUrl(url, origin)) continue;
    // Deduped by exact string: Slack repeats a URL pasted twice, and the unfurl
    // map is keyed by URL anyway, so a duplicate would only cost a query.
    if (urls.includes(url)) continue;
    // Counted AFTER the dedupe and as a set of distinct URLs, so the number
    // logged is links that lost a card rather than raw array entries: a URL
    // pasted twice past the cap cost one card, not two.
    if (urls.length >= MAX_LINKS) dropped.add(url);
    else urls.push(url);
  }
  // Say so. Silence is right for a REFUSAL — an explanation is itself a
  // disclosure — but the cap is not a refusal, and eight pasted links drawing
  // five cards is otherwise indistinguishable from three of them failing a
  // conjunct. Nobody reading the channel can tell; this is the only record.
  if (dropped.size > 0) {
    console.info(
      `[slack-unfurl] message carried more than ${String(MAX_LINKS)} links; dropped ${String(dropped.size)} past the cap`,
    );
  }
  return urls.length > 0 ? { channel, user, messageTs, urls } : null;
}
