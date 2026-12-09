import { BlockList, isIP } from "node:net";

export interface PrivateForgeHostRule {
  hostname: string;
  cidrs: readonly string[];
}
export type PrivateForgeHosts = readonly PrivateForgeHostRule[];

class PrivateForgeHostsConfigError extends Error {
  constructor() {
    super("Private GitLab host rules are invalid");
    this.name = "PrivateForgeHostsConfigError";
  }
}
export function cidrBlock(cidr: string): BlockList {
  const [address, bits, extra] = cidr.split("/");
  if (!address || !bits || extra !== undefined || !/^\d+$/.test(bits))
    throw new PrivateForgeHostsConfigError();
  const family = isIP(address);
  const prefix = Number(bits);
  if (!family || prefix > (family === 4 ? 32 : 128)) throw new PrivateForgeHostsConfigError();
  const block = new BlockList();
  block.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
  return block;
}

/** Exact, canonical lowercase hostnames and valid IPv4/IPv6 CIDRs. */
export function assertValidPrivateForgeHosts(rules: PrivateForgeHosts): void {
  const seen = new Set<string>();
  for (const { hostname, cidrs } of rules) {
    if (
      !hostname ||
      (!isIP(hostname) &&
        !hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) ||
      hostname !== hostname.toLowerCase() ||
      seen.has(hostname)
    )
      throw new PrivateForgeHostsConfigError();
    const url = new URL(`https://${isIP(hostname) === 6 ? `[${hostname}]` : hostname}`);
    if (url.hostname.replace(/^\[|\]$/g, "") !== hostname) throw new PrivateForgeHostsConfigError();
    seen.add(hostname);
    for (const cidr of cidrs) cidrBlock(cidr);
  }
}
