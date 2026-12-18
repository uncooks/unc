import { webhookRegistrationFailedSource } from "./checks/webhook-registration-failed";
import { externalFailureBlockedSource } from "./checks/external-failure-blocked";
import { providerDeliveryDegradedSource } from "./checks/provider-delivery-degraded";
import { duplicateGitEmailSource } from "@/server/notices/checks/duplicate-git-email";
import { missingGitIdentitySource } from "@/server/notices/checks/missing-git-identity";
import { instanceNoticeSource } from "@/server/notices/instance";

import { NOTICE_KIND_PATTERN, NOTICE_KINDS } from "@/lib/notices";

import type { NoticeSource } from "@/server/notices/types";

/**
 * Every built-in notice source, in display order within a severity level.
 * Downstream builds add theirs through `registerNoticeSource` below.
 *
 * EXTENSION CONTRACT — read before adding one. Sources in this array run on
 * three paths: server-rendering the `(app)` layout, every socket push in
 * `publishNoticesToConnectedMembers`, and once per `/ws/user` connect. All three
 * are latency-sensitive and two of them run per connected user, so a source that
 * does off-instance I/O — the unc.sh release feed is the one we know is coming —
 * must not be added here until those call paths gate it. A cheap DB read is
 * fine; a network round trip is not.
 */
export const NOTICE_SOURCES: readonly NoticeSource[] = [
  webhookRegistrationFailedSource,
  externalFailureBlockedSource,
  providerDeliveryDegradedSource,
  duplicateGitEmailSource,
  missingGitIdentitySource,
  instanceNoticeSource,
];

const REGISTRY_KEY = Symbol.for("unc.notices.sources");

/**
 * Sources added by downstream builds. On `globalThis` because the custom server
 * and the Next bundle load separate copies of this module: registration happens
 * in the first, while SSR and tRPC collect through the second.
 */
function registeredSources(): NoticeSource[] {
  const holder = globalThis as { [REGISTRY_KEY]?: NoticeSource[] };
  holder[REGISTRY_KEY] ??= [];
  return holder[REGISTRY_KEY];
}

/**
 * @public Downstream builds call this from server.ts.
 * Adds a notice source whose kinds `collectNotices`, the `/ws/user` wire schema
 * and `user.dismissNotice` all accept. The `NOTICE_SOURCES` extension contract
 * applies. Each kind must match `NOTICE_KIND_PATTERN` and be claimed by no
 * built-in or other registered source. Returns an unregister function.
 */
export function registerNoticeSource(source: NoticeSource): () => void {
  const registered = registeredSources();
  for (const kind of source.kinds) {
    if (!NOTICE_KIND_PATTERN.test(kind)) throw new Error(`Invalid notice kind ${kind}`);
    if ((NOTICE_KINDS as readonly string[]).includes(kind))
      throw new Error(`Notice kind ${kind} is built in`);
    if (registered.some((other) => other.kinds.includes(kind)))
      throw new Error(`Notice kind ${kind} is already registered`);
  }
  registered.push(source);
  return () => {
    const index = registered.indexOf(source);
    if (index !== -1) registered.splice(index, 1);
  };
}

/** Built-in sources in display order, then registered ones in registration order. */
export function noticeSources(): readonly NoticeSource[] {
  return [...NOTICE_SOURCES, ...registeredSources()];
}

function isKnownNoticeKind(kind: string): boolean {
  return (
    (NOTICE_KINDS as readonly string[]).includes(kind) ||
    registeredSources().some((source) => source.kinds.includes(kind))
  );
}

/**
 * Split a dismissal key back into its parts, or null when it is not one of ours.
 * `dismissNotice` gates on this so the dismissals table cannot be used as free
 * user-controlled storage: the kind must be built in or registered, and the
 * account must be the caller's own.
 */
export function parseNoticeKey(key: string): { kind: string; accountId: string } | null {
  const [kind, accountId] = key.split(":");
  if (kind === undefined || accountId === undefined || accountId.length === 0) return null;
  if (!isKnownNoticeKind(kind)) return null;
  if (
    kind === "externalFailureBlocked" &&
    !/^externalFailureBlocked:[^:]+:[a-z_]+:(task|project|integration):[^:]+$/.test(key)
  )
    return null;
  return { kind, accountId };
}
