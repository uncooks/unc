"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorDetail } from "@/lib/error-text";
import { LogIn } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useRef, useState, type ComponentProps } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { useQueryClient } from "@tanstack/react-query";
import { ForgeSignInOptions, type LoginProviderFlags } from "@/components/forge-sign-in-options";
import { trpc } from "@/components/providers";
import { forgeSignInErrorMessage } from "@/lib/forge-auth-errors";
import { authClient, passwordAuthClient } from "@/lib/auth-client";
import { completeSignIn } from "@/lib/complete-sign-in";
import { loginPath, safeNextPath } from "@/lib/safe-next-path";
import { useTenantHost } from "@/contexts/tenant-host";
import { tenantAuthReturnUrl, verificationResendCallback } from "@/lib/tenant-auth-urls";
import type { loadTenantLogin } from "@/server/auth/tenant-login";
import { cn } from "@/lib/utils";

const VERIFICATION_ERRORS = new Set(["TOKEN_EXPIRED", "INVALID_TOKEN", "USER_NOT_FOUND"]);

export function LoginForm({
  className,
  devPrefill,
  providers = { github: false, gitlabCom: false, gitlabSelfHosted: false },
  passwordResetEnabled = false,
  tenantLogin = null,
  ...props
}: ComponentProps<"div"> & {
  /** When set (local PGlite dev only), prefills the seeded credentials. */
  devPrefill?: { email: string; password: string };
  providers?: LoginProviderFlags;
  tenantLogin?: Awaited<ReturnType<typeof loadTenantLogin>>;
  /** Email is configured, so "Forgot password?" can send a reset link. */
  passwordResetEnabled?: boolean;
}) {
  const router = useRouter();
  const tenant = useTenantHost();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [verificationSentTo, setVerificationSentTo] = useState<string | null>(null);

  const callbackCode = searchParams.get("error");
  // Better Auth's verify-email redirect appends these to its `/login` callback.
  const callbackError =
    !searchParams.get("provider") && callbackCode && VERIFICATION_ERRORS.has(callbackCode)
      ? "That verification link is invalid or expired. Sign in to get a new one."
      : forgeSignInErrorMessage(callbackCode, searchParams.get("provider"));
  const visibleError = error ?? (loading || verificationSentTo ? null : callbackError);
  const passwordUpdated = searchParams.get("reset") === "1";
  const hasSelfHostedGitLab = tenantLogin
    ? tenantLogin.gitlabInstances.length > 0
    : providers.gitlabSelfHosted;

  async function signInWithProvider(
    provider: string,
    label: "github" | "gitlab" | "gitlab-self-hosted",
  ): Promise<void> {
    setError(null);
    setLoading(true);
    try {
      const next = safeNextPath(searchParams.get("next"));
      const result = await authClient.signIn.social({
        provider,
        callbackURL: tenantAuthReturnUrl(
          next ? `/login/complete?next=${encodeURIComponent(next)}` : "/login/complete",
          tenant,
          window.location.origin,
        ),
        errorCallbackURL: tenantAuthReturnUrl(
          loginPath(next, { provider: label }),
          tenant,
          window.location.origin,
        ),
      });
      if (result.error)
        throw new Error(result.error.message ?? `HTTP ${String(result.error.status)}`);
    } catch (failure) {
      setError(`Sign-in could not be started: ${errorDetail(failure)}`);
      setLoading(false);
    }
  }

  async function signInSelfHosted(input: { orgSlug: string; host: string }): Promise<void> {
    setError(null);
    setLoading(true);
    try {
      const result = await utils.auth.resolveSelfHostedGitlab.fetch(input);
      await signInWithProvider(result.providerId, "gitlab-self-hosted");
    } catch (failure) {
      // NOT_FOUND carries the server's "no self-hosted GitLab is registered" copy.
      setError(errorDetail(failure));
      setLoading(false);
    }
  }

  async function submit(): Promise<void> {
    // Read the DOM, not React state — see the comment above the inputs.
    const email = emailRef.current?.value ?? "";
    const password = passwordRef.current?.value ?? "";
    setError(null);
    setVerificationSentTo(null);
    setLoading(true);
    // `callbackURL` is where a re-sent verification link lands; it keeps a
    // validated `next` so the verified user still returns there.
    const { data, error: err } = await passwordAuthClient.signIn.email({
      email,
      password,
      callbackURL: verificationResendCallback(searchParams.get("next"), tenant),
    });
    if (err) {
      setLoading(false);
      if (err.code === "EMAIL_NOT_VERIFIED") {
        setVerificationSentTo(email);
        return;
      }
      setError(err.message ?? "Sign in failed");
      return;
    }
    // A successful sign-in stays pending until the navigation unmounts this
    // form: the cache purge, active-org call and `/home` fetch all follow it.
    try {
      await completeSignIn(queryClient, data.user.id);
    } catch (failure) {
      setLoading(false);
      setError(`Sign-in could not be completed: ${errorDetail(failure)}`);
      return;
    }
    // `/home`, not `/`: the origin root is the promo site (nginx serves it
    // ahead of this app), so defaulting there walks the user out of the app.
    const next = safeNextPath(searchParams.get("next")) ?? "/home";
    router.push(next);
    router.refresh();
  }

  return (
    <div className={cn("flex flex-col gap-6", className)} {...props}>
      <Card>
        <CardHeader className="text-center">
          <CardTitle className="text-xl">
            {tenantLogin?.exists ? `Sign in to ${tenantLogin.accountSlug}` : "Sign in"}
          </CardTitle>
          <CardDescription>
            {devPrefill
              ? "Dev mode — seeded credentials prefilled, just click Sign in."
              : providers.github || providers.gitlabCom || hasSelfHostedGitLab
                ? `Your ${[
                    providers.github && "GitHub",
                    (providers.gitlabCom || hasSelfHostedGitLab) && "GitLab",
                  ]
                    .filter(Boolean)
                    .join(" or ")} account, or email and password.`
                : "Email and password for your unc account."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {verificationSentTo ? (
            <Alert className="mb-4" data-testid="login-verify-email">
              <AlertTitle>Verify your email first</AlertTitle>
              <AlertDescription>
                We sent a new link to {verificationSentTo}. Open it to sign in.
              </AlertDescription>
            </Alert>
          ) : passwordUpdated && !visibleError ? (
            <Alert className="mb-4" data-testid="login-password-updated">
              <AlertTitle>Password updated</AlertTitle>
              <AlertDescription>Sign in with your new password.</AlertDescription>
            </Alert>
          ) : null}
          {visibleError ? (
            <Alert variant="destructive" className="mb-4" role="alert">
              <AlertTitle data-testid="login-alert-title">Could not sign in</AlertTitle>
              <AlertDescription>{visibleError}</AlertDescription>
            </Alert>
          ) : null}
          <ForgeSignInOptions
            providers={providers}
            tenantInstances={tenantLogin?.gitlabInstances}
            onTenantInstance={(providerId) => {
              void signInWithProvider(providerId, "gitlab-self-hosted");
            }}
            pending={loading}
            onSignIn={(provider) => {
              void signInWithProvider(provider, provider);
            }}
            onSelfHosted={(input) => {
              void signInSelfHosted(input);
            }}
          />
          {/* The credential inputs are uncontrolled, and `submit` reads their
              values off the DOM nodes. A browser that autofills saved
              credentials does so before React hydrates, and hydration
              deliberately leaves an already-filled value in place
              (`initInput`: `isHydrating || value === element.value || ...`).
              A controlled input would hold its own empty state against that
              filled DOM, so the form would post empty strings while both
              fields still looked filled — and `required` would not catch it,
              because the DOM values are there.

              The inputs also carry no `name`, matching the claim/invite signup
              forms. Submission runs entirely through `onSubmit`, which does
              not exist until React hydrates; a click before then performs a
              native GET to this same URL, and a `name` would put the typed
              password in the query string — URL bar, history, Referer, access
              logs. Without one the native submit carries no credentials. Password
              managers key on `autoComplete`, which is set below. */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            {/* The one named field, so a native submit before hydration
                reloads this page with the return path intact. */}
            {searchParams.get("next") ? (
              <input type="hidden" name="next" value={searchParams.get("next") ?? ""} />
            ) : null}
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="login-email">Email</FieldLabel>
                <Input
                  id="login-email"
                  data-testid="login-email"
                  ref={emailRef}
                  type="email"
                  autoComplete="email"
                  placeholder="you@company.com"
                  defaultValue={devPrefill?.email}
                  required
                  disabled={loading}
                />
              </Field>
              <Field>
                <div className="flex items-center">
                  <FieldLabel htmlFor="login-password">Password</FieldLabel>
                  {passwordResetEnabled ? (
                    <Link
                      href="/forgot-password"
                      className="ml-auto text-13 text-t3 underline-offset-4 transition-colors hover:text-t1 hover:underline"
                      data-testid="login-forgot-password"
                    >
                      Forgot password?
                    </Link>
                  ) : null}
                </div>
                <Input
                  id="login-password"
                  data-testid="login-password"
                  ref={passwordRef}
                  type="password"
                  autoComplete="current-password"
                  defaultValue={devPrefill?.password}
                  required
                  disabled={loading}
                />
              </Field>
              <Field>
                <Button
                  type="submit"
                  className="w-full"
                  disabled={loading}
                  data-testid="login-submit"
                >
                  <PendingIcon pending={loading} icon={LogIn} data-icon="inline-start" />
                  Sign in
                </Button>
              </Field>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * The form before `useSearchParams` resolves, built from the same card and
 * field primitives so the inputs land where these bars stood.
 */
export function LoginFormSkeleton({ className }: { className?: string }) {
  return (
    <SkeletonStatus className={cn("flex flex-col gap-6", className)}>
      <Card>
        <CardHeader className="flex flex-col items-center gap-2">
          <Skeleton className="h-6 w-24" />
          <Skeleton className="h-4 w-3/4" />
        </CardHeader>
        <CardContent>
          <FieldGroup>
            {[0, 1].map((i) => (
              <Field key={i}>
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-8 w-full" />
              </Field>
            ))}
            <Field>
              <Skeleton className="h-8 w-full" />
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>
    </SkeletonStatus>
  );
}
