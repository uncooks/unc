"use client";

import { createContext, useContext } from "react";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  UNCOVER_SECURITY_TOOLTIP,
  uncoverAttemptPhrase,
  uncoverFeedbackPhrase,
  uncoverPrivatePhrase,
  uncoverReadPhrase,
  uncoverSearchPhrase,
  uncoverWritePhrase,
} from "@/lib/uncover-copy";
import type { UncoverToolMetadata } from "@/lib/uncover-types";
import { UncoverIcon } from "./uncover-icon";

export const UncoverTitlesContext = createContext<ReadonlyMap<string, string>>(new Map());

/** One uncover event in the transcript. Public rows open their drawer through `onOpen`. */
export function UncoverTranscriptRow({
  call,
  search,
  onOpen,
}: {
  call: UncoverToolMetadata;
  search?: { ref?: string; query?: string };
  onOpen?: () => void;
}) {
  const titles = useContext(UncoverTitlesContext);
  const { op, outcome } = call;
  const icon = <UncoverIcon op={op} privateItem={call.private} className="size-3" />;
  if (call.private) {
    return (
      <Tooltip>
        <TooltipTrigger render={<div className="w-fit max-w-full" tabIndex={0} />}>
          <TranscriptMetaRow
            icon={icon}
            label={uncoverPrivatePhrase(op)}
            testId="uncover-transcript-row"
          />
        </TooltipTrigger>
        <TooltipContent>{UNCOVER_SECURITY_TOOLTIP}</TooltipContent>
      </Tooltip>
    );
  }
  const failed = outcome === "failed" || outcome === "rejected";
  const isWrite = op !== "search" && op !== "read";
  const topicTitle = call.topicRef ? titles.get(call.topicRef) : undefined;
  const label =
    failed && isWrite
      ? uncoverAttemptPhrase(op)
      : op === "search"
        ? uncoverSearchPhrase(search?.ref, search?.query, titles)
        : op === "read"
          ? uncoverReadPhrase(
              call.titles?.find(({ ref }) => ref === (call.topicRef ?? call.ref))?.title ??
                call.title,
            )
          : op === "feedback"
            ? call.feedback
              ? uncoverFeedbackPhrase(call.feedback, call.target, topicTitle)
              : "Gave feedback on an uncover topic"
            : uncoverWritePhrase(
                op,
                op === "topic" ? (call.title ?? topicTitle) : topicTitle,
                call.board,
                call.excerpt,
              );
  const hint = outcome === "rejected" && call.hint ? ` · rejected: ${call.hint}` : null;
  const suffix =
    hint ?? (failed ? ` · ${outcome}` : outcome === "queued" ? " · waiting to publish" : null);
  return (
    <TranscriptMetaRow
      icon={icon}
      label={
        suffix ? (
          <>
            {label}
            <span className="text-t3">{suffix}</span>
          </>
        ) : (
          label
        )
      }
      wrapLabel={Boolean(hint)}
      tier="outcome"
      onClick={onOpen}
      testId="uncover-transcript-row"
    />
  );
}
