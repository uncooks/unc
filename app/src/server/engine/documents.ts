import { DOCUMENT_RATIONALE_MAX } from "@/server/engine/document-rationale-limit";
import {
  activeDocumentTaskAttachmentSql,
  activeObservationAttachmentSql,
  documentAttachmentPinsSql,
  type DocumentTaskAttachmentRow,
  asDocumentTaskAttachment,
} from "@/server/db/task-attachment-rows";
import { mcpTaskVisibleSql } from "@/lib/manager-task-mcp-visibility";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { isManagerTask } from "@/lib/manager-task";
import { observationMatchesBaseRevision } from "@/server/integrations/slack/canvas-mutation-service";
import { pullEditableSlackCanvasOutlastingLease } from "@/server/integrations/slack/canvas-round-trip-service";
import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import { formatGoalDocumentPublicationAttribution } from "@/server/engine/messages/goal-documents";
import {
  resolveAuthorizedGoalDocumentHeadReadTarget,
  advanceAttachmentForDirectWriteInTransaction,
  advanceDocumentAttachment,
  grantDocumentAttachmentAsHuman,
  resolveAuthorizedDocumentReadTarget,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import {
  resolveEffectiveDocumentAttachment,
  resolveEffectiveDocumentAttachments,
} from "@/server/engine/document-effective-attachments";
import {
  prepareNormalWorkProjectParticipants,
  projectAccessSql,
} from "@/server/db/normal-work-authority";
import { composeTaskTitleSnapshotForAgent } from "@/server/integrations/routing/agent-text";
/**
 * `documents` — collaboratively edited specs, versioned, one markdown body.
 *
 * WHY THE GATES LOOK LIKE THIS. Several agents edit one spec across a
 * conversation that may span days and survive a dormancy park, so "read, then
 * write what I computed" is the normal traffic, not a race to be ignored. Two
 * guards cover it, and each writes nothing when it refuses:
 *   * `update_document` carries the document version it was computed against
 *     and lands only on exactly that version — a whole-body replace over newer
 *     content would silently drop somebody's edit;
 *   * `patch_document` carries the literal text it replaces, which must occur
 *     exactly once in the current body — the content is the guard, so two
 *     agents editing different paragraphs never block each other, and a stale
 *     quote that no longer matches surfaces as `not found` instead of landing.
 *
 * Serialization is `SELECT … FOR UPDATE` on the document row: concurrent writers
 * queue, and the loser observes the bumped version or the changed text. The
 * gates do not depend on the lock for correctness; the lock only removes the
 * read-modify-write window.
 *
 * A document bound to a live Slack Canvas is written through the Canvas
 * mutation service instead: the proposal is merged three-way against what
 * Slack holds, and the stored revision always comes from Slack read-back.
 */

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder, lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { createHash } from "node:crypto";
import { withoutJit } from "@/server/db/jit";
import {
  deleteDocumentProposalHistory,
  documentProposalPinsSql,
  purgeUnownedDocumentRows,
} from "@/server/db/wave1-deletion";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import { taskWritableByHumanSql } from "@/server/db/task-visibility";
import { createTwoFilesPatch } from "diff";
import { ulid } from "ulid";
import {
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatTaskRef,
  parseDocumentTaskRefSource,
  parseUncRef,
} from "@/lib/unc-ref";
import {
  applyLiteralPatch,
  CANVAS_DOCUMENT_KIND_NAME,
  DOCUMENT_LIMITS,
  GENERAL_DOCUMENT_KIND_NAME,
  literalPatchRefusalMessage,
  normalizeDocumentBody,
  documentBodyHasAttachments,
} from "@/lib/document-markdown";
import { markdownEntityRefs } from "@/lib/markdown-render";
import type { DocumentAccessDetails, DocumentProviderDetails } from "@/lib/document-provider";
import { normalizeProviderDocumentTitle } from "@/lib/provider-document-title";
import type { CanvasObservationMetadata } from "@/server/db/json-types";
import {
  formatDocumentRetentionReasons,
  type DocumentRetentionDetails,
  type DocumentRetentionReason,
} from "@/lib/document-retention";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { buildSearchTsQueries } from "@/server/db/text-search";
import {
  requireActiveProviderActionStepClaim,
  type ProviderActionStepClaim,
} from "@/server/integrations/provider-entities";
import {
  accountIntegrations,
  agents,
  documentChangelog,
  documentBindings,
  documentKinds,
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  integrationEntities,
  integrationActionReceipts,
  projectIntegrations,
  slackCanvasBindingState,
  projects,
  resultItems,
  taskAttachments,
  taskStates,
  tasks,
  type DocumentChangelogAction,
  type DocumentChangelogDiff,
  type DocumentPlacement,
  type DocumentRevisionSourceKind,
  type TaskDocumentAgentAccess,
  type TaskDocumentAttachmentRole,
} from "@/server/db/schema";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { appendTaskEvent } from "@/server/engine/events";
import { publishDocumentChanged } from "@/server/engine/user-signals";
import { parseDocumentWireSegment } from "@/lib/entity-urls";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import {
  CanvasDocumentOwnerChangedError,
  withCanvasDocumentLocks,
} from "@/server/integrations/slack/canvas-document-lock";
import { lockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import {
  detachDocumentBindings,
  documentBindingPinsDocumentSql,
  syncDesiredDocumentRevision,
} from "@/server/integrations/provider-binding-detach";
import {
  lockProviderActorBindingContext,
  type ProviderBindingAuthorityActor,
} from "@/server/integrations/access";
import {
  armObservationInvalidationIntent,
  armResultInputInvalidationIntent,
  withResultInputInvalidationDrain,
} from "@/server/engine/results/input-invalidation-intents";

import { providerRegistry, ProviderRegistryError } from "@/server/integrations/provider-registry";
import {
  DocumentMutationOutcomeInsertLostError,
  type DocumentProposalMutationCommand,
  hashDocumentMutationRequest,
  insertDocumentMutationOutcome,
  replayDocumentMutationOutcome,
  type CreateDocumentProposalInput,
  type UpdateDocumentProposalInput,
} from "@/server/engine/document-proposals";
import { resolveAuthorizedExactDocumentSnapshot } from "@/server/engine/document-snapshots";
import { publishDocumentTaskChanges } from "@/server/engine/document-task-publication";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type DocumentRow = typeof documents.$inferSelect;
type LiveDocumentRow = DocumentRow & {
  state: "live";
  currentRevisionId: string;
  kind: string;
  title: string;
  body: string;
  version: number;
};
type RevisionRow = typeof documentRevisions.$inferSelect;

/** Cap on `list_documents` rows — a listing is a jump-to, not a report. */
const LIST_LIMIT = 50;
/** Bounded retry for the per-project `seq` allocation (unique index arbitrates). */
const MAX_SEQ_ATTEMPTS = 5;
/** A task owner recheck should only fail when a concurrent move won first. */
const MAX_OWNER_LOCK_ATTEMPTS = 2;

export function requireLiveDocument(row: DocumentRow): LiveDocumentRow {
  if (
    row.state !== "live" ||
    row.currentRevisionId === null ||
    row.kind === null ||
    row.title === null ||
    row.body === null ||
    row.version === null
  ) {
    throw new McpToolError("document is not live");
  }
  return row as LiveDocumentRow;
}

interface AgentDocumentActor {
  kind: "agent";
  /** Public revision history must not identify a private manager conversation. */
  privateTask?: boolean;
  projectId: string;
  taskId: string;
  agentId: number;
}

export interface HumanDocumentActor {
  projectId: string;
  userId: string;
}

interface HumanDocumentMutationActor extends HumanDocumentActor {
  kind: "human";
}

interface ProviderDocumentMutationActor {
  kind: "provider";
  projectId: string;
  userId: string | null;
}

interface ProposalDocumentMutationActor {
  kind: "proposal";
  projectId: string;
  taskId: string;
  agentId: number | null;
  userId: string | null;
}

type DocumentMutationActor =
  | ProposalDocumentMutationActor
  | AgentDocumentActor
  | HumanDocumentMutationActor
  | ProviderDocumentMutationActor;

export interface DocumentView {
  id: string;
  wire: string;
  title: string;
  /** A `document_kinds.name` in this document's project. */
  kind: string;
  /** Normalized markdown (`normalizeDocumentBody`), the whole document. */
  body: string;
  version: number;
  taskWire: string | null;
  placement: DocumentPlacement;
  backing: DocumentAuthorityProjection["backing"];
  canvasMirror: DocumentAuthorityProjection["canvasMirror"];
  revision: {
    id: string;
    version: number;
    contentHash: string;
    createdAt: Date;
  };
  sourceTask: {
    id: string | null;
    wire: string | null;
    title: string | null;
    deleted: boolean;
  };
  attachment: DocumentAuthorityProjection["attachment"];
  access: DocumentAuthorityProjection["access"];
  retention: DocumentAuthorityProjection["retention"];
  resultRef: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExactDocumentRevisionView {
  documentId: string;
  documentWire: string;
  placement: DocumentPlacement;
  revisionId: string;
  version: number;
  title: string;
  /** Historic revisions gain their own nullable kind column in the schema step. */
  kind: string | null;
  body: string;
  contentHash: string;
  sourceTask: {
    id: string | null;
    wire: string | null;
    title: string | null;
    deleted: boolean;
  };
  backing: DocumentAuthorityProjection["backing"];
  canvasMirror: DocumentAuthorityProjection["canvasMirror"];
  attachment: DocumentAuthorityProjection["attachment"];
  access: DocumentAuthorityProjection["access"];
  retention: DocumentAuthorityProjection["retention"];
  createdAt: Date;
  resultRef: string;
}

export interface DocumentAuthorityProjection {
  backing: { kind: "native" } | ({ kind: "provider" } & DocumentProviderDetails);
  canvasMirror: {
    status:
      | "active"
      | "provisioning"
      | "capability_unavailable"
      | "cleanup_unavailable"
      | "overflow"
      | "ambiguous_create"
      | "quarantined"
      | "abandoned";
    /** NULL when the binding's project integration is gone (cleanup_unavailable). */
    integrationId: string | null;
    integrationName: string | null;
    refId: string;
    canvasId: string | null;
    mirroredVersion: number | null;
    reason: string | null;
  } | null;
  attachment: {
    id: string;
    role: TaskDocumentAttachmentRole;
    consumedRevisionId: string;
    agentAccess: TaskDocumentAgentAccess;
  } | null;
  access: DocumentAccessDetails;
  retention: DocumentRetentionDetails;
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Resolution helpers                                                       */
/* ————————————————————————————————————————————————————————————————————————— */

function parseDocumentRefOrThrow(value: string, projectSlug: string): number {
  const ref = parseUncRef(value);
  if (ref?.kind !== "document" || ref.projectSlug !== projectSlug) {
    throw new McpToolError(
      `invalid document_id "${value}" — expected a document ref in this project`,
    );
  }
  return ref.documentSequence;
}

function parseDocumentLocatorOrThrow(value: string, projectSlug?: string): number {
  const ref = parseUncRef(value);
  if (ref?.kind === "document" && (projectSlug === undefined || ref.projectSlug === projectSlug)) {
    return ref.documentSequence;
  }
  const seq = parseDocumentWireSegment(value);
  if (seq === null) throw new McpToolError("invalid document locator");
  return seq;
}

/**
 * READ scope is the project: a spec is read across the tasks of one project.
 * WRITE scope is the task (see {@link assertWritable}). Cross-project is refused
 * in both directions — a document of another project is simply not found.
 */
async function resolveDocument(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  wire: string,
  opts: { lock?: boolean } = {},
): Promise<LiveDocumentRow> {
  const seq = parseDocumentRefOrThrow(wire, session.projectSlug);
  const where = and(
    eq(documents.projectId, session.projectId),
    eq(documents.seq, seq),
    eq(documents.state, "live"),
  );
  const query = db.select().from(documents).where(where).limit(1);
  const rows = opts.lock === true ? await query.for("update") : await query;
  const row = rows[0];
  if (!row) throw new McpToolError(`document ${wire} not found`);
  return requireLiveDocument(row);
}

/**
 * The task whose Canvas advisory lock a direct write to this document takes:
 * its owning task, read without a row lock. A fenced MCP writer passes it as
 * the fence's `canvasTasks` prelock so the Canvas lock precedes the session
 * task row. A Library document or a missing one names no task.
 */
export async function documentCanvasOwnerTaskIds(
  db: AppDb | Tx,
  documentId: string,
): Promise<string[]> {
  const [row] = await db
    .select({ taskId: documents.taskId })
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1);
  return row?.taskId ? [row.taskId] : [];
}

async function resolveDocumentById(
  db: AppDb | Tx,
  projectId: string,
  documentId: string,
  opts: { lock?: boolean } = {},
): Promise<LiveDocumentRow> {
  const query = db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.projectId, projectId),
        eq(documents.id, documentId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  const rows = opts.lock === true ? await query.for("update") : await query;
  const row = rows[0];
  if (!row) throw new McpToolError("document not found");
  return requireLiveDocument(row);
}

class DocumentOwnerChangedError extends Error {}

type DocumentKeyRefs = Pick<DocumentRow, "taskId" | "sourceTaskId" | "createdByAgentId">;

/** Task owners and creator-agent keys held by a human or provider document write. */
interface HeldDocumentKeys {
  taskIds: ReadonlySet<string>;
  agentIds: ReadonlySet<number>;
}

/**
 * Take TASK_ROW_LOCK on task owners and KEY SHARE on creator agents before
 * any binding or document lock. The changelog row
 * names the document's task, and a second UPDATE of one `documents` row in a
 * transaction re-checks every foreign key of that row, so without this the
 * writer would lock them after the document. Result acceptance holds its task
 * FOR NO KEY UPDATE before the bindings and documents it reads, so a late task lock
 * here would close a cycle with it. Order: Canvas lock, tasks parent-first, agents
 * by id, then bindings and the document. The ids are read without a lock;
 * `documentKeysHeld` rechecks them on the locked row.
 */
async function lockDocumentKeyRows(
  tx: Tx,
  doc: DocumentKeyRefs,
  heldTaskIds?: ReadonlySet<string>,
): Promise<HeldDocumentKeys> {
  const taskIds = heldTaskIds ?? (await lockDocumentTaskKeyRows(tx, [doc]));
  const agentIds = doc.createdByAgentId === null ? [] : [doc.createdByAgentId];
  const held: HeldDocumentKeys = { taskIds, agentIds: new Set(agentIds) };
  for (const id of [...held.agentIds].sort((a, b) => a - b)) {
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, id)).for("key share");
  }
  return held;
}

/** Grant-only readers do not write documents or their creator-agent foreign keys. */
export async function lockDocumentTaskKeyRows(
  tx: Tx,
  rows: readonly Pick<DocumentKeyRefs, "taskId" | "sourceTaskId">[],
): Promise<ReadonlySet<string>> {
  const taskIds = new Set(
    rows.flatMap((doc) => [doc.taskId, doc.sourceTaskId]).filter((id): id is string => id !== null),
  );
  if (taskIds.size > 0) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, [...taskIds]))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
  }
  return taskIds;
}
export function documentTaskKeysHeld(
  held: ReadonlySet<string>,
  doc: Pick<DocumentKeyRefs, "taskId" | "sourceTaskId">,
): boolean {
  return (
    (doc.taskId === null || held.has(doc.taskId)) &&
    (doc.sourceTaskId === null || held.has(doc.sourceTaskId))
  );
}

/** Whether the locked document references only rows `lockDocumentKeyRows` holds. */
function documentKeysHeld(held: HeldDocumentKeys, doc: DocumentKeyRefs): boolean {
  return (
    documentTaskKeysHeld(held.taskIds, doc) &&
    (doc.createdByAgentId === null || held.agentIds.has(doc.createdByAgentId))
  );
}

/**
 * A task-placement document is writable by its live source task. Library
 * documents and cross-task edits require an exact attachment with edit access.
 */
async function loadTaskAttachment(
  db: AppDb | Tx,
  documentId: string,
  taskId: string,
): Promise<DocumentTaskAttachmentRow | null> {
  const [row] = await db
    .select()
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.documentId, documentId),
        eq(taskAttachments.taskId, taskId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1);
  return row ? asDocumentTaskAttachment(row) : null;
}

async function loadLiveBinding(
  db: AppDb | Tx,
  documentId: string,
): Promise<typeof documentBindings.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(documentBindings)
    .where(and(eq(documentBindings.documentId, documentId), eq(documentBindings.state, "live")))
    .limit(1);
  return row ?? null;
}

async function assertProviderDocumentCapabilities(
  db: AppDb | Tx,
  binding: typeof documentBindings.$inferSelect,
  capabilities: readonly ("document_read" | "document_reconcile" | "document_mutate")[],
): Promise<void> {
  if (binding.accountIntegrationId === null)
    throw new McpToolError("provider-backed document is unavailable");
  const [integration] = await db
    .select({ provider: accountIntegrations.provider })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, binding.accountIntegrationId))
    .limit(1);
  if (!integration) throw new McpToolError("provider-backed document is unavailable");
  try {
    for (const capability of capabilities)
      providerRegistry.require(integration.provider, capability);
  } catch (error) {
    if (!(error instanceof ProviderRegistryError)) throw error;
    throw new McpToolError(
      `This ${integration.provider}-backed document does not support ${capabilities.includes("document_mutate") ? "live writes" : "live reads"}`,
    );
  }
}

async function assertNativeMutationAllowed(db: AppDb | Tx, doc: LiveDocumentRow): Promise<void> {
  if ((await loadLiveBinding(db, doc.id)) !== null) {
    throw new McpToolError(
      `Document ${String(doc.seq)} is provider-backed — its writes go through the Canvas; re-read it and retry`,
    );
  }
}

/**
 * Lock the session task's state FOR SHARE when the document is that task's own
 * task-placement document, and return its phase. `assertWritable` reads it;
 * writers that lock bindings or the document call this first.
 */
async function lockWritableSourceTaskState(
  db: AppDb | Tx,
  doc: Pick<DocumentRow, "placement" | "sourceTaskId">,
  session: ResolvedMcpSession,
): Promise<string | undefined> {
  if (hasManagerAuthority(session)) return undefined;
  if (doc.placement !== "task" || doc.sourceTaskId !== session.taskId) return undefined;
  const [sourceState] = await db
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, session.taskId))
    .limit(1)
    .for("share");
  return sourceState?.phase;
}

/**
 * The access a non-manager task's agent has to one document: `edit` for its own
 * live task-placement document or an effective edit attachment, `read` for any
 * other same-project document or effective attachment, `null` when it cannot
 * read the document or either project is unavailable. With `lock`, the source
 * task state and effective attachments are held FOR SHARE.
 */
