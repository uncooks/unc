import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { buildProjectTarget } from "@/server/routing/task-url";
import { getRequestTenant } from "@/server/routing/request-tenant";
import { hrefFor } from "@/lib/tenant-host";

// Session-dependent behavior — never statically cache.
export const dynamic = "force-dynamic";

/**
 * Internal project-id → pretty-URL redirect (sibling of /api/go/task). Resolves
 * `/<accountSlug>/<projectSlug>` and 307-redirects, preserving the query string
 * (e.g. `?tab=`). No auth here — the destination page enforces login + membership;
 * an unknown id yields 404. See /api/go/task for the auth rationale.
 */
export async function GET(req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const { projectId } = await params;

    const target = await buildProjectTarget(getDb(), projectId);
    if (!target) return new NextResponse(`Project ${projectId} not found`, { status: 404 });

    const search = new URL(req.url).search;
    const location = hrefFor(
      { ...target, canonicalPath: target.canonicalPath + search },
      await getRequestTenant(req.headers),
    );
    return new NextResponse(null, { status: 307, headers: { Location: location } });
  }, "api/go/project/[projectId]/route.ts");
}
