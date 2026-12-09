import { classifyPresentedFile } from "@/lib/artifact-view";
import { normalizedMimeType } from "@/server/storage/serve";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  integrationDeliveryAttachments,
  members,
  projects,
  tasks,
  uploads,
} from "@/server/db/schema";
import { getProjectForUser } from "@/server/trpc/access";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { uploadTaskVisibleToUserSql } from "@/server/db/task-visibility";
import { deleteUploadsWithLegacyRegistration } from "@/server/storage/legacy-registration";
import { protectedProcedure, router } from "@/server/trpc/init";

/** Upload mutation authority: current membership, no deletion in progress, visible owning task. */
function uploadMutableByUserSql(userId: string): SQL {
  return sql`EXISTS (
      SELECT 1 FROM projects AS upload_project
      JOIN members AS upload_member
        ON upload_member.organization_id = upload_project.account_id
       AND upload_member.user_id = ${userId}
      WHERE upload_project.id = ${uploads.projectId}
    )
    AND ${projectAccessSql(uploads.projectId)}
    AND ${uploadTaskVisibleToUserSql(userId)}`;
}

export const uploadRouter = router({
  viewer: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({
          id: uploads.id,
          filename: uploads.filename,
          mimeType: uploads.mimeType,
          projectId: uploads.projectId,
          taskId: uploads.taskId,
          repoUrl: projects.repoUrl,
          defaultBranch: projects.defaultBranch,
          baseBranch: tasks.baseBranch,
        })
        .from(uploads)
        .innerJoin(projects, eq(projects.id, uploads.projectId))
        .innerJoin(
          members,
          and(
            eq(members.organizationId, projects.accountId),
            eq(members.userId, ctx.session.user.id),
          ),
        )
        .leftJoin(tasks, and(eq(tasks.id, uploads.taskId), eq(tasks.projectId, uploads.projectId)))
        .where(and(eq(uploads.id, input.id), projectAccessSql(uploads.projectId)))
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Upload not found" });
      const mimeType = normalizedMimeType(row.mimeType);
      const classified = classifyPresentedFile({
        filename: row.filename,
        mimeType,
        bytes: new Uint8Array([0]),
      });
      // Upload serving permits raster images and fetched text. Active documents
      // and media retain the route's download-only policy.
      const type: ReturnType<typeof classifyPresentedFile> =
        classified === "text" ||
        classified === "markdown" ||
        classified === "diff" ||
        (classified === "screenshot" && mimeType !== "image/svg+xml")
          ? classified
          : "file";
      return {
        ...row,
        type,
        defaultBranch: row.baseBranch ?? row.defaultBranch,
        previewTtlSeconds: 0,
      };
    }),
  /**
   * List uploads for a task or draft.
   * Exactly one of taskId/draftId must be provided.
   */
  list: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1).optional(),
        draftId: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const hasTask = input.taskId !== undefined;
      const hasDraft = input.draftId !== undefined;
      if (hasTask === hasDraft) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Exactly one of taskId or draftId is required",
        });
      }

      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      // Detached uploads lost their last setup pill; they stay readable, unlisted.
      const conditions = [
        eq(uploads.projectId, input.projectId),
        isNull(uploads.detachedAt),
        uploadTaskVisibleToUserSql(ctx.session.user.id),
      ];
      if (hasTask && input.taskId) {
        conditions.push(eq(uploads.taskId, input.taskId));
      } else if (input.draftId) {
        conditions.push(eq(uploads.draftId, input.draftId));
      }

      const rows = await ctx.db
        .select({
          id: uploads.id,
          filename: uploads.filename,
          sizeBytes: uploads.sizeBytes,
          mimeType: uploads.mimeType,
          createdAt: uploads.createdAt,
        })
        .from(uploads)
        .where(and(...conditions))
        .orderBy(asc(uploads.createdAt));

      return rows;
    }),

  /**
   * Delete an upload. Allowed for a current member of the upload's account while
   * the project is not being deleted, unless the upload belongs to another
   * user's manager task. The DELETE itself carries that authority.
   */
  delete: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const authorized = sql`${eq(uploads.id, input.id)} AND ${uploadMutableByUserSql(ctx.session.user.id)}`;
      const rows = await ctx.db
        .select({ id: uploads.id, providerFileId: integrationDeliveryAttachments.id })
        .from(uploads)
        .leftJoin(
          integrationDeliveryAttachments,
          eq(integrationDeliveryAttachments.attachmentId, uploads.id),
        )
        .where(authorized)
        .limit(1);
      const upload = rows[0];
      if (!upload) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Upload not found" });
      }

      // Provider ingestion binds the upload, file artifact, and durable dedupe
      // checkpoint as one lifecycle. Deleting only the upload would cascade the
      // checkpoint and remove the bytes while leaving a broken artifact behind.
      if (upload.providerFileId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Provider-owned uploads cannot be deleted independently",
        });
      }

      // Authority is rechecked by the DELETE: a draft adopted into a private
      // manager task or a deletion clock committed since the read refuses here.
      // Throwing inside the transaction also rolls back any legacy registration.
      await ctx.db.transaction(async (tx) => {
        if ((await deleteUploadsWithLegacyRegistration(tx, authorized)) === 0) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Upload not found" });
        }
      });

      return { ok: true as const };
    }),
});
