import { lockInstallationReconcile } from "./reconcile-pending";
import {
  recordExternalFailure,
  type ExternalFailureReport,
  type ExternalAdmission,
  clearExternalFailureCause,
} from "@/server/external-failure";
import { runForgeDueUnit } from "@/server/git/forge-retry";
import type { AppDb } from "@/server/db/client";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import {
  failWebhookDelivery,
  finishWebhookDelivery,
  lockWebhookClaim,
  type WebhookClaim,
} from "../webhook-deliveries";
import {
  installationAdvisoryLock,
  InstallationSyncError,
  recordInstallationSyncFailure,
  syncInstallation,
  type SyncInstallationInput,
  type SyncReceiptHooks,
} from "./installation-sync";

/**
 * Event headers that reconcile inline in the webhook request. Only latency
 * depends on this list: every installation delivery bumps the pending
 * generation, and the reconcile job covers what the request does not.
 */
export const GITHUB_APP_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  "installation",
  "installation_target",
  "installation_repositories",
]);

export type DeliveryOutcome = "done" | "failed" | "lost_claim";

type Claimed = Extract<WebhookClaim, { kind: "claimed" }>;

/**
 * Installation-scope delivery after its claim bumped the pending generation.
 * Lifecycle event headers run `syncInstallation` inline; only the
 * installation id is taken from the payload.
 */
export async function processInstallationDelivery(
  db: AppDb,
  input: {
    claim: Claimed;
    installationId: number;
    event: string;
    github: SyncInstallationInput["github"];
    syncHooks?: SyncInstallationInput["hooks"];
    deadlineMs?: number;
  },
): Promise<DeliveryOutcome> {
  const { receiptId, claimToken } = input.claim;
  if (!GITHUB_APP_LIFECYCLE_EVENTS.has(input.event)) {
    return finishWithoutEffect(db, receiptId, claimToken);
  }
  const done: SyncReceiptHooks = {
    receiptId,
    lock: (tx) => lockWebhookClaim(tx, receiptId, claimToken),
    complete: async (tx) => {
      await finishWebhookDelivery(tx, receiptId, claimToken);
    },
  };
  let failureReport: ExternalFailureReport | undefined;
  let successfulReads: ExternalAdmission[] = [];
  try {
    let outcome: Awaited<ReturnType<typeof syncInstallation>> | undefined;
    let syncError: Error = new InstallationSyncError("github");
    const attempt = await runForgeDueUnit(
      db,
      "github_app_installation_reconciles",
      String(input.installationId),
      async () => {
        try {
          outcome = await syncInstallation(db, {
            installationId: input.installationId,
            trigger: "lifecycle",
            github: input.github,
            receipt: done,
            hooks: input.syncHooks,
            deadlineMs: input.deadlineMs,
          });
          return { next: null };
        } catch (error) {
          syncError = error instanceof Error ? error : new InstallationSyncError("github");
          throw error;
        }
      },
    );
    successfulReads = attempt.externalSuccesses ?? [];
    if ("retryable" in attempt) {
      failureReport = attempt.external;
      throw syncError;
    }
    if (outcome && ["synced", "uninstalled"].includes(outcome.kind)) {
      const successes = (attempt.externalSuccesses ?? []).filter(
        (success) => success.observedFailure,
      );
      if (successes.length)
        await db.transaction(async (tx) => {
          await installationAdvisoryLock(tx, input.installationId);
          await lockInstallationReconcile(tx, String(input.installationId));
          for (const success of successes) await clearExternalFailureCause(tx, success);
        });
    }
    return outcome?.kind === "lost_claim" ? "lost_claim" : "done";
  } catch (error) {
    if (!(error instanceof InstallationSyncError)) throw error;
    console.warn("[github-app] installation sync failed", {
      installationId: input.installationId,
      event: input.event,
      reason: error.reason,
    });
    const failed = await recordInstallationSyncFailure(db, {
      installationId: input.installationId,
      receipt: {
        receiptId,
        lock: (tx) => lockWebhookClaim(tx, receiptId, claimToken),
        complete: async (tx) => {
          await failWebhookDelivery(tx, receiptId, claimToken, { code: `sync_${error.reason}` });
          for (const success of successfulReads)
            if (success.observedFailure) await clearExternalFailureCause(tx, success);
          if (failureReport)
            await recordExternalFailure(tx, failureReport, {
              firstFailedAt: failureReport.admission.firstFailedAt,
              owner: {
                workKind: "github_app_installation_reconciles",
                workId: String(input.installationId),
              },
            });
        },
      },
    });
    return failed.lostClaim ? "lost_claim" : "failed";
  }
}

export async function finishWithoutEffect(
  db: AppDb,
  receiptId: string,
  claimToken: string,
): Promise<DeliveryOutcome> {
  return db.transaction(async (tx) => {
    if (!(await lockWebhookClaim(tx, receiptId, claimToken))) return "lost_claim" as const;
    await finishWebhookDelivery(tx, receiptId, claimToken);
    return "done" as const;
  });
}

/**
 * One run of the reconcile job for a claimed pending installation: a fresh
 * read of GitHub's state, whatever events caused the bumps. A failure writes
 * the fail-closed state and returns retryable, so the due-row protocol backs
 * off and gives up after 24 hours with the installation still sync_failed.
 */
async function reconcilePendingInstallationInner(
  db: AppDb,
  installationId: string,
  deps: { github?: SyncInstallationInput["github"]; deadlineMs?: number } = {},
): Promise<DueWorkOutcome> {
  const id = Number(installationId);
  if (!Number.isSafeInteger(id) || id <= 0) return { next: null };
  try {
    await syncInstallation(db, {
      installationId: id,
      trigger: "lifecycle",
      github: deps.github ?? {},
      deadlineMs: deps.deadlineMs,
    });
    return { next: null };
  } catch (error) {
    if (!(error instanceof InstallationSyncError)) throw error;
    console.warn("[github-app] pending installation reconcile failed", {
      installationId: id,
      reason: error.reason,
    });
    await recordInstallationSyncFailure(db, { installationId: id });
    // Supplying an error would attribute this local conflict to the last provider admission.
    if (error.reason === "conflict") return { retryable: "sync_conflict" };
    return {
      retryable: `sync_${error.reason}`,
      error: error.cause instanceof Error ? error.cause : error,
    };
  }
}

export async function reconcilePendingInstallation(
  db: AppDb,
  installationId: string,
  deps: { github?: SyncInstallationInput["github"]; deadlineMs?: number } = {},
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "github_app_installation_reconciles",
    installationId,
    () => reconcilePendingInstallationInner(db, installationId, deps),
    undefined,
  );
}
