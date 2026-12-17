import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { ulid } from "ulid";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import type { ParsedAuthoredTaskRef } from "@/lib/document-ref-ingress";
import {
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  NormalWorkPreparationChangedError,
  projectAccessSql,
} from "@/server/db/normal-work-authority";
import {
  accounts,
  documentBindings,
  documentObservations,
  documents,
  members,
  projectLinks,
  projects,
  taskAttachments,
  taskHandoffs,
  taskRetentionClaims,
  tasks,
  wireframes,
} from "@/server/db/schema";
import {
  activeTaskAttachmentSql,
  asDocumentTaskAttachment,
  type DocumentTaskAttachmentRow,
  taskAttachmentConflictWhereSql,
  type TaskAttachmentRow,
} from "@/server/db/task-attachment-rows";
import { taskVisibleToUserSql, taskWritableByHumanSql } from "@/server/db/task-visibility";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { getTransactionParent, isReleasedSavepoint } from "@/server/db/transaction-scope";
import { resolveDocumentGoalContext } from "@/server/engine/goal-document-staging";
import { HandoffRefusal, lockRecordedHandoffAuthority } from "@/server/engine/handoff-authority";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  assertRefReadableInTransaction,
  resolveExactRefTarget,
  sameRefIdentity,
  type ExactRefTarget,
  type RefAttachmentKey,
} from "@/server/engine/ref-read-scope";
import {
  findWireframeCitationInTransaction,
  wireframeParticipationSql,
} from "@/server/engine/wireframe-attachments";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import type { PreparedWireframeCitation } from "@/server/engine/wireframe-ref-ingress";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";

interface PrepareTaskRefsInput {
  accountId: string;
  projectId: string;
  /** Omit only when the accepted mutation creates the recipient. */
  taskId?: string;
  actor: { kind: "human"; userId: string } | { kind: "agent"; session: ResolvedMcpSession };
  refs: readonly ParsedAuthoredTaskRef[];
  origin: "setup" | "independent";
  /** Full saved text after a setup edit, including unsubmitted fields. For release only. */
  retainedSetupRefs?: readonly ParsedAuthoredTaskRef[];
  extraTaskIds?: readonly string[];
  /** Optional external human text may skip unavailable local wireframes. */
  bestEffortLocalWireframes?: boolean;
}

interface ResolvedCitation {
  citation: ParsedAuthoredTaskRef;
  target: ExactRefTarget | null;
}

type Handoff = typeof taskHandoffs.$inferSelect;
const preparedBrand: unique symbol = Symbol("prepared task refs");
export interface PreparedTaskRefAttachments {
  readonly [preparedBrand]: true;
  readonly projectIds: readonly string[];
  readonly taskIds: readonly string[];
}

interface Discovery {
  input: PrepareTaskRefsInput;
  projectIds: string[];
  taskIds: string[];
  destinationSlug: string;
  accepted: ResolvedCitation[];
  retained: ResolvedCitation[];
  handoffs: Handoff[];
  setup: TaskAttachmentRow[];
}

interface Preparation {
  tx: Tx;
  discovery: Discovery;
  authorityLocked: boolean;
  ownerHolders: WeakSet<Tx>;
  inaccessibleHandoffOwners: Set<string>;
  lockedLinkTargets: Set<string>;
  resourceHolders: WeakSet<Tx>;
}

const preparations = new WeakMap<PreparedTaskRefAttachments, Preparation>();
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const isWireframe = (key: RefAttachmentKey) => "wireframeId" in key;
const attachmentIdentity = (sourceProjectId: string, key: RefAttachmentKey) =>
  JSON.stringify([sourceProjectId, key.kind, keyParts(key)]);

