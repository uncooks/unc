"use client";

import { X } from "lucide-react";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import { MarkdownView } from "@/components/markdown-view";
import { ChatBubble } from "@/components/chat-message-bubbles";
import { UserTurnRow } from "@/components/chat/user-turn-row";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { Spinner } from "@/components/ui/spinner";

function prose(entry: CommandOverlayEntry): string {
  if (Array.isArray(entry.payload.answers))
    return entry.payload.answers
      .filter((answer): answer is string => typeof answer === "string")
      .join("\n\n");
  if (entry.kind === "dismissUserQuestion")
    return typeof entry.payload.message === "string"
      ? entry.payload.message
      : "user did not answer";
  const comments = Array.isArray(entry.payload.comments)
    ? entry.payload.comments.flatMap((comment) => {
        if (
          !comment ||
          typeof comment !== "object" ||
          Array.isArray(comment) ||
          typeof comment.body !== "string"
        )
          return [];
        return [
          typeof comment.file === "string" && typeof comment.line === "number"
            ? `\`${comment.file}:${String(comment.line)}\`\n\n${comment.body}`
            : typeof comment.quote === "string" && comment.quote.trim()
              ? `> ${comment.quote.replaceAll("\n", "\n> ")}\n\n${comment.body}`
              : comment.body,
        ];
      })
    : [];
  if (typeof entry.payload.feedback === "string") comments.push(entry.payload.feedback);
  return comments.join("\n\n");
}

export function LocalCommandRows({
  entries,
  onDiscard,
  onRetry,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: {
  entries: readonly CommandOverlayEntry[];
  onDiscard: (commandId: string) => void;
  /** Sends a refused chat message again as a new command. */
  onRetry?: (commandId: string) => void;
  testId?: string;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  return entries.map((entry) => {
    if (
      entry.kind === "closeConversation" ||
      entry.surface === "agent" ||
      (entry.surface === "chat" && entry.kind !== "sendCoordinatorInput")
    )
      return null;
    const refused = entry.state === "refused";
    const discard =
      refused || entry.hadUnknownAttempt
        ? () => {
            onDiscard(entry.commandId);
          }
        : undefined;
    const label =
      entry.kind === "answerUserQuestion"
        ? "Answered the question"
        : entry.kind === "dismissUserQuestion"
          ? "Dismissed the question"
          : entry.kind === "rejectPlan"
            ? "Rejected the plan"
            : entry.kind === "commentOnPlan"
              ? "Commented on the plan"
              : entry.kind === "approvePlan"
                ? "Approved the plan"
                : entry.kind === "reviewResult"
                  ? entry.payload.decision === "accept_and_merge" ||
                    entry.payload.decision === "accept_merge_and_publish"
                    ? "Merging the Result"
                    : "Accepted the Result"
                  : entry.kind === "submitReviewComments"
                    ? entry.payload.resultReview
                      ? "Requested changes on the Result"
                      : "Commented on the changes"
                    : entry.label;
    const body = prose(entry);
    const values = entry.draft?.values;
    const question =
      values &&
      typeof values === "object" &&
      !Array.isArray(values) &&
      typeof values.questionText === "string"
        ? values.questionText
        : undefined;
    return (
      <div
        key={entry.commandId}
        data-testid="local-command-row"
        data-command-kind={entry.kind}
        data-command-id={entry.commandId}
      >
        {entry.surface === "chat" ? (
          <>
            <ChatBubble
              role="user"
              pending={!refused}
              failed={refused}
              onDiscard={discard}
              onRetry={
                refused && onRetry
                  ? () => {
                      onRetry(entry.commandId);
                    }
                  : undefined
              }
              innerClassName="whitespace-normal min-w-0"
            >
              <MarkdownView
                value={typeof entry.payload.text === "string" ? entry.payload.text : entry.label}
                projectId={projectId}
                taskId={taskId}
                repoUrl={repoUrl}
                defaultBranch={defaultBranch}
              />
            </ChatBubble>
            {refused ? (
              <div className="mt-1.5 flex flex-col items-end">
                <div
                  data-testid="chat-delivery-failure-line"
                  className="max-w-[min(100%,56rem)] text-right text-13 text-[var(--tone-error-text)]"
                >
                  {entry.error ?? "Message not sent"}
                </div>
              </div>
            ) : entry.state === "unknown" && entry.error ? (
              <div className="mt-1.5 flex flex-col items-end">
                <div
                  data-testid="chat-command-retrying-line"
                  className="max-w-[min(100%,56rem)] text-right text-13 text-t3"
                >
                  Retrying · {entry.error}
                </div>
              </div>
            ) : null}
          </>
        ) : body ? (
          <UserTurnRow
            sentence={question ? `${label}: ${question}` : label}
            body={body}
            pending
            onDiscard={discard}
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        ) : (
          <div className="flex items-center justify-end gap-1">
            <TranscriptMetaRow
              icon={<Spinner className="size-3" />}
              label={label}
              align="right"
              tier="outcome"
            />
            {discard ? (
              <button
                type="button"
                className="iconbtn"
                aria-label="Stop retrying"
                onClick={discard}
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        )}
      </div>
    );
  });
}
