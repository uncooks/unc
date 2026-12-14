import { forgeE2eAppFetch } from "@/server/e2e/forge-network";
import { z } from "zod";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { forgeOAuthEndpoints } from "@/server/auth/forge-oauth-endpoints";
import type { GithubAppCoverageEntry } from "@/server/db/json-types";
import { publicFetch } from "@/server/network/public-fetch";
import { getForgeTokenMinter, type ForgeTokenMinter } from "../forge-token-minter";
import { GithubAppApiError, githubAppFetchOptions, parseNextLink, type FetchImpl } from "./client";

/** The only permission a repository-list token carries. */
export const COVERAGE_TOKEN_PERMISSIONS: Readonly<Record<string, "read">> = Object.freeze({
  metadata: "read",
});
/** Whole-operation budget for one verification or one sync. */
export const GITHUB_OPERATION_DEADLINE_MS = 90_000;

/** GitHub rejected the user's token (401): the link needs to be reconnected. */
export class GithubUserTokenRejectedError extends Error {
  constructor() {
    super("GitHub rejected the linked user token");
    this.name = "GithubUserTokenRejectedError";
  }
}

/** Fixed messages only. Tokens, URLs and response bodies stay out. */
export class GithubOperationFailedError extends Error {
  constructor(
    readonly operation: string,
    readonly reason: "deadline" | "http" | "invalid_response" | "request_failed",
    readonly status: number | null = null,
  ) {
    super(`GitHub ${operation} failed: ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "GithubOperationFailedError";
  }
}

export interface GithubInstallationsDeps {
  minter?: ForgeTokenMinter;
  /** User- and installation-token requests. Defaults to `publicFetch` with forge limits. */
  fetch?: FetchImpl;
  apiOrigin?: string;
  /** Aborts the whole operation; defaults to `GITHUB_OPERATION_DEADLINE_MS`. */
  signal?: AbortSignal;
}

export function githubOperationSignal(deadlineMs = GITHUB_OPERATION_DEADLINE_MS): AbortSignal {
  return AbortSignal.timeout(deadlineMs);
}

function apiOrigin(deps: GithubInstallationsDeps): string {
  return deps.apiOrigin ?? new URL(forgeOAuthEndpoints("github").userUrl).origin;
}

function defaultFetch(input: string, init: RequestInit): Promise<Response> {
  return forgeE2eAppFetch(input, init) ?? publicFetch(input, init, githubAppFetchOptions(input));
}

/** Every page of a token-authenticated GitHub list. Next links must stay on the API origin. */
async function paginate<T>(input: {
  operation: string;
  token: string;
  firstPath: string;
  parsePage: (json: JsonValue) => T[];
  deps: GithubInstallationsDeps;
  signal: AbortSignal;
  onUnauthorized?: () => Error;
}): Promise<T[]> {
  const origin = apiOrigin(input.deps);
  const fetchImpl = input.deps.fetch ?? defaultFetch;
  const items: T[] = [];
  let url: string | null = `${origin}${input.firstPath}`;
  while (url) {
    input.signal.throwIfAborted();
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${input.token}`,
          "x-github-api-version": "2022-11-28",
        },
        signal: input.signal,
        redirect: "error",
      });
      text = await response.text();
    } catch {
      throw new GithubOperationFailedError(
        input.operation,
        input.signal.aborted ? "deadline" : "request_failed",
      );
    }
    if (response.status === 401 && input.onUnauthorized) throw input.onUnauthorized();
    if (!response.ok) {
      throw new GithubOperationFailedError(input.operation, "http", response.status);
    }
    try {
      items.push(...input.parsePage(jsonValueSchema.parse(JSON.parse(text))));
    } catch {
      throw new GithubOperationFailedError(input.operation, "invalid_response");
    }
    const next = parseNextLink(response.headers.get("link"));
    if (next !== null && new URL(next).origin !== origin) {
      throw new GithubOperationFailedError(input.operation, "invalid_response");
    }
    url = next;
  }
  return items;
}

const userInstallationSchema = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: z.string().min(1), type: z.enum(["User", "Organization"]) }),
});

