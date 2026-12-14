"use client";

import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";

import { useId, useMemo, useRef, useState } from "react";
import { PendingIcon } from "@/components/ui/pending-icon";
import { ClipboardPen } from "lucide-react";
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
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import { useTaskEntity } from "@/hooks/use-task-entity-cache";
import { replanningInstructionsSchema } from "@/lib/lifecycle-events";
import {
  renderedTaskAction,
  resolveTaskActionAttempt,
  taskActionAttemptAfterFailure,
  type TaskActionAttempt,
} from "@/lib/task-state/client-actions";

/**
 * Lives in the right sidebar's footer, which speaks for the task the page is
 * already on — so the action is matched by kind alone and the policy scopes it
 * to `state.currentPlanId`. There is no historical-plan variant to guard
 * against: a superseded revision has no footer of its own.
 */
export function RequestReplanning({ projectId, taskId }: { projectId: string; taskId: string }) {
  const { data: actions } = trpc.task.actions.useQuery({ projectId, taskId });
  const { data: task } = useTaskEntity({ projectId, id: taskId });
  const action =
    renderedTaskAction(actions, "request_replanning") ??
    renderedTaskAction(actions, "request_followup_planning");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [empty, setEmpty] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editor = useRef<MilkdownComposerHandle | null>(null);
  const submitting = useRef(false);
  const attempt = useRef<{
    identity: TaskActionAttempt;
    instructions: string;
    expectedCycle?: number;
  } | null>(null);
  const labelId = useId();
  // The draft is this dialog's state, so its uploads belong to this instance.
  const uploadOwnership = useComposerUploadOwnership(`replan:${taskId}:${labelId}`, {
    storage: "page",
  });
  const uploadScope = useMemo(() => ({ type: "task" as const, taskId }), [taskId]);
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const refresh = () =>
    Promise.all([
      utils.task.actions.invalidate({ projectId, taskId }),
      utils.task.planSlice.invalidate({ projectId, taskId }),
      utils.task.list.invalidate({ projectId }),
    ]);
  const mutation = trpc.task.requestReplanning.useMutation();

  async function submit(typed?: string) {
    if (!readiness.actionsConfirmed || submitting.current || uploading) return;
    const instructions = typed ?? editor.current?.getMarkdown() ?? draft;
    setDraft(instructions);
    if (!replanningInstructionsSchema.safeParse(instructions).success) {
      setError("Enter instructions of at most 6 KiB.");
      return;
    }
    if (!action) {
      setError(
        `This task can't return to planning now: ${task ? `request_replanning is not offered while the task is in ${task.phase}` : "task state hasn't loaded yet"} (offered: ${actions?.availableActions.length ? actions.availableActions.map((offered) => offered.kind).join(", ") : "none"}). Refreshing available actions.`,
      );
      await refresh();
      return;
    }
    const previous =
      attempt.current?.instructions === instructions ? attempt.current.identity : null;
    const identity = resolveTaskActionAttempt(previous, action, () => crypto.randomUUID());
    const expectedCycle = previous ? attempt.current?.expectedCycle : task?.cycle;
    attempt.current = { identity, instructions, expectedCycle };
    submitting.current = true;
    setBusy(true);
    setError(null);
    const send = async () => {
      await mutation.mutateAsync({ projectId, taskId, instructions, expectedCycle, ...identity });
      attempt.current = null;
      editor.current?.clear();
      setDraft("");
      setEmpty(true);
      setOpen(false);
      return true;
    };
    try {
      await (uploadOwnership ? uploadOwnership.track(instructions, send, () => "") : send());
      await refresh();
    } catch (failure) {
      const rpcError = failure as { message?: string; data?: object; shape?: object };
      const retained = taskActionAttemptAfterFailure(identity, rpcError.data, rpcError.shape);
      attempt.current = retained ? { identity: retained, instructions, expectedCycle } : null;
      setError(
        rpcError.message ?? "Could not return to planning. Your instructions are preserved.",
      );
      await refresh();
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  if (!action && !open) return null;
  return (
    <>
      {action && (
        <button
          type="button"
          className="sb-action"
          disabled={!readiness.actionsConfirmed}
          onClick={() => {
            setOpen(true);
          }}
          data-testid="request-replanning"
        >
          {/* `ClipboardPen` puts it in the sidebar's plan family — the Plan row
              is `ClipboardList`, the approval gate `ClipboardCheck` — and is
              the member of it nothing else has claimed. */}
          <ClipboardPen className="size-3.5" />
          Replan
        </button>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!submitting.current) setOpen(next);
        }}
      >
        <DialogContent className="sm:max-w-xl" showCloseButton={!busy}>
          <DialogHeader>
            <DialogTitle>Return to planning</DialogTitle>
            <DialogDescription>
              Open user questions and coordinator tracking todos will be cancelled. Existing work is
              preserved. The coordinator will collect useful worker work before stopping workers.
              {task?.kind === "goal" && " Already-running child tasks keep their own plans."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <div id={labelId} className="font-medium">
              What needs to change?
            </div>
            <ProseInput
              ariaLabelledBy={labelId}
              data-testid="replanning-editor"
              required
              disabled={!readiness.actionsConfirmed || busy}
              value={draft}
              onChange={setDraft}
              placeholder="Describe the missing case or change in direction..."
              projectId={projectId}
              taskId={taskId}
              uploadScope={uploadScope}
              attachesDocuments
              offerJoinableRoles
              onUploaded={(ids) => {
                uploadOwnership?.add(ids);
              }}
              composerRef={editor}
              onEmptyChange={setEmpty}
              onUploadPendingChange={setUploading}
              onSubmit={(instructions) => {
                void submit(instructions);
              }}
              editorClassName="[&_.ProseMirror]:min-h-28"
            />
            <p className="text-xs text-t3">Markdown, up to 6 KiB.</p>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={!readiness.actionsConfirmed || busy}
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              disabled={!readiness.actionsConfirmed || empty || busy || uploading}
              onClick={() => {
                void submit();
              }}
              data-testid="confirm-replanning"
            >
              <PendingIcon pending={busy} icon={ClipboardPen} />
              Return to planning
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
