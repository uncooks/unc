import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import {
  isNormalWorkProjectAuthorityHeld,
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
} from "@/server/db/normal-work-authority";
import { GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE } from "@/server/engine/messages/results";
import { formatDocumentProposalRef } from "@/lib/unc-ref";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  documentProposals,
  documentRevisions,
  documents,
  goalDocumentHeads,
  members,
  projects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { findOwningGoalTaskId } from "@/server/engine/task-tree";
import { isGoalOwnedDescendant } from "@/server/engine/goal-ownership";
import { McpToolError } from "@/server/engine/mcp-tool-error";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
export interface DocumentGoalContext {
  goalTaskId: string;
  projectId: string;
  cycle: number;
}
export type GoalDocumentHead = typeof goalDocumentHeads.$inferSelect;
export type GoalDocumentProposal = typeof documentProposals.$inferSelect;
export interface GoalDocumentTip {
  head: GoalDocumentHead;
  proposal: GoalDocumentProposal;
}

// These receipts certify the SHARE locks of this helper, not arbitrary task or
// project reads. They are never carried between a savepoint and its parent.
const documentMemberShares = new WeakMap<Tx, Map<string, Map<string, string>>>();

/** Actor authority precedes every task row in member document/Result mutations. */
export async function lockDocumentMemberProjects(
  tx: Tx,
  projectIds: readonly string[],
  userId: string,
  missingMembershipMessage = "project membership is no longer active",
  preparedAccountIds?: readonly string[],
): Promise<void> {
  const ids = [...new Set(projectIds)].sort();
  const byUser = documentMemberShares.get(tx) ?? new Map<string, Map<string, string>>();
  const held = byUser.get(userId) ?? new Map<string, string>();
  const accounts = new Set(
    ids.flatMap((id) => {
      const accountId = held.get(id);
      return accountId === undefined ? [] : [accountId];
    }),
  );
  if (
    ids.length &&
    ids.every((id) => held.has(id) && isNormalWorkProjectAuthorityHeld(tx, id)) &&
    (preparedAccountIds === undefined ||
      (accounts.size === new Set(preparedAccountIds).size &&
        preparedAccountIds.every((id) => accounts.has(id))))
  )
    return;
  await lockNormalWorkAccounts(
    tx,
    preparedAccountIds ? { accountIds: preparedAccountIds } : { projectIds: ids },
  );
  const memberships = await tx
    .select({ projectId: projects.id, accountId: projects.accountId })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(inArray(projects.id, ids))
    .orderBy(members.id)
    .for("share", { of: members });
  if (memberships.length !== ids.length) throw new McpToolError(missingMembershipMessage);
  await lockNormalWorkProjects(tx, ids);
  // A provider prefix may defer the project lock. Only record acquired shares.
  for (const { projectId, accountId } of memberships)
    if (isNormalWorkProjectAuthorityHeld(tx, projectId)) held.set(projectId, accountId);
  byUser.set(userId, held);
  documentMemberShares.set(tx, byUser);
}

export class GoalDocumentStagingClosedError extends McpToolError {
  constructor(readonly goalTaskId: string) {
    super(GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE);
    this.name = "GoalDocumentStagingClosedError";
  }
}

/** Predicate only: the staging owner already holds the goal-first task prefix. */
export async function assertGoalDocumentStagingOpen(
  tx: Tx,
  goal: DocumentGoalContext,
): Promise<void> {
  const [owner] = await tx
    .select({
      phase: taskStates.phase,
      cycle: taskStates.cycle,
      errorArchivedAt: tasks.errorArchivedAt,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.id, goal.goalTaskId),
        eq(tasks.projectId, goal.projectId),
        eq(tasks.kind, "goal"),
      ),
    );
  if (!owner || owner.phase === "closed" || owner.errorArchivedAt !== null)
    throw new GoalDocumentStagingClosedError(goal.goalTaskId);
  if (owner.cycle !== goal.cycle) throw new McpToolError("goal document ownership changed; retry");
}

export async function resolveDocumentGoalContext(
  db: AppDb | Tx,
  taskId: string,
): Promise<DocumentGoalContext | null> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) return null;
  return resolveDocumentGoalContextFromTask(db, task);
}

