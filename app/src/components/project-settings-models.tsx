"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { getQueryKey } from "@trpc/react-query";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useProjectSetting, useProjectSettingSource } from "@/hooks/use-project-setting";

import { useMemo, useState, type SyntheticEvent } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { errorText } from "@/lib/error-text";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import { ModelMatchDescription } from "@/components/model-match-description";
import { ProjectSettingsRuleSections } from "@/components/project-settings-rules";
import { ProjectSettingsHarnesses } from "@/components/project-settings-harnesses";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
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
import {
  SettingsAddButton,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";
import { TableCell, TableRow } from "@/components/ui/table";
import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  DEFAULT_MAX_COMPACTIONS,
  MAX_AUTO_COMPACT_TOKENS,
  MAX_MAX_COMPACTIONS,
  MIN_AUTO_COMPACT_TOKENS,
  MIN_MAX_COMPACTIONS,
} from "@/lib/model-compaction-policy";
import {
  DEFAULT_VALIDATOR_MAX_TODOS,
  MAX_VALIDATOR_MAX_TODOS,
  MIN_VALIDATOR_MAX_TODOS,
} from "@/lib/project-session-policy";
import type { AppRouter } from "@/server/trpc/router";

type RouterOutput = inferRouterOutputs<AppRouter>;
type ProjectModel = RouterOutput["rules"]["listProjectModels"][number];

const MODEL_MATCH_MAX = 255;

const MODEL_COLUMNS = [
  { key: "modelMatch", label: "Model contains", className: "w-full" },
  { key: "autoCompact", label: "Auto compact" },
  { key: "maxCompactions", label: "Max compactions" },
  { key: "enabled", label: "Enabled" },
];

function ProjectModelForm({
  projectId,
  policy,
  onDone,
  onCancel,
  onDelete,
}: {
  projectId: string;
  policy: ProjectModel | null;
  onDone: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const utils = trpc.useUtils();
  const [savedId, setSavedId] = useState(policy?.id);
  const [modelMatch, setModelMatch] = useState(policy?.modelMatch ?? "");
  const [autoCompactDraft, setAutoCompactDraft] = useState(
    String((policy?.autoCompactTokens ?? DEFAULT_AUTO_COMPACT_TOKENS) / 1_000),
  );
  const [maxCompactionsDraft, setMaxCompactionsDraft] = useState(
    String(policy?.maxCompactions ?? DEFAULT_MAX_COMPACTIONS),
  );
  const autoCompactK = Number(autoCompactDraft.trim());
  const maxCompactions = Number(maxCompactionsDraft.trim());
  const submission = useEditorSubmission(`${projectId}:model:${policy?.id ?? "new"}`);
  const create = trpc.rules.createProjectModel.useMutation();
  const update = trpc.rules.updateProjectModel.useMutation();
  const pending = submission.asyncProps["data-async"] === "saving";
  const valid =
    modelMatch.length <= MODEL_MATCH_MAX &&
    Number.isInteger(autoCompactK) &&
    autoCompactK >= MIN_AUTO_COMPACT_TOKENS / 1_000 &&
    autoCompactK <= MAX_AUTO_COMPACT_TOKENS / 1_000 &&
    Number.isInteger(maxCompactions) &&
    maxCompactions >= MIN_MAX_COMPACTIONS &&
    maxCompactions <= MAX_MAX_COMPACTIONS;

  function submit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (pending) return;
    if (!valid) return;
    const values = {
      projectId,
      modelMatch,
      autoCompactTokens: autoCompactK * 1_000,
      maxCompactions,
    };
    submission.submit(async () => {
      try {
        if (savedId) await update.mutateAsync({ ...values, id: savedId });
        else {
          const created = await create.mutateAsync(values);
          setSavedId(created.id);
        }
        await utils.rules.listProjectModels.invalidate({ projectId });
        if (submission.matches()) onDone();
      } catch (error) {
        toast.error(errorText(error, "Could not save model policy"));
        throw error;
      }
    });
  }

  return (
    <form
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="project-model-form"
    >
      <SettingsRow
        label="Model contains"
        htmlFor="project-model-match"
        description={<ModelMatchDescription projectId={projectId} value={modelMatch} />}
      >
        <InlineEdit
          id="project-model-match"
          value={modelMatch}
          onChange={(next) => {
            setModelMatch(next.slice(0, MODEL_MATCH_MAX));
          }}
          {...submission.asyncProps}
          placeholder="All models"
          ariaLabel="Model contains"
          className="font-mono"
        />
      </SettingsRow>
      <SettingsRow
        label="Auto compact"
        htmlFor="project-model-auto-compact"
        description={`Context size that triggers compaction, in thousands of tokens (${String(MIN_AUTO_COMPACT_TOKENS / 1_000)}–${String(MAX_AUTO_COMPACT_TOKENS / 1_000)}).`}
      >
        <InlineEdit
          id="project-model-auto-compact"
          value={autoCompactDraft}
          onChange={setAutoCompactDraft}
          {...submission.asyncProps}
          placeholder={String(DEFAULT_AUTO_COMPACT_TOKENS / 1_000)}
          ariaLabel="Auto compact"
        />
      </SettingsRow>
      <SettingsRow
        label="Max compactions"
        htmlFor="project-model-max-compactions"
        description={`Completed compactions a session may accept (${String(MIN_MAX_COMPACTIONS)}–${String(MAX_MAX_COMPACTIONS)}).`}
      >
        <InlineEdit
          id="project-model-max-compactions"
          value={maxCompactionsDraft}
          onChange={setMaxCompactionsDraft}
          {...submission.asyncProps}
          placeholder={String(DEFAULT_MAX_COMPACTIONS)}
          ariaLabel="Max compactions"
        />
      </SettingsRow>
      <SettingsFormActions
        submitLabel={savedId ? "Save" : "Create"}
        pending={pending}
        disabled={!valid}
        onCancel={onCancel}
      >
        {onDelete ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="project-model-delete"
            disabled={pending}
            onClick={onDelete}
          >
            Remove
          </button>
        ) : null}
      </SettingsFormActions>
    </form>
  );
}

