import { and, eq, inArray } from "drizzle-orm";

import { extractAgentDocumentRefs, extractAgentTaskRefs } from "@/lib/document-ref-ingress";
import { formatDocumentRevisionRef, formatTaskRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  assertNormalWorkProjectAuthorityHeld,
  isNormalWorkProjectAuthorityHeld,
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  NormalWorkPreparationChangedError,
  prepareNormalWorkProjectParticipants,
  ProjectDeletionStartedError,
  projectAccessSql,
  recheckNormalWorkProjectParticipants,
} from "@/server/db/normal-work-authority";
import { documentKinds, documentRevisions, documents, projects, tasks } from "@/server/db/schema";
import {
  dispatchDocumentAttachmentNotices,
  insertParentAgentDocumentAttachmentInTransaction,
  requireLiveDocument,
  recordDocumentAttachmentOriginInTransaction,
  revokeDocumentAttachmentAsHumanInTransaction,
  reserveDocumentAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import { resolveTaskDocumentAgentAccess } from "@/server/engine/documents";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { requestCanvasPulls } from "@/server/integrations/slack/canvas-pull-demand";
import {
  applyTaskRefAttachmentsInTransaction,
  discoverTaskRefAttachmentsInTransaction,
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
  validateTaskRefAttachmentsInTransaction,
  type PreparedTaskRefAttachments,
  type TaskRefAttachmentAdmission,
} from "@/server/engine/task-ref-attachments";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";

/**
 * Text a collab coordinator sends into a direct child. Every document it cites
 * outside the child's project is attached to the child with the coordinator
 * task's own access, so the child can read what its parent pointed at.
 */
export interface ParentAgentDocumentRefs {
  session: ResolvedMcpSession;
  /** The project of the child the text is sent to. */
  destinationProjectId: string;
  markdown: readonly string[];
}

/** What one transaction attempt granted. Published once that attempt commits. */
export interface ParentAgentDocumentGrants {
  emitted: EmittedSystemInputs;
  notices: DocumentAttachmentNoticeTrigger[];
}

interface CitedDocument {
  ref: string;
  documentId: string;
  documentProjectId: string;
  revisionId: string | null;
}

interface Discovered {
  documents: CitedDocument[];
  /** A cited ref that names no readable live document, or `null`. */
  unreadable: string | null;
  projectIds: string[];
}

interface Prepared extends Discovered {
  tx: Tx;
}

const preparedRefs = new WeakMap<ParentAgentDocumentRefs, Prepared>();

/** Refs for a collab coordinator's child-bound text; `undefined` for every other session. */
export function collabParentDocumentRefs(
  session: ResolvedMcpSession,
  destinationProjectId: string,
  markdown: readonly (string | null | undefined)[],
): ParentAgentDocumentRefs | undefined {
  if (session.childParent !== "collab") return undefined;
  // Transports trim some texts before the child sees them (finding comments,
  // Result feedback): leading indentation that reads as a code block here
  // reaches the child as prose, so both spellings count.
  const texts = markdown
    .filter((text): text is string => typeof text === "string" && text !== "")
    .flatMap((text) => (text.trim() === text ? [text] : [text, text.trim()]));
  if (!texts.some((text) => extractAgentDocumentRefs(text).length > 0)) return undefined;
  return { session, destinationProjectId, markdown: texts };
}

function citedRefValues(refs: ParentAgentDocumentRefs | undefined): string {
  return JSON.stringify(
    [
      ...new Set(
        (refs?.markdown ?? []).flatMap((text) =>
          extractAgentDocumentRefs(text).map((ref) => ref.value),
        ),
      ),
    ].sort(),
  );
}

/** Whether text read under the owner locks cites other refs than the prepared text did. */
export function parentAgentDocumentCitationsChanged(
  prepared: ParentAgentDocumentRefs | undefined,
  locked: ParentAgentDocumentRefs | undefined,
): boolean {
  return citedRefValues(prepared) !== citedRefValues(locked);
}

/**
 * Read-only: cited documents resolve only in available projects of the
 * coordinator's account. An unavailable parent or destination, or no cited
 * document outside the destination, needs no lock at all, so a replay never
 * depends on a cited project's availability.
 */
async function discover(tx: Tx, refs: ParentAgentDocumentRefs): Promise<Discovered> {
  const { session, destinationProjectId } = refs;
  const [destination] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, destinationProjectId))
    .limit(1);
  // The child resolves its own project's documents itself; no grant is asked for.
  const parsed = refs.markdown
    .flatMap((text) => extractAgentDocumentRefs(text))
    .filter((ref) => ref.projectSlug !== destination?.slug);
  if (parsed.length === 0) return { documents: [], unreadable: null, projectIds: [] };
  const hosts = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        inArray(projects.id, [session.projectId, destinationProjectId]),
        eq(projects.accountId, session.accountId),
        projectAccessSql(projects.id),
      ),
    );
  const hostIds = new Set(hosts.map((row) => row.id));
  if (!hostIds.has(session.projectId) || !hostIds.has(destinationProjectId)) {
    return { documents: [], unreadable: parsed[0]?.value ?? null, projectIds: [] };
  }
  const byDocument = new Map<string, CitedDocument>();
  let unreadable: string | null = null;
  for (const ref of parsed) {
    const [row] = await tx
      .select({
        documentId: documents.id,
        documentProjectId: documents.projectId,
      })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(
          eq(projects.accountId, session.accountId),
          eq(projects.slug, ref.projectSlug),
          projectAccessSql(projects.id),
          eq(documents.seq, ref.documentSequence),
          eq(documents.state, "live"),
        ),
      )
      .limit(1);
    let revisionId: string | null = null;
    if (row && ref.revision !== null) {
      const [revision] = await tx
        .select({ id: documentRevisions.id })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.projectId, row.documentProjectId),
            eq(documentRevisions.documentId, row.documentId),
            eq(documentRevisions.version, ref.revision),
          ),
        )
        .limit(1);
      revisionId = revision?.id ?? null;
      if (!revision) {
        unreadable ??= ref.value;
        continue;
      }
    }
    if (!row) {
      unreadable ??= ref.value;
      continue;
    }
    if (row.documentProjectId === destinationProjectId || byDocument.has(row.documentId)) continue;
    byDocument.set(row.documentId, { ref: ref.value, ...row, revisionId });
  }
  const cited = [...byDocument.values()].sort((left, right) =>
    `${left.documentProjectId}:${left.documentId}`.localeCompare(
      `${right.documentProjectId}:${right.documentId}`,
    ),
  );
  return {
    documents: cited,
    unreadable,
    projectIds: cited.length
      ? [
          ...new Set([
            session.projectId,
            destinationProjectId,
            ...cited.map((document) => document.documentProjectId),
          ]),
        ].sort()
      : [],
  };
}

