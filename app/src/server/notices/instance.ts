import type { Notice, NoticeAction, NoticeKind, NoticeLevel } from "@/lib/notices";
import type { NoticeContext, NoticeSource } from "@/server/notices/types";

/**
 * Instance-wide notices: statements about this server process rather than about
 * an account, raised and cleared in memory. The shutdown handler raises
 * `serverRestarting` here; admin broadcasts and update notices raise their own
 * entries the same way, or add a DB-backed source when the statement has to
 * outlive the process or reach other instances.
 *
 * Raising or clearing does no I/O. The caller publishes afterwards: the shutdown
 * path through `broadcastNoticesToAllSockets`, a long-lived broadcast through
 * `publishNoticesToAllConnected`.
 */
export interface InstanceNotice {
  /** Unique within the store. Becomes the last segment of every per-account key. */
  id: string;
  kind: NoticeKind;
  level: NoticeLevel;
  message: string;
  fingerprint: string;
  action?: NoticeAction;
  dismissible?: false;
  progress?: "indeterminate";
}

// On globalThis because the custom server and the Next bundle each load their
// own copy of this module: shutdown raises through the first, while SSR and
// tRPC publishes collect through the second. Both must read the same entries.
const g = globalThis as { __uncInstanceNotices?: Map<string, InstanceNotice> };
g.__uncInstanceNotices ??= new Map();
const raised = g.__uncInstanceNotices;

export function raiseInstanceNotice(notice: InstanceNotice): void {
  raised.set(notice.id, notice);
}

export function clearInstanceNotice(id: string): void {
  raised.delete(id);
}

/**
 * The raised instance notices as one account sees them. The key stays in the
 * `${kind}:${accountId}:${discriminator}` shape, so `parseNoticeKey` and
 * per-account mutes apply to dismissible ones unchanged.
 */
export function listInstanceNoticesFor(accountId: string): Notice[] {
  return [...raised.values()].map(({ id, ...notice }) => ({
    ...notice,
    key: `${notice.kind}:${accountId}:${id}`,
  }));
}

/** Test hook: drop every raised notice. */
export function resetInstanceNoticesForTests(): void {
  raised.clear();
}

export const instanceNoticeSource: NoticeSource = {
  kinds: ["serverRestarting"],
  run(ctx: NoticeContext): Promise<Notice[]> {
    if (ctx.accountId === null) return Promise.resolve([]);
    return Promise.resolve(listInstanceNoticesFor(ctx.accountId));
  },
};
