import { appEpoch, lockCurrentBinding, type InstallationBinding } from "./installation-binding";
import { maintenanceMode, maintenanceRead, upgradeRun } from "@/server/runtime/maintenance";
import { githubAppCandidatesSql } from "../connection-candidates";
import { and, eq } from "drizzle-orm";
import { gitTokenBinding, sealSecret } from "@/lib/sealed-secret";
import { accountIntegrations } from "@/server/db/schema";
import { candidateFence, CoverageChangedError, type CoverageSource } from "@/server/git/connection";
import type { GitCredentialOperation } from "@/server/git/credentials";
import {
  GitProviderError,
  GithubAppAdministrationReadRequiredError,
  GithubAppTokenRefusedError,
  WebhookAdminUnavailableError,
} from "@/server/git/errors";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ForgeFrozenAuthority } from "@/server/integrations/forge/contracts";
import { brokerFor } from "@/server/kbs/key-broker";
import { GithubAppApiError, type InstallationToken, type InstallationTokenOptions } from "./client";
import { githubAppCoverageContainsSql, githubAppCoverageEligibleSql } from "./coverage";
import {
  GITHUB_APP_OPERATION_PERMISSIONS,
  hasPushPermissions,
  type GithubAppPermissions,
} from "./operation-permissions";
import { bumpInstallationReconcile } from "./reconcile-pending";

/**
 * Mints a repository-scoped installation token. Refusals queue an installation
 * reconcile; a 422 (permission the installation lacks) is `GithubAppTokenRefusedError`.
 */
export async function mintCoverageInstallationToken(
  db: AppDbOrTx,
  input: {
    binding: InstallationBinding;
    installationId: string;
    repoId: number;
    permissions: GithubAppPermissions;
    operation: GitCredentialOperation | null;
    mintFence?: InstallationTokenOptions["mintFence"];
    fresh?: boolean;
    requirePush?: boolean;
  },
): Promise<InstallationToken> {
  const { installationId, operation, mintFence } = input;
  // publicFetch sanitizes transport failures. Preserve only our local authority refusal.
  let refusal: CoverageChangedError | undefined;
  const guard: InstallationTokenOptions["mintFence"] = mintFence
    ? async (send) => {
        try {
          await mintFence(send);
        } catch (error) {
          if (error instanceof CoverageChangedError) refusal = error;
          throw error;
        }
      }
    : undefined;
  let token: InstallationToken;
  try {
    token = await getForgeTokenMinter().mintInstallationToken(Number(installationId), {
      binding: input.binding,
      repositoryIds: [input.repoId],
      permissions: input.permissions,
      fresh: input.fresh,
      ...(guard && { mintFence: guard }),
    });
  } catch (error) {
    if (refusal) throw refusal;
    const scope = maintenanceRead();
    const heldUpgrade =
      operation === "push" &&
      scope?.kind === "upgrade" &&
      scope.source === "github_app" &&
      scope.runId === upgradeRun() &&
      !!mintFence &&
      scope.forgeRepoId === String(input.repoId);
    if (heldUpgrade && error instanceof GithubAppApiError) throw error;
    const status = error instanceof GithubAppApiError ? error.status : null;
    if (status !== null && [401, 403, 404, 422].includes(status)) {
      const heldSigning =
        operation === "branch_rules" &&
        maintenanceMode() === "activation" &&
        scope?.kind === "signing" &&
        scope.runId === process.env.UNC_OBSERVER_RUN;
      if (!heldSigning && !heldUpgrade) {
        const current = await db.transaction(async (tx) => {
          if (!(await lockCurrentBinding(tx, installationId, input.binding))) return false;
          await bumpInstallationReconcile(tx, installationId, { inlineReconcile: false });
          return true;
        });
        if (!current) throw new CoverageChangedError();
      }
      if (operation === "branch_rules" && (status === 403 || status === 422)) {
        // The installation read distinguishes a permission upgrade from other mint refusals.
        const minter = getForgeTokenMinter();
        const checkBinding = async () => {
          if (
            !(await db.transaction((tx) => lockCurrentBinding(tx, installationId, input.binding)))
          ) {
            refusal = new CoverageChangedError();
            throw refusal;
          }
        };
        const diagnosticFence: InstallationTokenOptions["mintFence"] = heldSigning
          ? scope.automatic
            ? guard
            : undefined
          : async (send) => {
              await checkBinding();
              send();
            };
        const live = await minter
          .getInstallation(Number(installationId), undefined, diagnosticFence)
          .catch(() => {
            if (refusal) throw refusal;
            return null;
          });
        if (!heldSigning) await checkBinding();
        if (live?.permissions && !["read", "write"].includes(live.permissions.administration ?? ""))
          throw new GithubAppAdministrationReadRequiredError();
      }
      if (status === 422) throw new GithubAppTokenRefusedError();
      throw new GitProviderError("GitHub App installation token refused", status, "invalid");
    }
    throw new GitProviderError("GitHub App installation token request failed", status, "transient");
  }
  if (
    operation === "branch_rules" &&
    !["read", "write"].includes(token.permissions.administration ?? "")
  )
    throw new GithubAppAdministrationReadRequiredError();
  if (
    input.requirePush &&
    (!hasPushPermissions(token.permissions) ||
      (token.repositoryIds !== null &&
        (token.repositoryIds.length !== 1 || token.repositoryIds[0] !== input.repoId)))
  )
    throw new GithubAppTokenRefusedError();
  return token;
}

