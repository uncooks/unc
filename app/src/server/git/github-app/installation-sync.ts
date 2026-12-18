import { readRegisteredForgeApp } from "@/server/e2e/forge-network";
import {
  installationLockSql,
  appEpoch,
  sameBinding,
  currentBinding,
  lockCurrentBinding,
  type InstallationBinding,
} from "./installation-binding";
import type { ObserverHooks } from "../observer-scan";
import { forgeDueSuppressedSql } from "../forge-due-sql";
import { forgeDueCall, captureForgeDueEvidence, forgeOptionalRead } from "../forge-retry";
import { bumpCredentialEpoch, clearExternalFailureCauses } from "@/server/external-failure";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { getForgeTokenMinter } from "../forge-token-minter";
import { and, eq, sql, getColumns } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  githubAppCoverageEntries,
  githubAppInstallationConfigSchema,
} from "@/server/db/json-types";
import type {
  AccountIntegrationCoverageEntry,
  GithubAppCoverageEntry,
  GithubAppInstallationConfig,
  GithubAppCapabilities,
  IntegrationChangeKind,
} from "@/server/db/json-types";
import { accounts, accountIntegrations, githubAppInstallationReconciles } from "@/server/db/schema";
import { emitIntegrationChange } from "@/server/integrations/change-events";
import type { GithubAppInstallation, GithubAppMetadata } from "./client";
import { githubAppIdentity, nextCapabilitySnapshot } from "./capabilities";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@/lib/json-value";
import {
  GithubOperationFailedError,
  GithubPartialRepositoryListError,
  getGithubInstallation,
  githubOperationSignal,
  listInstallationRepositories,
  type GithubInstallationsDeps,
} from "./installations";
import {
  githubAppEnvOverrideActive,
  lockGithubAppCredentialGeneration,
  readGithubAppCredentialGeneration,
} from "./config";
import {
  recordRepositoryObservationsInTransaction,
  repositoryObservationCandidatesSql,
  type RepositoryObservation,
} from "../repository-conflict";
import {
  bumpInstallationReconcile,
  retireInstallationDemand,
  liveDeadline,
  lockLiveInstallationClaim,
  keepInstallationReconcilePending,
  lockInstallationReconcile,
  lockReconcileUnlessCandidates,
  recordInstallationReconciled,
  type ReconcileState,
} from "./reconcile-pending";

export type SyncTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

import { GITHUB_APP_SYNC_FAILED } from "./coverage";

export { GITHUB_APP_SYNC_FAILED };
export const INSTALLATION_SYNC_ATTEMPTS = 3;

export class InstallationSyncError extends Error {
  constructor(
    /** `github`: GitHub failed or answered unexpectedly. `deadline`: the 90 s budget ran out. `conflict`: the fence stayed stale. */
    readonly reason: "github" | "deadline" | "conflict",
    options?: ErrorOptions,
  ) {
    super(`GitHub App installation sync failed: ${reason}`, options);
    this.name = "InstallationSyncError";
  }
}

export class InstallationIssuerConflict extends InstallationSyncError {
  constructor() {
    super("conflict");
  }
}

export interface InstallationFetchAuthority {
  epoch: number;
  accountId: string;
  integrationId: string;
  generation: string;
}

/**
 * A webhook receipt finished in the sync's write transaction. `lock` runs after
 * the advisory lock and returns false when the claim token was taken over.
 */
export interface SyncReceiptHooks {
  /** The claim admits one binding, or explicitly no binding. */
  binding: InstallationBinding | null;
  receiptId: string;
  lock(tx: SyncTx): Promise<boolean>;
  complete(tx: SyncTx): Promise<void>;
}

/** `lifecycle`: reconcile a pending installation, from a webhook or the reconcile job. */
export type SyncTrigger = "bind" | "lifecycle" | "refresh";

export interface SyncInstallationInput {
  observer?: ObserverHooks;
  installationId: number;
  trigger: SyncTrigger;
  /** Bind mode: insert or rebind the row for this account. */
  bind?: {
    accountId: string;
    userId: string;
    /** Runs inside the successful bind transaction before any installation writes. */
    authorize?: (tx: SyncTx) => Promise<void>;
  };
  /**
   * Refresh mode: the row the caller authorized. A snapshot naming another row
   * or account (removed, or rebound elsewhere) ends the sync with `no_row`.
   */
  jobToken?: string;
  expect?: { integrationId: string; accountId: string; epoch?: number };
  github: Omit<GithubInstallationsDeps, "signal">;
  receipt?: SyncReceiptHooks;
  /** Identifies the fetch whose provider evidence can reach delayed settlement. */
  onBinding?: (binding: InstallationBinding | null) => void;
  onEvidence?: (authority: InstallationFetchAuthority) => void;
  deadlineMs?: number;
  /** Test seams around the fetch and independent candidate settlement. */
  hooks?: {
    beforeSnapshot?: () => Promise<void>;
    afterSnapshot?: () => Promise<void>;
    afterFetch?: () => Promise<void>;
    afterSettlement?: () => Promise<void>;
  };
}

