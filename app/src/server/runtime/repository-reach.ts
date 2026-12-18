import { scalarHookOwner } from "@/server/git/forge-due-sql";
import {
  TAG_READ,
  dueProofSql,
  tagProofLiveSql,
  tagDeliverySql,
  tagDeliveryLiveSql,
  joinedTagDeliveryLiveSql,
} from "@/server/integrations/forge/tag-work";
import { replyOwnersOpen, outboundLaneSql } from "@/server/integrations/outbound/forge-lane";
import { mcpReplayCandidateSql, mcpReplayDemandSql } from "@/server/engine/mcp-refresh-predicates";
import {
  routingWaitCandidateSql,
  routingWaitSql,
  type RoutingOwner,
  mailboxHeadSql,
} from "@/server/integrations/routing/runtime-wait";
import { inboundDeliveryHasBlockedWorkSql } from "@/server/integrations/routing/external-failure-sql";
import { runtimeInAccountSql, sharedFirstOrderSql } from "@/server/runtime/ownership";
import { outboxExternalSuppressedSql } from "@/server/integrations/outbound/external-predicates";
import {
  type ForgeKeySource,
  demandProjectCredentialsSql,
  forgeDueSuppressedSql,
  descriptors,
} from "@/server/git/forge-due-sql";
import { projectHookRestoreSql } from "@/server/git/github-app/project-hook-mode";
import { getTableName, sql, SQL } from "drizzle-orm";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  type forgeCiHeadStates,
  integrationInboxDeliveries,
  openIntegrationDeliveryStatusSql,
} from "@/server/db/schema";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { dbNow } from "@/server/db/sql-clock";
import { timestamptzArg } from "@/server/db/clock-arg";
import { SECRET_NAMES, secretExistsSql } from "@/server/kbs/secrets-store";
import { runtimeSessionLiveSql } from "@/server/runtime/connection-lease";
import { effectiveDueReadySql } from "@/server/scheduler/due-work";
import { ASLEEP_RUNTIME_STATUSES } from "@/server/runtime/presence";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  closedTaskSql,
  dueOwnersClosedSql,
  liveRequestOwnerSql,
} from "@/server/scheduler/due-owner-liveness";
import {
  taskRepositoryExecutionEnabled,
  taskRepositoryLaunchAllowedSql,
} from "@/server/git/task-repository";
import {
  PINNED_GITLAB_CI,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
} from "@/server/runtime/protocol";

/**
 * Repository reach: socket-free work that reaches the forge picks its runtime
 * at send time (`selectRuntimeForProviderOp`) among the runtimes serving the
 * project's account. While none of them is connected but one is asleep, that
 * work is held unclaimed, and it is wake demand on the runtime that would
 * serve it, so a sleeping hosted runtime starts for it. An account with no
 * placeable serving runtime is not held: nothing could wake for it. A CI head
 * run that fails for an absent runtime in such an account parks the head, and
 * `wakePlaceableParkedCiHeads` re-arms it once the account is placeable.
 */

/** Socket-free effects whose handler reaches the forge through a runtime. */
export const REPOSITORY_REACH_EFFECT_KINDS = [
  "result_member_merge",
  "base_branch_provision",
] as const satisfies readonly TaskEffectKind[];

const clockSql = (now?: Date | SQL): SQL => (now !== undefined ? timestamptzArg(now) : dbNow());

function servesAccountSql(account: SQL): SQL {
  return runtimeInAccountSql("reach_rt", account);
}

function connectedSql(now?: Date | SQL): SQL {
  return sql`(reach_rt.status = 'connected' AND ${runtimeSessionLiveSql({ alias: "reach_rt", now })})`;
}

const asleepSql = (): SQL =>
  sql`reach_rt.status IN (${sql.join(
    ASLEEP_RUNTIME_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  )})`;

type RuntimeCapabilities = string | readonly string[];

function capabilityArraySql(required: readonly string[]) {
  return sql`ARRAY[${sql.join(
    required.map((capability) => sql`${capability}`),
    sql`,`,
  )}]::text[]`;
}

function capabilityFilterSql(alias: string, required?: RuntimeCapabilities | SQL): SQL {
  if (required === undefined) return sql``;
  const advertised = sql`${sql.identifier(alias)}.capabilities`;
  return typeof required === "string"
    ? sql`AND ${required} = ANY(${advertised})`
    : required instanceof SQL
      ? sql`AND (${required} IS NULL OR ${advertised} @> ${required})`
      : sql`AND ${advertised} @> ${capabilityArraySql(required)}`;
}

function provisionCapabilitySql(): SQL | undefined {
  if (!taskRepositoryExecutionEnabled()) return undefined;
  return sql`(CASE WHEN task_effects.effect_kind = 'base_branch_provision'
    AND task_effects.payload ? 'bound'
    THEN ${capabilityArraySql(REPOSITORY_BOUND_PROVISION_CAPABILITIES)} END)`;
}

/** Some serving runtime is connected or asleep: a wait for it can end. */
export function repositoryRuntimeWaitableSql(
  account: SQL,
  now?: Date | SQL,
  requiredCapability?: RuntimeCapabilities,
): SQL<boolean> {
  return sql<boolean>`coalesce((SELECT true FROM runtimes reach_rt
    WHERE ${servesAccountSql(account)} ${capabilityFilterSql("reach_rt", requiredCapability)}
      AND (${connectedSql(now)} OR ${asleepSql()})
    LIMIT 1), false)`;
}

/**
 * Claim predicate: work for this account is not held for a sleeping runtime,
 * i.e. a serving runtime holds a fresh session or none is asleep. Keep the
 * account projection on the index lookup's value side instead of joining
 * a runtime scan to an independent one-row relation.
 */
