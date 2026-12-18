/**
 * Construct a web URL to view a file blob on GitHub or GitLab.
 *
 * - GitHub:  https://github.com/{owner}/{repo}/blob/{ref}/{path}
 * - GitLab:  https://{host}/{group...}/{repo}/-/blob/{ref}/{path}
 *
 * Strips trailing `.git` from the repo URL, encodes path segments, and
 * returns null on any parse failure.
 */
export function getRepoBlobUrl(opts: {
  /** Null/empty for a repo-less project — there is no blob to link to. */
  repoUrl: string | null | undefined;
  ref: string | null | undefined;
  path: string;
}): string | null {
  const { repoUrl, ref, path } = opts;
  if (!repoUrl || !ref || !path) return null;

  try {
    const url = new URL(repoUrl.replace(/\.git$/i, ""));
    const pathParts = url.pathname.replace(/^\//, "").split("/").filter(Boolean);
    if (pathParts.length < 2) return null;

    // Encode the file path segments individually
    const encodedFilePath = path.split("/").map(encodeURIComponent).join("/");

    const encodedRef = encodeURIComponent(ref);

    if (url.hostname === "github.com") {
      const [owner, repo] = pathParts;
      return `https://github.com/${owner ?? ""}/${repo ?? ""}/blob/${encodedRef}/${encodedFilePath}`;
    }

    // GitLab (gitlab.com or self-hosted): any number of path segments
    const repoPath = pathParts.join("/");
    return `${url.origin}/${repoPath}/-/blob/${encodedRef}/${encodedFilePath}`;
  } catch {
    return null;
  }
}

/**
 * The repository-file link destination for a rendered markdown surface, or
 * `null` when there is nowhere to send the user.
 *
 * Every client renderer (chat transcript, milkdown, the task/todo/role link
 * stacks, the memory preview drawer) forwards the project's `repoUrl` and
 * `defaultBranch` down to the link interceptor, and BOTH are null for a
 * repo-less (collab) project. This is the one place that decides what that
 * means: no repository ⇒ no blob to open ⇒ the click is an inert no-op, never
 * an exception and never a link to a repository that does not exist.
 *
 * `"main"` remains the ref fallback for a repo-BACKED project whose default
 * branch has not loaded yet — but only when there is a repo at all.
 */
export function resolveFileLinkUrl(opts: {
  repoUrl: string | null | undefined;
  defaultBranch: string | null | undefined;
  path: string;
}): string | null {
  if (!opts.repoUrl) return null;
  return getRepoBlobUrl({
    repoUrl: opts.repoUrl,
    ref: opts.defaultBranch ?? "main",
    path: opts.path,
  });
}

/** A failed or refreshing metadata read may still carry the previous task pair. */
export function currentTaskRepository<T>(query: {
  isFetching: boolean;
  isError: boolean;
  data?: { repository: T };
}) {
  return query.isFetching || query.isError ? null : (query.data?.repository ?? null);
}
