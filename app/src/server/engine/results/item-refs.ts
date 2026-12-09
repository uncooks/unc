import { loadFrozenLinkedChildSource } from "./linked-child-projection";
/**
 * Navigation refs of Result items, rebuilt from the item's stored ids with
 * the current project slugs. `result_items.display_metadata` keeps the refs
 * formatted at submission, which name the slug the project had then.
 */
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ResultDisplayMetadata } from "@/server/db/json-types";
import {
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  projects,
  resultItems,
  taskResults,
  tasks,
} from "@/server/db/schema";
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatObservationRef,
  formatTaskRef,
  parseUncRef,
} from "@/lib/unc-ref";

type ResultItemRow = Pick<
  typeof resultItems.$inferSelect,
  | "registeredType"
  | "documentRevisionId"
  | "baseDocumentRevisionId"
  | "documentProposalId"
  | "providerObservationId"
  | "directTaskId"
  | "acceptedResultId"
>;

export interface ResultItemRefs {
  /** Revision id → its document ref and exact revision ref. */
  revisions: ReadonlyMap<string, { documentRef: string; revisionRef: string }>;
  /** Proposal id → its exact proposal ref. */
  proposals: ReadonlyMap<string, string>;
  /** Provider observation id → its project's current slug and observation number. */
  observations: ReadonlyMap<string, { projectSlug: string; number: number }>;
  /** Task id → its task ref. */
  tasks: ReadonlyMap<string, string>;
  /** Accepted Result id → the ref of the task that owns it. */
  resultTasks: ReadonlyMap<string, string>;
}

function uniqueIds(values: readonly (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== null))];
}

export async function loadResultItemRefs(
  db: AppDbOrTx,
  items: readonly ResultItemRow[],
): Promise<ResultItemRefs> {
  const revisionIds = uniqueIds(
    items.flatMap((item) => [item.documentRevisionId, item.baseDocumentRevisionId]),
  );
  const proposalIds = uniqueIds(items.map((item) => item.documentProposalId));
  const observationIds = uniqueIds(items.map((item) => item.providerObservationId));
  const taskIds = uniqueIds(items.map((item) => item.directTaskId));
  const resultIds = uniqueIds(items.map((item) => item.acceptedResultId));
  const proposalBase = alias(documentRevisions, "proposal_base_revision");
  // Sequential: callers pass a transaction, which runs one query at a time.
  const revisionRows =
    revisionIds.length === 0
      ? []
      : await db
          .select({
            id: documentRevisions.id,
            version: documentRevisions.version,
            documentSequence: documents.seq,
            projectSlug: projects.slug,
          })
          .from(documentRevisions)
          .innerJoin(
            documents,
            and(
              eq(documents.projectId, documentRevisions.projectId),
              eq(documents.id, documentRevisions.documentId),
            ),
          )
          .innerJoin(projects, eq(projects.id, documents.projectId))
          .where(inArray(documentRevisions.id, revisionIds));
  const proposalRows =
    proposalIds.length === 0
      ? []
      : await db
          .select({
            id: documentProposals.id,
            number: documentProposals.number,
            baseRevisionId: documentProposals.baseRevisionId,
            baseVersion: proposalBase.version,
            documentSequence: documents.seq,
            projectSlug: projects.slug,
          })
          .from(documentProposals)
          .innerJoin(
            documents,
            and(
              eq(documents.projectId, documentProposals.documentProjectId),
              eq(documents.id, documentProposals.documentId),
            ),
          )
          .innerJoin(projects, eq(projects.id, documents.projectId))
          .leftJoin(
            proposalBase,
            and(
              eq(proposalBase.id, documentProposals.baseRevisionId),
              eq(proposalBase.documentId, documentProposals.documentId),
            ),
          )
          .where(inArray(documentProposals.id, proposalIds));
  const observationRows =
    observationIds.length === 0
      ? []
      : await db
          .select({
            id: documentObservations.id,
            number: documentObservations.number,
            projectSlug: projects.slug,
          })
          .from(documentObservations)
          .innerJoin(projects, eq(projects.id, documentObservations.projectId))
          .where(inArray(documentObservations.id, observationIds));
  const taskRows =
    taskIds.length === 0
      ? []
      : await db
          .select({ id: tasks.id, number: tasks.number, projectSlug: projects.slug })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(inArray(tasks.id, taskIds));
  const resultRows =
    resultIds.length === 0
      ? []
      : await db
          .select({ id: taskResults.id, number: tasks.number, projectSlug: projects.slug })
          .from(taskResults)
          .innerJoin(
            tasks,
            and(eq(tasks.id, taskResults.taskId), eq(tasks.projectId, taskResults.projectId)),
          )
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(inArray(taskResults.id, resultIds));
  return {
    revisions: new Map(
      revisionRows.map((row) => [
        row.id,
        {
          documentRef: formatDocumentRef(row.projectSlug, row.documentSequence),
          revisionRef: formatDocumentRevisionRef(
            row.projectSlug,
            row.documentSequence,
            row.version,
          ),
        },
      ]),
    ),
    proposals: new Map(
      proposalRows
        // A proposal whose base revision is gone has no exact ref.
        .filter((row) => row.baseRevisionId === null || row.baseVersion !== null)
        .map((row) => [
          row.id,
          formatDocumentProposalRef(
            row.projectSlug,
            row.documentSequence,
            row.number,
            row.baseVersion,
          ),
        ]),
    ),
    observations: new Map(
      observationRows.map((row) => [row.id, { projectSlug: row.projectSlug, number: row.number }]),
    ),
    tasks: new Map(taskRows.map((row) => [row.id, formatTaskRef(row.projectSlug, row.number)])),
    resultTasks: new Map(
      resultRows.map((row) => [row.id, formatTaskRef(row.projectSlug, row.number)]),
    ),
  };
}

