"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";
import { Link2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/components/providers";
import { ensureDefaultActiveOrganization } from "@/lib/ensure-active-organization";

interface Props {
  token: string;
  email: string;
  accountSlug: string;
  workspaceId: string;
  externalUserId: string;
}

/**
 * Explicit confirm step for a signed-in claimer.
 *
 * The button is the ONLY thing that consumes the claim — the page render must
 * stay side-effect free (Slack fetches the URL to unfurl it). It also names the
 * Slack identity being bound, so a claimer can tell they are connecting the
 * right account.
 */
export function ClaimConfirm({ token, email, accountSlug, workspaceId, externalUserId }: Props) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const redeem = trpc.directory.redeemClaim.useMutation();

  async function confirm(): Promise<void> {
    setError(null);
    try {
      await redeem.mutateAsync({ token });
      await ensureDefaultActiveOrganization();
      router.push("/home");
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not claim this account"));
    }
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader className="text-center">
        <CardTitle>Join {accountSlug} and connect Slack</CardTitle>
        <CardDescription>
          {/* Name the ORGANISATION, not just the ids: confirming makes you a
              member of it, with access to its projects, tasks and memories.
              Consent has to describe the thing it grants. */}
          You&apos;ll join the unc organisation <strong>{accountSlug}</strong> as a member, and
          Slack user <span className="font-mono">{externalUserId}</span> in workspace{" "}
          <span className="font-mono">{workspaceId}</span> will be linked to{" "}
          <span className="font-mono">{email}</span>.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>Could not connect</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <Button
          className="w-full"
          disabled={redeem.isPending}
          data-testid="claim-confirm-submit"
          onClick={() => {
            void confirm();
          }}
        >
          <PendingIcon pending={redeem.isPending} icon={Link2} data-icon="inline-start" />
          Connect account
        </Button>
      </CardContent>
    </Card>
  );
}
