"use client";
import {
  DEFAULT_BRANCH_NAME_TEMPLATE,
  previewBranchName,
  validateBranchNameTemplate,
} from "@/lib/branch-name-template";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";

import { useRef, useState, type ReactNode } from "react";
import { CircleHelp, RefreshCw } from "lucide-react";
import { trpc } from "@/components/providers";
import { cn } from "@/lib/utils";
import { useProjectSettingSource } from "@/hooks/use-project-setting";
import { useAsyncControl } from "@/hooks/use-async-control";
import { TemplateFieldEditor } from "@/components/template-field-editor";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { INLINE_SAVE_GUTTER, InlineSaveCheck } from "@/components/ui/inline-save-check";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  SettingsLoading,
  SettingsAttentionCallout,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import {
  BRANCH_RULES_UNCHECKED,
  settingsProblemMessage,
  type ConnectionProblem,
  type ProjectConnectionView,
} from "@/lib/connection-label";
import { ProjectRemotesSection } from "@/components/project-settings-remotes";

export function ProjectSettingsRepository({
  projectId,
}: {
  projectId: string;
  focusWebhook?: boolean;
}) {
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  if (project) return <ProjectRemotesSection key={project.id} project={project} />;
  return (
    <SettingsSection
      title="Repository & Git"
      description="Where this project's code lives and how agents authenticate to it."
    >
      <SettingsLoading />
    </SettingsSection>
  );
}

/**
 * What agents clone and push with, read-only: the policy's answer from the
 * server. An App or bot links to its row in org integrations. Each blocking
 * problem renders as a full-width callout under the row.
 */
