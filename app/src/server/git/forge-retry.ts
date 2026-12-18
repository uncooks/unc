import { taskRepositoryExecutionEnabled } from "./task-repository";
import { restartDeferral, restarting, settleResponse } from "@/server/git/forge-recovery";
import {
  forgeFailureDetail,
  providerErrorCause,
  type PublicFailureCause,
} from "@/server/engine/chat-failure-copy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import type { AppDb } from "@/server/db/client";
import { withDbRetry } from "@/server/db/retry";
import type { Tx } from "@/server/task-state/tx";
import { describeLockContention } from "@/server/db/error";
import { forgeHeldCredentialCurrentSql } from "./forge-due-sql";
import { withProviderSendBinder, type ProviderSendBinder } from "./provider-send-binder";
import { resolvedCredentialIdentity } from "./credential-identity";
import { jsonStringField } from "@/lib/json-value";
import {
  descriptors,
  descriptor,
  physical,
  idColumn,
  projectColumn,
  ownerQuery,
  forgeDueClaimStateSql,
  forgeDueKeyProjection,
  forgeDueObservationSql,
  forgeDueSuppressedSql,
  type Descriptor,
} from "./forge-due-sql";
export { forgeDueObservationSql } from "./forge-due-sql";
import { registerDueExternalPolicy } from "@/server/scheduler/due-external-policy";
import {
  externalBlockedWorkSql,
  createExternalAttemptCache,
  acquireExternalAdmission,
  invalidateExternalAttempt,
  type ExternalAttemptCache,
  type ExternalAttemptIdentity,
} from "@/server/external-failure";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { registerExternalWorkKind } from "@/server/external-failure/registry";
import {
  isRemoteHookFailureCause,
  isRemoteHookFailureLink,
  lockRemoteHookFailureOwners,
  settleOutstandingRemoteHookFailure,
  unblockRemoteHookFailureOwners,
} from "./remote-hook-failure-owners";
import type { RepoProject } from "@/server/engine/repo";
import { loadProjectHookMode } from "./github-app/project-hook-mode";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import { GitProviderError } from "./errors";
import { classifyRepositoryNotFound } from "@/server/external-failure/classify";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, getColumns, getTableName, sql, type SQL } from "drizzle-orm";
import * as schema from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { projectRepoSelection } from "@/server/engine/repo";
import { resolveProjectConnections } from "./connection";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import type { ForgeFrozenAuthority } from "@/server/integrations/forge/contracts";
import {
  ExternalCauseBlockedError,
  externalCauseGate,
  externalCauseKeyIdentity,
  externalFailureReport,
  externalFailureFromError,
  withExternalCause,
  repositoryScopeKey,
  linkBlockedWork,
  lockOwnersSkipLocked,
  markUnblockPending,
  classifyExternalFailure,
  recordExternalFailure,
  clearExternalFailureCause,
  type ExternalCauseKey,
  type ExternalCause,
  type ExternalAdmission,
  type ExternalFailureReport,
  type BlockedExternalWork,
} from "@/server/external-failure";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { dueWorkTime } from "@/server/scheduler/due-work-time";

export function forgeAuthorityFailureKey(
  authority: ForgeFrozenAuthority,
  kind: string,
  operation: string,
): ExternalCauseKey {
  return {
    accountId: authority.accountId,
    system: authority.provider,
    scopeKey: repositoryScopeKey({
      provider: authority.provider,
      host: authority.repository.host,
      repoId: authority.repository.id,
      repoUrl: authority.repository.url,
    }),
    credentialKey:
      authority.config.via === "pat"
        ? `pat:${authority.secretId ?? "none"}`
        : `${authority.provider === "github" ? "app" : "gitlab_bot"}:${authority.config.integrationId}`,
    workKind: `${kind}:${operation}`,
  };
}

/** Credential selection metadata only: no token issuance or provider I/O. */
export async function projectForgeFailureKey(
  db: AppDbOrTx,
  projectId: string,
  kind: string,
  operation: string,
  options: {
    forcePat?: boolean;
    preferPat?: boolean;
    repoUrl?: string;
    provider?: "github" | "gitlab";
  } = {},
): Promise<ExternalCauseKey | null> {
  const [project] = await db
    .select(projectRepoSelection())
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  const provider = options.provider ?? project?.gitProvider;
  const repoUrl = options.repoUrl ?? project?.repoUrl;
  if (!project || !provider || !repoUrl) return null;
  const [secret] = await db
    .select({ id: schema.secrets.id })
    .from(schema.secrets)
    .where(
      and(
        eq(schema.secrets.scope, "project"),
        eq(schema.secrets.scopeId, project.id),
        eq(schema.secrets.name, SECRET_NAMES.gitToken),
      ),
    );
  const [connection] =
    (options.forcePat && (kind !== "forge_webhook_admin" || provider === "github")) ||
    (options.preferPat && secret)
      ? []
      : await resolveProjectConnections(db, [project]);
  const candidate = connection?.candidate;
  return {
    accountId: project.accountId,
    system: provider,
    scopeKey: repositoryScopeKey({
      provider,
      repoId: sameRepositoryUrl(repoUrl, project.repoUrl ?? "", provider)
        ? project.forgeRepoId
        : null,
      repoUrl,
    }),
    credentialKey: candidate
      ? `${candidate.kind === "github_app" ? "app" : "gitlab_bot"}:${candidate.integrationId}`
      : secret
        ? `pat:${secret.id}`
        : "none",
    workKind: `${kind}:${operation}`,
  };
}

