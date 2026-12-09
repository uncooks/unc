/**
 * If the user is signed in but has no active organization, set the first membership
 * as active. Matches what E2E seeding does on the API `request` context — the browser
 * needs its own session cookie updated after UI sign-in.
 */
export async function ensureDefaultActiveOrganization(): Promise<void> {
  const origin =
    typeof globalThis !== "undefined" && "location" in globalThis
      ? (globalThis as { location?: { origin?: string } }).location?.origin
      : undefined;
  if (!origin) {
    return;
  }
  await fetch(`${origin}/api/account/ensure-active`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
  });
}
