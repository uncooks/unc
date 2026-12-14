import { matchesInvitationToken } from "@/server/invitations/token";
import { eq } from "drizzle-orm";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { buttonVariants } from "@/components/ui/button-variants";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { invitations, users } from "@/server/db/schema";
import { inviteeLabel } from "@/lib/invitee-label";
import { AcceptSignupForm } from "./_components/accept-signup-form";
import { InvitationConfirm } from "./_components/invitation-confirm";

interface PageProps {
  params: Promise<{ token: string }>;
}

export const dynamic = "force-dynamic";

/**
 * Invitation accept page. Lives outside `(app)` so logged-out users can
 * reach it.
 *
 * Branches:
 *   1. Invitation missing / not pending / expired → render error UI.
 *   2. No session, no users row for invitation email → render signup form
 *      (gated /api/invitations/[token]/sign-up creates user + accepts).
 *   3. No session, users row exists → redirect /login?next=/invitations/<token>.
 *   4. Session present, email mismatch → render mismatch alert.
 *   5. Session present, email matches → render an explicit acceptance button.
 *      GET never changes invitation or membership state.
 */
function InvitationExpired() {
  return (
    <ErrorPage
      title="Invitation expired"
      description="Ask the inviter to send a fresh invitation."
    />
  );
}

export default async function InvitationAcceptPage({ params }: PageProps) {
  const { token } = await params;
  const db = getDb();

  const [invite] = await db
    .select()
    .from(invitations)
    .where(matchesInvitationToken(token))
    .limit(1);

  if (!invite) {
    return (
      <ErrorPage
        title="Invitation not found"
        description="This invitation link is invalid or has been removed."
      />
    );
  }
  if (invite.status === "revoked") {
    return (
      <ErrorPage
        title="Invitation revoked"
        description="This invitation was cancelled by the inviter."
      />
    );
  }
  if (invite.status === "accepted") {
    return (
      <ErrorPage
        title="Invitation already used"
        description="This invitation has already been accepted."
      />
    );
  }
  if (invite.status === "expired") return <InvitationExpired />;
  if (invite.status !== "pending") {
    return (
      <ErrorPage title="Invitation no longer pending" description={`Status: ${invite.status}.`} />
    );
  }
  // eslint-disable-next-line react-hooks/purity -- server component render, not a client hook
  const now = Date.now();
  if (invite.expiresAt.getTime() <= now) return <InvitationExpired />;

  const session = await (await getAuth()).api.getSession({ headers: await headers() });
  const inviteEmail = invite.email.trim().toLowerCase();
  // A handle invitation never shows the address its handle resolved to.
  const invitee = inviteeLabel(invite);

  if (!session) {
    const [existingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, inviteEmail))
      .limit(1);

    if (existingUser) {
      const next = `/invitations/${token}`;
      redirect(`/login?next=${encodeURIComponent(next)}`);
    }

    return (
      <div className="flex min-h-svh w-full items-center justify-center p-6">
        <AcceptSignupForm
          token={token}
          email={invite.handle === null ? invite.email : null}
          handle={invite.handle}
          role={invite.role ?? "member"}
        />
      </div>
    );
  }

  if (session.user.email.trim().toLowerCase() !== inviteEmail) {
    return (
      <ErrorPage
        title="Wrong account"
        description={`This invitation is for ${invitee}, but you're signed in as ${session.user.email}. Sign out and use the matching account.`}
      />
    );
  }

  return (
    <div className="flex min-h-svh w-full items-center justify-center p-6">
      <InvitationConfirm token={token} email={invite.email} role={invite.role ?? "member"} />
    </div>
  );
}

function ErrorPage({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex min-h-svh w-full items-center justify-center p-6">
      <Empty className="max-w-md border border-dashed">
        <EmptyHeader>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        <Link href="/home" className={buttonVariants({ variant: "outline" })}>
          Go home
        </Link>
      </Empty>
    </div>
  );
}
