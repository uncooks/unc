import type { EntityRefJson } from "@/server/db/json-types";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";

interface ProjectSlugInfo {
  accountSlug: string;
  projectSlug: string;
}

/**
 * The task a revision is reviewed from: comments on an exact revision go to
 * this task's coordinator. Separate from `actingTaskId`, which is only kept
 * same-project, because a task can write a revision of an attached document in
 * another project.
 */
export interface ReviewTask {
  projectId: string;
  taskId: string;
}

export type DocumentToolNavigation =
  | { kind: "proposal"; proposalRef: string; contextProjectId: string }
  | {
      kind: "revision";
      revisionRef: string;
      projectId: string;
      actingTaskId?: string;
      reviewTask?: ReviewTask;
    };

interface DocumentToolNavigationActions {
  resolveProposalContext: (input: {
    proposalRef: string;
    contextProjectId: string;
  }) => Promise<{ projectId: string; taskId: string }>;
  openProposal: (input: { projectId: string; taskId: string; proposalRef: string }) => void;
  openRevision: (
    revisionRef: string,
    scope: { projectId: string; actingTaskId?: string; reviewTask?: ReviewTask },
  ) => void;
}

/** The action behind a document tool row. Proposal refs resolve their stored
 *  task context and open that exact diff; revision refs open by canonical ref. */
export async function activateDocumentToolNavigation(
  navigation: DocumentToolNavigation,
  actions: DocumentToolNavigationActions,
): Promise<void> {
  if (navigation.kind === "revision") {
    actions.openRevision(navigation.revisionRef, {
      projectId: navigation.projectId,
      ...(navigation.actingTaskId === undefined ? {} : { actingTaskId: navigation.actingTaskId }),
      ...(navigation.reviewTask === undefined ? {} : { reviewTask: navigation.reviewTask }),
    });
    return;
  }
  const context = await actions.resolveProposalContext({
    proposalRef: navigation.proposalRef,
    contextProjectId: navigation.contextProjectId,
  });
  actions.openProposal({
    projectId: context.projectId,
    taskId: context.taskId,
    proposalRef: navigation.proposalRef,
  });
}

function reviewTaskFor(projectId: string, taskId: string | undefined): { reviewTask?: ReviewTask } {
  return taskId === undefined ? {} : { reviewTask: { projectId, taskId } };
}

/** Resolve one document tool ref without treating the transcript route as its
 *  owner: the recorded owning project when the row carries one, otherwise the
 *  directory entry for the source slug. Legacy refs with no canonical source
 *  deliberately stay inert. */
export function documentToolNavigation(
  entityRef: Extract<EntityRefJson, { kind: "document" }>,
  transcriptProjectId: string,
  transcriptTaskId: string | undefined,
  projects: ReadonlyMap<string, ProjectSlugInfo>,
): DocumentToolNavigation | null {
  if (entityRef.sourceRef === undefined) return null;
  const source = parseDocumentTaskRefSource(entityRef.sourceRef);
  if (!source || source.documentSequence !== entityRef.documentSeq) return null;
  if (source.kind === "documentProposal") {
    return {
      kind: "proposal",
      proposalRef: entityRef.sourceRef,
      contextProjectId: transcriptProjectId,
    };
  }

  // The server recorded the owning project; no directory lookup can disagree.
  if (entityRef.projectId !== undefined) {
    return {
      kind: "revision",
      revisionRef: entityRef.sourceRef,
      projectId: entityRef.projectId,
      ...(entityRef.projectId === transcriptProjectId && transcriptTaskId !== undefined
        ? { actingTaskId: transcriptTaskId }
        : {}),
      ...reviewTaskFor(transcriptProjectId, transcriptTaskId),
    };
  }
  const transcriptProject = projects.get(transcriptProjectId);
  if (!transcriptProject) return null;
  let ownerProjectId: string | undefined;
  for (const [projectId, project] of projects) {
    if (
      project.accountSlug === transcriptProject.accountSlug &&
      project.projectSlug === source.projectSlug
    ) {
      ownerProjectId = projectId;
      break;
    }
  }
  if (!ownerProjectId) return null;
  return {
    kind: "revision",
    revisionRef: entityRef.sourceRef,
    projectId: ownerProjectId,
    ...(ownerProjectId === transcriptProjectId && transcriptTaskId !== undefined
      ? { actingTaskId: transcriptTaskId }
      : {}),
    ...reviewTaskFor(transcriptProjectId, transcriptTaskId),
  };
}

/**
 * URL-backed transcript entities. The other entity kinds are deliberately
 * handled by their in-place drawer contexts in `chat-transcript.tsx`.
 */
export function transcriptEntityHref(entityRef: EntityRefJson): string | null {
  switch (entityRef.kind) {
    case "task":
      return `/api/go/task/${encodeURIComponent(entityRef.taskDbId)}`;
    case "plan":
      return `/api/go/task/${encodeURIComponent(entityRef.taskDbId)}?planId=${encodeURIComponent(entityRef.planId)}`;
    case "memory":
    case "todo":
    case "document":
    case "wireframe":
    case "role":
    case "workflow":
    case "validation":
      return null;
  }
}
