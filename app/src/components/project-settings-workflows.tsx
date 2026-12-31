"use client";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw } from "lucide-react";

import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { getQueryKey } from "@trpc/react-query";
import { TRPCClientError } from "@trpc/client";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncWrite } from "@/hooks/use-async-control";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { AsyncWriteQueue } from "@/lib/async-write-queue";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Archive as ArchiveIcon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Crown,
  GripVertical,
  ListChecks,
  MessageCircle,
  Plus,
  ShieldCheck,
  Target,
  UserPlus,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { cn } from "@/lib/utils";
import { RoleAvatar } from "@/components/role-avatar";
import { stepAvatarVariant } from "@/lib/role-avatar";
import { ImagePickerControl } from "@/components/image-picker-control";
import { uploadImage } from "@/lib/image-upload";
import { saveRoleWithImage, type StagedRoleImage } from "@/lib/role-save";
import { useDndReorder } from "@/hooks/use-dnd-reorder";
import { useAvailableAdapters } from "@/hooks/use-available-adapters";
import { clampEffort } from "@/components/effort-select";
import { ConfigRow } from "@/components/workflow-select";
import { AgentPicker } from "@/components/agent-picker";
import { MilkdownEditor, type MilkdownComposerHandle } from "@/components/milkdown-editor";
import type { AgentConfig } from "@/server/db/json-types";
import type { WorkflowDelegationStyle } from "@/server/db/schema";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InlineEdit } from "@/components/ui/inline-edit";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  SettingsAddButton,
  SettingsArchivedDisclosure,
  SettingsDetailRow,
  SettingsEmpty,
  SettingsExpandChevron,
  SettingsField,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { WorkflowLibrary } from "@/components/settings/workflow-library";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TableCell, TableRow } from "@/components/ui/table";

import { ControlHint } from "@/components/ui/control-hint";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Shape of a project role as the workflows tab consumes it. */
export interface RoleRow {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  agent: AgentConfig;
  isValidator?: boolean;
  scopeProjectId?: string | null;
  avatarVariant: number;
  avatarImage: string | null;
  deletedAt: Date | null;
}

const DEFAULT_AGENT: AgentConfig = { type: "claude", model: "sonnet" };

function sameAgentConfig(a: AgentConfig, b: AgentConfig): boolean {
  return a.type === b.type && a.model === b.model && a.effort === b.effort;
}

/**
 * Id for a role being created, minted client-side so the avatar picker can
 * preview the seed the row will actually carry. `crypto.randomUUID` exists only
 * in secure contexts, and the server validates the shape, so the fallback has
 * to be v4-shaped too rather than any unique string.
 */
function randomRoleId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** A workflow a given role belongs to, and in what capacity. */
interface RoleUsage {
  id: string;
  name: string;
  isCoordinator: boolean;
}

const WORKFLOW_COLUMNS = [
  // Drag handle + expand chevron: affordances, not a labelled column.
  // Drag handle and expand chevron live INSIDE the name cell, not in a gutter
  // column of their own: as a separate column they pushed the name clear of
  // the "Name" header above it, and merging only the header cell left the two
  // still misaligned. Kind is likewise gone — it read "—" on every non-goal
  // row, and a goal workflow is marked by an icon beside its name instead.
  { key: "name", label: "Name" },
  { key: "coordinator", label: "Coordinator" },
  { key: "roles", label: "Roles" },
  { key: "actions", label: "Actions", align: "end" as const },
];

/** The expanded membership row spans every column. Derived so adding a column
 *  can't silently leave the detail row short. */
const WORKFLOW_COLUMN_COUNT = WORKFLOW_COLUMNS.length;

const ROLE_COLUMNS = [
  { key: "name", label: "Name" },
  // Description takes the table's slack, so nothing piles up at the right edge.
  { key: "description", label: "Description", className: "w-full" },
  { key: "usage", label: "Used by" },
];

/**
 * The workflows a role belongs to.
 *
 * This is the answer the old grouped view only gave while you held the pointer
 * over a row — the section description had to explain the mechanic ("Hover a
 * role to see which workflows use it"), it dimmed every non-matching card to
 * say it, it was unreachable on touch, and it set React state on every pointer
 * move (which is why the row component had to be hoisted to module scope to
 * stop rows remounting mid-hover). As a column it is simply readable.
 */
function RoleUsageCell({ usages }: { usages: RoleUsage[] }) {
  if (usages.length === 0) return null;
  return (
    // Every workflow is named — collapsing the tail behind a "+N" would put the
    // answer back behind a hover, which is the exact failure this column
    // replaced. Prose, not chips: these are names, and a pill on every value in
    // the column marks nothing. Coordinator-of shows as weight instead of a
    // crown per name.
    <span className="text-[var(--t3)]">
      {usages.map((u, i) => (
        <span key={u.id}>
          {i > 0 ? ", " : null}
          {u.isCoordinator ? (
            <Tooltip>
              <TooltipTrigger render={<span className="font-medium text-[var(--t1)]" />}>
                {u.name}
              </TooltipTrigger>
              <TooltipContent side="top">Coordinator of {u.name}</TooltipContent>
            </Tooltip>
          ) : (
            u.name
          )}
        </span>
      ))}
    </span>
  );
}

/** Avatar + name + validator marker, shared by the roles table and a workflow's
 *  membership list so a role reads the same in both places. Archived rows pass
 *  `showValidator={false}`, keeping their information content unchanged apart
 *  from the avatar. */
function RoleName({ role, showValidator = true }: { role: RoleRow; showValidator?: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <RoleAvatar
        roleId={role.id}
        avatarVariant={role.avatarVariant}
        avatarImage={role.avatarImage}
        name={role.name}
        className={cn("size-5", role.deletedAt != null && "opacity-60")}
      />
      <span className="name truncate">{role.name}</span>
      {showValidator && role.isValidator ? (
        <Tooltip>
          <TooltipTrigger
            // Muted, not amber. Being a validator is a property of the role,
            // not a warning about it, and a saturated tone next to the name
            // read as a status flag on a row that has no status.
            render={<span className="inline-flex shrink-0 items-center text-[var(--t3)]" />}
          >
            <ShieldCheck className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">Validator role</TooltipContent>
        </Tooltip>
      ) : null}
    </span>
  );
}

/**
 * One compact workflow-level override control. The unset state is deliberately
 * just "Default"; once pinned it reads as one combined adapter/model/effort value.
 * The full adapter/model/effort editor is revealed only inside its popover.
 */
function WorkflowAgentOverrideSelect({
  role,
  adapters,
  value,
  asyncState,
  onChange,
}: {
  role: RoleRow;
  adapters: ReturnType<typeof useAvailableAdapters>["adapters"];
  value: AgentConfig | undefined;
  asyncState?: string;
  onChange: (next: AgentConfig | undefined) => void;
}) {
  return (
    // The member row itself opens role editing. Both this popover and the
    // adapter/model/effort pickers inside it portal their content, but React
    // still bubbles those events through this component tree. Contain them at
    // the control boundary so choosing a portalled option cannot activate the
    // member row behind it.
    <span
      className="shrink-0"
      onClick={(e) => {
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
      }}
    >
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-async={asyncState}
              aria-label={`${role.name} workflow agent override`}
              data-testid="settings-workflow-agent-override"
              className={cn(
                "h-7 max-w-[18rem] gap-1.5 px-2 font-mono text-12 font-normal",
                value ? "text-[var(--t2)]" : "text-[var(--t3)]",
              )}
            />
          }
        >
          <span className="truncate">
            {value ? `${value.type} / ${value.model} / ${value.effort ?? "default"}` : "Default"}
          </span>
          <ChevronDown className="size-3 shrink-0 text-[var(--t3)]" />
        </PopoverTrigger>
        <PopoverContent align="end" minWidth="20rem" maxWidth="95vw" className="w-max p-0">
          <div className="sect px-2.5 pb-1 pt-2">Workflow override</div>
          <ConfigRow
            label={role.name}
            roleId={role.id}
            avatarVariant={role.avatarVariant}
            avatarImage={role.avatarImage}
            adapters={adapters}
            config={value ?? role.agent}
            onChange={onChange}
          />
          <div className="mx-1 border-t border-[var(--line)]" />
          <button
            type="button"
            className="itm m-1 flex min-h-8 w-[calc(100%-0.5rem)] items-center px-2.5 text-left text-13 text-[var(--t2)] disabled:opacity-50"
            disabled={!value}
            onClick={() => {
              onChange(undefined);
            }}
          >
            Use role default
          </button>
        </PopoverContent>
      </Popover>
    </span>
  );
}