export async function resolveTaskDocumentAgentAccess(
  db: AppDb | Tx,
  task: { taskId: string; projectId: string },
  doc: Pick<DocumentRow, "id" | "projectId" | "placement" | "sourceTaskId">,
  options: { lock?: boolean } = {},
): Promise<"edit" | "read" | null> {
  const [available] = await db
    .select({ ok: sql<number>`1` })
    .from(projects)
    .where(
      and(
        eq(projects.id, doc.projectId),
        projectAccessSql(projects.id),
        projectAccessSql(task.projectId),
      ),
    )
    .limit(1);
  if (!available) return null;
  if (
    doc.projectId === task.projectId &&
    doc.placement === "task" &&
    doc.sourceTaskId === task.taskId
  ) {
    const query = db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.taskId))
      .limit(1);
    const [sourceState] = options.lock === true ? await query.for("share") : await query;
    if (sourceState !== undefined && sourceState.phase !== "closed") return "edit";
  }
  const attachment = await resolveEffectiveDocumentAttachment(db, {
    documentId: doc.id,
    taskId: task.taskId,
    lock: options.lock,
  });
  if (attachment) return attachment.agentAccess;
  return doc.projectId === task.projectId ? "read" : null;
}

async function assertWritable(
  db: AppDb | Tx,
  doc: LiveDocumentRow,
  session: ResolvedMcpSession,
  projectSlug = session.projectSlug,
): Promise<void> {
  // A manager is the project member that manages documents across tasks and
  // the Library. All document resolution above already fences this project.
  if (hasManagerAuthority(session)) return;
  const access = await resolveTaskDocumentAgentAccess(
    db,
    { taskId: session.taskId, projectId: session.projectId },
    doc,
    { lock: true },
  );
  if (access === "edit") return;
  throw new McpToolError(
    `${formatDocumentRef(projectSlug, doc.seq)} is read-only for ${session.taskWire} — a project member must attach it with agent edit access`,
  );
}

const AUTHORIZED_DOCUMENT_WRITE_TARGET: unique symbol = Symbol("authorized document write target");

/** Exact owning-document identity selected before the MCP mutation runner is chosen. */
export interface AuthorizedDocumentWriteTarget {
  readonly [AUTHORIZED_DOCUMENT_WRITE_TARGET]: true;
  ref: string;
  documentId: string;
  documentProjectId: string;
  projectSlug: string;
  documentSeq: number;
  version: number;
  /** The live document's kind when resolved. A write re-checks it under the row lock. */
  kind: string;
  providerBacked: boolean;
}

/**
 * Resolve one exact direct-write target without borrowing authority from its
 * project slug. Cross-project writes need this task's active edit attachment;
 * managers retain their existing same-project authority only.
 */
export async function resolveAuthorizedDocumentWriteTarget(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  ref: string,
  options: { lock?: boolean } = {},
): Promise<AuthorizedDocumentWriteTarget> {
  const parsed = parseUncRef(ref);
  if (parsed?.kind !== "documentRevision") {
    throw new McpToolError("update_document requires an exact document revision ref");
  }
  const resolved = await resolveAuthorizedDocumentReadTarget(db, session, ref, options);
  const document = requireLiveDocument(resolved.document);
  if (resolved.document.projectId !== session.projectId) {
    if (hasManagerAuthority(session)) throw new McpToolError(`document ${ref} not found`);
    if (resolved.effectiveAccess !== "edit") {
      throw new McpToolError(
        `${formatDocumentRef(resolved.project.slug, resolved.document.seq)} is read-only for ${session.taskWire} — a project member must attach it with agent edit access`,
      );
    }
  } else {
    await assertWritable(db, document, session, resolved.project.slug);
  }
  return {
    [AUTHORIZED_DOCUMENT_WRITE_TARGET]: true,
    ref,
    documentId: document.id,
    documentProjectId: document.projectId,
    projectSlug: resolved.project.slug,
    documentSeq: document.seq,
    version: parsed.revision,
    kind: document.kind,
    providerBacked: (await loadLiveBinding(db, document.id)) !== null,
  };
}

/**
 * A Slack task writes `canvas` documents directly and nothing else: a direct
 * write needs the current kind (null for a create) and the resulting kind to be
 * `canvas`. The hybrid tools route every other write to a proposal before
 * getting here; this is the in-transaction check behind that routing.
 */
export function assertSlackDirectWriteKind(
  session: ResolvedMcpSession,
  kinds: { current: string | null; resulting: string },
): void {
  if (hasManagerAuthority(session) || session.isSlackTask !== true) return;
  if (
    (kinds.current === null || kinds.current === CANVAS_DOCUMENT_KIND_NAME) &&
    kinds.resulting === CANVAS_DOCUMENT_KIND_NAME
  ) {
    return;
  }
  throw new McpToolError(
    `A Slack task writes only '${CANVAS_DOCUMENT_KIND_NAME}' documents directly; every other document write is a proposal. Read the document again and retry.`,
  );
}

async function resolveDocumentWriteTargetRow(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  target: AuthorizedDocumentWriteTarget,
  options: { lock?: boolean } = {},
): Promise<LiveDocumentRow> {
  const current = await resolveAuthorizedDocumentWriteTarget(db, session, target.ref, options);
  if (
    current.documentId !== target.documentId ||
    current.documentProjectId !== target.documentProjectId ||
    current.projectSlug !== target.projectSlug ||
    current.documentSeq !== target.documentSeq ||
    current.version !== target.version ||
    current.kind !== target.kind
  ) {
    throw new McpToolError("document update target changed; read it again and retry");
  }
  return resolveDocumentById(db, target.documentProjectId, target.documentId, options);
}

export function parseDocumentResultRef(
  value: string,
): { projectSlug: string; documentSequence: number; version: number } | null {
  const ref = parseUncRef(value);
  return ref?.kind === "documentRevision"
    ? {
        projectSlug: ref.projectSlug,
        documentSequence: ref.documentSequence,
        version: ref.revision,
      }
    : null;
}

async function loadCurrentRevision(db: AppDb | Tx, doc: LiveDocumentRow): Promise<RevisionRow> {
  const [revision] = await db
    .select()
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.projectId, doc.projectId),
        eq(documentRevisions.documentId, doc.id),
        eq(documentRevisions.id, doc.currentRevisionId),
      ),
    )
    .limit(1);
  if (!revision || revision.version !== doc.version) {
    throw new McpToolError(`Document ${String(doc.seq)} has no exact current revision`);
  }
  return revision;
}

type RetentionPin = "binding" | "attachment" | "result" | "proposal";

export async function loadDocumentAuthorityProjections(
  db: AppDb | Tx,
  rows: readonly Pick<
    DocumentRow,
    "id" | "projectId" | "placement" | "sourceTaskId" | "retentionState"
  >[],
  actingTaskId?: string,
  evidenceRevisionIds?: ReadonlyMap<string, string>,
): Promise<Map<string, DocumentAuthorityProjection>> {
  if (rows.length === 0) return new Map();
  const ids = rows.map((row) => row.id);
  const providerSelection = {
    documentId: documentBindings.documentId,
    bindingId: documentBindings.id,
    observationId: documentObservations.id,
    documentRevisionId: documentObservations.documentRevisionId,
    provider: accountIntegrations.provider,
    integrationName: accountIntegrations.displayName,
    entityKind: integrationEntities.entityKind,
    entityExternalId: integrationEntities.externalId,
    entityDisplayName: integrationEntities.cachedDisplayName,
    creationProvenance: documentBindings.creationProvenance,
    availability: documentObservations.availability,
    observedAt: documentObservations.observedAt,
    verifiedCurrentAt: documentObservations.verifiedCurrentAt,
    providerRevisionToken: documentObservations.providerRevisionToken,
  };
  const exactRevisionIds = evidenceRevisionIds ? [...new Set(evidenceRevisionIds.values())] : null;
  const providerRowsPromise =
    exactRevisionIds === null
      ? db
          .select(providerSelection)
          .from(documentBindings)
          .innerJoin(
            accountIntegrations,
            eq(accountIntegrations.id, documentBindings.accountIntegrationId),
          )
          .innerJoin(
            integrationEntities,
            and(
              eq(integrationEntities.id, documentBindings.integrationEntityId),
              eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
            ),
          )
          .leftJoin(
            documentObservations,
            eq(documentObservations.id, documentBindings.currentObservationId),
          )
          .where(and(inArray(documentBindings.documentId, ids), eq(documentBindings.state, "live")))
      : db
          .select(providerSelection)
          .from(documentBindings)
          .innerJoin(
            accountIntegrations,
            eq(accountIntegrations.id, documentBindings.accountIntegrationId),
          )
          .innerJoin(
            integrationEntities,
            and(
              eq(integrationEntities.id, documentBindings.integrationEntityId),
              eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
            ),
          )
          .innerJoin(
            documentObservations,
            and(
              eq(documentObservations.bindingId, documentBindings.id),
              eq(documentObservations.documentId, documentBindings.documentId),
              inArray(documentObservations.documentRevisionId, exactRevisionIds),
            ),
          )
          .where(inArray(documentBindings.documentId, ids))
          .orderBy(documentObservations.observedAt, documentObservations.id);
  const providerRows = await providerRowsPromise;
  // Every retention pin is a bare "does this document have a row here" probe,
  // so one tagged UNION ALL answers all four in a single round trip.
  const pinColumn = (pin: RetentionPin) => sql<RetentionPin>`${pin}::text`.as("pin");
  const pinRows = await db
    .select({ pin: pinColumn("binding"), documentId: documentBindings.documentId })
    .from(documentBindings)
    .where(and(inArray(documentBindings.documentId, ids), documentBindingPinsDocumentSql()))
    .unionAll(
      db
        .select({ pin: pinColumn("attachment"), documentId: taskAttachments.documentId })
        .from(taskAttachments)
        .where(
          and(
            inArray(taskAttachments.documentId, ids),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        ),
    )
    .unionAll(
      db
        .select({ pin: pinColumn("attachment"), documentId: taskAttachments.observationDocumentId })
        .from(taskAttachments)
        .where(
          and(
            inArray(taskAttachments.observationDocumentId, ids),
            activeObservationAttachmentSql(),
          ),
        ),
    )
    .unionAll(
      db
        .select({ pin: pinColumn("result"), documentId: resultItems.documentId })
        .from(resultItems)
        .where(inArray(resultItems.documentId, ids)),
    )
    .unionAll(
      db
        .select({ pin: pinColumn("proposal"), documentId: documentProposals.documentId })
        .from(documentProposals)
        .where(
          and(
            inArray(documentProposals.documentId, ids),
            documentProposalPinsSql(documentProposals.taskId),
          ),
        ),
    );
  const actingRows =
    actingTaskId === undefined
      ? []
      : await resolveEffectiveDocumentAttachments(db, { taskId: actingTaskId, documentIds: ids });
  const actingTaskStates =
    actingTaskId === undefined
      ? []
      : await db
          .select({ phase: taskStates.phase })
          .from(taskStates)
          .where(eq(taskStates.taskId, actingTaskId))
          .limit(1);
  // Same choice as readCanvasMirrors: the attached, non-removed owned binding
  // with the newest generation; no mirror until a pass recorded its task ref.
  const canvasMirrorRows = await db
    .select({
      documentId: documentBindings.documentId,
      status: slackCanvasBindingState.mirrorStatus,
      integrationId: documentBindings.projectIntegrationId,
      integrationName: accountIntegrations.displayName,
      refId: slackCanvasBindingState.refId,
      canvasId: sql<
        string | null
      >`COALESCE(${integrationEntities.externalId}, ${slackCanvasBindingState.orphanCanvasId})`,
      mirroredVersion: documentRevisions.version,
      reason: documentBindings.failureCode,
    })
    .from(documentBindings)
    .leftJoin(
      slackCanvasBindingState,
      and(
        eq(slackCanvasBindingState.bindingId, documentBindings.id),
        eq(slackCanvasBindingState.projectId, documentBindings.projectId),
      ),
    )
    .leftJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
      ),
    )
    .leftJoin(
      documentRevisions,
      and(
        eq(documentRevisions.id, documentBindings.appliedDocumentRevisionId),
        eq(documentRevisions.documentId, documentBindings.documentId),
      ),
    )
    .leftJoin(
      projectIntegrations,
      eq(projectIntegrations.id, documentBindings.projectIntegrationId),
    )
    .leftJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .where(
      and(
        inArray(documentBindings.documentId, ids),
        eq(documentBindings.origin, "owned"),
        ne(documentBindings.state, "removed"),
      ),
    )
    .orderBy(
      sql`${slackCanvasBindingState.generation} DESC NULLS LAST`,
      desc(documentBindings.createdAt),
    );
  const canvasMirrors = new Map<string, (typeof canvasMirrorRows)[number]>();
  for (const mirrorRow of canvasMirrorRows) {
    if (mirrorRow.documentId !== null && !canvasMirrors.has(mirrorRow.documentId)) {
      canvasMirrors.set(mirrorRow.documentId, mirrorRow);
    }
  }

  const providerByDocument = new Map<
    string,
    (typeof providerRows)[number] & { documentId: string; provider: "slack" | "mcp" }
  >();
  for (const row of providerRows) {
    if (
      row.documentId === null ||
      (row.provider !== "slack" && row.provider !== "mcp") ||
      (evidenceRevisionIds !== undefined &&
        evidenceRevisionIds.get(row.documentId) !== row.documentRevisionId)
    )
      continue;
    providerByDocument.set(row.documentId, {
      ...row,
      documentId: row.documentId,
      provider: row.provider,
    });
  }
  const actingByDocument = new Map(actingRows.map((row) => [row.documentId, row]));
  const actingTaskIsLive =
    actingTaskStates[0]?.phase !== undefined && actingTaskStates[0].phase !== "closed";
  const pinned = (pin: RetentionPin) =>
    new Set(pinRows.filter((row) => row.pin === pin).map((row) => row.documentId));
  const bindingPins = pinned("binding");
  const attachmentPins = pinned("attachment");
  const resultPins = pinned("result");
  const proposalPins = pinned("proposal");

  return new Map(
    rows.map((row): [string, DocumentAuthorityProjection] => {
      const binding = providerByDocument.get(row.id);
      const mirror = canvasMirrors.get(row.id);
      const effectiveAttachment = actingByDocument.get(row.id);
      const attachment = effectiveAttachment?.own ?? effectiveAttachment?.goal ?? undefined;
      const sourceEdit =
        actingTaskIsLive &&
        actingTaskId !== undefined &&
        row.placement === "task" &&
        row.sourceTaskId === actingTaskId;
      const attachmentEdit = effectiveAttachment?.agentAccess === "edit";
      const edit = binding === undefined && (sourceEdit || attachmentEdit);
      const reasons: DocumentAuthorityProjection["retention"]["reasons"] = [
        ...(row.retentionState === "pinned" ? (["retention_state"] as const) : []),
        ...(attachmentPins.has(row.id) ? (["attachment"] as const) : []),
        ...(resultPins.has(row.id) ? (["result"] as const) : []),
        ...(proposalPins.has(row.id) ? (["proposal"] as const) : []),
        ...(bindingPins.has(row.id) ? (["provider"] as const) : []),
      ];
      return [
        row.id,
        {
          backing:
            binding === undefined
              ? { kind: "native" }
              : {
                  kind: "provider",
                  bindingId: binding.bindingId,
                  observationId: binding.observationId,
                  documentRevisionId: binding.documentRevisionId,
                  provider: binding.provider,
                  integrationName: binding.integrationName,
                  entityKind: binding.entityKind,
                  entityExternalId: binding.entityExternalId,
                  entityDisplayName: binding.entityDisplayName,
                  creationProvenance: binding.creationProvenance,
                  availability: binding.availability,
                  observedAt: binding.observedAt,
                  verifiedCurrentAt: binding.verifiedCurrentAt,
                  providerRevisionToken: binding.providerRevisionToken,
                },
          canvasMirror:
            mirror?.refId == null || mirror.status === null
              ? null
              : {
                  status: mirror.status,
                  integrationId: mirror.integrationId,
                  integrationName: mirror.integrationName,
                  refId: mirror.refId,
                  canvasId: mirror.canvasId,
                  mirroredVersion: mirror.mirroredVersion,
                  reason: mirror.reason,
                },
          attachment:
            attachment === undefined
              ? null
              : {
                  id: attachment.id,
                  role: attachment.role,
                  consumedRevisionId: attachment.consumedRevisionId,
                  agentAccess: attachment.agentAccess,
                },
          access: {
            read: true,
            edit,
            reason: edit ? (sourceEdit ? "source_task" : "attachment") : "read_only",
          },
          retention: { pinned: reasons.length > 0, reasons },
        },
      ];
    }),
  );
}

/** Hides documents a member deleted from the Library (`retention_state = 'released'`). */
export function notReleasedSql(): SQL {
  return ne(documents.retentionState, "released");
}

/**
 * Nothing pins the document through the rows task retention and
 * `documentPinReasons` probe: no active attachment, pinning binding, live-task
 * proposal or Result item. `documentId` is an SQL expression for the document's id.
 */
export function documentUnpinnedSql(documentId: SQL | typeof documents.id): SQL {
  return sql`(
    NOT ${documentAttachmentPinsSql(documentId)}
    AND (
      SELECT true FROM ${documentBindings}
      WHERE ${documentBindings.documentId} = ${documentId}
        AND ${documentBindingPinsDocumentSql()}
      LIMIT 1
    ) IS NULL
    AND (
      SELECT true FROM ${documentProposals}
      WHERE ${documentProposals.documentId} = ${documentId}
        AND ${documentProposalPinsSql(documentProposals.taskId)}
      LIMIT 1
    ) IS NULL
    AND (
      SELECT true FROM ${resultItems} WHERE ${resultItems.documentId} = ${documentId}
      LIMIT 1
    ) IS NULL
  )`;
}

async function documentPinReasons(
  db: AppDb | Tx,
  documentId: string,
): Promise<DocumentAuthorityProjection["retention"]["reasons"]> {
  const [doc] = await db
    .select({
      id: documents.id,
      projectId: documents.projectId,
      placement: documents.placement,
      sourceTaskId: documents.sourceTaskId,
      retentionState: documents.retentionState,
    })
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1);
  if (!doc) return [];
  return (
    (await loadDocumentAuthorityProjections(db, [doc])).get(documentId)?.retention.reasons ?? []
  );
}

async function loadProjectSlug(db: AppDb | Tx, projectId: string): Promise<string> {
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new McpToolError("project not found");
  return project.slug;
}

function sourceTaskRef(projectSlug: string, number: number | null): string | null {
  return number === null ? null : formatTaskRef(projectSlug, number);
}

