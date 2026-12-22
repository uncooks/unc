import { checkMailReopen, validateParkedMail } from "./owed-input";
import { isStagedForgeDelivery } from "./delivery-lane";
import { ownerMachineUserId } from "./owner-principal";
import { isAuthorizedAddress } from "./address";
import { readWakeBotPrincipal } from "./wake-bots";
import { loadEffectiveInbox } from "./occurrence-preparation";
import { and, eq } from "drizzle-orm";
import {
  integrationInboxDeliveries,
  integrationInbox,
  tasks,
  projects,
  projectLoopRevisions,
  taskSubscriptions,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { AuthenticatedIntegrationDelivery } from "./reopen-contract";
import { lockRoutingDelivery, RoutingRetry, RoutingRefusal } from "./settlement";
import { routingCloseEligibility } from "./lifecycle-eligibility";
import { lockTaskRoutingKeys } from "./claim-lifecycle";
import { channelRoutingKey } from "./channels";
import { getIntegrationProvider } from "./registry";
import { lockRearmedObligation } from "./rearmed-obligation";

/** Machine admission is a live durable delivery and an exact, frozen owner basis, not a boolean. */
export async function validateIntegrationReopenEvidence(
  tx: Tx,
  taskId: string,
  evidence: AuthenticatedIntegrationDelivery,
): Promise<void> {
  const [delivery] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, evidence.deliveryId));
  if (!delivery) throw new RoutingRetry("lost_lease");
  if (evidence.basis.kind === "rearmed_input") {
    const inbox = await loadEffectiveInbox(tx, delivery);
    if (inbox && isStagedForgeDelivery(inbox)) {
      const live = await lockRoutingDelivery(tx, { ...delivery, claimToken: evidence.claimToken });
      const owner = await validateParkedMail(tx, taskId, live);
      if (!(await checkMailReopen(tx, taskId, live, owner)).eligible)
        throw new RoutingRefusal("task_terminal");
      return;
    }
    if (
      !inbox ||
      (inbox.eventClass !== "input_mutation" &&
        !(inbox.eventClass === "fresh" && delivery.decisionSequence))
    )
      throw new RoutingRefusal("owner_unauthorized");
    const obligation = await lockRearmedObligation(
      tx,
      inbox,
      { ...delivery, claimToken: evidence.claimToken },
      taskId,
    );
    const eligibility = await routingCloseEligibility(
      tx,
      taskId,
      obligation.live,
      obligation.revision.config.afterClose,
      undefined,
      inbox.actor.isBot && obligation.source
        ? Boolean(
            await readWakeBotPrincipal(
              tx,
              obligation.revision.projectId,
              obligation.source,
              obligation.source.wakeBotAuthority?.sponsorUserId ?? "",
            ),
          ) && (await isAuthorizedAddress(tx, obligation.revision.projectId, obligation.source))
        : inbox.reopenAuthority && obligation.slot.reopenAuthority,
    );
    if (!eligibility.eligible) throw new RoutingRetry("owner_close_changed");
    return;
  }
  await lockRoutingDelivery(tx, { ...delivery, claimToken: evidence.claimToken });
  const [owner] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      integrationInbox,
      and(
        eq(integrationInbox.id, delivery.inboxId),
        eq(integrationInbox.accountId, projects.accountId),
      ),
    )
    .where(eq(tasks.id, taskId));
  if (!owner) throw new RoutingRefusal("owner_unauthorized");
  const basis = evidence.basis;
  const [claim] =
    basis.kind === "claim"
      ? await tx
          .select()
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.id, basis.taskSubscriptionId),
              eq(taskSubscriptions.taskId, taskId),
              eq(taskSubscriptions.generation, basis.generation),
              eq(taskSubscriptions.status, "reopenable"),
            ),
          )
      : [];
  if (basis.kind === "claim" && !claim) throw new RoutingRetry("holder_changed");
  if (basis.kind === "resolver" && basis.ownerTaskId !== taskId)
    throw new RoutingRefusal("owner_unauthorized");
  const revisionId = claim?.loopRevisionId ?? (basis.kind === "resolver" ? basis.revisionId : "");
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, revisionId));
  if (
    !revision ||
    (basis.kind === "resolver" &&
      (revision.config.action !== "follow_up" || revision.projectId !== owner.task.projectId))
  )
    throw new RoutingRefusal("owner_unauthorized");
  if (
    basis.kind === "resolver" &&
    !delivery.candidates.some(
      (candidate) =>
        candidate.action === "follow_up" &&
        candidate.enabled &&
        candidate.revisionId === basis.revisionId &&
        candidate.projectId === owner.task.projectId,
    )
  )
    throw new RoutingRefusal("owner_unauthorized");
  const inbox = await loadEffectiveInbox(tx, delivery);
  if (basis.kind === "resolver") {
    if (!inbox || revision.config.action !== "follow_up")
      throw new RoutingRefusal("owner_unauthorized");
    const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
    if (!type?.resolveFollowUpOwner) throw new RoutingRefusal("owner_unauthorized");
    const current = await type.resolveFollowUpOwner(tx, inbox, revision.config.ownerResolver);
    if (current && "refused" in current) throw new RoutingRefusal(current.refused);
    if (!current || current.taskId !== taskId) throw new RoutingRetry("owner_changed");
  }
  const channel =
    inbox && revision.config.action === "follow_up" && revision.config.attachAsChannel
      ? getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox)
      : null;
  const key = inbox && channel ? channelRoutingKey(inbox.accountId, channel) : null;
  await lockTaskRoutingKeys(tx, taskId, key ? [key] : []);
  const eligibility = await routingCloseEligibility(
    tx,
    taskId,
    delivery,
    revision.config.afterClose,
    claim,
    inbox
      ? inbox.actor.isBot && !inbox.actor.machine
        ? Boolean(
            await readWakeBotPrincipal(
              tx,
              owner.task.projectId,
              inbox,
              ownerMachineUserId(inbox, { task: owner.task, revision, claim }),
            ),
          ) && (await isAuthorizedAddress(tx, owner.task.projectId, inbox))
        : inbox.reopenAuthority
      : false,
  );
  if (!eligibility.eligible) throw new RoutingRetry("owner_close_changed");
}
