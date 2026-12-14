"use client";

import { Check } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { InlineEdit } from "@/components/ui/inline-edit";
import { INLINE_SAVE_GUTTER, InlineSaveCheck } from "@/components/ui/inline-save-check";
import {
  SettingsField,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useProjectSetting, useProjectSettingSource } from "@/hooks/use-project-setting";
import { Textarea } from "@/components/ui/textarea";
import { PROJECT_DESCRIPTION_MAX } from "@/lib/project-description";
import { SLUG_REGEX } from "@/lib/slug-regex";
import { cn } from "@/lib/utils";

/** The project's slug and the context every agent starts with. */
export function ProjectSettingsProject({ projectId }: { projectId: string }) {
  const [decideRename, setDecideRename] = useState<((approved: boolean) => void) | null>(null);
  const { data: project, isLoading } = trpc.project.get.useQuery({ id: projectId });
  const slugSource = useProjectSettingSource(projectId, (row) => row.slug);
  const rename = trpc.project.update.useMutation();

  function finishRename(approved: boolean): void {
    decideRename?.(approved);
    setDecideRename(null);
  }

  return (
    <SettingsSection
      title="Project"
      description="What this project is, and the context every agent starts with."
      data-testid="settings-project-identity"
    >
      {isLoading || !project ? (
        <SettingsLoading />
      ) : (
        <>
          <SettingsRow label="Project slug" htmlFor="project-slug">
            <InlineEdit
              id="project-slug"
              {...slugSource}
              value={project.slug}
              save={(slug: string) => rename.mutateAsync({ id: projectId, slug })}
              requestSave={(slug: string, decide: (approved: boolean) => void) => {
                if (!slug || !SLUG_REGEX.test(slug)) {
                  if (slug) toast.error("Slug must be lowercase letters/digits, hyphen-separated.");
                  decide(false);
                  return;
                }
                setDecideRename(() => decide);
              }}
              placeholder="my-project"
              ariaLabel="Project slug"
            />
          </SettingsRow>
          <DescriptionEditor
            key={projectId}
            projectId={projectId}
            accountId={project.accountId}
            initialDescription={project.description}
          />
        </>
      )}
      <AlertDialog
        open={decideRename !== null}
        onOpenChange={(open) => {
          if (!open) finishRename(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rename this project?</AlertDialogTitle>
            <AlertDialogDescription>
              Existing unc:// links in prose, plan bodies, and chat will not be rewritten. Anyone
              who follows an old link will get nothing.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="project-slug-rename-confirm"
              disabled={rename.isPending}
              onClick={() => {
                if (!rename.isPending) finishRename(true);
              }}
            >
              <PendingIcon pending={rename.isPending} icon={Check} />
              Rename project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

/** The one control here a label-left/control-right row cannot hold, so it sits
 *  under the rows as a `SettingsField`. Ctrl/Cmd+Enter or the check inside the
 *  box saves; plain Enter is a newline. */
function DescriptionEditor({
  projectId,
  accountId,
  initialDescription,
}: {
  projectId: string;
  accountId: string;
  initialDescription: string | null;
}) {
  const utils = trpc.useUtils();
  const [draft, setDraft] = useState<string>();
  const setting = useProjectSetting(
    projectId,
    "description",
    initialDescription,
    (row) => row.description,
    (value) => ({ description: value ?? "" }),
  );
  const description = draft ?? setting.value ?? "";
  const normalized = description.trim() || null;
  const saving = setting.state === "saving";
  const unchanged = normalized === setting.getAcknowledged();
  const dirty = normalized !== setting.value;
  const overLimit = description.length > PROJECT_DESCRIPTION_MAX;

  function save(): void {
    if (saving || unchanged || overLimit) return;
    void setting.set(normalized).then(({ ok }) => {
      if (!ok) return;
      setDraft((current) => (current === description ? undefined : current));
      void utils.project.list.invalidate();
      void utils.project.listForAccount.invalidate({ accountId });
    });
  }

  return (
    <SettingsField
      label="Description"
      htmlFor="project-description"
      trailing={
        <span className="text-12 text-t3">
          {description.length}/{String(PROJECT_DESCRIPTION_MAX)}
        </span>
      }
    >
      <div className="relative">
        <Textarea
          id="project-description"
          data-testid="settings-project-description"
          value={description}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              save();
            }
          }}
          maxLength={PROJECT_DESCRIPTION_MAX}
          rows={4}
          placeholder="Agents read this to understand the project: what it is and what they will work on"
          className={cn(dirty && INLINE_SAVE_GUTTER)}
          {...setting.asyncProps}
        />
        {dirty && (
          <InlineSaveCheck
            placement="end"
            data-testid="settings-project-description-save"
            disabled={saving || overLimit}
            onSave={save}
          />
        )}
      </div>
    </SettingsField>
  );
}
