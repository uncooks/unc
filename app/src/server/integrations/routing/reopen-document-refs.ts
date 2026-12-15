import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { and, asc, eq, inArray } from "drizzle-orm";
import { documents, taskAttachments } from "@/server/db/schema";
import { documentTaskKeysHeld } from "@/server/engine/documents";
import type { ReopenParticipant } from "@/server/engine/reopen-participants";
import type { Tx } from "@/server/task-state/tx";
import { authorizedMemberText } from "./eligibility";
import {
  attachRoutingHumanDocumentRefs,
  lockRoutingHumanTaskRefOwners,
  lockRoutingHumanTaskRefResources,
  preparedRoutingHumanDocuments,
  type RoutingHumanDocumentRefs,
} from "./human-document-refs";
import type { InboxDelivery, InboxOccurrence } from "./registry";
import { RoutingRetry } from "./settlement";

interface Prepared {
  ids: string[];
  keys: ReadonlySet<string>;
}

/** Owns only transaction-local preparation; a retry cannot publish another attempt's grants. */
export function createReopenDocumentRefs(input: {
  inbox: InboxOccurrence;
  delivery: InboxDelivery;
  taskId: string;
  userId: () => string | undefined;
  fence: (tx: Tx) => Promise<readonly string[]>;
}) {
  const attempts = new WeakMap<Tx, Prepared | null>();
  const pinned = new WeakMap<Tx, RoutingHumanDocumentRefs>();
  let latest: RoutingHumanDocumentRefs | undefined;
  const activeIds = async (tx: Tx) =>
    (
      await tx
        .select({ id: taskAttachments.documentId })
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, input.taskId),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        )
    ).flatMap((row) => (row.id === null ? [] : [row.id]));
  const participant: ReopenParticipant = {
    key: "document-key-rows",
    prelock: async (tx) => {
      latest = undefined;
      const userId = input.userId();
      if (!userId || !authorizedMemberText(input.inbox, userId)) {
        attempts.set(tx, null);
        return;
      }
      const refs = preparedRoutingHumanDocuments(
        tx,
        input.inbox,
        input.delivery,
        input.taskId,
        userId,
      );
      const ids = [
        ...new Set([
          ...(refs?.documents ?? []).map((doc) => doc.documentId),
          ...(await activeIds(tx)),
        ]),
      ].sort();
      const rows = ids.length
        ? await tx.select().from(documents).where(inArray(documents.id, ids))
        : [];
      // Lock the canonical task in the same parent-first union as the document owners.
      // Human grants carry a user FK; their facts carry agentId=null. Creator agents
      // belong only to the read-locked document, not to any row this grant writes.
      const keys = new Set([
        input.taskId,
        ...rows.flatMap((row) =>
          [row.taskId, row.sourceTaskId].filter((id): id is string => id !== null),
        ),
      ]);
      await lockRoutingHumanTaskRefOwners(tx, [...keys]);
      attempts.set(tx, { ids, keys });
    },
    applyPinned: async (tx) => {
      if (!attempts.has(tx)) throw new RoutingRetry("reopen_resources_unprepared");
      const sourceChannelIds = await input.fence(tx);
      const prepared = attempts.get(tx);
      if (prepared) {
        if ((await activeIds(tx)).some((id) => !prepared.ids.includes(id)))
          throw new RoutingRetry("reopen_resources_changed");
        // Cover existing advances and new grants in one order, before any pending notice.
        await lockRoutingHumanTaskRefResources(tx, prepared.ids);
        const rows = prepared.ids.length
          ? await tx
              .select()
              .from(documents)
              .where(inArray(documents.id, prepared.ids))
              .orderBy(asc(documents.projectId), asc(documents.id))
              .for("update")
          : [];
        if (rows.some((row) => !documentTaskKeysHeld(prepared.keys, row)))
          throw new RoutingRetry("reopen_resources_changed");
      }
      latest = await attachRoutingHumanDocumentRefs(tx, {
        inbox: input.inbox,
        delivery: input.delivery,
        mode: "message",
        sourceChannelIds,
        taskId: input.taskId,
        userId: input.userId(),
        deferNotices: true,
      });
      pinned.set(tx, latest);
    },
  };
  return {
    participant,
    pinned(tx: Tx) {
      const value = pinned.get(tx);
      if (!value) throw new RoutingRetry("reopen_resources_unprepared");
      return value;
    },
    committed: () => latest?.attachments,
  };
}
