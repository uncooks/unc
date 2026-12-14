import { accountLandingUrl } from "@/lib/account-landing-url";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
// Route 2 of three: the self-serve claim.
//
// A Slack user with no unc account is the NORMAL case in a customer workspace,
// so "ask an admin to link your account" cannot be the only path. This is that
// path: a single-use deep link, DM'd to one Slack user id, that binds their
// Slack identity to an unc user — creating the unc user and the account
// membership if they do not exist.
//
// That makes this file an authorization surface, and everything below is shaped
// by it:
//
//  * **Email-bound, exactly like an invitation.** A claim is only issued when
//    the Slack profile carries an email, and redemption requires the session
//    user's email to match it. Without that, a forwarded claim URL hands any
//    signed-in unc user membership of a stranger's account — and permanently
//    mis-attributes the Slack person's traffic to them.
//  * **The email comes from Slack, never from a form.** See the refusal comment
//    in `app/api/claim/[token]/sign-up/route.ts`: a typed email composes with
//    route 1 (email auto-match) into an account takeover.
//  * **Eligibility is re-checked against a fresh `users.info` at redeem time**,
//    not trusted from issue time. Guest status and deactivation change.
//  * **Single-use under concurrency** — consumption is a compare-and-set inside
//    the same transaction as the membership/identity writes, so a failed write
//    rolls the consumption back and two concurrent redeems cannot both win.
//  * **GET never consumes.** Slack unfurls links server-side; a claim burned by
//    a link preview is a claim that never worked. The page requires an explicit
//    POST (and the DM is posted with `unfurl_links: false` as well).
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { resumeSlackIdentityHolds } from "./identity-holds";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import crypto from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { encryptAppSecret, decryptAppSecret } from "@/server/app-secrets/aead";
import { appSecretColumnRef, IDENTITY_CLAIM_TOKEN_COLUMN } from "@/server/app-secrets/columns";
import { isUniqueViolation } from "@/server/db/errors";
import { accounts, externalIdentities, externalIdentityClaims, members } from "@/server/db/schema";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { requestCanvasSyncForDmOwner } from "@/server/integrations/slack/canvas-sync-requests";
import {
  asSlackAccountIntegration,
  type AccountSlackClientFactory,
  type SlackAccountIntegrationRow,
  type SlackAuthTest,
  type SlackClient,
  type SlackUser,
} from "./client";
import {
  SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS,
  SLACK_CLIENT_DEFAULT_TIMEOUT_MS,
} from "./client-policy";
import type { IdentityPendingInput } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { dbNowPlus } from "@/server/db/sql-clock";
import { slackPermissionWitnessSchema } from "./witness-schema";
import { lockSlackAccountIntegration } from "./provider-storage";
import { loadSlackAccountIntegration } from "./provider-storage";
import { isSlackUserEligibleForAutoBinding, type AutoBindingIneligibility } from "./eligibility";
import { isAmbiguousSlackWriteError } from "./write-errors";

/**
 * How long a DM'd claim link stays valid. Long enough that a DM read the next
 * morning still works, short enough that a link sitting in a leaked export is
 * not a standing invitation.
 */
export const SELF_SERVE_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Starts after conversations.open and covers the full production write retry
 * window plus a full request-timeout margin.
 */
export const CLAIM_DELIVERY_LEASE_MS =
  SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS + SLACK_CLIENT_DEFAULT_TIMEOUT_MS;

export type ClaimIssueUnavailableReason =
  | AutoBindingIneligibility
  | "self_serve_disabled"
  | "no_email"
  | "no_public_origin"
  | "dm_failed";

export type ClaimIssueResult =
  | { status: "claim_sent" }
  | { status: "claim_pending" }
  | { status: "claim_unavailable"; reason: ClaimIssueUnavailableReason };

export type ClaimIssueStatus = ClaimIssueResult["status"];

type AdminClaimIssueUnavailableReason =
  | Exclude<ClaimIssueUnavailableReason, "self_serve_disabled">
  | "already_bound";

export type AdminClaimSendResult =
  | { status: "sent"; mode: "new" | "resent" }
  | { status: "pending" }
  | {
      status: "unavailable";
      reason: AdminClaimIssueUnavailableReason;
    };