async function toView(
  db: AppDb | Tx,
  doc: LiveDocumentRow,
  opts: { actingTaskId?: string; projectSlug?: string } = {},
): Promise<DocumentView> {
  const projectSlug = opts.projectSlug ?? (await loadProjectSlug(db, doc.projectId));
  const revision = await loadCurrentRevision(db, doc);
  const authority = (await loadDocumentAuthorityProjections(db, [doc], opts.actingTaskId)).get(
    doc.id,
  );
  if (!authority) throw new McpToolError("document authority projection missing");
  return {
    id: doc.id,
    wire: formatDocumentRef(projectSlug, doc.seq),
    title: doc.title,
    kind: doc.kind,
    body: doc.body,
    version: doc.version,
    taskWire: sourceTaskRef(projectSlug, doc.sourceTaskNumber),
    placement: doc.placement,
    backing: authority.backing,
    canvasMirror: authority.canvasMirror,
    revision: {
      id: revision.id,
      version: revision.version,
      contentHash: revision.contentHash,
      createdAt: revision.createdAt,
    },
    sourceTask: {
      id: doc.sourceTaskId,
      wire: sourceTaskRef(projectSlug, doc.sourceTaskNumber),
      title: doc.sourceTaskTitle,
      deleted: doc.sourceTaskNumber !== null && doc.sourceTaskId === null,
    },
    attachment: authority.attachment,
    access: authority.access,
    retention: authority.retention,
    resultRef: formatDocumentRevisionRef(projectSlug, doc.seq, revision.version),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function assertTitle(title: string): void {
  if (title.length > DOCUMENT_LIMITS.title) {
    throw new McpToolError(
      `title is ${String(title.length)} characters, over the ${String(DOCUMENT_LIMITS.title)} limit`,
    );
  }
}

/**
 * Enforce {@link DOCUMENT_LIMITS.body} on the WRITE path and return the one
 * spelling every store holds. A bound checked only on read would let an
 * oversize body be written, exported, and then fail the import together with
 * the whole bundle.
 */
// Authoritative provider observations preserve external and intermediate repair state.
function assertBody(body: string, observation = false): string {
  if (!observation) assertDocumentBodyHasNoAttachments(body);
  const normalized = normalizeDocumentBody(body);
  if (normalized.length > DOCUMENT_LIMITS.body) {
    throw new McpToolError(
      `document body is ${String(normalized.length)} characters, over the ${String(DOCUMENT_LIMITS.body)} limit — remove prose, or split it into several documents`,
    );
  }
  return normalized;
}

export function assertDocumentBodyHasNoAttachments(body: string): void {
  if (documentBodyHasAttachments(body)) {
    throw new McpToolError(
      "Document bodies cannot contain upload or artifact attachments; remove those references and retry.",
    );
  }
}

/** An agent-written body stands alone: it links no document, memory, artifact or other unc entity. */
export function assertAgentDocumentBodyCitesNoEntities(body: string): void {
  const [ref] = markdownEntityRefs(body);
  if (ref !== undefined) {
    throw new McpToolError(
      `Document body cites \`${ref}\`. A document stands alone: write the content inline instead of linking documents, memories, artifacts or other unc entities.`,
    );
  }
}

function assertRationale(rationale: string): string {
  const normalized = rationale.trim();
  if (normalized.length === 0) {
    throw new McpToolError("rationale is required for every document mutation");
  }
  if (normalized.length > DOCUMENT_RATIONALE_MAX) {
    throw new McpToolError(
      `rationale is ${String(normalized.length)} characters, over the ${String(DOCUMENT_RATIONALE_MAX)} limit`,
    );
  }
  return normalized;
}

function actorFromSession(session: ResolvedMcpSession): AgentDocumentActor {
  return {
    kind: "agent",
    privateTask: isManagerTask({ kind: session.taskKind, workflowId: session.workflowId }),
    projectId: session.projectId,
    taskId: session.taskId,
    agentId: session.agentId,
  };
}

function humanActor(actor: HumanDocumentActor): HumanDocumentMutationActor {
  return { kind: "human", ...actor };
}

function documentDiff(
  beforeDoc: Pick<DocumentRow, "title" | "kind" | "placement" | "body"> | null,
  afterDoc: Pick<DocumentRow, "title" | "kind" | "placement" | "body"> | null,
  taskChange?: { old: string; new: string },
): DocumentChangelogDiff {
  const beforeBody = beforeDoc?.body ?? "";
  const afterBody = afterDoc?.body ?? "";
  return {
    type: "document",
    ...(beforeDoc?.title !== afterDoc?.title
      ? { title: { old: beforeDoc?.title ?? null, new: afterDoc?.title ?? null } }
      : {}),
    ...(beforeDoc?.kind !== afterDoc?.kind
      ? { kind: { old: beforeDoc?.kind ?? null, new: afterDoc?.kind ?? null } }
      : {}),
    ...(beforeDoc !== null && afterDoc !== null && beforeDoc.placement !== afterDoc.placement
      ? { placement: { old: beforeDoc.placement, new: afterDoc.placement } }
      : {}),
    ...(taskChange !== undefined ? { task: taskChange } : {}),
    ...(beforeBody !== afterBody
      ? { body: { patch: createTwoFilesPatch("body", "body", beforeBody, afterBody) } }
      : {}),
  };
}

async function insertDocumentChangelog(
  tx: Tx,
  actor: DocumentMutationActor,
  input: {
    action: DocumentChangelogAction;
    beforeDoc: DocumentRow | null;
    afterDoc: DocumentRow | null;
    document: LiveDocumentRow;
    version: number;
    rationale: string;
    taskChange?: { old: string; new: string };
  },
): Promise<void> {
  await tx.insert(documentChangelog).values({
    id: ulid(),
    projectId: input.document.projectId,
    documentId: input.document.id,
    documentIdSnapshot: input.document.id,
    documentSeq: input.document.seq,
    documentVersion: input.version,
    taskId:
      actor.kind === "agent" || actor.kind === "proposal" ? actor.taskId : input.document.taskId,
    agentId: actor.kind === "agent" || actor.kind === "proposal" ? actor.agentId : null,
    userId:
      actor.kind === "human" || actor.kind === "provider" || actor.kind === "proposal"
        ? actor.userId
        : null,
    action: input.action,
    diff: documentDiff(input.beforeDoc, input.afterDoc, input.taskChange),
    rationale: input.rationale,
  });
}

function revisionActorValues(actor: DocumentMutationActor): {
  actorUserId: string | null;
  actorAgentId: number | null;
  actingTaskId: string | null;
  sourceKind: DocumentRevisionSourceKind;
} {
  if (actor.kind === "agent" || actor.kind === "proposal") {
    return {
      actorUserId: actor.kind === "proposal" ? actor.userId : null,
      actorAgentId: actor.agentId,
      actingTaskId: actor.kind === "agent" && actor.privateTask ? null : actor.taskId,
      sourceKind: "agent",
    };
  }
  if (actor.kind === "human") {
    return {
      actorUserId: actor.userId,
      actorAgentId: null,
      actingTaskId: null,
      sourceKind: "user",
    };
  }
  return {
    actorUserId: actor.userId,
    actorAgentId: null,
    actingTaskId: null,
    sourceKind: "provider",
  };
}

/** `sha256:` over `title + "\n" + body` — the identity a revision is compared by. */
function revisionContentHash(title: string, body: string): string {
  return `sha256:${createHash("sha256").update(`${title}\n${body}`).digest("hex")}`;
}

/**
 * Write the exact revision of `document` as it stands: `canonicalMarkdown` is
 * the body verbatim, so a revision reads back byte-for-byte as the store.
 */
async function insertExactRevision(
  tx: Tx,
  actor: DocumentMutationActor,
  input: {
    document: LiveDocumentRow;
    rationale: string;
    revisionId?: string;
    updatePointer?: boolean;
    excludedResultAttemptId?: string;
    /**
     * The document's kind before this write, or null for a create. A write that
     * makes the document `canvas` asks for a Canvas binding with `canvasHostTaskId`
     * as the host.
     */
    previousKind?: string | null;
    canvasHostTaskId?: string | null;
  },
): Promise<RevisionRow> {
  if (actor.kind !== "provider") assertDocumentBodyHasNoAttachments(input.document.body);
  const id = input.revisionId ?? `revision_${ulid()}`;
  const [revision] = await tx
    .insert(documentRevisions)
    .values({
      id,
      projectId: input.document.projectId,
      documentId: input.document.id,
      version: input.document.version,
      canonicalMarkdown: input.document.body,
      contentHash: revisionContentHash(input.document.title, input.document.body),
      title: input.document.title,
      kind: input.document.kind,
      ...revisionActorValues(actor),
      rationale: input.rationale,
    })
    .returning();
  if (!revision) throw new McpToolError("failed to write exact document revision");
  if (input.updatePointer !== false) {
    const updated = await tx
      .update(documents)
      .set({ currentRevisionId: revision.id })
      .where(
        and(eq(documents.id, input.document.id), eq(documents.version, input.document.version)),
      )
      .returning({ id: documents.id });
    if (updated.length !== 1) throw new McpToolError("document revision pointer conflict");
    // The document row is held here, so no task row may follow it: the
    // drainer invalidates every including task after the commit.
    await armResultInputInvalidationIntent(tx, {
      source: "document_revision",
      projectId: input.document.projectId,
      documentId: input.document.id,
      revisionId: revision.id,
      ...(input.excludedResultAttemptId === undefined
        ? {}
        : { excludedAttemptId: input.excludedResultAttemptId }),
    });
  }
  // The document's owned bindings follow its current revision in the same
  // transaction.
  await syncDesiredDocumentRevision(tx, {
    projectId: input.document.projectId,
    documentId: input.document.id,
    skipLocked: true,
  });
  // A plain insert: it locks no existing row, so it is safe while the
  // document row is held.
  const becameCanvas =
    input.previousKind !== undefined &&
    input.previousKind !== CANVAS_DOCUMENT_KIND_NAME &&
    input.document.kind === CANVAS_DOCUMENT_KIND_NAME;
  await requestCanvasSync(tx, [
    {
      projectId: input.document.projectId,
      documentId: input.document.id,
      hostTaskId: becameCanvas ? (input.canvasHostTaskId ?? null) : null,
      // A revision write changes content only, so it never cuts a binding's
      // failure backoff short.
      access: false,
    },
  ]);
  return revision;
}

/**
 * Resolve a kind name against the project's own vocabulary.
 *
 * The composite foreign key on `(project_id, kind)` would reject an unknown
 * name anyway, but as a bare 23503 — which tells an agent nothing about what it
 * should have passed. This runs first so the refusal names the alternatives.
 *
 * When it guards a write it MUST run inside that write's transaction: a kind can
 * be deleted between a check outside and an insert inside. A read filter has
 * nothing to race and passes the plain handle.
 */
async function assertKind(
  tx: AppDb | Tx,
  projectId: string,
  kind: string | undefined,
): Promise<string | undefined> {
  if (kind === undefined) return undefined;
  const [row] = await tx
    .select({ name: documentKinds.name })
    .from(documentKinds)
    .where(and(eq(documentKinds.projectId, projectId), eq(documentKinds.name, kind)))
    .limit(1);
  if (row) return row.name;
  const available = await tx
    .select({ name: documentKinds.name })
    .from(documentKinds)
    .where(eq(documentKinds.projectId, projectId));
  const names = available
    .map((k) => k.name)
    .sort()
    .join(", ");
  throw new McpToolError(`unknown kind "${kind}" — one of: ${names}`);
}

/**
 * The kind a write lands under. An omitted kind is not a free pass: `general` is
 * resolved through the same lookup, so a project somehow missing its seeded row
 * refuses with the same actionable error rather than a raw FK violation.
 */
async function resolveKind(
  tx: AppDb | Tx,
  projectId: string,
  kind: string | undefined,
): Promise<string> {
  const resolved = await assertKind(tx, projectId, kind ?? GENERAL_DOCUMENT_KIND_NAME);
  if (resolved === undefined) throw new McpToolError("document kind is required");
  return resolved;
}

export interface NativeDocumentProposalSnapshot {
  documentId: string;
  baseRevisionId: string | null;
  title: string;
  kind: string;
  canonicalMarkdown: string;
  rationale: string;
  actingTaskId: string;
  authorAgentId: number | null;
  proposalAttribution?: {
    creatorWireName: string;
    sourceTaskNumber: number | null;
    sourceTaskTitle: string | null;
    acceptingUserId: string | null;
  };
  /**
   * The accepted snapshot also moves the document into the Library
   * (`placement='library'`, no `task_id`) in the same version.
   */
  moveToLibrary?: boolean;
  providerKindOnly?: {
    bindingId: string;
    baseObservationId: string;
    /** The accepting attempt, which this application's own observation must not stale. */
    excludedResultAttemptId: string;
  };
}

/**
 * A kind-only application's base observation names the proposal's base
 * revision, or a revision with the same title and body (a promotion's copy).
 */
async function kindOnlyBaseObserved(
  tx: Tx,
  input: Pick<NativeDocumentProposalSnapshot, "documentId" | "baseRevisionId">,
  providerKindOnly: NonNullable<NativeDocumentProposalSnapshot["providerKindOnly"]>,
  observation: { documentRevisionId: string },
): Promise<boolean> {
  if (input.baseRevisionId === null) return false;
  if (observation.documentRevisionId === input.baseRevisionId) return true;
  const [base] = await tx
    .select({
      id: documentRevisions.id,
      title: documentRevisions.title,
      canonicalMarkdown: documentRevisions.canonicalMarkdown,
    })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, input.documentId),
        eq(documentRevisions.id, input.baseRevisionId),
      ),
    )
    .limit(1);
  if (!base) return false;

  return observationMatchesBaseRevision(tx, {
    observationId: providerKindOnly.baseObservationId,
    bindingId: providerKindOnly.bindingId,
    documentId: input.documentId,
    base,
  });
}

/**
 * Commit one preflighted proposal snapshot. The Result application transaction
 * owns authority, ordering, proposal state, events, and frozen-input
 * invalidation; this helper owns the canonical document revision and changelog
 * write shared with direct native mutations.
 */
export async function applyNativeDocumentProposalSnapshotInTransaction(
  tx: Tx,
  input: NativeDocumentProposalSnapshot,
): Promise<{ document: LiveDocumentRow; revision: RevisionRow; action: "create" | "update" }> {
  assertTitle(input.title);
  const body = assertBody(input.canonicalMarkdown);
  // Bindings lock before the document, the order deletion detaches them in.
  const [binding] = await tx
    .select()
    .from(documentBindings)
    .where(
      and(eq(documentBindings.documentId, input.documentId), eq(documentBindings.state, "live")),
    )
    .for("share")
    .limit(1);
  const [locked] = await tx
    .select()
    .from(documents)
    .where(eq(documents.id, input.documentId))
    .for("update")
    .limit(1);
  if (!locked) throw new McpToolError("document proposal target is unavailable");
  if (binding && binding.id !== input.providerKindOnly?.bindingId) {
    throw new McpToolError("provider-backed document proposal requires leased application");
  }
  if ((binding === undefined) !== (input.providerKindOnly === undefined)) {
    throw new McpToolError("provider document kind application binding changed");
  }
  const [baseObservation] = input.providerKindOnly
    ? await tx
        .select()
        .from(documentObservations)
        .where(
          and(
            eq(documentObservations.id, input.providerKindOnly.baseObservationId),
            eq(documentObservations.bindingId, input.providerKindOnly.bindingId),
            eq(documentObservations.documentId, locked.id),
            eq(documentObservations.availability, "available"),
          ),
        )
        .for("share")
        .limit(1)
    : [];
  if (
    input.providerKindOnly &&
    (!binding ||
      binding.currentObservationId !== input.providerKindOnly.baseObservationId ||
      !baseObservation ||
      baseObservation.verifiedCurrentAt === null ||
      !(await kindOnlyBaseObserved(tx, input, input.providerKindOnly, baseObservation)))
  ) {
    throw new McpToolError("provider document kind application base changed");
  }
  const kind = await resolveKind(tx, locked.projectId, input.kind);
  const action = input.baseRevisionId === null ? "create" : "update";
  if (action === "create") {
    if (
      locked.state !== "reserved" ||
      locked.currentRevisionId !== null ||
      locked.version !== null
    ) {
      throw new McpToolError("document proposal base is no longer current");
    }
  } else if (
    locked.state !== "live" ||
    locked.currentRevisionId !== input.baseRevisionId ||
    locked.version === null
  ) {
    throw new McpToolError("document proposal base is no longer current");
  }

  const version = action === "create" ? 1 : (locked.version ?? 0) + 1;
  const revisionId = `revision_${ulid()}`;
  const [updated] = await tx
    .update(documents)
    .set({
      state: "live",
      currentRevisionId: revisionId,
      title: input.title,
      kind,
      body,
      version,
      ...(input.moveToLibrary ? { placement: "library" as const, taskId: null } : {}),
      updatedByAgentId: input.authorAgentId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documents.id, locked.id),
        eq(documents.state, locked.state),
        input.baseRevisionId === null
          ? isNull(documents.currentRevisionId)
          : eq(documents.currentRevisionId, input.baseRevisionId),
      ),
    )
    .returning();
  if (!updated) throw new McpToolError("document proposal base is no longer current");
  const live = requireLiveDocument(updated);
  if (input.authorAgentId === null && !input.proposalAttribution)
    throw new McpToolError("document proposal author is unavailable");
  const actor: DocumentMutationActor =
    input.proposalAttribution || input.authorAgentId === null
      ? {
          kind: "proposal",
          projectId: live.projectId,
          taskId: input.actingTaskId,
          agentId: input.authorAgentId,
          userId: input.proposalAttribution?.acceptingUserId ?? null,
        }
      : {
          kind: "agent",
          projectId: live.projectId,
          taskId: input.actingTaskId,
          agentId: input.authorAgentId,
        };
  const rationale = input.proposalAttribution
    ? formatGoalDocumentPublicationAttribution({
        ...input.proposalAttribution,
        rationale: input.rationale,
      })
    : input.rationale;
  const revision = await insertExactRevision(tx, actor, {
    document: live,
    rationale,
    revisionId,
    updatePointer: false,
    previousKind: action === "create" ? null : locked.kind,
    canvasHostTaskId: input.actingTaskId,
  });
  await insertDocumentChangelog(tx, actor, {
    action,
    beforeDoc: action === "create" ? null : requireLiveDocument(locked),
    afterDoc: live,
    document: live,
    version,
    rationale,
  });
  if (input.providerKindOnly && binding && baseObservation) {
    const observationId = `document_observation_${ulid()}`;
    const observationNumber = await allocateProjectOwnedSerial(tx, live.projectId, "observation");
    await tx.insert(documentObservations).values({
      id: observationId,
      projectId: live.projectId,
      number: observationNumber,
      bindingId: binding.id,
      documentId: live.id,
      documentRevisionId: revision.id,
      providerRevisionToken: baseObservation.providerRevisionToken,
      providerContentHash: baseObservation.providerContentHash,
      providerMetadata: baseObservation.providerMetadata,
      cause: "result_document_kind_application",
      providerActorExternalId: baseObservation.providerActorExternalId,
      mappedUserId: baseObservation.mappedUserId,
      observedAt: baseObservation.observedAt,
      verifiedCurrentAt: new Date(),
      availability: "available",
    });
    const advanced = await tx
      .update(documentBindings)
      .set({
        currentObservationId: observationId,
        documentBindingRevision: binding.documentBindingRevision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(documentBindings.id, binding.id),
          eq(documentBindings.state, "live"),
          eq(documentBindings.currentObservationId, baseObservation.id),
          eq(documentBindings.documentBindingRevision, binding.documentBindingRevision),
        ),
      )
      .returning({ id: documentBindings.id });
    if (advanced.length !== 1) {
      throw new McpToolError("provider document kind application binding changed");
    }
    await armObservationInvalidationIntent(tx, {
      projectId: live.projectId,
      documentId: live.id,
      bindingId: binding.id,
      excludedAttemptId: input.providerKindOnly.excludedResultAttemptId,
      change: { kind: "advance", observationId },
    });
  }
  return { document: live, revision, action };
}

