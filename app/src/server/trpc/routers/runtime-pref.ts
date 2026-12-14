import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { userProjectRuntimePrefs } from "@/server/db/schema";
import { withProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

export const runtimePrefRouter = router({
  get: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      return withProjectForUser(ctx.db, userId, input.projectId, async (tx) => {
        const rows = await tx
          .select({ runtimeId: userProjectRuntimePrefs.runtimeId })
          .from(userProjectRuntimePrefs)
          .where(
            and(
              eq(userProjectRuntimePrefs.userId, userId),
              eq(userProjectRuntimePrefs.projectId, input.projectId),
            ),
          )
          .limit(1);

        return { runtimeId: rows[0]?.runtimeId ?? null };
      });
    }),

  set: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        runtimeId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      return withProjectForUser(ctx.db, userId, input.projectId, async (tx) => {
        await tx
          .insert(userProjectRuntimePrefs)
          .values({
            userId,
            projectId: input.projectId,
            runtimeId: input.runtimeId,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [userProjectRuntimePrefs.userId, userProjectRuntimePrefs.projectId],
            set: {
              runtimeId: input.runtimeId,
              updatedAt: new Date(),
            },
          });

        return { ok: true as const };
      });
    }),
});
