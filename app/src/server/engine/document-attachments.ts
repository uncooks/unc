import {
  activeDocumentTaskAttachmentSql,
  type DocumentTaskAttachmentRow,
  asDocumentTaskAttachment,
} from "@/server/db/task-attachment-rows";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import {
  lockGoalChildParentRows,
  lockRootCollabBeforeGoalPrefix,
} from "@/server/engine/goal-child-locks";
import {
  assertDocumentAuthority,
  loadExactDocumentSnapshotById,
  type ExactDocumentSnapshot,
} from "@/server/engine/document-snapshots";
import {
  lockDocumentGoalContext,
  lockDocumentMemberProjects,
  resolveDocumentGoalContext,
  resolveDocumentGoalContextFromTask,
  revalidateDocumentGoalContext,
  type DocumentGoalContext,
  loadGoalDocumentTip,
} from "@/server/engine/goal-document-staging";
import {
  resolveEffectiveDocumentAttachment,
  resolveEffectiveDocumentAttachments,
  type EffectiveDocumentAttachment,
} from "@/server/engine/document-effective-attachments";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { assertNormalWorkProjectAuthorityHeld } from "@/server/db/normal-work-authority";
import { hasTaskCreationPublication } from "@/server/task-state/creation-publication";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { projectRepoSelection } from "@/server/engine/repo";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, ilike, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { taskWritableByHumanSql } from "@/server/db/task-visibility";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { containsPattern, mentionTitleTier } from "@/server/db/text-search";
import {
  agents,
  documentBindings,
  documentKinds,
  documentRevisions,
  documents,
  members,
  pendingAgentInputs,
  projects,
  taskAttachments,
  taskStates,
  tasks,
  type CoveredAttachmentNotice,
  type FrozenDocumentManifestEntry,
  type TaskDocumentAgentAccess,
  type TaskDocumentAttachmentRole,
} from "@/server/db/schema";
import { deliverOrQueueToAgent, McpToolError, type DeliveryResult } from "@/server/engine/delivery";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import { formatDocumentRef, formatDocumentRevisionRef, parseUncRef } from "@/lib/unc-ref";
import { extractDirectHumanDocumentRefs } from "@/lib/document-ref-ingress";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { EmittedSystemInputs, insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { freezeDocumentRevisionManifestForAgent } from "@/server/engine/document-manifest";
import { publishDocumentTaskChanges } from "@/server/engine/document-task-publication";
import { MemoryReadScopeError, resolveMemoryReadProject } from "@/server/engine/memory/read-scope";
import type { DocumentAccessRequestJson } from "@/server/db/json-types";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface HumanDocumentAttachmentActor {
  userId: string;
  /** Owning project of the target document. The host project comes from taskId. */
  projectId: string;
}

export interface DocumentAttachmentNoticeTrigger {
  /** Initial attachment owners publish in the shared creation snapshot; notice delivery remains independent. */
  publicationOwner?: "creation";
  notificationId: string;
  taskId: string;
  attachmentId: string;
  documentProjectId: string;
  documentId: string;
  operation: DocumentAttachmentOperation;
  previousRevisionRef: string | null;
  nextRevisionRef: string | null;
}

/** `access` changes role/agent access of an active attachment and keeps its consumed revision. */
export type DocumentAttachmentOperation = "grant" | "advance" | "revoke" | "access";

export interface DocumentAttachmentAccess {
  role: TaskDocumentAttachmentRole;
  agentAccess: TaskDocumentAgentAccess;
}

export interface DocumentAttachmentMutationResult {
  attachment: DocumentTaskAttachmentRow;
  changed: boolean;
  notice: DocumentAttachmentNoticeTrigger | null;
}

interface ScheduledDocumentAttachmentNotice {
  taskId: string;
  targetAgentId: number;
  executionGeneration: number;
  notificationId: string;
  payload: string;
}

export interface DocumentAttachmentNoticeCoordinatorTarget {
  agentId: number;
  executionGeneration: number;
}

export interface AuthorizedDocumentReadTarget {
  document: typeof documents.$inferSelect & {
    title: string;
    kind: string;
    version: number;
    currentRevisionId: string;
  };
  project: typeof projects.$inferSelect;
  attachment: DocumentTaskAttachmentRow | null;
  effectiveAttachment: EffectiveDocumentAttachment | null;
  effectiveAccess: TaskDocumentAgentAccess | null;
  requestedVersion: number | null;
}

interface LockedAttachmentOwners {
  task: typeof tasks.$inferSelect;
  hostProject: typeof projects.$inferSelect;
  document: typeof documents.$inferSelect & {
    title: string;
    kind: string;
    version: number;
    currentRevisionId: string;
  };
  documentProject: typeof projects.$inferSelect;
}

export function requireLiveDocument(
  row: typeof documents.$inferSelect,
): asserts row is typeof documents.$inferSelect & {
  title: string;
  kind: string;
  version: number;
  currentRevisionId: string;
} {
  if (
    row.state !== "live" ||
    row.title === null ||
    row.kind === null ||
    row.version === null ||
    row.currentRevisionId === null
  ) {
    throw new McpToolError("document not found");
  }
}

/**
 * Actor account/member/project authority precedes the host task and target document.
 * Recheck the discovered host project under its task lock.
 */
async function lockHumanAttachmentOwners(
  tx: Tx,
  actor: HumanDocumentAttachmentActor,
  input: { taskId: string; documentId: string },
): Promise<LockedAttachmentOwners> {
  const [observed] = await tx
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      kind: tasks.kind,
      relatedTaskId: tasks.relatedTaskId,
      goalTaskId: tasks.goalTaskId,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, actor.userId)),
    )
    .where(and(eq(tasks.id, input.taskId), taskWritableByHumanSql(actor.userId)));
  if (!observed) throw new McpToolError("attachment task not found");
  const observedGoal = await resolveDocumentGoalContextFromTask(tx, observed);
  await lockDocumentMemberProjects(
    tx,
    [observed.projectId, actor.projectId],
    actor.userId,
    "attachment task not found",
    observed.projectId === actor.projectId ? [observed.accountId] : undefined,
  );
  if (observedGoal && observedGoal.goalTaskId !== input.taskId) {
    if (observed.kind === "collab") await lockRootCollabBeforeGoalPrefix(tx, input.taskId);
    await lockGoalChildParentRows(tx, { goalTaskId: observedGoal.goalTaskId, goalieAgentId: null });
  }
  const [taskOwner] = await tx
    .select({ task: tasks, project: projectRepoSelection(), memberId: members.id })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, actor.userId)),
    )
    .where(and(eq(tasks.id, input.taskId), taskWritableByHumanSql(actor.userId)))
    .limit(1)
    .for(TASK_ROW_LOCK, { of: tasks });
  if (!taskOwner) throw new McpToolError("attachment task not found");
  if (taskOwner.task.projectId !== observed.projectId)
    throw new McpToolError("attachment task changed; retry");
  const currentGoal = await resolveDocumentGoalContextFromTask(tx, taskOwner.task);
  if (observedGoal?.goalTaskId !== currentGoal?.goalTaskId)
    throw new McpToolError("goal ownership changed; retry");

  const [documentOwner] = await tx
    .select({ document: documents, project: projectRepoSelection(), memberId: members.id })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, actor.userId)),
    )
    .where(and(eq(documents.id, input.documentId), eq(documents.projectId, actor.projectId)))
    .limit(1)
    .for("update", { of: documents });
  if (!documentOwner) throw new McpToolError("document not found");
  requireLiveDocument(documentOwner.document);
  if (taskOwner.project.accountId !== documentOwner.project.accountId) {
    throw new McpToolError("document and task must belong to the same account");
  }

  // Kinds have project-local meaning. Recheck the target project's vocabulary
  // instead of interpreting a cross-project document through the host project.
  const [kind] = await tx
    .select({ name: documentKinds.name })
    .from(documentKinds)
    .where(
      and(
        eq(documentKinds.projectId, documentOwner.document.projectId),
        eq(documentKinds.name, documentOwner.document.kind),
      ),
    )
    .limit(1);
  if (!kind) throw new McpToolError("document kind is unavailable in its owning project");

  return {
    task: taskOwner.task,
    hostProject: taskOwner.project,
    document: documentOwner.document,
    documentProject: documentOwner.project,
  };
}

