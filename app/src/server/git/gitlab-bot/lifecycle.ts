import {
  grantedRepositoryProjects,
  publishRepositoryGrantLoss,
} from "@/server/git/repository-grant-loss";
import { GitProviderError } from "@/server/git/errors";
import type { ObserverHooks } from "../observer-scan";
import { bumpCredentialEpoch, clearExternalFailureCauses } from "@/server/external-failure";
import {
  lockAccountDeletionAuthority,
  lockAccountNotDeleting,
} from "@/server/db/account-deletion-authority";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { gitlabAccessCanPush } from "@/lib/gitlab-bot";
import { gitTokenBinding, type SealedEnvelope, type SealedSecretInput } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import {
  gitlabBotCoverageEntries,
  type GitlabBotConfig,
  type GitlabBotMembership,
  type IntegrationChangeKind,
} from "@/server/db/json-types";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accountKeys,
  projects,
  secrets,
} from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/connection";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { emitIntegrationChange } from "@/server/integrations/change-events";
import { requireSecretBinding } from "@/server/kbs/bindings";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import {
  deleteSecrets,
  getEnvelopeWithIdentity,
  putSealedSecret,
  SECRET_NAMES,
} from "@/server/kbs/secrets-store";
import {
  coverageFromMemberships,
  gitlabBotExternalId,
  parseGitlabBotConfig,
  sameMemberships,
} from "./config";
import { GITLAB_BOT_TOKEN_INVALID } from "./coverage";
import {
  gitlabHostOps,
  isGitlabTokenRejected,
  probeGitlabBot,
  unsavedBotCredential,
  type GitlabBotProbe,
} from "./host-ops";
import { armProjectWebhookReconciles, armUnresolvedGitlabProjects } from "./webhook-reconcile";

import { patSecretTimestamp } from "../pat-storage";
import {
  recordRepositoryObservationsInTransaction,
  type RepositoryObservation,
} from "../repository-conflict";
import { repositoryCoordinates } from "../repo-url";
import { isDeepStrictEqual } from "node:util";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

async function lockBotSlot(tx: Tx, accountId: string, id: string) {
  const [slot] = await tx
    .select({ secretId: secrets.id, updatedAt: patSecretTimestamp() })
    .from(secrets)
    .where(
      and(
        eq(secrets.accountId, accountId),
        eq(secrets.scope, "account"),
        eq(secrets.scopeId, id),
        eq(secrets.name, SECRET_NAMES.gitlabBotToken),
      ),
    )
    .for("share");
  if (!slot) throw new GitlabBotError("not_found");
  return slot;
}
export const GITLAB_BOT_REFRESH_ATTEMPTS = 3;

export type GitlabBotErrorReason =
  | "exists"
  | "not_found"
  | "project_not_in_account"
  | "bot_identity_changed"
  | "conflict"
  | "no_push_access";

export class GitlabBotError extends Error {
  constructor(readonly reason: GitlabBotErrorReason) {
    super(`GitLab bot: ${reason}`);
    this.name = "GitlabBotError";
  }
}

export interface GitlabBotAccessInput {
  mode: "all_projects" | "selected_projects";
  projectIds: string[];
}

function displayName(login: string): string {
  return `@${login}`;
}

/** Probe a browser-sealed token before it is stored. The token must be bound to the host origin. */
export async function probeUnsavedGitlabBot(
  db: AppDb,
  input: { accountId: string; host: string; token: SealedSecretInput },
  observe?: (observations: readonly RepositoryObservation[]) => void,
): Promise<GitlabBotProbe> {
  requireSecretBinding(input.token.envelope, gitTokenBinding(`https://${input.host}`));
  return probeGitlabBot(
    gitlabHostOps(db, {
      accountId: input.accountId,
      host: input.host,
      credential: unsavedBotCredential(input.token.envelope),
    }),
    observe,
  );
}

