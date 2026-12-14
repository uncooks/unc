import type { Tx } from "@/server/task-state/tx";
// Slack id → unc user. Three routes, in this order of preference:
//
//   1. `email_auto_match`  — the profile email matches an account member
//   2. `self_serve_claim`  — a DM'd deep link the person redeems themselves
//   3. `admin_mapping`     — a human maps them by hand
//
// `external_identities.provenance` records which one produced each binding, and
// it is not decoration: routes 1 and 2 are automatic and therefore gated by
// `isSlackUserEligibleForAutoBinding`, while route 3 is a deliberate human
// decision and is the ONLY route allowed to bind a guest or Slack Connect user.
//
// **Key on `user.id`, never email.** Email is a matching hint for route 1 and a
// binding constraint for route 2; it is never the identity. Slack ids are
// stable across renames and email changes; emails are not, and two people can
// swap one.
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { resumeSlackIdentityHolds } from "./identity-holds";
import {
  externalIdentities,
  members,
  users,
  type ExternalIdentityProvenance,
  type ExternalProvider,
} from "@/server/db/schema";
import { issueClaimToken, type ClaimIssueStatus } from "./claim";
import { requestCanvasSyncForDmOwner } from "./canvas-sync-requests";
import type {
  IntegrationRow,
  SlackAuthTest,
  SlackClient,
  SlackUser,
  SlackWorkspaceRow,
} from "./client";
import { isSlackBotUser } from "./client";
import { invalidateSlackUser, slackUserKey } from "./directory-cache";
import { expireEntityName } from "@/server/integrations/entity-names";
import { isSlackUserEligibleForAutoBinding } from "./eligibility";
import { lockSlackAccountIntegration, type SlackInstallationFence } from "./provider-storage";
import type { SlackHousekeepingLease } from "./due-work/housekeeping-lease";

export type ExternalIdentityRow = typeof externalIdentities.$inferSelect;

/**
 * Every identity lookup is keyed by WORKSPACE as well as account and provider.
 * A provider user id is only unique within a workspace, so an account with two
 * bound workspaces would otherwise resolve `U123` in workspace B to a binding
 * minted for a different human in workspace A.
 */
export interface ExternalIdentityKey {
  accountId: string;
  provider: ExternalProvider;
  externalWorkspaceId: string;
  externalUserId: string;
}

function identityKeyWhere(key: ExternalIdentityKey) {
  return and(
    eq(externalIdentities.accountId, key.accountId),
    eq(externalIdentities.provider, key.provider),
    eq(externalIdentities.externalWorkspaceId, key.externalWorkspaceId),
    eq(externalIdentities.externalUserId, key.externalUserId),
  );
}

export async function lookupIdentity(
  db: Pick<AppDb, "select">,
  key: ExternalIdentityKey,
): Promise<ExternalIdentityRow | null> {
  const [row] = await db.select().from(externalIdentities).where(identityKeyWhere(key)).limit(1);
  return row ?? null;
}

/**
 * Is this mapped user actually inside the account the binding belongs to?
 *
 * The difference between a **principal** and a **third party**. Conversation
 * participation never implied account membership — a mapped identity can exist
 * for someone who was bound once and later removed, and a Slack workspace
 * routinely contains people who are in no unc account at all. Account
 * membership IS project access (`getProjectForUser` resolves a project purely
 * from it), so this is the same boundary the web app enforces, asked from the
 * inbound path.
 *
 * Read-only and cheap by design: it runs on ordinary channel traffic, so it
 * must never do claim-capable or Slack-API work.
 */
export async function isAccountMember(
  db: AppDb | Tx,
  userId: string,
  accountId: string,
): Promise<boolean> {
  if (!userId) return false;
  const [row] = await db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, accountId)))
    .limit(1);
  return row != null;
}

/**
 * Is this external id bound to an unc user in this account?
 *
 * **Ordering contract — read before wiring an event handler.** This predicate is
 * the `user_change` gate, and it must run BEFORE the inbound endpoint writes
 * anything: before the event-log insert, before the `event_id` dedupe row,
 * before any queue hop. An unfiltered `user_change` firehose from a 50k-user
 * workspace is every profile edit in the company, forever. `handleUserChangeEvent`
 * below is the in-process form of the same gate; W8's HTTP endpoint must call
 * one of the two before it persists, not after.
 */
export async function isMappedExternalUser(db: AppDb, key: ExternalIdentityKey): Promise<boolean> {
  const [row] = await db
    .select({ id: externalIdentities.id })
    .from(externalIdentities)
    .where(identityKeyWhere(key))
    .limit(1);
  return row != null;
}

