import { externalBlockedWorkSql } from "@/server/external-failure/cause";
import { SlackExternalAdmissionSuperseded } from "../external-work";
import { sql, getTableName, type InferSelectModel, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, projectIntegrations } from "@/server/db/schema";
import {
  claimDueRows,
  defineDueClaim,
  completeDueRow,
  releaseDueRow,
  registerDueWorkJob,
  dueWorkOutcome,
  type DueRowColumns,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { runRosterScanForInstallation, type RosterScanDeps } from "../roster";
import { expireSlackIdentityClaims, expireSlackIdentityClaimsSql } from "../claim";
import {
  expireSlackReviewCapabilities,
  expireSlackReviewCapabilitiesSql,
} from "../review-capability";
import { drainStateFactBindingTeardown, drainStateFactInstallationTeardown } from "../state-facts";
import type { SlackClient, SlackWorkspaceRow } from "../client";
import {
  housekeepingLease,
  SLACK_HOUSEKEEPING_LEASE_MS,
  type SlackHousekeepingLease,
} from "./housekeeping-lease";

export const rosterScanColumns = {
  table: accountIntegrations,
  idColumn: accountIntegrations.id,
  dueColumn: accountIntegrations.rosterScanDueAt,
  retryAttemptsColumn: accountIntegrations.rosterRetryAttempts,
  retryNotBeforeColumn: accountIntegrations.rosterRetryNotBefore,
  retryLastErrorColumn: accountIntegrations.rosterRetryLastError,
  retryFirstFailedAtColumn: accountIntegrations.rosterRetryFirstFailedAt,
  retryGaveUpAtColumn: accountIntegrations.rosterRetryGaveUpAt,
  claimTokenColumn: accountIntegrations.rosterClaimToken,
  rowLock: "update" as const,
  claimUntilColumn: accountIntegrations.rosterClaimUntil,
};
export const bindingTeardownColumns = {
  table: projectIntegrations,
  idColumn: projectIntegrations.id,
  dueColumn: projectIntegrations.teardownNextAttemptAt,
  retryAttemptsColumn: projectIntegrations.teardownRetryAttempts,
  retryNotBeforeColumn: projectIntegrations.teardownRetryNotBefore,
  retryLastErrorColumn: projectIntegrations.teardownRetryLastError,
  retryFirstFailedAtColumn: projectIntegrations.teardownRetryFirstFailedAt,
  retryGaveUpAtColumn: projectIntegrations.teardownRetryGaveUpAt,
  claimTokenColumn: projectIntegrations.teardownClaimToken,
  rowLock: "update" as const,
  claimUntilColumn: projectIntegrations.teardownClaimUntil,
};
export const installationTeardownColumns = {
  table: accountIntegrations,
  idColumn: accountIntegrations.id,
  dueColumn: accountIntegrations.teardownNextAttemptAt,
  retryAttemptsColumn: accountIntegrations.teardownRetryAttempts,
  retryNotBeforeColumn: accountIntegrations.teardownRetryNotBefore,
  retryLastErrorColumn: accountIntegrations.teardownRetryLastError,
  retryFirstFailedAtColumn: accountIntegrations.teardownRetryFirstFailedAt,
  retryGaveUpAtColumn: accountIntegrations.teardownRetryGaveUpAt,
  claimTokenColumn: accountIntegrations.teardownClaimToken,
  rowLock: "update" as const,
  claimUntilColumn: accountIntegrations.teardownClaimUntil,
};

export interface HousekeepingDeps extends RosterScanDeps {
  revokeClientFactory?: (integration: SlackWorkspaceRow) => Pick<SlackClient, "authRevoke">;
}
interface ClaimedRow<T> {
  row: T;
  now?: Date;
}
function rowJob<T extends PgTable>(
  db: AppDb,
  name: string,
  columns: DueRowColumns<T>,
  token: (row: InferSelectModel<T>) => string | null,
  run: (
    row: InferSelectModel<T>,
    lease: SlackHousekeepingLease,
    now?: () => Date,
  ) => Promise<Date | null | DueWorkOutcome>,
  opts: { predicate?: SQL; now?: () => Date; concurrency?: number } = {},
): DueWorkJob<ClaimedRow<InferSelectModel<T>>> {
  const claim = defineDueClaim<T>({
    ...columns,
    name,
    extraPredicate: sql`(${opts.predicate ?? sql`TRUE`}) AND NOT ${externalBlockedWorkSql(getTableName(columns.table), sql`${columns.idColumn}`)}`,
  });
  return {
    planCases: () => claim.planCases(),
    name,
    pollMs: 1_000,
    concurrency: opts.concurrency ?? 4,
    claim: async (handle, options, signal) =>
      (
        await claimDueRows(handle, claim, {
          ...options,
          signal,
          leaseMs: SLACK_HOUSEKEEPING_LEASE_MS,
        })
      ).map((row) => ({ row, now: options.now })),
    release: ({ row, now }) =>
      releaseDueRow(columns, (row as InferSelectModel<T> & { id: string }).id, token(row), now),
    run: async ({ row, now }) => {
      const claimToken = token(row);
      if (!claimToken) throw new Error("Slack job has no claim token");
      const clock = opts.now ?? (now ? () => now : undefined);
      const id = (row as InferSelectModel<T> & { id: string }).id;
      try {
        return dueWorkOutcome(
          await run(row, housekeepingLease(db, columns, id, claimToken, clock), clock),
        );
      } catch (error) {
        if (error instanceof SlackExternalAdmissionSuperseded)
          return {
            next: new Date((clock?.() ?? new Date()).getTime() + 1000),
            preserveRetry: true,
          };
        throw error;
      }
    },
    complete: async ({ row, now }, outcome) => {
      const claimToken = token(row);
      if (!claimToken) return;
      await completeDueRow(db, {
        ...columns,
        id: (row as InferSelectModel<T> & { id: string }).id,
        token: claimToken,
        outcome,
        now: opts.now?.() ?? now,
      });
    },
  };
}
export const slackRosterScanJob = (db: AppDb, deps: HousekeepingDeps = {}) =>
  rowJob(
    db,
    "slack-roster-scan",
    rosterScanColumns,
    (row) => row.rosterClaimToken,
    (row, lease, now) => runRosterScanForInstallation(db, row.id, { ...deps, lease, now }),
    { predicate: sql`${accountIntegrations.provider} = 'slack'`, now: deps.now, concurrency: 1 },
  );
export const slackBindingTeardownJob = (db: AppDb, deps: HousekeepingDeps = {}) =>
  rowJob(
    db,
    "slack-binding-teardown",
    bindingTeardownColumns,
    (row) => row.teardownClaimToken,
    (row, lease, now) => drainStateFactBindingTeardown(db, row.id, lease, now),
    {
      now: deps.now,
      predicate: sql`(SELECT true FROM account_integrations a WHERE a.id = ${projectIntegrations.accountIntegrationId} AND a.provider = 'slack' LIMIT 1) IS TRUE`,
    },
  );
export const slackInstallationTeardownJob = (db: AppDb, deps: HousekeepingDeps = {}) =>
  rowJob(
    db,
    "slack-installation-teardown",
    installationTeardownColumns,
    (row) => row.teardownClaimToken,
    (row, lease, now) =>
      drainStateFactInstallationTeardown(db, row.id, lease, now, deps.revokeClientFactory),
    { predicate: sql`${accountIntegrations.provider} = 'slack'`, now: deps.now },
  );

function expiryJob(
  name: string,
  expire: (db: AppDb, options: { limit: number; now?: Date }) => Promise<string[]>,
  build: (options: { limit: number; now?: Date }) => SQL,
  selectiveOn: string[],
): DueWorkJob<string> {
  return {
    planCases: () => [
      { key: `${name}:expire`, selectiveOn, build: () => build({ limit: 4, now: new Date() }) },
    ],
    name,
    pollMs: 5_000,
    concurrency: 64,
    claim: expire,
    run: () => Promise.resolve({ next: null }),
    complete: () => Promise.resolve(),
  };
}
export const slackIdentityClaimExpiryJob = () =>
  expiryJob(
    "slack-identity-claim-expiry",
    expireSlackIdentityClaims,
    expireSlackIdentityClaimsSql,
    ["consumed_at", "expires_at"],
  );
export const slackReviewCapabilityExpiryJob = () =>
  expiryJob(
    "slack-review-capability-expiry",
    expireSlackReviewCapabilities,
    expireSlackReviewCapabilitiesSql,
    ["expires_at"],
  );

export function registerHousekeepingJobs(db: AppDb, register = registerDueWorkJob): () => void {
  const stop = [
    register(slackRosterScanJob(db)),
    register(slackIdentityClaimExpiryJob()),
    register(slackReviewCapabilityExpiryJob()),
    register(slackBindingTeardownJob(db)),
    register(slackInstallationTeardownJob(db)),
  ];
  return () => {
    for (const unregister of stop) unregister();
  };
}