/** Read-only ownership predicate from a task row read by the caller's current transaction. */
export async function resolveDocumentGoalContextFromTask(
  db: AppDb | Tx,
  task: Pick<
    typeof tasks.$inferSelect,
    "id" | "kind" | "projectId" | "goalTaskId" | "relatedTaskId"
  >,
): Promise<DocumentGoalContext | null> {
  const taskId = task.id;
  if (task.kind !== "goal" && task.goalTaskId === null && task.relatedTaskId === null) return null;
  const goalTaskId =
    task.kind === "goal" ? task.id : await findOwningGoalTaskId(db, task.projectId, taskId);
  if (
    !goalTaskId ||
    (goalTaskId !== taskId &&
      !(await isGoalOwnedDescendant(db, task.projectId, goalTaskId, taskId)))
  )
    return null;
  const [state] = await db
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .innerJoin(tasks, eq(tasks.id, taskStates.taskId))
    .where(
      and(
        eq(taskStates.taskId, goalTaskId),
        eq(tasks.projectId, task.projectId),
        eq(tasks.kind, "goal"),
      ),
    )
    .limit(1);
  return state ? { goalTaskId, projectId: task.projectId, cycle: state.cycle } : null;
}

/** Document authorization locks only its own task; goal ownership remains an unlocked predicate. */
export async function lockDocumentGoalContext(
  db: AppDb | Tx,
  taskId: string,
): Promise<DocumentGoalContext | null> {
  await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for("share");
  return resolveDocumentGoalContext(db, taskId);
}

export async function revalidateDocumentGoalContext(
  db: AppDb | Tx,
  taskId: string,
  observed: DocumentGoalContext | null,
): Promise<void> {
  const current = await resolveDocumentGoalContext(db, taskId);
  if (observed?.goalTaskId !== current?.goalTaskId)
    throw new McpToolError("goal ownership changed; retry");
}

/** Caller holds the document locks, in document-id order. */
export async function lockGoalDocumentHeads(
  tx: Tx,
  goalTaskId: string,
  documentIds: readonly string[],
): Promise<GoalDocumentHead[]> {
  if (documentIds.length === 0) return [];
  return tx
    .select()
    .from(goalDocumentHeads)
    .where(
      and(
        eq(goalDocumentHeads.goalTaskId, goalTaskId),
        inArray(goalDocumentHeads.documentId, [...documentIds]),
        eq(goalDocumentHeads.state, "pending"),
      ),
    )
    .orderBy(asc(goalDocumentHeads.documentId))
    .for("update");
}

export async function loadGoalDocumentTip(
  db: AppDb | Tx,
  goal: DocumentGoalContext | string,
  documentId: string,
): Promise<GoalDocumentTip | null> {
  const [tip] = await db
    .select({ head: goalDocumentHeads, proposal: documentProposals })
    .from(goalDocumentHeads)
    .innerJoin(documentProposals, eq(documentProposals.id, goalDocumentHeads.proposalId))
    .where(
      and(
        eq(goalDocumentHeads.goalTaskId, typeof goal === "string" ? goal : goal.goalTaskId),
        eq(goalDocumentHeads.documentId, documentId),
        eq(goalDocumentHeads.state, "pending"),
      ),
    )
    .limit(1);
  return tip ?? null;
}