interface Owner extends Record<string, string | boolean | ForgeFrozenAuthority | null> {
  id: string;
  account_id: string | null;
  project_id: string | null;
  task_id: string | null;
  first: string | null;
  live: boolean;
  authority: ForgeFrozenAuthority | null;
  repo_url: string | null;
  provider: "github" | "gitlab" | null;
  installation_id: string | null;
  deletion_request_id: string | null;
  hook_id: string | null;
  orphan_reported_at: string | null;
  registration_id: string | null;
}
async function owner(db: AppDbOrTx, d: Descriptor, id: string, now?: Date): Promise<Owner | null> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- ownerQuery is a pure SELECT projection shared with admission and claim SQL.
  return (await db.execute<Owner>(ownerQuery(d, sql`${id}`, now))).rows[0] ?? null;
}

async function ownerKey(
  db: AppDbOrTx,
  d: Descriptor,
  row: Owner,
): Promise<ExternalCauseKey | null> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- forgeDueKeyProjection builds a SELECT-only credential/scope relation.
  const result = await db.execute<{
    account_id: string;
    system: ExternalCauseKey["system"];
    scope_key: string;
    credential_key: string;
    work_kind: string;
  }>(forgeDueKeyProjection(getTableName(d.table), row.id, d.operation).sql);
  const key = result.rows[0];
  return key
    ? {
        accountId: key.account_id,
        system: key.system,
        scopeKey: key.scope_key,
        credentialKey: key.credential_key,
        workKind: key.work_kind,
      }
    : null;
}
export async function forgeDueAdmission(
  db: AppDbOrTx,
  table: string,
  id: string,
  now?: Date,
  operation?: string,
  credentialKeyOverride?: string,
  attempt?: Pick<ForgeDueAttemptOptions, "leaseToken" | "generation"> & { onSlowPath?: () => void },
  heldCredential?: { key: string; fingerprint: string },
): Promise<ExternalAdmission | null> {
  const d = descriptor(table);
  try {
    const admission = await externalCauseGate(
      db,
      forgeDueKeyProjection(table, id, operation, credentialKeyOverride, now),
      {
        now,
        expectedGeneration: heldCredential
          ? [
              {
                actual: forgeHeldCredentialCurrentSql(
                  heldCredential.key,
                  heldCredential.fingerprint,
                ),
                expected: true,
              },
            ]
          : undefined,
        rowContext: sql`external_key.row_context`,
        owner: { workKind: table, workId: id },
        ownerPredicate: sql<boolean>`(${attempt?.leaseToken ? sql`external_key.row_context->>'leaseToken' = ${attempt.leaseToken} AND (external_key.row_context->>'live')::boolean` : sql`true`})
          AND (${attempt?.generation !== undefined ? sql`external_key.row_context->>'generation' = ${String(attempt.generation)}` : sql`true`})`,
        slow: {
          lockOwner: async (tx) => {
            attempt?.onSlowPath?.();
            const current = await owner(tx, d, id);
            if (!current || !(await lockPrefix(tx, d, current)))
              throw new ExternalAdmissionSupersededError("owner");
          },
        },
      },
    );
    const projectId = admission.rowContext?.project_id;
    if (typeof projectId === "string") admission.projectId = projectId;
    if (
      admission.key.credentialKey.startsWith("app:") ||
      admission.key.credentialKey.startsWith("gitlab_bot:")
    )
      admission.integrationId = admission.key.credentialKey.slice(
        admission.key.credentialKey.indexOf(":") + 1,
      );
    return admission;
  } catch (error) {
    if (error instanceof ExternalAdmissionSupersededError && error.reason === "key") return null;
    throw error;
  }
}
function sameAdmissionKey(left: ExternalAdmission, right?: ExternalAdmission): boolean {
  return !!right && externalCauseKeyIdentity(left.key) === externalCauseKeyIdentity(right.key);
}
export interface ForgeDueAttemptOptions {
  pinnedInventory?: true;
  cache?: ExternalAttemptCache;
  leaseToken?: string;
  generation?: string | number;
  credentialFingerprint?: string;
}
interface ForgeDueScope {
  admission: ExternalAdmission | null;
  successes: Map<string, ExternalAdmission>;
  db: AppDbOrTx;
  table: string;
  id: string;
  now?: Date;
  failure?: ExternalFailureReport;
  cache: ExternalAttemptCache;
  identities: Map<string, ExternalAttemptIdentity>;
  pending: Map<string, Promise<ExternalAdmission | null>>;
  attempt: ForgeDueAttemptOptions;
}
const scope = new AsyncLocalStorage<ForgeDueScope>();
const activeOperation = new AsyncLocalStorage<{
  context: ForgeDueScope;
  operation: string;
  credential?: { key: string; fingerprint: string };
}>();
async function operationAdmission(
  context: ForgeDueScope,
  operation?: string,
  credential?: { key: string; fingerprint: string },
): Promise<ExternalAdmission | null> {
  const op = operation ?? descriptor(context.table).operation;
  const request = JSON.stringify([
    op,
    context.attempt.leaseToken,
    context.attempt.generation,
    credential?.key,
    credential?.fingerprint ?? context.attempt.credentialFingerprint,
  ]);
  const load = () =>
    forgeDueAdmission(
      context.db,
      context.table,
      context.id,
      context.now,
      op,
      credential?.key,
      context.attempt,
      credential,
    );
  // The factory's selected identity and the send's resolved identity share one observation.
  if (credential && !context.identities.has(request)) {
    const selected = [...context.identities.values()].find(
      (identity) =>
        identity.key.workKind === `${descriptor(context.table).kind}:${op}` &&
        identity.key.credentialKey === credential.key &&
        identity.credentialFingerprint === credential.fingerprint,
    );
    if (selected) context.identities.set(request, selected);
  }
  const identity = context.identities.get(request);
  if (identity) return acquireExternalAdmission(context.cache, identity, loadRequired);
  const pending = context.pending.get(request);
  if (pending) return pending;
  async function loadRequired() {
    const value = await load();
    if (!value) throw new ExternalAdmissionSupersededError("key");
    return value;
  }
  const preparing = load()
    .then(async (admission) => {
      if (!admission) return null;
      const captured = admission.rowContext;
      const exact: ExternalAttemptIdentity = {
        key: admission.key,
        owner: { workKind: context.table, workId: context.id, projectId: admission.projectId },
        leaseToken:
          context.attempt.leaseToken ??
          (captured ? jsonStringField(captured, "leaseToken") : null) ??
          "unclaimed",
        generation:
          context.attempt.generation ??
          (captured ? jsonStringField(captured, "generation") : null) ??
          "",
        credentialFingerprint:
          credential?.fingerprint ??
          context.attempt.credentialFingerprint ??
          JSON.stringify(captured?.credentialFingerprint ?? admission.key.credentialKey),
      };
      context.identities.set(request, exact);
      return acquireExternalAdmission(context.cache, exact, () => Promise.resolve(admission));
    })
    .finally(() => context.pending.delete(request));
  context.pending.set(request, preparing);
  return preparing;
}
/** Restore the exact provider evidence belonging to a selected fetch. */
export function captureForgeDueEvidence() {
  const context = scope.getStore();
  const admission = context?.admission ?? null;
  const failure = context?.failure;
  const successes = new Map(context?.successes);
  return () => {
    if (!context) return;
    context.admission = admission;
    context.successes = new Map(successes);
    if (failure) context.failure = failure;
    else delete context.failure;
  };
}

