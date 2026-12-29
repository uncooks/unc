import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  ADMISSION_POP_INFO,
  SEALED_SECRET_INFO,
  HPKE_SUITE_IDS,
  computeLast4,
  createHpkeSuite,
  decodeBase64Url,
  publicKeySchema,
  sealedEnvelopeSchema,
  canonicalSecretUrl,
  secretOrigin,
  secretAad,
  sshKeyBinding,
  utf8,
} from "@/lib/sealed-secret";
import { openSealedSecret } from "../helpers/secrets";
import { verifyAdmissionToken } from "@/server/kbs/admission-token";
import { admissionProofSchema, handshakeAckSchema } from "@/server/runtime/protocol";

const execute = promisify(execFile);
const rawEnvelopeSchema = z.object({ kid: z.string(), enc: z.string(), ct: z.string() }).loose();
const vectorSchema = z.object({
  suite: z.object({ kem: z.number(), kdf: z.number(), aead: z.number() }),
  info: z.object({ secret: z.string(), release: z.string(), pop: z.string() }),
  account: z.object({
    accountId: z.string(),
    kid: z.string(),
    publicKey: publicKeySchema,
    privateKey: publicKeySchema,
  }),
  retiring: z.object({
    accountId: z.string(),
    kid: z.string(),
    publicKey: publicKeySchema,
    privateKey: publicKeySchema,
  }),
  runtime: z.object({
    runtimeId: z.string(),
    publicKey: publicKeySchema,
    privateKey: publicKeySchema,
  }),
  envelopes: z.array(
    z.object({
      name: z.string(),
      plaintext: z.string(),
      last4: z.string().nullable(),
      aadHex: z.string(),
      envelope: sealedEnvelopeSchema,
    }),
  ),
  resourceResponse: z.object({
    accountId: z.string(),
    keys: z.array(
      z.object({
        kid: z.string(),
        status: z.enum(["active", "retiring"]),
        publicKey: publicKeySchema,
        enc: z.string(),
        ct: z.string(),
      }),
    ),
  }),
  handshakeAck: handshakeAckSchema,
  admissionProof: admissionProofSchema,
  canonicalizationCases: z.array(
    z.object({
      input: z.string(),
      canonical: z.string(),
      origin: z.string(),
      ssh: z.boolean().optional(),
    }),
  ),
  invalidCanonicalizationCases: z.array(
    z.object({ input: z.string(), ssh: z.boolean().optional() }),
  ),
  negativeCases: z.array(
    z.object({ name: z.string(), envelope: rawEnvelopeSchema, aad: z.string().optional() }),
  ),
});
type Vectors = z.infer<typeof vectorSchema>;

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function openBytes(
  privateKey: Uint8Array<ArrayBuffer>,
  envelope: { enc: string; ct: string },
  info: string,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const suite = createHpkeSuite();
  const receiver = await suite.createRecipientContext({
    recipientKey: await suite.kem.deserializePrivateKey(privateKey),
    enc: decodeBase64Url(envelope.enc),
    info: utf8.encode(info),
  });
  return new Uint8Array(await receiver.open(decodeBase64Url(envelope.ct), utf8.encode(aad)));
}

