"use client";

import { Plus, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { trpc } from "@/components/providers";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { PendingIcon } from "@/components/ui/pending-icon";

/**
 * The `+` on the sidebar Agents title: adds a project role that is not on the
 * task yet. Hidden when no role can join.
 */
export function SidebarAddColleague({
  projectId,
  taskId,
}: {
  projectId: string;
  taskId: string;
  agentCount: number;
  phase: string | undefined;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const joinable = trpc.task.joinableRolesSlice.useQuery({ projectId, taskId });
  const { refetch } = joinable;
  const addColleague = trpc.task.addColleague.useMutation({
    onSuccess: () => {
      void refetch();
    },
    onError: (error) => toast.error(error.message),
  });
  const roles = joinable.data?.roles ?? [];
  if (roles.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="sidebar-agents-add"
            aria-label="Add a colleague"
            disabled={!readiness.canControlAgents}
            className="iconbtn size-5 text-t3 disabled:opacity-50"
          />
        }
      >
        <Plus className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {roles.map((role) => (
          <DropdownMenuItem
            key={role.id}
            data-testid={`sidebar-agents-add-${role.id}`}
            className="flex-col items-start gap-0.5 py-1.5 whitespace-normal"
            disabled={
              !readiness.canControlAgents ||
              (addColleague.isPending && addColleague.variables.roleId === role.id)
            }
            onClick={() => {
              if (!readiness.canControlAgents || addColleague.isPending) return;
              addColleague.mutate({ projectId, taskId, roleId: role.id });
            }}
          >
            <span className="flex items-center gap-1 text-t1">
              <PendingIcon
                pending={addColleague.isPending && addColleague.variables.roleId === role.id}
                icon={Plus}
                className="size-3.5"
              />
              {role.name}
              {role.isValidator && (
                <ShieldCheck className="size-3 text-t3" aria-label="Validator" />
              )}
            </span>
            {role.description && (
              // Lined up under the name, past the 14px icon and its gap.
              <span className="line-clamp-2 pl-[18px] text-12 text-t3">{role.description}</span>
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