function sameDiscovery(left: Discovered, right: Discovered): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Cited projects each preparing transaction locked. A registered MCP prefix
 * prepares on the fence transaction before the session task; the engine body
 * prepares again in a savepoint under that task, so it may only re-take
 * projects the prefix already holds.
 */
const preparedRootProjects = new WeakMap<object, ReadonlySet<string>>();

function recordPreparedRoot(tx: Tx, projectIds: readonly string[]): void {
  preparedRootProjects.set(tx, new Set([...(preparedRootProjects.get(tx) ?? []), ...projectIds]));
}

function assertWithinRootPreparation(within: AppDb | Tx | undefined, discovered: Discovered): void {
  const root = within === undefined ? undefined : preparedRootProjects.get(within);
  if (root && discovered.projectIds.some((id) => !root.has(id)))
    throw new McpToolError("cited documents changed; retry");
}

/**
 * Root prefix for paths without a provider prefix: one account/project batch
 * over the coordinator, destination and cited document projects, before any
 * task owner. Each call replaces the preparation the leaf consumes. `within`
 * is the caller's database handle: when it is a fence transaction whose prefix
 * already prepared, a project outside that batch refuses instead of locking
 * after the task.
 */
export async function prepareParentAgentDocumentRefsInTransaction(
  tx: Tx,
  refs: ParentAgentDocumentRefs | undefined,
  within?: AppDb | Tx,
): Promise<void> {
  if (!refs) {
    recordPreparedRoot(tx, []);
    return;
  }
  const discovered = await discover(tx, refs);
  assertWithinRootPreparation(within, discovered);
  if (discovered.projectIds.length > 0) {
    await lockNormalWorkAccounts(tx, { projectIds: discovered.projectIds });
    try {
      await lockNormalWorkProjects(tx, discovered.projectIds);
    } catch (error) {
      if (error instanceof ProjectDeletionStartedError)
        throw new McpToolError("cited documents changed; retry");
      throw error;
    }
    if (!sameDiscovery(discovered, await discover(tx, refs)))
      throw new McpToolError("cited documents changed; retry");
  }
  recordPreparedRoot(tx, discovered.projectIds);
  preparedRefs.set(refs, { ...discovered, tx });
}

