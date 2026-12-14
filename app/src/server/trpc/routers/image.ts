import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { publishRoleChanged } from "@/server/engine/user-signals";
import { ImageOwnerGoneError, authorizeImageOwner, removeOwnerImage } from "@/server/images";
import { protectedProcedure, router } from "@/server/trpc/init";

const imageTargetLabel = { user: "User", account: "Organization", role: "Role" } as const;

/** Uploaded avatar / logo / role images. Uploads go through `POST /api/images`. */
export const imageRouter = router({
  /** Clear the target's image; it falls back to its default rendering. */
  remove: protectedProcedure
    .input(
      z.object({
        kind: z.enum(["user", "account", "role"]),
        targetId: z.string().min(1),
        projectId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const owner = await authorizeImageOwner(ctx.db, ctx.session.user.id, input);
      if (!owner)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `${imageTargetLabel[input.kind]} ${input.targetId} was not found, or you cannot change its image`,
        });
      try {
        await removeOwnerImage(ctx.db, owner);
      } catch (error) {
        if (error instanceof ImageOwnerGoneError)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `${imageTargetLabel[input.kind]} ${input.targetId} was deleted while its image was being removed`,
          });
        throw error;
      }
      if (owner.kind === "role" && input.projectId)
        await publishRoleChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),
});