/** Fresh user-visible installations, including every page and account metadata. */
export async function listUserInstallations(userToken: string, deps: GithubInstallationsDeps = {}) {
  return paginate({
    operation: "user installations",
    token: userToken,
    firstPath: "/user/installations?per_page=100",
    parsePage: (json) =>
      z.object({ installations: z.array(userInstallationSchema) }).parse(json).installations,
    deps,
    signal: deps.signal ?? githubOperationSignal(),
    onUnauthorized: () => new GithubUserTokenRejectedError(),
  });
}

/** Ids of every installation the user's token can reach. */
export async function listUserInstallationIds(
  userToken: string,
  deps: GithubInstallationsDeps = {},
): Promise<Set<number>> {
  const ids = await paginate({
    operation: "user installations",
    token: userToken,
    firstPath: "/user/installations?per_page=100",
    parsePage: (json) =>
      z
        .object({ installations: z.array(z.object({ id: z.number().int().positive() })) })
        .parse(json)
        .installations.map((i) => i.id),
    deps,
    signal: deps.signal ?? githubOperationSignal(),
    onUnauthorized: () => new GithubUserTokenRejectedError(),
  });
  return new Set(ids);
}

/** `GET /app/installations/{id}` with the App JWT. Null means GitHub answered 404. */
export async function getGithubInstallation(installationId: number, deps: GithubInstallationsDeps) {
  const signal = deps.signal ?? githubOperationSignal();
  try {
    return await (deps.minter ?? getForgeTokenMinter()).getInstallation(installationId, signal);
  } catch (error) {
    if (error instanceof GithubAppApiError) {
      throw new GithubOperationFailedError("installation lookup", "http", error.status);
    }
    if (error instanceof GithubOperationFailedError) throw error;
    throw new GithubOperationFailedError(
      "installation lookup",
      signal.aborted ? "deadline" : "request_failed",
    );
  }
}

const repositoriesPageSchema = z.object({
  repositories: z.array(
    z.object({
      id: z.number().int().positive(),
      full_name: z.string().min(1),
    }),
  ),
});

/**
 * The installation's complete repository list. This is the only place a token
 * for repository listing is minted, and it carries `COVERAGE_TOKEN_PERMISSIONS` only.
 */
async function listInstallationRepositoryObjects(
  installationId: number,
  deps: GithubInstallationsDeps = {},
) {
  const signal = deps.signal ?? githubOperationSignal();
  let token: string;
  try {
    token = (
      await (deps.minter ?? getForgeTokenMinter()).mintInstallationToken(
        installationId,
        { permissions: COVERAGE_TOKEN_PERMISSIONS },
        signal,
      )
    ).token;
  } catch (error) {
    throw new GithubOperationFailedError(
      "installation token",
      error instanceof GithubAppApiError ? "http" : signal.aborted ? "deadline" : "request_failed",
      error instanceof GithubAppApiError ? error.status : null,
    );
  }
  const repositories = await paginate({
    operation: "installation repositories",
    token,
    firstPath: "/installation/repositories?per_page=100",
    parsePage: (json) => repositoriesPageSchema.parse(json).repositories,
    deps,
    signal,
  });
  return repositories;
}

/** Deduplicated by repoId and sorted by fullName. */
export function normalizeCoverage(
  entries: readonly Omit<GithubAppCoverageEntry, "key">[],
): GithubAppCoverageEntry[] {
  const byId = new Map<string, GithubAppCoverageEntry>();
  for (const entry of entries)
    byId.set(entry.repoId, { ...entry, key: entry.fullName.toLowerCase() });
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...byId.values()].sort(
    (a, b) => order(a.fullName, b.fullName) || order(a.repoId, b.repoId),
  );
}

export async function listInstallationRepositories(
  installationId: number,
  deps: GithubInstallationsDeps = {},
): Promise<GithubAppCoverageEntry[]> {
  return normalizeCoverage(
    (await listInstallationRepositoryObjects(installationId, deps)).map((repo) => ({
      repoId: String(repo.id),
      fullName: repo.full_name,
    })),
  );
}
