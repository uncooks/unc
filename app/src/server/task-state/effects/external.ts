import { baseBranchProvisionPayloadSchema } from "@/lib/task-state/first-start-provision";
import { emitEffectFailureNotice } from "@/server/engine/chat-failure-events";
import type { JsonValue } from "@/lib/json-value";
import { pinnedPrCauseCoordinates } from "@/server/engine/results/pinned-pr-key";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import { observeRemoteAutomationAnchor } from "@/server/git/remote-connection";
import { withProviderSendBinder } from "@/server/git/provider-send-binder";
import { resolvedCredentialIdentity } from "@/server/git/credential-identity";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { and, eq, inArray, sql } from "drizzle-orm";
import { EFFECT_SEMANTICS } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import {
  projects,
  tasks,
  taskStates,
  taskEffects,
  externalFailureCauses,
  externalFailureBlockedWork,
  resultMemberMergeCommands,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ResolvedGitCredential } from "@/server/git/credentials";
import type { CredentialIdentity } from "@/lib/connection-label";
import {
  ExternalCauseBlockedError,
  ExternalAdmissionSupersededError,
  createExternalAttemptCache,
  acquireExternalAdmission,
  invalidateExternalAdmission,
  type ExternalAttemptCache,
  externalCauseKeyIdentity,
  externalAdmissionObservationSql,
  admitExternalObservation,
  type ExternalAdmissionObservation,
  credentialKeyFor,
  externalCauseGate,
  externalCauseKeyPredicate,
  prepareExternalEffectAdmission,
  withExternalCause,
  externalFailureFromError,
  externalFailureReport,
  classifyExternalFailure,
  clearExternalFailureCause,
  registerExternalEffectAdmission,
  registerExternalWorkKind,
  externalWorkRegistration,
  linkBlockedWork,
  lockOwnersSkipLocked,
  markUnblockPending,
  unblockExternalEffect,
  type ExternalFailureReport,
  type ExternalAdmission,
  type ExternalCauseKey,
  type ExternalCause,
  type BlockedExternalWork,
} from "@/server/external-failure";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { TaskEffectRow } from "./claim";
import { armDeadEffectRepair } from "./lease";
import { externalEffectRetryOperation } from "./external-retry";

import {
  recoveryLinkSql,
  externalEffectKinds as kinds,
  externalEffectKeysSql,
  externalRecoveryKeysSql,
  externalEffectRecordedKeySql,
} from "./external-selection";
/** The captured effect lease, unlike a valid pending-unblock owner, is no longer current. */
export class ExternalEffectLeaseLostError extends ExternalAdmissionSupersededError {
  constructor(readonly effectId: string) {
    super("owner");
    this.name = "ExternalEffectLeaseLostError";
  }
}
// oxlint-disable-next-line typescript/no-restricted-types -- Rejections can contain arbitrary thrown values; only the typed owner rejection is translated.
function effectLeaseFailure(error: unknown, effect: TaskEffectRow): never {
  if (error instanceof ExternalAdmissionSupersededError && error.reason === "owner")
    throw new ExternalEffectLeaseLostError(effect.id);
  throw error;
}
const scope = new AsyncLocalStorage<{
  db: AppDb;
  effect: TaskEffectRow;
  admissions: Map<string, ExternalAdmission>;
  pending: Map<string, Promise<ExternalAdmission | null>>;
  cache: ExternalAttemptCache;
}>();

function isBoundBaseProvision(effect: TaskEffectRow) {
  if (effect.effectKind !== "base_branch_provision") return false;
  const parsed = baseBranchProvisionPayloadSchema.safeParse(effect.payload);
  return parsed.success && parsed.data.bound !== undefined;
}

/** Opt-in scope: ordinary provider callers retain their credential/runtime selection order. */
export function withExternalEffect<T>(db: AppDb, effect: TaskEffectRow, run: () => T): T {
  ensureExternalEffectsRegistered();
  return scope.run(
    { db, effect, admissions: new Map(), pending: new Map(), cache: createExternalAttemptCache() },
    () =>
      withProviderSendBinder(
        {
          nonWaiting: true,
          tracks: externalEffectTracksOperation,
          prepare: isBoundBaseProvision(effect) ? undefined : assertEffectExternalOperation,
          run: ({ operation, credential, fresh }, send) =>
            runEffectExternalOperation(operation, credential, send, { fresh }),
        },
        run,
      ),
  );
}

