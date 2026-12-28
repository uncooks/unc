"use client";

import type { ReactNode } from "react";
import type { WorkerRoleEdit } from "@/hooks/use-task-worker-overrides";
import type { AsyncState } from "@/hooks/use-async-control";

import { useMemo, useState } from "react";
import { Check, MessageCircle, Target } from "lucide-react";
import { PickerButton, PickerChevron } from "@/components/ui/picker-trigger";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { RuntimeRow } from "@/components/runtime-select";
import { AgentPicker } from "@/components/agent-picker";
import { RoleAvatar } from "@/components/role-avatar";
import type { AgentConfig } from "@/server/db/json-types";

export interface WorkerRoleConfig {
  id: string;
  name: string;
  /** Second half of the avatar seed — see `lib/role-avatar`. */
  avatarVariant: number;
  /** Uploaded image replacing the generated face, or null. */
  avatarImage: string | null;
  agent: AgentConfig;
}

export interface WorkflowOption {
  id: string;
  name: string;
  /** Marked with {@link GoalWorkflowMarker}; picking one makes the task a goal. */
  isGoalWorkflow?: boolean;
  /** Marked with {@link CollabWorkflowMarker}; picking one makes the task a Collab. */
  isCollabWorkflow?: boolean;
}

/**
 * The collab workflow glyph: `MessageCircle` in the primary tone, as on project
 * settings > Workflows and the sidebar's collab task icon.
 */
export function CollabWorkflowMarker({ className }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="Collab workflow"
      data-testid="workflow-collab-marker"
      className={cn("inline-flex shrink-0 items-center text-[var(--primary)]", className)}
    >
      <MessageCircle className="size-3.5" />
    </span>
  );
}

/**
 * The goal workflow glyph: `Target` in the primary tone, as on project
 * settings > Workflows. `role="img"` because ARIA ignores `aria-label` on a
 * generic element.
 */
export function GoalWorkflowMarker({ className }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="Goal workflow"
      data-testid="workflow-goal-marker"
      className={cn("inline-flex shrink-0 items-center text-[var(--primary)]", className)}
    >
      <Target className="size-3.5" />
    </span>
  );
}

export function sameConfig(a: AgentConfig, b: AgentConfig): boolean {
  return a.type === b.type && a.model === b.model && a.effort === b.effort;
}

/**
 * The body classes of a workflow panel popover. `w-max` sizes it to its panes;
 * the bounds are the popover's own (`WORKFLOW_PANEL_BOUNDS`), so a phone never
 * gets a popup wider than itself. `overflow-hidden`: the panel scrolls inside,
 * and its square full-bleed rows stay within the popup's corner arc.
 */
export const WORKFLOW_PANEL_POPUP = "w-max overflow-hidden p-0";

/** Size bounds of a workflow panel popover, spread on its `PopoverContent`. */
export const WORKFLOW_PANEL_BOUNDS = { minWidth: "20rem", maxWidth: "95vw" } as const;

/**
 * The two-pane body shared by the Workflow and Subtasks pickers: workflows on
 * the left ({@link WorkflowPanelList}), one workflow's agents on the right
 * ({@link WorkflowPanelConfig}). From `sm` up the panes sit side by side
 * and each scrolls within the panel height. Below `sm` they stack and the stack scrolls as one inside the
 * popup, so every row is reachable without a touch outside it.
 */
export function WorkflowPanel({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain sm:flex-row sm:overflow-hidden"
      data-testid={testId}
    >
      {children}
    </div>
  );
}

/**
 * The workflow list pane: a `.sect` title over `.itm` rows. `*:shrink-0` here
 * and on {@link WorkflowPanelConfig}: a `truncate` label's flex minimum height
 * is 0, so a pane taller than its cap would squeeze its labels under the rows
 * instead of scrolling.
 */
export function WorkflowPanelList({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col py-1 *:shrink-0 sm:max-h-[28rem] sm:min-h-0 sm:w-56 sm:shrink-0 sm:overflow-y-auto">
      <div className="sect truncate px-2.5 pb-1 pt-1.5" title={title}>
        {title}
      </div>
      <div className="flex flex-col px-1">{children}</div>
    </div>
  );
}

/**
 * The agents pane. `hidden` hides it with CSS rather than unmounting it, so a
 * control mounted inside keeps its state while there is nothing to show.
 */
export function WorkflowPanelConfig({
  hidden = false,
  children,
}: {
  hidden?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col py-1 *:shrink-0 sm:max-h-[28rem] sm:min-h-0 sm:overflow-y-auto sm:border-l sm:border-line",
        hidden && "hidden",
      )}
    >
      {/* Stacked below `sm`, a rule separates the pane from the list. */}
      <div className="mx-1 mt-1 border-t border-line sm:hidden" />
      {children}
    </div>
  );
}

/** One `.sect`-headed group of the agents pane; every group after the first is ruled off. */
export function AgentSection({
  title,
  first = false,
  children,
}: {
  title: string;
  first?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      {first ? null : <div className="mx-1 mt-1 border-t border-line" />}
      <div className={cn("sect truncate px-2.5 pb-1 pt-2", first && "sm:pt-1.5")} title={title}>
        {title}
      </div>
      {children}
    </>
  );
}

