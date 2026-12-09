/** Filesystem key used by the runtime. Keep in sync with runtime/src/repo.rs. */
export function normalizeRepoName(url: string): string {
  const scheme = url.indexOf("://");
  let name = scheme === -1 ? url : url.slice(scheme + 3);
  const userinfo = name.indexOf("@");
  if (userinfo !== -1) name = name.slice(userinfo + 1);
  if (name.endsWith(".git")) name = name.slice(0, -4);
  let end = name.length;
  while (end > 0 && name[end - 1] === "/") end--;
  return name.slice(0, end).replaceAll("/", "-");
}
