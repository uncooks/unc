"use client";

import { useProjectSetting } from "@/hooks/use-project-setting";
import { trpc } from "@/components/providers";
import { Switch } from "@/components/ui/switch";
import { BlurEdit } from "@/components/ui/blur-edit";
import { SettingsLoading, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { hasRepositoryCapability } from "@/lib/task-ui-capabilities";

const DEFAULT_RETENTION_DAYS = 30;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;

export function ProjectSettingsLimits({ projectId }: { projectId: string }) {
  const { data: project, isLoading } = trpc.project.get.useQuery({ id: projectId });
  const retention = useProjectSetting(
    projectId,
    "retention",
    project?.taskDataRetentionDays ?? null,
    (row) => row.taskDataRetentionDays,
    (value) => ({ taskDataRetentionDays: value }),
  );
  const cleanup = useProjectSetting(
    projectId,
    "cleanup",
    project?.cleanupCommand ?? null,
    (row) => row.cleanupCommand,
    (value) => ({ cleanupCommand: value }),
  );
  const retentionDays = retention.value;
  const retentionEnabled = retentionDays !== null;

  return (
    <SettingsSection
      title="Limits"
      description="Configure worktree cleanup and stale task retention."
    >
      {isLoading || !project ? (
        <SettingsLoading />
      ) : (
        <>
          {hasRepositoryCapability(project) ? (
            <SettingsRow
              label="Cleanup command"
              description="Run in an agent's worktree once it is done with it. Build artifacts are removed while the worktree, git state, and node_modules remain."
              htmlFor="limits-cleanup-command"
            >
              <BlurEdit
                id="limits-cleanup-command"
                value={cleanup.value ?? ""}
                {...cleanup.asyncProps}
                placeholder="cargo clean && pnpm -C app clean"
                className="w-full"
                save={(raw) => cleanup.set(raw.trim() || null)}
              />
            </SettingsRow>
          ) : null}
          <SettingsRow
            label="Clear stale tasks"
            description="Permanently delete completed or cancelled tasks, their uploads, and their conversations this many days after archival. Off keeps tasks, uploads, and conversations."
            htmlFor="limits-retention-toggle"
          >
            <div className="flex items-center gap-3">
              {retentionEnabled ? (
                <div className="flex items-center gap-1.5">
                  <BlurEdit
                    id="limits-retention-days"
                    aria-label="Retention days"
                    type="number"
                    min={MIN_RETENTION_DAYS}
                    max={MAX_RETENTION_DAYS}
                    value={String(retentionDays)}
                    {...retention.asyncProps}
                    className="w-20"
                    skipBlur={(next) =>
                      next instanceof HTMLElement && next.dataset.retentionToggle != null
                    }
                    save={(raw) => {
                      const parsed = Number(raw);
                      if (!raw.trim() || !Number.isFinite(parsed))
                        return Promise.resolve({ ok: true });
                      return retention.set(
                        Math.min(
                          MAX_RETENTION_DAYS,
                          Math.max(MIN_RETENTION_DAYS, Math.floor(parsed)),
                        ),
                      );
                    }}
                  />
                  <span className="text-xs text-t3">days</span>
                </div>
              ) : null}
              <Switch
                id="limits-retention-toggle"
                data-retention-toggle=""
                checked={retentionEnabled}
                {...retention.asyncProps}
                onCheckedChange={(value) => {
                  void retention.set(value ? (retentionDays ?? DEFAULT_RETENTION_DAYS) : null);
                }}
              />
            </div>
          </SettingsRow>
        </>
      )}
    </SettingsSection>
  );
}
