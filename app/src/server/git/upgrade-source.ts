import { type Clearance, checkpoint, observerKey, serializeUpgrade } from "./upgrade-checkpoint";
import { observerInventory } from "./observer-inventory";
import { isDeepStrictEqual } from "node:util";
import { upgradeRun, type UpgradeScope } from "../runtime/maintenance";
import type { RuntimeCommandBody } from "../runtime/protocol";
import { observerClock } from "./observer-inventory";
import { upgradeReceipt } from "./upgrade-state";
import { CoverageChangedError } from "./coverage-changed-error";

import { and, eq, sql } from "drizzle-orm";
import { bindingMatches, gitTransportTokenBinding } from "@/lib/sealed-secret";
import {
  instanceSettings,
  projectGitRemotes,
  projects,
  accountKeys,
  secrets,
  accountIntegrations,
  accountIntegrationProjects,
} from "@/server/db/schema";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "../kbs/secrets-store";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { legacyOriginId, legacyPatId } from "./legacy-authority";
import { effectiveGitRepoUrl, repositoryCoordinates } from "./repo-url";
import { selectProjectConnections } from "./connection";
import { lockRemoteCoverage, savedUpgradeCandidate } from "./remote-connection";
import { lockGithubAppCredentialGeneration } from "./github-app/config";
import type { Tx } from "./backfill-evidence";
import type { UpgradeState } from "./upgrade-state";
import { parsePatConfig } from "./pat-storage";

export async function lockUpgradeOwner(
  tx: Tx,
  accountId: string,
  projectId: string,
  issuer: string | null,
) {
  await tx.execute(sql`set local time zone 'UTC'`);
  await lockRemoteCoverage(tx, accountId, {
    sessionGate: async () => {
      if ((await lockGithubAppCredentialGeneration(tx, { noWait: true })) !== issuer)
        throw new Error("Issuer changed");
    },
    nonWaiting: true,
  });
  const [project] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, accountId)))
    .for("update", { noWait: true });
  if (!project || project.canvasDeletionStartedAt) throw new Error("Owner changed");
  await tx.execute(
    sql`select id from project_git_remotes where project_id=${projectId} for update nowait`,
  );
  await tx.execute(
    sql`select id from secrets where scope='project' and scope_id=${projectId} and name='git_token' for update nowait`,
  );
  return project;
}

/** Never return a transferable credential for a different source after a retry. */
export async function upgradeInput(tx: Tx, p: typeof projects.$inferSelect, moved?: string) {
  const { id: projectId, accountId, forgeRepoId } = p;
  if (!p.repoUrl || !forgeRepoId || p.canvasDeletionStartedAt) return null;
  const [remote] = await tx
    .select()
    .from(projectGitRemotes)
    .where(eq(projectGitRemotes.id, legacyOriginId({ projectId, accountId })));
  if (
    !remote ||
    remote.repositoryConflictRevision ||
    remote.repoUrl !== p.repoUrl ||
    remote.gitProvider !== p.gitProvider ||
    remote.forgeRepoId !== forgeRepoId ||
    remote.defaultBranch !== p.defaultBranch ||
    remote.projectId !== projectId ||
    remote.accountId !== accountId ||
    !["quarantined", "attached"].includes(remote.state)
  )
    return null;
  const repo = repositoryCoordinates(effectiveGitRepoUrl(remote.repoUrl));
  const base = { accountId, projectId, repo, remote, forgeRepoId };
  const frozen = [
    remote,
    p.gitTokenLogin,
    p.gitTokenEmail,
    p.webhookId,
    p.webhookIntegrationId,
    p.webhookBotDenied,
    p.forgeAutomation,
    p.forgeAutomationEpoch,
    p.webhookSecret,
  ];
  const identity = moved
    ? { scope: "account" as const, scopeId: moved, name: SECRET_NAMES.gitPatToken }
    : { scope: "project" as const, scopeId: projectId, name: SECRET_NAMES.gitToken };
  const [slot] = await tx
    .select()
    .from(secrets)
    .where(
      and(
        eq(secrets.scope, identity.scope),
        eq(secrets.scopeId, identity.scopeId),
        eq(secrets.name, identity.name),
      ),
    );
  // A project token may exist solely to administer webhooks. Preserve scalar
  // selection even when the winning native connection cannot be verified.
  const [selected] = await selectProjectConnections(tx, [{ ...p, hasGitToken: !!slot }]);
  if (!selected?.kind) return null;
  if (selected.candidate) {
    if (moved) return null;
    const native = await savedUpgradeCandidate(tx, {
      accountId,
      projectId,
      repoUrl: repo.repoUrl,
      forgeRepoId,
    });
    if (
      !native ||
      native.anchor.kind !== selected.kind ||
      native.anchor.integrationId !== selected.integrationId ||
      native.anchor.kind === "pat"
    )
      return null;
    const source: NonNullable<UpgradeState["source"]> = {
      kind: native.anchor.kind,
      id: native.anchor.integrationId,
      binding: hashTaskStatePayload([...frozen, native]),
    };
    return { ...base, source, native, pat: null };
  }
  if (slot) {
    const stored = await getEnvelopeWithIdentity(tx, identity, { exactTimestamp: true });
    if (
      slot.accountId !== accountId ||
      !stored ||
      !bindingMatches(stored.envelope.bind, gitTransportTokenBinding(remote.repoUrl))
    )
      return null;
    const [key] = await tx
      .select()
      .from(accountKeys)
      .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.id, slot.kid)));
    if (
      !key ||
      key.retireRequestedAt ||
      !["active", "retiring"].includes(key.status) ||
      Date.parse(stored.secretUpdatedAt) > Date.now()
    )
      return null;
    const id = legacyPatId(
      { accountId, projectId },
      { secretId: slot.id, secretUpdatedAt: slot.updatedAt.toISOString() },
    );
    const [integration] = await tx
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, id));
    const config = parsePatConfig(integration?.config);
    if (moved) {
      const grants = await tx
        .select()
        .from(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, id));
      if (
        id !== moved ||
        !integration ||
        integration.accountId !== accountId ||
        integration.accessMode !== "selected_projects" ||
        integration.disabledAt ||
        integration.teardownPendingAt ||
        integration.healthError ||
        integration.provider !== "git_pat" ||
        !config?.verifiedSecret ||
        config.verifiedSecret.id !== slot.id ||
        config.verifiedSecret.updatedAt !== stored.secretUpdatedAt ||
        grants.length !== 1 ||
        grants[0]?.projectId !== projectId ||
        grants[0].accountId !== accountId
      )
        return null;
    } else if (integration) return null;
    const source = {
      kind: "project_pat" as const,
      id,
      binding: hashTaskStatePayload([
        ...frozen,
        slot,
        stored.secretUpdatedAt,
        key.id,
        key.status,
        key.publicKey,
        integration,
      ]),
    };
    return { ...base, source, pat: { stored, slot, config, integration }, native: null };
  }
  return null;
}
export type UpgradeInput = NonNullable<Awaited<ReturnType<typeof upgradeInput>>>;