/** Only successful provider calls, never DB-only/no-op returns, supply success evidence. */
export async function forgeDueCall<T>(
  run: () => Promise<T>,
  success: (value: T) => boolean = () => true,
  probe?: () => Promise<object>,
  operation?: string,
  failure?: (value: T) => Error | null,
  credential?: { key: string; fingerprint: string },
  binderSend = false,
): Promise<T> {
  const context = scope.getStore();
  const op = operation ?? (context ? descriptor(context.table).operation : undefined);
  const active = activeOperation.getStore();
  const held =
    credential ??
    (active && active.context === context && active.operation === op
      ? active.credential
      : undefined);
  const admission = context ? await operationAdmission(context, op, held) : null;
  if (context && admission) context.admission = admission;
  const rowFirst = admission?.rowContext ? jsonStringField(admission.rowContext, "first") : null;
  try {
    if (
      admission &&
      rowFirst &&
      admission.now.getTime() >= new Date(rowFirst).getTime() + RETRY_GIVE_UP_MS
    ) {
      if (context)
        context.failure = {
          admission,
          failure: {
            disposition: "unit",
            errorClass: "retry_exhausted_24h",
            httpStatus: null,
            message: "External retries exhausted",
            hint: null,
          },
        };
      throw new GitProviderError("External retries exhausted", 400, "invalid");
    }
    if (admission?.blocked || context?.failure?.failure.disposition === "access") {
      const error = new GitProviderError("External cause blocked", 403, "forbidden");
      if (context && admission) context.failure ??= externalFailureReport(admission, error);
      throw error;
    }
    const execute = () => (admission ? withExternalCause(admission, run) : run());
    const value =
      context && op
        ? await activeOperation.run({ context, operation: op, credential: held }, execute)
        : await execute();
    const rejected = failure?.(value);
    if (context && admission && rejected)
      context.failure = externalFailureReport(admission, rejected);
    else if (context && admission && success(value)) {
      context.successes.set(externalCauseKeyIdentity(admission.key), admission);
      if (sameAdmissionKey(admission, context.failure?.admission)) delete context.failure;
    }
    return value;
  } catch (error) {
    // The pinned union classifies disappearing children after a bound diagnostic read.
    if (
      binderSend &&
      context?.attempt.pinnedInventory &&
      error instanceof GitProviderError &&
      (error.statusCode === 404 || error.errorClass === "not_found")
    )
      throw error;
    if (restartDeferral(error) || error instanceof UnsentDispatchContentionError) throw error;
    if (error instanceof ExternalAdmissionSupersededError) throw error;
    if (context && admission && error instanceof Error) {
      const report =
        probe &&
        error instanceof GitProviderError &&
        (error.statusCode === 404 || error.errorClass === "not_found")
          ? { admission, failure: await classifyRepositoryNotFound(error, probe) }
          : (externalFailureFromError(error) ?? externalFailureReport(admission, error));
      const priority = { access: 6, unit: 5, ambiguous: 4, transient: 3, unknown: 2, wait: 1 };
      if (
        !context.failure ||
        priority[report.failure.disposition] > priority[context.failure.failure.disposition]
      )
        context.failure = report;
    }
    throw error;
  }
}
async function contentionDueWait(
  db: AppDbOrTx,
  error: UnsentDispatchContentionError,
  now?: Date,
): Promise<DueWorkOutcome> {
  console.warn("[forge-due]", describeLockContention(error, error.site));
  return { next: new Date((await dueWorkTime(db, now)).getTime() + 1000), preserveRetry: true };
}

export const deferredRead = new WeakSet<DueWorkOutcome>();

