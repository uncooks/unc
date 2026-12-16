"use client";

import type { ReactNode } from "react";
import type { WorkerRoleEdit } from "@/hooks/use-task-worker-overrides";
import type { AsyncState } from "@/hooks/use-async-control";

import { useMemo, useState } from "react";
import { trpc } from "@/components/providers";
import { PickerButton, PickerChevron } from "@/components/ui/picker-trigger";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  AgentSection,
  ChangedBadge,
  ConfigRow,
  GoalWorkflowMarker,
  sameConfig,
  WORKFLOW_PANEL_BOUNDS,
  WORKFLOW_PANEL_POPUP,
  WorkflowPanel,
  WorkflowPanelConfig,
  WorkflowPanelList,
} from "@/components/workflow-select";
import { EFFORTS } from "@/components/validation-effort-control";
import type { RuntimeRow } from "@/components/runtime-select";
import { defaultAgentPrefs } from "@/lib/agent-prefs";
import { childConfigKey, parseChildConfigKey } from "@/lib/child-workflow-keys";
import type { AgentConfig } from "@/server/db/json-types";
import type { ValidationEffort } from "@/server/db/schema";

export interface ChildWorkflowRole {
  id: string;
  name: string;
  /** Second half of the avatar seed — see `lib/role-avatar`. */
  avatarVariant: number;
  /** Uploaded image replacing the generated face, or null. */
  avatarImage: string | null;
  agent: AgentConfig;
}

export interface ChildWorkflowOption {
  id: string;
  name: string;
  coordinatorRoleId: string;
  coordinatorAgent: AgentConfig | null;
  coordinatorName: string | null;
  coordinatorAvatarVariant: number;
  coordinatorAvatarImage: string | null;
  workerRoles: ChildWorkflowRole[];
  /** A collab may run goal children; a goal never lists goal workflows. */
  isGoalWorkflow?: boolean;
  /** Whether a regular child on this workflow would have a validator. */
  hasValidator?: boolean;
}

const FALLBACK_CONFIG: AgentConfig = {
  type: defaultAgentPrefs.adapterId,
  model: defaultAgentPrefs.model,
};

/** No override: the child takes its parent creator's preferred effort. */
const DEFAULT_EFFORT = "default";

const CHILD_EFFORTS: readonly { value: string; label: string; tooltip: string }[] = [
  {
    value: DEFAULT_EFFORT,
    label: "Default",
    tooltip:
      "No override: the task creator's preferred effort, or Off when the subtask has no validator",
  },
  ...EFFORTS,
];

function isEffort(value: string | undefined): value is ValidationEffort {
  return EFFORTS.some((effort) => effort.value === value);
}

/**
 * A child workflow's validation effort: the setup view's Validate dial plus a
 * leading Default segment, which stores no override (`null`).
 */
