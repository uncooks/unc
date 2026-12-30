import { TRPCError } from "@trpc/server";
import { RoutingRefusal } from "../routing/settlement-errors";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { withDbRetry, type ContentionRetryOptions } from "@/server/db/retry";
import { limitLockWaits, withLimitedLockWaits } from "@/server/runtime/authority-gate";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import { tasks, integrationInboxDeliveries, projectLoopRevisions } from "@/server/db/schema";
import type { InboxOccurrence } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import {
  withEffectiveActor,
  isEligibleUncUser,
  prepareRoutingWitness,
  readActorEligibility,
  authorizeRoutingActor,
} from "../routing/eligibility";
import { loadEffectiveInbox } from "../routing/occurrence-preparation";
import {
  checkFrozenForgeCandidateRoute,
  checkFrozenForgeDestination,
  frozenForgeDestination,
  lockRemoteRouting,
  remoteRoutingEvidence,
} from "./remote-routing";
import { forgePermissionWitnessSchema, FORGE_WITNESS_TTL_MS } from "./sender";

type Task = typeof tasks.$inferSelect;
type Start = NonNullable<NonNullable<Task["integrationProvenance"]>["forgeStart"]>;

export class ForgeStartDenied extends TRPCError {
  constructor() {
    super({ code: "PRECONDITION_FAILED", message: "Forge start authority is no longer available" });
  }
}

async function origin(db: AppDb | Tx, id: string) {
  const [delivery] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, id));
  const inbox = delivery && (await loadEffectiveInbox(db, delivery));
  if (!delivery || !inbox) return null;
  return { inbox, delivery };
}

function retainedEdit(inbox: InboxOccurrence, key: Start) {
  const edit = key.edit;
  return (
    edit &&
    withEffectiveActor(
      {
        ...inbox,
        subjectRevision: key.subjectRevision,
        accessTarget: edit.accessTarget,
        eventType: edit.eventType,
        envelope: { ...inbox.envelope, type: edit.eventType },
      },
      edit.actor,
    )
  );
}

/**
 * The task owns the winner, including on manual Start with no scheduler demand.
 * `contention` limits each lock wait and retries the lock transaction and the permission
 * check; without it the caller repeats its own work.
 */
export async function prepareForgeStart(
  db: AppDb,
  task: Task,
  { contention, signal }: { contention?: ContentionRetryOptions; signal?: AbortSignal } = {},
) {
  const key = task.integrationProvenance?.forgeStart;
  if (!key) return null;
  const settle = async <T>(run: () => Promise<T>) => {
    const attempt = () => {
      signal?.throwIfAborted();
      return run();
    };
    if (!contention) return attempt();
    try {
      return await withDbRetry(attempt, {
        extraRetryableCodes: new Set(["55P03"]),
        retryUnsentContention: true,
        ...contention,
      });
    } catch (error) {
      if (error instanceof ExternalCauseBusyError)
        throw new LockContentionBusyError({ cause: error });
      throw error;
    }
  };
  const check = await settle(() => db.transaction((tx) => lockForgeStart(tx, task.id, key)));
  if (!check?.(task)) throw new ForgeStartDenied();
  const source = await origin(db, key.deliveryId);
  if (!source || !remoteRoutingEvidence(source.inbox)) throw new ForgeStartDenied();
  const edit = retainedEdit(source.inbox, key);
  // The permission check only reads from the provider, so all of it can run again.
  const permissionDb = contention
    ? withLimitedLockWaits(db, signal)
    : signal
      ? withSchedulerAdmission(db, { signal })
      : db;
  const options = { starting: contention !== undefined };
  const [witness, editWitness] = await settle(() =>
    Promise.all([
      prepareRoutingWitness(permissionDb, source.inbox, options),
      edit ? prepareRoutingWitness(permissionDb, edit, options) : null,
    ]),
  ).catch((error: Error) => {
    if (error instanceof RoutingRefusal) throw new ForgeStartDenied();
    throw error;
  });
  signal?.throwIfAborted();
  return { key, source, witness, editWitness };
}

