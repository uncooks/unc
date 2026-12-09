"use client";

import { useState } from "react";
import { QuickCreateForm, type QuickCreateSeed } from "@/components/quick-create-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  formatDocumentCommentsBrief,
  type DocumentRegionComment,
} from "@/lib/document-comments-brief";

/**
 * Create a task from comments on a document revision: the quick-create form,
 * opened on a brief that quotes each commented region, with the caret on an
 * empty line above them and the exact revision attached to the task.
 */
export function CreateTaskFromCommentsDialog({
  open,
  onOpenChange,
  projectId,
  documentTitle,
  revisionRef,
  comments,
  onCreated,
  trackSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  documentTitle: string;
  /** Exact document-revision ref the comments were made on, including the version. */
  revisionRef: string;
  comments: readonly DocumentRegionComment[];
  onCreated: () => void;
  /** Settles the uploads the comments cite with the brief the create sends. */
  trackSubmit?: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="document-comments-task-dialog">
        <DialogHeader>
          <DialogTitle>Create task from comments</DialogTitle>
          <DialogDescription>
            The document is attached to the task at this revision.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <SeededQuickCreate
            projectId={projectId}
            documentTitle={documentTitle}
            revisionRef={revisionRef}
            comments={comments}
            onCreated={onCreated}
            trackSubmit={trackSubmit}
            onClose={() => {
              onOpenChange(false);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Mounted per opening, so the seed is computed once and the form owns the brief. */
function SeededQuickCreate({
  projectId,
  documentTitle,
  revisionRef,
  comments,
  onCreated,
  onClose,
  trackSubmit,
}: {
  projectId: string;
  documentTitle: string;
  revisionRef: string;
  comments: readonly DocumentRegionComment[];
  onCreated: () => void;
  onClose: () => void;
  trackSubmit?: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
}) {
  const [seed] = useState<QuickCreateSeed>(() => ({
    brief: formatDocumentCommentsBrief({ title: documentTitle, ref: revisionRef, comments }),
    documentRefs: [revisionRef],
    caretAtStart: true,
  }));
  return (
    <div className="flex flex-col gap-2.5">
      <QuickCreateForm
        projectId={projectId}
        open
        seed={seed}
        onCreated={onCreated}
        onClose={onClose}
        trackSubmit={trackSubmit}
      />
    </div>
  );
}
