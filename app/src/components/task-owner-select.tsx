"use client";

import { ChevronDown } from "lucide-react";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useTaskSettingSources } from "@/hooks/use-task-setting-source";
import type { AsyncWriteQueue } from "@/lib/async-write-queue";
import { orderSidebarMembers } from "@/lib/sidebar-members";
import { cn } from "@/lib/utils";
import { trpc } from "@/components/providers";
import { UserAvatar } from "@/components/user-avatar";
import { useViewer } from "@/contexts/viewer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * The setup task's owner: the account member it runs as. The trigger is the
 * owner's avatar and name; picking a teammate calls `task.setOwner`, and the
 * card frame that write publishes updates every view of the task. Renders
 * nothing in a single-member account, where there is no one to hand it to.
 */
export function TaskOwnerSelect({
  projectId,
  taskId,
  accountId,
  ownerId,
  disabled = false,
  queue,
}: {
  projectId: string;
  taskId: string;
  accountId: string;
  ownerId: string;
  disabled?: boolean;
  queue?: AsyncWriteQueue;
}) {
  const viewerId = useViewer()?.id ?? "";
  const { data: members } = trpc.member.list.useQuery({ accountId });
  const setOwner = trpc.task.setOwner.useMutation();
  const settings = useTaskSettingSources(projectId, taskId);
  const control = useAsyncControl({
    key: `owner:${taskId}`,
    value: ownerId,
    queue,
    ...settings.snapshot(() => settings.readSnapshot()?.createdBy),
    commit: async (next) => {
      if (disabled) throw new Error("Task owner cannot be edited");
      await setOwner.mutateAsync({ projectId, taskId, userId: next });
    },
  });
  if (!members || members.length <= 1) return null;
  const current = members.find((member) => member.userId === control.value);
  const name = current?.name ?? "Unknown member";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        {...control.asyncProps}
        data-testid="task-setup-owner"
        aria-label={`Owner: ${name}`}
        className={cn(
          "inline-flex h-7 max-w-48 min-w-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-6)] px-1.5 text-13 text-t2 outline-none hover:bg-sel hover:text-t1 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-50 data-popup-open:bg-sel",
        )}
      >
        <UserAvatar name={name} image={current?.image} className="size-5 shrink-0" />
        {/* A phone keeps the meta row for the label: the avatar names the owner. */}
        <span className="min-w-0 truncate max-sm:hidden">{name}</span>
        <ChevronDown aria-hidden className="size-3 shrink-0 text-t3" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" minWidth="11rem" data-testid="task-setup-owner-menu">
        <DropdownMenuRadioGroup
          value={control.value}
          onValueChange={(value: string) => {
            if (!disabled && value !== control.value) void control.set(value);
          }}
        >
          {orderSidebarMembers(members, viewerId).map((member) => (
            <DropdownMenuRadioItem
              key={member.userId}
              value={member.userId}
              data-testid={`task-setup-owner-option-${member.userId}`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <UserAvatar name={member.name} image={member.image} className="size-5 shrink-0" />
                <span className="min-w-0 truncate">
                  {member.userId === viewerId ? `${member.name} (you)` : member.name}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
