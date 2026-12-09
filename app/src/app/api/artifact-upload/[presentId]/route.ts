import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { ArtifactUploadError, uploadArtifact } from "@/server/engine/artifact-upload";
import { publicHttpResponse } from "@/server/public-error";
import { privateFileError } from "@/server/storage/serve";
export const runtime = "nodejs";
export async function POST(
  request: Request,
  context: { params: Promise<{ presentId: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    const { presentId } = await context.params;
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(presentId)) return privateFileError(400, "INVALID_ID");
    await ensureE2ePgliteBeforeDb();
    try {
      const { status, id, seq } = await uploadArtifact(getDb(), request, presentId);
      return Response.json(
        { id, seq },
        { status, headers: { "Cache-Control": "private, no-store" } },
      );
    } catch (error) {
      if (error instanceof ArtifactUploadError)
        return privateFileError(error.status, error.message);
      throw error;
    }
  }, "api/artifact-upload/[presentId]/route.ts");
}
