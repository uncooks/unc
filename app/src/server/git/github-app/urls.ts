import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { GITHUB_APP_PATHS } from "./paths";

export { GITHUB_APP_PATHS };

/** github.com only. GitHub Enterprise Server is not supported. */
export const GITHUB_WEB_ORIGIN = "https://github.com";
export const GITHUB_API_ORIGIN = "https://api.github.com";

export interface GithubAppUrls {
  origin: string;
  settings: string;
  manifestCallback: string;
  webhook: string;
  setup: string;
  oauthCallbacks: string[];
}

export function githubAppUrls(origin: string = resolvePublicOrigin()): GithubAppUrls {
  return {
    origin,
    settings: `${origin}${GITHUB_APP_PATHS.settings}`,
    manifestCallback: `${origin}${GITHUB_APP_PATHS.manifestCallback}`,
    webhook: `${origin}${GITHUB_APP_PATHS.webhook}`,
    setup: `${origin}${GITHUB_APP_PATHS.setup}`,
    oauthCallbacks: GITHUB_APP_PATHS.oauthCallbacks.map((path) => `${origin}${path}`),
  };
}