interface AutoMatchAuthority {
  fence: SlackInstallationFence;
  lease?: SlackHousekeepingLease;
}

async function insertIdentity(
  db: AppDb,
  values: ExternalIdentityKey & {
    userId: string;
    provenance: ExternalIdentityProvenance;
    mappedByUserId?: string | null;
  },
  authority?: AutoMatchAuthority,
): Promise<ExternalIdentityRow | null> {
  try {
    return await db.transaction(async (tx) => {
      if (authority) {
        const current = await lockSlackAccountIntegration(tx, authority.fence.accountIntegrationId);
        if (
          !current ||
          current.accountId !== authority.fence.accountId ||
          current.disabledAt ||
          current.lifecycleRevision !== authority.fence.lifecycleRevision ||
          current.accessRevision !== authority.fence.accessRevision
        )
          return null;
        await authority.lease?.assert(tx);
      }
      const [row] = await tx
        .insert(externalIdentities)
        .values({
          id: ulid(),
          accountId: values.accountId,
          provider: values.provider,
          externalWorkspaceId: values.externalWorkspaceId,
          externalUserId: values.externalUserId,
          userId: values.userId,
          provenance: values.provenance,
          mappedByUserId: values.mappedByUserId ?? null,
        })
        .returning();
      // The identity decides the Slack user the owner's DM tasks share their
      // Canvases with.
      if (row) {
        await requestCanvasSyncForDmOwner(tx, { accountId: row.accountId, userId: row.userId });
        collectPostcommitPublication(tx, `slack-identity-insert:${row.id}`, (root) =>
          resumeSlackIdentityHolds(root, row),
        );
      }
      return row ?? null;
    });
  } catch (err) {
    if (err instanceof Error && isUniqueViolation(err)) return null;
    throw err;
  }
}

/**
 * Route 1. Bind when the Slack profile email belongs to a member of this
 * account.
 *
 * Eligibility runs FIRST and unconditionally. Without it a Slack Connect guest
 * from another company whose profile email happens to equal an unc member's
 * email (`users.email` is unique) would inherit that member's identity in every
 * task — no membership granted, but full attribution and every authority that
 * flows from it.
 */
export async function tryEmailAutoMatch(
  db: AppDb,
  opts: {
    integration: SlackWorkspaceRow;
    slackUser: SlackUser;
    authTest: SlackAuthTest;
    authority?: AutoMatchAuthority;
  },
): Promise<ExternalIdentityRow | null> {
  const eligibility = isSlackUserEligibleForAutoBinding(opts.slackUser, {
    integration: opts.integration,
    authTest: opts.authTest,
  });
  if (!eligibility.eligible) return null;

  const email = opts.slackUser.profile?.email?.trim().toLowerCase();
  if (!email) return null;

  const [match] = await db
    .select({ userId: users.id })
    .from(users)
    .innerJoin(members, eq(members.userId, users.id))
    .where(
      and(
        eq(members.organizationId, opts.integration.accountId),
        sql`lower(${users.email}) = ${email}`,
      ),
    )
    .limit(1);
  if (!match) return null;

  const key: ExternalIdentityKey = {
    accountId: opts.integration.accountId,
    provider: opts.integration.provider,
    externalWorkspaceId: opts.integration.externalWorkspaceId,
    externalUserId: opts.slackUser.id,
  };
  const inserted = await insertIdentity(
    db,
    {
      ...key,
      userId: match.userId,
      provenance: "email_auto_match",
    },
    opts.authority,
  );
  if (inserted) return inserted;

  // Lost a race, or this unc user already carries another Slack id in this
  // workspace. Return whatever binding now exists for the external id.
  const existing = await lookupIdentity(db, key);
  if (existing) await resumeSlackIdentityHolds(db, existing);
  return existing;
}

/**
 * Route 3. A human maps someone by hand.
 *
 * Deliberately NOT eligibility-gated: mapping an external collaborator or a
 * multi-channel guest is a legitimate decision when an admin makes it
 * knowingly. The gate exists to stop that happening *automatically*.
 */