function keyParts(key: RefAttachmentKey): readonly (string | number)[] {
  switch (key.kind) {
    case "document":
      return [key.documentId];
    case "wireframe":
      return [key.wireframeId];
    case "wireframeRevision":
      return [key.wireframeRevisionId];
    case "task":
      return [key.retentionSourceTaskId];
    case "todo":
      return [key.todoId];
    case "plan":
      return [key.retentionSourceTaskId, key.planCycle];
    case "planRevision":
      return [key.planId];
    case "result":
      return [key.resultId];
    case "resultAttempt":
      return [key.resultAttemptId];
    case "resultItem":
      return [key.resultItemId];
    case "validation":
      return [key.validationId];
    case "validationFinding":
      return [key.validationFindingId];
    case "artifact":
      return [key.artifactId];
    case "observation":
      return [key.observationId];
  }
}

function rowIdentity(row: TaskAttachmentRow): string {
  // The table's typed-branch CHECK guarantees the fields used for this kind.
  return attachmentIdentity(row.sourceProjectId, row as RefAttachmentKey);
}

const t = taskAttachments;
const conflictTarget = {
  document: [t.taskId, t.documentId],
  wireframe: [t.taskId, t.wireframeId, t.wireframeRole],
  wireframeRevision: [t.taskId, t.wireframeRevisionId],
  task: [t.taskId, t.retentionSourceTaskId],
  todo: [t.taskId, t.todoId],
  plan: [t.taskId, t.retentionSourceTaskId, t.planCycle],
  planRevision: [t.taskId, t.planId],
  result: [t.taskId, t.resultId],
  resultAttempt: [t.taskId, t.resultAttemptId],
  resultItem: [t.taskId, t.resultItemId],
  validation: [t.taskId, t.validationId],
  validationFinding: [t.taskId, t.validationFindingId],
  artifact: [t.taskId, t.artifactId],
  observation: [t.taskId, t.observationId],
} satisfies Record<RefAttachmentKey["kind"], SQLWrapper[]>;

function isManagedRow(row: TaskAttachmentRow) {
  return row.kind !== "document" && row.wireframeRole !== "participation";
}