/**
 * Move a live document into the Library as its own version inside the caller's
 * Result application transaction: `placement='library'`, no `task_id`, the next
 * version with an exact revision of the unchanged content, and a `promote`
 * changelog row. The caller holds the document row and its bindings and has
 * already committed the accepted revision; `excludedResultAttemptId` keeps this
 * revision from invalidating the accepting attempt. `source_task_id` stays.
 */
export async function moveAcceptedDocumentToLibraryInTransaction(
  tx: Tx,
  input: {
    documentId: string;
    actingTaskId: string;
    authorAgentId: number;
    rationale: string;
    excludedResultAttemptId: string;
  },
): Promise<{ document: LiveDocumentRow; revision: RevisionRow }> {
  const rationale = assertRationale(input.rationale);
  const [locked] = await tx
    .select()
    .from(documents)
    .where(eq(documents.id, input.documentId))
    .for("update")
    .limit(1);
  if (!locked) throw new McpToolError("accepted document is unavailable");
  const before = requireLiveDocument(locked);
  if (before.placement === "library") {
    throw new McpToolError("accepted document is already in the library");
  }
  const version = before.version + 1;
  const [updated] = await tx
    .update(documents)
    .set({
      placement: "library",
      taskId: null,
      version,
      updatedByAgentId: input.authorAgentId,
      updatedAt: new Date(),
    })
    .where(and(eq(documents.id, before.id), eq(documents.version, before.version)))
    .returning();
  if (!updated) throw new McpToolError("accepted document changed before its Library move");
  const live = requireLiveDocument(updated);
  const actor: AgentDocumentActor = {
    kind: "agent",
    projectId: live.projectId,
    taskId: input.actingTaskId,
    agentId: input.authorAgentId,
  };
  const revision = await insertExactRevision(tx, actor, {
    document: live,
    rationale,
    excludedResultAttemptId: input.excludedResultAttemptId,
  });
  const after: LiveDocumentRow = { ...live, currentRevisionId: revision.id };
  await insertDocumentChangelog(tx, actor, {
    action: "promote",
    beforeDoc: before,
    afterDoc: after,
    document: before,
    version,
    rationale,
  });
  return { document: after, revision };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Event emission                                                           */
/* ————————————————————————————————————————————————————————————————————————— */

async function emitDocumentUpdated(
  db: AppDb,
  session: ResolvedMcpSession,
  doc: {
    id: string;
    projectId: string;
    taskId: string | null;
    seq: number;
    title: string;
    kind: string;
    version: number;
  },
  opts: { action: "created" | "updated" | "patched" },
): Promise<void> {
  const updateEvent: Parameters<typeof appendTaskEvent>[1] = {
    taskId: session.taskId,
    agentId: session.agentId,
    eventType: "DocumentUpdated",
    source: "agent",
    payload: {
      type: "DocumentUpdated",
      documentId: doc.id,
      documentProjectId: doc.projectId,
      documentSeq: doc.seq,
      title: doc.title,
      kind: doc.kind,
      version: doc.version,
      action: opts.action,
      text: doc.title,
    },
  };
  if ("$client" in db) {
    // A root-handle write has already committed. Do not report it as failed.
    try {
      await appendTaskEvent(db, updateEvent);
    } catch (err) {
      console.error(`[documents] DocumentUpdated journal failed for ${doc.id}:`, err);
    }
  } else {
    // Slack summary admission reads this journal as its activity witness. A
    // fenced edit must commit with the witness; no insert error is an
    // expected refusal, so let the owning transaction roll back or retry.
    const journal = await appendTaskEvent(db, updateEvent);
    if (!journal) throw new Error("DocumentUpdated journal insert returned no row");
  }

  // Project document lists/details are not task snapshot slices. Publish their
  // freshness independently of the fallible journal branch above so a
  // committed write remains visible even when `appendTaskEvent` fails.
  await publishDocumentChanged(db, doc.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [doc.id],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  create                                                                   */
/* ————————————————————————————————————————————————————————————————————————— */

export interface CreateDocumentInput {
  title: string;
  kind?: string;
  body?: string;
  rationale: string;
  placement?: DocumentPlacement;
  task_id?: string;
}

interface NativeDocumentMutationOutcome {
  command: DocumentProposalMutationCommand;
  requestHash: string;
  operation: "create" | "update";
}

interface ProviderDocumentMutationOutcome extends NativeDocumentMutationOutcome {
  operation: "update";
  recordResultRef: (resultRef: string) => void;
}

async function assertFreshNativeDocumentMutationAuthority(
  tx: Tx,
  session: ResolvedMcpSession,
): Promise<void> {
  if (session.source !== "runtime") return;
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, session.agentId),
        eq(agents.taskId, session.taskId),
        eq(agents.wireName, session.agentWire),
        eq(agents.executionGeneration, session.executionGeneration),
      ),
    )
    .limit(1)
    .for("share");
  if (!agent) throw new McpToolError("document agent is no longer authorized for this task");
}

const MANAGER_DOCUMENT_TASK_KINDS = ["regular", "goal", "collab"] as const;

async function resolveManagerDocumentSourceTask(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  taskRefValue: string,
) {
  const ref = parseUncRef(taskRefValue);
  if (ref?.kind !== "task" || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError("invalid task_id");
  }
  const [task] = await db
    .select({ id: tasks.id, number: tasks.number, title: tasks.title, kind: tasks.kind })
    .from(tasks)
    .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, ref.taskNumber)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task || !(MANAGER_DOCUMENT_TASK_KINDS as readonly string[]).includes(task.kind)) {
    throw new McpToolError("task not found");
  }
  return task;
}

export async function mcpCreateDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: CreateDocumentInput,
  nativeOutcome?: NativeDocumentMutationOutcome,
): Promise<DocumentView> {
  const rationale = assertRationale(input.rationale);
  const actor = actorFromSession(session);
  assertTitle(input.title);
  const body = assertBody(input.body ?? "");
  const managerPlacement = input.placement;
  if (hasManagerAuthority(session)) {
    if (managerPlacement === undefined) throw new McpToolError("placement is required");
    if (managerPlacement === "task" && input.task_id === undefined) {
      throw new McpToolError("task_id is required for task placement");
    }
    if (managerPlacement === "library" && input.task_id !== undefined) {
      throw new McpToolError("library documents do not take a task_id");
    }
  } else if (managerPlacement !== undefined || input.task_id !== undefined) {
    throw new McpToolError("only managers may choose document placement");
  }
  const recordManagerTaskId =
    nativeOutcome !== undefined &&
    session.source === "runtime" &&
    session.role === "coordinator" &&
    !session.isValidator &&
    isManagerTask({ kind: session.taskKind, workflowId: session.workflowId }) &&
    input.task_id === undefined;
  const documentId = ulid();
  const revisionId = `revision_${ulid()}`;

  let created: LiveDocumentRow | null = null;
  for (let attempt = 1; attempt <= MAX_SEQ_ATTEMPTS && created === null; attempt++) {
    try {
      created = await db.transaction(async (tx) => {
        if (nativeOutcome) await assertFreshNativeDocumentMutationAuthority(tx, session);
        await lockProjectInsertFence(tx, session.projectId);
        const sourceTask = hasManagerAuthority(session)
          ? input.task_id === undefined
            ? null
            : await resolveManagerDocumentSourceTask(tx, session, input.task_id)
          : ((
              await tx
                .select({ id: tasks.id, number: tasks.number, title: tasks.title })
                .from(tasks)
                .where(and(eq(tasks.id, session.taskId), eq(tasks.projectId, session.projectId)))
                .for(TASK_ROW_LOCK)
                .limit(1)
            )[0] ?? null);
        if (!hasManagerAuthority(session) && sourceTask === null) {
          throw new McpToolError("source task not found");
        }
        const kind = await resolveKind(tx, session.projectId, input.kind);
        const [counts] = await tx
          .select({ total: sql<number>`COUNT(*)::int` })
          .from(documents)
          .where(eq(documents.projectId, session.projectId));
        if ((counts?.total ?? 0) >= DOCUMENT_LIMITS.documentsPerProject) {
          throw new McpToolError(
            `project already has ${String(DOCUMENT_LIMITS.documentsPerProject)} documents — the per-project limit`,
          );
        }
        const seq = await allocateProjectOwnedSerial(tx, session.projectId, "document");
        const docRows = await tx
          .insert(documents)
          .values({
            id: documentId,
            projectId: session.projectId,
            taskId: sourceTask?.id ?? null,
            managerTaskId: recordManagerTaskId ? session.taskId : null,
            placement: managerPlacement ?? "task",
            sourceTaskId: sourceTask?.id ?? null,
            sourceTaskNumber: sourceTask?.number ?? null,
            sourceTaskTitle: sourceTask?.title ?? null,
            currentRevisionId: revisionId,
            retentionState: "ordinary",
            seq,
            kind,
            title: input.title,
            body,
            version: 1,
            createdByAgentId: session.agentId,
            updatedByAgentId: session.agentId,
          })
          .returning();
        const doc = docRows[0];
        if (!doc) throw new McpToolError("failed to create document");
        const liveDoc = requireLiveDocument(doc);
        await insertExactRevision(tx, actor, {
          document: liveDoc,
          rationale,
          revisionId,
          updatePointer: false,
          previousKind: null,
          canvasHostTaskId: sourceTask?.id ?? null,
        });
        await insertDocumentChangelog(tx, actor, {
          action: "create",
          beforeDoc: null,
          afterDoc: liveDoc,
          document: liveDoc,
          version: liveDoc.version,
          rationale,
        });
        if (nativeOutcome) {
          await insertDocumentMutationOutcome(tx, session, {
            commandId: nativeOutcome.command.commandId,
            requestHash: nativeOutcome.requestHash,
            operation: nativeOutcome.operation,
            resultRef: formatDocumentRevisionRef(session.projectSlug, liveDoc.seq, liveDoc.version),
          });
        }
        return liveDoc;
      });
    } catch (err) {
      if (err instanceof DocumentMutationOutcomeInsertLostError) throw err;
      // ONLY a lost seq race is retryable. Anything else (a NUL byte in the
      // title, an oversize body) is deterministic and would otherwise burn five
      // full transactions before surfacing the same error.
      const cause = describeDbError(err);
      const lostSeqRace =
        cause?.code === "23505" && cause.constraint === "documents_project_seq_uidx";
      if (!lostSeqRace || attempt >= MAX_SEQ_ATTEMPTS) throw err;
    }
  }
  // Unreachable — the loop rethrows on its last attempt; this narrows the type.
  if (created === null) throw new McpToolError("failed to allocate a document id");

  await emitDocumentUpdated(db, session, created, { action: "created" });
  return toView(db, created, {
    actingTaskId: session.taskId,
    projectSlug: session.projectSlug,
  });
}

/** Direct native create with one atomically persisted replay outcome. */
export async function mcpCreateNativeDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: CreateDocumentProposalInput,
  command: DocumentProposalMutationCommand,
): Promise<{ result_ref: string }> {
  const requestHash = hashDocumentMutationRequest("create_document", input, command.requestPath);
  const replay = await replayDocumentMutationOutcome(db, session, command.commandId, requestHash);
  if (replay) return replay;
  assertSlackDirectWriteKind(session, {
    current: null,
    resulting: input.kind ?? GENERAL_DOCUMENT_KIND_NAME,
  });
  try {
    const created = await mcpCreateDocument(
      db,
      session,
      hasManagerAuthority(session) ? { ...input, placement: "library" } : input,
      { command, requestHash, operation: "create" },
    );
    return { result_ref: created.resultRef };
  } catch (error) {
    if (error instanceof DocumentMutationOutcomeInsertLostError) {
      const winner = await replayDocumentMutationOutcome(
        db,
        session,
        command.commandId,
        requestHash,
      );
      if (winner) return winner;
      throw new McpToolError("document mutation outcome could not be reloaded");
    }
    const committed = await replayDocumentMutationOutcome(
      db,
      session,
      command.commandId,
      requestHash,
    );
    if (committed) return committed;
    throw error;
  }
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  read                                                                     */
/* ————————————————————————————————————————————————————————————————————————— */

export async function mcpGetDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { document_id: string },
): Promise<DocumentView> {
  const doc = await resolveDocument(db, session, input.document_id);
  return toView(db, doc, {
    actingTaskId: session.taskId,
    projectSlug: session.projectSlug,
  });
}

export async function mcpGetExactDocumentRevision(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { document_id: string; revision_id: string },
): Promise<ExactDocumentRevisionView> {
  const document = await resolveDocument(db, session, input.document_id);
  const revisionRef = parseUncRef(input.revision_id);
  if (
    revisionRef?.kind !== "documentRevision" ||
    revisionRef.projectSlug !== session.projectSlug ||
    revisionRef.documentSequence !== document.seq
  ) {
    throw new McpToolError("invalid document revision ref");
  }
  const [revision] = await db
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.projectId, session.projectId),
        eq(documentRevisions.documentId, document.id),
        eq(documentRevisions.version, revisionRef.revision),
      ),
    )
    .limit(1);
  if (!revision) throw new McpToolError("document revision not found");
  return getExactDocumentRevision(db, {
    projectId: session.projectId,
    projectSlug: session.projectSlug,
    documentWire: input.document_id,
    revisionId: revision.id,
    actingTaskId: session.taskId,
  });
}

export interface ResolvedMcpDocumentRead {
  ref: string;
  title: string;
  kind: string | null;
  source: {
    placement: DocumentPlacement;
    task_ref: string | null;
    backing: "native" | "provider";
  };
  /** Private exact row identity used only to mint a runtime source capability. */
  revisionId: string | null;
  /** Private exact row identity used only to mint a runtime source capability. */
  proposalId: string | null;
  body: string;
}

function toResolvedMcpDocumentRead(exact: ExactDocumentRevisionView): ResolvedMcpDocumentRead {
  return {
    ref: exact.resultRef,
    title: exact.title,
    kind: exact.kind,
    source: {
      placement: exact.placement,
      task_ref: exact.sourceTask.wire,
      backing: exact.backing.kind,
    },
    revisionId: exact.revisionId,
    proposalId: null,
    body: exact.body,
  };
}

/**
 * Resolve one bare or exact document ref to an authorized immutable snapshot.
 * Bare provider reads pull first. Exact reads never contact the provider.
 */
export async function resolveMcpDocumentRead(
  db: AppDb,
  session: ResolvedMcpSession,
  ref: string,
): Promise<ResolvedMcpDocumentRead> {
  const exactSource = parseDocumentTaskRefSource(ref);
  if (exactSource?.kind === "documentProposal") {
    const proposal = await resolveAuthorizedExactDocumentSnapshot(db, session, exactSource);
    return {
      ref: proposal.ref,
      title: proposal.title,
      kind: proposal.kind,
      source: {
        placement: proposal.placement,
        task_ref: proposal.sourceTaskRef,
        backing: proposal.backing,
      },
      revisionId: null,
      proposalId: proposal.sourceId,
      body: proposal.body,
    };
  }
  const head = await resolveAuthorizedGoalDocumentHeadReadTarget(db, session, ref);
  if (head)
    return {
      ref: head.ref,
      title: head.title,
      kind: head.kind,
      source: { placement: head.placement, task_ref: head.sourceTaskRef, backing: head.backing },
      revisionId: null,
      proposalId: head.sourceId,
      body: head.body,
    };
  const initial = await resolveAuthorizedDocumentReadTarget(db, session, ref);
  let revisionId: string;
  if (initial.requestedVersion !== null) {
    const [revision] = await db
      .select({ id: documentRevisions.id })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, initial.document.projectId),
          eq(documentRevisions.documentId, initial.document.id),
          eq(documentRevisions.version, initial.requestedVersion),
        ),
      )
      .limit(1);
    if (!revision) throw new McpToolError("document revision not found");
    revisionId = revision.id;
  } else {
    const binding = await loadLiveBinding(db, initial.document.id);
    if (binding !== null) {
      await assertProviderDocumentCapabilities(db, binding, [
        "document_read",
        "document_reconcile",
      ]);
      if (binding.accountIntegrationId === null)
        throw new McpToolError("provider-backed document is unavailable");
      const [integration] = await db
        .select({ provider: accountIntegrations.provider })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, binding.accountIntegrationId))
        .limit(1);
      if (!integration) throw new McpToolError("provider-backed document is unavailable");
      if (integration.provider !== "slack") {
        throw new McpToolError(
          `Live reads are not supported for ${integration.provider}-backed documents`,
        );
      }

      const pulled = await pullEditableSlackCanvasOutlastingLease(db, {
        projectId: initial.document.projectId,
        documentId: initial.document.id,
        actor:
          initial.document.projectId === session.projectId
            ? providerActorFromSession(session)
            : { kind: "system" },
      });
      if (pulled.kind === "busy") {
        throw new McpToolError("provider-backed document is being reconciled; retry in a moment");
      }
      if (pulled.kind === "not_provider_backed") {
        throw new McpToolError("provider-backed document is unavailable");
      }
    }
    const current = await resolveAuthorizedDocumentReadTarget(db, session, ref);
    revisionId = current.document.currentRevisionId;
    if (current.attachment !== null) {
      await advanceDocumentAttachment(db, {
        accountId: session.accountId,
        taskProjectId: session.projectId,
        taskId: session.taskId,
        documentProjectId: current.document.projectId,
        documentId: current.document.id,
        revisionId,
        expectedConsumedRevisionId: initial.attachment?.consumedRevisionId,
        actor:
          hasManagerAuthority(session) && session.userId !== undefined
            ? { kind: "user", id: session.userId }
            : { kind: "agent", id: session.agentId },
        source: "generic_read",
        scheduleCoordinatorNotice: true,
      });
    }
  }

  // Final authorization and the body read share one transaction. Revocation
  // takes the same task/document owner locks and therefore cannot slip between
  // the authority check and an inline client-MCP disclosure.
  return db.transaction(async (tx) => {
    const current = await resolveAuthorizedDocumentReadTarget(tx, session, ref, { lock: true });
    const exact = await getExactDocumentRevision(tx, {
      projectId: current.document.projectId,
      projectSlug: current.project.slug,
      documentWire: formatDocumentRef(current.project.slug, current.document.seq),
      revisionId,
      actingTaskId: session.taskId,
    });
    return toResolvedMcpDocumentRead(exact);
  });
}

