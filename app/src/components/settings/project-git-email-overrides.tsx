"use client";

import { getQueryKey } from "@trpc/react-query";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncControl } from "@/hooks/use-async-control";

import type { inferRouterOutputs } from "@trpc/server";
import { BlurEdit } from "@/components/ui/blur-edit";
import { trpc } from "@/components/providers";
import { PickerButton, PickerChevron } from "@/components/ui/picker-trigger";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SettingsEmpty, SettingsLoading } from "@/components/ui/settings";
import type { AppRouter } from "@/server/trpc/router";

type ProjectGitEmail = inferRouterOutputs<AppRouter>["user"]["listProjectGitEmails"][number];

export function ProjectGitEmailOverrides({ globalEmail }: { globalEmail: string }) {
  const projects = trpc.user.listProjectGitEmails.useQuery();

  let overrideCount = 0;
  const groups = new Map<string, { slug: string; projects: ProjectGitEmail[] }>();
  for (const project of projects.data ?? []) {
    if (project.gitEmail !== null) overrideCount++;
    const row = project;
    const group = groups.get(project.accountId);
    if (group) group.projects.push(row);
    else groups.set(project.accountId, { slug: project.accountSlug, projects: [row] });
  }

  return (
    <Popover>
      <PopoverTrigger
        render={<PickerButton className="shrink-0" />}
        data-testid="account-git-email-overrides"
        aria-label="Project git email overrides"
        title="Project git email overrides"
      >
        {overrideCount > 0 && (
          <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-11 leading-none text-primary">
            {overrideCount} overridden
          </span>
        )}
        <PickerChevron />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Project git email overrides"
        data-testid="account-git-email-overrides-popover"
        maxHeight="24rem"
        maxWidth="calc(100vw - 2rem)"
        className="w-96"
      >
        <div className="px-1">
          <h3 className="text-14 font-medium text-t1">Project git email overrides</h3>
          <p className="text-12 text-t3">Leave blank to use your global git email.</p>
        </div>
        {projects.isPending ? (
          <SettingsLoading />
        ) : projects.isError && groups.size === 0 ? (
          <p className="px-1 text-13 text-t3">Could not load projects.</p>
        ) : groups.size === 0 ? (
          <SettingsEmpty
            title="No projects"
            description="Join or create a project to set an override."
          />
        ) : (
          Array.from(groups, ([accountId, group]) => (
            <section
              key={accountId}
              data-testid={`account-git-email-override-org-${group.slug}`}
              className="flex flex-col gap-1"
            >
              <h4 className="sect truncate px-1" title={group.slug}>
                {group.slug}
              </h4>
              {group.projects.map((project) => (
                <ProjectGitEmailField
                  key={project.projectId}
                  project={project}
                  globalEmail={globalEmail}
                />
              ))}
            </section>
          ))
        )}
      </PopoverContent>
    </Popover>
  );
}

function ProjectGitEmailField({
  project,
  globalEmail,
}: {
  project: ProjectGitEmail;
  globalEmail: string;
}) {
  const utils = trpc.useUtils();
  const mutation = trpc.user.setProjectGitEmail.useMutation();
  const source = useSettingSource(
    getQueryKey(trpc.user.listProjectGitEmails, undefined, "query"),
    () =>
      utils.user.listProjectGitEmails.getData()?.find((row) => row.projectId === project.projectId)
        ?.gitEmail,
  );
  const email = useAsyncControl({
    key: `${project.projectId}:git-email`,
    value: project.gitEmail,
    ...source,
    commit: (gitEmail) => mutation.mutateAsync({ projectId: project.projectId, gitEmail }),
  });

  return (
    <label className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-2 px-1">
      <span className="truncate text-13 text-t1" title={project.projectSlug}>
        {project.projectSlug}
      </span>
      <BlurEdit
        className="field w-full"
        data-testid={`account-git-email-override-${project.projectSlug}`}
        aria-label={`Git email for ${project.accountSlug}/${project.projectSlug}`}
        type="email"
        autoComplete="off"
        spellCheck={false}
        placeholder={globalEmail}
        value={email.value ?? ""}
        {...email.asyncProps}
        save={(raw) => email.set(raw.trim().toLowerCase() || null)}
      />
    </label>
  );
}
