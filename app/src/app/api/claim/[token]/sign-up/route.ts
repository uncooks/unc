import { publicHttpResponse, reportPublicFailure } from "@/server/public-error";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { slugFieldSchema } from "@/lib/slug-regex";
import { getAuth } from "@/server/auth/auth";
import { forwardSetCookie } from "@/server/auth/forward-cookies";
import { manualSignUp } from "@/server/auth/manual-signup";
import { INSTANCE_ADMIN_EMAIL_REFUSAL, instanceAdminEmails } from "@/server/auth/instance-admin";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { users } from "@/server/db/schema";
import {
  assertClaimRedeemable,
  describeClaim,
  redeemClaim,
} from "@/server/integrations/slack/claim";
import { defaultAccountSlackClientFactory } from "@/server/integrations/slack/client";

/**
 * Signup-and-claim gate. The mirror of `/api/invitations/[token]/sign-up`, for
 * the case the self-serve route exists to serve: a Slack user with no unc
 * account at all.
 *
 * Allowed only when:
 *   - the token resolves to an open (unconsumed, unexpired) claim, AND
 *   - no `users` row already exists with the claim's email (that person should
 *     log in and use the confirm button instead).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE EMAIL IS NOT AN INPUT. Read this before "improving" the form.
 *
 * The account is created with the email stored on the claim, which came from
 * the Slack profile (`users:read.email`). The request body carries only a
 * password and a handle, and nothing in this handler reads an email from it.
 *
 * That is not merely "unverified emails are bad". Route 1 of this same feature
 * is EMAIL AUTO-MATCH: an unmapped Slack id whose profile email matches an
 * existing account member binds to that member automatically. If a claimer
 * could type an arbitrary email here, the two routes compose into an account
 * takeover — type a colleague's email, get an unc account carrying it, and the
 * matcher hands you their identity. Accepting a typed email is a privilege
 * escalation path straight through a feature shipped in the same wave, not a
 * weaker verification story.
 *
 * When Slack gives us no email, no claim is ever issued (see
 * `issueClaimToken`); those people are routed to admin mapping instead.
 * ─────────────────────────────────────────────────────────────────────────────
 */
const bodySchema = z.object({
  password: z.string().min(8).max(256),
  handle: slugFieldSchema(128, "Invalid handle"),
});

const CLAIM_STATE_MESSAGES: Record<
  Exclude<Awaited<ReturnType<typeof describeClaim>>["state"], "open">,
  string
> = {
  invalid: "This sign-up link is invalid: no claim matches it",
  consumed: "This sign-up link was already used",
  expired: "This sign-up link expired",
  disabled:
    "Self-serve sign-up is off for this Slack workspace; ask an organization admin for a link",
  integration_disabled: "The Slack integration for this sign-up link is disconnected",
};

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    try {
      const { token } = await params;
      const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) {
        return NextResponse.json(
          {
            error: "invalid_body",
            message: `Invalid sign-up details: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")}`,
          },
          { status: 400 },
        );
      }

      const db = getDb();
      const claim = await describeClaim(db, token);
      if (claim.state !== "open") {
        return NextResponse.json(
          {
            error: claim.state === "invalid" ? "claim_not_found" : claim.state,
            message: CLAIM_STATE_MESSAGES[claim.state],
          },
          { status: claim.state === "invalid" ? 404 : 400 },
        );
      }

      const email = claim.email.trim().toLowerCase();
      const [existingUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (existingUser) {
        return NextResponse.json(
          {
            error: "already_user",
            message: `An account for ${email} already exists; sign in to claim this Slack identity`,
          },
          { status: 409 },
        );
      }
      // A Slack profile email is not operator-controlled, so a claim never
      // creates an allowlisted instance-admin identity.
      if (instanceAdminEmails().has(email)) {
        return NextResponse.json(
          {
            error: INSTANCE_ADMIN_EMAIL_REFUSAL,
            message: `${email} is an instance admin email; an instance admin must create this account`,
          },
          { status: 403 },
        );
      }

      // ORDER MATTERS. `manualSignUp` commits in its own transaction, so every
      // check that can refuse the redemption runs BEFORE the account exists:
      // the self-serve toggle, the fresh workspace-eligibility call, the email
      // binding. Otherwise a redemption that fails afterwards — a flipped toggle,
      // a guest downgrade, a Slack outage — strands a verified unc account
      // carrying this person's email under a password the submitter chose, which
      // then absorbs any later invitation to that address.
      let prevalidated: Awaited<ReturnType<typeof assertClaimRedeemable>>;
      try {
        prevalidated = await assertClaimRedeemable(db, {
          token,
          userEmail: email,
          slackClient: defaultAccountSlackClientFactory,
        });
      } catch (e) {
        if (e instanceof TRPCError) {
          return NextResponse.json(
            { error: reportPublicFailure(e, "sign-up") },
            { status: trpcCodeToStatus(e.code) },
          );
        }
        throw e;
      }

      const { userId } = await manualSignUp(db, {
        email,
        password: parsed.data.password,
        handle: parsed.data.handle,
      });

      try {
        await redeemClaim(db, {
          token,
          userId,
          userEmail: email,
          slackClient: defaultAccountSlackClientFactory,
          prevalidated,
        });
      } catch (e) {
        // The pre-flight above narrows this to a genuine race (someone else
        // consumed the claim, or Slack changed its mind between two calls). The
        // account we just created has no membership and no binding, so it is
        // pure squattable residue — remove it rather than leave it holding the
        // email. `credential_accounts` and `sessions` cascade off `users`.
        await db.delete(users).where(eq(users.id, userId));
        if (e instanceof TRPCError) {
          return NextResponse.json(
            { error: reportPublicFailure(e, "sign-up") },
            { status: trpcCodeToStatus(e.code) },
          );
        }
        throw e;
      }

      // User + membership + binding are committed here. A failed sign-in is
      // recoverable through /login (they exist and are a member now), so report
      // it as a flag rather than an error — a retry would hit `already_user`.
      let signInResponse: Response;
      try {
        signInResponse = await (
          await getAuth()
        ).api.signInEmail({
          body: { email, password: parsed.data.password },
          asResponse: true,
          headers: req.headers,
        });
      } catch {
        return NextResponse.json({ signInRequired: true }, { status: 200 });
      }
      if (!signInResponse.ok) {
        return NextResponse.json({ signInRequired: true }, { status: 200 });
      }

      const out = NextResponse.json({ ok: true }, { status: 200 });
      forwardSetCookie(signInResponse, out);
      return out;
    } catch (e) {
      if (e instanceof TRPCError) {
        return NextResponse.json(
          { error: reportPublicFailure(e, "sign-up") },
          { status: trpcCodeToStatus(e.code) },
        );
      }
      // Unauthenticated caller: log the detail, return a fixed string. Raw
      // messages here would carry Slack error codes (telling a stranger whether
      // the customer's bot token is live) and driver text with constraint and
      // column names.
      console.error("[claim] sign-up failed:", e);
      return NextResponse.json({ error: "sign_up_failed" }, { status: 500 });
    }
  }, "api/claim/[token]/sign-up/route.ts");
}

function trpcCodeToStatus(code: TRPCError["code"]): number {
  switch (code) {
    case "BAD_REQUEST":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "PRECONDITION_FAILED":
      return 412;
    default:
      return 500;
  }
}
