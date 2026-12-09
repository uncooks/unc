import type { NoticeSource } from "../types";
import { externalFailureGroups } from "@/server/external-failure/surfacing";
export const externalFailureBlockedSource: NoticeSource = {
  kinds: ["externalFailureBlocked"],
  async run(ctx) {
    if (!ctx.accountId) return [];
    return (await externalFailureGroups(ctx.db, ctx.accountId, ctx.userId))
      .slice(0, 3)
      .map((group) => ({
        key: group.key,
        kind: "externalFailureBlocked",
        level: "warning" as const,
        message: `${group.provider}: ${group.reason}. ${group.hint ?? "Check logs for details."}`,
        fingerprint: group.blockedAt.toISOString(),
        ...(group.href ? { href: group.href } : {}),
        // Participants get the bar's Open task link only: an `href` action to the
        // same task would render a second, identical control.
        ...(group.admin
          ? {
              action: {
                type: "externalFailureRetry" as const,
                noticeKey: group.key,
                label: "Retry",
              },
            }
          : {}),
      }));
  },
};
