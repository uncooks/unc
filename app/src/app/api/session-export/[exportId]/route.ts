import { publicHttpResponse } from "@/server/public-error";
import { Readable } from "node:stream";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { isValidExportId, verifySessionExportToken } from "@/server/engine/session-export";
import {
  completeExport,
  failExport,
  getExport,
  reserveExportBlob,
  MAX_EXPORT_BYTES,
} from "@/server/engine/session-export-store";
import { getFileStorage } from "@/server/storage";
import { abandonBlob } from "@/server/storage/blobs";
import { PRIVATE_CACHE_CONTROL } from "@/server/storage/file-storage";
import { contentDisposition } from "@/server/storage/content-disposition";
import { privateFileError } from "@/server/storage/serve";
import { rejectSessionExport, resolveSessionExport } from "@/server/runtime/session-export-waiter";

export const runtime = "nodejs";
async function handle(req: Request, { params }: { params: Promise<{ exportId: string }> }) {
  const { exportId } = await params;
  if (!isValidExportId(exportId)) return privateFileError(400, "INVALID_ID");
  const token = new URL(req.url).searchParams.get("token");
  const capability = token ? await verifySessionExportToken(token) : null;
  if (capability?.exportId !== exportId) return privateFileError(401, "UNAUTHORIZED");
  await ensureE2ePgliteBeforeDb();
  const db = getDb();
  const row = await getExport(db, exportId);
  if (!row) return privateFileError(404, "NOT_FOUND");
  const done = () =>
    new Response(null, { status: 204, headers: { "Cache-Control": PRIVATE_CACHE_CONTROL } });
  if (row.state !== "pending") return done();
  if (req.headers.get("x-unc-export-error")) {
    await failExport(db, exportId);
    rejectSessionExport(exportId, "Runtime reported a session export failure");
    return done();
  }
  const advertised = req.headers.get("content-length");
  if (advertised === null) return privateFileError(411, "LENGTH_REQUIRED");
  if (!/^\d+$/.test(advertised) || !Number.isSafeInteger(Number(advertised)))
    return privateFileError(400, "INVALID_LENGTH");
  const size = Number(advertised);
  if (size > MAX_EXPORT_BYTES) return privateFileError(413, "FILE_TOO_LARGE");
  if (!req.body || !size) {
    await failExport(db, exportId);
    rejectSessionExport(exportId, "Runtime sent an empty session export");
    return done();
  }
  const blob = await reserveExportBlob(db, exportId);
  try {
    const result = await getFileStorage(blob.backend).put(
      blob.objectKey,
      Readable.fromWeb(req.body as Parameters<typeof Readable.fromWeb>[0]),
      {
        contentLength: size,
        signal: req.signal,
        headers: {
          contentType: "application/zip",
          contentDisposition: contentDisposition("attachment", row.filename),
          cacheControl: PRIVATE_CACHE_CONTROL,
        },
      },
    );
    if (await completeExport(db, exportId, blob.id, result)) resolveSessionExport(exportId);
    else await abandonBlob(db, blob.id);
  } catch {
    await abandonBlob(db, blob.id).catch(() => undefined);
    await failExport(db, exportId);
    rejectSessionExport(exportId, "Failed to store the session export");
  }
  return done();
}

export async function POST(
  request: Request,
  context: { params: Promise<{ exportId: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    try {
      return await handle(request, context);
    } catch {
      return privateFileError(500, "EXPORT_FAILED");
    }
  }, "api/session-export/[exportId]/route.ts");
}