async function discover(tx: Tx, input: PrepareTaskRefsInput): Promise<Discovery> {
  const [destination] = await tx
    .select({ slug: projects.slug, accountSlug: accounts.slug })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(projects.id, input.projectId),
        eq(projects.accountId, input.accountId),
        projectAccessSql(projects.id),
      ),
    );
  if (!destination) throw new McpToolError("Attachment destination not found");
  const actor = input.actor;
  if (
    actor.kind === "agent" &&
    (actor.session.accountId !== input.accountId || actor.session.childParent !== "collab")
  )
    throw new McpToolError("Only a collab may delegate task refs");
  const projectIds = new Set([input.projectId]);
  const taskIds = new Set([...(input.extraTaskIds ?? []), ...(input.taskId ? [input.taskId] : [])]);
  if (actor.kind === "agent") {
    projectIds.add(actor.session.projectId);
    taskIds.add(actor.session.taskId);
  }
  const ownerIds = new Set<string>();
  const cache = new Map<string, ExactRefTarget | null>();
  const resolve = async (refs: readonly ParsedAuthoredTaskRef[]) => {
    const resolved: ResolvedCitation[] = [];
    for (const citation of refs) {
      let target: ExactRefTarget | null = null;
      if (!citation.accountSlug || citation.accountSlug === destination.accountSlug) {
        if (!cache.has(citation.canonicalRef)) {
          cache.set(
            citation.canonicalRef,
            await resolveExactRefTarget(tx, input.accountId, citation.ref),
          );
        }
        target = cache.get(citation.canonicalRef) ?? null;
      }
      if (target) {
        projectIds.add(target.project.id);
        if (target.ownerTaskId) ownerIds.add(target.ownerTaskId);
      }
      resolved.push({ citation, target });
    }
    return resolved;
  };
  const accepted = await resolve(input.refs);
  const retained = await resolve(input.retainedSetupRefs ?? []);
  const setup =
    input.taskId && input.retainedSetupRefs !== undefined
      ? await tx
          .select()
          .from(taskAttachments)
          .where(
            and(
              eq(taskAttachments.taskId, input.taskId),
              eq(taskAttachments.accountId, input.accountId),
              eq(taskAttachments.taskProjectId, input.projectId),
              activeTaskAttachmentSql(taskAttachments),
              eq(taskAttachments.setup, true),
              projectAccessSql(taskAttachments.sourceProjectId),
            ),
          )
          .orderBy(taskAttachments.id)
      : [];
  for (const row of setup) {
    projectIds.add(row.sourceProjectId);
    if (row.retentionSourceTaskId) taskIds.add(row.retentionSourceTaskId);
  }
  const handoffs = ownerIds.size
    ? await tx
        .select()
        .from(taskHandoffs)
        .where(
          and(
            eq(taskHandoffs.accountId, input.accountId),
            inArray(taskHandoffs.targetTaskIdentity, [...ownerIds]),
          ),
        )
        .orderBy(taskHandoffs.id)
    : [];
  for (const handoff of handoffs) {
    if (!handoff.tombstoneState && handoff.sourceTaskId && handoff.sourceProjectId) {
      projectIds.add(handoff.sourceProjectId);
      taskIds.add(handoff.sourceTaskId);
    }
  }
  for (const id of ownerIds) taskIds.add(id);

  // The sender's goal may own the proving attachment; include structural
  // parents and goal document owners before taking any member of the batch.
  const goalCandidateIds = [
    input.taskId,
    actor.kind === "agent" ? actor.session.taskId : undefined,
  ];
  for (const id of goalCandidateIds) {
    if (!id) continue;
    const goal = await resolveDocumentGoalContext(tx, id);
    if (goal) taskIds.add(goal.goalTaskId);
  }
  const seen = new Set<string>();
  while (seen.size < taskIds.size) {
    const pending = [...taskIds].filter((id) => !seen.has(id));
    for (const id of pending) seen.add(id);
    const rows = await tx
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        parentId: tasks.parentTaskId,
        goalId: tasks.goalTaskId,
      })
      .from(tasks)
      .innerJoin(
        projects,
        and(eq(projects.id, tasks.projectId), eq(projects.accountId, input.accountId)),
      )
      .where(inArray(tasks.id, pending));
    for (const row of rows) {
      projectIds.add(row.projectId);
      if (row.parentId) taskIds.add(row.parentId);
      if (row.goalId) taskIds.add(row.goalId);
    }
  }

  return {
    input,
    projectIds: sorted(projectIds),
    taskIds: sorted(taskIds),
    destinationSlug: destination.slug,
    accepted,
    retained,
    handoffs,
    setup,
  };
}

/** Read-only root discovery. Do not rediscover inside an owner writer. */
export async function discoverTaskRefAttachmentsInTransaction(
  tx: Tx,
  input: PrepareTaskRefsInput,
): Promise<PreparedTaskRefAttachments> {
  const discovery = await discover(tx, input);
  const prepared: PreparedTaskRefAttachments = Object.freeze({
    [preparedBrand]: true as const,
    projectIds: Object.freeze([...discovery.projectIds]),
    taskIds: Object.freeze([...discovery.taskIds]),
  });
  preparations.set(prepared, {
    tx,
    discovery,
    authorityLocked: false,
    ownerHolders: new WeakSet(),
    inaccessibleHandoffOwners: new Set(),
    lockedLinkTargets: new Set(),
    resourceHolders: new WeakSet(),
  });
  return prepared;
}

function preparation(tx: Tx, prepared: PreparedTaskRefAttachments, rootOnly = false): Preparation {
  const state = preparations.get(prepared);
  let ancestor: Tx | undefined = tx;
  while (!rootOnly && ancestor && ancestor !== state?.tx) ancestor = getTransactionParent(ancestor);
  if (!state || ancestor !== state.tx)
    throw new Error("Task ref preparation belongs to another transaction");
  return state;
}