/** Resolve coverage without issuing a credential. A still-enabled integration
 * need not be the winner for this attachment. */
export async function currentPinnedPublisher(
  db: AppDbOrTx,
  effect: Pick<TaskEffectRow, "taskId" | "effectKind">,
) {
  if (
    !taskRepositoryExecutionEnabled() ||
    !["result_publish", "result_member_merge", "pr_close"].includes(effect.effectKind)
  )
    return null;
  const [owner] = await db
    .select({
      accountId: projects.accountId,
      projectId: tasks.projectId,
      remoteId: tasks.remoteId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, effect.taskId));
  if (!owner?.remoteId) return null;
  const anchor = await observeRemoteAutomationAnchor(
    db,
    { ...owner, remoteId: owner.remoteId },
    "publication",
  );
  return (
    anchor && {
      ...pinnedPrCauseCoordinates(anchor),
      integrationId: anchor.integrationId,
      remoteId: owner.remoteId,
    }
  );
}

type Publisher = Awaited<ReturnType<typeof currentPinnedPublisher>>;
async function ownerKeys(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  publisher: Publisher = null,
): Promise<ExternalCauseKey[]> {
  if (!kinds[effect.effectKind]) return [];
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Pure SELECT projection from the dependency-free credential SQL leaf.
  const result = await db.execute<{
    account_id: string;
    system: ExternalCauseKey["system"];
    scope_key: string;
    work_kind: string;
    credential_key: string;
  }>(
    publisher
      ? externalRecoveryKeysSql(sql`${effect.id}`, publisher)
      : externalEffectKeysSql(sql`${effect.id}`),
  );
  return result.rows.map((row) => ({
    accountId: row.account_id,
    system: row.system,
    scopeKey: row.scope_key,
    workKind: row.work_kind,
    credentialKey: row.credential_key,
  }));
}

async function gateEffect(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  now: Date,
  publisher: Publisher = null,
) {
  const keys = await ownerKeys(db, effect, publisher);
  if (!keys.length) return null;
  const failedOperation = externalEffectRetryOperation(effect.retryLastError);
  const [owner] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, effect.taskId));
  let earliest: ExternalAdmission | null = null;
  for (const key of keys) {
    const admission = await externalCauseGate(db, key, {
      now,
      scopedOwnerLink: key.credentialKey.startsWith("pinned-pr:"),
      firstFailedAt:
        failedOperation === key.workKind && effect.retryFirstFailedAt
          ? sql<Date | null>`CASE WHEN NOT EXISTS (SELECT 1 FROM external_failure_causes WHERE ${externalCauseKeyPredicate(key)}) THEN ${effect.retryFirstFailedAt}::timestamptz END`
          : null,
      projectId: owner?.projectId,
      owner: {
        workKind: "task_effects",
        workId: effect.id,
        taskId: effect.taskId,
        projectId: owner?.projectId,
      },
    });
    if (admission.blocked) return admission;
    if (
      !earliest ||
      (admission.firstFailedAt &&
        (!earliest.firstFailedAt || admission.firstFailedAt < earliest.firstFailedAt))
    )
      earliest = admission;
  }
  return earliest;
}