export type SyncOutcome =
  | {
      kind: "synced";
      integrationId: string;
      accountId: string;
      changed: boolean;
      repoCount: number;
      suspended: boolean;
    }
  | {
      kind: "bound";
      integrationId: string;
      accountId: string;
      rebound: boolean;
      repoCount: number;
      suspended: boolean;
      targetLogin: string;
    }
  | { kind: "uninstalled"; integrationId: string; accountId: string }
  /** Bind mode: GitHub answered 404. */
  | { kind: "gone" }
  /** No active bound row; nothing to reconcile. */
  | { kind: "no_row" }
  | { kind: "bound_elsewhere" }
  | { kind: "lost_claim" }
  /** Lifecycle mode: a reconcile that started at or after this one's generation already committed. */
  | { kind: "superseded" };

interface Snapshot {
  externalSuppressed: boolean;
  domainExhausted: boolean;
  reconcile: ReconcileState;
  row: {
    epoch: number;
    id: string;
    accountId: string;
    lifecycleRevision: number;
    coverageSyncedAt: string | null;
    disabled: boolean;
    /** Raw `config.capabilities` read before any GitHub request (diagnostic CAS). */
    capabilities: JsonValue | null;
  } | null;
}

type Fetched =
  | { gone: true }
  | {
      gone: false;
      installation: GithubAppInstallation;
      capabilities: GithubAppCapabilities;
      coverage: GithubAppCoverageEntry[] | null;
      repositoryObservations: RepositoryObservation[];
    };

class StaleSnapshot extends Error {}
/** Only `config.capabilities` changed since the snapshot; the fetch is still valid for lifecycle and coverage. */
class CapabilityContention extends Error {}

function isExpectedRow(
  row: { id: string; accountId: string } | null,
  expected: { integrationId: string; accountId: string },
): boolean {
  return row?.id === expected.integrationId && row.accountId === expected.accountId;
}

export async function installationAdvisoryLock(tx: SyncTx, installationId: number): Promise<void> {
  await tx.execute(sql`SELECT ${installationLockSql(installationId)}`);
}

/** Account → stored issuer (if any) → installation. Read the binding in a fresh
 * statement after the advisory wait. */
async function lockBoundInstallation(
  tx: SyncTx,
  accountId: string,
  installationId: number,
  generation: string | null,
) {
  const env = githubAppEnvOverrideActive();
  const {
    rows: [account],
  } = await tx.execute<{ deleting: boolean }>(sql`
    SELECT deleting${env ? sql`, ${installationLockSql(installationId)}` : sql``}
    FROM (
      SELECT deletion_started_at IS NOT NULL AS deleting
      FROM ${accounts} WHERE id = ${accountId} FOR SHARE
    ) AS owner
  `);
  if (!account) return "missing";
  if (account.deleting) return "deleting";
  if (
    !generation ||
    env !== githubAppEnvOverrideActive() ||
    (await lockGithubAppCredentialGeneration(tx)) !== generation
  )
    return "refused";
  if (!env) await installationAdvisoryLock(tx, installationId);
  return "locked";
}

/** Lock the binding before the reconcile owner and any cause mutation. */
export async function lockInstallationEvidence(
  tx: SyncTx,
  installationId: number,
  authority: InstallationFetchAuthority,
  diagnostic = false,
) {
  if (
    (await lockBoundInstallation(tx, authority.accountId, installationId, authority.generation)) !==
    "locked"
  )
    return false;
  await tx
    .select({ id: accountIntegrations.id })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, authority.integrationId))
    .for(diagnostic ? "key share" : "update");
  return sameBinding(authority, await currentBinding(tx, String(installationId)));
}

