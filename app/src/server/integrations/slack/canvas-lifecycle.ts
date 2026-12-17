import { isDeepStrictEqual } from "node:util";
import { snapshotSlackCanvasChannel } from "./canvas-authority";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  canvasSyncRequests,
  documents,
  projects,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
  taskChannels,
  taskAttachments,
  tasks,
} from "@/server/db/schema";
import type { SyncDb } from "@/server/integrations/provider-sync-storage";
import type { TaskChannelLifecycleNotification } from "@/server/integrations/routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { armCanvasSyncDrain } from "./due-work/arm";
import { requestCanvasSyncForTasks } from "./canvas-sync-requests";

interface DocumentKey {
  documentId: string;
  projectId: string;
}

/** Append exact cleanup demand even when a retained lineage has no live binding or owner. */
export async function appendCanvasAccessDemand(
  tx: Tx,
  keys: readonly DocumentKey[],
): Promise<void> {
  const distinct = [
    ...new Map(keys.map((key) => [JSON.stringify([key.projectId, key.documentId]), key])).values(),
  ];
  if (!distinct.length) return;
  await tx.insert(canvasSyncRequests).values(distinct.map((key) => ({ ...key, access: true })));
  await armCanvasSyncDrain(
    tx,
    distinct.map((key) => key.documentId),
  );
}

/** Late lifecycle hook: read-only key discovery followed by append-only demand. */
export async function onSlackCanvasChannelLifecycle(
  tx: Tx,
  input: TaskChannelLifecycleNotification,
): Promise<void> {
  if (
    input.reason !== "confinement" &&
    input.before &&
    isDeepStrictEqual(
      snapshotSlackCanvasChannel(input.before),
      snapshotSlackCanvasChannel(input.after),
    )
  )
    return;
  await requestCanvasSyncForTasks(tx, [input.taskId]);
  const rows = await tx
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      or(
        eq(slackCanvasPublicationDocuments.hostTaskId, input.taskId),
        eq(slackCanvasPublicationDocuments.documentOwnerTaskId, input.taskId),
        sql`${slackCanvasPublicationDocuments.destination}->>'id' = ${input.after.id}`,
      ),
    );
  await appendCanvasAccessDemand(
    tx,
    rows.map((row) => ({ documentId: row.documentId, projectId: row.documentProjectId })),
  );
}

export interface SlackCanvasMembershipWithdrawal {
  taskIds: string[];
  channelIds: string[];
  documentKeys: DocumentKey[];
  /** Complete authority identities, compared again after the canonical member UPDATE fence. */
  authorityKeys: string[];
}

/** Unlocked discovery, reused verbatim before Canvas prelocks and after member UPDATE. */
export async function discoverSlackCanvasMembershipWithdrawal(
  db: SyncDb,
  input: { accountId: string; userId: string },
): Promise<SlackCanvasMembershipWithdrawal> {
  const channels = await db
    .select({ channel: taskChannels })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        eq(taskChannels.provider, "slack"),
        eq(taskChannels.ownerUserId, input.userId),
        or(
          eq(taskChannels.privacy, "private"),
          eq(taskChannels.side, true),
          eq(taskChannels.kind, "dm"),
        ),
      ),
    );
  const associations = await db
    .select({ association: slackCanvasPublicationDocuments, request: slackCanvasPublishRequests })
    .from(slackCanvasPublicationDocuments)
    .leftJoin(
      slackCanvasPublishRequests,
      eq(slackCanvasPublishRequests.id, slackCanvasPublicationDocuments.requestId),
    )
    .where(
      and(
        eq(slackCanvasPublicationDocuments.accountId, input.accountId),
        or(
          eq(slackCanvasPublicationDocuments.actorUserId, input.userId),
          eq(slackCanvasPublishRequests.actorUserId, input.userId),
          sql`${slackCanvasPublicationDocuments.destination}->>'ownerUserId' = ${input.userId}`,
        ),
      ),
    );
  // Missing requests do not erase retained remote-cleanup provenance.
  const retained = associations.filter(({ request }) => request?.consumedAt !== null);
  const taskIds = new Set<string>();
  const authorityKeys = new Set<string>();
  const documentKeys = new Map<string, DocumentKey>();
  const addDocument = (documentId: string, projectId: string) =>
    documentKeys.set(JSON.stringify([projectId, documentId]), { documentId, projectId });
  for (const { channel } of channels) {
    taskIds.add(channel.taskId);
    authorityKeys.add(`channel:${channel.id}:${channel.taskId}`);
  }
  for (const { association: row } of retained) {
    for (const id of [row.hostTaskId, row.documentOwnerTaskId, row.destination.taskId]) {
      if (id) taskIds.add(id);
    }
    addDocument(row.documentId, row.documentProjectId);
    authorityKeys.add(
      JSON.stringify([
        "association",
        row.id,
        row.requestId,
        row.documentId,
        row.documentProjectId,
        row.lineageId,
        row.hostTaskId,
        row.documentOwnerTaskId,
        row.destination,
        row.installation,
        row.principal,
        row.bindingId,
        row.bindingGeneration,
      ]),
    );
  }
  const ids = [...taskIds];
  const attached = db
    .select({ documentId: taskAttachments.documentId })
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.kind, "document"),
        eq(taskAttachments.accountId, input.accountId),
        ids.length ? inArray(taskAttachments.taskId, ids) : sql`false`,
      ),
    );
  const knownDocumentIds = [
    ...new Set([...[...documentKeys.values()].map((key) => key.documentId)]),
  ];
  const currentDocuments = await db
    .select({ document: documents })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        or(
          ids.length ? inArray(documents.taskId, ids) : sql`false`,
          ids.length ? inArray(documents.sourceTaskId, ids) : sql`false`,
          inArray(documents.id, attached),
          knownDocumentIds.length ? inArray(documents.id, knownDocumentIds) : sql`false`,
        ),
      ),
    );
  for (const { document } of currentDocuments) {
    if (document.taskId) taskIds.add(document.taskId);
    if (document.sourceTaskId) taskIds.add(document.sourceTaskId);
    addDocument(document.id, document.projectId);
    authorityKeys.add(
      JSON.stringify([
        "document",
        document.projectId,
        document.id,
        document.taskId,
        document.sourceTaskId,
      ]),
    );
  }
  return {
    taskIds: [...taskIds].sort(),
    channelIds: channels.map(({ channel }) => channel.id).sort(),
    documentKeys: [...documentKeys.values()],
    authorityKeys: [...authorityKeys].sort(),
  };
}
