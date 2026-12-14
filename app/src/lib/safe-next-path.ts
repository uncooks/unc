/** Only same-origin relative destinations may cross the sign-in boundary. */
export function safeNextPath(raw: string | null): string | null {
  if (
    !raw ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    raw.toLowerCase().includes("%5c") ||
    raw.includes("://")
  )
    return null;
  try {
    const url = new URL(raw, "https://unc.invalid");
    if (url.origin !== "https://unc.invalid") return null;
    const path = `${url.pathname}${url.search}${url.hash}`;
    // Dot segments can normalize `/.//host` into `//host`, a network-path reference.
    return path.startsWith("//") || path.startsWith("/\\") ? null : path;
  } catch {
    return null;
  }
}

/** `/login` with `params`, carrying `next` only when it is a safe destination. */
export function loginPath(next: string | null, params: Record<string, string> = {}): string {
  const search = new URLSearchParams(params);
  const safe = safeNextPath(next);
  if (safe) search.set("next", safe);
  const query = search.toString();
  return query ? `/login?${query}` : "/login";
}

/**
 * The page a signed-out visit asked for, as the browser addressed it. Only the
 * proxy sets it (any incoming copy is replaced), so a page's sign-in redirect
 * can carry it as `next`; `loginPath` still validates it.
 */
export const SIGN_IN_RETURN_HEADER = "x-unc-return-path";

/** The browser-visible path and query of a page request, without Next's RSC marker. */
export function signInReturnPath(url: URL): string {
  const search = new URLSearchParams(url.search);
  search.delete("_rsc");
  const query = search.toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
}
