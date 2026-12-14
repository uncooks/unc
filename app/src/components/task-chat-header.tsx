"use client";

import type { Dispatch, SetStateAction } from "react";
import { AlignLeft, ChevronDown, FileText } from "lucide-react";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useTaskSettingSources } from "@/hooks/use-task-setting-source";

import { MarkdownView } from "@/components/markdown-view";
import { trpc } from "@/components/providers";
import { TaskExternalConversationLink } from "@/components/task-external-conversation-link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { unescapeMarkdownText } from "@/lib/markdown-render";
import type { ClientTaskProjection } from "@/lib/task-client-projection";
import { cn } from "@/lib/utils";

interface HeaderTask {
  number: number;
  title: string;
  brief: string;
  content: string;
  baseBranch: string | null;
  origin: ClientTaskProjection["origin"];
  integrationOriginChannelKey: ClientTaskProjection["integrationOriginChannelKey"];
}

/**
 * The header's own UI state. `TaskChatView` holds it: the header moves from
 * the transcript skeleton into `ChatTranscript` once the transcript is ready,
 * and that move remounts it.
 */
export interface TaskHeaderUi {
  showBrief: boolean;
  descriptionOpen: boolean;
  /** The title being typed, or null when the input shows the saved title. */
  editedTitle: { value: string } | null;
}

export const INITIAL_TASK_HEADER_UI: TaskHeaderUi = {
  showBrief: false,
  descriptionOpen: false,
  editedTitle: null,
};

/** The chat owns pending title writes across both header placements. */
export function useTaskChatTitle({
  canEditTitle,
  editedTitle,
  projectId,
  serverTitle,
  setUi,
  taskId,
}: {
  canEditTitle: boolean;
  editedTitle: TaskHeaderUi["editedTitle"];
  projectId: string;
  serverTitle: string;
  setUi: Dispatch<SetStateAction<TaskHeaderUi>>;
  taskId: string;
}) {
  const settings = useTaskSettingSources(projectId, taskId);
  const utils = trpc.useUtils();
  const updateTask = trpc.task.update.useMutation({
    onSuccess: () => {
      void utils.task.snapshot.invalidate({ projectId, taskId }, { refetchType: "none" });
      void utils.task.list.invalidate();
    },
  });
  const release = (draft: NonNullable<TaskHeaderUi["editedTitle"]>) => {
    setUi((current) =>
      current.editedTitle === draft ? { ...current, editedTitle: null } : current,
    );
  };
  const title = useAsyncControl({
    key: taskId,
    value: { value: serverTitle },
    ...settings.snapshot(() => {
      const snapshot = settings.readSnapshot();
      return snapshot ? { value: snapshot.title } : undefined;
    }),
    commit: async (draft): Promise<void> => {
      if (draft.value !== title.getAcknowledged().value)
        await updateTask.mutateAsync({ projectId, taskId, title: draft.value });
      // The submitted value stays visible in the overlay until read-back.
      release(draft);
    },
  });
  return {
    ...title.asyncProps,
    readOnly: !canEditTitle,
    value: editedTitle?.value ?? unescapeMarkdownText(title.value.value),
    onChange: (value: string) => {
      setUi((current) => ({ ...current, editedTitle: { value } }));
    },
    onBlur: () => {
      if (!canEditTitle || !editedTitle || editedTitle === title.value) return;
      if (
        editedTitle.value.trim().length === 0 ||
        (editedTitle.value === title.value.value &&
          editedTitle.value === title.getAcknowledged().value)
      ) {
        release(editedTitle);
        return;
      }
      void title.set(editedTitle);
    },
  };
}

export function TaskChatHeader({
  projectId,
  taskId,
  task,
  repoUrl,
  defaultBranch,
  ui,
  setUi,
  titleInput,
}: {
  projectId: string;
  taskId: string;
  task: HeaderTask;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  ui: TaskHeaderUi;
  setUi: Dispatch<SetStateAction<TaskHeaderUi>>;
  titleInput: ReturnType<typeof useTaskChatTitle>;
}) {
  const { showBrief, descriptionOpen } = ui;
  const { onChange, ...inputProps } = titleInput;

  const hasBrief = Boolean(task.brief) && task.brief !== task.title;
  const hasBothBriefAndContent = hasBrief && Boolean(task.content);
  const showBriefBody = hasBothBriefAndContent ? showBrief : hasBrief && !task.content;
  const hasDescription = showBriefBody || Boolean(task.content);

  return (
    <div
      data-testid="task-chat-header"
      className={cn(
        "flex flex-col gap-2 border-b border-line font-sans",
        descriptionOpen && hasDescription ? "pb-4" : "pb-2",
      )}
    >
      <h3 className="flex items-center gap-2 text-16 font-semibold text-t1">
        <span className="shrink-0 font-mono text-14 font-normal text-t3">
          #{String(task.number)}
        </span>
        <input
          type="text"
          aria-label="Task title"
          {...inputProps}
          placeholder="Untitled"
          className="min-w-0 flex-1 border-0 bg-transparent p-0 text-16 font-semibold text-t1 outline-none placeholder:font-normal placeholder:text-t3/60"
          onChange={(event) => {
            onChange(event.target.value);
          }}
        />
        <TaskExternalConversationLink
          projectId={projectId}
          taskId={taskId}

          integrationOriginChannelKey={task.integrationOriginChannelKey}
        />
        {hasDescription ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="iconbtn size-6 shrink-0"
                  onClick={() => {
                    setUi((current) => ({ ...current, descriptionOpen: !current.descriptionOpen }));
                  }}
                  aria-expanded={descriptionOpen}
                  aria-label={descriptionOpen ? "Collapse description" : "Expand description"}
                />
              }
            >
              <ChevronDown
                className={cn(
                  "size-3.5 transition-transform duration-[var(--dur)]",
                  !descriptionOpen && "-rotate-90",
                )}
              />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {descriptionOpen ? "Collapse description" : "Expand description"}
            </TooltipContent>
          </Tooltip>
        ) : null}
        {descriptionOpen && hasBothBriefAndContent ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="iconbtn size-6 shrink-0 text-t3"
                  onClick={() => {
                    setUi((current) => ({ ...current, showBrief: !current.showBrief }));
                  }}
                  aria-label={showBrief ? "Show details" : "Show original brief"}
                />
              }
            >
              {showBrief ? <FileText className="size-3.5" /> : <AlignLeft className="size-3.5" />}
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {showBrief ? "Show details" : "Show original brief"}
            </TooltipContent>
          </Tooltip>
        ) : null}
      </h3>
      {!descriptionOpen ? null : showBriefBody ? (
        <MarkdownView
          className="text-15 text-t1"
          value={task.brief.trimEnd()}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={task.baseBranch ?? defaultBranch}
        />
      ) : task.content ? (
        <MarkdownView
          className="text-15 text-t1"
          value={task.content.trimEnd()}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={task.baseBranch ?? defaultBranch}
        />
      ) : null}
    </div>
  );
}
