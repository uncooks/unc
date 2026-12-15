import { createHash } from "node:crypto";
import {
  externalCauseGate,
  externalFailureFromError,
  externalFailureReport,
  externalRetryDecision,
  recordExternalFailure,
  type ExternalAdmission,
  type ExternalCauseKey,
  type ExternalFailureReport,
  type ExternalWorkOwner,
} from "@/server/external-failure";
import type { RetryState } from "@/server/retry-policy";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type {
  RemoteHookCredentialWitness,
  RemoteHookOperation,
  RemoteHookTarget,
} from "./remote-hook-contracts";

export type RemoteHookFailureOperation = RemoteHookOperation["type"];

/** Remote scope stays distinct even when two projects attach the same repository. */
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
    scopeKey: JSON.stringify([
      "remote-hook-v1",
      target.projectId,
      target.remoteId,
      target.origin,
      target.forgeRepoId,
    ]),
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
export function gateRemoteHookFailure(db: AppDbOrTx, input: RemoteHookFailureGate) {
  return externalCauseGate(
    db,
    remoteHookFailureKey(input.target, input.credential, input.operation),
    {
      owner: input.owner,
      firstFailedAt: input.firstFailedAt,
      now: input.now,
      integrationId: input.credential.integrationId,
      projectId: input.target.projectId,
    },
  );
}

export function remoteHookFailureReport(admission: ExternalAdmission, error: Error) {
  return externalFailureFromError(error) ?? externalFailureReport(admission, error);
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
