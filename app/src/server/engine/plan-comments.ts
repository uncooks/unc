import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events, members, plans, projects, tasks } from "@/server/db/schema";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import type { PlanRegionComment } from "@/server/engine/messages/delivery";
import { formatPlanCommentsMessage } from "@/server/engine/messages/delivery";
import { regionCommentLines } from "@/lib/region-comment-lines";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { readCurrentPlanOwnerId } from "@/server/engine/task-owner-state";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  browserCommandMetadata,
  recordBrowserCommandAdmission,
} from "@/server/task-state/browser-command-context";
import type { Tx } from "@/server/task-state/tx";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";

/**
 * Region comments the user sent WITHOUT rejecting the plan.
 *
 * The rejection path (`recordPlanRejection`) is a lifecycle mutation: it flips
 * the plan to `rejected`, cancels the live validation round and closes pending
 * questions. This one moves no owner at all — the plan stays current and stays
 * pending, and the only durable changes are the person's transcript row and the
 * coordinator's inbox. So it is shaped like `submitDocumentDiffComments` rather
 * than like the rejection: authorize under the same transaction that writes,
 * put the audit event and the outbox row in that one transaction, and publish
 * and dispatch only after it commits.
 */
export interface SubmitPlanCommentsInput {
  projectId: string;
  taskId: string;
  /** The exact plan the comments were written against. */
  planId: string;
  commandId: string;
  comments: readonly PlanRegionComment[];
  userId: string;
}

export class PlanCommentsError extends Error {
  constructor(
    readonly kind: "unavailable" | "conflict" | "no_coordinator",
    message: string,
  ) {
    super(message);
    this.name = "PlanCommentsError";
  }
}

function conflict(message: string): never {
  throw new PlanCommentsError("conflict", message);
}

/**
 * Take the task lock and prove the caller is a member of its account, in that
 * order. `tasks` FOR NO KEY UPDATE is the gate every plan writer passes through
 * (`runTaskOwnerLifecycleMutation` takes it first, before agents and before the
 * owner rows), so holding it here is what stops an approval, a rejection or a
 * replacement from landing between the authorization below and the writes.
 */
