import { type TaskDocumentAttachmentRole, type TaskDocumentAgentAccess } from "@/server/db/schema";
import { sqlProfileFixture } from "./sql-profile/context";
import { eq, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { documents, projects, taskAttachments } from "@/server/db/schema";

type DocumentInsert = Omit<typeof documents.$inferInsert, "body"> & {
  id: string;
  projectId: string;
  seq: number;
  body: string | SQL;
};

/** Insert live document fixtures. */
export const insertDocumentFixtures = sqlProfileFixture(
  "insertDocumentFixtures",
  insertDocumentFixturesImpl,
);

async function insertDocumentFixturesImpl(
  db: AppDb,
  input: DocumentInsert | readonly DocumentInsert[],
) {
  const rows = (Array.isArray(input) ? input : [input]) as readonly DocumentInsert[];
  return db
    .insert(documents)
    .values(
      rows.map((row) => ({
        ...row,
        currentRevisionId: row.currentRevisionId ?? `revision-fixture-${row.id}`,
        kind: row.kind ?? "general",
        version: row.version ?? 1,
      })),
    )
    .returning();
}

type AttachmentInsert = Pick<
  typeof taskAttachments.$inferInsert,
  | "id"
  | "taskId"
  | "grantedByUserId"
  | "grantedByAgentId"
  | "revokedAt"
  | "revokedByUserId"
  | "revokedByAgentId"
  | "createdAt"
  | "updatedAt"
  | "setup"
  | "independent"
> & {
  projectId: string;
  documentId: string;
  consumedRevisionId: string;
  firstConsumedRevisionId?: string;
  role: TaskDocumentAttachmentRole;
  agentAccess?: TaskDocumentAgentAccess;
};

/** Attachment fixtures default the first consumed revision to the consumed one. */
export const insertTaskDocumentAttachmentFixture = sqlProfileFixture(
  "insertTaskDocumentAttachmentFixture",
  insertTaskDocumentAttachmentFixtureImpl,
);

async function insertTaskDocumentAttachmentFixtureImpl(db: AppDb, input: AttachmentInsert) {
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1);
  const [document] = await db
    .select({ projectId: documents.projectId })
    .from(documents)
    .where(eq(documents.id, input.documentId))
    .limit(1);
  if (!project || !document) throw new Error("attachment fixture owner not found");
  const { projectId, setup = false, independent = !setup, ...attachment } = input;
  return db
    .insert(taskAttachments)
    .values({
      ...attachment,
      kind: "document",
      setup,
      independent,
      agentAccess: attachment.agentAccess ?? "read",
      firstConsumedRevisionId: attachment.firstConsumedRevisionId ?? attachment.consumedRevisionId,
      accountId: project.accountId,
      sourceProjectId: document.projectId,
      taskProjectId: projectId,
    })
    .returning();
}

/**
 * Document tools a non-manager task reaches only through the `doc` CLI
 * (`x-unc-client: doc`); see the document gate in `registerMcpTools`.
 */
export const DOC_CLIENT_TOOLS: ReadonlySet<string> = new Set([
  "list_documents",
  "list_document_kinds",
  "diff_document",
  "create_document",
  "update_document",
]);

/** The `doc` CLI header for a document tool call, empty for any other tool. */
export function docClientHeaders(toolName: string | undefined): Record<string, string> {
  return toolName !== undefined && DOC_CLIENT_TOOLS.has(toolName) ? { "x-unc-client": "doc" } : {};
}
