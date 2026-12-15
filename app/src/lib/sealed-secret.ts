import { effectiveGitEndpoint } from "./git-endpoint";
import { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { z } from "zod";

export const HPKE_SUITE_IDS = { kem: 0x0020, kdf: 0x0001, aead: 0x0003 } as const;
export const SEALED_SECRET_INFO = "unc/sealed-secret/v2";
export const ACCOUNT_KEY_RELEASE_INFO = "unc/account-key-release/v1";
export const ADMISSION_POP_INFO = "unc/admission-pop/v1";
export const utf8 = new TextEncoder();

export function encodeBase64Url(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw new Error("Invalid unpadded base64url");
  }
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value) throw new Error("Noncanonical base64url");
  return bytes;
}

export function base64UrlSchema(minBytes: number, maxBytes: number = minBytes) {
  return z
    .string()
    .max(Math.ceil((maxBytes * 4) / 3))
    .refine((value) => {
      try {
        const bytes = decodeBase64Url(value);
        return bytes.length >= minBytes && bytes.length <= maxBytes;
      } catch {
        return false;
      }
    }, "Invalid canonical base64url or byte length");
}

export const publicKeySchema = base64UrlSchema(32);
export const secretBindingSchema = z
  .object({
    purpose: z.enum([
      "git-token",
      "ssh-key",
      "runtime-env",
      "cli-auth",
      "opencode-auth",
      "mcp-bearer",
      "mcp-header",
      "mcp-env",
      "mcp-oauth-access",
      "mcp-oauth-refresh",
    ]),
    target: z.string().max(8192),
    label: z.string().max(1024),
  })
  .strict();
export type SecretBinding = z.infer<typeof secretBindingSchema>;

/** Canonical destinations are authenticated along with the ciphertext. */
export function canonicalSecretUrl(input: string, ssh = false): string {
  const url = new URL(input);
  // The URL itself is not echoed: a refused one may carry credentials.
  if (!(ssh ? url.protocol === "ssh:" : url.protocol === "http:" || url.protocol === "https:"))
    throw new Error(
      `Invalid secret destination URL: protocol ${url.protocol} is not ${ssh ? "ssh:" : "http: or https:"}`,
    );
  if (url.username || url.password)
    throw new Error("Invalid secret destination URL: it must not contain a username or password");
  if (url.hash || input.includes("#"))
    throw new Error("Invalid secret destination URL: it must not contain a # fragment");
  if (ssh) {
    if (url.hostname.startsWith("[")) throw new Error("SSH push does not support IPv6 hosts");
    url.hostname = new URL(`http://${url.host}`).hostname;
    if (url.port === "22") url.port = "";
  }
  return url.href;
}
export function secretOrigin(input: string, ssh = false): string {
  const url = new URL(canonicalSecretUrl(input, ssh));
  return `${url.protocol}//${url.host}`;
}
/** Normalize new GitHub repository URLs without changing other origins. */
export function normalizeGitHubRepoUrl(input: string): string {
  const url = new URL(input);
  if (url.protocol === "https:" && url.hostname === "www.github.com" && !url.port) {
    url.hostname = "github.com";
    return url.href;
  }
  return input;
}
export function gitTokenBinding(repoUrl: string): SecretBinding {
  return { purpose: "git-token", target: secretOrigin(normalizeGitHubRepoUrl(repoUrl)), label: "" };
}
/** New repository credentials authenticate the actual HTTPS origin. */
export function gitTransportTokenBinding(repoUrl: string): SecretBinding {
  return gitTokenBinding(effectiveGitEndpoint(repoUrl).origin);
}

/** Whether the same repository PAT may be presented at both HTTPS endpoints. */
export function sameGitTransportTokenOrigin(a: string, b: string): boolean {
  try {
    return gitTransportTokenBinding(a).target === gitTransportTokenBinding(b).target;
  } catch {
    return false;
  }
}