async function checkVectors(vectors: Vectors) {
  expect(vectors.suite).toEqual(HPKE_SUITE_IDS);
  expect(vectors.info).toEqual({
    secret: SEALED_SECRET_INFO,
    release: ACCOUNT_KEY_RELEASE_INFO,
    pop: ADMISSION_POP_INFO,
  });
  expect(vectors.envelopes.map((entry) => entry.name).sort()).toEqual([
    "64kb",
    "cli-auth",
    "empty",
    "gitlab-project-probe",
    "gitlab-user-write",
    "mcp-bearer",
    "mcp-header",
    "mcp-oauth-access",
    "mcp-oauth-access-exact-url",
    "mcp-oauth-refresh",
    "opencode-auth",
    "runtime-env",
    "short",
    "ssh-key",
    "unicode",
  ]);
  const access = vectors.envelopes.find((entry) => entry.name === "mcp-oauth-access");
  const exactAccess = vectors.envelopes.find(
    (entry) => entry.name === "mcp-oauth-access-exact-url",
  );
  const refresh = vectors.envelopes.find((entry) => entry.name === "mcp-oauth-refresh");
  expect(access?.envelope.bind).toEqual({
    purpose: "mcp-oauth-access",
    target: "https://mcp.example.test/api/",
    label: "",
  });
  expect(exactAccess?.envelope.bind).toEqual({
    purpose: "mcp-oauth-access",
    target: "https://mcp.example.test/api",
    label: "",
  });
  expect(exactAccess?.envelope.bind.target).toBe(refresh?.envelope.bind.target);
  const privateKey = decodeBase64Url(vectors.account.privateKey);
  const runtimeKey = decodeBase64Url(vectors.runtime.privateKey);
  try {
    for (const entry of vectors.envelopes) {
      expect(await openSealedSecret(privateKey, sealedEnvelopeSchema.parse(entry.envelope))).toBe(
        entry.plaintext,
      );
      expect(entry.last4).toBe(computeLast4(entry.plaintext));
      expect(Buffer.from(secretAad(entry.envelope.kid, entry.envelope.bind)).toString("hex")).toBe(
        entry.aadHex,
      );
    }
    expect(vectors.envelopes.find((entry) => entry.name === "64kb")?.plaintext).toHaveLength(65535);
    expect(vectors.resourceResponse.keys).toHaveLength(2);
    expect(vectors.resourceResponse.keys.map((key) => key.status).sort()).toEqual([
      "active",
      "retiring",
    ]);
    for (const released of vectors.resourceResponse.keys) {
      const raw = await openBytes(runtimeKey, released, ACCOUNT_KEY_RELEASE_INFO, released.kid);
      const expected = released.status === "active" ? vectors.account : vectors.retiring;
      try {
        expect(released).toMatchObject({
          kid: expected.kid,
          publicKey: expected.publicKey,
        });
        expect(raw).toEqual(decodeBase64Url(expected.privateKey));
      } finally {
        raw.fill(0);
      }
    }
    const proof = vectors.admissionProof;
    expect(proof.connectionId).toBe(vectors.handshakeAck.connectionId);
    expect(vectors.resourceResponse.accountId).toBe(vectors.account.accountId);
    expect(vectors.handshakeAck).not.toHaveProperty("accountKeys");
    expect(vectors.handshakeAck).not.toHaveProperty("admissionToken");
    if (!vectors.handshakeAck.popChallenge) throw new Error("Expected local admission challenge");
    const nonce = await openBytes(
      runtimeKey,
      vectors.handshakeAck.popChallenge,
      ADMISSION_POP_INFO,
      proof.connectionId,
    );
    try {
      expect(nonce).toHaveLength(32);
      expect(nonce).toEqual(decodeBase64Url(proof.pop));
    } finally {
      nonce.fill(0);
    }
    for (const entry of vectors.canonicalizationCases) {
      expect(canonicalSecretUrl(entry.input, entry.ssh)).toBe(entry.canonical);
      if (!entry.ssh) expect(secretOrigin(entry.input)).toBe(entry.origin);
    }
    for (const entry of vectors.invalidCanonicalizationCases)
      expect(() => canonicalSecretUrl(entry.input, entry.ssh)).toThrow();
    expect(vectors.negativeCases.map((entry) => entry.name).sort()).toEqual([
      "binding-label",
      "binding-mismatch",
      "binding-purpose",
      "legacy-v1",
      "legacy-v1-domain",
      "padded-b64u",
      "short-enc",
      "tampered-ct",
      "wrong-aad",
      "wrong-kid",
    ]);
    for (const entry of vectors.negativeCases) {
      if (entry.aad) {
        await expect(
          openBytes(privateKey, entry.envelope, SEALED_SECRET_INFO, entry.aad),
        ).rejects.toThrow();
      } else {
        await expect(async () =>
          openSealedSecret(privateKey, sealedEnvelopeSchema.parse(entry.envelope)),
        ).rejects.toThrow();
      }
    }
  } finally {
    privateKey.fill(0);
    runtimeKey.fill(0);
  }
}

it("opens every committed cross-language vector, including retiring keys and the PoP", async () => {
  const contents = await readFile(
    path.resolve("../runtime/tests/fixtures/sealed_secret_vectors.json"),
    "utf8",
  );
  await checkVectors(vectorSchema.parse(JSON.parse(contents)));
});

it("runs the real generator in a scratch tree without changing the committed corpus", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "unc-kbs-vectors-"));
  directories.push(directory);
  const script = path.join(directory, "app/scripts/generate-sealed-secret-vectors.ts");
  await mkdir(path.dirname(script), { recursive: true });
  await copyFile(path.resolve("scripts/generate-sealed-secret-vectors.ts"), script);
  const committedPath = path.resolve("../runtime/tests/fixtures/sealed_secret_vectors.json");
  const committed = await readFile(committedPath, "utf8");
  const inheritedRoot = "ab".repeat(32);
  await execute(
    process.execPath,
    [
      path.resolve("node_modules/tsx/dist/cli.mjs"),
      "--tsconfig",
      path.resolve("tsconfig.json"),
      script,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, LOCAL_KBS_MASTER_KEY: inheritedRoot },
      // A cold tsx start on a loaded CI shard took over 30s.
      timeout: 120_000,
    },
  );
  const generated = vectorSchema.parse(
    JSON.parse(
      await readFile(
        path.join(directory, "runtime/tests/fixtures/sealed_secret_vectors.json"),
        "utf8",
      ),
    ),
  );
  await checkVectors(generated);
  vi.stubEnv("LOCAL_KBS_MASTER_KEY", inheritedRoot);
  await expect(verifyAdmissionToken(generated.admissionProof.admissionToken)).rejects.toThrow();
  vi.stubEnv("LOCAL_KBS_MASTER_KEY", "11".repeat(32));
  expect(await verifyAdmissionToken(generated.admissionProof.admissionToken)).toMatchObject({
    runtime_id: generated.runtime.runtimeId,
    account_id: generated.account.accountId,
    cnf: { x25519: generated.runtime.publicKey },
  });
  expect(await readFile(committedPath, "utf8")).toBe(committed);
}, 150_000);

it("rejects IPv6 SSH push while retaining HTTPS IPv6 destinations", () => {
  expect(() => sshKeyBinding("https://[2001:db8::1]/repo.git")).toThrow("IPv6");
  expect(canonicalSecretUrl("https://[2001:db8::1]:443/api")).toBe("https://[2001:db8::1]/api");
});