export interface DocumentListEntry {
  id: string;
  title: string;
  kind: string;
  version: number;
  task: string | null;
  placement: DocumentPlacement;
  revision_id: string;
  backing: DocumentAuthorityProjection["backing"];
  source_task: { id: string | null; wire: string | null; title: string | null };
  attachment: DocumentAuthorityProjection["attachment"];
  access: DocumentAuthorityProjection["access"];
  retention: DocumentAuthorityProjection["retention"];
  result_ref: string;
  updated_at: string;
}

export async function mcpListDocuments(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { scope?: "task" | "project"; kind?: string; task_id?: string; query?: string },
): Promise<{ documents: DocumentListEntry[] }> {
  const searchQuery = input.query?.trim();
  const conditions: SQL[] = [eq(documents.state, "live")];
  let taskScopeId: string | undefined;
  if (input.task_id !== undefined) {
    const taskRef = parseUncRef(input.task_id);
    if (taskRef?.kind !== "task" || taskRef.projectSlug !== session.projectSlug) {
      throw new McpToolError(
        `invalid task_id "${input.task_id}" — expected a task ref in this project`,
      );
    }
    const taskNumber = taskRef.taskNumber;
    const [task] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.projectId, session.projectId),
          eq(tasks.number, taskNumber),
          mcpTaskVisibleSql(session.taskId, tasks),
        ),
      )
      .limit(1);
    if (!task) {
      throw new McpToolError(`task ${input.task_id} not found in this project`);
    }
    taskScopeId = task.id;
  } else if ((input.scope ?? "task") === "task") {
    taskScopeId = session.taskId;
  }
  if (taskScopeId !== undefined) {
    const currentTaskAttachment =
      taskScopeId === session.taskId
        ? sql`OR EXISTS (
            SELECT 1 FROM ${taskAttachments} a
            WHERE a.account_id = ${session.accountId}
              AND a.task_project_id = ${session.projectId}
              AND a.task_id = ${session.taskId}
              AND a.source_project_id = ${documents.projectId}
              AND a.document_id = ${documents.id}
              AND a.revoked_at IS NULL AND NOT a.origin_pending AND a.kind = 'document'
          )`
        : sql``;
    conditions.push(
      sql`((${documents.projectId} = ${session.projectId} AND ${documents.sourceTaskId} = ${taskScopeId}) ${currentTaskAttachment})`,
    );
  } else {
    // A document a member deleted from the Library is not discoverable project-wide.
    conditions.push(eq(documents.projectId, session.projectId), notReleasedSql());
  }
  if (input.kind !== undefined) {
    if (taskScopeId === undefined) await assertKind(db, session.projectId, input.kind);
    conditions.push(eq(documents.kind, input.kind));
  }
  if (searchQuery !== undefined && searchQuery !== "") {
    conditions.push(sql`${documents.searchVec} @@ ${buildSearchTsQueries(searchQuery).match}`);
  }

  const rows = await db
    .select({
      id: documents.id,
      projectId: documents.projectId,
      seq: documents.seq,
      title: documents.title,
      kind: documents.kind,
      version: documents.version,
      placement: documents.placement,
      sourceTaskId: documents.sourceTaskId,
      sourceTaskNumber: documents.sourceTaskNumber,
      sourceTaskTitle: documents.sourceTaskTitle,
      currentRevisionId: documents.currentRevisionId,
      retentionState: documents.retentionState,
      updatedAt: documents.updatedAt,
      projectSlug: projects.slug,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(and(...conditions))
    .orderBy(sql`${documents.updatedAt} DESC`)
    .limit(LIST_LIMIT);
  const authority = await loadDocumentAuthorityProjections(db, rows, session.taskId);
  const sourceTaskIds = rows.flatMap((row) => (row.sourceTaskId ? [row.sourceTaskId] : []));
  const sourceTasks = sourceTaskIds.length
    ? await db.select().from(tasks).where(inArray(tasks.id, sourceTaskIds))
    : [];
  const sourceById = new Map(sourceTasks.map((task) => [task.id, task]));

  return {
    documents: rows.map((r) => {
      const projection = authority.get(r.id);
      if (!projection) throw new McpToolError("document authority projection missing");
      if (
        r.title === null ||
        r.kind === null ||
        r.version === null ||
        r.currentRevisionId === null
      ) {
        throw new McpToolError("reserved document escaped the live list gate");
      }
      return {
        id: formatDocumentRef(r.projectSlug, r.seq),
        title: r.title,
        kind: r.kind,
        version: r.version,
        task: sourceTaskRef(r.projectSlug, r.sourceTaskNumber),
        placement: r.placement,
        revision_id: formatDocumentRevisionRef(r.projectSlug, r.seq, r.version),
        backing: projection.backing,
        source_task: {
          id: r.sourceTaskId,
          wire: sourceTaskRef(r.projectSlug, r.sourceTaskNumber),
          title:
            r.sourceTaskTitle === null
              ? null
              : composeTaskTitleSnapshotForAgent(
                  r.sourceTaskTitle,
                  sourceById.get(r.sourceTaskId ?? "") ?? null,
                ),
        },
        attachment: projection.attachment,
        access: projection.access,
        retention: projection.retention,
        result_ref: formatDocumentRevisionRef(r.projectSlug, r.seq, r.version),
        updated_at: r.updatedAt.toISOString(),
      };
    }),
  };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Canvas-backed agent writes                                               */
/* ————————————————————————————————————————————————————————————————————————— */

export function providerActorFromSession(
  session: ResolvedMcpSession,
  documentProjectId = session.projectId,
): Exclude<ProviderBindingAuthorityActor, { kind: "system" }> {
  if (hasManagerAuthority(session)) {
    if (!session.userId) throw new McpToolError("manager user authority is unavailable");
    return { kind: "user", userId: session.userId };
  }
  return {
    kind: "agent",
    agentId: session.agentId,
    taskId: session.taskId,
    ...(documentProjectId === session.projectId ? {} : { taskProjectId: session.projectId }),
    taskCycle: session.taskState.cycle,
    executionGeneration: session.executionGeneration,
  };
}

/**
 * Hand a proposal to the Canvas mutation service and turn its outcome into the
 * document view or the conflict the agent has to act on. A merge conflict is
 * reported as an error rather than a soft result: the agent's next move is to
 * re-read and re-apply, and a result it skims past would not prompt that.
 */
async function writeThroughCanvas(
  db: AppDb,
  session: ResolvedMcpSession,
  tool: "patch_document" | "update_document",
  action: "patched" | "updated",
  doc: LiveDocumentRow,
  input: {
    projectId: string;
    projectSlug: string;
    baseRevisionId: string;
    baseObservationId: string;
    expectedVersion?: number;
    rationale: string;
    proposed: { title: string; body: string };
    mutationOutcome?: ProviderDocumentMutationOutcome;
  },
): Promise<DocumentView> {
  const wire = `document ${String(doc.seq)}`;

  const outcome = await mutateEditableSlackCanvas(db, {
    projectId: input.projectId,
    documentId: doc.id,
    baseRevisionId: input.baseRevisionId,
    baseObservationId: input.baseObservationId,
    commandId: input.mutationOutcome?.command.commandId ?? `mcp:${tool}:${ulid()}`,
    ...(input.mutationOutcome
      ? { documentMutationRequestHash: input.mutationOutcome.requestHash }
      : {}),
    expectedDocumentVersion: input.expectedVersion,
    rationale: input.rationale,
    proposed: input.proposed,
    actor: providerActorFromSession(session, input.projectId),
  });
  if (outcome.kind !== "saved") {
    if (outcome.kind === "stale_version") {
      throw new McpToolError(documentUpdateRetryMessage(session.projectSlug, doc.seq));
    }
    const applied =
      outcome.appliedSteps > 0
        ? ` ${String(outcome.appliedSteps)} Canvas step(s) landed before the conflict.`
        : "";
    throw new McpToolError(
      outcome.kind === "conflict"
        ? `conflict: the Slack canvas behind ${wire} changed in ${String(outcome.conflicts.length)} region(s) your edit also touches.${applied} Re-read it through read({ref}) and re-apply your edit onto the current text.`
        : `conflict: the Slack canvas behind ${wire} could not be reconciled with your edit unambiguously.${applied} Re-read it through read({ref}) and re-apply your edit onto the current text.`,
    );
  }
  input.mutationOutcome?.recordResultRef(
    formatDocumentRevisionRef(input.projectSlug, doc.seq, outcome.version),
  );
  const saved = await resolveDocumentById(db, input.projectId, doc.id);
  await emitDocumentUpdated(db, session, saved, { action });
  return toView(db, saved, {
    actingTaskId: session.taskId,
    projectSlug: input.projectSlug,
  });
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  update (whole document, version-gated)                                   */
/* ————————————————————————————————————————————————————————————————————————— */

export interface UpdateDocumentInput {
  document_id: string;
  version: number;
  title?: string;
  kind?: string;
  body?: string;
  rationale: string;
}

function documentUpdateRetryMessage(projectSlug: string, documentSeq: number): string {
  const ref = formatDocumentRef(projectSlug, documentSeq);
  return (
    `conflict: ${ref} changed since the supplied exact revision. Nothing was written. ` +
    `Read it with read({ ref: "${ref}" }), then retry update_document with the returned exact revision ref.`
  );
}

function assertExactVersion(doc: LiveDocumentRow, version: number, projectSlug: string): void {
  if (version !== doc.version) {
    throw new McpToolError(documentUpdateRetryMessage(projectSlug, doc.seq));
  }
}

export async function mcpUpdateDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateDocumentInput,
  nativeOutcome?: NativeDocumentMutationOutcome,
  providerOutcome?: ProviderDocumentMutationOutcome,
  writeTarget?: AuthorizedDocumentWriteTarget,
): Promise<DocumentView> {
  const rationale = assertRationale(input.rationale);
  const actor = actorFromSession(session);
  if (input.title !== undefined) assertTitle(input.title);
  // Presence, not validity: whether a kind was asked for decides the shape of
  // this call. Which kind it resolves to is settled inside the transaction that
  // writes it, next to the constraint that enforces it.
  if (input.title === undefined && input.kind === undefined && input.body === undefined) {
    throw new McpToolError("nothing to update — pass title, kind, and/or body");
  }
  const body = input.body === undefined ? undefined : assertBody(input.body);

  const documentProjectId = writeTarget?.documentProjectId ?? session.projectId;
  const documentProjectSlug = writeTarget?.projectSlug ?? session.projectSlug;
  const observed = writeTarget
    ? await resolveDocumentWriteTargetRow(db, session, writeTarget)
    : await resolveDocument(db, session, input.document_id);
  const binding = await loadLiveBinding(db, observed.id);
  if (binding !== null) {
    if (nativeOutcome) {
      throw new McpToolError(
        "document provider binding changed before the native update; retry the request",
      );
    }
    await assertProviderDocumentCapabilities(db, binding, [
      "document_read",
      "document_reconcile",
      "document_mutate",
    ]);
    await assertWritable(db, observed, session, documentProjectSlug);
    // Repeating the current kind is a title/body update. The exact-version gate
    // on the Canvas write refuses a base whose kind has since changed, because
    // every kind change writes a new version.
    if (input.kind !== undefined && input.kind !== observed.kind) {
      throw new McpToolError(
        `Document ${String(observed.seq)} is a Slack canvas — its kind cannot change from here, only its title and body`,
      );
    }
    if (writeTarget) {
      assertSlackDirectWriteKind(session, { current: observed.kind, resulting: observed.kind });
    }
    if (providerOutcome) {
      const [base] = await db
        .select({
          id: documentRevisions.id,
          title: documentRevisions.title,
          body: documentRevisions.canonicalMarkdown,
        })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.projectId, observed.projectId),
            eq(documentRevisions.documentId, observed.id),
            eq(documentRevisions.version, input.version),
          ),
        )
        .limit(1);
      if (!base) {
        assertExactVersion(observed, input.version, documentProjectSlug);
        throw new McpToolError("document revision not found");
      }
      const [baseObservation] = await db
        .select({ id: documentObservations.id })
        .from(documentObservations)
        .where(
          and(
            eq(documentObservations.bindingId, binding.id),
            eq(documentObservations.documentRevisionId, base.id),
          ),
        )
        .orderBy(desc(documentObservations.observedAt), desc(documentObservations.id))
        .limit(1);
      if (!baseObservation) {
        throw new McpToolError(
          `The supplied exact revision for ${formatDocumentRef(documentProjectSlug, observed.seq)} has no Slack observation. Read the document again, then retry update_document with the returned exact revision ref.`,
        );
      }
      return writeThroughCanvas(db, session, "update_document", "updated", observed, {
        projectId: documentProjectId,
        projectSlug: documentProjectSlug,
        baseRevisionId: base.id,
        baseObservationId: baseObservation.id,
        expectedVersion: input.version,
        rationale,
        proposed: { title: input.title ?? base.title, body: body ?? base.body },
        mutationOutcome: providerOutcome,
      });
    }
    const wire = formatDocumentRef(documentProjectSlug, observed.seq);

    const pulled = await pullEditableSlackCanvasOutlastingLease(db, {
      projectId: documentProjectId,
      documentId: observed.id,
      actor: providerActorFromSession(session, documentProjectId),
    });
    if (pulled.kind === "busy") {
      throw new McpToolError(
        `${wire} is being refreshed from Slack by another writer — retry in a moment. Nothing was written.`,
      );
    }
    if (pulled.kind === "not_provider_backed") {
      throw new McpToolError(
        `${wire} lost its Slack binding while being read — re-read it through read({ref}) and retry. Nothing was written.`,
      );
    }
    const current = writeTarget
      ? await resolveDocumentWriteTargetRow(db, session, writeTarget)
      : await resolveDocument(db, session, input.document_id);
    if (writeTarget) {
      assertSlackDirectWriteKind(session, { current: current.kind, resulting: current.kind });
    }
    const currentBinding = await loadLiveBinding(db, current.id);
    if (currentBinding === null) {
      throw new McpToolError(
        `${wire} lost its Slack binding while being read — re-read it through read({ref}) and retry. Nothing was written.`,
      );
    }
    assertExactVersion(current, input.version, documentProjectSlug);
    const [observation] = await db
      .select({ id: documentObservations.id })
      .from(documentObservations)
      .where(
        and(
          eq(documentObservations.bindingId, currentBinding.id),
          eq(documentObservations.documentRevisionId, current.currentRevisionId),
        ),
      )
      .orderBy(desc(documentObservations.observedAt), desc(documentObservations.id))
      .limit(1);
    if (!observation) {
      throw new McpToolError(
        `Document ${String(current.seq)} has no Slack observation for its current revision — read it through read({ref}), which refreshes the canvas, and retry`,
      );
    }
    return writeThroughCanvas(db, session, "update_document", "updated", current, {
      projectId: documentProjectId,
      projectSlug: documentProjectSlug,
      baseRevisionId: current.currentRevisionId,
      baseObservationId: observation.id,
      expectedVersion: input.version,
      rationale,
      proposed: { title: input.title ?? current.title, body: body ?? current.body },
    });
  }

  if (providerOutcome) {
    throw new McpToolError(
      "document provider binding changed before the provider update; retry the request",
    );
  }

  let committed: { document: LiveDocumentRow; attachmentAdvanced: boolean } | null = null;
  for (let attempt = 1; attempt <= MAX_OWNER_LOCK_ATTEMPTS && committed === null; attempt++) {
    try {
      committed = await withResultInputInvalidationDrain(db, runUpdateTransaction);
    } catch (error) {
      if (error instanceof DocumentOwnerChangedError) {
        if (attempt < MAX_OWNER_LOCK_ATTEMPTS) continue;
        throw new McpToolError("document owner changed while updating — re-read and retry");
      }
      throw error;
    }
  }
  if (committed === null)
    throw new McpToolError("document owner changed while updating — re-read and retry");

  const result = committed.document;
  if (committed.attachmentAdvanced) {
    await publishDocumentTaskChanges(db, {
      taskIds: [session.taskId],
      sources: ["task_attachments"],
    });
  }
  await emitDocumentUpdated(db, session, result, { action: "updated" });
  return toView(db, result, {
    actingTaskId: session.taskId,
    projectSlug: documentProjectSlug,
  });

  async function runUpdateTransaction() {
    return db.transaction(async (tx) => {
      // The owner is needed to choose the advisory lock, so read it without a
      // row lock or the writability check (which locks the source task state),
      // take the Canvas lock, then lock and recheck the document.
      const observed = writeTarget
        ? await resolveDocumentById(tx, writeTarget.documentProjectId, writeTarget.documentId)
        : await resolveDocument(tx, session, input.document_id);
      await lockCanvasTasksInTransaction(tx, observed.taskId === null ? [] : [observed.taskId]);
      if (nativeOutcome) await assertFreshNativeDocumentMutationAuthority(tx, session);
      const doc = writeTarget
        ? await resolveDocumentWriteTargetRow(tx, session, writeTarget, { lock: true })
        : await resolveDocument(tx, session, input.document_id, { lock: true });
      if (doc.taskId !== observed.taskId) throw new DocumentOwnerChangedError();
      if (writeTarget) {
        assertSlackDirectWriteKind(session, {
          current: doc.kind,
          resulting: input.kind ?? doc.kind,
        });
      }
      await assertWritable(tx, doc, session, documentProjectSlug);
      await assertNativeMutationAllowed(tx, doc);
      assertExactVersion(doc, input.version, documentProjectSlug);
      const kind = await assertKind(tx, documentProjectId, input.kind);

      const newVersion = doc.version + 1;
      const updated = await tx
        .update(documents)
        .set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(body !== undefined ? { body } : {}),
          version: newVersion,
          updatedByAgentId: session.agentId,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, doc.id))
        .returning();
      const updatedDoc = updated[0];
      if (!updatedDoc) throw new McpToolError("failed to update document");
      const liveUpdatedDoc = requireLiveDocument(updatedDoc);
      const revisionAfter = await insertExactRevision(tx, actor, {
        document: liveUpdatedDoc,
        rationale,
        previousKind: doc.kind,
        canvasHostTaskId: session.taskId,
      });
      const docAfter: LiveDocumentRow = {
        ...liveUpdatedDoc,
        currentRevisionId: revisionAfter.id,
      };
      const attachmentAdvanced = await advanceAttachmentForDirectWriteInTransaction(tx, {
        accountId: session.accountId,
        taskProjectId: session.projectId,
        taskId: session.taskId,
        documentProjectId: doc.projectId,
        documentId: doc.id,
        documentProjectSlug,
        documentSequence: doc.seq,
        base: { id: doc.currentRevisionId, version: doc.version },
        written: { id: revisionAfter.id, version: newVersion },
        actor:
          hasManagerAuthority(session) && session.userId !== undefined
            ? { kind: "user", id: session.userId }
            : { kind: "agent", id: session.agentId },
      });
      await insertDocumentChangelog(tx, actor, {
        action: "update",
        beforeDoc: doc,
        afterDoc: docAfter,
        document: doc,
        version: newVersion,
        rationale,
      });
      if (nativeOutcome) {
        await insertDocumentMutationOutcome(tx, session, {
          commandId: nativeOutcome.command.commandId,
          requestHash: nativeOutcome.requestHash,
          operation: nativeOutcome.operation,
          resultRef: formatDocumentRevisionRef(documentProjectSlug, docAfter.seq, docAfter.version),
        });
      }
      return { document: docAfter, attachmentAdvanced };
    });
  }
}

