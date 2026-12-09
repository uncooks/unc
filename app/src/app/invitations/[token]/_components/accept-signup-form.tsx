"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";
import { LogIn } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useQueryClient } from "@tanstack/react-query";
import { clearAllClientCache } from "@/lib/client-db/db";
import { resetTaskEventCache } from "@/hooks/use-task-ui-events";
import { ensureDefaultActiveOrganization } from "@/lib/ensure-active-organization";
import { slugifyHandle } from "@/lib/slugify-handle";
import { inviteeLabel } from "@/lib/invitee-label";

interface Props {
  token: string;
  /** Null for a handle invitation: its resolved address is not shown. */
  email: string | null;
  handle: string | null;
  role: string;
}

/**
 * Inline signup form for invitees who don't yet have a `users` row. Calls
 * the gated `POST /api/invitations/[token]/sign-up` route which:
 *   - validates the token (pending + not expired),
 *   - rejects if a user already exists for the invitation email,
 *   - creates the user, accepts the invitation, mints a session cookie,
 *   - returns `{ slug }` for the post-redirect.
 */
export function AcceptSignupForm({ token, email, handle, role }: Props) {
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
      const res = await fetch(`/api/invitations/${encodeURIComponent(token)}/sign-up`, {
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
      const data = (await res.json()) as { slug: string; signInRequired?: boolean };
      if (data.signInRequired) {
        // Account + membership were committed but sign-in didn't take. Send
        // them through /login, which lands on the app home afterwards.
        router.push("/login");
        return;
      }
      // Fresh account on a possibly-shared machine — drop any prior user's
      // in-memory + IndexedDB-persisted react-query cache (and in-memory
      // per-task event cache) before entering the app. Awaited before
      // navigation — the per-query persister lazily restores from the same
      // IndexedDB store on mount, so a race here could paint the outgoing
      // user's cards.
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
        <CardTitle>Accept invitation</CardTitle>
        <CardDescription>
          Create a unc account for{" "}
          <span className="font-mono">{inviteeLabel({ email, handle })}</span> to join as {role}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(e) => {
            void submit(e);
          }}
          data-testid="invite-signup-form"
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
            {email !== null ? (
              <Field>
                <FieldLabel htmlFor="invite-email">Email</FieldLabel>
                <Input id="invite-email" value={email} disabled readOnly aria-readonly />
                <FieldDescription>This email is fixed by the invitation.</FieldDescription>
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor="invite-handle">Username</FieldLabel>
              <Input
                id="invite-handle"
                data-testid="invite-handle"
                ref={handleRef}
                defaultValue={slugifyHandle(handle ?? email?.split("@")[0] ?? "")}
                autoComplete="nickname"
                disabled={loading}
                required
              />
              <FieldDescription>Lowercase, [a-z0-9-]</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="invite-password">Password</FieldLabel>
              <Input
                id="invite-password"
                data-testid="invite-password"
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
                  <AlertTitle>Could not accept invitation</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              </Field>
            ) : null}
            <Field>
              <Button
                type="submit"
                className="w-full"
                disabled={loading}
                data-testid="invite-signup-submit"
              >
                <PendingIcon pending={loading} icon={LogIn} data-icon="inline-start" />
                Accept & sign up
              </Button>
            </Field>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}