async function exactRevision(
  tx: Tx,
  owner: LockedAttachmentOwners,
  revisionId: string,
): Promise<{ id: string; version: number; ref: string }> {
  const [revision] = await tx
    .select({ id: documentRevisions.id, version: documentRevisions.version })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.projectId, owner.document.projectId),
        eq(documentRevisions.documentId, owner.document.id),
        eq(documentRevisions.id, revisionId),
      ),
    )
    .limit(1);
  if (!revision) throw new McpToolError("document revision not found");
  return {
    ...revision,
    ref: formatDocumentRevisionRef(
      owner.documentProject.slug,
      owner.document.seq,
      revision.version,
    ),
  };
}

async function recordAttachmentChange(
  tx: Tx,
  input: {
    taskId: string;
    attachmentId: string;
    documentId: string;
    documentProjectId: string;
    operation: DocumentAttachmentOperation;
    previousRevisionRef: string | null;
    nextRevisionRef: string | null;
    actor: { kind: "user" | "agent"; id: string | number };
    source: string;
    access?: { previous: DocumentAttachmentAccess; next: DocumentAttachmentAccess };
    providerSynchronization?: "deferred";
  },
): Promise<DocumentAttachmentNoticeTrigger> {
  // The attaching task can become or stop being the document's Canvas
  // destination. A plain insert, safe under the rows this writer holds. Only a
  // grant or revoke changes which tasks are candidates, so only they can move
  // the desired access set.
  if (input.providerSynchronization !== "deferred" || input.operation === "revoke")
    await requestCanvasSync(tx, [
      {
        projectId: input.documentProjectId,
        documentId: input.documentId,
        access: input.operation === "grant" || input.operation === "revoke",
      },
    ]);
  const endpoint = `${input.previousRevisionRef ?? "null"}->${input.nextRevisionRef ?? "null"}`;
  // Access changes can repeat the same endpoints (read -> edit -> read), so
  // each one is its own fact.
  const change = input.operation === "access" ? `:${ulid()}` : "";
  const dedupeKey = `task-document-attachment:${input.attachmentId}:${input.operation}:${endpoint}${change}`;
  const event = await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: input.actor.kind === "agent" ? Number(input.actor.id) : null,
    eventType: "TaskDocumentAttachmentChanged",
    source: input.actor.kind === "agent" ? "agent" : "user",
    dedupeKey,
    payload: {
      type: "TaskDocumentAttachmentChanged",
      operation: input.operation,
      attachmentId: input.attachmentId,
      documentId: input.documentId,
      previousRevisionRef: input.previousRevisionRef,
      nextRevisionRef: input.nextRevisionRef,
      ...(input.access
        ? { previousAccess: input.access.previous, nextAccess: input.access.next }
        : {}),
      actor: input.actor,
      source: input.source,
    },
  });
  if (!event.inserted) throw new McpToolError("document attachment event replay conflict");
  return {
    ...(hasTaskCreationPublication(tx, input.taskId)
      ? { publicationOwner: "creation" as const }
      : {}),
    notificationId: `document-attachment:${event.row.id}`,
    taskId: input.taskId,
    attachmentId: input.attachmentId,
    documentProjectId: input.documentProjectId,
    documentId: input.documentId,
    operation: input.operation,
    previousRevisionRef: input.previousRevisionRef,
    nextRevisionRef: input.nextRevisionRef,
  };
}

export function documentAttachmentNoticePayload(
  trigger: DocumentAttachmentNoticeTrigger,
  manifest: readonly [FrozenDocumentManifestEntry],
): string {
  const [entry] = manifest;
  const file = `[file](file://${entry.relativePath})`;
  if (trigger.operation === "grant") {
    return `[document attached] \`${entry.ref}\`: ${file}`;
  }
  const parsed = parseUncRef(entry.ref);
  if (parsed?.kind !== "documentRevision") {
    throw new Error("Cannot render document notice: invalid exact revision ref");
  }
  return `[document updated] \`${formatDocumentRef(parsed.projectSlug, parsed.documentSequence)}\` is now \`${entry.ref}\`: ${file}`;
}

/** Only grant and advance hand the coordinator a new exact revision. */
function notifiesCoordinator(
  trigger: DocumentAttachmentNoticeTrigger,
): trigger is DocumentAttachmentNoticeTrigger & { nextRevisionRef: string } {
  return (
    (trigger.operation === "grant" || trigger.operation === "advance") &&
    trigger.nextRevisionRef !== null
  );
}

interface DocumentAttachmentNoticeSource {
  trigger: DocumentAttachmentNoticeTrigger & { nextRevisionRef: string };
  revisionId: string;
}

function reserveDocumentAttachmentNotice(
  tx: Tx,
  trigger: DocumentAttachmentNoticeTrigger,
  revisionId: string,
  emitted: EmittedSystemInputs,
  exactTarget?: DocumentAttachmentNoticeCoordinatorTarget,
): Promise<ScheduledDocumentAttachmentNotice | null> {
  if (!notifiesCoordinator(trigger)) return Promise.resolve(null);
  return reserveDocumentAttachmentNoticeGroup(tx, [{ trigger, revisionId }], emitted, exactTarget);
}

/** The coordinator a notice for `taskId` goes to, or `null` when none is owed one. */
async function noticeCoordinator(
  tx: Tx,
  taskId: string,
  exactTarget?: DocumentAttachmentNoticeCoordinatorTarget,
) {
  const [coordinatorRow] = await tx
    .select({ agent: agents })
    .from(agents)
    .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .where(
      and(
        eq(agents.taskId, taskId),
        eq(agents.wireName, "coordinator"),
        exactTarget === undefined
          ? inArray(taskStates.phase, ["plan", "execute", "assess"])
          : eq(agents.id, exactTarget.agentId),
      ),
    )
    .limit(1);
  return coordinatorRow?.agent ?? null;
}

/**
 * One coordinator input for every notice of one task in one producer call. The
 * first trigger names the row; each source contributes one manifest entry and
 * one payload line.
 */
async function reserveDocumentAttachmentNoticeGroup(
  tx: Tx,
  sources: readonly [DocumentAttachmentNoticeSource, ...DocumentAttachmentNoticeSource[]],
  emitted: EmittedSystemInputs,
  exactTarget?: DocumentAttachmentNoticeCoordinatorTarget,
): Promise<ScheduledDocumentAttachmentNotice | null> {
  const [{ trigger: head }] = sources;
  if (sources.some(({ trigger }) => trigger.taskId !== head.taskId)) {
    throw new Error("Cannot reserve document notice: batch spans tasks");
  }
  const sourceEventId = head.notificationId.slice("document-attachment:".length);
  if (sourceEventId.length === 0) {
    throw new Error("Cannot reserve document notice: source event identity is missing");
  }
  const coordinator = await noticeCoordinator(tx, head.taskId, exactTarget);
  if (!coordinator) return null;
  const executionGeneration = exactTarget?.executionGeneration ?? coordinator.executionGeneration;

  const documentManifest: FrozenDocumentManifestEntry[] = [];
  const lines: string[] = [];
  for (const { trigger, revisionId } of sources) {
    const entry = await freezeDocumentRevisionManifestForAgent(tx, {
      taskId: trigger.taskId,
      agentId: coordinator.id,
      agentWireName: coordinator.wireName,
      documentProjectId: trigger.documentProjectId,
      documentId: trigger.documentId,
      revisionId,
      ref: trigger.nextRevisionRef,
    });
    documentManifest.push(...entry);
    lines.push(documentAttachmentNoticePayload(trigger, entry));
  }
  const payload = lines.join("\n");
  const queued = await insertPendingAgentInput(
    tx,
    {
      id: head.notificationId,
      taskId: head.taskId,
      targetAgentId: coordinator.id,
      payload,
      kind: "document_attachment_notice",
      refId: head.attachmentId,
      triggeringEventId: sourceEventId,
      notificationId: head.notificationId,
      documentManifest,
    },
    { emit: { kind: "document_attachment_notice" } },
    { ignoreConflict: true },
  );
  emitted.add(queued.event);
  if (!queued.row) {
    const [existing] = await tx
      .select({
        taskId: pendingAgentInputs.taskId,
        targetAgentId: pendingAgentInputs.targetAgentId,
        payload: pendingAgentInputs.payload,
        triggeringEventId: pendingAgentInputs.triggeringEventId,
        notificationId: pendingAgentInputs.notificationId,
        documentManifest: pendingAgentInputs.documentManifest,
      })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, head.notificationId))
      .limit(1);
    if (
      !existing ||
      existing.taskId !== head.taskId ||
      existing.targetAgentId !== coordinator.id ||
      existing.payload !== payload ||
      existing.triggeringEventId !== sourceEventId ||
      existing.notificationId !== head.notificationId ||
      !isDeepStrictEqual(existing.documentManifest, documentManifest)
    ) {
      throw new Error("Document attachment notice reservation does not match replay");
    }
  }
  return {
    taskId: head.taskId,
    targetAgentId: coordinator.id,
    executionGeneration,
    notificationId: head.notificationId,
    payload,
  };
}

