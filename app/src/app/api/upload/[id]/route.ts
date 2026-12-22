import { publicHttpResponse } from "@/server/public-error";
import { and, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { members, projects, uploads } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { verifyUploadToken } from "@/server/engine/uploads";
import { getFileStorage } from "@/server/storage";
import { resolveUploadSource } from "@/server/storage/uploads";
import { serveStoredFile, privateFileError } from "@/server/storage/serve";
export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();

    const { id } = await params;
    if (!id || typeof id !== "string") {
      return privateFileError(400, "INVALID_ID");
    }

    const tokenParam = new URL(req.url).searchParams.get("token");
    const capability = tokenParam ? await verifyUploadToken(tokenParam) : null;
    const hasExactCapability = capability?.uploadId === id;

    const db = getDb();
    let upload: typeof uploads.$inferSelect | undefined;

    if (hasExactCapability) {
      // Runtime delivery uses a short-lived capability whose subject is the
      // requested upload id. Validate that exact binding before touching the
      // row; an invalid or wrong-id token must not become an existence oracle.
      const rows = await db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
      upload = rows[0];
    } else {
      // Browser auth is resolved BEFORE the row is read, and membership is joined
      // INTO the row read, so nothing about the response depends on whether `id`
      // names a row the caller may not have:
      //
      //   - no session  → 401, identically for every `id`, real or invented;
      //   - session but the upload is absent, belongs to an account the caller is
      //     not a member of, or its project/account deletion has started → the same
      //     404 status and body from one authorized lookup, so the response does not
      //     say which case applied.
      //
      // Uploads stay project-visible like artifacts: a manager chat's upload is
      // legitimately referenced from the tasks that manager hands work to.
      const auth = await getAuth();
      const session = await auth.api.getSession({ headers: req.headers });
      const refusal = await gateSessionHttp(req, session);
      if (refusal) return refusal;
      if (!session) {
        return privateFileError(401, "UNAUTHORIZED");
      }

      const rows = await db
        .select({ upload: uploads })
        .from(uploads)
        .innerJoin(projects, eq(projects.id, uploads.projectId))
        .innerJoin(
          members,
          and(eq(members.organizationId, projects.accountId), eq(members.userId, session.user.id)),
        )
        .where(and(eq(uploads.id, id), projectAccessSql(uploads.projectId)))
        .limit(1);
      upload = rows[0]?.upload;
    }

    if (!upload) {
      return privateFileError(404, "NOT_FOUND");
    }

    try {
      const source = await resolveUploadSource(db, upload);
      const storage = getFileStorage(source.backend);
      const stat = await storage.stat(source.objectKey);
      if (!stat) return privateFileError(404, "FILE_NOT_FOUND");
      return await serveStoredFile(req, {
        storage,
        key: source.objectKey,
        size: stat.size,
        route: "upload",
        metadata: upload,
        hasExactCapability,
      });
    } catch {
      return privateFileError(404, "FILE_NOT_FOUND");
    }
  }, "api/upload/[id]/route.ts");
}
