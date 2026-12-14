"use client";

import { useProjectSetting } from "@/hooks/use-project-setting";

import { trpc } from "@/components/providers";
import { ProjectSettingsRuleSections } from "@/components/project-settings-rules";
import { SettingsLoading, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { BlurEdit } from "@/components/ui/blur-edit";
import { Switch } from "@/components/ui/switch";
import {
  PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS,
  PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS,
} from "@/lib/pre-push-hook";
import { hasRepositoryCapability } from "@/lib/task-ui-capabilities";

const MIN_HOOK_MINUTES = PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS / 60;
const MAX_HOOK_MINUTES = PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS / 60;

export function ProjectSettingsBehavior({ projectId }: { projectId: string }) {
  const { data: project, isLoading } = trpc.project.get.useQuery({ id: projectId });
  const nudge = useProjectSetting(
    projectId,
    "merge-nudge",
    project?.nudgeOnMergeConflict ?? false,
    (row) => row.nudgeOnMergeConflict,
    (value) => ({ nudgeOnMergeConflict: value }),
  );
  const timeout = useProjectSetting(
    projectId,
    "hook-timeout",
    Math.round((project?.prePushHookTimeoutSeconds ?? 0) / 60),
    (row) => Math.round(row.prePushHookTimeoutSeconds / 60),
    (value) => ({ prePushHookTimeoutSeconds: value * 60 }),
  );

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        title="Nudges"
        description="Choose repository events that notify the coordinator."
      >
        {isLoading || !project ? (
          <SettingsLoading />
        ) : hasRepositoryCapability(project) ? (
          <>
            <SettingsRow
              label="Nudge coordinator on merge conflict"
              description="Deliver a nudge to the coordinator when a pull request has a merge conflict."
              htmlFor="behavior-nudge-conflict"
            >
              <Switch
                id="behavior-nudge-conflict"
                checked={nudge.value}
                {...nudge.asyncProps}
                onCheckedChange={(value) => {
                  void nudge.set(value);
                }}
              />
            </SettingsRow>
          </>
        ) : null}
      </SettingsSection>
      {project && hasRepositoryCapability(project) ? (
        <SettingsSection
          title="Pushes"
          description="Configure how the runtime pushes task branches."
        >
          <SettingsRow
            label="Pre-push hook timeout"
            description="The runtime runs the repository's pre-push hook before every push, without credentials. A hook still running at this limit is killed and the push fails."
            htmlFor="behavior-pre-push-timeout"
          >
            <div className="flex items-center gap-1.5">
              <BlurEdit
                id="behavior-pre-push-timeout"
                type="number"
                min={MIN_HOOK_MINUTES}
                max={MAX_HOOK_MINUTES}
                value={String(timeout.value)}
                {...timeout.asyncProps}
                className="w-20"
                save={(raw) => {
                  const parsed = Number(raw);
                  if (!raw.trim() || !Number.isFinite(parsed)) return Promise.resolve({ ok: true });
                  return timeout.set(
                    Math.min(MAX_HOOK_MINUTES, Math.max(MIN_HOOK_MINUTES, Math.floor(parsed))),
                  );
                }}
              />
              <span className="text-xs text-t3">min</span>
            </div>
          </SettingsRow>
        </SettingsSection>
      ) : null}
      <ProjectSettingsRuleSections projectId={projectId} variant="behavior" />
    </div>
  );
}