/** Expired owners retain blocked links even if their current credential selection changes. */
export async function prepareExpiredExternalEffectAdmission(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  now: Date,
  selected?: Publisher,
): Promise<ExternalAdmission | null> {
  if (!kinds[effect.effectKind]) return null;
  ensureExternalEffectsRegistered();
  const publisher = selected === undefined ? await currentPinnedPublisher(tx, effect) : selected;
  const links = await tx
    .select({ cause: externalFailureCauses })
    .from(externalFailureBlockedWork)
    .innerJoin(
      externalFailureCauses,
      eq(externalFailureCauses.id, externalFailureBlockedWork.causeId),
    )
    .where(
      and(
        eq(externalFailureBlockedWork.workKind, "task_effects"),
        eq(externalFailureBlockedWork.workId, effect.id),
        ["result_publish", "result_member_merge", "pr_close"].includes(effect.effectKind)
          ? recoveryLinkSql(
              sql`${effect.id}`,
              sql`${externalFailureBlockedWork.causeId}`,
              publisher,
            )
          : undefined,
      ),
    )
    .orderBy(externalFailureCauses.id);
  const pinned =
    links.length > 0 &&
    ["result_publish", "result_member_merge", "pr_close"].includes(effect.effectKind) &&
    !!(
      await tx.select({ remoteId: tasks.remoteId }).from(tasks).where(eq(tasks.id, effect.taskId))
    )[0]?.remoteId;
  for (const { cause } of links) {
    const { accountId, system, scopeKey, workKind, credentialKey } = cause;
    const admission = await externalCauseGate(
      tx,
      {
        accountId,
        system: system as ExternalCauseKey["system"],
        scopeKey,
        workKind,
        credentialKey,
      },
      {
        now,
        owner: { workKind: "task_effects", workId: effect.id, taskId: effect.taskId },
        scopedOwnerLink: pinned,
      },
    );
    if (admission.blocked) return admission;
  }
  if (publisher && effect.effectKind === "result_publish")
    return gateEffect(tx, effect, now, publisher);
  return prepareExternalEffectAdmission(tx, effect, now);
}

/** Exact operations clear only their own cause; skipped/reconciled handler results clear nothing. */
export async function runEffectExternalOperation<T>(
  operation: string,
  credential: ResolvedGitCredential | null,
  run: () => Promise<T>,
  options: { fresh?: boolean } = {},
): Promise<T> {
  const current = scope.getStore();
  if (!current) return run();
  const kind = kinds[current.effect.effectKind];
  if (!kind || !externalWorkRegistration(kind).operations.includes(operation)) return run();
  const key =
    credential && (credential.userFence || credential.authority)
      ? credentialKeyFor(credential)
      : undefined;
  const boundProvision = isBoundBaseProvision(current.effect);
  if (boundProvision && key === undefined) throw new ExternalAdmissionSupersededError("credential");
  const admission = await prepareEffectExternalOperation(
    operation,
    key,
    boundProvision ? undefined : (credential ?? undefined),
    boundProvision ? { ...options, recordedKey: true } : options,
  );
  if (!admission) return run();
  if (admission.blocked) throw new ExternalCauseBlockedError(admission);
  const value = await withExternalCause(admission, run);
  await clearExternalFailureCause(current.db, admission);
  return value;
}

/** Fold a fresh observation into a handler's existing owner SELECT. */
export function externalEffectAdmissionSql(effect: TaskEffectRow, operation: string) {
  return sql<ExternalAdmissionObservation | null>`(SELECT ${externalAdmissionObservationSql(
    {
      accountId: sql`external_key.account_id`,
      system: sql`external_key.system`,
      scopeKey: sql`external_key.scope_key`,
      workKind: sql`external_key.work_kind`,
      credentialKey: sql`external_key.credential_key`,
    },
    {
      owner: { workKind: "task_effects", workId: effect.id, taskId: effect.taskId },
      projectId: sql<string>`external_key.project_id`,
      selectedIntegrationId: sql<string | null>`external_key.integration_id`,
      ownerPredicate: sql<boolean>`EXISTS (SELECT 1 FROM task_effects admission_owner WHERE admission_owner.id = ${effect.id}
      AND admission_owner.state = 'leased' AND admission_owner.lease_token = ${effect.leaseToken})`,
      rowContext: sql`jsonb_build_object('fingerprint',external_key.credential_fingerprint,'projectId',external_key.project_id)`,
    },
  )} FROM (${externalEffectKeysSql(sql`${effect.id}`, operation)}) external_key)`;
}
export async function captureEffectExternalOperation(
  operation: string,
  observation: ExternalAdmissionObservation | null,
): Promise<void> {
  const owner = scope.getStore();
  if (!owner) return;
  assertRuntimeIoOutsideTransaction(`external-effect:${operation}`);
  if (!observation) throw new ExternalAdmissionSupersededError("key");
  const admission = await admitExternalObservation(owner.db, observation, {
    owner: { workKind: "task_effects", workId: owner.effect.id, taskId: owner.effect.taskId },
    slow: {
      lockOwner: (tx, admission) => lockObservedAttempt(tx, owner.effect, admission, operation),
    },
  }).catch((error) => effectLeaseFailure(error, owner.effect));
  const cached = await acquireExternalAdmission(
    owner.cache,
    {
      key: admission.key,
      owner: { workKind: "task_effects", workId: owner.effect.id },
      leaseToken: owner.effect.leaseToken ?? "",
      credentialFingerprint: JSON.stringify(admission.rowContext?.fingerprint),
    },
    () => Promise.resolve(admission),
  );
  owner.admissions.set(operation, cached);
  const tagged = cached as ExternalAdmission & Partial<Record<symbol, Set<() => void>>>;
  tagged[Symbol.for("unc.external-failure.admission-invalidators")]?.add(() => {
    if (owner.admissions.get(operation) === cached) owner.admissions.delete(operation);
  });
}