export async function runForgeDueUnit(
  db: AppDb,
  table: string,
  id: string,
  run: () => Promise<DueWorkOutcome | Date | null>,
  now?: Date,
  attempt: ForgeDueAttemptOptions = {},
): Promise<DueWorkOutcome> {
  const parent = scope.getStore();
  const reuse =
    parent?.db === db &&
    parent.table === table &&
    parent.id === id &&
    (attempt.cache === undefined || attempt.cache === parent.cache) &&
    (attempt.leaseToken === undefined || attempt.leaseToken === parent.attempt.leaseToken) &&
    (attempt.generation === undefined || attempt.generation === parent.attempt.generation) &&
    (attempt.credentialFingerprint === undefined ||
      attempt.credentialFingerprint === parent.attempt.credentialFingerprint);
  return scope.run(
    reuse
      ? parent
      : {
          admission: null,
          successes: new Map(),
          db,
          table,
          id,
          now,
          cache: attempt.cache ?? createExternalAttemptCache(),
          identities: new Map(),
          pending: new Map(),
          attempt,
        },
    async () => {
      try {
        const d = descriptor(table);
        const binder: ProviderSendBinder = {
          nonWaiting: true,
          tracks: (operation) => (d.operations ?? [d.operation]).includes(operation),
          prepare: async (operation) => {
            await forgeDueCall(
              () => Promise.resolve(),
              () => false,
              undefined,
              operation,
            );
          },
          run: ({ operation, credential, fresh }, send) => {
            const context = scope.getStore();
            if (fresh && context) {
              for (const [request, identity] of context.identities) {
                if (identity.key.workKind === `${d.kind}:${operation}`) {
                  invalidateExternalAttempt(context.cache, identity);
                  context.identities.delete(request);
                }
              }
            }
            return forgeDueCall(
              send,
              (value) =>
                !(
                  value &&
                  typeof value === "object" &&
                  "status" in value &&
                  value.status === "unknown"
                ),
              undefined,
              operation,
              undefined,
              resolvedCredentialIdentity(credential) ?? undefined,
              true,
            );
          },
        };
        const result = await withProviderSendBinder(binder, run);
        const outcome: DueWorkOutcome =
          result instanceof Date ? { next: result } : (result ?? { next: null });
        const context = scope.getStore();
        const admission = context?.admission;
        const successes = [
          ...new Map(
            [...(outcome.externalSuccesses ?? []), ...(context?.successes.values() ?? [])].map(
              (admission) => [externalCauseKeyIdentity(admission.key), admission],
            ),
          ).values(),
        ].filter((a) => !sameAdmissionKey(a, context?.failure?.admission));
        if ("retryable" in outcome && outcome.error instanceof UnsentDispatchContentionError)
          return {
            ...(await contentionDueWait(db, outcome.error, now)),
            ...(successes.length ? { externalSuccesses: successes } : {}),
          };
        if (context?.failure?.failure.disposition === "access")
          return {
            retryable: context.failure.admission.blocked
              ? "external_cause_blocked"
              : "external_failure",
            external: context.failure,
            ...(successes.length ? { externalSuccesses: successes } : {}),
          };
        if ("retryable" in outcome && outcome.error instanceof ExternalAdmissionSupersededError)
          return { ...outcome, ...(successes.length ? { externalSuccesses: successes } : {}) };
        if ("retryable" in outcome)
          return {
            ...outcome,
            ...(successes.length ? { externalSuccesses: successes } : {}),
            ...(admission && (outcome.error || scope.getStore()?.failure)
              ? {
                  external:
                    outcome.external ??
                    scope.getStore()?.failure ??
                    (outcome.error ? externalFailureFromError(outcome.error) : undefined) ??
                    externalFailureReport(admission, outcome.error ?? { errorClass: "transient" }),
                }
              : {}),
          };
        return successes.length ? { ...outcome, externalSuccesses: successes } : outcome;
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error("Forge work failed");
        if (restartDeferral(error)) {
          const outcome: DueWorkOutcome = {
            next: null,
            preserveRetry: true,
            externalSuccesses: [...(scope.getStore()?.successes.values() ?? [])],
          };
          deferredRead.add(outcome);
          return outcome;
        }
        if (error instanceof UnsentDispatchContentionError)
          return {
            ...(await contentionDueWait(db, error, now)),
            externalSuccesses: [...(scope.getStore()?.successes.values() ?? [])],
          };
        if (error instanceof ExternalAdmissionSupersededError) throw error;
        const context = scope.getStore();
        let tagged = externalFailureFromError(error);
        const seen = new Set<Error>();
        for (
          let cause: Error | undefined = error;
          !tagged && cause instanceof Error && !seen.has(cause);
          cause = cause.cause instanceof Error ? cause.cause : undefined
        ) {
          seen.add(cause);
          tagged = externalFailureFromError(cause);
        }
        let admission: ExternalAdmission | null = context?.admission ?? tagged?.admission ?? null;
        // A local credential/config refusal can precede I/O; record it only on this slow path.
        if (
          !admission &&
          context &&
          !(error instanceof ExternalAdmissionSupersededError) &&
          classifyExternalFailure(error).disposition !== "unknown"
        ) {
          admission = await operationAdmission(context);
          context.admission = admission;
        }
        if (
          !admission ||
          (!scope.getStore()?.failure &&
            !tagged &&
            classifyExternalFailure(error).disposition === "unknown")
        )
          throw error;
        const external =
          scope.getStore()?.failure ?? tagged ?? externalFailureReport(admission, error);
        return {
          retryable: external.admission.blocked
            ? "external_cause_blocked"
            : external.failure.disposition === "unit"
              ? "external_unit_rejected"
              : "external_failure",
          external,
          externalSuccesses: [...(scope.getStore()?.successes.values() ?? [])].filter(
            (a) => !sameAdmissionKey(a, external.admission),
          ),
        };
      }
    },
  );
}

function pinned(table: string) {
  return table === "forge_ci_head_states" && taskRepositoryExecutionEnabled();
}