function claimTokenRef(claimId: string) {
  return appSecretColumnRef(IDENTITY_CLAIM_TOKEN_COLUMN, claimId);
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Mint (or reuse) a claim and DM the link.
 *
 * Reuse matters: `ensureBindingForExternalUser` is called by the inbound path
 * on EVERY message from an unmapped user. Re-minting per message would churn
 * tokens and spam the DM against a ~1 message/sec per-channel ceiling, so an
 * existing unconsumed, unexpired claim short-circuits with `claim_pending`.
 */
/**
 * What issuance needs of the installation. Structural rather than
 * `IntegrationRow` because a claim is a WORKSPACE fact — its identity keys are
 * `(accountId, provider, externalWorkspaceId, externalUserId)` — so it can be
 * issued from the connection itself, with no binding in the picture.
 * `projectId`/`id` are the issue-time binding context, which
 * `external_identity_claims` keeps as nullable audit provenance only.
 */
export interface ClaimIssueIntegration {
  accountId: string;
  accountIntegrationId: string;
  provider: "slack";
  externalWorkspaceId: string;
  /** Gates the `automatic` mode only; admin issuance bypasses it by design. */
  selfServeClaimEnabled: boolean;
  projectId?: string | null;
  id?: string | null;
}

interface ClaimIssueOptions {
  integration: ClaimIssueIntegration;
  slackUser: SlackUser;
  authTest: SlackAuthTest;
  client: SlackClient;
  now?: () => Date;
}

type InternalClaimIssueResult =
  | { kind: "sent"; mode: "new" | "resent" }
  | { kind: "pending" }
  | { kind: "unavailable"; reason: ClaimIssueUnavailableReason }
  | { kind: "already_bound" };

async function hasWorkspaceIdentity(
  db: AppDbOrTx,
  integration: Pick<ClaimIssueIntegration, "accountId" | "provider" | "externalWorkspaceId">,
  externalUserId: string,
): Promise<boolean> {
  const [identity] = await db
    .select({ id: externalIdentities.id })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, integration.accountId),
        eq(externalIdentities.provider, integration.provider),
        eq(externalIdentities.externalWorkspaceId, integration.externalWorkspaceId),
        eq(externalIdentities.externalUserId, externalUserId),
      ),
    )
    .limit(1);
  return identity !== undefined;
}

async function compensateDefiniteDeliveryFailure(
  db: AppDb,
  args: {
    claimId: string;
    replacementHash: string;
    prior: typeof externalIdentityClaims.$inferSelect | undefined;
    now: Date;
  },
): Promise<void> {
  const currentReplacement = and(
    eq(externalIdentityClaims.id, args.claimId),
    eq(externalIdentityClaims.tokenHash, args.replacementHash),
    isNull(externalIdentityClaims.consumedAt),
  );
  if (args.prior && args.prior.expiresAt.getTime() > args.now.getTime()) {
    await db
      .update(externalIdentityClaims)
      .set({
        tokenHash: args.prior.tokenHash,
        tokenCiphertext: args.prior.tokenCiphertext,
        email: args.prior.email,
        expiresAt: args.prior.expiresAt,
        adminIssued: args.prior.adminIssued,
        deliveryPendingAt: null,
      })
      .where(currentReplacement);
    return;
  }
  await db.delete(externalIdentityClaims).where(currentReplacement);
}

async function claimUrl(
  db: AppDb,
  origin: string,
  accountId: string,
  token: string,
): Promise<string> {
  const policy = getUrlPolicy();
  const path = `/claim/${token}`;
  if (!policy.subdomains || policy.canonicalOrigin !== origin) return origin + path;
  const [account] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  return account ? accountLandingUrl(path, account.slug, policy, origin) : origin + path;
}

