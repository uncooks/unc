"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { ArrowUp } from "lucide-react";

import { ArrowUpToLine, MoreHorizontal, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput } from "@/components/prose-input";
import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDocumentView } from "@/contexts/document-view";
import { errorText } from "@/lib/error-text";

/**
 * Promote to Library and Delete, in the header beside Edit (or the Kind
 * select while editing) on the page and in the drawer alike. Attach/Detach stay in `DocumentMetaPanel` with the role and access
 * inputs they read.
 *
 * Renders nothing until the editor publishes its view (an unsaved document
 * never does) and nothing when no action applies.
 */
export function DocumentActionsMenu({ viewId }: { viewId: string }) {
  const view = useDocumentView(viewId);
  const utils = trpc.useUtils();
  const [menuOpen, setMenuOpen] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promotePending, setPromotePending] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteRationale, setDeleteRationale] = useState("");
  const [deleteError, setDeleteError] = useState<{
    documentId: string;
    message: string;
    stale: boolean;
  } | null>(null);
  // What this dialog has read since a stale refusal. It belongs to the delete
  // alone: the open draft keeps its text and the version it saves against.
  const [readVersion, setReadVersion] = useState<number | null>(null);
  const [reloadPending, setReloadPending] = useState(false);
  // Counts reloads and closings, so a read left behind by a closed dialog
  // neither blocks the next one nor ends its reload.
  const reloadRun = useRef(0);
  const deleteHost = useRef<HTMLDivElement>(null);
  // The button reads the editor live; the rationale state lags it by 200ms.
  const deleteComposer = useRef<MilkdownComposerHandle | null>(null);
  const projectId = view?.document.projectId ?? "";

  if (!view) return null;
  const { document, actingTaskId, nativeEditable } = view;
  const canPromote = nativeEditable && document.placement === "task";
  const canDelete = nativeEditable && document.placement === "library" && !document.released;
  if (!canPromote && !canDelete) return null;

  // `host` is the dialog the action was pressed in: closed since, it is another
  // element, leaving or gone.
  const deleteDialogStillOpen = (host: HTMLDivElement | null) =>
    host !== null &&
    host === deleteHost.current &&
    host.dataset.documentId === document.id &&
    actionSurfaceIsVisible(host);
  const showDeleteRefusal = (
    host: HTMLDivElement | null,
    refusal: { message: string; stale: boolean },
  ) => {
    if (deleteDialogStillOpen(host)) setDeleteError({ documentId: document.id, ...refusal });
    else toast.error(refusal.message);
  };

  // The rationale is optional, and the dialog closes only once the delete
  // lands, keeping the text when it is refused.
  const submitDelete = async (typed: string) => {
    const rationale = typed.trim();
    if (view.deletePending || reloadPending) return;
    const host = deleteHost.current;
    setDeleteError(null);
    const refusal = await view.deleteDocument(rationale, readVersion ?? undefined);
    if (refusal === null) {
      setDeleteOpen(false);
      setDeleteRationale("");
      setReadVersion(null);
    } else showDeleteRefusal(host, refusal);
  };

  // The dialog stays open on the version it read, so deleting that one is a
  // second, deliberate press.
  const reloadForDelete = async () => {
    const host = deleteHost.current;
    const run = ++reloadRun.current;
    setReloadPending(true);
    try {
      // Read outside the query cache: a failed read there replaces the page,
      // its draft and this dialog with the load error.
      const latest = await utils.client.document.get.query({ projectId, documentId: document.id });
      if (run !== reloadRun.current || !deleteDialogStillOpen(host)) return;
      setReadVersion(latest.version);
      setDeleteError(null);
      deleteComposer.current?.focus("end");
    } catch (error) {
      showDeleteRefusal(host, {
        message: errorText(error, "Could not reload the document"),
        stale: true,
      });
    } finally {
      if (run === reloadRun.current) setReloadPending(false);
    }
  };

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger
          className="iconbtn size-7 shrink-0"
          aria-label="Document actions"
          data-testid="document-actions"
        >
          <PendingIcon
            pending={promotePending || view.deletePending}
            icon={MoreHorizontal}
            className="size-3.5"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {/* `closeOnClick={false}` + a deferred swap: the menu's own close
                would otherwise take focus back from the dialog it opens, so
                the menu closes in the same tick the dialog opens. */}
          {canPromote ? (
            <DropdownMenuItem
              closeOnClick={false}
              disabled={promotePending}
              onClick={() => {
                setTimeout(() => {
                  setMenuOpen(false);
                  setPromoteOpen(true);
                }, 0);
              }}
            >
              <ArrowUpToLine />
              Promote to Library
            </DropdownMenuItem>
          ) : null}
          {canDelete ? (
            <DropdownMenuItem
              variant="destructive"
              data-testid="document-delete"
              closeOnClick={false}
              disabled={view.deletePending}
              onClick={() => {
                setTimeout(() => {
                  setMenuOpen(false);
                  setDeleteOpen(true);
                }, 0);
              }}
            >
              <Trash2 />
              Delete
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <PromoteDocumentDialog
        open={promoteOpen}
        onOpenChange={setPromoteOpen}
        onPendingChange={setPromotePending}
        projectId={projectId}
        documentId={document.id}
        seq={document.seq}
        version={document.version}
        actingTaskId={actingTaskId ?? null}
      />

      <AlertDialog
        open={deleteOpen}
        onOpenChange={(next) => {
          if (view.deletePending) return;
          setDeleteOpen(next);
          setDeleteError(null);
          setReadVersion(null);
          reloadRun.current += 1;
          setReloadPending(false);
        }}
      >
        <AlertDialogContent ref={deleteHost} data-document-id={document.id}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete doc_{String(document.seq)}?</AlertDialogTitle>
            <AlertDialogDescription>
              Removes the document from the Library. If a task, proposal or Result still references
              it, it stays readable there until nothing does, then it is deleted. Its audit history
              is retained.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ProseInput
            ariaLabel="Delete rationale"
            placeholder="Optional: why is this document being deleted"
            autoFocus
            projectId={projectId}
            taskId={actingTaskId ?? null}
            value={deleteRationale}
            onChange={setDeleteRationale}
            onSubmit={(typed) => {
              void submitDelete(typed);
            }}
            composerRef={deleteComposer}
            disabled={view.deletePending}
          />
          {deleteError?.documentId === document.id ? (
            <div
              className="flex flex-col items-start gap-2 text-sm text-destructive"
              role="alert"
              data-testid="document-delete-refusal"
            >
              <span>{deleteError.message}</span>
              {deleteError.stale ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={reloadPending}
                  onClick={() => {
                    void reloadForDelete();
                  }}
                >
                  Reload latest
                </Button>
              ) : null}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={view.deletePending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={view.deletePending || reloadPending}
              onClick={(event) => {
                event.preventDefault();
                void submitDelete(deleteComposer.current?.getMarkdown() ?? deleteRationale);
              }}
            >
              Delete document
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * The rationale dialog behind every Promote to Library control: the document
 * page and drawer menu, and the Docs pane's hover button. The rationale is
 * required, and the dialog closes only once the promotion lands, keeping the
 * text when it is refused.
 */
export function PromoteDocumentDialog({
  open,
  onOpenChange,
  onPendingChange,
  onPromoted,
  projectId,
  documentId,
  seq,
  version,
  actingTaskId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
  onPromoted?: () => void;
  projectId: string;
  documentId: string;
  seq: number;
  version: number;
  actingTaskId: string | null;
}) {
  const utils = trpc.useUtils();
  const [rationale, setRationale] = useState("Promote this task document to the project Library");
  // The button reads the editor live; the rationale state lags it by 200ms.
  const composer = useRef<MilkdownComposerHandle | null>(null);

  const promote = trpc.document.promote.useMutation({
    onMutate: () => {
      onPendingChange?.(true);
    },
    onSettled: () => {
      onPendingChange?.(false);
    },
    onSuccess: async () => {
      onPromoted?.();
      onOpenChange(false);
      await Promise.all([
        utils.document.list.invalidate({ projectId }),
        utils.document.groupCounts.invalidate({ projectId }),
        utils.document.get.invalidate({ projectId, documentId }),
      ]);
      toast.success("Document promoted to the Library");
    },
    // A refusal stays in the open dialog with the rationale the user wrote;
    // `promote.error` renders it there.
  });

  const submit = (typed: string) => {
    const trimmed = typed.trim();
    if (trimmed === "" || promote.isPending) return;
    promote.mutate({ projectId, documentId, version, rationale: trimmed });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (promote.isPending) return;
        onOpenChange(next);
        if (next) promote.reset();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Promote doc_{String(seq)} to the Library?</DialogTitle>
          <DialogDescription>
            Promotion is permanent. The frozen source task remains visible as provenance.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5 text-sm font-medium text-t1">
          <span aria-hidden>Rationale</span>
          <ProseInput
            ariaLabel="Promote rationale"
            required
            autoFocus
            projectId={projectId}
            taskId={actingTaskId}
            value={rationale}
            onChange={setRationale}
            onSubmit={submit}
            composerRef={composer}
            disabled={promote.isPending}
            className="font-normal"
          />
        </div>
        {promote.error ? (
          <p className="text-sm text-destructive" role="alert">
            {promote.error.message}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            disabled={promote.isPending || rationale.trim() === ""}
            onClick={() => {
              submit(composer.current?.getMarkdown() ?? rationale);
            }}
          >
            <PendingIcon pending={promote.isPending} icon={ArrowUp} />
            Promote document
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