/** Root prefix after account authority. Membership and links precede entity owners. */
export async function lockTaskRefAttachmentAuthorityInTransaction(
  tx: Tx,
  prepared: PreparedTaskRefAttachments,
): Promise<void> {
  const state = preparation(tx, prepared, true);
  if (state.authorityLocked) return;
  const { input, handoffs, accepted } = state.discovery;
  const actor = input.actor;
  const userId = actor.kind === "human" ? actor.userId : actor.session.userId;
  if (userId) {
    const [member] = await tx
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.organizationId, input.accountId), eq(members.userId, userId)))
      .for("share");
    if (!member) throw new McpToolError("Attachment author is not an account member");
  }
  if (actor.kind === "agent") {
    const citedProjects = sorted(
      accepted.flatMap(({ target }) => (target ? [target.project.id] : [])),
    );
    if (citedProjects.length) {
      const links = await tx
        .select({ targetId: projectLinks.targetProjectId })
        .from(projectLinks)
        .where(
          and(
            eq(projectLinks.accountId, input.accountId),
            eq(projectLinks.sourceProjectId, actor.session.projectId),
            inArray(projectLinks.targetProjectId, citedProjects),
          ),
        )
        .orderBy(projectLinks.sourceProjectId, projectLinks.targetProjectId)
        .for("share");
      state.lockedLinkTargets = new Set(links.map((link) => link.targetId));
    }
  }
  for (const handoff of handoffs) {
    try {
      await lockRecordedHandoffAuthority(tx, handoff);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      state.inaccessibleHandoffOwners.add(handoff.targetTaskIdentity);
    }
  }
  state.authorityLocked = true;
}

/** Root task phase. Include other participating owner IDs via extraTaskIds. */
export async function lockTaskRefAttachmentOwnersInTransaction(
  tx: Tx,
  prepared: PreparedTaskRefAttachments | readonly PreparedTaskRefAttachments[],
  extraTaskIds: readonly string[] = [],
): Promise<void> {
  const proofs = "taskIds" in prepared ? [prepared] : prepared;
  const states = proofs.map((proof) => preparation(tx, proof));
  if (states.some((state) => !state.authorityLocked))
    throw new Error("Task ref authority prefix is required");
  if (states.every((state) => ownersLocked(tx, state)) && !extraTaskIds.length) return;
  if (states.some((state) => ownersLocked(tx, state)))
    throw new Error("Task ref owner batch cannot grow after acquisition");
  const taskIds = sorted([...extraTaskIds, ...proofs.flatMap((proof) => proof.taskIds)]);
  if (taskIds.length) {
    // This is a physical retention fence, not entry into the recipient's
    // logical writer. The accepting command still takes its goal receipt first.
    const rows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, taskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK);
    if (rows.length !== taskIds.length) throw new NormalWorkPreparationChangedError();
  }
  for (const state of states) state.ownerHolders.add(tx);
}

function ownersLocked(tx: Tx, state: Preparation): boolean {
  for (let holder: Tx | undefined = tx; holder; holder = getTransactionParent(holder)) {
    if (state.ownerHolders.has(holder)) return true;
  }
  return false;
}

/** Carry a validator-prelock batch into its parent only after successful RELEASE. */
export function promoteTaskRefAttachmentOwnersInTransaction(
  parentTx: Tx,
  releasedSavepoint: Tx,
  prepared: PreparedTaskRefAttachments | readonly PreparedTaskRefAttachments[],
): void {
  if (!isReleasedSavepoint(parentTx, releasedSavepoint))
    throw new Error("Task ref owner batch requires a released savepoint");
  const proofs = "taskIds" in prepared ? [prepared] : prepared;
  for (const proof of proofs) {
    const state = preparation(parentTx, proof);
    if (!state.ownerHolders.has(releasedSavepoint))
      throw new Error("Released savepoint lacks task ref owner batch");
    state.ownerHolders.add(parentTx);
  }
}

/** Convenience for roots without an existing provider/owner prefix. */
export async function prelockTaskRefAttachmentsInTransaction(
  tx: Tx,
  prepared: PreparedTaskRefAttachments,
): Promise<void> {
  const state = preparation(tx, prepared, true);
  await lockNormalWorkAccounts(tx, { accountIds: [state.discovery.input.accountId] });
  await lockTaskRefAttachmentAuthorityInTransaction(tx, prepared);
  await lockNormalWorkProjects(tx, prepared.projectIds);
  await lockTaskRefAttachmentOwnersInTransaction(tx, prepared);
}

