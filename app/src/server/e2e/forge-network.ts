import { forgeOAuthTestOrigin } from "@/server/auth/forge-oauth-endpoints";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";

// Share registration with scheduler and independently bundled Next.js routes.
const ORIGINS_KEY = Symbol.for("unc.e2e.forge-origins");
type ForgeGlobal = typeof globalThis & { [ORIGINS_KEY]?: Map<string, string> };
const processGlobal: ForgeGlobal = globalThis;
const origins = (processGlobal[ORIGINS_KEY] ??= new Map<string, string>());

/** Same two-stage opt-in as the Slack running-app fake; never enables production I/O. */
export function assertForgeE2eGate(): void {
  if (!e2eFixturesEnabled() || process.env.UNC_FORGE_FAKE !== "1")
    throw new TRPCError({ code: "FORBIDDEN", message: "Forge E2E-only fixture" });
}

export function registerForgeE2eOrigin(installationId: number, origin: string): void {
  assertForgeE2eGate();
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TRPCError({ code: "BAD_REQUEST", message: "Loopback fixture origin required" });
  origins.set(String(installationId), url.origin);
}

/** App minting and coverage reads use the installation-scoped fake server. */
export function forgeE2eAppFetch(input: string, init: RequestInit): Promise<Response> | undefined {
  if (process.env.UNC_FORGE_FAKE !== "1") return undefined;
  if (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled())
    throw new Error(
      "UNC_FORGE_FAKE is only available under tests or an e2e server (E2E_DB=pglite|postgres)",
    );
  const url = new URL(input);
  const id = /^\/app\/installations\/(\d+)(?:\/access_tokens)?$/.exec(url.pathname)?.[1];
  const tokenId = /^Bearer forge-e2e-installation-token-(\d+)$/.exec(
    new Headers(init.headers).get("authorization") ?? "",
  )?.[1];
  const origin = id
    ? origins.get(id)
    : url.pathname === "/installation/repositories" && tokenId
      ? origins.get(tokenId)
      : url.pathname === "/app"
        ? [...origins.values()].at(-1)
        : undefined;
  if (!origin) {
    // The launcher hosts authenticated App requests on the OAuth fake itself.
    // Never forward its credentials to a registered installation server.
    if (url.origin !== forgeOAuthTestOrigin()) return undefined;
    return fetch(input, { ...init, redirect: "error" });
  }
  // App JWTs stay in the control plane; the fake receives no credential headers.
  return fetch(`${origin}${url.pathname}${url.search}`, {
    method: init.method,
    body: init.body,
    signal: init.signal,
    headers: { "content-type": "application/json" },
    redirect: "error",
  });
}
