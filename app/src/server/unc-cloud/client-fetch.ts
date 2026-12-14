import { uncCloudClientEnabled } from "@/server/auth/extensions";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { telemetryAppVersion } from "@/server/telemetry/env";
import { uncCloudUrl } from "./access";
import { uncCloudFetch } from "./fetch";
import { UNC_CLOUD_MAX_BODY_BYTES, UNC_CLOUD_TOTAL_DEADLINE_MS } from "./protocol";

/** @public Raised when the deployment disables the cloud client. */
export class UncCloudClientDisabledError extends Error {
  constructor() {
    super("unc cloud client is disabled");
    this.name = "UncCloudClientDisabledError";
  }
}

export function assertUncCloudClientEnabled(): void {
  if (!uncCloudClientEnabled()) throw new UncCloudClientDisabledError();
}

export function uncCloudVersionMetadata() {
  return {
    software_version: telemetryAppVersion({
      NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION,
    }),
    unc_runtime_protocol_version: RUNTIME_PROTOCOL_VERSION,
  };
}

/** @public All client requests are issuer-bound, size-bounded and subject to dial-out policy. */
export function uncCloudClientFetch(
  gate: Exclude<Parameters<typeof uncCloudFetch>[0], "telemetry">,
  input: Parameters<typeof uncCloudFetch>[1],
  init?: Parameters<typeof uncCloudFetch>[2],
  options?: Pick<NonNullable<Parameters<typeof uncCloudFetch>[3]>, "transport">,
): Promise<Response> {
  assertUncCloudClientEnabled();
  const url = uncCloudUrl(String(input));
  const version = uncCloudVersionMetadata();
  const headers = new Headers(init?.headers);
  headers.set("Unc-App-Version", version.software_version);
  headers.set("Unc-Runtime-Protocol-Version", String(version.unc_runtime_protocol_version));
  return uncCloudFetch(
    gate,
    url,
    { ...init, headers },
    {
      ...options,
      totalDeadlineMs: UNC_CLOUD_TOTAL_DEADLINE_MS,
      maxBodyBytes: UNC_CLOUD_MAX_BODY_BYTES,
    },
  );
}

/** @public HTTP Basic authentication for confidential instance clients. */
export function uncCloudBasicAuthorization(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64")}`;
}
