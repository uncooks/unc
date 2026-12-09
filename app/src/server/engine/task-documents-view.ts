import type { AppDb } from "@/server/db/client";
import { listTaskDocumentAttachments } from "@/server/engine/document-attachments";
import {
  loadTaskDocumentSidebarItems,
  TASK_DOCUMENT_SIDEBAR_LIMIT,
} from "@/server/engine/task-document-sidebar";

export async function resolveTaskDocuments(
  db: AppDb,
  input: {
    userId: string;
    projectId: string;
    taskId: string;
    limit?: number;
    includeRevoked?: boolean;
  },
) {
  const documentSidebar = await resolveTaskDocumentSidebar(db, input);
  if (documentSidebar === null) return null;
  const attachments = await listTaskDocumentAttachments(db, {
    userId: input.userId,
    taskId: input.taskId,
    includeRevoked: input.includeRevoked,
  });
  return { documentSidebar, attachments };
}

export function resolveTaskDocumentSidebar(
  db: AppDb,
  input: { userId: string; projectId: string; taskId: string; limit?: number },
) {
  return loadTaskDocumentSidebarItems(db, {
    ...input,
    limit: input.limit ?? TASK_DOCUMENT_SIDEBAR_LIMIT,
  });
}