/** Direct native exact-revision update with one atomically persisted replay outcome. */
export async function mcpUpdateNativeDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateDocumentProposalInput,
  command: DocumentProposalMutationCommand,
  resolvedTarget?: AuthorizedDocumentWriteTarget,
): Promise<{ result_ref: string }> {
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind !== "documentRevision") {
    throw new McpToolError("update_document requires an exact document revision ref");
  }
  const requestHash = hashDocumentMutationRequest("update_document", input, command.requestPath);
  const replay = await replayDocumentMutationOutcome(db, session, command.commandId, requestHash);
  if (replay) return replay;
  const target =
    resolvedTarget ?? (await resolveAuthorizedDocumentWriteTarget(db, session, input.ref));
  if (target.providerBacked) {
    throw new McpToolError(
      "document provider binding changed before the native update; retry the request",
    );
  }
  const [providerReceipt] = await db
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectId, target.documentProjectId),
        eq(integrationActionReceipts.idempotencyKey, command.commandId),
        eq(integrationActionReceipts.providerOperation, "document_write"),
      ),
    )
    .limit(1);
  if (providerReceipt) {
    throw new McpToolError(
      "document mutation already has a provider receipt and cannot continue as a native update",
    );
  }
  try {
    const updated = await mcpUpdateDocument(
      db,
      session,
      {
        ...input,
        document_id: formatDocumentRef(parsed.projectSlug, parsed.documentSequence),
        version: parsed.revision,
      },
      { command, requestHash, operation: "update" },
      undefined,
      target,
    );
    return { result_ref: updated.resultRef };
  } catch (error) {
    if (error instanceof DocumentMutationOutcomeInsertLostError) {
      const winner = await replayDocumentMutationOutcome(
        db,
        session,
        command.commandId,
        requestHash,
      );
      if (winner) return winner;
      throw new McpToolError("document mutation outcome could not be reloaded");
    }
    const committed = await replayDocumentMutationOutcome(
      db,
      session,
      command.commandId,
      requestHash,
    );
    if (committed) return committed;
    throw error;
  }
}

/** Direct provider exact-revision update with a durable command outcome. */
export async function mcpUpdateProviderDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateDocumentProposalInput,
  command: DocumentProposalMutationCommand,
  deps: Readonly<{ afterProviderMutation?: () => Promise<void> }> = {},
  resolvedTarget?: AuthorizedDocumentWriteTarget,
): Promise<{ result_ref: string }> {
  const requestHash = hashDocumentMutationRequest("update_document", input, command.requestPath);
  const replay = await replayDocumentMutationOutcome(db, session, command.commandId, requestHash);
  if (replay) return replay;
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind !== "documentRevision") {
    throw new McpToolError("update_document requires an exact document revision ref");
  }
  const target =
    resolvedTarget ?? (await resolveAuthorizedDocumentWriteTarget(db, session, input.ref));
  if (!target.providerBacked) {
    const [providerReceipt] = await db
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(
        and(
          eq(integrationActionReceipts.projectId, target.documentProjectId),
          eq(integrationActionReceipts.idempotencyKey, command.commandId),
          eq(integrationActionReceipts.providerOperation, "document_write"),
        ),
      )
      .limit(1);
    if (!providerReceipt) {
      throw new McpToolError(
        "document provider binding changed before the provider update; retry the request",
      );
    }
  }

  const exactProviderResult = { resultRef: null as string | null };
  const outcome: ProviderDocumentMutationOutcome = {
    command,
    requestHash,
    operation: "update",
    recordResultRef: (resultRef) => {
      exactProviderResult.resultRef = resultRef;
    },
  };
  await mcpUpdateDocument(
    db,
    session,
    {
      ...input,
      document_id: formatDocumentRef(parsed.projectSlug, parsed.documentSequence),
      version: parsed.revision,
    },
    undefined,
    outcome,
    target,
  );
  const resultRef = exactProviderResult.resultRef;
  if (resultRef === null) {
    throw new McpToolError("provider document mutation did not return an exact revision");
  }
  await deps.afterProviderMutation?.();
  try {
    await db.transaction((tx) =>
      insertDocumentMutationOutcome(tx, session, {
        commandId: command.commandId,
        requestHash,
        operation: "update",
        resultRef,
      }),
    );
  } catch (error) {
    if (!(error instanceof DocumentMutationOutcomeInsertLostError)) throw error;
  }
  const committed = await replayDocumentMutationOutcome(
    db,
    session,
    command.commandId,
    requestHash,
  );
  if (committed) return committed;
  throw new McpToolError("document mutation outcome could not be reloaded");
}

export interface SaveDocumentAsHumanInput {
  documentId: string;
  version: number;
  title: string;
  kind: string;
  body: string;
  rationale: string;
}

/** Exact-version whole-document save for the human editor. */
export async function saveDocumentAsHuman(
  db: AppDb,
  human: HumanDocumentActor,
  input: SaveDocumentAsHumanInput,
): Promise<DocumentView> {
  const rationale = assertRationale(input.rationale);
  assertTitle(input.title);
  const body = assertBody(input.body);

  const actor = humanActor(human);
  const result = await withResultInputInvalidationDrain(db, () =>
    db.transaction(async (tx) => {
      const observed = await resolveDocumentById(tx, human.projectId, input.documentId);
      const heldKeys = await lockDocumentKeyRows(tx, observed);
      const doc = await resolveDocumentById(tx, human.projectId, input.documentId, { lock: true });
      if (!documentKeysHeld(heldKeys, doc)) {
        throw new McpToolError(
          `conflict: document ${String(doc.seq)} changed owner while saving. Nothing was written — reload it and retry.`,
        );
      }
      await assertNativeMutationAllowed(tx, doc);
      // After the authority checks, not before: "this document is provider-backed"
      // is what the caller has to act on, and a bad kind on a document they were
      // never allowed to write natively is the lesser half of the story.
      const kind = await resolveKind(tx, human.projectId, input.kind);
      const wire = `document ${String(doc.seq)}`;
      if (input.version !== doc.version) {
        throw new McpToolError(
          `conflict: ${wire} moved from version ${String(input.version)} to ${String(doc.version)} since you read it. Nothing was written — reload the document and re-apply your edit.`,
        );
      }
      const newVersion = doc.version + 1;
      const [updatedDoc] = await tx
        .update(documents)
        .set({
          title: input.title,
          kind,
          body,
          version: newVersion,
          updatedByAgentId: null,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, doc.id))
        .returning();
      if (!updatedDoc) throw new McpToolError("failed to update document");
      const liveUpdatedDoc = requireLiveDocument(updatedDoc);
      const revisionAfter = await insertExactRevision(tx, actor, {
        document: liveUpdatedDoc,
        rationale,
        previousKind: doc.kind,
        canvasHostTaskId: doc.taskId,
      });
      const docAfter: LiveDocumentRow = {
        ...liveUpdatedDoc,
        currentRevisionId: revisionAfter.id,
      };
      await insertDocumentChangelog(tx, actor, {
        action: "update",
        beforeDoc: doc,
        afterDoc: docAfter,
        document: doc,
        version: newVersion,
        rationale,
      });
      // The write owns this revision through commit, even if retention deletes it next.
      return { projectId: docAfter.projectId, view: await toView(tx, docAfter) };
    }),
  );

  await publishDocumentChanged(db, result.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [result.view.id],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
  return result.view;
}

export interface CreateDocumentAsHumanInput {
  placement: DocumentPlacement;
  taskId?: string;
  title: string;
  kind: string;
  body?: string;
  rationale: string;
}

/**
 * Insert a new live document with its first exact revision and changelog, in
 * the caller's transaction. Takes the project insert fence and, for task
 * placement, the source task TASK_ROW_LOCK. `requestCanvasCreation` lets a new
 * `canvas` document ask for an owned Canvas binding hosted by its task.
 */
async function insertNewDocumentInTransaction(
  tx: Tx,
  actor: DocumentMutationActor,
  input: Readonly<{
    projectId: string;
    documentId: string;
    revisionId: string;
    placement: DocumentPlacement;
    taskId: string | undefined;
    kind: string | undefined;
    title: string;
    body: string;
    rationale: string;
    requestCanvasCreation: boolean;
  }>,
): Promise<LiveDocumentRow> {
  await lockProjectInsertFence(tx, input.projectId);
  const source =
    input.taskId === undefined
      ? null
      : ((
          await tx
            .select({ id: tasks.id, number: tasks.number, title: tasks.title })
            .from(tasks)
            .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
            .for(TASK_ROW_LOCK)
            .limit(1)
        )[0] ?? null);
  if (input.taskId !== undefined && source === null) {
    throw new McpToolError("source task not found");
  }
  const kind = await resolveKind(tx, input.projectId, input.kind);
  const [counts] = await tx
    .select({ total: sql<number>`COUNT(*)::int` })
    .from(documents)
    .where(eq(documents.projectId, input.projectId));
  if (!counts) throw new McpToolError("failed to count project documents");
  if (counts.total >= DOCUMENT_LIMITS.documentsPerProject) {
    throw new McpToolError("project document limit reached");
  }
  const seq = await allocateProjectOwnedSerial(tx, input.projectId, "document");
  const [doc] = await tx
    .insert(documents)
    .values({
      id: input.documentId,
      projectId: input.projectId,
      taskId: source?.id ?? null,
      placement: input.placement,
      sourceTaskId: source?.id ?? null,
      sourceTaskNumber: source?.number ?? null,
      sourceTaskTitle: source?.title ?? null,
      currentRevisionId: input.revisionId,
      retentionState: "ordinary",
      seq,
      kind,
      title: input.title,
      body: input.body,
      version: 1,
    })
    .returning();
  if (!doc) throw new McpToolError("failed to create document");
  const liveDoc = requireLiveDocument(doc);
  await insertExactRevision(tx, actor, {
    document: liveDoc,
    rationale: input.rationale,
    revisionId: input.revisionId,
    updatePointer: false,
    ...(input.requestCanvasCreation
      ? { previousKind: null, canvasHostTaskId: source?.id ?? null }
      : {}),
  });
  await insertDocumentChangelog(tx, actor, {
    action: "create",
    beforeDoc: null,
    afterDoc: liveDoc,
    document: liveDoc,
    version: 1,
    rationale: input.rationale,
  });
  return liveDoc;
}

export interface CreateImportedProviderDocumentInput {
  projectId: string;
  /** Placement task; also the source task. */
  hostTaskId: string;
  /** The unc user whose provider action imported the document. */
  userId: string;
  /** Provider title; normalized before storage. */
  title: string;
  /** Provider read-back markdown, stored as the normalized body. */
  markdown: string;
  kind: string;
  rationale: string;
}

/**
 * Create a task-placed document from a provider read-back, in the caller's
 * transaction, as a `provider` revision. It arms no Canvas creation request:
 * the caller binds the document to the provider object it came from. Callers
 * hold the provider binding context, the host's Canvas lock and the entity
 * before calling; the project fence and the task TASK_ROW_LOCK taken
 * here are already held or come next in that order.
 */
export async function createImportedProviderDocumentInTransaction(
  tx: Tx,
  input: CreateImportedProviderDocumentInput,
): Promise<LiveDocumentRow> {
  const rationale = assertRationale(input.rationale);
  const title = normalizeProviderDocumentTitle(input.title);
  assertTitle(title);
  const body = assertBody(input.markdown, true);
  return insertNewDocumentInTransaction(
    tx,
    { kind: "provider", projectId: input.projectId, userId: input.userId },
    {
      projectId: input.projectId,
      documentId: ulid(),
      revisionId: `revision_${ulid()}`,
      placement: "task",
      taskId: input.hostTaskId,
      kind: input.kind,
      title,
      body,
      rationale,
      requestCanvasCreation: false,
    },
  );
}

export interface RecordImportedProviderObservationInput {
  projectId: string;
  bindingId: string;
  documentId: string;
  documentRevisionId: string;
  providerRevisionToken: string;
  providerContentHash: string;
  providerMetadata: CanvasObservationMetadata;
  cause: string;
  providerActorExternalId: string;
  observedAt: Date;
}

/**
 * Record the first exact observation of a freshly imported binding. The import
 * read is the first pull; later pulls come from demand. The binding must be live
 * with no current observation.
 */
export async function recordImportedProviderObservationInTransaction(
  tx: Tx,
  input: RecordImportedProviderObservationInput,
): Promise<string> {
  const observationId = `document_observation_${ulid()}`;
  await tx.insert(documentObservations).values({
    id: observationId,
    projectId: input.projectId,
    number: await allocateProjectOwnedSerial(tx, input.projectId, "observation"),
    bindingId: input.bindingId,
    documentId: input.documentId,
    documentRevisionId: input.documentRevisionId,
    providerRevisionToken: input.providerRevisionToken,
    providerContentHash: input.providerContentHash,
    providerMetadata: input.providerMetadata,
    cause: input.cause,
    providerActorExternalId: input.providerActorExternalId,
    mappedUserId: null,
    observedAt: input.observedAt,
    verifiedCurrentAt: input.observedAt,
    availability: "available",
  });
  const advanced = await tx
    .update(documentBindings)
    .set({
      currentObservationId: observationId,
      documentBindingRevision: sql`${documentBindings.documentBindingRevision} + 1`,
      updatedAt: input.observedAt,
    })
    .where(
      and(
        eq(documentBindings.id, input.bindingId),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.state, "live"),
        isNull(documentBindings.currentObservationId),
      ),
    )
    .returning({ id: documentBindings.id });
  if (advanced.length !== 1) throw new McpToolError("imported provider binding changed");
  await armObservationInvalidationIntent(tx, {
    projectId: input.projectId,
    documentId: input.documentId,
    bindingId: input.bindingId,
    change: { kind: "advance", observationId },
  });
  return observationId;
}

/** Publish the change signals for documents created or changed by a committed transaction. */
export async function publishCommittedDocumentChanges(
  db: AppDb,
  input: Readonly<{ projectId: string; documentIds: readonly string[] }>,
): Promise<void> {
  await publishDocumentChanged(db, input.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [...input.documentIds],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
}

export async function createDocumentAsHuman(
  db: AppDb,
  human: HumanDocumentActor,
  input: CreateDocumentAsHumanInput,
): Promise<DocumentView> {
  const rationale = assertRationale(input.rationale);
  assertTitle(input.title);
  const body = assertBody(input.body ?? "");
  if (input.placement === "task" && input.taskId === undefined) {
    throw new McpToolError("taskId is required for task placement");
  }
  if (input.placement === "library" && input.taskId !== undefined) {
    throw new McpToolError("library documents do not take a taskId");
  }
  const actor = humanActor(human);
  const documentId = ulid();
  const revisionId = `revision_${ulid()}`;
  let created: LiveDocumentRow | null = null;
  for (let attempt = 1; attempt <= MAX_SEQ_ATTEMPTS && created === null; attempt++) {
    try {
      created = await db.transaction(async (tx) => {
        await lockProjectInsertFence(tx, human.projectId);
        if (input.taskId !== undefined) {
          await lockCanvasTasksInTransaction(tx, [input.taskId]);
          await lockTaskBatch(tx, [input.taskId]);
          // Another user's manager task is private; answer as for a missing task.
          const [visible] = await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, input.taskId),
                eq(tasks.projectId, human.projectId),
                taskWritableByHumanSql(human.userId),
              ),
            )
            .limit(1);
          if (!visible) throw new McpToolError("source task not found");
        }
        const document = await insertNewDocumentInTransaction(tx, actor, {
          projectId: human.projectId,
          documentId,
          revisionId,
          placement: input.placement,
          taskId: input.taskId,
          kind: input.kind,
          title: input.title,
          body,
          rationale,
          requestCanvasCreation: true,
        });
        if (input.taskId !== undefined) {
          await recordHumanTaskActionInEntityMutation(tx, {
            taskId: input.taskId,
            userId: human.userId,
          });
        }
        return document;
      });
    } catch (error) {
      const cause = describeDbError(error);
      const lostSeqRace =
        cause?.code === "23505" && cause.constraint === "documents_project_seq_uidx";
      if (!lostSeqRace || attempt === MAX_SEQ_ATTEMPTS) throw error;
    }
  }
  if (!created) throw new McpToolError("failed to allocate a document id");
  await publishDocumentChanged(db, human.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [created.id],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
  return toView(db, created);
}