async function takeSnapshot(db: AppDb | SyncTx, installationId: number): Promise<Snapshot> {
  const result = await db.execute<{
    epoch: number | string;
    external_suppressed: boolean;
    domain_exhausted: boolean;
    generation: string;
    reconciled_generation: string;
    reconcile_seq: string;
    id: string | null;
    account_id: string | null;
    lifecycle_revision: number | null;
    coverage_synced_at: string | null;
    disabled: boolean | null;
    capabilities: JsonValue | null;
  }>(sql`
    SELECT ${forgeDueSuppressedSql("github_app_installation_reconciles", sql`${String(installationId)}`)} AS external_suppressed,
      coalesce(r.retry_gave_up_at IS NOT NULL OR r.retry_first_failed_at + interval '24 hours' <= statement_timestamp(), false) AS domain_exhausted,
      ai.id, ai.account_id, ai.lifecycle_revision,
      coalesce((select epoch from external_failure_credential_epochs e where e.account_id=ai.account_id and e.credential_key='app:'||ai.id),0) epoch,
      ai.config->>'coverageSyncedAt' AS coverage_synced_at, ai.disabled_at IS NOT NULL AS disabled,
      ai.config->'capabilities' AS capabilities,
      coalesce(r.generation, 0)::text AS generation,
      coalesce(r.reconciled_generation, 0)::text AS reconciled_generation,
      coalesce(r.reconcile_seq, 0)::text AS reconcile_seq
    FROM (SELECT 1) AS one
    LEFT JOIN ${accountIntegrations} ai
      ON ai.provider = 'github_app' AND ai.external_id = ${String(installationId)}
    LEFT JOIN ${githubAppInstallationReconciles} r
      ON r.installation_id = ${String(installationId)}
  `);
  const first = result.rows[0];
  if (!first) throw new Error("snapshot returned no row");
  return {
    externalSuppressed: first.external_suppressed,
    domainExhausted: first.domain_exhausted,
    reconcile: {
      generation: Number(first.generation),
      reconciledGeneration: Number(first.reconciled_generation),
      reconcileSeq: Number(first.reconcile_seq),
    },
    row:
      first.id && first.account_id
        ? {
            epoch: Number(first.epoch),
            id: first.id,
            accountId: first.account_id,
            lifecycleRevision: first.lifecycle_revision ?? 0,
            coverageSyncedAt: first.coverage_synced_at,
            disabled: first.disabled === true,
            capabilities: first.capabilities ?? null,
          }
        : null,
  };
}

function bindingOf(row: Snapshot["row"]): InstallationBinding | null {
  return row && { accountId: row.accountId, integrationId: row.id, epoch: row.epoch };
}

async function currentAttempt(
  tx: SyncTx,
  input: SyncInstallationInput,
  binding: InstallationBinding | null,
  pending = false,
) {
  const id = String(input.installationId);
  if (!(await lockCurrentBinding(tx, id, binding))) return false;
  if (input.receipt && !(await input.receipt.lock(tx))) return false;
  return !input.jobToken || !!(await lockLiveInstallationClaim(tx, id, input.jobToken, pending));
}

async function fetchState(
  db: AppDb,
  installationId: number,
  deps: GithubInstallationsDeps,
  integration: Snapshot["row"],
  credentialGeneration: string,
  input: SyncInstallationInput,
  observer?: ObserverHooks,
): Promise<Fetched> {
  const check = async (tx: SyncTx) => {
    if (integration) await lockAccountNotDeleting(tx, integration.accountId);
    if (
      (await lockGithubAppCredentialGeneration(tx)) !== credentialGeneration ||
      !(await currentAttempt(tx, input, bindingOf(integration)))
    )
      throw new InstallationIssuerConflict();
  };
  const original = deps.fence;
  const admission = { stale: false };
  // Inline receipts and scheduled claims also need their live lease at each send.
  const fenced = !!input.receipt || !!input.jobToken || !!input.bind || input.trigger === "refresh";
  async function beforeSend() {
    if (!fenced) return;
    try {
      await db.transaction(async (tx) => {
        if (!input.bind) return check(tx);
        await lockAccountNotDeleting(tx, input.bind.accountId);
        if (
          (await lockGithubAppCredentialGeneration(tx)) !== credentialGeneration ||
          !sameBinding(bindingOf(integration), await currentBinding(tx, String(installationId)))
        )
          throw new InstallationIssuerConflict();
      });
    } catch (error) {
      admission.stale = true;
      throw error;
    }
  }
  if (fenced)
    deps = {
      ...deps,
      fence: async (send) => {
        await beforeSend();
        if (original) await original(send);
        else send();
      },
    };
  const installation = await forgeDueCall(
    async () => {
      await beforeSend();
      return getGithubInstallation(installationId, deps);
    },
    () => true,
    undefined,
    "getInstallation",
  );
  if (!installation) return { gone: true };
  if (
    observer &&
    (installation.id !== installationId ||
      installation.suspensionExplicit === false ||
      installation.suspendedAt !== null ||
      !installation.permissions)
  ) {
    throw new InstallationSyncError("github");
  }
  // Diagnostic failures never disable otherwise healthy repository coverage.
  let app: GithubAppMetadata | null = null;
  try {
    const minter = deps.minter ?? getForgeTokenMinter();
    const read = async () => {
      await beforeSend();
      const getApp = async () => (await minter.getApp?.(deps.signal, deps.fence)) ?? null;
      return readRegisteredForgeApp(String(installationId), getApp) ?? getApp();
    };
    app = !minter.getApp
      ? null
      : integration
        ? await forgeOptionalRead(
            db,
            {
              accountId: integration.accountId,
              system: "github",
              scopeKey: `integration:${integration.id}`,
              credentialKey: `app:${integration.id}`,
              workKind: "github_app_installation:getApp",
            },
            read,
            {
              lockCurrent: async (tx) => {
                if (
                  !(await lockInstallationEvidence(
                    tx,
                    installationId,
                    {
                      integrationId: integration.id,
                      accountId: integration.accountId,
                      epoch: integration.epoch,
                      generation: credentialGeneration,
                    },
                    true,
                  ))
                )
                  throw new InstallationIssuerConflict();
                return lockWriteLease(tx, input);
              },
            },
          )
        : await read();
  } catch (error) {
    if (admission.stale) throw new InstallationIssuerConflict();
    if (error instanceof InstallationSyncError || error instanceof LostInstallationClaim)
      throw error;
    app = null;
  }
  const capabilities: GithubAppCapabilities = {
    events: app?.events ?? null,
    permissions: installation.permissions ?? null,
    appPermissions: app?.permissions ?? null,
    app: githubAppIdentity(app),
    checkedAt: new Date().toISOString(),
  };
  const repositoryObservations: RepositoryObservation[] = [];
  if (installation.suspendedAt)
    return { gone: false, installation, capabilities, coverage: null, repositoryObservations };
  return {
    gone: false,
    installation,
    capabilities,
    coverage: await forgeDueCall(
      async () => {
        await beforeSend();
        return listInstallationRepositories(installationId, deps, repositoryObservations, observer);
      },
      () => true,
      undefined,
      "listRepositories",
    ),
    repositoryObservations,
  };
}