function hostObservations(host: string, observations: readonly RepositoryObservation[]) {
  const origin = gitTokenBinding(`https://${host}`).target;
  return observations.filter((entry) => {
    try {
      const repo = repositoryCoordinates(entry.repoUrl);
      return (
        entry.gitProvider === "gitlab" &&
        repo.gitProvider === "gitlab" &&
        entry.repoUrl.startsWith("https://") &&
        repo.origin === origin
      );
    } catch {
      return false;
    }
  });
}

/**
 * Probe again, then insert the row, its sealed token, its grants and a `bound`
 * event in one transaction. Any probe failure writes nothing.
 */
export async function createGitlabBot(
  db: AppDb,
  input: {
    accountId: string;
    userId: string;
    host: string;
    token: SealedSecretInput;
    access: GitlabBotAccessInput;
    /** Refuse a bot with no Developer+ membership: it could not push anywhere. */
    requirePush?: boolean;
  },
): Promise<{ integrationId: string; probe: GitlabBotProbe }> {
  let observations: readonly RepositoryObservation[] = [];
  const probe = await probeUnsavedGitlabBot(db, input, (observed) => {
    observations = observed;
  });
  if (
    input.requirePush &&
    !probe.namespaces.some((entry) => gitlabAccessCanPush(entry.accessLevel))
  )
    throw new GitlabBotError("no_push_access");
  const id = ulid();
  const now = new Date();
  const config: GitlabBotConfig = {
    host: input.host,
    botUserId: probe.botUserId,
    botLogin: probe.botLogin,
    tokenKind: probe.tokenKind,
    tokenExpiresAt: probe.tokenExpiresAt,
    coverageRefreshedAt: now.toISOString(),
    refreshSeq: 0,
    namespaces: probe.namespaces,
  };
  const projectIds =
    input.access.mode === "selected_projects" ? [...new Set(input.access.projectIds)] : [];
  try {
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, input.accountId);
      if (projectIds.length > 0) {
        const rows = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.accountId, input.accountId), inArray(projects.id, projectIds)));
        if (rows.length !== projectIds.length) throw new GitlabBotError("project_not_in_account");
      }
      const [row] = await tx
        .insert(accountIntegrations)
        .values({
          id,
          accountId: input.accountId,
          provider: "gitlab_bot",
          externalId: gitlabBotExternalId(input.host, probe.botUserId),
          config,
          coverage: coverageFromMemberships(probe.namespaces),
          accessMode: input.access.mode,
          displayName: displayName(probe.botLogin),
          createdBy: input.userId,
          healthCheckedAt: now,
        })
        .returning();
      if (!row) throw new GitlabBotError("exists");
      await putSealedSecret(tx, {
        accountId: input.accountId,
        scope: "account",
        scopeId: id,
        name: SECRET_NAMES.gitlabBotToken,
        envelope: input.token.envelope,
        last4: input.token.last4,
      });
      if (probe.canPush !== undefined) {
        config.writeEvidence = {
          ...(await lockBotSlot(tx, input.accountId, id)),
          canPush: probe.canPush,
        };
        await tx.update(accountIntegrations).set({ config }).where(eq(accountIntegrations.id, id));
      }
      if (projectIds.length > 0)
        await tx.insert(accountIntegrationProjects).values(
          projectIds.map((projectId) => ({
            accountId: input.accountId,
            accountIntegrationId: id,
            projectId,
          })),
        );

      await emitIntegrationChange(tx, {
        accountId: input.accountId,
        integrationId: id,
        provider: "gitlab_bot",
        kind: "bound",
        lifecycleRevision: row.lifecycleRevision,
        accessRevision: row.accessRevision,
      });
      await recordRepositoryObservationsInTransaction(
        tx,
        input.accountId,
        hostObservations(input.host, observations),
      );
    });
  } catch (error) {
    if (error instanceof Error && isUniqueViolation(error)) throw new GitlabBotError("exists");
    throw error;
  }
  return { integrationId: id, probe };
}

/**
 * After a bot's revision bump: drop the hook denials that name it and arm a
 * due-now hook reconcile for each of those projects, in the bump's transaction.
 */