/** Immutable destination-base ancestry is the private history of this tip. */
export async function goalDocumentProposalInLineage(
  db: AppDb | Tx,
  tip: GoalDocumentTip,
  proposalId: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    WITH RECURSIVE lineage AS (
      SELECT id, base_proposal_id FROM document_proposals WHERE id = ${tip.proposal.id}
      UNION
      SELECT p.id, p.base_proposal_id FROM document_proposals p JOIN lineage l ON p.id = l.base_proposal_id
    ) SELECT 1 FROM lineage WHERE id = ${proposalId} LIMIT 1
  `);
  return result.rows.length > 0;
}

export async function hasGoalCreateHeadAuthority(
  db: AppDb | Tx,
  taskId: string,
  document: Pick<typeof documents.$inferSelect, "id" | "state">,
): Promise<boolean> {
  if (document.state !== "reserved") return false;
  const goal = await resolveDocumentGoalContext(db, taskId);
  const tip = goal ? await loadGoalDocumentTip(db, goal, document.id) : null;
  return tip?.proposal.baseRevisionId === null;
}

export async function goalDocumentTipRef(
  db: AppDb | Tx,
  tip: GoalDocumentTip,
  projectSlug: string,
  documentSequence: number,
): Promise<string> {
  const [base] =
    tip.proposal.baseRevisionId === null
      ? []
      : await db
          .select({ version: documentRevisions.version })
          .from(documentRevisions)
          .where(eq(documentRevisions.id, tip.proposal.baseRevisionId))
          .limit(1);
  return formatDocumentProposalRef(
    projectSlug,
    documentSequence,
    tip.proposal.number,
    base?.version ?? null,
  );
}

export function assertGoalBaseCurrent(
  proposal: Pick<GoalDocumentProposal, "baseProposalId" | "baseRevisionId">,
  head: GoalDocumentHead | null,
  document: Pick<typeof documents.$inferSelect, "state" | "currentRevisionId">,
): void {
  if (
    head
      ? proposal.baseProposalId !== head.proposalId
      : proposal.baseProposalId !== null ||
        (proposal.baseRevisionId === null
          ? document.state !== "reserved"
          : proposal.baseRevisionId !== document.currentRevisionId)
  ) {
    throw new McpToolError(
      "Document proposal base is stale; read the bare document ref and rebase onto the exact goal tip.",
    );
  }
}

/** Caller holds the goal-first task prefix and sorted document locks. */
export async function stageProposalsAtGoalInTransaction(
  tx: Tx,
  input: { goal: DocumentGoalContext; proposalIds: readonly string[] },
): Promise<GoalDocumentHead[]> {
  const heads: GoalDocumentHead[] = [];
  if (input.proposalIds.length === 0) return heads;
  await assertGoalDocumentStagingOpen(tx, input.goal);
  const proposals = await tx
    .select()
    .from(documentProposals)
    .where(inArray(documentProposals.id, [...input.proposalIds]))
    .orderBy(asc(documentProposals.documentId));
  if (proposals.length !== new Set(input.proposalIds).size)
    throw new McpToolError("document proposal not found");
  await lockGoalDocumentHeads(
    tx,
    input.goal.goalTaskId,
    proposals.map((p) => p.documentId),
  );
  for (const proposal of proposals) {
    const tip = await loadGoalDocumentTip(tx, input.goal, proposal.documentId);
    if (
      proposal.state === "staged" &&
      tip &&
      (await goalDocumentProposalInLineage(tx, tip, proposal.id))
    ) {
      heads.push(tip.head);
      continue;
    }
    if (proposal.state !== "pending") throw new McpToolError("document proposal is not pending");
    const context =
      proposal.taskId === null ? null : await resolveDocumentGoalContext(tx, proposal.taskId);
    if (context?.goalTaskId !== input.goal.goalTaskId)
      throw new McpToolError("document proposal does not belong to this goal");
    const [document] = await tx
      .select()
      .from(documents)
      .where(eq(documents.id, proposal.documentId))
      .limit(1);
    if (!document) throw new McpToolError("document not found");
    assertGoalBaseCurrent(proposal, tip?.head ?? null, document);
    const now = new Date();
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller owns goal-first task locks and publishes document_proposals after its Result transaction commits.
    const [staged] = await tx
      .update(documentProposals)
      .set({ state: "staged", decidedAt: now })
      .where(and(eq(documentProposals.id, proposal.id), eq(documentProposals.state, "pending")))
      .returning();
    if (!staged) throw new McpToolError("document proposal changed; retry");
    const [head] = tip
      ? await tx
          .update(goalDocumentHeads)
          .set({
            proposalId: proposal.id,
            generation: tip.head.generation + 1,
            stagedInCycle: input.goal.cycle,
            updatedAt: now,
          })
          .where(
            and(
              eq(goalDocumentHeads.id, tip.head.id),
              eq(goalDocumentHeads.generation, tip.head.generation),
              eq(goalDocumentHeads.state, "pending"),
            ),
          )
          .returning()
      : await tx
          .insert(goalDocumentHeads)
          .values({
            id: ulid(),
            goalTaskId: input.goal.goalTaskId,
            stagedInCycle: input.goal.cycle,
            documentProjectId: proposal.documentProjectId,
            documentId: proposal.documentId,
            proposalId: proposal.id,
          })
          .returning();
    if (!head) throw new McpToolError("goal document tip changed; retry");
    const [sourceTask] = proposal.taskId
      ? await tx
          .select({ number: tasks.number, title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, proposal.taskId))
          .limit(1)
      : [];
    await insertTaskEventRowIfAbsent(tx, {
      taskId: input.goal.goalTaskId,
      agentId: null,
      eventType: "GoalDocumentProposalStaged",
      source: "system",
      dedupeKey: `goal-document-staged:${head.id}:${String(head.generation)}`,
      payload: {
        type: "GoalDocumentProposalStaged",
        ...(sourceTask
          ? {
              sourceTask: {
                ...sourceTask,
                cycle: proposal.taskCycle,
                creatorWireName: proposal.createdByAgentWireName,
              },
            }
          : {}),
        documentId: proposal.documentId,
        proposalId: proposal.id,
        headId: head.id,
        generation: head.generation,
      },
    });
    heads.push(head);
  }
  return heads;
}

export async function freezeGoalDocumentManifest(
  tx: Tx,
  goalTaskId: string,
): Promise<GoalDocumentHead[]> {
  return tx
    .select()
    .from(goalDocumentHeads)
    .where(
      and(eq(goalDocumentHeads.goalTaskId, goalTaskId), eq(goalDocumentHeads.state, "pending")),
    )
    .orderBy(asc(goalDocumentHeads.documentId))
    .for("update");
}

/** Settle every staged proposal in each published head's destination-base lineage. */
export async function settleGoalDocumentHeadsPublished(
  tx: Tx,
  input: {
    goalTaskId: string;
    publications: readonly { headId: string; generation: number; revisionId: string }[];
  },
): Promise<void> {
  for (const publication of input.publications) {
    const [head] = await tx
      .update(goalDocumentHeads)
      .set({ state: "published", updatedAt: new Date() })
      .where(
        and(
          eq(goalDocumentHeads.id, publication.headId),
          eq(goalDocumentHeads.goalTaskId, input.goalTaskId),
          eq(goalDocumentHeads.generation, publication.generation),
          eq(goalDocumentHeads.state, "pending"),
        ),
      )
      .returning();
    if (!head) throw new McpToolError("goal document tip changed during publication");
    const seen = new Set<string>();
    let id: string | null = head.proposalId;
    while (id !== null && !seen.has(id)) {
      seen.add(id);
      const [proposal]: GoalDocumentProposal[] = await tx
        .select()
        .from(documentProposals)
        .where(and(eq(documentProposals.id, id), eq(documentProposals.documentId, head.documentId)))
        .limit(1);
      if (!proposal) throw new Error("goal document lineage is unavailable");
      if (proposal.state === "staged")
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Goal settlement owns the task boundary and publishes document_proposals after commit.
        await tx
          .update(documentProposals)
          .set({
            state: "applied",
            appliedRevisionId: publication.revisionId,
            decidedAt: new Date(),
          })
          .where(eq(documentProposals.id, proposal.id));
      id = proposal.baseProposalId;
    }
  }
}

export async function discardGoalDocumentHeads(tx: Tx, goalTaskId: string): Promise<void> {
  const heads = await freezeGoalDocumentManifest(tx, goalTaskId);
  // Include superseded tips through their immutable destination-base ancestry.
  const seen = new Set<string>();
  for (const head of heads) {
    let id: string | null = head.proposalId;
    while (id !== null && !seen.has(id)) {
      seen.add(id);
      const [proposal]: GoalDocumentProposal[] = await tx
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.id, id))
        .limit(1);
      if (!proposal) throw new Error("goal document lineage is unavailable");
      if (proposal.state === "staged")
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Goal settlement owns the task boundary and publishes document_proposals after commit.
        await tx
          .update(documentProposals)
          .set({ state: "cancelled", decidedAt: new Date() })
          .where(eq(documentProposals.id, id));
      id = proposal.baseProposalId;
    }
  }
  await tx
    .update(goalDocumentHeads)
    .set({ state: "discarded", updatedAt: new Date() })
    .where(
      and(eq(goalDocumentHeads.goalTaskId, goalTaskId), eq(goalDocumentHeads.state, "pending")),
    );
}
