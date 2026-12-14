import { getSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import {
  authExtensionAccessGate,
  type AccessGateDecision,
  type AccessGateInput,
  type AccessGateSurface,
} from "./extensions";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const decisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("allow") }),
  z.strictObject({ kind: z.literal("deny") }),
  z.strictObject({ kind: z.literal("redirect"), url: z.string() }),
]);

/** An unregistered gate contributes no restriction. A registered gate must explicitly allow access. */
export async function decideAccess(input: AccessGateInput): Promise<AccessGateDecision> {
  const gate = authExtensionAccessGate();
  if (!gate) return { kind: "allow" };
  try {
    const decision = decisionSchema.safeParse(await gate(input));
    if (!decision.success) return { kind: "deny" };
    if (decision.data.kind !== "redirect") return decision.data;

    const raw = decision.data.url;
    if (
      !/^https?:\/\//i.test(raw) ||
      raw !== raw.trim() ||
      Array.from(raw).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    )
      return { kind: "deny" };
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
      return { kind: "deny" };
    return { kind: "redirect", url: url.href };
  } catch {
    return { kind: "deny" };
  }
}

interface SessionPrincipal {
  user: { id: string };
  session: { id: string };
}

/** This receives only a session that the surface has already authenticated. */
export async function gateSessionAccess(
  session: SessionPrincipal | null,
  db: AppDbOrTx,
  surface: AccessGateSurface,
): Promise<AccessGateDecision> {
  if (!session) return { kind: "allow" };
  return decideAccess({ db, userId: session.user.id, sessionId: session.session.id, surface });
}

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
  const { getDb } = await import("@/server/db/client");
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
  const { ensureE2ePgliteBeforeDb } = await import("@/server/db/e2e-pglite");
  await ensureE2ePgliteBeforeDb();
  const { getAuth } = await import("./auth");
  const auth = await getAuth();
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableRefresh: true, disableCookieCache: true },
  });
  if (!session) return null;
  const { getDb } = await import("@/server/db/client");
  return httpDecision(await gateSessionAccess(session, getDb(), surface), request.method);
}