async function revisionIdForDocumentAttachmentNotice(
  tx: Tx,
  trigger: DocumentAttachmentNoticeTrigger,
): Promise<string> {
  const parsed = trigger.nextRevisionRef === null ? null : parseUncRef(trigger.nextRevisionRef);
  if (parsed?.kind !== "documentRevision") {
    throw new Error("Cannot reserve document notice: exact revision ref is missing");
  }
  const [revision] = await tx
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, documentRevisions.projectId),
        eq(documents.id, documentRevisions.documentId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(documentRevisions.projectId, trigger.documentProjectId),
        eq(documentRevisions.documentId, trigger.documentId),
        eq(documentRevisions.version, parsed.revision),
        eq(documents.seq, parsed.documentSequence),
        eq(projects.slug, parsed.projectSlug),
      ),
    )
    .limit(1);
  if (!revision) throw new Error("Cannot reserve document notice: exact revision is missing");
  return revision.id;
}

/** Reserve exact coordinator notice rows inside the attachment producer transaction. */
export async function reserveDocumentAttachmentNoticesInTransaction(
  tx: Tx,
  triggers: readonly DocumentAttachmentNoticeTrigger[],
  /** Drain after the caller's transaction commits: the notice is prose a reader owes. */
  emitted: EmittedSystemInputs,
  exactTarget?: DocumentAttachmentNoticeCoordinatorTarget,
): Promise<void> {
  const byTask = new Map<string, DocumentAttachmentNoticeSource[]>();
  for (const trigger of triggers) {
    if (!notifiesCoordinator(trigger)) continue;
    const revisionId = await revisionIdForDocumentAttachmentNotice(tx, trigger);
    const group = byTask.get(trigger.taskId);
    if (group) group.push({ trigger, revisionId });
    else byTask.set(trigger.taskId, [{ trigger, revisionId }]);
  }
  for (const [first, ...rest] of byTask.values()) {
    if (first)
      await reserveDocumentAttachmentNoticeGroup(tx, [first, ...rest], emitted, exactTarget);
  }
}

/** The coordinator-bound input a producer writes with the attachment, if any. */
export interface DocumentAttachmentNoticeCitations {
  /** The human's own text, as document ingress parsed it. */
  authoredText: string;
  /**
   * The input this write queues: its recipient and the authored text exactly
   * as that input carries it, before any send-time decoration.
   */
  delivered?: { targetAgentId: number; text: string };
}

/** Readable canonical entity citations: Markdown candidates outside code, quotes and fences. */
function readableDocumentCitations(text: string) {
  return extractDirectHumanDocumentRefs({
    kind: "direct_human_message",
    normalizedText: text,
    urlPolicy: null,
  });
}

/**
 * Whether a readable citation in the delivered input names exactly the
 * revision `trigger` attached. A bare ref reads the current revision, so it
 * names the attached one only while that is current and neither a live
 * provider binding nor a goal's staged tip stands between the ref and the
 * stored revision.
 */
async function citedByDeliveredInput(
  tx: Tx,
  trigger: DocumentAttachmentNoticeTrigger & { nextRevisionRef: string },
  citations: ReturnType<typeof readableDocumentCitations>,
): Promise<boolean> {
  const attached = parseUncRef(trigger.nextRevisionRef);
  if (attached?.kind !== "documentRevision") return false;
  const same = citations.filter(
    (citation) =>
      citation.projectSlug === attached.projectSlug &&
      citation.documentSequence === attached.documentSequence,
  );
  if (same.some((citation) => citation.revision === attached.revision)) return true;
  if (!same.some((citation) => citation.revision === null)) return false;
  const [binding] = await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(
      and(eq(documentBindings.documentId, trigger.documentId), eq(documentBindings.state, "live")),
    )
    .limit(1);
  if (binding) return false;
  // A goal's staged tip shadows the published revision for a bare read.
  const goal = await resolveDocumentGoalContext(tx, trigger.taskId);
  if (goal && (await loadGoalDocumentTip(tx, goal, trigger.documentId))) return false;
  const [current] = await tx
    .select({ version: documentRevisions.version })
    .from(documents)
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.projectId, documents.projectId),
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.id, documents.currentRevisionId),
      ),
    )
    .where(
      and(eq(documents.projectId, trigger.documentProjectId), eq(documents.id, trigger.documentId)),
    )
    .limit(1);
  return current?.version === attached.revision;
}

/**
 * Reserve attachment notices except those the coordinator-bound input of the
 * same write already hands over: a readable citation of the exact attached
 * revision, present in both the human's text and the delivered input.
 * Returns the withheld notices for the input row to carry.
 */
export async function reserveUncitedDocumentAttachmentNoticesInTransaction(
  tx: Tx,
  triggers: readonly DocumentAttachmentNoticeTrigger[],
  emitted: EmittedSystemInputs,
  citations: DocumentAttachmentNoticeCitations,
  exactTarget?: DocumentAttachmentNoticeCoordinatorTarget,
): Promise<CoveredAttachmentNotice[]> {
  const notifying = triggers.filter(notifiesCoordinator);
  const delivered = citations.delivered;
  if (notifying.length === 0 || delivered === undefined) {
    await reserveDocumentAttachmentNoticesInTransaction(tx, triggers, emitted, exactTarget);
    return [];
  }
  const delivering = new Set(readableDocumentCitations(delivered.text).map(({ value }) => value));
  const readable = readableDocumentCitations(citations.authoredText).filter(({ value }) =>
    delivering.has(value),
  );
  const covered: CoveredAttachmentNotice[] = [];
  const coveredIds = new Set<string>();
  if (readable.length > 0) {
    const coordinators = new Map<string, number | null>();
    for (const trigger of notifying) {
      if (!coordinators.has(trigger.taskId))
        coordinators.set(
          trigger.taskId,
          (await noticeCoordinator(tx, trigger.taskId, exactTarget))?.id ?? null,
        );
      if (coordinators.get(trigger.taskId) !== delivered.targetAgentId) continue;
      if (!(await citedByDeliveredInput(tx, trigger, readable))) continue;
      covered.push({
        trigger,
        revisionId: await revisionIdForDocumentAttachmentNotice(tx, trigger),
      });
      coveredIds.add(trigger.notificationId);
    }
  }
  await reserveDocumentAttachmentNoticesInTransaction(
    tx,
    triggers.filter((trigger) => !coveredIds.has(trigger.notificationId)),
    emitted,
    exactTarget,
  );
  return covered;
}