async function releaseWebhookDenials(tx: Tx, integrationId: string): Promise<void> {
  const cleared = await tx
    .update(projects)
    .set({ webhookBotDenied: null })
    .where(sql`${projects.webhookBotDenied}->>'integrationId' = ${integrationId}`)
    .returning({ id: projects.id });
  await armProjectWebhookReconciles(
    tx,
    cleared.map((row) => row.id),
  );
}

export type RefreshOutcome =
  | { kind: "synced"; changed: boolean; namespaces: GitlabBotMembership[] }
  | { kind: "token_invalid"; changed: boolean };

interface RefreshSnapshot {
  accountId: string;
  config: GitlabBotConfig;
  lifecycleRevision: number;
  accessRevision: number;
}

async function readSnapshot(db: AppDb, integrationId: string): Promise<RefreshSnapshot> {
  const [row] = await db
    .select({
      accountId: accountIntegrations.accountId,
      provider: accountIntegrations.provider,
      config: accountIntegrations.config,
      lifecycleRevision: accountIntegrations.lifecycleRevision,
      accessRevision: accountIntegrations.accessRevision,
    })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, integrationId))
    .limit(1);
  const config = row?.provider === "gitlab_bot" ? parseGitlabBotConfig(row.config) : null;
  if (!row || !config) throw new GitlabBotError("not_found");
  return { ...row, config };
}

type Fetched = (
  | { ok: true; probe: GitlabBotProbe }
  | { ok: false }
  | { failure: Error; accounted: boolean }
) & {
  slot: { secretId: string; updatedAt: string };
  envelope: SealedEnvelope;
  observations: readonly RepositoryObservation[];
};

async function fetchState(
  db: AppDb,
  integrationId: string,
  snapshot: RefreshSnapshot,
  observer?: ObserverHooks,
): Promise<Fetched | "stale"> {
  const stored = await getEnvelopeWithIdentity(
    db,
    { scope: "account", scopeId: integrationId, name: SECRET_NAMES.gitlabBotToken },
    { exactTimestamp: true },
  );
  if (!stored) throw new GitlabBotError("not_found");
  const { envelope } = stored;
  const slot = { secretId: stored.secretId, updatedAt: stored.secretUpdatedAt };
  const ops = gitlabHostOps(db, {
    accountId: snapshot.accountId,
    host: snapshot.config.host,
    credential: {
      ...unsavedBotCredential(envelope),
      coverageFence: {
        integrationId,
        lifecycleRevision: snapshot.lifecycleRevision,
        accessRevision: snapshot.accessRevision,
      },
    },
  });
  const evidence: { observations: readonly RepositoryObservation[]; accounted: boolean } = {
    observations: [],
    accounted: false,
  };
  try {
    const identity = await ops.identity();
    if (identity.userId !== snapshot.config.botUserId || !identity.bot)
      throw new GitlabBotError("bot_identity_changed");
    observer?.beginEnumeration();
    const probe = await probeGitlabBot(
      { ...ops, identity: () => Promise.resolve(identity) },
      (observed, accounted) => {
        evidence.observations = observed;
        evidence.accounted = accounted === true;
      },
      !!observer,
    );
    return { ok: true, probe, slot, envelope, observations: evidence.observations };
  } catch (error) {
    if (
      (error instanceof RuntimeRequiredError ||
        (error instanceof GitProviderError && !error.wireProvider)) &&
      error.mutationUnsent
    )
      await observer?.observe([]);
    if (error instanceof CoverageChangedError) return "stale";
    if (error instanceof Error && isGitlabTokenRejected(error))
      return { ok: false, slot, envelope, observations: evidence.observations };
    if ((evidence.observations.length || evidence.accounted) && error instanceof Error)
      return { failure: error, slot, envelope, ...evidence };
    throw error;
  }
}

