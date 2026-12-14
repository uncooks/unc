import type { NextResponse } from "next/server";
import { authResponseCookieHeaders } from "./rollback-cookies";

/**
 * Copy `Set-Cookie` headers from a Better Auth `Response` (returned by
 * `auth.api.*({ asResponse: true })`) onto an outgoing `NextResponse`.
 *
 * `Headers.getSetCookie()` returns each Set-Cookie header as its own entry,
 * preserving multi-cookie responses correctly.
 */
export function forwardSetCookie(from: Response, to: NextResponse): void {
  const setCookies = authResponseCookieHeaders(from.headers);
  for (const c of setCookies) {
    to.headers.append("set-cookie", c);
  }
}