export function repositoryRuntimeNotHeldSql(
  account: SQL,
  now?: Date | SQL,
  alreadyAdmitted = false,
  requiredCapability?: RuntimeCapabilities | SQL,
): SQL<boolean> {
  const liveOrUnplaceable = sql`bool_or(${connectedSql(now)}) OR NOT bool_or(${asleepSql()})`;
  // A bound recipe may outlive a reconnect to an older binary. Leave it
  // unclaimed until a matching live session exists rather than retrying unsent.
  const available =
    requiredCapability === undefined
      ? sql`COALESCE(${liveOrUnplaceable}, true)`
      : requiredCapability instanceof SQL
        ? sql`CASE WHEN ${requiredCapability} IS NULL THEN COALESCE(${liveOrUnplaceable}, true)
          ELSE COALESCE(bool_or(${connectedSql(now)}), false) END`
        : sql`COALESCE(bool_or(${connectedSql(now)}), false)`;
  return sql<boolean>`(${alreadyAdmitted ? sql`false` : repositoryAccountWorkSuppressedSql(account, now)} OR (SELECT ${available}
    FROM runtimes reach_rt WHERE ${servesAccountSql(account)}
      ${capabilityFilterSql("reach_rt", requiredCapability)}))`;
}

/** No serving runtime is connected, and one is asleep: the work waits for its wake. */
export function repositoryRuntimeAsleepOnlySql(account: SQL, now?: Date | SQL): SQL<boolean> {
  return sql<boolean>`NOT ${repositoryRuntimeNotHeldSql(account, now)}`;
}

const servingOrder = (alias: string, live: SQL, pin: SQL | null) => {
  const id = sql`${sql.identifier(alias)}.id`;
  return sql`${live} DESC, ${pin ? sql`(${id} = ${pin}) IS TRUE DESC,` : sql``}
    ${sharedFirstOrderSql(alias)}, ${id}`;
};

/**
 * The runtime that serves the account's repository work: connected first, as
 * provider selection prefers live sockets, then the task pin, Shared, and id.
 */
export function repositoryServingRuntimeSql(
  account: SQL,
  pin: SQL | null,
  now?: Date | SQL,
  requiredCapability?: RuntimeCapabilities,
): SQL {
  return sql`(SELECT reach_rt.id FROM runtimes reach_rt
    WHERE ${servesAccountSql(account)} ${capabilityFilterSql("reach_rt", requiredCapability)}
      AND (${connectedSql(now)} OR ${asleepSql()})
    ORDER BY ${servingOrder("reach_rt", connectedSql(now), pin)}
    LIMIT 1)`;
}

/** Whether a runtime-absence wait can end; otherwise the caller keeps its failure path. */
export async function isRepositoryRuntimeWaitable(
  db: AppDbOrTx,
  accountId: string,
  requiredCapability?: RuntimeCapabilities,
): Promise<boolean> {
  const result = await db.execute<{ waitable: boolean }>(
    sql`SELECT ${repositoryRuntimeWaitableSql(sql`${accountId}`, undefined, requiredCapability)} AS waitable`,
  );
  return result.rows[0]?.waitable === true;
}

export async function isRepositoryRuntimeAsleepOnly(
  db: AppDbOrTx,
  accountId: string,
): Promise<boolean> {
  const result = await db.execute<{ held: boolean }>(
    sql`SELECT ${repositoryRuntimeAsleepOnlySql(sql`${accountId}`)} AS held`,
  );
  return result.rows[0]?.held === true;
}

/** Re-arm delay after a send found no serving runtime socket. */
export const REPOSITORY_RUNTIME_WAIT_MS = 5_000;

/**
 * A due job's no-attempt wait for an absent runtime the account can still
 * get back (connected elsewhere or asleep). `null` keeps the failure path:
 * another error or no placeable serving runtime.
 */
export async function repositoryRuntimeWait(
  db: AppDbOrTx,
  accountId: string | null | undefined,
  error: Error | null | undefined,
  now?: Date,
): Promise<{ next: Date; preserveRetry: true } | null> {
  if (!accountId || !isRuntimeAbsentError(error)) return null;
  if (!(await isRepositoryRuntimeWaitable(db, accountId))) return null;
  return {
    next: new Date((await dueWorkTime(db, now)).getTime() + REPOSITORY_RUNTIME_WAIT_MS),
    preserveRetry: true,
  };
}

/** How often the CI job looks for parked heads whose account became placeable. */
export const CI_PARKED_WAKE_INTERVAL_MS = 5_000;
/** Bound on one wake sweep, its handoff publications included. */
export const CI_PARKED_WAKE_WATCHDOG_MS = 60_000;
/** Parked heads re-armed per sweep; the rest follow on later sweeps. */
const CI_PARKED_WAKE_BATCH = 100;

/**
 * Re-arm parked CI heads (`runtime_unplaceable_since` set, no deadline) of every
 * account that is placeable again under the predicate the park was taken on.
 * Driven from placeable runtimes, so an unplaceable account's backlog is never
 * read. Locked heads are skipped and found by a later sweep while the account
 * stays placeable; heads whose owners are all closed are left parked.
 */
export async function wakePlaceableParkedCiHeads(
  tx: AppDbOrTx,
  now?: Date,
): Promise<WokenCiHead[]> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Re-arms parked CI head deadlines only; the caller declares the woken heads' task sources.
  const result = await tx.execute<{
    id: string;
    terminal_demand: boolean;
    demand_revision: number;
    covered_demand_revision: number | null;
    inventory_status: WokenCiHead["inventoryStatus"];
  }>(wakePlaceableParkedCiHeadsSql(now));
  return result.rows.map((row) => ({
    id: row.id,
    terminalDemand: row.terminal_demand,
    demandRevision: row.demand_revision,
    coveredDemandRevision: row.covered_demand_revision,
    inventoryStatus: row.inventory_status,
  }));
}

/** A woken head's id and the demand fields that decide whether its PR card returns to `preparing`. */
export type WokenCiHead = Pick<
  typeof forgeCiHeadStates.$inferSelect,
  "id" | "terminalDemand" | "demandRevision" | "coveredDemandRevision" | "inventoryStatus"
>;

/**
 * The {@link wakePlaceableParkedCiHeads} statement, returning each woken head's {@link WokenCiHead} columns. The
 * update addresses the locked rows by `ctid`, so its cost is one heap page per
 * woken head whatever the table size. A row updated after the statement's
 * snapshot stays locked but unwoken and is found by the next sweep.
 */
