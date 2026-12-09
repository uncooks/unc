import { createHmac, timingSafeEqual } from "node:crypto";

function constantTimeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Stored whsec_ keys require Standard Webhooks authentication on every delivery. */
export function verifyGitlabWebhook(
  body: string,
  secret: string,
  headers: Headers,
  nowMs: number = Date.now(),
): boolean {
  if (!secret.startsWith("whsec_"))
    return secret.length > 0 && constantTimeEqual(headers.get("x-gitlab-token") ?? "", secret);

  // https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures || !/^[0-9]+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(nowMs / 1000 - seconds) > 300) return false;
  const encodedKey = secret.slice(6);
  // Buffer's decoder accepts malformed input; require canonical padded base64.
  const key = Buffer.from(encodedKey, "base64");
  if (!key.length || key.toString("base64") !== encodedKey) return false;
  const digest = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  const expected = `v1,${digest}`;
  return signatures.split(/\s+/).some((signature) => constantTimeEqual(signature, expected));
}
