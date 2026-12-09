"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";
import { LogIn } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { clearAllClientCache } from "@/lib/client-db/db";
import { resetTaskEventCache } from "@/hooks/use-task-ui-events";
import { ensureDefaultActiveOrganization } from "@/lib/ensure-active-organization";
import { slugifyHandle } from "@/lib/slugify-handle";

interface Props {
  token: string;
  email: string;
  accountSlug: string;
  workspaceId: string;
  externalUserId: string;
}

/**
 * Signup-and-claim for someone with no unc account — the case the whole
 * self-serve route exists for.
 *
 * The email field is fixed and read-only, and the server ignores anything sent
 * for it: it comes from the Slack profile, stored on the claim at issue time.
 * See the refusal comment in the route handler for why a typed email is not an
 * option here.
 */
export function ClaimSignupForm({ token, email, accountSlug, workspaceId, externalUserId }: Props) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const handleRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    // Read the DOM, not React state — see the comment above the inputs.
    const handle = handleRef.current?.value ?? "";
    const password = passwordRef.current?.value ?? "";
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(`/api/claim/${encodeURIComponent(token)}/sign-up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ password, handle }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
          message?: string;
        } | null;
        throw new Error(
          body?.message ?? body?.error ?? `Sign-up failed (HTTP ${String(res.status)})`,
        );
      }
      const data = (await res.json()) as { signInRequired?: boolean };
      if (data.signInRequired) {
        router.push("/login");
        return;
      }
      queryClient.clear();
      resetTaskEventCache();
      await clearAllClientCache();
      await ensureDefaultActiveOrganization();
      router.push("/home");
      router.refresh();
    } catch (e2) {
      setError(errorText(e2, "Sign-up failed"));
      // Success stays pending until the navigation unmounts this form.
      setLoading(false);
    }
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader className="text-center">
        <CardTitle>Create your unc account</CardTitle>
        <CardDescription>
          You&apos;ll join the unc organisation <strong>{accountSlug}</strong> as a member, and
          Slack user <span className="font-mono">{externalUserId}</span> in workspace{" "}
          <span className="font-mono">{workspaceId}</span> will be linked to the new account.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(e) => {
            void submit(e);
          }}
          data-testid="claim-signup-form"
        >
          {/* The username and password inputs are uncontrolled, and `submit`
              reads their values off the DOM nodes. A browser that autofills
              does so before React hydrates, and hydration deliberately leaves
              an already-filled value in place (react-dom `initInput`:
              `isHydrating || value === element.value || ...`). A controlled
              input would hold its own empty state against that filled DOM, so
              the form would post empty strings while both fields still looked
              filled — and `required` would not catch it, because the DOM values
              are there. */}
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="claim-email">Email</FieldLabel>
              <Input id="claim-email" value={email} disabled readOnly aria-readonly />
              <FieldDescription>
                Taken from your Slack profile — it cannot be changed here.
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="claim-handle">Username</FieldLabel>
              <Input
                id="claim-handle"
                data-testid="claim-handle"
                ref={handleRef}
                defaultValue={slugifyHandle(email.split("@")[0] ?? "")}
                autoComplete="nickname"
                disabled={loading}
                required
              />
              <FieldDescription>Lowercase, [a-z0-9-]</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="claim-password">Password</FieldLabel>
              <Input
                id="claim-password"
                data-testid="claim-password"
                ref={passwordRef}
                type="password"
                autoComplete="new-password"
                disabled={loading}
                required
                minLength={8}
              />
            </Field>
            {error ? (
              <Field>
                <Alert variant="destructive">
                  <AlertTitle>Could not connect account</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              </Field>
            ) : null}
            <Field>
              <Button
                type="submit"
                className="w-full"
                disabled={loading}
                data-testid="claim-signup-submit"
              >
                <PendingIcon pending={loading} icon={LogIn} data-icon="inline-start" />
                Create account & connect
              </Button>
            </Field>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}
