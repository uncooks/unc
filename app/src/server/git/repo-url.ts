import { effectiveGitEndpoint, parseGitEndpoint } from "@/lib/git-endpoint";
import { z } from "zod";
import { GitProviderError } from "@/server/git/errors";
import { gitTransportTokenBinding, normalizeGitHubRepoUrl } from "@/lib/sealed-secret";

export type ParsedGitHubRepo = Readonly<{
  owner: string;
  repo: string;
}>;

export type ParsedGitLabRepo = Readonly<{
  /** e.g. `https://gitlab.example.com/api/v4` */
  apiBase: string;
  /** Unencoded path like `group/subgroup/repo` */
  projectPath: string;
}>;

function stripGitSuffix(path: string): string {
  return path.replace(/\.git$/i, "");
}

function forgeProjectPath(url: URL): string {
  return stripGitSuffix(url.pathname.replace(/^\/+|\/+$/g, ""));
}

const WEB_ORIGIN_HINT =
  "Use an https:// repository URL (copy from the browser). SSH (git@…) and git:// URLs are not supported.";

/** HTTP(S) only so `URL.origin` is real; `git://` and other schemes yield origin \"null\" and break API base URLs. */
function requireHttpOrHttpsRepoUrl(u: URL): void {
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new GitProviderError(WEB_ORIGIN_HINT);
  }
  if (u.origin === "null" || !u.hostname) {
    throw new GitProviderError(WEB_ORIGIN_HINT);
  }
}

/** Persisted PR URLs bind instance-local provider ids to their repository. */
export function pullRequestBelongsToRepository(
  prUrl: string | null,
  repoUrl: string,
  provider: "github" | "gitlab",
): boolean {
  if (!prUrl) return false;
  try {
    const pr = new URL(normalizeGitHubRepoUrl(prUrl));
    const repo = new URL(normalizeGitHubRepoUrl(repoUrl));
    requireHttpOrHttpsRepoUrl(pr);
    requireHttpOrHttpsRepoUrl(repo);
    const path = pr.pathname.match(
      provider === "github" ? /^(.*)\/pull\/\d+\/?$/ : /^(.*)\/-\/merge_requests\/\d+\/?$/,
    )?.[1];
    return (
      pr.origin === repo.origin &&
      path !== undefined &&
      path.toLowerCase() === stripGitSuffix(repo.pathname.replace(/\/+$/, "")).toLowerCase()
    );
  } catch {
    return false;
  }
}

const DOT_SEGMENT_HINT =
  "Repository URL path must not contain . or .. segments, encoded separators or control characters.";

/**
 * Refuses a repository URL whose raw path the WHATWG parser would rewrite:
 * `.`/`..` segments, literal or percent-encoded, encoded `/` or `\\`, a
 * backslash, and whitespace or control characters (the parser drops tabs and
 * newlines, so `.\t.` becomes `..`). Every consumer then sees the same path.
 */
export function assertCanonicalRepoPath(repoUrl: string): void {
  if (/[\u0000-\u0020\u007f\\]/.test(repoUrl)) throw new GitProviderError(DOT_SEGMENT_HINT);
  const path = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(repoUrl)?.[1] ?? "";
  for (const segment of path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new GitProviderError(DOT_SEGMENT_HINT);
    }
    if (decoded === "." || decoded === ".." || /[\u0000-\u001f\u007f/\\]/.test(decoded))
      throw new GitProviderError(DOT_SEGMENT_HINT);
  }
}

/**
 * The one stored and dispatched form of a repository URL: trimmed, path
 * checked by {@link assertCanonicalRepoPath}, then serialized by the WHATWG
 * parser, which lowercases the host, drops a default port (`:443` on https)
 * and compresses IPv6 literals. Coverage SQL reads this string directly.
 */
