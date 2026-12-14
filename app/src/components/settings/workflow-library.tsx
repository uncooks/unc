"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { SettingsLoading } from "@/components/ui/settings";

/**
 * Settings subview listing playbooks compatible with the project's repository setup.
 * Adding one also adds the playbooks it requires that the project lacks, and
 * reuses any role the project already has under the same name.
 */
export function WorkflowLibrary({ projectId }: { projectId: string }) {
  const utils = trpc.useUtils();
  const query = trpc.playbook.listForProject.useQuery({ projectId });
  const install = trpc.playbook.install.useMutation({
    onSuccess: async () => {
      toast.success("Workflow added");
      await Promise.all([
        utils.playbook.listForProject.invalidate({ projectId }),
        utils.role.list.invalidate({ projectId }),
        utils.workflow.list.invalidate(),
        utils.workflow.matrix.invalidate({ projectId }),
        utils.task.projectSetupSlice.invalidate(),
      ]);
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
  if (query.isLoading) return <SettingsLoading />;
  if (query.error)
    return (
      <div role="alert" className="py-3 text-13 text-destructive">
        {query.error.message}
      </div>
    );
  const playbooks = query.data ?? [];
  const byId = new Map(playbooks.map((playbook) => [playbook.id, playbook]));
  return (
    <div className="settings-col flex flex-col" data-testid="settings-workflow-library-list">
      {playbooks.map((playbook) => {
        const alsoAdds = playbook.requires
          .map((id) => byId.get(id))
          .filter((required) => required && !required.installed)
          .map((required) => required?.name);
        return (
          <div
            key={playbook.id}
            className="flex min-w-0 items-start gap-3 border-b border-line py-3 text-13"
            data-testid={`settings-library-row-${playbook.id}`}
          >
            <div className="min-w-0 flex-1">
              <div className="text-t1">{playbook.name}</div>
              <div className="text-t3">{playbook.summary}</div>
              <div className="mt-1 text-12 text-t3">
                Roles: {playbook.roles.map((role) => role.name).join(", ")}
                {!playbook.installed && alsoAdds.length > 0
                  ? ` · also adds ${alsoAdds.join(", ")}`
                  : ""}
              </div>
            </div>
            {playbook.installed ? (
              <span
                className="chip inactive shrink-0"
                data-testid={`settings-library-added-${playbook.id}`}
              >
                Added
              </span>
            ) : (
              <button
                type="button"
                className="btn btn-ghost shrink-0"
                disabled={install.isPending && install.variables.playbookId === playbook.id}
                data-testid={`settings-library-add-${playbook.id}`}
                onClick={() => {
                  install.mutate({ projectId, playbookId: playbook.id });
                }}
              >
                <PendingIcon
                  pending={install.isPending && install.variables.playbookId === playbook.id}
                  icon={Plus}
                />
                Add
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
