import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { publicHttpResponse, reportPublicFailure } from "@/server/public-error";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { count } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { slugFieldSchema } from "@/lib/slug-regex";
import { getAuth } from "@/server/auth/auth";
import { forwardSetCookie } from "@/server/auth/forward-cookies";
import { manualSignUp } from "@/server/auth/manual-signup";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { users } from "@/server/db/schema";

/**
 * Onboarding sign-up. Allowed only when the database has zero users
 * (the very first user of the install). Public open signup is closed
 * via Better Auth's `disableSignUp: true` — see auth.ts.
 *
 * The first-user gate is bypassed when `E2E_DB=pglite|postgres` so Playwright specs
 * sharing one e2e server database can each seed their own user via the same
 * route. Production never sets this env, so the gate stays intact for real
 * deployments. See `tests/api/sign-up-gated.test.ts` for the production-side
 * gate test (Vitest's `E2E_DB=vitest` is not an e2e mode).
 *
 * On success, mints a session via `auth.api.signInEmail({ asResponse: true })`
 * and forwards its Set-Cookie headers onto the JSON response. If that sign-in
 * throws or is refused, it returns `signInRequired: true` and no session. With
 * email enabled it instead returns `verificationRequired: true` and no session.
 */
const bodySchema = z.object({
  email: z.email("Enter a valid email address").max(320, "Email must be at most 320 characters"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(256, "Password must be at most 256 characters"),
  handle: slugFieldSchema(128, "Invalid handle"),
});

export async function POST(req: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    try {
      const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) {
        // First message per field, so the form shows each under its input.
        const fields: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const key = issue.path[0];
          if (typeof key === "string" && !(key in fields)) fields[key] = issue.message;
        }
        return NextResponse.json(
          {
            error: "invalid_body",
            message: `Invalid sign-up details: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")}`,
            fields,
          },
          { status: 400 },
        );
      }

      const db = getDb();

      const [existing] = await db.select({ n: count() }).from(users);
      const userCount = existing?.n ?? 0;
      if (userCount > 0 && !e2eFixturesEnabled()) {
        return NextResponse.json(
          {
            error: "signup_closed",
            message: `Sign-up is closed: this server already has ${String(userCount)} ${userCount === 1 ? "user" : "users"}; ask an admin for an invitation`,
          },
          { status: 403 },
        );
      }

      const { userId, verificationRequired } = await manualSignUp(db, {
        email: parsed.data.email,
        password: parsed.data.password,
        handle: parsed.data.handle,
        onboarding: true,
      });
      // The verification link signs the user in; no session before that.
      if (verificationRequired)
        return NextResponse.json({ userId, verificationRequired: true }, { status: 200 });

      // The account is committed now. A failed sign-in must not surface as a
      // retryable error: a retry hits the closed first-user gate. The client
      // routes through /login, which resumes the unfinished onboarding.
      let signInResponse: Response;
      try {
        signInResponse = await (
          await getAuth()
        ).api.signInEmail({
          body: {
            email: parsed.data.email.trim().toLowerCase(),
            password: parsed.data.password,
          },
          asResponse: true,
          headers: req.headers,
        });
      } catch (e) {
        reportPublicFailure(e, "sign-up sign-in");
        return NextResponse.json({ userId, signInRequired: true }, { status: 200 });
      }
      if (!signInResponse.ok)
        return NextResponse.json({ userId, signInRequired: true }, { status: 200 });

      const out = NextResponse.json({ userId }, { status: 200 });
      forwardSetCookie(signInResponse, out);
      return out;
    } catch (e) {
      // Refusals (sign-up closed, admin email, existing account) keep their 4xx status.
      if (e instanceof TRPCError && getHTTPStatusCodeFromError(e) < 500)
        return NextResponse.json(
          { error: reportPublicFailure(e, "sign-up") },
          { status: getHTTPStatusCodeFromError(e) },
        );
      const message = reportPublicFailure(e, "sign-up");
      return NextResponse.json({ error: message }, { status: 500 });
    }
  }, "api/account/sign-up/route.ts");
}
