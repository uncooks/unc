/**
 * Whether a request targets Next's image optimizer (`/_next/image`).
 *
 * The app renders no `next/image`, so it does not depend on the optimizer.
 * Next builds its image cache for every such request before it validates the
 * request, and that cache creates `.next/cache` on disk. The production image
 * keeps `.next` owned by root, so the mkdir fails as an unhandled rejection.
 * The custom server answers these requests itself and never hands them to Next.
 *
 * Next matches the prefix on the parsed pathname of a relative or absolute-form
 * request target. It redirects repeated slashes and backslashes before routing,
 * so those never reach the optimizer.
 */
export function isNextImageOptimizerRequest(url: string | undefined): boolean {
  let pathname: string;
  try {
    pathname = new URL(url ?? "/", "http://localhost").pathname;
  } catch {
    return false;
  }
  return pathname.startsWith("/_next/image");
}