/** Root prefix for roots whose provider prefix consumes the project batch (Result review). */
export async function prepareParentAgentDocumentRefParticipantsInTransaction(
  tx: Tx,
  refs: ParentAgentDocumentRefs | undefined,
  within?: AppDb | Tx,
): Promise<void> {
  if (!refs) {
    recordPreparedRoot(tx, []);
    return;
  }
  const discovered = await discover(tx, refs);
  assertWithinRootPreparation(within, discovered);
  recordPreparedRoot(tx, discovered.projectIds);
  if (discovered.projectIds.length > 0) {
    await prepareNormalWorkProjectParticipants(tx, discovered.projectIds);
    recheckNormalWorkProjectParticipants(tx, async () => {
      if (!sameDiscovery(discovered, await discover(tx, refs)))
        throw new NormalWorkPreparationChangedError();
    });
  }
  preparedRefs.set(refs, { ...discovered, tx });
}

/** Hold the prepared projects on `tx`. A nested writer re-registers the root's held rows. */
async function holdPreparedProjects(tx: Tx, prepared: Prepared): Promise<void> {
  if (prepared.projectIds.every((id) => isNormalWorkProjectAuthorityHeld(tx, id))) return;
  if (tx === prepared.tx) throw new Error("parent agent document projects are not held");
  await lockNormalWorkAccounts(tx, { projectIds: prepared.projectIds });
  await lockNormalWorkProjects(tx, prepared.projectIds);
}

/**
 * Leaf of a fresh child-bound write, after the child's owners are held. Grants
 * the child every prepared cited document it cannot read yet; an existing
 * effective attachment stays as it is. A document the coordinator cannot read
 * refuses the whole write.
 */