async function lockAttemptOwner(tx: AppDbOrTx, effect: TaskEffectRow): Promise<void> {
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, effect.taskId))
    .for("no key update");
  await tx
    .select({ id: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, effect.taskId))
    .for("update");
  if (effect.effectKind === "result_member_merge")
    await tx
      .select({ id: resultMemberMergeCommands.id })
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.id, effect.target))
      .for("update");
  const [row] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id))
    .for("update");
  if (row?.state !== "leased" || row.leaseToken !== effect.leaseToken)
    throw new ExternalEffectLeaseLostError(effect.id);
}
async function lockObservedAttempt(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  admission: ExternalAdmission,
  operation: string,
  liveSelection = false,
): Promise<void> {
  await lockAttemptOwner(tx, effect);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Pure failure-only SELECT after locking the complete owner prefix.
  const selected = await tx.execute<{
    account_id: string;
    system: ExternalCauseKey["system"];
    scope_key: string;
    work_kind: string;
    credential_key: string;
    credential_fingerprint: JsonValue;
  }>(
    externalEffectKeysSql(
      sql`${effect.id}`,
      operation,
      admission.key.credentialKey,
      false,
      liveSelection ? false : undefined,
    ),
  );
  const row = selected.rows[0];
  if (
    selected.rows.length !== 1 ||
    !row ||
    externalCauseKeyIdentity({
      accountId: row.account_id,
      system: row.system,
      scopeKey: row.scope_key,
      workKind: row.work_kind,
      credentialKey: row.credential_key,
    }) !== externalCauseKeyIdentity(admission.key) ||
    JSON.stringify(row.credential_fingerprint) !== JSON.stringify(admission.rowContext?.fingerprint)
  )
    throw new ExternalAdmissionSupersededError("credential");
}
/** Capture push admission before runtime selection; only terminal evidence authorizes a clear. */
export async function prepareEffectExternalOperation(
  operation: string,
  credentialKey?: string,
  credential?: ResolvedGitCredential,
  options: {
    fresh?: boolean;
    fingerprint?: string;
    recordedKey?: boolean;
    selected?: boolean;
    pinnedPushId?: string;
  } = {},
): Promise<ExternalAdmission | null> {
  const owner = scope.getStore();
  if (!owner) return null;
  const kind = kinds[owner.effect.effectKind];
  if (!kind || !externalWorkRegistration(kind).operations.includes(operation)) return null;
  assertRuntimeIoOutsideTransaction(`external-effect:${operation}`);
  const fingerprint = options.fingerprint ?? resolvedCredentialIdentity(credential)?.fingerprint;
  const captured = owner.admissions.get(operation);
  if (options.fresh && captured) invalidateExternalAdmission(captured);
  if (
    !options.fresh &&
    captured &&
    (!credentialKey || captured.key.credentialKey === credentialKey) &&
    (!fingerprint || JSON.stringify(captured.rowContext?.fingerprint) === fingerprint)
  )
    return acquireExternalAdmission(
      owner.cache,
      {
        key: captured.key,
        owner: { workKind: "task_effects", workId: owner.effect.id },
        leaseToken: owner.effect.leaseToken ?? "",
        credentialFingerprint: JSON.stringify(captured.rowContext?.fingerprint),
      },
      () => Promise.resolve(captured),
    );
  const recorded =
    (options.pinnedPushId !== undefined || options.recordedKey === true) &&
    credentialKey !== undefined;
  const selected = options.selected === true;
  const selectionKey = JSON.stringify([operation, credentialKey, fingerprint, recorded, selected]);
  const pending = options.fresh ? undefined : owner.pending.get(selectionKey);
  if (pending) return pending;
  const load = externalCauseGate(
    owner.db,
    {
      sql: recorded
        ? externalEffectRecordedKeySql(
            sql`${owner.effect.id}`,
            operation,
            credentialKey,
            options.pinnedPushId ? { id: options.pinnedPushId, fingerprint } : undefined,
          )
        : selected
          ? externalEffectKeysSql(sql`${owner.effect.id}`, operation, credentialKey, false, false)
          : externalEffectKeysSql(sql`${owner.effect.id}`, operation, credentialKey),
    },
    {
      scopedOwnerLink: options.pinnedPushId !== undefined,
      owner: { workKind: "task_effects", workId: owner.effect.id, taskId: owner.effect.taskId },
      projectId: sql<string>`external_key.project_id`,
      selectedIntegrationId: sql<string | null>`external_key.integration_id`,
      ownerPredicate: sql<boolean>`EXISTS (SELECT 1 FROM task_effects attempt_owner
      WHERE attempt_owner.id = ${owner.effect.id} AND attempt_owner.state = 'leased'
        AND attempt_owner.lease_token = ${owner.effect.leaseToken})`,
      rowContext: sql`jsonb_build_object('fingerprint',external_key.credential_fingerprint,'projectId',external_key.project_id)`,
      ...(fingerprint
        ? {
            expectedGeneration: [
              {
                actual: sql`external_key.credential_fingerprint = ${fingerprint}::jsonb`,
                expected: true,
              },
            ],
          }
        : {}),
      slow: {
        lockOwner: (tx, admission) =>
          recorded
            ? lockAttemptOwner(tx, owner.effect)
            : lockObservedAttempt(tx, owner.effect, admission, operation, selected),
      },
    },
  )
    .then(async (admission) => {
      const result = await acquireExternalAdmission(
        owner.cache,
        {
          key: admission.key,
          owner: { workKind: "task_effects", workId: owner.effect.id },
          leaseToken: owner.effect.leaseToken ?? "",
          credentialFingerprint: JSON.stringify(admission.rowContext?.fingerprint),
        },
        () => Promise.resolve(admission),
      );
      owner.admissions.set(operation, result);
      // Failure/clear invalidation removes the lightweight projection aliases too.
      const tagged = result as ExternalAdmission & Partial<Record<symbol, Set<() => void>>>;
      tagged[Symbol.for("unc.external-failure.admission-invalidators")]?.add(() => {
        if (owner.admissions.get(operation) === result) owner.admissions.delete(operation);
        owner.pending.delete(selectionKey);
      });
      return result;
    })
    .catch((error) => {
      owner.pending.delete(selectionKey);
      effectLeaseFailure(error, owner.effect);
    });
  owner.pending.set(selectionKey, load);
  return load;
}
/**
 * Admit a recorded credential identity exactly against fresh live selection. Null when the
 * identity is absent or selection no longer projects that key and generation.
 */
