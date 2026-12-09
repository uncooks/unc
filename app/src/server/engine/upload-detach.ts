import { deleteUploadsWithLegacyRegistration } from "@/server/storage/legacy-registration";
import { and, eq, exists, inArray, isNotNull, isNull, notExists, or, type SQL } from "drizzle-orm";

import { extractUploadIds } from "@/lib/upload-refs";
import type { AppDb } from "@/server/db/client";
import { integrationDeliveryAttachments, uploads } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Provider files retain their upload bytes until their owning delivery is removed. */
function durableUploadReferences(db: Tx | AppDb) {
  return [
    db
      .select({ id: integrationDeliveryAttachments.id })
      .from(integrationDeliveryAttachments)
      .where(eq(integrationDeliveryAttachments.attachmentId, uploads.id)),
  ];
}

/** Conditions on `uploads` that hold while no durable reference exists. */
export function noDurableUploadReference(db: Tx | AppDb): SQL[] {
  return durableUploadReferences(db).map((query) => notExists(query));
}

export interface ReconcileSetupTaskUploadsInput {
  projectId: string;
  taskId: string;
  /** Saved `brief + content` before this edit. */
  previousMarkdown: string;
  /** Saved `brief + content` after this edit. */
  nextMarkdown: string;
  /** Uploads the setup editors created, reported by the client. */
  ownedUploadIds?: readonly string[];
}

/**
 * Setup-phase brief/content saves own their uploads' visibility.
 *
 * Restore: every upload of this task referenced in the next text is visible.
 * Detach: uploads referenced in the previous text or created by the setup
 * editors, and absent from the next text, get `detached_at`. Provider-owned
 * uploads stay.
 * Returns whether any row changed.
 */
export async function reconcileSetupTaskUploadsInTransaction(
  tx: Tx,
  input: ReconcileSetupTaskUploadsInput,
): Promise<boolean> {
  const next = new Set(extractUploadIds(input.nextMarkdown));
  const candidates = new Set([
    ...extractUploadIds(input.previousMarkdown),
    ...(input.ownedUploadIds ?? []).map((id) => id.toLowerCase()),
  ]);
  const detach = [...candidates].filter((id) => !next.has(id));
  let changed = false;

  if (next.size > 0) {
    const restored = await tx
      .update(uploads)
      .set({ detachedAt: null })
      .where(
        and(
          eq(uploads.projectId, input.projectId),
          eq(uploads.taskId, input.taskId),
          inArray(uploads.id, [...next]),
          isNotNull(uploads.detachedAt),
        ),
      )
      .returning({ id: uploads.id });
    changed ||= restored.length > 0;
  }

  if (detach.length > 0) {
    const detached = await tx
      .update(uploads)
      .set({ detachedAt: new Date() })
      .where(
        and(
          eq(uploads.projectId, input.projectId),
          eq(uploads.taskId, input.taskId),
          inArray(uploads.id, detach),
          isNull(uploads.detachedAt),
          ...noDurableUploadReference(tx),
        ),
      )
      .returning({ id: uploads.id });
    changed ||= detached.length > 0;
  }
  return changed;
}

/**
 * Delete uploads a setup save left detached. Runs once the task left setup,
 * when no brief/content edit can reference them again. An upload that gained
 * a provider owner or a document citation after detaching gets its
 * `detached_at` cleared and stays.
 *
 * Row deletion keeps blob ownership available for the storage maintenance job.
 */
export async function purgeDetachedTaskUploads(db: AppDb, taskId: string): Promise<void> {
  await db
    .update(uploads)
    .set({ detachedAt: null })
    .where(
      and(
        eq(uploads.taskId, taskId),
        isNotNull(uploads.detachedAt),
        or(...durableUploadReferences(db).map((query) => exists(query))),
      ),
    );
  await db.transaction((tx) =>
    deleteUploadsWithLegacyRegistration(
      tx,
      and(
        eq(uploads.taskId, taskId),
        isNotNull(uploads.detachedAt),
        ...noDurableUploadReference(tx),
      ),
    ),
  );
}
