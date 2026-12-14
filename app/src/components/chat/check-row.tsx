"use client";

import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { cn } from "@/lib/utils";
import { Check, X } from "lucide-react";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { checkEventPresentation, checkStatusIconClass } from "@/lib/chat-check-presentation";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";

export function CheckTranscriptRow({
  event,
}: {
  event: Extract<ChatTranscriptEvent, { kind: "check" }>;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure(`checks:${event.id}`);
  const presentation = checkEventPresentation(event.succeeded, event.failed);

  return (
    // A check run came from outside the agents, so it sits on the right rail.
    // Capped in `cqi` like the other rail stacks, so a long summary truncates
    // on the rail rather than reaching back to the left edge.
    <div className="chat-meta-stack max-w-[min(36rem,100cqi)]">
      <TranscriptMetaRow
        icon={
          presentation.failed ? (
            <X className={cn("size-3", checkStatusIconClass("failed"))} />
          ) : (
            <Check className={cn("size-3", checkStatusIconClass("passed"))} />
          )
        }
        label="Checks"
        detail={presentation.summary}
        expanded={expanded}
        expandable
        onClick={() => {
          setExpanded((previous) => !previous);
        }}
        ariaLabel={`${expanded ? "Collapse" : "Expand"} CI checks`}
        align="right"
      />
      {expanded ? (
        <div className="chat-meta-expanded ml-auto flex w-full max-w-[36rem] min-w-0 flex-col border-l border-line pl-3 text-left">
          {presentation.checks.map((check, index) => (
            <TranscriptMetaRow
              key={`${check.status}-${check.name}-${String(index)}`}
              icon={
                check.status === "failed" ? (
                  <X className={cn("size-3", checkStatusIconClass("failed"))} />
                ) : (
                  <Check className={cn("size-3", checkStatusIconClass("passed"))} />
                )
              }
              label={check.name}
              wrapLabel
              nested
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
