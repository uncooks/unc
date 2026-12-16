import { maintenanceHttp } from "@/server/runtime/maintenance";
import * as dbClient from "@/server/db/client";
import { waitFor } from "../helpers/assert";
import { z } from "zod";
import { eq } from "drizzle-orm";
import {
  handleKbsAuth,
  handleKbsAttest,
  handleKbsResource,
  resetKbsEndpointForTests,
} from "@/server/kbs/kbs-endpoint";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import { openSealedSecret } from "../helpers/secrets";
import { runtimeKeySetDigest } from "@/server/kbs/runtime-key-set";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { legacyTestAdmissionToken } from "../helpers/runtime-admission";
import { getEnvelope, putSealedSecret } from "@/server/kbs/secrets-store";
import { StaleAdmissionError } from "@/server/kbs/admission-errors";
import { signAdmissionToken, verifyAdmissionToken } from "@/server/kbs/admission-token";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import {
  assertMasterKeyAvailable,
  KbsUnavailableError,
  parseMasterKey,
} from "@/server/kbs/master-key";
import {
  generateAccountKeyPair,
  unwrapPrivateKey,
  wrapPrivateKey,
  sealBytes,
} from "@/server/kbs/hpke-node";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  createHpkeSuite,
  decodeBase64Url,
  encodeBase64Url,
  sealSecret,
  gitTokenBinding,
  bindingMatches,
  sameGitTokenOrigin,
  sshKeyBinding,
  mcpSecretBinding,
  runtimeEnvBinding,
  sealedEnvelopeSchema,
  computeLast4,
  utf8,
  ADMISSION_POP_INFO,
  SEALED_SECRET_INFO,
  secretAad,
  sealedSecretInputSchema,
  publicKeySchema,
} from "@/lib/sealed-secret";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { accounts, accountKeys, members, secrets, users, runtimes } from "@/server/db/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTestTrusteeKeyPair,
  TEST_TRUSTEE_URL,
  TEST_LOCAL_KBS_MASTER_KEY,
} from "../fixtures/kbs";
import { SignJWT, decodeProtectedHeader, type JWTPayload } from "jose";
import { createHash, hkdfSync, randomUUID } from "node:crypto";

describe("local-kbs", () => {
  const testKey = "12".repeat(32);
  beforeEach(() => {
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", testKey);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("sealed secret crypto", () => {
    it("round trips empty, Unicode and 64 KB values and rejects invalid encodings", async () => {
      const pair = await generateAccountKeyPair();
      try {
        for (const plaintext of ["", "🚢secret\n雪", "a".repeat(65_535)]) {
          const envelope = await sealSecret(
            pair.publicKey,
            "kid",
            plaintext,
            gitTokenBinding("https://github.com"),
          );
          expect(await openSealedSecret(pair.privateKey, envelope)).toBe(plaintext);
          await expect(
            openSealedSecret(pair.privateKey, { ...envelope, kid: "wrong" }),
          ).rejects.toThrow();
          expect(
            sealedEnvelopeSchema.safeParse({ ...envelope, enc: `${envelope.enc}=` }).success,
          ).toBe(false);
        }
        const envelope = await sealSecret(
          pair.publicKey,
          "kid",
          "payload",
          gitTokenBinding("https://github.com"),
        );
        const corrupted = decodeBase64Url(envelope.ct);
        corrupted[0] = (corrupted[0] ?? 0) ^ 1;
        await expect(
          openSealedSecret(pair.privateKey, { ...envelope, ct: encodeBase64Url(corrupted) }),
        ).rejects.toThrow();
      } finally {
        pair.privateKey.fill(0);
      }
    });

    it("accepts exactly 64 hex characters without unrelated app environment", () => {
      for (const value of [
        undefined,
        "",
        "a".repeat(63),
        "a".repeat(65),
        "x".repeat(64),
        ` ${testKey}`,
        `${testKey}\n`,
      ])
        expect(parseMasterKey(value)).toBeNull();
      expect(parseMasterKey("AB".repeat(32))?.length).toBe(32);
      vi.stubEnv("LOCAL_KBS_MASTER_KEY", "invalid");
      expect(assertMasterKeyAvailable).toThrow(KbsUnavailableError);
      expect(computeLast4("short")).toBeNull();
      expect(computeLast4("12345678🚢雪xy")).toBe("🚢雪xy");
    });

    it("binds wrapped private keys to account and kid", () => {
      const master = Buffer.from(testKey, "hex");
      const privateKey = new Uint8Array(32).fill(7);
      const wrapped = wrapPrivateKey(master, "account", "kid", privateKey);
      expect(unwrapPrivateKey(master, "account", "kid", wrapped)).toEqual(privateKey);
      expect(() => unwrapPrivateKey(master, "other", "kid", wrapped)).toThrow();
      expect(() => unwrapPrivateKey(master, "account", "other", wrapped)).toThrow();
      master.fill(0);
      privateKey.fill(0);
    });

    it("signs and verifies bound admission claims and rejects a different root", async () => {
      const pair = await generateAccountKeyPair();
      try {
        const token = await signAdmissionToken({
          runtimeId: "runtime",
          accountId: "a",
          runtimePublicKey: pair.publicKey,
          fingerprint: encodeBase64Url(new Uint8Array(32)),
          apiKeyHash: "stored-hash",
        });
        expect(await verifyAdmissionToken(token)).toMatchObject({
          sub: "runtime",
          runtime_id: "runtime",
          account_id: "a",
          cnf: { x25519: pair.publicKey },
        });
        vi.stubEnv("LOCAL_KBS_MASTER_KEY", "34".repeat(32));
        await expect(verifyAdmissionToken(token)).rejects.toThrow();
      } finally {
        pair.privateKey.fill(0);
      }
    });
  });

  it("provisions, rotates and releases both generations with sealed storage", async () => {
    const { db, pglite } = await createTestDatabase();
    const recipient = await generateAccountKeyPair();
    try {
      await db
        .insert(accounts)
        .values({ id: "account", slug: "kbs-account", createdAt: new Date() });
      const broker = new LocalKbsBroker(db);
      const first = await db.transaction((tx) => broker.provisionAccount(tx, "account"));
      expect(await db.transaction((tx) => broker.provisionAccount(tx, "account"))).toEqual(first);
      const sealed = await sealSecret(
        first.publicKey,
        first.kid,
        "customer-secret",
        runtimeEnvBinding("API_KEY"),
      );
      await db.transaction((tx) =>
        putSealedSecret(tx, {
          accountId: "account",
          scope: "runtime",
          scopeId: "rt",
          name: "API_KEY",
          envelope: sealed,
          last4: "cret",
        }),
      );
      expect(await getEnvelope(db, { scope: "runtime", scopeId: "rt", name: "API_KEY" })).toEqual(
        sealed,
      );
      const second = await db.transaction((tx) => broker.rotateAccountKey(tx, "account"));
      expect(second.kid).not.toBe(first.kid);
      expect(await broker.publicKey("account")).toEqual(second);
      await expect(
        db.transaction((tx) =>
          putSealedSecret(tx, {
            accountId: "account",
            scope: "runtime",
            scopeId: "rt",
            name: "OLD",
            envelope: sealed,
            last4: null,
          }),
        ),
      ).rejects.toThrow("active");
      const released = await broker.release("account", {
        kind: "runtime",
        runtimePublicKey: recipient.publicKey,
      });
      expect(released).toHaveLength(2);
      expect(released.map((key) => key.status).sort()).toEqual(["active", "retiring"]);
      const old = released.find((key) => key.kid === first.kid);
      if (!old) throw new Error("Missing retiring key");
      const suite = createHpkeSuite();
      const receiver = await suite.createRecipientContext({
        recipientKey: await suite.kem.deserializePrivateKey(recipient.privateKey),
        enc: decodeBase64Url(old.enc),
        info: utf8.encode(ACCOUNT_KEY_RELEASE_INFO),
      });
      const raw = new Uint8Array(
        await receiver.open(decodeBase64Url(old.ct), utf8.encode(old.kid)),
      );
      try {
        expect(await openSealedSecret(raw, sealed)).toBe("customer-secret");
      } finally {
        raw.fill(0);
      }
      const stored = await db.select().from(accountKeys);
      expect(stored.every((row) => (row.privateKeyWrapped?.length ?? 0) > 32)).toBe(true);
      expect(JSON.stringify(await db.select().from(secrets))).not.toContain("customer-secret");
      await db.delete(accounts);
      expect(await db.select().from(accountKeys)).toEqual([]);
      expect(await db.select().from(secrets)).toEqual([]);
    } finally {
      recipient.privateKey.fill(0);
      await destroyTestDatabase(pglite);
    }
  });
});

