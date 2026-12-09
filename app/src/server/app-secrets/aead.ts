import { appSecretDecryptObserver } from "./decrypt-observer";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import {
  activeAppSecretKey,
  APP_SECRET_KID_PATTERN,
  AppSecretError,
  type AppSecretKey,
  withAppSecretsKeyring,
} from "./keyring";

export interface AppSecretRef {
  table: string;
  column: string;
  /** The column's immutable identity. Better Auth account tokens use an empty identity. */
  rowId: string;
}

function aad(ref: AppSecretRef, kid: string): Buffer {
  if (
    !ref.table ||
    !ref.column ||
    [ref.table, ref.column, ref.rowId].some((v) => v.includes("\0"))
  ) {
    throw new AppSecretError("Invalid app secret identity");
  }
  return Buffer.from(["unc/app-secret/v1", ref.table, ref.column, ref.rowId, kid].join("\0"));
}

function parseEnvelope(envelope: string): { kid: string; bytes: Buffer } {
  const [version, kid, encoded, extra] = envelope.split(".");
  if (
    version !== "as1" ||
    !kid ||
    !APP_SECRET_KID_PATTERN.test(kid) ||
    !encoded ||
    !/^[A-Za-z0-9_-]+$/.test(encoded) ||
    extra !== undefined
  ) {
    throw new AppSecretError("Invalid app secret envelope");
  }
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length < 28 || bytes.toString("base64url") !== encoded) {
    throw new AppSecretError("Invalid app secret envelope");
  }
  return { kid, bytes };
}

export function appSecretKid(envelope: string): string {
  return parseEnvelope(envelope).kid;
}

export function encryptAppSecret(ref: AppSecretRef, plaintext: string): string {
  return withAppSecretsKeyring((keys) => {
    const key = activeAppSecretKey(keys);
    const nonce = randomBytes(12);
    const bytes = Buffer.from(plaintext, "utf8");
    try {
      const cipher = createCipheriv("chacha20-poly1305", key.encKey, nonce, { authTagLength: 16 });
      cipher.setAAD(aad(ref, key.kid), { plaintextLength: bytes.length });
      const encrypted = Buffer.concat([
        nonce,
        cipher.update(bytes),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return `as1.${key.kid}.${encrypted.toString("base64url")}`;
    } catch {
      throw new AppSecretError();
    } finally {
      bytes.fill(0);
    }
  });
}

export function decryptAppSecret(ref: AppSecretRef, envelope: string): string {
  const { kid, bytes } = parseEnvelope(envelope);
  return withAppSecretsKeyring((keys) => {
    const key = keys.find((candidate) => candidate.kid === kid);
    if (!key) throw new AppSecretError("App secret key is unavailable");
    const chunks: Buffer[] = [];
    try {
      appSecretDecryptObserver.current?.();
      const decipher = createDecipheriv("chacha20-poly1305", key.encKey, bytes.subarray(0, 12), {
        authTagLength: 16,
      });
      decipher.setAAD(aad(ref, kid), { plaintextLength: bytes.length - 28 });
      decipher.setAuthTag(bytes.subarray(-16));
      chunks.push(decipher.update(bytes.subarray(12, -16)));
      chunks.push(decipher.final());
      const plaintext = Buffer.concat(chunks);
      try {
        return plaintext.toString("utf8");
      } finally {
        plaintext.fill(0);
      }
    } catch {
      throw new AppSecretError();
    } finally {
      for (const chunk of chunks) chunk.fill(0);
    }
  });
}

function fingerprint(key: AppSecretKey, plaintext: string): string {
  return `${key.kid}.${createHmac("sha256", key.fpKey).update(plaintext, "utf8").digest("hex")}`;
}

export function appSecretFingerprint(plaintext: string): string {
  return withAppSecretsKeyring((keys) => fingerprint(activeAppSecretKey(keys), plaintext));
}

export function appSecretFingerprints(plaintext: string): string[] {
  return withAppSecretsKeyring((keys) => keys.map((key) => fingerprint(key, plaintext)));
}