export async function lockedAttempt(tx: Tx, scope: UpgradeScope) {
  await serializeUpgrade(tx);
  const [row] = await tx
    .select()
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "git_upgrade"))
    .for("share", { noWait: true });
  const receipt = upgradeReceipt.parse(row?.value);
  if (!receipt.converted || receipt.run !== scope.runId || receipt.run !== upgradeRun())
    throw new CoverageChangedError();
  const project = await lockUpgradeOwner(tx, scope.accountId, scope.projectId, receipt.issuer);
  const state = project.gitUpgrade;
  if (state?.attempt !== scope.attempt || state.status !== "checking" || state.run !== scope.runId)
    throw new CoverageChangedError();
  const input = await upgradeInput(tx, project, state.moved);
  if (
    !input ||
    !isDeepStrictEqual(input.source, state.source) ||
    scope.repoUrl !== input.repo.repoUrl ||
    scope.source !== input.source.kind ||
    scope.forgeRepoId !== input.forgeRepoId ||
    !state.until ||
    state.until <= (await observerClock(tx))
  )
    throw new CoverageChangedError();
  const record = await checkpoint(tx, receipt);
  const owner = record.owners.find((o) => o.id === project.id);
  if (owner?.connection?.attempt !== scope.attempt || owner.connection.reply)
    throw new CoverageChangedError();
  await checkConnectionOwner(tx, owner, input, state);
  return { input, state, project, receipt, until: state.until };
}

export async function checkConnectionOwner(
  tx: Tx,
  owner: Clearance["owners"][number],
  input: UpgradeInput,
  state: UpgradeState,
) {
  if (!isDeepStrictEqual(owner.current, input.source) || !!owner.moved !== !!state.moved)
    throw new CoverageChangedError();
  if (owner.moved) {
    const row = (await observerInventory(tx, true)).observers.find((a) => a.id === state.moved);
    if (!row || hashTaskStatePayload(observerKey(row)) !== owner.moved)
      throw new CoverageChangedError();
  }
}

export async function assertUpgradeDispatch(
  tx: Tx,
  scope: UpgradeScope,
  command?: RuntimeCommandBody,
) {
  const { input, state, until } = await lockedAttempt(tx, scope);
  if (
    command?.type !== "ProviderOp" ||
    command.repoUrl !== scope.repoUrl ||
    command.provider !== input.repo.gitProvider
  )
    throw new CoverageChangedError();
  const { op, token } = command;
  if (input.native?.anchor.kind === "github_app") {
    if (
      op.type !== "probe" ||
      state.mint !== hashTaskStatePayload([token]) ||
      op.expectedRepositoryId !== input.forgeRepoId
    )
      throw new CoverageChangedError();
  } else {
    if (
      op.type !== "verifyGitPatRepository" ||
      !op.cutoverExpiry ||
      op.expectedRepositoryId !== input.forgeRepoId ||
      !isDeepStrictEqual(token, input.pat?.stored.envelope ?? input.native?.envelope)
    )
      throw new CoverageChangedError();
    const grant = input.native?.anchor.grant;
    if (
      !isDeepStrictEqual(
        op.bot,
        grant ? { kind: grant.kind, path: grant.path, userId: grant.userId } : undefined,
      )
    )
      throw new CoverageChangedError();
  }
  return until;
}
