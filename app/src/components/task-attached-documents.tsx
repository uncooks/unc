"use client";

import { FileText } from "lucide-react";

import { DocumentLink } from "@/components/document-link";
import { trpc } from "@/components/providers";
import { SkeletonRows } from "@/components/ui/skeleton";

/** Read-only attachment projection shared by every task detail drawer. */
export function TaskAttachedDocuments({
  taskId,
  projectId,
}: {
  taskId: string;
  projectId: string;
}) {
  const documents = trpc.task.documentsSlice.useQuery({ taskId, projectId });

  if (documents.isPending) {
    return (
      <section data-testid="task-attached-documents-loading">
        <h3 className="mb-1 text-xs font-medium uppercase tracking-wider text-t3/70">
          Attached documents
        </h3>
        <SkeletonRows widths={[66, 50]} lead="square" className="gap-1" rowClassName="h-8 px-1.5" />
      </section>
    );
  }

  if (documents.isError) {
    return (
      <section data-testid="task-attached-documents-error">
        <h3 className="mb-1 text-xs font-medium uppercase tracking-wider text-t3/70">
          Attached documents
        </h3>
        <p role="alert" className="text-xs text-destructive">
          Attached documents could not be loaded.
        </p>
      </section>
    );
  }

  const attachments = documents.data.attachments;
  if (attachments.length === 0) return null;

  return (
    <section data-testid="task-attached-documents">
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wider text-t3/70">
        Attached documents
      </h3>
      <p className="mb-2 text-xs leading-relaxed text-t3">
        References provide context. Dependencies are required inputs. Each link opens the exact
        revision this task consumed.
      </p>
      <div className="flex flex-col gap-1">
        {attachments.map((attachment) => (
          <DocumentLink
            key={attachment.id}
            target={{
              projectId: attachment.documentProjectId,
              documentId: attachment.documentId,
              revisionId: attachment.consumedRevisionId,
              ...(attachment.documentProjectId === attachment.taskProjectId
                ? { actingTaskId: taskId }
                : {}),
            }}
            className="flex min-w-0 items-start gap-2 rounded px-1.5 py-1 text-left hover:bg-bubble"
            title={`${attachment.title} · ${attachment.revisionRef}`}
          >
            <FileText className="mt-0.5 size-3.5 shrink-0 text-t3" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs text-t1">{attachment.title}</span>
              <span className="block truncate font-mono text-[10px] text-t3">
                {attachment.revisionRef}
              </span>
            </span>
            <span
              className="chip shrink-0 text-[10px]"
              title={
                attachment.role === "dependency"
                  ? "Dependency · required input"
                  : "Reference · context"
              }
            >
              {attachment.role === "dependency" ? "Dependency" : "Reference"}
            </span>
          </DocumentLink>
        ))}
      </div>
    </section>
  );
}
