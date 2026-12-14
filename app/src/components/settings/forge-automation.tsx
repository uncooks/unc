"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw } from "lucide-react";

import { runtimeChoiceLabel, type RuntimePresentation } from "@/lib/runtime-choice";

import { useState } from "react";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { trpc } from "@/components/providers";
import {
  SettingsAttentionCallout,
  SettingsLoading,
  SettingsRow,
  SettingsFormActions,
} from "@/components/ui/settings";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import type { ForgeAutomationField } from "@/lib/forge-automation";
import { NoRuntimeAvailable } from "./no-runtime-available";
import { useSettingsModal } from "@/contexts/settings-modal";
import { useSettingsSubview } from "./settings-modal-shell";

type Automation = inferRouterOutputs<AppRouter>["project"]["forgeAutomation"];
type Status = NonNullable<Automation["status"]>;

function statusText(status: Status) {
  const stale = status.state === "stale";
  if (!status.ready)
    return `${stale ? "Repository changed — configure automation for the new repository. " : ""}Set a Git token or grant App access first`;
  if (stale) return "Repository changed — configure automation for the new repository";
  if (status.choices && status.summary) {
    const summary = status.summary;
    return (
      <>
        <span className="block">
          Connection defaults: Runtime: {summary.runtime} · Code: {summary.codeWorkflow}
        </span>
        <span className="block">
          Conversation: {summary.conversationWorkflow} · Run as: {summary.runAs}
        </span>
      </>
    );
  }
  return "Forge automation not configured";
}

export function ForgeAutomationStatus({
  projectId,
  notice = false,
}: {
  projectId: string;
  notice?: boolean;
}) {
  const query = trpc.project.forgeAutomation.useQuery({ projectId });
  const capabilities = trpc.directory.integrationCapabilities.useQuery({ projectId });
  const subview = useSettingsSubview();
  const settings = useSettingsModal();
  const utils = trpc.useUtils();
  const [reconnected, setReconnected] = useState(false);
  const connect = trpc.project.connectForgeAutomation.useMutation({
    onMutate: () => {
      setReconnected(false);
    },
    onSuccess: async () => {
      setReconnected(true);
      await Promise.all([
        utils.project.forgeAutomation.invalidate({ projectId }),
        utils.loop.list.invalidate({ projectId }),
        utils.loop.get.invalidate(undefined, { refetchType: "all" }),
      ]);
    },
  });
  const status = query.data?.status;
  if (!status || (notice && status.ready && status.state === "configured")) return null;
  const configured = status.ready && status.choices !== null;
  const openForm = () => {
    connect.reset();
    setReconnected(false);
    subview?.open({
      title: "Connect forge automation",
      content: (
        <ForgeAutomationForm
          projectId={projectId}
          initial={query.data}
          onDone={() => {
            subview.close();
          }}
        />
      ),
    });
  };
  const actionClass = notice ? "btn btn-attention" : "btn btn-ghost";
  const controls = capabilities.data?.canManage ? (
    <span className="flex shrink-0 flex-wrap gap-2">
      {!configured || !status.invalid.length ? (
        <button
          type="button"
          className={actionClass}
          data-testid="forge-automation-configure"
          disabled={!status.ready || connect.isPending}
          onClick={() => {
            if (status.choices?.runtimeId) {
              connect.mutate({
                projectId,
                connectionKey: status.choices.connectionKey,
                host: status.choices.host,
                repositoryId: status.choices.repositoryId,
                runtimeId: status.choices.runtimeId,
                implementWorkflowId: status.choices.implementWorkflowId,
                converseWorkflowId: status.choices.converseWorkflowId,
                runAsUserId: status.choices.runAsUserId,
              });
            } else openForm();
          }}
        >
          <PendingIcon pending={connect.isPending} icon={RefreshCw} />

          {connect.isPending ? "Reconnecting…" : configured ? "Reconnect" : "Configure"}
        </button>
      ) : null}
      {configured ? (
        <button
          type="button"
          className={actionClass}
          data-testid="forge-automation-change"
          disabled={connect.isPending}
          onClick={openForm}
        >
          Change
        </button>
      ) : null}
      {configured && !notice ? (
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            settings.setTab("loops");
          }}
        >
          Edit loops
        </button>
      ) : null}
    </span>
  ) : null;
  const description = statusText(status);
  const guidance =
    status.state === "unconfigured" ? (
      <span className="block">
        Choose a runtime, workflows and member to activate forge automation.
      </span>
    ) : null;
  const confirmation =
    reconnected && status.ready && status.state === "configured" && !connect.isPending ? (
      <span role="status" className="block text-t3">
        Loops up to date
      </span>
    ) : null;
  const error = connect.error ? (
    <span role="alert" className="block text-destructive">
      {connect.error.message}
    </span>
  ) : null;
  if (notice)
    return (
      <SettingsAttentionCallout className="my-3" data-testid="forge-automation-notice">
        <div className="flex flex-col items-start gap-3">
          <div className="min-w-0 text-13">
            {description}
            {guidance}
            {status.invalid.length ? (
              <span className="block">{status.invalid.join(" ")}</span>
            ) : null}
          </div>
          {controls}
        </div>
        {confirmation}
        {error}
      </SettingsAttentionCallout>
    );
  return (
    <>
      <SettingsRow
        label="Forge automation"
        className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
        data-testid="forge-automation-row"
        description={
          <>
            {description}
            {guidance}
            {confirmation}
            {error}
          </>
        }
      >
        {controls}
      </SettingsRow>
      {status.invalid.length ? (
        <SettingsAttentionCallout data-testid="forge-automation-invalid">
          {status.invalid.join(" ")}
        </SettingsAttentionCallout>
      ) : null}
    </>
  );
}