describe("admission-token", () => {
  const publicKey = encodeBase64Url(new Uint8Array(32).fill(3));
  const input = {
    fingerprint: encodeBase64Url(new Uint8Array(32)),
    apiKeyHash: "stored-hash",
    runtimeId: "runtime",
    accountId: "a",
    runtimePublicKey: publicKey,
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function claims() {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: "unc-local-kbs",
      sub: "runtime",
      runtime_id: "runtime",
      account_id: "a",
      fp: input.fingerprint,
      akh: createHash("sha256").update(input.apiKeyHash).digest("base64url"),
      cnf: { x25519: publicKey },
      iat: now,
      exp: now + 86400,
      jti: randomUUID(),
    };
  }

  async function signed(payload: JWTPayload, algorithm = "HS256") {
    const key = new Uint8Array(
      hkdfSync(
        "sha256",
        Buffer.from(TEST_LOCAL_KBS_MASTER_KEY, "hex"),
        Buffer.alloc(0),
        "unc/admission-token/v1",
        32,
      ),
    );
    try {
      return await new SignJWT(payload).setProtectedHeader({ alg: algorithm }).sign(key);
    } finally {
      key.fill(0);
    }
  }

  describe("admission token validation", () => {
    it("issues HS256 tokens bound to the runtime key with a 24-hour TTL and unique jti", async () => {
      const token = await signAdmissionToken(input);
      const verified = await verifyAdmissionToken(token);
      const second = await verifyAdmissionToken(await signAdmissionToken(input));
      expect(decodeProtectedHeader(token)).toEqual({ alg: "HS256" });
      expect(verified).toMatchObject({
        iss: "unc-local-kbs",
        sub: input.runtimeId,
        runtime_id: input.runtimeId,
        account_id: "a",
        fp: input.fingerprint,
        akh: createHash("sha256").update(input.apiKeyHash).digest("base64url"),
        cnf: { x25519: publicKey },
      });
      expect(verified.exp - verified.iat).toBe(86400);
      expect(verified.jti).not.toBe(second.jti);
      expect(verified.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    });

    it("classifies a signed legacy token as stale", async () => {
      const { account_id, ...common } = claims();
      await expect(
        verifyAdmissionToken(
          await signed({
            ...common,
            accounts: [account_id],
            own: "user",
          }),
        ),
      ).rejects.toBeInstanceOf(StaleAdmissionError);
    });

    it("rejects an expired token at the exact expiry boundary", async () => {
      const token = await signAdmissionToken(input);
      const { exp } = await verifyAdmissionToken(token);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(exp * 1000);
      await expect(verifyAdmissionToken(token)).rejects.toThrow();
    });

    it("rejects a forged signature and unsigned or malformed tokens", async () => {
      const token = await signAdmissionToken(input);
      const [header, payload] = token.split(".");
      for (const invalid of ["", "not-a-jwt", `${header}.${payload}.`, `${header}.${payload}.AAAA`])
        await expect(verifyAdmissionToken(invalid)).rejects.toThrow();
    });

    it("rejects another HMAC algorithm signed with the same derived key", async () => {
      await expect(verifyAdmissionToken(await signed(claims(), "HS384"))).rejects.toThrow();
    });

    it.each([
      { name: "fingerprint", patch: { fp: "bad" } },
      { name: "API-key hash", patch: { akh: encodeBase64Url(new Uint8Array(31)) } },
      { name: "issuer", patch: { iss: "other-service" } },
      { name: "subject", patch: { sub: "other-runtime" } },
      { name: "runtime id", patch: { runtime_id: "" } },
      { name: "account array", patch: { account_id: ["a", "a"] } },
      { name: "empty account", patch: { account_id: "" } },
      { name: "key encoding", patch: { cnf: { x25519: `${publicKey}=` } } },
      { name: "extra confirmation field", patch: { cnf: { x25519: publicKey, other: true } } },
      { name: "jti", patch: { jti: "not-a-uuid" } },
      { name: "future issue time", patch: { iat: Math.floor(Date.now() / 1000) + 3600 } },
      { name: "age over 24 hours", patch: { iat: Math.floor(Date.now() / 1000) - 86401 } },
      { name: "extra claim", patch: { credential: "unexpected" } },
    ])("rejects a validly signed token with invalid $name", async ({ patch }) => {
      await expect(verifyAdmissionToken(await signed({ ...claims(), ...patch }))).rejects.toThrow();
    });

    it.each(["sub", "iat", "exp", "jti", "account_id", "cnf", "fp", "akh"])(
      "requires the %s claim",
      async (name) => {
        const payload = Object.fromEntries(
          Object.entries(claims()).filter(([key]) => key !== name),
        );
        await expect(verifyAdmissionToken(await signed(payload))).rejects.toThrow();
      },
    );

    it.each([undefined, "", "invalid"])(
      "refuses sign and verify when the root is %s",
      async (root) => {
        const token = await signAdmissionToken(input);
        vi.stubEnv("LOCAL_KBS_MASTER_KEY", root);
        await expect(signAdmissionToken(input)).rejects.toThrow("LOCAL_KBS_MASTER_KEY");
        await expect(verifyAdmissionToken(token)).rejects.toThrow("LOCAL_KBS_MASTER_KEY");
      },
    );

    it("refuses an invalid runtime key before signing", async () => {
      await expect(signAdmissionToken({ ...input, runtimePublicKey: "invalid" })).rejects.toThrow();
    });
  });
});

describe("envelope", () => {
  const enc = encodeBase64Url(new Uint8Array(32));
  const ct = encodeBase64Url(new Uint8Array(16));
  const envelope = { v: 2, bind: gitTokenBinding("https://github.com"), kid: "kid", enc, ct };

  describe("sealed envelope decode policy", () => {
    it.each([
      { name: "empty kid", input: { ...envelope, kid: "" } },
      { name: "extra plaintext", input: { ...envelope, plaintext: "synthetic" } },
      { name: "padded enc", input: { ...envelope, enc: `${enc}=` } },
      { name: "noncanonical enc pad bits", input: { ...envelope, enc: `${enc.slice(0, -1)}B` } },
      { name: "31-byte enc", input: { ...envelope, enc: encodeBase64Url(new Uint8Array(31)) } },
      { name: "33-byte enc", input: { ...envelope, enc: encodeBase64Url(new Uint8Array(33)) } },
      { name: "short ct", input: { ...envelope, ct: encodeBase64Url(new Uint8Array(15)) } },
      { name: "padded ct", input: { ...envelope, ct: `${ct}==` } },
      { name: "whitespace", input: { ...envelope, ct: `${ct}\n` } },
      { name: "standard base64", input: { ...envelope, enc: "/".repeat(43) } },
      { name: "extra separator", input: { ...envelope, ct: `${ct}.extra` } },
    ])("rejects $name", ({ input }) => {
      expect(sealedEnvelopeSchema.safeParse(input).success).toBe(false);
    });

    it("accepts an empty plaintext ciphertext length and limits the projection to four code points", () => {
      expect(sealedEnvelopeSchema.parse(envelope)).toEqual(envelope);
      expect(sealedSecretInputSchema.safeParse({ envelope, last4: "🚢雪xy" }).success).toBe(true);
      expect(sealedSecretInputSchema.safeParse({ envelope, last4: "12345" }).success).toBe(false);
    });

    it.each(["=", "A", "AA=", "AB", "AA\n", "++", "//"])(
      "rejects noncanonical base64url %s",
      (value) => {
        expect(() => decodeBase64Url(value)).toThrow();
      },
    );

    it("encodes every byte and ArrayBuffer with canonical unpadded base64url", () => {
      const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
      expect(decodeBase64Url(encodeBase64Url(bytes))).toEqual(bytes);
      expect(encodeBase64Url(bytes.buffer)).toBe(encodeBase64Url(bytes));
    });

    it.each([
      ["", null],
      ["abc", null],
      ["12345678901", null],
      ["123456789012", "9012"],
      ["🚢".repeat(11), null],
      ["🚢".repeat(12), "🚢".repeat(4)],
    ])("computes last4 for %s", (value, last4) => {
      expect(computeLast4(value)).toBe(last4);
    });
  });

  describe("HPKE and private-key wrap boundaries", () => {
    it("uses fresh randomness and refuses an unrelated private key", async () => {
      const owner = await generateAccountKeyPair();
      const stranger = await generateAccountKeyPair();
      try {
        const first = await sealSecret(
          owner.publicKey,
          "kid",
          "synthetic-secret",
          gitTokenBinding("https://github.com"),
        );
        const second = await sealSecret(
          owner.publicKey,
          "kid",
          "synthetic-secret",
          gitTokenBinding("https://github.com"),
        );
        expect(first.enc).not.toBe(second.enc);
        expect(first.ct).not.toBe(second.ct);
        await expect(openSealedSecret(stranger.privateKey, first)).rejects.toThrow();
      } finally {
        owner.privateKey.fill(0);
        stranger.privateKey.fill(0);
      }
    });

    it.each([ACCOUNT_KEY_RELEASE_INFO, ADMISSION_POP_INFO])(
      "rejects a secret sealed with info %s",
      async (info) => {
        const owner = await generateAccountKeyPair();
        try {
          const sealed = await sealBytes(
            owner.publicKey,
            utf8.encode("synthetic-secret"),
            info,
            "kid",
          );
          await expect(
            openSealedSecret(owner.privateKey, {
              v: 2,
              bind: gitTokenBinding("https://github.com"),
              kid: "kid",
              ...sealed,
            }),
          ).rejects.toThrow();
        } finally {
          owner.privateKey.fill(0);
        }
      },
    );

    it("rejects non-UTF8 plaintext instead of replacing undecodable bytes", async () => {
      const owner = await generateAccountKeyPair();
      try {
        const suite = createHpkeSuite();
        const sender = await suite.createSenderContext({
          recipientPublicKey: await suite.kem.deserializePublicKey(
            decodeBase64Url(owner.publicKey),
          ),
          info: utf8.encode(SEALED_SECRET_INFO),
        });
        const sealed = {
          enc: encodeBase64Url(sender.enc),
          ct: encodeBase64Url(
            await sender.seal(
              new Uint8Array([255]),
              secretAad("kid", gitTokenBinding("https://github.com")),
            ),
          ),
        };
        await expect(
          openSealedSecret(owner.privateKey, {
            v: 2,
            bind: gitTokenBinding("https://github.com"),
            kid: "kid",
            ...sealed,
          }),
        ).rejects.toThrow();
      } finally {
        owner.privateKey.fill(0);
      }
    });

    it("randomizes wraps, authenticates nonce/ciphertext/tag and keeps identity boundaries distinct", () => {
      const master = Buffer.from(TEST_LOCAL_KBS_MASTER_KEY, "hex");
      const key = new Uint8Array(32).fill(5);
      try {
        const wrapped = wrapPrivateKey(master, "ab", "c", key);
        expect(wrapPrivateKey(master, "ab", "c", key)).not.toBe(wrapped);
        expect(() => unwrapPrivateKey(master, "a", "bc", wrapped)).toThrow();
        for (const index of [0, 12, 59]) {
          const modified = decodeBase64Url(wrapped);
          modified[index] = (modified[index] ?? 0) ^ 1;
          expect(() => unwrapPrivateKey(master, "ab", "c", encodeBase64Url(modified))).toThrow();
        }
        expect(() =>
          unwrapPrivateKey(master, "ab", "c", encodeBase64Url(new Uint8Array(59))),
        ).toThrow("length");
        expect(() => wrapPrivateKey(master, "a\0b", "c", key)).toThrow("identity");
        expect(() => wrapPrivateKey(master, "ab", "c\0d", key)).toThrow("identity");
      } finally {
        master.fill(0);
        key.fill(0);
      }
    });
  });
});

describe("GitHub git token origin equivalence", () => {
  it("accepts both HTTPS origins while retaining the ciphertext's authenticated binding", async () => {
    const pair = await generateAccountKeyPair();
    try {
      const bind = { purpose: "git-token", target: "https://www.github.com", label: "" } as const;
      const envelope = await sealSecret(pair.publicKey, "kid", "legacy-token", bind);
      expect(bindingMatches(envelope.bind, gitTokenBinding("https://github.com/o/r"))).toBe(true);
      expect(await openSealedSecret(pair.privateKey, envelope)).toBe("legacy-token");
      await expect(
        openSealedSecret(pair.privateKey, {
          ...envelope,
          bind: gitTokenBinding("https://github.com"),
        }),
      ).rejects.toThrow();
      expect(sameGitTokenOrigin("https://www.github.com:443/o/r", "https://github.com/a/b")).toBe(
        true,
      );
      for (const target of [
        "http://github.com",
        "https://github.com:444",
        "https://www.github.com/path",
        "https://www.example.com",
        "ssh://github.com",
      ])
        expect(bindingMatches({ ...bind, target }, gitTokenBinding("https://github.com"))).toBe(
          false,
        );
      expect(
        bindingMatches({ ...bind, label: "other" }, gitTokenBinding("https://github.com")),
      ).toBe(false);
      expect(
        bindingMatches(
          sshKeyBinding("https://www.github.com/o/r"),
          sshKeyBinding("https://github.com/o/r"),
        ),
      ).toBe(false);
      expect(
        bindingMatches(
          mcpSecretBinding("mcp-bearer", "https://www.github.com"),
          mcpSecretBinding("mcp-bearer", "https://github.com"),
        ),
      ).toBe(false);
    } finally {
      pair.privateKey.fill(0);
    }
  });
});

// Exercise the public request handlers, not the pre-issued WebSocket fixture helper.
describe("KBS HTTP endpoints", () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  let pair: Awaited<ReturnType<typeof generateAccountKeyPair>>;
  const source = () => `source-${randomUUID()}`;
  const authBody = (runtimeId: string) => ({
    version: "0.1.0",
    tee: "unc-software",
    "extra-params": { runtimeId },
  });
  const request = (path: string, body?: object, headers: Record<string, string> = {}) =>
    new Request(`https://cp.test/api/kbs/v0/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-unc-peer-source": source(), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  beforeEach(async () => {
    resetKbsEndpointForTests();
    fixture = await createTestDatabase();
    runtime = await createTestRuntime(fixture.db, {
      accountId: "http-account",
    });
    pair = await generateAccountKeyPair();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    pair.privateKey.fill(0);
    await destroyTestDatabase(fixture.pglite);
  });
  async function session() {
    const response = await handleKbsAuth(request("auth", authBody(runtime.runtimeId)));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const cookie = response.headers.get("set-cookie");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Path=/api/kbs/v0");
    const { nonce } = z.object({ nonce: z.string() }).parse(await response.json());
    return {
      cookie: cookie?.split(";")[0] ?? "",
      body: {
        "tee-pubkey": { kty: "OKP", crv: "X25519", x: pair.publicKey },
        "tee-evidence": { ...runtime, nonce },
      },
    };
  }
  async function attest() {
    const { cookie, body } = await session();
    const response = await handleKbsAttest(request("attest", body, { cookie }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    return z
      .strictObject({ token: z.string(), accountId: z.string() })
      .parse(await response.json());
  }
  const resource = (token: string, accountId = "http-account") =>
    handleKbsResource(
      request(`resource/${accountId}/account-key/current`, undefined, {
        authorization: `Bearer ${token}`,
      }),
      accountId,
      "current",
    );

  it("admits private cold custody and readmission without opening ordinary routes", async () => {
    const source = "172.18.0.4";
    for (const phase of ["activation", "fenced"]) {
      vi.stubEnv("UNC_GIT_MAINTENANCE", phase);
      for (const peer of ["127.0.0.1", "::ffff:127.0.0.1", "::1"])
        expect(maintenanceHttp("GET", "/api/health", peer)).toBe(true);
      expect(maintenanceHttp("GET", "/api/health", source)).toBe(false);
      expect(maintenanceHttp("POST", "/api/kbs/v0/launch-statement", source)).toBe(true);
      expect(maintenanceHttp("POST", "/api/trpc/reconcileObserver", source)).toBe(
        phase === "activation",
      );
      expect(maintenanceHttp("POST", "/api/trpc/reconcileObserver?batch=1", source)).toBe(false);
      expect(maintenanceHttp("POST", "/api/trpc/project.update", source)).toBe(false);
      expect(maintenanceHttp("GET", "/api/auth/session", source)).toBe(false);
      for (const path of ["auth", "attest"])
        expect(maintenanceHttp("POST", "/api/kbs/v0/" + path, source)).toBe(true);
      const { token, accountId } = await attest();
      expect(
        maintenanceHttp("GET", `/api/kbs/v0/resource/${accountId}/account-key/current`, source),
      ).toBe(true);
      expect((await resource(token)).status).toBe(200);
      expect((await resource("invalid")).ok).toBe(false);
    }
  });

  it("refuses software attest for a remote-custody account", async () => {
    const { cookie, body } = await session();
    await fixture.db
      .update(accounts)
      .set({
        kbsUrl: TEST_TRUSTEE_URL,
        kbsAuthorityType: "trustee",
        kbsTrustAnchor: createTestTrusteeKeyPair().publicKey,
      })
      .where(eq(accounts.id, "http-account"));
    const response = await handleKbsAttest(request("attest", body, { cookie }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "remote_kbs_account" });
  });
  it("releases the account key to a Dedicated runtime and revokes the token on deletion", async () => {
    await fixture.db
      .insert(users)
      .values({ id: "assignee", name: "Assignee", email: "assignee@test.local" });
    await fixture.db.insert(members).values({
      id: "assignee-membership",
      organizationId: "http-account",
      userId: "assignee",
      role: "member",
      createdAt: new Date(),
    });
    await fixture.db
      .update(runtimes)
      .set({ assigneeUserId: "assignee" })
      .where(eq(runtimes.id, runtime.runtimeId));
    const { token, accountId } = await attest();
    expect(accountId).toBe("http-account");
    const released = await resource(token);
    expect(released.status).toBe(200);
    expect(await released.json()).toMatchObject({ accountId, keys: [{ status: "active" }] });

    await fixture.db.delete(runtimes).where(eq(runtimes.id, runtime.runtimeId));
    const refused = await resource(token);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "stale_admission" });
  });
  it("refuses software resource even with a valid local token for a remote-custody account", async () => {
    const { token } = await attest();
    await fixture.db
      .update(accounts)
      .set({
        kbsUrl: TEST_TRUSTEE_URL,
        kbsAuthorityType: "trustee",
        kbsTrustAnchor: createTestTrusteeKeyPair().publicKey,
      })
      .where(eq(accounts.id, "http-account"));
    const response = await resource(token);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "remote_kbs_account" });
  });
  it("authenticates, binds claims and releases keys only through resource", async () => {
    const { token, accountId } = await attest();
    expect(accountId).toBe("http-account");
    const [row] = await fixture.db
      .select()
      .from(runtimes)
      .where(eq(runtimes.id, runtime.runtimeId));
    const claims = await verifyAdmissionToken(token);
    expect(claims).toMatchObject({
      sub: runtime.runtimeId,
      account_id: "http-account",
      cnf: { x25519: pair.publicKey },
      fp: await runtimeKeySetDigest(fixture.db, runtime.runtimeId),
      akh: createHash("sha256")
        .update(row?.apiKeyHash ?? "missing")
        .digest("base64url"),
    });
    const { queries } = observeTestDatabase(fixture.pglite);
    const response = await resource(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const released = z
      .object({
        accountId: z.literal("http-account"),
        keys: z.array(
          z.object({
            kid: z.string(),
            status: z.string(),
            publicKey: z.string(),
            enc: z.string(),
            ct: z.string(),
          }),
        ),
      })
      .parse(await response.json());
    expect(released.keys).toHaveLength(1);
    const fingerprint = queries.findIndex((query) =>
      query.sql.includes('left join "account_keys"'),
    );
    const release = queries.findIndex(
      (query) =>
        query.sql.includes('from "account_keys"') && query.sql.includes('"private_key_wrapped"'),
    );
    expect(fingerprint).toBeGreaterThanOrEqual(0);
    expect(release).toBeGreaterThan(fingerprint);
    for (const key of released.keys) {
      const suite = createHpkeSuite();
      const receiver = await suite.createRecipientContext({
        recipientKey: await suite.kem.deserializePrivateKey(pair.privateKey),
        enc: decodeBase64Url(key.enc),
        info: utf8.encode(ACCOUNT_KEY_RELEASE_INFO),
      });
      const plaintext = new Uint8Array(
        await receiver.open(decodeBase64Url(key.ct), utf8.encode(key.kid)),
      );
      try {
        expect(plaintext).toHaveLength(32);
      } finally {
        plaintext.fill(0);
      }
    }
  });

  it.each(["missing", "tampered", "expired"])("rejects a %s session cookie", async (kind) => {
    const { cookie, body } = await session();
    if (kind === "expired") {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 61_000);
    }
    const response = await handleKbsAttest(
      request("attest", body, {
        cookie: kind === "missing" ? "" : kind === "tampered" ? `${cookie}x` : cookie,
      }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "session_expired" });
  });

  it.each(["nonce", "apiKey"] as const)(
    "rejects mismatched %s without releasing keys",
    async (field) => {
      const { cookie, body } = await session();
      const before = await fixture.db.select().from(accountKeys);
      body["tee-evidence"][field] =
        field === "nonce" ? encodeBase64Url(new Uint8Array(32)) : "wrong";
      const response = await handleKbsAttest(request("attest", body, { cookie }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
      expect(await fixture.db.select().from(accountKeys)).toEqual(before);
    },
  );

  it("rejects an account outside the signed token and invalid bearer tokens", async () => {
    const { token } = await attest();
    for (const response of [await resource(token, "other-account"), await resource(`${token}x`)]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
  });

  it.each(["fp", "akh"])("returns stale_admission after %s changes", async (field) => {
    const { token } = await attest();
    if (field === "fp")
      await fixture.db.transaction((tx) =>
        new LocalKbsBroker(tx).rotateAccountKey(tx, "http-account"),
      );
    else
      await fixture.db
        .update(runtimes)
        .set({ apiKeyHash: hashApiKey("rotated-key") })
        .where(eq(runtimes.id, runtime.runtimeId));
    const response = await resource(token);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "stale_admission" });
  });

  it("reports unavailable master key without reflecting evidence", async () => {
    const { cookie, body } = await session();
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", undefined);
    const response = await handleKbsAttest(request("attest", body, { cookie }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "kbs_unavailable" });
  });

  it("rejects oversized bodies and refuses a missing trusted source", async () => {
    const response = await handleKbsAuth(
      request("auth", { ...authBody(runtime.runtimeId), padding: "a".repeat(16 * 1024) }),
    );
    expect(response.status).toBe(413);
    const missingSource = await handleKbsAuth(
      new Request("https://cp.test/api/kbs/v0/auth", {
        method: "POST",
        body: JSON.stringify(authBody(runtime.runtimeId)),
      }),
    );
    expect(missingSource.status).toBe(500);
  });

  it("keeps slow bodies outside the two-slot pool and returns busy without charging credentials", async () => {
    const { token } = await attest();
    const { cookie, body } = await session();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const slow = handleKbsAttest(
      new Request("https://cp.test/api/kbs/v0/attest", {
        method: "POST",
        headers: { "x-unc-peer-source": source(), cookie },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    );
    let release!: () => void;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = false;
    // oxlint-disable-next-line typescript/unbound-method -- explicitly applied to the broker receiver below
    const realRelease = LocalKbsBroker.prototype.release;
    vi.spyOn(LocalKbsBroker.prototype, "release").mockImplementation(async function (
      this: LocalKbsBroker,
      ...args
    ) {
      reached = true;
      await parked;
      return realRelease.apply(this, args);
    });
    const dbRead = vi.spyOn(dbClient, "getAdmissionDb").mockReturnValue(fixture.db);
    const first = resource(token);
    let second: Promise<Response> | undefined;
    try {
      await waitFor(() => reached);
      second = resource(token);
      await waitFor(() => dbRead.mock.calls.length === 2);
      const busy = await resource(token);
      expect(busy.status).toBe(503);
      expect(await busy.json()).toEqual({ error: "busy" });
      expect(busy.headers.get("retry-after")).toBeTruthy();
      expect((await handleKbsAuth(request("auth", authBody(runtime.runtimeId)))).status).toBe(200);
    } finally {
      release();
      expect((await first).status).toBe(200);
      if (second) expect((await second).status).toBe(200);
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
      expect((await slow).status).toBe(200);
    }
  });

  it("does not charge the request source for valid legacy JWTs", async () => {
    const peer = source();
    const { token } = await attest();
    const legacy = await legacyTestAdmissionToken(token);
    for (let i = 0; i < 31; i++) {
      const response = await handleKbsResource(
        request("resource/http-account/account-key/current", undefined, {
          "x-unc-peer-source": peer,
          authorization: `Bearer ${legacy}`,
        }),
        "http-account",
        "current",
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "stale_admission" });
    }
    expect(
      (
        await handleKbsAuth(
          request("auth", authBody(runtime.runtimeId), { "x-unc-peer-source": peer }),
        )
      ).status,
    ).toBe(200);
  });

  it("throttles only the exhausted source before consuming another request body", async () => {
    const peer = source();
    for (let i = 0; i < 30; i++) {
      const failure = await handleKbsResource(
        request("resource/http-account/account-key/current", undefined, {
          "x-unc-peer-source": peer,
          authorization: "Bearer invalid",
        }),
        "http-account",
        "current",
      );
      expect(failure.status).toBe(401);
    }
    const throttled = await handleKbsAuth(
      request("auth", authBody(runtime.runtimeId), { "x-unc-peer-source": peer }),
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBeTruthy();
    expect(await throttled.json()).toEqual({ error: "throttled" });
    expect((await handleKbsAuth(request("auth", authBody(runtime.runtimeId)))).status).toBe(200);
  });
});

describe("remote account key custody", () => {
  it("keeps the leaf P-256 coordinate validation canonical and public-only", async () => {
    const { kbsTrustAnchorSchema } = await import("@/lib/kbs-trust-anchor");
    const anchor = createTestTrusteeKeyPair().publicKey;
    const coordinate = encodeBase64Url(new Uint8Array(32).fill(1));
    for (const value of [
      "",
      coordinate,
      `${coordinate}=`,
      `${coordinate}\n`,
      encodeBase64Url(new Uint8Array(31)),
      encodeBase64Url(new Uint8Array(33)),
      ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        .split("")
        .map((last) => `${coordinate.slice(0, -1)}${last}`),
    ]) {
      for (const field of ["x", "y"])
        expect(kbsTrustAnchorSchema.safeParse({ ...anchor, [field]: value }).success).toBe(
          publicKeySchema.safeParse(value).success,
        );
    }
    expect(kbsTrustAnchorSchema.safeParse({ ...anchor, d: coordinate }).success).toBe(false);
    expect(kbsTrustAnchorSchema.safeParse({ ...anchor, crv: "P-384" }).success).toBe(false);
    expect(kbsTrustAnchorSchema.safeParse({ ...anchor, kty: "RSA" }).success).toBe(false);
  });

  it("validates the committed hosted authority publication", async () => {
    const { HOSTED_KBS_AUTHORITY } = await import("@/lib/hosted-kbs-anchor");
    const { hostedKbsSchema } = await import("@/lib/kbs-account-key");
    if (HOSTED_KBS_AUTHORITY === null) expect(HOSTED_KBS_AUTHORITY).toBeNull();
    else expect(hostedKbsSchema.parse(HOSTED_KBS_AUTHORITY)).toEqual(HOSTED_KBS_AUTHORITY);
  });

  it.each(["matching", "substituted", "unpublished", "byo", "local"] as const)(
    "enforces the published hosted sealing pin (%s)",
    async (mode) => {
      const { CompactSign } = await import("jose");
      const { getVerifiedSealingKey } = await import("@/lib/kbs-account-key");
      const published = createTestTrusteeKeyPair();
      const substitute = createTestTrusteeKeyPair();
      const signer = mode === "matching" ? published : substitute;
      const hosted = { url: TEST_TRUSTEE_URL, trustAnchor: published.publicKey };
      const payload = {
        accountId: "remote",
        kid: randomUUID(),
        publicKey: encodeBase64Url(new Uint8Array(32).fill(1)),
      };
      const signature = await new CompactSign(utf8.encode(JSON.stringify(payload)))
        .setProtectedHeader({ alg: "ES256", typ: "unc-account-key" })
        .sign(signer.privateKey);
      const key = {
        ...payload,
        ...(mode === "local"
          ? {}
          : {
              authority: {
                type: "trustee" as const,
                url: mode === "byo" ? "https://customer.example" : hosted.url,
                trustAnchor: signer.publicKey,
                signature,
              },
            }),
      };
      const verification = getVerifiedSealingKey(
        key,
        { accountId: "remote" },
        mode === "unpublished" ? null : hosted,
      );
      if (mode === "substituted")
        await expect(verification).rejects.toThrow(
          "Hosted KBS trust anchor does not match the published authority",
        );
      else await expect(verification).resolves.toEqual(key);
    },
  );

  it("verifies signed bundles and rejects substitution and private anchors", async () => {
    const { generateKeyPair, exportJWK, CompactSign } = await import("jose");
    const { verifyAccountKeyBundle, getVerifiedSealingKey, kbsTrustAnchorSchema } =
      await import("@/lib/kbs-account-key");
    const keys = await generateKeyPair("ES256");
    const anchor = kbsTrustAnchorSchema.parse(await exportJWK(keys.publicKey));
    const payload = {
      accountId: "remote",
      kid: randomUUID(),
      publicKey: encodeBase64Url(new Uint8Array(32).fill(1)),
    };
    const signature = await new CompactSign(utf8.encode(JSON.stringify(payload)))
      .setProtectedHeader({ alg: "ES256", typ: "unc-account-key" })
      .sign(keys.privateKey);
    const bundle = { ...payload, signature };
    await expect(verifyAccountKeyBundle(bundle, { accountId: "remote" }, anchor)).resolves.toEqual(
      bundle,
    );
    await expect(
      verifyAccountKeyBundle({ ...bundle, kid: randomUUID() }, { accountId: "remote" }, anchor),
    ).rejects.toThrow();
    await expect(verifyAccountKeyBundle(bundle, { accountId: "other" }, anchor)).rejects.toThrow();
    expect(kbsTrustAnchorSchema.safeParse({ ...anchor, d: "secret" }).success).toBe(false);
    await expect(
      getVerifiedSealingKey(
        {
          ...payload,
          authority: {
            type: "trustee",
            url: "https://kbs.example",
            trustAnchor: anchor,
            signature,
          },
        },
        { accountId: "remote" },
      ),
    ).resolves.toMatchObject(payload);
  });

  it("keeps remote private keys out of the local broker and gates pending accounts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { brokerFor, RemoteKbsUnsupportedError } = await import("@/server/kbs/key-broker");
      const { isKbsKeyPending, assertKbsKeyReady } = await import("@/server/kbs/key-pending");
      const { generateKeyPair, exportJWK, CompactSign } = await import("jose");
      const { kbsTrustAnchorSchema } = await import("@/lib/kbs-account-key");
      const { registerAccountKey } = await import("@/server/kbs/account-custody");
      const keys = await generateKeyPair("ES256");
      const anchor = kbsTrustAnchorSchema.parse(await exportJWK(keys.publicKey));
      await db.insert(accounts).values({
        id: "remote",
        slug: "remote",
        createdAt: new Date(),
        kbsUrl: "https://kbs.example",
        kbsAuthorityType: "trustee",
        kbsTrustAnchor: anchor,
      });
      expect(await isKbsKeyPending(db, "remote")).toBe(true);
      await expect(assertKbsKeyReady(db, "remote")).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "kbs_key_pending",
      });
      const remote = await brokerFor(db, "remote");
      await expect(remote.publicKey("remote")).rejects.toMatchObject({
        message: "kbs_key_pending",
      });
      await expect(
        remote.release("remote", {
          kind: "runtime",
          runtimePublicKey: encodeBase64Url(new Uint8Array(32).fill(1)),
        }),
      ).rejects.toBeInstanceOf(RemoteKbsUnsupportedError);
      await expect(new LocalKbsBroker(db).publicKey("remote")).rejects.toBeInstanceOf(
        RemoteKbsUnsupportedError,
      );
      await expect(new LocalKbsBroker(db).provisionAccount(db, "remote")).rejects.toBeInstanceOf(
        RemoteKbsUnsupportedError,
      );
      const pair = await generateAccountKeyPair();
      pair.privateKey.fill(0);
      const payload = { accountId: "remote", kid: randomUUID(), publicKey: pair.publicKey };
      const signature = await new CompactSign(utf8.encode(JSON.stringify(payload)))
        .setProtectedHeader({ alg: "ES256", typ: "unc-account-key" })
        .sign(keys.privateKey);
      await db.transaction((tx) => registerAccountKey(tx, "remote", { ...payload, signature }));
      expect(await isKbsKeyPending(db, "remote")).toBe(false);
      await expect(remote.publicKey("remote")).resolves.toMatchObject({
        ...payload,
        authority: { signature },
      });
      await expect(
        db.transaction((tx) => registerAccountKey(tx, "remote", { ...payload, signature })),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await db.select().from(accountKeys))[0]?.privateKeyWrapped).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Trustee cryptographic interoperability vectors", () => {
  it("decrypts the fixed Trustee PoP JWE with standard JOSE ECDH-ES+A256KW", async () => {
    const { readFile } = await import("node:fs/promises");
    const { flattenedDecrypt, importJWK } = await import("jose");
    const { kbsTrustAnchorSchema } = await import("@/lib/kbs-account-key");
    const { sealTrusteePop, trusteePopChallengeSchema } = await import("@/server/kbs/trustee-pop");
    const vector = z
      .object({
        trusteePopChallenge: z.object({
          teePrivateKey: z.string(),
          teePublicKey: kbsTrustAnchorSchema,
          ephemeralPrivateKey: z.string(),
          cek: z.string(),
          iv: z.string(),
          plaintext: z.string(),
          jwe: trusteePopChallengeSchema,
        }),
      })
      .parse(
        JSON.parse(await readFile("../runtime/tests/fixtures/sealed_secret_vectors.json", "utf8")),
      ).trusteePopChallenge;
    const bytes = (s: string) => Buffer.from(s, "base64url");
    expect(
      sealTrusteePop(vector.teePublicKey, bytes(vector.plaintext), {
        ephemeralPrivateKey: bytes(vector.ephemeralPrivateKey),
        cek: bytes(vector.cek),
        iv: bytes(vector.iv),
      }),
    ).toEqual(vector.jwe);
    const key = await importJWK(
      { ...vector.teePublicKey, d: vector.teePrivateKey },
      "ECDH-ES+A256KW",
    );
    const { plaintext } = await flattenedDecrypt(vector.jwe, key);
    expect(Buffer.from(plaintext).toString("base64url")).toBe(vector.plaintext);
  });

  it("builds a byte-exact TPM quote with an RSA-SHA256 signature", async () => {
    const { readFile } = await import("node:fs/promises");
    const { verify } = await import("node:crypto");
    const { buildLaunchEvidence } = await import("@/server/kbs/launch-statement");
    const vector = z
      .object({
        launchStatement: z.object({
          privateKeyPem: z.string(),
          initData: z.string(),
          reportData: z.string(),
          evidence: z.object({
            ak_public: z.string(),
            tpm_quote: z.object({
              message: z.string(),
              signature: z.string(),
              pcrs: z.array(z.string()),
            }),
          }),
        }),
      })
      .parse(
        JSON.parse(await readFile("../runtime/tests/fixtures/sealed_secret_vectors.json", "utf8")),
      ).launchStatement;
    expect(
      buildLaunchEvidence(
        vector.privateKeyPem,
        vector.initData,
        Buffer.from(vector.reportData, "base64"),
      ),
    ).toEqual(vector.evidence);
    const quote = vector.evidence.tpm_quote;
    expect(Buffer.from(quote.message, "base64").subarray(0, 10).toString("hex")).toBe(
      "ff544347801800000020",
    );
    expect(quote.pcrs).toHaveLength(24);
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(quote.message, "base64"),
        vector.privateKeyPem,
        Buffer.from(quote.signature, "base64").subarray(6),
      ),
    ).toBe(true);
  });
});