/**
 * The notice a covered source still owes, rebuilt from its attachment and
 * revision identity under the current project slug; `null` once the
 * attachment no longer holds that revision.
 */
async function liveCoveredAttachmentNoticeTrigger(
  tx: Tx,
  { trigger, revisionId }: CoveredAttachmentNotice,
): Promise<DocumentAttachmentNoticeTrigger | null> {
  const [live] = await tx
    .select({
      projectSlug: projects.slug,
      sequence: documents.seq,
      version: documentRevisions.version,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.id, taskAttachments.documentId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.projectId, documents.projectId),
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.id, revisionId),
      ),
    )
    .where(
      and(
        eq(taskAttachments.id, trigger.attachmentId),
        eq(taskAttachments.taskId, trigger.taskId),
        eq(taskAttachments.consumedRevisionId, revisionId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1);
  return live
    ? {
        ...trigger,
        nextRevisionRef: formatDocumentRevisionRef(live.projectSlug, live.sequence, live.version),
      }
    : null;
}

/** The covered sources of a withdrawn input that still owe their notice. */
export async function liveCoveredAttachmentNoticeTriggers(
  tx: Tx,
  covered: readonly CoveredAttachmentNotice[] | null | undefined,
): Promise<DocumentAttachmentNoticeTrigger[]> {
  const live: DocumentAttachmentNoticeTrigger[] = [];
  for (const each of covered ?? []) {
    const trigger = await liveCoveredAttachmentNoticeTrigger(tx, each);
    if (trigger) live.push(trigger);
  }
  return live;
}

/**
 * Reserve the notices an input stood in for, once that input leaves the queue
 * unsent. A notice whose attachment no longer holds its revision, or that
 * cannot be reserved, is retired without failing the caller's removal.
 */
export async function restoreCoveredAttachmentNoticesInTransaction(
  tx: Tx,
  covered: readonly CoveredAttachmentNotice[] | null | undefined,
  emitted: EmittedSystemInputs,
): Promise<void> {
  const reserved: DocumentAttachmentNoticeTrigger[] = [];
  for (const source of covered ?? []) {
    const local = new EmittedSystemInputs();
    const restored = await bestEffortInSavepoint(
      tx,
      "covered attachment notice restore",
      async (sp) => {
        const trigger = await liveCoveredAttachmentNoticeTrigger(sp, source);
        if (!trigger) return null;
        await reserveDocumentAttachmentNoticesInTransaction(sp, [trigger], local);
        return trigger;
      },
      { isExpected: () => true },
    );
    if (!restored.ok || !restored.value) continue;
    emitted.addCommitted(local);
    reserved.push(restored.value);
  }
  if (reserved.length > 0)
    deferAfterCommit("covered attachment notice dispatch", (db) =>
      dispatchDocumentAttachmentNotices(db, reserved),
    );
}

async function dispatchDocumentAttachmentNotice(
  db: AppDb,
  scheduled: ScheduledDocumentAttachmentNotice | null,
): Promise<DeliveryResult | null> {
  if (scheduled === null) return null;
  const delivery = await deliverOrQueueToAgent(db, {
    taskId: scheduled.taskId,
    targetAgentId: scheduled.targetAgentId,
    payload: scheduled.payload,
    interruptAfterInput: false,
    kind: "document_attachment_notice",
    refId: scheduled.notificationId,
    notificationId: scheduled.notificationId,
    reservedNotificationId: scheduled.notificationId,
    expectedExecutionGeneration: scheduled.executionGeneration,
  });
  // The attachment itself stands. Only its notice is gone, so say so instead
  // of letting the caller treat it as handed over.
  if (delivery.outcome === "dropped") {
    console.warn(
      `[document-attachments] notice ${scheduled.notificationId} to agent ${String(scheduled.targetAgentId)} dropped: ${delivery.cause}`,
    );
  }
  return delivery;
}

/** Publish only attachment mutations not already owned by their creation transaction. */
export async function publishDocumentAttachmentTaskChanges(
  db: AppDb,
  triggers: readonly DocumentAttachmentNoticeTrigger[],
): Promise<void> {
  const taskIds = triggers
    .filter((trigger) => trigger.publicationOwner !== "creation")
    .map((trigger) => trigger.taskId);
  if (taskIds.length === 0) return;
  await publishDocumentTaskChanges(db, { taskIds, sources: ["task_attachments"] });
}

/** Attempt delivery of rows already reserved by an attachment producer transaction. */
export async function dispatchDocumentAttachmentNotices(
  db: AppDb,
  triggers: readonly DocumentAttachmentNoticeTrigger[],
): Promise<void> {
  await publishDocumentAttachmentTaskChanges(db, triggers);
  // A batched row carries its first trigger's notification id; the other
  // triggers of the batch match no row.
  const notificationIds = triggers
    .filter((trigger) => notifiesCoordinator(trigger))
    .map((trigger) => trigger.notificationId);
  if (notificationIds.length === 0) return;
  const rows = await db
    .select({
      taskId: pendingAgentInputs.taskId,
      targetAgentId: pendingAgentInputs.targetAgentId,
      executionGeneration: agents.executionGeneration,
      notificationId: pendingAgentInputs.notificationId,
      payload: pendingAgentInputs.payload,
    })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(inArray(pendingAgentInputs.notificationId, notificationIds));
  const byNotification = new Map(rows.map((row) => [row.notificationId, row]));
  for (const notificationId of new Set(notificationIds)) {
    const pending = byNotification.get(notificationId);
    if (!pending) continue;
    await dispatchDocumentAttachmentNotice(db, {
      taskId: pending.taskId,
      targetAgentId: pending.targetAgentId,
      executionGeneration: pending.executionGeneration,
      notificationId,
      payload: pending.payload,
    });
  }
}

export type DocumentAttachmentOrigin = "setup" | "independent";

/** Add provenance under the attachment owner locks without advancing or notifying. */
export async function recordDocumentAttachmentOriginInTransaction(
  tx: Tx,
  row: DocumentTaskAttachmentRow,
  origin: DocumentAttachmentOrigin,
): Promise<DocumentTaskAttachmentRow> {
  if (row[origin]) return row;
  const [updated] = await tx
    .update(taskAttachments)
    .set(origin === "setup" ? { setup: true } : { independent: true })
    .where(and(eq(taskAttachments.id, row.id), activeDocumentTaskAttachmentSql(taskAttachments)))
    .returning();
  if (!updated) throw new McpToolError("document attachment changed; retry");
  return asDocumentTaskAttachment(updated);
}

/** A repeated grant adds provenance without refreshing consumption or changing access. */
export async function grantDocumentAttachmentAsHumanInTransaction(
  tx: Tx,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    revisionId?: string;
    role: TaskDocumentAttachmentRole;
    agentAccess: TaskDocumentAgentAccess;
  },
  options: { providerSynchronization?: "deferred"; origin?: DocumentAttachmentOrigin } = {},
): Promise<DocumentAttachmentMutationResult> {
  const owner = await lockHumanAttachmentOwners(tx, actor, input);
  const revision = await exactRevision(
    tx,
    owner,
    input.revisionId ?? owner.document.currentRevisionId,
  );
  const [existing] = await tx
    .select()
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.taskProjectId, owner.task.projectId),
        eq(taskAttachments.taskId, owner.task.id),
        eq(taskAttachments.sourceProjectId, owner.document.projectId),
        eq(taskAttachments.documentId, owner.document.id),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1)
    .for("update");
  const origin = options.origin ?? "independent";
  if (existing) {
    const attachment = await recordDocumentAttachmentOriginInTransaction(
      tx,
      asDocumentTaskAttachment(existing),
      origin,
    );
    return { attachment, changed: false, notice: null };
  }

  await assertNormalWorkProjectAuthorityHeld(tx, owner.task.projectId);
  await assertNormalWorkProjectAuthorityHeld(tx, owner.document.projectId);

  const [attachment] = await tx
    .insert(taskAttachments)
    .values({
      id: ulid(),
      accountId: owner.hostProject.accountId,
      sourceProjectId: owner.document.projectId,
      kind: "document",
      [origin]: true,
      documentId: owner.document.id,
      taskProjectId: owner.task.projectId,
      taskId: owner.task.id,
      role: input.role,
      consumedRevisionId: revision.id,
      firstConsumedRevisionId: revision.id,
      agentAccess: input.agentAccess,
      grantedByUserId: actor.userId,
    })
    .returning();
  if (!attachment) throw new McpToolError("failed to attach document");
  const notice = await recordAttachmentChange(tx, {
    taskId: owner.task.id,
    attachmentId: attachment.id,
    documentId: owner.document.id,
    documentProjectId: owner.document.projectId,
    operation: "grant",
    previousRevisionRef: null,
    nextRevisionRef: revision.ref,
    actor: { kind: "user", id: actor.userId },
    source: "human_attachment",
    providerSynchronization: options.providerSynchronization,
  });
  return { attachment: asDocumentTaskAttachment(attachment), changed: true, notice };
}

