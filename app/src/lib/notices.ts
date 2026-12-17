/**
 * Global notices — the persistent statements the shell shows in a bar at the top
 * of the page, about the instance rather than about a task.
 *
 * Deliberately NOT called "notification": that word already means web push here
 * (`server/notifications/`, `users.notificationPrefs`, the account Notifications
 * tab, `taskHandoffs`). `integrationOutbox` and task input notices
 * are also unrelated, so every symbol in this feature carries a full prefix.
 *
 * A notice that reaches the client is a notice to SHOW. Mutes live in
 * `notice_dismissals` and are resolved by `server/notices/collect.ts`; they never
 * cross the wire, so there is no second evaluator and no visibility predicate to
 * keep in sync between the halves.
 */

/**
 * Every built-in condition. One entry per file in `server/notices/checks/`.
 * Downstream builds add kinds through `registerNoticeSource`
 * (`server/notices/registry.ts`) instead of editing this list.
 */
export const NOTICE_KINDS = [
  "webhookRegistrationFailed",
  "externalFailureBlocked",
  "providerDeliveryDegraded",
  "duplicateGitEmail",
  "missingGitIdentity",
  "serverRestarting",
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** Shape of every kind name, built-in or registered. Keys split on `:`, so none may contain one. */
export const NOTICE_KIND_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;

/**
 * Kinds raised for the whole instance through `server/notices/instance.ts`
 * rather than derived per account. They outrank every level in the bar: a
 * restart has to read over a standing git warning, whatever tone either uses.
 */
export const INSTANCE_NOTICE_KINDS: readonly NoticeKind[] = ["serverRestarting"];

/** Kinds `user.dismissNotice` refuses. Their notices carry `dismissible: false`. */
export const UNDISMISSIBLE_NOTICE_KINDS: readonly NoticeKind[] = ["serverRestarting"];

/** Severity. Drives the bar's background, ink and glyph — see `notice-bar.tsx`. */
export const NOTICE_LEVELS = ["error", "warning", "info"] as const;
export type NoticeLevel = (typeof NOTICE_LEVELS)[number];

/**
 * What the bar does when clicked. A serializable union rather than a callback,
 * because notices are built on the server and travel over `/ws/user`.
 */
export type NoticeAction =
  | { type: "accountSettings"; tab: string; label: string }
  | {
      type: "projectSettings";
      projectId: string;
      tab: "general";
      focus: "webhook";
      remoteId?: string;
      label: string;
    }
  | { type: "externalFailureRetry"; noticeKey: string; label: string }
  | { type: "href"; href: string; label: string };

export interface Notice {
  /**
   * Dismissal identity: `${kind}:${accountId}:${discriminator}`. Stable for as
   * long as the condition is, and org-scoped so muting a notice in one account
   * does not silence the same condition in another.
   */
  key: string;
  /** A built-in `NoticeKind` or a kind claimed through `registerNoticeSource`. */
  kind: string;
  level: NoticeLevel;
  /** One sentence, plain text. Clamped in the bar; the full string goes on `title`. */
  message: string;
  /**
   * The shape of the condition, distinct from `key`. The key changes when the
   * subject changes, so moving off a condition simply removes the notice. The
   * fingerprint covers the transition the key cannot express — same subject, a
   * materially different condition — and defeats a live mute when it changes.
   */
  fingerprint: string;
  action?: NoticeAction;
  href?: string;
  /** `false` hides the bar's dismiss button. Absent means dismissible. */
  dismissible?: false;
  /** The condition is resolving on its own: the bar's bottom edge runs an
   *  indeterminate progress line. */
  progress?: "indeterminate";
}

/** `error` first, then `warning`, then `info`; ties keep registry order. */
const LEVEL_RANK: Record<NoticeLevel, number> = { error: 0, warning: 1, info: 2 };

function noticeRank(notice: Notice): number {
  // Instance kinds sit below every level rank, so they sort first.
  return (INSTANCE_NOTICE_KINDS as readonly string[]).includes(notice.kind)
    ? -1
    : LEVEL_RANK[notice.level];
}

/**
 * Stable sort: instance notices first, then by severity. The bar renders `[0]`
 * and counts the rest.
 */
export function sortNoticesByLevel(notices: readonly Notice[]): Notice[] {
  return [...notices].sort((a, b) => noticeRank(a) - noticeRank(b));
}
