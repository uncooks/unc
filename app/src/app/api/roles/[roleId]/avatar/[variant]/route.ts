import { publicHttpResponse } from "@/server/public-error";
/**
 * `GET /api/roles/:roleId/avatar/:variant.png` — a role's face as PNG.
 *
 * **Deliberately public and unauthenticated.** This repo has no `middleware.ts`;
 * handlers own their own auth, and the model for a public one is
 * `app/api/health/route.ts`. Publicness is a requirement, not a convenience:
 * Slack fetches an outbound message's `icon_url` from its own servers with no
 * credential of ours, so an authenticated route could never become a persona
 * icon.
 *
 * **Why that is safe: there is nothing here to authorize.** The response is a
 * pure function of the two path parameters — no `getDb()`, no session lookup, no
 * row of any kind. A well-formed id for a role that has never existed renders a
 * face indistinguishable from a real one, so the route is not an existence
 * oracle by construction rather than by carefully matching status codes. The
 * only thing a face leaks is the id the caller already had to know to ask.
 *
 * **What bounds the CPU.** Rendering is ~9ms of unauthenticated work per distinct
 * URL, so four bounds, in order of how much they carry:
 *   1. `Cache-Control: public, max-age=31536000, immutable` — Slack fetches a
 *      given URL once and re-hosts the bytes; any CDN or proxy in front collapses
 *      the rest. The header is a safety property here, not an optimisation.
 *   2. A bounded in-process cache in `server/role-avatar-png.ts` (repeats free
 *      even with nothing in front of us).
 *   3. A concurrency gate held BELOW libuv's thread pool, so a flood cannot
 *      starve the pooled work the rest of the process depends on — `dns.lookup`
 *      for every pg connect and every Slack call, `fs` for static assets.
 *   4. A sustained token bucket on cache MISSES: the only bound that survives a
 *      walk through the unbounded id space, where every request is a miss by
 *      construction and neither the cache nor a concurrency limit helps.
 *
 * A DB existence check would bound none of this, and would reintroduce the
 * oracle this route is shaped to avoid.
 *
 * The `(roleId, variant, render generation)` triple is in the PATH because
 * Slack's icon cache is keyed by URL and never revalidates: with any of them in
 * a query string or absent, an edited avatar — or a changed RENDERER, which
 * moves every face at once — would never propagate to the workspace.
 */
import { canonicalRoleAvatarId, parseRoleAvatarVariant } from "@/lib/role-avatar";
import { renderRoleAvatarPng } from "@/server/role-avatar-png";

export const runtime = "nodejs";

/**
 * One rejection for every malformed input, built in one place so the malformed-id
 * and malformed-variant paths cannot drift into distinguishable responses.
 * Empty body, no content type, nothing cacheable.
 */
function rejected(): Response {
  return new Response(null, {
    status: 404,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ roleId: string; variant: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    const { roleId, variant } = await params;

    const canonicalId = canonicalRoleAvatarId(roleId);
    if (canonicalId === null) return rejected();
    const avatarVariant = parseRoleAvatarVariant(variant);
    if (avatarVariant === null) return rejected();

    const png = await renderRoleAvatarPng(canonicalId, avatarVariant);
    if (!png) {
      // Over the sustained budget, or the gate stayed full for the whole wait.
      // Retryable and explicitly uncacheable — a 503 must never be what a CDN
      // pins for a year against an immutable URL.
      return new Response(null, {
        status: 503,
        headers: { "Cache-Control": "no-store", "Retry-After": "1" },
      });
    }

    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(png.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        // The bytes are ours and always PNG, but the route is public and the
        // response is fetched by third parties; pinning the type costs nothing.
        "X-Content-Type-Options": "nosniff",
      },
    });
  }, "api/roles/[roleId]/avatar/[variant]/route.ts");
}
