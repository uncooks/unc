import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { and, eq, inArray, isNull, ne, notInArray, or } from "drizzle-orm";
import {
  canvasSyncRequests,
  slackCanvasPublicationDocuments,
  documentBindings,
  documents,
  projectIntegrations,
  taskAttachments,
  taskChannels,
  projects,
  tasks,
  type CanvasSyncRequestReason,
} from "@/server/db/schema";
import { hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { armCanvasSyncDrain } from "./due-work/arm";
import type { SyncDb } from "@/server/integrations/provider-sync-storage";

/**
 * Canvas sync requests: how every arming hook asks for Canvas work.
 *
 * A hook inserts `canvas_sync_requests` rows in its own transaction. The table
 * has no foreign keys and no conflict target, so the insert locks no existing
 * row and is safe after any row lock the hook already holds. The drain lane
 * folds a document's requests into binding work in the Canvas lock order.
 * Producers collect document-keyed due demand for the transaction's final
 * sorted flush. The document drain runs in `canvas-sync-drain.ts`.
 */

export interface CanvasSyncRequestInput {
  projectId: string;
  documentId: string;
  /** Creation request: the task whose Slack integration may create the binding. */
  hostTaskId?: string | null;
  /** `mention` and `publish` let a creation request skip the `canvas` kind requirement. */
  reason?: CanvasSyncRequestReason | null;
  /**
   * The request can change the desired Canvas access set: an attachment grant
   * or revoke, a task close or reopen, a ref detach, an eligibility change.
   * The drain wakes reconcile work in failure backoff only for such requests.
   * Content writes, attachment advances, mentions and publishes pass `false`;
   * the attachment grant a mention makes appends its own `true` request, and a
   * binding a creation request makes is due without a wake.
   */
  access: boolean;
}

/**
 * Insert sync requests. A creation request (with `hostTaskId`) is always
 * inserted. Any other request is inserted only for a document that has a
 * non-removed owned binding, read without a lock: a binding created after that
 * read gets its work from the drain that creates it.
 */
export async function requestCanvasSync(
  db: SyncDb,
  requests: readonly CanvasSyncRequestInput[],
): Promise<void> {
  if (requests.length === 0) return;
  if (!hasDispatchCollection(db)) {
    await db.transaction((tx) => requestCanvasSync(tx, requests));
    return;
  }
  const creation = requests.filter((request) => request.hostTaskId);
  const plain = requests.filter((request) => !request.hostTaskId);
  const bound =
    plain.length === 0
      ? new Set<string>()
      : new Set(
          (
            await db
              .selectDistinct({ documentId: documentBindings.documentId })
              .from(documentBindings)
              .where(
                and(
                  inArray(documentBindings.documentId, [
                    ...new Set(plain.map((request) => request.documentId)),
                  ]),
                  eq(documentBindings.origin, "owned"),
                  ne(documentBindings.state, "removed"),
                ),
              )
          ).map((row) => row.documentId),
        );
  // One plain row per bound document, access-relevant when any merged request is.
  const merged = new Map<string, CanvasSyncRequestInput>();
  for (const request of plain) {
    if (!bound.has(request.documentId)) continue;
    const first = merged.get(request.documentId);
    merged.set(
      request.documentId,
      first ? { ...first, access: first.access || request.access } : request,
    );
  }
  const rows = [...creation, ...merged.values()].map((request) => ({
    documentId: request.documentId,
    projectId: request.projectId,
    hostTaskId: request.hostTaskId ?? null,
    reason: request.reason ?? null,
    access: request.access,
  }));
  if (rows.length === 0) return;
  await db.insert(canvasSyncRequests).values(rows);
  await armCanvasSyncDrain(
    db,
    rows.map((row) => row.documentId),
  );
}

/**
 * Request sync for the bound documents a task lifecycle change can affect:
 * those the tasks own (`taskId` or `sourceTaskId`) or hold an active attachment
 * on, in any project of the account. Unbound documents get no row.
 * `excludeProjectIds` leaves out documents of those projects, for a deletion
 * that removes them anyway.
 */
export async function requestCanvasSyncForTasks(
  db: SyncDb,
  taskIds: readonly string[],
  opts: Readonly<{ excludeProjectIds?: readonly string[] }> = {},
): Promise<void> {
  if (taskIds.length === 0) return;
  if (!hasDispatchCollection(db)) {
    await db.transaction((tx) => requestCanvasSyncForTasks(tx, taskIds, opts));
    return;
  }
  const ids = [...new Set(taskIds)];
  const attached = db
    .select({ documentId: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(inArray(taskAttachments.taskId, ids), activeDocumentTaskAttachmentSql(taskAttachments)),
    );
  const rows = await db
    .selectDistinct({ documentId: documents.id, projectId: documents.projectId })
    .from(documents)
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.documentId, documents.id),
        eq(documentBindings.projectId, documents.projectId),
        eq(documentBindings.origin, "owned"),
        ne(documentBindings.state, "removed"),
      ),
    )
    .where(
      and(
        or(
          inArray(documents.taskId, ids),
          inArray(documents.sourceTaskId, ids),
          inArray(documents.id, attached),
        ),
        opts.excludeProjectIds?.length
          ? notInArray(documents.projectId, [...opts.excludeProjectIds])
          : undefined,
      ),
    );
  if (rows.length === 0) return;
  await db.insert(canvasSyncRequests).values(
    rows.map((row) => ({
      documentId: row.documentId,
      projectId: row.projectId,
      access: true,
    })),
  );
  await armCanvasSyncDrain(
    db,
    rows.map((row) => row.documentId),
  );
}