function sameKey(
  a: ExternalCauseKey,
  b: Pick<ExternalCause, "accountId" | "system" | "scopeKey" | "credentialKey" | "workKind">,
): boolean {
  return (
    a.accountId === b.accountId &&
    a.system === b.system &&
    a.scopeKey === b.scopeKey &&
    a.credentialKey === b.credentialKey &&
    a.workKind === b.workKind
  );
}
async function lockPrefix(tx: AppDbOrTx, d: Descriptor, row: Owner): Promise<boolean> {
  const sharedHead = pinned(getTableName(d.table));
  if (
    row.account_id &&
    !(
      await lockOwnersSkipLocked(tx, schema.accounts, [row.account_id], {
        rowLock: sharedHead ? "share" : "no key update",
      })
    ).locked.length
  )
    return false;
  if (
    !sharedHead &&
    row.project_id &&
    !(
      await lockOwnersSkipLocked(tx, schema.projects, [row.project_id], {
        rowLock: "no key update",
      })
    ).locked.length
  )
    return false;
  if (row.task_id && !(await lockOwnersSkipLocked(tx, schema.tasks, [row.task_id])).locked.length)
    return false;
  if (
    row.task_id &&
    !(
      await lockOwnersSkipLocked(tx, schema.taskStates, [row.task_id], {
        idColumn: schema.taskStates.taskId,
      })
    ).locked.length
  )
    return false;
  if (
    row.deletion_request_id &&
    !(await lockOwnersSkipLocked(tx, schema.hardDeletionRequests, [row.deletion_request_id])).locked
      .length
  )
    return false;
  const column = Object.values(getColumns(d.table)).find((col) => col.name === (d.id ?? "id"));
  return (
    (await lockOwnersSkipLocked(tx, d.table, [row.id], { idColumn: column })).locked.length > 0
  );
}
async function lockLinks(tx: AppDbOrTx, links: readonly BlockedExternalWork[]) {
  const locked: BlockedExternalWork[] = [],
    skipped: BlockedExternalWork[] = [];
  for (const link of links) {
    if (pinned(link.workKind)) {
      const { pinnedHead } = await import("@/server/integrations/forge/ci-pinned-links");
      if ((await pinnedHead(tx, link.workId)) === "busy") skipped.push(link);
      else locked.push(link);
      continue;
    }
    const d = descriptor(link.workKind),
      row = await owner(tx, d, link.workId);
    if (!row || (await lockPrefix(tx, d, row))) locked.push(link);
    else skipped.push(link);
  }
  return { locked, skipped };
}
function retryColumns(d: Descriptor) {
  const p = d.prefix ?? "";
  return {
    due: physical(d, d.due ?? "due_at"),
    attempts: physical(d, `${p}retry_attempts`),
    first: physical(d, `${p}retry_first_failed_at`),
    gate: physical(
      d,
      getTableName(d.table) === "webhook_deliveries" ? "next_attempt_at" : `${p}retry_not_before`,
    ),
    gaveUp: physical(d, `${p}retry_gave_up_at`),
    error: physical(
      d,
      getTableName(d.table) === "webhook_deliveries" ? "last_error" : `${p}retry_last_error`,
    ),
    token: physical(
      d,
      getTableName(d.table) === "webhook_deliveries" ? "recovery_claim_token" : `${p}claim_token`,
    ),
    until: physical(
      d,
      getTableName(d.table) === "webhook_deliveries" ? "recovery_claim_until" : `${p}claim_until`,
    ),
  };
}
async function park(
  tx: AppDbOrTx,
  d: Descriptor,
  row: Owner,
  blocked: boolean,
  now?: Date,
): Promise<void> {
  const p = d.prefix ?? "",
    table = getTableName(d.table),
    clock = now ? sql`${now}::timestamptz` : sql`clock_timestamp()`;
  const set = (name: string, value: SQL) => sql`${sql.identifier(name)} = ${value}`;
  const fields = [
    set(d.due ?? "due_at", blocked ? sql`NULL` : clock),
    set(`${p}retry_gave_up_at`, blocked ? clock : sql`NULL`),
    ...(table === "webhook_deliveries" ? [] : [set(`${p}retry_not_before`, sql`NULL`)]),
    set(
      table === "webhook_deliveries" ? "last_error" : `${p}retry_last_error`,
      blocked ? sql`'external_cause_blocked'` : sql`NULL`,
    ),
    set(table === "webhook_deliveries" ? "recovery_claim_token" : `${p}claim_token`, sql`NULL`),
    set(table === "webhook_deliveries" ? "recovery_claim_until" : `${p}claim_until`, sql`NULL`),
  ];
  if (blocked) {
    const columns = retryColumns(d);
    fields.push(
      set(
        `${p}retry_attempts`,
        sql`CASE
      WHEN ${columns.token} IS NOT NULL AND ${columns.until} <= ${clock}
      THEN ${columns.attempts} + 1 ELSE ${columns.attempts} END`,
      ),
    );
  }
  if (!blocked)
    fields.push(set(`${p}retry_first_failed_at`, sql`NULL`), set(`${p}retry_attempts`, sql`0`));
  if (table === "forge_ci_head_states")
    fields.push(set("eligible_checked_at", sql`NULL`), set("runtime_unplaceable_since", sql`NULL`));
  if (table === "project_hook_cleanups")
    fields.push(
      set("completed_at", blocked ? clock : sql`NULL`),
      set("outcome", blocked ? sql`'gave_up'` : sql`NULL`),
      ...(blocked ? [set("orphan_reported_at", clock)] : []),
    );
  if (blocked && table === "project_hook_cleanups") {
    if (!row.orphan_reported_at && row.repo_url && row.hook_id) {
      const { reportOrphanedWebhook } = await import("./webhook-setup");
      reportOrphanedWebhook(
        row.project_id ?? "<deleted>",
        row.repo_url,
        row.hook_id,
        new Error("External cause blocked"),
      );
    }
    if (row.project_id && row.repo_url && row.provider && row.hook_id)
      await tx
        .update(schema.projects)
        .set({ webhookId: null, webhookSecret: null, webhookEventsVersion: 0 })
        .where(
          and(
            eq(schema.projects.id, row.project_id),
            eq(schema.projects.repoUrl, row.repo_url),
            eq(schema.projects.gitProvider, row.provider),
            eq(schema.projects.webhookId, row.hook_id),
          ),
        );
    if (row.deletion_request_id && row.project_id && row.repo_url && row.hook_id)
      await tx
        .update(schema.hardDeletionRequests)
        .set({
          abandonedHooks: sql`${schema.hardDeletionRequests.abandonedHooks} || ${JSON.stringify([{ projectId: row.project_id, repoUrl: row.repo_url, hookId: row.hook_id, reason: "external_cause_blocked", at: (await dueWorkTime(tx)).toISOString() }])}::jsonb`,
        })
        .where(
          and(
            eq(schema.hardDeletionRequests.id, row.deletion_request_id),
            // Blocking and completion report the same hook identity idempotently.
            sql`NOT (${schema.hardDeletionRequests.abandonedHooks} @> ${JSON.stringify([{ projectId: row.project_id, repoUrl: row.repo_url, hookId: row.hook_id }])}::jsonb)`,
          ),
        );
  }
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Ordered SKIP LOCKED prefix above authorizes only this source's scheduler retry metadata.
  await tx.execute(
    sql`UPDATE ${d.table} SET ${sql.join(fields, sql`, `)} WHERE ${idColumn(d)} = ${row.id}`,
  );
}
for (const kind of [...new Set(descriptors.map((d) => d.kind))])
  registerExternalWorkKind(kind, {
    settleOutstanding: async (tx, cause) => {
      if (isRemoteHookFailureCause(cause)) return settleOutstandingRemoteHookFailure(tx, cause);
      for (const d of descriptors.filter(
        (d) =>
          d.kind === kind &&
          (d.operations ?? [d.operation]).includes(
            cause.workKind.slice(cause.workKind.indexOf(":") + 1),
          ),
      )) {
        const accountScope =
          d.authority || getTableName(d.table) === "project_hook_cleanups"
            ? sql`${physical(d, "account_id")} = ${cause.accountId}`
            : d.installation
              ? sql`${physical(d, "installation_id")} IN (SELECT external_id FROM account_integrations WHERE account_id = ${cause.accountId} AND id = ${cause.scopeKey.slice("integration:".length)})`
              : sql`${projectColumn(d)} IN (SELECT id FROM projects WHERE account_id = ${cause.accountId})`;
        // The last separator isolates the immutable numeric ID even on hosts with ports.
        const end = cause.scopeKey.lastIndexOf(":");
        const identity = pinned(getTableName(d.table))
          ? sql`and provider=${cause.system} and host=${cause.scopeKey.slice(("repo:" + cause.system + ":").length, end)} and forge_repo_id=${cause.scopeKey.slice(end + 1)} and case when authority#>>'{config,via}'='pat' then 'pat:'||coalesce(authority->>'secretId','none') else (case when provider='github' then 'app:' else 'gitlab_bot:' end)|| (authority#>>'{config,integrationId}') end=${cause.credentialKey}`
          : sql.empty();
        const operationScope =
          pinned(getTableName(d.table)) && cause.workKind.endsWith(":getPullRequestTarget")
            ? sql`AND ${(await import("@/server/integrations/forge/ci-pinned-owners")).possibleMrReadSql()}`
            : sql.empty();
        const ids = await tx.execute<{ id: string }>(
          sql`SELECT ${idColumn(d)}::text AS id FROM ${d.table} WHERE ${accountScope} ${identity} AND (${physical(d, d.due ?? "due_at")} IS NOT NULL OR ${retryColumns(d).until} IS NOT NULL) ${operationScope} ORDER BY ${idColumn(d)}`,
        );
        for (const { id } of ids.rows) {
          const row = await owner(tx, d, id);
          if (!row) continue;
          if (
            getTableName(d.table) === "project_hook_reconciles" &&
            (await loadProjectHookMode(tx, row.id))?.mode !== "restore"
          )
            continue;
          if (
            getTableName(d.table) === "project_hook_cleanups" &&
            !row.registration_id &&
            cause.workKind.endsWith(":findWebhookRegistration")
          )
            continue;
          const key = await ownerKey(
            tx,
            { ...d, operation: cause.workKind.slice(cause.workKind.indexOf(":") + 1) },
            row,
          );
          if (!key || !sameKey(key, cause)) continue;
          const shared = pinned(getTableName(d.table));
          let publish: (() => Promise<void>) | undefined;
          if (shared) {
            const { pinnedHead } = await import("@/server/integrations/forge/ci-pinned-links");
            const current = await pinnedHead(tx, id, true);
            if (!current || current === "busy") continue;
            const { ciOperations } = await import("@/server/integrations/forge/ci-pinned-job");
            const { ciReaderAuthority } =
              await import("@/server/integrations/forge/ci-pinned-owners");
            const op = cause.workKind.slice(cause.workKind.indexOf(":") + 1);
            if (
              !ciOperations(current.owners).includes(op) ||
              !sameKey(forgeAuthorityFailureKey(current.head.authority, kind, op), cause) ||
              !current.owners.some((o) =>
                sameKey(forgeAuthorityFailureKey(ciReaderAuthority(o.pin), kind, op), cause),
              )
            )
              continue;
            publish = current.publish;
          }
          await linkBlockedWork(
            tx,
            cause.id,
            {
              workKind: getTableName(d.table),
              workId: id,
              projectId: shared ? null : row.project_id,
              taskId: row.task_id,
            },
            await dueWorkTime(tx),
          );
          if (!row.live && (await lockPrefix(tx, d, row))) {
            const current = await owner(tx, d, id);
            if (current && !current.live)
              await park(tx, d, current, true, cause.blockedAt ?? undefined);
            await publish?.();
          }
        }
      }
    },
    lockUnblockOwners: async (tx, links) => {
      const scalar = await lockLinks(
        tx,
        links.filter((link) => !isRemoteHookFailureLink(link)),
      );
      const remote = await lockRemoteHookFailureOwners(tx, links.filter(isRemoteHookFailureLink));
      return {
        locked: [...scalar.locked, ...remote.locked],
        skipped: [...scalar.skipped, ...remote.skipped],
      };
    },
    unblock: async (tx, links) => {
      await unblockRemoteHookFailureOwners(tx, links.filter(isRemoteHookFailureLink));
      const { locked, skipped } = await lockLinks(
        tx,
        links.filter((link) => !isRemoteHookFailureLink(link)),
      );
      await markUnblockPending(tx, skipped);
      for (const link of locked) {
        if (pinned(link.workKind)) {
          const { resumePinned } = await import("@/server/integrations/forge/ci-pinned-links");
          await resumePinned(tx, link);
          continue;
        }
        const d = descriptor(link.workKind),
          row = await owner(tx, d, link.workId);
        if (!row) continue;
        if (row.live) {
          await markUnblockPending(tx, [link]);
          continue;
        }
        const [cause] = await tx
          .select()
          .from(schema.externalFailureCauses)
          .where(eq(schema.externalFailureCauses.id, link.causeId));
        const key = cause
          ? await ownerKey(
              tx,
              { ...d, operation: cause.workKind.slice(cause.workKind.indexOf(":") + 1) },
              row,
            )
          : null;
        if (!cause || !key) continue;
        const credentialChanged = key.credentialKey !== cause.credentialKey;
        if (!sameKey({ ...key, credentialKey: cause.credentialKey }, cause)) continue;
        const cols = retryColumns(d);
        const state = await tx.execute<{ blocked: boolean }>(
          sql`SELECT (${cols.error} = 'external_cause_blocked' OR
            (${cols.due} IS NOT NULL AND ${cols.first} <= ${cause.resetAt}::timestamptz)) AS blocked
            FROM ${d.table} WHERE ${idColumn(d)} = ${row.id}`,
        );
        if (!state.rows[0]?.blocked) continue;
        if (credentialChanged) {
          const admission = await forgeDueAdmission(tx, link.workKind, row.id);
          if (!admission) continue;
          if (admission.blocked) {
            await park(tx, d, row, true);
            continue;
          }
          await park(tx, d, row, false);
          if (admission.firstFailedAt) {
            // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Unblock holds the complete owner prefix while inheriting the admitted credential's retry clock.
            await tx.execute(
              sql`UPDATE ${d.table} SET ${sql.identifier(`${d.prefix ?? ""}retry_first_failed_at`)} = ${admission.firstFailedAt} WHERE ${idColumn(d)} = ${row.id}`,
            );
          }
        } else await park(tx, d, row, false);
      }
    },
  });