export function ProjectSettingsModels({ projectId }: { projectId: string }) {
  const subview = useSettingsSubview();
  const utils = trpc.useUtils();
  const { data: project, isLoading: projectLoading } = trpc.project.get.useQuery({ id: projectId });
  const modelsQuery = trpc.rules.listProjectModels.useQuery({ projectId });
  const [deleteTarget, setDeleteTarget] = useState<ProjectModel | null>(null);
  const quota = useProjectSetting(
    projectId,
    "auto-resume",
    project?.autoResumeOnQuota ?? false,
    (row) => row.autoResumeOnQuota,
    (value) => ({ autoResumeOnQuota: value }),
  );
  const maxSource = useProjectSettingSource(projectId, (row) => String(row.validatorMaxTodos));
  const updateProject = trpc.project.update.useMutation();
  const invalidateModels = async (): Promise<void> => {
    await utils.rules.listProjectModels.invalidate({ projectId });
  };
  const deleteModel = trpc.rules.deleteProjectModel.useMutation({
    onSuccess: async () => {
      setDeleteTarget(null);
      // The override was open in the edit subview; it no longer exists.
      subview?.close();
      await invalidateModels();
    },
    onError: (error) => toast.error(error.message),
  });

  const policies = useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);

  function openModelForm(policy: ProjectModel | null): void {
    subview?.open({
      title: policy ? "Edit model override" : "Add model override",
      content: (
        <ProjectModelForm
          projectId={projectId}
          policy={policy}
          onDone={() => {
            subview.close();
          }}
          onCancel={() => {
            subview.close();
          }}
          onDelete={
            policy
              ? () => {
                  setDeleteTarget(policy);
                }
              : undefined
          }
        />
      ),
    });
  }

  const validatorMaxTodos = project?.validatorMaxTodos ?? DEFAULT_VALIDATOR_MAX_TODOS;

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        title="Agent sessions"
        description="Configure quota recovery and validator session recycling."
      >
        {projectLoading || !project ? (
          <SettingsLoading />
        ) : (
          <>
            <SettingsRow
              label="Auto-resume agents after quota reset"
              description="Resume paused agents once API quota is replenished."
              htmlFor="models-auto-resume"
            >
              <Switch
                id="models-auto-resume"
                checked={quota.value}
                {...quota.asyncProps}
                onCheckedChange={(value) => {
                  void quota.set(value);
                }}
              />
            </SettingsRow>
            <SettingsRow
              label="Validator context limit"
              description={`Start a fresh validator session after it completes this many todos (${String(MIN_VALIDATOR_MAX_TODOS)}–${String(MAX_VALIDATOR_MAX_TODOS)}).`}
              htmlFor="models-validator-max-todos"
            >
              <InlineEdit
                id="models-validator-max-todos"
                value={String(validatorMaxTodos)}
                {...maxSource}
                save={(raw: string) => {
                  const parsed = Number(raw);
                  if (!raw.trim() || !Number.isFinite(parsed))
                    throw new Error("Enter a validator context limit.");
                  const value = Math.min(
                    MAX_VALIDATOR_MAX_TODOS,
                    Math.max(MIN_VALIDATOR_MAX_TODOS, Math.floor(parsed)),
                  );
                  return updateProject.mutateAsync({ id: projectId, validatorMaxTodos: value });
                }}
                placeholder={String(DEFAULT_VALIDATOR_MAX_TODOS)}
                ariaLabel="Validator context limit"
              />
            </SettingsRow>
          </>
        )}
      </SettingsSection>

      <SettingsSection
        title="Model compaction"
        description="Overrides match comma-separated text in model IDs. The longest matching entry in an enabled override wins; other models use the defaults."
        action={
          <SettingsAddButton
            label="Add override"
            data-testid="settings-add-project-model"
            onClick={() => {
              openModelForm(null);
            }}
          />
        }
        data-testid="settings-project-models-section"
      >
        {modelsQuery.isLoading ? (
          <SettingsLoading />
        ) : policies.length === 0 ? null : (
          <SettingsTable columns={MODEL_COLUMNS} data-testid="project-models-table">
            {policies.map((policy) => (
              <TableRow
                key={policy.id}
                data-testid="project-model-row"
                // The row IS the edit action; the Enabled switch
                // is a row control, so `rowActivation` leaves it alone.
                className="cursor-pointer"
                {...rowActivation(() => {
                  openModelForm(policy);
                })}
              >
                <TableCell
                  className="mono name w-full max-w-0 truncate"
                  title={policy.modelMatch || "All models"}
                >
                  {policy.modelMatch || "All models"}
                </TableCell>
                <TableCell>{policy.autoCompactTokens / 1_000}k</TableCell>
                <TableCell>{policy.maxCompactions}</TableCell>
                <TableCell>
                  <PolicyEnabled projectId={projectId} policy={policy} />
                </TableCell>
              </TableRow>
            ))}
          </SettingsTable>
        )}
      </SettingsSection>

      <ProjectSettingsHarnesses projectId={projectId} />

      <ProjectSettingsRuleSections projectId={projectId} variant="models" />

      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open && !deleteModel.isPending) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove model override?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? `${deleteTarget.modelMatch || "All models"} will return to the 300k token and 3 compaction defaults.`
                : "This model will return to the defaults."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteModel.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteModel.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (deleteTarget) {
                  deleteModel.mutate({ projectId, id: deleteTarget.id });
                }
              }}
            >
              <PendingIcon pending={deleteModel.isPending} icon={Trash2} />
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function PolicyEnabled({ projectId, policy }: { projectId: string; policy: ProjectModel }) {
  const utils = trpc.useUtils();
  const input = { projectId };
  const source = useSettingSource(
    getQueryKey(trpc.rules.listProjectModels, input, "query"),
    () =>
      utils.rules.listProjectModels.getData(input)?.find((row) => row.id === policy.id)?.enabled,
  );
  const mutation = trpc.rules.toggleProjectModel.useMutation();
  const enabled = useAsyncControl({
    key: `${projectId}:${policy.id}:enabled`,
    value: policy.enabled,
    ...source,
    commit: (next) => mutation.mutateAsync({ projectId, id: policy.id, enabled: next }),
  });
  return (
    <Switch
      checked={enabled.value}
      {...enabled.asyncProps}
      aria-label={`${enabled.value ? "Disable" : "Enable"} ${policy.modelMatch || "all models"}`}
      onCheckedChange={(next) => {
        void enabled.set(next);
      }}
    />
  );
}
