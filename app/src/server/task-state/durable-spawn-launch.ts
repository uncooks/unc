import { codeTargetLaunchSchema } from "@/server/db/json-types";
import { z } from "zod";
import {
  gitConfigSchema,
  linkedRepoSchema,
  runtimeAdapterTypeSchema,
} from "@/server/runtime/protocol";

const credentialMetadata = {
  expiresAt: z.iso.datetime().nullable().optional(),
  credentialProjectId: z.string().min(1).optional(),
  coverageFence: z
    .object({
      integrationId: z.string().min(1),
      lifecycleRevision: z.number().int().nonnegative(),
      accessRevision: z.number().int().nonnegative(),
    })
    .strict()
    .nullable()
    .optional(),
};

export const durableLinkedRepoSchema = linkedRepoSchema.safeExtend(credentialMetadata);

/** Durable launch inputs contain sealed repository envelopes and no MCP bearer. */
export const durableSpawnLaunchSchema = z
  .object({
    initialPrompt: z.string(),
    codeTargetLaunch: codeTargetLaunchSchema.optional(),
    adapterType: runtimeAdapterTypeSchema,
    model: z.string().min(1),
    effort: z.string().optional(),
    jwtRole: z.enum(["manager", "coordinator", "worker"]),
    gitConfig: gitConfigSchema.safeExtend(credentialMetadata).nullable(),
    linkedRepos: z.array(durableLinkedRepoSchema).max(64),
  })
  .strict();

export type DurableSpawnLaunch = z.infer<typeof durableSpawnLaunchSchema>;
