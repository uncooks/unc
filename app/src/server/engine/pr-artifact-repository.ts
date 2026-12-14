import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { sameForgeSource } from "@/server/git/source-authority";
import type { z } from "zod";
import type { ArtifactRefData } from "@/server/db/json-types";
import type { PullRequestStatus } from "@/server/git/provider-types";

const repositorySchema = forgeSourceSchema;

export type PrArtifactRepository = z.infer<typeof repositorySchema>;
export type PrArtifactSource = PrArtifactRepository & { repoUrl: string; pullRequestId?: string };
export type VerifiedPrIdentity = Pick<PullRequestStatus, "id" | "number" | "webUrl">;
interface ArtifactIdentity {
  refData: ArtifactRefData;
  prNumber: number | null;
  prUrl: string | null;
}

/** A PR owns repository evidence independently of its changing head and the task's push history. */
export function authorizesPrArtifactRepository(
  artifact: ArtifactIdentity,
  source: PrArtifactSource,
  verified?: VerifiedPrIdentity,
): boolean {
  const frozen = repositorySchema.safeParse(artifact.refData.repository);
  return (
    frozen.success &&
    sameForgeSource(
      {
        ...frozen.data,
        ...(typeof artifact.refData.providerId === "string"
          ? { pullRequestId: artifact.refData.providerId }
          : {}),
      },
      { ...source, ...(verified ? { pullRequestId: verified.id } : {}) },
    ) &&
    (!verified || artifact.prNumber === verified.number)
  );
}

/** Caller supplies a fenced publication or corroborated provider PR identity before the write. */
export function withPrArtifactRepository(
  refData: ArtifactRefData,
  source: PrArtifactRepository,
): ArtifactRefData {
  const repository = repositorySchema.parse({
    provider: source.provider,
    host: source.host,
    forgeRepoId: source.forgeRepoId,
  });
  if (refData.repository !== undefined) {
    const frozen = repositorySchema.safeParse(refData.repository);
    if (!frozen.success || !sameForgeSource(frozen.data, repository))
      throw new Error("PR artifact repository changed");
  }
  return { ...refData, repository };
}
