/**
 * Where a GitHub App's events and permissions are edited — the App's own
 * settings, not the installation page. github.com only, like the rest of the
 * GitHub App integration. Null until the App's slug and owner are known.
 */
export function githubAppPermissionsUrl(app: {
  slug: string | null;
  ownerLogin: string | null;
  ownerType: "User" | "Organization" | null;
}): string | null {
  if (!app.slug || !app.ownerLogin || !app.ownerType) return null;
  const slug = encodeURIComponent(app.slug);
  return app.ownerType === "Organization"
    ? `https://github.com/organizations/${encodeURIComponent(app.ownerLogin)}/settings/apps/${slug}/permissions`
    : `https://github.com/settings/apps/${slug}/permissions`;
}
