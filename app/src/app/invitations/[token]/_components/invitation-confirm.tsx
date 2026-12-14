"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";
import { Check, LogIn } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/components/providers";
import { ensureDefaultActiveOrganization } from "@/lib/ensure-active-organization";

interface Props {
  token: string;
  email: string;
  role: string;
}

/** The signed-in acceptance action. Rendering this component never consumes the invitation. */
export function InvitationConfirm({ token, email, role }: Props) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [committed, setCommitted] = useState(false);
  const submissionLocked = useRef(false);
  const accept = trpc.invitation.accept.useMutation();

  async function confirm(): Promise<void> {
    if (submissionLocked.current) return;
    submissionLocked.current = true;
    setError(null);

    try {
      await accept.mutateAsync({ token });
    } catch (cause) {
      submissionLocked.current = false;
      setError(errorText(cause, "Could not accept the invitation"));
      return;
    }

    setCommitted(true);
    try {
      await ensureDefaultActiveOrganization();
    } catch {
      // Acceptance is committed. Home can recover without presenting a retry
      // that would submit the consumed token again.
    }
    router.push("/home");
    router.refresh();
  }

  const disabled = accept.isPending || committed;

  return (
    <Card className="w-full max-w-sm">
      <CardHeader className="text-center">
        <CardTitle>Accept invitation</CardTitle>
        <CardDescription>
          Join as {role} using <span className="font-mono">{email}</span>.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>Could not accept invitation</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <Button
          className="w-full"
          disabled={disabled}
          data-testid="invitation-confirm-submit"
          onClick={() => {
            void confirm();
          }}
        >
          <PendingIcon
            pending={accept.isPending}
            icon={committed ? Check : LogIn}
            data-icon="inline-start"
          />
          {committed ? "Accepted" : "Accept & join"}
        </Button>
      </CardContent>
    </Card>
  );
}
