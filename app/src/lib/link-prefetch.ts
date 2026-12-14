/**
 * `prefetch` for a `<Link>` whose target may be a `/api/go/...` route handler.
 * Those answer with a 307, so a viewport prefetch runs the handler for every
 * rendered row on page load and caches nothing usable. Other targets keep
 * Next's default.
 */
export function linkPrefetch(href: string): false | null {
  return href.startsWith("/api/go/") ? false : null;
}
