import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import { and, eq, sql } from "drizzle-orm";
import {
  externalFailureBlockedWork as links,
  externalFailureCauses as causes,
  integrationOauthTokens,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import type { Tx } from "@/server/task-state/tx";
import { storageDeleteRevivalPlan } from "@/server/storage/failure-policy";
import { blockedWorkIdentity } from "./locking";
import { tryLockExternalCauseMutation } from "./mutation-fence";
import {
  externalWorkRegistration,
  hasExternalWorkHook,
  isRetiredExternalWorkKind,
} from "./registry";

// Handle durable rows and conditionally retained ones whose admission may
// omit the link's task ID even when the owner has a task.
const retainedOwners = new Set([
  "account_integrations",
  "artifacts",
  "canvas_import_requests",
  "document_bindings",
  "file_blobs",
  "forge_tag_confirmations",
  "integration_delivery_attachments",
  "integration_oauth_tokens",
  "pr_reconciles",
  "provider_event_receipts",
  "project_hook_reconciles",
  "remote_hook_cleanups",
  "task_effects",
  "user_notifications",
]);
const deferExpiry = new Error("Defer blocked work expiry");

function causeById(db: AppDbOrTx, causeId: string) {
  return db
    .select({ accountId: causes.accountId, workKind: causes.workKind })
    .from(causes)
    .where(eq(causes.id, causeId));
}

export async function expireBlockedExternalWork(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const [causeId, workKind, workId] = candidate.keys;
  if (!causeId || !workKind || !workId) return false;
  if (workKind === "forge_ci_head_states" && taskRepositoryExecutionEnabled()) {
    const [sample] = await causeById(tx, causeId);
    if (!sample || !(await tryLockExternalCauseMutation(tx, sample.accountId))) return false;
    const [cause] = await tx
      .select()
      .from(causes)
      .where(eq(causes.id, causeId))
      .for("update", { skipLocked: true });
    if (!cause || cause.accountId !== sample.accountId || !(await guards.lock())) return false;
    const { protectPinnedLink } = await import("@/server/integrations/forge/ci-pinned-links");
    return !(await protectPinnedLink(tx, workId, cause)) && guards.delete();
  }
  // Other leaf work expires independently: taskless routing deliveries follow
  // their inbox, and taskless outbox operations expire directly.
  if (!retainedOwners.has(workKind)) return (await guards.lock()) && guards.delete();

  const [snapshot] = await causeById(tx, causeId);
  if (!snapshot) return false;
  // Same order as Retry: mutation domain, exact cause, exact link, nonblocking owner.
  if (!(await tryLockExternalCauseMutation(tx, snapshot.accountId))) return false;
  const [cause] = await causeById(tx, causeId).for("update", { skipLocked: true });
  if (!cause || cause.accountId !== snapshot.accountId || !(await guards.lock())) return false;
  if (isRetiredExternalWorkKind(cause.workKind)) return guards.delete();
  if (!hasExternalWorkHook(cause.workKind, "unblock")) return false;

  const identity = blockedWorkIdentity({ causeId, workKind, workId });
  const [link] = await tx.select().from(links).where(identity);
  if (!link || link.unblockPendingAt) return false;
  const work = externalWorkRegistration(cause.workKind);
  if (workKind === "integration_oauth_tokens") {
    // Unlike an explicit Retry, expiry must not invalidate an in-flight refresh.
    if (!hasExternalWorkHook(cause.workKind, "lockUnblockOwners")) return false;
    if ((await work.lockUnblockOwners(tx, [link])).skipped.length) return false;
    const [leased] = await tx
      .select({ id: integrationOauthTokens.id })
      .from(integrationOauthTokens)
      .where(
        and(
          eq(integrationOauthTokens.id, workId),
          sql`${integrationOauthTokens.refreshLeaseUntil} >= ${guards.now}`,
        ),
      );
    if (leased) return false;
  }
  // Release only this owner, not the shared outage. A claim that still sees
  // the outage re-parks the owner and records a new link without provider I/O.
  try {
    await tx.transaction(async (attempt) => {
      await work.unblock(attempt, [link]);
      const [current] = await attempt
        .select({ unblockPendingAt: links.unblockPendingAt })
        .from(links)
        .where(identity);
      // Retry's hook signals a skipped or live owner via the pending marker.
      // Roll back that marker: expiry isn't a cause reset and will try again.
      if (!current || current.unblockPendingAt) throw deferExpiry;
    });
  } catch (error) {
    if (error === deferExpiry) return false;
    if (error instanceof Error) throw error;
    throw new Error("Blocked work expiry failed", { cause: error });
  }
  return guards.delete();
}

export function blockedExternalWorkExpiryPlanCases() {
  return [
    {
      key: "taskless-expiry:external_failure_blocked_work:cause",
      build: (db: AppDbOrTx) => causeById(db, "0").for("update", { skipLocked: true }).getSQL(),
      selectiveOn: ["external_failure_causes.id"],
    },
    {
      key: "taskless-expiry:external_failure_blocked_work:revive-blob",
      build: storageDeleteRevivalPlan,
      selectiveOn: ["file_blobs.id"],
    },
  ];
}
