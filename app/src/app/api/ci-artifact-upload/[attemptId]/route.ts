import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import {
  CiArtifactUploadError,
  uploadCiArtifacts,
} from "@/server/integrations/forge/ci-artifact-upload";
import { publicHttpResponse } from "@/server/public-error";
import { privateFileError } from "@/server/storage/serve";
export const runtime = "nodejs";
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    const { attemptId } = await context.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(attemptId))
      return privateFileError(400, "INVALID_ID");
    await ensureE2ePgliteBeforeDb();
    try {
      const result = await uploadCiArtifacts(getDb(), request, attemptId);
      return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
    } catch (error) {
      if (error instanceof CiArtifactUploadError)
        return privateFileError(error.status, error.message);
      throw error;
    }
  }, "api/ci-artifact-upload/[attemptId]/route.ts");
}