/** Marks a role, workflow or picker whose agent config differs from the default. */
export function ChangedBadge({ count }: { count?: number }) {
  return (
    <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-11 leading-none text-primary">
      {count === undefined ? "changed" : `${String(count)} changed`}
    </span>
  );
}

/**
 * Custom workflow-selection dropdown that folds the coordinator + per-worker-role
 * model/agent config into the workflow picker itself.
 * Collapsed, the trigger shows the selected workflow name plus an override-count
 * badge when any worker role is overridden. Open, it lists the project's
 * workflows (selecting one fires `onSelectWorkflow`) and — for the currently
 * selected workflow — a Coordinator adapter/model row plus one adapter + model
 * row per worker role.
 *
 * The coordinator config is the task's unpersisted `prefs` and flows to
 * `startTask` at Go. `overrides` holds only worker roles that differ from their default;
 * selecting the default back removes the entry. All
 * persistence, scoping, and rollback stays in the parent (`task-setup-view.tsx`);
 * this only presents it.
 */
export function WorkflowSelect({
  workflowList,
  selectedWorkflowId,
  onSelectWorkflow,
  selectPending = false,
  asyncState,
  overrideAsyncState,
  roleState,
  configurationReady = true,
  disabled = false,
  invalid = false,
  coordinatorConfig,
  coordinatorRole,
  onCoordinatorConfigChange,
  workerRoles,
  selectedRuntime,
  overrides,
  onOverridesChange,
  className,
  describedBy,
}: {
  workflowList: WorkflowOption[];
  selectedWorkflowId: string | null;
  onSelectWorkflow: (id: string) => void;
  selectPending?: boolean;
  asyncState?: AsyncState;
  overrideAsyncState?: AsyncState;
  roleState?: (role: string) => AsyncState;
  configurationReady?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  coordinatorConfig: AgentConfig;
  /** Identity only — the coordinator's CONFIG is the task's own `prefs`. */
  coordinatorRole: {
    id: string;
    name: string;
    avatarVariant: number;
    avatarImage: string | null;
  } | null;
  onCoordinatorConfigChange: (next: AgentConfig) => void;
  workerRoles: WorkerRoleConfig[];
  selectedRuntime: RuntimeRow | undefined;
  overrides: Record<string, AgentConfig>;
  onOverridesChange: (next: Record<string, AgentConfig>, role: WorkerRoleEdit) => void;
  /** Placement on the caller's row, e.g. `PICKER_EDGE_END`. */
  className?: string;
  /** The id of the reason `ControlHint` shows on this control. */
  describedBy?: string | undefined;
}) {
  const [open, setOpen] = useState(false);

  const overrideCount = Object.keys(overrides).length;
  const selectedWorkflow = workflowList.find((w) => w.id === selectedWorkflowId);

  const adapters = useMemo(() => selectedRuntime?.availableAdapters ?? [], [selectedRuntime]);

  // Apply a new config for a role, dropping the entry when it matches the role
  // default so `overrides` only ever contains genuine overrides.
  const setRoleConfig = (role: WorkerRoleConfig, next: AgentConfig) => {
    const edit = {
      key: role.id,
      before: overrides[role.id] ?? role.agent,
      after: next,
      defaults: role.agent,
    };
    const overridesNext = sameConfig(next, role.agent)
      ? Object.fromEntries(Object.entries(overrides).filter(([id]) => id !== role.id))
      : { ...overrides, [role.id]: next };
    onOverridesChange(overridesNext, edit);
  };

  const showConfig = selectedRuntime != null && configurationReady;
  const showRoles = showConfig && workerRoles.length > 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <PickerButton
            className={cn("font-mono text-13", className)}
            data-async={
              overrideAsyncState && overrideAsyncState !== "idle" ? overrideAsyncState : asyncState
            }
            disabled={disabled || selectPending}
            aria-invalid={invalid}
            aria-describedby={describedBy}
          />
        }
        data-testid="task-setup-workflow-trigger"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {selectedWorkflow ? (
            <>
              <span className="truncate">{selectedWorkflow.name}</span>
              {selectedWorkflow.isCollabWorkflow ? <CollabWorkflowMarker /> : null}
              {selectedWorkflow.isGoalWorkflow ? <GoalWorkflowMarker /> : null}
            </>
          ) : (
            <span className="text-destructive">No workflow</span>
          )}
          {overrideCount > 0 && <ChangedBadge count={overrideCount} />}
        </span>
        <PickerChevron />
      </PopoverTrigger>
      {/* Right-anchored for the same reason as the subtasks panel — this
          trigger is also at the right edge of its setup row. */}
      <PopoverContent align="end" {...WORKFLOW_PANEL_BOUNDS} className={WORKFLOW_PANEL_POPUP}>
        <WorkflowPanel testId="task-setup-workflow-panel">
          <WorkflowPanelList title="Workflow">
            {workflowList.map((w) => {
              const active = w.id === selectedWorkflowId;
              return (
                <button
                  key={w.id}
                  type="button"
                  disabled={disabled || selectPending}
                  data-testid={`task-setup-workflow-option-${w.id}`}
                  onClick={() => {
                    if (!active) onSelectWorkflow(w.id);
                  }}
                  // `.sel` plus a trailing check, as every picker menu
                  // marks its current value.
                  className={cn(
                    "itm flex min-h-8 items-center gap-2 px-2 text-left font-mono text-13 disabled:opacity-60",
                    active && "sel",
                  )}
                >
                  {/* Wraps like the Subtasks list, so every name stays readable. */}
                  <span className="min-w-0 py-1 wrap-anywhere">{w.name}</span>
                  {w.isCollabWorkflow ? <CollabWorkflowMarker /> : null}
                  {w.isGoalWorkflow ? <GoalWorkflowMarker /> : null}
                  <Check
                    aria-hidden
                    className={cn("ml-auto size-4 shrink-0 text-t2", !active && "invisible")}
                  />
                </button>
              );
            })}
          </WorkflowPanelList>

          {showConfig && (
            <WorkflowPanelConfig>
              <AgentSection title="Coordinator" first>
                <ConfigRow
                  label={coordinatorRole?.name ?? "Coordinator"}
                  roleId={coordinatorRole?.id ?? ""}
                  avatarVariant={coordinatorRole?.avatarVariant ?? 0}
                  avatarImage={coordinatorRole?.avatarImage ?? null}
                  adapters={adapters}
                  config={coordinatorConfig}
                  stacked
                  onChange={onCoordinatorConfigChange}
                />
              </AgentSection>

              {showRoles && (
                <AgentSection title="Worker models">
                  {workerRoles.map((role) => (
                    <ConfigRow
                      key={role.id}
                      label={role.name}
                      roleId={role.id}
                      avatarVariant={role.avatarVariant}
                      avatarImage={role.avatarImage}
                      adapters={adapters}
                      config={overrides[role.id] ?? role.agent}
                      asyncState={roleState?.(role.id)}
                      stacked
                      badge={role.id in overrides ? <ChangedBadge /> : undefined}
                      onChange={(next) => {
                        setRoleConfig(role, next);
                      }}
                    />
                  ))}
                </AgentSection>
              )}
            </WorkflowPanelConfig>
          )}
        </WorkflowPanel>
      </PopoverContent>
    </Popover>
  );
}