export async function prepareRecordedEffectExternalOperation(
  operation: string,
  identity: CredentialIdentity | null | undefined,
  pinnedPushId?: string,
): Promise<ExternalAdmission | null> {
  if (!identity) return null;
  try {
    return await prepareEffectExternalOperation(operation, identity.key, undefined, {
      fingerprint: identity.fingerprint,
      pinnedPushId,
      fresh: true,
      selected: true,
    });
  } catch (error) {
    if (error instanceof ExternalAdmissionSupersededError && error.reason !== "owner") return null;
    throw error;
  }
}
/** Gate a command sealed for a recorded credential by that credential's own cause key. */
export function prepareFrozenEffectExternalOperation(
  operation: string,
  identity: CredentialIdentity | null | undefined,
): Promise<ExternalAdmission | null> {
  if (!identity) return Promise.resolve(null);
  return prepareEffectExternalOperation(operation, identity.key, undefined, { recordedKey: true });
}
/** Preflight before credential preparation and runtime resolution, including repository-ID repair. */
export async function assertEffectExternalOperation(operation: string): Promise<void> {
  const admission = await prepareEffectExternalOperation(operation);
  if (admission?.blocked) throw new ExternalCauseBlockedError(admission);
}

async function canReplay(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  forUnblock = false,
): Promise<boolean> {
  if (
    effect.ambiguousAt ||
    (effect.attemptState === "dispatched" && EFFECT_SEMANTICS[effect.effectKind].retry !== "free")
  )
    return false;
  if (
    effect.effectKind === "result_publish" &&
    ["create_dispatched", "ambiguous_reconciliation"].includes(effect.resultPublishStage ?? "")
  )
    return false;
  if (effect.effectKind === "result_member_merge") {
    const [command] = await tx
      .select({
        mutation: resultMemberMergeCommands.providerMutationState,
        state: resultMemberMergeCommands.state,
      })
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.id, effect.target));
    if (
      command &&
      (["dispatched", "ambiguous"].includes(command.mutation) ||
        (forUnblock && command.state !== "pending"))
    )
      return false;
  }
  if (forUnblock && effect.effectKind === "result_publish") {
    const { hasCurrentResultPublicationOwner } =
      await import("@/server/engine/results/publication");
    if (!(await hasCurrentResultPublicationOwner(tx, effect))) return false;
  }
  return true;
}

