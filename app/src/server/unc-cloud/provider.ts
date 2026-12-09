import { APIError, getOAuthState } from "better-auth/api";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import { serverEnv } from "@/env/server";
import { uncCloudClientEnabled } from "@/server/auth/extensions";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { assertMemberOfAccount } from "@/server/trpc/access";
import { dialOutDecision, uncCloudOrigin, uncCloudPublicOrigin, uncCloudUrl } from "./access";
import {
  assertUncCloudClientEnabled,
  uncCloudBasicAuthorization,
  uncCloudClientFetch,
} from "./client-fetch";
import {
  readCloudExchange,
  recordCloudExchange,
  recordCloudRefusal,
  recordCloudReturnURLs,
  recordVerifiedCloudGrant,
  type CloudCallbackError,
} from "./callback-context";
import { normalizeCloudScopes, readCloudCredential, UNC_CLOUD_PROVIDER } from "./credential";
import {
  codeTokenResponseSchema,
  invalidClientErrorSchema,
  tokenRequestSchema,
  UNC_CLOUD_BASE_SCOPES,
  UNC_CLOUD_PATHS,
  uncCloudIdTokenClaimsSchema,
  uncCloudJwksSchema,
} from "./protocol";
import {
  decryptUncCloudSettingSecret,
  readUncCloudSettings,
  readUncCloudSettingsTolerant,
  uncCloudRegistrationBundle,
  type UncCloudRegistrationBundle,
} from "./settings";
import { markRegistrationInvalid } from "./registration";
import { computeUncCloudVisibility } from "./visibility";
import { DialOutDeniedError } from "./fetch";

const linkReason = z.enum(["account", "runtimes", "uncover"]);
const linkIntent = z.object({
  reason: linkReason,
  accountId: z.string().min(1).optional(),
});
const serverState = linkIntent.extend({
  providerId: z.literal(UNC_CLOUD_PROVIDER),
  clientId: z.string().min(1),
  redirectUri: z.url(),
});
const supportedScopes: ReadonlySet<string> = new Set([
  ...UNC_CLOUD_BASE_SCOPES,
  "unc.runtimes",
  "unc.uncover",
]);

export function cloudLinkApiError(
  code: string,
  status: "FORBIDDEN" | "NOT_FOUND" | "BAD_REQUEST" = "FORBIDDEN",
) {
  return APIError.from(status, { code, message: code });
}

function cloudCallbackFailure(code: CloudCallbackError): never {
  recordCloudRefusal(code);
  throw new Error(code);
}

export function cloudRedirectUri(bundle: UncCloudRegistrationBundle): string {
  return `${bundle.registered_url}${UNC_CLOUD_PATHS.callback}`;
}

export async function prepareCloudOAuthStart(
  db: AppDbOrTx,
  userId: string,
  body: { additionalData?: JsonValue },
  configured: UncCloudRegistrationBundle | null,
) {
  if (!uncCloudClientEnabled()) throw cloudLinkApiError("not_found", "NOT_FOUND");
  assertUncCloudClientEnabled();
  const intent = linkIntent.safeParse(body.additionalData);
  if (!intent.success) throw cloudLinkApiError("cloud_link_failed", "BAD_REQUEST");
  const { reason, accountId } = intent.data;
  if (!dialOutDecision(reason).allowed) throw cloudLinkApiError("cloud_access_denied");

  let canCreateRuntime = false;
  if (reason === "runtimes") {
    if (!accountId) throw cloudLinkApiError("cloud_link_failed", "BAD_REQUEST");
    const { role } = await assertMemberOfAccount(db, userId, accountId).catch(() => {
      throw cloudLinkApiError("cloud_access_denied");
    });
    canCreateRuntime = role === "owner" || role === "admin";
  }
  const settings =
    reason === "uncover"
      ? (await readUncCloudSettingsTolerant(db)).settings
      : await readUncCloudSettings(db);
  const origin = uncCloudPublicOrigin();
  const facts = {
    clientEnabled: true,
    settings,
    now: new Date(),
    decision: dialOutDecision,
    publicOrigin: origin,
    canCreateRuntime,
  };
  const visibility =
    reason === "uncover"
      ? computeUncCloudVisibility("uncover", facts)
      : computeUncCloudVisibility(reason, facts);
  if (visibility.state !== "enabled") {
    if (visibility.state === "disabled" && visibility.reason === "registration_invalid")
      throw cloudLinkApiError("registration_invalid");
    throw cloudLinkApiError("cloud_access_denied");
  }
  const bundle = uncCloudRegistrationBundle(settings);
  if (
    bundle?.registration_state !== "active" ||
    bundle.registration_invalid_reason ||
    bundle.pending_url ||
    bundle.registered_url !== origin ||
    configured?.client_id !== bundle.client_id ||
    configured.registered_url !== bundle.registered_url
  )
    throw cloudLinkApiError("registration_pending");

  const held = await readCloudCredential(db, userId);
  const scopes = [
    ...new Set(
      [
        ...UNC_CLOUD_BASE_SCOPES,
        ...(held?.cloudClientId === bundle.client_id ? (held.cloudScopes ?? []) : []),
        ...(reason === "account" ? [] : [`unc.${reason}`]),
      ].filter((scope) => supportedScopes.has(scope)),
    ),
  ];
  return {
    scopes,
    binding: {
      providerId: UNC_CLOUD_PROVIDER,
      reason,
      accountId,
      clientId: bundle.client_id,
      redirectUri: cloudRedirectUri(bundle),
    },
  };
}

