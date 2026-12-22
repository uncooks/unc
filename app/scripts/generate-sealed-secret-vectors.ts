import { buildLaunchEvidence } from "@/server/kbs/launch-statement";
import { sealTrusteePop } from "@/server/kbs/trustee-pop";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createECDH, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  ADMISSION_POP_INFO,
  computeLast4,
  encodeBase64Url,
  HPKE_SUITE_IDS,
  SEALED_SECRET_INFO,
  sealSecret,
  gitTokenBinding,
  type SecretBinding,
  utf8,
  secretAad,
} from "@/lib/sealed-secret";
import { generateAccountKeyPair, releaseAccountKey, sealBytes } from "@/server/kbs/hpke-node";
import { signAdmissionToken } from "@/server/kbs/admission-token";
import {
  admissionProofSchema,
  handshakeAckSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";

async function main(): Promise<void> {
  // Fixture keys are synthetic. Never derive a fixture token from a deployment root.
  process.env.LOCAL_KBS_MASTER_KEY = "11".repeat(32);
  const account = await generateAccountKeyPair();
  const retiring = await generateAccountKeyPair();
  const runtime = await generateAccountKeyPair();
  const accountId = "vector-account";
  const kid = "vector-active";
  const retiringKid = "vector-retiring";
  const connectionId = randomUUID();
  const runtimeId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const challenge = Uint8Array.from(randomBytes(32));
  try {
    const cases = [
      { name: "empty", plaintext: "" },
      { name: "unicode", plaintext: '雪🚢\n"quoted"\\value' },
      { name: "short", plaintext: "abc" },
      { name: "64kb", plaintext: "x".repeat(65_535) },
    ].map((entry) => ({ ...entry, bind: gitTokenBinding("https://github.com") }));
    cases.push(
      ...(
        [
          { purpose: "ssh-key", target: "ssh://github.com", label: "" },
          { purpose: "runtime-env", target: "", label: "API_KEY_雪" },
          { purpose: "cli-auth", target: "codex", label: "credentials.method" },
          { purpose: "opencode-auth", target: "anthropic", label: "metadata.region" },
          { purpose: "mcp-bearer", target: "https://mcp.example.test/api?x=1", label: "" },
          { purpose: "mcp-header", target: "https://mcp.example.test/api", label: "x-api-key" },
          { purpose: "mcp-oauth-access", target: "https://mcp.example.test/api/", label: "" },
          { purpose: "mcp-oauth-refresh", target: "https://mcp.example.test/api", label: "" },
        ] satisfies SecretBinding[]
      ).map((bind) => ({ name: bind.purpose, plaintext: "synthetic-purpose-secret", bind })),
      {
        name: "mcp-oauth-access-exact-url",
        plaintext: "synthetic-purpose-secret",
        bind: { purpose: "mcp-oauth-access", target: "https://mcp.example.test/api", label: "" },
      },
      {
        name: "gitlab-user-write",
        plaintext: "synthetic-gitlab-user-write",
        bind: gitTokenBinding("https://gitlab.example"),
      },
      {
        name: "gitlab-project-probe",
        plaintext: "synthetic-gitlab-project-probe",
        bind: gitTokenBinding("https://gitlab.example"),
      },
    );
    const envelopes = await Promise.all(
      cases.map(async (entry) => ({
        ...entry,
        last4: computeLast4(entry.plaintext),
        aadHex: Buffer.from(secretAad(kid, entry.bind)).toString("hex"),
        envelope: await sealSecret(account.publicKey, kid, entry.plaintext, entry.bind),
      })),
    );
    const admissionToken = await signAdmissionToken({
      runtimeId,
      accountId,
      runtimePublicKey: runtime.publicKey,
      fingerprint: createHash("sha256").update("synthetic-fingerprint").digest("base64url"),
      apiKeyHash: "synthetic-api-key-hash",
    });
    const resourceResponse = {
      accountId,
      keys: [
        {
          kid,
          publicKey: account.publicKey,
          status: "active",
          ...(await releaseAccountKey(runtime.publicKey, kid, account.privateKey)),
        },
        {
          kid: retiringKid,
          publicKey: retiring.publicKey,
          status: "retiring",
          ...(await releaseAccountKey(runtime.publicKey, retiringKid, retiring.privateKey)),
        },
      ],
    };
    const handshakeAck = handshakeAckSchema.parse({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "handshakeAck",
      maxAgentFileBytes: 1024 * 1024 * 1024,
      connectionId,
      popChallenge: await sealBytes(runtime.publicKey, challenge, ADMISSION_POP_INFO, connectionId),
    });
    const admissionProof = admissionProofSchema.parse({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "admissionProof",
      connectionId,
      admissionToken,
      pop: encodeBase64Url(challenge),
    });
    const valid = envelopes[1]?.envelope;
    if (!valid) throw new Error("Missing vector");
    const tee = createECDH("prime256v1");
    const teePrivateKey = Buffer.alloc(32, 1);
    tee.setPrivateKey(teePrivateKey);
    const teePublic = tee.getPublicKey();
    const teePublicKey = {
      kty: "EC" as const,
      crv: "P-256" as const,
      x: teePublic.subarray(1, 33).toString("base64url"),
      y: teePublic.subarray(33).toString("base64url"),
    };
    const trusteePlaintext = Buffer.alloc(32, 2);
    const ephemeralPrivateKey = Buffer.alloc(32, 3);
    const cek = Buffer.alloc(32, 4);
    const iv = Buffer.alloc(12, 5);
    const launchPrivateKey = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC1m2Ud+r9AQEXF
+zguSNhtPGM9Sy25aVO61ElJ+oYlE+LWkIe2FNdMIzsLPGxDcNxHAkKWzQWMHx52
aPZMMK5EwfIaFWqUZ6gxCNCTDrVDy7hCLHYQIPVOnvE98aWdPuYA/p37aEmYWdMW
Prhsay4bgKudIROR6T0BrY86G985iaV/uwFJk70z9jvqaEXoakGfYlMe3k6CPGqA
1TXfsaN14B3LdYrr7OH39FteXaJo3+yzObh5XsZSTRciamsIcaDppNGq4Q99Dj+n
mt5P2dg17OFKnQcrGZyHXE82KZwCaWgwhLbB7+GgVpqShys8N+t0q3U3DRYxCvC6
nxkGCR59AgMBAAECggEAExucCoj4+XopvTh/A0Ov3eJ2MJtJ3tHJuQUgBvQgjCMp
AVlopgxQUNb+HeMIIxprWt9OgU5mEIWvr1bA32hZ1aswXXU2ZxH2/N3IEEkCYnU7
WF8UNwM4vEJ18IYN3lshWSZxGeQxpiGBV7xWrDWkvskNhXVW+Um4nQYVZVBMbuGy
o+vQtR3ThdEisn7lYfowsClcWoKX5Ok2Ku76I04qxmzRa4YMMGXFx/6bv6/eA/PH
U6ELqzwgg0sCo3Q54aNGmTkX6OzZvNcLyOwtEKMX0CyoSwbYHG44luaUqgy5JPyJ
MPPQpuKuojTVBnbOaozY3FcSH7AE2+Gt/wr0Kc18UQKBgQDsJgEIJTtDvii9CIuu
/UekcSQeGRihjgFJUZg7QxtmIq1AvrOe+bVfF/QzeYo8wdqyHPokvv64GqsFqLjz
xnZqtQ+TsgGe6cJ2kj9WJOs80wlGIdJ6rmKFa8QqYACsEcquLdBTF2DYSgiYs04i
X3mIs4ghmojXl/5L+4Tv64p0xQKBgQDE36PvMeBsZ7npTFDoowQSbdGh73rtN+g5
oFrOiHQUuYN4Euvr5HtVSxf7QgHCb6e3r2yeNKM5qEV/euLi3xwdZ88r9yyGb3DQ
TjeJ/mmbLBL6ycgTJnqAHPru0FqarE1XLreFxvwOJids1qvspvBXdhdMmoZqJmKm
UOpCxDDOWQKBgDOT0WHgD+Op4uf2t9uOgllORN82CAUxKOLEqYU4EQHrzP95J24v
iAevCa08fI7soEGKxq/D74pyeKwRv+OukyqXRUGy/VuiHtEa/C5qfd6ZEUt6E6ir
8eTGNuAye7MZZ7VHWFrtnj9fXCVN9GDZjYfn/nGoeP7tuaMK2mw0e9cpAoGAYHYv
jbCDhLoiBmRlNEdDZIA4eb6sHXUKLMocFBwZvFnVR80FmXQ+1eDQZETINeudYsvq
TW3/F+4R909PwdeNn/7QLHuUbl5GCVp5rfxg5C3pMsYRaQiudv08Gi0uZ6DK2E/E
jiCcOZaKNLLOVErLch8jdV41Q+eA6Hq2/XXBcCkCgYAKeZOsVZoKeZos3KbQNDqP
HICULCylSkAPhISVJKn3nnrP2OzC8XTw/YT0I4bLn72IXCXZikYB+dbnUHJdVUTb
SBKtVM/KGWKomDN5H8+UkLumC3lfCQ/jR9ZtP5mk/1n9l0e9WVM1xa4Gk+H+jiO6
++EvVadNDAhDpNO6tNsvEQ==
-----END PRIVATE KEY-----
`;
    const initData =
      'version = "0.1.0"\nalgorithm = "sha256"\n[data]\n"unc.account" = "vector-account"\n"unc.runtime_id" = "vector-runtime"\n"unc.runtime_image" = "sha256:vector"\n"unc.toolchain" = "sha256:vector"\n"unc.kbs_url" = "https://kbs.example.test"\n';
    const reportData = Buffer.alloc(64, 6);
    const vectors = {
      launchStatement: {
        privateKeyPem: launchPrivateKey,
        initData,
        initDataBase64: Buffer.from(initData).toString("base64"),
        reportData: reportData.toString("base64"),
        evidence: buildLaunchEvidence(launchPrivateKey, initData, reportData),
      },
      trusteePopChallenge: {
        teePrivateKey: teePrivateKey.toString("base64url"),
        teePublicKey,
        ephemeralPrivateKey: ephemeralPrivateKey.toString("base64url"),
        cek: cek.toString("base64url"),
        iv: iv.toString("base64url"),
        plaintext: trusteePlaintext.toString("base64url"),
        jwe: sealTrusteePop(teePublicKey, trusteePlaintext, { ephemeralPrivateKey, cek, iv }),
      },
      suite: HPKE_SUITE_IDS,
      info: {
        secret: SEALED_SECRET_INFO,
        release: ACCOUNT_KEY_RELEASE_INFO,
        pop: ADMISSION_POP_INFO,
      },
      account: {
        accountId,
        kid,
        publicKey: account.publicKey,
        privateKey: encodeBase64Url(account.privateKey),
      },
      retiring: {
        accountId,
        kid: retiringKid,
        publicKey: retiring.publicKey,
        privateKey: encodeBase64Url(retiring.privateKey),
      },
      runtime: {
        runtimeId,
        publicKey: runtime.publicKey,
        privateKey: encodeBase64Url(runtime.privateKey),
      },
      envelopes,
      resourceResponse,
      handshakeAck,
      admissionProof,
      canonicalizationCases: [
        {
          input: "https://example.com/api/?a=1&b=%2F",
          canonical: "https://example.com/api/?a=1&b=%2F",
          origin: "https://example.com",
        },
        {
          input: "HTTPS://EXAMPLE.COM:443/a/../b?x=1",
          canonical: "https://example.com/b?x=1",
          origin: "https://example.com",
        },
        {
          input: "http://Example.com:80/",
          canonical: "http://example.com/",
          origin: "http://example.com",
        },
        {
          input: "https://bücher.example/api/",
          canonical: "https://xn--bcher-kva.example/api/",
          origin: "https://xn--bcher-kva.example",
        },
        {
          input: "https://[2001:db8::1]:443/a",
          canonical: "https://[2001:db8::1]/a",
          origin: "https://[2001:db8::1]",
        },
        {
          input: "https://EXAMPLE.com:8443/api",
          canonical: "https://example.com:8443/api",
          origin: "https://example.com:8443",
        },
        {
          input: "https://gitlab.example.test:80/group/a@b.git",
          canonical: "https://gitlab.example.test:80/group/a@b.git",
          origin: "https://gitlab.example.test:80",
        },
        {
          input: "ssh://EXAMPLE.com:22/repo",
          canonical: "ssh://example.com/repo",
          origin: "ssh://example.com",
          ssh: true,
        },
      ],
      invalidCanonicalizationCases: [
        { input: "ssh://[2001:db8::1]/repo", ssh: true },
        { input: "https://user:password@example.com/api" },
        { input: "https://example.com/api#fragment" },
        { input: "https://example.com/#" },
        { input: "file:///tmp/repo" },
        { input: "ftp://example.com/repo" },
        { input: "ssh://git@example.com/repo", ssh: true },
      ],
      negativeCases: [
        {
          name: "binding-mismatch",
          envelope: { ...valid, bind: { ...valid.bind, target: "https://other.example.test" } },
        },
        {
          name: "legacy-v1",
          envelope: {
            kid,
            ...(await sealBytes(
              account.publicKey,
              utf8.encode("legacy"),
              "unc/sealed-secret/v1",
              kid,
            )),
          },
        },
        {
          name: "binding-purpose",
          envelope: { ...valid, bind: { ...valid.bind, purpose: "mcp-bearer" } },
        },
        {
          name: "binding-label",
          envelope: { ...valid, bind: { ...valid.bind, label: "other-label" } },
        },
        {
          name: "legacy-v1-domain",
          envelope: {
            v: 2,
            bind: valid.bind,
            kid,
            ...(await sealBytes(
              account.publicKey,
              utf8.encode("legacy"),
              "unc/sealed-secret/v1",
              kid,
            )),
          },
        },
        { name: "wrong-kid", envelope: { ...valid, kid: "other-kid" } },
        { name: "wrong-aad", envelope: valid, aad: "other-kid" },
        {
          name: "tampered-ct",
          envelope: { ...valid, ct: `${valid.ct.startsWith("A") ? "B" : "A"}${valid.ct.slice(1)}` },
        },
        { name: "padded-b64u", envelope: { ...valid, enc: `${valid.enc}=` } },
        { name: "short-enc", envelope: { ...valid, enc: encodeBase64Url(new Uint8Array(31)) } },
      ],
    };
    const destination = fileURLToPath(
      new URL("../../runtime/tests/fixtures/sealed_secret_vectors.json", import.meta.url),
    );
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, `${JSON.stringify(vectors, null, 2)}\n`);
  } finally {
    account.privateKey.fill(0);
    retiring.privateKey.fill(0);
    runtime.privateKey.fill(0);
    challenge.fill(0);
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
