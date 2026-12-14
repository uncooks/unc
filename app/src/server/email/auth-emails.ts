import { createEmailVerificationToken } from "better-auth/api";
import { jwtVerify } from "jose";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { enqueueEmail } from "./outbox";
import { emailChangeVerificationEmail, passwordResetEmail, verificationEmail } from "./templates";

export const EMAIL_VERIFICATION_TTL_SECONDS = 24 * 60 * 60;
/** Better Auth's default `resetPasswordTokenExpiresIn`. */
export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;
/** Where a verified link lands; `/login` forwards a session to onboarding or home. */
export const VERIFICATION_CALLBACK_PATH = "/login";

/** Account settings → Profile, which reports an email change's outcome. */
export const EMAIL_CHANGE_SETTINGS_PATH = "/home?settings=account-email";
/** Where an email-change link lands; `/email-change` forwards to the settings path, through sign-in when needed. */
export const EMAIL_CHANGE_CALLBACK_PATH = "/email-change";

/**
 * Better Auth keys a verification link by email alone. Email addresses change
 * hands once users can change theirs, so every link also carries `uid`, the
 * immutable id of the account it was issued for, and the `/verify-email` guard
 * refuses a link whose address now belongs to anyone else.
 */
const verificationClaims = z.object({
  email: z.string(),
  updateTo: z.string().optional(),
  requestType: z.string().optional(),
  uid: z.string().optional(),
});
export type VerificationClaims = z.infer<typeof verificationClaims>;

function signVerificationToken(claims: VerificationClaims & { uid: string }): Promise<string> {
  return createEmailVerificationToken(
    serverEnv().BETTER_AUTH_SECRET,
    claims.email,
    claims.updateTo,
    EMAIL_VERIFICATION_TTL_SECONDS,
    {
      uid: claims.uid,
      ...(claims.requestType ? { requestType: claims.requestType } : {}),
    },
  );
}

/** Signature- and expiry-checked claims, or null for a forged, expired or malformed token. */
export async function readVerificationToken(token: string): Promise<VerificationClaims | null> {
  try {
    const { payload } = await jwtVerify(
      token,
      new TextEncoder().encode(serverEnv().BETTER_AUTH_SECRET),
      { algorithms: ["HS256"] },
    );
    const parsed = verificationClaims.safeParse(payload);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Same URL Better Auth's own `sendVerificationEmail` builds, bound to `userId`. */
export async function verificationUrl(
  email: string,
  userId: string,
  callbackPath: string = VERIFICATION_CALLBACK_PATH,
): Promise<string> {
  const token = await signVerificationToken({ email: email.toLowerCase(), uid: userId });
  return `${serverEnv().UNC_PUBLIC_URL}/api/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent(callbackPath)}`;
}

/**
 * Better Auth's `sendVerificationEmail` callback: re-sign its email-keyed token
 * with the account id and queue the matching message. For an email change the
 * callback's user is the initiating session user, with `email` set to the new
 * address the link is sent to.
 */
export async function enqueueBetterAuthVerificationEmail(
  db: AppDbOrTx,
  input: { user: { id: string; email: string }; url: string; token: string },
): Promise<void> {
  const claims = await readVerificationToken(input.token);
  if (!claims) throw new Error("Better Auth issued an unreadable verification token");
  const token = await signVerificationToken({ ...claims, uid: input.user.id });
  const url = new URL(input.url);
  url.searchParams.set("token", token);
  if (claims.updateTo) {
    await enqueueEmailChangeVerificationEmail(db, {
      email: claims.updateTo,
      url: url.toString(),
    });
    return;
  }
  await enqueueVerificationEmail(db, { email: input.user.email, url: url.toString() });
}

async function enqueueEmailChangeVerificationEmail(
  db: AppDbOrTx,
  input: { email: string; url: string },
): Promise<void> {
  const message = emailChangeVerificationEmail(input);
  await enqueueEmail(db, {
    ...message,
    to: input.email,
    expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_SECONDS * 1000),
  });
}

export async function enqueueVerificationEmail(
  db: AppDbOrTx,
  input: { email: string; url: string },
): Promise<void> {
  const message = verificationEmail(input);
  await enqueueEmail(db, {
    ...message,
    to: input.email,
    expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_SECONDS * 1000),
  });
}

export async function enqueuePasswordResetEmail(
  db: AppDbOrTx,
  input: { email: string; token: string },
): Promise<void> {
  const message = passwordResetEmail(input);
  await enqueueEmail(db, {
    ...message,
    to: input.email,
    expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_SECONDS * 1000),
  });
}
