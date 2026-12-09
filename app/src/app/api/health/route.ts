import { NextResponse } from "next/server";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";

export const runtime = "nodejs";
// Never prerender/cache: the container healthcheck must hit a live response.
export const dynamic = "force-dynamic";

/**
 * Liveness probe for the Docker healthcheck. Deliberately unauthenticated and
 * side-effect free so it returns 200 without touching the auth-gated app shell
 * (which `redirect()`s to /login and surfaces a phantom render error on every
 * probe — see src/app/(app)/layout.tsx).
 */
export function GET(): NextResponse {
  // Under the capstone E2E seam this reads the overridden origin; see
  // `resolveUsableExternalPublicOrigin`.
  const externalPublicOrigin = resolveUsableExternalPublicOrigin();
  return NextResponse.json({
    status: "ok",
    // This canonical public routing value is intentionally exposed so browser
    // controls cannot substitute their own (possibly local) window origin.
    // Credentials and raw/unusable configuration values remain server-only.
    externalPublicOrigin,
    externalPublicOriginConfigured: externalPublicOrigin !== null,
  });
}
