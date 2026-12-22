import { publicHttpResponse } from "@/server/public-error";
import { Readable, addAbortSignal } from "node:stream";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { isValidExportId } from "@/server/engine/session-export";
import {
  consumeExport,
  exportBlob,
  releaseExportBlob,
  EXPORT_DOWNLOAD_DEADLINE_MS,
} from "@/server/engine/session-export-store";
import { getFileStorage } from "@/server/storage";
import { contentDisposition } from "@/server/storage/content-disposition";
import { privateFileError } from "@/server/storage/serve";

export const runtime = "nodejs";
async function handle(req: Request, { params }: { params: Promise<{ exportId: string }> }) {
  const { exportId } = await params;
  if (!isValidExportId(exportId)) return privateFileError(400, "INVALID_ID");
  const session = await (await getAuth()).api.getSession({ headers: req.headers });
  const refusal = await gateSessionHttp(req, session);
  if (refusal) return refusal;
  if (!session) return privateFileError(401, "UNAUTHORIZED");
  await ensureE2ePgliteBeforeDb();
  const db = getDb();
  const row = await consumeExport(db, exportId, session.user.id);
  if (!row?.blobId) return privateFileError(404, "NOT_FOUND");
  const blobId = row.blobId;
  let released: Promise<void> | null = null;
  const release = () =>
    (released ??= db.transaction((tx) => releaseExportBlob(tx, exportId, blobId)));
  const deadline = AbortSignal.timeout(EXPORT_DOWNLOAD_DEADLINE_MS);
  const signal = AbortSignal.any([req.signal, deadline]);
  try {
    const blob = await exportBlob(db, blobId);
    if (!blob || blob.sizeBytes === null) {
      await release();
      return privateFileError(404, "FILE_NOT_FOUND");
    }
    const stream = addAbortSignal(
      signal,
      await getFileStorage(blob.backend).read(blob.objectKey, undefined, { signal }),
    );
    const finish = () => {
      void release().catch(() => undefined);
    };
    stream.once("close", finish);
    stream.once("end", finish);
    stream.once("error", finish);
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition("attachment", row.filename),
        "Content-Length": String(blob.sizeBytes),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    await release().catch(() => undefined);
    return privateFileError(404, "FILE_NOT_FOUND");
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ exportId: string }> },
): Promise<Response> {
  return publicHttpResponse(async () => {
    try {
      return await handle(request, context);
    } catch {
      return privateFileError(500, "EXPORT_FAILED");
    }
  }, "api/session-export/[exportId]/download/route.ts");
}
