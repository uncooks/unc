import { matchesInvitationToken } from "@/server/invitations/token";
import { publicHttpResponse, reportPublicFailure } from "@/server/public-error";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { slugFieldSchema } from "@/lib/slug-regex";
import { getAuth } from "@/server/auth/auth";
import { forwardSetCookie } from "@/server/auth/forward-cookies";
import { manualSignUp } from "@/server/auth/manual-signup";
import { assertMayProvisionEmail } from "@/server/auth/instance-admin";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { invitations, users } from "@/server/db/schema";
import { acceptInvitationInTx, publishInvitationAccepted } from "@/server/invitations/accept";
import { inviteeLabel } from "@/lib/invitee-label";

/**
 * Signup-and-accept gate for an invitation. Allowed only when:
 *   - the token resolves to a pending, non-expired invitation, AND
 *   - no `users` row already exists with the invitation's email (otherwise
 *     the invitee should use the standard login flow then accept).
 *
 * On success, creates a user with the invitation's email + caller-supplied
 * password/handle, accepts the invitation (member row inserted, status
 * flipped to 'accepted' atomically), and mints a session via
 * `auth.api.signInEmail({ asResponse: true })`. Returns `{ slug }`.
 */
const bodySchema = z.object({
  password: z.string().min(8).max(256),
  handle: slugFieldSchema(128, "Invalid handle"),
});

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

      const [invite] = await db
        .select()
        .from(invitations)
        .where(matchesInvitationToken(token))
        .limit(1);
      if (!invite) {
        return NextResponse.json(
          {
            error: "invitation_not_found",
            message: "This invitation link is invalid: no invitation matches it",
          },
          { status: 404 },
        );
      }
      if (invite.status !== "pending") {
        return NextResponse.json(
          { error: "not_pending", message: `This invitation was already ${invite.status}` },
          { status: 400 },
        );
      }
      if (invite.expiresAt.getTime() <= Date.now()) {
        return NextResponse.json(
          {
            error: "expired",
            message: `This invitation expired on ${invite.expiresAt.toISOString()}`,
          },
          { status: 400 },
        );
      }

      const inviteEmail = invite.email.trim().toLowerCase();
      // A handle invitation never discloses the address its handle resolved to.
      const invitee = inviteeLabel({ email: inviteEmail, handle: invite.handle });
      const userExists = async () =>
        (await db.select({ id: users.id }).from(users).where(eq(users.email, inviteEmail)).limit(1))
          .length > 0;
      const alreadyUser = () =>
        NextResponse.json(
          {
            error: "already_user",
            message: `An account for ${invitee} already exists; sign in to accept this invitation`,
          },
          { status: 409 },
        );
      if (await userExists()) return alreadyUser();
      // Re-checked at redemption: the inviter must still be an instance admin
      // when the invitation creates an allowlisted identity.
      const [inviter] = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, invite.inviterId))
        .limit(1);
      await assertMayProvisionEmail(db, inviteEmail, inviter ?? null);

      let signedUp: { accountId: string; slug: string };
      try {
        ({ transactionResult: signedUp } = await manualSignUp(
          db,
          {
            email: inviteEmail,
            password: parsed.data.password,
            handle: parsed.data.handle,
          },
          {
            insideTransaction: (tx, { userId, email }) =>
              acceptInvitationInTx(tx, { userId, userEmail: email, token }),
          },
        ));
      } catch (error) {
        // A concurrent signup took the address: its CONFLICT names the email.
        if (
          invite.handle !== null &&
          error instanceof TRPCError &&
          error.code === "CONFLICT" &&
          (await userExists())
        )
          return alreadyUser();
        throw error;
      }
      const { accountId, slug } = signedUp;
      await publishInvitationAccepted(db, accountId);

      // User + membership are committed at this point. If signInEmail fails
      // (rate limit, DB blip), the recovery path is for the client to send the
      // user through /login (they exist now and are a member). Return 200 with
      // a `signInRequired` flag instead of bubbling the error so the inline
      // signup form can route them through the login page rather than showing
      // a generic failure that breaks the retry path (retry would hit the
      // existing-account refusal since the user already exists).
      let signInResponse: Response;
      try {
        signInResponse = await (
          await getAuth()
        ).api.signInEmail({
          body: { email: inviteEmail, password: parsed.data.password },
          asResponse: true,
          headers: req.headers,
        });
      } catch {
        return NextResponse.json({ slug, signInRequired: true }, { status: 200 });
      }
      if (!signInResponse.ok) {
        return NextResponse.json({ slug, signInRequired: true }, { status: 200 });
      }

      const out = NextResponse.json({ slug }, { status: 200 });
      forwardSetCookie(signInResponse, out);
      return out;
    } catch (e) {
      if (e instanceof TRPCError) {
        const status = trpcCodeToStatus(e.code);
        return NextResponse.json({ error: reportPublicFailure(e, "sign-up") }, { status });
      }
      const message = reportPublicFailure(e, "sign-up");
      return NextResponse.json({ error: message }, { status: 500 });
    }
  }, "api/invitations/[token]/sign-up/route.ts");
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
