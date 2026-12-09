import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import {
  externalMutationTransaction,
  lockExternalCauseMutation,
} from "@/server/external-failure/mutation-fence";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  accountIntegrations,
  externalFailureCauses,
  externalFailureBlockedWork,
} from "@/server/db/schema";
import { linkBlockedWork } from "@/server/external-failure/cause";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import {
  registerExternalWorkKind,
  type BlockedExternalWork,
  type ExternalCause,
} from "@/server/external-failure/registry";
import { markUnblockPending } from "@/server/external-failure/locking";
import { withExternalAttempt, withExternalReadAttempt } from "@/server/external-failure/attempt";
import {
  createExternalAttemptCache,
  type ExternalAttemptCache,
} from "@/server/external-failure/attempt-cache";
import type { ExternalWorkOwner } from "@/server/external-failure/types";
import type { SlackClient } from "./client";

export class SlackExternalAdmissionSuperseded extends ExternalAdmissionSupersededError {
  constructor() {
    super("credential");
    this.name = "SlackExternalAdmissionSuperseded";
  }
}

type Kind = "slack_housekeeping" | "slack_canvas_sync" | "slack_canvas_import";
interface Owner extends Partial<ExternalWorkOwner> {
  now?: Date;
  leaseToken?: string;
  cache?: ExternalAttemptCache;
  firstFailedAt?: Date | null;
}
const methods = {
  authTest: "auth.test",
  authRevoke: "auth.revoke",
  usersList: "users.list",
  usergroupsList: "usergroups.list",
  filesInfoCanvas: "files.info",
  canvasesDownloadHtml: "download",
  canvasesSectionsLookup: "canvases.sections.lookup",
  canvasesCreate: "canvases.create",
  canvasesDelete: "canvases.delete",
  canvasesEdit: "canvases.edit",
  canvasesAccessSet: "canvases.access.set",
  canvasesAccessDelete: "canvases.access.delete",
} as const;

/** Exact read allowlist; unknown/new operations retain the mutation root requirement. */
const readOperations = new Set<string>([
  "readDocument",
  methods.authTest,
  methods.usersList,
  methods.usergroupsList,
  methods.filesInfoCanvas,
  methods.canvasesDownloadHtml,
  methods.canvasesSectionsLookup,
]);

/** Non-secret generation of the credential captured by the client factory. */
export interface SlackExternalCredential {
  id: string;
  accountId: string;
  lifecycleRevision: number;
  accessRevision: number;
}

