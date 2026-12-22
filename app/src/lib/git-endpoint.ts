const CREDENTIALS_REFUSED = "Repository URLs must not contain a username or password";

/**
 * Parse a repository selection, retaining the explicit authority port before
 * URL serialization folds scheme-specific default ports. In particular,
 * HTTP :80 denotes HTTPS on port 80, not HTTPS on its default port.
 */
export function parseGitEndpoint(input: string): { url: URL; port: string | null } {
  // Credentials in the authority are named, so a form can say what to remove.
  if (/^https?:\/\/[^/?#\\\s]*@/i.test(input)) throw new Error(CREDENTIALS_REFUSED);
  const match = /^(https?):\/\/(\[[^\]]+\]|[^\s:/\\?#@]+)(?::([0-9]+))?(?=\/|$)/i.exec(input);
  if (!match || /[\u0000-\u0020\u007f\\?#]/.test(input))
    throw new Error("Expected a credential-free HTTP(S) repository URL");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Could not parse repository URL. Paste a full https:// link.");
  }
  if (url.username || url.password) throw new Error(CREDENTIALS_REFUSED);
  return { url, port: match[3] === undefined ? null : String(Number(match[3])) };
}

/** HTTPS transport preserves parsed authority and path, including a literal @ in the path. */
export function effectiveGitEndpoint(input: string): URL {
  const { url, port } = parseGitEndpoint(input.trim());
  // Changing protocol on the parsed URL alone loses :80. Setting port after
  // changing protocol is safe: parseGitEndpoint already checked the raw port.
  url.protocol = "https:";
  if (port !== null) url.port = port;
  return url;
}

/** Compare a provider PR path after the caller validates both endpoints. */
export function samePullRequestPath(pr: URL, repo: URL, provider: "github" | "gitlab") {
  const path = pr.pathname.match(
    provider === "github" ? /^(.*)\/pull\/\d+\/?$/ : /^(.*)\/-\/merge_requests\/\d+\/?$/,
  )?.[1];
  return (
    pr.origin === repo.origin &&
    path !== undefined &&
    path.toLowerCase() ===
      repo.pathname
        .replace(/\/+$/, "")
        .replace(/\.git$/i, "")
        .toLowerCase()
  );
}
