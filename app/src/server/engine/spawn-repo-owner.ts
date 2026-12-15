import { z } from "zod";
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

export function spawnRepoOwner(repo: LinkedRepoOwner): LinkedRepoOwner {
  return {
    credentialProjectId: repo.credentialProjectId,
    repoUrl: repo.repoUrl,
    verifiedOwner: repo.verifiedOwner,
    ...(repo.dirName === undefined ? {} : { dirName: repo.dirName }),
    ...(repo.defaultBranch === undefined ? {} : { defaultBranch: repo.defaultBranch }),
  };
}
