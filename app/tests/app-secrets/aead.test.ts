import { createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppSecretError,
  appSecretFingerprints,
  assertAppSecretsKeyring,
  decryptAppSecret,
  encryptAppSecret,
} from "@/server/app-secrets";
import { appSecretFingerprint } from "@/server/app-secrets/aead";
import { appSecretEnvelopeKid } from "../helpers/app-secret-envelope";
import { must } from "../helpers/assert";

const ROOT = "34".repeat(32);
const OLD_ROOT = "56".repeat(32);
const SECRET = 'synthetic-token-船\n"quoted"';
const REF = { table: "slack_installation_secrets", column: "bot_token", rowId: "install-1" };

function expectSafeError(run: () => void, sensitive: string[] = []) {
  let caught: AppSecretError | undefined;
  try {
    run();
  } catch (error) {
    if (!(error instanceof AppSecretError)) throw error;
    caught = error;
  }
  expect(caught).toBeInstanceOf(AppSecretError);
  if (!(caught instanceof AppSecretError)) throw new Error("Expected AppSecretError");
  expect(caught.name).toBe("AppSecretError");
  for (const value of [ROOT, OLD_ROOT, SECRET, ...sensitive]) {
    if (value) {
      expect(String(caught)).not.toContain(value);
      expect(JSON.stringify(caught)).not.toContain(value);
    }
  }
  return caught;
}

