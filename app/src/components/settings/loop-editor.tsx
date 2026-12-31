"use client";

import { getMutationKey, getQueryKey } from "@trpc/react-query";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { useSettingSource } from "@/hooks/use-setting-source";

import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { errorText } from "@/lib/error-text";
import { TemplateEventSchemaContext } from "@/components/template-field-editor";

import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { trpc } from "@/components/providers";
import type { AppRouter } from "@/server/trpc/router";
import { humanizeLoopCode, loopChannelKindLabel, loopReasonLabel } from "@/lib/loop-labels";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { defaultAgentPrefs } from "@/lib/agent-prefs";
import { hasBranchPlaceholders, normalizeBranchTemplate } from "@/lib/template-branch";
import { useSettingsSubview } from "./settings-modal-shell";
import { useEventCallback } from "@/hooks/use-event-callback";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { WorkflowSelect, sameConfig } from "@/components/workflow-select";
import { ValidationEffortControl } from "@/components/validation-effort-control";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Switch } from "@/components/ui/switch";
import { LoopEnabledSwitch } from "./loop-enabled-switch";
import { LoopScheduleFields } from "./loop-schedule-fields";
import { loopChannelLabel } from "./loop-events-model";
import {
  SettingsAddButton,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SETTINGS_ROW_STACK_NARROW_PANE,
} from "@/components/ui/settings";
import { InlineEdit } from "@/components/ui/inline-edit";
import { Input } from "@/components/ui/input";
import { ChevronRight, Play, X } from "lucide-react";
import { toast } from "sonner";
import { PendingIcon } from "@/components/ui/pending-icon";
import { ControlHint } from "@/components/ui/control-hint";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoopFollowupEditor } from "./loop-followup-editor";
import { LoopEventsView } from "./loop-events";
import { TASK_SNAPSHOT_SCHEMA } from "@/server/integrations/routing/template-language/schema";
import { listTemplatePathOptions } from "@/lib/milkdown-placeholder";
import {
  ConditionPathPicker,
  LoopAfterClose,
  LoopEditorFlushContext,
  LoopEditorErrorContext,
  LoopField,
  LoopSelect,
  LoopRuntimePicker,
  LoopTextField,
  type SetLoopState,
} from "./loop-editor-controls";
import {
  clearFilterField,
  connectionOptionKey,
  connectionOptionValue,
  loopEventAvailability,
  loopConnectionOptions,
  filterFieldValue,
  newLoopEditorState,
  scheduleDraft,
  parseAdvancedFilter,
  selectLoopProvider,
  selectedCatalogTypes,
  stableJson,
  loopDefinitionFromState,
  loopSaveWorkflowsError,
  loopRequiredFieldErrors,
  templatePayloadSchema,
  templateEventSchema,
  conditionOpsForType,
  conditionPath,
  loopRuntime,
  loopRuntimeRoutingHelp,
  loopValidationDescription,
  loopStateFromPublic,
  withFilterField,
  withLoopEventTypes,
  type ConditionDraft,
  type PublicLoop,
  type LoopEditorState,
  type TriggerCatalog,
  MAX_REPEATS_ERROR,
  loopDraftKey,
} from "./loop-editor-model";

type Project = inferRouterOutputs<AppRouter>["project"]["get"];
const CONDITION_OPS = [
  { value: "eq", label: "equals" },
  { value: "neq", label: "not equals" },
  { value: "contains", label: "contains" },
  { value: "startsWith", label: "starts with" },
  { value: "matches", label: "matches regex" },
  { value: "exists", label: "exists" },
  { value: "in", label: "is one of" },
] as const;
export interface LoopEditorViewProps {
  projectId: string;
  loopId: string | null;
  action: "create" | "follow_up";
  onDone: () => void;
}

/** Mounted in the settings shell's in-place subview; the list owns navigation. */
export function LoopEditorView(props: LoopEditorViewProps) {
  const project = trpc.project.get.useQuery({ id: props.projectId });
  const catalog = trpc.loop.triggerCatalog.useQuery({ projectId: props.projectId });
  const loop = trpc.loop.get.useQuery(
    { loopId: props.loopId ?? "" },
    { enabled: props.loopId !== null },
  );
  const self = trpc.user.getSelf.useQuery();
  const capabilities = trpc.directory.integrationCapabilities.useQuery({
    projectId: props.projectId,
  });
  const error =
    project.error ??
    catalog.error ??
    (props.loopId ? loop.error : null) ??
    self.error ??
    capabilities.error;
  if (error)
    return (
      <div role="alert" className="text-13 text-destructive">
        {loopReasonLabel(error.message)}
      </div>
    );
  if (
    !project.data ||
    !catalog.data ||
    (props.loopId && !loop.data) ||
    !self.data ||
    !capabilities.data
  )
    return <SettingsLoading />;
  return (
    <LoopEditorForm
      key={props.loopId ?? "new"}
      {...props}
      project={project.data}
      catalog={catalog.data}
      loop={loop.data ?? null}
      userId={self.data.id}
      canWrite={capabilities.data.canManage}
    />
  );
}

