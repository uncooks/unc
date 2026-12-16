import { TRPCError } from "@trpc/server";
import { RoutingRefusal } from "../routing/settlement-errors";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks, integrationInboxDeliveries, projectLoopRevisions } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  isEligibleUncUser,
  prepareRoutingWitness,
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
import { resolveForgeSender, forgePermissionWitnessSchema, FORGE_WITNESS_TTL_MS } from "./sender";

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

/** The task owns the winner, including on manual Start with no scheduler demand. */
export async function prepareForgeStart(db: AppDb, task: Task) {
  const key = task.integrationProvenance?.forgeStart;
  if (!key) return null;
  const check = await db.transaction((tx) => lockForgeStart(tx, task.id, key));
  if (!check?.(task)) throw new ForgeStartDenied();
  const source = await origin(db, key.deliveryId);
  if (!source || !remoteRoutingEvidence(source.inbox)) throw new ForgeStartDenied();
  const witness = await prepareRoutingWitness(db, source.inbox).catch((error: Error) => {
    if (error instanceof RoutingRefusal) throw new ForgeStartDenied();
    throw error;
  });
  return { key, source, witness };
}

export async function lockForgeStart(
  tx: Tx,
  taskId: string,
  key: Start,
  prepared?: Awaited<ReturnType<typeof prepareForgeStart>>,
) {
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
  await lockRemoteRouting(tx, inbox);
  if (
    "refused" in (await checkFrozenForgeDestination(tx, evidence, candidate, true)) ||
    "refused" in (await checkFrozenForgeCandidateRoute(tx, inbox, candidate, true))
  )
    return null;
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, key.revisionId));
  if (
    !revision?.runAsUserId ||
    revision.projectId !== projectId ||
    (await resolveForgeSender(tx, inbox)) !== key.actorId
  )
    return null;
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
    const witness = forgePermissionWitnessSchema.safeParse(prepared.witness).data;
    if (witness && Date.now() - witness.checkedAt > FORGE_WITNESS_TTL_MS)
      throw new Error("Forge start witness expired");
    const principal = await authorizeRoutingActor(
      tx,
      inbox,
      projectId,
      revision.runAsUserId,
      prepared.witness,
    );
    if ("refused" in principal || principal.userId !== key.actorId) return null;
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
export async function retireForgeStart(db: AppDb, task: Task) {
  if (!task.autoStartRequestedAt || !task.integrationProvenance?.forgeStart) return;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Internal routed demand only.
  await db
    .update(tasks)
    .set({ autoStartRequestedAt: null })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.autoStartRequestedAt, task.autoStartRequestedAt),
        eq(tasks.inboxDeliveryId, task.integrationProvenance.forgeStart.deliveryId),
      ),
    );
}