async function settleBotObservations(
  db: AppDb,
  integrationId: string,
  snapshot: RefreshSnapshot,
  fetched: Fetched,
  observer?: ObserverHooks,
) {
  const observations = hostObservations(snapshot.config.host, fetched.observations);
  await observer?.observe(
    observations,
    ("failure" in fetched ? fetched.accounted : fetched.ok) &&
      observations.length === fetched.observations.length,
  );
  if (observer && observations.length !== fetched.observations.length)
    throw new GitlabBotError("conflict");
  if (!observations.length) return;
  const committed = await db.transaction(async (tx) => {
    const account = await lockAccountDeletionAuthority(tx, snapshot.accountId);
    if (account.deletionStartedAt) return;
    await lockAccountKeyGenerations(tx, snapshot.accountId);
    const [row] = await tx
      .select({ config: accountIntegrations.config })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.id, integrationId),
          eq(accountIntegrations.accountId, snapshot.accountId),
          eq(accountIntegrations.provider, "gitlab_bot"),
        ),
      )
      .for("share");
    const config = parseGitlabBotConfig(row?.config ?? null);
    if (config?.host !== snapshot.config.host || config.botUserId !== snapshot.config.botUserId)
      return;
    const identity = {
      scope: "account" as const,
      scopeId: integrationId,
      name: SECRET_NAMES.gitlabBotToken,
    };
    // Lock the physical slot before comparing the full envelope; resealing may
    // retain its logical update timestamp.
    if (!isDeepStrictEqual(fetched.slot, await lockBotSlot(tx, snapshot.accountId, integrationId)))
      return;
    const stored = await getEnvelopeWithIdentity(tx, identity, { exactTimestamp: true });
    if (!isDeepStrictEqual(stored?.envelope, fetched.envelope)) return;
    const [key] = await tx
      .select({ status: accountKeys.status, retire: accountKeys.retireRequestedAt })
      .from(accountKeys)
      .where(
        and(
          eq(accountKeys.id, fetched.envelope.kid),
          eq(accountKeys.accountId, snapshot.accountId),
        ),
      );
    if (!key || key.retire || !["active", "retiring"].includes(key.status)) return;
    await observer?.before(tx);
    await recordRepositoryObservationsInTransaction(tx, snapshot.accountId, observations);
    return true;
  });
  if (observer && !committed) throw new GitlabBotError("conflict");
}

/**
 * Re-read identity and direct memberships, then write them under the row lock
 * when `refreshSeq` still matches the snapshot. Every write increments
 * `refreshSeq`. A change of eligibility state bumps `lifecycleRevision`, emits
 * `synced` or `sync_failed`, and releases hook denials naming the bot.
 */
