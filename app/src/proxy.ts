import { NextResponse, type NextRequest } from "next/server";
import {
  EMBED_NONCE_HEADER,
  SLACK_REVIEW_EMBED_HEADERS,
  isEmbedPath,
  slackReviewEmbedCsp,
} from "@/lib/embed-security";
import { isUnknownPagePath } from "@/lib/entity-urls";
import { SIGN_IN_RETURN_HEADER, signInReturnPath } from "@/lib/safe-next-path";
import { parseTenantHost, toCanonicalPath } from "@/lib/tenant-host";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { gateRequestSession } from "@/server/auth/access-gate-http";

const staticPaths = new Set([
  "/favicon.ico",
  "/icon.svg",
  "/apple-icon.png",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-mark.svg",
  "/icon-maskable-512.png",
  "/logo.svg",
  "/sw.js",
  "/email/wordmark-dark.png",
  "/email/wordmark-light.png",
]);

function isNonPagePath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname === "/.well-known" ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/_next/") ||
    staticPaths.has(pathname)
  );
}

function newNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
}

/**
 * Page requests only. Every request loses an incoming embed nonce header, so
 * only this proxy can set it. An app page also gets the browser-visible path it
 * was asked for, which a signed-out page passes to `/login` as `next`. Every path under `/embed` (the review page, and
 * the bare 404 for anything else there) gets a fresh nonce, the embed CSP (also
 * on the request, where Next reads the nonce for its own scripts) and the
 * no-store/no-referrer headers. Other pages get their frame policy from
 * `next.config.ts`. A path that only the account tree could take but that names
 * none of its pages is answered by the root not-found page.
 */
export async function proxy(request: NextRequest): Promise<Response> {
  const pathname = request.nextUrl.pathname;
  if (!isNonPagePath(pathname)) {
    const refusal = await gateRequestSession(request, {
      kind: "page",
      pathname,
      method: request.method,
    });
    if (refusal) return refusal;
  }
  const headers = new Headers(request.headers);
  headers.delete(EMBED_NONCE_HEADER);
  headers.delete(SIGN_IN_RETURN_HEADER);
  if (!isEmbedPath(request.nextUrl.pathname)) {
    headers.set(SIGN_IN_RETURN_HEADER, signInReturnPath(request.nextUrl));
    const tenantSlug = parseTenantHost(headers.get("host"), getUrlPolicy());
    const pathname = toCanonicalPath(request.nextUrl.pathname, tenantSlug);
    // The `(app)` layout's sign-in redirect would run before any account-tree
    // page could refuse such a path, and a `notFound()` thrown from that layout
    // serves no HTML fallback. Next's own not-found route renders the page.
    if (isUnknownPagePath(pathname)) {
      const target = request.nextUrl.clone();
      target.pathname = "/_not-found";
      return NextResponse.rewrite(target, { request: { headers } });
    }
    if (pathname !== request.nextUrl.pathname) {
      const target = request.nextUrl.clone();
      target.pathname = pathname;
      return NextResponse.rewrite(target, { request: { headers } });
    }
    return NextResponse.next({ request: { headers } });
  }
  const nonce = newNonce();
  const csp = slackReviewEmbedCsp(nonce, {
    development: process.env.NODE_ENV === "development",
  });
  headers.set(EMBED_NONCE_HEADER, nonce);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", csp);
  for (const [name, value] of Object.entries(SLACK_REVIEW_EMBED_HEADERS)) {
    response.headers.set(name, value);
  }
  return response;
}

export const config = {
  // Everything except API routes and Next's build assets, so no page can be
  // reached with a forged embed nonce header.
  matcher: ["/((?!api/|_next/static/|_next/image).*)"],
};