/**
 * A collab coordinator's cited document granted to its child. The caller holds
 * the account/project prefix, the child's owners and the document row, and has
 * checked that the child has no effective attachment yet. The grantor slot is
 * the coordinator task's principal; the event names the coordinator agent.
 */
export async function insertParentAgentDocumentAttachmentInTransaction(
  tx: Tx,
  input: {
    accountId: string;
    task: { id: string; projectId: string };
    document: { id: string; projectId: string };
    revision: { id: string; ref: string };
    agentAccess: TaskDocumentAgentAccess;
    grantedByUserId: string;
    agentId: number;
    origin?: DocumentAttachmentOrigin;
  },
): Promise<DocumentAttachmentNoticeTrigger> {
  const [attachment] = await tx
    .insert(taskAttachments)
    .values({
      id: ulid(),
      accountId: input.accountId,
      sourceProjectId: input.document.projectId,
      kind: "document",
      [input.origin ?? "independent"]: true,
      documentId: input.document.id,
      taskProjectId: input.task.projectId,
      taskId: input.task.id,
      role: "reference",
      consumedRevisionId: input.revision.id,
      firstConsumedRevisionId: input.revision.id,
      agentAccess: input.agentAccess,
      grantedByUserId: input.grantedByUserId,
    })
    .returning();
  if (!attachment) throw new McpToolError("failed to attach document");
  return recordAttachmentChange(tx, {
    taskId: input.task.id,
    attachmentId: attachment.id,
    documentId: input.document.id,
    documentProjectId: input.document.projectId,
    operation: "grant",
    previousRevisionRef: null,
    nextRevisionRef: input.revision.ref,
    actor: { kind: "agent", id: input.agentId },
    source: "parent_agent_reference",
  });
}

/** Root-only discovery authorizes both owners before acquiring the account/project prefix. */
export async function prepareHumanDocumentAttachmentInTransaction(
  tx: Tx,
  actor: HumanDocumentAttachmentActor,
  input: { taskId: string; documentId: string },
): Promise<void> {
  const [host] = await tx
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, actor.userId)),
    )
    .where(and(eq(tasks.id, input.taskId), taskWritableByHumanSql(actor.userId)))
    .limit(1);
  const [document] = await tx
    .select({ projectId: documents.projectId, accountId: projects.accountId })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(documents.id, input.documentId),
        eq(documents.projectId, actor.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (!host || !document || host.accountId !== document.accountId)
    throw new McpToolError("document not found");
  const projectIds = [host.projectId, document.projectId];
  await lockDocumentMemberProjects(tx, projectIds, actor.userId, "attachment task not found");
}

export async function grantDocumentAttachmentAsHuman(
  db: AppDb,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    revisionId?: string;
    role: TaskDocumentAttachmentRole;
    agentAccess: TaskDocumentAgentAccess;
    scheduleCoordinatorNotice?: boolean;
  },
): Promise<DocumentAttachmentMutationResult> {
  const emitted = new EmittedSystemInputs();
  const committed = await db.transaction(async (tx) => {
    await prepareHumanDocumentAttachmentInTransaction(tx, actor, input);
    const result = await grantDocumentAttachmentAsHumanInTransaction(tx, actor, input);
    const scheduled =
      input.scheduleCoordinatorNotice && result.notice !== null
        ? await reserveDocumentAttachmentNotice(
            tx,
            result.notice,
            result.attachment.consumedRevisionId,
            emitted,
          )
        : null;
    await recordHumanTaskActionInEntityMutation(tx, { taskId: input.taskId, userId: actor.userId });
    return { result, scheduled };
  });
  if (committed.result.changed) {
    await publishDocumentTaskChanges(db, {
      taskIds: [committed.result.attachment.taskId],
      sources: ["task_attachments"],
    });
  }
  await emitted.publish(db);
  await dispatchDocumentAttachmentNotice(db, committed.scheduled);
  return committed.result;
}

/** Shared authenticated human ingress for browser and mapped provider grants. */
export function grantDocumentAttachmentFromAuthenticatedIngress(
  db: AppDb,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    revisionId: string;
    role: TaskDocumentAttachmentRole;
    agentAccess: TaskDocumentAgentAccess;
  },
): Promise<DocumentAttachmentMutationResult> {
  return grantDocumentAttachmentAsHuman(db, actor, {
    ...input,
    scheduleCoordinatorNotice: true,
  });
}

async function loadAttachmentRevisionRef(
  tx: Tx,
  owner: LockedAttachmentOwners,
  attachment: DocumentTaskAttachmentRow,
): Promise<string> {
  return (await exactRevision(tx, owner, attachment.consumedRevisionId)).ref;
}

/**
 * Revoke the active attachment under the caller's transaction. Takes the shared
 * attachment lock order (host task, then document). Returns null when no active
 * attachment exists and `missing` is "ignore".
 */
