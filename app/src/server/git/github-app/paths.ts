/**
 * unc paths the GitHub App registration points at: the manifest callback, the
 * webhook receiver, the post-install setup redirect and the OAuth callbacks.
 * No imports, so telemetry redaction can load it at instrumentation time.
 */
export const GITHUB_APP_PATHS = {
  settings: "/home?settings=instance-github-app",
  manifestCallback: "/api/admin/github-app/manifest/callback",
  webhook: "/api/webhooks/github-app",
  setup: "/api/integrations/github-app/setup",
  /** Better Auth genericOAuth callback. */
  oauthCallbacks: ["/api/auth/callback/github"],
} as const;

/** Routes GitHub redirects a browser to with `code`, `state` or `installation_id` in the query. */
export const GITHUB_APP_CALLBACK_PATHS: readonly string[] = [
  GITHUB_APP_PATHS.manifestCallback,
  GITHUB_APP_PATHS.setup,
  ...GITHUB_APP_PATHS.oauthCallbacks,
];
