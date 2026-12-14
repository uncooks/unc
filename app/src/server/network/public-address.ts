import { BlockList, isIP, type LookupFunction } from "node:net";

/** IPv4 dotted-quad → 4 octets, or null when malformed. */
function parseV4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  const [a, b, c, d] = out;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

/**
 * True for any IPv4 address that must never be reachable from a webhook:
 * loopback, RFC1918 private, link-local (incl. the 169.254.169.254 cloud
 * metadata endpoint), CGNAT, benchmarking, multicast, and reserved ranges.
 * Unparseable input is treated as unsafe.
 */
function isPrivateV4(ip: string): boolean {
  const b = parseV4(ip);
  if (!b) return true;
  const [a, c] = [b[0], b[1]];
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && c === 254) return true; // 169.254.0.0/16 link-local (+ metadata)
  if (a === 172 && c >= 16 && c <= 31) return true; // 172.16.0.0/12
  if (a === 192 && c === 168) return true; // 192.168.0.0/16
  if (a === 192 && c === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24
  if (a === 100 && c >= 64 && c <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (c === 18 || c === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && c === 51 && b[2] === 100) return true;
  if (a === 203 && c === 0 && b[2] === 113) return true;
  if (a === 192 && c === 88 && b[2] === 99) return true;
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

/**
 * Extract the embedded IPv4 dotted-quad from an IPv4-mapped IPv6 address, in
 * EITHER textual form:
 *   - dotted-quad tail  `::ffff:169.254.169.254`
 *   - hex-group tail    `::ffff:a9fe:a9fe`  (what `new URL(...)` canonicalizes to)
 * Returns null when `s` is not a `::ffff:`-mapped address.
 */
function embeddedMappedV4(s: string): string | null {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (dotted?.[1]) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (hex?.[1] && hex[2]) {
    const g1 = parseInt(hex[1], 16);
    const g2 = parseInt(hex[2], 16);
    return [(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff].map(String).join(".");
  }
  return null;
}

const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet("2000::", 3, "ipv6");
const RESERVED_V6 = new BlockList();
RESERVED_V6.addSubnet("2001::", 23, "ipv6");
RESERVED_V6.addSubnet("2001:db8::", 32, "ipv6");
RESERVED_V6.addSubnet("2002::", 16, "ipv6");
RESERVED_V6.addSubnet("3fff::", 20, "ipv6");

/** IPv6 global unicast only, excluding special-purpose and transition ranges. */
function isPrivateV6(ip: string): boolean {
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  if (canonical.startsWith("::ffff:")) {
    const embedded = embeddedMappedV4(canonical);
    return embedded === null || isPrivateV4(embedded);
  }
  return !PUBLIC_V6.check(ip, "ipv6") || RESERVED_V6.check(ip, "ipv6");
}

/** True when an IP literal falls in a disallowed (non-public) range. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return isPrivateV4(ip);
  if (fam === 6) return isPrivateV6(ip);
  return true; // not a valid IP → unsafe
}

/** A `dns.lookup`-compatible function that always returns the pinned IP. */
export function pinnedLookup(ip: string, family: number): LookupFunction {
  return (_hostname, options, callback) => {
    if (typeof options === "object" && options.all === true) {
      callback(null, [{ address: ip, family }], family);
    } else {
      callback(null, ip, family);
    }
  };
}
