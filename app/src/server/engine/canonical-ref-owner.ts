import { and, eq } from "drizzle-orm";
import {
  parseUncRef,
  parseDocumentTaskRefSource,
  type UncRef,
  type DocumentProposalUncRef,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  artifacts,
  documentObservations,
  documents,
  projects,
  taskPlanCycleClaims,
  taskResults,
  tasks,
  validations,
  wireframes,
} from "@/server/db/schema";

export type CanonicalReadRef = UncRef | DocumentProposalUncRef;
export function parseCanonicalReadRef(value: string): CanonicalReadRef | null {
  return parseUncRef(value) ?? parseDocumentTaskRefSource(value);
}
export interface CanonicalTaskOwner {
  projectId: string | null;
  taskId: string | null;
  taskNumber: number | null;
  createdAt: Date | null;
}
const missing = (projectId: string | null): CanonicalTaskOwner => ({
  projectId,
  taskId: null,
  taskNumber: null,
  createdAt: null,
});

/** Read and journal capture share one exhaustive owner mapping; this lookup grants no access. */
export async function resolveCanonicalRefTaskOwner(
  db: AppDb | Tx,
  ref: CanonicalReadRef,
  accountId: string,
): Promise<CanonicalTaskOwner | null> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.accountId, accountId), eq(projects.slug, ref.projectSlug)));
  if (!project) return missing(null);
  let owner: { taskId: string | null } | undefined;
  switch (ref.kind) {
    case "task":
    case "todo":
      [owner] = await db
        .select({ taskId: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.number, ref.taskNumber)));
      break;
    case "plan":
    case "planRevision":
      [owner] = await db
        .select({ taskId: taskPlanCycleClaims.taskId })
        .from(taskPlanCycleClaims)
        .where(
          and(
            eq(taskPlanCycleClaims.projectId, project.id),
            eq(taskPlanCycleClaims.number, ref.planSequence),
          ),
        );
      break;
    case "result":
    case "resultAttempt":
    case "resultItem":
      [owner] = await db
        .select({ taskId: taskResults.taskId })
        .from(taskResults)
        .where(
          and(eq(taskResults.projectId, project.id), eq(taskResults.number, ref.resultSequence)),
        );
      break;
    case "validation":
    case "validationFinding":
      [owner] = await db
        .select({ taskId: validations.taskId })
        .from(validations)
        .where(
          and(
            eq(validations.projectId, project.id),
            eq(validations.number, ref.validationSequence),
          ),
        );
      break;
    case "artifact":
      [owner] = await db
        .select({ taskId: artifacts.taskId })
        .from(artifacts)
        .where(and(eq(artifacts.projectId, project.id), eq(artifacts.seq, ref.artifactSequence)));
      break;
    case "document":
    case "documentRevision":
    case "documentProposal": {
      const [document] = await db
        .select({
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
          placement: documents.placement,
        })
        .from(documents)
        .where(and(eq(documents.projectId, project.id), eq(documents.seq, ref.documentSequence)));
      if (
        document &&
        (document.placement === "library" || (!document.taskId && !document.sourceTaskId))
      )
        return null;
      owner = document ? { taskId: document.sourceTaskId ?? document.taskId } : undefined;
      break;
    }
    case "wireframe":
    case "wireframeRevision":
      [owner] = await db
        .select({ taskId: wireframes.sourceTaskId })
        .from(wireframes)
        .where(
          and(eq(wireframes.projectId, project.id), eq(wireframes.seq, ref.wireframeSequence)),
        );
      if (owner?.taskId === null) return null;
      break;
    case "observation": {
      const [document] = await db
        .select({
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
          placement: documents.placement,
        })
        .from(documentObservations)
        .innerJoin(
          documents,
          and(
            eq(documents.id, documentObservations.documentId),
            eq(documents.projectId, project.id),
          ),
        )
        .where(
          and(
            eq(documentObservations.projectId, project.id),
            eq(documentObservations.number, ref.observationSequence),
          ),
        );
      if (
        document &&
        (document.placement === "library" || (!document.taskId && !document.sourceTaskId))
      )
        return null;
      owner = document ? { taskId: document.sourceTaskId ?? document.taskId } : undefined;
      break;
    }
    default: {
      const exhaustive: never = ref;
      throw new Error(`Unclassified canonical reference: ${String(exhaustive)}`);
    }
  }
  if (!owner?.taskId) return missing(project.id);
  const [task] = await db
    .select({ taskId: tasks.id, taskNumber: tasks.number, createdAt: tasks.createdAt })
    .from(tasks)
    .where(and(eq(tasks.projectId, project.id), eq(tasks.id, owner.taskId)));
  return task ? { projectId: project.id, ...task } : missing(project.id);
}
