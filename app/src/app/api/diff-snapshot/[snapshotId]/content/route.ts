import { privateFileError } from "@/server/storage/serve";
import { publicHttpResponse } from "@/server/public-error";
import { serveSnapshotContent } from "@/server/engine/diff-snapshots/http";
export const runtime = "nodejs";
export async function GET(
  request: Request,
  { params }: { params: Promise<{ snapshotId: string }> },
) {
  return publicHttpResponse(async () => {
    try {
      return await serveSnapshotContent(request, (await params).snapshotId);
    } catch (error) {
      console.warn("[diff-snapshot] stored member unavailable", error);
      return privateFileError(502, "SNAPSHOT_UNAVAILABLE");
    }
  }, "api/diff-snapshot/[snapshotId]/content/route.ts");
}