export function wakePlaceableParkedCiHeadsSql(now?: Date, probe = false): SQL {
  const clock = clockSql(now);
  const ownersClosed = dueOwnersClosedSql("forge_ci_head_states");
  return sql`WITH ready AS MATERIALIZED (
      SELECT reach_rt.account_id FROM runtimes reach_rt
      WHERE ${connectedSql(now)}
      UNION
      (SELECT reach_rt.account_id FROM runtimes reach_rt WHERE ${asleepSql()}
       ORDER BY reach_rt.status, reach_rt.account_id OFFSET 0)),
    woken AS (
      SELECT picked.row_ctid FROM ready CROSS JOIN LATERAL (
        SELECT forge_ci_head_states.ctid AS row_ctid FROM forge_ci_head_states
        -- Keep the account on the ordered index path. Equality can let the
        -- planner satisfy ORDER BY id with a global ID walk and filter by
        -- account only after reading unrelated parked rows.
        WHERE forge_ci_head_states.account_id >= ready.account_id
          AND forge_ci_head_states.account_id <= ready.account_id
          AND forge_ci_head_states.runtime_unplaceable_since IS NOT NULL
          AND forge_ci_head_states.due_at IS NULL
          AND forge_ci_head_states.claim_token IS NULL
          AND forge_ci_head_states.retry_gave_up_at IS NULL
          ${ownersClosed ? sql`AND NOT ${ownersClosed}` : sql``}
        ORDER BY forge_ci_head_states.account_id, forge_ci_head_states.id
        LIMIT ${CI_PARKED_WAKE_BATCH}
        ${probe ? sql`` : sql`FOR UPDATE OF forge_ci_head_states SKIP LOCKED`}) picked
      LIMIT ${CI_PARKED_WAKE_BATCH})
    ${
      probe
        ? sql`SELECT 1 FROM woken LIMIT 1`
        : sql`UPDATE forge_ci_head_states SET due_at = ${clock}
    WHERE forge_ci_head_states.ctid = ANY(ARRAY(SELECT row_ctid FROM woken))
    RETURNING forge_ci_head_states.id, forge_ci_head_states.terminal_demand,
      forge_ci_head_states.demand_revision, forge_ci_head_states.covered_demand_revision,
      forge_ci_head_states.inventory_status`
    }`;
}

// Owner-row accounts and pins, written against each owner table's own name.
const projectAccount = (projectId: SQL): SQL =>
  sql`(SELECT reach_p.account_id FROM projects reach_p WHERE reach_p.id = ${projectId})`;
const taskAccount = (taskId: SQL): SQL =>
  sql`(SELECT reach_p.account_id FROM tasks reach_t JOIN projects reach_p ON reach_p.id = reach_t.project_id
    WHERE reach_t.id = ${taskId})`;
const taskPin = (taskId: SQL): SQL =>
  sql`(SELECT reach_t.runtime_id FROM tasks reach_t WHERE reach_t.id = ${taskId})`;

export const repositoryReachAccounts = {
  // Each repository effect's own owner row: lighter than its task, whose wide
  // index set would be planned inside every effect claim.
  taskEffect: projectAccount(sql`(CASE task_effects.effect_kind
    WHEN 'result_member_merge' THEN (SELECT reach_c.project_id FROM result_member_merge_commands reach_c
      WHERE reach_c.id = task_effects.target)
    WHEN 'base_branch_provision' THEN task_effects.payload->>'projectId' END)`),
  prReconcile: projectAccount(sql`pr_reconciles.project_id`),
  artifact: taskAccount(sql`artifacts.task_id`),
  providerEventReceipt: projectAccount(sql`provider_event_receipts.project_id`),
  projectWebhookReconcile: sql`case when ${scalarHookOwner(sql`project_webhook_reconciles.project_id`)} then ${projectAccount(sql`project_webhook_reconciles.project_id`)} end`,
  projectHookReconcile: sql`case when project_hook_reconciles.remote_id is null and ${scalarHookOwner(sql`project_hook_reconciles.project_id`)} then ${projectAccount(sql`project_hook_reconciles.project_id`)} end`,
  forgeCiHead: sql`forge_ci_head_states.account_id`,
  forgeTagConfirmation: sql`forge_tag_confirmations.account_id`,
  projectHookCleanup: sql`CASE WHEN project_hook_cleanups.remote_id IS NULL THEN project_hook_cleanups.account_id END`,
  integrationOutbox: sql`integration_outbox.account_id`,
};

const resealActionable = sql`account_keys.status = 'retiring' AND account_keys.retire_requested_at IS NULL
  AND EXISTS (SELECT 1 FROM secrets s WHERE s.kid = account_keys.id AND s.account_id = account_keys.account_id OFFSET 0)
  AND EXISTS (SELECT 1 FROM account_keys target WHERE target.account_id = account_keys.account_id AND target.status = 'active' OFFSET 0)`;
export function resealRuntimeNotHeldSql(now?: Date | SQL) {
  return sql<boolean>`(NOT (${resealActionable}) OR ${repositoryRuntimeNotHeldSql(sql`account_keys.account_id`, now, true)})`;
}

const routingAccount = (table: RoutingOwner) =>
  table === "task_input_mailbox"
    ? sql`(SELECT d.account_id FROM integration_inbox_deliveries d WHERE d.id = task_input_mailbox.delivery_id)`
    : sql`integration_inbox_deliveries.account_id`;

function tagProofNeedsRuntimeSql(clock: SQL) {
  return sql`(${tagProofLiveSql}
    and coalesce((access_target#>>'{frozen,failed}')::numeric+86400000>extract(epoch from ${clock}::timestamptz)*1000,true))`;
}

export function tagProofNotHeldSql(clock: SQL) {
  const account = sql`integration_inbox.account_id`;
  return sql`(not ${tagProofNeedsRuntimeSql(clock)}
    or not ${repositoryRuntimeWaitableSql(account, clock, TAG_READ)}
    or ${repositoryRuntimeNotHeldSql(account, clock, true, TAG_READ)})`;
}

/** Batch intake already joined the lane owner. Only remote ingress can
 * carry an admitted signed follow-up. Check its source only on a real wait
 * without a capable runtime: revoked work must still settle offline. */
