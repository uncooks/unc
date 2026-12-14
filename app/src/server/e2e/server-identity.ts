import { createHash, X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { accountSubdomainsEnv } from "@/server/routing/url-policy";

/**
 * Process-global record of the build this server booted with.
 *
 * `Symbol.for` keeps the value shared across module registries: `server.ts` runs
 * through tsx while route handlers run inside Next's bundle, so a plain
 * module-level variable would not be the same variable (same reason as
 * `health-origin-override.ts`).
 *
 * It is captured at STARTUP rather than read per request on purpose: the e2e
 * guard's whole job is to notice a server serving an older build than the one
 * now sitting in `.next/`, and a request-time read would report the newer file
 * and hide exactly that.
 */
const STORE_KEY = Symbol.for("unc.e2e.server-build-id");
type GlobalWithBuildId = typeof globalThis & { [STORE_KEY]?: string | null };
const CA_STORE_KEY = Symbol.for("unc.e2e.server-ca-fingerprint");
type GlobalWithCaFingerprint = typeof globalThis & { [CA_STORE_KEY]?: string | null };

function store(): GlobalWithBuildId {
  return globalThis;
}

/**
 * Only a production server serves `.next/BUILD_ID`'s build.
 *
 * An e2e server started by hand without `NODE_ENV=production` runs Next in dev,
 * where it compiles per request and `.next/BUILD_ID` is whatever the last
 * production build left behind. A dev server that reported that id would claim
 * a build it is not serving, and the next `next build` in the worktree would
 * make the guard reject a perfectly live dev server. Dev therefore reports no
 * build id, and the guard falls back to worktree / db-mode / scenario identity,
 * which still hold there.
 */
export function shouldCaptureBuildId(
  env: { E2E_DB?: string; NODE_ENV?: string } = process.env,
): boolean {
  return Boolean(env.E2E_DB) && env.NODE_ENV === "production";
}

export function captureServerBuildId(cwd: string = process.cwd()): void {
  let buildId: string | null = null;
  try {
    const raw = fs.readFileSync(path.join(cwd, ".next", "BUILD_ID"), "utf8").trim();
    buildId = raw === "" ? null : raw;
  } catch {
    // No production build in this directory at all. A null id is "not
    // comparable" to the guard, never "matches anything".
    buildId = null;
  }
  store()[STORE_KEY] = buildId;
}

export function getServerBuildId(): string | null {
  return store()[STORE_KEY] ?? null;
}

/** SHA-256 fingerprint of one PEM certificate, or null when it cannot be read. */
export function readCertificateFingerprint(certificatePath: string | undefined): string | null {
  if (certificatePath === undefined || certificatePath === "") return null;
  try {
    return new X509Certificate(fs.readFileSync(certificatePath)).fingerprint256;
  } catch {
    return null;
  }
}

/** Capture the CA Node loaded when this server process started. */
export function captureServerCaFingerprint(env?: { NODE_EXTRA_CA_CERTS?: string }): void {
  const target: GlobalWithCaFingerprint = globalThis;
  target[CA_STORE_KEY] = readCertificateFingerprint(
    env === undefined ? process.env.NODE_EXTRA_CA_CERTS : env.NODE_EXTRA_CA_CERTS,
  );
}

export function getServerCaFingerprint(): string | null {
  const source: GlobalWithCaFingerprint = globalThis;
  return source[CA_STORE_KEY] ?? null;
}

/** Hash only public OAuth routing/configuration and presence flags. Secrets never enter the digest. */
export function oauthConfigFingerprint(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        fakeOrigin: env.UNC_E2E_FORGE_OAUTH_ORIGIN ?? null,
        uncCloudOrigin: env.UNC_CLOUD_URL ?? null,
        uncCloudAccess: env.UNC_CLOUD_ACCESS ?? null,
        callbackOrigin: env.UNC_PUBLIC_URL ?? null,
        accountSubdomains: accountSubdomainsEnv.parse(env.UNC_ACCOUNT_SUBDOMAINS),
        githubAppId: env.GITHUB_APP_ID ?? null,
        githubClientId: env.GITHUB_APP_CLIENT_ID ?? null,
        githubConfigured: Boolean(env.GITHUB_APP_CLIENT_SECRET && env.GITHUB_APP_PRIVATE_KEY),
        gitlabClientId: env.GITLAB_COM_OAUTH_CLIENT_ID ?? null,
        gitlabConfigured: Boolean(env.GITLAB_COM_OAUTH_CLIENT_SECRET),
      }),
    )
    .digest("hex");
}