export async function promoteDocumentAsHuman(
  db: AppDb,
  human: HumanDocumentActor,
  input: { documentId: string; version: number; rationale: string },
): Promise<DocumentView> {
  const rationale = assertRationale(input.rationale);
  const actor = humanActor(human);
  let result: LiveDocumentRow | null = null;
  for (let attempt = 1; attempt <= MAX_OWNER_LOCK_ATTEMPTS && result === null; attempt++) {
    try {
      result = await withResultInputInvalidationDrain(db, () =>
        db.transaction(async (tx) => {
          const observed = await resolveDocumentById(tx, human.projectId, input.documentId);
          await lockCanvasTasksInTransaction(tx, observed.taskId === null ? [] : [observed.taskId]);
          await lockTaskBatch(
            tx,
            [observed.taskId, observed.sourceTaskId].filter((id): id is string => id !== null),
          );
          const heldKeys = await lockDocumentKeyRows(tx, observed);
          const doc = await resolveDocumentById(tx, human.projectId, input.documentId, {
            lock: true,
          });
          if (doc.taskId !== observed.taskId || !documentKeysHeld(heldKeys, doc)) {
            throw new DocumentOwnerChangedError();
          }
          if (doc.placement === "library") {
            throw new McpToolError("document is already in the library");
          }
          if (doc.version !== input.version) {
            throw new McpToolError(
              `conflict: document ${String(doc.seq)} moved from version ${String(input.version)} to ${String(doc.version)} since you read it. Nothing was written.`,
            );
          }
          const nextVersion = doc.version + 1;
          const [updatedDoc] = await tx
            .update(documents)
            .set({
              placement: "library",
              taskId: null,
              version: nextVersion,
              updatedByAgentId: null,
              updatedAt: new Date(),
            })
            .where(eq(documents.id, doc.id))
            .returning();
          if (!updatedDoc) throw new McpToolError("failed to promote document");
          const liveUpdatedDoc = requireLiveDocument(updatedDoc);
          const revision = await insertExactRevision(tx, actor, {
            document: liveUpdatedDoc,
            rationale,
          });
          const docAfter: LiveDocumentRow = {
            ...liveUpdatedDoc,
            currentRevisionId: revision.id,
          };
          await insertDocumentChangelog(tx, actor, {
            action: "promote",
            beforeDoc: doc,
            afterDoc: docAfter,
            document: doc,
            version: docAfter.version,
            rationale,
          });
          if (doc.taskId !== null) {
            await recordHumanTaskActionInEntityMutation(tx, {
              taskId: doc.taskId,
              userId: human.userId,
            });
          }
          return docAfter;
        }),
      );
    } catch (error) {
      if (error instanceof DocumentOwnerChangedError) {
        if (attempt < MAX_OWNER_LOCK_ATTEMPTS) continue;
        throw new McpToolError("document owner changed while promoting — re-read and retry");
      }
      throw error;
    }
  }
  if (result === null) {
    throw new McpToolError("document owner changed while promoting — re-read and retry");
  }
  await publishDocumentChanged(db, human.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [result.id],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
  return toView(db, result);
}

export async function attachDocumentAsHuman(
  db: AppDb,
  human: HumanDocumentActor,
  input: {
    documentId: string;
    taskId: string;
    revisionId: string;
    role: TaskDocumentAttachmentRole;
    agentAccess: TaskDocumentAgentAccess;
  },
): Promise<DocumentTaskAttachmentRow> {
  return (await grantDocumentAttachmentAsHuman(db, human, input)).attachment;
}

export async function detachDocumentAsHuman(
  db: AppDb,
  human: HumanDocumentActor,
  input: { documentId: string; taskId: string },
): Promise<{ detached: true }> {
  await revokeDocumentAttachmentAsHuman(db, human, input);
  return { detached: true };
}

export async function listDocumentRevisions(
  db: AppDb,
  projectId: string,
  documentId: string,
  actingTaskId?: string,
  knownProjectSlug?: string,
): Promise<
  (RevisionRow & {
    sourceTask: ExactDocumentRevisionView["sourceTask"];
    backing: DocumentAuthorityProjection["backing"];
    canvasMirror: DocumentAuthorityProjection["canvasMirror"];
    attachment: DocumentAuthorityProjection["attachment"];
    access: DocumentAuthorityProjection["access"];
    retention: DocumentAuthorityProjection["retention"];
    resultRef: string;
  })[]
> {
  const doc = await resolveDocumentById(db, projectId, documentId);
  const projectSlug = knownProjectSlug ?? (await loadProjectSlug(db, projectId));
  const revisions = await db
    .select()
    .from(documentRevisions)
    .where(
      and(eq(documentRevisions.projectId, projectId), eq(documentRevisions.documentId, doc.id)),
    )
    .orderBy(desc(documentRevisions.version));
  const authority = (await loadDocumentAuthorityProjections(db, [doc], actingTaskId)).get(doc.id);
  if (!authority) throw new McpToolError("document authority projection missing");
  return revisions.map((revision) => ({
    ...revision,
    sourceTask: {
      id: doc.sourceTaskId,
      wire: sourceTaskRef(projectSlug, doc.sourceTaskNumber),
      title: doc.sourceTaskTitle,
      deleted: doc.sourceTaskNumber !== null && doc.sourceTaskId === null,
    },
    backing: authority.backing,
    canvasMirror: authority.canvasMirror,
    attachment: authority.attachment,
    access: authority.access,
    retention: authority.retention,
    resultRef: formatDocumentRevisionRef(projectSlug, doc.seq, revision.version),
  }));
}

export async function getExactDocumentRevision(
  db: AppDb | Tx,
  input: {
    projectId: string;
    projectSlug?: string;
    documentWire: string;
    revisionId: string;
    actingTaskId?: string;
  },
): Promise<ExactDocumentRevisionView> {
  const seq = parseDocumentLocatorOrThrow(input.documentWire, input.projectSlug);
  const [row] = await db
    .select({ document: documents, revision: documentRevisions, projectSlug: projects.slug })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.projectId, documents.projectId),
      ),
    )
    .where(
      and(
        eq(documents.projectId, input.projectId),
        input.projectSlug === undefined ? undefined : eq(projects.slug, input.projectSlug),
        eq(documents.seq, seq),
        eq(documents.state, "live"),
        eq(documentRevisions.id, input.revisionId),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError("document revision not found");
  const authority = (
    await loadDocumentAuthorityProjections(
      db,
      [row.document],
      input.actingTaskId,
      new Map([[row.document.id, row.revision.id]]),
    )
  ).get(row.document.id);
  if (!authority) throw new McpToolError("document authority projection missing");
  return {
    documentId: row.document.id,
    documentWire: formatDocumentRef(row.projectSlug, row.document.seq),
    placement: row.document.placement,
    revisionId: row.revision.id,
    version: row.revision.version,
    title: row.revision.title,
    kind: row.revision.kind,
    body: row.revision.canonicalMarkdown,
    contentHash: row.revision.contentHash,
    sourceTask: {
      id: row.document.sourceTaskId,
      wire: sourceTaskRef(row.projectSlug, row.document.sourceTaskNumber),
      title: row.document.sourceTaskTitle,
      deleted: row.document.sourceTaskNumber !== null && row.document.sourceTaskId === null,
    },
    backing: authority.backing,
    canvasMirror: authority.canvasMirror,
    attachment: authority.attachment,
    access: authority.access,
    retention: authority.retention,
    createdAt: row.revision.createdAt,
    resultRef: formatDocumentRevisionRef(row.projectSlug, row.document.seq, row.revision.version),
  };
}

export async function resolveDocumentRevisionForResult(
  db: AppDb,
  input: { projectId: string; taskId: string; resultRef: string },
): Promise<ExactDocumentRevisionView> {
  const parsed = parseDocumentResultRef(input.resultRef);
  if (!parsed) throw new McpToolError("invalid document result_ref");
  const [resolved] = await db
    .select({ document: documents, revisionId: documentRevisions.id })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.projectId, documents.projectId),
        eq(documentRevisions.documentId, documents.id),
      ),
    )
    .where(
      and(
        eq(documents.projectId, input.projectId),
        eq(projects.slug, parsed.projectSlug),
        eq(documents.seq, parsed.documentSequence),
        eq(documents.state, "live"),
        eq(documentRevisions.version, parsed.version),
      ),
    )
    .limit(1);
  if (!resolved) throw new McpToolError("document revision not found");
  const doc = resolved.document;
  const exact = await getExactDocumentRevision(db, {
    projectId: input.projectId,
    projectSlug: parsed.projectSlug,
    documentWire: formatDocumentRef(parsed.projectSlug, doc.seq),
    revisionId: resolved.revisionId,
  });
  const attachment = await loadTaskAttachment(db, doc.id, input.taskId);
  const sourceAuthority = doc.placement === "task" && doc.sourceTaskId === input.taskId;
  const attachmentAuthority = attachment?.consumedRevisionId === exact.revisionId;
  if (!sourceAuthority && !attachmentAuthority) {
    throw new McpToolError("document revision is not attached to this task for Result use");
  }
  const binding = await loadLiveBinding(db, doc.id);
  if (binding !== null) {
    const [observation] = await db
      .select()
      .from(documentObservations)
      .where(
        and(
          eq(documentObservations.id, binding.currentObservationId ?? ""),
          eq(documentObservations.documentRevisionId, exact.revisionId),
          eq(documentObservations.availability, "available"),
        ),
      )
      .limit(1);
    if (!observation?.verifiedCurrentAt) {
      throw new McpToolError("provider-backed document revision is not verified current");
    }
  }
  return exact;
}

export interface ConfirmProviderDocumentObservationInput {
  projectId: string;
  documentId: string;
  bindingId: string;
  expectedDocumentVersion: number;
  /** Current credential captured by a normal read; action receipts retain their historical fence. */
  readCredential?: Readonly<{
    accountIntegrationId: string;
    projectIntegrationId: string;
    lifecycleRevision: number;
    accessRevision: number;
    bindingRevision: number;
  }>;
  expectedLifecycleRevision: number;
  expectedAccessRevision?: number;
  expectedBindingRevision: number;
  expectedDocumentBindingRevision?: number;
  expectedPullLeaseToken?: string;
  expectedAccountIntegrationId?: string;
  expectedProjectIntegrationId?: string;
  expectedIntegrationEntityId?: string;
  authorityActor?: ProviderBindingAuthorityActor;
  providerActionStepClaim?: ProviderActionStepClaim;
  excludedResultAttemptId?: string;
  title: string;
  /** The provider's read-back, stored as the body (normalized) and the revision. */
  markdown: string;
  rationale: string;
  cause: string;
  providerRevisionToken?: string;
  providerContentHash?: string;
  providerMetadata?: CanvasObservationMetadata;
  providerActorExternalId?: string;
  mappedUserId?: string;
  observedAt: Date;
}

/**
 * The binding, its integrations or its entity (disablement, availability,
 * binding clocks) moved before the observation committed. The actor's own
 * authority failing stays a plain `McpToolError`.
 */
export class ProviderBindingAuthorityChangedError extends McpToolError {
  constructor() {
    super("conflict: provider authority changed");
  }
}

export async function confirmProviderDocumentObservation(
  db: AppDb,
  input: ConfirmProviderDocumentObservationInput,
): Promise<{ document: DocumentView; observationId: string }> {
  if (
    input.authorityActor?.kind === "agent" &&
    input.authorityActor.resultDocumentEffect !== undefined &&
    input.authorityActor.resultDocumentEffect.documentId !== input.documentId
  ) {
    throw new McpToolError("conflict: provider authority changed");
  }
  const readCredential = input.providerActionStepClaim ? undefined : input.readCredential;
  if (
    readCredential &&
    (readCredential.accountIntegrationId !== input.expectedAccountIntegrationId ||
      readCredential.projectIntegrationId !== input.expectedProjectIntegrationId ||
      input.expectedAccessRevision === undefined ||
      input.expectedPullLeaseToken === undefined ||
      input.expectedDocumentBindingRevision === undefined)
  )
    throw new McpToolError("conflict: provider authority changed");
  const rationale = assertRationale(input.rationale);
  const title = normalizeProviderDocumentTitle(input.title);
  assertTitle(title);
  const body = assertBody(input.markdown, true);
  const actor: ProviderDocumentMutationActor = {
    kind: "provider",
    projectId: input.projectId,
    userId: input.mappedUserId ?? null,
  };
  const result = await withResultInputInvalidationDrain(db, () =>
    withCanvasDocumentLocks(
      db,
      { id: input.documentId, projectId: input.projectId },
      input.authorityActor?.kind === "agent" ? [input.authorityActor.taskId] : [],
      async (tx, ownerTaskId) => {
        if (readCredential)
          await prepareNormalWorkProjectParticipants(tx, [
            input.projectId,
            ...(input.authorityActor?.kind === "agent" && input.authorityActor.taskProjectId
              ? [input.authorityActor.taskProjectId]
              : []),
          ]);
        const observed = await resolveDocumentById(tx, input.projectId, input.documentId);
        if (observed.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
        const taskRows = [
          observed,
          ...(input.authorityActor?.kind === "agent"
            ? [{ taskId: input.authorityActor.taskId, sourceTaskId: null }]
            : []),
        ];
        let taskKeys: ReadonlySet<string> | undefined;
        const prelockTaskOwners = async () => {
          taskKeys = await lockDocumentTaskKeyRows(tx, taskRows);
        };
        if (
          input.expectedAccessRevision !== undefined &&
          input.expectedAccountIntegrationId !== undefined &&
          input.expectedProjectIntegrationId !== undefined
        ) {
          const context = await lockProviderActorBindingContext(
            tx,
            {
              accountIntegrationId: input.expectedAccountIntegrationId,
              bindingId: input.expectedProjectIntegrationId,
              projectId: input.projectId,
              provider: "slack",
              lifecycleRevision:
                readCredential?.lifecycleRevision ?? input.expectedLifecycleRevision,
              accessRevision: readCredential?.accessRevision ?? input.expectedAccessRevision,
              bindingRevision: readCredential?.bindingRevision ?? input.expectedBindingRevision,
            },
            input.authorityActor ?? { kind: "system" },
            { beforeActorTaskLock: prelockTaskOwners },
          );
          if (!context) throw new McpToolError("conflict: provider authority changed");
        }
        if (!taskKeys) await prelockTaskOwners();
        if (input.providerActionStepClaim) {
          await requireActiveProviderActionStepClaim(tx, {
            ...input.providerActionStepClaim,
            state: "dispatch_unknown",
          });
        }
        const heldKeys = await lockDocumentKeyRows(tx, observed, taskKeys);
        if (
          input.expectedAccountIntegrationId !== undefined &&
          input.expectedProjectIntegrationId !== undefined &&
          input.expectedIntegrationEntityId !== undefined
        ) {
          const [authority] = await tx
            .select({ id: documentBindings.id })
            .from(documentBindings)
            .innerJoin(
              accountIntegrations,
              eq(accountIntegrations.id, documentBindings.accountIntegrationId),
            )
            .innerJoin(
              projectIntegrations,
              eq(projectIntegrations.id, documentBindings.projectIntegrationId),
            )
            .innerJoin(
              integrationEntities,
              and(
                eq(integrationEntities.id, documentBindings.integrationEntityId),
                eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
              ),
            )
            .where(
              and(
                eq(documentBindings.id, input.bindingId),
                eq(documentBindings.projectId, input.projectId),
                eq(documentBindings.documentId, observed.id),
                eq(documentBindings.accountIntegrationId, input.expectedAccountIntegrationId),
                eq(documentBindings.projectIntegrationId, input.expectedProjectIntegrationId),
                eq(documentBindings.integrationEntityId, input.expectedIntegrationEntityId),
                isNull(accountIntegrations.disabledAt),
                isNull(projectIntegrations.disabledAt),
                eq(integrationEntities.availability, "available"),
                readCredential
                  ? eq(accountIntegrations.lifecycleRevision, readCredential.lifecycleRevision)
                  : eq(documentBindings.lifecycleRevision, accountIntegrations.lifecycleRevision),
                readCredential
                  ? eq(projectIntegrations.bindingRevision, readCredential.bindingRevision)
                  : eq(
                      documentBindings.projectBindingRevision,
                      projectIntegrations.bindingRevision,
                    ),
              ),
            )
            .limit(1)
            .for("update", { of: [accountIntegrations, projectIntegrations, integrationEntities] });
          if (!authority) throw new ProviderBindingAuthorityChangedError();
        }
        const [binding] = await tx
          .select()
          .from(documentBindings)
          .where(
            and(
              eq(documentBindings.projectId, input.projectId),
              eq(documentBindings.documentId, observed.id),
              eq(documentBindings.id, input.bindingId),
              eq(documentBindings.state, "live"),
              input.expectedPullLeaseToken === undefined
                ? undefined
                : and(
                    eq(documentBindings.pullLeaseToken, input.expectedPullLeaseToken),
                    sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
                  ),
              eq(documentBindings.lifecycleRevision, input.expectedLifecycleRevision),
              eq(documentBindings.projectBindingRevision, input.expectedBindingRevision),
              input.expectedDocumentBindingRevision === undefined
                ? undefined
                : eq(
                    documentBindings.documentBindingRevision,
                    input.expectedDocumentBindingRevision,
                  ),
            ),
          )
          .limit(1)
          .for("update");
        if (!binding) throw new McpToolError("conflict: provider binding changed");
        const doc = await resolveDocumentById(tx, input.projectId, input.documentId, {
          lock: true,
        });
        if (doc.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
        if (doc.version !== input.expectedDocumentVersion || !documentKeysHeld(heldKeys, doc)) {
          throw new McpToolError("conflict: document changed before provider observation commit");
        }
        const version = doc.version + 1;
        const [updatedDoc] = await tx
          .update(documents)
          .set({
            title,
            body,
            version,
            updatedByAgentId: null,
            updatedAt: new Date(),
          })
          .where(eq(documents.id, doc.id))
          .returning();
        if (!updatedDoc) throw new McpToolError("failed to update provider document");
        const liveUpdatedDoc = requireLiveDocument(updatedDoc);
        const revision = await insertExactRevision(tx, actor, {
          document: liveUpdatedDoc,
          rationale,
          excludedResultAttemptId: input.excludedResultAttemptId,
        });
        const docAfter: LiveDocumentRow = { ...liveUpdatedDoc, currentRevisionId: revision.id };
        await insertDocumentChangelog(tx, actor, {
          action: "update",
          beforeDoc: doc,
          afterDoc: docAfter,
          document: doc,
          version,
          rationale,
        });
        const observationId = `document_observation_${ulid()}`;
        const observationNumber = await allocateProjectOwnedSerial(
          tx,
          input.projectId,
          "observation",
        );
        await tx.insert(documentObservations).values({
          id: observationId,
          projectId: input.projectId,
          number: observationNumber,
          bindingId: binding.id,
          documentId: doc.id,
          documentRevisionId: revision.id,
          providerRevisionToken: input.providerRevisionToken ?? null,
          providerContentHash: input.providerContentHash ?? null,
          providerMetadata: input.providerMetadata ?? null,
          cause: input.cause,
          providerActorExternalId: input.providerActorExternalId ?? null,
          mappedUserId: input.mappedUserId ?? null,
          observedAt: input.observedAt,
          verifiedCurrentAt: input.observedAt,
          availability: "available",
        });
        const advanced = await tx
          .update(documentBindings)
          .set({
            currentObservationId: observationId,
            documentBindingRevision: binding.documentBindingRevision + 1,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(documentBindings.id, binding.id),
              eq(documentBindings.projectId, input.projectId),
              eq(documentBindings.documentId, doc.id),
              eq(documentBindings.state, "live"),
              eq(documentBindings.lifecycleRevision, input.expectedLifecycleRevision),
              eq(documentBindings.projectBindingRevision, input.expectedBindingRevision),
              eq(documentBindings.documentBindingRevision, binding.documentBindingRevision),
            ),
          )
          .returning({ id: documentBindings.id });
        if (advanced.length !== 1) throw new McpToolError("conflict: provider binding changed");
        await armObservationInvalidationIntent(tx, {
          projectId: input.projectId,
          documentId: doc.id,
          bindingId: binding.id,
          ...(input.excludedResultAttemptId === undefined
            ? {}
            : { excludedAttemptId: input.excludedResultAttemptId }),
          change: { kind: "advance", observationId },
        });
        return { doc: docAfter, observationId };
      },
    ),
  );
  await publishDocumentChanged(db, input.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [result.doc.id],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
  return {
    document: await toView(db, result.doc),
    observationId: result.observationId,
  };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  patch (literal replace, content-gated)                                   */
/* ————————————————————————————————————————————————————————————————————————— */

export interface PatchDocumentInput {
  document_id: string;
  old_string: string;
  new_string: string;
  rationale: string;
}

/**
 * Replace exactly one literal occurrence of `old_string`. There is no version
 * input: the text is the guard. Against a native document the match runs on
 * the locked row; against a Canvas it runs on the body a forced pull just
 * brought back from Slack, and that revision is the merge base.
 */
export async function mcpPatchDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: PatchDocumentInput,
): Promise<DocumentView> {
  const rationale = assertRationale(input.rationale);
  const actor = actorFromSession(session);
  if (input.old_string === "") throw new McpToolError("old_string must not be empty");

  const observed = await resolveDocument(db, session, input.document_id);
  const binding = await loadLiveBinding(db, observed.id);
  if (binding !== null) {
    await assertProviderDocumentCapabilities(db, binding, [
      "document_read",
      "document_reconcile",
      "document_mutate",
    ]);
    await assertWritable(db, observed, session);
    const wire = formatDocumentRef(session.projectSlug, observed.seq);

    const pulled = await pullEditableSlackCanvasOutlastingLease(db, {
      projectId: session.projectId,
      documentId: observed.id,
      actor: providerActorFromSession(session),
    });
    if (pulled.kind === "busy") {
      throw new McpToolError(
        `${wire} is being refreshed from Slack by another writer — retry in a moment. Nothing was written.`,
      );
    }
    if (pulled.kind === "not_provider_backed") {
      throw new McpToolError(
        `${wire} lost its Slack binding while being read — re-read it through read({ref}) and retry. Nothing was written.`,
      );
    }
    const [latest] = await db
      .select({ title: documentRevisions.title, body: documentRevisions.canonicalMarkdown })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, observed.id),
          eq(documentRevisions.id, pulled.documentRevisionId),
        ),
      )
      .limit(1);
    if (!latest) throw new McpToolError(`${wire} has no revision for its latest Slack pull`);
    const patched = applyLiteralPatch(latest.body, input.old_string, input.new_string);
    if (patched.kind !== "replaced") {
      throw new McpToolError(literalPatchRefusalMessage(patched));
    }
    return writeThroughCanvas(db, session, "patch_document", "patched", observed, {
      projectId: session.projectId,
      projectSlug: session.projectSlug,
      baseRevisionId: pulled.documentRevisionId,
      baseObservationId: pulled.observationId,
      rationale,
      proposed: { title: latest.title, body: assertBody(patched.body) },
    });
  }

  const result = await withResultInputInvalidationDrain(db, () =>
    db.transaction(async (tx) => {
      const doc = await resolveDocument(tx, session, input.document_id, { lock: true });
      await assertWritable(tx, doc, session);
      await assertNativeMutationAllowed(tx, doc);
      const patched = applyLiteralPatch(doc.body, input.old_string, input.new_string);
      if (patched.kind !== "replaced") {
        throw new McpToolError(literalPatchRefusalMessage(patched));
      }
      const body = assertBody(patched.body);
      const newVersion = doc.version + 1;
      const updated = await tx
        .update(documents)
        .set({
          body,
          version: newVersion,
          updatedByAgentId: session.agentId,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, doc.id))
        .returning();
      const updatedDoc = updated[0];
      if (!updatedDoc) throw new McpToolError("failed to update document");
      const liveUpdatedDoc = requireLiveDocument(updatedDoc);
      const revisionAfter = await insertExactRevision(tx, actor, {
        document: liveUpdatedDoc,
        rationale,
      });
      const docAfter: LiveDocumentRow = {
        ...liveUpdatedDoc,
        currentRevisionId: revisionAfter.id,
      };
      await insertDocumentChangelog(tx, actor, {
        action: "patch",
        beforeDoc: doc,
        afterDoc: docAfter,
        document: doc,
        version: newVersion,
        rationale,
      });
      return docAfter;
    }),
  );

  await emitDocumentUpdated(db, session, result, { action: "patched" });
  return toView(db, result, {
    actingTaskId: session.taskId,
    projectSlug: session.projectSlug,
  });
}

