// What a provider calls the things it owns, cached per installation.
//
// Slack channels and users today; Notion databases and Linear teams are the
// reason `kind` is a text column and this module knows nothing about Slack.
//
// The value this exists to serve is a RENDER path — a transcript row that wants
// to print `#eng` — and a render path may not call a provider. So the name has
// to be in the database before anyone asks for it, and a miss has to degrade to
// wording that needs no name at all rather than block.
import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { accountIntegrationEntities, type AccountIntegrationEntityKind } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";

export interface EntityNameKey {
  accountIntegrationId: string;
  kind: AccountIntegrationEntityKind;
  externalId: string;
}

/**
 * The cached name, or null when nothing is known — and null when the provider
 * says there is nothing to know (a DM has no name).
 *
 * Deliberately does NOT report freshness. A reader wants a name or wants to
 * degrade; a stale name is a better answer than no name, and the refresh is
 * somebody else's job.
 */
export async function readEntityName(db: AppDb | Tx, key: EntityNameKey): Promise<string | null> {
  const [row] = await db
    .select({ name: accountIntegrationEntities.name })
    .from(accountIntegrationEntities)
    .where(entityWhere(key))
    .limit(1);
  return row?.name ?? null;
}

/**
 * Many ids of ONE kind under ONE installation — the shape a render path asks in.
 *
 * `readEntityNames` joins a predicate per key with `OR`, which is right for the
 * mixed keys it was written for and does not scale to the hundred ids a
 * transcript full of mentions hands over. Here every key shares the installation
 * and the kind, so it is one indexed `IN`.
 *
 * Ids with no row, and rows whose name is null (the negative cache), are simply
 * absent from the map: the caller degrades to whatever it printed before.
 */
export async function readEntityNamesForIds(
  db: AppDb | Tx,
  args: {
    accountIntegrationId: string;
    kind: AccountIntegrationEntityKind;
    externalIds: readonly string[];
  },
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (args.externalIds.length === 0) return found;
  const rows = await db
    .select({
      externalId: accountIntegrationEntities.externalId,
      name: accountIntegrationEntities.name,
    })
    .from(accountIntegrationEntities)
    .where(
      and(
        eq(accountIntegrationEntities.accountIntegrationId, args.accountIntegrationId),
        eq(accountIntegrationEntities.kind, args.kind),
        inArray(accountIntegrationEntities.externalId, [...args.externalIds]),
      ),
    );
  for (const row of rows) {
    if (row.name == null) continue;
    found.set(row.externalId, row.name);
  }
  return found;
}

/**
 * Fresh person verdicts for user ids under one installation: true for an active
 * human, false for a bot or a deactivated account.
 *
 * Ids without a row, with an unknown verdict, or whose row has gone stale are
 * absent: the caller asks the provider.
 *
 * Freshness is the name TTL (24h). `user_change` ages only LINKED users' rows
 * (`handleUserChangeEvent` drops unlinked ids before writing anything), and
 * unlinked people are exactly who this verdict gates. So an unlinked verdict
 * can trail Slack by up to a day: a reactivated person may go unpinged until it
 * expires, a deactivated one still reads as a person (Slack notifies nobody).
 * Bot status never changes for an id, so no bot is ever let through by age.
 */
export async function readEntityPersonVerdicts(
  db: AppDb,
  args: { accountIntegrationId: string; externalIds: readonly string[]; ttlMs?: number },
): Promise<Map<string, boolean>> {
  const found = new Map<string, boolean>();
  if (args.externalIds.length === 0) return found;
  const rows = await db
    .select({
      externalId: accountIntegrationEntities.externalId,
      isPerson: accountIntegrationEntities.isPerson,
    })
    .from(accountIntegrationEntities)
    .where(
      and(
        eq(accountIntegrationEntities.accountIntegrationId, args.accountIntegrationId),
        eq(accountIntegrationEntities.kind, "user"),
        inArray(accountIntegrationEntities.externalId, [...args.externalIds]),
        isNotNull(accountIntegrationEntities.isPerson),
        sql`${accountIntegrationEntities.fetchedAt} >= now() - ${msInterval(args.ttlMs ?? ENTITY_NAME_TTL_MS)}`,
      ),
    );
  for (const row of rows) if (row.isPerson !== null) found.set(row.externalId, row.isPerson);
  return found;
}

/**
 * How long a fetched name is trusted before somebody re-asks the provider.
 *
 * Long, because it is the BACKSTOP and not the mechanism: `channel_rename`
 * delivers the new name with no API call, and a resolved Slack user is
 * re-written every time a write path resolves them anyway. This only has to
 * heal a dropped delivery, and healing it a day later is fine for a label.
 */
