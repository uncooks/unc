import { isIP } from "node:net";

/** Match NextURL's loopback normalization without changing the socket bind address. */
export function getNextHostname(bindHostname: string): string {
  return (isIP(bindHostname) === 4 && bindHostname.startsWith("127.")) || bindHostname === "::1"
    ? "localhost"
    : bindHostname;
}
