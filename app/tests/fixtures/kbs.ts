/** Synthetic root shared by Vitest and the separate Playwright server process. */
export const TEST_LOCAL_KBS_MASTER_KEY = "12".repeat(32);

import type { JsonValue } from "@/lib/json-value";
import { createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import {
  calculateJwkThumbprint,
  CompactSign,
  SignJWT,
  type JWTHeaderParameters,
  type JWTPayload,
} from "jose";
import { kbsTrustAnchorSchema, type AccountKeyBundle } from "@/lib/kbs-account-key";
import { accounts, accountKeys, runtimeLaunchKeys } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const TEST_TRUSTEE_URL = "https://trustee.example.test";
export const TEST_LAUNCH_IMAGE_DIGEST = `sha256:${"ab".repeat(32)}`;

/** Isolated signing material; callers can supply another authority for wrong-anchor tests. */
export function createTestTrusteeKeyPair() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey: pair.privateKey,
    publicKey: kbsTrustAnchorSchema.parse(pair.publicKey.export({ format: "jwk" })),
  };
}

export function trusteeInitClaims(accountId: string, runtimeId: string) {
  return {
    "unc.account": accountId,
    "unc.runtime_id": runtimeId,
    "unc.kbs_url": TEST_TRUSTEE_URL,
    "unc.runtime_image": TEST_LAUNCH_IMAGE_DIGEST,
    "unc.toolchain": TEST_LAUNCH_IMAGE_DIGEST,
  };
}

/** Every EAR layer is overridable, including replacement/removal of required subclaims. */
export async function signTestTrusteeToken(options: {
  accountId: string;
  runtimeId: string;
  teePublicKey: ReturnType<typeof createTestTrusteeKeyPair>["publicKey"];
  privateKey: KeyObject;
  initClaims?: Record<string, JsonValue | undefined>;
  runtimeClaims?: Record<string, JsonValue | undefined>;
  cpuClaims?: Record<string, JsonValue | undefined>;
  claims?: JWTPayload;
  header?: JWTHeaderParameters;
}) {
  const claims: JWTPayload = {
    iss: "CoCo-Attestation-Service",
    eat_profile: "tag:github.com,2024:confidential-containers/Trustee",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    submods: {
      cpu0: {
        "ear.status": "affirming",
        "ear.trustworthiness-vector": { hardware: 2, executables: 3, configuration: 2 },
        "ear.veraison.annotated-evidence": {
          init_data: "00".repeat(32),
          report_data: "00".repeat(32),
          tpm: { pcrs: {} },
          init_data_claims: {
            ...trusteeInitClaims(options.accountId, options.runtimeId),
            ...options.initClaims,
          },
          runtime_data_claims: {
            "tee-pubkey": { ...options.teePublicKey, alg: "ECDH-ES+A256KW" },
            ...options.runtimeClaims,
          },
        },
        ...options.cpuClaims,
      },
    },
    ...options.claims,
  };
  return new SignJWT(claims)
    .setProtectedHeader(
      options.header ?? {
        alg: "ES256",
        jwk: {
          ...createPublicKey(options.privateKey).export({ format: "jwk" }),
          alg: "ES256",
          x5c: ["dGVzdC1jZXJ0aWZpY2F0ZQ=="],
        },
      },
    )
    .sign(options.privateKey);
}

export async function recordTestLaunchKey(
  db: AppDbOrTx,
  runtimeId: string,
  teePublicKey: ReturnType<typeof createTestTrusteeKeyPair>["publicKey"],
  signedAt = new Date(),
) {
  const teeKeyThumbprint = await calculateJwkThumbprint(teePublicKey);
  await db
    .insert(runtimeLaunchKeys)
    .values({ runtimeId, teeKeyThumbprint, signedAt })
    .onConflictDoUpdate({
      target: [runtimeLaunchKeys.runtimeId, runtimeLaunchKeys.teeKeyThumbprint],
      set: { signedAt },
    });
  return teeKeyThumbprint;
}

export async function signTestAccountKeyBundle(
  accountId: string,
  privateKey: KeyObject,
  overrides: Partial<Omit<AccountKeyBundle, "signature">> = {},
): Promise<AccountKeyBundle> {
  const payload = {
    accountId,
    kid: randomUUID(),
    publicKey: Buffer.alloc(32, 7).toString("base64url"),
    ...overrides,
  };
  const signature = await new CompactSign(Buffer.from(JSON.stringify(payload)))
    .setProtectedHeader({ alg: "ES256", typ: "unc-account-key" })
    .sign(privateKey);
  return { ...payload, signature };
}

/** Hosted and external accounts share the same stored remote-custody shape. */
export async function createTestTrusteeAccount(
  db: AppDbOrTx,
  options: {
    accountId?: string;
    authority?: ReturnType<typeof createTestTrusteeKeyPair>;
    pending?: boolean;
  } = {},
) {
  const accountId = options.accountId ?? randomUUID();
  const authority = options.authority ?? createTestTrusteeKeyPair();
  await db.insert(accounts).values({
    id: accountId,
    slug: `trustee-${accountId}`,
    createdAt: new Date(),
    kbsUrl: TEST_TRUSTEE_URL,
    kbsAuthorityType: "trustee",
    kbsTrustAnchor: authority.publicKey,
  });
  const bundle = await signTestAccountKeyBundle(accountId, authority.privateKey);
  if (!options.pending)
    await db.insert(accountKeys).values({
      id: bundle.kid,
      accountId,
      publicKey: bundle.publicKey,
      status: "active",
      authoritySignature: bundle.signature,
      privateKeyWrapped: null,
    });
  return { accountId, authority, bundle };
}
