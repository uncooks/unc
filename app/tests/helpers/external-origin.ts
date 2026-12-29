import { isLoopbackHostname } from "../../src/server/lib/external-origin";

/** Check whether a canonical Playwright origin can host the external Slack scenario. */
export function isNonLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.hostname.replace(/\.+$/, "") !== "" &&
    url.hostname !== "0.0.0.0" &&
    url.hostname !== "[::]" &&
    url.hostname !== "[::ffff:0:0]" &&
    !isLoopbackHostname(url.hostname)
  );
}
