import { publicHttpResponse } from "@/server/public-error";
import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { buildTaskTarget } from "@/server/routing/task-url";
import { getRequestTenant } from "@/server/routing/request-tenant";
import { hrefFor } from "@/lib/tenant-host";

// Session-dependent behavior — never statically cache.
export const dynamic = "force-dynamic";

/**
 * Internal ULID → pretty-URL redirect. Some in-app chips (chat-transcript
 * `plan` entity refs, the task-link drawer's "open full page", the custom-link
 * interceptor) only hold a task's internal id; they link here and we 307-redirect
 * to `/<accountSlug>/<projectSlug>/<number>` so the address bar lands on the
 * canonical human-readable URL. A `planId` query param is preserved for plan
 * deep-links.
 *
 * No auth is performed here on purpose: this only maps an (unguessable) internal
 * task ULID to its pretty path and redirects. The destination page enforces
 * login + membership (`getSessionCached` + `resolveProjectRoute` → /login or
 * 404), so task content stays protected; an unknown id yields 404 here.
 */
export async function GET(req: Request, { params }: { params: Promise<{ taskId: string }> }) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const { taskId } = await params;

    const target = await buildTaskTarget(getDb(), taskId);
    if (!target) return new NextResponse(`Task ${taskId} not found`, { status: 404 });

    const planId = new URL(req.url).searchParams.get("planId");
    const canonicalPath = planId
      ? `${target.canonicalPath}?planId=${encodeURIComponent(planId)}`
      : target.canonicalPath;
    const location = hrefFor({ ...target, canonicalPath }, await getRequestTenant(req.headers));
    // Same-origin redirects are relative; cross-origin hrefs use the public policy,
    // never the internal host from req.url.
    return new NextResponse(null, { status: 307, headers: { Location: location } });
  }, "api/go/task/[taskId]/route.ts");
}