const evidenceFailures = new WeakMap<Error, ExternalFailureReport>();
interface AttemptFailure {
  admissions: Map<string, ExternalAdmission>;
  report: ExternalFailureReport;
}
const attemptFailures = new WeakMap<Error, AttemptFailure>();
/** Carry only the safe report across evidence boundaries that intentionally discard raw causes. */
export async function preserveEffectExternalFailure(
  error: Error,
  wrapped: Error,
  operation: string,
): Promise<void> {
  const report = await effectExternalFailure(error, operation);
  if (report) evidenceFailures.set(wrapped, report);
}

/**
 * Preserve typed failures through domain error wrappers without persisting provider text.
 * `credential` names the exact key or recorded identity; `null` reports only evidence an exact
 * admission already carries and never falls back to the owner's default selection. A recorded
 * identity never reuses a send-time admission: it is verified against fresh selection.
 */
export async function effectExternalFailure(
  error: object,
  operation?: string,
  credential?: string | CredentialIdentity | null,
  pinnedPushId?: string,
): Promise<ExternalFailureReport | undefined> {
  const credentialKey = typeof credential === "string" ? credential : credential?.key;
  // A recorded identity or `null` never reuses a send-time admission or its attempt report.
  const exact = credential === null || typeof credential === "object";
  const matches = (admission: ExternalAdmission) =>
    !credentialKey || admission.key.credentialKey === credentialKey;
  let current: object = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof ExternalAdmissionSupersededError) throw current;
    if (current instanceof Error) {
      const evidence = evidenceFailures.get(current);
      if (evidence) return evidence;
      const report = externalFailureFromError(current);
      if (report && report.failure.disposition !== "unknown") return report;
      const attempt = attemptFailures.get(current);
      if (
        !exact &&
        attempt &&
        attempt.admissions === scope.getStore()?.admissions &&
        matches(attempt.report.admission) &&
        scope
          .getStore()
          ?.admissions.get(attempt.report.admission.key.workKind.split(":")[1] ?? "") ===
          attempt.report.admission
      )
        return attempt.report;
      if (current.cause instanceof Error) {
        current = current.cause;
        continue;
      }
    }
    break;
  }
  const owner = scope.getStore();
  if (!owner || classifyExternalFailure(current).disposition === "unknown") return undefined;
  assertRuntimeIoOutsideTransaction(`external-effect:${operation ?? "failure"}`);
  const captured = !exact && operation && owner.admissions.get(operation);
  if (captured && matches(captured)) {
    const report = externalFailureReport(captured, current);
    if (error instanceof Error)
      attemptFailures.set(error, { admissions: owner.admissions, report });
    return report;
  }
  const kind = kinds[owner.effect.effectKind];
  const reachedOperation = operation ?? (kind && externalWorkRegistration(kind).operations[0]);
  if (!reachedOperation || credential === null || isBoundBaseProvision(owner.effect))
    return undefined;
  const admission =
    typeof credential === "object"
      ? await prepareRecordedEffectExternalOperation(reachedOperation, credential, pinnedPushId)
      : await prepareEffectExternalOperation(reachedOperation, credentialKey);
  if (!admission) return undefined;
  const report = externalFailureReport(admission, current);
  if (error instanceof Error) attemptFailures.set(error, { admissions: owner.admissions, report });
  return report;
}