export async function attachParentAgentDocumentRefsInTransaction(
  tx: Tx,
  refs: ParentAgentDocumentRefs | undefined,
  childTaskId: string,
): Promise<ParentAgentDocumentGrants> {
  const grants: ParentAgentDocumentGrants = { emitted: new EmittedSystemInputs(), notices: [] };
  if (!refs) return grants;
  const prepared = preparedRefs.get(refs);
  if (!prepared) throw new Error("parent agent document refs were not prepared");
  const { session } = refs;
  const [child] = await tx
    .select({ projectId: tasks.projectId, number: tasks.number, projectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, childTaskId))
    .limit(1);
  if (!child) throw new McpToolError("child task not found");
  const childRef = formatTaskRef(child.projectSlug, child.number);
  if (prepared.unreadable !== null) {
    throw new McpToolError(
      `document ${prepared.unreadable} is not readable by this task, so it cannot be attached to ${childRef}`,
    );
  }
  const targets = prepared.documents.filter(
    (document) => document.documentProjectId !== child.projectId,
  );
  if (targets.length === 0) return grants;
  const projectSet = new Set(prepared.projectIds);
  if (
    !projectSet.has(child.projectId) ||
    targets.some((document) => !projectSet.has(document.documentProjectId))
  )
    throw new McpToolError("cited documents changed; retry");
  await holdPreparedProjects(tx, prepared);
  for (const projectId of prepared.projectIds)
    await assertNormalWorkProjectAuthorityHeld(tx, projectId);

  const [parent] = await tx
    .select({ createdBy: tasks.createdBy })
    .from(tasks)
    .where(eq(tasks.id, session.taskId))
    .limit(1);
  if (!parent) throw new McpToolError("task not found");

  const granted: string[] = [];
  for (const target of targets) {
    const [owner] = await tx
      .select({ document: documents, accountId: projects.accountId, slug: projects.slug })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(eq(documents.id, target.documentId), eq(documents.projectId, target.documentProjectId)),
      )
      .limit(1)
      .for("update", { of: documents });
    if (!owner || owner.accountId !== session.accountId)
      throw new McpToolError(`document ${target.ref} not found`);
    const document = owner.document;
    requireLiveDocument(document);
    const [kind] = await tx
      .select({ name: documentKinds.name })
      .from(documentKinds)
      .where(
        and(eq(documentKinds.projectId, document.projectId), eq(documentKinds.name, document.kind)),
      )
      .limit(1);
    if (!kind) throw new McpToolError("document kind is unavailable in its owning project");

    const existing = await resolveEffectiveDocumentAttachment(tx, {
      taskId: childTaskId,
      documentId: document.id,
      lock: true,
    });
    if (existing) continue;
    const access = await resolveTaskDocumentAgentAccess(
      tx,
      { taskId: session.taskId, projectId: session.projectId },
      document,
      { lock: true },
    );
    if (access === null) {
      throw new McpToolError(
        `document ${target.ref} is not readable by this task, so it cannot be attached to ${childRef}`,
      );
    }
    const revisionId = target.revisionId ?? document.currentRevisionId;
    const [revision] = await tx
      .select({ id: documentRevisions.id, version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, document.projectId),
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.id, revisionId),
        ),
      )
      .limit(1);
    if (!revision) throw new McpToolError("document revision not found");
    grants.notices.push(
      await insertParentAgentDocumentAttachmentInTransaction(tx, {
        accountId: session.accountId,
        task: { id: childTaskId, projectId: child.projectId },
        document: { id: document.id, projectId: document.projectId },
        revision: {
          id: revision.id,
          ref: formatDocumentRevisionRef(owner.slug, document.seq, revision.version),
        },
        agentAccess: access,
        grantedByUserId: parent.createdBy,
        agentId: session.agentId,
      }),
    );
    granted.push(document.id);
  }
  // A grant reads the document's live Canvas before the child sees it.
  await requestCanvasPulls(tx, { documentIds: granted });
  await reserveDocumentAttachmentNoticesInTransaction(tx, grants.notices, grants.emitted);
  return grants;
}

/** After commit: publishes the attachment events, then notifies the child coordinators. */
export async function publishParentAgentDocumentGrants(
  db: AppDb,
  value: ParentAgentDocumentGrants | readonly ParentAgentDocumentGrants[] | null | undefined,
): Promise<void> {
  if (!value) return;
  const values: readonly ParentAgentDocumentGrants[] = "emitted" in value ? [value] : value;
  for (const each of values) await each.emitted.publish(db);
  const notices = values.flatMap((each) => each.notices);
  if (notices.length === 0) return;
  runAfterCommit(db, "parent agent document attachment notices", async (root) => {
    await dispatchDocumentAttachmentNotices(root, notices);
  });
}

interface ParentAgentTaskRefsInput {
  session: ResolvedMcpSession;
  destinationProjectId: string;
  /** Absent only for a freshly created child. */
  taskId?: string;
  /** The exact accepted text, without generated or relayed context. */
  markdown: readonly (string | null | undefined)[];
  origin?: "setup" | "independent";
  /** Combined saved fields, for release only. */
  retainedSetupMarkdown?: readonly (string | null | undefined)[];
  extraTaskIds?: readonly string[];
}

function extractParentAgentTaskRefs(texts: ParentAgentTaskRefsInput["markdown"]) {
  const refs = texts.flatMap((text) => (text ? extractAgentTaskRefs(text) : []));
  return [...new Map(refs.map((ref) => [ref.value, ref])).values()];
}

