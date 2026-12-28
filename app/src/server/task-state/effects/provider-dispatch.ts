import { PROVIDER_COMMAND_ACK_SLACK_MS } from "@/server/runtime/command-timeouts";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, taskEffects, tasks } from "@/server/db/schema";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import {
  beginProviderDispatchLease,
  prepareProviderDispatchAccount,
} from "@/server/db/provider-dispatch-lease";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import type { Tx } from "@/server/task-state/tx";
import { lockEffectLeaseForSend, type EffectLeaseRef } from "./lease";

interface ProviderEffectScope {
  db: AppDb;
  ref: EffectLeaseRef;
}
const providerEffect = new AsyncLocalStorage<ProviderEffectScope>();

/** Carries identity only: every actual provider attempt must prove its existing journal anew. */
export function withProviderEffectDispatch<T>(db: AppDb, ref: EffectLeaseRef, work: () => T): T {
  return providerEffect.run({ db, ref }, work);
}

/** A handle that limits its lock waits is its root; a transaction never is. */
function ownsRoot(scope: ProviderEffectScope | undefined, db: AppDb | Tx): boolean {
  return (
    scope !== undefined &&
    withoutSchedulerAdmission(scope.db) === withoutSchedulerAdmission(db as AppDb)
  );
}

/** The dispatcher's exact effect can re-arm a certified-unsent send. */
export function providerEffectOwnsDispatch(db: AppDb | Tx): boolean {
  return ownsRoot(providerEffect.getStore(), db);
}

/** No lease is allocated for bookkeeping, local handlers, or providers outside this exact effect. */
export async function leaseCurrentEffectProviderAttempt(db: AppDb | Tx, maxCallMs: number) {
  const scope = providerEffect.getStore();
  if (!scope) return undefined;
  // Provider I/O cannot nest inside an owner transaction or use another root's effect authority.
  if (!ownsRoot(scope, db))
    throw new Error("Provider effect dispatch requires its standalone database root");
  // The caller's handle, so that work which limits its lock waits limits this one too.
  return leaseEffectProviderAttempt(db as AppDb, scope.ref, maxCallMs);
}

/** Explicit current effect identity for read-only reconciliation outside implicit provider scope. */
export async function leaseEffectProviderAttempt(
  db: AppDb,
  ref: EffectLeaseRef,
  maxCallMs: number,
) {
  // The lease must commit before dispatch, so it cannot ride a caller's transaction.
  if ("rollback" in db) throw new Error("Provider dispatch requires its standalone database root");
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ accountId: projects.accountId, projectId: tasks.projectId, taskId: tasks.id })
      .from(taskEffects)
      .innerJoin(tasks, eq(tasks.id, taskEffects.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(taskEffects.id, ref.id), eq(taskEffects.leaseToken, ref.leaseToken)))
      .limit(1);
    if (!owner) throw new Error("Provider effect lease lost");
    await prepareProviderDispatchAccount(tx, owner.accountId);
    await lockNormalWorkProjects(tx, [owner.projectId]);
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, owner.taskId))
      .for(TASK_ROW_LOCK);
    if (
      (
        await lockEffectLeaseForSend(tx, ref, {
          ackTimeoutMs: maxCallMs + PROVIDER_COMMAND_ACK_SLACK_MS,
        })
      ).outcome !== "applied"
    )
      throw new Error("Provider effect lease lost");
    return beginProviderDispatchLease(
      tx,
      { kind: "effect", id: ref.id, leaseToken: ref.leaseToken },
      maxCallMs,
    );
  });
}
