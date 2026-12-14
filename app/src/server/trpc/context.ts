import { getAuth, type AppAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { readSessionSnapshot } from "@/server/auth/session-snapshot";
import type { SessionPayload, TRPCContext } from "@/server/trpc/init";

type RawSession = NonNullable<Awaited<ReturnType<AppAuth["api"]["getSession"]>>>;

async function toSessionPayload(raw: RawSession): Promise<SessionPayload | null> {
  const db = getDb();
  // Session row deleted between Better Auth validating the token and this read
  // — treat as signed out rather than serving a context with a dead session.
  const snapshot = await readSessionSnapshot(db, raw.session.id);
  if (!snapshot) return null;
  const { activeOrganizationId, name, email, image } = snapshot;
  return {
    session: {
      id: raw.session.id,
      userId: raw.session.userId,
      expiresAt: raw.session.expiresAt,
      token: raw.session.token,
      createdAt: raw.session.createdAt,
      updatedAt: raw.session.updatedAt,
      ipAddress: raw.session.ipAddress,
      userAgent: raw.session.userAgent,
      activeOrganizationId,
    },
    user: {
      id: raw.user.id,
      // Profile fields come from the `users` row, not Better Auth's payload —
      // `user.update` writes that row directly. See `readSessionSnapshot`.
      name,
      email,
      image,
      emailVerified: raw.user.emailVerified,
      createdAt: raw.user.createdAt,
      updatedAt: raw.user.updatedAt,
    },
  };
}

export async function createTRPCContext(headers: Headers): Promise<TRPCContext> {
  await ensureE2ePgliteBeforeDb();
  const raw = await (await getAuth()).api.getSession({ headers });
  const db = getDb();
  return {
    db,
    requestHeaders: headers,
    session: raw ? await toSessionPayload(raw) : null,
  };
}