/** Compare authored citations discovered at the root with the locked, accepted text. */
export function parentAgentTaskCitationsChanged(
  prepared: PreparedParentAgentTaskRefs | undefined,
  markdown: ParentAgentTaskRefsInput["markdown"],
  retainedSetupMarkdown?: ParentAgentTaskRefsInput["retainedSetupMarkdown"],
): boolean {
  const expected = prepared && parentTaskRefs.get(prepared);
  return (
    refValues(expected?.markdown ?? []) !== refValues(markdown) ||
    refValues(expected?.retainedSetupMarkdown ?? []) !== refValues(retainedSetupMarkdown ?? [])
  );
}

function refValues(markdown: ParentAgentTaskRefsInput["markdown"]): string {
  return JSON.stringify(
    extractParentAgentTaskRefs(markdown)
      .map((ref) => ref.value)
      .sort(),
  );
}

export interface PreparedParentAgentTaskRefs {
  readonly attachmentRefs: PreparedTaskRefAttachments;
}

const parentTaskRefs = new WeakMap<PreparedParentAgentTaskRefs, ParentAgentTaskRefsInput>();

/**
 * Discovery only. Before owner locks take the account, G authority and sorted
 * project prefix, then include attachmentRefs in the joint owner batch.
 * Pass this exact proof down the same transaction tree, never rediscover
 * after the owner batch. Replays do not prepare or apply grants.
 */
export async function discoverParentAgentTaskRefsInTransaction(
  tx: Tx,
  input: ParentAgentTaskRefsInput,
): Promise<PreparedParentAgentTaskRefs | undefined> {
  const { session, destinationProjectId } = input;
  if (session.childParent !== "collab") return undefined;
  const refs = extractParentAgentTaskRefs(input.markdown);
  if (!refs.length && input.retainedSetupMarkdown === undefined && !input.extraTaskIds?.length)
    return undefined;
  const attachmentRefs = await discoverTaskRefAttachmentsInTransaction(tx, {
    accountId: session.accountId,
    projectId: destinationProjectId,
    taskId: input.taskId,
    refs,
    actor: { kind: "agent", session },
    origin: input.origin ?? "independent",
    retainedSetupRefs:
      input.retainedSetupMarkdown === undefined
        ? undefined
        : extractParentAgentTaskRefs(input.retainedSetupMarkdown),
    extraTaskIds: input.extraTaskIds,
  });
  const prepared = Object.freeze({ attachmentRefs });
  parentTaskRefs.set(prepared, {
    ...input,
    markdown: [...input.markdown],
    retainedSetupMarkdown: input.retainedSetupMarkdown && [...input.retainedSetupMarkdown],
  });
  return prepared;
}

/** Complete the ordered retention prefix before entering an accepting owner. */
export async function lockParentAgentTaskRefsInTransaction(
  tx: Tx,
  prepared: PreparedParentAgentTaskRefs | undefined,
  beforeProjects?: () => Promise<void>,
): Promise<void> {
  if (!prepared) return;
  const input = parentTaskRefs.get(prepared);
  if (!input) throw new Error("Missing collab citation preparation");
  await lockNormalWorkAccounts(tx, { accountIds: [input.session.accountId] });
  await beforeProjects?.();
  await lockTaskRefAttachmentAuthorityInTransaction(tx, prepared.attachmentRefs);
  await lockNormalWorkProjects(tx, prepared.attachmentRefs.projectIds);
  await lockTaskRefAttachmentOwnersInTransaction(tx, prepared.attachmentRefs);
}

export interface ParentAgentTaskRefAdmission {
  readonly preparedWireframeCitations: TaskRefAttachmentAdmission["preparedWireframeCitations"];
}

const parentTaskAdmissions = new WeakMap<
  ParentAgentTaskRefAdmission,
  {
    input: ParentAgentTaskRefsInput;
    childTaskId: string;
    admission: TaskRefAttachmentAdmission;
  }
>();

