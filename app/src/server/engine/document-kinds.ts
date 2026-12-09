import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";

import { RESERVED_DOCUMENT_KIND_NAMES } from "@/lib/document-markdown";
import { docKindFoldKey } from "@/lib/sidebar-fold-keys";
import type { AppDb } from "@/server/db/client";
import { documentKinds, documents, userSidebarFolds } from "@/server/db/schema";
import { ProjectConfigError } from "@/server/engine/project-config-error";

/**
 * Per-project document kind vocabulary (`document_kinds`). Shared by the
 * `document` tRPC router and the manager MCP tools; callers publish
 * `documentChanged` after commit.
 *
 * Reserved kinds are never created or deleted here, but their descriptions are
 * editable. Kinds are not renameable: `documents.kind` stores the name, and
 * agents address kinds by name too, so a rename would rewrite the vocabulary
 * every existing document was filed under — through a foreign-key cascade that
 * touches up to `DOCUMENT_LIMITS.documentsPerProject` rows in one mutation,
 * writes no changelog row for any of them, and leaves every open editor holding
 * a name its next save would be refused for.
 */

export type DocumentKindRow = typeof documentKinds.$inferSelect;

function notFound(): ProjectConfigError {
  return new ProjectConfigError("not_found", "Kind not found");
}

/** Refuses a reserved name; checked before any access gate, as it is wrong for every caller. */
export function assertCreatableDocumentKind(name: string): void {
  if (RESERVED_DOCUMENT_KIND_NAMES.has(name)) {
    throw new ProjectConfigError(
      "invalid",
      `'${name}' is a reserved kind, created automatically with every project.`,
    );
  }
}

export async function findDocumentKindByName(
  db: AppDb,
  projectId: string,
  name: string,
): Promise<DocumentKindRow> {
  const [row] = await db
    .select()
    .from(documentKinds)
    .where(and(eq(documentKinds.projectId, projectId), eq(documentKinds.name, name)))
    .limit(1);
  if (!row) throw new ProjectConfigError("not_found", `Kind "${name}" not found`);
  return row;
}

async function findDocumentKind(
  db: AppDb,
  projectId: string,
  id: string,
): Promise<DocumentKindRow> {
  const [row] = await db.select().from(documentKinds).where(eq(documentKinds.id, id)).limit(1);
  if (row?.projectId !== projectId) throw notFound();
  return row;
}

export async function createDocumentKind(
  db: AppDb,
  projectId: string,
  fields: { name: string; description: string },
): Promise<DocumentKindRow> {
  assertCreatableDocumentKind(fields.name);
  const id = ulid();
  try {
    // A savepoint, so the duplicate-name refusal leaves a caller's outer
    // transaction usable.
    await db.transaction(async (tx) => {
      await tx.insert(documentKinds).values({
        id,
        projectId,
        name: fields.name,
        description: fields.description,
      });
    });
  } catch {
    // `document_kinds_project_name_uidx`.
    throw new ProjectConfigError(
      "conflict",
      `A kind named "${fields.name}" already exists in this project.`,
    );
  }
  return findDocumentKind(db, projectId, id);
}

/** Description only; reserved kinds included. */
export async function updateDocumentKind(
  db: AppDb,
  projectId: string,
  id: string,
  description: string,
): Promise<DocumentKindRow> {
  await findDocumentKind(db, projectId, id);
  await db.update(documentKinds).set({ description }).where(eq(documentKinds.id, id));
  return findDocumentKind(db, projectId, id);
}

/**
 * Refuses reserved kinds and kinds documents still use. The usage check runs
 * first; `documents_project_kind_fkey` (ON DELETE RESTRICT) still guards a
 * document filed concurrently.
 */
export async function deleteDocumentKind(db: AppDb, projectId: string, id: string): Promise<void> {
  const kind = await findDocumentKind(db, projectId, id);
  if (RESERVED_DOCUMENT_KIND_NAMES.has(kind.name)) {
    throw new ProjectConfigError(
      "invalid",
      `'${kind.name}' is a reserved kind and cannot be deleted.`,
    );
  }
  const inUse = new ProjectConfigError(
    "conflict",
    "Cannot delete kind — documents still reference it. Reassign those documents first.",
  );
  const [used] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.projectId, projectId), eq(documents.kind, kind.name)))
    .limit(1);
  if (used) throw inUse;
  try {
    await db.transaction(async (tx) => {
      await tx.delete(documentKinds).where(eq(documentKinds.id, id));
    });
  } catch {
    throw inUse;
  }
  // Fold keys name kinds without a foreign key, so their folds go here.
  await db
    .delete(userSidebarFolds)
    .where(
      and(
        eq(userSidebarFolds.projectId, projectId),
        eq(userSidebarFolds.groupKey, docKindFoldKey(kind.name)),
      ),
    );
}
