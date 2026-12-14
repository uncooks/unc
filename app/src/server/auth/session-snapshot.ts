import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { sessions, users } from "@/server/db/schema";

/** The session-scoped state tRPC reads straight from the DB rather than from
 *  Better Auth's session payload. */
export interface SessionSnapshot {
  activeOrganizationId: string | null;
  name: string;
  email: string;
  image: string | null;
}

/**
 * Read the authoritative session + profile state for one session row.
 *
 * Neither half comes from Better Auth's session payload. `activeOrganizationId`
 * lives on our own `sessions` column, written directly by
 * `api/account/{bootstrap,ensure-active}`. The profile fields are written
 * directly by the `user.update` procedure. Both bypass Better Auth entirely, so
 * `users` is the single source of truth and this reads it.
 *
 * With no `session.cookieCache` configured, Better Auth's own payload happens to
 * be current too — it re-reads the row on every call. This does not depend on
 * that: `name` becomes the user's wire handle in `task-orchestration`, which
 * persists it into task messages and Slack text, so it must not be one config
 * change away from going stale.
 *
 * One joined read, so making the profile authoritative costs no extra
 * round-trip over the `activeOrganizationId` lookup it replaces.
 */
export async function readSessionSnapshot(
  db: AppDb,
  sessionId: string,
): Promise<SessionSnapshot | null> {
  const rows = await db
    .select({
      activeOrganizationId: sessions.activeOrganizationId,
      name: users.name,
      email: users.email,
      image: users.image,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, sessionId))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const orgId = row.activeOrganizationId;
  return {
    activeOrganizationId: typeof orgId === "string" && orgId.length > 0 ? orgId : null,
    name: row.name,
    email: row.email,
    image: row.image ?? null,
  };
}