export function joinedDeliveryNotHeldSql(lane: "scalar" | "staged-forge", now?: Date | SQL) {
  const account = sql`owner.account_id`;
  const wait = routingWaitSql("integration_inbox_deliveries", account, clockSql(now));
  const ordinary = repositoryRuntimeNotHeldSql(account, now, true);
  const available =
    lane === "scalar"
      ? ordinary
      : sql`CASE
    WHEN integration_inbox.access_target#>'{frozen,routing,tagProof}' IS NULL THEN ${ordinary}
    WHEN ${repositoryRuntimeNotHeldSql(account, now, true, TAG_READ)} THEN true
    ELSE NOT ${joinedTagDeliveryLiveSql} END`;
  return sql`(SELECT CASE WHEN ${wait} THEN ${available} ELSE true END
    FROM (SELECT integration_inbox_deliveries.account_id AS account_id OFFSET 0) owner)`;
}

export function routingRuntimeNotHeldSql(table: RoutingOwner, now?: Date | SQL): SQL<boolean> {
  const account = sql`owner.account_id`;
  const bound =
    table === "integration_inbox_deliveries"
      ? sql`(CASE WHEN ${tagDeliverySql} THEN ${capabilityArraySql([TAG_READ])} END)`
      : undefined;
  return sql<boolean>`(SELECT NOT ${routingWaitSql(table, account, clockSql(now))} OR
    ${bound ? sql`(${tagDeliverySql} AND NOT ${tagDeliveryLiveSql}) OR` : sql.empty()}
    ${repositoryRuntimeNotHeldSql(account, now, true, bound)} FROM (SELECT ${routingAccount(table)} AS account_id OFFSET 0) owner)`;
}

/** Outbox rows whose destination is a forge thread. */
export const forgeOutboxRowSql = (): SQL =>
  sql`(integration_outbox.destination->>'provider') IN ('github', 'gitlab')`;

/** Same predicate serves app-side claim release and hosted runtime demand exclusion. */
export function repositoryWorkSuppressedSql(
  table: string,
  firstFailedColumn: string | SQL = "retry_first_failed_at",
  idColumn = "id",
  now?: Date | SQL,
  keySource: ForgeKeySource = "standalone",
): SQL<boolean> {
  const first =
    typeof firstFailedColumn === "string"
      ? sql.raw(`${table}.${firstFailedColumn}`)
      : firstFailedColumn;
  const id = sql.raw(`${table}.${idColumn}`);
  const suppressed =
    table === "integration_outbox"
      ? outboxExternalSuppressedSql(now)
      : descriptors.some((d) => getTableName(d.table) === table)
        ? forgeDueSuppressedSql(table, id, now, true, keySource)
        : sql`EXISTS (SELECT 1 FROM external_failure_blocked_work efw
          WHERE efw.work_kind = ${table} AND efw.work_id = (${id})::text)`;
  return sql<boolean>`(${suppressed} OR (${first}) + interval '24 hours' <= ${clockSql(now)}) IS TRUE`;
}
const outboxFirstFailed = sql`CASE WHEN integration_outbox.status = 'unconfirmed'
  THEN integration_outbox.reconcile_first_failed_at ELSE integration_outbox.retry_first_failed_at END`;
function repositoryAccountWorkSuppressedSql(account: SQL, now?: Date | SQL): SQL<boolean> {
  const owners: [SQL, string, string, string][] = [
    [repositoryReachAccounts.taskEffect, "task_effects", "retry_first_failed_at", "id"],
    [repositoryReachAccounts.prReconcile, "pr_reconciles", "retry_first_failed_at", "id"],
    [repositoryReachAccounts.artifact, "artifacts", "mergeability_retry_first_failed_at", "id"],
    [
      repositoryReachAccounts.providerEventReceipt,
      "provider_event_receipts",
      "repair_retry_first_failed_at",
      "id",
    ],
    [
      repositoryReachAccounts.projectWebhookReconcile,
      "project_webhook_reconciles",
      "retry_first_failed_at",
      "project_id",
    ],
    [repositoryReachAccounts.forgeCiHead, "forge_ci_head_states", "retry_first_failed_at", "id"],
    [
      repositoryReachAccounts.forgeTagConfirmation,
      "forge_tag_confirmations",
      "retry_first_failed_at",
      "id",
    ],
    [
      repositoryReachAccounts.projectHookCleanup,
      "project_hook_cleanups",
      "retry_first_failed_at",
      "id",
    ],
    [
      repositoryReachAccounts.projectHookReconcile,
      "project_hook_reconciles",
      "retry_first_failed_at",
      "project_id",
    ],
    [
      repositoryReachAccounts.integrationOutbox,
      "integration_outbox",
      "retry_first_failed_at",
      "id",
    ],
  ];
  const owner = owners.find(([key]) => key === account);
  if (account === repositoryReachAccounts.integrationOutbox)
    return repositoryWorkSuppressedSql("integration_outbox", outboxFirstFailed, "id", now);
  return owner
    ? repositoryWorkSuppressedSql(owner[1], owner[2], owner[3], now)
    : sql<boolean>`false`;
}

/**
 * A closed task's base-branch provision is rejected app-side at execution: it is
 * never held for a sleeping runtime nor wake demand.
 */
export function closedTaskRepositoryEffectSql(): SQL<boolean> {
  return sql<boolean>`(task_effects.effect_kind = 'base_branch_provision'
    AND ${closedTaskSql(sql`task_effects.task_id`)})`;
}

/** Effects claim gate; other kinds pass. */
export function repositoryEffectNotHeldSql(
  now?: Date | SQL,
  alreadyAdmitted = false,
): SQL<boolean> {
  return sql<boolean>`(task_effects.effect_kind NOT IN (${sql.join(
    REPOSITORY_REACH_EFFECT_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  )}) OR ${closedTaskRepositoryEffectSql()}
    OR ${repositoryRuntimeNotHeldSql(repositoryReachAccounts.taskEffect, now, alreadyAdmitted, provisionCapabilitySql())})`;
}

/**
 * Ready-to-claim test shared by the generic due-row descriptors: mirrors
 * `claimDueRowsQuery`, including its standalone expired-claim recovery.
 */
