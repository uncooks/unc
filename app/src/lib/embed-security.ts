/**
 * Request and response security for the `/embed` subtree, home of the Slack
 * review embed (`/embed/slack/result/<token>`). Shared by `proxy.ts`, the root
 * layout and `next.config.ts`.
 *
 * The proxy strips any incoming {@link EMBED_NONCE_HEADER} on every page
 * request and sets it only under `/embed`, so the root layout can trust it.
 */

/** Request header carrying the per-request CSP nonce of an embed render. */
export const EMBED_NONCE_HEADER = "x-unc-embed-nonce";

const EMBED_SUBTREE = /^\/embed(?:\/|$)/;

/** `/embed` and everything under it: the review page, and 404s for the rest. */
export function isEmbedPath(pathname: string): boolean {
  return EMBED_SUBTREE.test(pathname);
}

/**
 * `next.config.ts` header source for every page outside `/embed`, API routes
 * and build assets. Those pages get {@link APP_PAGE_FRAME_HEADERS}.
 */
export const APP_PAGE_HEADER_SOURCE = "/((?!embed$|embed/|api/|_next/).*)";

/** The app is framed only by itself. The embed has its own Slack-only policy. */
export const APP_PAGE_FRAME_HEADERS: readonly { key: string; value: string }[] = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
];

/** Slack hosts that may frame the details panel embed. */
export const SLACK_EMBED_FRAME_ANCESTORS = [
  "https://*.slack.com",
  "https://*.slack-gov.com",
  "https://*.slack-mcps.com",
  // Slack's mobile clients frame embeds from this host.
  "https://slack-mcps-host.com",
] as const;

/**
 * The embed's CSP. A script runs only with the nonce, or when a nonced script
 * inserts it (`'strict-dynamic'`, how Next loads its chunks); a same-origin
 * `<script src>` without the nonce is refused. `<style>` elements need the
 * nonce and stylesheets may come from `'self'`. Style attributes stay allowed:
 * they cannot run script, and React SSR and Base UI emit them. `'unsafe-eval'`
 * is added in development only, where React needs it.
 */
export function slackReviewEmbedCsp(nonce: string, options: { development: boolean }): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'${options.development ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "manifest-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${SLACK_EMBED_FRAME_ANCESTORS.join(" ")}`,
  ].join("; ");
}

/** Headers every embed response carries besides the CSP, error pages included. */
export const SLACK_REVIEW_EMBED_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};
