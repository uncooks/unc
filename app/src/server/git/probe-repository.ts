import type { SetupActor } from "./setup-actor";
import { externalMutationTransaction } from "@/server/external-failure/mutation-fence";
import "./repository-failure-hooks";
import { gitlabProjectId } from "./select-validation-credential";
import { and, eq, isNull, or } from "drizzle-orm";
import { projects } from "@/server/db/schema";
import { RuntimeIoInTransactionError } from "@/server/db/transaction-scope";
import {
  selectProjectConnections,
  assertCoverageFence,
  type ConnectionProjectInput,
} from "./connection";
import { resolveGitCredentialForSnapshot, readProjectPat } from "./credentials";
import {
  ProjectRepositoryMismatchError,
  ProviderCredentialBindingError,
  RepositoryIdLookupUnavailableError,
  RepositoryIdentityPreparationError,
} from "./errors";
import type { ForgeFrozenAuthority } from "@/server/integrations/forge/contracts";
import {
  credentialKeyFor,
  externalCauseGate,
  withExternalCause,
  externalFailureFromError,
  recordExternalFailure,
  repositoryScopeKey,
  promoteRepositoryUrlCauses,
  repositoryRepairWorkSql,
  repositoryRepairAuthorizedSql,
  ExternalAdmissionSupersededError,
} from "@/server/external-failure";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import type { GitActor, ResolvedGitCredential } from "@/server/git/credentials";
import { getDb } from "@/server/db/client";
import { createGitProviderForSnapshot } from "@/server/git/provider";
import {
  assertGitTransportProvider,
  effectiveGitRepoUrl,
  inferGitProvider,
} from "@/server/git/repo-url";
import { skipE2EBranchOperations } from "@/server/git/e2e-branch-operations";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Probe the repository through a runtime before storing its project row. */
export async function probeProjectRepository(
  accountId: string,
  repoUrl: string,
  envelope: SealedEnvelope | null,
  db: AppDbOrTx = getDb(),
  actor: GitActor = null,
  /** A coverage-issued credential, used when `envelope` is null. */
  credential?: ResolvedGitCredential,
  setupActor?: SetupActor,
): Promise<{ gitProvider: "github" | "gitlab"; defaultBranch: string; repoId?: string | null }> {
  const provider = inferGitProvider(repoUrl);
  if (skipE2EBranchOperations()) return { gitProvider: provider, defaultBranch: "main" };
  const endpoint = effectiveGitRepoUrl(repoUrl);
  assertGitTransportProvider(endpoint, provider);
  const proof = await (
    await createGitProviderForSnapshot(db, {
      accountId,
      provider,
      repoUrl,
      ...(envelope ? { envelope } : {}),
      ...(credential ? { credential } : {}),
      actor,
      setupActor,
    })
  ).probe();
  if (proof.gitProvider !== provider) throw new ProjectRepositoryMismatchError();
  if (!proof.repoId && new URL(repoUrl).protocol === "http:")
    throw new RepositoryIdLookupUnavailableError();
  return proof;
}

