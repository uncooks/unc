import { readWakeBot, readWakeBotPrincipal } from "./wake-bots";
import { projectLoopRevisions, tasks, projects, taskStates } from "@/server/db/schema";
import {
  getIntegrationProvider,
  type InboxDelivery,
  type InboxOccurrence,
  type RoutingTask,
} from "./registry";
import { routeToOwner } from "./owner-delivery";
import { followUpCandidatesBeforeCreate, readOwnerLifecycleEligibility } from "./decision";
import { evaluateCandidateTrigger, evaluateTaskConditions, hasTaskConditions } from "./filter";
import { readRoutingTaskSnapshot } from "./task-snapshot";
import { canDiscloseOwnerPreview } from "./preview-viewer";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { and, eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import type { EventRow } from "@/server/engine/pending-input-insert";
import type { SystemInputSender } from "@/server/engine/system-input-payload";
import type { RoutingSourceAuthorization } from "./source-channel";
import {
  insertIntegrationInput,
  type IntegrationAdmission,
  type IntegrationAttachmentNotices,
} from "./mailbox";
import { RoutingRefusal } from "./settlement";

/** Caller holds authority, task and delivery locks, in that order. Text is already provenance-framed. */
export async function deliverIntegrationFollowUp(
  tx: Tx,
  input: {
    sourceAuthorization: RoutingSourceAuthorization;
    task: RoutingTask;
    delivery: InboxDelivery;
    payload: string;
    displayBody: string;
    sender: SystemInputSender;
    origin: IntegrationAdmission["origin"];
    createdAt?: Date;
    attachmentNotices?: IntegrationAttachmentNotices;
  },
): Promise<{ pendingInputId: string | null; mailboxId: string | null; event?: EventRow }> {
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.task.id))
    .limit(1);
  if (!state || state.phase === "closed") throw new RoutingRefusal("target_closed");
  const coordinator = await getCoordinatorAgentForTask(tx, input.task.id);
  return insertIntegrationInput(tx, {
    sourceAuthorization: input.sourceAuthorization,
    taskId: input.task.id,
    deliveryId: input.delivery.id,
    payload: input.payload,
    displayBody: input.displayBody,
    sender: input.sender,
    origin: input.origin,
    createdAt: input.createdAt,
    attachmentNotices: input.attachmentNotices,
    coordinatorId: coordinator?.id ?? null,
    started: state.phase !== "setup",
  });
}

/** Resolver candidates are frozen at admission and apply only to owners in their own project. */
export async function routeFollowUpLoops(
  db: import("@/server/db/client").AppDb,
  context: import("./processor").RoutingStageContext,
  createPlan?: import("./processor").RoutingPlan,
): Promise<boolean> {
  const eventType = getIntegrationProvider(context.inbox.provider).eventTypes[
    context.inbox.eventType
  ];
  if (!eventType?.resolveFollowUpOwner) return false;
  for (const candidate of followUpCandidatesBeforeCreate(context.delivery, createPlan)) {
    const [revision] = await db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, candidate.revisionId));
    if (revision?.config.action !== "follow_up") continue;
    const config = revision.config;
    if (!evaluateCandidateTrigger(revision, context.inbox).matched) continue;
    if (
      context.inbox.actor.isBot &&
      !context.inbox.actor.machine &&
      !(await db.transaction((tx) => readWakeBot(tx, candidate.projectId, context.inbox)))
    )
      continue;
    const resolved = await db.transaction(
      async (tx) =>
        (await eventType.resolveFollowUpOwner?.(tx, context.inbox, config.ownerResolver)) ?? null,
    );
    if (!resolved) continue;
    if ("refused" in resolved) throw new RoutingRefusal(resolved.refused);
    const [owner] = await db
      .select({ task: tasks })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, resolved.taskId), eq(projects.accountId, context.inbox.accountId)));
    if (!owner) throw new RoutingRefusal("owner_unauthorized");
    if (owner.task.projectId !== candidate.projectId) {
      context.delivery.routingTrace.push({ step: "followup", reason: "owner_other_project" });
      continue;
    }
    if (
      context.inbox.actor.isBot &&
      !context.inbox.actor.machine &&
      !(await db.transaction((tx) =>
        readWakeBotPrincipal(
          tx,
          candidate.projectId,
          context.inbox,
          revision.runAsUserId ?? owner.task.createdBy,
        ),
      ))
    )
      continue;
    // Task-dependent predicates are checked by the owner transaction after its
    // destination fences and a fresh task lock, never against this discovery row.
    if (await routeToOwner(db, context, { task: owner.task, revision, candidate })) return true;
  }
  return false;
}

/** Viability probe before identity holds; never delivers or mutates owner state. */
export async function readFollowUpLoopDemand(
  tx: Tx,
  context: Pick<import("./processor").RoutingStageContext, "inbox" | "delivery">,
  preview?: { viewerUserId: string; staged?: InboxOccurrence | null },
): Promise<{ viable: boolean; ownerSkip?: string; undisclosed?: boolean }> {
  const type = getIntegrationProvider(context.inbox.provider).eventTypes[context.inbox.eventType];
  if (!type?.resolveFollowUpOwner) return { viable: false };
  let ownerSkip: string | undefined;
  for (const candidate of context.delivery.candidates) {
    if (!candidate.enabled || candidate.action !== "follow_up") continue;
    const [revision] = await tx
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, candidate.revisionId));
    if (
      revision?.config.action !== "follow_up" ||
      !evaluateCandidateTrigger(revision, context.inbox).matched
    )
      continue;
    const owner = await type.resolveFollowUpOwner(tx, context.inbox, revision.config.ownerResolver);
    if (!owner) continue;
    if ("refused" in owner) throw new RoutingRefusal(owner.refused);
    const [task] = await tx
      .select({ task: tasks })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(tasks.id, owner.taskId),
          eq(tasks.projectId, candidate.projectId),
          eq(projects.accountId, context.inbox.accountId),
        ),
      );
    if (!task) continue;
    const profile = { task: task.task, revision, candidate };
    if (hasTaskConditions(revision)) {
      // Viability does not require a linked actor: this is the gate before the
      // identity hold. Viewer disclosure is a separate, read-only decision.
      if (
        preview &&
        !(await canDiscloseOwnerPreview(
          tx,
          context.inbox,
          profile,
          preview.viewerUserId,
          preview.staged,
        ))
      )
        return { viable: false, undisclosed: true };
      const snapshot = await readRoutingTaskSnapshot(tx, task.task);
      if (!evaluateTaskConditions(revision, context.inbox, snapshot).matched) continue;
    }
    const state = await readTaskLifecycleState(tx, task.task.id);
    if (!state) continue;
    const { disposition } = await readOwnerLifecycleEligibility(
      tx,
      profile,
      state,
      context.delivery,
      context.inbox.reopenAuthority,
    );
    if (disposition.kind === "input" || disposition.kind === "reopen") return { viable: true };
    if (disposition.kind === "skip") ownerSkip = disposition.reason;
  }
  return { viable: false, ownerSkip };
}
