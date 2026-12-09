import { sql } from "drizzle-orm";
import { userNotifications } from "@/server/db/schema";
import { registerExternalRowOwner } from "@/server/external-failure/row-owner";
import type { ExternalCauseKey } from "@/server/external-failure";
export function pushFailureKey(endpoint: string): ExternalCauseKey {
  return {
    accountId: null,
    system: "web_push",
    scopeKey: `push:${new URL(endpoint).origin}`,
    credentialKey: "none",
    workKind: "web_push:sendNotification",
  };
}
registerExternalRowOwner({
  kind: "web_push",
  table: userNotifications,
  id: userNotifications.id,
  ownerKind: "user_notifications",
  error: userNotifications.pushRetryLastError,
  match: (cause) =>
    sql`${userNotifications.pushStatus} = 'queued' AND EXISTS (SELECT 1 FROM user_push_subscriptions s WHERE s.user_id = ${userNotifications.userId} AND s.endpoint LIKE ${cause.scopeKey.slice(5) + "/%"})`,
  eligible: sql`${userNotifications.pushClaimToken} IS NULL OR ${userNotifications.pushClaimedUntil} <= clock_timestamp()`,
  settle: {
    pushStatus: "failed",
    pushDueAt: null,
    pushRetryGaveUpAt: sql`clock_timestamp()`,
    pushRetryLastError: "external_cause_blocked",
    pushLastError: "external_cause_blocked",
    pushClaimToken: null,
    pushClaimedUntil: null,
  },
  reviveEligible: sql`${userNotifications.state} = 'pending'`,
  revive: {
    pushStatus: "queued",
    pushDueAt: sql`clock_timestamp()`,
    pushRetryGaveUpAt: null,
    pushRetryFirstFailedAt: null,
    pushRetryNotBefore: null,
    pushRetryAttempts: 0,
    pushRetryLastError: null,
    pushLastError: null,
  },
});
