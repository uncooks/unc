"use client";

import { useFindingReadiness } from "@/contexts/finding-readiness";

import { useEffect, useId, useRef, useState } from "react";
import { MessageSquareText, X } from "lucide-react";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput } from "@/components/prose-input";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";

/** The text field's id. One owner-action dialog is open at a time. */
const TEXT_ID = "finding-owner-action-text";

type OwnerAction = "comment" | "reject";

/**
 * The owner's word on an open finding: a comment the agents weigh while the
 * finding stays open, or a rejection that closes it. The host keeps this
 * mounted while its dialog is open, so a refresh that shows the row closed
 * does not drop the draft; the server lands it on the lineage's open member.
 */
export function FindingOwnerAction({
  projectId,
  taskId,
  findingRef,
  findingLabel,
  enabled,
  onOpenChange,
}: {
  projectId: string;
  taskId: string;
  findingRef: string;
  findingLabel: string;
  /** Shows the trigger. A closed row keeps an open dialog but offers no new one. */
  enabled: boolean;
  /** Lets the host pin the row in place while the dialog is open. */
  onOpenChange?: (open: boolean) => void;
}) {
  const confirmed = useFindingReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const textRef = useRef<MilkdownComposerHandle | null>(null);
  const [open, setOpenState] = useState(false);
  const [text, setText] = useState("");
  const [uploading, setUploading] = useState(false);
  const commandRef = useRef<{ key: string; commandId: string } | null>(null);
  const [sentAction, setSentAction] = useState<OwnerAction | null>(null);
  // The text is this dialog's state, so its uploads belong to this instance.
  const instanceId = useId();
  const uploadOwnership = useComposerUploadOwnership(`finding-owner:${findingRef}:${instanceId}`, {
    storage: "page",
  });
  const payloadKey = `${findingRef}\u0000${text.trim()}`;
  useEffect(() => {
    commandRef.current = null;
  }, [payloadKey]);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  const act = trpc.task.actOnValidationFinding.useMutation({
    onSuccess: async (_data, variables) => {
      commandRef.current = null;
      await Promise.all([
        utils.task.getValidationTarget.invalidate(),
        utils.task.validationSlice.invalidate({ projectId, taskId }),
        utils.task.findingDecisionCards.invalidate({ projectId, taskId }),
        utils.task.list.invalidate({ projectId }),
      ]);
      setOpen(false);
      setText("");
      toast.success(variables.action === "reject" ? "Finding rejected" : "Comment sent");
    },
    onError: async (error) => {
      await Promise.all([
        utils.task.getValidationTarget.invalidate(),
        utils.task.validationSlice.invalidate({ projectId, taskId }),
        utils.task.findingDecisionCards.invalidate({ projectId, taskId }),
      ]);
      toast.error(error.message);
    },
  });
  const value = text.trim();
  /** `typed` is the field as it stands; `text` trails it by the editor's debounce. */
  const submit = (action: OwnerAction, typed: string = textRef.current?.getMarkdown() ?? text) => {
    const trimmed = typed.trim();
    if (!confirmed || !trimmed || act.isPending || uploading) return;
    const key = `${findingRef}\u0000${action}\u0000${trimmed}`;
    if (commandRef.current?.key !== key) {
      commandRef.current = { key, commandId: crypto.randomUUID() };
    }
    setSentAction(action);
    const request = {
      projectId,
      taskId,
      findingRef,
      action,
      text: trimmed,
      commandId: commandRef.current.commandId,
    };
    const send = async () => {
      await act.mutateAsync(request);
      return true;
    };
    // `onError` already reported a failure.
    void (uploadOwnership ? uploadOwnership.track(trimmed, send, () => "") : send()).catch(
      () => undefined,
    );
  };

  return (
    <>
      {enabled ? (
        // A bare icon says little: the tooltip names it, and on touch the
        // first tap shows the name before a second one opens the dialog.
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Comment on or reject finding ${findingLabel}`}
                data-testid="finding-owner-action-trigger"
                disabled={!confirmed}
                onClick={() => {
                  setOpen(true);
                }}
              />
            }
          >
            <MessageSquareText className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>Comment or reject</TooltipContent>
        </Tooltip>
      ) : null}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!act.isPending) setOpen(next);
        }}
      >
        <DialogContent
          initialFocus={() => globalThis.document.getElementById(TEXT_ID)}
          showCloseButton={!act.isPending}
        >
          {/* The heading names the act; the finding it acts on is quoted under
              it, so a long title does not become a three-line heading. */}
          <DialogHeader>
            <DialogTitle>Comment or reject</DialogTitle>
            <p className="border-l-2 border-line pl-3 text-13 leading-[18px] text-t1">
              {findingLabel}
            </p>
            <DialogDescription>
              A comment goes to the coordinator, and to the validator if it is reviewing, as your
              input. The finding stays open. Reject closes the finding with your text as the reason.
            </DialogDescription>
          </DialogHeader>
          <ProseInput
            id={TEXT_ID}
            composerRef={textRef}
            onUploadPendingChange={setUploading}
            autoFocus
            ariaLabel={`Comment or rejection reason for finding ${findingLabel}`}
            required
            placeholder="Your input on this finding…"
            value={text}
            disabled={act.isPending}
            projectId={projectId}
            taskId={taskId}
            uploadScope={{ type: "task", taskId }}
            attachesDocuments
            onUploaded={(ids) => {
              uploadOwnership?.add(ids);
            }}
            onChange={setText}
            onSubmit={(typed) => {
              submit("comment", typed);
            }}
            editorClassName="[&_.ProseMirror]:min-h-20"
          />
          {act.error ? (
            <p className="text-sm text-destructive" role="alert">
              {act.error.message}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={act.isPending}
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              data-testid="finding-owner-action-reject"
              disabled={!confirmed || !value || act.isPending || uploading}
              onClick={() => {
                submit("reject");
              }}
            >
              <PendingIcon pending={act.isPending && sentAction === "reject"} icon={X} />
              Reject
            </Button>
            <Button
              data-testid="finding-owner-action-comment"
              disabled={!confirmed || !value || act.isPending || uploading}
              onClick={() => {
                submit("comment");
              }}
            >
              <PendingIcon
                pending={act.isPending && sentAction === "comment"}
                icon={MessageSquareText}
              />
              Comment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
