"use client";

import { ExternalLink } from "lucide-react";
import { trpc } from "@/components/providers";
import { useRouteEntities } from "@/contexts/route-entities";
import { useWorkflowLinkContext } from "@/contexts/workflow-link";
import { useSettingsModal } from "@/contexts/settings-modal";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from "@/components/ui/drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SkeletonRows } from "@/components/ui/skeleton";
import { useRoleLinkContext } from "@/contexts/role-link";

const drawerContentClass =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-line bg-content p-0 shadow-lg outline-none";

function WorkflowLinkDrawer({
  workflowId,
  projectId,
  onClose,
}: {
  workflowId: string;
  projectId: string;
  onClose: () => void;
}) {
  const { data: workflow, isLoading } = trpc.workflow.get.useQuery({ projectId, id: workflowId });
  const { data: roles } = trpc.role.list.useQuery({ projectId });
  const roleCtx = useRoleLinkContext();
  const { openProjectSettings } = useSettingsModal();

  const roleName = (id: string) => roles?.find((r) => r.id === id)?.name ?? id;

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
            <span className="min-w-0 flex-1 truncate">{workflow ? workflow.name : "Workflow"}</span>
          </DrawerTitle>
        </DrawerHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-4 px-4 py-4 text-sm">
            {!workflow ? (
              isLoading ? (
                <SkeletonRows className="gap-3" rowClassName="h-4" />
              ) : (
                <p className="text-xs text-t3">Workflow not found</p>
              )
            ) : (
              <>
                <section className="flex flex-col gap-1">
                  <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                    Coordinator
                  </div>
                  <button
                    type="button"
                    className="self-start text-left underline underline-offset-4 hover:text-t1 transition-colors"
                    onClick={() => {
                      roleCtx?.openRoleLink(workflow.coordinatorRoleId, { projectId });
                    }}
                  >
                    {roleName(workflow.coordinatorRoleId)}
                  </button>
                </section>
                {workflow.roleIds.length > 0 ? (
                  <section className="flex flex-col gap-1">
                    <div className="text-xs font-medium uppercase tracking-wider text-t3/70">
                      Worker roles
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {workflow.roleIds.map((id) => (
                        <button
                          key={id}
                          type="button"
                          className="rounded-md bg-secondary px-2 py-0.5 text-xs text-secondary-foreground hover:bg-secondary/80 transition-colors"
                          onClick={() => {
                            roleCtx?.openRoleLink(id, { projectId });
                          }}
                        >
                          {roleName(id)}
                        </button>
                      ))}
                    </div>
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

export function WorkflowLinkStack() {
  // Mounted in the shared app layout: route entities are undefined off task and
  // project pages, so an entry opened from there carries its own project.
  const { projectId: routeProjectId } = useRouteEntities();
  const ctx = useWorkflowLinkContext();

  if (!ctx || ctx.stack.length === 0) return null;

  return (
    <>
      {ctx.stack.map((target, i) => {
        const projectId = target.projectId ?? routeProjectId;
        if (!projectId) return null;
        return (
          <WorkflowLinkDrawer
            key={`${projectId}-${target.workflowId}-${String(i)}`}
            workflowId={target.workflowId}
            projectId={projectId}
            onClose={ctx.closeTop}
          />
        );
      })}
    </>
  );
}