export async function revokeDocumentAttachmentAsHumanInTransaction(
  tx: Tx,
  actor: HumanDocumentAttachmentActor,
  input: { documentId: string; taskId: string; setupOnly?: boolean },
  missing: "throw" | "ignore" = "throw",
): Promise<DocumentAttachmentMutationResult | null> {
  const owner = await lockHumanAttachmentOwners(tx, actor, input);
  const [row] = await tx
    .select()
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.taskProjectId, owner.task.projectId),
        eq(taskAttachments.taskId, owner.task.id),
        eq(taskAttachments.sourceProjectId, owner.document.projectId),
        eq(taskAttachments.documentId, owner.document.id),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1)
    .for("update");
  if (!row) {
    if (missing === "ignore") return null;
    throw new McpToolError("document attachment not found");
  }
  const attachment = asDocumentTaskAttachment(row);
  if (input.setupOnly && !attachment.setup) return null;
  if (input.setupOnly && attachment.independent) {
    await tx
      .update(taskAttachments)
      .set({ setup: false })
      .where(
        and(
          eq(taskAttachments.id, attachment.id),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      );
    return null;
  }
  const previousRevisionRef = await loadAttachmentRevisionRef(tx, owner, attachment);
  const revokedAt = new Date();
  const [revoked] = await tx
    .update(taskAttachments)
    .set({
      revokedAt,
      setup: false,
      independent: false,
      revokedByUserId: actor.userId,
      revokedByAgentId: null,
      updatedAt: revokedAt,
    })
    .where(
      and(
        eq(taskAttachments.id, attachment.id),
        eq(taskAttachments.consumedRevisionId, attachment.consumedRevisionId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .returning();
  if (!revoked) throw new McpToolError("document attachment changed; retry");
  await armTaskDataRetention(tx, owner.task.id);
  const notice = await recordAttachmentChange(tx, {
    taskId: owner.task.id,
    attachmentId: attachment.id,
    documentId: owner.document.id,
    documentProjectId: owner.document.projectId,
    operation: "revoke",
    previousRevisionRef,
    nextRevisionRef: null,
    actor: { kind: "user", id: actor.userId },
    source: "human_attachment",
  });
  return { attachment: asDocumentTaskAttachment(revoked), changed: true, notice };
}

export async function revokeDocumentAttachmentAsHuman(
  db: AppDb,
  actor: HumanDocumentAttachmentActor,
  input: { documentId: string; taskId: string },
): Promise<DocumentAttachmentMutationResult> {
  const committed = await db.transaction(async (tx) => {
    const revoked = await revokeDocumentAttachmentAsHumanInTransaction(tx, actor, input);
    if (!revoked) throw new McpToolError("document attachment not found");
    await recordHumanTaskActionInEntityMutation(tx, { taskId: input.taskId, userId: actor.userId });
    return revoked;
  });
  await publishDocumentTaskChanges(db, {
    taskIds: [committed.attachment.taskId],
    sources: ["task_attachments"],
  });
  return committed;
}

/**
 * Change role and agent access of the active attachment. The consumed revision
 * stays frozen; only grant and advance move it. Same locks and authority as a grant.
 */
/**
 * Change role/access of the task's own active attachment. A caller granting
 * edit holds the root preparation (`prepareHumanDocumentAttachmentInTransaction`
 * or the human-text prelock); a call right after a grant in the same
 * transaction reuses the owner locks that grant took.
 */
export async function updateDocumentAttachmentAccessAsHumanInTransaction(
  tx: Tx,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    role: TaskDocumentAttachmentRole;
    agentAccess: TaskDocumentAgentAccess;
  },
): Promise<DocumentAttachmentMutationResult> {
  const owner = await lockHumanAttachmentOwners(tx, actor, input);
  const [row] = await tx
    .select()
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.taskProjectId, owner.task.projectId),
        eq(taskAttachments.taskId, owner.task.id),
        eq(taskAttachments.sourceProjectId, owner.document.projectId),
        eq(taskAttachments.documentId, owner.document.id),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1)
    .for("update");
  if (!row) throw new McpToolError("document attachment not found");
  const attachment = asDocumentTaskAttachment(row);
  if (attachment.role === input.role && attachment.agentAccess === input.agentAccess) {
    const independent = await recordDocumentAttachmentOriginInTransaction(
      tx,
      attachment,
      "independent",
    );
    return { attachment: independent, changed: false, notice: null };
  }
  const revisionRef = await loadAttachmentRevisionRef(tx, owner, attachment);
  const [updatedRow] = await tx
    .update(taskAttachments)
    .set({
      role: input.role,
      agentAccess: input.agentAccess,
      independent: true,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(taskAttachments.id, attachment.id),
        eq(taskAttachments.consumedRevisionId, attachment.consumedRevisionId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .returning();
  if (!updatedRow) throw new McpToolError("document attachment changed; retry");
  const updated = asDocumentTaskAttachment(updatedRow);
  const notice = await recordAttachmentChange(tx, {
    taskId: owner.task.id,
    attachmentId: attachment.id,
    documentId: owner.document.id,
    documentProjectId: owner.document.projectId,
    operation: "access",
    previousRevisionRef: revisionRef,
    nextRevisionRef: revisionRef,
    actor: { kind: "user", id: actor.userId },
    source: "human_attachment",
    access: {
      previous: { role: attachment.role, agentAccess: attachment.agentAccess },
      next: { role: updated.role, agentAccess: updated.agentAccess },
    },
  });
  return { attachment: updated, changed: true, notice };
}

export async function updateDocumentAttachmentAccessAsHuman(
  db: AppDb,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    role: TaskDocumentAttachmentRole;
    agentAccess: TaskDocumentAgentAccess;
  },
): Promise<DocumentAttachmentMutationResult> {
  const committed = await db.transaction(async (tx) => {
    if (input.agentAccess === "edit")
      await prepareHumanDocumentAttachmentInTransaction(tx, actor, input);
    const result = await updateDocumentAttachmentAccessAsHumanInTransaction(tx, actor, input);
    await recordHumanTaskActionInEntityMutation(tx, { taskId: input.taskId, userId: actor.userId });
    return result;
  });
  if (committed.changed) {
    await publishDocumentTaskChanges(db, {
      taskIds: [committed.attachment.taskId],
      sources: ["task_attachments"],
    });
  }
  return committed;
}

/**
 * A task's direct write of a document it holds through an attachment. The
 * writer has seen the revision it wrote, so consumption moves from the write's
 * base revision to the new one, and the task may include that revision in a
 * Result. When consumption is at any other revision, another revision landed
 * after the task's last read; consumption then stays put, and the task reads
 * the document before it can submit. Runs inside the write's transaction: a
 * native write calls it after the document row lock; a Canvas write calls it
 * in the receipt confirm transaction after the task and agent rows FOR KEY
 * SHARE and before the receipt row (`canvas-mutation-service.ts`).
 * `first_consumed_revision_id` never changes and no coordinator notice is
 * scheduled. Returns whether the attachment advanced.
 */
export async function advanceAttachmentForDirectWriteInTransaction(
  tx: Tx,
  input: {
    accountId: string;
    taskProjectId: string;
    taskId: string;
    documentProjectId: string;
    documentId: string;
    documentProjectSlug: string;
    documentSequence: number;
    base: { id: string; version: number };
    written: { id: string; version: number };
    actor: { kind: "user" | "agent"; id: string | number };
  },
): Promise<boolean> {
  const [attachment] = await tx
    .select()
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.accountId, input.accountId),
        eq(taskAttachments.taskProjectId, input.taskProjectId),
        eq(taskAttachments.taskId, input.taskId),
        eq(taskAttachments.sourceProjectId, input.documentProjectId),
        eq(taskAttachments.documentId, input.documentId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1)
    .for("update");
  if (attachment?.consumedRevisionId !== input.base.id) return false;
  const [advanced] = await tx
    .update(taskAttachments)
    .set({ consumedRevisionId: input.written.id, updatedAt: new Date() })
    .where(
      and(
        eq(taskAttachments.id, attachment.id),
        eq(taskAttachments.consumedRevisionId, input.base.id),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .returning({ id: taskAttachments.id });
  if (!advanced) throw new McpToolError("document attachment changed; re-read and retry");
  await recordAttachmentChange(tx, {
    taskId: input.taskId,
    attachmentId: attachment.id,
    documentId: input.documentId,
    documentProjectId: input.documentProjectId,
    operation: "advance",
    previousRevisionRef: formatDocumentRevisionRef(
      input.documentProjectSlug,
      input.documentSequence,
      input.base.version,
    ),
    nextRevisionRef: formatDocumentRevisionRef(
      input.documentProjectSlug,
      input.documentSequence,
      input.written.version,
    ),
    actor: input.actor,
    source: "direct_write",
  });
  return true;
}

export async function advanceDocumentAttachment(
  db: AppDb,
  input: {
    accountId: string;
    taskProjectId: string;
    taskId: string;
    documentProjectId: string;
    documentId: string;
    revisionId: string;
    expectedConsumedRevisionId?: string;
    actor: { kind: "user" | "agent"; id: string | number };
    source: string;
    userId?: string;
    scheduleCoordinatorNotice?: boolean;
  },
): Promise<DocumentAttachmentMutationResult> {
  const emitted = new EmittedSystemInputs();
  const committed = await db.transaction(async (tx) => {
    const [task] = await tx
      .select({ task: tasks, accountId: projects.accountId })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.taskProjectId)))
      .limit(1)
      .for(TASK_ROW_LOCK, { of: tasks });
    if (!task || task.accountId !== input.accountId)
      throw new McpToolError("attachment task not found");
    if (input.userId !== undefined) {
      const [member] = await tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, input.accountId), eq(members.userId, input.userId)))
        .limit(1)
        .for("share");
      if (!member) throw new McpToolError("attachment task not found");
    }
    const [document] = await tx
      .select({ document: documents, slug: projects.slug, accountId: projects.accountId })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(
          eq(documents.id, input.documentId),
          eq(documents.projectId, input.documentProjectId),
          eq(documents.state, "live"),
        ),
      )
      .limit(1)
      .for("update", { of: documents });
    if (!document || document.accountId !== input.accountId)
      throw new McpToolError("document not found");
    requireLiveDocument(document.document);
    const [kind] = await tx
      .select({ name: documentKinds.name })
      .from(documentKinds)
      .where(
        and(
          eq(documentKinds.projectId, document.document.projectId),
          eq(documentKinds.name, document.document.kind),
        ),
      )
      .limit(1)
      .for("share");
    if (!kind) throw new McpToolError("document kind is unavailable in its owning project");
    if (document.document.currentRevisionId !== input.revisionId) {
      throw new McpToolError("document attachment can advance only to the current revision");
    }
    const [attachmentRow] = await tx
      .select()
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.accountId, input.accountId),
          eq(taskAttachments.taskProjectId, input.taskProjectId),
          eq(taskAttachments.taskId, input.taskId),
          eq(taskAttachments.sourceProjectId, input.documentProjectId),
          eq(taskAttachments.documentId, input.documentId),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      )
      .limit(1)
      .for("update");
    if (!attachmentRow) throw new McpToolError("document attachment not found");
    const attachment = asDocumentTaskAttachment(attachmentRow);
    if (
      input.expectedConsumedRevisionId !== undefined &&
      attachment.consumedRevisionId !== input.expectedConsumedRevisionId &&
      attachment.consumedRevisionId !== input.revisionId
    ) {
      throw new McpToolError("document attachment changed; re-read and retry");
    }
    if (attachment.consumedRevisionId === input.revisionId) {
      if (
        input.source === "human_attachment" &&
        input.actor.kind === "user" &&
        input.userId !== undefined
      ) {
        await recordHumanTaskActionInEntityMutation(tx, {
          taskId: input.taskId,
          userId: input.userId,
        });
      }
      return {
        result: { attachment, changed: false, notice: null },
        scheduled: null,
      };
    }
    const [revision] = await tx
      .select({ id: documentRevisions.id, version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, input.documentProjectId),
          eq(documentRevisions.documentId, input.documentId),
          eq(documentRevisions.id, input.revisionId),
        ),
      )
      .limit(1);
    if (!revision) throw new McpToolError("document revision not found");
    const [previous] = await tx
      .select({ version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, input.documentId),
          eq(documentRevisions.id, attachment.consumedRevisionId),
        ),
      )
      .limit(1);
    if (!previous) throw new McpToolError("consumed document revision not found");
    if (revision.version <= previous.version) {
      throw new McpToolError("document attachment can only advance to a newer revision");
    }
    const now = new Date();
    const [advanced] = await tx
      .update(taskAttachments)
      .set({ consumedRevisionId: revision.id, updatedAt: now })
      .where(
        and(
          eq(taskAttachments.id, attachment.id),
          eq(taskAttachments.consumedRevisionId, attachment.consumedRevisionId),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      )
      .returning();
    if (!advanced) throw new McpToolError("document attachment changed; re-read and retry");
    const previousRevisionRef = formatDocumentRevisionRef(
      document.slug,
      document.document.seq,
      previous.version,
    );
    const nextRevisionRef = formatDocumentRevisionRef(
      document.slug,
      document.document.seq,
      revision.version,
    );
    const notice = await recordAttachmentChange(tx, {
      taskId: input.taskId,
      attachmentId: attachment.id,
      documentId: input.documentId,
      documentProjectId: input.documentProjectId,
      operation: "advance",
      previousRevisionRef,
      nextRevisionRef,
      actor: input.actor,
      source: input.source,
    });
    const scheduled = input.scheduleCoordinatorNotice
      ? await reserveDocumentAttachmentNotice(tx, notice, revision.id, emitted)
      : null;
    if (
      input.source === "human_attachment" &&
      input.actor.kind === "user" &&
      input.userId !== undefined
    ) {
      await recordHumanTaskActionInEntityMutation(tx, {
        taskId: input.taskId,
        userId: input.userId,
      });
    }
    return {
      result: { attachment: asDocumentTaskAttachment(advanced), changed: true, notice },
      scheduled,
    };
  });
  if (committed.result.changed) {
    await publishDocumentTaskChanges(db, {
      taskIds: [committed.result.attachment.taskId],
      sources: ["task_attachments"],
    });
  }
  await emitted.publish(db);
  await dispatchDocumentAttachmentNotice(db, committed.scheduled);
  return committed.result;
}