async function issueClaimTokenInternal(
  db: AppDb,
  opts: ClaimIssueOptions & {
    mode: "automatic" | "admin_resend";
    /** Already validated by the admin router; automatic callers leave this unset. */
    publicOrigin?: string;
  },
): Promise<InternalClaimIssueResult> {
  const origin = opts.publicOrigin ?? resolveUsableExternalPublicOrigin();
  if (!origin) return { kind: "unavailable", reason: "no_public_origin" };

  if (opts.mode === "automatic" && !opts.integration.selfServeClaimEnabled) {
    return { kind: "unavailable", reason: "self_serve_disabled" };
  }

  // Eligibility and email binding remain mandatory for admin-issued claims.
  const eligibility = isSlackUserEligibleForAutoBinding(opts.slackUser, {
    integration: opts.integration,
    authTest: opts.authTest,
  });
  if (!eligibility.eligible) return { kind: "unavailable", reason: eligibility.reason };

  const email = opts.slackUser.profile?.email?.trim().toLowerCase();
  if (!email) return { kind: "unavailable", reason: "no_email" };

  // Avoid opening a DM at all when the router's earlier identity lookup lost a
  // race. This is only an early refusal; the authoritative recheck remains
  // immediately before the post-open mint/rotation below.
  if (await hasWorkspaceIdentity(db, opts.integration, opts.slackUser.id)) {
    return { kind: "already_bound" };
  }

  const claimScope = and(
    eq(externalIdentityClaims.accountId, opts.integration.accountId),
    eq(externalIdentityClaims.provider, opts.integration.provider),
    eq(externalIdentityClaims.externalWorkspaceId, opts.integration.externalWorkspaceId),
    eq(externalIdentityClaims.externalUserId, opts.slackUser.id),
    isNull(externalIdentityClaims.consumedAt),
  );
  if (opts.mode === "automatic") {
    const [initialIncumbent] = await db
      .select()
      .from(externalIdentityClaims)
      .where(claimScope)
      .limit(1);
    const beforeOpen = opts.now?.() ?? new Date();
    const initialIncumbentIsLive =
      initialIncumbent !== undefined && initialIncumbent.expiresAt.getTime() > beforeOpen.getTime();
    if (initialIncumbentIsLive) return { kind: "pending" };
  }

  // Opening a DM has its own bounded 429/network retry schedule. Do it before
  // reserving or rotating the account-granting token, so none of that window
  // consumes the delivery lease or invalidates an already delivered token.
  let channelId: string;
  try {
    ({ channelId } = await opts.client.conversationsOpen({ users: opts.slackUser.id }));
  } catch {
    return { kind: "unavailable", reason: "dm_failed" };
  }

  // The open call may have slept for its full retry schedule. Re-read both the
  // clock and incumbent before acquiring ownership; another request may have
  // issued, redeemed, or rotated the claim while no row was reserved by us.
  const now = opts.now?.() ?? new Date();
  const [incumbent] = await db.select().from(externalIdentityClaims).where(claimScope).limit(1);
  const incumbentIsLive = incumbent !== undefined && incumbent.expiresAt.getTime() > now.getTime();
  if (opts.mode === "automatic" && incumbentIsLive) return { kind: "pending" };
  const staleLeaseBefore = new Date(now.getTime() - CLAIM_DELIVERY_LEASE_MS);
  const incumbentHasFreshLease =
    incumbent?.deliveryPendingAt != null &&
    incumbent.deliveryPendingAt.getTime() >= staleLeaseBefore.getTime();
  if (incumbentHasFreshLease) return { kind: "pending" };

  const token = crypto.randomBytes(32).toString("base64url");
  const url = await claimUrl(db, origin, opts.integration.accountId, token);

  // A claim can be redeemed or an identity can be mapped between the router's
  // early check and this write. Recheck immediately before every mint/rotation;
  // the no-incumbent case is the critical insert fence because no claim-row CAS
  // exists there to stop a post-redemption insert.
  if (await hasWorkspaceIdentity(db, opts.integration, opts.slackUser.id)) {
    return { kind: "already_bound" };
  }

  const replacementHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + SELF_SERVE_CLAIM_TTL_MS);
  let claimId: string;

  if (incumbent) {
    claimId = incumbent.id;
    const rotated = await db
      .update(externalIdentityClaims)
      .set({
        tokenHash: replacementHash,
        tokenCiphertext: encryptAppSecret(claimTokenRef(claimId), token),
        email,
        expiresAt,
        adminIssued: opts.mode === "admin_resend",
        deliveryPendingAt: now,
      })
      .where(
        and(
          eq(externalIdentityClaims.id, incumbent.id),
          eq(externalIdentityClaims.tokenHash, incumbent.tokenHash),
          isNull(externalIdentityClaims.consumedAt),
          incumbent.deliveryPendingAt == null
            ? isNull(externalIdentityClaims.deliveryPendingAt)
            : eq(externalIdentityClaims.deliveryPendingAt, incumbent.deliveryPendingAt),
        ),
      )
      .returning();
    // Redemption or a concurrent resend won. An observed incumbent must never
    // fall through to insert, or the loser could mint after redemption.
    if (rotated.length === 0) return { kind: "pending" };
  } else {
    claimId = ulid();
    try {
      await db.insert(externalIdentityClaims).values({
        id: claimId,
        accountId: opts.integration.accountId,
        accountIntegrationId: opts.integration.accountIntegrationId,
        originProjectId: opts.integration.projectId ?? null,
        originIntegrationId: opts.integration.id ?? null,
        provider: opts.integration.provider,
        externalWorkspaceId: opts.integration.externalWorkspaceId,
        externalUserId: opts.slackUser.id,
        adminIssued: opts.mode === "admin_resend",
        deliveryPendingAt: now,
        tokenHash: replacementHash,
        tokenCiphertext: encryptAppSecret(claimTokenRef(claimId), token),
        email,
        expiresAt,
      });
    } catch (err) {
      if (err instanceof Error && isUniqueViolation(err)) return { kind: "pending" };
      throw err;
    }
  }

  // A stale reservation may have posted successfully and crashed before its
  // lease clear. Preserve that incumbent too: if our replacement definitely
  // does not land, its token is the only safely compensatable predecessor.
  const deliveredPrior = incumbent;
  const compensate = () =>
    compensateDefiniteDeliveryFailure(db, {
      claimId,
      replacementHash,
      prior: deliveredPrior,
      now: opts.now?.() ?? new Date(),
    });
  const clearDeliveryLease = () =>
    db
      .update(externalIdentityClaims)
      .set({ deliveryPendingAt: null })
      .where(
        and(
          eq(externalIdentityClaims.id, claimId),
          eq(externalIdentityClaims.tokenHash, replacementHash),
          isNull(externalIdentityClaims.consumedAt),
        ),
      );
  const renewDeliveryLease = async (): Promise<void> => {
    const renewed = await db
      .update(externalIdentityClaims)
      .set({ deliveryPendingAt: opts.now?.() ?? new Date() })
      .where(
        and(
          eq(externalIdentityClaims.id, claimId),
          eq(externalIdentityClaims.tokenHash, replacementHash),
          isNull(externalIdentityClaims.consumedAt),
        ),
      )
      .returning();
    if (renewed.length === 0) {
      throw new Error("claim delivery lease lost");
    }
  };

  try {
    const message = {
      channel: channelId,
      text: [
        opts.mode === "admin_resend"
          ? "An unc admin sent you a link to connect this Slack account."
          : "Hi — I don't know who you are in unc yet, so I can't act on your messages.",
        `Link your account here (valid for 24 hours, works once): ${url}`,
        // The id, in backticks: an admin cannot map a Slack account nobody
        // named, and code formatting both stops Slack autolinking it and makes
        // it copyable on mobile.
        `If you'd rather not, ask an unc admin to map you instead — give them your Slack ID: \`${opts.slackUser.id}\`.`,
      ].join("\n\n"),
    };
    if (opts.client.chatPostMessageWithBeforeAttempt) {
      await opts.client.chatPostMessageWithBeforeAttempt(message, renewDeliveryLease);
    } else {
      // Test/dedicated clients without internal retries still get the same
      // immediate first-attempt fence.
      await renewDeliveryLease();
      await opts.client.chatPostMessage(message);
    }
  } catch (error) {
    if (error instanceof Error && isAmbiguousSlackWriteError(error)) {
      // Slack may have accepted the write. Keep the replacement (and the old
      // token invalid), but release it for a later deliberate resend.
      await clearDeliveryLease();
    } else {
      // Definite Slack rejection means no message landed, so restore the prior
      // delivered token (or delete a replacement with no safe predecessor).
      await compensate();
    }
    return { kind: "unavailable", reason: "dm_failed" };
  }

  await clearDeliveryLease();
  return { kind: "sent", mode: incumbentIsLive ? "resent" : "new" };
}

