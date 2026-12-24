import { RoutingRemovalDeferred } from "./settlement-errors";
import { routingSourceChannelIds } from "./source-channel";
import { publishIntegrationTaskTitles } from "./task-title";
import { createReopenDocumentRefs } from "./reopen-document-refs";
import { lockOriginalSubject } from "./mutations";
import { publishHumanTextAttachments } from "@/server/engine/human-text-attachments";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { integrationInboxDeliveries, tasks } from "@/server/db/schema";
import type { JsonObject } from "@/lib/json-value";
import { readOwnerLifecycleEligibility } from "./decision";
import { hasConversationRetention } from "@/lib/task-policy";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
} from "@/server/engine/review";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import type { IntegrationReopenOptions } from "./reopen-contract";
import type { RoutingStageContext } from "./processor";
import {
  commitRoutingOwnerInput,
  revalidateResolverOwner,
  fenceRoutingOwner,
  prepareRoutingOwnerInput,
  lockProfileClaim,
  authorizeRoutingOwnerChannel,
  readRoutingOwnerSnapshot,
  matchesRoutingOwnerTaskConditions,
  type OwnerRoutingProfile,
} from "./owner-delivery";
import { isRuntimeOfflineError } from "@/server/engine/runtime-pinning";
import { lockRoutingDelivery, RoutingRetry, RoutingDeferred } from "./settlement";