/** Called only for a folded failure/seed/link observation, under producer owner locks. */
export async function gateForgeDueDemand(
  tx: AppDbOrTx,
  table: string,
  id: string,
  credentialKeyOverride?: string,
  observed?: boolean,
  now?: Date,
  required?: readonly string[],
): Promise<void> {
  if (observed === false) return;
  const d = descriptor(table);
  if (observed === undefined) {
    const result = await tx.execute<{ observed: boolean }>(
      sql`SELECT ${forgeDueObservationSql(table, sql`${id}`)} AS observed`,
    );
    if (!result.rows[0]?.observed) return;
  }
  const row = await owner(tx, d, id, now);
  if (!row || row.live || !(await lockPrefix(tx, d, row))) return;
  let admitted = false;
  for (const operation of required ?? d.operations ?? [d.operation]) {
    if (table === "project_hook_cleanups" && !row.registration_id && operation !== d.operation)
      continue;
    const admission = await forgeDueAdmission(tx, table, id, now, operation, credentialKeyOverride);
    if (!admission) continue;
    admitted = true;
    if (admission.pendingUnblock && !admission.blocked) {
      // Only the changed-credential/pending path removes historical credential links.
      await tx
        .delete(schema.externalFailureBlockedWork)
        .where(
          and(
            eq(schema.externalFailureBlockedWork.workKind, table),
            eq(schema.externalFailureBlockedWork.workId, id),
            sql`${schema.externalFailureBlockedWork.causeId} IN (SELECT id FROM external_failure_causes WHERE credential_key <> ${admission.key.credentialKey})`,
          ),
        );
      const remaining = await tx.execute<{ pending: boolean }>(
        sql`SELECT ${externalBlockedWorkSql(table, sql`${id}`)} AS pending`,
      );
      if (remaining.rows[0]?.pending) return;
    }
    if (
      admission.blocked ||
      (row.first && admission.now.getTime() >= new Date(row.first).getTime() + RETRY_GIVE_UP_MS)
    ) {
      if (admission.causeId && admission.blocked)
        await linkBlockedWork(
          tx,
          admission.causeId,
          {
            workKind: table,
            workId: id,
            projectId: pinned(table) ? null : row.project_id,
            taskId: row.task_id,
          },
          admission.now,
        );
      await park(tx, d, row, true, now ?? admission.now);
      return;
    }
    if (admission.firstFailedAt) {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Producer holds the complete owner prefix and propagates only an earlier failure clock.
      await tx.execute(sql`UPDATE ${d.table} SET ${sql.identifier(`${d.prefix ?? ""}retry_first_failed_at`)} = ${admission.firstFailedAt}
        WHERE ${idColumn(d)} = ${id} AND (${retryColumns(d).first} IS NULL OR ${retryColumns(d).first} > ${admission.firstFailedAt})`);
    }
  }
  if (!admitted && table === "project_hook_reconciles")
    await tx
      .delete(schema.externalFailureBlockedWork)
      .where(
        and(
          eq(schema.externalFailureBlockedWork.workKind, table),
          eq(schema.externalFailureBlockedWork.workId, id),
        ),
      );
}

