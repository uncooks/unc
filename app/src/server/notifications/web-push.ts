/**
 * Web Push configuration and lazy initialisation.
 *
 * `getWebPush()` returns the `web-push` module initialised with VAPID
 * credentials only when all three required env vars are present.  Returns
 * `null` when push is not configured so callers can skip delivery silently.
 */
import { publicFetch, requirePublicHttpUrl } from "@/server/network/public-fetch";
import type webPushType from "web-push";
import { serverEnv } from "@/env/server";
import { hrefFor, isTenantOrigin, parseTenantHost, type EntityTarget } from "@/lib/tenant-host";
import { getUrlPolicy } from "@/server/routing/url-policy";
import type { NotificationSeverity } from "@/lib/notification-categories";

let _cached: typeof webPushType | null | undefined = undefined;

/**
 * Return the configured `web-push` module, or `null` if VAPID keys are
 * missing.  The result is memoised after the first call.
 */
export function getWebPush(): typeof webPushType | null {
  if (_cached !== undefined) return _cached;

  const env = serverEnv();
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = env;

  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) {
    _cached = null;
    return null;
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const wp = require("web-push") as typeof webPushType;
  wp.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  _cached = wp;
  return wp;
}

const WEB_PUSH_REQUEST_TIMEOUT_MS = 10_000;

/** web-push handles encryption and VAPID; publicFetch owns DNS and the socket. */
export async function sendPublicPush(
  provider: typeof webPushType,
  subscription: webPushType.PushSubscription,
  payload: string,
): Promise<void> {
  const url = requirePublicHttpUrl(subscription.endpoint, { httpsOnly: true });
  const { method, headers, body } = provider.generateRequestDetails(
    { ...subscription, endpoint: url.href },
    payload,
  );
  const response = await publicFetch(
    url.href,
    {
      method,
      headers,
      body: new Uint8Array(body),
    },
    { httpsOnly: true, totalDeadlineMs: WEB_PUSH_REQUEST_TIMEOUT_MS },
  );
  // Status is authoritative; push response bodies are not consumed.
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok)
    throw Object.assign(new Error("Push provider rejected request"), {
      statusCode: response.status,
    });
}

/** True when all three VAPID_* env vars are present and push is usable. */
export function isPushConfigured(): boolean {
  return getWebPush() !== null;
}

/** Reset memoised instance — for tests only. */
export function _resetWebPushForTests(): void {
  _cached = undefined;
}

export interface NotificationPushPayloadInput {
  id: string;
  taskId: string;
  accountId: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  url: string;
}

/** Resolve a canonical persisted URL at delivery time for the origin that owns the subscription. */
export function resolvePushUrl(
  target: EntityTarget | null,
  persistedUrl: string,
  subscriptionOrigin: string | null,
): string {
  const policy = getUrlPolicy();
  if (!policy.subdomains && !subscriptionOrigin) return persistedUrl;
  const original = new URL(persistedUrl, policy.canonicalOrigin);
  if (!target) return original.href;
  const origin =
    subscriptionOrigin && isTenantOrigin(subscriptionOrigin, policy)
      ? subscriptionOrigin
      : policy.canonicalOrigin;
  const tenantSlug = parseTenantHost(new URL(origin).host, policy);
  const href = hrefFor(
    { ...target, canonicalPath: target.canonicalPath + original.search + original.hash },
    { policy, tenantSlug },
  );
  return new URL(href, origin).href;
}

/** Both formats carry the same task ack URL and per-account card identity. */
export function buildPushPayload(
  input: NotificationPushPayloadInput,
  declarative = serverEnv().UNC_PUSH_DECLARATIVE === "1",
) {
  const url = new URL(input.url, serverEnv().UNC_PUBLIC_URL);
  url.searchParams.set("unc_ack", input.id);
  const tag = `unc:${input.taskId}:${input.severity}`;
  return declarative
    ? {
        web_push: 8030 as const,
        notification: { title: input.title, body: input.body, navigate: url.href, tag },
        unc: { notificationId: input.id, accountId: input.accountId },
      }
    : {
        title: input.title,
        body: input.body,
        url: url.href,
        tag,
        notificationId: input.id,
        accountId: input.accountId,
      };
}
