"use client";

import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import { chatDeliveryFailureCopy, chatRecipientFailureCopy } from "@/lib/chat-delivery-copy";
import { applyChatRetryOverlay, chatRetryKind, type ChatRetryKind } from "@/lib/chat-retry-overlay";
import { chatRecipientKey } from "@/lib/chat-attempt-state";
import { ChatBubble } from "@/components/chat-message-bubbles";
import { MarkdownView } from "@/components/markdown-view";

export function UserChatRow({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  testId,
  executionPaused = false,
  interruptDisabled,
  cancelDisabled,
  retryDisabled,
  onInterruptAndSend,
  onCancel,
  onRetry,
  retryCommand,
  onDiscardCommand,
}: {
  ev: Extract<ChatTranscriptEvent, { kind: "user" }>;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  testId?: string;
  executionPaused?: boolean;
  interruptDisabled?: boolean;
  cancelDisabled?: boolean;
  retryDisabled?: boolean;
  onInterruptAndSend?: () => void;
  onCancel?: (eventId: string) => void;
  onRetry?: (eventId: string, kind: ChatRetryKind) => void;
  retryCommand?: CommandOverlayEntry;
  onDiscardCommand?: (commandId: string) => void;
}) {
  const row = applyChatRetryOverlay(ev, retryCommand);
  const failed = row.deliveryFailure !== undefined || (row.recipientFailures?.length ?? 0) > 0;
  const stopRetrying =
    retryCommand?.hadUnknownAttempt && onDiscardCommand
      ? () => {
          onDiscardCommand(retryCommand.commandId);
        }
      : undefined;
  const discard = failed
    ? onCancel
      ? () => {
          onCancel(ev.id);
        }
      : undefined
    : stopRetrying;
  return (
    <div className="min-w-0" data-chat-event-id={ev.id}>
      <ChatBubble
        role="user"
        data-testid={testId}
        innerClassName="whitespace-normal min-w-0"
        pending={row.pending}
        failed={failed}
        interruptDisabled={interruptDisabled}
        cancelDisabled={cancelDisabled}
        retryDisabled={executionPaused || retryDisabled === true || retryCommand !== undefined}
        onInterruptAndSend={executionPaused ? undefined : onInterruptAndSend}
        onCancel={
          !failed && !stopRetrying && onCancel
            ? () => {
                onCancel(ev.id);
              }
            : undefined
        }
        onRetry={
          failed && onRetry
            ? () => {
                onRetry(ev.id, chatRetryKind(row));
              }
            : undefined
        }
        onDiscard={discard}
      >
        <MarkdownView
          value={ev.text}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      </ChatBubble>
      {executionPaused && row.pending && !failed ? (
        <p className="mt-1.5 text-right text-13 text-t3" data-testid="chat-waiting-for-resume">
          Waiting for Resume
        </p>
      ) : null}
      {failed ? (
        <div className="mt-1.5 flex flex-col items-end gap-1">
          {row.deliveryFailure ? (
            <div
              data-testid="chat-delivery-failure-line"
              className="max-w-[min(100%,56rem)] text-right text-13 text-[var(--tone-error-text)]"
            >
              {chatDeliveryFailureCopy(row.deliveryFailure.cause)}
            </div>
          ) : null}
          {row.recipientFailures?.map((failure) => (
            <div
              key={chatRecipientKey(failure.recipient)}
              data-testid="chat-delivery-failure-line"
              className="max-w-[min(100%,56rem)] text-right text-13 text-[var(--tone-error-text)]"
            >
              {chatRecipientFailureCopy(failure)}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
