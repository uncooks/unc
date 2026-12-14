import { assertDocumentBodyHasNoAttachments } from "@/server/engine/documents";
import { formatGoalDocumentPublicationRefusal } from "@/server/engine/messages/goal-documents";
import { admitsGoalDocumentPublicationRepair } from "@/server/engine/results/goal-document-repair";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import {
  assertGoalBaseCurrent,
  goalDocumentProposalInLineage,
  hasGoalCreateHeadAuthority,
  goalDocumentTipRef,
  loadGoalDocumentTip,
  lockGoalDocumentHeads,
  revalidateDocumentGoalContext,
  resolveDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  parseDocumentTaskRefSource,
  type DocumentProposalUncRef,
  type DocumentRevisionUncRef,
} from "@/lib/unc-ref";
import {
  DOCUMENT_LIMITS,
  GENERAL_DOCUMENT_KIND_NAME,
  normalizeDocumentBody,
} from "@/lib/document-markdown";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import {
  agents,
  documentKinds,
  documentProposals,
  documentRevisions,
  documents,
  events,
  projects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  postmergeRepairCarriesProposal,
  repairOwnsUnresolvedProposal,
  staleDocumentProposalBaseMessage,
} from "@/server/engine/results/document-repair";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import { mcpToolCommandId, verifiedDocumentInvocationId } from "@/server/mcp/command-id";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  publishDocumentTaskChanges,
  type DocumentTaskPublication,
} from "@/server/engine/document-task-publication";
import {
  flushFrozenResultInvalidationPostcommit,
  invalidateChangedFrozenResultInputs,
  type FrozenResultInvalidationPostcommitCollector,
} from "@/server/engine/results/invalidation";
import { lockTaskCardRow } from "@/server/task-state/card-publication";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type ProposalRow = typeof documentProposals.$inferSelect;
type DocumentRow = typeof documents.$inferSelect;

const MCP_PATH = "/mcp";
const MAX_SEQ_ATTEMPTS = 5;
const RATIONALE_MAX = 2_000;

export interface CreateDocumentProposalInput {
  title: string;
  kind?: string;
  body: string;
  rationale: string;
}

export interface UpdateDocumentProposalInput {
  ref: string;
  title?: string;
  kind?: string;
  body?: string;
  rationale: string;
}

declare const DOCUMENT_PROPOSAL_COMMAND_ID: unique symbol;
type DocumentProposalCommandId = string & {
  readonly [DOCUMENT_PROPOSAL_COMMAND_ID]: true;
};

/** Hidden authenticated invocation identity. It never becomes a public argument or result. */
export interface DocumentProposalMutationCommand {
  commandId: DocumentProposalCommandId;
  /** The semantic HTTP path hashed by the runtime. The unc server is `/mcp`. */
  requestPath?: string;
}

/** The canonical-ref result shared with direct document mutations. */
export interface DocumentProposalMutationResult {
  result_ref: string;
}

/**
 * Work a committed proposal mutation publishes after its owner transaction
 * commits: the Result invalidation it caused and the document task changes.
 * A caller that runs the mutation inside a larger transaction passes one and
 * flushes it after that transaction commits.
 */
export interface DocumentProposalPostcommit {
  invalidations: FrozenResultInvalidationPostcommitCollector;
  publications: DocumentTaskPublication[];
}

export function createDocumentProposalPostcommit(): DocumentProposalPostcommit {
  return { invalidations: [], publications: [] };
}

export async function flushDocumentProposalPostcommit(
  db: AppDb,
  work: DocumentProposalPostcommit,
): Promise<void> {
  await flushFrozenResultInvalidationPostcommit(db, work.invalidations);
  for (const publication of work.publications) {
    await publishDocumentTaskChanges(db, publication);
  }
}

/**
 * Stale the task's submitted Result, if any, with the proposal just written in
 * `tx`. Runs without a card reservation: invalidation takes the task card
 * owner itself and records a card change only when it invalidates.
 */
