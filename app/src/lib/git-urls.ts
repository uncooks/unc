/**
 * Web URLs for a repository's own pages.
 *
 * GitHub and GitLab differ by one segment: GitLab namespaces every repo-scoped
 * page under `/-/` so that a group path can never collide with a route name.
 */

export type WebGitProvider = "github" | "gitlab";

/** Strip the `.git` suffix and any trailing slash a stored repo URL may carry. */
function repoBase(repoUrl: string): string {
  return repoUrl.replace(/\.git$/i, "").replace(/\/$/, "");
}

export function commitUrlFor(provider: WebGitProvider, repoUrl: string, sha: string): string {
  const sep = provider === "gitlab" ? "/-" : "";
  return `${repoBase(repoUrl)}${sep}/commit/${sha}`;
}

/**
 * The branch's file listing.
 *
 * Slashes in the branch name stay literal — both hosts route
 * `tree/unc/slug-454/coordinator` to the branch, and percent-encoding them
 * 404s. Each segment is still encoded for anything else that needs it.
 */
export function branchUrlFor(provider: WebGitProvider, repoUrl: string, branch: string): string {
  const sep = provider === "gitlab" ? "/-" : "";
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  return `${repoBase(repoUrl)}${sep}/tree/${ref}`;
}
