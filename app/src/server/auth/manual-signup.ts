import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { instanceAdminEmails } from "@/server/auth/instance-admin";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import { credentialAccounts, users, onboardingProgress } from "@/server/db/schema";
import { credentialAccountIdentity } from "@/server/auth/credential-provider";
import { emailEnabled } from "@/server/email";
import { enqueueVerificationEmail, verificationUrl } from "@/server/email/auth-emails";
import type { Tx } from "@/server/task-state/tx";

interface ManualSignUpInput {
  email: string;
  password: string;
  handle: string;
  onboarding?: boolean;
}
interface ManualSignUpResult {
  userId: string;
  email: string;
  handle: string;
  verificationRequired: boolean;
}
interface ManualSignUpOptions<T> {
  /** Additional signup writes that must commit or roll back with the account. */
  insideTransaction: (tx: Tx, signup: Readonly<ManualSignUpResult>) => Promise<T>;
}

/**
 * Server-side equivalent of Better Auth's email-password sign-up. Used by the
 * gated sign-up routes (onboarding + invitation accept) since the public
 * `/api/auth/sign-up/email` endpoint is closed via `disableSignUp: true`.
 *
 * Inserts a `users` row and a matching `credential_accounts` row with a
 * password hash compatible with Better Auth's `signInEmail` verifier.
 *
 * Email/handle are lowercased for consistency with Better Auth's adapter.
 * `users.email` is unique at the DB level; collisions throw CONFLICT.
 * `users.name` (handle) is **not** unique at the DB level.
 *
 * With email enabled, the onboarding user starts unverified and its
 * verification email is queued in the same transaction; it cannot sign in
 * until the link is opened. Invitation and claim signups use the address
 * assigned by their respective gates; this is not proof of forge identity.
 */
export async function manualSignUp(db: AppDb, args: ManualSignUpInput): Promise<ManualSignUpResult>;
export async function manualSignUp<T>(
  db: AppDb,
  args: ManualSignUpInput,
  options: ManualSignUpOptions<T>,
): Promise<ManualSignUpResult & { transactionResult: T }>;
export async function manualSignUp<T>(
  db: AppDb,
  args: ManualSignUpInput,
  options?: ManualSignUpOptions<T>,
): Promise<ManualSignUpResult> {
  const email = args.email.trim().toLowerCase();
  const handle = args.handle.trim().toLowerCase();

  // Pre-check email uniqueness for a readable refusal; the unique index
  // on users.email also enforces this at the DB level.
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing[0]) {
    throw new TRPCError({ code: "CONFLICT", message: `An account with ${email} already exists` });
  }

  const userId = crypto.randomUUID();
  const credId = crypto.randomUUID();
  const hashed = await hashPassword(args.password);
  const verificationRequired = args.onboarding === true && emailEnabled();
  const verifyUrl = verificationRequired ? await verificationUrl(email, userId) : null;
  const signup = { userId, email, handle, verificationRequired };

  // users + credential_accounts must land atomically; otherwise a partial
  // failure leaves an unloggable orphan user that blocks the email forever.
  try {
    return await db.transaction(async (tx) => {
      if (args.onboarding) {
        await tx.execute(sql`select pg_advisory_xact_lock(1312, 1)`);
        const existing = await tx.select({ id: users.id }).from(users).limit(1);
        if (existing.length && !e2eFixturesEnabled())
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Sign-up is closed: this server already has users; ask an admin for an invitation",
          });
        if (!existing.length) {
          const allowed = instanceAdminEmails();
          if (allowed.size && !allowed.has(email))
            throw new TRPCError({ code: "FORBIDDEN", message: "onboarding_admin_email" });
        }
      }
      await tx.insert(users).values({
        id: userId,
        name: handle,
        email,
        emailVerified: !verificationRequired,
      });
      await tx.insert(credentialAccounts).values({
        id: credId,
        ...credentialAccountIdentity(userId),
        userId,
        password: hashed,
      });
      if (args.onboarding) {
        const rows = await tx.select({ id: users.id }).from(users).limit(2);
        if (rows.length === 1) await tx.insert(onboardingProgress).values({ userId });
      }
      if (verifyUrl) await enqueueVerificationEmail(tx, { email, url: verifyUrl });
      if (options) {
        const transactionResult = await options.insideTransaction(tx, signup);
        return { ...signup, transactionResult };
      }
      return signup;
    });
  } catch (err) {
    if (err instanceof TRPCError) throw err;
    // Concurrent insert / uniqueness race: re-read and translate.
    const reread = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (reread[0]) {
      throw new TRPCError({ code: "CONFLICT", message: `An account with ${email} already exists` });
    }
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Account creation failed",
      cause: err,
    });
  }
}
