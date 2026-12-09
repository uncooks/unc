import { eq } from "drizzle-orm";
import { users } from "@/server/db/schema";
import { mayProvisionEmail } from "@/server/auth/instance-admin";
import {
  EMAIL_CHANGE_CALLBACK_PATH,
  readVerificationToken,
  VERIFICATION_CALLBACK_PATH,
} from "@/server/email/auth-emails";
import { allowAuthOperation } from "./auth-operation";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

function refusal(path: string, code: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}error=${code}`;
}

/**
 * The redirect that refuses a `/verify-email` link before Better Auth redeems
 * it, or null to let Better Auth handle it.
 *
 * A token that fails its signature or expiry check is left to Better Auth,
 * which answers INVALID_TOKEN/TOKEN_EXPIRED without reading the database, so a
 * forged link learns nothing about which addresses exist. A verified token
 * must name, in `uid`, the account that holds its address now: Better Auth
 * finds the account by email alone, and an address that changed hands would
 * otherwise verify (and sign the link holder into) its new owner. An email
 * change also re-checks what `user.changeEmail` checked at request time, since
 * the target may have been taken or allowlisted since.
 *
 * Refusals go to a fixed path, never the request's `callbackURL`, which Better
 * Auth validates only after this hook.
 */
export async function verifyEmailRefusal(db: AppDbOrTx, token: string): Promise<string | null> {
  const claims = await readVerificationToken(token);
  if (!claims) return null;
  const path = claims.updateTo ? EMAIL_CHANGE_CALLBACK_PATH : VERIFICATION_CALLBACK_PATH;
  const [holder] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.email, claims.email))
    .limit(1);
  if (!holder || !claims.uid || holder.id !== claims.uid) return refusal(path, "INVALID_TOKEN");
  if (!(await allowAuthOperation(db, holder.id, "verify-email")))
    return refusal(path, "INVALID_TOKEN");
  if (!claims.updateTo) return null;

  const [taken] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, claims.updateTo))
    .limit(1);
  if (taken) return refusal(path, "EMAIL_TAKEN");
  return (await mayProvisionEmail(db, claims.updateTo, holder))
    ? null
    : refusal(path, "INSTANCE_ADMIN_EMAIL");
}