/** Bounded filtered claim candidates have no lease; recheck beneath SKIP LOCKED owner prefixes. */
export async function settleForgeDueCandidate(
  db: AppDbOrTx,
  table: string,
  id: string,
  now?: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    const d = descriptor(table);
    const row = await owner(tx, d, id, now);
    if (!row || row.live || !(await lockPrefix(tx, d, row))) return;
    const current = await owner(tx, d, id, now);
    if (!current || current.live) return;
    await gateForgeDueDemand(tx, table, id, undefined, undefined, now);
  });
}
for (const d of descriptors) {
  const table = getTableName(d.table);
  const id = idColumn(d);
  registerDueExternalPolicy(table, d.due ?? "due_at", {
    sql: (now) => ({
      externalObservation: forgeDueObservationSql(table, id, true),
      externalSuppressed: forgeDueSuppressedSql(table, id, now, true),
    }),
    claimState: (now) => forgeDueClaimStateSql(table, id, now),
    externalSettlement: async (db, row, { now }) => {
      const key = Object.entries(getColumns(d.table)).find(
        ([, column]) => column.name === (d.id ?? "id"),
      )?.[0];
      const id = key ? row[key] : null;
      if (typeof id === "string" || typeof id === "number")
        await settleForgeDueCandidate(db, table, String(id), now);
    },
  });
}

