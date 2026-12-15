/**
 * Opaque per-tab flags owned by one signed-in viewer.
 *
 * A flag carries no data, only presence, so nothing it holds can describe the
 * viewer's resources to whoever uses the tab next. It lives in `sessionStorage`
 * to survive a reload of the tab that set it, its key names the viewer so
 * another sign-in never reads it, and every session change clears all of them
 * with the rest of the client cache.
 */
const SESSION_FLAG_PREFIX = "unc.sessionFlag:";

function flagStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function flagKey(viewerId: string, name: string): string {
  return `${SESSION_FLAG_PREFIX}${viewerId}:${name}`;
}

export function readSessionFlag(viewerId: string, name: string): boolean {
  try {
    return flagStorage()?.getItem(flagKey(viewerId, name)) === "1";
  } catch {
    return false;
  }
}

export function writeSessionFlag(viewerId: string, name: string, on: boolean): void {
  const storage = flagStorage();
  try {
    if (on) storage?.setItem(flagKey(viewerId, name), "1");
    else storage?.removeItem(flagKey(viewerId, name));
  } catch {
    // Storage full or blocked: the flag lasts only as long as the page.
  }
}

/** Drops every viewer's flags: called on sign-in, sign-up and sign-out. */
export function clearSessionFlags(): void {
  const storage = flagStorage();
  if (!storage) return;
  try {
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
      (key): key is string => key?.startsWith(SESSION_FLAG_PREFIX) === true,
    );
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Blocked storage holds no flags to clear.
  }
}