export const ENTITY_NAME_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a claim holds before another caller may retry it.
 *
 * Short, because it is also the FAILURE path. A claim that calls the provider
 * and throws, or a process that dies mid-refresh, writes nothing — the lease
 * simply expires and the next caller tries again. There is no error handler
 * that has to remember to undo anything, which is the whole reason the claim
 * stamps a lease instead of `now()`.
 */
export const ENTITY_NAME_LEASE_MS = 5 * 60 * 1000;

/**
 * A won claim. Hold it and hand it back to {@link completeEntityNameRefresh};
 * it is what proves nothing more authoritative landed in the meantime.
 */
export interface EntityNameClaim {
  /** The exact `fetchedAt` this claim stamped. Any other write changes it. */
  readonly claimedAt: Date;
}

/**
 * Take the right to refresh one entity, atomically. A claim means this caller
 * owns the refresh and should go ask the provider; null means someone else
 * does, or the entry is fresh.
 *
 * **One statement, because the twins are concurrent.** Slack delivers a mention
 * in a joined channel as BOTH `message.*` and `app_mention`, and `ingress.ts`
 * keeps them apart on purpose (the payloads are not interchangeable). Each is
 * processed detached, so a read-freshness-then-write refresh would let both
 * twins observe a miss and both call `conversations.info`.
 *
 * The `WHERE` on the `DO UPDATE` is what makes the loser lose: it fires only
 * when the existing row is genuinely stale, and `RETURNING` then reports
 * nothing for the caller who arrived second.
 *
 * **The stamped `fetchedAt` doubles as the claim token**, which is why it is
 * truncated to milliseconds. A JS `Date` holds milliseconds and PostgreSQL's
 * `now()` holds microseconds, so an untruncated stamp would not survive the
 * round trip and the completing `WHERE fetched_at = $claimedAt` would silently
 * match nothing — every refresh would then leave the name null. Truncating
 * keeps ONE clock (the database's) and makes the comparison exact.
 *
 * **A claim drops the person verdict and keeps the name.** The lease stamp
 * makes the row look recently fetched, and a verdict is only as good as the
 * `users.info` answer behind it, so a stale verdict must not ride the lease
 * into looking fresh — least of all when the refresh then fails. A stale name
 * is still worth showing; a stale verdict decides nothing.
 */
export async function claimEntityNameRefresh(
  db: AppDb,
  key: EntityNameKey,
  opts: { ttlMs?: number; leaseMs?: number; predicate?: SQL<boolean> } = {},
): Promise<EntityNameClaim | null> {
  const ttlMs = opts.ttlMs ?? ENTITY_NAME_TTL_MS;
  const leaseMs = opts.leaseMs ?? ENTITY_NAME_LEASE_MS;
  const stale = sql`now() - ${msInterval(ttlMs)}`;
  const lease = sql`date_trunc('milliseconds', now() - ${msInterval(ttlMs)} + ${msInterval(leaseMs)})`;
  if (opts.predicate) {
    const result = await db.execute<{ claimed_at: string }>(sql`
      INSERT INTO ${accountIntegrationEntities}
        (id, account_integration_id, kind, external_id, name, fetched_at)
      SELECT ${ulid()}, ${key.accountIntegrationId}, ${key.kind}, ${key.externalId}, NULL, ${lease}
      WHERE ${opts.predicate}
      ON CONFLICT (account_integration_id, kind, external_id)
      DO UPDATE SET fetched_at = ${lease}, is_person = NULL,
        updated_at = date_trunc('milliseconds', now())
      WHERE ${accountIntegrationEntities.fetchedAt} < ${stale} AND ${opts.predicate}
      RETURNING fetched_at::text AS claimed_at`);
    const claimedAt = result.rows[0]?.claimed_at;
    return claimedAt ? { claimedAt: new Date(claimedAt) } : null;
  }
  const rows = await db
    .insert(accountIntegrationEntities)
    .values({
      id: ulid(),
      accountIntegrationId: key.accountIntegrationId,
      kind: key.kind,
      externalId: key.externalId,
      name: null,
      fetchedAt: lease,
    })
    .onConflictDoUpdate({
      target: [
        accountIntegrationEntities.accountIntegrationId,
        accountIntegrationEntities.kind,
        accountIntegrationEntities.externalId,
      ],
      set: { fetchedAt: lease, isPerson: null, updatedAt: dbNow() },
      setWhere: sql`${accountIntegrationEntities.fetchedAt} < ${stale}`,
    })
    .returning();
  const claimedAt = rows[0]?.fetchedAt;
  return claimedAt ? { claimedAt } : null;
}

