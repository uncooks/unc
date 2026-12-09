import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import {
  documentBindingWork,
  documentBindings,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  slackCanvasBindingState,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import {
  foldExpiringCanvasGrantReceipts,
  lockCanvasAccessRetentionOwners,
} from "./slack/canvas-access-retention";

export function actionStepHasLiveLeaseSql(now: SQL): SQL {
  const steps = integrationActionReceiptSteps;
  return sql`COALESCE(GREATEST(${steps.dispatchClaimExpiresAt},
    ${steps.providerDispatchLeaseUntil}) >= ${now}, false)`;
}

export async function expireIntegrationActionReceipt(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [snapshot] = await tx
    .select({
      bindingId: integrationActionReceipts.documentBindingId,
      accessKey: integrationActionReceipts.accessKey,
      operation: integrationActionReceipts.operation,
    })
    .from(integrationActionReceipts)
    .where(eq(integrationActionReceipts.id, id));
  if (!snapshot) return false;
  if (snapshot.accessKey) {
    if (!(await lockCanvasAccessRetentionOwners(tx, id))) return false;
  } else if (snapshot.bindingId) {
    const create = snapshot.operation === "create";
    const [binding] = await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(eq(documentBindings.id, snapshot.bindingId))
      .for(create ? "update" : "no key update", { skipLocked: true });
    if (!binding) return false;
    if (create) {
      // A pass can read ambiguity outside its write transaction. Fence the
      // existing work claims and new work FK insertions before replacing the
      // receipt with the durable binding witness.
      const work = documentBindingWork;
      const workQuery = () =>
        tx
          .select({
            leased: sql`COALESCE(${work.leaseExpiresAt} >= ${guards.now}, false)`.mapWith(Boolean),
          })
          .from(work)
          .where(eq(work.bindingId, binding.id))
          .orderBy(asc(work.id));
      const expected = await workQuery();
      const locked = await workQuery().for("update", { skipLocked: true });
      if (locked.length !== expected.length || locked.some((row) => row.leased)) return false;
    }
  }
  if (!(await guards.lock())) return false;
  const [receipt] = await tx
    .select()
    .from(integrationActionReceipts)
    .where(eq(integrationActionReceipts.id, id));
  if (
    !receipt ||
    receipt.documentBindingId !== snapshot.bindingId ||
    receipt.accessKey !== snapshot.accessKey ||
    receipt.operation !== snapshot.operation
  )
    return false;

  const steps = integrationActionReceiptSteps;
  const dependentQuery = () =>
    tx
      .select({
        state: steps.state,
        leased: actionStepHasLiveLeaseSql(guards.now).mapWith(Boolean),
      })
      .from(steps)
      .where(and(eq(steps.projectId, receipt.projectId), eq(steps.receiptId, id)))
      .orderBy(asc(steps.id));
  // The receipt lock fences new FK references. A child locked for dispatch or
  // updating its own checkpoint must never make expiry wait behind it.
  const expectedSteps = await dependentQuery();
  const lockedSteps = await dependentQuery().for("update", { skipLocked: true });
  if (lockedSteps.length !== expectedSteps.length || lockedSteps.some((step) => step.leased))
    return false;

  if (receipt.accessKey && !(await foldExpiringCanvasGrantReceipts(tx, [id]))) return false;
  if (
    receipt.operation === "create" &&
    receipt.documentBindingId &&
    receipt.operationGeneration !== null &&
    receipt.state === "ambiguous" &&
    lockedSteps.some((step) => step.state === "dispatch_unknown")
  ) {
    // An admitted create without an ID cannot be verified by repeating Slack create.
    const state = slackCanvasBindingState;
    const [applied] = await tx
      .update(state)
      .set({ mirrorStatus: "ambiguous_create", linkPending: true, updatedAt: dbNow() })
      .where(
        and(
          eq(state.projectId, receipt.projectId),
          eq(state.bindingId, receipt.documentBindingId),
          eq(state.generation, receipt.operationGeneration),
        ),
      )
      .returning({ id: state.bindingId });
    if (applied) {
      await tx
        .update(documentBindings)
        .set({ failureCode: "create_outcome_unknown" })
        .where(eq(documentBindings.id, applied.id));
    } else {
      const [mirror] = await tx
        .select({ generation: state.generation })
        .from(state)
        .where(eq(state.bindingId, receipt.documentBindingId));
      // An absent mirror cannot yet record the ambiguity. An older generation
      // can never be resumed into a new create and does not own current state.
      if (!mirror || mirror.generation <= receipt.operationGeneration) return false;
    }
  }

  return guards.delete();
}
