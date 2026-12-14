import { z } from "zod";

export const baseBranchProvisionPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    branch: z.string().min(1),
    defaultBranch: z.string().min(1),
    repoUrl: z.string().min(1),
  })
  .strict();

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
