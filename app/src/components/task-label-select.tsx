"use client";

import { ChevronDown, Tag, TagX } from "lucide-react";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useTaskSettingSources } from "@/hooks/use-task-setting-source";
import type { AsyncWriteQueue } from "@/lib/async-write-queue";
import { trpc } from "@/components/providers";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const NO_LABEL = "";

/**
 * The task's backlog label: a `--tint` chip with a chevron when set, a bare
 * tag icon (tooltip "Label") when not — an unset label is an offer, not a
 * value worth a word. Picking a value calls `task.setLabel`; the card frame
 * that write publishes updates every view of the task.
 */
export function TaskLabelSelect({
  projectId,
  taskId,
  labelId,
  disabled = false,
  className,
  queue,
}: {
  projectId: string;
  taskId: string;
  labelId: string | null;
  disabled?: boolean;
  className?: string;
  queue?: AsyncWriteQueue;
}) {
  const { data: labels } = trpc.taskLabel.list.useQuery({ projectId });
  const setLabel = trpc.task.setLabel.useMutation();
  const settings = useTaskSettingSources(projectId, taskId);
  const control = useAsyncControl({
    key: `label:${taskId}`,
    value: labelId,
    queue,
    ...settings.snapshot(() => settings.readSnapshot()?.labelId),
    commit: async (next) => {
      if (disabled) throw new Error("Task label cannot be edited");
      const kind = settings.readSnapshot()?.kind;
      if (kind && kind !== "regular" && kind !== "goal")
        throw new Error("Only regular and goal tasks can have a label");
      await setLabel.mutateAsync({ projectId, taskId, labelId: next });
    },
  });
  const current = labels?.find((label) => label.id === control.value) ?? null;

  return (
    <DropdownMenu>
      {current ? (
        <DropdownMenuTrigger
          disabled={disabled}
          {...control.asyncProps}
          data-testid="task-label-select"
          aria-label={`Label: ${current.name}`}
          className={cn(
            // A phone wraps a long label rather than clipping it: the label is
            // how the task is filed, and half of it says nothing.
            "inline-flex h-5.5 max-w-48 min-w-0 shrink cursor-pointer items-center gap-0.75 rounded-[var(--radius-6)] bg-tint pr-1 pl-2 text-13 text-t2 outline-none hover:bg-sel hover:text-t1 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-50 data-popup-open:bg-sel max-sm:h-auto max-sm:min-h-5.5 max-sm:max-w-full max-sm:py-0.5",
            className,
          )}
        >
          <span className="min-w-0 truncate max-sm:whitespace-normal max-sm:break-words max-sm:text-left">
            {current.name}
          </span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-t3" />
        </DropdownMenuTrigger>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                disabled={disabled}
                {...control.asyncProps}
                data-testid="task-label-select"
                aria-label="Add label"
                className={cn(
                  "iconbtn size-6 text-t3 disabled:cursor-not-allowed disabled:opacity-50",
                  className,
                )}
              />
            }
          >
            <Tag aria-hidden className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="bottom">Label</TooltipContent>
        </Tooltip>
      )}
      <DropdownMenuContent align="start" data-testid="task-label-select-menu">
        <DropdownMenuRadioGroup
          value={control.value ?? NO_LABEL}
          onValueChange={(value: string) => {
            const next = value === NO_LABEL ? null : value;
            if (!disabled) void control.set(next);
          }}
        >
          <DropdownMenuRadioItem value={NO_LABEL} icon={TagX} data-testid="task-label-option-none">
            No label
          </DropdownMenuRadioItem>
          {labels != null && labels.length > 0 ? <DropdownMenuSeparator /> : null}
          {(labels ?? []).map((label) => (
            <DropdownMenuRadioItem
              key={label.id}
              value={label.id}
              icon={Tag}
              data-testid={`task-label-option-${label.id}`}
            >
              {label.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