/**
 * The item's `display_metadata` with its navigation ref rebuilt from ids:
 * `document` on a revision item, `ref` on a proposal item, `task` on a task or
 * related Result item, `observation` on a provider observation item. A key
 * whose id no longer resolves keeps its stored value.
 */
export function currentResultItemDisplayMetadata(
  item: ResultItemRow & { displayMetadata: ResultDisplayMetadata },
  refs: ResultItemRefs,
): ResultDisplayMetadata {
  if (loadFrozenLinkedChildSource(item.displayMetadata)) return item.displayMetadata;
  const current = currentNavigationRef(item, refs);
  return current ? { ...item.displayMetadata, [current.key]: current.ref } : item.displayMetadata;
}

function currentNavigationRef(
  item: ResultItemRow & { displayMetadata: ResultDisplayMetadata },
  refs: ResultItemRefs,
): { key: string; ref: string } | null {
  const lookup = (map: ReadonlyMap<string, string>, id: string | null) =>
    id === null ? undefined : map.get(id);
  let key: string;
  let ref: string | undefined;
  switch (item.registeredType) {
    case "document_revision":
      key = "document";
      ref =
        item.documentRevisionId === null
          ? undefined
          : refs.revisions.get(item.documentRevisionId)?.revisionRef;
      break;
    case "document_proposal":
      key = "ref";
      ref = lookup(refs.proposals, item.documentProposalId);
      break;
    case "task":
      key = "task";
      ref = lookup(refs.tasks, item.directTaskId);
      break;
    case "related_result":
      key = "task";
      ref = lookup(refs.resultTasks, item.acceptedResultId);
      break;
    case "provider_observation":
      key = "observation";
      ref = currentObservationRef(item, refs);
      break;
    default:
      return null;
  }
  return ref === undefined ? null : { key, ref };
}

/**
 * The provider segment is taken from the stored ref: an observation's provider
 * never changes, and no column on the observation stores it.
 */
function currentObservationRef(
  item: ResultItemRow & { displayMetadata: ResultDisplayMetadata },
  refs: ResultItemRefs,
): string | undefined {
  const stored = item.displayMetadata.observation;
  const parsed = typeof stored === "string" ? parseUncRef(stored) : null;
  if (parsed?.kind !== "observation" || item.providerObservationId === null) return undefined;
  const observation = refs.observations.get(item.providerObservationId);
  return observation
    ? formatObservationRef(observation.projectSlug, parsed.provider, observation.number)
    : undefined;
}