function LoopEditorForm({
  projectId,
  loopId: initialLoopId,
  action,
  onDone,
  project,
  catalog,
  loop: initialLoop,
  userId,
  canWrite,
}: LoopEditorViewProps & {
  project: Project;
  catalog: TriggerCatalog;
  loop: PublicLoop | null;
  userId: string;
  canWrite: boolean;
}) {
  const [loopId, setLoopId] = useState(initialLoopId);
  const createdLoop = trpc.loop.get.useQuery(
    { loopId: loopId ?? "" },
    { enabled: initialLoopId === null && loopId !== null },
  );
  const loop = initialLoopId === null ? (createdLoop.data ?? null) : initialLoop;
  const [state, renderState] = useState(() => {
    if (loop) {
      const next = loopStateFromPublic(loop);
      if (!loop.revision && !project.repoUrl) next.product = "other";
      return next;
    }
    let next = newLoopEditorState(action, userId);
    if (!project.repoUrl) next.product = "other";
    const provider = catalog.providers.find((p) =>
      p.types.some((t) => action === "create" || t.followUpSupported),
    );
    if (provider) next = selectLoopProvider(next, provider);
    return next;
  });
  // Save reads live editor documents, not the 200ms-controlled Markdown echo.
  const liveState = useRef(state);
  const readers = useRef(new Map<symbol, () => void>());
  const setState: SetLoopState = useCallback((update) => {
    const next = typeof update === "function" ? update(liveState.current) : update;
    liveState.current = next;
    renderState(next);
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!error) return;
    errorRef.current?.scrollIntoView({ block: "nearest" });
    errorRef.current?.focus({ preventScroll: true });
  }, [error]);
  const fieldError = (pattern: RegExp) => (error && pattern.test(error) ? error : null);
  const [validationAttempted, setValidationAttempted] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [confirm, setConfirm] = useState<"delete" | "rotate" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<{
    action: "delete" | "rotate";
    message: string;
  } | null>(null);
  const confirmHost = useRef<HTMLDivElement>(null);

  function openConfirm(action: "delete" | "rotate") {
    setConfirmError(null);
    setConfirm(action);
  }
  const [reveal, setReveal] = useState<JsonValue | null>(null);
  const [revealDraft, setRevealDraft] = useState<LoopEditorState | null>(null);
  const submission = useEditorSubmission(`loop:${projectId}:${initialLoopId ?? "new"}`);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const create = trpc.loop.create.useMutation();
  const publish = trpc.loop.publish.useMutation();
  const remove = trpc.loop.delete.useMutation();
  const rotate = trpc.loop.rotateCredentials.useMutation();
  // Mutation-level callbacks still run after Events replaces this subview.
  const runNow = trpc.loop.runNow.useMutation({
    onSuccess: (_result, { loopId: ranLoopId }) => {
      toast.success("Run requested");
      void utils.loop.listEvents.invalidate({ loopId: ranLoopId });
    },
    onError: (caught) => {
      toast.error(errorText(caught, "Could not run loop", loopReasonLabel));
    },
  });
  const toggle = trpc.loop.setEnabled.useMutation({
    onSuccess: () => {
      void utils.loop.list.invalidate({ projectId });
    },
  });
  const enabledInput = { loopId: loopId ?? "" };
  const loopEnabled = useAsyncControl({
    key: `loop:${projectId}:${loopId}:enabled`,
    value: loop?.enabled ?? true,
    commit: (enabled) => toggle.mutateAsync({ ...enabledInput, enabled }),
    ...useSettingSource(
      getQueryKey(trpc.loop.get, enabledInput, "query"),
      () => utils.loop.get.getData(enabledInput)?.enabled,
    ),
    errorMessage: (caught) => errorText(caught, "Could not change enabled state", loopReasonLabel),
  });
  const enabled = loopEnabled.value;
  const enabledAsyncState = loopEnabled.asyncProps["data-async"];
  const unsupportedReason = loop?.unsupportedReason;
  const enabledProvider = loop?.subscription?.provider;
  const workflows = trpc.workflow.list.useQuery({ projectId });
  const workflow = trpc.workflow.get.useQuery(
    { projectId, id: state.workflowId },
    { enabled: !!state.workflowId },
  );
  const labels = trpc.taskLabel.list.useQuery({ projectId });
  const runtimes = trpc.runtime.listForProject.useQuery({ projectId });
  const members = trpc.member.list.useQuery({ accountId: project.accountId });
  const destinations = trpc.loop.listDestinations.useQuery({ projectId });
  const types = selectedCatalogTypes(state, catalog);
  const requiredErrors = validationAttempted
    ? loopRequiredFieldErrors(
        state,
        types.some((type) => type.machineAuthenticated),
      )
    : {};
  const workflowError = requiredErrors.workflowId ?? fieldError(/workflow/i);
  const labelError = fieldError(/label/i);
  const repeatsOverlapError = fieldError(/overlap.*Repeats|Repeats.*overlap/i);
  const missingFields = [
    requiredErrors.runAsUserId ? "a Run as member" : null,
    requiredErrors.workflowId ? "workflow" : null,
    requiredErrors.runtimeId ? "runtime" : null,
  ].filter((field): field is string => field !== null);
  const requiredSummary = missingFields.length
    ? `Choose ${missingFields.length === 1 ? missingFields[0] : `${missingFields.slice(0, -1).join(", ")} and ${missingFields.at(-1)}`} to save`
    : null;
  const providerTypes = (
    catalog.providers.find((p) => p.id === state.provider)?.types ?? []
  ).filter((type) => state.action === "create" || type.followUpSupported);
  const authorityKind = types[0]?.authorityKind ?? providerTypes[0]?.authorityKind ?? "";
  const hasConnections = providerTypes.some(
    (type) => type.authorityKind === authorityKind && type.hasConnections,
  );
  const connections = trpc.loop.listConnections.useQuery(
    { projectId, authorityKind },
    { enabled: hasConnections },
  );
  const connectionOptions = loopConnectionOptions(state.provider, connections.data ?? []);
  // Why the selected event is wrong or unavailable; an option's own label says
  // the same of the others.
  const selectedEventHint =
    [
      ...(state.eventTypes.length > 1 ? ["This loop fires on several events. Choose one."] : []),
      ...providerTypes.flatMap((type) => {
        if (!state.eventTypes.includes(type.type)) return [];
        const availability = loopEventAvailability(type, state.authorityConfig, connectionOptions);
        if (!availability || availability.state === "available") return [];
        return [
          availability.message ?? humanizeLoopCode(availability.reasonCode ?? availability.state),
        ];
      }),
    ].join(" ") || null;
  const connectionKinds = [
    ...new Set(
      catalog.providers.flatMap((p) =>
        p.types.filter((t) => t.hasConnections).map((t) => t.authorityKind),
      ),
    ),
  ];
  const kindConnections = trpc.useQueries((t) =>
    connectionKinds.map((kind) => t.loop.listConnections({ projectId, authorityKind: kind })),
  );
  // A source is offered once it needs no connection or this project has one for it;
  // a saved loop keeps its own source.
  const sourcesReady = kindConnections.every((query) => !query.isLoading);
  const sourceOptions = catalog.providers
    .filter((p) => p.types.some((t) => state.action === "create" || t.followUpSupported))
    .filter(
      (p) =>
        (!!loopId && p.id === state.provider) ||
        p.types.some((t) => {
          if (!t.hasConnections) return true;
          const options = kindConnections[connectionKinds.indexOf(t.authorityKind)]?.data;
          return !!options && loopConnectionOptions(p.id, options).length > 0;
        }),
    )
    .map((p) => ({ value: p.id, label: humanizeLoopCode(p.label) }));
  const fallbackSource =
    !loopId &&
    submission.asyncProps["data-async"] !== "saving" &&
    sourcesReady &&
    !sourceOptions.some((o) => o.value === state.provider)
      ? catalog.providers.find((p) => p.id === sourceOptions[0]?.value)
      : undefined;
  useEffect(() => {
    if (fallbackSource) setState((s) => selectLoopProvider(s, fallbackSource));
  }, [fallbackSource, setState]);
  const schema = templatePayloadSchema(state, types, loop?.subscription?.payloadSchemas);
  const eventSchema = templateEventSchema(
    types,
    loop?.subscription?.provider === state.provider
      ? loop.subscription.eventEnvelopeSchemas
      : undefined,
  );
  const normalizedBranch = normalizeBranchTemplate(state.baseBranch.trim() || null);
  const branch = normalizedBranch.ok ? (normalizedBranch.value ?? "") : "";
  const debouncedBranch = useDebouncedValue(branch, 400);
  const branchIsTemplate = normalizedBranch.ok && hasBranchPlaceholders(branch);
  const needsBranchCheck =
    state.action === "create" &&
    state.product === "code" &&
    state.workOn === "new_branch" &&
    !!project.repoUrl &&
    !!branch &&
    !branchIsTemplate;
  const branchCheck = trpc.project.checkBranchExists.useQuery(
    { projectId, branch: debouncedBranch },
    { enabled: needsBranchCheck && !!debouncedBranch },
  );
  const checkingBranch = branch !== debouncedBranch || branchCheck.fetchStatus !== "idle";
  const branchBlocked =
    state.action === "create" &&
    state.product === "code" &&
    (!normalizedBranch.ok ||
      (needsBranchCheck &&
        (checkingBranch || branchCheck.isError || branchCheck.data?.exists !== true)));
  const busy = preparing || create.isPending || publish.isPending || confirming;
  const disabled = !canWrite || confirming;
  const creating = loopId === null && submission.asyncProps["data-async"] === "saving";
  const workflowOptions = (workflows.data ?? []).filter((w) => !w.isGoalWorkflow);
  // Collab loop runs submit a Plan only with plan approval on, for either product.
  const loopWorkflowIsCollab =
    workflowOptions.find((option) => option.id === state.workflowId)?.isCollabWorkflow === true;
  const coordinator = state.coordinatorAgentOverride ??
    workflow.data?.coordinatorAgent ?? {
      type: defaultAgentPrefs.adapterId,
      model: defaultAgentPrefs.model,
    };
  const selectedRuntime = loopRuntime(state, runtimes.data ?? []);
  // Forge's repository is pinned by its connection; only a channel needs its own row.
  const routingField = types
    .flatMap((t) => t.filterFields ?? [])
    .find((field) => field.routingKey && field.key !== "subject.repo");
  let filter: JsonValue = {};
  try {
    filter = parseAdvancedFilter(state.filterJson);
  } catch {
    /* Filter JSON errors are shown by Save. */
  }
  const routingValue = routingField ? filterFieldValue(filter, routingField.key) : undefined;
  const legacyFilter = routingField
    ? (() => {
        try {
          return clearFilterField(state, routingField.key).filterJson;
        } catch {
          return state.filterJson;
        }
      })()
    : state.filterJson;
  const hasLegacyFilter = !/^\s*\{\s*\}\s*$/.test(legacyFilter);
  // One source and one event per loop: provider and type never vary, so they never match.
  const pathOptions = listTemplatePathOptions(schema, eventSchema, {
    arrays: "whole",
    task: state.action === "follow_up" ? TASK_SNAPSHOT_SCHEMA : undefined,
  }).filter((option) => option.path !== "event.provider" && option.path !== "event.type");
  // A schedule tick carries nothing that varies worth matching on.
  const showConditions = state.provider !== "schedule" || state.conditions.length > 0;
  const hasOrigin = types.some((t) => t.hasTriggerChannel);
  const isWebhook = authorityKind === "webhook_subscription";
  const endpoint = loop?.subscription?.authorityMetadata;
  const endpointUrl =
    endpoint && isJsonObject(endpoint) && typeof endpoint.url === "string" ? endpoint.url : "";
  const originResult =
    state.channels.find((c) => !("provider" in c) && c.triggerOrigin)?.result ?? true;
  const channelOptions = destinations.data ?? [];
  const slackRoutingOptions = channelOptions.flatMap((option) =>
    option.provider === "slack" &&
    option.kind === "channel" &&
    option.destination.installationId === state.authorityConfig.connectionId &&
    typeof option.destination.channel === "string"
      ? [{ value: option.destination.channel, label: option.label }]
      : [],
  );
  const slackRoutingValue = typeof routingValue === "string" ? routingValue : "";
  if (
    slackRoutingValue &&
    !slackRoutingOptions.some((option) => option.value === slackRoutingValue)
  )
    slackRoutingOptions.push({
      value: slackRoutingValue,
      label: `Unavailable channel (${slackRoutingValue})`,
    });
  const updateField = <K extends keyof LoopEditorState>(key: K, value: LoopEditorState[K]) => {
    setState((s) => ({ ...s, [key]: value }));
  };
  const approvalRow = (
    <SettingsRow
      label="Require plan approval"
      description={
        loopWorkflowIsCollab
          ? "The coordinator submits a plan for your approval before creating child tasks."
          : "The coordinator waits for your approval before executing its plan."
      }
    >
      <Switch
        {...submission.asyncProps}
        checked={state.requirePlanApproval}
        disabled={disabled}
        aria-label="Require plan approval"
        onCheckedChange={(checked) => {
          updateField("requirePlanApproval", checked);
        }}
      />
    </SettingsRow>
  );
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  }
  // badInput signals incomplete numeric text; NaN records it as an invalid max.
  function readRepeatsMax(event: SyntheticEvent<HTMLInputElement>) {
    const { value, validity } = event.currentTarget;
    const max = validity.badInput ? Number.NaN : value === "" ? null : Number(value);
    if (Object.is(max, liveState.current.repeats.max)) return;
    setState((s) => ({ ...s, repeats: { ...s.repeats, max } }));
  }
  function save(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || busy || branchBlocked) return;
    setError(null);
    for (const read of readers.current.values()) read();
    setValidationAttempted(true);
    if (
      Object.keys(
        loopRequiredFieldErrors(
          liveState.current,
          types.some((type) => type.machineAuthenticated),
        ),
      ).length
    ) {
      requestAnimationFrame(() => {
        const first = formRef.current?.querySelector<HTMLElement>(
          'select[aria-invalid="true"], button[aria-invalid="true"], input[aria-invalid="true"], textarea[aria-invalid="true"], [data-invalid][tabindex="0"]',
        );
        if (!first) return;
        first.focus({ preventScroll: true });
        let pane = formRef.current?.parentElement;
        while (pane && !/^(auto|scroll)$/.test(getComputedStyle(pane).overflowY)) {
          pane = pane.parentElement;
        }
        if (!pane) return;
        const fieldBox = first.getBoundingClientRect();
        const paneBox = pane.getBoundingClientRect();
        // The pane starts below the subview header; leave outer modal chrome fixed.
        pane.scrollTo({
          top:
            pane.scrollTop +
            fieldBox.top -
            paneBox.top -
            pane.clientTop -
            (pane.clientHeight - fieldBox.height) / 2,
        });
      });
      return;
    }
    const draft = liveState.current;
    submission.submit(async () => {
      setPreparing(true);
      try {
        if (draft.provider === "schedule") {
          const { cron, timezone } = scheduleDraft(draft);
          const preview = await utils.loop.previewSchedule.fetch({ projectId, cron, timezone });
          if (!preview.ok)
            throw new Error(preview.errors.cron ?? preview.errors.timezone ?? "Invalid schedule");
          if (workflowOptions.find((option) => option.id === draft.workflowId)?.isCollabWorkflow)
            throw new Error(
              "Workflow: Schedules require a finishing regular workflow, not a conversation",
            );
        }
        const workflowsError = loopSaveWorkflowsError(draft, workflows.data !== undefined);
        if (workflowsError) throw new Error(workflowsError);
        const input = loopDefinitionFromState(projectId, draft, catalog, {
          collabWorkflow:
            workflowOptions.find((option) => option.id === draft.workflowId)?.isCollabWorkflow ===
            true,
        });
        // A schedule preview can span a default switch. Check the exact
        // submitted branch in the cache, even before React renders the signal.
        if (needsBranchCheck) {
          const current = queryClient.getQueryState<{ exists: boolean }>(
            getQueryKey(trpc.project.checkBranchExists, { projectId, branch }, "query"),
          );
          if (
            current?.fetchStatus !== "idle" ||
            current.isInvalidated ||
            current.status !== "success" ||
            current.data?.exists !== true ||
            liveState.current.baseBranch !== draft.baseBranch
          )
            throw new Error("Check the base branch and save again.");
        }
        if (loopId) {
          const { projectId: omittedProjectId, ...definition } = input;
          void omittedProjectId;
          await publish.mutateAsync({ loopId, ...definition });
          await utils.loop.get.invalidate({ loopId });
        } else {
          const result = await create.mutateAsync(input);
          setLoopId(result.id);
          if (result.revealOnce !== undefined) {
            setReveal(result.revealOnce);
            setRevealDraft(draft);
            await utils.loop.list.invalidate({ projectId });
            return;
          }
        }
        await utils.loop.list.invalidate({ projectId });
        for (const read of readers.current.values()) read();
        if (loopDraftKey(liveState.current) === loopDraftKey(draft)) onDone();
      } catch (caught) {
        const message = errorText(caught, "Could not save loop", loopReasonLabel);
        if (actionSurfaceIsVisible(formRef.current)) setError(message);
        else toast.error(message);
        throw caught;
      } finally {
        setPreparing(false);
      }
    });
  }
  function dismissReveal() {
    setReveal(null);
    if (!revealDraft) return;
    for (const read of readers.current.values()) read();
    setRevealDraft(null);
    if (loopDraftKey(liveState.current) === loopDraftKey(revealDraft)) onDone();
  }

  async function confirmed() {
    if (!loopId || !canWrite || !confirm || confirming) return;
    const action = confirm;
    setConfirming(true);
    setConfirmError(null);
    try {
      if (action === "delete") {
        await remove.mutateAsync({ loopId });
        await Promise.all([
          utils.loop.get.invalidate({ loopId }, { refetchType: "none" }),
          utils.loop.list.invalidate({ projectId }),
        ]);
        onDone();
      } else {
        const result = await rotate.mutateAsync({ loopId });
        setReveal(result.revealOnce);
        await Promise.all([
          utils.loop.get.invalidate({ loopId }),
          utils.loop.list.invalidate({ projectId }),
        ]);
      }
      setConfirm(null);
    } catch (caught) {
      const message = errorText(caught, "Operation failed", loopReasonLabel);
      if (actionSurfaceIsVisible(confirmHost.current)) setConfirmError({ action, message });
      else toast.error(message);
    } finally {
      setConfirming(false);
    }
  }
  const subview = useSettingsSubview();
  const updateHeader = subview?.updateHeader;
  const [showAdvanced, setShowAdvanced] = useState(false);
  const hasAdvanced = isWebhook || hasLegacyFilter;
  const changeEnabled = useEventCallback((value: boolean) => {
    if (loopId && canWrite) void loopEnabled.set(value);
  });
  const isSchedule = loop?.subscription?.provider === "schedule";
  // Query-client wide: a request started before Events replaced an earlier mount still counts.
  const runNowPending =
    useIsMutating({
      mutationKey: getMutationKey(trpc.loop.runNow),
      predicate: (mutation) =>
        (mutation.state.variables as { loopId?: string } | undefined)?.loopId === loopId,
    }) > 0;
  const runNowBlocked = !canWrite || !enabled || enabledAsyncState === "saving" || runNowPending;
  const requestRun = useEventCallback(() => {
    if (!loopId || runNowBlocked) return;
    runNow.mutate({ loopId });
  });
  const openEvents = useEventCallback(() => {
    if (!subview || !loop) return;
    const reopenEditor = () => {
      subview.open({
        title: loop.name,
        content: (
          <LoopEditorView projectId={projectId} loopId={loop.id} action={action} onDone={onDone} />
        ),
      });
    };
    subview.open({
      title: `${loop.name} · Events`,
      subtitle: "Every event routed to this loop · retained 30 days",
      onBack: reopenEditor,
      content: <LoopEventsView projectId={projectId} loop={loop} onBack={reopenEditor} />,
    });
  });
  const headerTitle = state.name || (state.action === "create" ? "New loop" : "New follow-up loop");
  const selectedProviderLabel = catalog.providers.find(
    (provider) => provider.id === state.provider,
  )?.label;
  const providerLabel = selectedProviderLabel ? humanizeLoopCode(selectedProviderLabel) : undefined;
  const subtitle = [
    "Loop",
    state.action === "create" ? "Create" : "Follow-up",
    providerLabel,
    loop && !loop.deletable ? "Built-in" : null,
    loop && !loop.currentRevisionId ? "Needs configuration" : null,
    loop?.invalidReason ? `Invalid · ${loopReasonLabel(loop.invalidReason)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  useEffect(() => {
    updateHeader?.({
      title: headerTitle,
      subtitle,
      action: loopId ? (
        <div className="flex shrink-0 items-center gap-4">
          {isSchedule ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="iconbtn size-7 shrink-0"
                    aria-label="Run now"
                    data-testid={`loop-run-now-${loopId}`}
                    disabled={runNowBlocked}
                    onClick={requestRun}
                  />
                }
              >
                <PendingIcon pending={runNowPending} icon={Play} />
              </TooltipTrigger>
              <TooltipContent side="bottom">Run now</TooltipContent>
            </Tooltip>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost"
            data-testid={`loop-events-${loopId}`}
            onClick={openEvents}
          >
            Events
          </button>
          <label className="flex items-center gap-2 text-xs text-t2">
            Enabled
            <LoopEnabledSwitch
              checked={enabled}
              unsupportedReason={unsupportedReason}
              provider={enabledProvider}
              disabled={disabled}
              data-async={enabledAsyncState}
              aria-label="Loop enabled"
              data-testid="loop-enabled"
              onCheckedChange={changeEnabled}
            />
          </label>
        </div>
      ) : null,
    });
  }, [
    updateHeader,
    headerTitle,
    subtitle,
    loopId,
    enabled,
    disabled,
    enabledAsyncState,
    unsupportedReason,
    enabledProvider,
    changeEnabled,
    openEvents,
    isSchedule,
    runNowBlocked,
    runNowPending,
    requestRun,
  ]);
  const channelKey = (channel: {
    provider: string;
    kind: string;
    destination: import("@/lib/json-value").JsonObject;
  }) =>
    stableJson({
      provider: channel.provider,
      kind: channel.kind,
      destination: channel.destination,
    });
  const runAsControl = (
    <SettingsRow
      label="Run as"
      description={
        state.action === "create"
          ? "Task creator; receives questions and escalations. Defaults to the loop author."
          : "Principal authorizing machine-triggered follow-ups. Defaults to the loop author."
      }
    >
      <ControlHint
        hint={requiredErrors.runAsUserId}
        role="alert"
        focusLabel={disabled ? "Run as" : undefined}
        className="justify-end"
      >
        {(describedBy) => (
          <LoopSelect
            align="end"
            ariaLabel="Run as"
            testId="loop-run-as"
            placeholder="Choose member"
            invalid={!!requiredErrors.runAsUserId}
            describedBy={describedBy}
            value={state.runAsUserId}
            disabled={disabled}
            options={[
              { value: "", label: "Choose member" },
              ...(members.data ?? []).map((m) => ({ value: m.userId, label: m.name || m.email })),
            ]}
            onChange={(value) => {
              updateField("runAsUserId", value);
            }}
          />
        )}
      </ControlHint>
    </SettingsRow>
  );
  const editor = (
    <LoopEditorFlushContext value={{ readers, asyncState: submission.asyncProps["data-async"] }}>
      <LoopEditorErrorContext value={error}>
        <form
          ref={formRef}
          noValidate
          onSubmit={save}
          className="settings-col flex flex-col gap-8"
          data-testid="loop-editor"
        >
          {!canWrite && (
            <p className="text-xs text-t3">
              Read-only — only account owners and admins can edit loops.
            </p>
          )}
          <SettingsSection title="General">
            <SettingsRow label="Name" htmlFor="loop-name" description="Shown in the loops list.">
              <InlineEdit
                {...submission.asyncProps}
                id="loop-name"
                value={state.name}
                disabled={disabled}
                placeholder="Loop name"
                ariaLabel="Name"
                data-testid="loop-name"
                onChange={(value) => {
                  updateField("name", value);
                }}
              />
            </SettingsRow>
            <SettingsRow
              label="Action"
              className={SETTINGS_ROW_STACK_NARROW_PANE}
              description={
                state.provider === "schedule"
                  ? "Schedules require a finishing regular workflow. Conversational workflows cannot be published."
                  : "Follow-up resolves the owning task (PR head branch, commit, thread). No owner → the next loop is tried."
              }
            >
              <ToggleGroup
                {...submission.asyncProps}
                value={[state.action]}
                onValueChange={(values) => {
                  const choice = values[values.length - 1];
                  if (choice !== "create" && choice !== "follow_up") return;

                  let next: LoopEditorState = {
                    ...liveState.current,
                    action: choice,
                    afterClose: {
                      mode: choice === "follow_up" ? "reopen" : "stop",
                      ttlDays: 7,
                    },
                  };
                  const provider =
                    catalog.providers.find(
                      (p) =>
                        p.id === next.provider &&
                        p.types.some((t) => choice === "create" || t.followUpSupported),
                    ) ??
                    catalog.providers.find((p) =>
                      p.types.some((t) => choice === "create" || t.followUpSupported),
                    );
                  if (provider) next = selectLoopProvider(next, provider);
                  setState(next);
                }}
              >
                {(["create", "follow_up"] as const).map((choice) => (
                  <ToggleGroupItem
                    {...submission.asyncProps}
                    key={choice}
                    value={choice}
                    disabled={disabled || !!loopId || creating}
                    data-testid={`loop-action-${choice}`}
                  >
                    {choice === "create" ? "Create task" : "Follow up"}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </SettingsRow>
          </SettingsSection>
          <SettingsSection title="Trigger">
            <SettingsRow label="Source" description="Where events come from.">
              <LoopSelect
                align="end"
                ariaLabel="Provider"
                testId="loop-provider"
                placeholder="Choose source"
                value={state.provider}
                disabled={disabled || !!loopId || creating}
                options={sourceOptions}
                onChange={(value) => {
                  const provider = catalog.providers.find((p) => p.id === value);
                  if (provider) {
                    for (const read of readers.current.values()) read();
                    setState((s) => selectLoopProvider(s, provider));
                  }
                }}
              />
            </SettingsRow>
            {hasConnections && (
              <SettingsRow
                label="Connection"
                description="The installation or repository to listen on."
              >
                <ControlHint
                  hint={connections.error && loopReasonLabel(connections.error.message)}
                  role="alert"
                  focusLabel={disabled || connections.isFetching ? "Connection" : undefined}
                  className="justify-end"
                >
                  {(describedBy) => (
                    <LoopSelect
                      align="end"
                      ariaLabel="Connection"
                      testId="loop-connection"
                      invalid={connections.error !== null}
                      describedBy={describedBy}
                      placeholder="Choose connection"
                      value={connectionOptionKey(state.authorityConfig, connectionOptions)}
                      disabled={disabled || connections.isFetching}
                      options={connectionOptions.map((o) => ({
                        value: connectionOptionValue(o),
                        label: o.label,
                      }))}
                      onChange={(value) => {
                        const option = connectionOptions.find(
                          (o) => connectionOptionValue(o) === value,
                        );
                        if (option && isJsonObject(option.authorityConfig))
                          updateField("authorityConfig", option.authorityConfig);
                      }}
                    />
                  )}
                </ControlHint>
              </SettingsRow>
            )}
            {providerTypes.length > 0 && (
              <SettingsRow label="Event" description="The event that fires this loop.">
                {/* The icon sits left of the picker, whose right edge lines up
                    with the rows around it. */}
                <ControlHint
                  hint={selectedEventHint}
                  {...(state.eventTypes.length > 1 ? { role: "alert" as const } : {})}
                  testId={`loop-event-availability-${state.eventTypes[0] ?? ""}`}
                  focusLabel={disabled ? "Event" : undefined}
                  mark
                  className="flex-row-reverse"
                >
                  {(describedBy) => (
                    <LoopSelect
                      align="end"
                      ariaLabel="Event"
                      testId="loop-event-type"
                      describedBy={describedBy}
                      placeholder="Choose event"
                      value={state.eventTypes[0] ?? ""}
                      disabled={disabled}
                      invalid={state.eventTypes.length > 1}
                      options={providerTypes.map((type) => {
                        const availability = loopEventAvailability(
                          type,
                          state.authorityConfig,
                          connectionOptions,
                        );
                        const reason =
                          !state.eventTypes.includes(type.type) &&
                          availability &&
                          availability.state !== "available"
                            ? (availability.message ??
                              humanizeLoopCode(availability.reasonCode ?? availability.state))
                            : null;
                        const unavailable = reason !== null;
                        return {
                          value: type.type,
                          // A disabled option says why; the selected event's is the picker's tooltip.
                          label: reason ? `${type.label} — ${reason}` : type.label,
                          disabled:
                            unavailable ||
                            (!state.eventTypes.includes(type.type) &&
                              type.hasConnections &&
                              connections.isFetching),
                        };
                      })}
                      onChange={(value) => {
                        setState((s) => withLoopEventTypes(s, [value], catalog));
                      }}
                    />
                  )}
                </ControlHint>
              </SettingsRow>
            )}
            {state.provider === "schedule" && (
              <LoopScheduleFields
                projectId={projectId}
                state={state}
                setState={setState}
                disabled={disabled}
                error={error}
              />
            )}
            {isWebhook && (
              <>
                <SettingsRow label="Auth" description="How unc verifies requests to the endpoint.">
                  <LoopSelect
                    align="end"
                    ariaLabel="Auth"
                    testId="loop-webhook-auth"
                    value={state.authMode}
                    disabled={disabled}
                    options={[
                      { value: "hmac_sha256", label: "HMAC signature" },
                      { value: "static_header", label: "Static header" },
                    ]}
                    onChange={(value) => {
                      updateField(
                        "authMode",
                        value === "static_header" ? "static_header" : "hmac_sha256",
                      );
                    }}
                  />
                </SettingsRow>
                {state.authMode === "static_header" && (
                  <SettingsRow
                    label="Header name"
                    htmlFor="loop-webhook-header"
                    description="Header carrying the shared token."
                  >
                    <InlineEdit
                      {...submission.asyncProps}
                      id="loop-webhook-header"
                      ariaLabel="Header name"
                      placeholder="x-webhook-token"
                      data-testid="loop-webhook-header"
                      disabled={disabled}
                      value={state.authHeaderName}
                      onChange={(value) => {
                        updateField("authHeaderName", value);
                      }}
                    />
                  </SettingsRow>
                )}
                <LoopField
                  label="Endpoint"
                  description={
                    !loopId
                      ? "Save to generate the endpoint and reveal the secret once."
                      : undefined
                  }
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      {...submission.asyncProps}
                      className="min-w-0 flex-1 font-mono text-13"
                      aria-label="Endpoint"
                      readOnly
                      value={endpointUrl}
                      data-testid="loop-endpoint"
                    />
                    {endpointUrl && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => {
                          void copy(endpointUrl);
                        }}
                      >
                        Copy
                      </button>
                    )}
                    {loopId && canWrite && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={disabled}
                        onClick={() => {
                          openConfirm("rotate");
                        }}
                        data-testid="loop-rotate-secret"
                      >
                        Rotate secret
                      </button>
                    )}
                  </div>
                </LoopField>
              </>
            )}
            {routingField && (
              <SettingsRow
                label={routingField.label}
                htmlFor={state.provider === "slack" ? undefined : "loop-routing-field"}
                description="Only this channel. Empty listens to the whole workspace."
              >
                {state.provider === "slack" && routingField.key === "subject.channelId" ? (
                  <LoopSelect
                    align="end"
                    ariaLabel={routingField.label}
                    testId={`loop-filter-${routingField.key}`}
                    className="w-52 max-w-full"
                    value={slackRoutingValue}
                    options={[{ value: "", label: "Whole workspace" }, ...slackRoutingOptions]}
                    disabled={disabled}
                    onChange={(value) => {
                      setState((s) => withFilterField(s, routingField, value));
                    }}
                  />
                ) : (
                  <Input
                    {...submission.asyncProps}
                    id="loop-routing-field"
                    className="w-52 max-w-full"
                    aria-label={routingField.label}
                    data-testid={`loop-filter-${routingField.key}`}
                    value={typeof routingValue === "string" ? routingValue : ""}
                    disabled={disabled}
                    onChange={(event) => {
                      setState((s) => withFilterField(s, routingField, event.target.value));
                    }}
                  />
                )}
              </SettingsRow>
            )}
            {types.some((t) => t.requiresSamplePayload) && (
              <LoopField
                label="Sample payload"
                description="Required. Paste a request body; drives { autocomplete and publish-time validation."
              >
                <textarea
                  className="field min-h-24 w-full font-mono text-xs"
                  aria-label="Sample payload"
                  data-testid="loop-sample-payload"
                  value={state.sampleJson}
                  disabled={disabled}
                  onChange={(event) => {
                    updateField("sampleJson", event.target.value);
                  }}
                />
              </LoopField>
            )}
            {showConditions && (
              <LoopField
                label="Conditions"
                description={
                  state.action === "follow_up"
                    ? "Every condition must match. Task fields are checked after resolving the destination. Missing fields match exists = No."
                    : "Every condition must match. Without conditions, every event of this type fires."
                }
              >
                {state.conditions.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {state.conditions.map((row, index) => {
                      const path = conditionPath(row.path);
                      const pathType = pathOptions.find((option) => option.path === path)?.type;
                      const ops = conditionOpsForType(pathType);
                      const pathInvalid = /^task(?:[.\[]|$)/.test(path) && pathType === undefined;
                      // An unavailable field is the path picker's error, any
                      // other the value's.
                      const valueError =
                        !pathInvalid && error?.startsWith(`Condition ${path}:`) ? error : null;
                      const pickedValue =
                        row.op === "exists" || (pathType === "boolean" && row.op !== "in");
                      const patch = (change: Partial<ConditionDraft>) => {
                        setState((s) => ({
                          ...s,
                          conditions: s.conditions.map((c) =>
                            c.id === row.id ? { ...c, ...change } : c,
                          ),
                        }));
                      };
                      return (
                        <div
                          key={row.id}
                          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_minmax(0,1fr)_auto]"
                          data-testid="loop-condition"
                        >
                          <ControlHint
                            hint={pathInvalid ? "Destination fields are unavailable here" : null}
                            role="alert"
                            focusLabel={
                              disabled ? `Condition ${String(index + 1)} field` : undefined
                            }
                            className="w-full"
                          >
                            {(describedBy) => (
                              <ConditionPathPicker
                                ariaLabel={`Condition ${String(index + 1)} field`}
                                describedBy={describedBy}
                                testId={`loop-condition-path-${String(index)}`}
                                value={path}
                                options={pathOptions}
                                disabled={disabled}
                                invalid={pathInvalid}
                                onChange={(next) => {
                                  const nextOps = conditionOpsForType(
                                    pathOptions.find((option) => option.path === next)?.type,
                                  );
                                  patch({
                                    path: next,
                                    storedValue: undefined,
                                    op: nextOps.includes(row.op)
                                      ? row.op
                                      : (nextOps[0] ?? "exists"),
                                  });
                                }}
                              />
                            )}
                          </ControlHint>
                          <LoopSelect
                            ariaLabel={`Condition ${String(index + 1)} operator`}
                            testId={`loop-condition-op-${String(index)}`}
                            className="w-full"
                            value={row.op}
                            disabled={disabled}
                            options={CONDITION_OPS.filter(
                              (option) => ops.includes(option.value) || option.value === row.op,
                            )}
                            onChange={(op) => {
                              const known = CONDITION_OPS.find((option) => option.value === op);
                              if (known)
                                patch({
                                  op: known.value,
                                  ...(known.value === "exists" ? { value: "true" } : {}),
                                });
                            }}
                          />
                          {pickedValue ? (
                            <ControlHint
                              hint={valueError}
                              role="alert"
                              focusLabel={
                                disabled ? `Condition ${String(index + 1)} value` : undefined
                              }
                              className="w-full"
                            >
                              {(describedBy) => (
                                <LoopSelect
                                  describedBy={describedBy}
                                  ariaLabel={`Condition ${String(index + 1)} value`}
                                  testId={`loop-condition-value-${String(index)}`}
                                  className="w-full"
                                  placeholder="Choose"
                                  value={
                                    row.op === "exists" ? String(row.value !== "false") : row.value
                                  }
                                  invalid={valueError !== null}
                                  disabled={disabled}
                                  options={[
                                    { value: "true", label: "Yes" },
                                    { value: "false", label: "No" },
                                  ]}
                                  onChange={(value) => {
                                    patch({ value });
                                  }}
                                />
                              )}
                            </ControlHint>
                          ) : (
                            <Input
                              {...submission.asyncProps}
                              className="min-w-0"
                              aria-label={`Condition ${String(index + 1)} value`}
                              data-testid={`loop-condition-value-${String(index)}`}
                              aria-invalid={valueError !== null}
                              disabled={disabled}
                              placeholder={row.op === "in" ? "Comma-separated values" : "Value"}
                              value={row.value}
                              onChange={(event) => {
                                patch({ value: event.target.value });
                              }}
                            />
                          )}
                          <button
                            type="button"
                            className="iconbtn"
                            aria-label="Remove condition"
                            disabled={disabled}
                            onClick={() => {
                              setState((s) => ({
                                ...s,
                                conditions: s.conditions.filter((c) => c.id !== row.id),
                              }));
                            }}
                          >
                            <X width={14} height={14} />
                          </button>
                          {!pickedValue && valueError && (
                            <p role="alert" className="col-span-full text-xs text-destructive">
                              {valueError}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                <SettingsAddButton
                  label="Add condition"
                  className="self-start"
                  disabled={disabled}
                  data-testid="loop-add-condition"
                  onClick={() => {
                    setState((s) => ({
                      ...s,
                      conditions: [
                        ...s.conditions,
                        { id: crypto.randomUUID(), path: "", op: "eq", value: "" },
                      ],
                    }));
                  }}
                />
              </LoopField>
            )}
            {hasAdvanced && (
              <button
                type="button"
                className="flex items-center gap-1.5 self-start py-2 text-13 text-[var(--t2)] hover:text-[var(--t1)]"
                aria-expanded={showAdvanced}
                data-testid="loop-advanced-toggle"
                onClick={() => {
                  setShowAdvanced((open) => !open);
                }}
              >
                <ChevronRight
                  width={14}
                  height={14}
                  className={cn("transition-transform", showAdvanced && "rotate-90")}
                />
                Advanced
              </button>
            )}
            {hasAdvanced && showAdvanced && (
              <>
                {isWebhook && state.authMode === "hmac_sha256" && (
                  <>
                    <SettingsRow
                      label="Signature header"
                      htmlFor="loop-signature-header"
                      description="Header carrying the HMAC signature."
                    >
                      <InlineEdit
                        {...submission.asyncProps}
                        id="loop-signature-header"
                        ariaLabel="Signature header"
                        placeholder="x-signature"
                        value={state.authHeaderName}
                        disabled={disabled}
                        onChange={(value) => {
                          updateField("authHeaderName", value);
                        }}
                      />
                    </SettingsRow>
                    <SettingsRow
                      label="Timestamp header"
                      htmlFor="loop-timestamp-header"
                      description="Header carrying the signing timestamp."
                    >
                      <InlineEdit
                        {...submission.asyncProps}
                        id="loop-timestamp-header"
                        ariaLabel="Timestamp header"
                        placeholder="x-timestamp"
                        data-testid="loop-timestamp-header"
                        value={state.timestampHeaderName}
                        disabled={disabled}
                        onChange={(value) => {
                          updateField("timestampHeaderName", value);
                        }}
                      />
                    </SettingsRow>
                  </>
                )}
                {isWebhook && (
                  <SettingsRow
                    label="Occurrence id"
                    description="Leave the value empty to derive it from the request body."
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <LoopSelect
                        ariaLabel="Occurrence-id source"
                        value={state.occurrenceKind}
                        disabled={disabled}
                        options={[
                          { value: "header", label: "Header" },
                          { value: "template", label: "Payload template" },
                        ]}
                        onChange={(value) => {
                          updateField(
                            "occurrenceKind",
                            value === "template" ? "template" : "header",
                          );
                        }}
                      />
                      <Input
                        {...submission.asyncProps}
                        className="w-40 min-w-0"
                        aria-label="Occurrence-id value"
                        value={state.occurrenceValue}
                        disabled={disabled}
                        onChange={(event) => {
                          updateField("occurrenceValue", event.target.value);
                        }}
                      />
                    </div>
                  </SettingsRow>
                )}
                {hasLegacyFilter && (
                  <LoopField
                    label="Legacy filter"
                    description="Exact-match filter from an older loop. Clear it and use conditions instead."
                  >
                    <textarea
                      className="field min-h-20 w-full font-mono text-xs"
                      aria-label="Advanced filter"
                      data-testid="loop-advanced-filter"
                      value={state.filterJson}
                      disabled={disabled}
                      onChange={(event) => {
                        updateField("filterJson", event.target.value);
                      }}
                    />
                  </LoopField>
                )}
              </>
            )}
          </SettingsSection>
          {state.action === "follow_up" ? (
            <>
              {types.some((type) => type.machineAuthenticated) && (
                <SettingsSection title="Execution">{runAsControl}</SettingsSection>
              )}
              <LoopFollowupEditor
                state={state}
                setState={setState}
                types={types}
                disabled={disabled}
              />
            </>
          ) : (
            <>
              <SettingsSection title="Task">
                {runAsControl}
                <LoopField
                  label="Title"
                  description={
                    canWrite
                      ? "The task's title. Type { to insert a field from the payload or event."
                      : "The task's title."
                  }
                >
                  <LoopTextField
                    disabled={disabled}
                    singleLine
                    value={state.title}
                    schema={schema}
                    placeholder="Title"
                    testId="loop-title"
                    onChange={(value) => {
                      updateField("title", value);
                    }}
                  />
                </LoopField>
                <LoopField label="Brief" description="What the agent is asked to do.">
                  <LoopTextField
                    disabled={disabled}
                    value={state.brief}
                    schema={schema}
                    placeholder="Brief"
                    testId="loop-brief"
                    onChange={(value) => {
                      updateField("brief", value);
                    }}
                  />
                </LoopField>
                <LoopField
                  label="Dedupe key"
                  error={fieldError(/dedupe key/i)}
                  description={
                    state.provider === "schedule"
                      ? "Required for follow-up overlap. Leave empty for parallel or skip."
                      : "While a task with this key is open, new matches become follow-ups. An empty rendered key is refused."
                  }
                >
                  <LoopTextField
                    disabled={disabled}
                    singleLine
                    value={state.dedupeKey}
                    schema={schema}
                    placeholder="Dedupe key"
                    testId="loop-dedupe-key"
                    onChange={(value) => {
                      updateField("dedupeKey", value);
                    }}
                  />
                </LoopField>
              </SettingsSection>
              <SettingsSection title="Behavior">
                <SettingsRow
                  label="Result"
                  description="Code opens a branch and a PR; Other delivers an answer."
                >
                  <ToggleGroup
                    {...submission.asyncProps}
                    value={[state.product]}
                    onValueChange={(values) => {
                      const next = values[values.length - 1];
                      if (next === "code" || next === "other") updateField("product", next);
                    }}
                  >
                    {(["code", "other"] as const).map((value) => (
                      <ToggleGroupItem
                        {...submission.asyncProps}
                        value={value}
                        key={value}

                        data-testid={`loop-product-${value}`}
                        disabled={disabled || (value === "code" && !project.repoUrl)}
                      >
                        {value === "code" ? "Code" : "Other"}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </SettingsRow>
                {state.product === "code" && (
                  <>
                    <SettingsRow
                      label="Work on"
                      description="PR head needs a same-repo PR and write access."
                    >
                      <LoopSelect
                        align="end"
                        ariaLabel="Work on"
                        testId="loop-work-on"
                        disabled={disabled}
                        value={state.workOn}
                        options={[
                          { value: "new_branch", label: "New branch from base" },
                          ...(types.some((t) => t.supportsWorkOnTriggerHead)
                            ? [{ value: "trigger_pr_head", label: "Triggering PR head" }]
                            : []),
                        ]}
                        onChange={(value) => {
                          updateField(
                            "workOn",
                            value === "trigger_pr_head" ? "trigger_pr_head" : "new_branch",
                          );
                        }}
                      />
                    </SettingsRow>
                    {approvalRow}
                    <SettingsRow
                      label="Check in dev server"
                      description="Launches the dev server once the task is ready for review."
                    >
                      <Switch
                        {...submission.asyncProps}
                        checked={state.runDevServer}
                        disabled={disabled}
                        aria-label="Check in dev server"
                        onCheckedChange={(checked) => {
                          updateField("runDevServer", checked);
                        }}
                      />
                    </SettingsRow>
                  </>
                )}
                {state.product !== "code" && loopWorkflowIsCollab && approvalRow}
                {workflow.data?.defaultValidatorRoleId && (
                  <SettingsRow
                    label="Validate"
                    description={loopValidationDescription({
                      product: state.product,
                      resultOnly: loopWorkflowIsCollab && !state.requirePlanApproval,
                    })}
                  >
                    <ValidationEffortControl
                      resultOnly={loopWorkflowIsCollab && !state.requirePlanApproval}
                      value={state.validationEffort}
                      disabled={disabled}
                      onChange={(value) => {
                        updateField("validationEffort", value);
                      }}
                    />
                  </SettingsRow>
                )}
              </SettingsSection>
              <SettingsSection title="Execution">
                <SettingsRow
                  label="Runtime routing"
                  description={loopRuntimeRoutingHelp(state.runtimeRouting)}
                >
                  <LoopSelect
                    align="end"
                    ariaLabel="Runtime routing"
                    testId="loop-runtime-routing"
                    value={state.runtimeRouting}
                    disabled={disabled}
                    options={[
                      { value: "runtime", label: "Runtime" },
                      { value: "initiator", label: "Initiator's runtime" },
                    ]}
                    onChange={(value) => {
                      updateField(
                        "runtimeRouting",
                        value === "initiator" ? "initiator" : "runtime",
                      );
                    }}
                  />
                </SettingsRow>
                <SettingsRow
                  label="Workflow"
                  description="Per-role model overrides live in the picker."
                >
                  <ControlHint
                    hint={workflowError}
                    role="alert"
                    focusLabel={disabled ? "Workflow" : undefined}
                  >
                    {(describedBy) => (
                      <WorkflowSelect
                        invalid={workflowError !== null}
                        describedBy={describedBy}
                        workflowList={workflowOptions}
                        selectedWorkflowId={state.workflowId || null}
                        onSelectWorkflow={(id) => {
                          setState((s) => ({
                            ...s,
                            workflowId: id,
                            coordinatorAgentOverride: null,
                            workerAgentOverrides: {},
                            validationEffort: workflowOptions.find((w) => w.id === id)
                              ?.defaultValidatorRoleId
                              ? s.validationEffort
                              : "off",
                          }));
                        }}
                        selectPending={false}
                        disabled={disabled}
                        coordinatorConfig={coordinator}
                        coordinatorRole={workflow.data?.coordinatorRole ?? null}
                        onCoordinatorConfigChange={(next) => {
                          updateField(
                            "coordinatorAgentOverride",
                            workflow.data?.coordinatorAgent &&
                              sameConfig(next, workflow.data.coordinatorAgent)
                              ? null
                              : next,
                          );
                        }}
                        workerRoles={workflow.data?.workerRoles ?? []}
                        selectedRuntime={selectedRuntime}
                        overrides={state.workerAgentOverrides}
                        onOverridesChange={(next) => {
                          updateField("workerAgentOverrides", next);
                        }}
                      />
                    )}
                  </ControlHint>
                </SettingsRow>
                {state.runtimeRouting === "runtime" && (
                  <SettingsRow
                    label="Runtime"
                    description="The machine that runs tasks created by this loop."
                  >
                    <LoopRuntimePicker
                      value={state.runtimeId}
                      runtimes={runtimes.data ?? []}
                      pending={runtimes.isPending}
                      error={requiredErrors.runtimeId ?? fieldError(/runtime/i)}
                      disabled={disabled}
                      onChange={(value) => {
                        updateField("runtimeId", value);
                      }}
                    />
                  </SettingsRow>
                )}
                <SettingsRow label="Label" description="Files the task in its Tasks pane group.">
                  <ControlHint
                    hint={labelError}
                    role="alert"
                    focusLabel={disabled ? "Label" : undefined}
                    className="justify-end"
                  >
                    {(describedBy) => (
                      <LoopSelect
                        align="end"
                        ariaLabel="Label"
                        testId="loop-label"
                        invalid={labelError !== null}
                        describedBy={describedBy}
                        value={state.labelId ?? ""}
                        disabled={disabled}
                        options={[
                          { value: "", label: "No label" },
                          ...(labels.data ?? []).map((label) => ({
                            value: label.id,
                            label: label.name,
                          })),
                        ]}
                        onChange={(value) => {
                          updateField("labelId", value || null);
                        }}
                      />
                    )}
                  </ControlHint>
                </SettingsRow>
                {state.product === "code" && state.workOn === "new_branch" && (
                  <SettingsRow
                    label="Base branch"

                    description="The branch this task's worktree is cut from."
                  >
                    <div className="flex w-52 max-w-full flex-col gap-1">
                      <Input
                        {...submission.asyncProps}
                        aria-label="Base branch"
                        data-testid="loop-base-branch"
                        aria-invalid={branchBlocked || !!fieldError(/base.?branch/i)}
                        disabled={disabled}
                        placeholder={project.defaultBranch ?? "Default branch"}
                        value={state.baseBranch}
                        onChange={(event) => {
                          updateField("baseBranch", event.target.value);
                        }}
                      />
                      {branchIsTemplate && <p className="text-xs text-t3">Resolved per event</p>}
                      {branchBlocked && (
                        <p role="status" className="text-xs text-destructive">
                          {!normalizedBranch.ok
                            ? "Invalid base branch"
                            : checkingBranch
                              ? "Checking base branch…"
                              : ((branchCheck.error
                                  ? loopReasonLabel(branchCheck.error.message)
                                  : null) ??
                                (branchCheck.data?.exists === false
                                  ? "Base branch does not exist"
                                  : "Checking base branch…"))}
                        </p>
                      )}
                      {fieldError(/base.?branch/i) && (
                        <p role="alert" className="text-xs text-destructive">
                          {error}
                        </p>
                      )}
                    </div>
                  </SettingsRow>
                )}
              </SettingsSection>
              <SettingsSection
                title="Follow-ups"
                description="What the open task receives. Any unc user continues the task; others are context only."
              >
                {(["repeats", "replies"] as const).map((key) => {
                  const overlapError = key === "repeats" ? repeatsOverlapError : null;
                  const switchLabel = key === "repeats" ? "Repeats" : "Replies in task channels";
                  const switchDisabled = disabled || (key === "repeats" && !state.dedupeKey.trim());
                  return (
                    <div key={key} className="flex flex-col">
                      <SettingsRow
                        label={switchLabel}
                        description={
                          key === "repeats"
                            ? state.dedupeKey.trim()
                              ? "A new match with the same dedupe key."
                              : "Set a dedupe key first."
                            : "A reply arriving through one of the task's channels."
                        }
                      >
                        <div className="flex items-center gap-2">
                          {key === "repeats" && (
                            // Keep the input mounted to preserve incomplete numeric text.
                            <Input
                              className={cn(
                                "w-16 text-center tabular-nums",
                                !state.repeats.enabled && "hidden",
                              )}
                              type="number"
                              inputMode="numeric"
                              min={1}
                              placeholder="∞"
                              aria-label="Max repeats"
                              title="Max repeats per task; empty = unlimited"
                              aria-invalid={error === MAX_REPEATS_ERROR ? true : undefined}
                              data-testid="loop-repeats-max"
                              disabled={disabled}
                              value={
                                state.repeats.max === null || Number.isNaN(state.repeats.max)
                                  ? ""
                                  : state.repeats.max
                              }
                              onChange={readRepeatsMax}
                              onInput={readRepeatsMax}
                            />
                          )}
                          <ControlHint
                            hint={overlapError}
                            role="alert"
                            focusLabel={switchDisabled ? switchLabel : undefined}
                          >
                            {(describedBy) => (
                              <Switch
                                {...submission.asyncProps}
                                checked={state[key].enabled}
                                aria-label={switchLabel}
                                aria-invalid={overlapError !== null}
                                aria-describedby={describedBy}
                                disabled={switchDisabled}
                                data-testid={`loop-${key}-enabled`}
                                onCheckedChange={(checked) => {
                                  setState((s) => ({
                                    ...s,
                                    [key]: { ...s[key], enabled: checked },
                                  }));
                                }}
                              />
                            )}
                          </ControlHint>
                        </div>
                      </SettingsRow>
                      {key === "repeats" && error === MAX_REPEATS_ERROR && (
                        <p role="alert" className="text-xs text-destructive">
                          {error}
                        </p>
                      )}
                      {state[key].enabled && (
                        <LoopTextField
                          disabled={disabled}
                          value={state[key].message}
                          schema={schema}
                          taskSchema={TASK_SNAPSHOT_SCHEMA}
                          placeholder={`${key === "repeats" ? "Repeats" : "Replies"} message`}
                          testId={`loop-${key}-message`}
                          onChange={(value) => {
                            setState((s) => ({ ...s, [key]: { ...s[key], message: value } }));
                          }}
                        />
                      )}
                    </div>
                  );
                })}
                <LoopAfterClose state={state} setState={setState} disabled={disabled} />
              </SettingsSection>
              <SettingsSection
                title="Channels"
                description="Channels are attached to the task. Channels with Result enabled receive the final Result. Public channels of a private origin require Share consent; unchecked channels are available for explicit agent posts."
              >
                {hasOrigin && (
                  <SettingsRow
                    label="Where it was triggered"
                    description="The thread, issue or PR the event came from."
                  >
                    <label className="flex items-center gap-2 text-13 text-[var(--t2)]">
                      {/* Visible caption only; the switch names itself. */}
                      <span aria-hidden="true">Result</span>
                      <Switch
                        {...submission.asyncProps}
                        checked={originResult}
                        disabled={disabled}
                        aria-label="Result where it was triggered"
                        data-testid="loop-origin-result"
                        onCheckedChange={(checked) => {
                          setState((s) => ({
                            ...s,
                            channels: [
                              ...s.channels.filter((c) => "provider" in c),
                              { triggerOrigin: true, result: checked },
                            ],
                          }));
                        }}
                      />
                    </label>
                  </SettingsRow>
                )}
                {state.channels.map((channel, index) => {
                  if (!("provider" in channel)) return null;
                  const label = loopChannelLabel(channel, channelOptions);
                  return (
                    <SettingsRow
                      key={channelKey(channel)}
                      label={label}
                      description={loopChannelKindLabel(channel.kind)}
                    >
                      <div className="flex items-center gap-3">
                        <label className="flex items-center gap-2 text-13 text-[var(--t2)]">
                          <span aria-hidden="true">Result</span>
                          <Switch
                            {...submission.asyncProps}
                            aria-label={`Result for ${label}`}
                            checked={channel.result}
                            disabled={disabled}
                            onCheckedChange={(checked) => {
                              setState((s) => ({
                                ...s,
                                channels: s.channels.map((c, i) =>
                                  i === index ? { ...c, result: checked } : c,
                                ),
                              }));
                            }}
                          />
                        </label>
                        {canWrite && (
                          <button
                            type="button"
                            className="iconbtn"
                            aria-label="Remove channel"
                            disabled={disabled}
                            onClick={() => {
                              setState((s) => ({
                                ...s,
                                channels: s.channels.filter((_, i) => i !== index),
                              }));
                            }}
                          >
                            <X width={14} height={14} />
                          </button>
                        )}
                      </div>
                    </SettingsRow>
                  );
                })}
                {!hasOrigin && !state.channels.length && (
                  <p className="py-2 text-13 text-t3">No channels</p>
                )}
                {canWrite && (
                  <LoopSelect
                    ariaLabel="Add channel"
                    testId="loop-add-channel"
                    placeholder="Add channel"
                    className="mt-2 self-start"
                    value=""
                    disabled={disabled}
                    options={channelOptions
                      .filter(
                        (option) =>
                          !state.channels.some(
                            (c) => "provider" in c && channelKey(c) === channelKey(option),
                          ),
                      )
                      .map((option) => ({ value: channelKey(option), label: option.label }))}
                    onChange={(value) => {
                      const option = channelOptions.find((o) => channelKey(o) === value);
                      if (option)
                        setState((s) => ({
                          ...s,
                          channels: [
                            ...s.channels,
                            {
                              provider: option.provider,
                              kind: option.kind,
                              destination: option.destination,
                              result: true,
                              triggerOrigin: false,
                            },
                          ],
                        }));
                    }}
                  />
                )}
              </SettingsSection>
            </>
          )}
          <div
            data-testid="loop-editor-actions"
            className={`flex flex-wrap items-center justify-between gap-3 ${requiredSummary ? "sticky -bottom-4 z-10 -mx-4 bg-popover px-4 pb-4 sm:-bottom-6 sm:-mx-6 sm:px-6 sm:pb-6" : ""}`}
          >
            {requiredSummary ? (
              <p
                role="status"
                data-testid="loop-required-summary"
                className="w-full text-13 text-destructive"
              >
                {requiredSummary}
              </p>
            ) : null}
            {error && (
              <div
                ref={errorRef}
                tabIndex={-1}
                role="alert"
                data-testid="loop-editor-footer-error"
                className="w-full rounded-md border border-destructive/30 bg-destructive/5 p-3 text-13 text-destructive break-words outline-none focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:-1px]"
              >
                {error}
              </div>
            )}
            {canWrite ? (
              <SettingsFormActions
                className="mt-0 w-full"
                submitLabel="Save"
                submitTestId="loop-save"
                onCancel={onDone}
                pending={busy}
                disabled={branchBlocked}
              >
                {loop && !loop.deletable ? (
                  <p className="text-13 text-t3">Built-in — can be disabled, not deleted</p>
                ) : loopId ? (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    data-testid="loop-delete"
                    onClick={() => {
                      openConfirm("delete");
                    }}
                  >
                    Remove
                  </button>
                ) : null}
              </SettingsFormActions>
            ) : (
              <div className="flex w-full items-center justify-between gap-4">
                {loop && !loop.deletable ? (
                  <p className="text-13 text-t3">Built-in — can be disabled, not deleted</p>
                ) : (
                  <span />
                )}
                <button type="button" className="btn btn-ghost" onClick={onDone}>
                  Close
                </button>
              </div>
            )}
          </div>
        </form>
        <AlertDialog
          open={confirm !== null}
          onOpenChange={(open) => {
            if (open || confirming) return;
            setConfirm(null);
            setConfirmError(null);
          }}
        >
          <AlertDialogContent ref={confirmHost}>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirm === "delete" ? "Remove loop?" : "Rotate secret?"}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirm === "delete"
                  ? "New events will no longer create tasks with this loop."
                  : "The current secret stops working immediately. The replacement is revealed only once."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {confirmError && confirmError.action === confirm ? (
              <p
                role="alert"
                className="text-13 text-destructive wrap-anywhere"
                data-testid="loop-editor-confirm-error"
              >
                {confirmError.message}
              </p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={confirming}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={confirming || !canWrite}
                onClick={() => {
                  void confirmed();
                }}
              >
                {confirm === "delete" ? "Remove" : "Rotate secret"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <Dialog
          open={reveal !== null}
          onOpenChange={(open) => {
            if (!open) dismissReveal();
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Webhook credentials</DialogTitle>
              <DialogDescription>Copy the secret now. It is revealed only once.</DialogDescription>
            </DialogHeader>
            {reveal && isJsonObject(reveal) && (
              <div className="space-y-3">
                {["url", "secret"].map((key) =>
                  typeof reveal[key] === "string" ? (
                    <LoopField key={key} label={key === "url" ? "Endpoint" : "Secret"}>
                      <div className="flex min-w-0 gap-2">
                        <input
                          readOnly
                          className="field min-w-0 flex-1 font-mono text-xs"
                          aria-label={key === "url" ? "Webhook endpoint" : "Webhook secret"}
                          value={reveal[key]}
                          data-testid={`loop-reveal-${key}`}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            const value = reveal[key];
                            if (typeof value === "string") void copy(value);
                          }}
                        >
                          Copy
                        </Button>
                      </div>
                    </LoopField>
                  ) : null,
                )}
              </div>
            )}
            <DialogFooter>
              <Button type="button" onClick={dismissReveal}>
                Done
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </LoopEditorErrorContext>
    </LoopEditorFlushContext>
  );
  return <TemplateEventSchemaContext value={eventSchema}>{editor}</TemplateEventSchemaContext>;
}