export async function advanceDocumentAttachmentAsHuman(
  db: AppDb,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    revisionId: string;
    expectedConsumedRevisionId?: string;
    scheduleCoordinatorNotice?: boolean;
  },
): Promise<DocumentAttachmentMutationResult> {
  const owner = await db.transaction((tx) => lockHumanAttachmentOwners(tx, actor, input));
  return advanceDocumentAttachment(db, {
    accountId: owner.hostProject.accountId,
    taskProjectId: owner.hostProject.id,
    taskId: owner.task.id,
    documentProjectId: owner.documentProject.id,
    documentId: owner.document.id,
    revisionId: input.revisionId,
    expectedConsumedRevisionId: input.expectedConsumedRevisionId,
    actor: { kind: "user", id: actor.userId },
    source: "human_attachment",
    userId: actor.userId,
    scheduleCoordinatorNotice: input.scheduleCoordinatorNotice,
  });
}

/** Shared authenticated human ingress for explicit consumption advances. */
export function advanceDocumentAttachmentFromAuthenticatedIngress(
  db: AppDb,
  actor: HumanDocumentAttachmentActor,
  input: {
    documentId: string;
    taskId: string;
    revisionId: string;
    expectedConsumedRevisionId?: string;
  },
): Promise<DocumentAttachmentMutationResult> {
  return advanceDocumentAttachmentAsHuman(db, actor, {
    ...input,
    scheduleCoordinatorNotice: true,
  });
}

