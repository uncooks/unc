import { loadTenantLogin } from "@/server/auth/tenant-login";
import { getRequestTenant } from "@/server/routing/request-tenant";
import { readOnboarding } from "@/server/onboarding/progress";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LoginForm, LoginFormSkeleton } from "@/components/login-form";
import { getLoginProviderFlags } from "@/server/auth/login-provider-flags";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { DEV_USER_EMAIL, DEV_USER_PASSWORD } from "@/server/db/dev-credentials";
import { emailEnabled } from "@/server/email";
import { safeNextPath } from "@/lib/safe-next-path";

export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await (await getAuth()).api.getSession({ headers: await headers() });
  if (session) {
    // A signed-in visit still resumes the flow that sent it here, as a fresh
    // sign-in would.
    const { next } = await searchParams;
    redirect(
      safeNextPath(typeof next === "string" ? next : null) ??
        ((await readOnboarding(getDb(), session.user.id)) ? "/onboarding" : "/home"),
    );
  }

  const db = getDb();
  const [providers, tenantLogin] = await Promise.all([
    getLoginProviderFlags(db),
    getRequestTenant().then((tenant) => loadTenantLogin(tenant, db)),
  ]);
  const anyUser = await db.select({ id: users.id }).from(users).limit(1);
  if (anyUser.length === 0) {
    redirect("/onboarding");
  }

  // In the local PGlite dev setup (`pnpm dev:pglite`, which sets DEV_SEED=1 and
  // seeds a known user) prefill the seeded credentials so signing in is one
  // click. Gated strictly on DEV_SEED so real deployments never leak creds.
  const devPrefill =
    process.env.DEV_SEED === "1"
      ? { email: DEV_USER_EMAIL, password: DEV_USER_PASSWORD }
      : undefined;

  return (
    <div className="flex flex-1 items-center justify-center p-8">
      {/* useSearchParams in LoginForm requires a Suspense boundary in Next 15. */}
      <Suspense fallback={<LoginFormSkeleton className="w-full max-w-sm" />}>
        <LoginForm
          className="w-full max-w-sm"
          devPrefill={devPrefill}
          providers={providers}
          tenantLogin={tenantLogin}
          passwordResetEnabled={emailEnabled()}
        />
      </Suspense>
    </div>
  );
}
