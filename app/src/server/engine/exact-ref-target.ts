import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { CanonicalReadRef } from "@/server/engine/canonical-ref-owner";
import type { AppDb } from "@/server/db/client";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  accountIntegrations,
  artifacts,
  documentBindings,
  documentObservations,
  documentProposals,
  documentRevisions,
  documents,
  plans,
  projects,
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
import type { Tx } from "@/server/task-state/tx";

interface TaskPin {
  retentionSourceTaskId: string;
}
export type RefAttachmentKey =
  | { kind: "document"; documentId: string }
  | { kind: "wireframe"; wireframeId: string }
  | { kind: "wireframeRevision"; wireframeId: string; wireframeRevisionId: string }
  | ({ kind: "task" } & TaskPin)
  | ({ kind: "todo"; todoId: string } & TaskPin)
  | ({ kind: "plan"; planCycle: number } & TaskPin)
  | ({ kind: "planRevision"; planId: string } & TaskPin)
  | ({ kind: "result"; resultId: string } & TaskPin)
  | ({ kind: "resultAttempt"; resultId: string; resultAttemptId: string } & TaskPin)
  | ({
      kind: "resultItem";
      resultId: string;
      resultAttemptId: string;
      resultItemId: string;
    } & TaskPin)
  | ({ kind: "validation"; validationId: string } & TaskPin)
  | ({ kind: "validationFinding"; validationId: string; validationFindingId: string } & TaskPin)
  | ({ kind: "artifact"; artifactId: string } & TaskPin)
  | { kind: "observation"; observationDocumentId: string; observationId: string };

export interface ExactRefTarget {
  ref: CanonicalReadRef;
  project: { id: string; slug: string };
  /** Provenance owner for handoff checks, not necessarily a task to retain. */
  ownerTaskId: string | null;
  /** Proposals are readable under document policy, not independently attachable. */
  key: RefAttachmentKey | null;
  /** Identity, then only its structural containers, never followed links. */
  coveringKeys: RefAttachmentKey[];
  documentState?: typeof documents.$inferSelect.state;
  documentRevisionId?: string;
  documentProposalId?: string;
  wireframeRevision?: { id: string; version: number };
}

const taskKey = (taskId: string): RefAttachmentKey => ({
  kind: "task",
  retentionSourceTaskId: taskId,
});