/**
 * Record what the provider said, but ONLY if this caller still holds the claim.
 *
 * A provider lookup is a network round trip, and anything can land during it —
 * most importantly a `channel_rename`, which is authoritative and writes
 * straight through. Without this condition the in-flight lookup would return
 * the OLD name, overwrite the rename, and stamp it fresh for a full day: the
 * rename would appear to work and then silently undo itself.
 *
 * So the write is conditional on `fetchedAt` still being exactly what the claim
 * stamped. A rename sets it to `now()`, and a later claim sets it to a
 * different lease, so either one makes this a no-op — the losing refresh simply
 * discards a name that is now known to be out of date.
 *
 * Returns whether the write landed. False is an ordinary outcome, not an error.
 */
export async function completeEntityNameRefresh(
  db: AppDb,
  key: EntityNameKey,
  name: string | null,
  claim: EntityNameClaim,
  opts: { isPerson?: boolean } = {},
): Promise<boolean> {
  const rows = await db
    .update(accountIntegrationEntities)
    .set({
      name: cleanName(name),
      ...(opts.isPerson === undefined ? {} : { isPerson: opts.isPerson }),
      fetchedAt: dbNow(),
      updatedAt: dbNow(),
    })
    .where(and(entityWhere(key), eq(accountIntegrationEntities.fetchedAt, claim.claimedAt)))
    .returning();
  return rows.length > 0;
}

/**
 * Write a name unconditionally, ending any lease in progress.
 *
 * For an AUTHORITATIVE source only — a `channel_rename` event carries the new
 * name itself and outranks anything a lookup could be holding. A refresh must
 * use {@link completeEntityNameRefresh} instead, so an older in-flight lookup
 * cannot overwrite a rename that landed while it was on the wire.
 *
 * `name` null is a real answer, not a failure: a DM and an mpim have no name,
 * and without this row saying so every inbound DM would ask again forever.
 */
export async function writeEntityName(
  db: AppDb | Tx,
  key: EntityNameKey,
  name: string | null,
  opts: { isPerson?: boolean } = {},
): Promise<void> {
  const value = cleanName(name);
  const verdict = opts.isPerson === undefined ? {} : { isPerson: opts.isPerson };
  await db
    .insert(accountIntegrationEntities)
    .values({
      id: ulid(),
      accountIntegrationId: key.accountIntegrationId,
      kind: key.kind,
      externalId: key.externalId,
      name: value,
      ...verdict,
    })
    .onConflictDoUpdate({
      target: [
        accountIntegrationEntities.accountIntegrationId,
        accountIntegrationEntities.kind,
        accountIntegrationEntities.externalId,
      ],
      set: { name: value, ...verdict, fetchedAt: dbNow(), updatedAt: dbNow() },
    });
}

/** Empty is not a name. The row's CHECK refuses one, and `#` renders as a bug. */
function cleanName(name: string | null): string | null {
  const clean = name?.trim();
  return clean == null || clean === "" ? null : clean;
}

/**
 * Make the cached name refreshable again without discarding it.
 *
 * For `user_change`, which says a profile moved but — by the time it reaches a
 * handler — no longer carries what it moved to. Deleting the row would render a
 * bare `U04…` until somebody re-resolved that person; expiring it renders the
 * old name, which is wrong in a way a reader can recognise and recover from.
 */
export async function expireEntityName(db: AppDb | Tx, key: EntityNameKey): Promise<void> {
  await db
    .update(accountIntegrationEntities)
    .set({ fetchedAt: new Date(0), updatedAt: dbNow() })
    .where(entityWhere(key));
}

function entityWhere(key: EntityNameKey) {
  return and(
    eq(accountIntegrationEntities.accountIntegrationId, key.accountIntegrationId),
    eq(accountIntegrationEntities.kind, key.kind),
    eq(accountIntegrationEntities.externalId, key.externalId),
  );
}

/** Milliseconds as a PostgreSQL interval, bound rather than interpolated. */
function msInterval(ms: number) {
  return sql`make_interval(secs => ${Math.max(0, Math.round(ms / 1000))})`;
}

/** Seed a resolved identity without replacing a cached name or claiming a fresh lookup. */
export async function ensureEntityName(
  db: AppDb | Tx,
  key: EntityNameKey,
  name: string,
): Promise<void> {
  await db
    .insert(accountIntegrationEntities)
    .values({
      id: ulid(),
      accountIntegrationId: key.accountIntegrationId,
      kind: key.kind,
      externalId: key.externalId,
      name: cleanName(name),
      fetchedAt: new Date(0),
    })
    .onConflictDoNothing();
}