async function lockTaskAccess(
  tx: Tx,
  input: SubmitPlanCommentsInput,
): Promise<{ projectSlug: string }> {
  const [owner] = await tx
    .select({ taskId: tasks.id, memberId: members.id, projectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1)
    .for(TASK_ROW_LOCK, { of: tasks });
  if (!owner) throw new PlanCommentsError("unavailable", "Task not found");
  const [membership] = await tx
    .select({ id: members.id })
    .from(members)
    .where(eq(members.id, owner.memberId))
    .limit(1)
    .for("share");
  if (!membership) throw new PlanCommentsError("unavailable", "Task not found");
  return { projectSlug: owner.projectSlug };
}

function requestHash(input: SubmitPlanCommentsInput): string {
  return hashTaskStatePayload({
    projectId: input.projectId,
    taskId: input.taskId,
    planId: input.planId,
    comments: input.comments,
  });
}

export async function submitPlanComments(
  db: AppDb,
  input: SubmitPlanCommentsInput,
): Promise<{ ok: true; eventId: string; replayed: boolean }> {
  const metadata = browserCommandMetadata(input.commandId);
  const hash = metadata?.requestHash ?? requestHash(input);
  // Assigned per transaction attempt: only the committed one publishes.
  let attachments = emptyHumanTextAttachments();
  const boundary = productionTaskEntityMutationBoundary(db);
  const settled = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      attachments = emptyHumanTextAttachments();
      const dedupeKey = `plan-comments:${input.commandId}`;
      const [replayHint] = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
        .limit(1);
      if (!replayHint)
        await prepareHumanTextReferencesInTransaction(tx, {
          userId: input.userId,
          taskId: input.taskId,
          markdown: input.comments.map((comment) => comment.body).join("\n\n"),
        });
      const { projectSlug } = await lockTaskAccess(tx, input);
      return boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
        const value = await (async () => {
          const [existing] = await tx
            .select()
            .from(events)
            .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
            .limit(1);
          if (existing) {
            if (
              existing.payload.type !== "UserPlanComments" ||
              existing.payload.userId !== input.userId ||
              existing.payload.commandId !== input.commandId ||
              existing.payload.requestHash !== hash
            ) {
              conflict("Plan comment command was already used with different arguments");
            }
            return { event: existing, coordinatorId: null, replayed: true as const };
          }
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            {
              userId: input.userId,
              taskId: input.taskId,
              markdown: input.comments.map((comment) => comment.body).join("\n\n"),
            },
            { deferNotices: true },
          );

          // Agents before plans: the same owner order the plan lifecycle takes, so a
          // rejection racing this one cannot deadlock against it.
          const [coordinator] = await tx
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
            .limit(1)
            .for("update");
          if (!coordinator) {
            throw new PlanCommentsError(
              "no_coordinator",
              "This task has no coordinator to send comments to",
            );
          }

          // Comments are written against one exact revision on screen. A plan that
          // has since been approved, rejected or replaced is a different question
          // than the one the person answered, so the command loses rather than
          // delivering feedback about a plan nobody is deciding on any more.
          const currentPlanId = await readCurrentPlanOwnerId(tx, input.taskId);
          if (currentPlanId !== input.planId) conflict("Plan is no longer the current plan");
          const [plan] = await tx
            .select({ id: plans.id, approvalStatus: plans.approvalStatus })
            .from(plans)
            .where(and(eq(plans.id, input.planId), eq(plans.taskId, input.taskId)))
            .limit(1)
            .for("update");
          if (!plan) conflict("Plan is no longer the current plan");
          if (plan.approvalStatus !== "pending") conflict("Plan is not pending approval");

          const inserted = await insertTaskEventRowIfAbsent(tx, {
            taskId: input.taskId,
            agentId: null,
            eventType: "UserPlanComments",
            source: "user",
            dedupeKey,
            payload: {
              type: "UserPlanComments",
              userId: input.userId,
              planId: input.planId,
              commandId: input.commandId,
              requestHash: hash,
              commentCount: input.comments.length,
              comments: input.comments.map((c) => ({
                quote: c.quote,
                body: c.body,
                ...regionCommentLines(c),
              })),
            },
          });
          if (!inserted.inserted) conflict("Plan comment command could not be recorded");
          await recordHumanTaskAction(tx, {
            taskId: input.taskId,
            userId: input.userId,
            mentionSource: { markdown: input.comments.map((comment) => comment.body) },
          });
          recordBrowserCommandAdmission(metadata);
          const eventId = inserted.row.id;
          const notificationId = `plan-comments:${eventId}`;
          const planRef = await formatPlanRevisionRefById(tx, {
            projectId: input.projectId,
            projectSlug,
            taskId: input.taskId,
            planId: input.planId,
          });
          const payload = formatPlanCommentsMessage({ planRef, comments: input.comments });
          const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
            tx,
            attachments,
            { targetAgentId: coordinator.id, text: payload },
          );
          const queued = await insertPendingAgentInput(
            tx,
            {
              id: notificationId,
              taskId: input.taskId,
              targetAgentId: coordinator.id,
              payload,
              kind: "plan_comments",
              refId: input.planId,
              notificationId,
              coveredAttachmentNotices,
            },
            // The row above IS the transcript row for this delivery: a reader sees
            // the person's act where the coordinator's copy of the comments arrives,
            // so a `SystemInput` beside it would print the same act twice.
            { coveredByEventId: eventId },
          );
          if (!queued.row) conflict("Plan comment input could not be reserved");
          return {
            event: inserted.row,
            coordinatorId: coordinator.id,
            pendingInputId: queued.row.id,
            replayed: false as const,
          };
        })();
        return { value, sources: [] };
      });
    }),
    [input.taskId],
  );
  const committed = settled.value;

  if (committed.replayed) return { ok: true, eventId: committed.event.id, replayed: true };
  await publishHumanTextAttachments(db, attachments);
  await publishInsertedTaskEvent(db, committed.event);
  await ensureAgentRunningForPendingInput(db, committed.pendingInputId);
  await requestPendingInputDrain(db, committed.coordinatorId, { kind: "dispatch" });
  return { ok: true, eventId: committed.event.id, replayed: false };
}
