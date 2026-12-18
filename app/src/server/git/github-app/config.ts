import { createHash, createPrivateKey } from "node:crypto";
import { eq } from "drizzle-orm";
import { decryptGithubAppSecret } from "@/server/app-secrets";
import { githubAppSettingSchema, type GithubAppSettingValue } from "@/server/db/json-types";
import { instanceSettings } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * Server-only App credentials. Callers keep them in memory for one operation;
 * nothing here leaves the control plane.
 */
export interface GithubAppCredentials {
  source: "env" | "db";
  appId: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  webhookSecret: string | null;
}

export const GITHUB_APP_ENV_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_WEBHOOK_SECRET",
] as const;

export class GithubAppEnvConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubAppEnvConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function envValue(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === "" ? undefined : value;
}

/** True when any GITHUB_APP_* variable is set. Empty values count as unset. */
export function githubAppEnvOverrideActive(env: Env = process.env): boolean {
  return GITHUB_APP_ENV_KEYS.some((key) => envValue(env, key) !== undefined);
}

/** Env-provided PEMs often carry literal `\n` escapes. */
export function normalizePrivateKeyPem(value: string): string {
  return value.includes("\\n") ? value.replace(/\\n/g, "\n") : value;
}

/**
 * The env override. All six variables are required once any is set, so a
 * partial override fails loudly instead of mixing with the stored App.
 * Messages name variables only, never values.
 */
export function readGithubAppEnv(env: Env = process.env): GithubAppCredentials | null {
  if (!githubAppEnvOverrideActive(env)) return null;
  const missing = GITHUB_APP_ENV_KEYS.filter((key) => envValue(env, key) === undefined);
  if (missing.length > 0) {
    throw new GithubAppEnvConfigError(
      `GitHub App env override is partial; also set ${missing.join(", ")}`,
    );
  }
  const appIdRaw = envValue(env, "GITHUB_APP_ID") ?? "";
  if (!/^[1-9]\d{0,15}$/.test(appIdRaw)) {
    throw new GithubAppEnvConfigError("GITHUB_APP_ID must be a positive integer");
  }
  const privateKey = normalizePrivateKeyPem(envValue(env, "GITHUB_APP_PRIVATE_KEY") ?? "");
  let keyType: string | undefined;
  try {
    keyType = createPrivateKey(privateKey).asymmetricKeyType;
  } catch {
    keyType = undefined;
  }
  if (keyType !== "rsa") {
    throw new GithubAppEnvConfigError("GITHUB_APP_PRIVATE_KEY must be an RSA private key PEM");
  }
  return {
    source: "env",
    appId: Number(appIdRaw),
    slug: envValue(env, "GITHUB_APP_SLUG") ?? "",
    clientId: envValue(env, "GITHUB_APP_CLIENT_ID") ?? "",
    clientSecret: envValue(env, "GITHUB_APP_CLIENT_SECRET") ?? "",
    privateKey,
    webhookSecret: envValue(env, "GITHUB_APP_WEBHOOK_SECRET") ?? null,
  };
}

/** Startup check: refuses a partial or malformed env override. */
export function assertGithubAppEnv(): void {
  readGithubAppEnv();
}

export async function readStoredGithubApp(
  db: AppDbOrTx,
  lock = false,
): Promise<GithubAppSettingValue | null> {
  const query = db
    .select({ value: instanceSettings.value })
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "github_app"))
    .limit(1);
  const [row] = await (lock ? query.for("share") : query);
  return row ? githubAppSettingSchema.parse(row.value) : null;
}

const issuerGeneration = (identity: readonly [GithubAppCredentials["source"], number, string]) =>
  createHash("sha256").update(JSON.stringify(identity)).digest("hex");

/** In-memory identity of the installation-token issuer; never expose or store it. */
async function githubAppCredentialGeneration(
  db: AppDbOrTx,
  lock: boolean,
  options: { noWait?: true } = {},
) {
  const env = readGithubAppEnv();
  if (env) return issuerGeneration(["env", env.appId, env.privateKey]);
  const query = db
    .select({ value: instanceSettings.value })
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "github_app"))
    .limit(1);
  const [row] = await (lock
    ? query.for("share", options.noWait ? { noWait: true } : undefined)
    : query);
  const app = row ? githubAppSettingSchema.parse(row.value) : null;
  return app ? issuerGeneration(["db", app.appId, app.privateKeyCiphertext]) : null;
}

export function readGithubAppCredentialGeneration(db: AppDbOrTx) {
  return githubAppCredentialGeneration(db, false);
}

export function lockGithubAppCredentialGeneration(tx: Tx, options: { noWait?: true } = {}) {
  return githubAppCredentialGeneration(tx, true, options);
}

/** Env override wins over the stored App. Null when neither exists. */
export async function loadGithubAppCredentials(
  db: AppDbOrTx,
): Promise<GithubAppCredentials | null> {
  const fromEnv = readGithubAppEnv();
  if (fromEnv) return fromEnv;
  const stored = await readStoredGithubApp(db);
  return stored ? storedCredentials(stored) : null;
}

// Read the token issuer generation and webhook key from a single snapshot.
// Neither the key nor its issuer witness leaves the request.
export async function readWebhookSigner(db: AppDbOrTx, lock = false) {
  const env = readGithubAppEnv();
  if (env) return { ...env, generation: issuerGeneration(["env", env.appId, env.privateKey]) };
  const stored = await readStoredGithubApp(db, lock);
  return (
    stored && {
      ...storedCredentials(stored),
      generation: issuerGeneration(["db", stored.appId, stored.privateKeyCiphertext]),
    }
  );
}

function storedCredentials(stored: GithubAppSettingValue): GithubAppCredentials {
  return {
    source: "db",
    appId: stored.appId,
    slug: stored.slug,
    clientId: stored.clientId,
    clientSecret: decryptGithubAppSecret("clientSecret", stored.clientSecretCiphertext),
    privateKey: decryptGithubAppSecret("privateKey", stored.privateKeyCiphertext),
    webhookSecret:
      stored.webhookSecretCiphertext === null
        ? null
        : decryptGithubAppSecret("webhookSecret", stored.webhookSecretCiphertext),
  };
}
