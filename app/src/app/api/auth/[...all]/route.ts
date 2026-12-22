import { handleUncCloudCallback } from "@/server/unc-cloud/callback";
import { UNC_CLOUD_PATHS } from "@/server/unc-cloud/protocol";
import { runWithForgeOAuthContext } from "@/server/auth/forge-oauth-context";
import { toNextJsHandler } from "better-auth/next-js";
import { withRollbackCookieCleanup } from "@/server/auth/rollback-cookies";
import { getAuth } from "@/server/auth/auth";
import { gateRequestSession } from "@/server/auth/access-gate-http";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { INTERNAL_SERVER_ERROR_MESSAGE, publicHttpResponse } from "@/server/public-error";

export const { GET, POST } = toNextJsHandler(async (request: Request) => {
  return publicHttpResponse(async () => {
    const pathname = new URL(request.url).pathname;
    const refusal = await gateRequestSession(request, {
      kind: "auth",
      endpoint: pathname.slice("/api/auth".length),
      method: request.method,
    });
    if (refusal) return refusal;

    const handle = async () => {
      await ensureE2ePgliteBeforeDb();
      return withRollbackCookieCleanup(await (await getAuth()).handler(request));
    };
    if (request.method === "GET" && pathname === UNC_CLOUD_PATHS.callback)
      return handleUncCloudCallback(handle);
    const response = await runWithForgeOAuthContext(handle);
    if (response.status < 500) return response;
    return Response.json(
      { code: "INTERNAL_SERVER_ERROR", message: INTERNAL_SERVER_ERROR_MESSAGE },
      { status: response.status },
    );
  }, "auth");
});
