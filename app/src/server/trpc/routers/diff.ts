import { z } from "zod";
import { diffScopeSchema } from "@/lib/diff-snapshot";
import { getFileStorage } from "@/server/storage";
import { readFile, readScope, readVersion } from "@/server/engine/diff-snapshots/read";
import { findMember } from "@/server/engine/diff-snapshots/store";
import { memberBytes } from "@/server/engine/diff-snapshots/archive";
import { protectedProcedure, router } from "@/server/trpc/init";

const task = z.object({ projectId: z.string().min(1), taskId: z.string().min(1) });
const version = task.extend({
  snapshotId: z.string().min(1).max(128),
  path: z.string().min(1).max(4096),
});
export const diffRouter = router({
  getScopeDiff: protectedProcedure
    .input(
      task.extend({
        scope: diffScopeSchema,
        sha: z.string().min(4).max(64).optional(),
        agentId: z.number().int().positive().optional(),
      }),
    )
    .query(({ ctx, input }) => readScope(ctx.db, ctx.session.user.id, input)),
  getFileDiff: protectedProcedure.input(version).query(async ({ ctx, input }) => {
    const row = await readVersion(ctx.db, ctx.session.user.id, input);
    const file = row.snapshot.manifest.manifest.files.find((f) => f.path === input.path);
    return {
      file: file ? await readFile(row, file) : null,
      snapshotAt: row.snapshot.capturedAt.toISOString(),
    };
  }),
  getSnapshotContent: protectedProcedure
    .input(version.extend({ side: z.enum(["old", "new"]) }))
    .query(async ({ ctx, input }): Promise<{ content: string | null; snapshotAt: string }> => {
      const row = await readVersion(ctx.db, ctx.session.user.id, input);
      const file = row.snapshot.manifest.manifest.files.find((f) => f.path === input.path);
      const member = findMember(row.snapshot.manifest, input.path, input.side);
      let content: string | null = null;
      if (file && !file.binary && member && member.size <= 1024 * 1024) {
        const bytes = await memberBytes(
          getFileStorage(row.blob.backend),
          row.blob.objectKey,
          member,
          member.size,
        );
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          /* Non-text bytes have no expandable context. */
        }
      }
      return { content, snapshotAt: row.snapshot.capturedAt.toISOString() };
    }),
});
