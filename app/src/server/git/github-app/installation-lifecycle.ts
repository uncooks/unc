import type { Tx } from "@/server/task-state/tx";
import { lockCurrentBinding, type InstallationBinding } from "./installation-binding";
import { isRetryableDbError } from "@/server/db/error";
import { withDbRetry } from "@/server/db/retry";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { liveDeadline, lockInstallationReconcile } from "./reconcile-pending";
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
  lockedWebhookDeadline,
  type WebhookClaim,
} from "../webhook-deliveries";
import {
  InstallationIssuerConflict,
  LostInstallationClaim,
  lockInstallationEvidence,
  type InstallationFetchAuthority,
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

async function checkDeadline(tx: Tx, deadline: Date | null) {
  if (!deadline || !(await liveDeadline(tx, deadline))) throw new LostInstallationClaim();
}

export async function failUnexpectedInlineDelivery(db: AppDb, id: string, claim: Claimed) {
  const { binding, receiptId, claimToken } = claim;
  if (binding === undefined) return false;
  try {
    return await db.transaction(async (tx) => {
      if (!(await lockCurrentBinding(tx, id, binding, "receipt"))) return false;
      const deadline = await lockedWebhookDeadline(tx, receiptId, claimToken);
      await checkDeadline(tx, deadline);
      const failed = await failWebhookDelivery(tx, receiptId, claimToken, {
        code: "unexpected_error",
      });
      await checkDeadline(tx, deadline);
      return failed;
    });
  } catch (error) {
    if (error instanceof LostInstallationClaim) return false;
    throw error;
  }
}

export async function processInstallationDelivery(
  ...args: Parameters<typeof runInstallationDelivery>
): Promise<DeliveryOutcome> {
  try {
    return await runInstallationDelivery(...args);
  } catch (error) {
    if (error instanceof LostInstallationClaim) return "lost_claim";
    throw error;
  }
}

/**
 * Installation-scope delivery after its claim bumped the pending generation.
 * Lifecycle event headers run `syncInstallation` inline; only the
 * installation id is taken from the payload.
 */
async function runInstallationDelivery(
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
  if (input.claim.binding === undefined) throw new Error("Missing installation binding");
  let completedDeadline: Date | null = null;
  const done: SyncReceiptHooks = {
    binding: input.claim.binding,
    receiptId,
    lock: (tx) => lockWebhookClaim(tx, receiptId, claimToken, true),
    complete: async (tx) => {
      const deadline = await lockedWebhookDeadline(tx, receiptId, claimToken);
      await checkDeadline(tx, deadline);
      if (!(await finishWebhookDelivery(tx, receiptId, claimToken)))
        throw new LostInstallationClaim();
      await checkDeadline(tx, deadline);
      completedDeadline = deadline;
    },
  };
  let authority: InstallationFetchAuthority | undefined;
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
            onEvidence: (selected) => {
              authority = selected;
            },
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
      const selected = authority;
      const successes = successfulReads.filter((success) => success.observedFailure);
      if (selected && successes.length) {
        try {
          await withDbRetry(() =>
            db.transaction(async (tx) => {
              if (!(await lockInstallationEvidence(tx, input.installationId, selected))) return;
              await lockInstallationReconcile(tx, String(input.installationId));
              await checkDeadline(tx, completedDeadline);
              for (const success of successes) await clearExternalFailureCause(tx, success);
              await checkDeadline(tx, completedDeadline);
            }),
          );
        } catch (error) {
          // Coverage and receipt already committed. Leave the observed cause for a live retry.
          if (!(error instanceof LostInstallationClaim)) throw error;
        }
      }
    }
    return outcome?.kind === "lost_claim" ? "lost_claim" : "done";
  } catch (error) {
    if (!(error instanceof InstallationSyncError)) throw error;
    console.warn("[github-app] installation sync failed", {
      installationId: input.installationId,
      event: input.event,
      reason: error.reason,
    });
    const failed = await withDbRetry(() =>
      recordInstallationSyncFailure(db, {
        authority,
        expect: input.claim.binding ?? undefined,
        unbound: input.claim.binding === null,
        installationId: input.installationId,
        receipt: {
          receiptId,
          lock: (tx) => lockWebhookClaim(tx, receiptId, claimToken, true),
          complete: async (tx, current) => {
            const reason = authority && !current ? "conflict" : error.reason;
            const deadline = await lockedWebhookDeadline(tx, receiptId, claimToken);
            await checkDeadline(tx, deadline);
            if (!(await failWebhookDelivery(tx, receiptId, claimToken, { code: `sync_${reason}` })))
              throw new LostInstallationClaim();
            if (current) {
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
            }
            await checkDeadline(tx, deadline);
          },
        },
      }),
    );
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
 * read of GitHub's state, whatever events caused the bumps. Failures close
 * coverage. Issuer rechecks preserve the provider retry window.
 */
async function reconcilePendingInstallationInner(
  db: AppDb,
  onEvidence: SyncInstallationInput["onEvidence"],
  onBinding: SyncInstallationInput["onBinding"],
  installationId: string,
  deps: { github?: SyncInstallationInput["github"]; deadlineMs?: number; jobToken?: string } = {},
): Promise<DueWorkOutcome> {
  const id = Number(installationId);
  if (!Number.isSafeInteger(id) || id <= 0) return { next: null };
  try {
    await syncInstallation(db, {
      installationId: id,
      onEvidence,
      onBinding,
      jobToken: deps.jobToken,
      trigger: "lifecycle",
      github: deps.github ?? {},
      deadlineMs: deps.deadlineMs,
    });
    return { next: null };
  } catch (error) {
    if (error instanceof LostInstallationClaim) return { next: null };
    if (!(error instanceof InstallationSyncError)) throw error;
    console.warn("[github-app] pending installation reconcile failed", {
      installationId: id,
      reason: error.reason,
    });
    // Supplying an error would attribute this local conflict to the last provider admission.
    if (error instanceof InstallationIssuerConflict) return issuerRecheck();
    if (error.reason === "conflict") return { retryable: "sync_conflict" };
    return {
      retryable: `sync_${error.reason}`,
      error: error.cause instanceof Error ? error.cause : error,
    };
  }
}

function issuerRecheck() {
  return { retryable: "sync_conflict", recheckAfterMs: 60_000 };
}

export async function reconcilePendingInstallation(
  db: AppDb,
  installationId: string,
  deps: { github?: SyncInstallationInput["github"]; deadlineMs?: number; jobToken?: string } = {},
): Promise<DueWorkOutcome> {
  let initial: InstallationBinding | null | undefined;
  let authority: InstallationFetchAuthority | undefined;
  const outcome = await runForgeDueUnit(
    db,
    "github_app_installation_reconciles",
    installationId,
    () =>
      reconcilePendingInstallationInner(
        db,
        (selected) => {
          authority = selected;
        },
        (binding) => {
          initial = binding;
        },
        installationId,
        deps,
      ),
  );
  // Keep the health transaction outside provider attribution. A captured denial
  // can park reconciliation only after coverage has closed.
  if ("retryable" in outcome && initial !== undefined) {
    try {
      await withDbRetry(() =>
        recordInstallationSyncFailure(db, {
          authority,
          jobToken: deps.jobToken,
          expect: initial ?? undefined,
          unbound: initial === null,
          installationId: Number(installationId),
        }),
      );
    } catch (error) {
      if (error instanceof LostInstallationClaim) return { next: null };
      if (!isRetryableDbError(error)) throw error;
      console.warn("[github-app] installation failure write deferred", { installationId });
      return {
        next: new Date((await dueWorkTime(db)).getTime() + 60_000),
        preserveRetry: true,
        fenceExternal: guard,
      };
    }
  }
  async function guard(tx: import("./installation-sync").SyncTx) {
    const evidence =
      ("retryable" in outcome && !!outcome.external) ||
      !!outcome.externalSuccesses?.some((read) => read.observedFailure);
    const validIssuer =
      !evidence ||
      (authority && (await lockInstallationEvidence(tx, Number(installationId), authority)));
    if (initial === undefined || !(await lockCurrentBinding(tx, installationId, initial)))
      throw new LostInstallationClaim();
    if (validIssuer) return null;
    return "retryable" in outcome ? issuerRecheck() : { next: outcome.next, preserveRetry: true };
  }
  return { ...outcome, fenceExternal: guard };
}

export { LostInstallationClaim };