export function canonicalRepoUrl(repoUrl: string): string {
  const raw = repoUrl.trim();
  assertCanonicalRepoPath(raw);
  try {
    const { url, port } = parseGitEndpoint(raw);
    // Keep an explicit HTTP :80 in the logical selection so the effective
    // HTTPS endpoint remains distinguishable from the omitted-port selection.
    if (url.protocol === "http:" && port === "80")
      return `http://${url.hostname}:80${url.pathname}`;
    return normalizeGitHubRepoUrl(url.href);
  } catch (error) {
    throw new GitProviderError((error as Error).message);
  }
}

/** Parse the exact TLS route used for Git transport and provider proof. */
export function effectiveGitRepoUrl(repoUrl: string): string {
  const raw = repoUrl.trim();
  assertCanonicalRepoPath(raw);
  try {
    return effectiveGitEndpoint(raw).href;
  } catch (error) {
    throw new GitProviderError((error as Error).message);
  }
}

/** A provider probe must address the whole clone path, not a parsed prefix. */
export function assertGitTransportProvider(repoUrl: string, provider: "github" | "gitlab"): void {
  const url = new URL(repoUrl);
  const parts = forgeProjectPath(url).split("/");
  if (
    url.protocol !== "https:" ||
    inferGitProvider(repoUrl) !== provider ||
    url.pathname.startsWith("//") ||
    url.pathname.endsWith("//") ||
    parts.length < 2 ||
    parts.some((part) => !part || part.includes("%")) ||
    (provider === "github" && (url.port || parts.length !== 2))
  )
    throw new GitProviderError("Repository HTTPS endpoint cannot be verified");
}

/**
 * Repository identity of a URL: canonical host plus path without trailing `/`
 * or `.git`, case-folded on GitHub. Project URLs and forge-reported web URLs
 * (`web_url`/`html_url`) name one repository with different spellings.
 */
export function repositoryIdentityKey(url: string, provider: "github" | "gitlab"): string | null {
  try {
    const parsed = new URL(normalizeGitHubRepoUrl(effectiveGitRepoUrl(canonicalRepoUrl(url))));
    const path = stripGitSuffix(parsed.pathname.replace(/\/+$/, ""));
    return `${parsed.host}${provider === "github" ? path.toLowerCase() : path}`;
  } catch {
    return null;
  }
}

/** Both URLs name the same repository. An unparseable URL matches nothing. */
export function sameRepositoryUrl(a: string, b: string, provider: "github" | "gitlab"): boolean {
  const key = repositoryIdentityKey(a, provider);
  return key !== null && key === repositoryIdentityKey(b, provider);
}

