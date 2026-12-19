import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { publicHttpResponse } from "@/server/public-error";
import { getRepositoryRoot } from "@/server/trpc/repository-root";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string; remoteId: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    const { projectId, remoteId } = await params;
    return getRepositoryRoot(getDb()).machine.receive(request, {
      kind: "remote",
      projectId,
      remoteId,
    });
  }, "api/webhooks/[projectId]/[remoteId]/route.ts");
}
