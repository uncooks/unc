import type { BetterAuthPlugin } from "better-auth";
import { authAdapterSchema } from "@/server/db/schema";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export interface AuthExtensionRoute {
  /** An exact pathname, or a subtree prefix ending in `/*`. */
  path: string;
  handler(request: Request): Promise<Response>;
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- Adapter model values are opaque to the registry.
type ExtensionAdapterSchema = Record<string, unknown>;

/** @public A server extension owns forge OAuth signup admission. */
export interface OAuthSignupHook {
  allowsProvider(providerId: string): boolean;
  bindStartContext(input: {
    db: AppDbOrTx;
    providerId: string;
    request: Request | undefined;
    body: JsonValue;
  }): Promise<JsonValue | undefined>;
  admit(input: {
    db: AppDbOrTx;
    providerId: string;
    providerAccountId: string;
    profile: JsonValue;
    serverContext: JsonValue;
    action: "create-user" | "link-account";
    targetUserId?: string;
  }): Promise<boolean>;
}

/** Verified callback evidence is independent of signup admission. */
export interface VerifiedForgeOAuth {
  readonly action: "create-user" | "link-account" | "sign-in";
  readonly providerId: string;
  readonly providerAccountId: string;
  readonly userId?: string;
  readonly admitted: boolean;
}

export type AccessGateSurface =
  | { kind: "page" | "api"; pathname: string; method: string }
  | { kind: "auth"; endpoint: string; method: string }
  | { kind: "rpc"; path: string; type: "query" | "mutation" | "subscription"; meta?: JsonObject }
  | { kind: "websocket"; endpoint: string; phase: "handshake" | "renewal" }
  | {
      kind: "auth-operation";
      operation:
        | "password-reset-request"
        | "password-reset-redeem"
        | "verification-email"
        | "verify-email"
        | "credential-create"
        | "credential-update"
        | "session-create";
      oauth?: VerifiedForgeOAuth;
      providerId?: string;
      providerAccountId?: string;
    };

export interface AccessGateInput {
  db: AppDbOrTx;
  userId: string;
  sessionId?: string;
  surface: AccessGateSurface;
}

export type AccessGateDecision =
  | { kind: "allow" }
  | { kind: "deny" }
  | { kind: "redirect"; url: string };

/** @public An optional extension authorizes access by verified user and server surface. */
export type AccessGate = (
  input: AccessGateInput,
) => AccessGateDecision | Promise<AccessGateDecision>;

interface AuthExtension {
  id: string;
  plugins?: () => BetterAuthPlugin[];
  adapterSchema?: ExtensionAdapterSchema;
  routes?: AuthExtensionRoute[];
  uncCloudClientEnabled?: () => boolean;
  oauthSignup?: OAuthSignupHook;
  accessGate?: AccessGate;
}

interface AuthExtensionState {
  extensions: Map<string, AuthExtension>;
  adapterSchema: ExtensionAdapterSchema;
  sealed: boolean;
}

// The custom server and Next route bundle can load separate copies of this module.
const STATE_KEY = Symbol.for("unc.auth.extensions");

function state(): AuthExtensionState {
  const holder = globalThis as { [STATE_KEY]?: AuthExtensionState };
  return (holder[STATE_KEY] ??= { extensions: new Map(), adapterSchema: {}, sealed: false });
}

/** @public Downstream server.ts registers extensions before auth is first built. */
export function registerAuthExtension(extension: AuthExtension): void {
  const current = state();
  if (current.sealed) throw new Error("Auth extension registry is sealed");
  if (current.extensions.has(extension.id)) {
    throw new Error(`Duplicate auth extension: ${extension.id}`);
  }
  if (extension.oauthSignup && authExtensionOAuthSignup())
    throw new Error("An auth extension already owns OAuth signup");

  if (extension.accessGate && authExtensionAccessGate())
    throw new Error("An auth extension already owns the access gate");

  const adapterSchema = { ...extension.adapterSchema };
  for (const model of Object.keys(adapterSchema)) {
    if (Object.hasOwn(authAdapterSchema, model) || Object.hasOwn(current.adapterSchema, model)) {
      throw new Error(`Auth extension cannot replace adapter model: ${model}`);
    }
  }

  current.adapterSchema = { ...current.adapterSchema, ...adapterSchema };
  current.extensions.set(extension.id, {
    ...extension,
    routes: extension.routes?.map((route) => ({ ...route })),
  });
}

/** Only one extension can own signup; unrelated extensions remain independent. */
export function authExtensionOAuthSignup(): OAuthSignupHook | undefined {
  for (const extension of state().extensions.values()) {
    if (extension.oauthSignup) return extension.oauthSignup;
  }
  return undefined;
}

export function authExtensionAccessGate(): AccessGate | undefined {
  for (const extension of state().extensions.values()) {
    if (extension.accessGate) return extension.accessGate;
  }
  return undefined;
}

export function authExtensionPlugins(): BetterAuthPlugin[] {
  const current = state();
  current.sealed = true;
  return Array.from(current.extensions.values()).flatMap(
    (extension) => extension.plugins?.() ?? [],
  );
}

export function authExtensionAdapterSchema(): ExtensionAdapterSchema {
  const current = state();
  current.sealed = true;
  return { ...current.adapterSchema };
}

export async function dispatchAuthExtensionRoute(request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  let prefixMatch: AuthExtensionRoute | undefined;
  for (const extension of state().extensions.values()) {
    for (const route of extension.routes ?? []) {
      if (!route.path.endsWith("/*")) {
        if (route.path === pathname) return route.handler(request);
      } else if (
        pathname.startsWith(route.path.slice(0, -1)) &&
        (!prefixMatch || route.path.length > prefixMatch.path.length)
      ) {
        prefixMatch = route;
      }
    }
  }

  if (prefixMatch) return prefixMatch.handler(request);
  return Response.json({ error: "not_found" }, { status: 404 });
}

/** @public An extension may veto use of the unc cloud client. */
export function uncCloudClientEnabled(): boolean {
  for (const extension of state().extensions.values()) {
    if (extension.uncCloudClientEnabled?.() === false) return false;
  }
  return true;
}