/** Attach an existing role to a workflow, or create one already attached. */
function AddRolePicker({
  workflowId,
  coordinatorRoleId,
  participantRoleIds,
  activeRoles,
  onAdd,
  asyncState,
  onCreate,
}: {
  workflowId: string;
  coordinatorRoleId: string;
  participantRoleIds: string[];
  activeRoles: RoleRow[];
  asyncState?: string;
  onAdd: (workflowId: string, roleId: string) => void;
  onCreate: (workflowId: string) => void;
}) {
  const taken = new Set<string>([coordinatorRoleId, ...participantRoleIds]);
  const available = activeRoles.filter((r) => !taken.has(r.id));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-async={asyncState}
            data-testid="settings-workflow-add-role"
          >
            <Plus className="size-3.5" />
            Add role
          </Button>
        }
      />
      <DropdownMenuContent align="start" maxHeight="18rem">
        {available.map((r) => (
          <DropdownMenuItem
            key={r.id}
            data-testid="settings-workflow-add-role-option"
            onClick={() => {
              onAdd(workflowId, r.id);
            }}
          >
            <UserPlus />
            {r.name}
          </DropdownMenuItem>
        ))}
        {available.length > 0 ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem
          data-testid="settings-workflow-add-role-create"
          onClick={() => {
            onCreate(workflowId);
          }}
        >
          <Plus className="size-3.5" />
          Create new role…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A workflow's membership, revealed by expanding its row — the coordinator
 * first, then participants: a plain list inside one full-width cell, not a
 * nested settings table.
 */
function WorkflowMembership({
  coordinator,
  participants,
  workflowId,
  onEditRole,
  onRemoveRole,
  agentOverrides,
  adapters,
  configState,
  editingRoleId,
  onAgentConfigChange,
  children,
}: {
  coordinator: RoleRow | undefined;
  participants: RoleRow[];
  workflowId: string;
  onEditRole: (role: RoleRow) => void;
  onRemoveRole: (workflowId: string, roleId: string) => void;
  agentOverrides: Record<string, AgentConfig>;
  adapters: ReturnType<typeof useAvailableAdapters>["adapters"];
  configState: string;
  editingRoleId?: string;
  onAgentConfigChange: (role: RoleRow, next: AgentConfig | undefined) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1 p-3">
      {coordinator ? (
        // Add-role rides the coordinator row rather than sitting on a line of
        // its own under the list: the expanded panel then costs exactly as many
        // rows as the workflow has members.
        <MembershipRow
          role={coordinator}
          isCoordinator
          onEdit={onEditRole}
          adapters={adapters}
          override={agentOverrides[coordinator.id]}
          asyncState={editingRoleId === coordinator.id ? configState : undefined}
          onAgentConfigChange={(next) => {
            onAgentConfigChange(coordinator, next);
          }}
          trailing={children}
        />
      ) : (
        <div className="flex items-center gap-3 px-2 py-1.5">
          <span className="flex-1 text-[var(--t3)] italic">Coordinator role unavailable</span>
          {children}
        </div>
      )}
      {participants.map((r) => (
        <MembershipRow
          key={r.id}
          role={r}
          isCoordinator={false}
          onEdit={onEditRole}
          onRemove={() => {
            onRemoveRole(workflowId, r.id);
          }}
          adapters={adapters}
          override={agentOverrides[r.id]}
          asyncState={editingRoleId === r.id ? configState : undefined}
          onAgentConfigChange={(next) => {
            onAgentConfigChange(r, next);
          }}
        />
      ))}
    </div>
  );
}

function MembershipRow({
  role,
  isCoordinator,
  onEdit,
  onRemove,
  adapters,
  override,
  asyncState,
  onAgentConfigChange,
  trailing,
}: {
  role: RoleRow;
  isCoordinator: boolean;
  onEdit: (role: RoleRow) => void;
  onRemove?: () => void;
  adapters: ReturnType<typeof useAvailableAdapters>["adapters"];
  override: AgentConfig | undefined;
  asyncState?: string;
  onAgentConfigChange: (next: AgentConfig | undefined) => void;
  /** Right-floated control riding this row (the add-role picker). */
  trailing?: React.ReactNode;
}) {
  return (
    <div
      data-testid="settings-workflow-role-row"
      data-kind={isCoordinator ? "coordinator" : "participant"}
      role="button"
      className="itm group/member flex cursor-pointer items-center gap-3 px-2 py-1.5"
      {...rowActivation(() => {
        onEdit(role);
      })}
    >
      {/* The slot stays even on a worker row — it holds the coordinator's
          crown, and the names have to align down the list. It holds NOTHING
          otherwise: a bullet on every non-coordinator row marks the default
          case, which is every row but one. */}
      <span className="flex w-5 shrink-0 items-center justify-center text-[var(--t3)]">
        {isCoordinator ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground" />
              }
            >
              <Crown className="size-3" />
            </TooltipTrigger>
            <TooltipContent side="top">Coordinator</TooltipContent>
          </Tooltip>
        ) : null}
      </span>
      <RoleName role={role} />
      <span className="min-w-0 flex-1 truncate text-[var(--t3)]">{role.description}</span>
      {/* These are one right-side control cluster. Let the row's 12px gap
          separate content from the cluster, but use the compact 4px rhythm
          inside it; applying the row gap between the override and its adjacent
          action made that inset larger than the row's own 8px edge padding. */}
      <span className="flex shrink-0 items-center gap-1">
        <WorkflowAgentOverrideSelect
          role={role}
          adapters={adapters}
          value={override}
          asyncState={asyncState}
          onChange={onAgentConfigChange}
        />
        {/* One trailing slot, not two. The coordinator has nothing to remove,
            so its slot holds the add-role picker; every other row holds its own
            remove button. Reserving the remove gutter as well would have parked
            Add role one dead 28px box in from the row's right edge. */}
        {trailing != null ? (
          // The row itself opens the role editor on click/Enter, so a control
          // riding it has to keep its own activation to itself.
          <span
            className="shrink-0"
            onClick={(e) => {
              e.stopPropagation();
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
            }}
          >
            {trailing}
          </span>
        ) : (
          <button
            type="button"
            data-testid="settings-workflow-remove-role"
            title="Remove from workflow"
            aria-label={`Remove ${role.name} from workflow`}
            className={cn(
              "iconbtn size-7 shrink-0 hover:text-[var(--tone-error)]",
              // Scoped to THIS row, not the whole membership list, or hovering
              // one member reveals every other member's remove button. Stays in
              // layout (`invisible`, not `hidden`) so revealing it on hover never
              // reflows the row.
              // Hidden only where hover exists — on touch it would be unreachable.
              onRemove ? "[@media(hover:hover)]:invisible group-hover/member:visible" : "invisible",
            )}
            onClick={(e) => {
              e.stopPropagation();
              onRemove?.();
            }}
          >
            <X className="size-4" />
          </button>
        )}
      </span>
    </div>
  );
}

interface WorkflowFormTarget {
  id: string;
  name: string;
  coordinatorRoleId: string;
  description: string;
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
  delegationStyle: WorkflowDelegationStyle;
  roleIds: string[];
  defaultValidatorRoleId: string | null;
}

/**
 * The workflow's identity as ONE choice, mirroring `resolveTaskKindForWorkflow`
 * (`server/engine/workflow-kind.ts`) — the canonical mapping this is the inverse
 * of. Modelling the two server booleans as a union is not cosmetic: the flags
 * are mutually exclusive by DB CHECK, and while the form carried only
 * `isGoalWorkflow` an update *preserved* `isCollabWorkflow`, so turning "Goal
 * workflow" on for a collab workflow sent goal+collab and earned a bare
 * `BAD_REQUEST` the surface could not explain. A single choice that always
 * sends BOTH flags makes that state unrepresentable here.
 */
type WorkflowKindChoice = "regular" | "goal" | "collab";

function workflowKindOf(flags: {
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
}): WorkflowKindChoice {
  if (flags.isGoalWorkflow) return "goal";
  if (flags.isCollabWorkflow) return "collab";
  return "regular";
}

function workflowKindFlags(kind: WorkflowKindChoice): {
  isGoalWorkflow: boolean;
  isCollabWorkflow: boolean;
} {
  return { isGoalWorkflow: kind === "goal", isCollabWorkflow: kind === "collab" };
}

/** Stacks a row under its description on a phone: a described segmented control is too wide to
 *  share the line, and `SettingsRow` stacks by itself only for boxed controls. */
const STACK_NARROW = "max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5";

const WORKFLOW_KINDS: readonly {
  value: WorkflowKindChoice;
  label: string;
  icon: typeof ListChecks;
  /** Sits under the control, so it is the primary explanation — not a tooltip. */
  description: string;
  /** Hover detail; the label alone does not carry the whole contract. */
  tooltip: string;
}[] = [
  {
    value: "regular",
    label: "Standard",
    icon: ListChecks,
    description: "One task at a time, run start to finish by this team.",
    tooltip: "Tasks created from this workflow are ordinary tasks. Loops can select it.",
  },
  {
    value: "goal",
    label: "Goal",
    icon: Target,
    description: "Runs toward a goal, planning and supervising subtasks of its own.",
    tooltip: "Creates goal tasks, which spawn child tasks on standard workflows.",
  },
  {
    value: "collab",
    label: "Collab",
    icon: MessageCircle,
    description:
      "Conversational work with Other Results, discussion and written artifacts. No code.",
    tooltip:
      "Creates collab tasks. Slack channels can bind to it; the Result is Other, never Code.",
  },
];

/** Only standard coordinators read this setting; goal and collab prompts carry no fan-out goal. */
const DELEGATION_STYLES: readonly {
  value: WorkflowDelegationStyle;
  label: string;
  description: string;
}[] = [
  {
    value: "focused",
    label: "Focused",
    description: "The coordinator is not asked to parallelize work across workers.",
  },
  {
    value: "fan_out",
    label: "Fan-out",
    description: "The coordinator is asked to parallelize work across multiple workers.",
  },
];

/**
 * Workflow create/edit form, self-contained so it owns its state while mounted
 * as a modal subview. Uses its own create/update mutations (the parent's
 * `updateMut` also drives row membership edits). The coordinator swap — promote
 * the new coordinator, demote the old one to a participant unless archived —
 * matches the former in-dialog `submitWorkflow`.
 */