async function lockRow(tx: SyncTx, installationId: number) {
  const [row] = await tx
    .select({ ...getColumns(accountIntegrations), epoch: appEpoch })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.provider, "github_app"),
        eq(accountIntegrations.externalId, String(installationId)),
      ),
    )
    .limit(1)
    .for("update");
  return row ?? null;
}

/** The row or a successful reconcile write changed after the snapshot. */
function isStale(
  snapshot: Snapshot,
  row: Awaited<ReturnType<typeof lockRow>>,
  reconcile: ReconcileState | null,
): boolean {
  if ((row?.id ?? null) !== (snapshot.row?.id ?? null)) return true;
  if (row && snapshot.row) {
    const config = row.config as GithubAppInstallationConfig | null;
    if (row.lifecycleRevision !== snapshot.row.lifecycleRevision) return true;
    if ((config?.coverageSyncedAt ?? null) !== snapshot.row.coverageSyncedAt) return true;
    if ((row.disabledAt !== null) !== snapshot.row.disabled) return true;
  }
  return (reconcile?.reconcileSeq ?? 0) !== snapshot.reconcile.reconcileSeq;
}

/** Another writer replaced the diagnostic snapshot after this attempt's snapshot. */
function capabilitiesChanged(
  snapshot: Snapshot,
  row: Awaited<ReturnType<typeof lockRow>>,
): boolean {
  if (!row || !snapshot.row) return false;
  const current = (row.config as { capabilities?: JsonValue } | null)?.capabilities ?? null;
  return !isDeepStrictEqual(current, snapshot.row.capabilities);
}

const RECONCILED_OUTCOMES: ReadonlySet<SyncOutcome["kind"]> = new Set([
  "synced",
  "bound",
  "uninstalled",
  "no_row",
]);

function sameCoverage(
  a: readonly AccountIntegrationCoverageEntry[] | null,
  b: readonly AccountIntegrationCoverageEntry[] | null,
) {
  const left = githubAppCoverageEntries(a);
  const right = githubAppCoverageEntries(b);
  return (
    (a?.length ?? 0) === left.length &&
    (b?.length ?? 0) === right.length &&
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        entry.repoId === other.repoId &&
        entry.fullName === other.fullName &&
        entry.key === other.key
      );
    })
  );
}

export class LostInstallationClaim extends Error {}

/** Hold the original owner across a write and check the database clock again after waits.
 * Inline completion checks its captured deadline itself when consuming the receipt. */
async function lockWriteLease(
  tx: SyncTx,
  input: { installationId: number; jobToken?: string; receipt?: Pick<SyncReceiptHooks, "lock"> },
) {
  const { receipt, jobToken } = input;
  if (!receipt && !jobToken) return;
  if (receipt && !(await receipt.lock(tx))) throw new LostInstallationClaim();
  const deadline = jobToken
    ? await lockLiveInstallationClaim(tx, String(input.installationId), jobToken)
    : undefined;
  if (deadline === null) throw new LostInstallationClaim();
  return async () => {
    if ((receipt && !(await receipt.lock(tx))) || (deadline && !(await liveDeadline(tx, deadline))))
      throw new LostInstallationClaim();
  };
}

async function writeObservations(
  tx: SyncTx,
  accountId: string,
  observations: readonly RepositoryObservation[],
  assertFresh?: () => Promise<void>,
) {
  await recordRepositoryObservationsInTransaction(tx, accountId, observations, assertFresh);
  await assertFresh?.();
}