function dueRowRanges(
  table: string,
  columns: {
    due: string;
    claimToken: string;
    claimUntil: string;
    retryNotBefore: string;
    retryGaveUpAt?: string;
  },
  clock: SQL,
): [SQL, SQL] {
  // Single-relation range scans need no qualifier. Hook reconciliation joins projects.
  const col = (name: string) =>
    sql.raw(table === "project_hook_reconciles" ? `${table}.${name}` : name);
  const due = effectiveDueReadySql(
    {
      due: col(columns.due),
      claimToken: col(columns.claimToken),
      retryNotBefore: col(columns.retryNotBefore),
      ...(columns.retryGaveUpAt ? { retryGaveUpAt: col(columns.retryGaveUpAt) } : {}),
    },
    clock,
  );
  const expired = sql`(${col(columns.claimUntil)} IS NOT NULL AND ${col(columns.claimUntil)} < ${clock})`;
  return [due, expired];
}

function dueRowEligibleSql(table: string, retryNotBefore: string, now?: Date | SQL): SQL {
  const ownersClosed = dueOwnersClosedSql(table);
  const id = ["project_webhook_reconciles", "project_hook_reconciles"].includes(table)
    ? "project_id"
    : "id";
  return sql`(${ownersClosed ? sql`NOT ${ownersClosed} AND ` : sql``}
    NOT ${repositoryWorkSuppressedSql(table, retryNotBefore.replace("not_before", "first_failed_at"), id, now, "demand")})`;
}

/** Keep disjoint access paths on the time indexes, then plan the owner policy once. */
function readyRowsSql(table: string, ranges: readonly SQL[]): SQL {
  const relation = sql.raw(table);
  return sql`(${sql.join(
    ranges.map((condition) => sql`SELECT * FROM ${relation} WHERE ${condition}`),
    sql` UNION ALL `,
  )} OFFSET 0) ${relation}`;
}

const STANDARD_DUE = {
  due: "due_at",
  claimToken: "claim_token",
  claimUntil: "claim_until",
  retryNotBefore: "retry_not_before",
  retryGaveUpAt: "retry_gave_up_at",
};

/** How long a CI head's app-side eligibility check may hold or wake a runtime. */
export const FORGE_CI_ELIGIBILITY_TTL_MS = 5 * 60_000;

/**
 * Predicate shared by the CI head claim gate and its wake arm: a head is held for
 * a runtime only while its app-side eligibility check is recent. An expired check
 * returns the head to the app, which re-checks it without a runtime.
 */
export function forgeCiHeadCheckedSql(now?: Date | SQL): SQL {
  return sql`(forge_ci_head_states.eligible_checked_at > ${clockSql(now)} - make_interval(secs => ${FORGE_CI_ELIGIBILITY_TTL_MS / 1000}))`;
}

/** Predicate shared by the ordinary hook-cleanup claim and its wake arm. */
export function ordinaryHookCleanupPredicateSql(): SQL {
  return sql`(CASE WHEN project_hook_cleanups.remote_id IS NULL THEN true ELSE false END
    AND ${scalarHookOwner(sql`project_hook_cleanups.project_id`)} AND project_hook_cleanups.completed_at IS NULL
    AND project_hook_cleanups.deletion_request_id IS NULL
    AND project_hook_cleanups.registration_id IS NULL
    AND (SELECT true FROM projects p
      WHERE p.id = project_hook_cleanups.project_id
        AND (SELECT p.canvas_deletion_started_at IS NOT NULL OR a.deletion_started_at IS NOT NULL
          FROM accounts a WHERE a.id = p.account_id) IS TRUE
      LIMIT 1) IS NOT TRUE)`;
}

/** Deletion's claim and runtime demand share retry, completion and lease eligibility. */
export function deletionHookCleanupReadySql(now?: Date | SQL): SQL {
  const clock = clockSql(now);
  return sql`(CASE WHEN project_hook_cleanups.remote_id IS NULL THEN true ELSE false END
    AND ${scalarHookOwner(sql`project_hook_cleanups.project_id`)} AND project_hook_cleanups.completed_at IS NULL
    AND project_hook_cleanups.deletion_request_id IS NOT NULL
    AND project_hook_cleanups.retry_gave_up_at IS NULL
    AND coalesce(project_hook_cleanups.retry_not_before, '-infinity'::timestamptz) <= ${clock}
    AND (project_hook_cleanups.claim_token IS NULL OR project_hook_cleanups.claim_until < ${clock}))`;
}

const replyAllowed = sql`(NOT ${outboundLaneSql(true)} OR (${replyOwnersOpen}))`;
const ordinaryForgeOutbox = sql`${forgeOutboxRowSql()} AND ${replyAllowed}`;

/**
 * Repository work running now on any account this runtime serves: a leased
 * socket-free repository effect or a live claim on a repository due row. The
 * claim does not record the runtime `selectRuntimeForProviderOp` sends through
 * (ready sockets determine the choice at send time), so every serving
 * runtime stays busy until the claim ends. Expired claims are due work instead.
 */
