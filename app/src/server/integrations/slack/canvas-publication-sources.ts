import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { and, eq, inArray } from "drizzle-orm";
import type { SlackCanvasPublicationSnapshot } from "@/server/db/json-types";
import { describeDbError } from "@/server/db/error";
import {
  NormalWorkPreparationChangedError,
  prepareNormalWorkProjectParticipants,
} from "@/server/db/normal-work-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { documentProposals, documents, projects, taskStates, tasks } from "@/server/db/schema";
import type { ResultDocumentPublicationParticipants } from "@/server/engine/results/document-publication";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import type { CanvasAuthorityDb } from "./canvas-authority";
import { lockCanvasTasksInTransaction } from "./canvas-lock";

export interface SlackCanvasPublicationSources {
  snapshot: SlackCanvasPublicationSnapshot;
  taskIds: string[];
  identity: string;
}

/** The actual document source is independent of the Result host and its attachments. */
export async function readSlackCanvasPublicationSources(
  db: CanvasAuthorityDb,
  snapshot: SlackCanvasPublicationSnapshot,
): Promise<SlackCanvasPublicationSources | null> {
  const hostTaskId = snapshot.destination.taskId;
  const taskIds = new Set([hostTaskId]);
  const identities = [];
  for (const target of snapshot.documents) {
    const [row] = await db
      .select({ document: documents, accountId: projects.accountId })
      .from(documents)
      .innerJoin(projects, eq(projects.id, documents.projectId))
      .where(
        and(eq(documents.id, target.documentId), eq(documents.projectId, target.documentProjectId)),
      );
    if (
      !row ||
      row.accountId !== snapshot.installation.accountId ||
      (row.document.sourceTaskId ?? row.document.taskId) !== target.documentOwnerTaskId
    )
      return null;
    let pendingCreate: typeof documentProposals.$inferSelect | null = null;
    if (row.document.state === "reserved") {
      if (
        target.sourceRevisionId !== null ||
        row.document.taskId !== hostTaskId ||
        row.document.sourceTaskId !== hostTaskId ||
        row.document.projectId !== snapshot.installation.projectId ||
        row.document.placement !== "task" ||
        row.document.currentRevisionId !== null ||
        row.document.kind !== null ||
        row.document.title !== null ||
        row.document.body !== null ||
        row.document.version !== null
      )
        return null;
      const [create] = await db
        .select({ proposal: documentProposals, cycle: taskStates.cycle })
        .from(documentProposals)
        .innerJoin(
          tasks,
          and(
            eq(tasks.id, documentProposals.taskId),
            eq(tasks.projectId, documentProposals.taskProjectId),
          ),
        )
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(
          and(
            eq(documentProposals.id, target.proposalId),
            eq(documentProposals.documentId, target.documentId),
            eq(documentProposals.documentProjectId, target.documentProjectId),
            eq(documentProposals.taskId, hostTaskId),
          ),
        );
      if (
        !create ||
        create.proposal.accountId !== snapshot.installation.accountId ||
        create.proposal.taskProjectId !== snapshot.installation.projectId ||
        create.proposal.taskCycle !== create.cycle ||
        create.proposal.state !== "pending" ||
        create.proposal.baseRevisionId !== null ||
        create.proposal.appliedRevisionId !== null ||
        create.proposal.decidedAt !== null ||
        create.proposal.decidedByUserId !== null ||
        create.proposal.title !== target.title
      )
        return null;
      pendingCreate = create.proposal;
    }
    const sourceTaskId = row.document.sourceTaskId ?? row.document.taskId;
    if (row.document.taskId) taskIds.add(row.document.taskId);
    if (sourceTaskId) taskIds.add(sourceTaskId);
    identities.push({
      documentId: target.documentId,
      documentProjectId: target.documentProjectId,
      taskId: row.document.taskId,
      sourceTaskId: row.document.sourceTaskId,
      sourceTaskNumber: row.document.sourceTaskNumber,
      sourceTaskTitle: row.document.sourceTaskTitle,
      pendingCreate,
    });
  }
  return {
    snapshot,
    taskIds: [...taskIds].sort(),
    identity: hashTaskStatePayload(identities),
  };
}

const canvasParticipants = new WeakMap<Tx, Set<string>>();
const checkedSources = new WeakMap<Tx, Set<string>>();
const sourceKey = (sources: SlackCanvasPublicationSources) =>
  hashTaskStatePayload({ snapshot: sources.snapshot, identity: sources.identity });

/** Caller owns the complete prepared document-owner task prefix. */
export async function recheckSlackCanvasPublicationSources(
  tx: Tx,
  sources: SlackCanvasPublicationSources,
): Promise<void> {
  const current = await readSlackCanvasPublicationSources(tx, sources.snapshot);
  if (!current || current.identity !== sources.identity)
    throw new NormalWorkPreparationChangedError();
  const checked = checkedSources.get(tx) ?? new Set<string>();
  checked.add(sourceKey(sources));
  checkedSources.set(tx, checked);
}

/** Revalidation cannot authorize a source omitted from this transaction's preparation. */
export async function assertSlackCanvasPublicationSources(
  tx: Tx,
  snapshot: SlackCanvasPublicationSnapshot,
): Promise<void> {
  const current = await readSlackCanvasPublicationSources(tx, snapshot);
  if (!current || !checkedSources.get(tx)?.has(sourceKey(current)))
    throw new NormalWorkPreparationChangedError();
}

/** Document-owner callbacks retain exact discovery under the sorted task prefix. */
export function slackCanvasPublicationSourceParticipants(
  sources: readonly SlackCanvasPublicationSources[],
): ResultDocumentPublicationParticipants {
  const taskIds = [...new Set(sources.flatMap((source) => source.taskIds))].sort();
  const hostIds = new Set(sources.map((source) => source.snapshot.destination.taskId));
  const extraIds = taskIds.filter((id) => !hostIds.has(id));
  return {
    identity: hashTaskStatePayload(sources.map(sourceKey)),
    async beforeAuthority(tx) {
      const held = canvasParticipants.get(tx);
      if (held) {
        if (taskIds.some((id) => !held.has(id))) throw new NormalWorkPreparationChangedError();
        return;
      }
      await lockCanvasTasksInTransaction(tx, taskIds);
      await prepareNormalWorkProjectParticipants(tx, [
        ...new Set(
          sources.flatMap((source) => [
            source.snapshot.installation.projectId,
            ...source.snapshot.documents.map((document) => document.documentProjectId),
          ]),
        ),
      ]);
      canvasParticipants.set(tx, new Set(taskIds));
    },
    async afterAuthority(tx) {
      if (taskIds.some((id) => !canvasParticipants.get(tx)?.has(id)))
        throw new NormalWorkPreparationChangedError();
      try {
        if (extraIds.length)
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(inArray(tasks.id, extraIds))
            .orderBy(...parentFirstTaskOrder)
            .for(TASK_ROW_LOCK, { noWait: true });
      } catch (error) {
        if (describeDbError(error)?.code === "55P03") throw new NormalWorkPreparationChangedError();
        throw error;
      }
      for (const source of sources) await recheckSlackCanvasPublicationSources(tx, source);
    },
  };
}
