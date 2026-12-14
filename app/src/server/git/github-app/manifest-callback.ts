import { isInstanceAdmin } from "@/server/auth/instance-admin";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { FetchImpl } from "./client";
import { githubAppEnvOverrideActive, readStoredGithubApp } from "./config";
import {
  exchangeGithubAppManifestCode,
  storeGithubAppConversion,
  readManifestState,
} from "./manifest";
import { GITHUB_APP_PATHS } from "./urls";

export type GithubAppManifestCallbackError =
  | "invalid_state"
  | "forbidden"
  | "env_override"
  | "already_configured"
  | "github_exchange_failed";

export interface GithubAppManifestCallbackInput {
  db: AppDbOrTx;
  session: { userId: string; sessionId: string; email: string } | null;
  code: string | null;
  state: string | null;
  fetch?: FetchImpl;
  apiOrigin?: string;
  onVerifiedReturn?: (path: string) => Promise<string>;
}

/**
 * GitHub returns here with a single-use code after the admin confirms the
 * manifest. Every refusal happens before the exchange, so a refused code is
 * never spent. Returns the settings destination with a code-based outcome.
 */
export async function handleGithubAppManifestCallback(
  input: GithubAppManifestCallbackInput,
): Promise<string> {
  const page = (query: string) => `${GITHUB_APP_PATHS.settings}&${query}`;

  const { session } = input;
  const state =
    session && input.state
      ? readManifestState(input.state, { userId: session.userId, sessionId: session.sessionId })
      : null;
  if (!session || !input.code || !state) return page("error=invalid_state");
  const finish = (path: string) => input.onVerifiedReturn?.(path) ?? path;
  const fail = (error: GithubAppManifestCallbackError) => finish(page(`error=${error}`));
  if (!(await isInstanceAdmin(input.db, { id: session.userId, email: session.email }))) {
    return fail("forbidden");
  }
  if (githubAppEnvOverrideActive()) return fail("env_override");
  if (await readStoredGithubApp(input.db)) return fail("already_configured");
  let conversion;
  try {
    conversion = await exchangeGithubAppManifestCode(input.code, {
      fetch: input.fetch,
      apiOrigin: input.apiOrigin,
    });
  } catch (error) {
    console.warn(
      "[github-app] manifest conversion failed:",
      error instanceof Error && error.name === "GithubAppApiError"
        ? error.message
        : "invalid response",
    );
    return fail("github_exchange_failed");
  }
  const stored = await storeGithubAppConversion(
    input.db,
    conversion,
    session.userId,
    new Date(),
    state.public,
  );
  return stored ? finish(page("created=1")) : fail("already_configured");
}