/** A user-supplied repository URL, stored in its {@link canonicalRepoUrl} form. */
export const repoUrlInputSchema = z
  .string()
  .max(4096)
  .transform((value, ctx) => {
    try {
      return canonicalRepoUrl(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });

/**
 * Parse `https://github.com/owner/repo` (optional `.git`, optional `www.`).
 * Enterprise hosts are not supported in v1.
 */
export function parseGitHubRepoUrl(repoUrl: string): ParsedGitHubRepo {
  assertCanonicalRepoPath(repoUrl);
  let u: URL;
  try {
    u = new URL(repoUrl);
  } catch {
    throw new GitProviderError("Could not parse repository URL. Paste a full https:// link.");
  }
  requireHttpOrHttpsRepoUrl(u);
  const host = u.hostname.replace(/^www\./i, "").toLowerCase();
  if (host !== "github.com") {
    throw new GitProviderError("GitHub provider requires a github.com repo URL");
  }
  const segments = forgeProjectPath(u)
    .split("/")
    .filter((s) => s.length > 0);
  if (segments.length < 2) {
    throw new GitProviderError("GitHub repo URL must include owner and repository");
  }
  const owner = segments[0];
  const repo = segments[1];
  if (!owner || !repo) {
    throw new GitProviderError("GitHub repo URL must include owner and repository");
  }
  return { owner, repo };
}

/**
 * The provider a repo URL implies. github.com is the only GitHub host we
 * support, so anything else that parses as a project path is GitLab
 * (gitlab.com or self-hosted) — the same rule `probeProjectRepository` applies
 * when a project is created. Purely syntactic: no network, no token.
 *
 * Provider is therefore never a user choice. A stored value that disagreed
 * with the URL would send every API call to the wrong host.
 */
export function inferGitProvider(repoUrl: string): "github" | "gitlab" {
  // Each parser throws its own GitProviderError when the URL isn't a usable
  // project path on its host, e.g. a github.com owner page without a repository.
  if (isGitHubHost(repoUrl)) {
    parseGitHubRepoUrl(repoUrl);
    return "github";
  }
  parseGitLabRepoUrl(repoUrl);
  return "gitlab";
}

function isGitHubHost(repoUrl: string): boolean {
  try {
    return new URL(repoUrl).hostname.replace(/^www\./i, "").toLowerCase() === "github.com";
  } catch {
    return false;
  }
}

/**
 * Parse GitLab project URL; API calls use `apiBase` and URL-encoded `projectPath`.
 * Supports gitlab.com and self-hosted (`origin` + `/api/v4`).
 */
export function parseGitLabRepoUrl(repoUrl: string): ParsedGitLabRepo {
  assertCanonicalRepoPath(repoUrl);
  let u: URL;
  try {
    u = new URL(repoUrl);
  } catch {
    throw new GitProviderError("Could not parse repository URL. Paste a full https:// link.");
  }
  requireHttpOrHttpsRepoUrl(u);
  const path = forgeProjectPath(u);
  if (!path) {
    throw new GitProviderError("GitLab repo URL must include a project path");
  }
  const apiBase = `${u.origin}/api/v4`;
  return { apiBase, projectPath: path };
}

// GitLab::PathRegex::PROJECT_WILDCARD_ROUTES (lib/gitlab/path_regex.rb).
// Match complete routes only after a possible namespace/project pair.
// The segment grammar already excludes the modern /-/ separator.
const GITLAB_PROJECT_ROUTE =
  /(?:^|\/)(?:badges|blame|blob|builds|commits|create|create_dir|edit|environments\/folders|files|find_file|gitlab-lfs\/objects|info\/lfs\/objects|new|preview|raw|refs|tree|update|wikis)(?:\/|$)/i;

/**
 * Storage syntax check only. Non-reserved GitLab aliases like issues/123 can
 * also name nested projects; callers need forge or historical clone evidence.
 */
export function repositoryCoordinates(input: string) {
  // WHATWG accepts missing or extra scheme slashes and can erase traversal
  // before the raw path check sees a recognizable authority.
  const raw = input.trim();
  const invalid = "Expected a credential-free repository clone URL";
  if (!/^https?:\/\/[^/\\?#@\s]+\//i.test(raw) || /[?#@]/.test(raw))
    throw new GitProviderError(invalid);
  const repoUrl = canonicalRepoUrl(raw);
  const url = new URL(repoUrl);
  const gitProvider = inferGitProvider(repoUrl);
  // Reserve case variants together on both forges, even without an immutable ID.
  // Keep the original path for transport and legacy identity comparisons.
  const repoUrlKey = repositoryIdentityKey(repoUrl, gitProvider)?.toLowerCase();
  const segments = stripGitSuffix(url.pathname.slice(1).replace(/\/$/, "")).split("/");
  if (
    !repoUrlKey ||
    repoUrl.length > 4096 ||
    segments.length < 2 ||
    segments.some((part, index) => {
      if (gitProvider === "github" && index === 1)
        return !/^[a-zA-Z0-9_.-]+$/.test(part) || part === "." || part === "..";
      return (
        !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) || part.endsWith(".") || /\.git$/i.test(part)
      );
    }) ||
    (gitProvider === "github" && (url.origin !== "https://github.com" || segments.length !== 2)) ||
    (gitProvider === "gitlab" && GITLAB_PROJECT_ROUTE.test(segments.slice(2).join("/")))
  )
    throw new GitProviderError(invalid);
  return { repoUrl, repoUrlKey, gitProvider, origin: gitTransportTokenBinding(repoUrl).target };
}