function ForgeAutomationForm({
  projectId,
  initial,
  onDone,
}: {
  projectId: string;
  initial: Automation | undefined;
  onDone: () => void;
}) {
  const query = trpc.project.forgeAutomation.useQuery({ projectId }, { initialData: initial });
  const choices = initial?.status?.choices;
  const [saved, setSaved] = useState(
    choices && {
      runtimeId: choices.runtimeId,
      implementWorkflowId: choices.implementWorkflowId,
      converseWorkflowId: choices.converseWorkflowId,
      runAsUserId: choices.runAsUserId,
    },
  );
  const [runtimeId, setRuntimeId] = useState(saved?.runtimeId ?? "");
  const [implementWorkflowId, setImplementWorkflowId] = useState(saved?.implementWorkflowId ?? "");
  const [converseWorkflowId, setConverseWorkflowId] = useState(saved?.converseWorkflowId ?? "");
  const [runAsUserId, setRunAsUserId] = useState(saved?.runAsUserId ?? "");
  const utils = trpc.useUtils();
  const submission = useEditorSubmission(`forge-automation:${projectId}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const connect = trpc.project.connectForgeAutomation.useMutation({
    onSuccess: async (_result, input) => {
      setSaved({
        runtimeId: input.runtimeId,
        implementWorkflowId: input.implementWorkflowId,
        converseWorkflowId: input.converseWorkflowId,
        runAsUserId: input.runAsUserId,
      });
      await Promise.all([
        utils.project.forgeAutomation.invalidate({ projectId }),
        utils.loop.list.invalidate({ projectId }),
        utils.loop.get.invalidate(undefined, { refetchType: "all" }),
      ]);
      if (submission.matches()) onDone();
    },
  });
  if (!query.data) return <SettingsLoading />;
  const { status, options } = query.data;
  if (!status) return <p>This project has no repository.</p>;
  const savedErrors = status.invalidFields;
  const errors = {
    runtime: runtimeId === (saved?.runtimeId ?? "") ? savedErrors.runtime : undefined,
    implementWorkflow:
      implementWorkflowId === saved?.implementWorkflowId
        ? savedErrors.implementWorkflow
        : undefined,
    converseWorkflow:
      converseWorkflowId === saved?.converseWorkflowId ? savedErrors.converseWorkflow : undefined,
    runAs: runAsUserId === saved?.runAsUserId ? savedErrors.runAs : undefined,
    ...connect.error?.data?.forgeAutomationFields,
  };
  const hasFieldErrors = Object.values(errors).some(Boolean);
  const fields = [
    {
      key: "runtime",
      label: "Runtime",
      description: "The machine that runs tasks created from forge events.",
      value: runtimeId,
      change: setRuntimeId,
      options: options.runtimes,
      placeholder: "Choose runtime",
      empty: "",
      savedValue: saved?.runtimeId,
      savedLabel: initial?.status?.summary?.runtime,
    },
    {
      key: "implementWorkflow",
      label: "Code workflow",
      description: "@unc implement and issues labeled unc start Code work.",
      value: implementWorkflowId,
      change: setImplementWorkflowId,
      options: options.workflows.filter((w) => !w.isCollabWorkflow),
      placeholder: "Choose code workflow",
      empty: "Create a standard workflow first.",
      savedValue: saved?.implementWorkflowId,
      savedLabel: initial?.status?.summary?.codeWorkflow,
    },
    {
      key: "converseWorkflow",
      label: "Conversation workflow",
      description: "Other @unc mentions start a collab conversation.",
      value: converseWorkflowId,
      change: setConverseWorkflowId,
      options: options.workflows.filter((w) => w.isCollabWorkflow),
      placeholder: "Choose conversation workflow",
      empty: "Create a collab workflow first.",
      savedValue: saved?.converseWorkflowId,
      savedLabel: initial?.status?.summary?.conversationWorkflow,
    },
    {
      key: "runAs",
      label: "Run as",
      description:
        "Task creator; receives questions and escalations. Principal authorizing machine-triggered follow-ups.",
      value: runAsUserId,
      change: setRunAsUserId,
      options: options.members,
      placeholder: "Choose member",
      empty: "Add an organization member first.",
      savedValue: saved?.runAsUserId,
      savedLabel: initial?.status?.summary?.runAs,
    },
  ] satisfies {
    key: ForgeAutomationField;
    label: string;
    description: string;
    value: string;
    change: (value: string) => void;
    options: ({ id: string; name: string } & Partial<RuntimePresentation>)[];
    placeholder: string;
    empty: string;
    savedValue: string | null | undefined;
    savedLabel: string | undefined;
  }[];
  return (
    <form
      className="settings-col flex flex-col"
      data-testid="forge-automation-form"
      onSubmit={(event) => {
        event.preventDefault();
        const { repositoryId } = status;
        if (!repositoryId || pending) return;
        submission.submit(() =>
          connect.mutateAsync({
            projectId,
            connectionKey: status.connectionKey,
            host: status.host,
            repositoryId,
            runtimeId,
            implementWorkflowId,
            converseWorkflowId,
            runAsUserId,
            ...(saved
              ? {
                  expectedChoices: {
                    runtimeId: saved.runtimeId,
                    implementWorkflowId: saved.implementWorkflowId,
                    converseWorkflowId: saved.converseWorkflowId,
                    runAsUserId: saved.runAsUserId,
                  },
                }
              : {}),
          }),
        );
      }}
    >
      <SettingsRow
        label="Repository"
        description="Automation applies to this repository and connection."
      >
        <span className="break-words text-13">
          {status.repositoryPath} · {status.connectionLabel}
        </span>
      </SettingsRow>
      {fields.map((field) => (
        <SettingsRow
          key={field.key}
          label={field.label}
          htmlFor={`forge-${field.key}`}
          description={field.description}
        >
          <div className="w-full min-w-0 sm:w-64 sm:shrink-0">
            {field.options.length || field.value ? (
              <Select
                value={field.value}
                onValueChange={(value) => {
                  if (value && value !== field.value) {
                    submission.changed();
                    field.change(value);
                  }
                  if (!pending) connect.reset();
                }}
              >
                <SelectTrigger
                  {...submission.asyncProps}
                  id={`forge-${field.key}`}
                  className="w-full"
                  aria-label={field.label}
                  data-testid={`forge-${field.key}`}
                  aria-invalid={Boolean(errors[field.key])}
                  aria-describedby={errors[field.key] ? `forge-${field.key}-error` : undefined}
                >
                  <SelectValue placeholder={field.placeholder}>
                    {(value: string) => {
                      const option = field.options.find((option) => option.id === value);
                      return option
                        ? field.key === "runtime"
                          ? runtimeChoiceLabel(option)
                          : option.name
                        : ((value === field.savedValue ? field.savedLabel : undefined) ??
                            field.placeholder);
                    }}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {field.savedValue &&
                  !field.options.some((option) => option.id === field.savedValue) ? (
                    <SelectItem value={field.savedValue} disabled>
                      {field.savedLabel ?? "Unavailable choice"}
                    </SelectItem>
                  ) : null}
                  {field.options.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {field.key === "runtime" ? runtimeChoiceLabel(option) : option.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : field.key === "runtime" ? (
              <NoRuntimeAvailable testId="forge-no-runtime" />
            ) : (
              <span className="text-13 text-t3">{field.empty}</span>
            )}
            {errors[field.key] ? (
              <p
                id={`forge-${field.key}-error`}
                role="alert"
                className="mt-1 text-13 text-destructive"
              >
                {errors[field.key]}
              </p>
            ) : null}
          </div>
        </SettingsRow>
      ))}
      {connect.error && !connect.error.data?.forgeAutomationFields ? (
        <p role="alert" className="text-13 text-destructive">
          {connect.error.message}
        </p>
      ) : null}
      <SettingsFormActions
        onCancel={onDone}
        pending={pending}
        submitLabel="Connect"
        disabled={
          !status.ready ||
          !runtimeId ||
          !implementWorkflowId ||
          !converseWorkflowId ||
          !runAsUserId ||
          hasFieldErrors
        }
      />
    </form>
  );
}
