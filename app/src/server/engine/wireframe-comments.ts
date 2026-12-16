import { wireframeParticipationSql } from "@/server/engine/wireframe-attachments";
import { isManagerKind } from "@/lib/manager-task";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, asc, eq } from "drizzle-orm";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { displayName } from "@/lib/wireframe/model";
import { parseUncRef } from "@/lib/unc-ref";
import { pendingAgentInputPayloadBytes } from "@/lib/pending-agent-input";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  members,
  projects,
  runtimes,
  tasks,
  taskStates,
  taskAttachments,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { agentInputCapability } from "@/server/engine/agent-input-capability";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { formatWireframeCommentsMessage } from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";

export const WIREFRAME_COMMENT_LIMITS = Object.freeze({
  comments: 32,
  bodyBytes: 4096,
  payloadBytes: 192 * 1024,
});

export interface WireframeCommentInput {
  elementId: string;
  offsetX: number;
  offsetY: number;
  body: string;
}

export interface SubmitWireframeCommentsInput {
  projectId: string;
  taskId: string;
  ref: string;
  commandId: string;
  comments: readonly WireframeCommentInput[];
  feedback?: string;
  userId: string;
}

export class WireframeCommentsError extends Error {
  constructor(
    readonly kind: "unavailable" | "conflict" | "invalid" | "no_agent" | "closed" | "terminal",
    message: string,
  ) {
    super(message);
    this.name = "WireframeCommentsError";
  }
}

function invalid(message: string): never {
  throw new WireframeCommentsError("invalid", message);
}

function validateInput(input: SubmitWireframeCommentsInput): void {
  const count = input.comments.length + Number(input.feedback !== undefined);
  if (count < 1 || count > WIREFRAME_COMMENT_LIMITS.comments) {
    invalid("Wireframe batches must contain 1 to 32 comments");
  }
  if (
    input.feedback !== undefined &&
    (!input.feedback.trim() ||
      Buffer.byteLength(input.feedback, "utf8") > WIREFRAME_COMMENT_LIMITS.bodyBytes)
  ) {
    invalid("Feedback must contain 1 to 4096 UTF-8 bytes");
  }
  for (const comment of input.comments) {
    if (comment.elementId.length < 1 || comment.elementId.length > 100) {
      invalid("Wireframe comment element IDs must contain 1 to 100 characters");
    }
    if (!Number.isSafeInteger(comment.offsetX) || !Number.isSafeInteger(comment.offsetY)) {
      invalid("Wireframe comment offsets must be integers");
    }
    const bodyBytes = Buffer.byteLength(comment.body, "utf8");
    if (bodyBytes < 1 || bodyBytes > WIREFRAME_COMMENT_LIMITS.bodyBytes) {
      invalid("Each wireframe comment body must contain 1 to 4096 UTF-8 bytes");
    }
  }
}

function requestHash(input: SubmitWireframeCommentsInput): string {
  return hashTaskStatePayload({
    projectId: input.projectId,
    taskId: input.taskId,
    ref: input.ref,
    comments: input.comments,
    ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
  });
}

async function lockTaskAccess(tx: Tx, input: SubmitWireframeCommentsInput) {
  const [owner] = await tx
    .select({
      task: tasks,
      phase: taskStates.phase,
      projectSlug: projects.slug,
      memberId: members.id,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1)
    .for(TASK_ROW_LOCK, { of: tasks });
  if (!owner) throw new WireframeCommentsError("unavailable", "Task not found");
  const [membership] = await tx
    .select({ id: members.id })
    .from(members)
    .where(eq(members.id, owner.memberId))
    .limit(1)
    .for("share");
  if (!membership) throw new WireframeCommentsError("unavailable", "Task not found");
  return owner;
}

async function lockPrimaryAgent(tx: Tx, taskId: string, manager: boolean) {
  const [agent] = await tx
    .select()
    .from(agents)
    .where(
      manager
        ? eq(agents.taskId, taskId)
        : and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")),
    )
    .orderBy(asc(agents.id))
    .limit(1)
    .for("update");
  if (!agent) {
    throw new WireframeCommentsError(
      "no_agent",
      "This task has no primary agent to send wireframe comments to",
    );
  }
  const [runtime] = agent.runtimeId
    ? await tx.select().from(runtimes).where(eq(runtimes.id, agent.runtimeId)).limit(1)
    : [];
  if (agentInputCapability(agent, runtime ?? null).capability === "drop") {
    throw new WireframeCommentsError(
      "terminal",
      "This task's primary agent cannot receive wireframe comments",
    );
  }
  return agent;
}

async function resolveCommentTarget(
  tx: Tx,
  input: SubmitWireframeCommentsInput,
  projectSlug: string,
) {
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind !== "wireframeRevision" || parsed.projectSlug !== projectSlug) {
    throw new WireframeCommentsError(
      "unavailable",
      "Wireframe comments require an exact revision attached to this task",
    );
  }
  const [target] = await tx
    .select({
      wireframeId: wireframes.id,
      revisionId: wireframeRevisions.id,
      canonicalJson: wireframeRevisions.canonicalJson,
    })
    .from(wireframes)
    .innerJoin(
      wireframeRevisions,
      and(
        eq(wireframeRevisions.wireframeId, wireframes.id),
        eq(wireframeRevisions.version, parsed.revision),
      ),
    )
    .innerJoin(
      taskAttachments,
      and(
        eq(taskAttachments.taskProjectId, wireframes.projectId),
        eq(taskAttachments.taskId, input.taskId),
        eq(taskAttachments.wireframeId, wireframes.id),
        wireframeParticipationSql(),
      ),
    )
    .where(
      and(eq(wireframes.projectId, input.projectId), eq(wireframes.seq, parsed.wireframeSequence)),
    )
    .limit(1);
  if (!target) {
    throw new WireframeCommentsError(
      "unavailable",
      "Wireframe comments require an exact revision attached to this task",
    );
  }
  const document = wireframeDocumentSchema.parse(JSON.parse(target.canonicalJson) as object);
  const elements = new Map(document.elements.map((element) => [element.id, element]));
  const comments = input.comments.map((comment) => {
    const element = elements.get(comment.elementId);
    if (!element) invalid(`Wireframe element ${comment.elementId} does not exist in this revision`);
    if (
      comment.offsetX < 0 ||
      comment.offsetY < 0 ||
      comment.offsetX >= element.w ||
      comment.offsetY >= element.h
    ) {
      invalid(`Wireframe comment offset is outside element ${comment.elementId}`);
    }
    return { ...comment, elementName: displayName(element) };
  });
  const payload = formatWireframeCommentsMessage({
    ref: input.ref,
    comments,
    feedback: input.feedback,
  });
  if (pendingAgentInputPayloadBytes(payload) > WIREFRAME_COMMENT_LIMITS.payloadBytes) {
    invalid("Formatted wireframe comments exceed 192 KiB");
  }
  return {
    ...target,
    payload,
    comments: comments.map((c) => ({
      elementId: c.elementId,
      elementName: c.elementName,
      body: c.body,
    })),
  };
}