export function buildUncCloudOAuthProvider(
  db: AppDbOrTx,
  bundle: UncCloudRegistrationBundle | null | undefined,
): GenericOAuthConfig | null {
  if (!uncCloudClientEnabled() || !bundle) return null;
  assertUncCloudClientEnabled();
  const issuer = uncCloudOrigin();
  const redirectUri = cloudRedirectUri(bundle);
  return {
    providerId: UNC_CLOUD_PROVIDER,
    clientId: bundle.client_id,
    authorizationUrl: uncCloudUrl(UNC_CLOUD_PATHS.authorize).href,
    tokenUrl: uncCloudUrl(UNC_CLOUD_PATHS.token).href,
    redirectURI: redirectUri,
    scopes: [],
    pkce: true,
    disableSignUp: true,
    refreshTokenParams: () => {
      // Public Better Auth refresh paths are disabled; only the row-locked token service may refresh.
      throw new Error("Use the unc cloud token service");
    },
    async getToken({ code, codeVerifier }) {
      const state = await getOAuthState();
      const bound = serverState.safeParse(state?.serverContext);
      if (bound.success && state?.link) recordCloudReturnURLs(state, serverEnv().UNC_PUBLIC_URL);
      if (!uncCloudClientEnabled()) cloudCallbackFailure("cloud_access_denied");
      assertUncCloudClientEnabled();
      if (!bound.success || !state?.link || !codeVerifier)
        cloudCallbackFailure("cloud_link_failed");
      if (!dialOutDecision(bound.data.reason).allowed) cloudCallbackFailure("cloud_access_denied");

      const current = uncCloudRegistrationBundle(await readUncCloudSettings(db));
      if (
        current?.registration_state !== "active" ||
        current.registration_invalid_reason ||
        current.pending_url ||
        current.registered_url !== uncCloudPublicOrigin() ||
        current.client_id !== bound.data.clientId ||
        current.client_id !== bundle.client_id ||
        cloudRedirectUri(current) !== bound.data.redirectUri ||
        redirectUri !== bound.data.redirectUri
      )
        cloudCallbackFailure("cloud_registration_changed");

      const form = tokenRequestSchema.parse({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: bound.data.redirectUri,
      });
      const secret = decryptUncCloudSettingSecret("client_secret_enc", current.client_secret_enc);
      const { status, data } = await uncCloudClientFetch(bound.data.reason, UNC_CLOUD_PATHS.token, {
        method: "POST",
        headers: {
          Authorization: uncCloudBasicAuthorization(current.client_id, secret),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(form),
      })
        .then(async (response) => ({
          status: response.status,
          data: (await response.json()) as JsonValue,
        }))
        .catch((error) => {
          if (error instanceof DialOutDeniedError) cloudCallbackFailure("cloud_access_denied");
          cloudCallbackFailure("cloud_link_failed");
        });
      if (status === 401 && invalidClientErrorSchema.safeParse(data).success) {
        recordCloudRefusal("cloud_registration_changed");
        if ("$client" in db) await markRegistrationInvalid(db, current.client_id, "invalid_client");
        cloudCallbackFailure("cloud_registration_changed");
      }
      const token = codeTokenResponseSchema.safeParse(data);
      if (status !== 200 || !token.success) cloudCallbackFailure("cloud_link_failed");
      const expiresAt = new Date(Date.now() + token.data.expires_in * 1_000);
      if (!Number.isFinite(expiresAt.getTime())) cloudCallbackFailure("cloud_link_failed");
      recordCloudExchange({
        userId: state.link.userId,
        clientId: current.client_id,
        gid: token.data.gid,
        token: token.data,
        expiresAt,
        redirectUri,
      });
      return {
        accessToken: token.data.access_token,
        refreshToken: token.data.refresh_token,
        idToken: token.data.id_token,
        scopes: normalizeCloudScopes(token.data.scope),
        accessTokenExpiresAt: expiresAt,
        tokenType: token.data.token_type,
      };
    },
    async getUserInfo(tokens) {
      try {
        assertUncCloudClientEnabled();
        const exchange = readCloudExchange();
        if (!exchange || tokens.idToken !== exchange.token.id_token) return null;
        const response = await uncCloudClientFetch("account", UNC_CLOUD_PATHS.jwks);
        if (response.status !== 200) {
          await response.body?.cancel();
          return null;
        }
        const keys = uncCloudJwksSchema.parse(await response.json());
        const verified = await jwtVerify(tokens.idToken, createLocalJWKSet(keys), {
          algorithms: ["ES256"],
          issuer,
          audience: exchange.clientId,
          requiredClaims: ["exp"],
        });
        const claims = uncCloudIdTokenClaimsSchema.parse(verified.payload);
        if (claims.gid !== exchange.gid || claims.gen !== exchange.token.gen) return null;
        recordVerifiedCloudGrant({ ...exchange, claims });
        return {
          id: claims.sub,
          email: (await getOAuthState())?.link?.email ?? undefined,
          emailVerified: false,
          name: "unc cloud",
        };
      } catch (error) {
        if (error instanceof DialOutDeniedError) recordCloudRefusal("cloud_access_denied");
        return null;
      }
    },
  };
}
