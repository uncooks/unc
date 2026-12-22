import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getRequestTenant } from "@/server/routing/request-tenant";
import { tenantOrigin } from "@/lib/tenant-host";

export async function GET(request: Request) {
  return publicHttpResponse(async () => {
    const session = await (await getAuth()).api.getSession({ headers: request.headers });
    const refusal = await gateSessionHttp(request, session);
    if (refusal) return refusal;
    const { policy, tenantSlug } = await getRequestTenant(request.headers);
    const origin = tenantSlug
      ? tenantOrigin(policy.canonicalOrigin, tenantSlug)
      : policy.canonicalOrigin;
    return NextResponse.redirect(origin + (session ? "/onboarding" : "/login"), 303);
  }, "api/onboarding/github/link-error/route.ts");
}