async function settleInstallationObservations(
  db: AppDb,
  input: SyncInstallationInput,
  binding: Snapshot["row"],
  credentialGeneration: string | null,
  observations: readonly RepositoryObservation[],
  accounted = true,
) {
  await input.observer?.observe(observations, accounted);
  if (
    !binding ||
    (input.bind && input.bind.accountId !== binding.accountId) ||
    !observations.length
  )
    return;
  const committed = await db.transaction(async (tx) => {
    if (
      (await lockBoundInstallation(
        tx,
        binding.accountId,
        input.installationId,
        credentialGeneration,
      )) !== "locked"
    )
      return;
    const current = await lockRow(tx, input.installationId);
    if (
      !isExpectedRow(current, { integrationId: binding.id, accountId: binding.accountId }) ||
      !(await lockCurrentBinding(tx, String(input.installationId), bindingOf(binding)))
    )
      return;
    const assertFresh = await lockWriteLease(tx, input);
    await input.observer?.before(tx);
    await writeObservations(tx, binding.accountId, observations, assertFresh);
    return true;
  });
  if (input.observer && !committed) throw new InstallationSyncError("conflict");
}

async function bumpAndEmit(
  tx: SyncTx,
  row: { id: string; accountId: string; accessRevision: number },
  kind: IntegrationChangeKind,
  set: Partial<typeof accountIntegrations.$inferInsert>,
): Promise<number> {
  const [updated] = await tx
    .update(accountIntegrations)
    .set({
      ...set,
      lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(accountIntegrations.id, row.id))
    .returning({ lifecycleRevision: accountIntegrations.lifecycleRevision });
  const lifecycleRevision = updated?.lifecycleRevision ?? 0;
  await emitIntegrationChange(tx, {
    accountId: row.accountId,
    integrationId: row.id,
    provider: "github_app",
    kind,
    lifecycleRevision,
    accessRevision: row.accessRevision,
  });
  return lifecycleRevision;
}

/**
 * Reconcile one installation against GitHub's current state. The snapshot,
 * including the pending generation, precedes every GitHub request of an
 * attempt. The write is refused when the row changed or another reconcile
 * committed after it, and the attempt repeats. A committed reconcile raises
 * the reconciled generation to the snapshot's, which clears pending unless a
 * delivery bumped it meanwhile.
 */
export async function syncInstallation(
  db: AppDb,
  input: SyncInstallationInput,
): Promise<SyncOutcome> {
  const signal = githubOperationSignal(input.deadlineMs);
  const deps: GithubInstallationsDeps = { ...input.github, signal };
  const discard = captureForgeDueEvidence();
  function select(snapshot: Snapshot, generation: string | null) {
    if (snapshot.row && generation)
      input.onEvidence?.({
        accountId: snapshot.row.accountId,
        epoch: snapshot.row.epoch,
        integrationId: snapshot.row.id,
        generation,
      });
  }
  let held: {
    restore: () => void;
    snapshot: Snapshot;
    fetched: Fetched | null;
    credentialGeneration: string | null;
  } | null = null;
  let initial = input.receipt?.binding;
  await input.hooks?.beforeSnapshot?.();
  for (let attempt = 0; attempt < INSTALLATION_SYNC_ATTEMPTS; attempt += 1) {
    const snapshot = input.jobToken
      ? await db.transaction(async (tx) => {
          const snap = await takeSnapshot(tx, input.installationId);
          return (await currentAttempt(tx, input, bindingOf(snap.row), true)) ? snap : null;
        })
      : await takeSnapshot(db, input.installationId);
    if (!snapshot) return { kind: "lost_claim" };
    const binding = bindingOf(snapshot.row);
    if (initial === undefined) {
      initial = binding;
      input.onBinding?.(binding);
    }
    if (
      !sameBinding(initial, binding) ||
      (input.expect?.epoch !== undefined && binding?.epoch !== input.expect.epoch)
    ) {
      if (input.receipt || input.jobToken) return { kind: "lost_claim" };
      if (!input.bind && !binding) return { kind: "no_row" };
      throw new InstallationSyncError("conflict");
    }
    if (input.bind && snapshot.row && snapshot.row.accountId !== input.bind.accountId) {
      return { kind: "bound_elsewhere" };
    }
    if (input.expect && !isExpectedRow(snapshot.row, input.expect)) return { kind: "no_row" };
    if (
      input.trigger === "lifecycle" &&
      (snapshot.externalSuppressed || snapshot.domainExhausted)
    ) {
      if (input.receipt) {
        const receipt = input.receipt;
        return db.transaction(async (tx) => {
          if (!(await currentAttempt(tx, input, binding))) return { kind: "lost_claim" } as const;
          await receipt.complete(tx);
          return { kind: "no_row" } as const;
        });
      }
      return { kind: "no_row" };
    }
    const needsFetch =
      input.bind !== undefined || (snapshot.row !== null && !snapshot.row.disabled);
    await input.hooks?.afterSnapshot?.();
    let fetched: Fetched | null = null;
    let credentialGeneration: string | null = null;
    if (needsFetch) {
      credentialGeneration = await readGithubAppCredentialGeneration(db);
      if (!credentialGeneration) throw new InstallationIssuerConflict();
      try {
        fetched = await fetchState(
          db,
          input.installationId,
          deps,
          snapshot.row,
          credentialGeneration,
          input,
          input.observer,
        );
      } catch (error) {
        if (error instanceof LostInstallationClaim) throw error;
        if (error instanceof GithubPartialRepositoryListError)
          await settleInstallationObservations(
            db,
            input,
            snapshot.row,
            credentialGeneration,
            error.repositoryObservations,
            error.accounted,
          );
        // Credential loading can fail before any provider I/O. Attribute a failed
        // attempt to GitHub only while the issuer that authorized it is still live.
        if (
          (error instanceof InstallationSyncError && error.reason === "conflict") ||
          (await readGithubAppCredentialGeneration(db)) !== credentialGeneration
        ) {
          discard();
          throw new InstallationIssuerConflict();
        }
        const failure = new InstallationSyncError(
          signal.aborted ||
            (error instanceof GithubOperationFailedError && error.reason === "deadline")
            ? "deadline"
            : "github",
          { cause: error },
        );
        if (!held) {
          select(snapshot, credentialGeneration);
          throw failure;
        }
        // Only a stale held snapshot makes the refetch failure authoritative.
        try {
          const outcome = await commitFetched(
            db,
            input,
            held.snapshot,
            held.fetched,
            held.credentialGeneration,
            false,
          );
          if (outcome.kind === "synced" || outcome.kind === "uninstalled") {
            held.restore();
            select(held.snapshot, held.credentialGeneration);
          } else discard();
          return outcome;
        } catch (commitError) {
          if (commitError instanceof StaleSnapshot) {
            select(snapshot, credentialGeneration);
            throw failure;
          }
          discard();
          throw commitError;
        }
      }
    }
    await input.hooks?.afterFetch?.();
    if ((input.observer || input.bind || input.receipt) && fetched && !fetched.gone)
      await settleInstallationObservations(
        db,
        input,
        snapshot.row,
        credentialGeneration,
        fetched.repositoryObservations,
      );
    try {
      const outcome = await commitFetched(
        db,
        input,
        snapshot,
        fetched,
        credentialGeneration,
        attempt < INSTALLATION_SYNC_ATTEMPTS - 1,
        !input.observer && !input.bind && !input.receipt && fetched && !fetched.gone
          ? fetched.repositoryObservations
          : [],
      );
      if (outcome.kind === "synced" || outcome.kind === "uninstalled")
        select(snapshot, credentialGeneration);
      else discard();
      return outcome;
    } catch (error) {
      if (input.observer) throw error;
      if (error instanceof CapabilityContention)
        held = { snapshot, fetched, credentialGeneration, restore: captureForgeDueEvidence() };
      discard();
      if (error instanceof CapabilityContention || error instanceof StaleSnapshot) continue;
      throw error;
    }
  }
  throw new InstallationSyncError("conflict");
}

/**
 * Commits an attempt's fetch. Capability-only contention throws
 * `CapabilityContention` while `retryContention`; otherwise the stored
 * capabilities win and the reconcile stays pending for a later refresh.
 */
async function commitFetched(
  db: AppDb,
  input: SyncInstallationInput,
  snapshot: Snapshot,
  fetched: Fetched | null,
  credentialGeneration: string | null,
  retryContention: boolean,
  observations: readonly RepositoryObservation[] = [],
): Promise<SyncOutcome> {
  const result = await db.transaction(async (tx) => {
    if (input.bind) {
      await lockAccountNotDeleting(tx, input.bind.accountId);
      if (
        !credentialGeneration ||
        (await lockGithubAppCredentialGeneration(tx)) !== credentialGeneration
      )
        throw new InstallationIssuerConflict();
      await installationAdvisoryLock(tx, input.installationId);
    } else if (fetched && snapshot.row) {
      const admission = await lockBoundInstallation(
        tx,
        snapshot.row.accountId,
        input.installationId,
        credentialGeneration,
      );
      if (admission === "missing") throw new StaleSnapshot();
      if (admission === "deleting") throw new InstallationSyncError("conflict");
      if (admission === "refused") throw new InstallationIssuerConflict();
    } else {
      if (snapshot.row) await lockAccountNotDeleting(tx, snapshot.row.accountId);
      await installationAdvisoryLock(tx, input.installationId);
    }
    if (input.receipt && !(await input.receipt.lock(tx))) return { kind: "lost_claim" } as const;
    const row = await lockRow(tx, input.installationId);
    if (
      !sameBinding(
        bindingOf(snapshot.row),
        row && { accountId: row.accountId, integrationId: row.id, epoch: row.epoch },
      )
    )
      throw new InstallationSyncError("conflict");
    const reconcile =
      observations.length &&
      snapshot.row &&
      row?.id === snapshot.row.id &&
      row.accountId === snapshot.row.accountId
        ? await lockReconcileUnlessCandidates(
            tx,
            String(input.installationId),
            repositoryObservationCandidatesSql(row.accountId, observations),
          )
        : await lockInstallationReconcile(tx, String(input.installationId));
    const assertFresh = await lockWriteLease(tx, input);
    if (
      input.bind &&
      reconcile !== "settle" &&
      (reconcile?.generation ?? 0) !== snapshot.reconcile.generation
    )
      throw new StaleSnapshot();
    if (reconcile === "settle") {
      // Even a concurrent detach filtered out by the locking recheck can
      // leave a remote locked. Always commit before publication in this case.
      if (!row) throw new StaleSnapshot();
      await writeObservations(tx, row.accountId, observations, assertFresh);
      return null;
    }
    if (isStale(snapshot, row, reconcile)) {
      if (
        input.trigger === "lifecycle" &&
        (reconcile?.reconciledGeneration ?? 0) >= snapshot.reconcile.generation
      ) {
        // That reconcile read the generation this one covers, then fetched later.
        await input.receipt?.complete(tx);
        return { kind: "superseded" } as const;
      }
      throw new StaleSnapshot();
    }
    const contended = capabilitiesChanged(snapshot, row);
    if (contended && (retryContention || input.bind)) throw new CapabilityContention();
    if (input.observer) {
      if (!fetched || fetched.gone || !fetched.coverage || contended)
        throw new InstallationSyncError("conflict");
      await input.observer.before(tx);
    }
    const outcome = await applyFetched(tx, input, row, fetched, !contended);
    if (contended)
      await bumpInstallationReconcile(tx, String(input.installationId), {
        inlineReconcile: false,
      });
    if (RECONCILED_OUTCOMES.has(outcome.kind)) {
      await recordInstallationReconciled(
        tx,
        String(input.installationId),
        snapshot.reconcile.generation,
      );
    }
    if (outcome.kind === "bound") await retireInstallationDemand(tx, String(input.installationId));
    if (input.observer && outcome.kind === "synced" && !outcome.suspended) {
      const current = await lockRow(tx, input.installationId);
      const capabilities = githubAppInstallationConfigSchema.safeParse(current?.config).data
        ?.capabilities;
      if (
        !fetched ||
        fetched.gone ||
        !capabilities ||
        !isDeepStrictEqual(capabilities.permissions, fetched.installation.permissions) ||
        (capabilities.permissionsCheckedAt ?? capabilities.checkedAt) !==
          fetched.capabilities.checkedAt
      )
        throw new InstallationSyncError("conflict");
      await input.observer.after(tx, "complete");
    }
    if (input.receipt) await input.receipt.complete(tx);
    else await assertFresh?.();
    return outcome;
  });
  if (result) return result;
  await input.hooks?.afterSettlement?.();
  return commitFetched(db, input, snapshot, fetched, credentialGeneration, retryContention);
}

async function applyFetched(
  tx: SyncTx,
  input: SyncInstallationInput,
  row: Awaited<ReturnType<typeof lockRow>>,
  fetched: Fetched | null,
  writeCapabilities: boolean,
): Promise<SyncOutcome> {
  if (!fetched) return { kind: "no_row" };
  if (fetched.gone) {
    if (!row || input.bind) return { kind: "gone" };
    if (row.disabledAt) return { kind: "no_row" };
    await bumpAndEmit(tx, row, "uninstalled", {
      disabledAt: new Date(),
      disabledReason: "uninstalled",
      coverage: [],
    });
    return { kind: "uninstalled", integrationId: row.id, accountId: row.accountId };
  }
  const { installation, coverage, capabilities } = fetched;
  const previous = row?.config as GithubAppInstallationConfig | null | undefined;
  const syncedAt = coverage ? new Date().toISOString() : (previous?.coverageSyncedAt ?? null);
  const nextCoverage = coverage ?? row?.coverage ?? [];
  const config: GithubAppInstallationConfig = {
    targetLogin: installation.targetLogin,
    targetType: installation.targetType,
    repositorySelection: installation.repositorySelection,
    suspendedAt: installation.suspendedAt,
    boundByUserId: input.bind ? input.bind.userId : (previous?.boundByUserId ?? null),
    coverageSyncedAt: syncedAt,
    capabilities: writeCapabilities
      ? nextCapabilitySnapshot(previous?.capabilities, capabilities)
      : previous?.capabilities,
  };
  const suspended = installation.suspendedAt !== null;
  if (input.bind) {
    if (row && row.accountId !== input.bind.accountId) return { kind: "bound_elsewhere" };
    await input.bind.authorize?.(tx);
    if (!row) {
      // The first observation cannot precede authorization of its account.
      // An existing binding already settled its observations independently.
      await recordRepositoryObservationsInTransaction(
        tx,
        input.bind.accountId,
        fetched.repositoryObservations,
      );
      const id = ulid();
      await tx.insert(accountIntegrations).values({
        id,
        accountId: input.bind.accountId,
        provider: "github_app",
        externalId: String(input.installationId),
        displayName: installation.targetLogin,
        config,
        coverage: nextCoverage,
        createdBy: input.bind.userId,
        healthCheckedAt: new Date(),
      });
      await emitIntegrationChange(tx, {
        accountId: input.bind.accountId,
        integrationId: id,
        provider: "github_app",
        kind: "bound",
        lifecycleRevision: 0,
        accessRevision: 0,
      });
      return {
        kind: "bound",
        integrationId: id,
        accountId: input.bind.accountId,
        rebound: false,
        repoCount: nextCoverage.length,
        suspended,
        targetLogin: installation.targetLogin,
      };
    }
    await bumpCredentialEpoch(tx, row.accountId, `app:${row.id}`);
    await clearExternalFailureCauses(
      tx,
      { accountId: row.accountId, credentialKey: `app:${row.id}` },
      "installation_bound",
    );
    await bumpAndEmit(tx, row, "bound", {
      config,
      coverage: nextCoverage,
      displayName: installation.targetLogin,
      disabledAt: null,
      disabledReason: null,
      healthError: null,
      healthCheckedAt: new Date(),
    });
    return {
      kind: "bound",
      integrationId: row.id,
      accountId: row.accountId,
      rebound: true,
      repoCount: nextCoverage.length,
      suspended,
      targetLogin: installation.targetLogin,
    };
  }
  if (!row || row.disabledAt) return { kind: "no_row" };
  const changed =
    row.healthError !== null ||
    previous?.targetLogin !== config.targetLogin ||
    previous.targetType !== config.targetType ||
    previous.repositorySelection !== config.repositorySelection ||
    (previous.suspendedAt ?? null) !== config.suspendedAt ||
    !sameCoverage(row.coverage, nextCoverage);
  if (changed) {
    await bumpAndEmit(tx, row, input.trigger === "refresh" ? "synced" : "lifecycle", {
      config,
      coverage: nextCoverage,
      displayName: installation.targetLogin,
      healthError: null,
      healthCheckedAt: new Date(),
    });
  } else {
    await tx
      .update(accountIntegrations)
      .set({ config, healthCheckedAt: new Date(), updatedAt: new Date() })
      .where(eq(accountIntegrations.id, row.id));
  }
  return {
    kind: "synced",
    integrationId: row.id,
    accountId: row.accountId,
    changed,
    repoCount: nextCoverage.length,
    suspended,
  };
}

/**
 * The fail-closed write after a failed sync: `healthError = sync_failed`, so
 * the installation covers nothing, and the installation stays pending for the
 * reconcile job. Nothing comes from a webhook payload.
 */
export async function recordInstallationSyncFailure(
  db: AppDb,
  input: {
    installationId: number;
    authority?: InstallationFetchAuthority;
    receipt?: Omit<SyncReceiptHooks, "complete" | "binding"> & {
      complete(tx: SyncTx, current: boolean): Promise<void>;
    };
    unbound?: boolean;
    /** Writes only when the locked row is still this authorized binding. */
    jobToken?: string;
    expect?: { integrationId: string; accountId: string; epoch?: number };
  },
): Promise<{ lostClaim: boolean; integrationId: string | null }> {
  return db.transaction(async (tx) => {
    const authority = input.authority;
    const admission =
      authority &&
      (await lockBoundInstallation(
        tx,
        authority.accountId,
        input.installationId,
        authority.generation,
      ));
    if (admission === "missing" || admission === "deleting")
      return { lostClaim: true, integrationId: null };
    const admitted = admission === "locked";
    if (!authority && input.expect) {
      const [active] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(
          and(eq(accounts.id, input.expect.accountId), sql`${accounts.deletionStartedAt} is null`),
        )
        .for("share");
      if (!active) return { lostClaim: true, integrationId: null };
    }
    if (!admitted) await installationAdvisoryLock(tx, input.installationId);
    if (input.receipt && !(await input.receipt.lock(tx))) {
      return { lostClaim: true, integrationId: null };
    }
    const locked = await lockRow(tx, input.installationId);
    if (
      (input.expect?.epoch !== undefined && input.expect.epoch !== locked?.epoch) ||
      (input.unbound && locked) ||
      (authority && (authority.epoch !== locked?.epoch || !isExpectedRow(locked, authority))) ||
      (input.expect && !isExpectedRow(locked, input.expect))
    ) {
      return { lostClaim: true, integrationId: null };
    }
    if (input.receipt) await lockInstallationReconcile(tx, String(input.installationId));
    const assertFresh = await lockWriteLease(tx, input);
    // Issuer rotation alone leaves the original installation eligible to retry.
    if (admission === "refused") {
      await input.receipt?.complete(tx, false);
      return { lostClaim: false, integrationId: null };
    }
    const row = locked;
    if (row && !row.disabledAt && row.healthError !== GITHUB_APP_SYNC_FAILED) {
      await bumpAndEmit(tx, row, "sync_failed", {
        healthError: GITHUB_APP_SYNC_FAILED,
        healthCheckedAt: new Date(),
      });
    }
    await keepInstallationReconcilePending(tx, String(input.installationId));
    if (input.receipt) await input.receipt.complete(tx, admitted);
    else await assertFresh?.();
    return { lostClaim: false, integrationId: row?.id ?? null };
  });
}
