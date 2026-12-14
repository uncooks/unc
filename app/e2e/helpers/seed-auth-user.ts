/**
 * Seeds a user + org for Playwright via the gated `/api/account/sign-up` route
 * and `/api/account/bootstrap`.
 *
 * Public Better Auth sign-up is closed (`disableSignUp: true`); the gated
 * onboarding route is the canonical first-user creation path. Under
 * `E2E_DB=pglite|postgres` that route bypasses its first-user gate so every
 * spec sharing the one e2e server database can seed its own user.
 */
import type { APIRequestContext } from "@playwright/test";
import { z } from "zod";
import { resolveBaseURL } from "../harness/server-identity";
import { createTrpcClient } from "./trpc-client";

/**
 * The e2e server lists exactly this address in `UNC_INSTANCE_ADMIN_EMAILS`, so
 * instance-admin specs do not depend on which spec seeded the oldest user.
 */
export const E2E_INSTANCE_ADMIN_EMAIL = "instance-admin@e2e.example.com";

export interface SeedUserResult {
  email: string;
  handle: string;
  password: string;
  organizationHandle: string;
  organizationId: string;
}

function e2eOriginHeader(): Record<string, string> {
  // The run's actual base URL: Better Auth trusts only `UNC_PUBLIC_URL`, which
  // the harness pins to it. The former hardcoded fallback pointed at the dev
  // server's port and survived only because runners exported the variable.
  return { Origin: resolveBaseURL() };
}

/**
 * The e2e server sends email through the `log` backend, so onboarding signup
 * ends at a verification email. Opening its link verifies the address and
 * stores the session cookie on `request`.
 */
export async function openVerificationLink(
  request: APIRequestContext,
  email: string,
): Promise<void> {
  const url = await readVerificationLink(email);
  const verify = await request.get(url, { headers: e2eOriginHeader(), maxRedirects: 0 });
  if (verify.status() !== 302 || verify.headers().location?.includes("error="))
    throw new Error(
      `verify-email failed: ${String(verify.status())} ${verify.headers().location ?? ""}`,
    );
}

/** The newest verification link emailed to `email`. */
export async function readVerificationLink(email: string): Promise<string> {
  const sent = await createTrpcClient(resolveBaseURL()).e2e.sentEmails.query({
    to: email,
    tag: "email-verification",
  });
  const url = /^Verify email: (\S+)$/m.exec(sent.at(-1)?.text ?? "")?.[1];
  if (!url) throw new Error(`no verification email for ${email}`);
  return url;
}

/** Read the token from the recipient's latest invitation email. */
export async function readInvitationToken(email: string): Promise<string> {
  const sent = await createTrpcClient(resolveBaseURL()).e2e.sentEmails.query({
    to: email,
    tag: "invitation",
  });
  const url = /^Accept invitation: (\S+)$/m.exec(sent.at(-1)?.text ?? "")?.[1];
  if (!url) throw new Error(`no invitation email for ${email}`);
  const token = /^\/invitations\/([^/]+)$/.exec(new URL(url).pathname)?.[1];
  if (!token) throw new Error("invalid invitation link");
  return token;
}

export async function seedAuthUserAndOrg(
  request: APIRequestContext,
  opts: {
    email: string;
    password: string;
    handle: string;
    organizationHandle: string;
  },
): Promise<SeedUserResult> {
  const jsonHeaders = { "content-type": "application/json", ...e2eOriginHeader() };
  const signUp = await request.post("/api/account/sign-up", {
    headers: jsonHeaders,
    data: JSON.stringify({
      email: opts.email,
      password: opts.password,
      handle: opts.handle,
    }),
  });
  if (!signUp.ok()) {
    throw new Error(`sign-up failed: ${String(signUp.status())} ${await signUp.text()}`);
  }
  const signUpJson = z
    .object({ verificationRequired: z.boolean().optional() })
    .parse(await signUp.json());
  if (signUpJson.verificationRequired) await openVerificationLink(request, opts.email);

  const boot = await request.post("/api/account/bootstrap", {
    headers: jsonHeaders,
    data: JSON.stringify({ slug: opts.organizationHandle }),
  });
  if (!boot.ok()) {
    throw new Error(`account/bootstrap failed: ${String(boot.status())} ${await boot.text()}`);
  }
  const bootJson = z.object({ organizationId: z.string().min(1) }).parse(await boot.json());
  const organizationId = bootJson.organizationId;
  if (!organizationId) {
    throw new Error(`Unexpected account/bootstrap payload: ${JSON.stringify(bootJson)}`);
  }

  return {
    email: opts.email,
    handle: opts.handle,
    password: opts.password,
    organizationHandle: opts.organizationHandle,
    organizationId,
  };
}