export function ProjectConnectionRow({
  connection,
  failureStatus,
  onOpenIntegration,
  onRefresh,
  refreshing = false,
  problemText = settingsProblemMessage,
  openAnyIntegration = false,
}: {
  connection: ProjectConnectionView;
  failureStatus?: ReactNode;
  onOpenIntegration?: (integrationId: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** Copy for one blocking problem; the default names the project's Git token. */
  problemText?: (problem: ConnectionProblem) => string;
  /** Offer Open for an account PAT too, not only an App or bot. */
  openAnyIntegration?: boolean;
}) {
  const integrationId =
    openAnyIntegration || connection.kind === "github_app" || connection.kind === "gitlab_bot"
      ? connection.integrationId
      : null;
  return (
    <>
      <SettingsRow
        label="Connection"
        description="What agents clone and push with. Set in org integrations."
        className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
        data-testid="settings-connection-row"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="min-w-0 break-words text-14 text-t2"
            data-testid="settings-connection-label"
          >
            {connection.label}
          </span>
          {failureStatus}
          {onRefresh ? (
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              data-testid="settings-connection-refresh"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <PendingIcon pending={refreshing} icon={RefreshCw} className="size-3.5" />
              Refresh
            </button>
          ) : null}
          {integrationId && onOpenIntegration ? (
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              data-testid="settings-connection-open"
              onClick={() => {
                onOpenIntegration(integrationId);
              }}
            >
              Open →
            </button>
          ) : null}
        </span>
      </SettingsRow>
      {connection.warnings
        .filter((warning) => warning.code === BRANCH_RULES_UNCHECKED)
        .map((warning) => (
          <SettingsAttentionCallout
            key={warning.code}
            className="mb-2"
            data-testid={`settings-connection-warning-${warning.code}`}
          >
            {warning.message}
          </SettingsAttentionCallout>
        ))}
      {connection.problems.map((problem) => (
        <SettingsAttentionCallout
          key={problem.code}
          className="mb-2"
          data-testid={`settings-connection-problem-${problem.code}`}
        >
          {problemText(problem)}
        </SettingsAttentionCallout>
      ))}
    </>
  );
}

const BRANCH_NAME_TOKENS = [
  { path: "label", description: "Task label, or unc" },
  { path: "channel", description: "Originating issue number" },
  { path: "number", description: "Task number (required)" },
  { path: "slug", description: "Task slug" },
];

function normalizeBranchTemplate(value: string): string {
  const trimmed = value.trim();
  return trimmed === DEFAULT_BRANCH_NAME_TEMPLATE ? "" : trimmed;
}

export function BranchNameTemplateField({
  project,
}: {
  project: { id: string; branchNameTemplate: string | null };
}) {
  const update = trpc.project.update.useMutation();
  const remote = useAsyncControl({
    key: `${project.id}:branchNameTemplate`,
    value: project.branchNameTemplate ?? "",
    commit: (value: string) =>
      update.mutateAsync({ id: project.id, branchNameTemplate: value || null }),
    ...useProjectSettingSource(project.id, (row) => row.branchNameTemplate ?? ""),
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [serverError, setServerError] = useState<{ value: string; message: string } | null>(null);
  const composerRef = useRef<MilkdownComposerHandle | null>(null);
  const savingRef = useRef(false);
  const value = draft ?? remote.value;
  const validation = validateBranchNameTemplate(value);
  const error = suggestionsOpen
    ? null
    : (validation ?? (serverError?.value === value ? serverError.message : null));
  const dirty = normalizeBranchTemplate(value) !== normalizeBranchTemplate(remote.value);
  const pending = remote.state === "saving";
  const preview = validation ? null : previewBranchName(value);

  function change(next: string) {
    setDraft(next);
    setServerError((current) => (current?.value === next ? current : null));
  }

  async function save() {
    if (savingRef.current) return;
    const next = composerRef.current?.getMarkdown() ?? value;
    change(next);
    const normalized = normalizeBranchTemplate(next);
    if (validateBranchNameTemplate(next) || normalized === normalizeBranchTemplate(remote.value))
      return;
    setServerError(null);
    savingRef.current = true;
    try {
      const result = await remote.set(normalized);
      // Edits during the request may still be inside the Milkdown debounce.
      const live = composerRef.current?.getMarkdown();
      if (live !== undefined && live !== next) {
        setDraft(live);
      } else if (result.ok) {
        setDraft((current) => (current === next ? null : current));
      }
      if (!result.ok) {
        setServerError({
          value: next,
          message: errorText(result.error, "Could not save branch name template"),
        });
      }
    } finally {
      savingRef.current = false;
    }
  }

  return (
    <SettingsRow
      label={
        <span className="inline-flex items-center gap-1.5">
          <span>Branch names</span>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="iconbtn size-5 shrink-0 text-t3"
                  aria-label="About branch names"
                />
              }
            >
              <CircleHelp className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-64">
              unc force-pushes task branches; a name must not match a branch people create (only
              branches unc recorded are checked).
            </TooltipContent>
          </Tooltip>
        </span>
      }
      description="Task branch template. Type { to insert a token."
      className="flex-col items-stretch gap-1.5"
    >
      <div className="flex flex-col gap-1">
        <div
          data-async={suggestionsOpen && remote.state === "error" ? "idle" : remote.state}
          aria-invalid={error ? true : undefined}
          onFocusCapture={() => {
            // Protect edits made before Milkdown's debounced change reaches React.
            setDraft((current) => current ?? remote.value);
          }}
          onBlur={() => {
            const live = composerRef.current?.getMarkdown();
            if (live !== undefined) change(live);
          }}
          className={cn(
            "async-border relative min-w-0 rounded-md border px-2 py-1 text-13 [&_.ProseMirror]:min-h-8",
            dirty && INLINE_SAVE_GUTTER,
            error && "border-destructive",
          )}
        >
          <TemplateFieldEditor
            value={value}
            onChange={change}
            onSuggestionsOpenChange={(open) => {
              setSuggestionsOpen(open);
              if (!open) {
                const live = composerRef.current?.getMarkdown();
                if (live !== undefined) change(live);
              }
            }}
            onSubmit={() => {
              void save();
            }}
            composerRef={composerRef}
            tokens={BRANCH_NAME_TOKENS}
            singleLine
            placeholder={DEFAULT_BRANCH_NAME_TEMPLATE}
            ariaLabel="Branch names"
            testId="project-branch-name-template"
          />
          {dirty && (
            <InlineSaveCheck
              data-testid="project-branch-name-save"
              disabled={!!validation || pending || suggestionsOpen}
              onSave={() => {
                void save();
              }}
            />
          )}
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {preview && (
          <p className="min-w-0 break-all text-13 text-t3">
            Example: <code>{preview}</code>
          </p>
        )}
      </div>
    </SettingsRow>
  );
}