/** Fold fail-soft installation suppression into a caller's existing SQL. */
export function slackInstallationBlockedSql(integrationId: string | SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${externalFailureCauses}
    WHERE ${externalFailureCauses.system} = 'slack'
      AND ${externalFailureCauses.scopeKey} = 'integration:' || (${integrationId})::text
      AND (${externalFailureCauses.blockedAt} IS NOT NULL
        OR ${externalFailureCauses.firstFailedAt} + interval '24 hours' <= statement_timestamp()))`;
}

/** All gates precede the delegated client's lease/dispatch checks and HTTP attempts. */
export async function slackExternalCall<T>(
  db: AppDbOrTx,
  credential: SlackExternalCredential,
  kind: Kind,
  operation: string,
  run: () => Promise<T>,
  owner?: Owner,
): Promise<T> {
  const workOwner =
    owner?.workId && owner.workKind
      ? {
          workKind: owner.workKind,
          workId: owner.workId,
          taskId: owner.taskId,
          projectId: owner.projectId,
        }
      : undefined;
  const key = {
    accountId: credential.accountId,
    system: "slack" as const,
    scopeKey: `integration:${credential.id}`,
    credentialKey: `slack:${credential.id}`,
    workKind: `${kind}:${operation}`,
  };
  try {
    const attempt = readOperations.has(operation) ? withExternalReadAttempt : withExternalAttempt;
    return await attempt({
      db,
      projection: {
        sql: sql`SELECT ${accountIntegrations.accountId} AS account_id,
        'slack'::text AS system, ${key.scopeKey}::text AS scope_key,
        ${key.credentialKey}::text AS credential_key, ${key.workKind}::text AS work_kind,
        ${accountIntegrations.lifecycleRevision} AS lifecycle_revision,
        ${accountIntegrations.accessRevision} AS access_revision
        FROM ${accountIntegrations}
        WHERE ${accountIntegrations.id} = ${credential.id} AND ${accountIntegrations.provider} = 'slack'`,
      },
      expectedGeneration: [
        { actual: sql`external_key.account_id`, expected: credential.accountId },
        { actual: sql`external_key.lifecycle_revision`, expected: credential.lifecycleRevision },
        { actual: sql`external_key.access_revision`, expected: credential.accessRevision },
      ],
      integrationId: credential.id,
      projectId: owner?.projectId,
      firstFailedAt: owner?.firstFailedAt,
      now: owner?.now,
      owner: workOwner,
      cache: owner?.cache,
      identity: owner?.cache
        ? {
            key,
            owner: workOwner,
            leaseToken: owner.leaseToken ?? "none",
            credentialFingerprint: `${credential.lifecycleRevision}:${credential.accessRevision}`,
          }
        : undefined,
      slow: {
        async lockOwner(tx) {
          const [current] = await tx
            .select({
              accountId: accountIntegrations.accountId,
              lifecycleRevision: accountIntegrations.lifecycleRevision,
              accessRevision: accountIntegrations.accessRevision,
            })
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, credential.id))
            .for("share");
          if (
            !current ||
            current.accountId !== credential.accountId ||
            current.lifecycleRevision !== credential.lifecycleRevision ||
            current.accessRevision !== credential.accessRevision
          )
            throw new SlackExternalAdmissionSuperseded();
        },
      },
      run,
    });
  } catch (error) {
    if (error instanceof ExternalAdmissionSupersededError)
      throw new SlackExternalAdmissionSuperseded();
    throw error;
  }
}

export function withSlackExternalClient(
  db: AppDbOrTx,
  credential: SlackExternalCredential,
  kind: Kind,
  client: SlackClient,
  owner?: Owner,
): SlackClient {
  credential = Object.freeze({
    id: credential.id,
    accountId: credential.accountId,
    lifecycleRevision: credential.lifecycleRevision,
    accessRevision: credential.accessRevision,
  });
  const attemptOwner = owner
    ? { ...owner, cache: owner.cache ?? createExternalAttemptCache() }
    : undefined;
  return {
    ...client,
    authTest: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.authTest,
        () => client.authTest(...args),
        attemptOwner,
      ),
    authRevoke: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.authRevoke,
        () => client.authRevoke(...args),
        attemptOwner,
      ),
    usersList: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.usersList,
        () => client.usersList(...args),
        attemptOwner,
      ),
    usergroupsList: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.usergroupsList,
        () => client.usergroupsList(...args),
        attemptOwner,
      ),
    filesInfoCanvas: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.filesInfoCanvas,
        () => client.filesInfoCanvas(...args),
        attemptOwner,
      ),
    canvasesDownloadHtml: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesDownloadHtml,
        () => client.canvasesDownloadHtml(...args),
        attemptOwner,
      ),
    canvasesSectionsLookup: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesSectionsLookup,
        () => client.canvasesSectionsLookup(...args),
        attemptOwner,
      ),
    canvasesCreate: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesCreate,
        () => client.canvasesCreate(...args),
        attemptOwner,
      ),
    canvasesDelete: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesDelete,
        () => client.canvasesDelete(...args),
        attemptOwner,
      ),
    canvasesEdit: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesEdit,
        () => client.canvasesEdit(...args),
        attemptOwner,
      ),
    canvasesAccessSet: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesAccessSet,
        () => client.canvasesAccessSet(...args),
        attemptOwner,
      ),
    canvasesAccessDelete: (...args) =>
      slackExternalCall(
        db,
        credential,
        kind,
        methods.canvasesAccessDelete,
        () => client.canvasesAccessDelete(...args),
        attemptOwner,
      ),
  };
}

const sources = {
  document_binding_work: {
    table: "document_binding_work",
    filter: "binding_id IN (SELECT id FROM document_bindings WHERE account_integration_id = $ID)",
    lease: "lease_expires_at",
    block:
      "last_error_code = 'external_cause_blocked', next_attempt_at = NULL, dirty_since = NULL, written_at = NULL, lease_token = NULL, lease_expires_at = NULL",
    reset:
      "last_error_code = NULL, first_failed_at = NULL, failure_count = 0, dirty_since = CURRENT_TIMESTAMP, written_at = CURRENT_TIMESTAMP, next_attempt_at = CURRENT_TIMESTAMP",
  },
  document_bindings: {
    table: "document_bindings",
    filter: "account_integration_id = $ID",
    lease: "pull_lease_expires_at",
    block: "next_pull_at = NULL, pull_lease_token = NULL, pull_lease_expires_at = NULL",
    reset: "next_pull_at = CURRENT_TIMESTAMP, pull_failure_count = 0",
  },
  canvas_import_requests: {
    table: "canvas_import_requests",
    filter: "account_integration_id = $ID AND state = 'pending'",
    lease: "lease_expires_at",
    block:
      "state = 'failed', failure_code = 'external_cause_blocked', lease_token = NULL, lease_expires_at = NULL",
    reset:
      "state = 'pending', attempts = 0, failure_code = NULL, next_attempt_at = CURRENT_TIMESTAMP",
  },
  slack_installation_teardown: {
    table: "account_integrations",
    filter: "id = $ID",
    lease: "teardown_claim_until",
    block:
      "teardown_next_attempt_at = NULL, teardown_retry_gave_up_at = CURRENT_TIMESTAMP, teardown_retry_last_error = 'external_cause_blocked'",
    reset:
      "teardown_next_attempt_at = CURRENT_TIMESTAMP, teardown_retry_gave_up_at = NULL, teardown_retry_first_failed_at = NULL, teardown_retry_attempts = 0, teardown_retry_not_before = NULL, teardown_retry_last_error = NULL",
  },
  account_integrations: {
    table: "account_integrations",
    filter: "id = $ID",
    lease: "roster_claim_until",
    block:
      "roster_scan_due_at = NULL, roster_retry_gave_up_at = CURRENT_TIMESTAMP, roster_retry_last_error = 'external_cause_blocked'",
    reset:
      "roster_scan_due_at = CURRENT_TIMESTAMP, roster_retry_gave_up_at = NULL, roster_retry_first_failed_at = NULL, roster_retry_attempts = 0, roster_retry_not_before = NULL, roster_retry_last_error = NULL",
  },
} as const;
async function sourceFor(tx: AppDbOrTx, link: BlockedExternalWork) {
  if (link.workKind === "account_integrations") {
    const [cause] = await tx
      .select({ workKind: externalFailureCauses.workKind })
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.id, link.causeId));
    if (cause?.workKind === "slack_housekeeping:auth.revoke")
      return sources.slack_installation_teardown;
  }
  return Object.entries(sources).find(([name]) => name === link.workKind)?.[1];
}
async function lockLinks(tx: AppDbOrTx, links: readonly BlockedExternalWork[]) {
  const locked: BlockedExternalWork[] = [],
    skipped: BlockedExternalWork[] = [];
  for (const link of links) {
    const source = await sourceFor(tx, link);
    if (!source) {
      locked.push(link);
      continue;
    }
    if (source.table !== "account_integrations") {
      const context =
        link.workKind === "canvas_import_requests"
          ? await tx.execute<{ task_id: string | null; binding_id: string | null }>(
              sql`SELECT host_task_id AS task_id, NULL::text AS binding_id FROM canvas_import_requests WHERE id = ${link.workId}`,
            )
          : await tx.execute<{ task_id: string | null; binding_id: string | null }>(
              sql`SELECT d.task_id, b.id AS binding_id FROM document_bindings b LEFT JOIN documents d ON d.id = b.document_id WHERE b.id = ${link.workKind === "document_bindings" ? sql`${link.workId}` : sql`(SELECT binding_id FROM document_binding_work WHERE id = ${link.workId})`}`,
            );
      const owner = context.rows[0];
      if (!owner) {
        locked.push(link);
        continue;
      }
      if (owner.task_id) {
        const acquired = await tx.execute<{ acquired: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${owner.task_id}::text, ${0x43414e56}::bigint)) AS acquired`,
        );
        if (!acquired.rows[0]?.acquired) {
          skipped.push(link);
          continue;
        }
      }
      if (owner.binding_id) {
        const binding = await tx.execute(
          sql`SELECT id FROM document_bindings WHERE id = ${owner.binding_id} FOR UPDATE SKIP LOCKED`,
        );
        if (!binding.rows.length) {
          skipped.push(link);
          continue;
        }
      }
    }
    const rows = await tx.execute(
      sql`SELECT id FROM ${sql.raw(source.table)} WHERE id = ${link.workId} FOR UPDATE SKIP LOCKED`,
    );
    (rows.rows.length ? locked : skipped).push(link);
  }
  return { locked, skipped };
}
async function settle(tx: AppDbOrTx, cause: ExternalCause) {
  const id = cause.scopeKey.slice("integration:".length);
  const tables = cause.workKind.startsWith("slack_housekeeping:")
    ? [
        cause.workKind.endsWith(":auth.revoke")
          ? sources.slack_installation_teardown
          : sources.account_integrations,
      ]
    : cause.workKind.startsWith("slack_canvas_import:")
      ? [sources.canvas_import_requests]
      : [sources.document_binding_work, sources.document_bindings];
  for (const source of tables) {
    // Filter fragments are declared constants; the installation id is always a bound parameter.
    const [before, after] = source.filter.split("$ID");
    const taskId =
      source === sources.document_binding_work
        ? sql`(SELECT d.task_id FROM document_bindings b JOIN documents d ON d.id = b.document_id AND d.project_id = b.project_id WHERE b.id = document_binding_work.binding_id)`
        : source === sources.document_bindings
          ? sql`(SELECT d.task_id FROM documents d WHERE d.id = document_bindings.document_id AND d.project_id = document_bindings.project_id)`
          : source === sources.canvas_import_requests
            ? sql`host_task_id`
            : sql`NULL::text`;
    const projectId = source.table === "account_integrations" ? sql`NULL::text` : sql`project_id`;
    const candidates = await tx.execute<{
      id: string;
      task_id: string | null;
      project_id: string | null;
    }>(
      sql`SELECT id, ${taskId} AS task_id, ${projectId} AS project_id FROM ${sql.raw(source.table)} WHERE ${sql.raw(before ?? "")} ${id} ${sql.raw(after ?? "")}`,
    );
    for (const row of candidates.rows) {
      await linkBlockedWork(
        tx,
        cause.id,
        {
          workKind: source.table,
          workId: row.id,
          taskId: row.task_id,
          projectId: row.project_id,
        },
        new Date(),
      );
      const owners = await lockLinks(tx, [
        {
          causeId: cause.id,
          workKind: source.table,
          workId: row.id,
          taskId: row.task_id,
          projectId: row.project_id,
          blockedAt: new Date(),
          unblockPendingAt: null,
          unblockEpisode: null,
        },
      ]);
      if (!owners.locked.length) continue;
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Registered failure hooks update only the declared provider work/retry metadata after SKIP LOCKED owner admission.
      await tx.execute(
        sql`UPDATE ${sql.raw(source.table)} SET ${sql.raw(source.block)} WHERE id IN (SELECT id FROM ${sql.raw(source.table)} WHERE id = ${row.id} AND (${sql.raw(source.lease)} IS NULL OR ${sql.raw(source.lease)} <= CURRENT_TIMESTAMP) FOR UPDATE SKIP LOCKED)`,
      );
    }
  }
}
for (const kind of ["slack_housekeeping", "slack_canvas_sync", "slack_canvas_import"] as const)
  registerExternalWorkKind(kind, {
    settleOutstanding: settle,
    lockUnblockOwners: lockLinks,
    unblock: async (tx, links) => {
      const owners = await lockLinks(tx, links);
      await markUnblockPending(tx, owners.skipped);
      for (const link of owners.locked) {
        const source = await sourceFor(tx, link);
        if (source)
          // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Only linked provider retry metadata is revived under its non-waiting owner prefix.
          await tx.execute(
            sql`UPDATE ${sql.raw(source.table)} SET ${sql.raw(source.reset)} WHERE id = ${link.workId} AND ${sql.raw(link.workKind === "canvas_import_requests" ? "state = 'failed' AND failure_code = 'external_cause_blocked'" : link.workKind === "document_bindings" ? "state IN ('live', 'provisioning')" : link.workKind === "document_binding_work" ? "last_error_code = 'external_cause_blocked'" : source === sources.slack_installation_teardown ? "teardown_retry_last_error = 'external_cause_blocked'" : "roster_retry_last_error = 'external_cause_blocked'")}`,
          );
      }
    },
  });