export async function listTaskDocumentAttachments(
  db: AppDb,
  input: { userId: string; taskId: string; includeRevoked?: boolean },
) {
  const [host] = await db
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!host) throw new McpToolError("attachment task not found");
  const effective = await resolveEffectiveDocumentAttachments(db, { taskId: input.taskId });
  const grantIds = effective.flatMap((entry) => entry.grants.map((grant) => grant.id));
  const rows = await db
    .select({
      attachment: taskAttachments,
      document: documents,
      projectSlug: projects.slug,
      revisionVersion: documentRevisions.version,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.id, taskAttachments.documentId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.documentId, taskAttachments.documentId),
        eq(documentRevisions.id, taskAttachments.consumedRevisionId),
      ),
    )
    .where(
      and(
        eq(taskAttachments.accountId, host.accountId),
        sql`(${taskAttachments.taskId} = ${input.taskId} OR ${grantIds.length > 0 ? inArray(taskAttachments.id, grantIds) : sql`false`})`,
        input.includeRevoked === true
          ? and(eq(taskAttachments.kind, "document"), eq(taskAttachments.originPending, false))
          : activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .orderBy(desc(taskAttachments.updatedAt), desc(taskAttachments.id));
  return rows.map((row) => ({
    ...asDocumentTaskAttachment(row.attachment),
    inherited: row.attachment.taskId !== input.taskId,
    effectiveAccess:
      effective.find((entry) => entry.documentId === row.document.id)?.agentAccess ??
      asDocumentTaskAttachment(row.attachment).agentAccess,
    title: row.document.title,
    kind: row.document.kind,
    documentRef: formatDocumentRef(row.projectSlug, row.document.seq),
    revisionRef: formatDocumentRevisionRef(row.projectSlug, row.document.seq, row.revisionVersion),
  }));
}

type ListAttachableDocumentsInput = {
  userId: string;
  query?: string;
  limit?: number;
} & ({ taskId: string; projectId?: never } | { projectId: string; taskId?: never });

export async function listAttachableDocuments(db: AppDb, input: ListAttachableDocumentsInput) {
  const host =
    input.taskId !== undefined
      ? await db
          .select({ accountId: projects.accountId })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .innerJoin(
            members,
            and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
          )
          .where(
            and(
              eq(tasks.id, input.taskId),
              taskVisibleToUserSql(input.userId),
              projectAccessSql(projects.id),
            ),
          )
          .limit(1)
          .then((rows) => rows[0])
      : await db
          .select({ accountId: projects.accountId })
          .from(projects)
          .innerJoin(
            members,
            and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
          )
          .where(and(eq(projects.id, input.projectId), projectAccessSql(projects.id)))
          .limit(1)
          .then((rows) => rows[0]);
  if (!host) {
    throw new McpToolError(
      input.taskId === undefined ? "attachment project not found" : "attachment task not found",
    );
  }
  const query = input.query?.trim();
  const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
  const rows = await db
    .select({
      document: documents,
      projectSlug: projects.slug,
      attachedId: taskAttachments.id,
      consumedRevisionId: taskAttachments.consumedRevisionId,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentKinds,
      and(eq(documentKinds.projectId, documents.projectId), eq(documentKinds.name, documents.kind)),
    )
    .leftJoin(
      taskAttachments,
      input.taskId === undefined
        ? sql`false`
        : and(
            eq(taskAttachments.taskId, input.taskId),
            eq(taskAttachments.documentId, documents.id),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
    )
    .where(
      and(
        eq(projects.accountId, host.accountId),
        eq(documents.state, "live"),
        // Deleted from the Library: offered only to a task that already holds it.
        or(ne(documents.retentionState, "released"), isNotNull(taskAttachments.id)),
        // A mention picks a document by name; body text is not a match.
        query
          ? and(
              ilike(documents.title, containsPattern(query)),
              query.length === 1 ? sql`${mentionTitleTier(documents.title, query)} < 3` : undefined,
            )
          : undefined,
      ),
    )
    .orderBy(
      ...(query ? [mentionTitleTier(documents.title, query)] : []),
      desc(documents.updatedAt),
      desc(documents.seq),
    )
    .limit(limit);
  return rows.map((row) => ({
    updatedAt: row.document.updatedAt,
    documentId: row.document.id,
    projectId: row.document.projectId,
    ref: formatDocumentRef(row.projectSlug, row.document.seq),
    projectSlug: row.projectSlug,
    title: row.document.title,
    kind: row.document.kind,
    version: row.document.version,
    currentRevisionId: row.document.currentRevisionId,
    attachmentId: row.attachedId,
    consumedRevisionId: row.consumedRevisionId,
  }));
}

/**
 * Resolve document refs independently of memory and repository projections.
 * Same-project reads use normal project authority. A cross-project ref needs
 * one active attachment for this exact task and document in the same account.
 */
export async function resolveAuthorizedDocumentReadTarget(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  ref: string,
  options: { lock?: boolean } = {},
): Promise<AuthorizedDocumentReadTarget> {
  const parsed = parseUncRef(ref);
  if (parsed?.kind !== "document" && parsed?.kind !== "documentRevision") {
    throw new McpToolError(`Invalid document ref: ${ref}`);
  }
  let observedGoal: DocumentGoalContext | null = null;
  if (options.lock === true) {
    observedGoal = await lockDocumentGoalContext(db, session.taskId);
    const [host] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(tasks.id, session.taskId),
          eq(tasks.projectId, session.projectId),
          eq(projects.accountId, session.accountId),
        ),
      )
      .limit(1)
      .for("share", { of: tasks });
    if (!host) throw new McpToolError(`document ${ref} not found`);
  }
  const query = db
    .select({ document: documents, project: projectRepoSelection() })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(projects.accountId, session.accountId),
        eq(projects.slug, parsed.projectSlug),
        projectAccessSql(projects.id),
        projectAccessSql(session.projectId),
        eq(documents.seq, parsed.documentSequence),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  const rows = options.lock === true ? await query.for("share", { of: documents }) : await query;
  const row = rows[0];
  if (!row || row.project.accountId !== session.accountId) {
    throw new McpToolError(`document ${ref} not found`);
  }
  requireLiveDocument(row.document);

  const effective = await resolveEffectiveDocumentAttachment(db, {
    taskId: session.taskId,
    documentId: row.document.id,
    lock: options.lock,
  });
  if (row.document.projectId !== session.projectId && !effective)
    throw new McpToolError(`document ${ref} not found`);
  if (options.lock === true) await revalidateDocumentGoalContext(db, session.taskId, observedGoal);
  const attachment = effective?.own ?? null;
  return {
    document: row.document,
    project: row.project,
    attachment,
    effectiveAttachment: effective,
    effectiveAccess: effective?.agentAccess ?? null,
    requestedVersion: parsed.kind === "documentRevision" ? parsed.revision : null,
  };
}

/**
 * The documents a `request_document_access` call names, deduplicated by
 * document. A ref resolves in the host project or a project the host links to
 * directly; anything else reads as not found, so an unlinked project's titles
 * never leak. No attachment is required: asking for one is the point.
 */
export async function resolveRequestableDocuments(
  db: AppDb,
  session: ResolvedMcpSession,
  refs: readonly string[],
): Promise<DocumentAccessRequestJson["documents"][number][]> {
  const resolved = new Map<string, DocumentAccessRequestJson["documents"][number]>();
  for (const ref of refs) {
    const parsed = parseUncRef(ref);
    if (parsed?.kind !== "document" && parsed?.kind !== "documentRevision") {
      throw new McpToolError(`Invalid document ref: ${ref}`);
    }
    let project: { id: string; slug: string };
    try {
      project = await resolveMemoryReadProject(db, {
        hostProjectId: session.projectId,
        accountId: session.accountId,
        requestedSlug: parsed.projectSlug,
      });
    } catch (error) {
      if (error instanceof MemoryReadScopeError)
        throw new McpToolError(`document ${ref} not found`);
      throw error;
    }
    const [document] = await db
      .select({ id: documents.id, title: documents.title })
      .from(documents)
      .where(
        and(
          eq(documents.projectId, project.id),
          eq(documents.seq, parsed.documentSequence),
          eq(documents.state, "live"),
        ),
      )
      .limit(1);
    if (!document) throw new McpToolError(`document ${ref} not found`);
    if (resolved.has(document.id)) continue;
    const canonical = formatDocumentRef(project.slug, parsed.documentSequence);
    resolved.set(document.id, {
      ref: canonical,
      title: document.title ?? canonical,
      documentId: document.id,
    });
  }
  return [...resolved.values()];
}

/** Resolve private identity before entering the live-only revision read path. */
export async function resolveAuthorizedGoalDocumentHeadReadTarget(
  db: AppDb,
  session: ResolvedMcpSession,
  ref: string,
): Promise<ExactDocumentSnapshot | null> {
  const parsed = parseUncRef(ref);
  if (parsed?.kind !== "document") return null;
  return db.transaction(async (tx) => {
    const goal = await lockDocumentGoalContext(tx, session.taskId);
    if (!goal) return null;
    const [identity] = await tx
      .select({ document: documents })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(
          eq(projects.accountId, session.accountId),
          eq(projects.slug, parsed.projectSlug),
          eq(documents.seq, parsed.documentSequence),
          projectAccessSql(projects.id),
          projectAccessSql(session.projectId),
        ),
      )
      .limit(1)
      .for("share", { of: documents });
    if (!identity) return null;
    const tip = await loadGoalDocumentTip(tx, goal, identity.document.id);
    if (!tip || (identity.document.state === "reserved" && tip.proposal.baseRevisionId !== null))
      return null;
    const snapshot = await loadExactDocumentSnapshotById(tx, {
      kind: "document_proposal",
      id: tip.proposal.id,
    });
    if (!snapshot) throw new McpToolError("document source is unavailable");
    await assertDocumentAuthority(
      tx,
      { taskId: session.taskId, taskProjectId: session.projectId, accountId: session.accountId },
      snapshot,
    );
    await revalidateDocumentGoalContext(tx, session.taskId, goal);
    return snapshot;
  });
}