/** Resolve identity and ancestry only. This does not authorize the caller. */
export async function resolveExactRefTarget(
  db: AppDb | Tx,
  accountId: string,
  ref: CanonicalReadRef,
): Promise<ExactRefTarget | null> {
  const [project] = await db
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        eq(projects.slug, ref.projectSlug),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!project) return null;
  const finish = (
    key: RefAttachmentKey | null,
    extras: Partial<
      Pick<
        ExactRefTarget,
        | "ownerTaskId"
        | "documentState"
        | "documentRevisionId"
        | "documentProposalId"
        | "wireframeRevision"
      >
    > = {},
    containers: RefAttachmentKey[] = [],
  ): ExactRefTarget => ({
    ref,
    project,
    key,
    ownerTaskId: key && "retentionSourceTaskId" in key ? key.retentionSourceTaskId : null,
    coveringKeys: key ? [key, ...containers] : containers,
    ...extras,
  });

  switch (ref.kind) {
    case "task":
    case "todo": {
      const [task] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.number, ref.taskNumber)))
        .limit(1);
      if (!task) return null;
      if (ref.kind === "task") return finish(taskKey(task.id));
      const [todo] = await db
        .select({ id: todos.id })
        .from(todos)
        .where(and(eq(todos.taskId, task.id), eq(todos.seq, ref.todoSequence)))
        .limit(1);
      return todo
        ? finish({ kind: "todo", todoId: todo.id, retentionSourceTaskId: task.id }, {}, [
            taskKey(task.id),
          ])
        : null;
    }
    case "plan":
    case "planRevision": {
      const [claim] = await db
        .select({ taskId: taskPlanCycleClaims.taskId, cycle: taskPlanCycleClaims.cycle })
        .from(taskPlanCycleClaims)
        .where(
          and(
            eq(taskPlanCycleClaims.projectId, project.id),
            eq(taskPlanCycleClaims.number, ref.planSequence),
          ),
        )
        .limit(1);
      if (!claim) return null;
      const key = {
        kind: "plan",
        retentionSourceTaskId: claim.taskId,
        planCycle: claim.cycle,
      } as const;
      const owner = taskKey(claim.taskId);
      if (ref.kind === "plan") return finish(key, {}, [owner]);
      const [plan] = await db
        .select({ id: plans.id })
        .from(plans)
        .where(
          and(
            eq(plans.taskId, claim.taskId),
            eq(plans.cycle, claim.cycle),
            eq(plans.revision, ref.revision),
          ),
        )
        .limit(1);
      return plan
        ? finish(
            { kind: "planRevision", retentionSourceTaskId: claim.taskId, planId: plan.id },
            {},
            [key, owner],
          )
        : null;
    }
    case "result":
    case "resultAttempt":
    case "resultItem": {
      const [result] = await db
        .select({ id: taskResults.id, taskId: taskResults.taskId })
        .from(taskResults)
        .where(
          and(eq(taskResults.projectId, project.id), eq(taskResults.number, ref.resultSequence)),
        )
        .limit(1);
      if (!result) return null;
      const key = {
        kind: "result",
        resultId: result.id,
        retentionSourceTaskId: result.taskId,
      } as const;
      const owner = taskKey(result.taskId);
      if (ref.kind === "result") return finish(key, {}, [owner]);
      const [attempt] = await db
        .select({ id: resultAttempts.id })
        .from(resultAttempts)
        .where(
          and(
            eq(resultAttempts.projectId, project.id),
            eq(resultAttempts.taskId, result.taskId),
            eq(resultAttempts.resultId, result.id),
            eq(resultAttempts.attemptNumber, ref.attempt),
          ),
        )
        .limit(1);
      if (!attempt) return null;
      const attemptKey = { ...key, kind: "resultAttempt", resultAttemptId: attempt.id } as const;
      if (ref.kind === "resultAttempt") return finish(attemptKey, {}, [key, owner]);
      const [item] = await db
        .select({ id: resultItems.id })
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, attempt.id),
            eq(resultItems.position, ref.itemPosition - 1),
          ),
        )
        .limit(1);
      return item
        ? finish({ ...attemptKey, kind: "resultItem", resultItemId: item.id }, {}, [
            attemptKey,
            key,
            owner,
          ])
        : null;
    }
    case "validation":
    case "validationFinding": {
      const [validation] = await db
        .select({ id: validations.id, taskId: validations.taskId })
        .from(validations)
        .where(
          and(
            eq(validations.projectId, project.id),
            eq(validations.number, ref.validationSequence),
          ),
        )
        .limit(1);
      if (!validation) return null;
      const key = {
        kind: "validation",
        validationId: validation.id,
        retentionSourceTaskId: validation.taskId,
      } as const;
      const owner = taskKey(validation.taskId);
      if (ref.kind === "validation") return finish(key, {}, [owner]);
      const [finding] = await db
        .select({ id: validationFindings.id })
        .from(validationFindings)
        .where(
          and(
            eq(validationFindings.projectId, project.id),
            eq(validationFindings.validationId, validation.id),
            eq(validationFindings.position, ref.findingPosition - 1),
          ),
        )
        .limit(1);
      return finding
        ? finish({ ...key, kind: "validationFinding", validationFindingId: finding.id }, {}, [
            key,
            owner,
          ])
        : null;
    }
    case "artifact": {
      const [artifact] = await db
        .select({ id: artifacts.id, taskId: artifacts.taskId })
        .from(artifacts)
        .where(and(eq(artifacts.projectId, project.id), eq(artifacts.seq, ref.artifactSequence)))
        .limit(1);
      return artifact
        ? finish({
            kind: "artifact",
            artifactId: artifact.id,
            retentionSourceTaskId: artifact.taskId,
          })
        : null;
    }
    case "wireframe":
    case "wireframeRevision": {
      const [row] = await db
        .select({
          id: wireframes.id,
          ownerTaskId: wireframes.sourceTaskId,
          revisionId: wireframeRevisions.id,
          version: wireframeRevisions.version,
        })
        .from(wireframes)
        .innerJoin(
          wireframeRevisions,
          and(
            eq(wireframeRevisions.wireframeId, wireframes.id),
            eq(wireframeRevisions.projectId, project.id),
            ref.kind === "wireframe"
              ? eq(wireframeRevisions.id, wireframes.currentRevisionId)
              : eq(wireframeRevisions.version, ref.revision),
          ),
        )
        .where(and(eq(wireframes.projectId, project.id), eq(wireframes.seq, ref.wireframeSequence)))
        .limit(1);
      if (!row) return null;
      const identity = { kind: "wireframe", wireframeId: row.id } as const;
      const extras = {
        ownerTaskId: row.ownerTaskId,
        wireframeRevision: { id: row.revisionId, version: row.version },
      };
      return ref.kind === "wireframe"
        ? finish(identity, extras)
        : finish(
            { ...identity, kind: "wireframeRevision", wireframeRevisionId: row.revisionId },
            extras,
            [identity],
          );
    }
    case "document":
    case "documentRevision":
    case "documentProposal": {
      const [doc] = await db
        .select({
          id: documents.id,
          state: documents.state,
          placement: documents.placement,
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
        })
        .from(documents)
        .where(and(eq(documents.projectId, project.id), eq(documents.seq, ref.documentSequence)))
        .limit(1);
      if (!doc) return null;
      const key = { kind: "document", documentId: doc.id } as const;
      const extras = {
        ownerTaskId: doc.placement === "library" ? null : (doc.sourceTaskId ?? doc.taskId),
        documentState: doc.state,
      };
      if (ref.kind === "document") return finish(key, extras);
      if (ref.kind === "documentRevision") {
        const [revision] = await db
          .select({ id: documentRevisions.id })
          .from(documentRevisions)
          .where(
            and(
              eq(documentRevisions.projectId, project.id),
              eq(documentRevisions.documentId, doc.id),
              eq(documentRevisions.version, ref.revision),
            ),
          )
          .limit(1);
        return revision ? finish(key, { ...extras, documentRevisionId: revision.id }) : null;
      }
      const base = alias(documentRevisions, "proposal_base_revision");
      const [proposal] = await db
        .select({
          id: documentProposals.id,
          baseId: documentProposals.baseRevisionId,
          baseVersion: base.version,
          author: documentProposals.createdByAgentWireName,
          title: documentProposals.title,
        })
        .from(documentProposals)
        .leftJoin(
          base,
          and(eq(base.id, documentProposals.baseRevisionId), eq(base.documentId, doc.id)),
        )
        .where(
          and(
            eq(documentProposals.documentProjectId, project.id),
            eq(documentProposals.documentId, doc.id),
            eq(documentProposals.number, ref.proposal),
          ),
        )
        .limit(1);
      if (
        !proposal ||
        (proposal.author === "retention" &&
          proposal.title === "[retained document proposal removed]") ||
        (ref.baseRevision === null
          ? proposal.baseId !== null
          : proposal.baseVersion !== ref.baseRevision)
      )
        return null;
      return finish(null, { ...extras, documentProposalId: proposal.id }, [key]);
    }
    case "observation": {
      const [row] = await db
        .select({
          id: documentObservations.id,
          documentId: documents.id,
          placement: documents.placement,
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
        })
        .from(documentObservations)
        .innerJoin(documentBindings, eq(documentBindings.id, documentObservations.bindingId))
        .innerJoin(
          accountIntegrations,
          eq(accountIntegrations.id, documentBindings.accountIntegrationId),
        )
        .innerJoin(
          documents,
          and(
            eq(documents.id, documentObservations.documentId),
            eq(documents.projectId, project.id),
          ),
        )
        .innerJoin(
          documentRevisions,
          and(
            eq(documentRevisions.id, documentObservations.documentRevisionId),
            eq(documentRevisions.documentId, documents.id),
            eq(documentRevisions.projectId, project.id),
          ),
        )
        .where(
          and(
            eq(documentObservations.projectId, project.id),
            eq(documentObservations.number, ref.observationSequence),
            eq(accountIntegrations.provider, ref.provider),
          ),
        )
        .limit(1);
      return row
        ? finish(
            { kind: "observation", observationId: row.id, observationDocumentId: row.documentId },
            { ownerTaskId: row.placement === "library" ? null : (row.sourceTaskId ?? row.taskId) },
          )
        : null;
    }
  }
}
