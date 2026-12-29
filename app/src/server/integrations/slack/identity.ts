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
import { requestCanvasSyncForDmOwner } from "./canvas-sync-requests";
import type { SlackAuthTest, SlackUser, SlackWorkspaceRow } from "./client";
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
