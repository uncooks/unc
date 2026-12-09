import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { isPrivateOrReservedIp } from "./public-address";

import { cidrBlock, type PrivateForgeHosts } from "./private-forge-host-rules";

export { type PrivateForgeHosts } from "./private-forge-host-rules";

export class PrivateForgeHostNotAllowedError extends Error {
  constructor() {
    super("private_host_not_allowed");
    this.name = "PrivateForgeHostNotAllowedError";
  }
}

const LOCAL_ADDRESSES = new BlockList();
LOCAL_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL_ADDRESSES.addSubnet("169.254.0.0", 16, "ipv4");
LOCAL_ADDRESSES.addAddress("::1", "ipv6");
LOCAL_ADDRESSES.addSubnet("fe80::", 10, "ipv6");

/** Checks every DNS answer; the transport must pin the socket to one accepted answer. */
export function assertForgeHostAddressesAllowed(
  hostname: string,
  addresses: readonly string[],
  allowlist: PrivateForgeHosts,
): void {
  const rule = allowlist.find((entry) => entry.hostname === hostname);
  if (addresses.length === 0) throw new PrivateForgeHostNotAllowedError();
  for (const address of addresses) {
    const family = isIP(address);
    if (!family) throw new PrivateForgeHostNotAllowedError();
    const type = family === 4 ? "ipv4" : "ipv6";
    if (rule?.cidrs.length) {
      if (!rule.cidrs.some((cidr) => cidrBlock(cidr).check(address, type)))
        throw new PrivateForgeHostNotAllowedError();
    } else if (isPrivateOrReservedIp(address) && (!rule || LOCAL_ADDRESSES.check(address, type))) {
      throw new PrivateForgeHostNotAllowedError();
    }
  }
}

/** Admission check for registering a self-hosted OAuth app. Request-time checks repeat it. */
export async function assertGitlabInstanceHostAllowed(
  host: string,
  allowlist: PrivateForgeHosts,
): Promise<void> {
  const url = new URL(`https://${host}`);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (process.env.E2E_DB && process.env.UNC_E2E_FORGE_OAUTH_ORIGIN) {
    const fake = new URL(process.env.UNC_E2E_FORGE_OAUTH_ORIGIN);
    if (
      fake.protocol === "https:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(fake.hostname) &&
      fake.origin === url.origin
    )
      return;
  }
  const addresses = isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true })).map((answer) => answer.address);
  assertForgeHostAddressesAllowed(hostname, addresses, allowlist);
}
