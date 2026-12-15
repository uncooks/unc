import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { members } from "@/server/db/schema";
import { lockOnboarding } from "@/server/onboarding/progress";
import type { Tx } from "@/server/task-state/tx";

// Relay only the principal and progress version. Never serialize the caller's staged token.
export const setupActorSchema = z.strictObject({
  userId: z.string().min(1),
  onboarding: z
    .strictObject({ revision: z.number().int().nonnegative(), step: z.enum(["git", "project"]) })
    .optional(),
});
export type SetupActor = z.infer<typeof setupActorSchema>;

export async function lockRemoteActor(tx: Tx, accountId: string, userId: string, owner = false) {
  await lockAccountNotDeleting(tx, accountId);
  const [actor] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)))
    .for("share");
  if (!actor || (owner && actor.role !== "owner")) throw new TRPCError({ code: "FORBIDDEN" });
}

/** The revision fences the source and URL checked before credential preparation. */
export async function lockSetupDispatch(tx: Tx, accountId: string, actor: SetupActor) {
  await lockRemoteActor(tx, accountId, actor.userId, !!actor.onboarding);
  if (actor.onboarding)
    await lockOnboarding(
      tx,
      actor.userId,
      actor.onboarding.revision,
      accountId,
      actor.onboarding.step,
    );
}
