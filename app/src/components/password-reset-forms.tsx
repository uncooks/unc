"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { KeyRound, Mail } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";
import { cn } from "@/lib/utils";

const MIN_PASSWORD_LENGTH = 12;
const LINK_CLASS = "text-t3 underline-offset-4 transition-colors hover:text-t1 hover:underline";

function BackToLogin() {
  return (
    <p className="mt-4 text-center text-13">
      <Link href="/login" className={LINK_CLASS} data-testid="password-reset-back">
        Back to sign in
      </Link>
    </p>
  );
}

/** Asks for a reset link. The answer never reveals whether the address has an account. */
export function ForgotPasswordForm({
  className,
  accountSlug,
}: {
  className?: string;
  accountSlug?: string;
}) {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(): Promise<void> {
    const address = email.trim();
    setError(null);
    setPending(true);
    const { error: err } = await authClient.requestPasswordReset({ email: address });
    setPending(false);
    if (err) {
      setError(err.message ?? "The reset link could not be sent. Try again.");
      return;
    }
    setSentTo(address);
  }

  return (
    <div className={cn("flex flex-col gap-6", className)}>
      <Card>
        <CardHeader className="text-center">
          <CardTitle className="text-xl">
            {accountSlug ? `Reset your password for ${accountSlug}` : "Reset your password"}
          </CardTitle>
          <CardDescription>We&apos;ll email you a link to choose a new one.</CardDescription>
        </CardHeader>
        <CardContent>
          {sentTo ? (
            <Alert data-testid="forgot-password-sent">
              <AlertTitle>Check your email</AlertTitle>
              <AlertDescription>
                If an account exists for {sentTo}, we sent a reset link. It expires in 1 hour.
              </AlertDescription>
            </Alert>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              {error ? (
                <Alert variant="destructive" className="mb-4">
                  <AlertTitle>Could not send the link</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="forgot-email">Email</FieldLabel>
                  <Input
                    id="forgot-email"
                    data-testid="forgot-password-email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@company.com"
                    required
                    disabled={pending}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                    }}
                  />
                </Field>
                <Field>
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={pending || email.trim().length === 0}
                    data-testid="forgot-password-submit"
                  >
                    <PendingIcon pending={pending} icon={Mail} data-icon="inline-start" />
                    Send reset link
                  </Button>
                </Field>
              </FieldGroup>
            </form>
          )}
          <BackToLogin />
        </CardContent>
      </Card>
    </div>
  );
}

/** Sets a new password from an emailed token; success signs every session out. */
export function ResetPasswordForm({
  className,
  token,
  accountSlug,
}: {
  className?: string;
  token: string | null;
  accountSlug?: string;
}) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(token === null);
  const [pending, setPending] = useState(false);

  async function submit(): Promise<void> {
    if (!token) return;
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Use at least ${String(MIN_PASSWORD_LENGTH)} characters.`);
      return;
    }
    if (password !== confirm) {
      setError("The passwords don't match.");
      return;
    }
    setError(null);
    setPending(true);
    const { error: err } = await authClient.resetPassword({ newPassword: password, token });
    if (err) {
      setPending(false);
      if (err.code === "INVALID_TOKEN") setInvalid(true);
      else setError(err.message ?? "The password could not be changed. Try again.");
      return;
    }
    router.replace("/login?reset=1");
  }

  return (
    <div className={cn("flex flex-col gap-6", className)}>
      <Card>
        <CardHeader className="text-center">
          <CardTitle className="text-xl">
            {accountSlug ? `Choose a new password for ${accountSlug}` : "Choose a new password"}
          </CardTitle>
          <CardDescription>
            Signing in again is required on every device afterwards.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {invalid ? (
            <Alert variant="destructive" data-testid="reset-password-invalid">
              <AlertTitle>This reset link is invalid or expired</AlertTitle>
              <AlertDescription>
                <Link href="/forgot-password" className={LINK_CLASS}>
                  Request a new link
                </Link>
              </AlertDescription>
            </Alert>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              {error ? (
                <Alert variant="destructive" className="mb-4" data-testid="reset-password-error">
                  <AlertTitle>Could not change the password</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="reset-password">New password</FieldLabel>
                  <Input
                    id="reset-password"
                    data-testid="reset-password-new"
                    type="password"
                    autoComplete="new-password"
                    required
                    disabled={pending}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                    }}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="reset-password-confirm">Confirm password</FieldLabel>
                  <Input
                    id="reset-password-confirm"
                    data-testid="reset-password-confirm"
                    type="password"
                    autoComplete="new-password"
                    required
                    disabled={pending}
                    value={confirm}
                    onChange={(e) => {
                      setConfirm(e.target.value);
                    }}
                  />
                </Field>
                <Field>
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={pending}
                    data-testid="reset-password-submit"
                  >
                    <PendingIcon pending={pending} icon={KeyRound} data-icon="inline-start" />
                    Update password
                  </Button>
                </Field>
              </FieldGroup>
            </form>
          )}
          <BackToLogin />
        </CardContent>
      </Card>
    </div>
  );
}