export interface DeleteDocumentInput {
  document_id: string;
  version: number;
  rationale: string;
}

export interface DeleteDocumentAsHumanInput {
  documentId: string;
  version: number;
  rationale: string;
}

interface DeletedDocumentResult {
  id: string;
  seq: number;
  version: number;
  projectId: string;
  /** Kept, hidden from the Library, until nothing pins it. */
  released: boolean;
}

/** What a member delete leaves for the released-document sweep. */
const RELEASABLE_PIN_REASONS: ReadonlySet<DocumentRetentionReason> = new Set([
  "result",
  "proposal",
  "attachment",
]);

/** The rationale a member's blank delete records. */
export const DEFAULT_MEMBER_DELETE_RATIONALE = "Deleted by a project member";

/** Rolls the delete's savepoint back: the document stays, pinned. */
class DocumentPinnedError extends Error {
  constructor(readonly reasons: DocumentAuthorityProjection["retention"]["reasons"]) {
    super("document is pinned");
  }
}

function pinnedRefusal(seq: number, reasons: readonly DocumentRetentionReason[]): McpToolError {
  return new McpToolError(
    `Document ${String(seq)} is pinned by ${formatDocumentRetentionReasons(reasons)} and cannot be deleted`,
  );
}

/**
 * Delete `doc` unless something pins it, inside a savepoint. The caller holds
 * the Canvas and key locks and has locked the document's bindings; the
 * savepoint detaches them, locks the document and probes its pins. A pin
 * rolls the savepoint back, so a kept document keeps its bindings and their
 * cleanup work untouched. Returns the pin reasons, empty once deleted.
 */
async function deleteDocumentUnlessPinned<Row extends { id: string }>(
  tx: Tx,
  observed: Pick<DocumentRow, "id" | "projectId" | "version">,
  lockDocument: (sp: Tx) => Promise<Row>,
  write: (sp: Tx, doc: Row) => Promise<void>,
  opts: { abandon?: boolean } = {},
): Promise<DocumentAuthorityProjection["retention"]["reasons"]> {
  try {
    await tx.transaction(async (sp) => {
      await detachDocumentBindings(sp, {
        projectId: observed.projectId,
        documentId: observed.id,
        targetVersion: (observed.version ?? 0) + 1,
        ...(opts.abandon === true ? { abandon: true } : {}),
      });
      const doc = await lockDocument(sp);
      const reasons = await documentPinReasons(sp, doc.id);
      if (reasons.length > 0) throw new DocumentPinnedError(reasons);
      await write(sp, doc);
    });
    return [];
  } catch (error) {
    if (error instanceof DocumentPinnedError) return error.reasons;
    throw error;
  }
}

/** Lock the bindings a delete may detach, before any savepoint, in deletion order. */
async function lockDocumentBindingRows(tx: Tx, projectId: string, documentId: string) {
  await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(
      and(eq(documentBindings.projectId, projectId), eq(documentBindings.documentId, documentId)),
    )
    .orderBy(asc(documentBindings.id))
    .for("update");
}

async function writeDocumentDelete(
  tx: Tx,
  actor: DocumentMutationActor,
  doc: LiveDocumentRow,
  rationale: string,
): Promise<number> {
  const deleteVersion = doc.version + 1;
  // The audit row outlives the document: its diff carries the deleted
  // body as a patch to nothing, so the prose is recoverable from the log.
  await insertDocumentChangelog(tx, actor, {
    action: "delete",
    beforeDoc: doc,
    afterDoc: null,
    document: doc,
    version: deleteVersion,
    rationale,
  });
  await tx
    .delete(taskAttachments)
    .where(and(eq(taskAttachments.documentId, doc.id), isNotNull(taskAttachments.revokedAt)));
  await deleteDocumentProposalHistory(tx, doc.id);
  await tx.delete(documents).where(eq(documents.id, doc.id));
  return deleteVersion;
}

async function deleteDocumentCore(
  db: AppDb,
  actor: DocumentMutationActor,
  input: { documentId: string; version: number; rationale: string; wire: boolean },
  session?: ResolvedMcpSession,
): Promise<DeletedDocumentResult> {
  const rationale =
    actor.kind === "human" && input.rationale.trim() === ""
      ? DEFAULT_MEMBER_DELETE_RATIONALE
      : assertRationale(input.rationale);
  if (input.wire && session === undefined) {
    throw new McpToolError("agent session required");
  }

  let result: DeletedDocumentResult | null = null;
  for (let attempt = 1; attempt <= MAX_OWNER_LOCK_ATTEMPTS && result === null; attempt++) {
    try {
      result = await db.transaction(async (tx) => {
        // Read the owner without a row lock, acquire the canvas lock, then lock
        // and recheck the document. A concurrent move retries with its new
        // owner rather than deleting while holding the wrong advisory lock.
        const resolve = (sp: Tx, lock: boolean) =>
          input.wire && session !== undefined
            ? resolveDocument(sp, session, input.documentId, lock ? { lock: true } : undefined)
            : resolveDocumentById(
                sp,
                actor.projectId,
                input.documentId,
                lock ? { lock: true } : undefined,
              );
        const observed = await resolve(tx, false);
        await lockCanvasTasksInTransaction(tx, observed.taskId === null ? [] : [observed.taskId]);
        const heldKeys = await lockDocumentKeyRows(tx, observed);
        if (actor.kind === "agent" && session !== undefined) {
          // `assertWritable` reads the source task's state FOR SHARE. Take it
          // here, with the other task rows, before bindings and the document.
          await lockWritableSourceTaskState(tx, observed, session);
        }
        // Bindings lock before the document row, outside the savepoint, so a
        // kept document still holds them after the savepoint rolls back.
        // Unpinned owned bindings lose their document in the savepoint and
        // their cleanup work is armed there, so the Canvas outlives a deleted
        // document only as a detached binding the sweeper cleans up. A pinned
        // binding stays attached and refuses below. No mirror mark follows:
        // with no attached binding left, a mark would provision a new binding
        // on the document being deleted.
        await lockDocumentBindingRows(tx, observed.projectId, observed.id);
        const checked = async (sp: Tx) => {
          const doc = await resolve(sp, true);
          if (doc.taskId !== observed.taskId || !documentKeysHeld(heldKeys, doc)) {
            throw new DocumentOwnerChangedError();
          }
          if (actor.kind === "agent" && session !== undefined) {
            await assertWritable(sp, doc, session);
            if (doc.placement === "library") {
              throw new McpToolError("only a project member may delete a library document");
            }
          }
          if (actor.kind === "human" && doc.placement !== "library") {
            throw new McpToolError("only Library documents can be deleted by a project member");
          }
          if (actor.kind === "human" && doc.retentionState === "released") {
            throw new McpToolError(
              `Document ${String(doc.seq)} was already deleted from the Library`,
            );
          }
          await assertNativeMutationAllowed(sp, doc);
          return doc;
        };
        const assertVersion = (doc: LiveDocumentRow) => {
          if (input.version !== doc.version) {
            throw new McpToolError(
              `conflict: document ${String(doc.seq)} moved from version ${String(input.version)} to ${String(doc.version)} since you read it. Nothing was written — re-read it before deleting.`,
            );
          }
        };
        const outcome: { deleted?: { doc: LiveDocumentRow; version: number } } = {};
        const pins = await deleteDocumentUnlessPinned(tx, observed, checked, async (sp, doc) => {
          assertVersion(doc);
          outcome.deleted = { doc, version: await writeDocumentDelete(sp, actor, doc, rationale) };
        });
        if (outcome.deleted !== undefined) {
          const { doc, version } = outcome.deleted;
          return { id: doc.id, seq: doc.seq, version, projectId: doc.projectId, released: false };
        }
        // Kept: the savepoint rolled back. Relock and decide under the lock.
        const doc = await checked(tx);
        const reasons = await documentPinReasons(tx, doc.id);
        // The last pin went while the savepoint rolled back: delete it on a fresh attempt.
        if (reasons.length === 0 && pins.length > 0) throw new DocumentOwnerChangedError();
        if (
          actor.kind !== "human" ||
          !reasons.every((reason) => RELEASABLE_PIN_REASONS.has(reason))
        ) {
          throw pinnedRefusal(doc.seq, reasons);
        }
        assertVersion(doc);
        // Hidden from the Library and discovery. Its references keep working;
        // the released-document sweep deletes it once none is left.
        await tx
          .update(documents)
          .set({
            retentionState: "released",
            releasedAt: new Date(),
            releasedByUserId: actor.userId,
            releaseRationale: rationale,
          })
          .where(eq(documents.id, doc.id));
        return {
          id: doc.id,
          seq: doc.seq,
          version: doc.version,
          projectId: doc.projectId,
          released: true,
        };
      });
    } catch (error) {
      if (error instanceof DocumentOwnerChangedError) {
        if (attempt < MAX_OWNER_LOCK_ATTEMPTS) continue;
        throw new McpToolError("document owner changed while deleting — re-read and retry");
      }
      throw error;
    }
  }
  if (result === null) {
    throw new McpToolError("document owner changed while deleting — re-read and retry");
  }

  // Freshness is intentionally post-commit and best effort. The delete and its
  // durable changelog/mirror cleanup signal are already one atomic fact.
  await publishDocumentChanged(db, result.projectId);
  await publishDocumentTaskChanges(db, {
    documentIds: [result.id],
    sources: ["documents", "document_revisions", "document_changelog"],
  });
  return result;
}

/** Released or orphaned documents the sweep considers per pass, per kind. */
const RELEASED_DOCUMENT_SWEEP_LIMIT = 50;

/**
 * A task-placed document no task owns any more: task retention detached it
 * from its last task while something else still pinned it.
 */
function orphanedTaskDocumentSql(): SQL {
  return sql`(${documents.placement} = 'task' AND ${documents.taskId} IS NULL AND ${documents.sourceTaskId} IS NULL AND ${documents.retentionState} = 'ordinary')`;
}

export function releasedDocumentCandidatesQuery(db: AppDb | Tx) {
  return db
    .select({ id: documents.id, projectId: documents.projectId })
    .from(documents)
    .where(and(sql`${documents.retentionState} = 'released'`, documentUnpinnedSql(documents.id)))
    .orderBy(asc(documents.id))
    .limit(RELEASED_DOCUMENT_SWEEP_LIMIT);
}

export function orphanedTaskDocumentCandidatesQuery(db: AppDb | Tx) {
  return db
    .select({ id: documents.id, projectId: documents.projectId })
    .from(documents)
    .where(and(orphanedTaskDocumentSql(), documentUnpinnedSql(documents.id)))
    .orderBy(asc(documents.id))
    .limit(RELEASED_DOCUMENT_SWEEP_LIMIT);
}

/**
 * Delete documents nothing pins any more: the last task attachment, live-task
 * proposal or Result item went, by task retention in any project, attachment
 * expiry or a revoke. A released document records the member's release as its
 * changelog `delete` row; an orphaned task document goes the way task
 * retention deletes one, without a changelog. A document pinned again by the
 * time it is locked is kept for a later pass. Returns how many it deleted.
 */
export async function sweepReleasedDocuments(db: AppDb, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const released = await releasedDocumentCandidatesQuery(db);
  signal?.throwIfAborted();
  const candidates = [
    ...released.map((row) => ({ ...row, orphan: false })),
    ...(await orphanedTaskDocumentCandidatesQuery(db)).map((row) => ({ ...row, orphan: true })),
  ];
  const deleted: { id: string; projectId: string }[] = [];
  for (const candidate of candidates) {
    if (signal?.aborted) break;
    const eligible = candidate.orphan
      ? orphanedTaskDocumentSql()
      : eq(documents.retentionState, "released");
    const outcome = await withoutJit(db, async (tx) => {
      // Project first, like project deletion and task retention: the deletion's
      // project-keyed writes (analytics archive, changelog) must not wait on the
      // project row while this transaction holds the document.
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, candidate.projectId))
        .for("key share");
      if (project === undefined) return false;
      const [observed] = await tx
        .select()
        .from(documents)
        .where(and(eq(documents.id, candidate.id), eligible))
        .limit(1);
      if (observed === undefined) return false;
      await lockCanvasTasksInTransaction(tx, observed.taskId === null ? [] : [observed.taskId]);
      const heldKeys = await lockDocumentKeyRows(tx, observed);
      await lockDocumentBindingRows(tx, observed.projectId, observed.id);
      const done: { deleted?: true } = {};
      try {
        if (candidate.orphan) {
          // Any state: an expired task can leave a reserved create behind.
          await deleteDocumentUnlessPinned(
            tx,
            observed,
            async (sp) => {
              const [doc] = await sp
                .select()
                .from(documents)
                .where(and(eq(documents.id, observed.id), eligible))
                .for("update");
              if (doc === undefined || !documentKeysHeld(heldKeys, doc)) {
                throw new DocumentOwnerChangedError();
              }
              return doc;
            },
            async (sp, doc) => {
              await purgeUnownedDocumentRows(sp, doc);
              done.deleted = true;
            },
            { abandon: true },
          );
          return done.deleted === true;
        }
        await deleteDocumentUnlessPinned(
          tx,
          observed,
          async (sp) => {
            const doc = await resolveDocumentById(sp, observed.projectId, observed.id, {
              lock: true,
            });
            if (
              doc.retentionState !== "released" ||
              doc.taskId !== observed.taskId ||
              !documentKeysHeld(heldKeys, doc)
            ) {
              throw new DocumentOwnerChangedError();
            }
            return doc;
          },
          async (sp, doc) => {
            // The changelog names the member who deleted it from the Library.
            await writeDocumentDelete(
              sp,
              { kind: "provider", projectId: doc.projectId, userId: doc.releasedByUserId },
              doc,
              doc.releaseRationale ?? DEFAULT_MEMBER_DELETE_RATIONALE,
            );
            done.deleted = true;
          },
        );
      } catch (error) {
        // Moved or gone while this pass waited; a later pass reads it afresh.
        if (error instanceof DocumentOwnerChangedError || error instanceof McpToolError)
          return false;
        throw error;
      }
      return done.deleted === true;
    });
    if (outcome) deleted.push(candidate);
  }
  for (const projectId of new Set(deleted.map((doc) => doc.projectId))) {
    await publishDocumentChanged(db, projectId);
  }
  if (deleted.length > 0) {
    await publishDocumentTaskChanges(db, {
      documentIds: deleted.map((doc) => doc.id),
      sources: ["documents", "document_revisions", "document_changelog"],
    });
  }
  return deleted.length;
}

export async function mcpDeleteDocument(
  db: AppDb,
  session: ResolvedMcpSession,
  input: DeleteDocumentInput,
): Promise<{ id: string; version: number; deleted: true }> {
  const deleted = await deleteDocumentCore(
    db,
    actorFromSession(session),
    {
      documentId: input.document_id,
      version: input.version,
      rationale: input.rationale,
      wire: true,
    },
    session,
  );
  return {
    id: formatDocumentRef(session.projectSlug, deleted.seq),
    version: deleted.version,
    deleted: true,
  };
}

export async function deleteDocumentAsHuman(
  db: AppDb,
  actor: HumanDocumentActor,
  input: DeleteDocumentAsHumanInput,
): Promise<DeletedDocumentResult> {
  return deleteDocumentCore(db, humanActor(actor), {
    documentId: input.documentId,
    version: input.version,
    rationale: input.rationale,
    wire: false,
  });
}
