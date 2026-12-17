"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Check, RotateCcw } from "lucide-react";

import { errorText } from "@/lib/error-text";
import { useRef, useState, type CSSProperties } from "react";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { trpc } from "@/components/providers";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { RefHeader, RefHeaderAction } from "@/components/ref-header/ref-header";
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
import { createWireframeDocument, node, ROOT_ID, type WireframeDocument } from "./model";
import { wireframeDocumentSchema } from "./document-schema";
import { WireframeEditor, useWireframeHistory } from "./wireframe-editor";

interface SavedWireframe {
  ref: string;
  wire: string;
  document: WireframeDocument;
}

function WireframeEditorSession({
  initial,
  projectId,
  sourceTaskId,
  attach,
  onSaved,
  close,
}: {
  initial: SavedWireframe | null;
  projectId: string;
  sourceTaskId?: string;
  attach: boolean;
  onSaved?: (ref: string) => void;
  close: () => void;
}) {
  const initialDocument = initial?.document ?? createWireframeDocument();
  const state = useWireframeHistory(initialDocument);
  const [history, setHistory] = state;
  const [baseline, setBaseline] = useState(() => JSON.stringify(initialDocument));
  const [baseRef, setBaseRef] = useState<string | null>(initial?.ref ?? null);
  const [wire, setWire] = useState<string | null>(initial?.wire ?? null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const [saveAttempt, setSaveAttempt] = useState<{ signature: string; commandId: string } | null>(
    null,
  );
  const create = trpc.wireframe.create.useMutation();
  const revise = trpc.wireframe.revise.useMutation();
  const utils = trpc.useUtils();
  const pending = create.isPending || revise.isPending;
  const dirty = JSON.stringify(history.present) !== baseline;
  const root = node(history.present.elements, ROOT_ID);
  const size = {
    "--wireframe-dialog-width": `${String(Math.max(800, root.w + 448))}px`,
    // The header is a strip plus the title and ref line: ~110px of chrome.
    "--wireframe-dialog-height": `${String(Math.max(480, root.h + 260))}px`,
  } as CSSProperties;

  async function save() {
    if (!dirty && baseRef) {
      onSaved?.(baseRef);
      close();
      return;
    }
    setError(null);
    setConflict(false);
    try {
      const document = wireframeDocumentSchema.parse(history.present);
      const signature = JSON.stringify({ baseRef, document });
      const attempt =
        saveAttempt?.signature === signature
          ? saveAttempt
          : { signature, commandId: crypto.randomUUID() };
      setSaveAttempt(attempt);
      const result = baseRef
        ? await revise.mutateAsync({
            projectId,
            baseRef,
            document,
            commandId: attempt.commandId,
            rationale: "Updated by user",
          })
        : await create.mutateAsync({
            projectId,
            document,
            commandId: attempt.commandId,
            rationale: "Initial",
            ...(sourceTaskId ? { sourceTaskId } : {}),
          });
      setBaseRef(result.ref);
      setWire(result.wire);
      setBaseline(JSON.stringify(result.document));
      setHistory({ past: [], present: structuredClone(result.document), future: [] });
      setSaveAttempt(null);
      await Promise.all([
        utils.wireframe.listUnattached.invalidate({ projectId }),
        ...(baseRef ? [utils.wireframe.get.invalidate({ projectId, ref: baseRef })] : []),
        utils.wireframe.get.invalidate({ projectId, ref: result.ref }),
        utils.wireframe.listRevisions.invalidate({ projectId, ref: result.wire }),
        utils.project.resolveUncRef.invalidate({ projectId, ref: result.wire }),
      ]);
      onSaved?.(result.ref);
      close();
    } catch (cause) {
      const message = errorText(cause, "Could not save the wireframe");
      setError(message);
      setConflict(/base revision|no longer current/i.test(message));
    }
  }

  async function loadLatest() {
    if (!wire) return;
    setError(null);
    try {
      const resolved = await utils.project.resolveUncRef.fetch({ projectId, ref: wire });
      if (resolved?.kind !== "wireframe")
        throw new Error(
          resolved
            ? `${wire} now resolves to a ${resolved.kind}, not a wireframe`
            : `${wire} no longer resolves`,
        );
      const latest = await utils.wireframe.get.fetch({ projectId, ref: resolved.ref });
      setBaseRef(latest.ref);
      setWire(latest.wire);
      setBaseline(JSON.stringify(latest.document));
      setHistory({ past: [], present: structuredClone(latest.document), future: [] });
      setSaveAttempt(null);
      setConflict(false);
    } catch (cause) {
      setError(errorText(cause, "Could not load the latest revision"));
    }
  }

  function requestClose() {
    if (dirty) setConfirmClose(true);
    else close();
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(next) => {
          // The header's X lands here too: unsaved changes ask first.
          if (!next) requestClose();
        }}
      >
        <DialogContent
          ref={popupRef}
          // The editor, not its first control: a header control's tooltip
          // opens on keyboard focus and would take the first Escape, and the
          // editor's own keys (undo, nudge, delete) work from the start.
          initialFocus={() =>
            popupRef.current?.querySelector<HTMLElement>("[data-wireframe-editor]") ?? null
          }
          data-testid="wireframe-editor"
          showCloseButton={false}
          style={size}
          className="flex h-[100svh] max-h-[100svh] w-full max-w-full flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-[min(var(--wireframe-dialog-height),calc(100svh-2rem))] sm:w-[min(var(--wireframe-dialog-width),calc(100vw-2rem))] sm:max-w-none sm:rounded-[var(--radius-12)]"
        >
          <WireframeEditor
            state={state}
            // A failed save takes the ref's place: it is what needs reading.
            refValue={error ? null : baseRef}
            facts={
              <>
                {error ? (
                  <span role="alert" className="text-[var(--tone-error)]">
                    {error}
                  </span>
                ) : null}
                {dirty ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-1.5"
                    data-testid="wireframe-unsaved"
                  >
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full bg-[var(--tone-attention)]"
                    />
                    Unsaved
                  </span>
                ) : null}
              </>
            }
            actions={
              <>
                {conflict ? (
                  <RefHeaderAction
                    label="Load latest revision"
                    icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
                    disabled={pending}
                    onClick={() => void loadLatest()}
                  />
                ) : null}
                <RefHeaderAction
                  label={attach ? "Save and attach" : "Save"}
                  icon={<PendingIcon pending={pending} icon={Check} className="size-3.5" />}
                  labelled
                  variant="primary"
                  disabled={pending}
                  onClick={() => void save()}
                />
              </>
            }
          />
        </DialogContent>
      </Dialog>
      <AlertDialog open={confirmClose} onOpenChange={setConfirmClose}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              This draft has changes that have not been saved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmClose(false);
                close();
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function WireframeDialog({
  open,
  projectId,
  sourceTaskId,
  initialRef,
  sessionId,
  attach = false,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  projectId: string;
  sourceTaskId?: string;
  initialRef?: string | null;
  sessionId?: string | number;
  /** The caller attaches the saved revision, and Save says so. */
  attach?: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (ref: string) => void;
}) {
  const initial = trpc.wireframe.get.useQuery(
    { projectId, ref: initialRef ?? "" },
    { enabled: open && Boolean(initialRef) },
  );
  const loadingRef = useRef<HTMLDivElement>(null);
  if (!open) return null;
  if (initialRef && !initial.data) {
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent
          ref={loadingRef}
          // Not the X: its tooltip opens on keyboard focus and takes the first Escape.
          initialFocus={loadingRef}
          className="flex flex-col gap-0 p-0"
          showCloseButton={false}
        >
          <RefHeader
            surface="dialog"
            kind="wireframe"
            kindLabel="Wireframe"
            refValue={initialRef}
            description={
              initial.isError ? (
                <span role="alert" className="text-[var(--tone-error)]">
                  {initial.error.message}
                </span>
              ) : undefined
            }
          />
          {initial.isError ? null : (
            <SkeletonStatus className="p-4">
              <Skeleton className="h-48 w-full" />
            </SkeletonStatus>
          )}
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <WireframeEditorSession
      key={`${String(sessionId ?? "default")}:${initial.data?.ref ?? "new"}`}
      initial={initial.data ?? null}
      projectId={projectId}
      sourceTaskId={sourceTaskId}
      attach={attach}
      onSaved={onSaved}
      close={() => {
        onOpenChange(false);
      }}
    />
  );
}