export async function refreshGitlabBot(
  db: AppDb,
  input: {
    integrationId: string;
    observer?: ObserverHooks;
    hooks?: { afterFetch?: () => Promise<void> };
  },
): Promise<RefreshOutcome> {
  for (let attempt = 0; attempt < GITLAB_BOT_REFRESH_ATTEMPTS; attempt += 1) {
    const snapshot = await readSnapshot(db, input.integrationId);
    const fetched = await fetchState(db, input.integrationId, snapshot, input.observer);
    if (fetched === "stale") {
      if (input.observer) break;
      continue;
    }
    await input.hooks?.afterFetch?.();
    await settleBotObservations(db, input.integrationId, snapshot, fetched, input.observer);
    if ("failure" in fetched) throw fetched.failure;
    const outcome = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, input.integrationId))
        .limit(1)
        .for("update");
      const current = row?.provider === "gitlab_bot" ? parseGitlabBotConfig(row.config) : null;
      if (!row || !current) throw new GitlabBotError("not_found");
      if (current.refreshSeq !== snapshot.config.refreshSeq) return null;
      const now = new Date();
      if (!isDeepStrictEqual(fetched.slot, await lockBotSlot(tx, row.accountId, row.id)))
        return null;
      await input.observer?.before(tx);
      const currentCoverage = gitlabBotCoverageEntries(row.coverage);
      let config: GitlabBotConfig;
      let coverage = currentCoverage;
      let healthError: string | null;
      if (fetched.ok) {
        const { probe } = fetched;
        if (current.writeEvidence && probe.canPush === undefined)
          throw new GitlabBotError("conflict");
        config = {
          ...current,
          ...(probe.canPush === undefined
            ? {}
            : { writeEvidence: { ...fetched.slot, canPush: probe.canPush } }),
          botLogin: probe.botLogin,
          tokenKind: probe.tokenKind,
          tokenExpiresAt: probe.tokenExpiresAt,
          namespaces: probe.namespaces,
          coverageRefreshedAt: now.toISOString(),
          refreshSeq: current.refreshSeq + 1,
        };
        coverage = coverageFromMemberships(probe.namespaces);
        healthError = null;
      } else {
        config = { ...current, refreshSeq: current.refreshSeq + 1 };
        healthError = GITLAB_BOT_TOKEN_INVALID;
      }
      const changed =
        !isDeepStrictEqual(current.writeEvidence, config.writeEvidence) ||
        !sameMemberships(current.namespaces, config.namespaces) ||
        !sameMemberships(currentCoverage, coverage) ||
        current.botLogin !== config.botLogin ||
        current.tokenExpiresAt !== config.tokenExpiresAt ||
        row.healthError !== healthError;
      const lifecycleRevision = row.lifecycleRevision + (changed ? 1 : 0);
      await tx
        .update(accountIntegrations)
        .set({
          config,
          coverage,
          healthError,
          healthCheckedAt: now,
          displayName: displayName(config.botLogin),
          lifecycleRevision,
          updatedAt: now,
        })
        .where(eq(accountIntegrations.id, row.id));
      if (changed) {
        const kind: IntegrationChangeKind = fetched.ok ? "synced" : "sync_failed";
        await emitIntegrationChange(tx, {
          accountId: row.accountId,
          integrationId: row.id,
          provider: "gitlab_bot",
          kind,
          lifecycleRevision,
          accessRevision: row.accessRevision,
        });
        await releaseWebhookDenials(tx, row.id);
      }
      if (fetched.ok) {
        await bumpCredentialEpoch(tx, row.accountId, `gitlab_bot:${row.id}`);
        await clearExternalFailureCauses(
          tx,
          { accountId: row.accountId, credentialKey: `gitlab_bot:${row.id}` },
          "bot_refreshed",
        );
        await armUnresolvedGitlabProjects(tx, row.accountId);
      }
      await input.observer?.after(tx, fetched.ok ? "complete" : "incomplete");
      return fetched.ok
        ? ({ kind: "synced", changed, namespaces: config.namespaces } as const)
        : ({ kind: "token_invalid", changed } as const);
    });
    if (outcome) return outcome;
    if (input.observer) break;
  }
  throw new GitlabBotError("conflict");
}

/** Deletes the row, its token and writes `removed`, all under the row lock. */
export async function removeGitlabBot(db: AppDb, integrationId: string): Promise<void> {
  const lost = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: accountIntegrations.id, provider: accountIntegrations.provider })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, integrationId))
      .limit(1)
      .for("update");
    if (row?.provider !== "gitlab_bot") throw new GitlabBotError("not_found");
    const projectIds = await grantedRepositoryProjects(tx, integrationId);
    const [deleted] = await tx
      .delete(accountIntegrations)
      .where(eq(accountIntegrations.id, integrationId))
      .returning();
    if (!deleted) throw new GitlabBotError("not_found");
    await deleteSecrets(tx, "account", integrationId, [SECRET_NAMES.gitlabBotToken]);
    await emitIntegrationChange(tx, {
      accountId: deleted.accountId,
      integrationId,
      provider: "gitlab_bot",
      kind: "removed",
      lifecycleRevision: deleted.lifecycleRevision,
      accessRevision: deleted.accessRevision,
    });
    return projectIds;
  });
  await publishRepositoryGrantLoss(db, lost);
}
