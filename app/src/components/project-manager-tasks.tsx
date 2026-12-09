"use client";

import { Settings } from "lucide-react";
import { isManagerKind } from "@/lib/manager-task";
import { trpc } from "@/components/providers";
import { TaskRow } from "@/components/app-sidebar-left";
import { allManagerSetupStepsDone, ManagerSetupSteps } from "@/components/manager-setup-steps";
import { QuickCreateForm } from "@/components/quick-create-form";
import { useSettingsModal } from "@/contexts/settings-modal";
import { useNormalizedTaskList } from "@/hooks/use-task-entity-cache";
import { sidebarTaskListInput } from "@/lib/sidebar-task-list";

const noop = () => {
  /* the composer is inline; there is no host to close */
};

/**
 * Project home: header, the Manager composer, "Getting started" when it adds
 * something, then the open Manager tasks with the onboarding ones first.
 */
export function ProjectManagerTasks({ projectId }: { projectId: string }) {
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const { data: tasks } = useNormalizedTaskList(sidebarTaskListInput(projectId));
  const { data: home } = trpc.project.managerHome.useQuery(
    { projectId },
    { refetchOnMount: "always" },
  );
  const open = tasks?.filter((task) => isManagerKind(task) && task.phase !== "closed") ?? [];
  // Open/closed comes from the live task list, so closing the last onboarding
  // task brings the steps back without refetching `managerHome`.
  const onboardingOrder = new Map(home?.onboardingTaskIds.map((id, i) => [id, i]) ?? []);
  const onboarding = open
    .filter((task) => onboardingOrder.has(task.id))
    .sort((a, b) => (onboardingOrder.get(a.id) ?? 0) - (onboardingOrder.get(b.id) ?? 0));
  const managers = [...onboarding, ...open.filter((task) => !onboardingOrder.has(task.id))];
  // The steps repeat what the onboarding tasks do, so they wait until those close.
  const showSteps =
    home !== undefined &&
    onboarding.length === 0 &&
    !allManagerSetupStepsDone(home.steps, home.memoryEnabled);
  const { openProjectSettings } = useSettingsModal();
  return (
    <div className="surface-page flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-4 py-4 sm:px-8 sm:py-6 lg:px-12">
        <header className="flex flex-col gap-1.5 border-b border-line pb-5">
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-15 text-t1">{project?.slug}</h1>
            <button
              type="button"
              onClick={() => {
                openProjectSettings(projectId);
              }}
              className="iconbtn size-7"
              title="Project settings"
              data-testid="project-page-settings"
            >
              <Settings className="size-4" />
              <span className="sr-only">Project settings</span>
            </button>
          </div>
          {project?.description ? (
            <p className="text-13 text-t2" data-testid="project-page-description">
              {project.description}
            </p>
          ) : null}
        </header>
        <section className="flex flex-col gap-2.5 pt-5" data-testid="project-manager-composer">
          <QuickCreateForm projectId={projectId} open onClose={noop} managerOnly />
        </section>
        {/* The steps are what to ask the composer above, so they sit under it
            rather than under the list heading. */}
        {showSteps ? (
          <section className="pt-8" data-testid="project-manager-setup">
            <ManagerSetupSteps done={home.steps} memoryEnabled={home.memoryEnabled} />
          </section>
        ) : null}
        {managers.length > 0 ? (
          <section className="pt-8" data-testid="project-manager-tasks">
            <h2 className="shead mb-4">Manager tasks</h2>
            {managers.map((task) => (
              <TaskRow key={task.id} projectId={projectId} task={task} isActive={false} />
            ))}
          </section>
        ) : null}
      </div>
    </div>
  );
}