const admissionBrand: unique symbol = Symbol("admitted task refs");
export interface TaskRefAttachmentAdmission {
  readonly [admissionBrand]: true;
  readonly preparedWireframeCitations: readonly PreparedWireframeCitation[];
  /** A collab's exact, live document citations, for the specialized writer. */
  readonly parentDocuments: readonly {
    documentId: string;
    projectId: string;
    projectSlug: string;
    revisionId?: string;
  }[];
  readonly releasedParentDocuments: readonly DocumentTaskAttachmentRow[];
}
interface Validated {
  tx: Tx;
  taskId: string;
  input: PrepareTaskRefsInput;
  grants: Map<string, { key: RefAttachmentKey; sourceProjectId: string }>;
  release: TaskAttachmentRow[];
}
const admissions = new WeakMap<TaskRefAttachmentAdmission, Validated>();

interface ExtraResourceIds {
  documentIds?: readonly string[];
  wireframeIds?: readonly string[];
  observationIds?: readonly string[];
}

function resourcesLocked(tx: Tx, state: Preparation): boolean {
  for (let holder: Tx | undefined = tx; holder; holder = getTransactionParent(holder)) {
    if (state.resourceHolders.has(holder)) return true;
  }
  return false;
}

/** Lock the complete stable resource union once, after its owners and before individual targets. */
export async function lockTaskRefAttachmentResourcesInTransaction(
  tx: Tx,
  prepared: PreparedTaskRefAttachments | readonly PreparedTaskRefAttachments[],
  extra: ExtraResourceIds = {},
): Promise<void> {
  const proofs = "taskIds" in prepared ? [prepared] : prepared;
  const states = proofs.map((proof) => preparation(tx, proof));
  if (states.some((state) => !ownersLocked(tx, state)))
    throw new Error("Task ref owner batch is required");
  const documentIds = new Set(extra.documentIds);
  const wireframeIds = new Set(extra.wireframeIds);
  const observationIds = new Set(extra.observationIds);
  if (states.some((state) => resourcesLocked(tx, state))) {
    if (
      states.every((state) => resourcesLocked(tx, state)) &&
      !documentIds.size &&
      !wireframeIds.size &&
      !observationIds.size
    )
      return;
    throw new Error("Task ref resource batch cannot grow after acquisition");
  }
  for (const { discovery } of states) {
    for (const { target } of [...discovery.accepted, ...discovery.retained]) {
      const key = target?.key;
      if (!key) continue;
      if ("wireframeId" in key) wireframeIds.add(key.wireframeId);
      if (key.kind === "document") documentIds.add(key.documentId);
      if (key.kind === "observation") {
        observationIds.add(key.observationId);
        documentIds.add(key.observationDocumentId);
      }
    }
    for (const row of discovery.setup) {
      if (row.wireframeId) wireframeIds.add(row.wireframeId);
      if (row.documentId) documentIds.add(row.documentId);
      if (row.observationId && row.observationDocumentId) {
        observationIds.add(row.observationId);
        documentIds.add(row.observationDocumentId);
      }
    }
  }
  if (extra.observationIds?.length) {
    const observations = await tx
      .select({ documentId: documentObservations.documentId })
      .from(documentObservations)
      .where(inArray(documentObservations.id, extra.observationIds));
    for (const { documentId } of observations) documentIds.add(documentId);
  }
  if (observationIds.size) {
    // Detach holds UPDATE on the binding before it checks for active pins.
    await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(
        inArray(
          documentBindings.id,
          tx
            .select({ id: documentObservations.bindingId })
            .from(documentObservations)
            .where(inArray(documentObservations.id, [...observationIds])),
        ),
      )
      .orderBy(documentBindings.id)
      .for("key share");
  }
  if (documentIds.size)
    await tx
      .select({ id: documents.id })
      .from(documents)
      .where(inArray(documents.id, [...documentIds]))
      .orderBy(documents.projectId, documents.id)
      .for("update");
  if (wireframeIds.size)
    await tx
      .select({ id: wireframes.id })
      .from(wireframes)
      .where(inArray(wireframes.id, [...wireframeIds]))
      .orderBy(wireframes.id)
      .for("no key update");
  for (const state of states) state.resourceHolders.add(tx);
}

