import { hkdfSync } from "node:crypto";

const KEYRING_ERROR =
  "APP_SECRETS_KEYRING must be a comma-separated list of kid:hex64 entries with unique lowercase alphanumeric/hyphen kids of 1-32 characters; the first entry is active";

export class AppSecretError extends Error {
  constructor(message = "App secret operation failed") {
    super(message);
    this.name = "AppSecretError";
  }
}

export const APP_SECRET_KID_PATTERN = /^[a-z0-9-]{1,32}$/;

export interface AppSecretKey {
  kid: string;
  encKey: Buffer;
  fpKey: Buffer;
}

/** Derived key buffers are cleared when the synchronous operation returns. */
export function withAppSecretsKeyring<T>(run: (keys: readonly AppSecretKey[]) => T): T {
  const keys: AppSecretKey[] = [];
  try {
    const value = process.env.APP_SECRETS_KEYRING;
    if (!value) throw new AppSecretError(KEYRING_ERROR);
    const seen = new Set<string>();
    for (const entry of value.split(",")) {
      const [kid, hex, extra] = entry.split(":");
      if (
        !kid ||
        !APP_SECRET_KID_PATTERN.test(kid) ||
        !hex ||
        !/^[0-9a-fA-F]{64}$/.test(hex) ||
        extra !== undefined ||
        seen.has(kid)
      ) {
        throw new AppSecretError(KEYRING_ERROR);
      }
      seen.add(kid);
      const root = Buffer.from(hex, "hex");
      const key: AppSecretKey = { kid, encKey: Buffer.alloc(0), fpKey: Buffer.alloc(0) };
      keys.push(key);
      try {
        key.encKey = Buffer.from(hkdfSync("sha256", root, "", "unc/app-secret/enc/v1", 32));
        key.fpKey = Buffer.from(hkdfSync("sha256", root, "", "unc/app-secret/fp/v1", 32));
      } finally {
        root.fill(0);
      }
    }
    return run(keys);
  } finally {
    for (const key of keys) {
      key.encKey.fill(0);
      key.fpKey.fill(0);
    }
  }
}

export function activeAppSecretKey(keys: readonly AppSecretKey[]): AppSecretKey {
  const key = keys[0];
  if (!key) throw new AppSecretError(KEYRING_ERROR);
  return key;
}

/** Validate independently of serverEnv so scripts need no signing configuration. */
export function assertAppSecretsKeyring(): void {
  withAppSecretsKeyring((keys) => {
    activeAppSecretKey(keys);
  });
}
