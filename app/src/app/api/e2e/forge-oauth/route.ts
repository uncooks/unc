import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { credentialAccounts, users } from "@/server/db/schema";

/** Convert the caller's seeded user to OAuth-only after a real forge callback has linked it. */
export async function POST(request: Request): Promise<Response> {
  if (!process.env.E2E_DB) return NextResponse.json({ error: "Not found" }, { status: 404 });
  await ensureE2ePgliteBeforeDb();
  const session = await (await getAuth()).api.getSession({ headers: request.headers });
  const refusal = await gateSessionHttp(request, session);
  if (refusal) return refusal;
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const removed = await getDb().transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, session.user.id))
      .for("update");
    const links = await tx
      .select({ providerId: credentialAccounts.providerId })
      .from(credentialAccounts)
      .where(eq(credentialAccounts.userId, session.user.id));
    if (
      !links.some(
        ({ providerId }) =>
          providerId === "github" || providerId === "gitlab" || providerId.startsWith("gitlab:"),
      )
    )
      return false;
    await tx
      .delete(credentialAccounts)
      .where(
        and(
          eq(credentialAccounts.userId, session.user.id),
          eq(credentialAccounts.providerId, "credential"),
        ),
      );
    return true;
  });
  return removed
    ? NextResponse.json({ hasPassword: false })
    : NextResponse.json({ error: "forge_link_required" }, { status: 409 });
}