export async function issueClaimToken(
  db: AppDb,
  opts: ClaimIssueOptions,
): Promise<ClaimIssueResult> {
  const result = await issueClaimTokenInternal(db, { ...opts, mode: "automatic" });
  if (result.kind === "sent") return { status: "claim_sent" };
  if (result.kind === "unavailable") {
    return { status: "claim_unavailable", reason: result.reason };
  }
  // An identity appearing after the inbound path's lookup is a benign race: no
  // DM was sent, and the next message resolves the new binding normally.
  return { status: "claim_pending" };
}

export async function issueAdminClaimToken(
  db: AppDb,
  opts: ClaimIssueOptions & { publicOrigin?: string },
): Promise<AdminClaimSendResult> {
  const result = await issueClaimTokenInternal(db, { ...opts, mode: "admin_resend" });
  if (result.kind === "sent") return { status: "sent", mode: result.mode };
  if (result.kind === "pending") return { status: "pending" };
  if (result.kind === "already_bound") {
    return { status: "unavailable", reason: "already_bound" };
  }
  if (result.reason === "self_serve_disabled") {
    throw new Error("admin claim issuance unexpectedly applied the self-serve toggle");
  }
  return { status: "unavailable", reason: result.reason };
}

export interface ClaimRedeemResult {
  accountId: string;
  accountSlug: string;
  externalUserId: string;
  /** True when this redemption is what created the account membership. */
  membershipGranted: boolean;
}

