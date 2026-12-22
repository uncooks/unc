import { getSessionCookie } from "better-auth/cookies";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { getAuth } from "./auth";
import { gateSessionAccess, type SessionPrincipal } from "./access-gate";
import {
  authExtensionAccessGate,
  type AccessGateDecision,
  type AccessGateSurface,
} from "./extensions";

function httpDecision(decision: AccessGateDecision, method: string): Response | null {
  if (decision.kind === "allow") return null;
  if (decision.kind === "redirect")
    return new Response(null, {
      status: method === "GET" || method === "HEAD" ? 307 : 303,
      headers: { Location: decision.url, "Cache-Control": "private, no-store" },
    });
  return Response.json(
    { error: "FORBIDDEN" },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}

/** Gate the browser-session branch of an API route, preserving independent token access. */
export async function gateSessionHttp(
  request: Request,
  session: SessionPrincipal | null,
): Promise<Response | null> {
  if (!session || !authExtensionAccessGate()) return null;
  return httpDecision(
    await gateSessionAccess(session, getDb(), {
      kind: "api",
      pathname: new URL(request.url).pathname,
      method: request.method,
    }),
    request.method,
  );
}

/** Probe only when a gate is installed and the request may carry a session. */
export async function gateRequestSession(
  request: Request,
  surface: AccessGateSurface,
): Promise<Response | null> {
  if (!authExtensionAccessGate()) return null;
  if (!getSessionCookie(request.headers) && !request.headers.has("authorization")) return null;
  await ensureE2ePgliteBeforeDb();
  const auth = await getAuth();
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableRefresh: true, disableCookieCache: true },
  });
  if (!session) return null;
  return httpDecision(await gateSessionAccess(session, getDb(), surface), request.method);
}
