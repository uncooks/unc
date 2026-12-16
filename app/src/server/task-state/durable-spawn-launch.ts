import {
  savedGitRepoUrlSchema,
  verifiedRepositoryOwnerSchema,
} from "@/server/git/verified-repository-owner";
import { codeTargetLaunchSchema } from "@/server/db/json-types";
import { executionFetchCredentialWitnessSchema } from "@/server/git/remote-credential-contract";
import { z } from "zod";
import {
  gitConfigSchema,
  linkedRepoSchema,
  runtimeAdapterTypeSchema,
} from "@/server/runtime/protocol";

const credentialMetadata = {
  remoteCredential: executionFetchCredentialWitnessSchema.optional(),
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

function retainedCredential(input: {
  repoUrl: string;
  verifiedOwner?: z.infer<typeof verifiedRepositoryOwnerSchema>;
  gitToken?: object | null;
  authScheme: string | null;
}): boolean {
  return (input.gitToken == null) === (input.authScheme === null);
}

// Preserve historical effect and receipt parsing without permitting a v35
// repository envelope to cross the strict live command boundary.
const retainedRepositoryFields = {
  ...credentialMetadata,
  repoUrl: savedGitRepoUrlSchema,
  verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
};
export const durableLinkedRepoSchema = z
  .strictObject({ ...linkedRepoSchema.shape, ...retainedRepositoryFields })
  .refine(retainedCredential);
const durableGitConfigSchema = z
  .strictObject({ ...gitConfigSchema.shape, ...retainedRepositoryFields })
  .refine(retainedCredential);

/** Durable launch inputs contain sealed repository envelopes and no MCP bearer. */
export const durableSpawnLaunchSchema = z
  .object({
    initialPrompt: z.string(),
    codeTargetLaunch: codeTargetLaunchSchema.optional(),
    adapterType: runtimeAdapterTypeSchema,
    model: z.string().min(1),
    effort: z.string().optional(),
    jwtRole: z.enum(["manager", "coordinator", "worker"]),
    gitConfig: durableGitConfigSchema.nullable(),
    linkedRepos: z.array(durableLinkedRepoSchema).max(64),
  })
  .strict();

export type DurableSpawnLaunch = z.infer<typeof durableSpawnLaunchSchema>;