/** Non-consuming read for the claim landing page. Never mutates. */
export async function describeClaim(
  db: AppDb,
  token: string,
  now: Date = new Date(),
): Promise<
  | { state: "invalid" }
  | { state: "consumed" }
  | { state: "expired" }
  | { state: "disabled" }
  | { state: "integration_disabled" }
  | {
      state: "open";
      email: string;
      accountId: string;
      accountSlug: string;
      externalUserId: string;
      workspaceId: string;
    }
> {
  const [claim] = await db
    .select()
    .from(externalIdentityClaims)
    .where(eq(externalIdentityClaims.tokenHash, hashToken(token)))
    .limit(1);
  if (!claim) return { state: "invalid" };
  if (claim.consumedAt) return { state: "consumed" };
  if (claim.expiresAt.getTime() <= now.getTime()) return { state: "expired" };

  const [account] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, claim.accountId))
    .limit(1);
  const integration = await loadSlackAccountIntegration(db, claim.accountIntegrationId);
  if (!account || !integration?.externalWorkspaceId || !claim.email) return { state: "invalid" };
  if (integration.accountId !== claim.accountId) return { state: "invalid" };
  if (integration.disabledAt != null) return { state: "integration_disabled" };
  // An admin who switched self-serve off after the DM went out must not be
  // shown a signup form that is going to be refused at the end.
  if (!claim.adminIssued && !integration.selfServeClaimEnabled) return { state: "disabled" };

  return {
    state: "open",
    email: claim.email,
    accountId: claim.accountId,
    accountSlug: account.slug,
    externalUserId: claim.externalUserId,
    workspaceId: integration.externalWorkspaceId,
  };
}

/**
 * Every non-mutating check a redemption must pass: the claim is open, the
 * caller's email matches it, the integration still allows self-serve, and the
 * Slack user is STILL an eligible full member of the workspace (fresh,
 * uncached — guest status and deactivation change between the DM and the click).
 *
 * Split out from `redeemClaim` so the signup route can run it BEFORE it creates
 * a user: `manualSignUp` commits in its own transaction, so a redemption that
 * fails afterwards would strand a verified unc account carrying someone else's
 * Slack email and an attacker-chosen password. Anyone holding a claim link could
 * otherwise manufacture that state on purpose — or simply catch a Slack outage.
 *
 * Throws `TRPCError` (same convention as `invitations/accept.ts`, whose error
 * codes the API routes already translate to HTTP statuses).
 */
