import { publicHttpResponse } from "@/server/public-error";
import {
  onboardingGithubRejectedReturn,
  onboardingGithubReturn,
} from "@/server/onboarding/github-return";
import { NextResponse } from "next/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { handleGithubAppManifestCallback } from "@/server/git/github-app/manifest-callback";
import { resolvePublicOrigin } from "@/server/lib/public-origin";

/** GitHub App manifest flow return. See `handleGithubAppManifestCallback`. */
export async function GET(request: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const url = new URL(request.url);
    const session = await (await getAuth()).api.getSession({ headers: request.headers });
    const refusal = await gateSessionHttp(request, session);
    if (refusal) return refusal;
    const path = await handleGithubAppManifestCallback({
      db: getDb(),
      session: session
        ? { userId: session.user.id, sessionId: session.session.id, email: session.user.email }
        : null,
      code: url.searchParams.get("code"),
      state: url.searchParams.get("state"),
      onVerifiedReturn: (path) => onboardingGithubReturn(getDb(), session?.user.id, path, "create"),
    });
    const destination = await onboardingGithubRejectedReturn(
      getDb(),
      session?.user.id,
      path,
      "create",
    );
    const response = NextResponse.redirect(`${resolvePublicOrigin()}${destination}`, 303);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  }, "api/admin/github-app/manifest/callback/route.ts");
}
