import { serverEnv } from "@/env/server";
import { dialOutDecision, dialOutEnv, type DialOutEnv } from "@/server/unc-cloud/access";
import { SEMVER_V1_REGEX, type HeartbeatV1 } from "@/lib/telemetry/schema";
import appPackage from "../../../package.json";

export interface TelemetryEnv extends DialOutEnv {
  readonly UNC_TELEMETRY_ENDPOINT?: string;
  readonly UNC_DEPLOY_MODE?: string;
  readonly KUBERNETES_SERVICE_HOST?: string;
  readonly NEXT_PUBLIC_APP_VERSION?: string;
}

export function currentTelemetryEnv(): TelemetryEnv {
  const { UNC_TELEMETRY_ENDPOINT, UNC_DEPLOY_MODE, KUBERNETES_SERVICE_HOST } = serverEnv();
  return {
    ...dialOutEnv(),
    UNC_TELEMETRY_ENDPOINT,
    UNC_DEPLOY_MODE,
    KUBERNETES_SERVICE_HOST,
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION,
  };
}

const DEFAULT_ENDPOINT = "https://t.unc.sh/v1/heartbeat";

function telemetryEndpoint(env: TelemetryEnv): URL | null {
  const override = env.UNC_TELEMETRY_ENDPOINT?.trim();
  const endpoint = override === "" ? undefined : override;
  const url = URL.parse(endpoint ?? DEFAULT_ENDPOINT);
  if (url?.protocol !== "https:" || url.username || url.password) return null;
  url.hash = "";
  return url;
}

export function telemetryEndpointDisplay(env: TelemetryEnv): string {
  const url = telemetryEndpoint(env);
  return url ? url.origin + url.pathname : "<invalid>";
}

export function telemetryEnvState(
  env: TelemetryEnv,
): { enabled: true; endpoint: URL } | { enabled: false; reason: string } {
  const decision = dialOutDecision("telemetry", env);
  if (!decision.allowed) return { enabled: false, reason: decision.reason };
  const endpoint = telemetryEndpoint(env);
  if (!endpoint) return { enabled: false, reason: "invalid UNC_TELEMETRY_ENDPOINT" };
  return { enabled: true, endpoint };
}

export function telemetryDeployMode(env: TelemetryEnv): HeartbeatV1["deploy_mode"] {
  const mode = env.UNC_DEPLOY_MODE;
  if (mode?.trim()) return mode === "compose" || mode === "k8s" ? mode : "unknown";
  return env.KUBERNETES_SERVICE_HOST?.trim() ? "k8s" : "unknown";
}

export function telemetryAppVersion(env: TelemetryEnv): string {
  const candidate = env.NEXT_PUBLIC_APP_VERSION ?? appPackage.version;
  return SEMVER_V1_REGEX.test(candidate) ? candidate : "0.0.0";
}
