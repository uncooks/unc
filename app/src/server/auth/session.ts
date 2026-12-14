import { cache } from "react";
import { headers } from "next/headers";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { users } from "@/server/db/schema";
import { normalizeUiPrefs } from "@/lib/ui-theme";
import { collectNotices } from "@/server/notices/collect";
import { readSessionSnapshot } from "@/server/auth/session-snapshot";

/**
 * Per-request-memoized session lookup for React Server Components.
 *
 * The `(app)` layout and every page under it independently need the session
 * (the layout to gate/redirect, each page for `session.user.id`). Wrapping the
 * better-auth `getSession` call in React's `cache()` collapses those repeated
 * calls within a single navigation render into one auth/DB round-trip. Reads
 * `headers()` itself so the request is the implicit cache key.
 */
export const getSessionCached = cache(async () => {
  return (await getAuth()).api.getSession({ headers: await headers() });
});

/**
 * Per-request-memoized viewer row: profile plus normalized UI preferences.
 *
 * Both layouts need this for the same render — the root stamps `data-theme` /
 * `data-chat-verbose` / `.dark` onto `<html>`, and `(app)` feeds `chatVerbose`
 * to `ChatVerboseSsrProvider` and the profile to `ViewerProvider` — so `cache()`
 * collapses it into one read.
 *
 * Profile fields come from here rather than `session.user`, matching
 * `readSessionSnapshot` on the tRPC side: `users` is the one place `user.update`
 * writes, so reading it directly is what keeps every surface agreeing.
 */
export const getViewerCached = cache(async (userId: string) => {
  const rows = await getDb()
    .select({
      name: users.name,
      email: users.email,
      image: users.image,
      uiPrefs: users.uiPrefs,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const row = rows[0];
  return {
    name: row?.name ?? null,
    email: row?.email ?? null,
    image: row?.image ?? null,
    prefs: normalizeUiPrefs(row?.uiPrefs),
  };
});

/**
 * Per-request-memoized global notices for the shell's bar.
 *
 * Deliberately NOT folded into `getViewerCached`, for three reasons: that one is
 * called from the ROOT layout, which also serves `/login`, `/onboarding`,
 * `/claim` and `/invitations` — a signed-in visitor there would pay for a bar
 * that never renders; its `cache()` key is its argument list, and notices depend
 * on the active org, which it does not take; and its documented null-handling
 * (`name: row?.name ?? null`) is relied on by `(app)/layout.tsx`.
 */
export const getNoticesCached = cache(async (userId: string, sessionId: string) => {
  const db = getDb();
  // The active org cannot come from Better Auth's session payload — it lives on
  // our own `sessions` column. Same read tRPC does; see `readSessionSnapshot`.
  const snapshot = await readSessionSnapshot(db, sessionId);
  const accountId = snapshot?.activeOrganizationId ?? null;
  const notices = await collectNotices({ db, userId, accountId, now: new Date() });
  return { accountId, notices };
});
