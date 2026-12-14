import type { AppDb } from "@/server/db/client";
import type { Notice } from "@/lib/notices";

/**
 * What a notice source gets to look at. `now` is a parameter rather than a call
 * to `new Date()` inside the source so the mute boundary is testable without a
 * fake clock.
 *
 * `accountId` is the viewer's ACTIVE organization, and may be null (a session
 * without one). A source must return `[]` in that case rather than widening its
 * scope — notices are account-scoped, and the bar is rendered against whichever
 * org the viewer is currently looking at.
 */
export interface NoticeContext {
  /**
   * The root handle, never a transaction — and the type says so on purpose.
   * `collectNotices` runs its own reads, so calling it while a caller holds a
   * transaction would check out a second pooled connection under the first,
   * which is the starvation shape `db/client.ts` warns about.
   */
  db: AppDb;
  userId: string;
  accountId: string | null;
  now: Date;
}

/**
 * One condition the app can raise. A source states whether the condition holds
 * and phrases it; it knows nothing about mutes, which `collect.ts` applies.
 */
export interface NoticeSource {
  /**
   * Every kind this source can raise. Built-in sources list `NOTICE_KINDS`
   * entries; a registered source claims fresh names (see `registerNoticeSource`).
   */
  kinds: readonly string[];
  run(ctx: NoticeContext): Promise<Notice[]>;
}