export function externalEffectTracksOperation(operation: string): boolean {
  const current = scope.getStore();
  const kind = current && kinds[current.effect.effectKind];
  return (
    !!kind &&
    externalWorkRegistration(kind).operations.includes(operation) &&
    (operation !== "branch_rules" || isBoundBaseProvision(current.effect))
  );
}

async function lockEffectOwners(tx: AppDbOrTx, links: readonly BlockedExternalWork[]) {
  const relevant = links.filter((link) => link.workKind === "task_effects");
  const rows = relevant.length
    ? await tx
        .select()
        .from(taskEffects)
        .where(
          inArray(
            taskEffects.id,
            relevant.map((link) => link.workId),
          ),
        )
    : [];
  const taskLocks = await lockOwnersSkipLocked(
    tx,
    tasks,
    rows.map((row) => row.taskId),
  );
  const stateLocks = await lockOwnersSkipLocked(tx, taskStates, taskLocks.locked, {
    idColumn: taskStates.taskId,
  });
  const stateEligible = rows.filter((row) => stateLocks.locked.includes(row.taskId));
  const commandIds = stateEligible
    .filter((row) => row.effectKind === "result_member_merge")
    .map((row) => row.target);
  const commandLocks = await lockOwnersSkipLocked(tx, resultMemberMergeCommands, commandIds);
  const existingCommands = commandIds.length
    ? await tx
        .select({ id: resultMemberMergeCommands.id })
        .from(resultMemberMergeCommands)
        .where(inArray(resultMemberMergeCommands.id, commandIds))
    : [];
  const eligible = stateEligible.filter(
    (row) =>
      row.effectKind !== "result_member_merge" ||
      commandLocks.locked.includes(row.target) ||
      !existingCommands.some((command) => command.id === row.target),
  );
  const effectLocks = await lockOwnersSkipLocked(
    tx,
    taskEffects,
    eligible.map((row) => row.id),
  );
  return {
    locked: relevant.filter(
      (link) =>
        effectLocks.locked.includes(link.workId) || !rows.some((row) => row.id === link.workId),
    ),
    skipped: relevant.filter(
      (link) =>
        rows.some((row) => row.id === link.workId) && !effectLocks.locked.includes(link.workId),
    ),
  };
}

