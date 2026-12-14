import { TRPCError } from "@trpc/server";
import { asc, eq, sql } from "drizzle-orm";
import { users } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * Instance admin: the operator-level role above account roles. When
 * `UNC_INSTANCE_ADMIN_EMAILS` lists any address, exactly those users (email
 * compared case-insensitively) are instance admins. Otherwise the oldest user,
 * the onboarding first user, is.
 */
export interface InstanceAdminCandidate {
  id: string;
  email: string;
}

/** Lowercased, trimmed, empty entries dropped. */
export function instanceAdminEmails(
  raw: string | undefined = process.env.UNC_INSTANCE_ADMIN_EMAILS,
): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0),
  );
}

export async function isInstanceAdmin(
  db: AppDbOrTx,
  user: InstanceAdminCandidate,
): Promise<boolean> {
  const emails = instanceAdminEmails();
  if (emails.size > 0) return emails.has(user.email.trim().toLowerCase());
  const [oldest] = await db
    .select({ id: users.id })
    .from(users)
    .orderBy(asc(users.createdAt), asc(users.id))
    .limit(1);
  return oldest?.id === user.id;
}

export async function assertInstanceAdmin(
  db: AppDbOrTx,
  user: InstanceAdminCandidate,
): Promise<void> {
  if (!(await isInstanceAdmin(db, user))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Instance admin required" });
  }
}

export const INSTANCE_ADMIN_EMAIL_REFUSAL = "instance_admin_email";

/**
 * The allowlist names identities, so only an instance admin may create a user
 * carrying one of its addresses. Account admins and Slack claims could
 * otherwise mint an instance admin with a password of their choosing. An
 * address that already belongs to a user is not a new identity, so inviting an
 * existing instance admin to an account stays allowed. `actor` is the human
 * responsible for the creation (creator or inviter); null refuses.
 */
export async function mayProvisionEmail(
  db: AppDbOrTx,
  email: string,
  actor: InstanceAdminCandidate | null,
): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!instanceAdminEmails().has(normalized)) return true;
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(sql`lower(${users.email})`, normalized))
    .limit(1);
  return existing !== undefined || (actor !== null && (await isInstanceAdmin(db, actor)));
}

export async function assertMayProvisionEmail(
  db: AppDbOrTx,
  email: string,
  actor: InstanceAdminCandidate | null,
): Promise<void> {
  if (!(await mayProvisionEmail(db, email, actor))) {
    throw new TRPCError({ code: "FORBIDDEN", message: INSTANCE_ADMIN_EMAIL_REFUSAL });
  }
}
