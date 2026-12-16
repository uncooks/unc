import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { members } from "@/server/db/schema";
import { lockOnboarding } from "@/server/onboarding/progress";
import { CoverageChangedError } from "./coverage-changed-error";
import { lockGithubAppCredentialGeneration } from "./github-app/config";
import type { RemoteAnchor } from "./remote-connection";
import type { Tx } from "@/server/task-state/tx";

// Relay only the principal and admission versions. Never serialize the caller's staged token.
export const setupActorSchema = z.strictObject({
  userId: z.string().min(1),
  branchEdit: z
    .strictObject({
      memberId: z.string().min(1),
      appGeneration: z.string().nullable(),
      version: z.string().regex(/^[a-f0-9]{64}$/),
      deadline: z.number(),
    })
    .optional(),
  recovery: z
    .strictObject({
      memberId: z.string().min(1),
      appGeneration: z.string().optional(),
      version: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  onboarding: z
    .strictObject({ revision: z.number().int().nonnegative(), step: z.enum(["git", "project"]) })
    .optional(),
});
export type SetupActor = z.infer<typeof setupActorSchema>;

export function canRecover(role: string) {
  return role === "admin" || role === "owner";
}

export async function lockRemoteActor(
  tx: Tx,
  accountId: string,
  userId: string,
  owner = false,
  recovery?: SetupActor["recovery"],
  branchEdit?: SetupActor["branchEdit"],
) {
  await lockAccountNotDeleting(tx, accountId);
  const [actor] = await tx
    .select({ id: members.id, role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)))
    .for("share", recovery || branchEdit ? { noWait: true } : undefined);
  if (
    !actor ||
    (branchEdit && actor.id !== branchEdit.memberId) ||
    (owner && actor.role !== "owner") ||
    (recovery && (actor.id !== recovery.memberId || !canRecover(actor.role)))
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  return actor;
}

/** The revision fences the source and URL checked before credential preparation. */
export async function lockSetupDispatch(tx: Tx, accountId: string, actor: SetupActor) {
  await lockRemoteActor(
    tx,
    accountId,
    actor.userId,
    !!actor.onboarding,
    actor.recovery,
    actor.branchEdit,
  );
  if (actor.onboarding)
    await lockOnboarding(
      tx,
      actor.userId,
      actor.onboarding.revision,
      accountId,
      actor.onboarding.step,
    );
}

/** Use the issuer captured before minting, even on a different socket owner. */
export async function lockRemoteSetupDispatch(tx: Tx, anchor: RemoteAnchor, actor: SetupActor) {
  await lockSetupDispatch(tx, anchor.accountId, actor);
  const generation = actor.recovery ?? actor.branchEdit;
  if (generation && anchor.kind === "github_app") {
    const { appGeneration } = generation;
    if (
      !appGeneration ||
      (await lockGithubAppCredentialGeneration(tx, { noWait: true })) !== appGeneration
    )
      throw new CoverageChangedError();
  }
}