/** Validate the exact citations before any secondary wireframe checks, in the accepting writer. */
export async function validateParentAgentTaskRefsInTransaction(
  tx: Tx,
  prepared: PreparedParentAgentTaskRefs | undefined,
  childTaskId: string,
): Promise<ParentAgentTaskRefAdmission | undefined> {
  if (!prepared) return undefined;
  const input = parentTaskRefs.get(prepared);
  if (!input) throw new Error("Missing collab citation preparation");
  const admission = await validateTaskRefAttachmentsInTransaction(
    tx,
    prepared.attachmentRefs,
    childTaskId,
  );
  const proof = Object.freeze({ preparedWireframeCitations: admission.preparedWireframeCitations });
  parentTaskAdmissions.set(proof, { input, childTaskId, admission });
  return proof;
}

/** Commit only with the accepted mutation, from the same writer that validated this proof. */
export async function applyParentAgentTaskRefsInTransaction(
  tx: Tx,
  proof: ParentAgentTaskRefAdmission | undefined,
): Promise<ParentAgentDocumentGrants> {
  const grants: ParentAgentDocumentGrants = { emitted: new EmittedSystemInputs(), notices: [] };
  if (!proof) return grants;
  const validated = parentTaskAdmissions.get(proof);
  if (!validated) throw new Error("Missing collab citation admission");
  const { input, childTaskId, admission } = validated;
  await applyTaskRefAttachmentsInTransaction(tx, admission);
  if (!admission.parentDocuments.length && !admission.releasedParentDocuments.length) return grants;

  const { session, destinationProjectId } = input;
  const [parent] = await tx
    .select({ createdBy: tasks.createdBy })
    .from(tasks)
    .where(eq(tasks.id, session.taskId));
  if (!parent) throw new McpToolError("task not found");

  for (const dropped of admission.releasedParentDocuments) {
    const revoked = await revokeDocumentAttachmentAsHumanInTransaction(
      tx,
      { projectId: dropped.sourceProjectId, userId: parent.createdBy },
      { documentId: dropped.documentId, taskId: childTaskId, setupOnly: true },
      "ignore",
    );
    if (revoked?.notice) grants.notices.push(revoked.notice);
  }

  const attached: string[] = [];
  for (const target of admission.parentDocuments) {
    const [document] = await tx
      .select()
      .from(documents)
      .where(and(eq(documents.id, target.documentId), eq(documents.projectId, target.projectId)));
    if (!document) throw new NormalWorkPreparationChangedError();
    requireLiveDocument(document);
    const [kind] = await tx
      .select({ name: documentKinds.name })
      .from(documentKinds)
      .where(
        and(eq(documentKinds.projectId, document.projectId), eq(documentKinds.name, document.kind)),
      );
    if (!kind) throw new McpToolError("document kind is unavailable in its owning project");

    const access = await resolveTaskDocumentAgentAccess(tx, session, document, { lock: true });
    if (access === null) throw new NormalWorkPreparationChangedError();
    const existing = await resolveEffectiveDocumentAttachment(tx, {
      taskId: childTaskId,
      documentId: document.id,
      lock: true,
    });
    const origin = input.origin ?? "independent";
    if (existing?.own) await recordDocumentAttachmentOriginInTransaction(tx, existing.own, origin);
    if (existing) continue;

    const [revision] = await tx
      .select({ id: documentRevisions.id, version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, document.projectId),
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.id, target.revisionId ?? document.currentRevisionId),
        ),
      );
    if (!revision) throw new McpToolError("document revision not found");
    grants.notices.push(
      await insertParentAgentDocumentAttachmentInTransaction(tx, {
        accountId: session.accountId,
        task: { id: childTaskId, projectId: destinationProjectId },
        document,
        revision: {
          id: revision.id,
          ref: formatDocumentRevisionRef(target.projectSlug, document.seq, revision.version),
        },
        agentAccess: target.projectId === destinationProjectId ? "read" : access,
        grantedByUserId: parent.createdBy,
        agentId: session.agentId,
        origin,
      }),
    );
    attached.push(document.id);
  }
  await requestCanvasPulls(tx, { documentIds: attached });
  await reserveDocumentAttachmentNoticesInTransaction(tx, grants.notices, grants.emitted);
  return grants;
}