async function invalidateForNewProposal(
  tx: Tx,
  task: ActingTask,
  proposalId: string,
  postcommit: DocumentProposalPostcommit,
): Promise<void> {
  await invalidateChangedFrozenResultInputs(tx, {
    taskId: task.id,
    newDocumentProposalId: proposalId,
    postcommit: postcommit.invalidations,
  });
}

/** Flush `local` now, or hand it to the caller's collector for its own commit. */
async function settleProposalPostcommit(
  db: AppDb,
  local: DocumentProposalPostcommit,
  outer: DocumentProposalPostcommit | undefined,
): Promise<void> {
  if (outer) {
    outer.invalidations.push(...local.invalidations);
    outer.publications.push(...local.publications);
    return;
  }
  await flushDocumentProposalPostcommit(db, local);
}

/**
 * Bind proposal replay to authenticated MCP identity.
 *
 * Private `doc` calls keep their verified caller-stable UUID. Ordinary MCP
 * calls retain the established payload-free command identity. Neither path
 * accepts an id from tool arguments.
 */
export function documentProposalMutationCommand(
  session: ResolvedMcpSession,
  tool: "create_document" | "update_document",
  requestId: string | number,
): DocumentProposalMutationCommand {
  const privateId = verifiedDocumentInvocationId(session);
  return {
    commandId: (privateId ??
      mcpToolCommandId(session, tool, requestId)) as DocumentProposalCommandId,
  };
}

interface ProposalSnapshot {
  title: string;
  kind: string | null;
  canonicalMarkdown: string;
  baseRevisionId: string | null;
  baseProposalId: string | null;
  parentProposalId: string | null;
  rootProposalId: string | null;
}

interface ActingTask {
  id: string;
  projectId: string;
  accountId: string;
  number: number;
  title: string;
  cycle: number;
}

export class DocumentMutationOutcomeInsertLostError extends Error {
  constructor() {
    super("document mutation outcome insert lost");
    this.name = "DocumentMutationOutcomeInsertLostError";
  }
}

function canonicalArgumentsJson(value: object): string {
  return JSON.stringify(value, Object.keys(value).sort());
}

/** Mirrors runtime `NormalizedDocumentMutationRequest::fingerprint_hex`. */
export function hashDocumentMutationRequest(
  tool: "create_document" | "update_document",
  args: CreateDocumentProposalInput | UpdateDocumentProposalInput,
  path = MCP_PATH,
): string {
  const envelope = `{"path":${JSON.stringify(path)},"tool":${JSON.stringify(tool)},"arguments":${canonicalArgumentsJson(args)}}`;
  return createHash("sha256").update(envelope).digest("hex");
}