/**
 * One adapter + model + effort picker row for an agent (coordinator or a worker
 * role). Purely presentational — the parent owns the `config` and decides how a
 * change is persisted (worker rows drop back to default; the coordinator row
 * updates the task's prefs).
 */
export function ConfigRow({
  label,
  roleId,
  avatarVariant,
  avatarImage,
  adapters,
  config,
  badge,
  stacked = false,
  asyncState,
  onChange,
}: {
  label: string;
  roleId: string;
  avatarVariant: number;
  avatarImage: string | null;
  adapters: RuntimeRow["availableAdapters"];
  config: AgentConfig;
  badge?: React.ReactNode;
  /**
   * From `sm` up, pickers on a second line indented to the name instead of
   * beside it — for a narrow column, where a side-by-side row would only wrap
   * raggedly. Below `sm` the row wraps as usual.
   */
  stacked?: boolean;
  asyncState?: AsyncState;
  onChange: (next: AgentConfig) => void;
}) {
  return (
    // `pl-3.5`: the avatar is a disc, so at the same 10px inset as the square
    // checkboxes above it its curve reads as sitting further left than they do.
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-6 gap-y-1 py-1.5 pl-3.5 pr-2.5 hover:bg-bubble",
        stacked && "sm:flex-col sm:flex-nowrap sm:items-stretch sm:gap-0.5",
      )}
    >
      {/* Shrinkable, so a long role name truncates inside a phone-width
          popup instead of widening or clipping it; the avatar and badge keep
          their size. */}
      <span className="flex min-w-0 max-w-full items-center gap-2">
        {/* The role's own face, not a coordinator/worker dot: the dot carried
            one bit, and the two groups already have their own section headers.
            Same identity the settings tables and the transcript show. */}
        <RoleAvatar
          roleId={roleId}
          avatarVariant={avatarVariant}
          avatarImage={avatarImage}
          name={label}
          className="size-5 shrink-0"
        />
        {/* A role name is an identifier, so it is mono at 13 like the
            adapter/model/effort values under it; sans at the same size reads
            a step smaller than they do. */}
        <span className="min-w-0 truncate font-mono text-13 text-t1" title={label}>
          {label}
        </span>
        {badge}
      </span>

      {/* Stacked, the pickers indent to the name: avatar 20px + gap 8px, less
          the trigger's own 10px text inset. */}
      <span className={cn("min-w-0", stacked && "sm:pl-[1.125rem]")}>
        <AgentPicker
          trailingAlign="end"
          adapters={adapters}
          config={config}
          onChange={onChange}
          variant="inline"
          asyncState={asyncState}
          labelPrefix={label}
        />
      </span>
    </div>
  );
}