/** The canonical reopen owns runtime admission, the owner transaction and its postcommit effects. */
export async function reopenRoutingOwner(
  db: AppDb,
  context: RoutingStageContext,
  profile: OwnerRoutingProfile,
  close: { userId?: string; closedEventId: string | null; cycle: number },
): Promise<boolean> {
  const agent = await getCoordinatorAgentForTask(db, profile.task.id);
  if (!agent || !context.delivery.claimToken) throw new RoutingRetry("reopen_owner_unavailable");
  let principal = close.userId;
  const pinnedOwners = new WeakMap<
    Tx,
    { profile: OwnerRoutingProfile; taskSnapshot?: JsonObject }
  >();
  const documentRefs = createReopenDocumentRefs({
    inbox: context.inbox,
    delivery: context.delivery,
    taskId: profile.task.id,
    userId: () => principal,
    fence: async (tx) => {
      await revalidateResolverOwner(tx, context, profile);
      const live = await lockRoutingDelivery(tx, context.delivery);
      const claim = await lockProfileClaim(tx, profile);
      const source = await authorizeRoutingOwnerChannel(tx, context, profile, claim);
      if (!(await lockOriginalSubject(tx, context.inbox, live)))
        throw new RoutingRetry("reopen_subject_changed");
      // The canonical reopen owns the task lock here, before altering the
      // coordinator branch or task title. The first routing probe is not a
      // snapshot of this transaction.
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, profile.task.id));
      if (!task || task.projectId !== profile.task.projectId)
        throw new RoutingRetry("owner_changed");
      const current = { ...profile, task, claim };
      const taskSnapshot = await readRoutingOwnerSnapshot(tx, current, context.inbox);
      if (taskSnapshot) {
        if (!matchesRoutingOwnerTaskConditions(current, context.inbox, taskSnapshot))
          throw new RoutingRetry("task_condition_mismatch");
        const state = await readTaskLifecycleState(tx, task.id);
        if (!state) throw new RoutingRetry("owner_missing");
        const { disposition } = await readOwnerLifecycleEligibility(
          tx,
          current,
          state,
          live,
          context.inbox.reopenAuthority,
          true,
          context.inbox,
          taskSnapshot,
        );
        if (disposition.kind !== "reopen" && disposition.kind !== "input")
          throw new RoutingRetry("owner_disposition_changed");
      }
      pinnedOwners.set(tx, { profile: current, taskSnapshot });
      return routingSourceChannelIds(tx, profile.task.id, live.id, source);
    },
  });
  const postCommit: ((db: AppDb) => Promise<void>)[] = [];
  const preparedInputs = new WeakMap<
    Tx,
    NonNullable<Awaited<ReturnType<typeof prepareRoutingOwnerInput>>>
  >();
  const options: IntegrationReopenOptions = {
    reopenParticipants: [documentRefs.participant],
    authenticatedIntegrationDelivery: {
      deliveryId: context.delivery.id,
      claimToken: context.delivery.claimToken,
      basis: profile.claim
        ? {
            kind: "claim",
            taskSubscriptionId: profile.claim.id,
            generation: profile.claim.generation,
          }
        : { kind: "resolver", revisionId: profile.revision.id, ownerTaskId: profile.task.id },
    },
    beforeTaskLock: async (tx) => {
      const prepared = await prepareRoutingOwnerInput(tx, context, profile);
      principal = await fenceRoutingOwner(tx, context, profile, prepared?.fences);
      if (prepared) preparedInputs.set(tx, prepared);
    },
    reviewPrelock: async (tx) => preparedInputs.get(tx)?.prelock(tx),
    integrationSettlement: async (tx, owner) => {
      await revalidateResolverOwner(tx, context, profile);
      await lockRoutingDelivery(tx, context.delivery);
      const claim = await lockProfileClaim(tx, profile);
      await authorizeRoutingOwnerChannel(tx, context, profile, claim);
      const state = await readTaskLifecycleState(tx, profile.task.id);
      if (
        !state ||
        (owner.reopening
          ? state.phase !== "closed" || state.cycle !== close.cycle
          : state.phase === "closed")
      )
        throw new RoutingRetry("owner_closed");
      const pinned = pinnedOwners.get(tx);
      if (!pinned) throw new RoutingRetry("reopen_resources_unprepared");
      const input = await commitRoutingOwnerInput(
        db,
        tx,
        context,
        pinned.profile,
        principal,
        {
          coordinatorId: owner.agent.id,
          documents: documentRefs.pinned(tx),
          noticeTarget: { agentId: owner.agent.id, executionGeneration: owner.executionGeneration },
          emitted: owner.emitted,
        },
        pinned.taskSnapshot,
      );
      if ("postCommit" in input) postCommit.push(...input.postCommit);
      if (input.event) owner.emitted.add(input.event);
    },
  };
  const opts = {
    ...options,
    source: "system" as const,
    userId: principal ?? profile.task.createdBy,
  };
  let blocked = false;
  try {
    if (hasConversationRetention(profile.task)) {
      const result = await reopenConversationalTaskForAgent(db, profile.task.id, agent, opts);
      if (result.removalWait) throw new RoutingRemovalDeferred(profile.task.id);
      blocked = !result.reopened && !result.respawned;
    } else {
      const result = await reopenCompletedTaskForAgent(db, profile.task.id, agent, opts);
      if (result.outcome === "blocked_pending_disposition" && result.removalWait)
        throw new RoutingRemovalDeferred(profile.task.id);
      blocked = result.outcome === "blocked_pending_disposition";
    }
  } catch (error) {
    if (error instanceof Error && isRuntimeOfflineError(error))
      throw new RoutingDeferred("runtime_offline");
    throw error;
  }
  const [delivery] = await db
    .select({ status: integrationInboxDeliveries.status })
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, context.delivery.id));
  if (delivery?.status !== "settled") {
    if (blocked) throw new RoutingDeferred("blocked_pending_disposition");
    context.latestFailureOwner = null;
    throw new RoutingRetry("owner_changed_during_reopen");
  }
  for (const publish of postCommit) await publish(db);
  const attachments = documentRefs.committed();
  if (attachments) await publishHumanTextAttachments(db, attachments);
  await publishIntegrationTaskTitles(db, context, profile.task.id);
  await ensurePendingInputsDrainableForTask(db, profile.task.id);
  return true;
}
