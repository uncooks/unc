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
    <div className="chat-meta-stack">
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
        className="w-full"
      />
      {expanded ? (
        <div className="chat-meta-expanded flex min-w-0 flex-col pl-2">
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
