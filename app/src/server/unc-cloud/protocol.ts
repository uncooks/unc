import { z } from "zod";

/** @public Wire endpoints shared by the client and test IdP. */
export const UNC_CLOUD_PATHS = {
  register: "/api/auth/oauth2/register",
  verify: "/api/cloud/v1/instance/verify",
  capabilities: "/api/cloud/v1/capabilities",
  authorize: "/api/auth/oauth2/authorize",
  token: "/api/auth/oauth2/token",
  jwks: "/api/auth/jwks",
  ack: (gid: string) => `/api/cloud/v1/grants/${encodeURIComponent(gid)}/ack`,
  revoke: "/api/auth/oauth2/revoke",
  billing: "/api/cloud/v1/billing",
  proof: "/api/unc-cloud/v1/instance",
  callback: "/api/auth/callback/unc_cloud",
} as const;

export const UNC_CLOUD_TOTAL_DEADLINE_MS = 5_000;
export const UNC_CLOUD_MAX_BODY_BYTES = 1024 * 1024;

export const UNC_CLOUD_BASE_SCOPES = ["openid", "profile", "email", "offline_access"] as const;
const nonEmpty = z.string().min(1);
const generation = z.number().int().nonnegative();
const httpsUrl = z.url({ protocol: /^https$/ });

export const registrationRequestSchema = z.strictObject({
  redirect_uris: z.tuple([z.url()]),
  client_name: z.literal("unc"),
  grant_types: z.tuple([z.literal("authorization_code"), z.literal("refresh_token")]),
  response_types: z.tuple([z.literal("code")]),
  token_endpoint_auth_method: z.literal("client_secret_basic"),
  scope: nonEmpty,
  software_id: z.literal("unc"),
  software_version: nonEmpty,
  unc_runtime_protocol_version: z.number().int().positive(),
});

export const registrationResponseSchema = z.object({
  client_id: nonEmpty,
  client_secret: nonEmpty,
  registration_access_token: nonEmpty,
  registration_client_uri: httpsUrl,
});

export const replaceOriginRequestSchema = registrationRequestSchema.extend({
  client_id: nonEmpty,
  client_secret: nonEmpty,
});

export const replaceOriginResponseSchema = z.object({
  redirect_uris: z.tuple([z.url()]),
  client_id: nonEmpty.optional(),
  registration_access_token: nonEmpty.optional(),
  registration_client_uri: httpsUrl.optional(),
});

export const verifyRegistrationResponseSchema = z.strictObject({ state: z.literal("active") });
export const registrationExpiredErrorSchema = z.strictObject({
  error: z.literal("registration_expired"),
});
export const invalidClientErrorSchema = z.object({ error: z.literal("invalid_client") });
export const registrationRevokedErrorSchema = z.object({
  error: z.literal("registration_revoked"),
});

export const uncCloudCapabilitiesSchema = z.strictObject({
  features: z.strictObject({
    account: z.boolean(),
    runtimes: z.boolean(),
    uncover: z.boolean(),
  }),
  cloudRuntimeProtocolVersions: z.array(z.number().int()),
  ttlSeconds: z.number().int().positive(),
});

/** @public Authorization code and refresh grant form bodies. */
export const tokenRequestSchema = z.discriminatedUnion("grant_type", [
  z.strictObject({
    grant_type: z.literal("authorization_code"),
    code: nonEmpty,
    redirect_uri: z.url(),
    code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  }),
  z.strictObject({ grant_type: z.literal("refresh_token"), refresh_token: nonEmpty }),
]);

const tokenFields = {
  access_token: nonEmpty,
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().int().positive(),
};

/** @public All code-grant fields are required before local credential writes. */
export const codeTokenResponseSchema = z.object({
  ...tokenFields,
  refresh_token: nonEmpty,
  id_token: nonEmpty,
  scope: z.string(),
  gid: nonEmpty,
  gen: generation,
});

/** @public Refresh can omit a replacement refresh token and scopes. */
export const refreshTokenResponseSchema = z.object({
  ...tokenFields,
  refresh_token: nonEmpty.optional(),
  scope: z.string().optional(),
});

/** @public Claims to parse after verifying the JWT signature, issuer and audience. */
export const uncCloudIdTokenClaimsSchema = z.object({
  iss: httpsUrl,
  aud: z.union([nonEmpty, z.array(nonEmpty).min(1)]),
  exp: z.number().int().positive(),
  sub: nonEmpty,
  unc_org: nonEmpty,
  unc_org_slug: nonEmpty,
  gid: nonEmpty,
  gen: generation,
});

/** @public The IdP publishes the public portion of its ES256 key set. */
export const uncCloudJwksSchema = z.object({
  keys: z.array(
    z.looseObject({
      kty: z.literal("EC"),
      crv: z.literal("P-256"),
      x: nonEmpty,
      y: nonEmpty,
      d: z.never().optional(),
    }),
  ),
});

/** @public Grant revocation form body. */
export const revokeTokenRequestSchema = z.strictObject({
  token: nonEmpty,
  token_type_hint: z.literal("refresh_token"),
});

/** @public Billing is authorized by the linked user's access token. */
export const uncCloudBillingResponseSchema = z.object({
  orgSlug: nonEmpty,
  canProvision: z.boolean(),
});

export const uncCloudProofNonceSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

/** @public Public proof response. */
export const uncCloudProofResponseSchema = z.strictObject({
  clientId: nonEmpty,
  proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