beforeEach(() => {
  vi.stubEnv("APP_SECRETS_KEYRING", `active:${ROOT},old:${OLD_ROOT}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("app secret encryption", () => {
  it.each([
    { name: "empty", value: "" },
    { name: "unicode and newlines", value: SECRET },
    { name: "large", value: "x".repeat(65_536) },
  ])("round-trips $name plaintext with a fresh nonce", ({ value }) => {
    const first = encryptAppSecret(REF, value);
    const second = encryptAppSecret(REF, value);
    expect(appSecretEnvelopeKid(first)).toBe("active");
    expect(first).toMatch(/^as1\.active\.[A-Za-z0-9_-]+$/);
    const firstBytes = Buffer.from(
      must(first.split(".")[2], "Expected first envelope bytes"),
      "base64url",
    );
    const secondBytes = Buffer.from(
      must(second.split(".")[2], "Expected second envelope bytes"),
      "base64url",
    );
    expect(firstBytes.length).toBe(12 + Buffer.byteLength(value) + 16);
    expect(firstBytes.subarray(0, 12)).not.toEqual(secondBytes.subarray(0, 12));
    expect(decryptAppSecret(REF, first)).toBe(value);
    expect(decryptAppSecret(REF, second)).toBe(value);
  });

  it("matches the HKDF, ChaCha20-Poly1305 and NUL-separated AAD wire contract", () => {
    const envelope = encryptAppSecret(REF, SECRET);
    const bytes = Buffer.from(must(envelope.split(".")[2], "Expected envelope bytes"), "base64url");
    const key = Buffer.from(
      hkdfSync("sha256", Buffer.from(ROOT, "hex"), "", "unc/app-secret/enc/v1", 32),
    );
    const decipher = createDecipheriv("chacha20-poly1305", key, bytes.subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAAD(
      Buffer.from("unc/app-secret/v1\0slack_installation_secrets\0bot_token\0install-1\0active"),
      { plaintextLength: bytes.length - 28 },
    );
    decipher.setAuthTag(bytes.subarray(-16));
    expect(
      Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(),
    ).toBe(SECRET);
  });

  it.each([
    { field: "table", ref: { ...REF, table: "another_table" } },
    { field: "column", ref: { ...REF, column: "signing_secret" } },
    { field: "row identity", ref: { ...REF, rowId: "install-2" } },
  ])("rejects an AAD $field mismatch", ({ ref }) => {
    const envelope = encryptAppSecret(REF, SECRET);
    expectSafeError(() => decryptAppSecret(ref, envelope), [envelope]);
  });

  it("authenticates kid even when two kids share root material", () => {
    vi.stubEnv("APP_SECRETS_KEYRING", `active:${ROOT},alias:${ROOT}`);
    const envelope = encryptAppSecret(REF, SECRET);
    const substituted = envelope.replace("as1.active.", "as1.alias.");
    expectSafeError(() => decryptAppSecret(REF, substituted), [envelope, substituted]);
  });

  it("decrypts a non-active key and refuses it after removal", () => {
    vi.stubEnv("APP_SECRETS_KEYRING", `old:${OLD_ROOT}`);
    const envelope = encryptAppSecret(REF, SECRET);
    vi.stubEnv("APP_SECRETS_KEYRING", `active:${ROOT},old:${OLD_ROOT}`);
    expect(decryptAppSecret(REF, envelope)).toBe(SECRET);
    const activeEnvelope = encryptAppSecret(REF, SECRET);
    expect(appSecretEnvelopeKid(activeEnvelope)).toBe("active");
    expect(decryptAppSecret(REF, activeEnvelope)).toBe(SECRET);
    vi.stubEnv("APP_SECRETS_KEYRING", `active:${ROOT}`);
    expect(appSecretEnvelopeKid(envelope)).toBe("old");
    expectSafeError(() => decryptAppSecret(REF, envelope), [envelope]);
  });

  it("refuses a different root under the same kid", () => {
    const envelope = encryptAppSecret(REF, SECRET);
    vi.stubEnv("APP_SECRETS_KEYRING", `active:${OLD_ROOT}`);
    expectSafeError(() => decryptAppSecret(REF, envelope), [envelope]);
  });

  it.each([
    { field: "nonce", offset: 0 },
    { field: "ciphertext", offset: 12 },
    { field: "tag", offset: -1 },
  ])("refuses tampered $field", ({ offset }) => {
    const envelope = encryptAppSecret(REF, SECRET);
    const bytes = Buffer.from(must(envelope.split(".")[2], "Expected envelope bytes"), "base64url");
    const index = offset < 0 ? bytes.length + offset : offset;
    bytes[index] = must(bytes[index], "Expected tamper byte") ^ 1;
    const tampered = `as1.active.${bytes.toString("base64url")}`;
    expectSafeError(() => decryptAppSecret(REF, tampered), [envelope, tampered]);
  });

  it("accepts an empty row identity and still binds the column", () => {
    const ref = { table: "credential_accounts", column: "access_token", rowId: "" };
    const envelope = encryptAppSecret(ref, SECRET);
    expect(decryptAppSecret(ref, envelope)).toBe(SECRET);
    expectSafeError(() => decryptAppSecret({ ...ref, column: "id_token" }, envelope), [envelope]);
  });

  it.each([
    { name: "empty table", ref: { ...REF, table: "" } },
    { name: "empty column", ref: { ...REF, column: "" } },
    { name: "NUL table", ref: { ...REF, table: "slack\0installation_secrets" } },
    { name: "NUL column", ref: { ...REF, column: "bot\0token" } },
    { name: "NUL identity", ref: { ...REF, rowId: "install\0one" } },
  ])("refuses an ambiguous $name", ({ ref }) => {
    const envelope = encryptAppSecret(REF, SECRET);
    expectSafeError(() => encryptAppSecret(ref, SECRET));
    expectSafeError(() => decryptAppSecret(ref, envelope), [envelope]);
  });
});

const encoded = Buffer.alloc(28).toString("base64url");
describe("app secret envelope validation", () => {
  it.each([
    { name: "empty", value: "" },
    { name: "unknown version", value: `as2.active.${encoded}` },
    { name: "missing kid", value: `as1..${encoded}` },
    { name: "invalid kid", value: `as1.Bad.${encoded}` },
    { name: "missing bytes", value: "as1.active." },
    { name: "short bytes", value: `as1.active.${Buffer.alloc(27).toString("base64url")}` },
    { name: "padding", value: `as1.active.${encoded}==` },
    { name: "noncanonical pad bits", value: `as1.active.${encoded.slice(0, -1)}B` },
    { name: "standard base64", value: `as1.active.${"/".repeat(40)}` },
    { name: "extra component", value: `as1.active.${encoded}.extra` },
    { name: "trailing separator", value: `as1.active.${encoded}.` },
    { name: "whitespace", value: `as1.active.${encoded}\n` },
    { name: "plaintext", value: SECRET },
  ])("refuses $name in decrypt", ({ value }) => {
    const error = expectSafeError(() => decryptAppSecret(REF, value), [value]);
    expect(error.message).toBe("Invalid app secret envelope");
  });
});

describe("app secret fingerprints", () => {
  it("computes every configured kid in order and uses only the active kid for writes", () => {
    const expected = [
      { kid: "active", root: ROOT },
      { kid: "old", root: OLD_ROOT },
    ].map(({ kid, root }) => {
      const key = Buffer.from(
        hkdfSync("sha256", Buffer.from(root, "hex"), "", "unc/app-secret/fp/v1", 32),
      );
      return `${kid}.${createHmac("sha256", key).update(SECRET).digest("hex")}`;
    });
    expect(appSecretFingerprints(SECRET)).toEqual(expected);
    expect(appSecretFingerprint(SECRET)).toBe(expected[0]);
    expect(appSecretFingerprint(SECRET)).toBe(appSecretFingerprint(SECRET));
    expect(appSecretFingerprints(`${SECRET}x`)).not.toEqual(expected);
    vi.stubEnv("APP_SECRETS_KEYRING", `old:${OLD_ROOT},active:${ROOT}`);
    expect(appSecretFingerprints(SECRET)).toEqual([...expected].reverse());
    expect(appSecretFingerprint(SECRET)).toBe(expected[1]);
  });
});

describe("app secret startup keyring assertion", () => {
  it.each([
    { name: "missing", value: undefined },
    { name: "empty", value: "" },
    { name: "missing separator", value: ROOT },
    { name: "missing kid", value: `:${ROOT}` },
    { name: "uppercase kid", value: `Active:${ROOT}` },
    { name: "underscore kid", value: `active_key:${ROOT}` },
    { name: "long kid", value: `${"a".repeat(33)}:${ROOT}` },
    { name: "short hex", value: `active:${ROOT.slice(2)}` },
    { name: "long hex", value: `active:${ROOT}00` },
    { name: "nonhex", value: `active:${"gg".repeat(32)}` },
    { name: "missing root", value: "active:" },
    { name: "extra separator", value: `active:${ROOT}:extra` },
    { name: "duplicate kid", value: `active:${ROOT},active:${OLD_ROOT}` },
    { name: "trailing comma", value: `active:${ROOT},` },
    { name: "empty middle entry", value: `active:${ROOT},,old:${OLD_ROOT}` },
    { name: "entry whitespace", value: `active:${ROOT}, old:${OLD_ROOT}` },
  ])("refuses $name with a safe configuration error", ({ value }) => {
    vi.stubEnv("APP_SECRETS_KEYRING", value);
    const error = expectSafeError(assertAppSecretsKeyring, value ? [value] : []);
    expect(error.message).toContain("APP_SECRETS_KEYRING");
    expect(error.message).toContain("kid:hex64");
    expect(error.message).toContain("first entry is active");
  });

  it("accepts uppercase hex and boundary-length kids without other server configuration", () => {
    vi.stubEnv("APP_SECRETS_KEYRING", `a:${"AB".repeat(32)},${"z".repeat(32)}:${OLD_ROOT}`);
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", undefined);
    vi.stubEnv("BETTER_AUTH_SECRET", undefined);
    expect(assertAppSecretsKeyring).not.toThrow();
    const envelope = encryptAppSecret(REF, SECRET);
    expect(appSecretEnvelopeKid(envelope)).toBe("a");
    expect(decryptAppSecret(REF, envelope)).toBe(SECRET);
  });
});
