import type { AppDb } from "@/server/db/client";
import {
  claimGitPushDeadlines,
  runClaimedGitPushDeadline,
} from "@/server/engine/git-push-requests";

export async function drainGitPushDeadlines(db: AppDb, now?: Date) {
  const claimed = await claimGitPushDeadlines(db, { limit: 200, now });
  for (const item of claimed) await runClaimedGitPushDeadline(db, item);
  return claimed.map(({ row }) => row.id);
}
