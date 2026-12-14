"use client";

import { useFindingReadiness } from "@/contexts/finding-readiness";

import { useId, useRef, useState } from "react";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { Button } from "@/components/ui/button";
import { ProseInput } from "@/components/prose-input";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Send } from "lucide-react";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";

/** A finding the coordinator put to the owner: its question and numbered choices. */
export interface FindingDecisionTarget {
  findingId: string;
  type: "pending_decision";
  /** The coordinator's question. */
  proposal: string | null;
  /** The coordinator's choices, each a complete instruction. */
  options: readonly string[];
}

/** Option N (1-based) picked, or the owner writing their own answer. */
type Choice = { kind: "option"; option: number } | { kind: "own" };

/**
 * The owner's controls under an escalated finding. One button per option and
 * an "Own answer" button; picking one swaps the row for its input and a
 * Send/Cancel pair. An option takes an optional note, an own answer is the
 * text itself. Whatever is sent reaches the coordinator verbatim; the finding
 * stays open until re-verification judges the work done on it.
 */
export function FindingDecisionActions({
  projectId,
  taskId,
  findingRef,
  target,
  onClose,
}: {
  projectId: string;
  taskId: string;
  findingRef: string;
  target: FindingDecisionTarget;
  /** After a decision lands: the drawer host closes. Absent inline. */
  onClose?: () => void;
}) {
  const confirmed = useFindingReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const [choice, setChoice] = useState<Choice | null>(null);
  const [text, setText] = useState("");
  const [uploading, setUploading] = useState(false);
  const textRef = useRef<MilkdownComposerHandle | null>(null);
  // The text is this block's state, so its uploads belong to this instance.
  const instanceId = useId();
  const uploadOwnership = useComposerUploadOwnership(
    `finding-decision:${target.findingId}:${instanceId}`,
    { storage: "page" },
  );
  const answer = trpc.task.answerValidationFinding.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.task.findingDecisionCards.invalidate({ projectId, taskId }),
        utils.task.getValidationTarget.invalidate(),
        utils.task.snapshot.invalidate({ projectId, taskId }),
        utils.task.planSlice.invalidate({ projectId, taskId }),
        utils.task.resultSlice.invalidate({ projectId, taskId }),
        utils.task.list.invalidate({ projectId }),
      ]);
      setChoice(null);
      setText("");
      toast.success("Answer sent");
      onClose?.();
    },
    onError: async (error) => {
      await utils.task.findingDecisionCards.invalidate({ projectId, taskId });
      toast.error(error.message);
    },
  });
  const pending = answer.isPending;

  if (choice) {
    const own = choice.kind === "own";
    // `typed` is the field as Cmd/Ctrl+Enter read it; `text` trails it by the
    // editor's debounce. An option's note may stay empty; an own answer may not.
    const send = (typed: string) => {
      const value = isBlankMarkdown(typed) ? "" : typed.trim();
      if (!confirmed || pending || uploading || (own && !value)) return;
      const submit = async () => {
        await answer.mutateAsync({
          projectId,
          taskId,
          findingId: target.findingId,
          commandId: crypto.randomUUID(),
          ...(choice.kind === "own"
            ? { answer: value }
            : { option: choice.option, ...(value ? { note: value } : {}) }),
        });
        return true;
      };
      // `onError` already reported a failure.
      void (uploadOwnership ? uploadOwnership.track(value, submit, () => "") : submit()).catch(
        () => undefined,
      );
    };
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {choice.kind === "option" ? (
          <p className="text-13 leading-[18px] text-t1" data-testid="finding-decision-chosen">
            {`Option ${String(choice.option)}: ${target.options[choice.option - 1] ?? ""}`}
          </p>
        ) : null}
        <ProseInput
          autoFocus
          ariaLabel={own ? `Your answer for ${findingRef}` : `Note for ${findingRef}`}
          required={own}
          value={text}
          onChange={setText}
          composerRef={textRef}
          onUploadPendingChange={setUploading}
          onSubmit={send}
          disabled={!confirmed || pending}
          projectId={projectId}
          taskId={taskId}
          uploadScope={{ type: "task", taskId }}
          attachesDocuments
          onUploaded={(ids) => {
            uploadOwnership?.add(ids);
          }}
          placeholder={own ? "Your answer, as the agent should read it" : "Note (optional)"}
          editorClassName={own ? "[&_.ProseMirror]:min-h-16" : "[&_.ProseMirror]:min-h-10"}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            data-testid="finding-decision-send"
            disabled={!confirmed || pending || uploading || (own && isBlankMarkdown(text))}
            onClick={() => {
              send(textRef.current?.getMarkdown() ?? text);
            }}
          >
            <PendingIcon pending={pending} icon={Send} />
            Send
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!confirmed || pending}
            onClick={() => {
              setChoice(null);
              setText("");
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {target.proposal ? (
        <p className="text-13 leading-[18px] font-medium text-t1" data-testid="finding-question">
          {target.proposal}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-col items-start gap-1.5">
        {target.options.map((option, index) => (
          <Button
            key={option}
            size="sm"
            variant="outline"
            className="h-auto max-w-full justify-start py-1.5 text-left whitespace-normal"
            data-testid="finding-decision-option"
            disabled={!confirmed || pending}
            onClick={() => {
              setChoice({ kind: "option", option: index + 1 });
            }}
          >
            <span className="font-mono text-t3">{String(index + 1)}.</span>
            {option}
          </Button>
        ))}
        <Button
          size="sm"
          variant="ghost"
          data-testid="finding-decision-own"
          disabled={!confirmed || pending}
          onClick={() => {
            setChoice({ kind: "own" });
          }}
        >
          Own answer
        </Button>
      </div>
    </div>
  );
}
