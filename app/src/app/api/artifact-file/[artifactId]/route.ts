import { publicHttpResponse } from "@/server/public-error";
import { and, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { artifacts, members, tasks, projects } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  authorizeArtifactAttachmentRead,
  claimsScopedArtifactRead,
  resolveArtifactBlob,
  verifyArtifactReadToken,
} from "@/server/engine/artifact-file";
import { isStoredFileArtifact } from "@/lib/artifact-view";
import { privateFileError, serveStoredFile } from "@/server/storage/serve";

export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ artifactId: string }> }) {
  return publicHttpResponse(async () => {
    await ensureE2ePgliteBeforeDb();

    const { artifactId } = await params;
    if (!artifactId || typeof artifactId !== "string") {
      return privateFileError(400, "INVALID_ID");
    }

    const tokenParam = new URL(req.url).searchParams.get("token");
    const capability = tokenParam ? await verifyArtifactReadToken(tokenParam) : null;
    const hasExactCapability = capability?.artifactId === artifactId;

    const db = getDb();
    let artifact: typeof artifacts.$inferSelect | undefined;
    if (capability?.scope) {
      if (!hasExactCapability) return privateFileError(404, "NOT_FOUND");
      artifact = await authorizeArtifactAttachmentRead(db, artifactId, capability.scope);
    } else if (tokenParam && claimsScopedArtifactRead(tokenParam)) {
      return privateFileError(404, "NOT_FOUND");
    } else if (hasExactCapability) {
      // Verify audience and exact subject binding before this row read. A token
      // for another artifact cannot become an existence probe.
      [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId)).limit(1);
    } else {
      // A bad capability falls through to browser auth. Membership is part of
      // the row query, so an authorized browser gets the same 404 for a missing
      // artifact and an artifact belonging to another account.
      const auth = await getAuth();
      const session = await auth.api.getSession({ headers: req.headers });
      const refusal = await gateSessionHttp(req, session);
      if (refusal) return refusal;
      if (!session) {
        return privateFileError(401, "UNAUTHORIZED");
      }
      const rows = await db
        .select({ artifact: artifacts })
        .from(artifacts)
        .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(
          members,
          and(eq(members.organizationId, projects.accountId), eq(members.userId, session.user.id)),
        )
        .where(and(eq(artifacts.id, artifactId), projectAccessSql(projects.id)))
        .limit(1);
      artifact = rows[0]?.artifact;
    }

    if (!artifact) return privateFileError(404, "NOT_FOUND");

    if (!isStoredFileArtifact(artifact.type)) {
      return privateFileError(400, "NOT_A_FILE_ARTIFACT");
    }

    try {
      const stored = await resolveArtifactBlob(db, artifact);
      if (!stored) return privateFileError(404, "FILE_NOT_FOUND");
      const filename =
        typeof artifact.refData.filename === "string" ? artifact.refData.filename : artifactId;
      const mimeType =
        typeof artifact.refData.mimeType === "string"
          ? artifact.refData.mimeType
          : "application/octet-stream";
      return await serveStoredFile(req, {
        ...stored,
        route: "artifact",
        metadata: { filename, mimeType, artifactType: artifact.type },
        hasExactCapability,
      });
    } catch {
      return privateFileError(404, "FILE_NOT_FOUND");
    }
  }, "api/artifact-file/[artifactId]/route.ts");
}
