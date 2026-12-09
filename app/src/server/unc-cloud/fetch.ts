import { loopbackPrivateHostRule } from "@/server/network/loopback-origin";
import { publicFetch, type PublicFetchOptions } from "@/server/network/public-fetch";
import { dialOutDecision, type DialOutEnv, type DialOutGate } from "./access";

type UncCloudFetchOptions = Omit<PublicFetchOptions, "privateHostAllowlist" | "httpsOnly"> & {
  transport?: typeof publicFetch;
  env?: DialOutEnv;
};

export class DialOutDeniedError extends Error {
  readonly code = "dial_out_denied";

  constructor(
    readonly gate: DialOutGate,
    readonly reason: string,
  ) {
    super(reason);
    this.name = "DialOutDeniedError";
  }
}

/** @public HTTPS-only transport for unc cloud requests. */
export async function uncCloudFetch(
  gate: DialOutGate,
  input: Parameters<typeof publicFetch>[0],
  init?: Parameters<typeof publicFetch>[1],
  options: UncCloudFetchOptions = {},
): Promise<Response> {
  const { transport = publicFetch, env, ...transportOptions } = options;
  const publicOptions: PublicFetchOptions = { ...transportOptions, httpsOnly: true };
  // Strip the private host override even when a caller bypasses the options type.
  delete publicOptions.privateHostAllowlist;
  const decision = dialOutDecision(gate, env);
  if (!decision.allowed) throw new DialOutDeniedError(gate, decision.reason);
  if (decision.seamOrigin) {
    const url = URL.parse(input);
    if (url?.protocol !== "https:" || url.origin !== decision.seamOrigin) {
      throw new DialOutDeniedError(gate, "request does not match the configured test origin");
    }
    return transport(url, init, {
      ...publicOptions,
      privateHostAllowlist: [loopbackPrivateHostRule(decision.seamOrigin)],
    });
  }
  return transport(input, init, publicOptions);
}
