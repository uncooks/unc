import { z } from "zod";
import { normalizeBranchName } from "@/lib/git-ref";

const branch = z.string().refine((value) => {
  const parsed = normalizeBranchName(value);
  return parsed.ok && parsed.value === value;
});

const repositoryOwner = z.strictObject({
  provider: z.enum(["github", "gitlab"]),
  forgeOrigin: z.url(),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
});

export const goalBaseProvisionIntentSchema = z
  .strictObject({
    type: z.literal("GoalBaseProvisionIntent"),
    actorId: z.string().min(1).nullable(),
    intent: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("revoke") }),
      z.strictObject({
        kind: z.literal("grant"),
        remoteId: z.string().min(1),
        repoUrl: z.url(),
        repositoryOwner,
        branch,
        sourceRef: branch,
      }),
    ]),
  })
  .refine(({ actorId, intent }) => intent.kind === "revoke" || actorId !== null);
export type GoalBaseProvisionIntent = z.infer<typeof goalBaseProvisionIntentSchema>;

export const boundProvisionWitnessSchema = z.strictObject({
  remoteId: z.string().min(1),
  repositoryOwner,
  intentEventId: z.string().min(1),
  sourceSha: z
    .string()
    .regex(/^[a-f0-9]{40}$/i)
    .optional(),
});

export const baseBranchProvisionPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    branch: z.string().min(1),
    defaultBranch: z.string().min(1),
    repoUrl: z.string().min(1),
    bound: boundProvisionWitnessSchema.optional(),
  })
  .strict();
export type BaseBranchProvisionPayload = z.infer<typeof baseBranchProvisionPayloadSchema>;

/** A raw SHA and a literal branch must never share a provider interpretation. */
export function boundBaseProvisionSource(recipe: BaseBranchProvisionPayload): string {
  return recipe.bound?.sourceSha ?? `refs/heads/${recipe.defaultBranch}`;
}

export const firstStartProvisionEffectIdSchema = z.ulid().nullable();

export const firstStartRecoverySchema = z
  .object({
    provisionEffectId: firstStartProvisionEffectIdSchema,
    canonicalSpawnEffectId: z.ulid().nullable(),
    refusedSpawnEffectId: z.ulid(),
  })
  .strict();

export const firstStartPrerequisiteRefusalSchema = z
  .object({
    canonicalSpawnEffectId: z.ulid().nullable(),
    provision: z.union([baseBranchProvisionPayloadSchema, z.null(), z.literal("unverified")]),
  })
  .strict();

export type FirstStartPrerequisiteRefusal = z.infer<typeof firstStartPrerequisiteRefusalSchema>;

export const LOST_ORIGINAL_FIRST_START = "Resumed first start lost its original first start";
export const LEGACY_PROVISION_WAIT = "Waiting for base branch provisioning";

/** Arm and dispatch share the durable dependency contract. */
export function refineFirstStartProvision(
  payload: {
    firstStart?: boolean;
    firstStartRecovery?: z.infer<typeof firstStartRecoverySchema>;
    firstStartProvisionEffectId?: z.infer<typeof firstStartProvisionEffectIdSchema>;
  },
  ctx: z.RefinementCtx,
) {
  if (
    (payload.firstStartRecovery !== undefined ||
      payload.firstStartProvisionEffectId !== undefined) &&
    payload.firstStart !== true
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["firstStart"],
      message: "Provision intent requires first start",
    });
  }
  if (
    payload.firstStartRecovery !== undefined &&
    payload.firstStartProvisionEffectId !== undefined
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["firstStartRecovery"],
      message: "Recovery replaces the original provision dependency",
    });
  }
}
