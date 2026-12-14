import { documentSyncDrains } from "@/server/db/schema";
import { mergeDueDemandSql } from "@/server/scheduler/due-work";
import { sql, type SQL } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dbNow } from "@/server/db/sql-clock";

export interface DocumentSyncDemand {
  documentId: string;
  dueAt: SQL;
  replaceDue: boolean;
}
export interface DocumentSyncCollection {
  demands: Map<string, DocumentSyncDemand>;
  sealed: boolean;
}
interface Registry {
  collections: WeakMap<object, DocumentSyncCollection>;
}
const globalRegistry = globalThis as typeof globalThis & { __unc_documentSyncRegistry?: Registry };
const { collections } = (globalRegistry.__unc_documentSyncRegistry ??= {
  collections: new WeakMap<object, DocumentSyncCollection>(),
});

export function attachDocumentSyncCollection(
  tx: AppDbOrTx,
  collection: DocumentSyncCollection,
): void {
  collections.set(tx, collection);
}
export function detachDocumentSyncCollection(tx: AppDbOrTx): void {
  collections.delete(tx);
}

export async function writeDocumentSyncDemand(
  tx: AppDbOrTx,
  ids: readonly string[],
  dueAt: SQL = dbNow(),
  replaceDue = false,
): Promise<void> {
  if (ids.length === 0) return;
  const collection = collections.get(tx);
  const demands = [...new Set(ids)].map((documentId) => ({ documentId, dueAt, replaceDue }));
  if (!collection) {
    await writeBatch(tx, demands);
    return;
  }
  if (collection.sealed) throw new Error("Document sync requested after final drain lock");
  for (const demand of demands) {
    const previous = collection.demands.get(demand.documentId);
    collection.demands.set(
      demand.documentId,
      previous && !replaceDue
        ? {
            ...previous,
            dueAt: sql`least(${previous.dueAt}, ${demand.dueAt})`,
          }
        : demand,
    );
  }
}

/** Flush all document demand before taking final work-row or runtime lease locks. */
export async function flushDocumentSyncDrains(
  tx: AppDbOrTx,
  lockDocumentIds: readonly string[] = [],
): Promise<void> {
  const collection = collections.get(tx);
  if (!collection) throw new Error("Document sync flush requires a collecting transaction");
  if (collection.sealed) {
    for (const id of lockDocumentIds) {
      if (!collection.demands.has(id)) throw new Error("Drain lease row omitted from final batch");
    }
    return;
  }
  for (const documentId of lockDocumentIds) {
    if (!collection.demands.has(documentId))
      collection.demands.set(documentId, {
        documentId,
        dueAt: sql`NULL::timestamptz`,
        replaceDue: false,
      });
  }
  collection.sealed = true;
  await writeBatch(tx, [...collection.demands.values()]);
}

async function writeBatch(tx: AppDbOrTx, demands: readonly DocumentSyncDemand[]): Promise<void> {
  if (demands.length === 0) return;
  const rows = [...demands].sort((a, b) => a.documentId.localeCompare(b.documentId));
  const replace = sql`(SELECT d.replace_due FROM demand d WHERE d.document_id = document_sync_drains.document_id)`;
  const next = sql`CASE WHEN ${replace} AND excluded.due_at IS NULL THEN NULL::timestamptz
    ELSE ${mergeDueDemandSql(sql`CASE WHEN ${replace} THEN NULL::timestamptz ELSE document_sync_drains.due_at END`, sql`excluded.due_at`, documentSyncDrains.retryNotBefore, documentSyncDrains.retryGaveUpAt)} END`;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- This table contains only scheduler metadata and deliberately has no document foreign key.
  await tx.execute(sql`
    WITH demand(document_id, due_at, replace_due) AS (VALUES ${sql.join(
      rows.map((r) => sql`(${r.documentId}::text, ${r.dueAt}, ${r.replaceDue}::boolean)`),
      sql`, `,
    )})
    INSERT INTO document_sync_drains (document_id, due_at)
    SELECT document_id, due_at FROM demand ORDER BY document_id
    ON CONFLICT (document_id) DO UPDATE SET due_at = ${next}
    WHERE document_sync_drains.due_at IS DISTINCT FROM ${next}
  `);
}
