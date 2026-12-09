import { isIP } from "node:net";

export function loopbackPrivateHostRule(origin: string) {
  const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  const cidrs =
    isIP(hostname) === 6
      ? ["::1/128"]
      : hostname === "localhost"
        ? ["127.0.0.1/32", "::1/128"]
        : ["127.0.0.1/32"];
  return { hostname, cidrs };
}
