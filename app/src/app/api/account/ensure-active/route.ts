import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { ensureSessionActiveOrganization } from "@/server/auth/active-organization";

export async function POST(req: Request) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const raw = await (await getAuth()).api.getSession({ headers: req.headers });
    const refusal = await gateSessionHttp(req, raw);
    if (refusal) return refusal;
    if (!raw) {
      return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }

    const organizationId = await getDb().transaction((tx) =>
      ensureSessionActiveOrganization(tx, { sessionId: raw.session.id, userId: raw.user.id }),
    );
    return NextResponse.json({ ok: true, organizationId });
  }, "api/account/ensure-active/route.ts");
}
