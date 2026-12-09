import { and, desc, eq } from "drizzle-orm";
import {
  formatResultItemRef,
  formatValidationFindingRef,
  formatWireframeRef,
  formatWireframeRevisionRef,
  type UncRef,
} from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  documentObservations,
  documentRevisions,
  documents,
  plans,
  resultAttempts,
  resultItems,
  taskPlanCycleClaims,
  taskResults,
  tasks,
  todos,
  validationFindings,
  validations,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";

/**
 * A canonical entity ref turned into the ids the drawer that opens it needs.
 *
 * One resolver for all fifteen kinds, because a ref is project-addressed and
 * the client cannot form these ids. It is deliberately thin: every field is an
 * id the drawer's own query re-reads, so a row that changes between this
 * resolve and that read costs a not-found body, never a mixed view.
 *
 * Which is why there is no `findingClosed` here. Whether a finding is open is a
 * presentation input read by a second query, and carrying it across two hops is
 * a race: a finding open when this resolves and closed by the time
 * `task.getValidationTarget` answers would arrive as a closed row with the
 * open-only filter still on, hiding the exact row the ref named.
 */
export type UncRefTarget =
  | { kind: "task"; taskId: string }
  | { kind: "todo"; taskId: string; seq: number }
  | { kind: "document"; documentId: string; revisionId: string | null }
  | { kind: "wireframe"; wire: string; ref: string }
  | { kind: "plan"; taskId: string; planId: string }
  | {
      kind: "result";
      taskId: string;
      resultId: string;
      attemptId: string | null;
      itemRef: string | null;
    }
  | { kind: "validation"; taskId: string; validationId: string; findingRef: string | null }
  | {
      kind: "artifact";
      artifact: {
        id: string;
        type: typeof artifacts.$inferSelect.type;
        title: string;
        seq: number;
      };
    };

interface ResolveInput {
  projectId: string;
  projectSlug: string;
  ref: UncRef;
}

async function resolveTaskId(
  db: AppDb,
  projectId: string,
  taskNumber: number,
): Promise<string | null> {
  const [row] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.number, taskNumber)))
    .limit(1);
  return row?.id ?? null;
}

async function resolveDocument(
  db: AppDb,
  { projectId, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "document" && ref.kind !== "documentRevision") return null;
  const [doc] = await db
    .select({ id: documents.id, currentRevisionId: documents.currentRevisionId })
    .from(documents)
    .where(and(eq(documents.projectId, projectId), eq(documents.seq, ref.documentSequence)))
    .limit(1);
  if (!doc) return null;
  if (ref.kind === "document") return { kind: "document", documentId: doc.id, revisionId: null };
  const [revision] = await db
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(eq(documentRevisions.documentId, doc.id), eq(documentRevisions.version, ref.revision)),
    )
    .limit(1);
  if (!revision) return null;
  return { kind: "document", documentId: doc.id, revisionId: revision.id };
}

async function resolveWireframe(
  db: AppDb,
  { projectId, projectSlug, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "wireframe" && ref.kind !== "wireframeRevision") return null;
  const [identity] = await db
    .select({
      id: wireframes.id,
      currentRevisionId: wireframes.currentRevisionId,
      currentVersion: wireframes.currentVersion,
    })
    .from(wireframes)
    .where(and(eq(wireframes.projectId, projectId), eq(wireframes.seq, ref.wireframeSequence)))
    .limit(1);
  if (!identity) return null;

  const requestedVersion =
    ref.kind === "wireframeRevision" ? ref.revision : identity.currentVersion;
  const [revision] = await db
    .select({ id: wireframeRevisions.id })
    .from(wireframeRevisions)
    .where(
      and(
        eq(wireframeRevisions.wireframeId, identity.id),
        ref.kind === "wireframe"
          ? eq(wireframeRevisions.id, identity.currentRevisionId)
          : eq(wireframeRevisions.version, requestedVersion),
      ),
    )
    .limit(1);
  if (!revision) return null;
  return {
    kind: "wireframe",
    wire: formatWireframeRef(projectSlug, ref.wireframeSequence),
    ref: formatWireframeRevisionRef(projectSlug, ref.wireframeSequence, requestedVersion),
  };
}

async function resolvePlan(
  db: AppDb,
  { projectId, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "plan" && ref.kind !== "planRevision") return null;
  const [claim] = await db
    .select({ taskId: taskPlanCycleClaims.taskId, cycle: taskPlanCycleClaims.cycle })
    .from(taskPlanCycleClaims)
    .where(
      and(
        eq(taskPlanCycleClaims.projectId, projectId),
        eq(taskPlanCycleClaims.number, ref.planSequence),
      ),
    )
    .limit(1);
  if (!claim) return null;
  // A bare `plan/N` names the cycle, so it opens its newest revision — the one
  // the plan drawer shows when the sidebar opens the same plan.
  const [revision] = await db
    .select({ id: plans.id })
    .from(plans)
    .where(
      ref.kind === "plan"
        ? and(eq(plans.taskId, claim.taskId), eq(plans.cycle, claim.cycle))
        : and(
            eq(plans.taskId, claim.taskId),
            eq(plans.cycle, claim.cycle),
            eq(plans.revision, ref.revision),
          ),
    )
    .orderBy(desc(plans.revision))
    .limit(1);
  if (!revision) return null;
  return { kind: "plan", taskId: claim.taskId, planId: revision.id };
}

