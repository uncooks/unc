import { eq } from "drizzle-orm";
import { noticeDismissals } from "@/server/db/schema";
import { sortNoticesByLevel, type Notice } from "@/lib/notices";
import { noticeSources } from "@/server/notices/registry";
import type { NoticeContext } from "@/server/notices/types";

/**
 * The whole server-side surface of the notice system. SSR (`(app)/layout.tsx`),
 * the socket publisher and the `/ws/user` connect frame all call this one
 * function, so there is no second code path that can disagree with it.
 *
 * The server is the sole authority on visibility: what this returns is what the
 * bar shows. Mute state stays here and never crosses the wire, so the client
 * holds no visibility logic and there is no predicate to keep in sync.
 *
 * Errors propagate. A broken source must fail loudly rather than silently
 * emptying the bar — with one exception, the connect path in
 * `server/ui/user-connection.ts`, where a throw would close the socket and turn
 * into a reconnect storm; that caller catches.
 */
export async function collectNotices(ctx: NoticeContext): Promise<Notice[]> {
  const raised = (await Promise.all(noticeSources().map((source) => source.run(ctx)))).flat();
  if (raised.length === 0) return [];

  const dismissals = await ctx.db
    .select({
      noticeKey: noticeDismissals.noticeKey,
      fingerprint: noticeDismissals.fingerprint,
      mutedUntil: noticeDismissals.mutedUntil,
    })
    .from(noticeDismissals)
    .where(eq(noticeDismissals.userId, ctx.userId));

  const muted = new Map(dismissals.map((d) => [d.noticeKey, d]));

  return sortNoticesByLevel(
    raised.filter((notice) => {
      const dismissal = muted.get(notice.key);
      if (!dismissal) return true;
      // A changed fingerprint means the condition is materially new, so it
      // re-raises immediately rather than waiting for the mute to lapse.
      if (dismissal.fingerprint !== notice.fingerprint) return true;
      return dismissal.mutedUntil <= ctx.now;
    }),
  );
}