function WorkflowForm({
  projectId,
  workflow,
  activeRoles,
  roleById,
  onDone,
  onCancel,
  onArchive,
}: {
  projectId: string;
  workflow: WorkflowFormTarget | null;
  activeRoles: RoleRow[];
  roleById: Map<string, RoleRow>;
  onDone: () => void;
  onCancel: () => void;
  onArchive: (target: { id: string; name: string }) => void;
}) {
  const utils = trpc.useUtils();
  const invalidate = async (): Promise<void> => {
    await utils.workflow.list.invalidate();
    await utils.workflow.matrix.invalidate({ projectId });
    await utils.task.projectSetupSlice.invalidate();
  };

  const [savedWorkflow, setSavedWorkflow] = useState(workflow);
  const [wfName, setWfName] = useState(workflow?.name ?? "");
  const [wfCoordinatorId, setWfCoordinatorId] = useState(
    workflow?.coordinatorRoleId ?? activeRoles[0]?.id ?? "",
  );
  const [wfDescription, setWfDescription] = useState(workflow?.description ?? "");
  const [wfKind, setWfKind] = useState<WorkflowKindChoice>(
    workflow ? workflowKindOf(workflow) : "regular",
  );
  const [wfDelegation, setWfDelegation] = useState<WorkflowDelegationStyle>(
    workflow?.delegationStyle ?? "focused",
  );
  const [wfDefaultValidatorRoleId, setWfDefaultValidatorRoleId] = useState(
    workflow?.defaultValidatorRoleId ?? "",
  );
  const validatorRoles = (savedWorkflow?.roleIds ?? [])
    .filter((id) => id !== wfCoordinatorId)
    .map((id) => roleById.get(id))
    .filter((role): role is RoleRow => role?.deletedAt === null && role.isValidator === true);
  const savedKind = savedWorkflow ? workflowKindOf(savedWorkflow) : null;
  /**
   * Server-side refusals shown IN the form rather than only as a toast. The
   * kind-change guards (`workflowKindChangeBlockedMessage`) explain exactly
   * which dependent rows block the conversion and suggest a separate workflow —
   * a sentence far too load-bearing to hand to a 4-second Sonner toast that
   * disappears while you are still reading the control it refers to.
   */
  const [wfError, setWfError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const failSave = (message: string) => {
    const form = formRef.current;
    if (actionSurfaceIsVisible(form)) setWfError(message);
    else toast.error(message);
  };

  const submission = useEditorSubmission(`workflow:${projectId}:${workflow?.id ?? "new"}`);
  const createMut = trpc.workflow.create.useMutation({
    onSuccess: async (created, { roleIds }) => {
      if (created) setSavedWorkflow({ ...created, roleIds: roleIds ?? [] });
      await invalidate();
      toast.success("Workflow created");
      if (submission.matches()) onDone();
    },
    onError: (e) => {
      failSave(e.message);
    },
  });
  const updateMut = trpc.workflow.update.useMutation({
    onSuccess: async (updated, { roleIds }) => {
      if (updated) {
        setSavedWorkflow((current) => ({ ...updated, roleIds: roleIds ?? current?.roleIds ?? [] }));
      }
      await invalidate();
      if (submission.matches()) onDone();
    },
    onError: (e) => {
      failSave(e.message);
    },
  });
  const pending = submission.asyncProps["data-async"] === "saving";

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    setWfError(null);
    const n = wfName.trim();
    if (!n) {
      toast.error("Name is required");
      return;
    }
    if (!wfCoordinatorId) {
      toast.error("Choose a coordinator role");
      return;
    }
    // Both flags, always, from every call-site. Sending only the one that is
    // true would leave the other at whatever the row already held, which is how
    // a collab workflow could be asked to also become a goal workflow.
    const kindFlags = workflowKindFlags(wfKind);
    const defaultValidatorRoleId = validatorRoles.some(
      (role) => role.id === wfDefaultValidatorRoleId,
    )
      ? wfDefaultValidatorRoleId
      : validatorRoles.length === 1
        ? (validatorRoles[0]?.id ?? null)
        : null;
    if (validatorRoles.length > 0 && defaultValidatorRoleId === null) {
      toast.error("Choose a default validator role");
      return;
    }
    if (!savedWorkflow) {
      submission.submit(() =>
        createMut.mutateAsync({
          projectId,
          name: n,
          coordinatorRoleId: wfCoordinatorId,
          roleIds: [],
          defaultValidatorRoleId,
          description: wfDescription.trim(),
          delegationStyle: wfDelegation,
          ...kindFlags,
        }),
      );
      return;
    }
    if (savedWorkflow.coordinatorRoleId === wfCoordinatorId) {
      submission.submit(() =>
        updateMut.mutateAsync({
          projectId,
          id: savedWorkflow.id,
          name: n,
          coordinatorRoleId: wfCoordinatorId,
          defaultValidatorRoleId,
          description: wfDescription.trim(),
          delegationStyle: wfDelegation,
          ...kindFlags,
        }),
      );
      return;
    }
    // Coordinator swap: promote the new role (drop it from participants) and
    // demote the previous coordinator to a participant so it is not dropped —
    // unless it has since been archived (only active roles may be members).
    const nextParticipants = savedWorkflow.roleIds.filter((id) => id !== wfCoordinatorId);
    const prevCoord = roleById.get(savedWorkflow.coordinatorRoleId);
    if (
      prevCoord &&
      prevCoord.deletedAt == null &&
      !nextParticipants.includes(savedWorkflow.coordinatorRoleId)
    ) {
      nextParticipants.push(savedWorkflow.coordinatorRoleId);
    }
    submission.submit(() =>
      updateMut.mutateAsync({
        projectId,
        id: savedWorkflow.id,
        name: n,
        coordinatorRoleId: wfCoordinatorId,
        roleIds: nextParticipants,
        defaultValidatorRoleId,
        description: wfDescription.trim(),
        delegationStyle: wfDelegation,
        ...kindFlags,
      }),
    );
  }

  return (
    <form
      ref={formRef}
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="settings-workflow-dialog"
    >
      <SettingsRow label="Name" htmlFor="wf-name" description="System-wide workflow identifier">
        <InlineEdit
          id="wf-name"
          value={wfName}
          onChange={setWfName}
          {...submission.asyncProps}
          placeholder="e.g. fullstack"
          ariaLabel="Name"
          data-testid="settings-workflow-name"
        />
      </SettingsRow>
      <SettingsRow
        label="Coordinator role"
        description="Participant roles are added from the workflow's row in the table."
      >
        <Select
          value={wfCoordinatorId}
          onValueChange={(v) => {
            if (v != null) {
              submission.changed();
              setWfCoordinatorId(v);
            }
          }}
        >
          <SelectTrigger
            {...submission.asyncProps}
            data-testid="settings-workflow-coordinator-trigger"
          >
            <SelectValue placeholder="Select role">
              {(v) => {
                if (v == null || v === "") return null;
                return roleById.get(String(v))?.name ?? String(v);
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {activeRoles.map((r) => (
              <SelectItem
                key={r.id}
                value={r.id}
                data-testid="settings-workflow-coordinator-option"
              >
                {r.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      {/* Kind is ONE choice, not two independent switches — see
          `WorkflowKindChoice`. The description below the label tracks the
          selection, so the meaning of what you just picked is on screen rather
          than behind a hover. */}
      {/* Changing an EXISTING workflow's kind is guarded server-side (bound
          tasks, loops, Slack bindings, goal child policies). Warn before the
          round-trip, and say the one thing people assume otherwise: tasks
          snapshot their kind at creation, so none of them change identity. */}
      <SettingsRow
        label={
          <ControlHint
            hint={
              savedKind != null && savedKind !== wfKind
                ? `Changing type affects tasks created from now on — tasks that already exist keep the type they were created with. The change is refused if anything already depends on this workflow being ${savedKind === "regular" ? "standard" : savedKind}.`
                : null
            }
            role="status"
            testId="settings-workflow-kind-change-note"
            focusLabel="Type"
            mark
          >
            {() => "Type"}
          </ControlHint>
        }
        description={WORKFLOW_KINDS.find((k) => k.value === wfKind)?.description}
        className={STACK_NARROW}
      >
        <ToggleGroup
          value={[wfKind]}
          {...submission.asyncProps}
          onValueChange={(values) => {
            // Base UI's ToggleGroup is multi-value: the newest selection is the
            // LAST entry, and clicking the selected item deselects it (empty
            // array). A workflow always has a kind, so deselect is ignored.
            const next = values[values.length - 1];
            if (next !== "regular" && next !== "goal" && next !== "collab") return;
            if (next === wfKind) return;
            submission.changed();
            setWfKind(next);
            setWfError(null);
          }}
          data-testid="settings-workflow-kind-toggle"
        >
          {WORKFLOW_KINDS.map((kind) => {
            const Icon = kind.icon;
            return (
              <Tooltip key={kind.value}>
                <TooltipTrigger
                  render={
                    <ToggleGroupItem
                      value={kind.value}
                      aria-label={`${kind.label} workflow`}
                      {...submission.asyncProps}
                      data-testid={`settings-workflow-kind-${kind.value}`}
                    />
                  }
                >
                  <Icon className="size-3.5" />
                  {kind.label}
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-64">
                  {kind.tooltip}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </ToggleGroup>
      </SettingsRow>
      {wfKind === "regular" ? (
        <SettingsRow
          label="Delegation"
          description={DELEGATION_STYLES.find((d) => d.value === wfDelegation)?.description}
          className={STACK_NARROW}
        >
          <ToggleGroup
            value={[wfDelegation]}
            {...submission.asyncProps}
            onValueChange={(values) => {
              // Multi-value Base UI group: the newest selection is last, and a
              // deselect (empty array) is ignored because a style is required.
              const next = values[values.length - 1];
              if (next !== "focused" && next !== "fan_out") return;
              if (next === wfDelegation) return;
              submission.changed();
              setWfDelegation(next);
            }}
            data-testid="settings-workflow-delegation-toggle"
          >
            {DELEGATION_STYLES.map((style) => (
              <ToggleGroupItem
                key={style.value}
                value={style.value}
                aria-label={`${style.label} delegation`}
                {...submission.asyncProps}
                data-testid={`settings-workflow-delegation-${style.value}`}
              >
                {style.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingsRow>
      ) : null}
      {savedWorkflow && validatorRoles.length > 0 ? (
        <SettingsRow
          label="Default validator"
          description="Used when a validation request does not name a validator role."
        >
          <Select
            value={
              validatorRoles.some((role) => role.id === wfDefaultValidatorRoleId)
                ? wfDefaultValidatorRoleId
                : validatorRoles.length === 1
                  ? validatorRoles[0]?.id
                  : ""
            }
            onValueChange={(value) => {
              if (value != null) {
                submission.changed();
                setWfDefaultValidatorRoleId(value);
              }
            }}
          >
            <SelectTrigger
              {...submission.asyncProps}
              data-testid="settings-workflow-default-validator-trigger"
            >
              <SelectValue placeholder="Select validator">
                {(value) =>
                  value == null || value === ""
                    ? null
                    : (roleById.get(String(value))?.name ?? String(value))
                }
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              {validatorRoles.map((role) => (
                <SelectItem
                  key={role.id}
                  value={role.id}
                  data-testid="settings-workflow-default-validator-option"
                >
                  {role.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      ) : null}
      <SettingsField label="Description" htmlFor="wf-description">
        <Textarea
          {...submission.asyncProps}
          id="wf-description"
          data-testid="settings-workflow-description"
          value={wfDescription}
          onChange={(e) => {
            setWfDescription(e.target.value);
          }}
          placeholder="What this workflow is for, used by agents to pick correct workflow"
        />
      </SettingsField>
      {wfError != null ? (
        <p
          className="mt-4 text-13 text-destructive wrap-anywhere"
          role="alert"
          data-testid="settings-workflow-error"
        >
          {wfError}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel={savedWorkflow ? "Save" : "Create"}
        onCancel={onCancel}
        pending={pending}
        submitTestId="settings-workflow-submit"
      >
        {savedWorkflow ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="iconbtn size-7"
                  aria-label={`Archive ${wfName}`}
                  disabled={pending}
                  onClick={() => {
                    onArchive({ id: savedWorkflow.id, name: wfName });
                  }}
                />
              }
            >
              <ArchiveIcon className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="top">Archive</TooltipContent>
          </Tooltip>
        ) : null}
      </SettingsFormActions>
    </form>
  );
}

/**
 * Role create/edit form, self-contained so it owns its state while mounted as a
 * modal subview. The shell snapshots `content` as an element and remounts it on
 * each open, so state initializes straight from `role` (no open-transition sync)
 * and the Milkdown editor mounts fresh — the drawer's `wasOpen`/`markdownEpoch`
 * bookkeeping is gone. `role` null means create mode; `onCreated` fires after a
 * successful create (used to attach the fresh role to a workflow).
 *
 * Archive is NOT owned here: its Undo toast restores the role, and that restore
 * would fire from an unmounted component once this form closes. It is delegated
 * to the parent (which owns `restoreRoleMut`) via `onArchive`, mirroring
 * `WorkflowForm`.
 */
function RoleForm({
  projectId,
  role,
  isManager = false,
  onDone,
  onCancel,
  onArchive,
  onCreated,
}: {
  projectId: string;
  role: RoleRow | null;
  /**
   * The project's Manager role: only its agent and prompt additions are
   * editable, and an empty prompt is valid.
   */
  isManager?: boolean;
  onDone: () => void;
  onCancel: () => void;
  onArchive: (target: { id: string; name: string }) => void;
  onCreated?: (role: { id: string; name: string }) => void;
}) {
  const utils = trpc.useUtils();
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const editingId = role?.id ?? null;

  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [systemPrompt, setSystemPrompt] = useState(role?.systemPrompt ?? "");
  // The submit reads the editor live; `systemPrompt` runs 200ms behind it.
  const systemPromptRef = useRef<MilkdownComposerHandle | null>(null);
  const [agent, setAgent] = useState<AgentConfig>(role?.agent ?? DEFAULT_AGENT);
  const [isValidator, setIsValidator] = useState(role?.isValidator ?? false);
  const [scopeProjectId, setScopeProjectId] = useState<string | null>(role?.scopeProjectId ?? null);
  const [avatarVariant, setAvatarVariant] = useState(role?.avatarVariant ?? 0);
  // Create mode has no row yet, so the id is minted once: the picker seeds on
  // the same id the row will be created with, and the previewed face is saved.
  const [draftRoleId] = useState(() => role?.id ?? randomRoleId());
  // The role's row once this form has written it: edit mode from the start, or
  // a create that committed before its image step failed. A retry then updates
  // it instead of creating it again.
  const [committedRoleId, setCommittedRoleId] = useState<string | null>(role?.id ?? null);
  // Image change applied on Save, after the role write.
  const [stagedImage, setStagedImage] = useState<StagedRoleImage>(null);
  const [stagedPreview, setStagedPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const removeImageMut = trpc.image.remove.useMutation();
  useEffect(
    () => () => {
      if (stagedPreview) URL.revokeObjectURL(stagedPreview);
    },
    [stagedPreview],
  );
  const shownImage =
    stagedImage?.kind === "upload"
      ? stagedPreview
      : stagedImage?.kind === "remove"
        ? null
        : (role?.avatarImage ?? null);

  const { adapters } = useAvailableAdapters(projectId);
  const { data: projectLinks } = trpc.project.listLinks.useQuery({ projectId });

  async function invalidate(): Promise<void> {
    await utils.role.list.invalidate({ projectId });
    await utils.workflow.matrix.invalidate({ projectId });
    await utils.task.projectSetupSlice.invalidate();
    if (isManager) await utils.project.managerHome.invalidate({ projectId });
  }

  // Success and failure are reported by `submitRole`, which waits for the
  // staged image step too: the drawer closes only when both landed.
  const createMut = trpc.role.create.useMutation();
  const updateMut = trpc.role.update.useMutation();

  const submission = useEditorSubmission(`role:${draftRoleId}`);
  const pending = saving || createMut.isPending || updateMut.isPending;

  /** Closes the form unless it was edited while the write was in flight. */
  function finishIfUnchanged(sp: string): boolean {
    if (submission.matches() && (systemPromptRef.current?.getMarkdown() ?? sp).trim() === sp) {
      onDone();
      return true;
    }
    return false;
  }

  function submitRole(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const n = name.trim();
    const d = description.trim();
    const sp = (systemPromptRef.current?.getMarkdown() ?? systemPrompt).trim();
    // Safety net: clamp against the currently-known efforts in case `agent`
    // still holds a value from before `adapters` finished loading.
    const efforts = adapters
      .find((a) => a.id === agent.type)
      ?.models.find((m) => m.id === agent.model)?.efforts;
    const submitAgent: AgentConfig = { ...agent, effort: clampEffort(efforts, agent.effort) };
    if (isManager && role) {
      setSaving(true);
      submission.submit(() =>
        updateMut
          .mutateAsync({ projectId, id: role.id, agent: submitAgent, systemPrompt: sp })
          .then(async () => {
            await invalidate();
            finishIfUnchanged(sp);
          })
          .catch((err: Error) => {
            toast.error(err.message);
            throw err;
          })
          .finally(() => {
            setSaving(false);
          }),
      );
      return;
    }
    if (!n || !d || !sp) {
      toast.error("Name, description, and system prompt are required");
      return;
    }
    const fields = {
      projectId,
      name: n,
      description: d,
      systemPrompt: sp,
      agent: submitAgent,
      isValidator,
      scopeProjectId,
      avatarVariant,
    };
    setSaving(true);
    submission.submit(() =>
      saveRoleWithImage({
        committedRoleId,
        staged: stagedImage,
        create: async () => {
          const created = await createMut.mutateAsync({ ...fields, id: draftRoleId });
          return created?.id ?? draftRoleId;
        },
        update: async (id) => {
          await updateMut.mutateAsync({ ...fields, id });
        },
        uploadImage: async (id, file) => {
          await uploadImage({ kind: "role", targetId: id, projectId }, file);
        },
        removeImage: async (id) => {
          await removeImageMut.mutateAsync({ kind: "role", targetId: id, projectId });
        },
      })
        .then(async (result) => {
          if (result.committedRoleId !== null) await invalidate();
          if (result.created && result.committedRoleId !== null)
            onCreated?.({ id: result.committedRoleId, name: n });
          if (result.error === null) {
            if (result.created) toast.success("Role created");
            setCommittedRoleId(result.committedRoleId);
            if (!finishIfUnchanged(sp)) {
              setStagedImage((current) => (current === stagedImage ? null : current));
              setStagedPreview((current) => (current === stagedPreview ? null : current));
            }
            return;
          }
          const message = result.error.message;
          if (result.imageFailed) {
            setCommittedRoleId(result.committedRoleId);
            toast.error(`Role saved, but the image failed: ${message} Save again to retry.`);
          } else {
            toast.error(message);
          }
          throw result.error;
        })
        .finally(() => {
          setSaving(false);
        }),
    );
  }

  function stageImage(next: StagedRoleImage): void {
    submission.changed();
    setStagedImage(next);
    setStagedPreview(next?.kind === "upload" ? URL.createObjectURL(next.file) : null);
  }

  return (
    <form
      onSubmit={submitRole}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="settings-role-dialog"
    >
      <SettingsRow label="Name" htmlFor={isManager ? undefined : "role-name"}>
        {isManager ? (
          <span className="text-14 text-[var(--t1)]" data-testid="settings-role-name-fixed">
            {name}
          </span>
        ) : (
          <InlineEdit
            id="role-name"
            value={name}
            onChange={setName}
            {...submission.asyncProps}
            placeholder="e.g. Coordinator"
            ariaLabel="Name"
            data-testid="settings-role-name"
          />
        )}
      </SettingsRow>
      {isManager ? null : (
        <SettingsRow label="Avatar">
          <div className="flex items-center gap-3 rounded-md" {...submission.asyncProps}>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label="Previous avatar"
              data-testid="settings-role-avatar-prev"
              disabled={shownImage !== null}
              onClick={() => {
                submission.changed();
                setAvatarVariant((v) => stepAvatarVariant(v, -1));
              }}
            >
              <ChevronLeft />
            </Button>
            <ImagePickerControl
              label="Upload role image"
              testId="settings-role-image"
              className="size-9"
              onPick={(file) => {
                stageImage({ kind: "upload", file });
              }}
              onRemove={
                shownImage === null
                  ? undefined
                  : () => {
                      // Dropping a not-yet-saved pick restores whatever the role had.
                      stageImage(
                        stagedImage?.kind === "upload" && !role?.avatarImage
                          ? null
                          : { kind: "remove" },
                      );
                    }
              }
            >
              <RoleAvatar
                roleId={draftRoleId}
                avatarVariant={avatarVariant}
                avatarImage={shownImage}
                name={name || "Role"}
                className="size-full"
                data-testid="settings-role-avatar-preview"
                data-variant={avatarVariant}
                data-custom-image={shownImage === null ? "false" : "true"}
              />
            </ImagePickerControl>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label="Next avatar"
              data-testid="settings-role-avatar-next"
              disabled={shownImage !== null}
              onClick={() => {
                submission.changed();
                setAvatarVariant((v) => stepAvatarVariant(v, 1));
              }}
            >
              <ChevronRight />
            </Button>
          </div>
        </SettingsRow>
      )}
      {/* Adapter, model and effort form one cascading control, so they share a
          single row rather than each taking a label of its own. */}
      <SettingsRow label="Agent" htmlFor="role-agent-type">
        <div className="rounded-md" {...submission.asyncProps}>
          <AgentPicker
            trailingAlign="end"
            adapters={adapters}
            config={agent}
            onChange={(value) => {
              submission.changed();
              setAgent(value);
            }}
            variant="field"
            ids={{
              adapter: "role-agent-type",
              model: "role-agent-model",
              effort: "role-agent-effort",
            }}
          />
        </div>
      </SettingsRow>
      {isManager ? null : (
        <>
          <SettingsRow
            label="Advisory project"
            htmlFor="role-scope-project"
            description="Run this role read-only against a directly linked project."
          >
            <Select
              value={scopeProjectId ?? "__host__"}
              onValueChange={(value) => {
                if (typeof value === "string") {
                  submission.changed();
                  setScopeProjectId(value === "__host__" ? null : value);
                  if (value !== "__host__") setIsValidator(false);
                }
              }}
            >
              <SelectTrigger
                {...submission.asyncProps}
                id="role-scope-project"
                data-testid="settings-role-scope-project"
              >
                {/* Base UI renders the raw value — `__host__` or a project id — without
                a function child. */}
                <SelectValue>
                  {(v: string | null) => {
                    if (v === null || v === "__host__") return "Host project (writable)";
                    const linked = (projectLinks?.links ?? []).find((l) => l.id === v);
                    return linked ? `${linked.slug} (read-only)` : v;
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="__host__">Host project (writable)</SelectItem>
                {(projectLinks?.links ?? []).map((linked) => (
                  <SelectItem key={linked.id} value={linked.id}>
                    {linked.slug} (read-only)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow
            label="Validator role"
            htmlFor="role-is-validator"
            description="Validation passes (plan & code review) are routed to this role. At most one per non-goal workflow."
          >
            <Switch
              {...submission.asyncProps}
              id="role-is-validator"
              data-testid="settings-role-is-validator"
              checked={isValidator}
              onCheckedChange={(checked) => {
                submission.changed();
                setIsValidator(checked);
                if (checked) setScopeProjectId(null);
              }}
            />
          </SettingsRow>
          <SettingsField label="Description" htmlFor="role-description">
            <Textarea
              id="role-description"
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
              }}
              {...submission.asyncProps}
              placeholder="e.g. Developer, Validator"
              data-testid="settings-role-description"
            />
          </SettingsField>
        </>
      )}
      {/* No `htmlFor`: a Milkdown editor is not a labelable control, so its
          label renders as a plain heading. */}
      <SettingsField
        label={isManager ? "Prompt additions" : "System prompt"}
        data-testid="settings-role-system-prompt"
      >
        {isManager ? (
          <span className="shead-desc">
            Added after the built-in Manager instructions in new Manager sessions
          </span>
        ) : null}
        <div className="rounded-md" {...submission.asyncProps}>
          <MilkdownEditor
            editable
            projectId={projectId}
            repoUrl={project?.repoUrl}
            defaultBranch={project?.defaultBranch}
            value={systemPrompt}
            onChange={setSystemPrompt}
            composerRef={systemPromptRef}
            className="min-h-[40vh] overflow-y-auto rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-sm"
          />
        </div>
      </SettingsField>
      <SettingsFormActions
        submitLabel={committedRoleId ? "Save" : "Create"}
        onCancel={onCancel}
        pending={pending}
        submitTestId="settings-role-submit"
      >
        {editingId && !isManager ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="iconbtn size-7"
                  aria-label={`Archive ${name.trim()}`}
                  disabled={pending}
                  onClick={() => {
                    onArchive({ id: editingId, name: name.trim() });
                  }}
                />
              }
            >
              <ArchiveIcon className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="top">Archive</TooltipContent>
          </Tooltip>
        ) : null}
      </SettingsFormActions>
    </form>
  );
}

export function ProjectSettingsWorkflows({ projectId }: { projectId: string }) {
  const utils = trpc.useUtils();
  const router = useRouter();
  const searchParams = useSearchParams();

  // Each collection discloses its own archived tail at the foot of its table —
  // a control that names the rows it reveals and vanishes when there are none.
  const [showArchivedWorkflows, setShowArchivedWorkflows] = useState(false);
  const [showArchivedRoles, setShowArchivedRoles] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const lastDeepLinkedRoleId = useRef<string | null>(null);

  // Workflow and role create/edit — rendered as a modal subview (not a nested
  // dialog).
  const subview = useSettingsSubview();
  const lastDeepLinkedWorkflowId = useRef<string | null>(null);

  const { data: project, isLoading: projectLoading } = trpc.project.get.useQuery({ id: projectId });
  const { data: listedRoles, isLoading: rolesLoading } = trpc.role.list.useQuery({
    projectId,
    includeDeleted: true,
    includeManager: true,
  });
  // The Manager role is pinned atop the roles table and never offered to a
  // workflow, so everything below works on the other roles.
  const managerRoleId = project?.managerRoleId ?? null;
  const managerRole = useMemo(
    () => listedRoles?.find((r) => r.id === managerRoleId && r.deletedAt == null) ?? null,
    [listedRoles, managerRoleId],
  );
  const allRoles = useMemo(
    () => listedRoles?.filter((r) => r.id !== managerRoleId),
    [listedRoles, managerRoleId],
  );
  const { data: matrix, isLoading: matrixLoading } = trpc.workflow.matrix.useQuery({ projectId });
  const { data: allWorkflows, isLoading: wfLoading } = trpc.workflow.list.useQuery({
    projectId,
    includeDeleted: true,
  });
  const { adapters } = useAvailableAdapters(projectId);

  // ── Derived data ──────────────────────────────────────────────────────
  const roleById = useMemo(() => {
    const map = new Map<string, RoleRow>();
    for (const r of allRoles ?? []) map.set(r.id, r);
    return map;
  }, [allRoles]);

  const activeRoles = useMemo(
    () => (allRoles ?? []).filter((r) => r.deletedAt == null),
    [allRoles],
  );

  const activeWorkflows = useMemo(() => matrix?.workflows ?? [], [matrix]);

  const archivedRoles = useMemo(
    () => (allRoles ?? []).filter((r) => r.deletedAt != null),
    [allRoles],
  );
  const archivedWorkflows = useMemo(
    () => (allWorkflows ?? []).filter((w) => w.deletedAt != null),
    [allWorkflows],
  );

  /** role id → the workflows using it. Replaces the hover cross-highlight:
   *  the same relation, resolved once and rendered as a column. */
  const usagesByRoleId = useMemo(() => {
    const map = new Map<string, RoleUsage[]>();
    const push = (roleId: string, usage: RoleUsage): void => {
      const list = map.get(roleId);
      if (!list) {
        map.set(roleId, [usage]);
        return;
      }
      // A role can be both the coordinator and a listed participant of the same
      // workflow; record each workflow once per role (coordinator pushed first
      // wins) so the usage chips keep unique keys.
      if (list.some((u) => u.id === usage.id)) return;
      list.push(usage);
    };
    for (const w of activeWorkflows) {
      push(w.coordinatorRoleId, { id: w.id, name: w.name, isCoordinator: true });
      for (const id of w.roleIds) {
        push(id, { id: w.id, name: w.name, isCoordinator: false });
      }
    }
    return map;
  }, [activeWorkflows]);

  /** Roles in use first, unused last; alphabetical within each group (the list
   *  already arrives name-sorted). An unused role is a leftover — it belongs
   *  after the ones the project actually runs, not scattered among them. */
  const sortedActiveRoles = useMemo(
    () =>
      [...activeRoles].sort((a, b) => {
        const aUsed = (usagesByRoleId.get(a.id)?.length ?? 0) > 0;
        const bUsed = (usagesByRoleId.get(b.id)?.length ?? 0) > 0;
        if (aUsed !== bUsed) return aUsed ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    [activeRoles, usagesByRoleId],
  );

  // ── Drag reorder (active workflows only) ──────────────────────────────
  const reorderMut = trpc.workflow.reorder.useMutation({
    onSuccess: async () => {
      await utils.workflow.list.invalidate();
      await utils.workflow.matrix.invalidate({ projectId });
      await utils.task.projectSetupSlice.invalidate();
    },
    onError: async (e) => {
      toast.error(e.message);
      await utils.workflow.matrix.invalidate({ projectId });
    },
  });

  const workflowById = useMemo(() => {
    const map = new Map<string, (typeof activeWorkflows)[number]>();
    for (const w of activeWorkflows) map.set(w.id, w);
    return map;
  }, [activeWorkflows]);

  const { order, getItemProps, draggingId } = useDndReorder({
    items: activeWorkflows,
    getId: (w) => w.id,
    onReorder: (orderedIds) => {
      reorderMut.mutate({ projectId, orderedIds });
    },
  });

  const orderedWorkflows = order
    .map((id) => workflowById.get(id))
    .filter((w): w is NonNullable<typeof w> => w != null);

  // ── Workflow membership mutations ─────────────────────────────────────
  const invalidateWorkflows = useCallback(async (): Promise<void> => {
    await utils.workflow.list.invalidate();
    await utils.workflow.matrix.invalidate({ projectId });
    await utils.task.projectSetupSlice.invalidate();
  }, [utils.task.projectSetupSlice, utils.workflow.list, utils.workflow.matrix, projectId]);

  const deleteMut = trpc.workflow.delete.useMutation({
    onSuccess: invalidateWorkflows,
    onError: (e) => toast.error(e.message),
  });

  const restoreWorkflowMut = trpc.workflow.restore.useMutation({
    onSuccess: async () => {
      await invalidateWorkflows();
      toast.success("Workflow restored");
    },
    onError: (e) => toast.error(e.message),
  });

  /**
   * Archiving is reversible — the workflow stays restorable and tasks already
   * using it keep the link — so it does not get a confirm dialog or a danger
   * button (danger is for irreversible actions only). The undo
   * lives in the toast, and the archived tail below the table is the second
   * way back.
   */
  const archiveWorkflow = useCallback(
    (target: { id: string; name: string }): void => {
      deleteMut.mutate(
        { projectId, id: target.id },
        {
          onSuccess: () => {
            toast.success(`“${target.name}” archived`, {
              action: {
                label: "Undo",
                onClick: () => {
                  restoreWorkflowMut.mutate({ projectId, id: target.id });
                },
              },
            });
          },
        },
      );
    },
    [deleteMut, restoreWorkflowMut, projectId],
  );

  const restoreRoleMut = trpc.role.restore.useMutation({
    onSuccess: async () => {
      await utils.role.list.invalidate({ projectId });
      await utils.workflow.matrix.invalidate({ projectId });
      await utils.task.projectSetupSlice.invalidate();
      toast.success("Role restored");
    },
    onError: (e) => toast.error(e.message),
  });

  const deleteRoleMut = trpc.role.delete.useMutation({
    onSuccess: async () => {
      await utils.role.list.invalidate({ projectId });
      await utils.workflow.matrix.invalidate({ projectId });
      await utils.task.projectSetupSlice.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

  /**
   * Archiving a role is reversible, so — like archiving a workflow — it fires
   * immediately with an Undo toast rather than a confirm dialog. The restore is
   * owned here (not in `RoleForm`) so it survives the form unmounting when the
   * subview closes. Avoid nesting a second dialog inside the settings subview.
   */
  const archiveRole = useCallback(
    (target: { id: string; name: string }): void => {
      deleteRoleMut.mutate(
        { projectId, id: target.id },
        {
          onSuccess: () => {
            toast.success(`“${target.name}” archived`, {
              action: {
                label: "Undo",
                onClick: () => {
                  restoreRoleMut.mutate({ projectId, id: target.id });
                },
              },
            });
          },
        },
      );
    },
    [deleteRoleMut, restoreRoleMut, projectId],
  );

  const clearDeepLinkParams = useCallback((): void => {
    // Only strip the URL params here; the "already handled" guards are reset by
    // the deep-link effect once those params are actually gone. Resetting them
    // synchronously here reopened the editor: closing the subview flips the
    // memoized `useSettingsSubview` value, which re-runs the effect on the SAME
    // (still-populated) `searchParams` — with the guard cleared, it re-fired.
    const next = new URLSearchParams(searchParams);
    next.delete("panel");
    next.delete("roleId");
    next.delete("workflowId");
    router.replace(`?${next.toString()}`);
  }, [searchParams, router]);

  const attachCreatedRole = trpc.workflow.update.useMutation({
    onSuccess: invalidateWorkflows,
    onError: (error) => toast.error(error.message),
  });
  const addRoleToWorkflow = useCallback(
    (workflowId: string, roleId: string) => {
      const workflow = utils.workflow.matrix
        .getData({ projectId })
        ?.workflows.find((row) => row.id === workflowId);
      if (workflow && !workflow.roleIds.includes(roleId)) {
        attachCreatedRole.mutate({
          projectId,
          id: workflowId,
          expectedRoleIds: workflow.roleIds,
          roleIds: [...workflow.roleIds, roleId],
        });
      }
    },
    [attachCreatedRole, projectId, utils],
  );

  // ── Role create/edit (modal subview) ──────────────────────────────────
  const openRoleForm = useCallback(
    (role: RoleRow | null, attachWorkflowId: string | null): void => {
      subview?.open({
        title: role ? "Edit role" : "New role",
        content: (
          <RoleForm
            projectId={projectId}
            role={role}
            isManager={role !== null && role.id === managerRoleId}
            onDone={() => {
              subview.close();
              clearDeepLinkParams();
            }}
            onCancel={() => {
              subview.close();
              clearDeepLinkParams();
            }}
            onArchive={(t) => {
              archiveRole(t);
              subview.close();
            }}
            onCreated={(created) => {
              if (attachWorkflowId) addRoleToWorkflow(attachWorkflowId, created.id);
            }}
          />
        ),
      });
    },
    [subview, projectId, managerRoleId, clearDeepLinkParams, archiveRole, addRoleToWorkflow],
  );

  const openRoleCreate = useCallback(
    (attachWorkflowId: string | null): void => {
      openRoleForm(null, attachWorkflowId);
    },
    [openRoleForm],
  );

  const openRoleEdit = useCallback(
    (role: RoleRow): void => {
      if (role.deletedAt != null) return;
      openRoleForm(role, null);
    },
    [openRoleForm],
  );

  // ── Workflow create/edit (modal subview) ──────────────────────────────
  const openWorkflowForm = useCallback(
    (workflow: WorkflowFormTarget | null): void => {
      subview?.open({
        title: workflow ? "Edit workflow" : "New workflow",
        content: (
          <WorkflowForm
            projectId={projectId}
            workflow={workflow}
            activeRoles={activeRoles}
            roleById={roleById}
            onDone={() => {
              subview.close();
            }}
            onCancel={() => {
              subview.close();
            }}
            onArchive={(t) => {
              archiveWorkflow(t);
              subview.close();
            }}
          />
        ),
      });
    },
    [subview, projectId, activeRoles, roleById, archiveWorkflow],
  );

  function openWorkflowCreate(): void {
    openWorkflowForm(null);
  }

  function openWorkflowLibrary(): void {
    subview?.open({
      title: "Workflow library",
      content: <WorkflowLibrary projectId={projectId} />,
    });
  }

  const openWorkflowEdit = useCallback(
    (id: string): void => {
      const wf = workflowById.get(id);
      if (wf) openWorkflowForm(wf);
    },
    [workflowById, openWorkflowForm],
  );

  // ── Deep links ────────────────────────────────────────────────────────
  useEffect(() => {
    const panel = searchParams.get("panel");
    if (panel === "workflow") {
      const workflowId = searchParams.get("workflowId");
      if (!workflowId || lastDeepLinkedWorkflowId.current === workflowId) return;
      if (!workflowById.has(workflowId)) return;
      lastDeepLinkedWorkflowId.current = workflowId;
      queueMicrotask(() => {
        openWorkflowEdit(workflowId);
      });
    } else if (panel === "role") {
      const roleId = searchParams.get("roleId");
      if (!roleId || lastDeepLinkedRoleId.current === roleId) return;
      const found = (allRoles ?? []).find((r) => r.id === roleId || r.name === roleId);
      if (!found || found.deletedAt != null) return;
      lastDeepLinkedRoleId.current = roleId;
      queueMicrotask(() => {
        openRoleEdit(found);
      });
    } else {
      // No deep-link panel in the URL: clear the "already handled" guards so a
      // later navigation to the same role/workflow reopens its editor. This
      // runs only once `clearDeepLinkParams` has actually stripped the params —
      // resetting the guards synchronously on close reopened the editor (the
      // memoized subview value flips on close and re-runs this effect while
      // `searchParams` is still populated).
      lastDeepLinkedRoleId.current = null;
      lastDeepLinkedWorkflowId.current = null;
    }
  }, [searchParams, workflowById, allRoles, openWorkflowEdit, openRoleEdit]);

  const loading = projectLoading || rolesLoading || matrixLoading || wfLoading;

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="Workflows"
        description="Your predefined teams of prompted agents."
        data-testid="settings-workflows-section"
        action={
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              data-testid="settings-workflow-library"
              onClick={openWorkflowLibrary}
            >
              From library
            </button>
            <SettingsAddButton
              label="Add workflow"
              data-testid="settings-add-workflow"
              disabled={activeRoles.length === 0}
              onClick={openWorkflowCreate}
            />
          </div>
        }
      >
        {loading ? (
          <SettingsLoading />
        ) : orderedWorkflows.length === 0 && archivedWorkflows.length === 0 ? (
          // A project created without playbooks has no workflow, so this is
          // the first thing its owner sees here. The header's "From library"
          // adds a workflow with its roles in one step. "Add workflow" is
          // disabled until a role exists, so with no role this names that
          // prerequisite and offers it.
          <SettingsEmpty
            data-testid="settings-workflows-empty"
            title="No workflows yet"
            description={
              activeRoles.length === 0
                ? "Add a ready-made workflow and its roles from the library. A workflow of your own is a coordinator role plus its workers, so it needs at least one role first."
                : "Add a ready-made workflow from the library, or add a workflow to define who runs work here — standard for one-off tasks, goal for supervised subtasks, collab for conversation."
            }
            actionLabel={activeRoles.length === 0 ? "Add role" : "Add workflow"}
            onAction={
              activeRoles.length === 0
                ? () => {
                    openRoleCreate(null);
                  }
                : openWorkflowCreate
            }
          />
        ) : (
          <SettingsTable columns={WORKFLOW_COLUMNS}>
            {orderedWorkflows.map((wf) => {
              const expanded = expandedIds[wf.id] === true;
              const coordRole = roleById.get(wf.coordinatorRoleId);

              const dragProps = getItemProps(wf.id);
              return (
                <Fragment key={wf.id}>
                  <TableRow
                    data-testid="settings-workflow-group"
                    aria-expanded={expanded}
                    // The expanded row is the only way to add or remove a
                    // workflow's roles, so it cannot be pointer-only.
                    className={cn("cursor-pointer", draggingId === wf.id && "opacity-50")}
                    {...rowActivation(() => {
                      setExpandedIds((prev) => ({ ...prev, [wf.id]: !prev[wf.id] }));
                    })}
                    {...dragProps}
                  >
                    <TableCell>
                      {/* Affordances hug each other and the name at `gap-0.5`,
                          matching the API-keys table. The name and its goal
                          marker keep the wider `gap-1.5` — that pair is content,
                          not chrome. */}
                      <span className="inline-flex items-center gap-0.5">
                        <span
                          className="inline-flex cursor-grab items-center text-[var(--t3)] active:cursor-grabbing"
                          title="Drag to reorder"
                          aria-hidden
                        >
                          <GripVertical className="size-4" />
                        </span>
                        <SettingsExpandChevron
                          expanded={expanded}
                          data-testid="settings-workflow-expand"
                        />
                        <span className="inline-flex items-center gap-1.5">
                          <span className="name">{wf.name}</span>
                          {wf.isGoalWorkflow ? (
                            // `Target` is the app's goal glyph, the same one the
                            // sidebar's goal rows and the workflow pickers use.
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  // `role="img"`: ARIA ignores `aria-label` on a
                                  // generic element, so without it the marker is
                                  // silent to a screen reader — where the "Goal"
                                  // chip it replaced was real text.
                                  <span
                                    className="inline-flex shrink-0 items-center text-[var(--primary)]"
                                    data-testid="settings-workflow-goal-chip"
                                    role="img"
                                    aria-label="Goal workflow"
                                  />
                                }
                              >
                                <Target className="size-3.5" />
                              </TooltipTrigger>
                              <TooltipContent side="top">Goal workflow</TooltipContent>
                            </Tooltip>
                          ) : null}
                          {wf.isCollabWorkflow ? (
                            // Mirrors the goal marker exactly, down to the
                            // `role="img"` that makes `aria-label` count on a
                            // generic element. `MessageCircle` is the app's collab
                            // glyph — the same one the sidebar's Collab mode uses.
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span
                                    className="inline-flex shrink-0 items-center text-[var(--primary)]"
                                    data-testid="settings-workflow-collab-chip"
                                    role="img"
                                    aria-label="Collab workflow"
                                  />
                                }
                              >
                                <MessageCircle className="size-3.5" />
                              </TooltipTrigger>
                              <TooltipContent side="top">Collab workflow</TooltipContent>
                            </Tooltip>
                          ) : null}
                        </span>
                      </span>
                    </TableCell>
                    <TableCell>{coordRole?.name ?? "—"}</TableCell>
                    <TableCell className="tabular-nums">{wf.roleIds.length + 1}</TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          data-testid="settings-workflow-edit"
                          onClick={() => {
                            openWorkflowEdit(wf.id);
                          }}
                        >
                          Edit
                        </button>
                        {/* Icon-only: archiving is the row's secondary,
                            reversible action and a second labelled button
                            beside Edit gave it equal billing. */}
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                // `.iconbtn` carries no size of its own.
                                className="iconbtn size-7"
                                data-testid="settings-workflow-archive"
                                aria-label={`Archive ${wf.name}`}
                                // Scoped to THIS row: `deleteMut` is one hook
                                // instance for the whole table, so a bare
                                // `isPending` disabled every row's button while
                                // any one of them was archiving.
                                disabled={deleteMut.isPending && deleteMut.variables.id === wf.id}
                                onClick={() => {
                                  archiveWorkflow({ id: wf.id, name: wf.name });
                                }}
                              />
                            }
                          >
                            <PendingIcon
                              pending={deleteMut.isPending && deleteMut.variables.id === wf.id}
                              icon={ArchiveIcon}
                              className="size-4"
                            />
                          </TooltipTrigger>
                          <TooltipContent side="top">Archive</TooltipContent>
                        </Tooltip>
                      </div>
                    </TableCell>
                  </TableRow>
                  {expanded ? (
                    <SettingsDetailRow
                      colSpan={WORKFLOW_COLUMN_COUNT}
                      data-testid="settings-workflow-detail-row"
                    >
                      <EditableWorkflowMembership
                        projectId={projectId}
                        workflow={wf}
                        roleById={roleById}
                        coordinator={coordRole}
                        activeRoles={activeRoles}
                        adapters={adapters}
                        onEditRole={openRoleEdit}
                        onCreate={openRoleCreate}
                      />
                    </SettingsDetailRow>
                  ) : null}
                </Fragment>
              );
            })}
            <SettingsArchivedDisclosure
              count={archivedWorkflows.length}
              open={showArchivedWorkflows}
              onToggle={setShowArchivedWorkflows}
              noun="workflow"
              colSpan={WORKFLOW_COLUMN_COUNT}
              data-testid="settings-workflows-archived-toggle"
            />
            {showArchivedWorkflows
              ? archivedWorkflows.map((w) => (
                  <TableRow key={w.id} data-testid="settings-archived-workflow-row">
                    <TableCell className="text-[var(--t3)]">{w.name}</TableCell>
                    <TableCell colSpan={2}>
                      <span className="chip inactive">Archived</span>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          data-testid="settings-restore-workflow"
                          disabled={
                            restoreWorkflowMut.isPending && restoreWorkflowMut.variables.id === w.id
                          }
                          onClick={() => {
                            restoreWorkflowMut.mutate({ projectId, id: w.id });
                          }}
                        >
                          <PendingIcon
                            pending={
                              restoreWorkflowMut.isPending &&
                              restoreWorkflowMut.variables.id === w.id
                            }
                            icon={RefreshCw}
                          />
                          Restore
                        </button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              : null}
          </SettingsTable>
        )}
      </SettingsSection>

      {/* Subordinate to Workflows: roles are what workflows are assembled
          from, and two 16px section heads in one tab read as two pages. */}
      <SettingsSection
        variant="sub"
        title="Roles"
        description="Every role in the project, and the workflows it participates in."
        data-testid="settings-roles-section"
        action={
          <SettingsAddButton
            label="Add role"
            data-testid="settings-add-role"
            onClick={() => {
              openRoleCreate(null);
            }}
          />
        }
      >
        {loading ? (
          <SettingsLoading />
        ) : !managerRole && activeRoles.length === 0 && archivedRoles.length === 0 ? (
          <SettingsEmpty
            data-testid="settings-roles-empty"
            title="No roles yet"
            description="A role is one prompted agent — a coordinator that runs the workflow, or a worker it delegates to."
            actionLabel="Add role"
            onAction={() => {
              openRoleCreate(null);
            }}
          />
        ) : (
          <SettingsTable columns={ROLE_COLUMNS}>
            {managerRole ? (
              <TableRow
                key={managerRole.id}
                data-testid="settings-role-row"
                data-manager-role="true"
                className="cursor-pointer"
                {...rowActivation(() => {
                  openRoleEdit(managerRole);
                })}
              >
                <TableCell>
                  <RoleName role={managerRole} />
                </TableCell>
                <TableCell className="text-[var(--t1)]" title={managerRole.description}>
                  <span className="block w-0 min-w-full truncate">{managerRole.description}</span>
                </TableCell>
                <TableCell>
                  <span className="text-[var(--t3)]">Manager tasks</span>
                </TableCell>
              </TableRow>
            ) : null}
            {sortedActiveRoles.map((role) => (
              <TableRow
                key={role.id}
                data-testid="settings-role-row"
                className="cursor-pointer"
                {...rowActivation(() => {
                  openRoleEdit(role);
                })}
              >
                <TableCell>
                  <RoleName role={role} />
                </TableCell>
                <TableCell className="text-[var(--t1)]" title={role.description}>
                  {/* The clamp sits on a BLOCK INSIDE the cell, never on the
                      cell. `truncate` is `white-space: nowrap`, which raises a
                      `<td>`'s min-content to the whole string and widens the
                      table past the pane. `w-0` contributes nothing
                      intrinsically and `min-w-full` then fills whatever the
                      column got, so this truncates exactly at the available
                      width instead of at a guessed cap. */}
                  <span className="block w-0 min-w-full truncate">{role.description}</span>
                </TableCell>
                <TableCell>
                  <RoleUsageCell usages={usagesByRoleId.get(role.id) ?? []} />
                </TableCell>
              </TableRow>
            ))}
            <SettingsArchivedDisclosure
              count={archivedRoles.length}
              open={showArchivedRoles}
              onToggle={setShowArchivedRoles}
              noun="role"
              colSpan={ROLE_COLUMNS.length}
              data-testid="settings-roles-archived-toggle"
            />
            {showArchivedRoles
              ? archivedRoles.map((role) => (
                  <TableRow key={role.id} data-testid="settings-archived-role-row">
                    <TableCell className="text-[var(--t3)]">
                      <RoleName role={role} showValidator={false} />
                    </TableCell>
                    <TableCell className="text-[var(--t3)]" title={role.description}>
                      <span className="block w-0 min-w-full truncate">{role.description}</span>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          data-testid="settings-restore-role"
                          disabled={
                            restoreRoleMut.isPending && restoreRoleMut.variables.id === role.id
                          }
                          onClick={() => {
                            restoreRoleMut.mutate({ projectId, id: role.id });
                          }}
                        >
                          <PendingIcon
                            pending={
                              restoreRoleMut.isPending && restoreRoleMut.variables.id === role.id
                            }
                            icon={RefreshCw}
                          />
                          Restore
                        </button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              : null}
          </SettingsTable>
        )}
      </SettingsSection>
    </div>
  );
}

type EditableWorkflow = inferRouterOutputs<AppRouter>["workflow"]["matrix"]["workflows"][number];
type WorkflowEdit =
  | { kind: "override"; roleId: string; value: AgentConfig | undefined }
  | { kind: "effort"; roleId: string; effort: AgentConfig["effort"]; fallback: AgentConfig }
  | { kind: "membership"; roleId: string; present: boolean };

function applyWorkflowEdits(base: EditableWorkflow, edits: readonly WorkflowEdit[]) {
  const agentOverrides = new Map(Object.entries(base.agentOverrides));
  const roles = new Set(base.roleIds);
  for (const edit of edits) {
    if (edit.kind === "membership") {
      if (edit.present) roles.add(edit.roleId);
      else {
        roles.delete(edit.roleId);
        agentOverrides.delete(edit.roleId);
      }
    } else if (edit.kind === "effort") {
      const { effort: _old, ...config } = agentOverrides.get(edit.roleId) ?? edit.fallback;
      void _old;
      agentOverrides.set(
        edit.roleId,
        edit.effort === undefined ? config : { ...config, effort: edit.effort },
      );
    } else if (edit.value) agentOverrides.set(edit.roleId, edit.value);
    else agentOverrides.delete(edit.roleId);
  }
  return { ...base, agentOverrides: Object.fromEntries(agentOverrides), roleIds: [...roles] };
}

function EditableWorkflowMembership({
  projectId,
  workflow,
  roleById,
  coordinator,
  activeRoles,
  adapters,
  onEditRole,
  onCreate,
}: {
  projectId: string;
  workflow: EditableWorkflow;
  roleById: ReadonlyMap<string, RoleRow>;
  coordinator: RoleRow | undefined;
  activeRoles: RoleRow[];
  adapters: ReturnType<typeof useAvailableAdapters>["adapters"];
  onEditRole: (role: RoleRow) => void;
  onCreate: (workflowId: string) => void;
}) {
  const utils = trpc.useUtils();
  const input = { projectId };
  const mutation = trpc.workflow.update.useMutation();
  const [queue] = useState(() => new AsyncWriteQueue());
  const [acked, setAcked] = useState<EditableWorkflow>();
  const authoritative = useRef<EditableWorkflow | undefined>(undefined);
  const [pending, setPending] = useState<WorkflowEdit[]>([]);
  const [latestEdit, setLatestEdit] = useState<WorkflowEdit>();
  const generation = useRef(0);
  const source = useSettingSource(getQueryKey(trpc.workflow.matrix, input, "query"), () =>
    utils.workflow.matrix.getData(input)?.workflows.find((row) => row.id === workflow.id),
  );
  const key = `${workflow.id}:membership`;
  const status = useAsyncWrite({ key, write: () => Promise.resolve() });
  const shown = applyWorkflowEdits(acked ?? workflow, pending);
  function submit(edit: WorkflowEdit) {
    const revision = ++generation.current;
    setLatestEdit(edit);
    setPending((current) => [...current, edit]);
    const write = queue.enqueueIntent(key, edit, {
      write: async (intents) => {
        const base = authoritative.current ?? source.source.read() ?? workflow;
        const next = applyWorkflowEdits(base, intents);
        const membership = intents.some((intent) => intent.kind === "membership");
        const result = await mutation.mutateAsync({
          projectId,
          id: workflow.id,
          expectedAgentOverrides: base.agentOverrides,
          agentOverrides: next.agentOverrides,
          ...(membership ? { expectedRoleIds: base.roleIds, roleIds: next.roleIds } : {}),
        });
        const committed = { ...next, agentOverrides: result?.agentOverrides ?? {} };
        authoritative.current = committed;
        setAcked(committed);
        void utils.workflow.list.invalidate();
        void utils.task.projectSetupSlice.invalidate();
      },
      recover: async (error) => {
        if (
          !(error instanceof TRPCClientError) ||
          (error as TRPCClientError<AppRouter>).data?.code !== "CONFLICT"
        )
          return false;
        await source.confirm();
        const latest = source.source.read();
        if (!latest) return false;
        authoritative.current = latest;
        setAcked(latest);
        return true;
      },
    });
    void status.track(write).then(async () => {
      setPending((current) => current.filter((item) => item !== edit));
      if (generation.current !== revision) return;
      try {
        await source.confirm();
        if (generation.current !== revision) return;
        authoritative.current = undefined;
        setAcked(undefined);
      } catch {
        // Retain the acknowledged map when confirmation is unavailable.
      }
    });
  }
  return (
    <WorkflowMembership
      workflowId={workflow.id}
      coordinator={coordinator}
      participants={shown.roleIds
        .map((id) => roleById.get(id))
        .filter((role): role is RoleRow => !!role)}
      onEditRole={onEditRole}
      onRemoveRole={(_workflowId, roleId) => {
        submit({ kind: "membership", roleId, present: false });
      }}
      adapters={adapters}
      agentOverrides={shown.agentOverrides}
      configState={status.state}
      editingRoleId={latestEdit?.kind === "membership" ? undefined : latestEdit?.roleId}
      onAgentConfigChange={(role, next) => {
        const current = shown.agentOverrides[role.id] ?? role.agent;
        if (next && sameAgentConfig(next, current)) return;
        if (next && next.type === current.type && next.model === current.model) {
          submit({ kind: "effort", roleId: role.id, effort: next.effort, fallback: role.agent });
          return;
        }
        submit({
          kind: "override",
          roleId: role.id,
          value: next && !sameAgentConfig(next, role.agent) ? next : undefined,
        });
      }}
    >
      <AddRolePicker
        workflowId={workflow.id}
        coordinatorRoleId={workflow.coordinatorRoleId}
        participantRoleIds={shown.roleIds}
        activeRoles={activeRoles}
        asyncState={latestEdit?.kind === "membership" ? status.state : undefined}
        onAdd={(_workflowId, roleId) => {
          submit({ kind: "membership", roleId, present: true });
        }}
        onCreate={onCreate}
      />
    </WorkflowMembership>
  );
}
