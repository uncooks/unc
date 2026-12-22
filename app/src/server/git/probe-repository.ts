import type { SealedEnvelope } from "@/lib/sealed-secret";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { ProjectRepositoryMismatchError, RepositoryIdLookupUnavailableError } from "./errors";
import { createGitProviderForSnapshot } from "./provider";
import { assertGitTransportProvider, effectiveGitRepoUrl, inferGitProvider } from "./repo-url";
import type { SetupActor } from "./setup-actor";

/** First run probes one unsaved, explicitly supplied PAT for the default branch. */
export async function probeProjectRepository(
  accountId: string,
  repoUrl: string,
  envelope: SealedEnvelope,
  db: AppDbOrTx,
  setupActor?: SetupActor,
) {
  const provider = inferGitProvider(repoUrl);
  const endpoint = effectiveGitRepoUrl(repoUrl);
  assertGitTransportProvider(endpoint, provider);
  const client = await createGitProviderForSnapshot(db, {
    accountId,
    provider,
    repoUrl,
    envelope,
    setupActor,
  });
  const proof = await client.probe();
  if (proof.gitProvider !== provider) throw new ProjectRepositoryMismatchError();
  if (!proof.repoId && new URL(repoUrl).protocol === "http:")
    throw new RepositoryIdLookupUnavailableError();
  return proof;
}
