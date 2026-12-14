import { isIP } from "node:net";
import { getCookies } from "better-auth/cookies";
import { getUrlPolicy } from "@/server/routing/url-policy";

/** Expire shared session cookies at the HTTP boundary, without collapsing same-name headers. */
export function authResponseCookieHeaders(headers: Headers): string[] {
  const current = headers.getSetCookie();
  if (current.length === 0) return current;

  const { canonicalOrigin, subdomains } = getUrlPolicy();
  if (subdomains) return current;
  const { hostname } = new URL(canonicalOrigin);
  if (!hostname.includes(".") || isIP(hostname)) return current;

  const authCookies = Object.values(getCookies({ baseURL: canonicalOrigin }));
  if (!current.some((cookie) => authCookies.some(({ name }) => cookie.startsWith(`${name}=`))))
    return current;
  const expiries = authCookies.map(
    ({ name, attributes }) =>
      `${name}=; Domain=${hostname}; Path=${attributes.path}; HttpOnly; SameSite=Lax${attributes.secure ? "; Secure" : ""}; Max-Age=0`,
  );
  // Stores that key cookies by name/domain/path must apply the new host-only cookie last.
  return [...expiries, ...current];
}

export function withRollbackCookieCleanup(response: Response): Response {
  const cookies = authResponseCookieHeaders(response.headers);
  if (cookies.length === response.headers.getSetCookie().length) return response;
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}
