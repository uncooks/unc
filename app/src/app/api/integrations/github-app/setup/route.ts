import { publicHttpResponse } from "@/server/public-error";
import {
  onboardingGithubRejectedReturn,
  onboardingGithubConnectReturn,
  onboardingGithubReturn,
} from "@/server/onboarding/github-return";
import { NextResponse } from "next/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { handleGithubAppSetupCallback } from "@/server/git/github-app/install";
import { resolvePublicOrigin } from "@/server/lib/public-origin";

/** GitHub App setup URL. See `handleGithubAppSetupCallback`. */
export async function GET(request: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const url = new URL(request.url);
    const session = await (await getAuth()).api.getSession({ headers: request.headers });
    const refusal = await gateSessionHttp(request, session);
    if (refusal) return refusal;
    const path = await handleGithubAppSetupCallback({
      db: getDb(),
      session: session ? { userId: session.user.id, sessionId: session.session.id } : null,
      installationId: url.searchParams.get("installation_id"),
      setupAction: url.searchParams.get("setup_action"),
      state: url.searchParams.get("state"),
      onVerifiedReturn: (path, accountId) =>
        onboardingGithubReturn(getDb(), session?.user.id, path, "install", accountId),
    });
    const rejectedDestination = await onboardingGithubRejectedReturn(
      getDb(),
      session?.user.id,
      path,
      "install",
    );
    const destination = await onboardingGithubConnectReturn(
      getDb(),
      session?.user.id,
      rejectedDestination,
    );
    const response = NextResponse.redirect(`${resolvePublicOrigin()}${destination}`, 303);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  }, "api/integrations/github-app/setup/route.ts");
}