/** Lazy immutable-id repair is a root-only preparation, never a dispatch-fence side effect. */
export async function ensureProjectRepositoryId(
  db: AppDbOrTx,
  project: ConnectionProjectInput,
  authority?: ForgeFrozenAuthority,
  expectedRepoId: string | null | undefined = authority?.repository.id,
): Promise<string | null> {
  const stored = project.forgeRepoId?.trim();
  const known = stored === "" ? null : (stored ?? null);
  if (known) {
    if (expectedRepoId && known !== expectedRepoId) throw new ProjectRepositoryMismatchError();
    return known;
  }
  if (!project.repoUrl || !project.gitProvider || !project.defaultBranch) return null;
  if ("rollback" in db) throw new RuntimeIoInTransactionError("ProviderOp");
  const repoUrl = project.repoUrl,
    providerKind = project.gitProvider;
  const [connection] = await selectProjectConnections(db, [{ ...project, forgeRepoId: null }]);
  const targetRepoId = expectedRepoId ?? connection?.candidate?.forgeRepoId;
  const integrationId =
    authority?.config.via === "installation"
      ? authority.config.integrationId
      : connection?.candidate?.integrationId;
  const pat =
    authority?.config.via === "pat" || !integrationId ? await readProjectPat(db, project.id) : null;
  const credentialKey = pat
    ? credentialKeyFor(pat)
    : integrationId
      ? `${providerKind === "github" ? "app" : "gitlab_bot"}:${integrationId}`
      : "none";
  const urlScopeKey = repositoryScopeKey({
    provider: project.gitProvider,
    repoUrl: project.repoUrl,
  });
  const key = {
    accountId: project.accountId,
    system: project.gitProvider,
    scopeKey: urlScopeKey,
    credentialKey,
    workKind: "forge_repository_id_repair:probe",
  };
  const admission = await externalCauseGate(db, key, { projectId: project.id });
  try {
    return await withExternalCause(admission, async () => {
      const credential =
        pat ??
        (integrationId
          ? await resolveGitCredentialForSnapshot(db, {
              accountId: project.accountId,
              provider: providerKind,
              repoUrl,
              forgeRepoId: targetRepoId ?? null,
              projectId: project.id,
              selectedIntegrationId: integrationId,
              actor: null,
              op: "provider_read",
              operation: "probe",
            })
          : null);
      if (!credential) throw new ProviderCredentialBindingError();
      const provider = await createGitProviderForSnapshot(db, {
        accountId: project.accountId,
        provider: providerKind,
        repoUrl: repoUrl,
        credential,
        actor: null,
      });
      const id =
        credential.principal === "gitlab_bot"
          ? await gitlabProjectId(db, { accountId: project.accountId, repoUrl }, credential)
          : (await provider.probe()).repoId;
      if (!id) throw new RepositoryIdLookupUnavailableError();
      if (targetRepoId && id !== targetRepoId) throw new ProjectRepositoryMismatchError();
      const repairScopes = {
        accountId: project.accountId,
        credentialKey,
        urlScopeKey,
        repositoryScopeKey: repositoryScopeKey({ provider: providerKind, repoUrl, repoId: id }),
      };
      await externalMutationTransaction(
        db,
        async (tx) => {
          await assertCoverageFence(tx, credential.coverageFence);
          const [current] = await tx
            .select()
            .from(projects)
            .where(eq(projects.id, project.id))
            .for("no key update");
          if (
            !current ||
            current.accountId !== project.accountId ||
            current.repoUrl !== project.repoUrl ||
            current.gitProvider !== project.gitProvider ||
            (current.forgeRepoId?.trim() && current.forgeRepoId !== id)
          )
            throw new ProjectRepositoryMismatchError();
          if (current.forgeAutomationEpoch !== admission.repositoryScope?.projectScopeGeneration)
            throw new ExternalAdmissionSupersededError("key");
          if (credential.authority?.kind === "pat") {
            const live = await readProjectPat(tx, project.id);
            if (
              live?.authority?.kind !== "pat" ||
              live.authority.secretId !== credential.authority.secretId ||
              live.authority.secretUpdatedAt !== credential.authority.secretUpdatedAt
            )
              throw new ExternalAdmissionSupersededError("credential");
          }
          const repairObservation = {
            forgeRepoId: projects.forgeRepoId,
            repairWork: repositoryRepairWorkSql(repairScopes),
            repairAuthorized: repositoryRepairAuthorizedSql(admission),
          };
          // READ COMMITTED subqueries need a statement snapshot taken after the project lock is held.
          const [updated] = await tx
            .update(projects)
            .set({ forgeRepoId: id })
            .where(
              and(
                eq(projects.id, project.id),
                or(isNull(projects.forgeRepoId), eq(projects.forgeRepoId, "")),
              ),
            )
            .returning(repairObservation);
          const observed =
            updated ??
            (
              await tx.select(repairObservation).from(projects).where(eq(projects.id, project.id))
            )[0];
          if (!observed || observed.forgeRepoId !== id || !observed.repairAuthorized)
            throw new ExternalAdmissionSupersededError("key");
          if (
            observed.repairWork &&
            !(await promoteRepositoryUrlCauses(tx, { ...repairScopes, admission }))
          )
            throw new ExternalAdmissionSupersededError("key");
        },
        () => Promise.resolve([project.accountId]),
      );
      return id;
    });
  } catch (error) {
    if (error instanceof ExternalAdmissionSupersededError) throw error;
    if (error instanceof Error) {
      const report = externalFailureFromError(error);
      if (report) {
        // A probe's 404 confirms loss of repository access, not a missing work unit.
        if (report.failure.httpStatus === 404) report.failure.disposition = "access";
        await recordExternalFailure(db, report);
      }
      throw new RepositoryIdentityPreparationError(error, report?.failure.disposition ?? "unknown");
    }
    throw error;
  }
}