export async function assertClaimRedeemable(
  db: AppDb,
  args: {
    token: string;
    userEmail: string;
    slackClient: AccountSlackClientFactory;
    now?: () => Date;
  },
): Promise<{
  claim: typeof externalIdentityClaims.$inferSelect;
  integration: SlackAccountIntegrationRow;
  accountSlug: string;
}> {
  const now = args.now?.() ?? new Date();
  const tokenHash = hashToken(args.token);

  const [claim] = await db
    .select()
    .from(externalIdentityClaims)
    .where(eq(externalIdentityClaims.tokenHash, tokenHash))
    .limit(1);
  if (!claim)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "This sign-up link is invalid: no claim matches it",
    });
  if (claim.consumedAt)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `This sign-up link was already used on ${claim.consumedAt.toISOString()}`,
    });
  if (claim.expiresAt.getTime() <= now.getTime()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `This sign-up link expired on ${claim.expiresAt.toISOString()}`,
    });
  }

  // Email binding. The claim's email came from Slack; the session's from unc.
  // A mismatch means the link reached someone it was not minted for.
  if ((claim.email ?? "").trim().toLowerCase() !== args.userEmail.trim().toLowerCase()) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `This sign-up link is for a different email address than ${args.userEmail.trim().toLowerCase()}`,
    });
  }

  const accountIntegration = await loadSlackAccountIntegration(db, claim.accountIntegrationId);
  if (!accountIntegration) {
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  if (accountIntegration.accountId !== claim.accountId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  const integration: SlackAccountIntegrationRow = asSlackAccountIntegration(accountIntegration);
  // An installation Slack has told us is gone cannot re-check eligibility, and
  // the client factory refuses to build for one. Answered with the same shaped
  // refusal as the other preconditions rather than a raw Slack error escaping
  // into the claim page as a 500.
  if (integration.disabledAt != null) {
    throw new TRPCError({ code: "FORBIDDEN", message: "integration_disabled" });
  }
  if (!claim.adminIssued && !integration.selfServeClaimEnabled) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Self-serve sign-up is off for this Slack workspace; ask an organization admin for a link",
    });
  }

  const client = args.slackClient(integration);
  const authTest = await client.authTest();
  const slackUser = await client.usersInfo(claim.externalUserId);
  const eligibility = isSlackUserEligibleForAutoBinding(slackUser, { integration, authTest });
  if (!eligibility.eligible) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: claimIneligibilityMessage[eligibility.reason],
    });
  }

  const [account] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, claim.accountId))
    .limit(1);
  if (!account)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Organization ${claim.accountId} for this sign-up link no longer exists`,
    });

  return { claim, integration, accountSlug: account.slug };
}

/** Why a fresh `users.info` refuses the claim, in the claimant's words. */
const claimIneligibilityMessage: Record<AutoBindingIneligibility, string> = {
  bot: "This Slack account is a bot, so it cannot sign up through this link",
  deleted: "This Slack account has been deactivated, so it cannot sign up through this link",
  guest: "This Slack account is a guest in the workspace; ask an organization admin to add you",
  external_workspace:
    "This Slack account belongs to another workspace; ask an organization admin to add you",
};

/**
 * Consume a claim: bind the Slack identity to `user`, joining them to the
 * account at the lowest role if they are not a member yet.
 *
 * Throws `TRPCError` (same convention as `invitations/accept.ts`, whose error
 * codes the API routes already translate to HTTP statuses).
 */
export async function redeemClaim(
  db: AppDb,
  args: {
    token: string;
    userId: string;
    userEmail: string;
    slackClient: AccountSlackClientFactory;
    now?: () => Date;
    /**
     * Result of an earlier `assertClaimRedeemable` on the same request. The
     * signup route pre-flights before creating an account; re-running the checks
     * here would mean four Slack round trips per signup, and would give a
     * transient Slack blip a second chance to fire the create-then-delete path.
     * Omit it and the checks run here as usual.
     */
    prevalidated?: Awaited<ReturnType<typeof assertClaimRedeemable>>;
  },
): Promise<ClaimRedeemResult> {
  const now = args.now?.() ?? new Date();
  const tokenHash = hashToken(args.token);
  const { claim, integration, accountSlug } =
    args.prevalidated ?? (await assertClaimRedeemable(db, args));

  const membershipGranted = await db.transaction(async (tx) => {
    // Compare-and-set: the winner of a concurrent race is whoever's UPDATE
    // matches. The loser blocks on the row lock, re-evaluates the predicate
    // against the committed row, and matches nothing.
    const consumed = await tx
      .update(externalIdentityClaims)
      .set({
        consumedAt: now,
        consumedByUserId: args.userId,
        // Stop holding the Slack email once the claim has done its job.
        email: null,
      })
      .where(
        and(
          eq(externalIdentityClaims.tokenHash, tokenHash),
          isNull(externalIdentityClaims.consumedAt),
          gt(externalIdentityClaims.expiresAt, now),
        ),
      )
      .returning();
    if (consumed.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This sign-up link was used or expired while this request was running",
      });
    }

    // A concurrent invitation can grant membership independently of this
    // claim. Preserve the incumbent role and record which operation granted it.
    const [newMember] = await tx
      .insert(members)
      .values({
        id: ulid(),
        organizationId: claim.accountId,
        userId: args.userId,
        role: "member",
        createdAt: now,
      })
      .onConflictDoNothing({ target: [members.organizationId, members.userId] })
      .returning();
    const granted = newMember !== undefined;

    try {
      await tx.insert(externalIdentities).values({
        id: ulid(),
        accountId: claim.accountId,
        provider: claim.provider,
        externalWorkspaceId: claim.externalWorkspaceId,
        externalUserId: claim.externalUserId,
        userId: args.userId,
        provenance: "self_serve_claim",
        mappedByUserId: args.userId,
        membershipGrantedAt: granted ? now : null,
      });
      await requestCanvasSyncForDmOwner(tx, { accountId: claim.accountId, userId: args.userId });
    } catch (err) {
      if (err instanceof Error && isUniqueViolation(err)) {
        // Either this Slack id is already bound, or this unc user already has a
        // Slack identity in this account. Both are domain conditions, not 500s.
        throw new TRPCError({ code: "CONFLICT", message: "already_bound" });
      }
      throw err;
    }

    collectPostcommitPublication(tx, `slack-claim-resume:${claim.id}`, (root) =>
      resumeSlackIdentityHolds(root, claim),
    );
    return granted;
  });

  // Durable audit trail. The `membershipGrantedAt` column dies with the member
  // row on offboarding; this line does not.
  console.info(
    `[slack-identity] binding created provenance=self_serve_claim account=${claim.accountId} project=${claim.originProjectId ?? "none"} workspace=${integration.externalWorkspaceId} slack_user=${claim.externalUserId} unc_user=${args.userId} membership_granted=${String(membershipGranted)}`,
  );

  return {
    accountId: claim.accountId,
    accountSlug,
    externalUserId: claim.externalUserId,
    membershipGranted,
  };
}

/** Delete a bounded batch after the consumed-or-expired seven-day tail. */
export function expireSlackIdentityClaimsSql(opts: { now?: Date; limit?: number } = {}) {
  const clock = opts.now ? sql`${opts.now}::timestamptz` : sql`now()`;
  return sql`
    WITH candidates AS MATERIALIZED (
      SELECT ${externalIdentityClaims}.ctid AS row_ctid FROM ${externalIdentityClaims}
      WHERE coalesce(${externalIdentityClaims.consumedAt}, ${externalIdentityClaims.expiresAt}) <= ${clock} - interval '7 days'
      ORDER BY coalesce(${externalIdentityClaims.consumedAt}, ${externalIdentityClaims.expiresAt}), ${externalIdentityClaims.id}
      LIMIT ${opts.limit ?? 64} FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${externalIdentityClaims}
    WHERE ${externalIdentityClaims}.ctid = ANY(ARRAY(SELECT row_ctid FROM candidates)) RETURNING ${externalIdentityClaims.id} AS id
  `;
}

export async function expireSlackIdentityClaims(
  db: AppDb,
  opts: { now?: Date; limit?: number } = {},
): Promise<string[]> {
  const result = await db.execute<{ id: string }>(expireSlackIdentityClaimsSql(opts));
  return result.rows.map((row) => row.id);
}

export type HoldClaimLink =
  | { kind: "claim"; url: string }
  | { kind: "admin_help" }
  | { kind: "inactive" };

/** Resolve the current sealed token at dispatch, never from an outbox payload. */
export async function resolveHoldClaimLink(db: AppDb, holdId: string): Promise<HoldClaimLink> {
  const hold = await loadIdentityHoldOrigin(db, holdId);
  if (
    hold?.status !== "awaiting_identity" ||
    !hold.expiresAt ||
    hold.expiresAt <= (await dueWorkTime(db)) ||
    hold.connection.provider !== "slack"
  )
    return { kind: "inactive" };
  const integration = await loadSlackAccountIntegration(db, hold.inbox.connectionKey);
  if (!integration || integration.accountId !== hold.inbox.accountId || integration.disabledAt) {
    return { kind: "inactive" };
  }
  const sender = hold.inbox.actor.providerUserId;
  if (!sender) return { kind: "admin_help" };
  if (
    await hasWorkspaceIdentity(
      db,
      {
        accountId: integration.accountId,
        provider: "slack",
        externalWorkspaceId: integration.externalWorkspaceId,
      },
      sender,
    )
  )
    return { kind: "inactive" };
  const origin = resolveUsableExternalPublicOrigin();
  if (!origin) return { kind: "admin_help" };
  const [claim] = await db
    .select()
    .from(externalIdentityClaims)
    .where(
      and(
        eq(externalIdentityClaims.accountId, integration.accountId),
        eq(externalIdentityClaims.accountIntegrationId, integration.id),
        eq(externalIdentityClaims.externalWorkspaceId, integration.externalWorkspaceId),
        eq(externalIdentityClaims.provider, "slack"),
        eq(externalIdentityClaims.externalUserId, sender),
        isNull(externalIdentityClaims.consumedAt),
        gt(externalIdentityClaims.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  if (
    !claim?.tokenCiphertext ||
    !claim.email ||
    (!claim.adminIssued && !integration.selfServeClaimEnabled)
  ) {
    return { kind: "admin_help" };
  }
  try {
    const token = decryptAppSecret(claimTokenRef(claim.id), claim.tokenCiphertext);
    if (hashToken(token) !== claim.tokenHash) return { kind: "admin_help" };
    return { kind: "claim", url: await claimUrl(db, origin, integration.accountId, token) };
  } catch {
    return { kind: "admin_help" };
  }
}

/** Allocate once in the hold transaction. Posting belongs exclusively to the outbox. */
export async function armIdentityPending(
  tx: Tx,
  input: IdentityPendingInput,
): Promise<{ expiresAt: Date | null }> {
  const installation = await lockSlackAccountIntegration(tx, input.inbox.connectionKey);
  if (
    !installation ||
    installation.accountId !== input.inbox.accountId ||
    installation.disabledAt
  ) {
    return { expiresAt: null };
  }
  const witness = slackPermissionWitnessSchema.safeParse(input.witness);
  if (!witness.success) return { expiresAt: null };
  const evidence = witness.data;
  const sender = input.inbox.actor.providerUserId;
  if (
    evidence.installationId !== installation.id ||
    evidence.accountId !== installation.accountId ||
    evidence.lifecycleRevision !== installation.lifecycleRevision ||
    evidence.accessRevision !== installation.accessRevision ||
    evidence.workspaceId !== installation.externalWorkspaceId ||
    evidence.providerUserId !== sender ||
    evidence.user.id !== sender ||
    !evidence.member
  ) {
    return { expiresAt: null };
  }
  const eligibility = isSlackUserEligibleForAutoBinding(evidence.user, {
    integration: installation,
    authTest: evidence.authTest,
  });
  if (!eligibility.eligible || !resolveUsableExternalPublicOrigin()) return { expiresAt: null };
  const scope = and(
    eq(externalIdentityClaims.accountId, installation.accountId),
    eq(externalIdentityClaims.accountIntegrationId, installation.id),
    eq(externalIdentityClaims.provider, "slack"),
    eq(externalIdentityClaims.externalWorkspaceId, installation.externalWorkspaceId),
    eq(externalIdentityClaims.externalUserId, sender),
    isNull(externalIdentityClaims.consumedAt),
  );
  const [live] = await tx
    .select()
    .from(externalIdentityClaims)
    .where(and(scope, gt(externalIdentityClaims.expiresAt, sql`now()`)))
    .limit(1);
  if (live) return { expiresAt: live.expiresAt };
  const email = evidence.user.profile?.email?.trim().toLowerCase();
  if (!installation.selfServeClaimEnabled || !email) return { expiresAt: null };
  if (
    await hasWorkspaceIdentity(
      tx,
      {
        accountId: installation.accountId,
        provider: "slack",
        externalWorkspaceId: installation.externalWorkspaceId,
      },
      sender,
    )
  )
    return { expiresAt: null };
  // Expired claims cannot be redeemed. The expiry predicate preserves a concurrent admin rotation.
  await tx
    .delete(externalIdentityClaims)
    .where(and(scope, lte(externalIdentityClaims.expiresAt, sql`now()`)));
  const claimId = ulid();
  const token = crypto.randomBytes(32).toString("base64url");
  const [allocated] = await tx
    .insert(externalIdentityClaims)
    .values({
      id: claimId,
      accountId: installation.accountId,
      accountIntegrationId: installation.id,
      provider: "slack",
      externalWorkspaceId: installation.externalWorkspaceId,
      externalUserId: sender,
      tokenHash: hashToken(token),
      tokenCiphertext: encryptAppSecret(claimTokenRef(claimId), token),
      email,
      expiresAt: dbNowPlus(sql`interval '24 hours'`),
    })
    .onConflictDoNothing()
    .returning();
  if (allocated) return { expiresAt: allocated.expiresAt };
  const [winner] = await tx
    .select({ expiresAt: externalIdentityClaims.expiresAt })
    .from(externalIdentityClaims)
    .where(and(scope, gt(externalIdentityClaims.expiresAt, sql`now()`)))
    .limit(1);
  return { expiresAt: winner?.expiresAt ?? null };
}