function proposalContentHash(snapshot: {
  baseProposalId: string | null;
  title: string;
  kind: string | null;
  canonicalMarkdown: string;
}): string {
  const content = {
    baseProposalId: snapshot.baseProposalId,
    canonicalMarkdown: snapshot.canonicalMarkdown,
    kind: snapshot.kind,
    title: snapshot.title,
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(content)).digest("hex")}`;
}

function normalizeTitle(title: string): string {
  if (title.length === 0) throw new McpToolError("title is required");
  if (title.length > DOCUMENT_LIMITS.title) {
    throw new McpToolError(
      `title is ${String(title.length)} characters, over the ${String(DOCUMENT_LIMITS.title)} limit`,
    );
  }
  return title;
}

function normalizeBody(body: string): string {
  assertDocumentBodyHasNoAttachments(body);
  const normalized = normalizeDocumentBody(body);
  if (normalized.length > DOCUMENT_LIMITS.body) {
    throw new McpToolError(
      `document body is ${String(normalized.length)} characters, over the ${String(DOCUMENT_LIMITS.body)} limit`,
    );
  }
  return normalized;
}

function normalizeRationale(rationale: string): string {
  const normalized = rationale.trim();
  if (normalized.length === 0) {
    throw new McpToolError("rationale is required for every document mutation");
  }
  if (normalized.length > RATIONALE_MAX) {
    throw new McpToolError(
      `rationale is ${String(normalized.length)} characters, over the ${String(RATIONALE_MAX)} limit`,
    );
  }
  return normalized;
}

async function resolveKind(
  tx: Tx,
  projectId: string,
  kind: string | undefined,
  defaultWhenOmitted: boolean,
): Promise<string | undefined> {
  const requested = kind ?? (defaultWhenOmitted ? GENERAL_DOCUMENT_KIND_NAME : undefined);
  if (requested === undefined) return undefined;
  const [found] = await tx
    .select({ name: documentKinds.name })
    .from(documentKinds)
    .where(and(eq(documentKinds.projectId, projectId), eq(documentKinds.name, requested)))
    .limit(1)
    .for("share");
  if (found) return found.name;
  const available = await tx
    .select({ name: documentKinds.name })
    .from(documentKinds)
    .where(eq(documentKinds.projectId, projectId));
  throw new McpToolError(
    `unknown kind "${requested}" — one of: ${available
      .map((row) => row.name)
      .sort()
      .join(", ")}`,
  );
}

async function lockActingTask(
  tx: Tx,
  session: ResolvedMcpSession,
  options: { admitFreshMutation: boolean },
): Promise<ActingTask> {
  // A fresh proposal takes the task owner lock before agent, project and
  // document locks, matching submission. It reserves no card cursor: the
  // proposal's own invalidation reserves one only when it changes the task.
  if (options.admitFreshMutation) {
    await lockTaskCardRow(tx, { projectId: session.projectId, taskId: session.taskId });
  }
  const taskQuery = tx
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      accountId: projects.accountId,
      number: tasks.number,
      title: tasks.title,
      resultRequirement: tasks.resultRequirement,
      cycle: taskStates.cycle,
      phase: taskStates.phase,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.id, session.taskId),
        eq(tasks.projectId, session.projectId),
        eq(projects.accountId, session.accountId),
      ),
    )
    .limit(1);
  const [task] = options.admitFreshMutation
    ? await taskQuery
    : await taskQuery.for("share", { of: tasks });
  if (!task) throw new McpToolError("proposal task not found");

  const [agent] = await tx
    .select({
      id: agents.id,
      wireName: agents.wireName,
      executionGeneration: agents.executionGeneration,
    })
    .from(agents)
    .where(and(eq(agents.id, session.agentId), eq(agents.taskId, session.taskId)))
    .limit(1)
    .for(options.admitFreshMutation ? "update" : "share");
  if (
    !agent ||
    agent.wireName !== session.agentWire ||
    agent.executionGeneration !== session.executionGeneration
  ) {
    throw new McpToolError("proposal agent is no longer authorized for this task");
  }
  if (options.admitFreshMutation) {
    // Slack tasks with an optional Result still propose every non-Canvas write.
    if (task.resultRequirement !== "required" && session.isSlackTask !== true) {
      throw new McpToolError("this task writes documents directly and cannot create proposals");
    }
    if (task.phase === "closed" || task.cycle !== session.taskState.cycle) {
      throw new McpToolError("proposal task cycle changed; retry from the current task cycle");
    }
  }
  return task;
}

async function findOutcome(
  db: AppDb | Tx,
  taskId: string,
  commandId: string,
): Promise<{ commandId: string; requestHash: string; resultRef: string } | null> {
  const [row] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.dedupeKey, outcomeDedupeKey(commandId)),
        eq(events.eventType, "DocumentMutationOutcome"),
      ),
    )
    .limit(1);
  if (row?.payload.type !== "DocumentMutationOutcome") return null;
  return {
    commandId: row.payload.commandId,
    requestHash: row.payload.requestHash,
    resultRef: row.payload.resultRef,
  };
}

function outcomeDedupeKey(commandId: string): string {
  return `document-mutation:${commandId}`;
}

async function requireOutcomeDisclosureAuthority(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  resultRef: string,
): Promise<void> {
  const parsed = parseDocumentTaskRefSource(resultRef);
  if (parsed?.kind !== "documentProposal" && parsed?.kind !== "documentRevision") {
    throw new McpToolError("recorded document mutation is unavailable");
  }
  const [row] = await db
    .select({
      proposalTaskId: documentProposals.taskId,
      documentId: documents.id,
      documentProjectId: documents.projectId,
      accountId: projects.accountId,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .leftJoin(
      documentProposals,
      and(
        eq(documentProposals.documentId, documents.id),
        eq(documentProposals.number, parsed.kind === "documentProposal" ? parsed.proposal : -1),
      ),
    )
    .leftJoin(
      documentRevisions,
      and(
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.version, parsed.kind === "documentRevision" ? parsed.revision : -1),
      ),
    )
    .where(
      and(
        eq(projects.slug, parsed.projectSlug),
        eq(projects.accountId, session.accountId),
        eq(documents.seq, parsed.documentSequence),
        parsed.kind === "documentProposal"
          ? eq(documentProposals.number, parsed.proposal)
          : eq(documentRevisions.version, parsed.revision),
      ),
    )
    .limit(1)
    .for("share", { of: documents });
  if (!row || row.accountId !== session.accountId) {
    throw new McpToolError("recorded document mutation is unavailable");
  }
  if (row.documentProjectId === session.projectId) {
    if (parsed.kind === "documentProposal" && row.proposalTaskId !== session.taskId) {
      throw new McpToolError("recorded document mutation is unavailable");
    }
    return;
  }
  const attachment = await resolveEffectiveDocumentAttachment(db, {
    taskId: session.taskId,
    documentId: row.documentId,
    lock: true,
  });
  if (!attachment) throw new McpToolError("recorded document mutation is unavailable");
}

export async function replayDocumentMutationOutcome(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  commandId: string,
  requestHash: string,
): Promise<DocumentProposalMutationResult | null> {
  const outcome = await findOutcome(db, session.taskId, commandId);
  if (!outcome) return null;
  if (outcome.commandId !== commandId || outcome.requestHash !== requestHash) {
    throw new McpToolError("document mutation command was already used with different arguments");
  }
  await requireOutcomeDisclosureAuthority(db, session, outcome.resultRef);
  return { result_ref: outcome.resultRef };
}

export async function insertDocumentMutationOutcome(
  tx: Tx,
  session: ResolvedMcpSession,
  input: {
    commandId: string;
    requestHash: string;
    operation: "create" | "update";
    resultRef: string;
  },
): Promise<void> {
  const inserted = await insertTaskEventRowIfAbsent(tx, {
    taskId: session.taskId,
    agentId: session.agentId,
    eventType: "DocumentMutationOutcome",
    source: "agent",
    dedupeKey: outcomeDedupeKey(input.commandId),
    payload: {
      type: "DocumentMutationOutcome",
      commandId: input.commandId,
      requestHash: input.requestHash,
      operation: input.operation,
      resultRef: input.resultRef,
    },
  });
  if (!inserted.inserted) throw new DocumentMutationOutcomeInsertLostError();
}

async function insertProposal(
  tx: Tx,
  session: ResolvedMcpSession,
  task: ActingTask,
  input: {
    document: DocumentRow;
    number: number;
    proposalId: string;
    snapshot: ProposalSnapshot;
    rationale: string;
  },
): Promise<ProposalRow> {
  const rootProposalId = input.snapshot.rootProposalId ?? input.proposalId;
  const [proposal] = await tx
    .insert(documentProposals)
    .values({
      id: input.proposalId,
      accountId: task.accountId,
      documentProjectId: input.document.projectId,
      documentId: input.document.id,
      number: input.number,
      taskProjectId: task.projectId,
      taskId: task.id,
      taskCycle: task.cycle,
      baseRevisionId: input.snapshot.baseRevisionId,
      baseProposalId: input.snapshot.baseProposalId,
      parentProposalId: input.snapshot.parentProposalId,
      rootProposalId,
      title: input.snapshot.title,
      kind: input.snapshot.kind,
      canonicalMarkdown: input.snapshot.canonicalMarkdown,
      contentHash: proposalContentHash(input.snapshot),
      rationale: input.rationale,
      createdByAgentId: session.agentId,
      createdByAgentWireName: session.agentWire,
    })
    .returning();
  if (!proposal) throw new McpToolError("failed to create document proposal");
  return proposal;
}

async function nextProposalNumber(tx: Tx, documentId: string): Promise<number> {
  const [row] = await tx
    .select({ value: sql<number>`COALESCE(MAX(${documentProposals.number}), 0)::int` })
    .from(documentProposals)
    .where(eq(documentProposals.documentId, documentId));
  return (row?.value ?? 0) + 1;
}

/** Reserve a document identity and store proposal 1 without approved content. */
export async function createDocumentProposal(
  db: AppDb,
  session: ResolvedMcpSession,
  input: CreateDocumentProposalInput,
  command: DocumentProposalMutationCommand,
  /** Collects post-commit work for a caller that owns the outer transaction. */
  postcommit?: DocumentProposalPostcommit,
): Promise<DocumentProposalMutationResult> {
  const requestHash = hashDocumentMutationRequest(
    "create_document",
    input,
    command.requestPath ?? MCP_PATH,
  );
  const replay = await replayDocumentMutationOutcome(db, session, command.commandId, requestHash);
  if (replay) return replay;

  const title = normalizeTitle(input.title);
  const body = normalizeBody(input.body);
  const rationale = normalizeRationale(input.rationale);

  for (let attempt = 1; attempt <= MAX_SEQ_ATTEMPTS; attempt++) {
    const local = createDocumentProposalPostcommit();
    try {
      const committed = await db.transaction(async (tx) => {
        const racedReplay = await replayDocumentMutationOutcome(
          tx,
          session,
          command.commandId,
          requestHash,
        );
        if (racedReplay) return { result: racedReplay };
        const task = await lockActingTask(tx, session, { admitFreshMutation: true });
        await lockProjectInsertFence(tx, task.projectId);
        const kind = await resolveKind(tx, task.projectId, input.kind, true);
        if (kind === undefined) throw new McpToolError("document kind is required");

        const [count] = await tx
          .select({ total: sql<number>`COUNT(*)::int` })
          .from(documents)
          .where(eq(documents.projectId, task.projectId));
        if ((count?.total ?? 0) >= DOCUMENT_LIMITS.documentsPerProject) {
          throw new McpToolError(
            `project already has ${String(DOCUMENT_LIMITS.documentsPerProject)} documents — the per-project limit`,
          );
        }

        const documentId = ulid();
        const seq = await allocateProjectOwnedSerial(tx, task.projectId, "document");
        const [document] = await tx
          .insert(documents)
          .values({
            id: documentId,
            projectId: task.projectId,
            taskId: task.id,
            placement: "task",
            sourceTaskId: task.id,
            sourceTaskNumber: task.number,
            sourceTaskTitle: task.title,
            state: "reserved",
            seq,
            createdByAgentId: session.agentId,
            updatedByAgentId: session.agentId,
          })
          .returning();
        if (!document) throw new McpToolError("failed to reserve document identity");

        const proposalId = `proposal_${ulid()}`;
        const proposal = await insertProposal(tx, session, task, {
          document,
          number: 1,
          proposalId,
          snapshot: {
            title,
            kind,
            canonicalMarkdown: body,
            baseRevisionId: null,
            baseProposalId: null,
            parentProposalId: null,
            rootProposalId: null,
          },
          rationale,
        });
        const resultRef = formatDocumentProposalRef(
          session.projectSlug,
          document.seq,
          proposal.number,
        );
        await insertDocumentMutationOutcome(tx, session, {
          commandId: command.commandId,
          requestHash,
          operation: "create",
          resultRef,
        });
        await invalidateForNewProposal(tx, task, proposal.id, local);
        local.publications.push({
          documentIds: [document.id],
          sources: ["documents", "document_proposals"],
        });
        return { result: { result_ref: resultRef } };
      });
      await settleProposalPostcommit(db, local, postcommit);
      return committed.result;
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
      const cause = describeDbError(error);
      const lostSeqRace =
        cause?.code === "23505" && cause.constraint === "documents_project_seq_uidx";
      if (!lostSeqRace || attempt === MAX_SEQ_ATTEMPTS) throw error;
    }
  }
  throw new McpToolError("failed to allocate a document id");
}

function parseProposalUpdateRef(ref: string): DocumentRevisionUncRef | DocumentProposalUncRef {
  const parsed = parseDocumentTaskRefSource(ref);
  if (parsed?.kind !== "documentRevision" && parsed?.kind !== "documentProposal") {
    throw new McpToolError(
      "update_document requires an exact document revision or document proposal ref",
    );
  }
  return parsed;
}

async function lockProposalDocument(
  tx: Tx,
  session: ResolvedMcpSession,
  ref: DocumentRevisionUncRef | DocumentProposalUncRef,
): Promise<{ document: DocumentRow; projectSlug: string }> {
  const [row] = await tx
    .select({ document: documents, projectSlug: projects.slug, accountId: projects.accountId })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(projects.slug, ref.projectSlug),
        eq(projects.accountId, session.accountId),
        eq(documents.seq, ref.documentSequence),
      ),
    )
    .limit(1)
    .for("update", { of: documents });
  if (!row || row.accountId !== session.accountId) {
    throw new McpToolError(`document ${ref.projectSlug}/${String(ref.documentSequence)} not found`);
  }
  return { document: row.document, projectSlug: row.projectSlug };
}

async function assertCurrentEditAuthority(
  tx: Tx,
  task: ActingTask,
  document: DocumentRow,
): Promise<void> {
  if (
    document.projectId === task.projectId &&
    document.placement === "task" &&
    document.sourceTaskId === task.id
  ) {
    return;
  }
  if (await hasGoalCreateHeadAuthority(tx, task.id, document)) return;
  const attachment = await resolveEffectiveDocumentAttachment(tx, {
    taskId: task.id,
    documentId: document.id,
    lock: true,
  });
  if (attachment?.agentAccess === "edit") return;
  throw new McpToolError("document is read-only for this task; an active edit grant is required");
}

/**
 * A descendant keeps its source's base, so refuse a source whose base is not
 * the document's current revision: the proposal could never apply.
 */
async function assertCurrentProposalBase(
  tx: Tx,
  task: ActingTask,
  document: DocumentRow,
  input: {
    rawRef: string;
    projectSlug: string;
    baseRevisionId: string | null;
    baseVersion: number | null;
    baseProposalId: string | null;
  },
): Promise<void> {
  const goal = await resolveDocumentGoalContext(tx, task.id);
  if (goal) {
    await lockGoalDocumentHeads(tx, goal.goalTaskId, [document.id]);
    const tip = await loadGoalDocumentTip(tx, goal, document.id);
    await revalidateDocumentGoalContext(tx, task.id, goal);
    if (
      await admitsGoalDocumentPublicationRepair(tx, {
        taskId: task.id,
        head: tip?.head ?? null,
        document,
        ...input,
      })
    )
      return;
    try {
      if (tip && input.baseRevisionId !== tip.proposal.baseRevisionId)
        throw new McpToolError(formatGoalDocumentPublicationRefusal("base"));
      assertGoalBaseCurrent(input, tip?.head ?? null, document);
      return;
    } catch {
      throw new McpToolError(
        staleDocumentProposalBaseMessage({
          ...input,
          ref: input.rawRef,
          documentRef: formatDocumentRef(input.projectSlug, document.seq),
          currentVersion: document.version,
          goalTipProposalRef: tip
            ? await goalDocumentTipRef(tx, tip, input.projectSlug, document.seq)
            : undefined,
          nextStep: "apply your change to the goal tip with `doc update`.",
        }),
      );
    }
  }
  const current =
    input.baseRevisionId === null
      ? document.state === "reserved" && document.currentRevisionId === null
      : document.state === "live" && document.currentRevisionId === input.baseRevisionId;
  if (current) return;
  throw new McpToolError(
    staleDocumentProposalBaseMessage({
      ref: input.rawRef,
      documentRef: formatDocumentRef(input.projectSlug, document.seq),
      baseVersion: input.baseVersion,
      currentVersion: document.version,
      nextStep: "apply your change to the current revision.",
    }),
  );
}

async function resolveProposalSnapshot(
  tx: Tx,
  task: ActingTask,
  document: DocumentRow,
  ref: DocumentRevisionUncRef | DocumentProposalUncRef,
  source: { rawRef: string; projectSlug: string },
): Promise<ProposalSnapshot> {
  if (ref.kind === "documentRevision") {
    if (document.state !== "live") throw new McpToolError("document revision not found");
    const [revision] = await tx
      .select()
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.projectId, document.projectId),
          eq(documentRevisions.version, ref.revision),
        ),
      )
      .limit(1);
    if (!revision) throw new McpToolError("document revision not found");
    const goal = await resolveDocumentGoalContext(tx, task.id);
    if (goal) await lockGoalDocumentHeads(tx, goal.goalTaskId, [document.id]);
    const tip = goal ? await loadGoalDocumentTip(tx, goal, document.id) : null;
    const repair = await admitsGoalDocumentPublicationRepair(tx, {
      taskId: task.id,
      head: tip?.head ?? null,
      document,
      baseRevisionId: revision.id,
      baseProposalId: tip?.head.proposalId ?? null,
    });
    const baseProposalId = repair ? (tip?.head.proposalId ?? null) : null;
    await assertCurrentProposalBase(tx, task, document, {
      ...source,
      baseRevisionId: revision.id,
      baseProposalId,
      baseVersion: revision.version,
    });
    return {
      title: revision.title,
      kind: revision.kind,
      canonicalMarkdown: revision.canonicalMarkdown,
      baseRevisionId: revision.id,
      baseProposalId,
      parentProposalId: null,
      rootProposalId: null,
    };
  }

  const [proposal] = await tx
    .select()
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.documentId, document.id),
        eq(documentProposals.number, ref.proposal),
      ),
    )
    .limit(1);
  const goal = await resolveDocumentGoalContext(tx, task.id);
  if (goal) await lockGoalDocumentHeads(tx, goal.goalTaskId, [document.id]);
  const tip = goal ? await loadGoalDocumentTip(tx, goal, document.id) : null;
  const currentHead = tip?.proposal.id === proposal?.id && proposal?.state === "staged";
  if (
    proposal &&
    !currentHead &&
    tip &&
    proposal.state === "staged" &&
    (await goalDocumentProposalInLineage(tx, tip, proposal.id))
  ) {
    throw new McpToolError(
      staleDocumentProposalBaseMessage({
        ref: source.rawRef,
        documentRef: formatDocumentRef(source.projectSlug, document.seq),
        baseVersion: ref.baseRevision,
        currentVersion: document.version,
        goalTipProposalRef: await goalDocumentTipRef(tx, tip, source.projectSlug, document.seq),
        nextStep: "apply your change to the goal tip with `doc update`.",
      }),
    );
  }
  if (
    !proposal ||
    proposal.accountId !== task.accountId ||
    (!currentHead &&
      (proposal.taskProjectId !== task.projectId ||
        proposal.taskId !== task.id ||
        !(proposal.state === "pending"
          ? proposal.taskCycle === task.cycle ||
            (await postmergeRepairCarriesProposal(tx, task, proposal.id))
          : // A recorded repair conflicts every proposal it leaves unresolved;
            // its replacement revises them, a new document's included.
            proposal.state === "conflicted" &&
            (await repairOwnsUnresolvedProposal(tx, task, proposal.id)))))
  )
    throw new McpToolError("document proposal not found for this task cycle");
  let baseVersion: number | null = null;
  if (proposal.baseRevisionId !== null) {
    const [base] = await tx
      .select({ version: documentRevisions.version })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.id, proposal.baseRevisionId),
        ),
      )
      .limit(1);
    if (!base) throw new McpToolError("document proposal base revision is unavailable");
    baseVersion = base.version;
  }
  if (baseVersion !== ref.baseRevision) {
    throw new McpToolError("document proposal ref does not match its committed base");
  }
  const baseProposalId = currentHead ? proposal.id : proposal.baseProposalId;
  await assertCurrentProposalBase(tx, task, document, {
    ...source,
    baseProposalId,
    baseRevisionId: proposal.baseRevisionId,
    baseVersion,
  });
  return {
    title: proposal.title,
    kind: proposal.kind,
    canonicalMarkdown: proposal.canonicalMarkdown,
    baseRevisionId: proposal.baseRevisionId,
    baseProposalId,
    parentProposalId: proposal.id,
    rootProposalId: proposal.rootProposalId,
  };
}

/** Store an immutable descendant from an exact committed revision or proposal. */
export async function updateDocumentProposal(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateDocumentProposalInput,
  command: DocumentProposalMutationCommand,
  /** Collects post-commit work for a caller that owns the outer transaction. */
  postcommit?: DocumentProposalPostcommit,
): Promise<DocumentProposalMutationResult> {
  const requestHash = hashDocumentMutationRequest(
    "update_document",
    input,
    command.requestPath ?? MCP_PATH,
  );
  const replay = await replayDocumentMutationOutcome(db, session, command.commandId, requestHash);
  if (replay) return replay;

  const parsed = parseProposalUpdateRef(input.ref);
  const title = input.title === undefined ? undefined : normalizeTitle(input.title);
  const body = input.body === undefined ? undefined : normalizeBody(input.body);
  const rationale = normalizeRationale(input.rationale);

  const local = createDocumentProposalPostcommit();
  try {
    const committed = await db.transaction(async (tx) => {
      const racedReplay = await replayDocumentMutationOutcome(
        tx,
        session,
        command.commandId,
        requestHash,
      );
      if (racedReplay) return { result: racedReplay };
      const task = await lockActingTask(tx, session, { admitFreshMutation: true });
      const { document, projectSlug } = await lockProposalDocument(tx, session, parsed);
      await assertCurrentEditAuthority(tx, task, document);
      const inherited = await resolveProposalSnapshot(tx, task, document, parsed, {
        rawRef: input.ref,
        projectSlug,
      });
      const kind = await resolveKind(tx, document.projectId, input.kind, false);
      const proposalId = `proposal_${ulid()}`;
      const number = await nextProposalNumber(tx, document.id);
      const proposal = await insertProposal(tx, session, task, {
        document,
        number,
        proposalId,
        snapshot: {
          title: title ?? inherited.title,
          kind: kind ?? inherited.kind,
          canonicalMarkdown: normalizeBody(body ?? inherited.canonicalMarkdown),
          baseRevisionId: inherited.baseRevisionId,
          baseProposalId: inherited.baseProposalId,
          parentProposalId: inherited.parentProposalId,
          rootProposalId: inherited.rootProposalId,
        },
        rationale,
      });
      const baseVersion =
        proposal.baseRevisionId === null
          ? null
          : parsed.kind === "documentRevision"
            ? parsed.revision
            : parsed.baseRevision;
      const resultRef = formatDocumentProposalRef(
        projectSlug,
        document.seq,
        proposal.number,
        baseVersion,
      );
      await insertDocumentMutationOutcome(tx, session, {
        commandId: command.commandId,
        requestHash,
        operation: "update",
        resultRef,
      });
      await invalidateForNewProposal(tx, task, proposal.id, local);
      local.publications.push({ documentIds: [document.id], sources: ["document_proposals"] });
      return { result: { result_ref: resultRef } };
    });
    await settleProposalPostcommit(db, local, postcommit);
    return committed.result;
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
    throw error;
  }
}