/** Re-check after a self-settling Canvas pass releases its live lease. */
export async function settleReleasedSlackBlock(db: AppDbOrTx, workId: string): Promise<void> {
  const domains = async (tx: AppDbOrTx) => {
    const rows = await tx
      .select({ accountId: externalFailureCauses.accountId })
      .from(externalFailureCauses)
      .innerJoin(
        externalFailureBlockedWork,
        eq(externalFailureBlockedWork.causeId, externalFailureCauses.id),
      )
      .where(
        and(
          eq(externalFailureBlockedWork.workKind, "document_binding_work"),
          eq(externalFailureBlockedWork.workId, workId),
        ),
      );
    return rows.map((row) => row.accountId);
  };
  await externalMutationTransaction(
    db,
    async (tx, prelockedDomains) => {
      const accounts = await domains(tx);
      if (prelockedDomains && accounts.some((accountId) => !prelockedDomains.has(accountId)))
        throw new ExternalCauseBusyError();
      for (const accountId of new Set(accounts)) await lockExternalCauseMutation(tx, accountId);

      const rows = await tx
        .select({ cause: externalFailureCauses })
        .from(externalFailureCauses)
        .innerJoin(
          externalFailureBlockedWork,
          eq(externalFailureBlockedWork.causeId, externalFailureCauses.id),
        )
        .where(
          and(
            eq(externalFailureBlockedWork.workKind, "document_binding_work"),
            eq(externalFailureBlockedWork.workId, workId),
            accounts.length
              ? sql`(${sql.join(
                  [...new Set(accounts)].map(
                    (accountId) =>
                      sql`${externalFailureCauses.accountId} IS NOT DISTINCT FROM ${accountId}::text`,
                  ),
                  sql` OR `,
                )})`
              : sql`false`,
          ),
        )
        .for("update", { of: externalFailureCauses });
      if ((await domains(tx)).some((accountId) => !accounts.includes(accountId)))
        throw new ExternalCauseBusyError();
      for (const row of rows) if (row.cause.blockedAt) await settle(tx, row.cause);
    },
    domains,
  );
}
