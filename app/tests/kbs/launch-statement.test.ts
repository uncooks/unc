import * as authorityGate from "@/server/runtime/authority-gate";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import { accounts, accountKeys, runtimes, runtimeLaunchKeys } from "@/server/db/schema";
import {
  buildLaunchEvidence,
  handleLaunchStatement,
  launchStatementSchema,
  signLaunchStatement,
} from "@/server/kbs/launch-statement";
import { resetSharedSourceAdmissionForTests } from "@/server/runtime/source-admission";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  createTestTrusteeAccount,
  createTestTrusteeKeyPair,
  recordTestLaunchKey,
  TEST_LAUNCH_IMAGE_DIGEST,
  trusteeInitClaims,
} from "../fixtures/kbs";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
});
function initData(
  claims: Record<string, string | number>,
  version = '"0.1.0"',
  algorithm = '"sha256"',
) {
  return `version = ${version}\nalgorithm = ${algorithm}\n[data]\n${Object.entries(claims)
    .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
    .join("\n")}\n`;
}

describe("launch statement", () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let body: Parameters<typeof signLaunchStatement>[1];
  let accountId: string;
  beforeEach(async () => {
    fixture = await createTestDatabase();
    ({ accountId } = await createTestTrusteeAccount(fixture.db));
    const runtime = await createTestRuntime(fixture.db, {
      accountId,
    });
    await fixture.db
      .update(runtimes)
      .set({ launchImageDigest: TEST_LAUNCH_IMAGE_DIGEST })
      .where(eq(runtimes.id, runtime.runtimeId));
    body = {
      runtimeId: runtime.runtimeId,
      apiKey: runtime.apiKey,
      initData: initData(trusteeInitClaims(accountId, runtime.runtimeId)),
      reportData: Buffer.alloc(64, 9).toString("base64"),
      teePublicKey: createTestTrusteeKeyPair().publicKey,
    };
    vi.stubEnv("UNC_HARDENED_LAUNCH_KEY", pem);
    resetServerEnvCache();
    resetSharedSourceAdmissionForTests();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerEnvCache();
    await destroyTestDatabase(fixture.pglite);
  });
  const request = (value: object) =>
    new Request("https://cp.example/api/kbs/v0/launch-statement", {
      method: "POST",
      headers: { "x-unc-peer-source": "192.0.2.19" },
      body: JSON.stringify(value),
    });

  it("retries a gate timeout in a fresh transaction before recording a launch key", async () => {
    const clock = useFakeContentionClock();
    const gate = vi
      .spyOn(authorityGate, "lockRuntimeAuthorityGates")
      .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
    try {
      await expect(signLaunchStatement(fixture.db, body, pem)).resolves.toHaveProperty("evidence");
      expect(gate).toHaveBeenCalledTimes(2);
      expect(await fixture.db.select().from(runtimeLaunchKeys)).toHaveLength(1);
    } finally {
      gate.mockRestore();
      clock.restore();
    }
  });

  it("returns a noncacheable 503 busy response after gate retry exhaustion", async () => {
    const clock = useFakeContentionClock();
    const gate = vi
      .spyOn(authorityGate, "lockRuntimeAuthorityGates")
      .mockRejectedValue(Object.assign(new Error("lock timeout"), { code: "55P03" }));
    try {
      const response = await handleLaunchStatement(request(body));
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toMatchObject({
        error: { code: "busy", message: "busy, try again" },
      });
      expect(gate).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
      expect(await fixture.db.select().from(runtimeLaunchKeys)).toHaveLength(0);
    } finally {
      gate.mockRestore();
      clock.restore();
    }
  });

  it("signs exact TOML bytes and report prefix, records/upserts launch key and prunes only old rows", async () => {
    const oldKey = createTestTrusteeKeyPair().publicKey;
    await recordTestLaunchKey(fixture.db, body.runtimeId, oldKey, new Date(Date.now() - 3_700_000));
    const recentKey = createTestTrusteeKeyPair().publicKey;
    const recent = await recordTestLaunchKey(
      fixture.db,
      body.runtimeId,
      recentKey,
      new Date(Date.now() - 1_000),
    );
    const thumbprint = await recordTestLaunchKey(
      fixture.db,
      body.runtimeId,
      body.teePublicKey,
      new Date(Date.now() - 2_000),
    );
    const { evidence } = await signLaunchStatement(fixture.db, body, pem);
    const quote = Buffer.from(evidence.tpm_quote.message, "base64");
    const signature = Buffer.from(evidence.tpm_quote.signature, "base64");
    expect(signature.subarray(0, 4).toString("hex")).toBe("0014000b");
    expect(signature.readUInt16BE(4)).toBe(signature.length - 6);
    expect(
      verify(
        "RSA-SHA256",
        quote,
        createPublicKey({
          key: Buffer.from(evidence.ak_public, "base64"),
          type: "spki",
          format: "der",
        }),
        signature.subarray(6),
      ),
    ).toBe(true);
    expect(quote.subarray(10, 42)).toEqual(Buffer.alloc(32, 9));
    const hash = (data: Buffer) => createHash("sha256").update(data).digest();
    expect(evidence.tpm_quote.pcrs).toHaveLength(24);
    expect(evidence.tpm_quote.pcrs[8]).toBe(
      hash(Buffer.concat([Buffer.alloc(32), hash(Buffer.from(body.initData))])).toString("hex"),
    );
    expect(
      evidence.tpm_quote.pcrs.filter((_, i) => i !== 8).every((p) => p === "00".repeat(32)),
    ).toBe(true);
    const rows = await fixture.db.select().from(runtimeLaunchKeys);
    expect(rows.map((r) => r.teeKeyThumbprint).sort()).toEqual([recent, thumbprint].sort());
    expect(rows.find((r) => r.teeKeyThumbprint === thumbprint)?.signedAt.getTime()).toBeGreaterThan(
      Date.now() - 1_000,
    );
    expect(
      buildLaunchEvidence(pem, body.initData + "\n", Buffer.alloc(64, 9)).tpm_quote.pcrs[8],
    ).not.toBe(evidence.tpm_quote.pcrs[8]);
  });

  it.each(["apiKey", "runtimeId"] as const)(
    "refuses bad %s without recording a key",
    async (field) => {
      await expect(
        signLaunchStatement(fixture.db, { ...body, [field]: "unknown" }, pem),
      ).rejects.toMatchObject({ status: 401 });
      expect(await fixture.db.select().from(runtimeLaunchKeys)).toHaveLength(0);
    },
  );
  it.each([
    ["malformed", "not = [toml"],
    ["version", initData({}, '"0.2.0"')],
    ["algorithm", initData({}, '"sha384"')],
    ["extra root", 'extra = "bad"\n'],
    ["missing key", null],
    ["extra key", "extra"],
    ["wrong type", 42],
  ])("refuses invalid TOML: %s", async (label, value) => {
    let toml = typeof value === "string" ? value : body.initData;
    const claims: Record<string, string | number> = trusteeInitClaims(accountId, body.runtimeId);
    if (label === "extra root") toml = value + body.initData;
    if (label === "missing key") {
      delete claims["unc.toolchain"];
      toml = initData(claims);
    }
    if (label === "extra key") toml = initData({ ...claims, extra: "bad" });
    if (label === "wrong type") toml = initData({ ...claims, "unc.toolchain": 42 });
    await expect(
      signLaunchStatement(fixture.db, { ...body, initData: toml }, pem),
    ).rejects.toMatchObject({ status: 403, reason: "invalid_init_data" });
    expect(await fixture.db.select().from(runtimeLaunchKeys)).toHaveLength(0);
  });
  it.each(["unc.account", "unc.runtime_id", "unc.kbs_url", "unc.runtime_image", "unc.toolchain"])(
    "refuses mismatched %s",
    async (key) => {
      const toml = initData({ ...trusteeInitClaims(accountId, body.runtimeId), [key]: "mismatch" });
      await expect(
        signLaunchStatement(fixture.db, { ...body, initData: toml }, pem),
      ).rejects.toMatchObject({ status: 403, reason: "identity_mismatch" });
    },
  );
  it.each(["null digest", "local authority", "pending key"])("refuses %s", async (reason) => {
    if (reason === "null digest")
      await fixture.db
        .update(runtimes)
        .set({ launchImageDigest: null })
        .where(eq(runtimes.id, body.runtimeId));
    if (reason === "local authority")
      await fixture.db
        .update(accounts)
        .set({ kbsUrl: null, kbsAuthorityType: null, kbsTrustAnchor: null })
        .where(eq(accounts.id, accountId));
    if (reason === "pending key")
      await fixture.db.delete(accountKeys).where(eq(accountKeys.accountId, accountId));
    await expect(signLaunchStatement(fixture.db, body, pem)).rejects.toMatchObject({
      status: 403,
      code: reason === "pending key" ? "kbs_key_pending" : "launch_statement_refused",
    });
  });

  it("enforces HTTP body, initData UTF-8, canonical base64 and key bounds", async () => {
    for (const reportData of [
      "",
      Buffer.alloc(31).toString("base64"),
      Buffer.alloc(65).toString("base64"),
      Buffer.alloc(32).toString("base64url"),
      Buffer.alloc(32).toString("base64") + "\n",
      "!".repeat(44),
    ]) {
      expect(launchStatementSchema.safeParse({ ...body, reportData }).success).toBe(false);
      expect((await handleLaunchStatement(request({ ...body, reportData }))).status).toBe(400);
    }
    for (const length of [32, 64])
      expect(
        launchStatementSchema.safeParse({
          ...body,
          reportData: Buffer.alloc(length).toString("base64"),
        }).success,
      ).toBe(true);
    expect(launchStatementSchema.safeParse({ ...body, initData: "雪".repeat(2730) }).success).toBe(
      true,
    );
    for (const patch of [
      { initData: "雪".repeat(2731) },
      { teePublicKey: { ...body.teePublicKey, d: "secret" } },
      { apiKey: "x".repeat(2049) },
      { runtimeId: "x".repeat(129) },
      { extra: true },
    ])
      expect((await handleLaunchStatement(request({ ...body, ...patch }))).status).toBe(400);
    expect(
      (await handleLaunchStatement(request({ ...body, initData: "x".repeat(33_000) }))).status,
    ).toBe(413);
  });
  it("maps successful signing and credential/identity/pending refusals through HTTP", async () => {
    const success = await handleLaunchStatement(request(body));
    expect(success.status).toBe(200);
    expect(await success.json()).toHaveProperty("evidence.tpm_quote.message");
    expect(success.headers.get("cache-control")).toBe("no-store");
    expect((await handleLaunchStatement(request({ ...body, apiKey: "wrong" }))).status).toBe(401);
    const refused = await handleLaunchStatement(request({ ...body, initData: "invalid TOML" }));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: "launch_statement_refused",
      reason: "invalid_init_data",
    });
    await fixture.db.delete(accountKeys).where(eq(accountKeys.accountId, accountId));
    const pending = await handleLaunchStatement(request(body));
    expect(pending.status).toBe(403);
    expect(await pending.json()).toEqual({ error: "kbs_key_pending" });
  });
  it("returns 503 unconfigured and requires server-stamped peer identity", async () => {
    vi.stubEnv("UNC_HARDENED_LAUNCH_KEY", "");
    resetServerEnvCache();
    const response = await handleLaunchStatement(request(body));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "unconfigured" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      (
        await handleLaunchStatement(
          new Request("https://cp.example", { method: "POST", body: JSON.stringify(body) }),
        )
      ).status,
    ).toBe(500);
  });
});