export async function mapIdentityByAdmin(
  db: AppDb,
  args: ExternalIdentityKey & { userId: string; actorUserId: string },
): Promise<ExternalIdentityRow> {
  const [member] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.organizationId, args.accountId), eq(members.userId, args.userId)))
    .limit(1);
  if (!member) throw new Error("not_a_member");

  const inserted = await insertIdentity(db, {
    accountId: args.accountId,
    provider: args.provider,
    externalWorkspaceId: args.externalWorkspaceId,
    externalUserId: args.externalUserId,
    userId: args.userId,
    provenance: "admin_mapping",
    mappedByUserId: args.actorUserId,
  });
  if (!inserted) {
    // One of the two unique indexes: this Slack id is already bound, or this
    // unc user already has a Slack identity in this workspace.
    throw new Error("already_bound");
  }
  console.info(
    `[slack-identity] binding created provenance=admin_mapping account=${args.accountId} slack_user=${args.externalUserId} unc_user=${args.userId} by=${args.actorUserId}`,
  );
  return inserted;
}

export type EnsureBindingStatus = "mapped" | ClaimIssueStatus;

export interface EnsureBindingResult {
  status: EnsureBindingStatus;
  identity?: ExternalIdentityRow;
  reason?: string;
}

/**
 * The single entry point the inbound path (W8) calls when it sees a Slack user
 * id it may need to act for.
 *
 * Lazy-first by construction: it resolves the id it was GIVEN via `users.info`.
 * It never consults a roster and never triggers one — `users.list` cannot see a
 * Slack Connect or cross-workspace participant at all, so a roster-first design
 * is not a faster version of this, it is a broken one.
 */
export async function ensureBindingForExternalUser(
  db: AppDb,
  opts: {
    integration: IntegrationRow;
    externalUserId: string;
    client: SlackClient;
    now?: () => Date;
  },
): Promise<EnsureBindingResult> {
  const existing = await lookupIdentity(db, {
    accountId: opts.integration.accountId,
    provider: opts.integration.provider,
    externalWorkspaceId: opts.integration.externalWorkspaceId,
    externalUserId: opts.externalUserId,
  });
  if (existing) {
    await resumeSlackIdentityHolds(db, existing);
    return { status: "mapped", identity: existing };
  }

  const authTest = await opts.client.authTest();
  const slackUser = await opts.client.usersInfo(opts.externalUserId);

  if (isSlackBotUser(slackUser)) {
    return { status: "claim_unavailable", reason: "bot" };
  }

  const eligibility = isSlackUserEligibleForAutoBinding(slackUser, {
    integration: opts.integration,
    authTest,
  });
  if (!eligibility.eligible) {
    // Guests and Connect participants are not dead-ended — they are routed to a
    // human, which is the right decision-maker for "should this outsider in?".
    return { status: "claim_unavailable", reason: eligibility.reason };
  }

  const matched = await tryEmailAutoMatch(db, {
    integration: opts.integration,
    slackUser,
    authTest,
  });
  if (matched) {
    console.info(
      `[slack-identity] binding created provenance=email_auto_match account=${opts.integration.accountId} slack_user=${slackUser.id} unc_user=${matched.userId}`,
    );
    return { status: "mapped", identity: matched };
  }

  const claim = await issueClaimToken(db, {
    integration: opts.integration,
    slackUser,
    authTest,
    client: opts.client,
    now: opts.now,
  });
  return claim.status === "claim_unavailable"
    ? { status: claim.status, reason: claim.reason }
    : { status: claim.status };
}

export type TeamJoinOutcome =
  | "mapped"
  | "already_mapped"
  | "no_match"
  | "ineligible"
  | "disabled_binding"
  | "malformed";

/**
 * `team_join` — a new workspace member arrives (W8d).
 *
 * The event carries the FULL user object, which is the entire reason it is
 * subscribed: `tryEmailAutoMatch` runs against the profile Slack already sent,
 * with **no `users.info` call**. The one call it does make is `auth.test`, for
 * the eligibility context — the Grid branch needs `is_enterprise_install` and
 * `enterprise_id`, and a joiner is exactly where "is this person actually inside
 * the organisation that installed the app?" has to be answered. Cheap: this
 * fires once per new hire, not once per message.
 *
 * **Route 1 only. It never issues a claim.** A claim link grants ACCOUNT
 * MEMBERSHIP on redemption, so DMing one to every arriving workspace member —
 * none of whom has addressed unc — would manufacture inside a customer's Slack
 * exactly the phishing-shaped surface W8b's third review round removed from the
 * message path. Someone who is not email-matchable meets unc when they speak to
 * it.
 *
 * Workspace-scoped by construction: the identity key carries
 * `externalWorkspaceId`, and eligibility compares the joiner's `team_id` (or
 * enterprise id) against the binding's. W5b's identity key is workspace-scoped
 * and nothing here reintroduces a cross-workspace lookup.
 */
