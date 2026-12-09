import { decodeJwt, decodeProtectedHeader } from "jose";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountKeys, accounts, runtimes, runtimeLaunchKeys } from "@/server/db/schema";
import { verifyTrusteeAdmission } from "@/server/kbs/trustee-verifier";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  createTestTrusteeAccount,
  createTestTrusteeKeyPair,
  recordTestLaunchKey,
  signTestTrusteeToken,
  TEST_LAUNCH_IMAGE_DIGEST,
  TEST_TRUSTEE_URL,
} from "../fixtures/kbs";

describe("Trustee admission verifier", () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let account: Awaited<ReturnType<typeof createTestTrusteeAccount>>;
  let runtimeId: string;
  let tee: ReturnType<typeof createTestTrusteeKeyPair>;
  let options: Parameters<typeof signTestTrusteeToken>[0];
  beforeEach(async () => {
    fixture = await createTestDatabase();
    account = await createTestTrusteeAccount(fixture.db);
    ({ runtimeId } = await createTestRuntime(fixture.db, {
      accountId: account.accountId,
    }));
    await fixture.db
      .update(runtimes)
      .set({ launchImageDigest: TEST_LAUNCH_IMAGE_DIGEST })
      .where(eq(runtimes.id, runtimeId));
    tee = createTestTrusteeKeyPair();
    await recordTestLaunchKey(fixture.db, runtimeId, tee.publicKey);
    options = {
      accountId: account.accountId,
      runtimeId,
      teePublicKey: tee.publicKey,
      privateKey: account.authority.privateKey,
    };
  });
  afterEach(async () => {
    await destroyTestDatabase(fixture.pglite);
  });
  async function verify(overrides: Partial<typeof options> = {}) {
    return verifyTrusteeAdmission(
      fixture.db,
      runtimeId,
      await signTestTrusteeToken({ ...options, ...overrides }),
      tee.publicKey,
    );
  }
  it("accepts the real Trustee EAR shape and returns pinned identity with a transaction handle", async () => {
    const token = await signTestTrusteeToken(options);
    expect(decodeProtectedHeader(token)).toMatchObject({
      alg: "ES256",
      jwk: { ...account.authority.publicKey, alg: "ES256", x5c: ["dGVzdC1jZXJ0aWZpY2F0ZQ=="] },
    });
    expect(decodeJwt(token).iat).toBeTypeOf("number");
    expect(decodeJwt(token)).toMatchObject({
      iss: "CoCo-Attestation-Service",
      eat_profile: "tag:github.com,2024:confidential-containers/Trustee",
      submods: {
        cpu0: {
          "ear.veraison.annotated-evidence": {
            init_data: "00".repeat(32),
            report_data: "00".repeat(32),
            tpm: { pcrs: {} },
            runtime_data_claims: {
              "tee-pubkey": { ...tee.publicKey, alg: "ECDH-ES+A256KW" },
            },
          },
        },
      },
    });
    const identity = await fixture.db.transaction((tx) =>
      verifyTrusteeAdmission(tx, runtimeId, token, tee.publicKey),
    );
    expect(identity).toMatchObject({
      mode: "trustee",
      runtimeId,
      accountId: account.accountId,
      teePublicKey: tee.publicKey,
      authority: { type: "trustee", url: TEST_TRUSTEE_URL, anchor: account.authority.publicKey },
      launchImageDigest: TEST_LAUNCH_IMAGE_DIGEST,
    });
    expect(identity.fingerprint).toBeTruthy();
    expect(identity.exp).toBeGreaterThan(Date.now() / 1000);
  });
  it.each(["unc.account", "unc.runtime_id", "unc.kbs_url", "unc.runtime_image", "unc.toolchain"])(
    "rejects mismatched or missing %s",
    async (claim) => {
      await expect(verify({ initClaims: { [claim]: "wrong" } })).rejects.toThrow();
      await expect(verify({ initClaims: { [claim]: undefined } })).rejects.toThrow();
    },
  );
  it.each(["hardware", "executables", "configuration"])(
    "rejects wrong or missing trust vector %s",
    async (claim) => {
      const vector: Record<string, number> = { hardware: 2, executables: 3, configuration: 2 };
      await expect(
        verify({ cpuClaims: { "ear.trustworthiness-vector": { ...vector, [claim]: 0 } } }),
      ).rejects.toThrow();
      const missing = Object.fromEntries(Object.entries(vector).filter(([key]) => key !== claim));
      await expect(
        verify({ cpuClaims: { "ear.trustworthiness-vector": missing } }),
      ).rejects.toThrow();
    },
  );
  it.each(["contraindicated", "warning", null, undefined])(
    "rejects non-affirming status %s",
    async (status) => {
      await expect(verify({ cpuClaims: { "ear.status": status } })).rejects.toThrow();
    },
  );
  it.each([
    {},
    { submods: {} },
    { submods: { cpu0: {} } },
    { exp: 0 },
    { exp: "future" },
    { exp: undefined },
  ])("rejects malformed/missing EAR claims %j", async (claims) => {
    const patch = Object.keys(claims).length ? claims : { submods: undefined };
    await expect(
      verify({ claims: patch as Parameters<typeof signTestTrusteeToken>[0]["claims"] }),
    ).rejects.toThrow();
  });
  it("rejects expired tokens outside skew, permits configured 30-second skew", async () => {
    const now = Math.floor(Date.now() / 1000);
    await expect(verify({ claims: { exp: now - 31 } })).rejects.toThrow();
    await expect(verify({ claims: { exp: now - 10 } })).resolves.toMatchObject({ exp: now - 10 });
  });
  it("rejects foreign signature, tampering, malformed compact tokens and non-ES256 algorithm", async () => {
    await expect(verify({ privateKey: createTestTrusteeKeyPair().privateKey })).rejects.toThrow();
    const token = await signTestTrusteeToken(options);
    const parts = token.split(".");
    for (const bad of [
      "",
      "not.a.jwt",
      `${parts[0]}.${Buffer.from("{}").toString("base64url")}.${parts[2]}`,
      `${Buffer.from('{"alg":"none"}').toString("base64url")}.${parts[1]}.`,
    ])
      await expect(
        verifyTrusteeAdmission(fixture.db, runtimeId, bad, tee.publicKey),
      ).rejects.toThrow();
  });
  it("rejects another/missing/private/wrong-curve TEE key", async () => {
    for (const key of [
      createTestTrusteeKeyPair().publicKey,
      undefined,
      { ...tee.publicKey, d: "secret" },
      { ...tee.publicKey, crv: "P-384" },
    ])
      await expect(verify({ runtimeClaims: { "tee-pubkey": key } })).rejects.toThrow();
    await expect(
      verifyTrusteeAdmission(
        fixture.db,
        runtimeId,
        await signTestTrusteeToken(options),
        createTestTrusteeKeyPair().publicKey,
      ),
    ).rejects.toThrow();
  });
  it("accepts an EAR public key without the optional algorithm", async () => {
    await expect(verify({ runtimeClaims: { "tee-pubkey": tee.publicKey } })).resolves.toMatchObject(
      {
        teePublicKey: tee.publicKey,
      },
    );
  });
  const unsupportedMetadata: Record<string, string>[] = [
    { alg: "ES256" },
    { alg: "ECDH-ES+A256KW", kid: "unexpected" },
  ];
  it.each(unsupportedMetadata)(
    "rejects unsupported EAR public-key metadata %j",
    async (metadata) => {
      await expect(
        verify({ runtimeClaims: { "tee-pubkey": { ...tee.publicKey, ...metadata } } }),
      ).rejects.toThrow();
    },
  );
  it.each(["x", "y"])("rejects a real-shaped EAR key with mismatched %s", async (coordinate) => {
    const other = createTestTrusteeKeyPair().publicKey;
    await expect(
      verify({
        runtimeClaims: {
          "tee-pubkey": {
            ...tee.publicKey,
            alg: "ECDH-ES+A256KW",
            [coordinate]: coordinate === "x" ? other.x : other.y,
          },
        },
      }),
    ).rejects.toThrow();
  });
  it("rejects a valid attacker-anchor token without a launch-signed key for that runtime", async () => {
    const attacker = createTestTrusteeKeyPair();
    await fixture.db
      .update(accounts)
      .set({ kbsTrustAnchor: attacker.publicKey })
      .where(eq(accounts.id, account.accountId));
    const attackerTee = createTestTrusteeKeyPair().publicKey;
    const token = await signTestTrusteeToken({
      ...options,
      privateKey: attacker.privateKey,
      teePublicKey: attackerTee,
    });
    await expect(
      verifyTrusteeAdmission(fixture.db, runtimeId, token, attackerTee),
    ).rejects.toThrow();
    // A launch row on another runtime cannot authorize this runtime.
    const other = await createTestRuntime(fixture.db, {
      accountId: account.accountId,
    });
    await recordTestLaunchKey(fixture.db, other.runtimeId, attackerTee);
    await expect(
      verifyTrusteeAdmission(fixture.db, runtimeId, token, attackerTee),
    ).rejects.toThrow();
  });
  it("refuses stale launch keys and missing rows, but accepts a fresh upsert", async () => {
    await recordTestLaunchKey(fixture.db, runtimeId, tee.publicKey, new Date(Date.now() - 901_000));
    await expect(verify()).rejects.toThrow();
    await recordTestLaunchKey(fixture.db, runtimeId, tee.publicKey);
    await expect(verify()).resolves.toMatchObject({ runtimeId });
    await fixture.db.delete(runtimeLaunchKeys).where(eq(runtimeLaunchKeys.runtimeId, runtimeId));
    await expect(verify()).rejects.toThrow();
  });
  it("rejects future launch rows and a nonexistent runtime", async () => {
    await recordTestLaunchKey(fixture.db, runtimeId, tee.publicKey, new Date(Date.now() + 60_000));
    await expect(verify()).rejects.toThrow();
    await expect(
      verifyTrusteeAdmission(
        fixture.db,
        "missing-runtime",
        await signTestTrusteeToken(options),
        tee.publicKey,
      ),
    ).rejects.toThrow();
  });
  it.each(["local account", "pending key", "null digest", "changed digest", "noncanonical URL"])(
    "rejects %s",
    async (reason) => {
      if (reason === "local account")
        await fixture.db
          .update(accounts)
          .set({ kbsUrl: null, kbsTrustAnchor: null, kbsAuthorityType: null })
          .where(eq(accounts.id, account.accountId));
      if (reason === "pending key")
        await fixture.db.delete(accountKeys).where(eq(accountKeys.accountId, account.accountId));
      if (reason === "null digest" || reason === "changed digest")
        await fixture.db
          .update(runtimes)
          .set({ launchImageDigest: reason === "null digest" ? null : `sha256:${"cd".repeat(32)}` })
          .where(eq(runtimes.id, runtimeId));
      if (reason === "noncanonical URL")
        await fixture.db
          .update(accounts)
          .set({ kbsUrl: TEST_TRUSTEE_URL + "/" })
          .where(eq(accounts.id, account.accountId));
      await expect(verify()).rejects.toThrow();
    },
  );
});