async function resolveResult(
  db: AppDb,
  { projectId, projectSlug, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "result" && ref.kind !== "resultAttempt" && ref.kind !== "resultItem") {
    return null;
  }
  const [result] = await db
    .select({ id: taskResults.id, taskId: taskResults.taskId, number: taskResults.number })
    .from(taskResults)
    .where(and(eq(taskResults.projectId, projectId), eq(taskResults.number, ref.resultSequence)))
    .limit(1);
  if (!result) return null;
  if (ref.kind === "result") {
    return {
      kind: "result",
      taskId: result.taskId,
      resultId: result.id,
      attemptId: null,
      itemRef: null,
    };
  }
  const [attempt] = await db
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .where(
      and(eq(resultAttempts.resultId, result.id), eq(resultAttempts.attemptNumber, ref.attempt)),
    )
    .limit(1);
  if (!attempt) return null;
  if (ref.kind === "resultAttempt") {
    return {
      kind: "result",
      taskId: result.taskId,
      resultId: result.id,
      attemptId: attempt.id,
      itemRef: null,
    };
  }
  // The item's own ref is what `ResultPanel` matches on, so the resolver echoes
  // it rather than making the client redo the position arithmetic.
  const [item] = await db
    .select({ id: resultItems.id })
    .from(resultItems)
    .where(
      and(eq(resultItems.attemptId, attempt.id), eq(resultItems.position, ref.itemPosition - 1)),
    )
    .limit(1);
  if (!item) return null;
  return {
    kind: "result",
    taskId: result.taskId,
    resultId: result.id,
    attemptId: attempt.id,
    itemRef: formatResultItemRef(projectSlug, result.number, ref.attempt, ref.itemPosition),
  };
}

async function resolveValidation(
  db: AppDb,
  { projectId, projectSlug, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "validation" && ref.kind !== "validationFinding") return null;
  const [validation] = await db
    .select({ id: validations.id, taskId: validations.taskId })
    .from(validations)
    .where(
      and(eq(validations.projectId, projectId), eq(validations.number, ref.validationSequence)),
    )
    .limit(1);
  if (!validation) return null;
  if (ref.kind === "validation") {
    return {
      kind: "validation",
      taskId: validation.taskId,
      validationId: validation.id,
      findingRef: null,
    };
  }
  const [finding] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.validationId, validation.id),
        eq(validationFindings.position, ref.findingPosition - 1),
      ),
    )
    .limit(1);
  if (!finding) return null;
  return {
    kind: "validation",
    taskId: validation.taskId,
    validationId: validation.id,
    findingRef: formatValidationFindingRef(
      projectSlug,
      ref.validationSequence,
      ref.findingPosition,
    ),
  };
}

async function resolveObservation(
  db: AppDb,
  { projectId, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "observation") return null;
  // The provider segment is not part of the lookup. `documentObservations.number`
  // is a project-owned serial shared by every provider, so `slack/7` and any
  // other provider's `7` name the same row by construction — filtering on the
  // segment would only reject a typo'd provider on a number that is already
  // unambiguous, at the cost of two joins to reach `accountIntegrations`.
  const [row] = await db
    .select({
      documentId: documentObservations.documentId,
      revisionId: documentObservations.documentRevisionId,
    })
    .from(documentObservations)
    .where(
      and(
        eq(documentObservations.projectId, projectId),
        eq(documentObservations.number, ref.observationSequence),
      ),
    )
    .limit(1);
  if (!row) return null;
  return { kind: "document", documentId: row.documentId, revisionId: row.revisionId };
}

async function resolveArtifact(
  db: AppDb,
  { projectId, ref }: ResolveInput,
): Promise<UncRefTarget | null> {
  if (ref.kind !== "artifact") return null;
  const [row] = await db
    .select({
      id: artifacts.id,
      type: artifacts.type,
      title: artifacts.title,
      refData: artifacts.refData,
    })
    .from(artifacts)
    .where(and(eq(artifacts.projectId, projectId), eq(artifacts.seq, ref.artifactSequence)))
    .limit(1);
  if (!row) return null;
  // `artifacts.seq` is nullable in the schema; the ref carries the one that
  // found this row, so the target echoes that rather than re-widening the type.
  return {
    kind: "artifact",
    artifact: {
      id: row.id,
      type: row.type,
      title: row.title,
      seq: ref.artifactSequence,
    },
  };
}

/**
 * Resolve one ref to its target, or null when the row it names is absent.
 *
 * `null` is what becomes the drawer's not-found body. It never means "you are
 * not allowed to see this": membership is checked by the caller, before this
 * runs.
 */
export async function resolveUncRefTarget(
  db: AppDb,
  input: ResolveInput,
): Promise<UncRefTarget | null> {
  const { projectId, ref } = input;
  switch (ref.kind) {
    case "task": {
      const taskId = await resolveTaskId(db, projectId, ref.taskNumber);
      return taskId === null ? null : { kind: "task", taskId };
    }
    case "todo": {
      const taskId = await resolveTaskId(db, projectId, ref.taskNumber);
      if (taskId === null) return null;
      const [row] = await db
        .select({ id: todos.id })
        .from(todos)
        .where(and(eq(todos.taskId, taskId), eq(todos.seq, ref.todoSequence)))
        .limit(1);
      return row ? { kind: "todo", taskId, seq: ref.todoSequence } : null;
    }
    case "document":
    case "documentRevision":
      return resolveDocument(db, input);
    case "plan":
    case "planRevision":
      return resolvePlan(db, input);
    case "result":
    case "resultAttempt":
    case "resultItem":
      return resolveResult(db, input);
    case "validation":
    case "validationFinding":
      return resolveValidation(db, input);
    case "observation":
      return resolveObservation(db, input);
    case "artifact":
      return resolveArtifact(db, input);
    case "wireframe":
    case "wireframeRevision":
      return resolveWireframe(db, input);
  }
}