export async function lockForgeStart(
  tx: Tx,
  taskId: string,
  key: Start,
  prepared?: Awaited<ReturnType<typeof prepareForgeStart>>,
) {
  await limitLockWaits(tx);
  const source = await origin(tx, key.deliveryId);
  if (!source) return null;
  const { inbox, delivery } = source;
  const evidence = remoteRoutingEvidence(inbox);
  const projectId = delivery.destinationProjectId;
  if (
    !evidence ||
    !projectId ||
    evidence.routing.createProjectId !== projectId ||
    delivery.taskId !== taskId ||
    delivery.decision !== "created" ||
    !delivery.receiptId ||
    delivery.selectedSubscriptionId !== key.subscriptionId ||
    delivery.selectedRevisionId !== key.revisionId ||
    delivery.appliedRevision !== key.subjectRevision
  )
    return null;
  const candidate = delivery.candidates.find(
    (c) =>
      c.subscriptionId === key.subscriptionId &&
      c.revisionId === key.revisionId &&
      c.projectId === projectId &&
      c.action === "create",
  );
  const destination = frozenForgeDestination(evidence, projectId);
  if (!destination || !candidate) return null;
  const edit = retainedEdit(inbox, key);
  if (!edit && inbox.subjectRevision !== key.subjectRevision) return null;
  await lockRemoteRouting(tx, inbox);
  if (edit) {
    const edited = remoteRoutingEvidence(edit);
    if (!edited) return null;
    await lockRemoteRouting(tx, edit);
    if ("refused" in (await checkFrozenForgeDestination(tx, edited, { projectId }, "project")))
      return null;
  }
  if (
    "refused" in (await checkFrozenForgeDestination(tx, evidence, candidate, "project")) ||
    "refused" in (await checkFrozenForgeCandidateRoute(tx, inbox, candidate, true))
  )
    return null;
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, key.revisionId));
  if (!revision?.runAsUserId || revision.projectId !== projectId) return null;
  const actor = await readActorEligibility(tx, inbox, projectId, revision.runAsUserId);
  if ("refused" in actor || actor.userId !== key.actorId) return null;
  for (const userId of new Set([revision.runAsUserId, key.actorId])) {
    if (!(await isEligibleUncUser(tx, { accountId: inbox.accountId, projectId, userId })))
      return null;
  }
  if (prepared !== undefined) {
    if (
      !prepared ||
      !isDeepStrictEqual(prepared.key, key) ||
      !isDeepStrictEqual(prepared.source.inbox, inbox)
    )
      return null;
    for (const [actor, proof] of [
      [inbox, prepared.witness],
      [edit, prepared.editWitness],
    ] as const) {
      if (!actor) continue;
      const witness = forgePermissionWitnessSchema.safeParse(proof).data;
      if (witness && Date.now() - witness.checkedAt > FORGE_WITNESS_TTL_MS)
        throw new Error("Forge start witness expired");
      const principal = await authorizeRoutingActor(
        tx,
        actor,
        projectId,
        revision.runAsUserId,
        proof,
        undefined,
        undefined,
        { starting: true },
      );
      if (
        "refused" in principal ||
        !principal.userId ||
        (actor === inbox && principal.userId !== key.actorId)
      )
        return null;
    }
  }
  return (task: Task) =>
    task.id === taskId &&
    task.projectId === projectId &&
    task.createdBy === key.actorId &&
    task.inboxDeliveryId === key.deliveryId &&
    task.loopRevisionId === key.revisionId &&
    task.workflowId === revision.workflowId &&
    task.runtimeId === key.runtimeId &&
    task.baseBranch === key.baseBranch &&
    task.remoteId ===
      (task.deliveryCode === "required" || task.codeTarget ? destination.anchor.remoteId : null) &&
    isDeepStrictEqual(task.integrationProvenance?.forgeStart, key);
}

/** Refusal must survive the rollback of the canonical admission transaction. */
export async function retireForgeStart(db: AppDb, task: Task, signal?: AbortSignal) {
  const queuedAt = task.autoStartRequestedAt,
    start = task.integrationProvenance?.forgeStart;
  if (!queuedAt || !start) return;
  signal?.throwIfAborted();
  await db.transaction(async (tx) => {
    await limitLockWaits(tx);
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Internal routed demand only.
    await tx
      .update(tasks)
      .set({ autoStartRequestedAt: null })
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.autoStartRequestedAt, queuedAt),
          eq(tasks.inboxDeliveryId, start.deliveryId),
        ),
      );
  });
}
