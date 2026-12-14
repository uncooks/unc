import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { publicHttpResponse } from "@/server/public-error";
import { uploadSnapshot, SnapshotUploadError } from "@/server/engine/diff-snapshots/store";
import { InvalidSnapshotError } from "@/server/engine/diff-snapshots/archive";
import { ZodError } from "zod";
export const runtime = "nodejs";
export async function POST(request: Request): Promise<Response> {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();
    try {
      return new Response(null, {
        status: await uploadSnapshot(getDb(), request),
        headers: { "Cache-Control": "private, no-store" },
      });
    } catch (error) {
      if (error instanceof SnapshotUploadError)
        return Response.json({ error: error.message }, { status: error.status });
      if (error instanceof InvalidSnapshotError)
        return Response.json({ error: "Invalid snapshot archive" }, { status: error.status });
      if (error instanceof ZodError || error instanceof SyntaxError)
        return Response.json({ error: "Invalid snapshot archive" }, { status: 400 });
      throw error;
    }
  }, "api/runtime/diff-snapshots/route.ts");
}
