import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { documentKinds, projectLoops, taskLabels, userSidebarFolds } from "@/server/db/schema";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { parseSidebarFoldKey } from "@/lib/sidebar-fold-keys";
import type { AppDb } from "@/server/db/client";

const projectInput = z.object({ projectId: z.string().min(1) });

/**
 * NOT_FOUND unless the label, kind or loop a key names belongs to the project.
 * A soft-deleted loop still qualifies: its tasks keep grouping under it.
 */
async function assertFoldTarget(db: AppDb, projectId: string, groupKey: string): Promise<void> {
  const key = parseSidebarFoldKey(groupKey);
  if (key === null) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown sidebar group" });
  }
  if (key.kind === "label") {
    const [label] = await db
      .select({ id: taskLabels.id })
      .from(taskLabels)
      .where(and(eq(taskLabels.id, key.labelId), eq(taskLabels.projectId, projectId)))
      .limit(1);
    if (!label) throw new TRPCError({ code: "NOT_FOUND", message: "Label not found" });
  } else if (key.kind === "doc-kind") {
    const [kind] = await db
      .select({ id: documentKinds.id })
      .from(documentKinds)
      .where(and(eq(documentKinds.name, key.kindName), eq(documentKinds.projectId, projectId)))
      .limit(1);
    if (!kind) throw new TRPCError({ code: "NOT_FOUND", message: "Document kind not found" });
  } else if (key.kind === "loop") {
    const [loop] = await db
      .select({ id: projectLoops.id })
      .from(projectLoops)
      .where(and(eq(projectLoops.id, key.loopId), eq(projectLoops.projectId, projectId)))
      .limit(1);
    if (!loop) throw new TRPCError({ code: "NOT_FOUND", message: "Loop not found" });
  }
}

/**
 * Per-user open/closed state of left-sidebar groups (`user_sidebar_folds`):
 * Tasks pane labels, Docs pane groups and source-pane loop groups. Keys are
 * in `lib/sidebar-fold-keys`; a key with no row reads as
 * `defaultFoldOpen(key)` on the client.
 */
export const sidebarFoldRouter = router({
  /** The caller's stored folds in this project, by group key. */
  list: protectedProcedure.input(projectInput).query(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const rows = await ctx.db
      .select({ groupKey: userSidebarFolds.groupKey, open: userSidebarFolds.open })
      .from(userSidebarFolds)
      .where(
        and(
          eq(userSidebarFolds.userId, ctx.session.user.id),
          eq(userSidebarFolds.projectId, input.projectId),
        ),
      );
    const folds: Record<string, boolean> = {};
    for (const row of rows) folds[row.groupKey] = row.open;
    return { folds };
  }),

  set: protectedProcedure
    .input(projectInput.extend({ groupKey: z.string().min(1).max(200), open: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertFoldTarget(ctx.db, input.projectId, input.groupKey);
      await ctx.db
        .insert(userSidebarFolds)
        .values({
          userId: ctx.session.user.id,
          projectId: input.projectId,
          groupKey: input.groupKey,
          open: input.open,
        })
        .onConflictDoUpdate({
          target: [userSidebarFolds.userId, userSidebarFolds.projectId, userSidebarFolds.groupKey],
          set: { open: input.open },
        });
      return { ok: true as const };
    }),
});
