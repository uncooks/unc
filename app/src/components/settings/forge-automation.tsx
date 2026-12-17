"use client";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { readAuthoritative } from "@/lib/authoritative-read";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw } from "lucide-react";

import { runtimeChoiceLabel, type RuntimePresentation } from "@/lib/runtime-choice";

import {
  useCutoverFence,
  useFormActions,
  useMissingProcedureRecheck,
} from "@/hooks/use-remote-surfaces";
import {
  sameSnapshot,
  useLifecycleAction,
  useLifecycleReads,
  type Attachment,
} from "@/hooks/use-remote-lifecycle";
import type {
  ForgeAutomationChoices,
  StoredForgeAutomationChoices,
  ForgeAutomationFieldErrors,
} from "@/lib/forge-automation";
import { StaleRepositoryForm } from "../repository-cutover";
import { openOwnSubview } from "./settings-modal-shell";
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
  const permission = useForgePermission(projectId);
  const subview = useSettingsSubview();
  const settings = useSettingsModal();
  const utils = trpc.useUtils();
  const fence = useCutoverFence("remotes", false);
  const actions = useFormActions();
  const [guardError, setGuardError] = useState(false);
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
  if (fence.stale) return <StaleRepositoryForm />;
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
  const controls = permission.canManage ? (
    <span className="flex shrink-0 flex-wrap gap-2">
      {!configured || !status.invalid.length ? (
        <button
          type="button"
          className={actionClass}
          data-testid="forge-automation-configure"
          disabled={!status.ready || connect.isPending}
          onClick={() => {
            if (status.choices?.runtimeId) {
              const input = {
                projectId,
                connectionKey: status.choices.connectionKey,
                host: status.choices.host,
                repositoryId: status.choices.repositoryId,
                runtimeId: status.choices.runtimeId,
                implementWorkflowId: status.choices.implementWorkflowId,
                converseWorkflowId: status.choices.converseWorkflowId,
                runAsUserId: status.choices.runAsUserId,
              };
              const current = actions.begin();
              void permission
                .verify()
                .then(() => fence.ensure(current))
                .then(() => {
                  permission.requireCurrent();
                  connect.mutate(input);
                })
                .catch(() => {
                  setGuardError(true);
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
  const error = guardError ? (
    <p role="alert">Check repository setup and try again.</p>
  ) : connect.error ? (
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
      {permission.feedback}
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
  const fence = useCutoverFence("remotes", false);
  const actions = useFormActions();
  const [guardError, setGuardError] = useState(false);
  const query = trpc.project.forgeAutomation.useQuery(
    { projectId },
    { initialData: initial, enabled: !fence.stale },
  );
  const utils = trpc.useUtils();
  const connect = trpc.project.connectForgeAutomation.useMutation();
  const permission = useForgePermission(projectId);
  if (fence.stale) return <StaleRepositoryForm onClose={onDone} />;
  if (!query.data) return <SettingsLoading />;
  if (permission.denied) return <p>Ask an organization admin to configure automation.</p>;
  const { status, options } = query.data;
  if (!status) return <p>This project has no repository.</p>;
  return (
    <ChoiceEditor
      editorKey={projectId}
      permission={permission}
      status={status}
      options={options}
      summary={initial?.status?.summary}
      saved={choiceIds(initial?.status?.choices)}
      onDone={onDone}
      fieldsError={connect.error?.data?.forgeAutomationFields}
      reset={connect.reset}
      error={
        guardError
          ? "Check repository setup and try again."
          : connect.error?.data?.forgeAutomationFields
            ? undefined
            : connect.error?.message
      }
      save={async (values, saved) => {
        if (!status.repositoryId) return false;
        try {
          const current = actions.begin();
          await permission.verify();
          await fence.ensure(current);
          permission.requireCurrent();
        } catch {
          setGuardError(true);
          return false;
        }
        await connect.mutateAsync({
          projectId,
          connectionKey: status.connectionKey,
          host: status.host,
          repositoryId: status.repositoryId,
          ...values,
          expectedChoices: saved,
        });
        await Promise.all([
          utils.project.forgeAutomation.invalidate({ projectId }),
          utils.loop.list.invalidate({ projectId }),
          utils.loop.get.invalidate(undefined, { refetchType: "all" }),
        ]);
        return true;
      }}
    />
  );
}

function choiceIds(value?: StoredForgeAutomationChoices | null) {
  if (!value) return undefined;
  const { runtimeId, implementWorkflowId, converseWorkflowId, runAsUserId } = value;
  return { runtimeId, implementWorkflowId, converseWorkflowId, runAsUserId };
}
function ChoiceEditor({
  editorKey,
  permission,
  status,
  options,
  summary,
  saved,
  onDone,
  fieldsError,
  error,
  reset,
  save,
}: {
  editorKey: string;
  permission: ReturnType<typeof useForgePermission>;
  status: Pick<Status, "invalidFields" | "ready" | "repositoryPath" | "connectionLabel">;
  options: Automation["options"];
  summary?: Status["summary"];
  saved?: StoredForgeAutomationChoices;
  onDone: () => void;
  fieldsError?: ForgeAutomationFieldErrors | null;
  error?: string;
  reset: () => void;
  save: (values: ForgeAutomationChoices, saved?: StoredForgeAutomationChoices) => Promise<boolean>;
}) {
  const [runtimeId, setRuntimeId] = useState(saved?.runtimeId ?? "");
  const [implementWorkflowId, setImplementWorkflowId] = useState(saved?.implementWorkflowId ?? "");
  const [converseWorkflowId, setConverseWorkflowId] = useState(saved?.converseWorkflowId ?? "");
  const [runAsUserId, setRunAsUserId] = useState(saved?.runAsUserId ?? "");
  const submission = useEditorSubmission("forge-automation:" + editorKey);
  const pending = submission.asyncProps["data-async"] === "saving";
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
    ...fieldsError,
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
      savedLabel: summary?.runtime,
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
      savedLabel: summary?.codeWorkflow,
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
      savedLabel: summary?.conversationWorkflow,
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
      savedLabel: summary?.runAs,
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
        if (pending || !permission.canManage) return;
        submission.submit(async () => {
          if (
            (await save(
              { runtimeId, implementWorkflowId, converseWorkflowId, runAsUserId },
              saved,
            )) &&
            submission.matches()
          )
            onDone();
        });
      }}
    >
      {permission.feedback}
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
                disabled={pending || !permission.canManage}
                value={field.value}
                onValueChange={(value) => {
                  if (value && value !== field.value) {
                    submission.changed();
                    field.change(value);
                  }
                  if (!pending) reset();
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
      {error ? (
        <p role="alert" className="text-13 text-destructive">
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        onCancel={onDone}
        pending={pending}
        submitLabel="Connect"
        disabled={
          !permission.canManage ||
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

type RemoteAutomation = inferRouterOutputs<AppRouter>["projectRemotes"]["forgeAutomation"];
// Forge status is member-readable; unchanged choices do not establish write access.
function useForgePermission(projectId: string) {
  const input = { projectId };
  const query = trpc.directory.integrationCapabilities.useQuery(input);
  const utils = trpc.useUtils();
  const api = utils.directory.integrationCapabilities;
  const queryClient = useQueryClient();
  const queryKey = getQueryKey(trpc.directory.integrationCapabilities, input, "query");
  const requireCurrent = () => {
    const state = queryClient.getQueryState(queryKey);
    if (
      !api.getData(input)?.canManage ||
      !state ||
      state.error ||
      state.isInvalidated ||
      state.fetchStatus !== "idle"
    )
      throw new Error("Forge permission changed");
  };
  const verify = async () => {
    const fresh = await readAuthoritative({
      queryClient,
      queryKey,
      read: () => utils.client.directory.integrationCapabilities.query(input),
      join: () => api.fetch(input, { staleTime: 0 }),
      publish: (value) => {
        api.setData(input, value);
      },
      same: sameSnapshot,
    });
    if (!fresh.canManage) throw new Error("Forge permission changed");
  };
  const feedback = query.error ? (
    <div
      role="alert"
      className="flex items-center gap-2 text-13 text-t2"
      data-testid="forge-access-retry"
    >
      Couldn’t verify Forge permissions.
      <button
        type="button"
        className="btn btn-ghost"
        disabled={query.isFetching}
        onClick={() => {
          void query.refetch();
        }}
      >
        Retry
      </button>
    </div>
  ) : null;
  return {
    canManage: query.data?.canManage === true && !query.error,
    denied: query.data?.canManage === false && !query.error,
    feedback,
    verify,
    requireCurrent,
  };
}

function useForgeActions(target: Attachment, initial?: RemoteAutomation) {
  const { projectId } = target;
  const utils = trpc.useUtils();
  const client = utils.client.projectRemotes;
  const query = trpc.projectRemotes.forgeAutomation.useQuery(target, {
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  useMissingProcedureRecheck(query.error);
  const permission = useForgePermission(projectId);
  const { canManage, verify: verifyAdmin, requireCurrent } = permission;
  const { forge } = useLifecycleReads(target);
  const action = useLifecycleAction("forge", async () => {
    await Promise.all([
      utils.loop.list.invalidate({ projectId }),
      utils.loop.get.invalidate(undefined, { refetchType: "all" }),
      utils.projectRemotes.forgeAutomation.invalidate({ accountId: target.accountId }),
      utils.directory.integrationCapabilities.invalidate({ projectId }),
    ]);
    await forge();
  });
  const status = (initial ?? query.data)?.status;
  const stale =
    action.stale || !!(initial && query.data && !sameSnapshot(initial.status, query.data.status));
  const verify = async () => {
    if (!status || !canManage || stale || !sameSnapshot(status, (await forge()).status))
      return false;
    await verifyAdmin();
    return true;
  };
  const expectedEpoch = status?.epoch ?? "";
  const bound = {
    ...target,
    expectedEpoch,
    expectedAuthorityVersion: status?.authorityVersion ?? "",
  };
  const connect = trpc.projectRemotes.connectForgeAutomation.useMutation();
  const save = (values: ForgeAutomationChoices, expectedChoices?: StoredForgeAutomationChoices) =>
    action.run(verify, async () => {
      requireCurrent();
      await connect.mutateAsync({ ...bound, ...values, expectedChoices });
      return "";
    });
  const disconnect = () =>
    action.run(verify, async () => {
      requireCurrent();
      await client.disconnectForgeAutomation.mutate({ ...target, expectedEpoch });
      return "";
    });
  const elect = () =>
    action.run(verify, async () => {
      requireCurrent();
      await client.setForgeRoutingDefault.mutate(bound);
      return "";
    });
  const blocked = action.failed || query.error;
  const feedback = blocked ? (
    <div role="alert" className="text-13">
      Couldn’t check Forge settings.{" "}
      <button
        className="btn btn-ghost"
        type="button"
        disabled={action.pending}
        onClick={() => {
          void action.run();
        }}
      >
        Check again
      </button>
    </div>
  ) : action.message ? (
    <p className="text-13 text-t2" role="status">
      {action.message}
    </p>
  ) : null;
  return {
    query,
    permission,
    stale,
    blocked,
    feedback,
    save,
    disconnect,
    elect,
    pending: action.pending,
    connect,
  };
}

function RemoteEditor({
  target,
  initial,
  onDone,
}: {
  target: Attachment;
  initial: RemoteAutomation;
  onDone: () => void;
}) {
  const form = useForgeActions(target, initial);
  if (form.stale) return <StaleRepositoryForm onClose={onDone} />;
  if (form.blocked) return form.feedback;
  if (form.permission.denied) return <p>Ask an organization admin to configure automation.</p>;
  return (
    <>
      {form.feedback}
      <ChoiceEditor
        editorKey={target.remoteId}
        permission={form.permission}
        status={initial.status}
        options={initial.options}
        saved={choiceIds(initial.status.choices)}
        onDone={onDone}
        fieldsError={form.connect.error?.data?.forgeAutomationFields}
        reset={form.connect.reset}
        save={form.save}
      />
    </>
  );
}

function remoteDescription({ status, options }: RemoteAutomation) {
  const c = status.choices;
  if (status.state === "suspended")
    return "Automation suspended. Review the connection before configuring again, or disconnect.";
  if (!status.ready) return "Check repository identity and access in Integrations first.";
  if (!c)
    return "Forge automation not configured. Choose a runtime, workflows and member to activate forge automation.";
  return (
    <>
      <span className="block">
        Connection defaults: Runtime:{" "}
        {options.runtimes.find((r) => r.id === c.runtimeId)?.name ?? "Unavailable"} · Code:{" "}
        {options.workflows.find((w) => w.id === c.implementWorkflowId)?.name ?? "Unavailable"}
      </span>
      <span className="block">
        Conversation:{" "}
        {options.workflows.find((w) => w.id === c.converseWorkflowId)?.name ?? "Unavailable"} · Run
        as: {options.members.find((m) => m.id === c.runAsUserId)?.name ?? "Unavailable"}
      </span>
    </>
  );
}

export function RemoteForge({ target, notice }: { target: Attachment; notice?: string }) {
  const { accountId, projectId, remoteId } = target;
  const settings = useSettingsModal();
  const subview = useSettingsSubview();
  const form = useForgeActions(target);
  const data = form.query.data;
  const election = data?.status.routingDefault;
  const peers = trpc.projectRemotes.list.useQuery(
    { accountId },
    { enabled: !notice && !!election?.savedProjectId && election.savedProjectId !== projectId },
  );
  if (form.stale) return <StaleRepositoryForm />;
  if (form.blocked) return form.feedback;
  if (!data) return notice ? null : <SettingsLoading />;
  const { status } = data;
  const configured = status.state === "configured";
  const description = remoteDescription(data);
  const invalid = Object.values(status.invalidFields).join(" ");
  if (notice)
    return configured ? null : (
      <SettingsAttentionCallout className="my-3" data-testid="forge-automation-notice">
        <div className="flex flex-col items-start gap-2 text-13 wrap-anywhere">
          <strong>
            {notice} · {status.repositoryPath}
          </strong>
          <div>
            {description} {invalid}
          </div>
          <button
            type="button"
            className="btn btn-attention"
            onClick={() => {
              settings.openProjectSettings(projectId, "general", { remoteId, focus: "forge" });
            }}
          >
            Repository &amp; Git
          </button>
        </div>
      </SettingsAttentionCallout>
    );
  const selected = election?.savedProjectId === projectId;
  const peer = peers.data?.find((p) => p.projectId === election?.savedProjectId);
  function open() {
    if (!subview || !data) return;
    openOwnSubview({ open: subview.push, close: subview.pop }, (dismiss) => ({
      isolateCovered: true,
      title: "Connect forge automation",
      content: <RemoteEditor key={remoteId} target={target} initial={data} onDone={dismiss} />,
    }));
  }
  const saved = choiceIds(status.choices);
  const busy = form.pending;
  return (
    <>
      <SettingsRow
        label="Forge automation"
        data-testid="forge-automation-row"
        className="max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5"
        description={
          <>
            {description}
            {form.permission.denied ? (
              <span className="block">Ask an organization admin to manage automation.</span>
            ) : null}
            {election && (configured || election.savedProjectId) ? (
              <span className="block wrap-anywhere">
                Forge destination:{" "}
                {election.savedProjectId
                  ? (selected ? "this project" : (peer?.slug ?? "another project")) +
                    (election.eligible ? " · eligible" : " · not eligible")
                  : "none selected"}
                . This routes new Forge work for this repository only. It does not change the Git
                default.
              </span>
            ) : null}
          </>
        }
      >
        {form.permission.canManage ? (
          <span className="flex max-w-full flex-wrap gap-2 sm:max-w-64 sm:justify-end">
            {configured && saved?.runtimeId ? (
              <button
                type="button"
                className="btn btn-ghost"
                data-testid="forge-automation-configure"
                disabled={busy}
                onClick={() => {
                  if (saved.runtimeId)
                    void form.save({ ...saved, runtimeId: saved.runtimeId }, saved);
                }}
              >
                <PendingIcon pending={busy} icon={RefreshCw} />
                Reconnect
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-ghost"
              data-testid={
                saved && status.state !== "suspended"
                  ? "forge-automation-change"
                  : "forge-automation-configure"
              }
              disabled={!status.ready || busy}
              onClick={open}
            >
              {saved && status.state !== "suspended" ? "Change" : "Configure"}
            </button>
            {saved ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  void form.disconnect();
                }}
              >
                Disconnect
              </button>
            ) : null}
            {configured ? (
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
            {configured && election && !selected ? (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  void form.elect();
                }}
              >
                Set Forge destination
              </button>
            ) : null}
          </span>
        ) : null}
      </SettingsRow>
      {form.permission.feedback}
      {form.feedback}
      {invalid ? (
        <SettingsAttentionCallout data-testid="forge-automation-invalid">
          {invalid}
        </SettingsAttentionCallout>
      ) : null}
    </>
  );
}
