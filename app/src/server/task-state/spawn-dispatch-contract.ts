import { legacyParkSchema } from "@/server/git/verified-repository-owner";
import { z } from "zod";
import { sealedEnvelopeSchema } from "@/lib/sealed-secret";
import { executionFetchCredentialWitnessSchema } from "@/server/git/remote-credential-contract";
import { verifiedRepositoryOwnerSchema } from "@/server/git/verified-repository-owner";

/** Token-free frozen identities retained by a final dispatch policy. */
export const spawnRepoOwnerSchema = z.strictObject({
  credentialProjectId: z.string().optional(),
  dirName: z.string().optional(),
  defaultBranch: z.string().optional(),
  repoUrl: z.string().min(1).max(4096),
  verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
});
export type LinkedRepoOwner = z.infer<typeof spawnRepoOwnerSchema>;

export const spawnCoverageSchema = z.array(
  z.object({
    integrationId: z.string(),
    lifecycleRevision: z.number(),
    accessRevision: z.number(),
  }),
);

const spawnRemoteCredentialSchema = z.strictObject({
  witness: executionFetchCredentialWitnessSchema,
  envelope: sealedEnvelopeSchema,
  owner: verifiedRepositoryOwnerSchema,
  linkedBranch: z.string().min(1).optional(),
  linkedDirectory: z.string().min(1).optional(),
});

export type SpawnRemoteCredential = z.infer<typeof spawnRemoteCredentialSchema>;

export const spawnRepoExpirySchema = z.strictObject({
  repoUrl: z.string(),
  expiresAt: z.iso.datetime().nullable(),
  legacyPark: legacyParkSchema.optional(),
  remote: spawnRemoteCredentialSchema.optional(),
});
export const spawnRepoExpiriesSchema = z.array(spawnRepoExpirySchema).max(65);