function sameTargets(before: ResolvedCitation[], after: ResolvedCitation[]): boolean {
  return (
    before.length === after.length &&
    before.every(({ target }, index) => {
      const now = after[index]?.target ?? null;
      return target && now ? sameRefIdentity(target, now) : target === now;
    })
  );
}

async function claimedEndpoints(tx: Tx, taskIds: readonly string[]): Promise<Set<string>> {
  if (!taskIds.length) return new Set();
  // Enrolment holds these same task rows. Use a fresh snapshot after locking
  // them, not the scheduler's due-work lease alone (which is not a claim).
  const result = await tx.execute<{ task_id: string }>(sql`
    SELECT c.task_id FROM ${taskRetentionClaims} c
    JOIN ${tasks} owner ON owner.id = coalesce(c.lease_owner_task_id, c.task_id)
    WHERE ${inArray(sql`c.task_id`, taskIds)}
      AND c.token = owner.task_data_retention_claim_token
      AND owner.task_data_retention_claim_until > clock_timestamp()
  `);
  return new Set(result.rows.map((row) => row.task_id));
}

async function humanCanRead(
  tx: Tx,
  input: PrepareTaskRefsInput,
  taskId: string,
  userId: string,
  target: ExactRefTarget,
) {
  if (target.ownerTaskId) {
    const [owner] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, target.ownerTaskId), taskVisibleToUserSql(userId)));
    if (!owner) return false;
  }
  const key = target.key;
  if (key && "wireframeId" in key && target.project.id !== input.projectId) {
    const [participant] = await tx
      .select({ id: taskAttachments.id })
      .from(taskAttachments)
      .where(and(eq(taskAttachments.wireframeId, key.wireframeId), wireframeParticipationSql()))
      .limit(1);
    if (participant) return true;
    return !!(await findWireframeCitationInTransaction(tx, {
      accountId: input.accountId,
      taskId,
      taskProjectId: input.projectId,
      sourceProjectId: target.project.id,
      wireframeId: key.wireframeId,
      requestedRevisionId: key.kind === "wireframeRevision" ? key.wireframeRevisionId : null,
    }));
  }
  return target.documentState === undefined || target.documentState === "live";
}

async function agentCanRead(
  tx: Tx,
  session: ResolvedMcpSession,
  citation: string,
  target: ExactRefTarget,
  lockedLinkTargets: ReadonlySet<string>,
) {
  const result = await bestEffortInSavepoint(
    tx,
    "task citation authority",
    async (sp) => {
      const authority = await assertRefReadableInTransaction(sp, session, citation);
      if (
        !sameRefIdentity(authority.target, target) ||
        (authority.branch === "link" && !lockedLinkTargets.has(target.project.id))
      )
        throw new NormalWorkPreparationChangedError();
      return authority;
    },
    {
      isExpected: (error) =>
        error instanceof McpToolError && !error.failure && error.cause === undefined,
    },
  );
  return result.ok;
}

