import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  externalFailureBlockedWork as links,
  externalFailureCauses as causes,
} from "@/server/db/schema";
import {
  externalCauseGate,
  externalCauseBlockedSql,
  externalCauseKeyIdentity,
  externalCauseKeyPredicate,
  externalFailureFromError,
  externalFailureReport,
  externalRetryDecision,
  recordExternalFailure,
  type ExternalAdmission,
  type ExternalCauseKey,
  type ExternalFailureReport,
  type ExternalWorkOwner,
} from "@/server/external-failure";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import type { RetryState } from "@/server/retry-policy";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { isLockContention } from "@/server/task-state/effects/lock-contention";
import { GitProviderError } from "./errors";
import type {
  RemoteHookCredentialWitness,
  RemoteHookOperation,
  RemoteHookTarget,
} from "./remote-hook-contracts";

export type RemoteHookFailureOperation = RemoteHookOperation["type"];

/** `contention` marks an uncharged wait for a busy lock: its settlement needs no parent locks. */
export type HookWorkOutcome = DueWorkOutcome & { contention?: true };

/** A busy local lock. An unconfirmed provider answer is never one, whatever caused it. */
export function isHookContention(error: Error): boolean {
  return (
    !(error instanceof GitProviderError) &&
    (error instanceof ExternalCauseBusyError || isLockContention(error))
  );
}

export function hookMutationUnsent(error: Error): boolean {
  return "mutationUnsent" in error && error.mutationUnsent === true;
}

/** Remote scope stays distinct even when two projects attach the same repository. */
export function remoteHookFailureScope(target: RemoteHookTarget) {
  return JSON.stringify([
    "remote-hook-v1",
    target.projectId,
    target.remoteId,
    target.origin,
    target.forgeRepoId,
  ]);
}

export function remoteHookFailureKey(
  target: RemoteHookTarget,
  credential: RemoteHookCredentialWitness,
  operation: RemoteHookFailureOperation,
): ExternalCauseKey {
  const credentialGeneration = [
    credential.kind,
    credential.integrationId,
    credential.lifecycleRevision,
    credential.accessRevision,
    credential.slot.secretId,
    credential.slot.updatedAt,
    credential.slot.kid,
  ];
  return {
    accountId: target.accountId,
    system: target.provider,
    scopeKey: remoteHookFailureScope(target),
    credentialKey: `remote-hook:${createHash("sha256").update(JSON.stringify(credentialGeneration)).digest("hex")}`,
    workKind: `${operation === "deleteWebhook" || operation === "findWebhookRegistration" ? "forge_hook_cleanup" : "forge_webhook_admin"}:${operation}`,
  };
}

export interface RemoteHookFailureGate {
  target: RemoteHookTarget;
  credential: RemoteHookCredentialWitness;
  operation: RemoteHookFailureOperation;
  owner?: ExternalWorkOwner;
  /** Seed only from the same exact operation, not a local or runtime wait. */
  firstFailedAt?: Date | null;
  now?: Date;
}

/** The retry gate is not authorization. The sender still checks physical dispatch authority. */
export async function gateRemoteHookFailure(db: AppDbOrTx, input: RemoteHookFailureGate) {
  const admission = await externalCauseGate(
    db,
    remoteHookFailureKey(input.target, input.credential, input.operation),
    {
      firstFailedAt: input.firstFailedAt,
      now: input.now,
      integrationId: input.credential.integrationId,
      projectId:
        input.owner?.projectId !== undefined ? input.owner.projectId : input.target.projectId,
    },
  );
  // A retained link delays repeat I/O only for this exact credential generation.
  if (!input.owner || !admission.causeId || admission.blocked) return admission;
  const [link] = await db
    .select({ id: links.causeId })
    .from(links)
    .where(
      and(
        eq(links.causeId, admission.causeId),
        eq(links.workKind, input.owner.workKind),
        eq(links.workId, input.owner.workId),
      ),
    );
  if (link) admission.pendingUnblock = true;
  return admission;
}

/** @public Provider/worker adapter for an exact admitted operation. */
export function remoteHookFailureReport(admission: ExternalAdmission, error: Error) {
  const inherited = externalFailureFromError(error);
  return inherited &&
    externalCauseKeyIdentity(inherited.admission.key) === externalCauseKeyIdentity(admission.key)
    ? inherited
    : externalFailureReport(admission, error);
}

/** Call inside the caller's claim/owner CAS transaction. */
export async function settleRemoteHookFailure(
  tx: AppDbOrTx,
  report: ExternalFailureReport,
  owner: ExternalWorkOwner,
  state: RetryState = { attempts: 0, firstFailedAt: null },
  now = report.admission.now,
) {
  const cause = await recordExternalFailure(tx, report, { now, owner });
  return externalRetryDecision(state, report, cause, now);
}

/** Runtime reach does not claim work or materialize an external failure. */
export async function remoteHookFailureBlocked(db: AppDbOrTx, input: RemoteHookFailureGate) {
  const key = remoteHookFailureKey(input.target, input.credential, input.operation);
  const predicate = externalCauseBlockedSql(key, input.now);
  const pending = input.owner
    ? sql` OR EXISTS (SELECT 1 FROM ${causes} JOIN ${links} ON ${links.causeId} = ${causes.id}
        WHERE ${externalCauseKeyPredicate(key)}
          AND ${links.workKind} = ${input.owner.workKind} AND ${links.workId} = ${input.owner.workId})`
    : sql``;
  const { rows } = await db.execute<{ blocked: boolean }>(
    sql`SELECT (${predicate}${pending}) AS blocked`,
  );
  return rows[0]?.blocked === true;
}
