import { sql } from "drizzle-orm";
import { slackInstallationBlockedSql } from "./external-work";
// Short-lived `users.info` cache.
//
// Identity resolution is LAZY-FIRST, not roster-first: `users.list` "won't
// return users from other workspaces", so a Slack Connect or cross-workspace
// participant is resolvable ONLY by `users.info` on the id we actually saw.
// That is a design constraint, not an optimisation — which means `users.info`
// sits on read paths (thread participants, ask_user recipient resolution) that
// can run several times a minute on the same handful of ids.
//
// So: a small TTL cache, in memory only. The PROFILE stays here and nowhere
// else — `is_restricted`, the email, the avatar URLs. Those are read by write
// paths that already hold a Slack client and can simply ask again, and
// persisting an email and two avatar URLs would take on the identity pruning
// discipline `external_identities` deliberately avoids by storing no profile
// data at all. The one profile fact persisted next to the handle is the person
// verdict (`is_bot`/`deleted` folded into one boolean): an outbound post reads
// it to decide whether a mentioned id may be pinged, without a Slack call.
//
// ## The HANDLE is written through to the database, and that is not the same
//
// A process-local map is a latency cache, not a system of record. It cannot be
// the authority for anything a RENDER path needs, because a render path may not
// call Slack — and once the app runs as more than one instance, its
// invalidation is process-local too: one instance drops an entry on
// `user_change` while another serves the old handle until its own TTL expires.
//
// So every resolve also writes the display name to `account_integration_entities`
// (`server/integrations/entity-names.ts`), which is shared, survives a restart,
// and is what will let `<@U04…>` render as `@robin`. That write is BEST EFFORT
// and can never fail a Slack flow — see `resolveSlackUserCached`.
//
// `user_change` for a MAPPED id invalidates the entry here and expires the row
// there; unmapped ids never reach here at all (see `handleUserChangeEvent`).
//
// ## Two writers, and the second one exists because of who the first misses
//
// `resolveSlackUserCached` fills a handle as a side effect of somebody being
// resolved for another reason — an inbound message's author, a participant
// lookup, an identity offer. That covers everyone who SPEAKS and nobody else,
// so `refreshSlackUserNames` (bottom of this file) fills the people a message
// mentions, off the inbound path after delivery.
import type { AppDb } from "@/server/db/client";
import {
  claimEntityNameRefresh,
  completeEntityNameRefresh,
  writeEntityName,
  type EntityNameKey,
} from "@/server/integrations/entity-names";
import { isSlackBotUser, type SlackClient, type SlackUser } from "./client";
import { sanitizeDisplayName, slackUserDisplayName } from "./display-name";

const TTL_MS = 5 * 60_000;

interface CacheEntry {
  user: SlackUser;
  expiresAt: number;
}

// HMR-safe: a dev-server module reload must not orphan the cache.
const globalRef = globalThis as typeof globalThis & {
  __uncSlackUserCache?: Map<string, CacheEntry>;
};
const cache: Map<string, CacheEntry> =
  globalRef.__uncSlackUserCache ?? new Map<string, CacheEntry>();
globalRef.__uncSlackUserCache = cache;

function key(accountIntegrationId: string, userId: string): string {
  return `${accountIntegrationId}:${userId}`;
}

/**
 * Whether a `users.info` answer for `userId` shows an active human.
 *
 * Undefined when the answer is not about that id (Slack answered `ok` with a
 * malformed or foreign user): that verifies nobody and must not be cached.
 */
export function slackUserPersonVerdict(user: SlackUser, userId: string): boolean | undefined {
  if (user.id !== userId) return undefined;
  return !isSlackBotUser(user) && user.deleted !== true;
}

/** The entity key for one Slack user's handle. */
export function slackUserKey(accountIntegrationId: string, userId: string): EntityNameKey {
  return { accountIntegrationId, kind: "user", externalId: userId };
}

/**
 * `users.info`, cached — and, on a real fetch, written through to the shared
 * handle directory.
 *
 * `db` is a REQUIRED argument rather than an optional one. An optional `db`
 * would silently no-op at whichever call site forgot it, which is how a feature
 * ships half-populated and nobody notices until a reader sees a raw id.
 *
 * **The write-through is best effort and cannot fail this call.** Every caller
 * is doing something that matters more than a name: resolving a thread's
 * participants, deciding whether to offer somebody an identity link, snapshotting
 * an author onto an inbound message. A cache write that threw would turn a
 * successful `users.info` into a failed participant resolution. So it is caught
 * here, logged by error name only, and the resolved user is returned either way.
 *
 * Only the `users.info` path writes, and only an answer about `userId`: the
 * name (null when Slack has none) and the person verdict. A hit on the
 * in-memory map means the database already heard about this person within the
 * TTL.
 */