/** Both URLs bind a git token to the same origin. An unparseable URL matches nothing. */
export function sameGitTokenOrigin(a: string, b: string): boolean {
  try {
    return gitTokenBinding(a).target === gitTokenBinding(b).target;
  } catch {
    return false;
  }
}
export function sshKeyBinding(repoUrl: string): SecretBinding {
  const url = new URL(canonicalSecretUrl(repoUrl));
  if (url.hostname.startsWith("[")) throw new Error("SSH push does not support IPv6 hosts");
  if (url.protocol !== "https:")
    throw new Error(`Repository cannot use SSH push: its URL uses ${url.protocol}, not https:`);
  if (url.port) throw new Error(`Repository cannot use SSH push: its URL sets port ${url.port}`);
  if (url.pathname === "/")
    throw new Error("Repository cannot use SSH push: its URL has no repository path");
  return { purpose: "ssh-key", target: `ssh://${url.hostname}`, label: "" };
}
export function runtimeEnvBinding(name: string): SecretBinding {
  return { purpose: "runtime-env", target: "", label: name };
}
export function mcpSecretBinding(
  purpose: "mcp-bearer" | "mcp-header" | "mcp-oauth-access" | "mcp-oauth-refresh",
  url: string,
  name = "",
): SecretBinding {
  return {
    purpose,
    target: canonicalSecretUrl(url),
    label: purpose === "mcp-header" ? name.toLowerCase() : "",
  };
}
/** Stdio package identity is exact text, not a URL. */
export function mcpStdioSecretBinding(
  command: "npx" | "uvx",
  packageSpec: string,
  name: string,
): SecretBinding {
  return { purpose: "mcp-env", target: `mcp-stdio:${command}:${packageSpec}`, label: name };
}
export function secretAad(kid: string, bind: SecretBinding): Uint8Array<ArrayBuffer> {
  const parts = [kid, bind.purpose, bind.target, bind.label].map((part) => utf8.encode(part));
  const out = new Uint8Array(parts.reduce((size, part) => size + 4 + part.length, 0));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length, false);
    out.set(part, offset + 4);
    offset += 4 + part.length;
  }
  return out;
}
/** Binding targets must be origins before git's host equivalence applies. */
function gitTokenBindingTargetsMatch(actual: string, expected: string): boolean {
  try {
    return (
      actual === secretOrigin(actual) &&
      expected === secretOrigin(expected) &&
      sameGitTokenOrigin(actual, expected)
    );
  } catch {
    return false;
  }
}
export function bindingMatches(actual: SecretBinding, expected: SecretBinding): boolean {
  return (
    actual.purpose === expected.purpose &&
    (actual.target === expected.target ||
      (actual.purpose === "git-token" &&
        gitTokenBindingTargetsMatch(actual.target, expected.target))) &&
    actual.label === expected.label
  );
}

export const sealedEnvelopeSchema = z
  .object({
    v: z.literal(2),
    bind: secretBindingSchema,
    kid: z.string().min(1).max(256),
    enc: base64UrlSchema(32),
    // A 65,535-code-unit input may occupy four bytes per Unicode character.
    ct: base64UrlSchema(16, 262_156),
  })
  .strict();
export type SealedEnvelope = z.infer<typeof sealedEnvelopeSchema>;
export const sealedSecretInputSchema = z
  .object({
    envelope: sealedEnvelopeSchema,
    last4: z
      .string()
      .refine((value) => Array.from(value).length <= 4)
      .nullable(),
  })
  .strict();
export type SealedSecretInput = z.infer<typeof sealedSecretInputSchema>;

export function createHpkeSuite(): CipherSuite {
  return new CipherSuite({
    kem: new DhkemX25519HkdfSha256(),
    kdf: new HkdfSha256(),
    aead: new Chacha20Poly1305(),
  });
}

export function computeLast4(plaintext: string): string | null {
  const characters = Array.from(plaintext);
  return characters.length >= 12 ? characters.slice(-4).join("") : null;
}

export async function sealSecret(
  publicKey: string,
  kid: string,
  plaintext: string,
  bind: SecretBinding,
): Promise<SealedEnvelope> {
  bind = secretBindingSchema.parse(bind);
  const suite = createHpkeSuite();
  const recipientPublicKey = await suite.kem.deserializePublicKey(decodeBase64Url(publicKey));
  const sender = await suite.createSenderContext({
    recipientPublicKey,
    info: utf8.encode(SEALED_SECRET_INFO),
  });
  const bytes = utf8.encode(plaintext);
  try {
    const ct = await sender.seal(bytes, secretAad(kid, bind));
    return sealedEnvelopeSchema.parse({
      v: 2,
      bind,
      kid,
      enc: encodeBase64Url(sender.enc),
      ct: encodeBase64Url(ct),
    });
  } finally {
    bytes.fill(0);
  }
}
