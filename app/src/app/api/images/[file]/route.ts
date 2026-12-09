import { publicHttpResponse } from "@/server/public-error";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { fileBlobs, images } from "@/server/db/schema";
import { parseImageFile } from "@/lib/images";
import { getFileStorage } from "@/server/storage";
import { privateFileError, serveStoredFile } from "@/server/storage/serve";

export const runtime = "nodejs";

/** An image id's bytes never change: a new upload is a new id. */
const IMMUTABLE_PUBLIC = "public, max-age=31536000, immutable";

/**
 * `GET /api/images/<id>.png` — an uploaded avatar, logo or role image.
 *
 * **Deliberately public.** Slack fetches a persona `icon_url` with no
 * credential of ours, and every image is addressed by a random UUID, so the
 * URL itself is the capability. A malformed id is refused before any DB read;
 * an unknown one is the same 404.
 *
 * S3 objects follow the storage rule (302 to a signed URL unless previews are
 * proxied); proxied bytes are cacheable forever.
 */
export async function GET(req: Request, { params }: { params: Promise<{ file: string }> }) {
  return publicHttpResponse(async () => {
    const id = parseImageFile((await params).file);
    if (!id) return privateFileError(404, "Not found");
    await ensureE2ePgliteBeforeDb();
    const [row] = await getDb()
      .select({
        id: images.id,
        mimeType: images.mimeType,
        backend: fileBlobs.backend,
        objectKey: fileBlobs.objectKey,
        sizeBytes: fileBlobs.sizeBytes,
      })
      .from(images)
      .innerJoin(fileBlobs, and(eq(fileBlobs.id, images.blobId), eq(fileBlobs.state, "live")))
      .where(eq(images.id, id))
      .limit(1);
    if (row?.sizeBytes == null) return privateFileError(404, "Not found");
    const response = await serveStoredFile(req, {
      storage: getFileStorage(row.backend),
      key: row.objectKey,
      size: row.sizeBytes,
      route: "upload",
      metadata: { filename: `${row.id}.png`, mimeType: row.mimeType },
      hasExactCapability: false,
    });
    if (response.status === 200 || response.status === 206)
      response.headers.set("Cache-Control", IMMUTABLE_PUBLIC);
    return response;
  }, "api/images/[file]/route.ts");
}