export function ChildWorkflowEffortControl({
  workflowName,
  value,
  onChange,
  asyncState,
  disabled,
}: {
  workflowName: string;
  value: ValidationEffort | null;
  onChange: (value: ValidationEffort | null) => void;
  asyncState: AsyncState;
  disabled: boolean;
}) {
  const current = value ?? DEFAULT_EFFORT;
  return (
    <ToggleGroup
      value={[current]}
      onValueChange={(values) => {
        // Clicking the selected segment deselects (empty array): keep the
        // current effort, the dial has no "nothing" state.
        const next = values[values.length - 1];
        if (next === undefined || next === current) return;
        if (next === DEFAULT_EFFORT) onChange(null);
        else if (isEffort(next)) onChange(next);
      }}
      aria-label={`Validation effort for ${workflowName}`}
      // Five `px-2` segments, about 276px: they fit a 320px phone's popup.
      className="max-w-full"
      data-async={asyncState}
      data-testid={`child-workflow-effort-${workflowName}`}
    >
      {CHILD_EFFORTS.map((effort) => (
        <Tooltip key={effort.value}>
          <TooltipTrigger
            render={
              <ToggleGroupItem
                value={effort.value}
                aria-label={`Validation effort for ${workflowName}: ${effort.label}`}
                disabled={disabled}
                className="px-2"
                data-testid={`child-workflow-effort-${workflowName}-${effort.value}`}
              />
            }
          >
            {effort.label}
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-56">
            {effort.tooltip}
          </TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}

interface ResolvedRole {
  id: string;
  name: string;
  avatarVariant: number;
  avatarImage: string | null;
  agent: AgentConfig;
  isCoordinator: boolean;
}

/** The workflow's coordinator as a ResolvedRole (always present). */
function coordRoleOf(wf: ChildWorkflowOption): ResolvedRole {
  return {
    id: wf.coordinatorRoleId,
    name: wf.coordinatorName ?? "Coordinator",
    avatarVariant: wf.coordinatorAvatarVariant,
    avatarImage: wf.coordinatorAvatarImage,
    agent: wf.coordinatorAgent ?? FALLBACK_CONFIG,
    isCoordinator: true,
  };
}

/** Coordinator role first, then worker roles — the config rows shown per workflow. */
function rolesOf(wf: ChildWorkflowOption): ResolvedRole[] {
  return [
    coordRoleOf(wf),
    ...wf.workerRoles.map((r) => ({
      id: r.id,
      name: r.name,
      avatarVariant: r.avatarVariant,
      avatarImage: r.avatarImage,
      agent: r.agent,
      isCoordinator: false,
    })),
  ];
}

/**
 * Goal and collab control that limits which workflows the parent's
 * coordinator may use for children AND pins a coordinator + per-worker-role
 * model for each allowed workflow. A collab renders one control per project
 * (its own and each linked one, see `CollabChildWorkflowGroup`). Persisted on
 * the parent task's `workerAgentOverrides` under
 * COMPOSITE `"<workflowId>:<roleId>"` keys (see `lib/child-workflow-keys`);
 * `value` here is exactly that composite-key subset.
 *
 * "Precheck all, store nothing": a pristine group (empty `value`) renders every
 * workflow checked at role defaults and stores nothing (unrestricted — future
 * workflows keep auto-allowing). The first real change persists an explicit
 * allow-list — a checked workflow always stores at least its coordinator key as
 * the allow marker. Re-checking everything AND resetting every role to its
 * default collapses back to empty. The last checked workflow can't be unchecked
 * (an empty stored map only ever means "all allowed", never "allow nothing").
 */
export function ChildWorkflowsSelect({
  workflows,
  disabled = false,
  selectedRuntime,
  value,
  onChange,
  hideLabel = false,
  variant = "setup",
  triggerTestId = "task-setup-child-workflows-trigger",
  triggerValue,
  showChangedMark = false,
  className,
  asyncState,
  renderValidationEffort,
  roleState,
  scopeLabel,
}: {
  asyncState?: AsyncState;
  /** The linked project's slug when this control edits that project's group. */
  scopeLabel?: string;

  workflows: ChildWorkflowOption[];
  disabled?: boolean;
  selectedRuntime: RuntimeRow | undefined;
  value: Record<string, AgentConfig>;
  onChange: (next: Record<string, AgentConfig>, role?: WorkerRoleEdit) => void;
  roleState?: (role: string) => AsyncState;
  /** Drop the built-in "Subtasks:" prefix — set when a labelled row already names it. */
  hideLabel?: boolean;
  /** The right sidebar's compact mono 12px / 24px picker rhythm. */
  variant?: "setup" | "sidebar";
  triggerTestId?: string;
  /** Optional display-only value; the popover still edits child workflows. */
  triggerValue?: string;
  /** Marks that the child-workflow policy contains a non-default choice. */
  showChangedMark?: boolean;
  /** Per-child validation effort is editable only during setup. */
  renderValidationEffort?: (workflow: ChildWorkflowOption) => ReactNode;
  /** Placement on the caller's row, e.g. `PICKER_EDGE_END`. */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  // The workflow whose agents the right pane shows. Seeded on each open (below)
  // so a customization is the first thing in view.
  const [focused, setFocused] = useState<string | null>(null);
  const adapters = selectedRuntime?.availableAdapters ?? [];

  const pristine = Object.keys(value).length === 0;
  const isChecked = (wf: ChildWorkflowOption): boolean =>
    pristine ? true : Object.keys(value).some((k) => parseChildConfigKey(k)?.workflowId === wf.id);
  const roleCfg = (wf: ChildWorkflowOption, role: ResolvedRole): AgentConfig =>
    value[childConfigKey(wf.id, role.id)] ?? role.agent;
  /** Roles whose stored config differs from the role's own default. */
  const changedRoles = (wf: ChildWorkflowOption): number =>
    pristine
      ? 0
      : rolesOf(wf).filter(
          (role) =>
            childConfigKey(wf.id, role.id) in value && !sameConfig(roleCfg(wf, role), role.agent),
        ).length;
  const allowedCount = pristine
    ? workflows.length
    : new Set(
        Object.keys(value)
          .map((k) => parseChildConfigKey(k)?.workflowId)
          .filter((id): id is string => id !== undefined),
      ).size;

  // Every workflow present with at least its coordinator key (the allow marker),
  // preserving existing customizations — the base when leaving the pristine state.
  const materializeFull = (): Record<string, AgentConfig> => {
    const m: Record<string, AgentConfig> = { ...value };
    for (const wf of workflows) {
      const coord = coordRoleOf(wf);
      const ck = childConfigKey(wf.id, coord.id);
      if (!(ck in m)) m[ck] = coord.agent;
    }
    return m;
  };

  // Collapse "all checked AND every role at its default" back to pristine {} so
  // the unrestricted state (and future-added workflows) is preserved.
  const normalize = (next: Record<string, AgentConfig>): Record<string, AgentConfig> => {
    const allChecked = workflows.every((wf) => childConfigKey(wf.id, coordRoleOf(wf).id) in next);
    if (!allChecked) return next;
    const allDefault = Object.entries(next).every(([key, cfg]) => {
      const parsed = parseChildConfigKey(key);
      if (!parsed) return false;
      const wf = workflows.find((w) => w.id === parsed.workflowId);
      const role = wf ? rolesOf(wf).find((r) => r.id === parsed.roleId) : undefined;
      return role ? sameConfig(cfg, role.agent) : false;
    });
    return allDefault ? {} : next;
  };

  const toggle = (wf: ChildWorkflowOption) => {
    if (isChecked(wf)) {
      if (allowedCount <= 1) return; // never leave zero allowed
      const base = pristine ? materializeFull() : value;
      const next = Object.fromEntries(
        Object.entries(base).filter(([k]) => parseChildConfigKey(k)?.workflowId !== wf.id),
      );
      onChange(normalize(next));
    } else {
      const base = pristine ? materializeFull() : { ...value };
      const coord = coordRoleOf(wf);
      base[childConfigKey(wf.id, coord.id)] = roleCfg(wf, coord);
      onChange(normalize(base));
    }
  };

  const setRoleConfig = (wf: ChildWorkflowOption, role: ResolvedRole, cfg: AgentConfig) => {
    const base = pristine ? materializeFull() : value;
    const key = childConfigKey(wf.id, role.id);
    // A worker role back at its default drops its key; the coordinator key is
    // kept regardless (it is the workflow's allow marker).
    const next =
      !role.isCoordinator && sameConfig(cfg, role.agent)
        ? Object.fromEntries(Object.entries(base).filter(([k]) => k !== key))
        : { ...base, [key]: cfg };
    onChange(normalize(next), { key, before: roleCfg(wf, role), after: cfg, defaults: role.agent });
  };

  // First the workflow with a changed role, else the first allowed one.
  const seedFocus = (): ChildWorkflowOption | undefined =>
    workflows.find((wf) => changedRoles(wf) > 0) ?? workflows.find(isChecked) ?? workflows[0];
  const focusedWf = workflows.find((wf) => wf.id === focused) ?? seedFocus();
  const focusedChecked = focusedWf ? isChecked(focusedWf) : false;
  const focusedRoles = focusedWf ? rolesOf(focusedWf) : [];
  const coordinator = focusedRoles.find((role) => role.isCoordinator);
  const workers = focusedRoles.filter((role) => !role.isCoordinator);

  // Every workflow's effort control is rendered on every pass and parked in one
  // fixed slot, so a write in flight keeps its control mounted while the
  // focus, the allow-list or the runtime changes.
  const efforts = renderValidationEffort
    ? workflows.map((wf) => ({ wf, node: renderValidationEffort(wf) }))
    : [];
  const focusedEffort = efforts.find(({ wf }) => wf.id === focusedWf?.id)?.node;
  // Agent pickers render only while open: the popup can stay mounted for the
  // effort slot, and closed rows would duplicate the setup's own picker labels
  // (e.g. "Coordinator adapter") on the page.
  const showAgents = open && focusedChecked && selectedRuntime != null;
  const showEffort = focusedChecked && focusedEffort != null;
  // Hidden, never removed: an unchecked workflow always explains itself, and
  // a checked one with nothing to show keeps the parked controls mounted.
  const configHidden = focusedChecked && !showAgents && !showEffort;

  const changedTotal = workflows.reduce((sum, wf) => sum + changedRoles(wf), 0);
  const selectionLabel = pristine
    ? "All workflows"
    : `${String(workflows.filter(isChecked).length)} of ${String(workflows.length)}`;
  const triggerLabel =
    triggerValue && !pristine && !workflows.some(isChecked)
      ? "No allowed workflows available"
      : (triggerValue ?? selectionLabel);

  const roleRow = (wf: ChildWorkflowOption, role: ResolvedRole) => {
    const key = childConfigKey(wf.id, role.id);
    const cfg = roleCfg(wf, role);
    return (
      <ConfigRow
        key={role.id}
        label={role.name}
        roleId={role.id}
        avatarVariant={role.avatarVariant}
        avatarImage={role.avatarImage}
        adapters={adapters}
        config={cfg}
        asyncState={roleState?.(key)}
        stacked
        badge={key in value && !sameConfig(cfg, role.agent) ? <ChangedBadge /> : undefined}
        onChange={(next) => {
          setRoleConfig(wf, role, next);
        }}
      />
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setFocused(seedFocus()?.id ?? null);
      }}
    >
      <PopoverTrigger
        render={
          <PickerButton
            compact={variant === "sidebar"}
            data-async={asyncState}
            disabled={disabled}
            aria-label={
              variant === "sidebar"
                ? `Allowed child workflows${scopeLabel ? ` in ${scopeLabel}` : ""}`
                : undefined
            }
            // Shifted onto the column edge; see `pickerTriggerClass`.
            className={cn(variant === "sidebar" && "-translate-x-1.5", className)}
          />
        }
        data-testid={triggerTestId}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {hideLabel ? null : <span className="text-t3">Subtasks:</span>}
          <span className="truncate">{triggerLabel}</span>
          {showChangedMark && (
            <span
              className="shrink-0 text-t2"
              title="Subtask workflow settings changed"
              aria-label="Subtask workflow settings changed"
            >
              *
            </span>
          )}
          {/* The Workflow picker's mark; the sidebar's compact value keeps `*`. */}
          {variant === "setup" && changedTotal > 0 && <ChangedBadge count={changedTotal} />}
        </span>
        <PickerChevron compact={variant === "sidebar"} />
      </PopoverTrigger>
      {/* `end`, not `start`: the trigger sits at the right edge of its row and
          the panel is `w-max`, so focusing a workflow with more agents widens
          it. Anchored left, that growth runs into the viewport edge and the
          positioner shifts the whole panel; anchored right, the corner under
          the trigger stays put and the panel grows leftward into free space. */}
      <PopoverContent
        keepMounted={renderValidationEffort != null}
        align="end"
        {...WORKFLOW_PANEL_BOUNDS}
        className={WORKFLOW_PANEL_POPUP}
      >
        <WorkflowPanel testId="child-workflows-panel">
          {/* The setup row this control sits in is already labelled
              "Subtasks" and carries the full sentence as its description. */}
          <WorkflowPanelList title={`Allowed workflows${scopeLabel ? ` · ${scopeLabel}` : ""}`}>
            {workflows.map((wf) => {
              const checked = isChecked(wf);
              const disableUncheck = checked && allowedCount <= 1;
              const changed = changedRoles(wf);
              const active = wf.id === focusedWf?.id;
              return (
                // Two targets on one row: the checkbox allows the workflow, the
                // name shows its agents. The checkbox's hit area is narrowed to
                // the 8px gap so a click on the name never flips it.
                <div
                  key={wf.id}
                  className={cn("itm flex min-h-8 items-center gap-2 pl-2", active && "sel")}
                >
                  <Checkbox
                    checked={checked}
                    disabled={disableUncheck}
                    aria-label={`Allow ${wf.name}`}
                    className="after:-inset-x-2"
                    onCheckedChange={() => {
                      toggle(wf);
                      setFocused(wf.id);
                    }}
                    data-testid={`child-workflow-check-${wf.name}`}
                  />
                  <button
                    type="button"
                    aria-current={active ? "true" : undefined}
                    onClick={() => {
                      setFocused(wf.id);
                    }}
                    className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-[var(--radius-6)] pr-2 text-left outline-none focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-[-2px]"
                    data-testid={`child-workflow-focus-${wf.name}`}
                  >
                    {/* Wraps rather than truncates: the row is the only place the
                        workflow is named, for keyboard and touch users too. */}
                    <span className="min-w-0 py-1 font-mono text-13 wrap-anywhere">{wf.name}</span>
                    {wf.isGoalWorkflow ? <GoalWorkflowMarker /> : null}
                    {checked && changed > 0 ? (
                      <span className="ml-auto shrink-0 pl-2 text-13 text-t3">
                        {changed} changed
                      </span>
                    ) : null}
                  </button>
                </div>
              );
            })}
          </WorkflowPanelList>

          {/* Children in a fixed order, so the parked effort slot keeps its
              position (and its controls their state) whatever shows above it. */}
          <WorkflowPanelConfig hidden={configHidden}>
            {focusedWf && !focusedChecked ? (
              <AgentSection title={focusedWf.name} first>
                <p className="max-w-[21rem] px-3.5 pb-2 text-13 text-t3">
                  Not allowed. Check it to let the coordinator start these subtasks.
                </p>
              </AgentSection>
            ) : null}
            {focusedWf && showAgents ? (
              <>
                <AgentSection title="Coordinator" first>
                  {coordinator ? roleRow(focusedWf, coordinator) : null}
                </AgentSection>
                {workers.length > 0 ? (
                  <AgentSection title="Worker models">
                    {workers.map((role) => roleRow(focusedWf, role))}
                  </AgentSection>
                ) : null}
              </>
            ) : null}
            {showEffort ? <AgentSection title="Validation" first={!showAgents} /> : null}
            {renderValidationEffort ? (
              <div className={showEffort ? "pb-2 pl-3.5 pr-2.5 pt-0.5" : "hidden"}>
                {efforts.map(({ wf, node }) => (
                  <div
                    key={wf.id}
                    className={wf.id === focusedWf?.id && isChecked(wf) ? "contents" : "hidden"}
                  >
                    {node}
                  </div>
                ))}
              </div>
            ) : null}
          </WorkflowPanelConfig>
        </WorkflowPanel>
      </PopoverContent>
    </Popover>
  );
}

/** A collab's Subtasks groups: its own project first, then each linked one. */
export function useCollabChildProjects(projectId: string, enabled: boolean) {
  const { data } = trpc.project.listLinks.useQuery({ projectId }, { enabled });
  return useMemo(
    () => [
      { projectId, slug: undefined as string | undefined },
      ...(data?.links ?? []).map((link) => ({ projectId: link.id, slug: link.slug })),
    ],
    [projectId, data],
  );
}

/**
 * One project's group of a collab's child-workflow policy. `value` is the
 * whole composite-key map; the control edits only the keys of this project's
 * workflows and `onChange` hands back the whole map with every other key kept.
 * Only an unrestricted group without choices renders `fallback`.
 */
export function CollabChildWorkflowGroup({
  groupProjectId,
  value,
  onChange,
  render,
  row = (content) => content,
  fallback = null,
}: {
  groupProjectId: string;
  /** Shown instead while the project lists no workflows. */
  fallback?: ReactNode;
  /** Keep the project label around the picker and its non-editable states. */
  row?: (content: ReactNode) => ReactNode;
  value: Record<string, AgentConfig>;
  onChange: (
    next: Record<string, AgentConfig>,
    role: WorkerRoleEdit | undefined,
    group: { projectId: string; workflowIds: readonly string[] },
  ) => void;
  render: (group: {
    workflows: ChildWorkflowOption[];
    value: Record<string, AgentConfig>;
    onChange: (next: Record<string, AgentConfig>, role?: WorkerRoleEdit) => void;
  }) => ReactNode;
}) {
  // Eligibility can hide a saved Goal, but it still belongs to this project
  // for both normalization and the server's restricted-edit claims.
  const membership = trpc.workflow.list.useQuery({ projectId: groupProjectId }, { retry: false });
  const eligible = trpc.workflow.childConfigs.useQuery(
    { projectId: groupProjectId, includeGoal: true },
    { retry: false },
  );
  const retry = () =>
    row(
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => {
          void membership.refetch();
          void eligible.refetch();
        }}
      >
        Retry loading workflows
      </button>,
    );
  if (membership.isError || eligible.isError) return retry();
  if (!membership.data || !eligible.data)
    return row(<span className="text-13 text-t3">Loading workflows…</span>);
  const workflows = eligible.data;
  const ids = new Set(
    membership.data
      .filter(
        (wf) =>
          !wf.isCollabWorkflow &&
          !wf.isManagerWorkflow &&
          wf.projectId === groupProjectId &&
          !wf.deletedAt,
      )
      .map((wf) => wf.id),
  );
  if (workflows.some((wf) => !ids.has(wf.id)))
    return membership.isFetching || eligible.isFetching
      ? row(<span className="text-13 text-t3">Loading workflows…</span>)
      : retry();
  const inGroup = (key: string) => {
    const workflowId = parseChildConfigKey(key)?.workflowId;
    return workflowId !== undefined && ids.has(workflowId);
  };
  const groupValue = Object.fromEntries(Object.entries(value).filter(([key]) => inGroup(key)));
  if (workflows.length === 0)
    return Object.keys(groupValue).length
      ? row(<span className="text-13 text-t3">Restricted · no allowed workflows available</span>)
      : fallback;
  return row(
    render({
      workflows,
      value: groupValue,
      onChange: (next, role) => {
        const kept = Object.entries(value).filter(([key]) => !inGroup(key));
        onChange({ ...Object.fromEntries(kept), ...next }, role, {
          projectId: groupProjectId,
          workflowIds: [...ids],
        });
      },
    }),
  );
}