/** Locked exact admission, callable from the accepting savepoint before secondary validation. */
export async function validateTaskRefAttachmentsInTransaction(
  tx: Tx,
  prepared: PreparedTaskRefAttachments,
  taskId: string,
): Promise<TaskRefAttachmentAdmission> {
  const state = preparation(tx, prepared);
  if (!ownersLocked(tx, state)) throw new Error("Task ref owner batch is required");
  const discovered = state.discovery;
  const { input } = discovered;
  if (input.taskId && input.taskId !== taskId) throw new Error("Task ref destination changed");
  const actor = input.actor;
  const [recipient] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.projectId, input.projectId),
        projectAccessSql(input.projectId),
        actor.kind === "human"
          ? taskWritableByHumanSql(actor.userId)
          : eq(tasks.parentTaskId, actor.session.taskId),
      ),
    );
  if (!recipient) throw new McpToolError("Attachment destination not found");

  if (!resourcesLocked(tx, state)) await lockTaskRefAttachmentResourcesInTransaction(tx, prepared);
  const current = await discover(tx, input);
  if (
    !isDeepStrictEqual(discovered.projectIds, current.projectIds) ||
    !isDeepStrictEqual(discovered.taskIds, current.taskIds) ||
    !isDeepStrictEqual(discovered.handoffs, current.handoffs) ||
    !isDeepStrictEqual(discovered.setup, current.setup) ||
    !sameTargets(discovered.accepted, current.accepted) ||
    !sameTargets(discovered.retained, current.retained)
  )
    throw new NormalWorkPreparationChangedError();

  const claimed = await claimedEndpoints(tx, sorted([taskId, ...prepared.taskIds]));
  if (claimed.has(taskId) && (current.accepted.length || current.setup.length))
    throw new McpToolError("Attachment destination is being retained; retry");
  const grants: Validated["grants"] = new Map();
  const preparedWireframeCitations: PreparedWireframeCitation[] = [];
  const parentDocuments = new Map<string, TaskRefAttachmentAdmission["parentDocuments"][number]>();
  for (const { citation, target } of current.accepted) {
    const local = citation.ref.projectSlug === current.destinationSlug;
    const wireframe =
      citation.ref.kind === "wireframe" || citation.ref.kind === "wireframeRevision";
    const proof = {
      taskId,
      accountId: input.accountId,
      hostProjectId: input.projectId,
      value: citation.value,
    };
    const key = target?.key;
    const deniedByHandoff =
      !!target?.ownerTaskId &&
      state.inaccessibleHandoffOwners.has(target.ownerTaskId) &&
      !(
        actor.kind === "agent" &&
        actor.session.source === "runtime" &&
        actor.session.taskId === target.ownerTaskId
      );
    const readable =
      target &&
      (key?.kind !== "document" || target.documentState === "live") &&
      !deniedByHandoff &&
      (actor.kind === "human"
        ? await humanCanRead(tx, input, taskId, actor.userId, target)
        : await agentCanRead(
            tx,
            actor.session,
            citation.canonicalRef,
            target,
            state.lockedLinkTargets,
          ));
    if (!readable) {
      if (actor.kind === "agent" && !local)
        throw new McpToolError(`Ref ${citation.value} is not readable by this task`);
      if (actor.kind === "human" && wireframe && !input.bestEffortLocalWireframes)
        throw new McpToolError("wireframe is unavailable");
      if ((actor.kind === "agent" || input.bestEffortLocalWireframes) && local && wireframe)
        preparedWireframeCitations.push({ ...proof, target: null });
      continue;
    }
    if (!key) continue; // Document proposals have no attachable branch.
    if ("retentionSourceTaskId" in key && claimed.has(key.retentionSourceTaskId))
      throw new McpToolError("Attachment endpoint is being retained; retry");
    if (isWireframe(key) && "wireframeId" in key && target.wireframeRevision) {
      const localHuman = actor.kind === "human" && local;
      preparedWireframeCitations.push({
        ...proof,
        target: {
          wireframeId: key.wireframeId,
          wireframeProjectId: target.project.id,
          revisionId: target.wireframeRevision.id,
        },
      });
      if (localHuman) continue; // Local participation has its own lifecycle.
    }
    if (key.kind === "document") {
      if (actor.kind === "agent" && !parentDocuments.has(key.documentId))
        parentDocuments.set(key.documentId, {
          documentId: key.documentId,
          projectId: target.project.id,
          projectSlug: target.project.slug,
          revisionId: target.documentRevisionId,
        });
      continue;
    }
    grants.set(attachmentIdentity(target.project.id, key), {
      key,
      sourceProjectId: target.project.id,
    });
  }
  const kept = new Set(grants.keys());
  for (const { target } of current.retained) {
    if (target?.key) kept.add(attachmentIdentity(target.project.id, target.key));
  }
  const release = current.setup.filter((row) => isManagedRow(row) && !kept.has(rowIdentity(row)));
  const releasedParentDocuments =
    actor.kind === "agent"
      ? current.setup
          .filter(
            (row) =>
              row.kind === "document" &&
              row.documentId !== null &&
              !parentDocuments.has(row.documentId) &&
              !kept.has(rowIdentity(row)),
          )
          .map(asDocumentTaskAttachment)
      : [];
  if (
    release.some(
      (row) =>
        claimed.has(taskId) ||
        (row.retentionSourceTaskId && claimed.has(row.retentionSourceTaskId)),
    )
  )
    throw new McpToolError("Attachment endpoint is being retained; retry");
  const admission: TaskRefAttachmentAdmission = {
    [admissionBrand]: true,
    preparedWireframeCitations,
    parentDocuments: [...parentDocuments.values()],
    releasedParentDocuments,
  };
  admissions.set(admission, { tx, input, taskId, grants, release });
  return admission;
}

