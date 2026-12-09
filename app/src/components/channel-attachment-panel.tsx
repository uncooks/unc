"use client";

import { Check } from "lucide-react";
import { useCommandDraftState } from "@/components/command-draft-provider";
import { MarkdownView } from "@/components/markdown-view";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import {
  forgeChannelWebUrl,
  forgeItemKindLabel,
  type ForgeChannelRef,
} from "@/lib/forge-channel-ref";

interface ChannelAttachmentQuestion {
  seq: number;
  targetUser: string | null;
  channelAttachment: {
    version: number;
    messages: readonly string[];
    items: readonly (ForgeChannelRef & {
      ref: string;
      title: string;
      provider: string;
      url: string;
    })[];
  };
}

export function ChannelAttachmentPanel({
  projectId,
  taskId,
  question,
  isPending,
  onAttach,
  onDismiss,
}: {
  projectId: string;
  taskId: string;
  question: ChannelAttachmentQuestion;
  isPending: boolean;
  onAttach: (refs: string[]) => Promise<void>;
  onDismiss: () => Promise<void>;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const { items, messages, version } = question.channelAttachment;
  const owner = `channels:${taskId}:${String(question.seq)}:${String(version)}`;
  const [unchecked, setUnchecked] = useCommandDraftState<string[]>(owner, "unchecked", []);
  const checkedRefs = items.filter((item) => !unchecked.includes(item.ref)).map((item) => item.ref);
  const disabled = !readiness.actionsConfirmed || isPending;

  return (
    <div
      className="flex max-w-[min(100%,56rem)] flex-col gap-1 py-2 pl-6"
      data-testid="channel-attachment-panel"
    >
      {question.targetUser && (
        <p className="mb-1 text-xs text-t3">
          asking <span className="font-medium text-t1/80">@user_{question.targetUser}</span>
        </p>
      )}
      <p className="text-sm font-medium text-t1">
        Requesting to attach {String(items.length)} {items.length === 1 ? "channel" : "channels"}
      </p>
      <MarkdownView
        value={messages.join("\n\n")}
        projectId={projectId}
        taskId={taskId}
        className="mb-1 text-sm text-t1"
      />
      <ul className="flex flex-col gap-1">
        {items.map((item) => {
          const href = forgeChannelWebUrl(item.url);
          const label = `${forgeItemKindLabel(item.provider, item.targetKind)} #${String(item.number)}`;
          return (
            <li key={item.ref} className="flex min-w-0 items-center gap-2.5 py-1">
              <Checkbox
                checked={!unchecked.includes(item.ref)}
                disabled={disabled}
                aria-label={`Attach ${label}: ${item.title}`}
                onCheckedChange={(checked) => {
                  setUnchecked((previous) =>
                    checked ? previous.filter((ref) => ref !== item.ref) : [...previous, item.ref],
                  );
                }}
              />
              <span className="shrink-0 font-mono text-xs text-t3">{label}</span>
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  title={item.title}
                  className="min-w-0 truncate text-sm font-medium text-t1 underline-offset-2 hover:underline"
                >
                  {item.title}
                </a>
              ) : (
                <span className="min-w-0 truncate text-sm text-t1">{item.title}</span>
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={disabled || checkedRefs.length === 0}
          onClick={() => {
            void onAttach(checkedRefs).catch(() => {
              /* The command owner reports the failure. */
            });
          }}
        >
          <PendingIcon pending={isPending} icon={Check} />
          Attach ({String(checkedRefs.length)})
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            void onDismiss().catch(() => {
              /* The command owner reports the failure. */
            });
          }}
        >
          Dismiss
        </Button>
      </div>
      <p className="text-xs text-t3">
        Attach lets this task read and post to the checked channels.
      </p>
    </div>
  );
}
