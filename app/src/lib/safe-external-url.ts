function isPrivateIpv4(hostname: string): boolean {
  const octets = hostname.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && (b ?? -1) >= 16 && (b ?? -1) <= 31) ||
    (a === 192 && b === 168) ||
    (a ?? -1) >= 224
  );
}

/** A customer-visible external link. It never accepts credentials or local networks. */
export function safeExternalHttpsUrl(value: JsonValue | undefined): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    const hostname = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
    const privateIpv6 =
      hostname.includes(":") &&
      (hostname === "::1" ||
        hostname.startsWith("fc") ||
        hostname.startsWith("fd") ||
        hostname.startsWith("fe8") ||
        hostname.startsWith("fe9") ||
        hostname.startsWith("fea") ||
        hostname.startsWith("feb"));
    if (
      parsed.protocol !== "https:" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      hostname === "" ||
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      privateIpv6 ||
      isPrivateIpv4(hostname)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
import type { JsonValue } from "@/lib/json-value";
