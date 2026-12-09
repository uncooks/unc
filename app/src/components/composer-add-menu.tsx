"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { ChevronDown } from "lucide-react";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { File, PanelsTopLeft, Plus, RotateCcw, Trash2 } from "lucide-react";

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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { lazyComponent } from "@/components/lazy-component";

// Mounted closed with every composer. Its chunk loads on the first render and
// the composer draws nothing in its place until then.
const WireframeDialog = lazyComponent(() =>
  import("@/components/wireframe/wireframe-dialog").then((module) => module.WireframeDialog),
);

/**
 * One wireframe editor per composer, opened from its `+` menu or its `/` menu.
 * `element` is the (lazy, closed) dialog: render it once, next to the editor.
 * A save hands the new ref to `onSaved` as it stands at that moment.
 */
export interface WireframeInsert {
  /** Open a new wireframe (`null`) or reopen `ref`; `afterSave` runs once it saves. */
  open: (ref: string | null, afterSave?: () => void) => void;
  /** `open(null)`, stable for an editor's callback props. */
  openNew: () => void;
  element: ReactNode;
}

export function useWireframeInsert({
  projectId,
  sourceTaskId,
  onSaved,
}: {
  projectId: string;
  sourceTaskId?: string;
  onSaved: (ref: string) => void;
}): WireframeInsert {
  const savedHandler = useRef(onSaved);
  useEffect(() => {
    savedHandler.current = onSaved;
  });
  const afterSaveRef = useRef<(() => void) | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [sessionId, setSessionId] = useState(0);
  const [initialRef, setInitialRef] = useState<string | null>(null);
  const utils = trpc.useUtils();

  const openEditor = useCallback((ref: string | null, afterSave?: () => void) => {
    afterSaveRef.current = afterSave;
    setInitialRef(ref);
    setSessionId((value) => value + 1);
    setOpen(true);
  }, []);
  const openNew = useCallback(() => {
    openEditor(null);
  }, [openEditor]);

  return {
    open: openEditor,
    openNew,
    element: (
      <WireframeDialog
        open={open}
        projectId={projectId}
        sourceTaskId={sourceTaskId}
        initialRef={initialRef}
        sessionId={sessionId}
        attach
        onOpenChange={setOpen}
        onSaved={(ref) => {
          savedHandler.current(ref);
          afterSaveRef.current?.();
          void utils.wireframe.listUnattached.invalidate({ projectId });
        }}
      />
    ),
  };
}

interface DiscardTarget {
  ref: string;
  title: string;
}

export function ComposerAddMenu({
  projectId,
  onFiles,
  wireframe,
  showFile = true,
  disabled = false,
  className = "iconbtn size-7",
}: {
  projectId: string;
  onFiles: (files: File[]) => void | Promise<void>;
  /** The composer's wireframe editor; its dialog is rendered by the owner. */
  wireframe: WireframeInsert;
  showFile?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [discardTarget, setDiscardTarget] = useState<DiscardTarget | null>(null);
  const [cursor, setCursor] = useState<{ updatedAt: Date; seq: number } | undefined>();
  const [previousRows, setPreviousRows] = useState<
    { id: string; ref: string; title: string; currentVersion: number }[]
  >([]);
  const unattached = trpc.wireframe.listUnattached.useQuery({ projectId, limit: 20, cursor });
  const utils = trpc.useUtils();
  const resetRecovery = async () => {
    setCursor(undefined);
    setPreviousRows([]);
    await utils.wireframe.listUnattached.invalidate({ projectId });
  };
  const discard = trpc.wireframe.discard.useMutation({
    onSuccess: async () => {
      setDiscardTarget(null);
      await resetRecovery();
    },
  });
  const rows = [...previousRows, ...(unattached.data?.items ?? [])];

  function openEditor(ref: string | null) {
    wireframe.open(ref, () => void resetRecovery());
  }

  return (
    <>
      {showFile && (
        <input
          ref={input}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            if (files.length) void onFiles(files);
            event.target.value = "";
          }}
        />
      )}
      <DropdownMenu>
        <DropdownMenuTrigger className={className} aria-label="Add attachment" disabled={disabled}>
          <Plus className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end">
          {showFile && (
            <DropdownMenuItem
              onClick={() => {
                input.current?.click();
              }}
            >
              <File />
              File
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onClick={() => {
              openEditor(null);
            }}
          >
            <PanelsTopLeft />
            New wireframe
          </DropdownMenuItem>
          {(unattached.isPending || rows.length > 0) && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <PendingIcon pending={unattached.isPending} icon={RotateCcw} />
                Unattached wireframes
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent maxWidth="20rem">
                {rows.map((row) => (
                  <DropdownMenuGroup key={row.id}>
                    <DropdownMenuLabel className="max-w-72 truncate normal-case">
                      {row.title}
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      onClick={() => {
                        openEditor(row.ref);
                      }}
                    >
                      <RotateCcw />
                      Reopen
                      <span className="ml-auto font-mono text-10 text-t3">
                        v{row.currentVersion}
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        setDiscardTarget({ ref: row.ref, title: row.title });
                      }}
                    >
                      <Trash2 />
                      Discard
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                ))}
                {unattached.data?.nextCursor && (
                  <DropdownMenuItem
                    disabled={unattached.isFetching}
                    onClick={() => {
                      const nextCursor = unattached.data.nextCursor;
                      if (!nextCursor) return;
                      setPreviousRows(rows);
                      setCursor(nextCursor);
                    }}
                  >
                    <PendingIcon pending={unattached.isFetching} icon={ChevronDown} />
                    Load more
                  </DropdownMenuItem>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog
        open={discardTarget !== null}
        onOpenChange={(next) => {
          if (!next) setDiscardTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard wireframe?</AlertDialogTitle>
            <AlertDialogDescription>
              {discardTarget?.title} and every saved revision will be deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {discard.error && (
            <p className="text-sm text-[var(--tone-error)]">{discard.error.message}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={discard.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (!discardTarget) return;
                discard.mutate({ projectId, currentRef: discardTarget.ref });
              }}
            >
              <PendingIcon pending={discard.isPending} icon={Trash2} />
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
