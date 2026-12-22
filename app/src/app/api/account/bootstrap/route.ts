import { publicHttpResponse } from "@/server/public-error";
import { lockCurrentOnboarding, writeOnboarding } from "@/server/onboarding/progress";
import type { Tx } from "@/server/task-state/tx";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { createAccount } from "@/server/account/create-account";
import { assertMasterKeyAvailable, KbsUnavailableError } from "@/server/kbs/master-key";
import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { accountSlugFieldSchema } from "@/lib/slug-regex";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { accounts, members, sessions } from "@/server/db/schema";

export async function POST(req: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    try {
      const raw = await (await getAuth()).api.getSession({ headers: req.headers });
      const refusal = await gateSessionHttp(req, raw);
      if (refusal) return refusal;
      if (!raw) {
        return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }

      const parsed = z
        .object({
          slug: accountSlugFieldSchema(),
        })
        .safeParse(await req.json().catch(() => ({})));
      const slug = parsed.success ? parsed.data.slug.trim() : "";
      if (!slug) {
        return NextResponse.json({ error: "slug_required" }, { status: 400 });
      }

      assertMasterKeyAvailable();
      const db = getDb();
      const activate = (tx: Tx, id: string) =>
        tx
          .update(sessions)
          .set({ activeOrganizationId: id })
          .where(and(eq(sessions.id, raw.session.id), eq(sessions.userId, raw.user.id)));

      const accountId = await db.transaction(async (tx) => {
        // Branch on the locked row: a retry queued behind the original
        // request sees the step that request committed.
        const progress = await lockCurrentOnboarding(tx, raw.user.id);
        if (progress && progress.step !== "organization") {
          // The organization step already committed (its response was lost):
          // the same handle resumes it, anything else is a stale request.
          const [resumed] = progress.accountId
            ? await tx
                .select({ id: accounts.id })
                .from(accounts)
                .innerJoin(members, eq(members.organizationId, accounts.id))
                .where(
                  and(
                    eq(accounts.id, progress.accountId),
                    eq(accounts.slug, slug),
                    eq(members.userId, raw.user.id),
                  ),
                )
                .limit(1)
                // Held through the session write, so a concurrent removal
                // repoints the session after this commits (see
                // server/auth/active-organization.ts).
                .for("share", { of: members })
            : [];
          if (!resumed)
            throw new TRPCError({
              code: "CONFLICT",
              message: `Setup moved to the ${progress.step} step, not organization. Reload to continue.`,
            });
          await activate(tx, resumed.id);
          return resumed.id;
        }
        const created = await createAccount(tx, {
          slug,
          custody: { kind: "local" },
          ownerUserId: raw.user.id,
        });

        let id = created?.id;
        if (!created) {
          const [membership] = await tx
            .select({ id: accounts.id })
            .from(accounts)
            .innerJoin(members, eq(members.organizationId, accounts.id))
            .where(and(eq(accounts.slug, slug), eq(members.userId, raw.user.id)))
            .limit(1)
            .for("share", { of: members });
          id = membership?.id;
        }
        if (!id) return null;

        await activate(tx, id);
        if (progress) await writeOnboarding(tx, { accountId: id, step: "runtime" });
        return id;
      });
      if (!accountId) {
        return NextResponse.json(
          {
            error: "FORBIDDEN",
            message: `Organization handle ${slug} is taken by an organization you are not a member of`,
          },
          { status: 403 },
        );
      }

      return NextResponse.json({ ok: true, organizationId: accountId });
    } catch (error) {
      // Expected refusals keep their status and message.
      if (error instanceof TRPCError && getHTTPStatusCodeFromError(error) < 500)
        return NextResponse.json(
          { error: error.code, message: error.message },
          { status: getHTTPStatusCodeFromError(error) },
        );
      console.error("[account-bootstrap] request failed:", error);
      if (error instanceof KbsUnavailableError)
        return NextResponse.json(
          {
            error:
              "Organization setup is unavailable: this server's key service has no master key configured, so organization keys cannot be provisioned",
          },
          { status: 503 },
        );
      return NextResponse.json({ error: "bootstrap_failed" }, { status: 500 });
    }
  }, "api/account/bootstrap/route.ts");
}