export function runtimeRepositoryInFlightSql(
  runtimeId: string | SQL,
  now?: Date | SQL,
  hooks: "scalar" | "external" = "scalar",
  effects: "check" | "none-leased" = "check",
): SQL {
  const clock = clockSql(now);
  const serves = (account: SQL) =>
    sql`EXISTS (SELECT 1 FROM runtimes reach_rt
      WHERE reach_rt.id = ${runtimeId} AND ${servesAccountSql(account)})`;
  const accounts = repositoryReachAccounts;
  const claimed = (table: string, account: SQL, prefix = "") => {
    const col = (name: string) => sql.raw(`${table}.${prefix}${name}`);
    return sql`EXISTS (SELECT 1 FROM ${sql.raw(table)}
      WHERE ${col("claim_until")} >= ${clock} AND ${col("claim_token")} IS NOT NULL
        AND ${serves(account)})`;
  };
  return sql`(
    ${
      effects === "none-leased"
        ? sql`false`
        : sql`EXISTS (SELECT 1 FROM task_effects WHERE task_effects.state = 'leased'
      AND task_effects.effect_kind IN (${sql.join(
        REPOSITORY_REACH_EFFECT_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})
      AND ${serves(accounts.taskEffect)})`
    }
    OR ${claimed("account_keys", sql`account_keys.account_id`, "reseal_")}
    OR EXISTS (SELECT 1 FROM integration_oauth_tokens WHERE provider = 'mcp' AND refresh_lease_id IS NOT NULL
      AND refresh_runtime_id = ${runtimeId} AND refresh_lease_until > ${clock})
    OR ${claimed("pr_reconciles", accounts.prReconcile)}
    OR ${claimed("artifacts", accounts.artifact, "mergeability_")}
    OR ${claimed("provider_event_receipts", accounts.providerEventReceipt, "repair_")}
    OR ${hooks === "external" ? sql`false` : claimed("project_webhook_reconciles", accounts.projectWebhookReconcile)}
    OR ${claimed("forge_ci_head_states", accounts.forgeCiHead)}
    OR ${
      hooks === "external"
        ? sql`exists(select from integration_inbox i join runtimes reach_rt on reach_rt.id=${runtimeId}
    where i.connection_key='forge_staged_fact:v1' and i.access_target#>>'{frozen,completion}' is null
    and (i.access_target#>>'{frozen,claim,until}')::numeric>=extract(epoch from ${clock}::timestamptz)*1000
    and ${servesAccountSql(sql`i.account_id`)} ${capabilityFilterSql("reach_rt", TAG_READ)})`
        : sql`false`
    }
    OR ${claimed("forge_tag_confirmations", accounts.forgeTagConfirmation)}
    OR ${hooks === "external" ? sql`false` : claimed("project_hook_cleanups", accounts.projectHookCleanup)}
    OR ${hooks === "external" ? sql`false` : claimed("project_hook_reconciles", accounts.projectHookReconcile)}
    OR EXISTS (SELECT 1 FROM integration_inbox_deliveries d JOIN integration_inbox i ON i.id = d.inbox_id
      WHERE d.claim_until >= ${clock} AND d.claim_token IS NOT NULL AND i.provider IN ('github','gitlab')
        AND (i.access_target#>'{frozen,routing,tagProof}' is null or exists(select from runtimes rt where rt.id=${runtimeId} ${capabilityFilterSql("rt", TAG_READ)}))
        AND ${serves(sql`d.account_id`)})
    OR EXISTS (SELECT 1 FROM task_input_mailbox m WHERE m.claim_until >= ${clock} AND m.claim_token IS NOT NULL
      AND EXISTS (SELECT 1 FROM task_input_mailbox origin JOIN integration_inbox_deliveries d ON d.id = origin.delivery_id
        JOIN integration_inbox i ON i.id = d.inbox_id WHERE origin.task_id = m.task_id AND origin.drained_at IS NULL
          AND i.provider IN ('github','gitlab') AND ${serves(sql`d.account_id`)}))
    OR EXISTS (SELECT 1 FROM integration_outbox WHERE ${ordinaryForgeOutbox}
      AND ((integration_outbox.claim_expires_at > ${clock}
          AND integration_outbox.claim_token IS NOT NULL)
        OR (integration_outbox.reconcile_claim_expires_at > ${clock}
          AND integration_outbox.reconcile_claim_token IS NOT NULL))
      AND ${serves(accounts.integrationOutbox)})
  )`;
}

/**
 * Held repository work this runtime would serve. Each arm is its source's own
 * due test plus the serving-runtime match, so a connected serving runtime
 * stays non-quiet while the work is due and an asleep one is woken for it.
 * Candidate mode checks the ready ranges without resolving forge credentials,
 * ledger keys or the winning runtime. Only a negative is conclusive.
 */
export function runtimeRepositoryDemandSql(
  runtimeId: string | SQL,
  now?: Date | SQL,
  mode: "exact" | "candidate" = "exact",
  {
    hooks = "scalar",
    pinnedCi = false,
  }: { hooks?: "scalar" | "external"; pinnedCi?: boolean } = {},
): SQL {
  const candidate = mode === "candidate";
  const clock = clockSql(now);
  const provisionCapability = provisionCapabilitySql();
  // All demand arms choose from the same account and presence snapshot.
  const servingCandidates = sql`serving AS MATERIALIZED (
    SELECT r.* FROM (SELECT reach_rt.id, reach_rt.account_id, reach_rt.assignee_user_id,
      ${pinnedCi || provisionCapability ? sql`reach_rt.capabilities,` : sql``}
      ${connectedSql(now)} AS live, ${asleepSql()} AS asleep FROM runtimes reach_rt
      WHERE reach_rt.account_id = (SELECT account_id FROM runtimes WHERE id = ${runtimeId})) r
    WHERE live OR asleep)`;
  const serves = (account: SQL, pin: SQL | null, requiredCapability?: SQL) =>
    candidate
      ? sql`true`
      : sql`(SELECT s.id FROM serving s WHERE s.account_id = ${account}
      ${capabilityFilterSql("s", requiredCapability)}
      ORDER BY ${servingOrder("s", sql`s.live`, pin)} LIMIT 1) = ${runtimeId}`;
  const accounts = repositoryReachAccounts;
  const rowArm = (
    table: string,
    due: Parameters<typeof dueRowRanges>[1],
    account: SQL,
    pin: SQL | null,
    extra: SQL = sql`true`,
    required?: SQL,
  ) => {
    const ranges = dueRowRanges(table, due, clock);
    if (candidate) {
      // Read the two index heads, not every owner waiting for a future retry.
      // Other owner policy may reject the head; that requires an exact check.
      const relation = sql.raw(table);
      const deadline = effectiveDueAtSql(sql.raw(due.due), sql.raw(due.retryNotBefore));
      const expiry = sql.raw(due.claimUntil);
      return sql`((SELECT ${deadline} FROM ${relation} WHERE ${sql.raw(due.due)} IS NOT NULL
        AND ${sql.raw(due.claimToken)} IS NULL
        ${due.retryGaveUpAt ? sql`AND ${sql.raw(due.retryGaveUpAt)} IS NULL` : sql``}
        ORDER BY 1 LIMIT 1) <= ${clock} OR
        (SELECT ${expiry} FROM ${relation} WHERE ${expiry} IS NOT NULL ORDER BY 1 LIMIT 1) < ${clock})`;
    }
    return sql`EXISTS (SELECT 1 FROM ${sql.raw(table)} WHERE ${extra}
      AND (${ranges[0]} OR ${ranges[1]})
      AND ${dueRowEligibleSql(table, due.retryNotBefore, now)} AND ${serves(account, pin, required)})`;
  };
  // Inline the common owner policy into each independently indexed EXISTS.
  // This lets the planner cost each ready range together with its owner lookup.
  const prRanges = dueRowRanges("pr_reconciles", STANDARD_DUE, clock);
  const prDemand = candidate
    ? rowArm("pr_reconciles", STANDARD_DUE, accounts.prReconcile, null)
    : sql`(WITH eligible_pr AS NOT MATERIALIZED (
    SELECT * FROM pr_reconciles
    WHERE ${dueRowEligibleSql("pr_reconciles", STANDARD_DUE.retryNotBefore, now)}
      AND ${serves(accounts.prReconcile, taskPin(sql`pr_reconciles.task_id`))}
  ) SELECT ${sql.join(
    prRanges.map((ready) => sql`EXISTS (SELECT 1 FROM eligible_pr pr_reconciles WHERE ${ready})`),
    sql` OR `,
  )})`;
  // Each owner has its own readiness rules, but the frozen cleanup target
  // has one suppression policy and serving account regardless of ownership.
  // Keep the ordinary policy common to both indexed scans. Deletion owns
  // a separate readiness predicate and never depends on the ordinary deadline.
  const cleanupRows = sql`(WITH ordinary AS NOT MATERIALIZED (
    SELECT * FROM project_hook_cleanups WHERE ${ordinaryHookCleanupPredicateSql()}
  ) ${sql.join(
    dueRowRanges("project_hook_cleanups", STANDARD_DUE, clock).map(
      (ready) => sql`SELECT * FROM ordinary WHERE ${ready}`,
    ),
    sql` UNION ALL `,
  )}
    UNION ALL SELECT * FROM project_hook_cleanups WHERE ${deletionHookCleanupReadySql(now)}
    AND EXISTS (SELECT 1 FROM hard_deletion_requests reach_hd
      WHERE reach_hd.id = project_hook_cleanups.deletion_request_id AND reach_hd.blocked_reason IS NULL)
    OFFSET 0) project_hook_cleanups`;
  const outboxArm = (dispatch: SQL, ...reconcile: SQL[]) => {
    const source = readyRowsSql("integration_outbox", [
      sql`${forgeOutboxRowSql()} AND integration_outbox.status = 'pending' AND ${dispatch}`,
      ...reconcile.map(
        (range) => sql`${forgeOutboxRowSql()}
        AND integration_outbox.status = 'unconfirmed'
        AND integration_outbox.resolution IS DISTINCT FROM 'dismissed' AND ${range}`,
      ),
    ]);
    return sql`EXISTS (SELECT 1 FROM ${source}
      WHERE ${replyAllowed} AND ${candidate ? sql`true` : sql`NOT ${repositoryWorkSuppressedSql("integration_outbox", outboxFirstFailed, "id", now)}`}
        AND ${serves(accounts.integrationOutbox, taskPin(sql`integration_outbox.task_id`))})`;
  };
  const openDelivery = openIntegrationDeliveryStatusSql(integrationInboxDeliveries.status);
  const routingCandidates = (table: RoutingOwner, eligible: SQL) => {
    const account = routingAccount(table);
    const ordinary =
      pinnedCi && table === "integration_inbox_deliveries"
        ? sql`and not ${tagDeliverySql}`
        : sql.empty();
    const ranges = dueRowRanges(table, STANDARD_DUE, clock);
    if (candidate) {
      // Screen the due and expired ranges against one open/wait predicate.
      const open =
        table === "integration_inbox_deliveries" ? openDelivery : sql`drained_at IS NULL`;
      return sql`SELECT ${account} FROM ${sql.raw(table)}
        WHERE (${ranges[0]} OR ${ranges[1]}) AND ${open} AND ${routingWaitCandidateSql} AND retry_gave_up_at IS NULL ${ordinary}`;
    }
    return sql`SELECT ${account} AS account_id FROM ${readyRowsSql(table, ranges)}
      WHERE ${sql.raw(table)}.retry_gave_up_at IS NULL AND ${eligible} AND ${routingWaitSql(table, account, clock)} ${ordinary}`;
  };
  return sql`(${candidate ? sql`` : sql`WITH ${servingCandidates}, ${demandProjectCredentialsSql()}`} SELECT
    EXISTS (SELECT 1 FROM task_effects WHERE task_effects.state = 'pending'
      AND task_effects.effect_kind IN (${sql.join(
        REPOSITORY_REACH_EFFECT_KINDS.map((kind) => sql`'${sql.raw(kind)}'`),
        sql`, `,
      )})
      AND ${
        candidate
          ? sql`true`
          : sql`NOT ${repositoryWorkSuppressedSql("task_effects", "retry_first_failed_at", "id", now)}
      AND NOT ${closedTaskRepositoryEffectSql()}
      AND (task_effects.effect_kind <> 'base_branch_provision'
        OR ${taskRepositoryLaunchAllowedSql(sql`task_effects.task_id`)})`
      }
      AND task_effects.retry_gave_up_at IS NULL
      AND greatest(task_effects.available_at, task_effects.retry_not_before) <= ${clock}
      AND ${serves(accounts.taskEffect, taskPin(sql`task_effects.task_id`), provisionCapability)})
    OR ${prDemand}
    OR ${rowArm(
      "artifacts",
      {
        due: "mergeability_next_check_at",
        claimToken: "mergeability_claim_token",
        claimUntil: "mergeability_claim_until",
        retryNotBefore: "mergeability_retry_not_before",
        retryGaveUpAt: "mergeability_retry_gave_up_at",
      },
      accounts.artifact,
      taskPin(sql`artifacts.task_id`),
    )}
    OR ${rowArm(
      "provider_event_receipts",
      {
        due: "repair_due_at",
        claimToken: "repair_claim_token",
        claimUntil: "repair_claim_until",
        retryNotBefore: "repair_retry_not_before",
        retryGaveUpAt: "repair_retry_gave_up_at",
      },
      accounts.providerEventReceipt,
      taskPin(sql`provider_event_receipts.task_id`),
    )}
    OR ${hooks === "external" ? sql`false` : rowArm("project_webhook_reconciles", STANDARD_DUE, accounts.projectWebhookReconcile, null)}
    OR ${rowArm(
      "forge_ci_head_states",
      STANDARD_DUE,
      accounts.forgeCiHead,
      null,
      forgeCiHeadCheckedSql(now),
      pinnedCi
        ? sql`(CASE WHEN forge_ci_head_states.provider='gitlab' THEN ${capabilityArraySql(PINNED_GITLAB_CI)} END)`
        : undefined,
    )}
    ${
      pinnedCi
        ? sql`OR EXISTS (SELECT 1 FROM integration_inbox_deliveries d
      JOIN integration_inbox i ON i.id=d.inbox_id
      WHERE i.connection_key='forge_machine:request:v1' AND i.access_target#>>'{frozen,mode}'='pinned_machine'
        AND d.status='pending' AND ${liveRequestOwnerSql(sql`i`)}
        AND ((d.claim_token IS NULL AND d.due_at<=${clock}) OR d.claim_until<=${clock})
        AND ${serves(sql`d.account_id`, null, sql`(CASE WHEN i.provider='gitlab' THEN ${capabilityArraySql(PINNED_GITLAB_CI)} END)`)})`
        : sql``
    }
    OR ${
      pinnedCi
        ? sql`exists(select from integration_inbox where ${dueProofSql(clock)} and ${tagProofNeedsRuntimeSql(clock)}
     and ${repositoryServingRuntimeSql(sql`integration_inbox.account_id`, null, now, TAG_READ)}=${runtimeId})
     OR exists(select from integration_inbox_deliveries where ${openDelivery} and retry_gave_up_at is null
     and (${sql.join(dueRowRanges("integration_inbox_deliveries", STANDARD_DUE, clock), sql` OR `)})
     and ${tagDeliverySql} and ${tagDeliveryLiveSql}
     and ${routingWaitSql("integration_inbox_deliveries", sql`integration_inbox_deliveries.account_id`, clock)}
     and not ${inboundDeliveryHasBlockedWorkSql(sql`integration_inbox_deliveries.id`)}
     and ${repositoryServingRuntimeSql(sql`integration_inbox_deliveries.account_id`, null, now, TAG_READ)}=${runtimeId})`
        : sql`false`
    }
    OR ${rowArm("forge_tag_confirmations", STANDARD_DUE, accounts.forgeTagConfirmation, null)}
    ${
      hooks === "external"
        ? sql.empty()
        : candidate
          ? sql`OR EXISTS (SELECT FROM ${readyRowsSql(
              "project_hook_reconciles",
              dueRowRanges("project_hook_reconciles", STANDARD_DUE, clock),
            )}
              JOIN projects reach_hp ON reach_hp.id=project_hook_reconciles.project_id
              WHERE project_hook_reconciles.remote_id is null and ${scalarHookOwner(sql`reach_hp.id`)} and ${projectHookRestoreSql("candidate")})
            OR ${rowArm("project_hook_cleanups", STANDARD_DUE, accounts.projectHookCleanup, null)}
            OR EXISTS (SELECT 1 FROM project_hook_cleanups WHERE ${deletionHookCleanupReadySql(now)})`
          : sql`OR EXISTS (SELECT 1 FROM ${cleanupRows}
      WHERE NOT ${repositoryWorkSuppressedSql("project_hook_cleanups", "retry_first_failed_at", "id", now, "demand")}
        AND ${serves(accounts.projectHookCleanup, null)})
    OR EXISTS (SELECT 1 FROM project_hook_reconciles
      JOIN projects reach_hp ON reach_hp.id = project_hook_reconciles.project_id
      WHERE ${dueRowEligibleSql("project_hook_reconciles", STANDARD_DUE.retryNotBefore, now)}
        AND (${sql.join(dueRowRanges("project_hook_reconciles", STANDARD_DUE, clock), sql` OR `)})
        AND ${projectHookRestoreSql(mode)}
        AND ${secretExistsSql("project", sql`reach_hp.id`, SECRET_NAMES.gitToken)}
        AND ${serves(accounts.projectHookReconcile, null)})`
    }
    OR EXISTS (SELECT 1 FROM (
      ${routingCandidates(
        "integration_inbox_deliveries",
        sql`${openDelivery}
        AND NOT ${inboundDeliveryHasBlockedWorkSql(sql`integration_inbox_deliveries.id`)}`,
      )}
      UNION ALL ${routingCandidates("task_input_mailbox", mailboxHeadSql())}
      UNION ALL SELECT account_id FROM ${readyRowsSql(
        "account_keys",
        dueRowRanges(
          "account_keys",
          {
            due: "reseal_due_at",
            claimToken: "reseal_claim_token",
            claimUntil: "reseal_claim_until",
            retryNotBefore: "reseal_retry_not_before",
          },
          clock,
        ),
      )} WHERE ${candidate ? sql`true` : resealActionable}
      ) AS routing WHERE ${
        candidate
          ? sql`routing.account_id = (SELECT account_id FROM runtimes WHERE id = ${runtimeId})`
          : serves(sql`routing.account_id`, null)
      })
    OR ${candidate ? mcpReplayCandidateSql(runtimeId, clock) : mcpReplayDemandSql(runtimeId, sql`(SELECT account_id FROM serving WHERE id = ${runtimeId})`, clock)}
    OR ${outboxArm(
      effectiveDueReadySql(
        {
          due: sql`due_at`,
          claimToken: sql`claim_token`,
          retryNotBefore: sql`retry_after`,
        },
        clock,
      ),
      effectiveDueReadySql(
        {
          due: sql`reconcile_due_at`,
          claimToken: sql`reconcile_claim_token`,
          retryNotBefore: sql`reconcile_retry_after`,
        },
        clock,
      ),
      sql`reconcile_claim_expires_at IS NOT NULL
      AND reconcile_claim_expires_at <= ${clock}`,
    )}
  )`;
}