type OptionalForgeRead<T> =
  | { status: "ok"; data: T }
  | { status: "blocked" }
  | {
      status: "failed";
      publicCode: PublicFailureCause;
      forgeDetail?: ReturnType<typeof forgeFailureDetail>;
    };

interface OptionalForgeReadOptions {
  projectId?: string;
  /** Retain the caller's authority until the independent cause write or clear commits. */
  lockCurrent?: (tx: Tx) => Promise<undefined | (() => Promise<void>)>;
}

/**
 * Optional diagnostic reads have independent causes, not authority over their parent work.
 * Certified-unsent dispatch contention reached no provider: it propagates so the owner re-arms.
 */
export async function forgeOptionalRead<T>(
  db: AppDb,
  key: ExternalCauseKey,
  run: () => Promise<T>,
  options: OptionalForgeReadOptions = {},
): Promise<T | null> {
  const result = await forgeOptionalReadDetailed(db, key, run, options);
  return result.status === "ok" ? result.data : null;
}

export async function forgeOptionalReadDetailed<T>(
  db: AppDb,
  key: ExternalCauseKey,
  run: () => Promise<T>,
  options: OptionalForgeReadOptions = {},
): Promise<OptionalForgeRead<T>> {
  // A read's cause starts at its own failure, never at its parent's retry clock.
  const admission = await externalCauseGate(db, key, {
    projectId: options.projectId,
    integrationId:
      key.credentialKey.startsWith("app:") || key.credentialKey.startsWith("gitlab_bot:")
        ? key.credentialKey.slice(key.credentialKey.indexOf(":") + 1)
        : null,
  });
  if (admission.blocked) return { status: "blocked" };
  const { lockCurrent } = options;
  // Retry only the database work. A healthy read with no prior cause skips settlement.
  const settle = <R>(write: (db: AppDbOrTx) => Promise<R>) =>
    restarting()
      ? settleResponse(db, async (tx) => {
          const assertLive = await lockCurrent?.(tx);
          const result = await write(tx);
          await assertLive?.();
          return result;
        })
      : lockCurrent
        ? withDbRetry(() =>
            db.transaction(async (tx) => {
              const assertLive = await lockCurrent(tx);
              const result = await write(tx);
              // The cause row can block past the deadline even while the owner is locked.
              await assertLive?.();
              return result;
            }),
          )
        : write(db);
  let guardedSettlement = false;
  try {
    const result = await withExternalCause(admission, run);
    if (admission.observedFailure) {
      guardedSettlement = !!lockCurrent;
      await settle((tx) => clearExternalFailureCause(tx, admission));
    }
    return { status: "ok", data: result };
  } catch (error) {
    // A local settlement refusal must propagate without becoming a provider failure.
    if (
      guardedSettlement ||
      restartDeferral(error) ||
      error instanceof UnsentDispatchContentionError
    )
      throw error;
    if (error instanceof Error) {
      await settle((tx) => recordExternalFailure(tx, externalFailureReport(admission, error)));
    }
    if (
      error instanceof ExternalCauseBlockedError ||
      error instanceof ExternalAdmissionSupersededError
    ) {
      return { status: "blocked" };
    }
    return {
      status: "failed",
      publicCode: providerErrorCause(error instanceof Error ? error : null),
      forgeDetail: forgeFailureDetail(error instanceof Error ? error : null),
    };
  }
}

/** Root-only identity preparation precedes every DB-only frozen snapshot. */
export async function prepareForgeDueProject(
  db: AppDbOrTx,
  project: RepoProject,
  expectedRepoId?: string | null,
): Promise<RepoProject> {
  if (project.forgeRepoId?.trim()) return project;
  const { ensureProjectRepositoryId } = await import("./probe-repository");
  await forgeDueCall(
    () => ensureProjectRepositoryId(db, project, undefined, expectedRepoId),
    () => false,
  );
  const [fresh] = await db
    .select(projectRepoSelection())
    .from(schema.projects)
    .where(eq(schema.projects.id, project.id));
  if (!fresh) throw new GitProviderError("Project no longer exists", 404, "not_found");
  return fresh;
}
