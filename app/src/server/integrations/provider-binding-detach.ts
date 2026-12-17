import { observationAttachmentPinsBindingSql } from "@/server/db/task-attachment-rows";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  documentBindings,
  documentBindingWork,
  documents,
  slackCanvasBindingState,
  type DocumentBindingWorkKind,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/**
 * Binding pinning, work marks and document detach. Document deletion paths
 * import this module, so it depends on the schema only.
 */

type SyncDb = AppDb | Tx;

// ---------------------------------------------------------------------------
// Desired revision

/**
 * Point `desired_document_revision_id` of the document's attached, non-removed
 * owned bindings at the document's current revision. A detached binding has
 * no document and keeps NULL.
 *
 * With `skipLocked`, a binding row another transaction holds is left alone.
 * Document writers use it: they hold the document row lock, and the deletion
 * paths lock bindings before documents. A binding skipped because a deletion
 * detaches it ends NULL anyway; one skipped for a sweep write catches up on
 * the next mark.
 */
export async function syncDesiredDocumentRevision(
  db: SyncDb,
  input: Readonly<{ projectId: string; documentId: string; skipLocked?: boolean }>,
): Promise<void> {
  const lock = input.skipLocked === true ? sql`FOR UPDATE SKIP LOCKED` : sql`FOR UPDATE`;
  await db.execute(sql`
    UPDATE ${documentBindings}
    SET desired_document_revision_id = doc.current_revision_id, updated_at = ${new Date()}
    FROM ${documents} doc
    WHERE doc.id = ${documentBindings.documentId}
      AND doc.project_id = ${documentBindings.projectId}
      AND ${documentBindings.id} IN (
        SELECT b.id FROM ${documentBindings} b
        WHERE b.project_id = ${input.projectId}
          AND b.document_id = ${input.documentId}
          AND b.origin = 'owned'
          AND b.state <> 'removed'
        ${lock}
      )
      AND ${documentBindings.desiredDocumentRevisionId} IS DISTINCT FROM doc.current_revision_id
  `);
}

// ---------------------------------------------------------------------------
// Pinning

/** Slack conversion phases after which a binding pins its document. */
export const PINNING_CONVERSION_PHASES = ["grant_pending", "grant_unknown", "editable"] as const;

/**
 * A binding pins its document when it is imported, or when its Slack Canvas
 * conversion reached `grant_pending`, `grant_unknown` or `editable`. The
 * predicate reads `document_bindings` columns, so the caller's query must
 * have `document_bindings` in scope. Binding state is not part of it.
 */
export function documentBindingPinsDocumentSql(): SQL {
  return sql`(${documentBindings.origin} = 'imported' OR (
    SELECT true FROM ${slackCanvasBindingState}
    WHERE ${slackCanvasBindingState.bindingId} = ${documentBindings.id}
      AND ${slackCanvasBindingState.projectId} = ${documentBindings.projectId}
      AND ${slackCanvasBindingState.conversionPhase} IN ('grant_pending', 'grant_unknown', 'editable')
    LIMIT 1
  ) IS TRUE)`;
}

/** The same rule for one already-loaded binding. */
export function documentBindingPinsDocument(
  binding: Readonly<{
    origin: (typeof documentBindings.$inferSelect)["origin"];
    conversionPhase: string | null;
  }>,
): boolean {
  return (
    binding.origin === "imported" ||
    (PINNING_CONVERSION_PHASES as readonly string[]).includes(binding.conversionPhase ?? "")
  );
}

// ---------------------------------------------------------------------------
// Work marks

export function bindingWorkId(bindingId: string, workKind: DocumentBindingWorkKind): string {
  return `binding_work_${bindingId}_${workKind}`;
}

/**
 * Arm work for a binding. The upsert touches only `dirty_since` (kept when
 * set), `written_at`, `target_version` and `abandon` (sticky), so a mark never
 * shortens backoff, resets failures, or takes a lease.
 */
export async function markBindingWork(
  db: SyncDb,
  input: Readonly<{
    projectId: string;
    bindingId: string;
    workKind: DocumentBindingWorkKind;
    targetVersion: number | null;
    abandon?: boolean;
  }>,
): Promise<void> {
  const now = new Date();
  await db
    .insert(documentBindingWork)
    .values({
      id: bindingWorkId(input.bindingId, input.workKind),
      projectId: input.projectId,
      bindingId: input.bindingId,
      workKind: input.workKind,
      dirtySince: now,
      writtenAt: now,
      targetVersion: input.targetVersion,
      abandon: input.abandon === true,
    })
    .onConflictDoUpdate({
      target: [documentBindingWork.bindingId, documentBindingWork.workKind],
      set: {
        dirtySince: sql`COALESCE(${documentBindingWork.dirtySince}, excluded.dirty_since)`,
        writtenAt: sql`excluded.written_at`,
        targetVersion: sql`excluded.target_version`,
        abandon: sql`${documentBindingWork.abandon} OR excluded.abandon`,
        updatedAt: now,
      },
    });
}

// ---------------------------------------------------------------------------
// Detach

/**
 * Detach the owned bindings of a document that is being deleted, in the
 * deleting transaction. Callers take the canvas advisory lock first and call
 * this before locking or deleting the document row. Pinned bindings are left
 * attached and returned in `pinned`, which makes the document delete fail on
 * the RESTRICT foreign key. Each detached binding gets its `reconcile` work
 * armed at `targetVersion` with the caller's `abandon`.
 */
export async function detachDocumentBindings(
  tx: Tx,
  input: Readonly<{
    projectId: string;
    documentId: string;
    targetVersion: number;
    abandon?: boolean;
  }>,
): Promise<{ detached: string[]; pinned: string[] }> {
  const binds = and(
    eq(documentBindings.projectId, input.projectId),
    eq(documentBindings.documentId, input.documentId),
  );
  await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(binds)
    .orderBy(asc(documentBindings.id))
    .for("update");
  // The pin is read after the binding locks, in its own statement: a
  // conversion that committed `grant_pending` while this waited must count.
  const rows = await tx
    .select({
      id: documentBindings.id,
      origin: documentBindings.origin,
      pins: sql<boolean>`(${documentBindingPinsDocumentSql()} OR ${observationAttachmentPinsBindingSql(documentBindings.id)})`,
    })
    .from(documentBindings)
    .where(binds)
    .orderBy(asc(documentBindings.id));
  const pinned = rows.filter((row) => row.pins || row.origin !== "owned").map((row) => row.id);
  const detached = rows.filter((row) => !row.pins && row.origin === "owned").map((row) => row.id);
  if (detached.length === 0) return { detached, pinned };
  await tx
    .update(documentBindings)
    .set({
      documentId: null,
      desiredDocumentRevisionId: null,
      appliedDocumentRevisionId: null,
      nextPullAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(eq(documentBindings.projectId, input.projectId), inArray(documentBindings.id, detached)),
    );
  for (const bindingId of detached) {
    await markBindingWork(tx, {
      projectId: input.projectId,
      bindingId,
      workKind: "reconcile",
      targetVersion: input.targetVersion,
      ...(input.abandon === true ? { abandon: true } : {}),
    });
  }
  return { detached, pinned };
}