async function settleOutstanding(tx: AppDbOrTx, cause: ExternalCause) {
  const effectKinds = Object.entries(kinds)
    .filter(([, kind]) => cause.workKind.startsWith(`${kind}:`))
    .map(([kind]) => kind as TaskEffectKind);
  const candidates = await tx
    .select({ effect: taskEffects })
    .from(taskEffects)
    .innerJoin(tasks, eq(tasks.id, taskEffects.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        inArray(taskEffects.effectKind, effectKinds),
        inArray(taskEffects.state, ["pending", "leased"]),
        cause.accountId ? eq(projects.accountId, cause.accountId) : undefined,
      ),
    );
  for (const { effect } of candidates) {
    const matches = (await ownerKeys(tx, effect)).some(
      (key) =>
        key.workKind === cause.workKind &&
        key.credentialKey === cause.credentialKey &&
        key.scopeKey === cause.scopeKey,
    );
    if (!matches) continue;
    const link = {
      causeId: cause.id,
      workKind: "task_effects",
      workId: effect.id,
      taskId: effect.taskId,
    };
    await linkBlockedWork(tx, cause.id, link, cause.blockedAt ?? cause.updatedAt);
    const locked = await lockEffectOwners(tx, [
      {
        ...link,
        projectId: null,
        blockedAt: cause.blockedAt ?? cause.updatedAt,
        unblockPendingAt: null,
        unblockEpisode: null,
      },
    ]);
    if (!locked.locked.length) continue;
    const [saved] = await tx.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    const now = await dueWorkTime(tx);
    if (
      !saved ||
      !(await canReplay(tx, saved)) ||
      (saved.state === "leased" && saved.leaseExpiresAt && saved.leaseExpiresAt > now)
    )
      continue;
    await settleExternalEffectDomain(tx, saved, { causeId: cause.id, episode: cause.episode });
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Full task/state/effect prefix acquired with SKIP LOCKED above.
    const [settled] = await tx
      .update(taskEffects)
      .set({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        retryLastError: "external_cause_blocked",
        lastError: "external_cause_blocked",
        retryNotBefore: null,
        retryGaveUpAt: cause.blockedAt,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(taskEffects.id, effect.id), inArray(taskEffects.state, ["pending", "leased"])))
      .returning();
    if (settled) {
      await armDeadEffectRepair(tx, settled);
      await emitEffectFailureNotice(tx, settled, { causeId: cause.id, episode: cause.episode });
    }
  }
}

/** Domain failure facts share the same transaction as claim/registry settlement. */
export async function settleExternalEffectDomain(
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  admission: Pick<ExternalAdmission, "causeId" | "episode"> & { attemptReason?: string },
): Promise<void> {
  if (effect.effectKind === "result_member_merge") {
    const { recordBlockedMemberMerge } = await import("@/server/engine/results/member-merge");
    await recordBlockedMemberMerge(tx, effect, admission.attemptReason);
    return;
  }
  if (effect.effectKind !== "result_publish") return;
  const { recordBlockedResultPublication } = await import("@/server/engine/results/publication");
  await recordBlockedResultPublication(
    tx,
    effect,
    `external-cause:${admission.causeId}:${String(admission.episode)}:${effect.id}`,
  );
}

export const externalEffectHooks = {
  settleOutstanding,
  lockUnblockOwners: lockEffectOwners,
  async unblock(tx: AppDbOrTx, links: readonly BlockedExternalWork[]) {
    const { locked, skipped } = await lockEffectOwners(tx, links);
    await markUnblockPending(tx, skipped);
    for (const link of locked) {
      const [effect] = await tx.select().from(taskEffects).where(eq(taskEffects.id, link.workId));
      if (effect?.effectKind === "result_member_merge") {
        const { reviveMemberMergeForReconciliation } =
          await import("@/server/engine/results/member-merge");
        if (await reviveMemberMergeForReconciliation(tx, effect, await dueWorkTime(tx))) continue;
      }
      if (effect?.effectKind === "result_document_apply" && effect.state === "dead") {
        const { recoverResultDocumentApplication } =
          await import("@/server/engine/results/document-application-owner");
        if ("$client" in tx)
          throw new Error("Document application unblock requires an owner transaction");
        await recoverResultDocumentApplication(tx, effect, await dueWorkTime(tx));
        continue;
      }
      if (effect && (await canReplay(tx, effect, true)))
        await unblockExternalEffect(tx, link.workId, await dueWorkTime(tx));
    }
  },
};
let installed = false;
/** Lazy installation avoids provider/handler module cycles during server initialization. */
export function ensureExternalEffectsRegistered(): void {
  if (installed) return;
  installed = true;
  for (const [effectKind, kind] of Object.entries(kinds)) {
    registerExternalEffectAdmission(effectKind, gateEffect);
    registerExternalWorkKind(kind, externalEffectHooks);
  }
}