export async function resolveSlackUserCached(
  db: AppDb,
  client: SlackClient,
  accountIntegrationId: string,
  userId: string,
  opts: { signal?: AbortSignal; now?: () => number } = {},
): Promise<SlackUser> {
  const k = key(accountIntegrationId, userId);
  const hit = cache.get(k);
  const t = (opts.now ?? Date.now)();
  if (hit && hit.expiresAt > t) return hit.user;
  const user = await client.usersInfo(userId, opts.signal ? { signal: opts.signal } : undefined);
  cache.set(k, { user, expiresAt: t + TTL_MS });
  const raw = slackUserDisplayName(user);
  const name = raw ? sanitizeDisplayName(raw) : "";
  const isPerson = slackUserPersonVerdict(user, userId);
  // An answer about some other id names nobody; a nameless one still carries a verdict.
  if (isPerson !== undefined) {
    try {
      await writeEntityName(db, slackUserKey(accountIntegrationId, userId), name || null, {
        isPerson,
      });
    } catch (error) {
      console.warn(
        `[slack-directory] could not cache a display name (${
          error instanceof Error ? error.name : "unknown error"
        })`,
      );
    }
  }
  return user;
}

export function invalidateSlackUser(accountIntegrationId: string, userId: string): void {
  cache.delete(key(accountIntegrationId, userId));
}

/** Test seam — the cache is process-global, so suites must be able to reset it. */
export function clearSlackUserCache(): void {
  cache.clear();
}

/** Max ids one message is allowed to fill. Past this it is not addressing people. */
const MAX_FILLED_MENTIONS = 8;

/**
 * Fill the handles of people a message MENTIONED but who have not spoken.
 *
 * Every other writer of a `user` row hangs off somebody being resolved for a
 * reason of its own — an inbound message's author, a participant lookup, an
 * identity offer. So a person who talks in the thread is cached and a person
 * who is @-mentioned to pull them INTO it is not, which is the mention a
 * transcript most often has to render.
 *
 * Runs off the inbound path after delivery, like `refreshSlackChannelName` and
 * for the same reason: a `users.info` in front of the delivery would put a Slack
 * round trip between a person typing and an agent hearing them.
 *
 * ## Per id, and failing alone
 *
 * The claim is per id, so the twin `message.*`/`app_mention` deliveries of one
 * mention cost one call between them, and a name filled inside the TTL costs
 * none. The try/catch is per id too: a `user_not_found` on the first mention
 * must not cost the second one its name.
 *
 * Sequential rather than parallel. Nothing waits on this, so a burst of
 * `users.info` buys latency nobody is measuring and spends a rate-limit bucket
 * shared with participant resolution. `signal` bounds the whole batch: once it
 * aborts, no further id is claimed, so no lease is left waiting on a call that
 * was never made.
 *
 * Each answer also stores the person verdict, which is what lets a later post
 * decide whether it may ping a mentioned id without asking Slack again.
 */
export async function refreshSlackUserNames(
  db: AppDb,
  args: {
    accountIntegrationId: string;
    userIds: readonly string[];
    client: SlackClient;
    signal?: AbortSignal;
  },
): Promise<void> {
  for (const userId of args.userIds.slice(0, MAX_FILLED_MENTIONS)) {
    if (args.signal?.aborted) break;
    const key = slackUserKey(args.accountIntegrationId, userId);
    try {
      const claim = await claimEntityNameRefresh(db, key, {
        predicate: sql`NOT ${slackInstallationBlockedSql(args.accountIntegrationId)}`,
      });
      if (!claim) continue;
      const user = await args.client.usersInfo(
        userId,
        args.signal ? { signal: args.signal } : undefined,
      );
      const isPerson = slackUserPersonVerdict(user, userId);
      // An answer about some other id names nobody: leave the claim to lapse.
      if (isPerson === undefined) continue;
      const raw = slackUserDisplayName(user);
      const name = raw ? sanitizeDisplayName(raw) : "";
      // Conditional on still holding the claim: a `user_change` or a resolve
      // that landed while this call was on the wire is newer than this answer.
      await completeEntityNameRefresh(db, key, name === "" ? null : name, claim, { isPerson });
    } catch (error) {
      console.warn(
        `[slack-directory] could not fill a mentioned display name (${
          error instanceof Error ? error.name : "unknown error"
        })`,
      );
    }
  }
}
