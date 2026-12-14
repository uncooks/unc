import { serverEnv } from "@/env/server";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { uncCloudSeamOrigin } from "./origin";

const DIAL_OUT_REASONS = ["telemetry", "runtimes", "uncover"] as const;

export type DialOutReason = (typeof DIAL_OUT_REASONS)[number];
export type DialOutGate = DialOutReason | "account" | "any";

export interface DialOutEnv {
  readonly NODE_ENV?: string;
  readonly E2E_DB?: string;
  readonly UNC_CLOUD_ACCESS?: string;
  readonly DO_NOT_TRACK?: string;
  readonly UNC_CLOUD_URL?: string;
}

export function dialOutEnv(): DialOutEnv {
  const { NODE_ENV, UNC_CLOUD_ACCESS, DO_NOT_TRACK, UNC_CLOUD_URL } = serverEnv();
  return { NODE_ENV, UNC_CLOUD_ACCESS, DO_NOT_TRACK, UNC_CLOUD_URL, E2E_DB: process.env.E2E_DB };
}

function parseAccess(value: string | undefined) {
  const normalized = value?.trim().toLowerCase();
  const reasons = new Set<DialOutReason>();
  const unknown = new Set<string>();
  if (!normalized || normalized === "all") {
    return { reasons: new Set(DIAL_OUT_REASONS), unknown };
  }
  if (normalized !== "none") {
    for (const item of normalized.split(",")) {
      const token = item.trim();
      if (!token) continue;
      const reason = DIAL_OUT_REASONS.find((reason) => reason === token);
      if (reason) reasons.add(reason);
      else unknown.add(token);
    }
  }
  return { reasons, unknown };
}

let warned = false;

export function warnUnknownDialOutTokens(): void {
  if (warned) return;
  const { unknown } = parseAccess(serverEnv().UNC_CLOUD_ACCESS);
  if (unknown.size === 0) return;
  warned = true;
  console.warn(
    `[unc-cloud] UNC_CLOUD_ACCESS: ignoring unknown token(s): ${[...unknown].map((token) => JSON.stringify(token)).join(", ")}`,
  );
}

export function dialOutDecision(
  gate: DialOutGate,
  env = dialOutEnv(),
): { allowed: true; seamOrigin: string | null } | { allowed: false; reason: string } {
  const { reasons } = parseAccess(env.UNC_CLOUD_ACCESS);
  const configuredTelemetry = reasons.has("telemetry");
  const doNotTrack = env.DO_NOT_TRACK?.trim() === "1";
  if (doNotTrack) reasons.delete("telemetry");
  const allowed =
    gate === "any"
      ? reasons.size > 0
      : gate === "account"
        ? reasons.has("runtimes") || reasons.has("uncover")
        : reasons.has(gate);
  if (!allowed) {
    const reason =
      gate === "telemetry" && configuredTelemetry && doNotTrack
        ? "DO_NOT_TRACK=1"
        : `UNC_CLOUD_ACCESS excludes ${gate}`;
    return { allowed: false, reason };
  }

  if (e2eFixturesEnabled({ E2E_DB: env.E2E_DB }) && gate !== "telemetry") {
    const seamOrigin = uncCloudSeamOrigin(env.UNC_CLOUD_URL);
    if (seamOrigin) return { allowed: true, seamOrigin };
  }
  if (env.NODE_ENV !== "production") return { allowed: false, reason: "non-production" };
  if (e2eFixturesEnabled({ E2E_DB: env.E2E_DB })) {
    return { allowed: false, reason: "e2e fixtures" };
  }
  return { allowed: true, seamOrigin: null };
}

/** @public Whether unc cloud dial-out is allowed for a reason or aggregate gate. */
export function dialOutAllowed(gate: DialOutGate): boolean {
  return dialOutDecision(gate).allowed;
}

/** @public The unc cloud service origin for normal deployments. */
export const UNC_CLOUD_DEFAULT_ORIGIN = "https://unc.sh";

/** @public The validated HTTPS origin of the unc cloud service. */
export function uncCloudOrigin(): string {
  return uncCloudSeamOrigin(serverEnv().UNC_CLOUD_URL) ?? UNC_CLOUD_DEFAULT_ORIGIN;
}

/** @public Build a service URL from an origin-relative path. */
export function uncCloudUrl(path: string): URL {
  const origin = uncCloudOrigin();
  const url = new URL(path, origin);
  if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) {
    throw new Error("Expected a path on the unc cloud origin");
  }
  return url;
}

/** @public Public HTTPS origin that this client's proofs and redirects use. */
export function uncCloudPublicOrigin(): string | null {
  if (e2eFixturesEnabled() && uncCloudSeamOrigin(dialOutEnv().UNC_CLOUD_URL)) {
    return serverEnv().UNC_PUBLIC_URL;
  }
  const origin = resolveUsableExternalPublicOrigin();
  return origin?.startsWith("https://") ? origin : null;
}
