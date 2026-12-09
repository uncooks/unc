import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { buttonVariants } from "@/components/ui/button-variants";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { describeClaim } from "@/server/integrations/slack/claim";
import { ClaimConfirm } from "./_components/claim-confirm";
import { ClaimSignupForm } from "./_components/claim-signup-form";

interface PageProps {
  params: Promise<{ token: string }>;
}

export const dynamic = "force-dynamic";

/**
 * Landing page for the self-serve identity claim DM'd to a Slack user.
 *
 * **This page NEVER consumes the claim.** Slack unfurls links from its own
 * servers, so a page that bound on GET would have every claim burned by the
 * link preview before the human ever clicked. Consumption is a POST — the tRPC
 * `directory.redeemClaim` mutation behind an explicit button, or the gated
 * signup route for someone with no unc account yet.
 *
 * Branches (mirroring `invitations/[token]`, which this is modelled on):
 *   1. token invalid / already used / expired    → error UI
 *   2. no session, no user for the claim email   → inline signup form
 *   3. no session, user exists                   → /login?next=
 *   4. session email ≠ claim email               → refusal (the link reached
 *      someone it was not minted for)
 *   5. session email = claim email               → confirm button
 */
export default async function ClaimPage({ params }: PageProps) {
  const { token } = await params;
  const db = getDb();

  const claim = await describeClaim(db, token);
  if (claim.state === "invalid") {
    return (
      <ErrorPage
        title="Link not valid"
        description="This link is invalid or has been removed. Message the bot again to get a fresh one."
      />
    );
  }
  if (claim.state === "consumed") {
    return (
      <ErrorPage
        title="Link already used"
        description="Each link works once. If you still need to connect your account, message the bot again."
      />
    );
  }
  if (claim.state === "expired") {
    return (
      <ErrorPage
        title="Link expired"
        description="Links are valid for 24 hours. Message the bot again to get a fresh one."
      />
    );
  }
  if (claim.state === "disabled") {
    // Self-serve was switched off after the DM went out. Say so here rather
    // than letting someone fill in a signup form that is going to be refused.
    return (
      <ErrorPage
        title="Self-serve linking is off"
        description="An admin has disabled self-serve account linking for this workspace. Ask them to link your account instead."
      />
    );
  }
  if (claim.state === "integration_disabled") {
    return (
      <ErrorPage
        title="Slack connection unavailable"
        description="This workspace's Slack connection is disabled. Ask an unc admin to reconnect it and send a fresh link."
      />
    );
  }

  const session = await (await getAuth()).api.getSession({ headers: await headers() });

  if (!session) {
    const [existingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, claim.email))
      .limit(1);
    if (existingUser) {
      redirect(`/login?next=${encodeURIComponent(`/claim/${token}`)}`);
    }
    return (
      <div className="flex min-h-svh w-full items-center justify-center p-6">
        <ClaimSignupForm
          token={token}
          email={claim.email}
          accountSlug={claim.accountSlug}
          workspaceId={claim.workspaceId}
          externalUserId={claim.externalUserId}
        />
      </div>
    );
  }

  if (session.user.email.trim().toLowerCase() !== claim.email.trim().toLowerCase()) {
    return (
      <ErrorPage
        title="Wrong account"
        description={`This link was sent to ${claim.email}, but you're signed in as ${session.user.email}. Sign out and use the matching account.`}
      />
    );
  }

  return (
    <div className="flex min-h-svh w-full items-center justify-center p-6">
      <ClaimConfirm
        token={token}
        email={claim.email}
        accountSlug={claim.accountSlug}
        workspaceId={claim.workspaceId}
        externalUserId={claim.externalUserId}
      />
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
