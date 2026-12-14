"use client";

import { ExternalLink } from "lucide-react";
import { trpc } from "@/components/providers";
import { MarkdownView } from "@/components/markdown-view";
import { useRouteEntities } from "@/contexts/route-entities";
import { useRoleLinkContext } from "@/contexts/role-link";
import { useSettingsModal } from "@/contexts/settings-modal";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from "@/components/ui/drawer";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SkeletonRows } from "@/components/ui/skeleton";
import { RoleAvatar } from "@/components/role-avatar";

const drawerContentClass =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-line bg-content p-0 shadow-lg outline-none";

function RoleLinkDrawer({
  roleId,
  projectId,
  taskId,
  onClose,
}: {
  roleId: string;
  projectId: string;
  /** Task the link was opened from, when on a task page — lets the role's
   *  system-prompt @-mentions resolve against that task's base branch rather
   *  than always falling back to the project default. */
  taskId?: string;
  onClose: () => void;
}) {
  const { openProjectSettings } = useSettingsModal();
  const { data: role, isLoading } = trpc.role.get.useQuery({ projectId, id: roleId });
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const { data: taskMeta } = trpc.task.taskMetaSlice.useQuery(
    { projectId, taskId: taskId ?? "" },
    { enabled: !!taskId },
  );

  return (
    <Drawer
      open
      direction="right"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DrawerContent className={drawerContentClass}>
        <DrawerHeader className="shrink-0 border-b border-line px-4 py-4 text-left">
          <DrawerTitle className="flex flex-wrap items-center gap-2">
            {role ? (
              <>
                <RoleAvatar
                  roleId={role.id}
                  avatarVariant={role.avatarVariant}
                  avatarImage={role.avatarImage}
                  name={role.name}
                  className="size-6"
                />
                <span className="min-w-0 flex-1 truncate">{role.name}</span>
                {role.isValidator ? (
                  <Badge className="shrink-0 font-mono text-[0.6rem] px-1 py-0">validator</Badge>
                ) : null}
              </>
            ) : (
              <span>Role</span>
            )}
          </DrawerTitle>
        </DrawerHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-4 px-4 py-4 text-sm">
            {!role ? (
              isLoading ? (
                <SkeletonRows className="gap-3" rowClassName="h-4" />
              ) : (
                <p className="text-xs text-t3">Role not found</p>
              )
            ) : (
              <>
                {role.description ? (
                  <section className="flex flex-col gap-1">
                    <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                      Description
                    </div>
                    <p className="whitespace-pre-wrap">{role.description}</p>
                  </section>
                ) : null}
                {role.systemPrompt ? (
                  <section className="flex flex-col gap-1">
                    <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                      System prompt
                    </div>
                    <MarkdownView
                      value={role.systemPrompt}
                      projectId={projectId}
                      taskId={taskId}
                      repoUrl={project?.repoUrl}
                      defaultBranch={taskMeta?.task.baseBranch ?? project?.defaultBranch}
                    />
                  </section>
                ) : null}
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      openProjectSettings(projectId, "workflows");
                    }}
                    className="inline-flex items-center gap-1.5 text-xs text-t3 underline underline-offset-4 transition-colors hover:text-t1"
                  >
                    <ExternalLink className="size-3" />
                    Open full settings
                  </button>
                </div>
              </>
            )}
          </div>
        </ScrollArea>
      </DrawerContent>
    </Drawer>
  );
}

export function RoleLinkStack() {
  // Present only on task/project pages — this component is mounted in the shared
  // app layout, so route entities are undefined everywhere else.
  const { projectId: routeProjectId, taskId: routeTaskId } = useRouteEntities();
  const ctx = useRoleLinkContext();

  if (!ctx || ctx.stack.length === 0) return null;

  return (
    <>
      {ctx.stack.map((target, i) => {
        const projectId = target.projectId ?? routeProjectId;
        if (!projectId) return null;
        return (
          <RoleLinkDrawer
            key={`${projectId}-${target.roleId}-${String(i)}`}
            roleId={target.roleId}
            projectId={projectId}
            taskId={target.taskId ?? routeTaskId}
            onClose={ctx.closeTop}
          />
        );
      })}
    </>
  );
}
