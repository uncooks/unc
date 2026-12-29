import type { AppDb } from "@/server/db/client";
import {
  claimDueNotificationPushes,
  sendClaimedNotificationPush,
  type NotificationPushSenderOptions,
} from "@/server/notifications/push-sender";

export async function sendDueTestPushes(
  db: AppDb,
  options: NotificationPushSenderOptions = {},
): Promise<void> {
  const claims = await claimDueNotificationPushes(db, { now: options.now });
  await Promise.all(claims.map((claim) => sendClaimedNotificationPush(db, claim, options)));
}