export async function submitWireframeComments(
  db: AppDb,
  input: SubmitWireframeCommentsInput,
): Promise<{ ok: true; eventId: string; replayed: boolean }> {
  validateInput(input);
  const hash = requestHash(input);
  const bodies = [
    ...input.comments.map((comment) => comment.body),
    ...(input.feedback === undefined ? [] : [input.feedback]),
  ];
  const markdown = bodies.join("\n\n");
  // Assigned per transaction attempt: only the committed one publishes.
  let attachments = emptyHumanTextAttachments();
  const boundary = productionTaskEntityMutationBoundary(db);
  const settled = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      attachments = emptyHumanTextAttachments();
      const dedupeKey = `wireframe-comments:${input.commandId}`;
      const [replayHint] = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
        .limit(1);
      if (!replayHint)
        await prepareHumanTextReferencesInTransaction(tx, {
          userId: input.userId,
          taskId: input.taskId,
          markdown,
        });
      const owner = await lockTaskAccess(tx, input);
      return boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
        const value = await (async () => {
          const [existing] = await tx
            .select()
            .from(events)
            .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
            .limit(1);
          if (existing) {
            if (
              existing.payload.type !== "UserWireframeComments" ||
              existing.payload.userId !== input.userId ||
              existing.payload.commandId !== input.commandId ||
              existing.payload.requestHash !== hash
            ) {
              throw new WireframeCommentsError(
                "conflict",
                "Wireframe comment command was already used with different arguments",
              );
            }
            return { event: existing, replayed: true as const };
          }
          if (owner.phase === "closed") {
            throw new WireframeCommentsError(
              "closed",
              "Closed tasks cannot receive wireframe comments",
            );
          }
          const agent = await lockPrimaryAgent(tx, input.taskId, isManagerKind(owner.task));
          const target = await resolveCommentTarget(tx, input, owner.projectSlug);
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            {
              userId: input.userId,
              taskId: input.taskId,
              markdown,
            },
            { deferNotices: true },
          );
          const inserted = await insertTaskEventRowIfAbsent(tx, {
            taskId: input.taskId,
            agentId: null,
            eventType: "UserWireframeComments",
            source: "user",
            dedupeKey,
            payload: {
              type: "UserWireframeComments",
              userId: input.userId,
              commandId: input.commandId,
              requestHash: hash,
              wireframeRef: input.ref,
              commentCount: input.comments.length,
              comments: target.comments,
              ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
            },
          });
          if (!inserted.inserted) {
            throw new WireframeCommentsError(
              "conflict",
              "Wireframe comment command could not be recorded",
            );
          }
          await recordHumanTaskAction(tx, {
            taskId: input.taskId,
            userId: input.userId,
            mentionSource: { markdown: bodies },
          });
          const eventId = inserted.row.id;
          const notificationId = `wireframe-comments:${eventId}`;
          const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
            tx,
            attachments,
            { targetAgentId: agent.id, text: target.payload },
          );
          const queued = await insertPendingAgentInput(
            tx,
            {
              id: notificationId,
              taskId: input.taskId,
              targetAgentId: agent.id,
              payload: target.payload,
              coveredAttachmentNotices,
              kind: "wireframe_comments",
              refId: target.revisionId,
              triggeringEventId: eventId,
              notificationId,
            },
            { coveredByEventId: eventId },
          );
          if (!queued.row) {
            throw new WireframeCommentsError(
              "conflict",
              "Wireframe comment input could not be reserved",
            );
          }
          return {
            event: inserted.row,
            agentId: agent.id,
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
  await requestPendingInputDrain(db, committed.agentId, { kind: "dispatch" });
  return { ok: true, eventId: committed.event.id, replayed: false };
}
