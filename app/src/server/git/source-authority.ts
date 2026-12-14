import {
  forgeSourceSchema,
  type ForgeSource,
  type ForgeSourceObservation,
} from "./source-authority-schema";
export type { ForgeSource, ForgeSourceObservation } from "./source-authority-schema";
import { canonicalRepoUrl } from "./repo-url";
import { resolveProjectRepositoryId } from "./connection";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ConnectionProjectInput } from "./connection";
import type { SourceRepositoryIdentity } from "@/server/db/json-types";

/** Project-independent projection of evidence frozen by a push/publication owner. */
export function frozenForgeSource(repository: SourceRepositoryIdentity): ForgeSource | null {
  if (!repository.forgeRepoId) return null;
  return forgeSourceSchema.parse({
    provider: repository.provider,
    host: new URL(canonicalRepoUrl(repository.repoUrl)).host,
    forgeRepoId: repository.forgeRepoId,
  });
}

/** Paths, PR numbers and SHAs never substitute for immutable provider identity. */
export function sameForgeSource(
  frozen: ForgeSourceObservation | null | undefined,
  observed: ForgeSourceObservation | null | undefined,
): boolean {
  return Boolean(
    frozen &&
    observed &&
    frozen.provider === observed.provider &&
    frozen.host === observed.host &&
    frozen.forgeRepoId === observed.forgeRepoId &&
    (!frozen.pullRequestId ||
      !observed.pullRequestId ||
      frozen.pullRequestId === observed.pullRequestId),
  );
}

/** Caller supplies the project protected by its authenticated source/connection fence. */
export async function projectForgeSource(
  db: AppDb | Tx,
  project: ConnectionProjectInput,
): Promise<(ForgeSource & { repoUrl: string }) | null> {
  const forgeRepoId = await resolveProjectRepositoryId(db, project);
  if (!forgeRepoId || !project.repoUrl || !project.gitProvider) return null;
  return {
    provider: project.gitProvider,
    host: new URL(canonicalRepoUrl(project.repoUrl)).host,
    forgeRepoId,
    repoUrl: project.repoUrl,
  };
}
