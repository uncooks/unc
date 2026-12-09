import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { isAdmittedBrowserOrigin, normalizePublicOrigin } from "@/server/lib/public-origin";
import { getUrlPolicy } from "@/server/routing/url-policy";

/** Browser-cookie sockets trust the configured app and enabled tenant origins. */
export function isBrowserOriginAllowed(origin: string | undefined): boolean {
  try {
    if (isAdmittedBrowserOrigin(origin, getUrlPolicy())) return true;
    if (!origin) return false;
    const normalized = normalizePublicOrigin(origin);
    if (!normalized) return false;
    if (process.env.DEV_SEED !== "1" || ![undefined, "development"].includes(process.env.NODE_ENV))
      return false;
    const url = new URL(normalized);
    return (
      url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

export function admitBrowserUpgrade(req: IncomingMessage, socket: Duplex): boolean {
  if (isBrowserOriginAllowed(req.headers.origin)) return true;
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  return false;
}