/**
 * Request sync for every bound document whose derived access set a change to
 * these projects' Slack eligibility can move: documents of the projects (their
 * binding credential) and documents owned, sourced or attached by the
 * projects' tasks in any project (candidate eligibility). Called in the
 * transaction that disables a binding or changes which projects an
 * installation reaches.
 */
export async function requestCanvasSyncForProjects(
  db: SyncDb,
  projectIds: readonly string[],
): Promise<void> {
  if (projectIds.length === 0) return;
  if (!hasDispatchCollection(db)) {
    await db.transaction((tx) => requestCanvasSyncForProjects(tx, projectIds));
    return;
  }
  const ids = [...new Set(projectIds)];
  const projectTasks = db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.projectId, ids));
  const attached = db
    .select({ documentId: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(
        inArray(taskAttachments.taskId, projectTasks),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    );
  const rows = await db
    .selectDistinct({ documentId: documents.id, projectId: documents.projectId })
    .from(documents)
    .innerJoin(
      documentBindings,
      and(
        eq(documentBindings.documentId, documents.id),
        eq(documentBindings.projectId, documents.projectId),
        eq(documentBindings.origin, "owned"),
        ne(documentBindings.state, "removed"),
      ),
    )
    .where(
      or(
        inArray(documents.projectId, ids),
        inArray(documents.taskId, projectTasks),
        inArray(documents.sourceTaskId, projectTasks),
        inArray(documents.id, attached),
      ),
    );
  if (rows.length === 0) return;
  await db
    .insert(canvasSyncRequests)
    .values(
      rows.map((row) => ({ documentId: row.documentId, projectId: row.projectId, access: true })),
    );
  await armCanvasSyncDrain(
    db,
    rows.map((row) => row.documentId),
  );
}

/**
 * `requestCanvasSyncForProjects` for every project bound to the account
 * integration, for a write that disables, enables or narrows the installation.
 */
export async function requestCanvasSyncForAccountIntegration(
  db: SyncDb,
  accountIntegrationId: string,
): Promise<void> {
  const rows = await db
    .selectDistinct({ projectId: projectIntegrations.projectId })
    .from(projectIntegrations)
    .where(eq(projectIntegrations.accountIntegrationId, accountIntegrationId));
  await requestCanvasSyncForProjects(
    db,
    rows.map((row) => row.projectId),
  );
}

/** Identity changes recheck Canvases attached to the account member's live core DM channels. */
export async function requestCanvasSyncForDmOwner(
  db: SyncDb,
  input: Readonly<{ accountId: string; userId: string }>,
): Promise<void> {
  const channels = await db
    .selectDistinct({ taskId: taskChannels.taskId })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        eq(taskChannels.provider, "slack"),
        eq(taskChannels.kind, "dm"),
        eq(taskChannels.ownerUserId, input.userId),
        ne(taskChannels.status, "closed"),
      ),
    );
  await requestCanvasSyncForTasks(
    db,
    channels.map((channel) => channel.taskId),
  );
}

/** A replacement generation reuses the consumed selection through the normal frozen-demand drain. */
export async function requestCanvasPublicationRebind(db: SyncDb, bindingId: string): Promise<void> {
  const associations = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      and(
        eq(slackCanvasPublicationDocuments.bindingId, bindingId),
        isNull(slackCanvasPublicationDocuments.refusalCode),
      ),
    );
  const requests = associations.flatMap((association) =>
    association.appliedRevisionId
      ? [
          {
            projectId: association.documentProjectId,
            documentId: association.documentId,
            hostTaskId: association.hostTaskId,
            reason: "publish" as const,
            publicationRequestId: association.requestId,
            publicationRevisionId: association.appliedRevisionId,
            access: true,
          },
        ]
      : [],
  );
  if (!requests.length) return;
  await db.insert(canvasSyncRequests).values(requests);
  await armCanvasSyncDrain(
    db,
    requests.map((row) => row.documentId),
  );
}