/**
 * App-side mint for a frozen installation authority, without any runtime: proves
 * the installation grants `operation` before a job waits for a runtime to run it.
 */
export async function probeGithubInstallationOperation(
  db: AppDbOrTx,
  frozen: ForgeFrozenAuthority,
  operation: GitCredentialOperation,
): Promise<void> {
  const permissions = GITHUB_APP_OPERATION_PERMISSIONS[operation];
  if (frozen.provider !== "github" || frozen.config.via !== "installation")
    throw new GitProviderError("GitHub App credential operation unavailable", null, "invalid");
  if (!permissions || "issue" in permissions)
    throw new GitProviderError("GitHub App credential operation unavailable", null, "invalid");
  const repoId = Number(frozen.repository.id);
  const { lifecycleRevision, accessRevision } = frozen;
  if (lifecycleRevision === null || accessRevision === null) throw new CoverageChangedError();
  const [integration] = await db
    .select({ epoch: appEpoch, installationId: accountIntegrations.externalId })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, frozen.config.integrationId),
        eq(accountIntegrations.accountId, frozen.accountId),
        eq(accountIntegrations.lifecycleRevision, lifecycleRevision),
        eq(accountIntegrations.accessRevision, accessRevision),
        githubAppCoverageEligibleSql(),
        githubAppCoverageContainsSql(frozen.repository.id),
      ),
    )
    .limit(1);
  if (!integration?.installationId || !Number.isSafeInteger(repoId))
    throw new CoverageChangedError();
  await mintCoverageInstallationToken(db, {
    binding: {
      epoch: integration.epoch,
      accountId: frozen.accountId,
      integrationId: frozen.config.integrationId,
    },
    installationId: integration.installationId,
    repoId,
    permissions,
    operation,
  });
}

export const githubAppCoverageSource: CoverageSource = {
  kind: "github_app",
  candidatesSql: githubAppCandidatesSql,
  async issueCredential(db, candidate, input) {
    if (input.op === "webhook_admin") throw new WebhookAdminUnavailableError();
    const operation =
      input.operation ??
      (input.op === "fetch" || input.op === "push"
        ? input.op
        : input.op === "provider_read"
          ? "validateCredentials"
          : null);
    const permissionSpec = operation ? GITHUB_APP_OPERATION_PERMISSIONS[operation] : null;
    const permissions =
      permissionSpec && "issue" in permissionSpec
        ? input.targetKind
          ? permissionSpec[input.targetKind]
          : null
        : permissionSpec;
    if (!permissions)
      throw new GitProviderError("GitHub App credential operation unavailable", null, "invalid");
    if (!candidate.forgeRepoId) throw new CoverageChangedError();
    const repoId = Number(candidate.forgeRepoId);
    const [integration] = await db
      .select({
        accountId: accountIntegrations.accountId,
        epoch: appEpoch,
        installationId: accountIntegrations.externalId,
      })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.id, candidate.integrationId),
          eq(accountIntegrations.lifecycleRevision, candidate.lifecycleRevision),
          eq(accountIntegrations.accessRevision, candidate.accessRevision),
          githubAppCoverageEligibleSql(),
          githubAppCoverageContainsSql(candidate.forgeRepoId),
        ),
      )
      .limit(1);
    if (!integration?.installationId || !Number.isSafeInteger(repoId))
      throw new CoverageChangedError();
    const token = await mintCoverageInstallationToken(db, {
      binding: {
        epoch: integration.epoch,
        accountId: integration.accountId,
        integrationId: candidate.integrationId,
      },
      installationId: integration.installationId,
      repoId,
      permissions,
      operation,
      fresh: input.fresh,
      requirePush: input.requirePush,
      mintFence: input.mintFence,
    });
    const key = await (await brokerFor(db, integration.accountId)).publicKey(integration.accountId);
    return {
      envelope: await sealSecret(
        key.publicKey,
        key.kid,
        token.token,
        gitTokenBinding("https://github.com"),
      ),
      authScheme: "github_token",
      principal: "github_app",
      expiresAt: token.expiresAt,
      coverageFence: candidateFence(candidate),
      authority: {
        kind: "app",
        integrationId: candidate.integrationId,
        coverageFence: candidateFence(candidate),
      },
    };
  },
};