/** Commit grants only with accepted text; discard admission on refusal or replay. */
export async function applyTaskRefAttachmentsInTransaction(
  tx: Tx,
  admission: TaskRefAttachmentAdmission,
): Promise<{ releasedSourceTaskIds: string[] }> {
  const validated = admissions.get(admission);
  if (!validated || validated.tx !== tx)
    throw new Error("Task ref admission belongs to another writer");
  const { taskId, input, grants, release } = validated;
  const ids = (independent: boolean) =>
    release.filter((row) => row.independent === independent).map(({ id }) => id);
  const drop = ids(false);
  const keep = ids(true);
  if (drop.length)
    await tx
      .delete(taskAttachments)
      .where(and(inArray(taskAttachments.id, drop), activeTaskAttachmentSql(taskAttachments)));
  if (keep.length)
    await tx
      .update(taskAttachments)
      .set({ setup: false, updatedAt: new Date() })
      .where(and(inArray(taskAttachments.id, keep), activeTaskAttachmentSql(taskAttachments)));

  const flag = input.origin === "setup" ? { setup: true } : { independent: true };
  const existingFlag = input.origin === "setup" ? t.setup : t.independent;
  const byKind = new Map<RefAttachmentKey["kind"], (typeof taskAttachments.$inferInsert)[]>();
  for (const { key, sourceProjectId } of grants.values()) {
    const actor = input.actor;
    const rows = byKind.get(key.kind) ?? [];
    rows.push({
      id: ulid(),
      ...key,
      ...flag,
      accountId: input.accountId,
      taskProjectId: input.projectId,
      taskId,
      sourceProjectId,
      wireframeRole: isWireframe(key) ? "citation" : null,
      citationUserId: actor.kind === "human" ? actor.userId : actor.session.userId,
      citationAgentId: actor.kind === "agent" ? actor.session.agentId : undefined,
    });
    byKind.set(key.kind, rows);
  }
  for (const [kind, rows] of byKind) {
    await tx
      .insert(taskAttachments)
      .values(rows)
      .onConflictDoUpdate({
        target: conflictTarget[kind],
        targetWhere: taskAttachmentConflictWhereSql(taskAttachments, kind),
        set: { ...flag, updatedAt: new Date() },
        setWhere: and(activeTaskAttachmentSql(taskAttachments), sql`NOT ${existingFlag}`),
      });
  }

  const releasedSourceTaskIds = sorted(
    release.flatMap((row) =>
      !row.independent && row.retentionSourceTaskId ? [row.retentionSourceTaskId] : [],
    ),
  );
  for (const sourceTaskId of releasedSourceTaskIds)
    await armTaskDataRetention(tx, sourceTaskId, { taskAlreadyLocked: true });
  return { releasedSourceTaskIds };
}