export async function handleTeamJoinEvent(
  db: AppDb,
  opts: {
    integration: SlackWorkspaceRow;
    slackUser: SlackUser;
    /**
     * A FACTORY, not a client. `defaultSlackClientFactory` calls
     * `assertSlackBindingEnabled` and THROWS for a disabled binding, so taking a
     * constructed client would make the disabled-binding guard below
     * unreachable: a `team_join` retried after an uninstall would throw on the
     * way in rather than return `disabled_binding`. Laziness also keeps the
     * "this path costs no Slack call" property true for every early return, not
     * just for the ones that skip `auth.test`.
     */
    client: () => SlackClient;
  },
): Promise<{ outcome: TeamJoinOutcome }> {
  // Cheap, write-free and API-free refusals FIRST — a dead binding must not
  // spend a Slack call, and neither must a payload we cannot key on.
  if (opts.integration.disabledAt != null) return { outcome: "disabled_binding" };
  const externalUserId = opts.slackUser.id;
  if (!externalUserId) return { outcome: "malformed" };
  if (isSlackBotUser(opts.slackUser)) return { outcome: "ineligible" };

  const key: ExternalIdentityKey = {
    accountId: opts.integration.accountId,
    provider: opts.integration.provider,
    externalWorkspaceId: opts.integration.externalWorkspaceId,
    externalUserId,
  };
  if (await isMappedExternalUser(db, key)) {
    await resumeSlackIdentityHolds(db, key);
    return { outcome: "already_mapped" };
  }

  // No email in the payload ⇒ nothing to match on, and no reason to spend a call.
  if (!opts.slackUser.profile?.email?.trim()) return { outcome: "no_match" };

  const authTest = await opts.client().authTest();
  // Checked here as well as inside `tryEmailAutoMatch` so the outcome is honest:
  // a Connect participant or a guest is REFUSED, not merely unmatched.
  const eligibility = isSlackUserEligibleForAutoBinding(opts.slackUser, {
    integration: opts.integration,
    authTest,
  });
  if (!eligibility.eligible) return { outcome: "ineligible" };

  const matched = await tryEmailAutoMatch(db, {
    integration: opts.integration,
    slackUser: opts.slackUser,
    authTest,
  });
  if (!matched) return { outcome: "no_match" };
  console.info(
    `[slack-identity] binding created provenance=email_auto_match account=${opts.integration.accountId} slack_user=${externalUserId} unc_user=${matched.userId} source=team_join`,
  );
  return { outcome: "mapped" };
}

export interface UserChangeEvent {
  type: "user_change";
  user: { id: string };
}

/**
 * `user_change` handling — a filter, not a sync.
 *
 * Two things it deliberately does NOT do:
 *  * process unmapped ids (see the ordering contract on `isMappedExternalUser`);
 *  * act on `deleted`. Deactivation is handled at SEND time by
 *    `resolveAskUserRecipient`, because a dropped event, a late-bound workspace
 *    or a Grid foreign user each leave a ghost regardless of what we subscribe
 *    to. Reacting here as well would add a second, weaker source of truth.
 *
 * All it does for a mapped id is drop the cached profile so the next read is
 * fresh, on both sides of the cache: the in-memory `SlackUser` and the
 * persisted handle.
 *
 * The handle is EXPIRED, not deleted. The event no longer carries the new name
 * by the time it reaches here, so there is nothing to write in its place —
 * dropping the row would leave a reader looking at a bare `U04…` until somebody
 * happened to resolve that person again, where a stale name is at least
 * recognisable and self-correcting.
 */
export async function handleUserChangeEvent(
  db: AppDb,
  opts: { integration: SlackWorkspaceRow; event: UserChangeEvent },
): Promise<{ dropped: boolean }> {
  const externalUserId = opts.event.user.id;
  const mapped = await isMappedExternalUser(db, {
    accountId: opts.integration.accountId,
    provider: opts.integration.provider,
    externalWorkspaceId: opts.integration.externalWorkspaceId,
    externalUserId,
  });
  if (!mapped) return { dropped: true };
  invalidateSlackUser(opts.integration.id, externalUserId);
  // Best effort, like the write-through it mirrors: a cache that will not expire
  // is not worth failing a Slack event over.
  try {
    await expireEntityName(db, slackUserKey(opts.integration.id, externalUserId));
  } catch (error) {
    console.warn(
      `[slack-identity] could not expire a cached display name (${
        error instanceof Error ? error.name : "unknown error"
      })`,
    );
  }
  return { dropped: false };
}
