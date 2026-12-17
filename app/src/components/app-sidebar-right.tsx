"use client";

import { useToolchainsPreparing } from "@/hooks/use-toolchains-preparing";

import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { isManagerKind } from "@/lib/manager-task";
import { errorText } from "@/lib/error-text";
import { formatBytes } from "@/lib/format-bytes";
import {
  formatCpuPercent,
  shownResourceUsage,
  sumResourceUsage,
  type AgentResourceUsage,
  type AgentResourceUsageRow,
} from "@/lib/agent-resource-usage";
import { sshKeyBinding, sealSecret } from "@/lib/sealed-secret";

import { TaskLink, useTaskNavigate } from "@/components/task-link";
import { CommandRetryControl } from "@/components/command-retry-control";
import { TaskExecutionControl } from "@/components/task-execution-control";
import { useTaskCommand, useTaskAgentCommandLabels } from "@/hooks/use-task-command";

import { lazyComponent } from "@/components/lazy-component";

import { useRuntimeUsage } from "@/contexts/runtime-usage";
import {
  useNormalizedTaskList,
  useNormalizedTaskSnapshot,
  useTaskEntity,
} from "@/hooks/use-task-entity-cache";

import { useAsyncControl, useAsyncWrite, type AsyncState } from "@/hooks/use-async-control";
import { useTaskSettingSources } from "@/hooks/use-task-setting-source";
import { useTaskWorkerOverrides, type WorkerRoleEdit } from "@/hooks/use-task-worker-overrides";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Spinner } from "@/components/ui/spinner";
import { useHistoricalBranchOpen } from "@/hooks/use-historical-branch-open";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { trpc } from "@/components/providers";
import { TaskMemoryChanges } from "@/components/task-memory-changes";
import { TaskUncoverActivity } from "@/components/uncover/task-uncover-activity";
import {
  SidebarChangeRowContent,
  sidebarSectionLabel as sectionLabel,
} from "@/components/sidebar-change-row";
import { SidebarAddColleague } from "@/components/sidebar-add-colleague";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { useTaskRepositorySetup } from "@/hooks/use-task-repository-setup";
import { REPOSITORY_UNVERIFIED } from "@/lib/task-repository-pair";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { useNoteTaskSeen } from "@/hooks/use-mark-task-seen";
import {
  SIDEBAR_PARENT_HEAVY_SLICES,
  SIDEBAR_HEAVY_SLICES,
  taskHasChildrenSlice,
} from "@/lib/task-page-slices";
import { useCanonicalTaskHref, useEntityUrls } from "@/contexts/tenant-host";
import { useRouteEntities } from "@/contexts/route-entities";
import { useRightSidebar } from "@/components/ui/sidebar";
import type { SubagentTranscriptEvent } from "@/components/chat-transcript";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
} from "@/components/ui/drawer";
import { RightSidebarShell } from "@/components/right-sidebar-shell";
import {
  FoldedRows,
  SIDEBAR_SECTION_HEAD,
  SectionMoreRow,
} from "@/components/sidebar-section-more-row";
import {
  DOCUMENT_PAGE_VIEW_ID,
  documentHasPanelActions,
  useDocumentView,
} from "@/contexts/document-view";
import {
  Archive,
  Check,
  X,
  Download,
  GitBranch,
  GitCommitVertical,
  GitMerge,
  KeyRound,
  ClipboardList,
  MoreHorizontal,
  ShieldCheck,
  ClipboardCheck,
  Globe,
  ChevronDown,
  ChevronRight,
  Copy,
  RotateCcw,
  ShieldOff,
  SignalLow,
  SignalMedium,
  SignalHigh,
  Upload,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton, SkeletonRows, SkeletonStatus } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { MarkdownView } from "@/components/markdown-view";
import type { ResolvedArtifact } from "@/components/artifact-renderer";
import { ArtifactTypeIcon } from "@/components/artifact-type-icon";
import { AgentActionsMenu } from "@/components/agent-actions-menu";
import { humanizeErrorDetail } from "@/lib/agent-error-copy";
import { normalizeErrorLabel } from "@/lib/agent-error-kind";
import type { AgentRecoveryOutcome } from "@/lib/agent-error-copy";
import { RuntimeUsageWindows } from "@/components/runtime-usage-indicator";
import {
  ChildWorkflowsSelect,
  CollabChildWorkflowGroup,
  useCollabChildProjects,
  type ChildWorkflowOption,
} from "@/components/child-workflows-select";
import { effortOptions } from "@/components/validation-effort-control";
import { taskSupportsValidation } from "@/lib/validation-effort";
import type { FindingsSelection } from "@/components/validation-findings";
import {
  validationRowSummary,
  validationRowSummaryDetail,
  type ValidationRowSummary,
} from "@/lib/validation-row-summary";
import { planRowMark, resultRowMark, type TargetMark } from "@/lib/sidebar-target-mark";
import { findingNeedsDecision, findingState } from "@/lib/validation-finding-state";
import {
  latestWorktreeChangedFromUiEvents,
  type WorktreeChangedSnapshot,
} from "@/lib/working-activity-from-ui-events";
import { cn } from "@/lib/utils";
import { buildGoalChildTree, goalChildIndentPx } from "@/lib/goal-backlog";
import { sidebarTaskListInput } from "@/lib/sidebar-task-list";
import { artifactRowAction } from "@/lib/artifact-view";
import { useTaskUiEventsContext } from "@/contexts/task-ui-events";
import { useDiffDrawerContext } from "@/contexts/diff-drawer";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
  useCoarsePointer,
} from "@/components/ui/tooltip";
import type { AgentConfig, ArtifactRefData, RuntimeUsageByAdapter } from "@/server/db/json-types";
import { isChildConfigKey } from "@/lib/child-workflow-keys";
import { derivePrStatus, type PrStatus } from "@/lib/pr-status";
import type {
  AgentState,
  ArtifactType,
  GitProvider,
  RuntimeStatus,
  RuntimeToolchainsStatus,
  TodoKind,
  ValidationEffort,
} from "@/server/db/schema";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  missingTaskActionReason,
  renderedTaskAction,
  resolveAbandonActionIdentityAttempt,
  resolveTaskActionAttempt,
  type AbandonActionIdentityAttempt,
  type TaskActionAttempt,
} from "@/lib/task-state/client-actions";

export interface SortableSidebarAgent {
  wireName: string;
  /** `agents.id` is a serial, so it IS the spawn sequence — no timestamp needed. */
  id: number;
  roleId: string;
  state: AgentState;
}

export type SidebarTerminalActionAttempt = AbandonActionIdentityAttempt;

/** Reuse an id only while the user is retrying the same rendered operation. */
export function resolveSidebarTerminalActionAttempt(
  current: SidebarTerminalActionAttempt | null,
  action: TaskAvailableAction,
  createCommandId: () => string,
): SidebarTerminalActionAttempt {
  return resolveAbandonActionIdentityAttempt(current, action, createCommandId);
}

/** The key a retained command identity is kept under: an identity retained
 * after a failure on one task is never reused by an action on another. */
export function sourceTaskKey(projectId: string, taskId: string): string {
  return `${projectId}/${taskId}`;
}

/** The identity retained for exactly this source, if any. */
export function retainedAttemptFor<T>(map: ReadonlyMap<string, T>, key: string): T | null {
  return map.get(key) ?? null;
}

/**
 * The footer "Duplicate as new" dialog. Create copies the task and leaves it
 * alone; Reopen (offered while the task can be archived) also archives it.
 */
export function duplicateDialogOptions(opts: { reopen: boolean; hasAliveAgents: boolean }): {
  title: string;
  description: string;
} {
  if (!opts.reopen) {
    return {
      title: "Duplicate as new task?",
      description:
        "A new task will be created with the same configuration. This task and its agents will be left unchanged.",
    };
  }
  const stops = opts.hasAliveAgents ? " Its running agents will be stopped." : "";
  return {
    title: "Duplicate as new task?",
    description: `Create new task copies this task's configuration and leaves this task unchanged. Reopen as new task also archives this task.${stops}`,
  };
}

/** A structured tRPC response proves the server rejected the command. */
export function isAmbiguousSidebarTransportFailure(
  data: object | null | undefined,
  shape: object | null | undefined,
): boolean {
  return data == null && shape == null;
}

export function sidebarTerminalActionAfterFailure<T extends { commandId: string }>(
  current: T | null,
  data: object | null | undefined,
  shape: object | null | undefined,
): T | null {
  return isAmbiguousSidebarTransportFailure(data, shape) ? current : null;
}

/** The optimistic goal override map after the write of `failed` fails. Every
 * edit it built on has settled by then, so its own map is dropped and the view
 * shows the refetched stored map. A later edit keeps its map. */
export function goalOverridesAfterFailure<T extends { overrides: object }>(
  current: T | null,
  failed: object,
): T | null {
  return current?.overrides === failed ? null : current;
}

/** How live an agent is, for the sidebar's coarse ordering buckets. Higher
 * sorts first. Deliberately coarse: a bucket an agent sits in for minutes is
 * what keeps the list still. */
function agentLivenessRank(state: AgentState): number {
  switch (state) {
    case "working":
    case "dreaming":
      return 2;
    case "idle":
      return 1;
    case "errored":
    case "unknown":
      return 0;
  }
}

/** What Close does, for the Archive dialog: true with or without an accepted Result. */
export function closeConversationDescription(hasExternalThreads: boolean): string {
  const result =
    "The latest accepted Result, if any, becomes final and is posted to the task's Result channels.";
  return hasExternalThreads
    ? `${result} Replies in its threads can reopen it for a limited time.`
    : result;
}

/**
 * The footer Archive dialog. Close (`close_conversation`) completes the task,
 * on its latest accepted Result when there is one; Cancel (`abandon`) archives
 * it. Each is offered only while its action is rendered, so a task Close does
 * not apply to gets the single archive confirmation.
 */
export function archiveDialogOptions(opts: {
  abandon: boolean;
  close: boolean;
  hasAliveAgents: boolean;
  hasExternalThreads: boolean;
}): { title: string; description: string; close: string | null; cancel: string | null } {
  if (opts.close) {
    const stops = opts.hasAliveAgents ? " Running agents will be stopped." : "";
    const result = closeConversationDescription(opts.hasExternalThreads);
    return opts.abandon
      ? {
          title: "Close or cancel task?",
          description: `Close completes the task: ${result.charAt(0).toLowerCase()}${result.slice(1)} Cancel archives it without a final Result.${stops}`,
          close: "Close task",
          cancel: "Cancel task",
        }
      : {
          title: "Close task?",
          description: `${result}${stops}`,
          close: "Close task",
          cancel: null,
        };
  }
  return {
    title: "Archive task?",
    description: opts.hasAliveAgents
      ? "All running agents will be stopped and the task will be archived."
      : "The task will be archived.",
    close: null,
    cancel: "Archive task",
  };
}

/** Coordinator stays pinned; then running agents lead; then spawn order.
 * Liveness is a coarse bucket, and inside a bucket the order is fixed for the
 * life of the task. */
export function sortSidebarAgents<T extends SortableSidebarAgent>(agents: readonly T[]): T[] {
  return [...agents].sort((a, b) => {
    const aCoordinator = a.wireName === "coordinator";
    const bCoordinator = b.wireName === "coordinator";
    if (aCoordinator !== bCoordinator) return aCoordinator ? -1 : 1;

    const byLiveness = agentLivenessRank(b.state) - agentLivenessRank(a.state);
    return byLiveness !== 0 ? byLiveness : a.id - b.id;
  });
}

/** The error columns the agent tooltip reads off a sidebar row. */
export interface SidebarAgentErrorRow {
  errorType: string | null;
  lastErrorKind: string | null;
  lastErrorMessage: string | null;
  /**
   * The armed recovery instant, or null when nothing is armed. This is the one
   * surface of the three that has it: the transcript and the status line render
   * from immutable event payloads, which carry no retry columns.
   */
  retryNotBefore: Date | null;
  autoResumeOnQuota?: boolean;
}

/**
 * The tooltip's error block: one sentence of copy, plus the provider's own
 * message when there is one.
 *
 * `lastErrorKind` leads because it is the classified provider failure, and it is
 * the only one of the two a runtime signal writes: `errorType` is
 * control-plane-only by contract, so a row errored by the provider has it null
 * and would otherwise show nothing here. `errorType` is the fallback for the two
 * control-plane markers (`nudge_loop`, `execution_repo_invalidated`), which live
 * only there.
 *
 * `detail` is dropped when the fallback fires: `lastErrorMessage` belongs to
 * `lastErrorKind`, and pairing a stale provider sentence with a marker would
 * misattribute it. It is also null on its own whenever a bare errored frame
 * followed a detailed one, since the errored transition rebuilds the detail
 * columns and writes null for what the frame omits.
 *
 * `detail` is also dropped for `policy_refusal` and `permission_prompt`, whose
 * labels already quote the message. Printing it twice in one tooltip says
 * nothing new.
 *
 * The row is also where the committed recovery decision lives, so this is the
 * only one of the three surfaces that can tell an armed retry from a spent
 * budget. `armRetryFor` writes `retry_not_before` and `retry_reason` together
 * or clears both, so presence of the instant is the whole test — an instant
 * already in the past is still armed, it is a resume the scheduler has not run
 * yet.
 */
export function agentErrorTooltip(
  agent: SidebarAgentErrorRow,
): { label: string; detail: string | null } | null {
  const outcome: AgentRecoveryOutcome = agent.retryNotBefore === null ? "exhausted" : "armed";
  const detailWithReset = (label: string): string =>
    normalizeErrorLabel(label) === "quota_exceeded" &&
    agent.retryNotBefore &&
    agent.autoResumeOnQuota !== undefined
      ? `${label} · resets at ${agent.retryNotBefore.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
      : label;
  if (agent.lastErrorKind && agent.errorType !== "restart_loop") {
    const kind = normalizeErrorLabel(agent.lastErrorKind);
    const quotesMessage = kind === "policy_refusal" || kind === "permission_prompt";
    return {
      label: humanizeErrorDetail(
        detailWithReset(agent.lastErrorKind),
        outcome,
        agent.lastErrorMessage,
        agent.autoResumeOnQuota,
      ),
      detail: quotesMessage ? null : agent.lastErrorMessage,
    };
  }
  // Only control-plane markers reach this fallback, and nothing is ever armed
  // for them, so the outcome is passed for consistency rather than because a
  // marker's copy consults it. `repo_not_ready` stores its problem copy in
  // `lastErrorMessage`.
  if (agent.errorType)
    return {
      label: humanizeErrorDetail(
        detailWithReset(agent.errorType),
        outcome,
        agent.errorType === "repo_not_ready" || agent.errorType === "spawn_failed"
          ? agent.lastErrorMessage
          : null,
        agent.autoResumeOnQuota,
      ),
      detail: null,
    };
  return null;
}

import { useUncLink } from "@/contexts/unc-link";
import {
  shouldCheckGoalBaseBranch,
  showGitControls,
  baseBranchValidation,
} from "@/lib/task-ui-capabilities";
import {
  agentDisplayState,
  agentStateLabel,
  agentStateMark,
  isParkedConversation,
} from "@/lib/status-tone";
import { RuntimeValue, runtimeValueStatus } from "@/components/runtime-select";
import type { StatusMark, StatusTone } from "@/lib/status-tone";
import { useNow } from "@/hooks/use-now";
import {
  deriveCiProgress,
  deriveCiState,
  readGitlabCiScope,
  readCiRun,
  type CiJobStatus,
  type CiProgress,
} from "@/lib/ci-status";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { StatusDot } from "@/components/status-dot";
import { StatusMarkDot } from "@/components/status-mark-dot";
import { TaskStateDetailRows } from "@/components/task-state/task-state-detail-rows";
import { compareDoneTasks, isArchivedSidebarTask, type TaskItem } from "@/lib/task-status";
import { KindBadge, todoKindBadge, fileChangeBadge } from "@/components/ui/kind-badge";
import type { DiffFileKind } from "@/lib/diff-tokenize";
import { sortCommitsChronologically } from "@/lib/commit-order";
import { DocumentLink } from "@/components/document-link";
import { TaskChannelsSection } from "@/components/task-channels-section";
import { TaskAttachedDocuments } from "@/components/task-attached-documents";
import {
  RelatedTaskChain,
  TaskRowTooltipContent,
  TreeGlyph,
} from "@/components/related-task-chain";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import { parseUncRef } from "@/lib/unc-ref";
import { agentPreviewControls, isLiveAgentProcess } from "@/lib/task-status-agent";
import type { CiOutcomeHandoff } from "@/lib/task-state/entity";

// Dialogs, editors and page-specific panels. Each renders only on its own
// route or after a click, so none of them belongs in the layout chunk.
const RequestReplanning = lazyComponent(() =>
  import("@/components/request-replanning").then((m) => m.RequestReplanning),
);
const DocumentMetaActions = lazyComponent(() =>
  import("@/components/document-meta-panel").then((m) => m.DocumentMetaActions),
);
const DocumentMetaPanel = lazyComponent(() =>
  import("@/components/document-meta-panel").then((m) => m.DocumentMetaPanel),
);
const ArtifactDialog = lazyComponent(() =>
  import("@/components/artifact-renderer").then((m) => m.ArtifactDialog),
);
const DevServerPreviewDialog = lazyComponent(() =>
  import("@/components/dev-server-preview-dialog").then((m) => m.DevServerPreviewDialog),
);
const PlaywrightPreviewDialog = lazyComponent(() =>
  import("@/components/playwright-preview-dialog").then((m) => m.PlaywrightPreviewDialog),
);

/** Every leading row icon in this sidebar renders identically — 14px at `--t3`.
 *  They are chrome marking the row's kind, so they sit a tier below the row's
 *  own `--t1` content and never vary by row type or state. */
const sidebarRowIcon = "size-3.5 shrink-0 text-t3";

export interface SidebarDocumentItem {
  documentRef: string;
  projectId: string;
  title: string;
  kind: string | null;
  status: "attached" | "created" | "updated";
  target:
    | { kind: "revision"; documentId: string; revisionId: string; ref: string }
    | { kind: "proposal_diff"; proposalRef: string }
    | { kind: "revision_diff"; documentRef: string; fromRef: string | null; toRef: string };
}

export function sidebarDocumentBadge(status: SidebarDocumentItem["status"]): {
  letter: string;
  word: string;
  tone: StatusTone;
} {
  switch (status) {
    case "attached":
      return { letter: "A", word: "Attached", tone: "inactive" };
    case "created":
      return { letter: "N", word: "Created", tone: "active" };
    case "updated":
      return { letter: "M", word: "Updated", tone: "attention" };
  }
}

/** The document's id as the row shows it: `#N`. The full canonical ref, which
 *  also names the project, goes to the row's tooltip and accessible name. */
export function shortSidebarDocumentRef(ref: string): string {
  const parsed = parseUncRef(ref);
  return parsed?.kind === "document" ? `#${String(parsed.documentSequence)}` : ref;
}

/** Tooltip and accessible name of a document row: what happened, which document, where. */
export function sidebarDocumentRowLabel(
  document: Pick<SidebarDocumentItem, "status" | "title" | "documentRef">,
): string {
  return `${sidebarDocumentBadge(document.status).word}: ${document.title} · ${document.documentRef}`;
}

/** The server owns row precedence and ordering. This component only dispatches
 * each frozen target through the matching shared drawer. */
export function SidebarDocumentsSection({
  projectId,
  taskId,
  documents,
}: {
  projectId: string;
  taskId: string;
  documents: readonly SidebarDocumentItem[] | undefined;
}) {
  const diffDrawer = useDocumentDiffDrawer();
  const coarsePointer = useCoarsePointer();
  if (documents === undefined || documents.length === 0) return null;

  return (
    <section data-testid="sidebar-documents">
      <h3 className={sectionLabel}>Documents</h3>
      <TooltipProvider>
        <div className="flex flex-col gap-0.5">
          <FoldedRows testId="sidebar-documents-more">
            {documents.map((document) => {
              const badge = sidebarDocumentBadge(document.status);
              const rowLabel = sidebarDocumentRowLabel(document);
              const content = (
                <SidebarChangeRowContent
                  badge={badge}
                  id={shortSidebarDocumentRef(document.documentRef)}
                  title={document.title}
                />
              );
              const row =
                document.target.kind === "revision" ? (
                  <DocumentLink
                    target={{
                      projectId: document.projectId,
                      documentId: document.target.documentId,
                      revisionId: document.target.revisionId,
                      ...(document.projectId === projectId ? { actingTaskId: taskId } : {}),
                    }}
                    data-testid={`sidebar-document-${document.documentRef}`}
                    aria-label={rowLabel}
                    className="sb-row text-left"
                  >
                    {content}
                  </DocumentLink>
                ) : (
                  <button
                    type="button"
                    disabled={diffDrawer === null}
                    data-testid={`sidebar-document-${document.documentRef}`}
                    aria-label={rowLabel}
                    className="sb-row text-left disabled:cursor-default"
                    onClick={() => {
                      if (document.target.kind === "proposal_diff") {
                        diffDrawer?.openDocumentProposalDiff({
                          projectId,
                          taskId,
                          proposalRef: document.target.proposalRef,
                        });
                      } else if (document.target.kind === "revision_diff") {
                        diffDrawer?.openDocumentRevisionDiff({
                          projectId,
                          taskId,
                          documentRef: document.target.documentRef,
                          fromRef: document.target.fromRef,
                          toRef: document.target.toRef,
                        });
                      }
                    }}
                  >
                    {content}
                  </button>
                );
              return (
                // On touch a tooltip would take the first tap; the row's
                // accessible name already carries the same text.
                <Tooltip key={document.documentRef} disabled={coarsePointer}>
                  <TooltipTrigger render={row} />
                  <TooltipContent side="left" align="center">
                    {rowLabel}
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </FoldedRows>
        </div>
      </TooltipProvider>
    </section>
  );
}

/**
 * On/off for the Task heading's setting controls.
 *
 * NOT `.iconbtn.on`. That variant is built on `--primary`, which is chroma-0
 * (`globals.css:97`) — its "lit" state is an 8% GREY wash under a grey glyph,
 * which at 20px beside a `--t3` sibling is barely a state change at all. Every
 * other channel is already spent (same size, same stroke, same box), so hue is
 * what's left, and `--tone-active` is the vocabulary's existing "live".
 *
 * Hue ALONE — no wash behind it. A resting fill reads as a pressed button and
 * competes with `.iconbtn`'s own hover, and once the glyph carries colour the
 * fill adds nothing the eye was missing.
 *
 * One hue across all three, not one per setting: they make the same statement,
 * and three hues would both imply three meanings and collide with the tone
 * palette the status dot reads from.
 */
const SETTING_ON = "text-[var(--tone-active)]";
const SETTING_OFF = "text-t3";

/** One boolean task setting as a lit/unlit icon button. */
function TaskSettingToggle({
  icon: Icon,
  on,
  onChange,
  label,
  description,
  testId,
  disabled = false,
  asyncState,
}: {
  asyncState?: AsyncState;
  disabled?: boolean;
  icon: LucideIcon;
  on: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description: string;
  testId: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid={testId}
            data-async={asyncState}
            disabled={disabled}
            aria-label={label}
            aria-pressed={on}
            className={cn("iconbtn size-5", on ? SETTING_ON : SETTING_OFF)}
            onClick={() => {
              onChange(!on);
            }}
          />
        }
      >
        <Icon className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <SidebarTooltipStack title={label}>
          <SidebarTooltipLine>{description}</SidebarTooltipLine>
        </SidebarTooltipStack>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The right sidebar's tooltip anatomy, as the agent rows set it: a dimmed
 * mono header naming the thing, then sentence lines one step lighter. The
 * popup lays its children out in a row, so this column is what stacks them.
 */
function SidebarTooltipStack({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="font-mono text-11 leading-tight opacity-60">{title}</span>
      {children}
    </div>
  );
}

function SidebarTooltipLine({ children }: { children: ReactNode }) {
  return <span className="max-w-64 text-12 leading-snug text-balance opacity-70">{children}</span>;
}

/**
 * A TASK row with a status target — the plan, the Result — ending in one
 * status dot. The mark comes from `sidebar-target-mark.ts` in the task dot's
 * vocabulary; the words ride the tooltip and the dot's accessible name.
 *
 * The label and the dot open different things: the label the target itself
 * (when there is one to open), the dot its findings. The whole row is styled
 * as one hover target, so the label button stretches over all of it (an
 * `::after` inset to the row): a click on the icon, the padding or the gap
 * opens the target too. The dot sits a layer above that cover, and as a
 * button it hovers in its own box one rung above the row's, so the reader can
 * see the second target before clicking it. The tooltip carries the
 * findings breakdown the row has no room for — as a table (the TASK heading's
 * `TaskStateDetailRows` shape), so it reads at a glance, then what runs next.
 */
function SidebarTargetRow({
  icon,
  label,
  labelTestId,
  rowTestId,
  onOpenTarget,
  targetMark,
  hollow = false,
  summary,
  dotTestId,
  onOpenFindings,
}: {
  icon: ReactNode;
  label: string;
  labelTestId: string;
  rowTestId: string;
  /** Absent while there is no target to open — a Result not yet submitted. */
  onOpenTarget?: () => void;
  targetMark: TargetMark;
  hollow?: boolean;
  /** The target's findings reading; absent when no pass ran or is coming. */
  summary: ValidationRowSummary | null;
  dotTestId: string;
  onOpenFindings: () => void;
}) {
  const detail = summary ? validationRowSummaryDetail(summary) : "";
  const accessibleName = detail ? `${targetMark.label} · ${detail}` : targetMark.label;
  const dot = <StatusMarkDot mark={targetMark.mark} hollow={hollow} />;
  return (
    <div
      data-testid={rowTestId}
      className={cn("sb-row relative text-t1", !onOpenTarget && "cursor-default")}
    >
      {icon}
      {onOpenTarget ? (
        <button
          type="button"
          data-testid={labelTestId}
          className="min-w-0 cursor-pointer truncate text-left after:absolute after:inset-0 after:content-['']"
          onClick={onOpenTarget}
        >
          {label}
        </button>
      ) : (
        <span className="min-w-0 truncate" data-testid={labelTestId}>
          {label}
        </span>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            summary ? (
              <button
                type="button"
                data-testid={dotTestId}
                aria-label={accessibleName}
                onClick={onOpenFindings}
                // 18px is the row's line box, so the hover box never grows the
                // row; the negative margin keeps the 8px dot where the plain
                // one sits and spends the row's right padding on the box.
                className="iconbtn relative z-[1] -mr-[5px] ml-auto size-[18px] shrink-0 rounded"
              />
            ) : (
              <span
                role="img"
                data-testid={dotTestId}
                aria-label={accessibleName}
                className="relative z-[1] ml-auto flex shrink-0 items-center"
              />
            )
          }
        >
          {dot}
        </TooltipTrigger>
        <TooltipContent side="left">
          <div className="flex flex-col gap-1">
            <span className="text-12 leading-snug">{targetMark.label}</span>
            {summary && summary.rows.length > 0 ? (
              // Two columns, count on the right: a severity and its number read
              // in one glance, and every number shares one right edge.
              <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 font-mono text-11 leading-tight">
                {summary.rows.map((row) => (
                  <Fragment key={row.label}>
                    <dt className="opacity-60">{row.label}</dt>
                    <dd className="text-right tabular-nums">{row.value}</dd>
                  </Fragment>
                ))}
              </dl>
            ) : null}
            {summary?.notes.map((note) => (
              <SidebarTooltipLine key={note}>{note}</SidebarTooltipLine>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

export function SidebarResultRow({
  resultId,
  targetMark,
  summary,
  onOpenResult,
  onOpenFindings,
}: {
  resultId: string | null;
  targetMark: TargetMark | null;
  summary: ValidationRowSummary | null;
  onOpenResult?: (resultId: string) => void;
  onOpenFindings: () => void;
}) {
  if (targetMark === null) return null;
  return (
    <SidebarTargetRow
      icon={<ClipboardCheck className={sidebarRowIcon} />}
      label="Result"
      labelTestId="sidebar-result-open"
      rowTestId="sidebar-result-row"
      onOpenTarget={
        resultId && onOpenResult
          ? () => {
              onOpenResult(resultId);
            }
          : undefined
      }
      targetMark={targetMark}
      summary={summary}
      dotTestId="sidebar-result-findings"
      onOpenFindings={onOpenFindings}
    />
  );
}

/**
 * The task's three settings, inline on the Task heading.
 *
 * Use inline controls instead of a separate settings row. Plan and Code
 * review carry the live state; the heading carries the settings that govern them.
 *
 * ON IS THE FILL, NOT THE PRESENCE. Both toggles render whenever they apply, lit
 * (`.iconbtn.on`) when enabled and bare `--t3` when not, so "off" never reads as
 * "not applicable". An off toggle still applies and can be clicked, unlike
 * a dev-server action on a task with no repo.
 *
 * Validation is the odd one out: it always carries a value and a bare "Light"
 * names nothing, so it stays worded and takes a menu rather than a bare glyph.
 * It is lit on the same rule as the toggles — every tier above `off` IS an on
 * state, so only `off` sits at `--t3`.
 *
 * Each glyph is borrowed from the row it governs: plan approval gates the Plan
 * row's plan, validation effort drives the Code review row's passes. The switches'
 * tooltips carry the explanatory copy.
 */
export function TaskSettingsControls({
  isManager = false,
  startsDirect = false,
  requirePlanApproval,
  onApprovalChange,
  runDevServer,
  onRunDevServerChange,
  validationEffort,
  onValidationEffortChange,
  approvalState,
  devServerState,
  validationState,
  disabled = false,
  hasCodeRepo,
}: {
  isManager?: boolean;
  /** A direct-start task (Collab) begins in execution and never submits a Plan:
   *  no plan approval, and validation describes Result passes only. */
  startsDirect?: boolean;
  requirePlanApproval: boolean;
  onApprovalChange: (checked: boolean) => void;
  runDevServer: boolean;
  onRunDevServerChange: (checked: boolean) => void;
  /** Null hides the dial entirely — a task without validation (goal, Code
   *  without a repo, Manager), a parked conversation, or a workflow
   *  with no validator role, which rejects every non-'off' write. */
  validationEffort: ValidationEffort | null;
  onValidationEffortChange: (effort: ValidationEffort) => void;
  approvalState: AsyncState;
  devServerState: AsyncState;
  validationState: AsyncState;
  disabled?: boolean;
  hasCodeRepo: boolean;
}) {
  const efforts = effortOptions(startsDirect);
  const current = efforts.find((e) => e.value === validationEffort);
  return (
    <TooltipProvider>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {!isManager && !startsDirect && (
          <TaskSettingToggle
            disabled={disabled}
            icon={ClipboardCheck}
            on={requirePlanApproval}
            onChange={onApprovalChange}
            label="Require plan approval"
            description="Requires your approval before the coordinator starts executing its plan"
            testId="task-setting-plan-approval"
            asyncState={approvalState}
          />
        )}
        {hasCodeRepo && (
          <TaskSettingToggle
            disabled={disabled}
            // The dev server is a Globe on every other surface
            // (`dev-server-preview-dialog.tsx`), so it is one here too.
            icon={Globe}
            on={runDevServer}
            onChange={onRunDevServerChange}
            label="Run dev server"
            description="Launches dev server once task is ready for your review"
            testId="task-setting-dev-server"
            asyncState={devServerState}
          />
        )}
        {current && (
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        data-testid="task-setting-validation"
                        aria-label={`Validation effort: ${current.label}`}
                        disabled={disabled}
                        data-async={validationState}
                        // `flex`, not `.iconbtn`'s own `display: grid` — this
                        // is the only member of the cluster with more than one
                        // child, and grid would stack them into a column.
                        className={cn(
                          "iconbtn flex h-5 items-center gap-1 px-1.5 text-11 disabled:opacity-50",
                          current.value === "off" ? SETTING_OFF : SETTING_ON,
                        )}
                      />
                    }
                  />
                }
              >
                <ShieldCheck className="size-3.5" />
                {current.label}
                <ChevronDown className="size-3 opacity-60" />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <SidebarTooltipStack title="Validation">
                  <SidebarTooltipLine>{current.tooltip}</SidebarTooltipLine>
                </SidebarTooltipStack>
              </TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuRadioGroup
                value={current.value}
                onValueChange={(next) => {
                  if (next === current.value) return;
                  onValidationEffortChange(next as ValidationEffort);
                }}
              >
                {efforts.map((effort) => (
                  <DropdownMenuRadioItem
                    key={effort.value}
                    value={effort.value}
                    // The item carries the budget copy the popover's segmented
                    // dial kept in per-segment tooltips — a tooltip on a menu
                    // item is a popup over a popup.
                    description={effort.tooltip}
                    icon={VALIDATION_EFFORT_ICON[effort.value]}
                    data-testid={`task-setting-validation-${effort.value}`}
                  >
                    {effort.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </TooltipProvider>
  );
}

const VALIDATION_EFFORT_ICON: Record<ValidationEffort, LucideIcon> = {
  off: ShieldOff,
  light: SignalLow,
  medium: SignalMedium,
  full: SignalHigh,
};

export interface SidebarArtifact {
  id: string;
  type: ArtifactType;
  title: string;
  prNumber: number | null;
  prUrl: string | null;
  refData: ArtifactRefData;
  seq: number | null;
  /** Null for system/provider-ingested file artifacts. */
  agentId: number | null;
  createdAt: Date;
}

export interface PartitionedArtifacts {
  childTasks: SidebarArtifact[];
  git: {
    pr: SidebarArtifact | null;
    /** The newest pushed branch. The full Git section shows the PR in its place. */
    branch: SidebarArtifact | null;
    commits: SidebarArtifact[];
  };
  screenshots: SidebarArtifact[];
  files: SidebarArtifact[];
}

/**
 * The rows the sidebar lists: withdrawn commits dropped, then one row per
 * identity (a commit's sha, a PR's number, a branch, a child task, a memory).
 */
export function visibleSidebarArtifacts<T extends SidebarArtifact>(arts: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const a of arts) {
    // `rewriteRetired`: the branch reconcile withdrew this row. Filtered before
    // the sha dedupe so a withdrawn row never stands in for a live one.
    if (a.type === "commit" && a.refData.rewriteRetired === true) continue;
    const ref = a.refData;
    let identity: string;
    switch (a.type) {
      case "branch-pushed":
        identity = `branch-pushed:${typeof ref.branch === "string" ? ref.branch : a.title}`;
        break;
      case "commit":
        identity = `commit:${typeof ref.sha === "string" ? ref.sha : a.id}`;
        break;
      case "pr":
        identity = `pr:${a.prNumber != null ? String(a.prNumber) : (a.prUrl ?? a.id)}`;
        break;
      case "task":
        identity = `task:${typeof ref.child_task_id === "string" ? ref.child_task_id : a.id}`;
        break;
      case "memory-created":
      case "memory-updated":
      case "memory-deleted":
        identity = `memory:${typeof ref.memory_seq === "number" ? String(ref.memory_seq) : a.id}`;
        break;
      default:
        identity = a.id;
    }
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push(a);
  }
  return out;
}

/**
 * Partition the deduped artifact list into the right-sidebar sections. Git
 * keeps the newest PR and the newest branch side by side, whatever branch the
 * PR names. Only the full Git section lets the PR stand in for the branch; the
 * retained section drawn without Git controls shows the branch even when a PR
 * exists, so the partition must never drop it.
 *
 * Exported for tests: which section a type lands in is exactly the kind of
 * thing that silently drifts when a new artifact type shows up.
 */
export function partitionArtifacts(arts: SidebarArtifact[]): PartitionedArtifacts {
  const childTasks: SidebarArtifact[] = [];
  const commits: SidebarArtifact[] = [];
  const screenshots: SidebarArtifact[] = [];
  const files: SidebarArtifact[] = [];
  let pr: SidebarArtifact | null = null;
  let branch: SidebarArtifact | null = null;

  for (const a of arts) {
    switch (a.type) {
      case "task":
        childTasks.push(a);
        break;
      case "memory-created":
      case "memory-updated":
      case "memory-deleted":
        break;
      case "commit":
        commits.push(a);
        break;
      case "pr":
        pr ??= a;
        break;
      case "branch-pushed":
        branch ??= a;
        break;
      case "screenshot":
        screenshots.push(a);
        break;
      case "file":
      case "html-snippet":
      case "markdown":
      case "text":
      case "pdf":
      case "video":
      case "audio":
      // A rendered patch is still a file the agent handed over — one Files
      // section, not a fourth one-row section beside it.
      case "diff":
        files.push(a);
        break;
    }
  }

  return {
    childTasks,
    git: { pr, branch, commits: sortCommitsChronologically(commits) },
    screenshots,
    files,
  };
}

function repoWebBase(repoUrl: string): string {
  return repoUrl.replace(/\.git$/i, "").replace(/\/$/, "");
}

/**
 * Which Git section the task sidebar draws. Actions, counts, the PR and
 * commits need the Git controls (a task that delivers code in a project with a
 * current repository); a pushed branch is history and stays readable without
 * them. The PR is not drawn there, so it cannot stand in for the branch.
 */
export function taskSidebarGitSection(input: {
  hasCodeRepo: boolean;
  git: PartitionedArtifacts["git"];
}): { kind: "full" } | { kind: "retained-branch"; branch: SidebarArtifact } | null {
  if (input.hasCodeRepo) return { kind: "full" };
  const branch = input.git.branch;
  return branch ? { kind: "retained-branch", branch } : null;
}

function artifactHref(
  gitProvider: GitProvider,
  repoUrl: string,
  artifact: { type: ArtifactType; refData: ArtifactRefData; prUrl: string | null },
): string | null {
  if (artifact.type === "pr") return artifact.prUrl;
  const base = repoWebBase(repoUrl);
  const sep = gitProvider === "gitlab" ? "/-" : "";
  const sha = artifact.refData.sha;
  if (artifact.type === "commit" && typeof sha === "string") {
    return `${base}${sep}/commit/${sha}`;
  }
  // A pushed branch never links from the current project: its repository may
  // have been replaced or re-defaulted since. `HistoricalBranchRow` verifies it.
  return null;
}

/**
 * Where the PR dot points: GitLab's page for the exact pipeline stored in
 * `ciRun`, GitHub's checks tab for the PR head commit. `null` when the stored
 * state names neither.
 */
export function ciRunHref(
  gitProvider: GitProvider,
  repoUrl: string,
  refData: ArtifactRefData,
): string | null {
  const base = repoWebBase(repoUrl);
  if (gitProvider === "gitlab") {
    const pipelineId = readCiRun(refData)?.pipelineId;
    return pipelineId != null ? `${base}/-/pipelines/${String(pipelineId)}` : null;
  }
  const sha = refData.headSha;
  return typeof sha === "string" && sha.length > 0 ? `${base}/commit/${sha}/checks` : null;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  return String(n);
}

/** Compact running-time formatter, always the two largest non-zero units:
 *  `Xd Yh`, `Xh Ym`, `Ym Zs`, or `Zs`. A goal folds in every child task's agent
 *  time, which reaches hundreds of hours — `11d 6h` reads at a glance where
 *  `269h 55m` does not. */
function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return `${String(d)}d ${String(h)}h`;
  if (h > 0) return `${String(h)}h ${String(m)}m`;
  if (m > 0) return `${String(m)}m ${String(s)}s`;
  return `${String(s)}s`;
}

const CI_JOB_MARK: Readonly<Record<CiJobStatus, { mark: StatusMark; hollow: boolean }>> = {
  success: { mark: "green", hollow: false },
  failure: { mark: "red", hollow: false },
  running: { mark: "green-pulse", hollow: false },
  queued: { mark: "gray", hollow: true },
};

const CI_SUMMARY_PARTS: readonly { status: CiJobStatus; word: string }[] = [
  { status: "success", word: "passed" },
  { status: "failure", word: "failed" },
  { status: "running", word: "running" },
  { status: "queued", word: "queued" },
];

function ciSpanMs(from: string | undefined, to: string | number | undefined): number | null {
  if (!from || to === undefined) return null;
  const start = Date.parse(from);
  const end = typeof to === "number" ? to : Date.parse(to);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** CI details while `ciRun` holds jobs: title and elapsed, a
 *  one-line summary, then one row per job. */
export function CiProgressTooltip({
  progress,
  title,
  errorLines,
}: {
  progress: CiProgress;
  title: ReactNode;
  errorLines: readonly string[];
}) {
  const now = useNow(progress.active ? 1000 : undefined).getTime();
  const elapsed = ciSpanMs(progress.startedAt, progress.active ? now : progress.finishedAt);
  const jobNames = new Set(progress.jobs.map((job) => job.name.trim()));
  const details = [...new Set(errorLines.flatMap((line) => line.split("\n")))].filter(
    (line) => line.trim() && !jobNames.has(line.trim()),
  );
  const summary = CI_SUMMARY_PARTS.filter((part) => progress.counts[part.status] > 0)
    .map((part) => `${String(progress.counts[part.status])} ${part.word}`)
    .join(" · ");
  return (
    <div className="flex max-w-80 min-w-48 flex-col gap-1.5 text-11 leading-tight tabular-nums">
      <div className="flex items-baseline justify-between gap-4 text-12">
        <span className="font-medium">{title}</span>
        {elapsed != null ? (
          <span className="font-mono opacity-70">{formatDuration(elapsed)}</span>
        ) : null}
      </div>
      <span className="opacity-80">{summary}</span>
      <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-0.5 font-mono">
        {progress.jobs.map((job) => {
          const { mark, hollow } = CI_JOB_MARK[job.status];
          const duration =
            job.status === "queued"
              ? "queued"
              : ciSpanMs(job.startedAt, job.status === "running" ? now : job.finishedAt);
          return (
            <Fragment key={job.key}>
              <StatusMarkDot mark={mark} hollow={hollow} />
              <span className={cn("truncate", job.status === "failure" && "text-tone-error")}>
                {job.name}
              </span>
              <span className="text-right opacity-70">
                {typeof duration === "number" ? formatDuration(duration) : (duration ?? "")}
              </span>
            </Fragment>
          );
        })}
      </div>
      {details.length > 0 ? (
        <span className="whitespace-pre-line">{details.join("\n")}</span>
      ) : null}
    </div>
  );
}

const CI_HANDOFF_LABEL: Record<CiOutcomeHandoff["stage"], string> = {
  preparing: "Preparing CI failure for the coordinator",
  sending: "Sending CI failure to the coordinator",
};

/** The task's CI handoff, when it is for the head this PR row shows. */
export function prCiHandoff(
  handoff: CiOutcomeHandoff | null,
  refData: ArtifactRefData,
): CiOutcomeHandoff | null {
  const scope = readGitlabCiScope(refData)?.status;
  if (scope === "success" || scope === "running") return null;
  return handoff &&
    typeof refData.headSha === "string" &&
    refData.headSha.toLowerCase() === handoff.headSha.toLowerCase()
    ? handoff
    : null;
}

export function PrArtifactTooltip({
  label,
  status,
  progress,
  ciTitle,
  handoff = null,
}: {
  label: string;
  status?: PrStatus;
  progress?: CiProgress | null;
  ciTitle: string;
  /** The CI handoff sentence; it takes the CI block's title line. */
  handoff?: string | null;
}) {
  const handoffTitle = handoff ? <span data-testid="pr-ci-handoff">{handoff}</span> : null;
  return (
    <div className="flex max-w-80 flex-col gap-1.5">
      <span>{label}</span>
      {status ? (
        <div className="border-t border-current/20 pt-1.5">
          {progress ? (
            <CiProgressTooltip
              progress={progress}
              title={handoffTitle ?? ciTitle}
              errorLines={status.errorLines}
            />
          ) : (
            <span className="flex flex-col gap-1 whitespace-pre-line">
              {handoffTitle}
              <span>
                {status.errorLines.length > 0 ? status.errorLines.join("\n") : status.label}
              </span>
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}

const CI_LINE_SEGMENTS: readonly { status: CiJobStatus; className: string }[] = [
  { status: "success", className: "bg-tone-active" },
  { status: "failure", className: "bg-tone-error" },
  { status: "running", className: "bg-tone-active-soft pulse-soft" },
  { status: "queued", className: "bg-line-strong" },
];

/** The PR row's bottom-edge line while CI runs; one segment per status,
 *  each as wide as its job count. */
function CiStatusLine({
  counts,
  pulsing = false,
}: {
  counts: CiProgress["counts"];
  /** The outcome is still on its way to the coordinator. */
  pulsing?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-testid="pr-ci-status-line"
      className={cn(
        "pointer-events-none absolute inset-x-2.5 bottom-0 flex h-[2px] gap-px",
        pulsing && "pulse-soft",
      )}
    >
      {CI_LINE_SEGMENTS.filter((segment) => counts[segment.status] > 0).map((segment) => (
        <span
          key={segment.status}
          data-status={segment.status}
          className={cn("h-full rounded-full", segment.className)}
          style={{ flexGrow: counts[segment.status] }}
        />
      ))}
    </span>
  );
}

/**
 * Maps a worktree/commit diff's `DiffFileKind` (wider than the `FileChangeKind`
 * badge vocabulary — it also carries `copied`/`type_changed`) down to a
 * `KindBadge` letter/tone, folding `copied → renamed` and `type_changed →
 * modified` for the glyph while keeping the real word in the tooltip.
 */
function fileKindBadge(kind: DiffFileKind | undefined): {
  letter: string;
  word: string;
  tone: StatusTone;
} {
  switch (kind) {
    case "copied": {
      const { letter, tone } = fileChangeBadge("renamed");
      return { letter, tone, word: "Copied" };
    }
    case "type_changed": {
      const { letter, tone } = fileChangeBadge("modified");
      return { letter, tone, word: "Type changed" };
    }
    case "added":
    case "modified":
    case "deleted":
    case "renamed":
      return fileChangeBadge(kind);
    case undefined:
      return fileChangeBadge("modified");
  }
}

/**
 * Live execution time = accumulated completed running intervals
 * (`runningMs`) plus the currently-open interval (`now - runningSince`) when
 * the agent is still in the running (`working`) state.
 */
function liveExecutionMs(runningMs: number, runningSince: Date | string | null): number {
  let total = runningMs;
  if (runningSince != null) {
    const since =
      runningSince instanceof Date ? runningSince.getTime() : new Date(runningSince).getTime();
    if (!Number.isNaN(since)) total += Math.max(0, Date.now() - since);
  }
  return total;
}

function SubagentDrawerBody({ subagent }: { subagent: SubagentTranscriptEvent }) {
  const hasTokens =
    subagent.inputTokens !== undefined ||
    subagent.outputTokens !== undefined ||
    subagent.cacheReadInputTokens !== undefined ||
    subagent.cacheCreationInputTokens !== undefined;

  return (
    <div className="flex flex-col gap-6 pt-2">
      <div>
        <p className={sectionLabel}>Query</p>
        {subagent.prompt ? (
          <pre className="whitespace-pre-wrap text-sm text-t1/90 font-mono">{subagent.prompt}</pre>
        ) : (
          <em className="text-t3 text-sm">not captured</em>
        )}
      </div>
      <div>
        <p className={sectionLabel}>Response</p>
        {subagent.response ? (
          <pre className="whitespace-pre-wrap text-sm text-t1/90 font-mono">
            {subagent.response}
          </pre>
        ) : (
          <em className="text-t3 text-sm">not captured</em>
        )}
      </div>
      {hasTokens && (
        <div>
          <p className={sectionLabel}>Token usage</p>
          <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1 text-sm font-mono tabular-nums">
            <dt className="text-t3">input</dt>
            <dd className="text-right">{fmtTokens(Number(subagent.inputTokens ?? "0"))}</dd>
            <dt className="text-t3">output</dt>
            <dd className="text-right">{fmtTokens(Number(subagent.outputTokens ?? "0"))}</dd>
            <dt className="text-t3">cache read</dt>
            <dd className="text-right">
              {fmtTokens(Number(subagent.cacheReadInputTokens ?? "0"))}
            </dd>
            <dt className="text-t3">cache write</dt>
            <dd className="text-right">
              {fmtTokens(Number(subagent.cacheCreationInputTokens ?? "0"))}
            </dd>
          </dl>
        </div>
      )}
    </div>
  );
}

/** The task and repository an SSH push dialog was opened for. */
interface SshPushScope {
  remoteId: string | null;
  projectId: string;
  taskId: string;
  /** The repository URL the key is sealed for. */
  binding: string;
}

interface TokenBreakdown {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * Whether the tooltip has a body worth rendering. Exported so the chip's call
 * site and its test ask the same question: a compaction with no token usage
 * behind it (an agent that compacted before its first usage frame landed) is a
 * body, and an inline copy of this condition is exactly how that case gets
 * dropped.
 */
export function agentTooltipHasBody({
  usageTotal,
  subagentRuns,
  executionMs,
  compactions,
  hasResourceUsage,
}: {
  usageTotal?: number;
  subagentRuns?: number;
  executionMs?: number;
  compactions?: number;
  hasResourceUsage?: boolean;
}): boolean {
  return (
    (usageTotal ?? 0) > 0 ||
    (subagentRuns ?? 0) > 0 ||
    (executionMs ?? 0) > 0 ||
    (compactions ?? 0) > 0 ||
    (hasResourceUsage ?? false)
  );
}

export function TokenUsageTooltip({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  contextTokensUsed,
  contextTokensMax,
  compactions,
  subagentUsage,
  agentLabel,
  executionMs,
  resourceUsage,
}: TokenBreakdown & {
  contextTokensUsed?: number;
  contextTokensMax?: number;
  compactions?: number;
  subagentUsage?: TokenBreakdown & { runs: number };
  agentLabel?: { type: string; model: string; effort?: string };
  executionMs?: number;
  resourceUsage?: AgentResourceUsage;
}) {
  // When subagent usage is supplied, the totals (`inputTokens` etc.) are the
  // cumulative spend that already includes folded subagent contributions.
  // Subtract the subagent aggregate so the main rows reflect
  // the agent's own main session only, while the breakdown row reports the
  // subagent portion separately. Clamp to ≥ 0 to absorb any small timing
  // skew between the cumulative TokenUsage event and the SubagentMessage
  // aggregate.
  const sub = subagentUsage;
  const mainInput = sub ? Math.max(0, inputTokens - sub.inputTokens) : inputTokens;
  const mainOutput = sub ? Math.max(0, outputTokens - sub.outputTokens) : outputTokens;
  const mainCacheRead = sub ? Math.max(0, cacheReadTokens - sub.cacheReadTokens) : cacheReadTokens;
  const mainCacheWrite = sub
    ? Math.max(0, cacheWriteTokens - sub.cacheWriteTokens)
    : cacheWriteTokens;
  const mainTotalInput = mainInput + mainCacheWrite + mainCacheRead;
  const cacheHitPct = mainTotalInput > 0 ? Math.round((mainCacheRead / mainTotalInput) * 100) : 0;
  const hasSubagentTokens =
    sub != null &&
    (sub.inputTokens > 0 ||
      sub.outputTokens > 0 ||
      sub.cacheReadTokens > 0 ||
      sub.cacheWriteTokens > 0);
  return (
    <div className="font-mono text-12 tabular-nums leading-tight">
      {agentLabel ? (
        <div className="mb-1.5 text-11 opacity-60 leading-tight">
          {[agentLabel.type, agentLabel.model, agentLabel.effort].filter(Boolean).join(" · ")}
        </div>
      ) : null}
      <div className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5">
        <span className="opacity-70">↓ input</span>
        <span className="text-right font-medium">{fmtTokens(mainInput + mainCacheWrite)}</span>
        <span className="opacity-70">↑ output</span>
        <span className="text-right font-medium">{fmtTokens(mainOutput)}</span>
      </div>
      {mainCacheRead > 0 ? (
        <div className="mt-1.5 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5 border-t border-current/20 pt-1.5">
          <span className="opacity-70">cache hit</span>
          <span className="text-right">
            <span className="font-medium">{fmtTokens(mainCacheRead)}</span>
            <span className="ml-1.5 opacity-60">{cacheHitPct}%</span>
          </span>
        </div>
      ) : null}
      {contextTokensMax != null && contextTokensMax > 0 ? (
        <div className="mt-1.5 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5 border-t border-current/20 pt-1.5">
          <span className="opacity-70">context</span>
          <span className="text-right">
            <span className="font-medium">{fmtTokens(contextTokensUsed ?? 0)}</span>
            <span className="ml-1 opacity-60">/ {fmtTokens(contextTokensMax)}</span>
          </span>
        </div>
      ) : null}
      {compactions != null && compactions > 0 ? (
        <div className="mt-1.5 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5 border-t border-current/20 pt-1.5">
          <span className="opacity-70">compactions</span>
          <span className="text-right font-medium">{compactions}</span>
        </div>
      ) : null}
      {executionMs != null && executionMs > 0 ? (
        <div className="mt-1.5 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5 border-t border-current/20 pt-1.5">
          <span className="opacity-70">execution</span>
          <span className="text-right font-medium">{formatDuration(executionMs)}</span>
        </div>
      ) : null}
      {resourceUsage != null ? (
        <div className="mt-1.5 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5 border-t border-current/20 pt-1.5">
          {resourceUsage.cpuPercent !== null && (
            <>
              <span className="opacity-70">cpu</span>
              <span className="text-right font-medium">
                {formatCpuPercent(resourceUsage.cpuPercent)}
              </span>
            </>
          )}
          <span className="opacity-70">ram</span>
          <span className="text-right font-medium">{formatBytes(resourceUsage.rssBytes)}</span>
        </div>
      ) : null}
      {hasSubagentTokens ? (
        <div className="mt-1.5 border-t border-current/20 pt-1.5">
          <div className="opacity-70">
            ↪ subagents ({sub.runs} {sub.runs === 1 ? "run" : "runs"})
          </div>
          <div className="mt-0.5 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-0.5 pl-3">
            <span className="opacity-70">↓ input</span>
            <span className="text-right font-medium">
              {fmtTokens(sub.inputTokens + sub.cacheWriteTokens)}
            </span>
            <span className="opacity-70">↑ output</span>
            <span className="text-right font-medium">{fmtTokens(sub.outputTokens)}</span>
            {sub.cacheReadTokens > 0 ? (
              <>
                <span className="opacity-70">cache hit</span>
                <span className="text-right font-medium">{fmtTokens(sub.cacheReadTokens)}</span>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SidebarAgentsHeading({
  agents,
  usageTotal,
  ...usage
}: TokenBreakdown & {
  agents: readonly AgentResourceUsageRow[];
  usageTotal: number;
  subagentUsage?: TokenBreakdown & { runs: number };
  executionMs: number;
}) {
  const resourceUsage = sumResourceUsage(agents.map(shownResourceUsage));
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<h3 className={cn(sectionLabel, "cursor-default")} />}>
          Agents
        </TooltipTrigger>
        {(usageTotal > 0 ||
          (usage.subagentUsage?.runs ?? 0) > 0 ||
          usage.executionMs > 0 ||
          resourceUsage !== null) && (
          <TooltipContent side="left">
            <TokenUsageTooltip {...usage} resourceUsage={resourceUsage ?? undefined} />
          </TooltipContent>
        )}
      </Tooltip>
    </TooltipProvider>
  );
}

type PhaseSource = { taskState: { phase: string } } | null | undefined;

/**
 * Whether the task rail mounts. The snapshot lands before the detail slices
 * and is kept fresh by entity frames, so its phase decides first: a setup task
 * has no rail. The slice data's phase is the fallback, and an unknown phase
 * (both still pending) mounts the rail with its skeletons.
 */
export function isTaskRightSidebarAvailable(
  isTaskView: boolean,
  snapshot: PhaseSource,
  data: PhaseSource,
): boolean {
  const phase = snapshot?.taskState.phase ?? data?.taskState.phase;
  return isTaskView && phase !== "setup";
}

/**
 * Whether the Git title opens the task's review: the coordinator's branch is
 * ahead of its base, its worktree has uncommitted changes, or the task has
 * recorded commits. Commits keep the review reachable once the branch is
 * merged (nothing ahead any more) or the agent has stopped: Task reads the
 * persisted snapshot, not the live branch. A worker's dirty worktree, or a
 * coordinator not resolved yet, leaves nothing for Task to show.
 */
export function taskReviewAvailable({
  coordinatorAgentId,
  branchStatus,
  coordinatorChanges,
  hasCommits,
}: {
  coordinatorAgentId: number | null;
  branchStatus: { ahead: number } | null | undefined;
  coordinatorChanges: WorktreeChangedSnapshot | null;
  /** The task has commit rows, whatever the chat filter shows. */
  hasCommits: boolean;
}): boolean {
  if (coordinatorAgentId == null) return false;
  return (
    (branchStatus?.ahead ?? 0) > 0 ||
    (coordinatorChanges?.changedFiles.length ?? 0) > 0 ||
    hasCommits
  );
}

export interface SidebarWorkflowRuntimeData {
  task: { workflowId: string | null };
  workflow: { name: string; deletedAt: Date | string | null } | null;
  runtime: {
    name: string;
    connected: boolean;
    status: RuntimeStatus;
    toolchainsStatus?: RuntimeToolchainsStatus | null;
    toolchainsPreparingUntil?: string | null;
  } | null;
}

/**
 * The Workflow + Runtime pair at the top of the task rail. `data` is null
 * until the detail slices land, and only then can "No workflow" be told apart
 * from "not loaded yet", so both values are skeleton bars on the value's own
 * line box until it arrives. `goalWorkflowSelect` replaces the workflow value
 * on a goal or collab whose child workflows are configurable;
 * `linkedChildWorkflowRows` (a collab's linked projects) follow the pair.
 */
export function SidebarWorkflowRuntimeSection({
  data,
  runtimeUsage,
  goalWorkflowSelect,
  linkedChildWorkflowRows = null,
  workflowReady = data !== null,
  runtimeReady = data !== null,
}: {
  workflowReady?: boolean;
  runtimeReady?: boolean;
  data: SidebarWorkflowRuntimeData | null;
  runtimeUsage: RuntimeUsageByAdapter | undefined;
  goalWorkflowSelect: ((triggerValue: string) => ReactNode) | null;
  linkedChildWorkflowRows?: ReactNode;
}) {
  const workflow = data?.workflow;
  const workflowLabel = workflow
    ? `${workflow.name}${workflow.deletedAt != null ? " (archived)" : ""}`
    : null;
  let workflowValue: ReactNode;
  if (data == null || !workflowReady) {
    workflowValue = (
      <SkeletonStatus
        className="flex h-lh items-center font-mono text-12"
        data-testid="right-sidebar-workflow-loading"
      >
        <Skeleton className="h-3 w-24" />
      </SkeletonStatus>
    );
  } else if (goalWorkflowSelect) {
    workflowValue = goalWorkflowSelect(
      workflowLabel ?? (data.task.workflowId ? "Unknown workflow" : "No workflow"),
    );
  } else {
    workflowValue = (
      <p className="truncate font-mono text-12 text-t1">
        {workflowLabel ??
          (data.task.workflowId ? (
            "Unknown workflow"
          ) : (
            <span className="text-[var(--tone-error)]">No workflow</span>
          ))}
      </p>
    );
  }

  const runtimeRow = data?.runtime
    ? { ...data.runtime, socketConnected: data.runtime.connected }
    : null;
  const preparingToolchains = useToolchainsPreparing(
    runtimeRow?.socketConnected ? runtimeRow : null,
  );
  let runtimeValue: ReactNode;
  if (data == null || !runtimeReady) {
    // The workflow slot's status already announces the wait.
    runtimeValue = (
      <div className="flex h-lh items-center justify-end font-mono text-12">
        <Skeleton className="h-3 w-16" />
      </div>
    );
  } else if (runtimeRow) {
    // The dot carries the status; its label also heads the usage tooltip so a
    // tap on touch, where the dot's native title never shows, still names it.
    const status = runtimeValueStatus(runtimeRow, preparingToolchains);
    runtimeValue = (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger
            render={
              <p
                className="flex cursor-default justify-end font-mono text-12 text-t1"
                data-testid="sidebar-runtime-usage-trigger"
              />
            }
          >
            <RuntimeValue runtime={runtimeRow} />
          </TooltipTrigger>
          <TooltipContent side="left">
            <div className="flex flex-col gap-1">
              <span className="text-12 leading-snug" data-testid="sidebar-runtime-status">
                {status.label}
              </span>
              <RuntimeUsageWindows snapshot={runtimeUsage} />
            </div>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  } else {
    // Same mono/13 as the Workflow value opposite it — a sans dash at the
    // same nominal size reads visibly smaller.
    runtimeValue = <p className="truncate font-mono text-12 text-t3">—</p>;
  }

  return (
    <section>
      {/* One grid: labels share row 1, values share row 2 and centre against
          each other, so the goal's 24px child-workflow trigger and the runtime
          text sit on one line. Two stacked columns would top-align them. */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3">
        <h3 className={sectionLabel}>Workflow</h3>
        <h3 className={cn(sectionLabel, "text-right")}>Runtime</h3>
        <div className="min-w-0" data-testid="right-sidebar-workflow-value">
          {workflowValue}
        </div>
        <div className="min-w-0 max-w-32 text-right" data-testid="right-sidebar-runtime-value">
          {runtimeValue}
        </div>
      </div>
      {linkedChildWorkflowRows}
    </section>
  );
}

/**
 * The right sidebar on a TASK route.
 *
 * Rendered only by `AppSidebarRight`'s dispatch below, never mounted directly:
 * every hook in here is task-shaped, and mounting it beside a second variant
 * would run all of them on document routes and — worse — give `setAvailable`
 * two writers racing to describe different panes.
 */
function TaskRightSidebar() {
  const { taskPath } = useEntityUrls();
  const { setAvailable, selectedSubagent, setSelectedSubagent } = useRightSidebar();
  const { projectId, taskId, accountSlug, projectSlug } = useRouteEntities();
  const isTaskView = Boolean(projectId && taskId);

  const uncLink = useUncLink();
  const diffDrawerCtx = useDiffDrawerContext();
  const coarsePointer = useCoarsePointer();
  const { events, wsSend, setOnPtyOutput, filterAgentId, setFilterAgentId } =
    useTaskUiEventsContext();
  // Consolidated task-detail snapshot (superset of the old sidebarContext, plus
  // todos). `/ws/ui` entity frames keep this current without a per-event refetch.
  const { data: snapshot, isLoading: snapshotLoading } = useNormalizedTaskSnapshot(
    { projectId: projectId ?? "", taskId: taskId ?? "" },
    { enabled: isTaskView },
  );
  const heavySlices = useTaskHeavySlices({
    projectId: projectId ?? "",
    taskId: taskId ?? "",
    snapshot,
    slices: taskHasChildrenSlice(snapshot?.task.kind)
      ? SIDEBAR_PARENT_HEAVY_SLICES
      : SIDEBAR_HEAVY_SLICES,
  });
  const data = heavySlices.data;
  // The task's repository setup, through the same task-keyed projection the
  // setup view reads: the goal amendment and the SSH push follow its mode and
  // selected remote. Unknown until a current answer.
  const repository = useTaskRepositorySetup({
    projectId: projectId ?? "",
    taskId: taskId ?? "",
    cardVersion: snapshot?.task.version,
    enabled: isTaskView,
  });
  const repositorySetup = repository.current ? repository.data : undefined;
  const repositoryMode: RepositoryMode =
    repositorySetup === undefined ? "unknown" : repositorySetup.legacy ? "legacy" : "converted";
  const selectedRemote =
    repositoryMode === "converted" && repositorySetup
      ? (repositorySetup.remotes.find(({ id }) => id === repositorySetup.remoteId) ?? null)
      : null;
  const runtimeUsage = useRuntimeUsage(data?.runtime?.id, data?.runtime?.lastUsage);
  const readiness = useTaskDetailReadiness(projectId ?? "", taskId ?? "");
  const agentsLoading = snapshotLoading || heavySlices.slices.agent === undefined;
  const todoData = heavySlices.slices.todo?.todos;

  const { data: runtimeList } = trpc.runtime.listForProject.useQuery(
    { projectId: projectId ?? "" },
    { enabled: Boolean(projectId) },
  );
  // Project row for the goal amend-base placeholder (`defaultBranch`); the
  // snapshot's `project` slice only carries gitProvider/repoUrl.
  const { data: projectRow } = trpc.project.get.useQuery(
    { id: projectId ?? "" },
    { enabled: Boolean(projectId) },
  );
  const connectedRuntimes = useMemo(
    () => (runtimeList ?? []).filter((r) => r.socketConnected),
    [runtimeList],
  );
  const connectedRuntimeIds = useMemo(
    () => new Set(connectedRuntimes.map((r) => r.id)),
    [connectedRuntimes],
  );
  const isGoalTask = data?.task.kind === "goal";
  const isCollabTask = data?.task.kind === "collab";
  const { data: childWorkflowConfigs } = trpc.workflow.childConfigs.useQuery(
    { projectId: projectId ?? "" },
    { enabled: Boolean(projectId) && isGoalTask },
  );
  const collabChildProjects = useCollabChildProjects(
    projectId ?? "",
    Boolean(projectId) && isCollabTask,
  );
  const childWorkflowOptions = useMemo<ChildWorkflowOption[]>(
    () => childWorkflowConfigs ?? [],
    [childWorkflowConfigs],
  );
  const childWorkflowRuntime = useMemo(
    () =>
      data?.task.runtimeId
        ? runtimeList?.find((runtime) => runtime.id === data.task.runtimeId)
        : runtimeList?.[0],
    [runtimeList, data],
  );

  const roleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of data?.roles ?? []) {
      map.set(r.id, r.name);
    }
    return map;
  }, [data?.roles]);

  const navigateToTask = useTaskNavigate();

  // The plan drawer, the Result dialog and the findings drawer are all bodies
  // of `UncRefDrawer` now, so this sidebar opens them by pushing an entry and
  // holds no drawer state of its own. `?planId=` and `?result=1` push through
  // `UncLinkStack`, which owns both the dedup and the key removal.
  const openPlanDrawer = useCallback(
    (planId: string) => {
      if (!projectId || !taskId) return;
      uncLink?.open({ kind: "plan", taskId, planId }, { projectId });
    },
    [uncLink, projectId, taskId],
  );

  const [selectedArtifact, setSelectedArtifact] = useState<{
    id: string;
    type: ArtifactType;
    title: string;
    refData: ArtifactRefData;
  } | null>(null);
  // Viewable file artifacts (screenshot / html-snippet / file) open the shared,
  // responsive `ArtifactDialog` in-page — same viewer as the chat transcript.
  const [viewerArtifact, setViewerArtifact] = useState<ResolvedArtifact | null>(null);
  // Mounted from the first open on, so the viewer's chunk loads on demand and a
  // close still plays its exit animation.
  const [artifactViewerUsed, setArtifactViewerUsed] = useState(false);
  if (viewerArtifact !== null && !artifactViewerUsed) setArtifactViewerUsed(true);

  /** What the findings drawer opens on — a target from a row's summary, a pass
   *  from the plan drawer's chips or a Result's "View findings". Its body is
   *  fetched by the drawer itself. */
  const openFindings = useCallback(
    (selection: FindingsSelection) => {
      if (!projectId || !taskId) return;
      uncLink?.open({ kind: "validation", taskId, selection, findingRef: null }, { projectId });
    },
    [uncLink, projectId, taskId],
  );

  /** Tail disclosures for the two sections that grow without bound over a long
   *  task. Both default closed on every mount — a task you come back to opens
   *  showing its live agents and its newest commits, not everything it ever did. */
  const [agentsExpanded, setAgentsExpanded] = useState(false);
  const [commitsExpanded, setCommitsExpanded] = useState(false);
  const [todosExpanded, setTodosExpanded] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [restartDialogOpen, setRestartDialogOpen] = useState(false);
  /** Set for the whole Reopen sequence (clone, then archive). */
  const [reopenInFlight, setReopenInFlight] = useState(false);
  // The sidebar is not keyed by task: a dialog opened for one task must not
  // stay open over the next.
  const [dialogTaskId, setDialogTaskId] = useState(taskId);
  if (dialogTaskId !== taskId) {
    setDialogTaskId(taskId);
    setCancelDialogOpen(false);
    setRestartDialogOpen(false);
  }
  /**
   * "Push with SSH key…": open while set. The pasted key belongs to the task
   * and repository the dialog was opened for. Any close (Cancel, dismissal, a
   * push started) discards it, and so does leaving that scope: another task,
   * another selected remote or host. It is sealed only for that scope.
   */
  const [openedSshPush, setSshPush] = useState<{ scope: SshPushScope; key: string } | null>(null);
  // The repository the key would be sealed for, read from the current
  // projection: with remotes the task's selected remote, verified and not
  // held; without, the project's repository.
  const sshPushBinding = (): string | null =>
    repositoryMode === "converted"
      ? repository.current && !repository.isHeld()
        ? (selectedRemote?.webUrl ?? null)
        : null
      : repositoryMode === "legacy"
        ? (projectRow?.repoUrl ?? "")
        : null;
  // A known repository other than the scope's, or another task, ends the
  // dialog and its key. An unverified one keeps them, and Push waits.
  const sshPushKnownBinding =
    repositoryMode === "converted"
      ? (selectedRemote?.webUrl ?? null)
      : repositoryMode === "legacy"
        ? (projectRow?.repoUrl ?? "")
        : null;
  const sshPushLeft =
    openedSshPush !== null &&
    (openedSshPush.scope.projectId !== projectId ||
      openedSshPush.scope.taskId !== taskId ||
      (repositoryMode !== "unknown" &&
        (sshPushKnownBinding !== openedSshPush.scope.binding ||
          (selectedRemote?.id ?? null) !== openedSshPush.scope.remoteId)));
  if (sshPushLeft) setSshPush(null);
  const sshPush = sshPushLeft ? null : openedSshPush;
  const sealing = useRef<SshPushScope | null>(null);
  const closeSshPush = () => {
    sealing.current = null;
    setSshPush(null);
  };
  const sshCurrent = useRef<(() => boolean) | null>(null);
  useLayoutEffect(() => {
    const scope = sshPush?.scope;
    sshCurrent.current = () => {
      if (
        !scope ||
        sshPushBinding() !== scope.binding ||
        !repository.confirmed ||
        repository.isHeld()
      )
        return false;
      const cached = repository.readCached();
      return (
        !!cached &&
        (cached.legacy
          ? scope.remoteId === null
          : scope.remoteId !== null &&
            cached.remoteId === scope.remoteId &&
            cached.remotes.some((r) => r.id === scope.remoteId && r.webUrl === scope.binding))
      );
    };
    return () => {
      sshCurrent.current = null;
    };
  });
  useLayoutEffect(
    () => () => {
      sealing.current = null;
    },
    [sshPush?.scope],
  );

  const utils = trpc.useUtils();
  const settingsScope = { projectId: projectId ?? "", taskId: taskId ?? "" };
  const settings = useTaskSettingSources(settingsScope.projectId, settingsScope.taskId);
  const guardSettings = () => {
    if (!readiness.canEditSettings || !projectId || !taskId)
      throw new Error("Task settings are not ready");
  };
  const invalidateTaskMeta = () => {
    void utils.task.taskMetaSlice.invalidate(settingsScope, { refetchType: "none" });
  };
  const goalOverrides = useTaskWorkerOverrides({
    ...settingsScope,
    value: data?.task.workerAgentOverrides,
  });
  const goalChildOverrides = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(goalOverrides.value).filter(([key]) => isChildConfigKey(key)),
      ),
    [goalOverrides.value],
  );
  const persistGoalChildOverrides = (next: Record<string, AgentConfig>, role?: WorkerRoleEdit) => {
    if (!readiness.canEditSettings || !projectId || !taskId) return;
    goalOverrides.set(
      goalChildOverrides,
      next,
      () => {
        guardSettings();
        if ((settings.readSnapshot()?.kind ?? data?.task.kind) !== "goal")
          throw new Error("Child workflow settings need a goal task");
      },
      role,
      { kind: "goal", projectId, workflowIds: childWorkflowOptions.map((wf) => wf.id) },
    );
  };
  const persistCollabChildOverrides = (
    next: Record<string, AgentConfig>,
    role: WorkerRoleEdit | undefined,
    group: { projectId: string; workflowIds: readonly string[] },
  ) => {
    if (!readiness.canEditSettings || !projectId || !taskId) return;
    goalOverrides.set(
      goalChildOverrides,
      next,
      () => {
        guardSettings();
        if ((settings.readSnapshot()?.kind ?? data?.task.kind) !== "collab")
          throw new Error("Child workflow settings need a collab task");
      },
      role,
      { kind: "collab", ...group },
    );
  };
  const collabChildSelect = (
    group: { slug: string | undefined },
    control: {
      workflows: ChildWorkflowOption[];
      value: Record<string, AgentConfig>;
      onChange: (next: Record<string, AgentConfig>, role?: WorkerRoleEdit) => void;
    },
    triggerValue?: string,
  ) => (
    <ChildWorkflowsSelect
      disabled={!readiness.canEditSettings}
      hideLabel
      variant="sidebar"
      scopeLabel={group.slug}
      triggerTestId={
        group.slug
          ? `right-sidebar-child-workflows-trigger-${group.slug}`
          : "right-sidebar-child-workflows-trigger"
      }
      workflows={control.workflows}
      selectedRuntime={childWorkflowRuntime}
      value={control.value}
      onChange={control.onChange}
      asyncState={goalOverrides.asyncProps["data-async"]}
      roleState={goalOverrides.stateForRole}
      triggerValue={triggerValue}
      showChangedMark={Object.keys(control.value).length > 0}
    />
  );
  const setApproval = trpc.task.setRequirePlanApproval.useMutation({
    onSuccess: invalidateTaskMeta,
  });
  const approvalCtl = useAsyncControl({
    key: `approval:${settingsScope.taskId}`,
    value: data?.task.requirePlanApproval ?? false,
    ...settings.meta(() => settings.readMeta()?.requirePlanApproval),
    commit: async (requirePlanApproval) => {
      guardSettings();
      await setApproval.mutateAsync({ ...settingsScope, requirePlanApproval });
    },
  });
  const setRunDevServer = trpc.task.setRunDevServer.useMutation({ onSuccess: invalidateTaskMeta });
  const devServerCtl = useAsyncControl({
    key: `dev-server:${settingsScope.taskId}`,
    value: data?.task.runDevServer ?? false,
    ...settings.meta(() => settings.readMeta()?.runDevServer),
    commit: async (runDevServer) => {
      guardSettings();
      await setRunDevServer.mutateAsync({ ...settingsScope, runDevServer });
    },
  });
  const setValidationEffort = trpc.task.setValidationEffort.useMutation({
    onSuccess: invalidateTaskMeta,
  });
  const validationCtl = useAsyncControl<ValidationEffort>({
    key: `validation:${settingsScope.taskId}`,
    value: data?.task.validationEffort ?? "off",
    ...settings.meta(() => settings.readMeta()?.validationEffort),
    commit: async (effort) => {
      guardSettings();
      await setValidationEffort.mutateAsync({ ...settingsScope, effort });
    },
  });

  const agentCommandLabels = useTaskAgentCommandLabels(taskId);
  // Mounted for the start command's reconciliation only: the sidebar prints
  // no pending start, and Stop agent drops a start whose outcome is unknown.
  useTaskCommand(projectId ?? "", taskId ?? "", "agent", `start:${taskId ?? ""}`);
  const closeCommand = useTaskCommand(
    projectId ?? "",
    taskId ?? "",
    "result",
    `close-conversation:${taskId ?? ""}`,
  );
  // TaskRightSidebar keeps execution command reconciliation mounted across
  // drawer and dock transitions; the footer control only renders it.
  const executionCommand = useTaskCommand(
    projectId ?? "",
    taskId ?? "",
    "task",
    `execution:${taskId ?? ""}`,
  );

  // Retained abandon attempts, one per source task (see `sourceTaskKey`).
  const terminalAttemptsRef = useRef(new Map<string, SidebarTerminalActionAttempt>());
  const updateStatus = trpc.task.updateStatus.useMutation({
    onSuccess: (_archived, variables) => {
      terminalAttemptsRef.current.delete(sourceTaskKey(variables.projectId, variables.id));
      void utils.task.snapshot.invalidate({
        projectId: variables.projectId,
        taskId: variables.id,
      });
    },
    // Each initiating handler reports its own failure.
    onError: async (e, variables) => {
      // A server-shaped error proves the command did not win. Drop its identity
      // and wait for the fresh snapshot before re-enabling the mutation.
      const key = sourceTaskKey(variables.projectId, variables.id);
      const retained = sidebarTerminalActionAfterFailure(
        retainedAttemptFor(terminalAttemptsRef.current, key),
        e.data,
        e.shape,
      );
      if (retained === null) {
        terminalAttemptsRef.current.delete(key);
        await utils.task.snapshot.invalidate({
          projectId: variables.projectId,
          taskId: variables.id,
        });
      }
    },
  });

  /** The abandon attempt for the source `key`, reusing the identity retained
   * for exactly that source. */
  const terminalAction = (key: string) => {
    const action = renderedTaskAction(data?.taskState, "abandon");
    if (action === null) {
      throw new Error(
        `Task can't be archived: ${missingTaskActionReason(data?.taskState, "abandon")}`,
      );
    }
    const attempt = resolveSidebarTerminalActionAttempt(
      retainedAttemptFor(terminalAttemptsRef.current, key),
      action,
      () => crypto.randomUUID(),
    );
    terminalAttemptsRef.current.set(key, attempt);
    return attempt;
  };

  // The failed-task Archive is its own command with its own rendered action.
  // It is offered exactly while `errorArchivedAt` is null, so its presence is
  // what the footer renders on: once the marker lands the server stops
  // offering it and the button disappears along with Resume.
  const archiveFailureActionRef = useRef<TaskActionAttempt | null>(null);
  const archiveFailure = trpc.task.archiveFailure.useMutation({
    onSuccess: () => {
      archiveFailureActionRef.current = null;
    },
    onError: async (e) => {
      archiveFailureActionRef.current = sidebarTerminalActionAfterFailure(
        archiveFailureActionRef.current,
        e.data,
        e.shape,
      );
      if (archiveFailureActionRef.current === null) {
        await utils.task.snapshot.invalidate({
          projectId: projectId ?? "",
          taskId: taskId ?? "",
        });
      }
      toast.error(e.message);
    },
  });
  const offeredArchiveFailure = renderedTaskAction(data?.taskState, "archive_failure");

  // Retain the identity after an ambiguous/network failure. Retrying the same
  // UI action recovers the committed clone instead of creating another.
  // One clone identity per source task (see `sourceTaskKey`), shared by
  // Duplicate, Create new task and Reopen. It survives every error, including
  // server-shaped ones: the clone commits before the response is built, so only
  // a clone response proves the identity is spent. Callers delete it.
  const cloneCommandsRef = useRef(new Map<string, string>());
  const noteCreatedTaskSeen = useNoteTaskSeen();
  const duplicate = trpc.task.duplicate.useMutation();

  const gitPush = trpc.task.gitPush.useMutation({
    onSuccess: () => {
      toast.success("Push started. The result appears in task chat.");
      void utils.task.snapshot.invalidate({
        projectId: projectId ?? "",
        taskId: taskId ?? "",
      });
    },
    onError: (e) => toast.error(e.message),
  });

  // Fetch touches no agent: it refreshes `origin/*` in the shared bare clone,
  // and the runtime's own 2s branch-status tick republishes the ahead/behind
  // counts from the new refs. The snapshot invalidation is for the rest of the
  // GIT section, which reads from the control plane.
  const gitFetch = trpc.task.gitFetch.useMutation({
    onSuccess: () => {
      toast.success("Fetched origin");
      void utils.task.snapshot.invalidate({
        projectId: projectId ?? "",
        taskId: taskId ?? "",
      });
    },
    onError: (e) => toast.error(e.message),
  });

  const gitRebase = trpc.task.gitRebase.useMutation({
    onSuccess: (result) => {
      toast.success(`Rebase requested — coordinator will rebase onto origin/${result.baseBranch}`);
    },
    onError: (e) => toast.error(e.message),
  });

  const gitMerge = trpc.task.gitMerge.useMutation({
    onSuccess: (result) => {
      toast.success(`Merge requested — coordinator will merge origin/${result.baseBranch}`);
    },
    onError: (e) => toast.error(e.message),
  });

  const gitPushSsh = trpc.task.gitPushWithSshKey.useMutation({
    onSuccess: () => {
      toast.success("SSH push started. The result appears in task chat.");
      setSshPush(null);
      void utils.task.snapshot.invalidate({
        projectId: projectId ?? "",
        taskId: taskId ?? "",
      });
    },
    onError: (e) => toast.error(`Push failed: ${e.message}`),
  });

  /** One in-flight git action at a time: they all act on the same worktree and
   *  the same bare clone. */
  const gitBusy =
    gitFetch.isPending ||
    gitRebase.isPending ||
    gitMerge.isPending ||
    gitPush.isPending ||
    gitPushSsh.isPending;

  const agents = useMemo(() => sortSidebarAgents(data?.agents ?? []), [data?.agents]);

  // Head renders always; the tail renders under the disclosure row. A task that
  // forked a dozen workers should still open on its coordinator and whatever is
  // running. One element, rendered from either of two positions in the list —
  // between head and tail when open, after the head when closed — so it never
  // moves relative to the rows above it.
  const headAgents = agents.slice(0, SIDEBAR_SECTION_HEAD);
  const agentsMoreRow = (
    <SectionMoreRow
      testId="sidebar-agents-more"
      noun="more"
      hiddenCount={agents.length - SIDEBAR_SECTION_HEAD}
      open={agentsExpanded}
      onToggle={() => {
        setAgentsExpanded((v) => !v);
      }}
    />
  );

  // Count agents per role so forks (which share their source's roleId) can be
  // told apart: when a role has more than one instance, show each agent's
  // unique wireName instead of the shared role name.
  const roleAgentCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of agents) counts.set(a.roleId, (counts.get(a.roleId) ?? 0) + 1);
    return counts;
  }, [agents]);

  // Worktree changes are per-agent. Default to the coordinator's worktree;
  // when the user filters the chat to a specific agent, follow that filter
  // so the sidebar matches what they're focused on.
  const coordinatorAgentId = useMemo(() => {
    return agents.find((a) => a.wireName === "coordinator")?.id ?? null;
  }, [agents]);
  // null when neither a chat-filtered agent nor a coordinator is resolved —
  // we'd rather hide the panel than render the (semantically wrong) latest
  // event from any agent.
  const worktreeAgentId = filterAgentId ?? coordinatorAgentId;
  const worktreeChanges = useMemo(
    () =>
      worktreeAgentId == null ? null : latestWorktreeChangedFromUiEvents(events, worktreeAgentId),
    [events, worktreeAgentId],
  );
  // The Git title's Task review reads the coordinator alone, whatever the chat filters.
  const coordinatorChanges = useMemo(
    () =>
      coordinatorAgentId == null
        ? null
        : latestWorktreeChangedFromUiEvents(events, coordinatorAgentId),
    [events, coordinatorAgentId],
  );
  /**
   * Open the review surface on this worktree, optionally on one file.
   *
   * The diff itself comes from the runtime, NOT from the event snapshot the
   * list above is drawn from: the snapshot is size-capped and cannot expand
   * context or carry a line comment. The two can disagree — after the runtime
   * disconnects the list still shows the last snapshot while the drawer has
   * nothing to read — and `emptyLabel` in the review surface says exactly that.
   */
  const openWorktreeDiff = useCallback(
    (path?: string) => {
      if (!diffDrawerCtx || !projectId || !taskId || worktreeAgentId == null) return;
      // `branchName` is NOT NULL and defaults to "", which means "no branch" —
      // the header prints nothing rather than an empty link.
      const branch = agents.find((a) => a.id === worktreeAgentId)?.branchName;
      diffDrawerCtx.openScope({
        projectId,
        taskId,
        scope: "uncommitted",
        agentId: worktreeAgentId,
        ...(branch ? { branch } : {}),
        ...(path ? { path } : {}),
      });
    },
    [agents, diffDrawerCtx, projectId, taskId, worktreeAgentId],
  );

  const tokenUsageMap = useMemo(() => {
    const map = new Map<
      number,
      {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        total: number;
      }
    >();
    for (const row of data?.tokenUsage ?? []) {
      if (row.agentId == null) continue;
      const total = row.inputTokens + row.outputTokens;
      map.set(row.agentId, { ...row, total });
    }
    return map;
  }, [data?.tokenUsage]);

  const taskTokenTotal = useMemo(() => {
    let input = 0,
      output = 0,
      cacheRead = 0,
      cacheWrite = 0;
    for (const row of data?.tokenUsage ?? []) {
      input += row.inputTokens;
      output += row.outputTokens;
      cacheRead += row.cacheReadTokens;
      cacheWrite += row.cacheWriteTokens;
    }
    return { input, output, cacheRead, cacheWrite, total: input + output };
  }, [data?.tokenUsage]);

  const contextLengthMap = useMemo(() => {
    const map = new Map<number, { tokensUsed: number; tokensMax: number; compactions: number }>();
    for (const row of data?.contextLength ?? []) {
      map.set(row.agentId, row);
    }
    return map;
  }, [data?.contextLength]);

  const subagentUsageMap = useMemo(() => {
    const map = new Map<
      number,
      {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        runs: number;
      }
    >();
    for (const row of data?.subagentUsage ?? []) {
      map.set(row.agentId, {
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        runs: row.runs,
      });
    }
    return map;
  }, [data?.subagentUsage]);

  const taskSubagentTotal = useMemo(() => {
    let inputTokens = 0,
      outputTokens = 0,
      cacheReadTokens = 0,
      cacheWriteTokens = 0,
      runs = 0;
    for (const row of data?.subagentUsage ?? []) {
      inputTokens += row.inputTokens;
      outputTokens += row.outputTokens;
      cacheReadTokens += row.cacheReadTokens;
      cacheWriteTokens += row.cacheWriteTokens;
      runs += row.runs;
    }
    return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, runs };
  }, [data?.subagentUsage]);

  // Total execution (running) time across all agents in the task, summing each
  // agent's live value (accumulated runningMs + any open running interval). A
  // goal's own agents are only the goalie and whatever it spawns to steer — the
  // work runs on the child tasks — so `goalChildExecution` folds every child
  // agent's time in on top (zero for a non-goal task), its open intervals kept
  // separate so they keep ticking here the same way the local ones do.
  const taskExecutionMs = useMemo(() => {
    let total = 0;
    for (const a of data?.agents ?? []) {
      total += liveExecutionMs(a.runningMs, a.runningSince);
    }
    const children = data?.goalChildExecution;
    if (children) {
      total += children.runningMs;
      for (const since of children.openSince) total += liveExecutionMs(0, since);
    }
    return total;
  }, [data?.agents, data?.goalChildExecution]);

  const isAvailable = isTaskRightSidebarAvailable(isTaskView, snapshot, data);

  useEffect(() => {
    setAvailable(isAvailable);
  }, [isAvailable, setAvailable]);

  if (!isAvailable) {
    return null;
  }

  // A FIRST-load card, gated on there being nothing to show. TanStack keeps a
  // query's data through a failed BACKGROUND refetch and `useTaskHeavySlices`
  // retains the last coherent materialization across an invalidation, so
  // `error` is set plenty of times while this rail is complete and usable —
  // replacing it then swaps live agent rows and action buttons for a card, mid
  // click, over a blip the next refetch heals. Same rule as the chat's gate in
  // `task-chat-view.tsx`.
  if (heavySlices.error && data == null) {
    return (
      <RightSidebarShell ariaLabel="Task details">
        <div className="flex flex-col items-center gap-3 px-4 py-8 text-center">
          <p className="text-xs text-danger">Task details could not be loaded.</p>
          <Button size="sm" variant="outline" onClick={() => void heavySlices.refetch()}>
            <RotateCcw className="size-3.5" /> Retry
          </Button>
        </div>
      </RightSidebarShell>
    );
  }

  const sidebarResult = data?.winningAcceptedResult ?? data?.currentResult ?? null;
  const closeAction = renderedTaskAction(data?.taskState, "close_conversation");
  // Goal mode: a lean right panel for a goal task (progress + child list +
  // single PR/CI + amend base + archive; no Plan/Todos/Changes). Non-goal
  // tasks render every section exactly as before (`!isGoal` guards below).
  const isGoal = data?.task.kind === "goal";
  const artifactList = data?.artifacts ?? [];
  // `plans` arrives newest-first (`resolvePlanSummaries`).
  const planList = data?.plans ?? [];
  // Plain derivations, not memos: this sits below an early return, so a hook
  // here would be a conditional hook — and each is an O(n) pass over a list
  // that is a handful of rows long.
  //
  // Each row speaks about the CURRENT target only — the plan revision awaiting
  // a decision (else the newest), the Result attempt under review — and says
  // what is open on it and what is still to run. History is a click away: the
  // transcript's plan rows and the plan drawer's pass chips.
  const validationRows = data?.validations ?? [];
  const currentPlan = data?.pendingPlan ?? planList[0] ?? null;
  const planPasses = currentPlan
    ? validationRows.filter((v) => v.kind === "plan" && v.planId === currentPlan.id)
    : [];
  const resultOutlook = data?.validationOutlook.result ?? null;
  const newestResultPass = validationRows.find((v) => v.kind === "result") ?? null;
  const resultAttemptId =
    resultOutlook?.target.kind === "result"
      ? resultOutlook.target.attemptId
      : (newestResultPass?.attemptId ?? null);
  const resultPasses = validationRows.filter(
    (v) => v.kind === "result" && v.attemptId === resultAttemptId,
  );
  const inFlight = (passes: typeof validationRows) =>
    passes.some((v) => v.status === "queued" || v.status === "running");
  const planSummary = currentPlan
    ? validationRowSummary({
        findings: planPasses.flatMap((v) => v.findings),
        running: inFlight(planPasses),
        completed: planPasses.some((v) => v.status === "completed"),
        outlook: data?.validationOutlook.plan ?? null,
        approvalStatus: currentPlan.approvalStatus,
      })
    : null;
  // The Code review row exists once a pass ran, or once the outlook says one
  // will — a task whose plan was just approved shows what is coming.
  const codeReviewSummary =
    newestResultPass !== null || (resultOutlook?.toGo ?? 0) > 0
      ? validationRowSummary({
          findings: resultPasses.flatMap((v) => v.findings),
          running: inFlight(resultPasses),
          completed: resultPasses.some((v) => v.status === "completed"),
          outlook: resultOutlook,
        })
      : null;
  const openDecisions = (passes: typeof validationRows) =>
    passes
      .flatMap((v) => v.findings)
      .filter((finding) => finding.status === "open" && findingNeedsDecision(findingState(finding)))
      .length;
  const sidebarResultAttempt =
    sidebarResult?.attempts.find((attempt) => attempt.id === sidebarResult.currentAttemptId) ??
    null;
  // One row for the Result and the code review that runs on it: the review is
  // how an attempt gets from submitted to decided, not a second deliverable.
  const resultMark = resultRowMark({
    attempt: sidebarResultAttempt,
    decisions: openDecisions(resultPasses),
    reviewExpected: codeReviewSummary !== null,
  });
  const planMark = currentPlan
    ? planRowMark({
        approvalStatus: currentPlan.approvalStatus,
        decisions: openDecisions(planPasses),
        running: planPasses.some((v) => v.status === "running"),
        queued: planPasses.some((v) => v.status === "queued"),
        awaitingApproval: data?.taskState.planGate === "awaiting_user",
      })
    : null;
  const projectGit = projectRow;
  const hasCodeRepo = data
    ? showGitControls({
        deliveryCode: data.task.deliveryCode,
        repoUrl: projectGit?.repoUrl ?? null,
      })
    : false;
  const filteredArtifacts =
    filterAgentId != null
      ? artifactList.filter(
          (a) => a.agentId === filterAgentId || a.refData.handoff_direction === "source",
        )
      : artifactList;
  // A saved selection identifies the row, not its continuing authorization.
  const currentSelectedArtifact =
    selectedArtifact && typeof selectedArtifact.refData.handoff_id === "string"
      ? (artifactList.find((artifact) => artifact.id === selectedArtifact.id) ?? {
          ...selectedArtifact,
          title: "Development task unavailable",
          refData: { handoff_id: selectedArtifact.refData.handoff_id },
        })
      : selectedArtifact;
  const visibleArtifacts = visibleSidebarArtifacts(filteredArtifacts);

  const partitioned = partitionArtifacts(visibleArtifacts);
  const gitSection = taskSidebarGitSection({ hasCodeRepo, git: partitioned.git });
  // A collab task's own children are listed in its Children section; their
  // creation artifacts would repeat them in the Task section.
  const listedChildIds = new Set(
    data?.task.kind === "collab" ? data.taskChildren.map((child) => child.id) : [],
  );
  const childTaskArtifacts = partitioned.childTasks.filter((a) => {
    const target = childTaskArtifactTargetId(a.refData);
    return target === null || !listedChildIds.has(target);
  });
  // Newest commit first. `partitionArtifacts` keeps the chronological order the
  // commit history reads in; this section is read from the latest work back.
  const commitsNewestFirst = [...partitioned.git.commits].reverse();
  // The Git title's Task review counts the task's commits unfiltered, like
  // `coordinatorChanges`: the chat filter only narrows what the rows show.
  const taskHasCommits =
    partitionArtifacts(visibleSidebarArtifacts(artifactList)).git.commits.length > 0;
  const headCommits = commitsNewestFirst.slice(0, SIDEBAR_SECTION_HEAD);
  const tailCommits = commitsNewestFirst.slice(SIDEBAR_SECTION_HEAD);
  const filteredTodos = (todoData ?? [])
    .filter((t) => !(t.kind === "question" && t.targetType === "user"))
    .filter((t) => {
      if (filterAgentId == null) return true;
      return t.targetAgentId === filterAgentId || t.createdByAgentId === filterAgentId;
    });
  // Open work stays visible; finished todos are the history half. Each keeps its
  // `seq` order — the split is what carries the meaning, not a re-sort.
  const openTodos = filteredTodos.filter((t) => !t.completed);
  const doneTodos = filteredTodos.filter((t) => t.completed);
  const renderTodoRow = (t: (typeof filteredTodos)[number]) => (
    <TodoSidebarRow
      key={t.seq}
      todo={t}
      onOpen={() => {
        uncLink?.open({ kind: "todo", taskId: taskId ?? "", seq: t.seq }, { projectId });
      }}
    />
  );
  // Plans should also respect the agent filter (the plan list returned by
  // sidebarContext doesn't currently carry agentId, so we keep all plans
  // when filtering — this matches the historical behavior).

  const hasAliveAgents = agents.some((a) => isLiveAgentProcess(a, connectedRuntimeIds));

  const isTerminal = data?.taskState.phase === "closed";

  // The request carries the rendered action owner but no projection version.
  // The server admits it against the current semantic action set. Stopping the
  // agents remains server-owned through durable cleanup effects.
  const handleCancel = async () => {
    if (!readiness.actionsConfirmed) return;
    if (!projectId || !taskId) return;
    try {
      const archived = await updateStatus.mutateAsync({
        projectId,
        id: taskId,
        ...terminalAction(sourceTaskKey(projectId, taskId)),
      });
      void utils.task.list.invalidate({ projectId });
      toast.success(archived.outcome === "success" ? "Task completed" : "Task archived");
      setCancelDialogOpen(false);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const archiveOptions = archiveDialogOptions({
    abandon: renderedTaskAction(data?.taskState, "abandon") !== null,
    close: closeAction !== null,
    hasAliveAgents,
    hasExternalThreads: data?.hasExternalThreads ?? false,
  });
  const archivePending = closeCommand.pending || updateStatus.isPending;
  // Close completes the task on its latest accepted Result through the
  // retained `closeConversation` command.
  const handleClose = () => {
    if (!readiness.actionsConfirmed || closeCommand.pending) return;
    if (!projectId || !taskId || closeAction === null) return;
    void closeCommand.enqueue(
      "closeConversation",
      { projectId, taskId, action: closeAction },
      "Closing task…",
    );
    setCancelDialogOpen(false);
  };

  const duplicateTask = async () => {
    if (!projectId || !data?.task) return;
    if (!data.task.brief && !data.task.content) {
      toast.error("Cannot duplicate a task that hasn't been set up yet");
      return;
    }
    const key = sourceTaskKey(projectId, data.task.id);
    const newTask = await duplicate.mutateAsync({
      projectId,
      sourceTaskId: data.task.id,
      commandId: cloneCommandId(key),
    });
    cloneCommandsRef.current.delete(key);
    void utils.task.list.invalidate({ projectId });
    noteCreatedTaskSeen(projectId, newTask);
    if (accountSlug && projectSlug) {
      navigateToTask(taskPath(accountSlug, projectSlug, newTask.number));
    }
    return newTask;
  };

  const cloneCommandId = (key: string) => {
    const retained = retainedAttemptFor(cloneCommandsRef.current, key);
    if (retained !== null) return retained;
    const fresh = crypto.randomUUID();
    cloneCommandsRef.current.set(key, fresh);
    return fresh;
  };

  const handleRestart = async () => {
    if (!readiness.canEditSettings) return;
    if (!projectId || !data?.task) return;
    // A terminal or still-unconfirmed archive may have landed, so the copy
    // doesn't claim the source is unchanged.
    const archiveMayHaveLanded =
      isTerminal || terminalAttemptsRef.current.has(sourceTaskKey(projectId, data.task.id));
    try {
      await duplicateTask();
      toast.success(
        archiveMayHaveLanded
          ? "New task created"
          : "New task created; the source was left unchanged",
      );
      setRestartDialogOpen(false);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const reopenOffered =
    !isTerminal &&
    readiness.canEditSettings &&
    readiness.actionsConfirmed &&
    renderedTaskAction(data?.taskState, "abandon") !== null;

  // Reopen as new task: clone first, so a source the clone refuses is never
  // touched, then archive. Both identities are retained per source until the
  // whole sequence succeeds, so a retry recovers the same clone and replays the
  // same archive. They live in this mounted sidebar, like Duplicate's and
  // Archive's: a reload mid-Reopen starts over.
  const handleReopen = async () => {
    if (!reopenOffered || reopenInFlight) return;
    if (!projectId || !taskId || !data?.task) return;
    if (!data.task.brief && !data.task.content) {
      toast.error("Cannot duplicate a task that hasn't been set up yet");
      return;
    }
    const sourceTaskId = taskId;
    const key = sourceTaskKey(projectId, sourceTaskId);
    const sourcePage = window.location.pathname;
    setReopenInFlight(true);
    try {
      let newTask: Awaited<ReturnType<typeof duplicate.mutateAsync>>;
      try {
        newTask = await duplicate.mutateAsync({
          projectId,
          sourceTaskId,
          commandId: cloneCommandId(key),
        });
      } catch (e) {
        toast.error("The new task wasn't confirmed", { description: (e as Error).message });
        return;
      }
      noteCreatedTaskSeen(projectId, newTask);
      const attempt = terminalAction(key);
      try {
        await updateStatus.mutateAsync({ projectId, id: sourceTaskId, ...attempt });
      } catch (e) {
        // Even a server-shaped error can follow a committed archive; the
        // abandon owner is fixed, so replaying this identity is safe.
        terminalAttemptsRef.current.set(key, attempt);
        toast.error("New task created, but this task's archive wasn't confirmed", {
          description: (e as Error).message,
        });
        return;
      }
      cloneCommandsRef.current.delete(key);
      void utils.task.list.invalidate({ projectId });
      toast.success("Task reopened as new; the source was archived");
      setRestartDialogOpen(false);
      // A navigation made while Reopen ran wins.
      if (accountSlug && projectSlug && window.location.pathname === sourcePage) {
        navigateToTask(taskPath(accountSlug, projectSlug, newTask.number));
      }
    } finally {
      setReopenInFlight(false);
    }
  };

  const duplicateOptions = duplicateDialogOptions({ reopen: reopenOffered, hasAliveAgents });

  const handleDuplicate = async () => {
    if (!readiness.canEditSettings) return;
    if (!projectId || !data?.task) return;
    try {
      await duplicateTask();
      toast.success("Task duplicated");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  // Archiving a failure is terminal: it stamps `errorArchivedAt`, retires the
  // task's agents and reclaims its worktrees. There is no undo, and duplicating
  // the task is the way to carry on from it.
  const handleArchive = async () => {
    if (!readiness.actionsConfirmed) return;
    if (!projectId || !taskId) return;
    if (offeredArchiveFailure === null) {
      toast.error(
        `Task can't be archived: ${missingTaskActionReason(data?.taskState, "archive_failure")}`,
      );
      return;
    }
    archiveFailureActionRef.current = resolveTaskActionAttempt(
      archiveFailureActionRef.current,
      offeredArchiveFailure,
      () => crypto.randomUUID(),
    );
    try {
      await archiveFailure.mutateAsync({
        projectId,
        id: taskId,
        ...archiveFailureActionRef.current,
      });
      void utils.task.list.invalidate({ projectId });
      toast.success("Task archived");
    } catch {
      // errors handled by onError callbacks
    }
  };

  // A slot still loading holds a row-shaped placeholder where its row lands.
  const rowSkeleton = (testId: string) => (
    <SkeletonRows data-testid={testId} widths={[48]} lead="square" rowClassName="h-[26px]" />
  );
  const planRow =
    heavySlices.slices.plan === undefined
      ? rowSkeleton("sidebar-plan-row-skeleton")
      : goalPlanRowPolicy({ planId: currentPlan?.id ?? null }) &&
        currentPlan &&
        planSummary &&
        planMark && (
          <SidebarTargetRow
            icon={<ClipboardList className={sidebarRowIcon} />}
            label="Plan"
            labelTestId="sidebar-plan-open-latest"
            rowTestId="sidebar-plan-row"
            onOpenTarget={() => {
              const latest = planList[0]?.id;
              if (latest) openPlanDrawer(latest);
            }}
            targetMark={planMark}
            hollow
            summary={planSummary}
            dotTestId="sidebar-plan-findings"
            onOpenFindings={() => {
              openFindings({ kind: "plan", planId: currentPlan.id });
            }}
          />
        );
  const resultRow =
    heavySlices.slices.result === undefined ? (
      rowSkeleton("sidebar-result-row-skeleton")
    ) : data && isManagerKind(data.task) && !sidebarResult ? null : (
      <SidebarResultRow
        resultId={sidebarResult?.id ?? null}
        targetMark={resultMark}
        summary={codeReviewSummary}
        onOpenResult={
          projectId && taskId
            ? (resultId) => {
                uncLink?.open(
                  { kind: "result", taskId, resultId, attemptId: null, itemRef: null },
                  { projectId },
                );
              }
            : undefined
        }
        onOpenFindings={() => {
          openFindings({ kind: "result", attemptId: resultAttemptId });
        }}
      />
    );

  // Sections only. The scroller, `.rside-body`, the drawer/docked branches and
  // the resize handle all live in `RightSidebarShell`, which the document
  // variant fills the same way.
  const rightSidebarSections = (
    <>
      {/* Workflow + Runtime */}
      <SidebarWorkflowRuntimeSection
        data={data}
        workflowReady={heavySlices.slices.taskMeta !== undefined}
        runtimeReady={heavySlices.slices.runtime !== undefined}
        runtimeUsage={runtimeUsage}
        goalWorkflowSelect={
          isGoal && childWorkflowOptions.length > 0
            ? (triggerValue) => (
                <ChildWorkflowsSelect
                  disabled={!readiness.canEditSettings}
                  hideLabel
                  variant="sidebar"
                  triggerTestId="right-sidebar-child-workflows-trigger"
                  workflows={childWorkflowOptions}
                  selectedRuntime={childWorkflowRuntime}
                  value={goalChildOverrides}
                  onChange={persistGoalChildOverrides}
                  asyncState={goalOverrides.asyncProps["data-async"]}
                  roleState={goalOverrides.stateForRole}
                  triggerValue={triggerValue}
                  showChangedMark={Object.keys(goalChildOverrides).length > 0}
                />
              )
            : isCollabTask
              ? (triggerValue) => (
                  <CollabChildWorkflowGroup
                    groupProjectId={projectId ?? ""}
                    value={goalChildOverrides}
                    onChange={persistCollabChildOverrides}
                    fallback={<p className="truncate font-mono text-12 text-t1">{triggerValue}</p>}
                    render={(control) =>
                      collabChildSelect({ slug: undefined }, control, triggerValue)
                    }
                  />
                )
              : null
        }
        linkedChildWorkflowRows={
          isCollabTask
            ? collabChildProjects
                .filter((group) => group.slug !== undefined)
                .map((group) => (
                  <CollabChildWorkflowGroup
                    key={group.projectId}
                    groupProjectId={group.projectId}
                    value={goalChildOverrides}
                    onChange={persistCollabChildOverrides}
                    render={(control) => collabChildSelect(group, control)}
                    row={(content) => (
                      // The slug truncates first so the select stays usable.
                      <div
                        className="flex h-[26px] min-w-0 items-center gap-1.5"
                        data-testid={`right-sidebar-child-workflows-group-${group.slug ?? ""}`}
                      >
                        <span className="sect min-w-0 max-w-[40%] truncate" title={group.slug}>
                          {group.slug}
                        </span>
                        <span className="sect shrink-0" aria-hidden="true">
                          ·
                        </span>
                        <div className="min-w-0 truncate">{content}</div>
                      </div>
                    )}
                  />
                ))
            : null
        }
      />

      {/* Goal mode: progress + child list + amend base. `isGoal` narrows
                  `data`/`data.task` non-null (aliased type guard), so no `?.`. */}
      {isGoal && (
        <GoalModeSections
          projectId={projectId ?? ""}
          taskId={taskId ?? ""}
          progressPct={data.task.progressPct}
          progressNote={data.task.progressNote}
          baseBranch={data.task.baseBranch}
          defaultBranch={projectRow?.defaultBranch}
          mode={repositoryMode}
          remoteDefault={selectedRemote?.defaultBranch ?? null}
          repository={repository}
          hasRepo={repositoryMode === "converted" ? selectedRemote !== null : hasCodeRepo}
          goalChildren={data.taskChildren}
          childrenLoading={heavySlices.slices.taskChildren === undefined}
          planRow={planRow}
          resultRow={resultRow}
        />
      )}

      {/* Task */}
      {!isGoal && data?.task && (
        <section>
          {/* The heading IS the task: it opens the detail drawer, and
                      carries both the status and the task's settings. The row
                      that used to do the first sat under a label reading "TASK"
                      and repeated the title of the page you are already on; the
                      row that used to do the second is now this cluster. */}
          <div className="mb-1.5 flex items-center gap-1.5">
            {/* The heading carries the WHOLE composite state as tooltip
                      rows. In a 240px pane the badge pills wrapped to three
                      lines and the revision reference to three more, pushing
                      the agent list below the fold — so the section keeps only
                      the dot and everything else is one hover away. */}
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-testid="task-section-heading"
                    onClick={() => {
                      setSelectedArtifact({
                        id: `current-task:${data.task.id}`,
                        type: "task",
                        title: data.task.title,
                        refData: { child_task_id: data.task.id },
                      });
                    }}
                    className="sect min-w-0 cursor-pointer truncate text-left transition-colors hover:text-[var(--t1)]"
                  />
                }
              >
                Task #{data.task.number}
              </TooltipTrigger>
              <TooltipContent side="left" align="start">
                <TaskStateDetailRows state={data.taskState} facts={data.task} />
              </TooltipContent>
            </Tooltip>
            <TaskSettingsControls
              isManager={isManagerKind(data.task)}
              startsDirect={data.task.startMode === "direct"}
              disabled={!readiness.canEditSettings}
              requirePlanApproval={approvalCtl.value}
              approvalState={approvalCtl.state}
              onApprovalChange={(value) => void approvalCtl.set(value)}
              runDevServer={devServerCtl.value}
              devServerState={devServerCtl.state}
              onRunDevServerChange={(value) => void devServerCtl.set(value)}
              validationEffort={
                taskSupportsValidation(data.task) &&
                (hasCodeRepo || data.task.deliveryCode === "not_required") &&
                !isParkedConversation({ state: data.taskState }) &&
                data.hasValidator
                  ? validationCtl.value
                  : null
              }
              onValidationEffortChange={(value) => void validationCtl.set(value)}
              validationState={validationCtl.state}
              hasCodeRepo={hasCodeRepo}
            />
          </div>
          {/* The phase word, the badges and the revision all read out of the
                    heading's tooltip above; the rows below carry the state. */}
          <div className="flex flex-col gap-0.5">
            {/* The label opens the CURRENT plan — the one a click on this
                      row has always meant. The dot opens that plan's findings. */}
            {planRow}
            {resultRow}
            <SidebarSubtaskArtifactRows
              projectId={projectId ?? ""}
              artifacts={childTaskArtifacts}
              onSelect={setSelectedArtifact}
              gitProvider={projectGit?.gitProvider ?? null}
              repoUrl={projectGit?.repoUrl ?? null}
            />
          </div>
        </section>
      )}

      {data?.task.kind === "collab" && (
        <>
          <SidebarTaskProgress
            kind="collab"
            progressPct={data.task.progressPct}
            progressNote={data.task.progressNote}
          />
          <CollabChildrenSection
            projectId={projectId ?? ""}
            accountSlug={accountSlug}
            routeProjectSlug={projectSlug}
            taskChildren={data.taskChildren}
            childProjects={data.taskChildProjects}
            loading={heavySlices.slices.taskChildren === undefined}
          />
        </>
      )}

      {/* Agents — omitted entirely once loaded and empty, like Todos. */}
      {(agentsLoading || agents.length > 0) && (
        <section>
          <div className="flex items-center justify-between">
            <SidebarAgentsHeading
              agents={agents}
              usageTotal={taskTokenTotal.total}
              inputTokens={taskTokenTotal.input}
              outputTokens={taskTokenTotal.output}
              cacheReadTokens={taskTokenTotal.cacheRead}
              cacheWriteTokens={taskTokenTotal.cacheWrite}
              subagentUsage={taskSubagentTotal.runs > 0 ? taskSubagentTotal : undefined}
              executionMs={taskExecutionMs}
            />
            {projectId && taskId && (
              <SidebarAddColleague
                projectId={projectId}
                taskId={taskId}
                agentCount={agents.length}
                phase={data?.taskState.phase}
              />
            )}
          </div>
          {agentsLoading ? (
            // Agent rows wait for their own slice.
            <SkeletonRows
              widths={[64, 52]}
              lead="dot"
              rowClassName="h-7"
              data-testid="right-sidebar-task-loading"
            />
          ) : (
            <TooltipProvider>
              <div className="flex flex-col gap-0.5">
                {/* The disclosure sits BETWEEN head and tail, not after
                          both: expanding must add rows below it, so the row you
                          just clicked stays exactly where your pointer is. */}
                {(agentsExpanded ? agents : headAgents).map((a, index) => {
                  const selected = filterAgentId === a.id;
                  const usage = tokenUsageMap.get(a.id);
                  const subUsage = subagentUsageMap.get(a.id);
                  const executionMs = liveExecutionMs(a.runningMs, a.runningSince);
                  const resourceUsage = shownResourceUsage(a);
                  const executionPaused = a.executionPaused;
                  const commandLabel = executionPaused
                    ? undefined
                    : agentCommandLabels.get(`agent:${String(a.id)}`);
                  const displayState = agentDisplayState(a, runtimeList);
                  const preview = agentPreviewControls(a, connectedRuntimeIds);
                  const stateLabel = commandLabel ?? agentStateLabel(displayState);
                  return (
                    <Fragment key={a.id}>
                      {index === SIDEBAR_SECTION_HEAD && agentsMoreRow}
                      <div
                        className="group/agent-row flex items-center gap-2"
                        data-testid={`sidebar-agent-row-${String(a.id)}`}
                      >
                        {/* The state dot lives INSIDE the chip (reference
                                mock). `unknown` agents simply omit it — no
                                spacer needed, because nothing to the left of
                                the chip has to stay aligned. */}
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                role="button"
                                tabIndex={0}
                                onClick={() => {
                                  setFilterAgentId(selected ? null : a.id);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    setFilterAgentId(selected ? null : a.id);
                                  }
                                }}
                                className={cn("agent-chip font-mono", selected && "sel")}
                              />
                            }
                          >
                            {/* An agent with no process — never started,
                                      cleanly exited, or dropped with the
                                      runtime socket — resolves to the `none`
                                      mark, which still holds its 8px so every
                                      chip's label starts at the same offset. */}
                            {/* A pending command names the dot instead of
                                      its state; the chip prints no text for
                                      it. */}
                            <StatusMarkDot mark={agentStateMark(displayState)} label={stateLabel} />
                            <span className="truncate">
                              {(roleAgentCount.get(a.roleId) ?? 0) > 1
                                ? a.wireName
                                : (roleMap.get(a.roleId) ?? a.wireName)}
                            </span>
                          </TooltipTrigger>
                          {/* State moved into this tooltip — the dot no
                                  longer has one of its own now that it is
                                  nested inside the trigger, so it is repeated
                                  here as the label's own marker. Styled exactly
                                  like `TokenUsageTooltip`'s `type · model` line
                                  (mono 11, dimmed) so the two read as one header
                                  block instead of a sans line sitting on top of
                                  a mono panel. */}
                          <TooltipContent side="left">
                            <div className="flex flex-col gap-1">
                              {!executionPaused && a.slotWait && (
                                <AgentSlotWaitTooltip slotWait={a.slotWait} />
                              )}
                              <span className="flex items-center gap-1.5 font-mono text-11 leading-tight">
                                {/* Same mark as the chip — the word beside
                                        it already names the state, so the dot
                                        here is only the label's marker. */}
                                <StatusMarkDot mark={agentStateMark(displayState)} />
                                <span className="opacity-60">{stateLabel}</span>
                              </span>
                              {/* The chip and the label above say only
                                        "Error". The cause lives in the row's
                                        error columns, so without this block an
                                        agent fenced by a repository change looks
                                        identical to one the provider rate
                                        limited, with no hint of either remedy.
                                        Wraps rather than truncates: this copy is
                                        a sentence, and a clipped instruction is
                                        worse than none. */}
                              {(() => {
                                const err = agentErrorTooltip(a);
                                if (!err) return null;
                                return (
                                  <>
                                    <span className="max-w-64 text-12 leading-snug text-balance opacity-70">
                                      {err.label}
                                    </span>
                                    {/* The provider's own sentence, one
                                              step dimmer. It is diagnostic, not
                                              an instruction, and it is the only
                                              thing here that can name the model
                                              or the endpoint that failed. */}
                                    {err.detail && (
                                      <span className="max-w-64 text-11 leading-snug text-balance opacity-45">
                                        {err.detail}
                                      </span>
                                    )}
                                  </>
                                );
                              })()}
                              {agentTooltipHasBody({
                                usageTotal: usage?.total,
                                subagentRuns: subUsage?.runs,
                                executionMs,
                                compactions: contextLengthMap.get(a.id)?.compactions,
                                hasResourceUsage: resourceUsage !== null,
                              }) && (
                                <TokenUsageTooltip
                                  inputTokens={usage?.inputTokens ?? 0}
                                  outputTokens={usage?.outputTokens ?? 0}
                                  cacheReadTokens={usage?.cacheReadTokens ?? 0}
                                  cacheWriteTokens={usage?.cacheWriteTokens ?? 0}
                                  contextTokensUsed={contextLengthMap.get(a.id)?.tokensUsed}
                                  contextTokensMax={contextLengthMap.get(a.id)?.tokensMax}
                                  compactions={contextLengthMap.get(a.id)?.compactions}
                                  subagentUsage={subUsage}
                                  agentLabel={{
                                    type: a.agentConfig.type,
                                    model: a.agentConfig.model,
                                    effort: a.agentConfig.effort,
                                  }}
                                  executionMs={executionMs}
                                  resourceUsage={resourceUsage ?? undefined}
                                />
                              )}
                            </div>
                          </TooltipContent>
                        </Tooltip>
                        {preview.devServer && <DevServerPreviewDialog agentId={a.id} />}
                        {preview.playwright && <PlaywrightPreviewDialog agentId={a.id} />}
                        {/* One trigger for every action this agent has —
                                terminal/session download, compaction, interrupt
                                and start/stop. It follows the chip rather than
                                being pushed to the row's right edge: the chip is
                                fit-content, so `ml-auto` stranded the controls
                                far from the agent they act on. Always visible,
                                unlike the hover-only lifecycle pair it replaces —
                                a single button is the whole point, and hiding it
                                would make every action undiscoverable at rest. */}
                        {projectId && taskId && (
                          <AgentActionsMenu
                            agent={a}
                            projectId={projectId}
                            taskId={taskId}
                            runtimeConnected={connectedRuntimes.some((r) => r.id === a.runtimeId)}
                            displayState={displayState}
                            wsSend={wsSend}
                            setOnPtyOutput={setOnPtyOutput}
                          />
                        )}
                      </div>
                    </Fragment>
                  );
                })}
                {!agentsExpanded && agentsMoreRow}
              </div>
            </TooltipProvider>
          )}
        </section>
      )}

      {/* Todos — the whole section is omitted once we know there are
                  none, rather than showing an empty-state line. Still rendered
                  while `todoData` is loading so the section doesn't pop in. */}
      {!isGoal && (todoData === undefined || filteredTodos.length > 0) && (
        <section>
          <h3 className={sectionLabel}>Todos</h3>
          {todoData === undefined ? (
            <SkeletonRows widths={[70, 48]} lead="square" rowClassName="h-7" />
          ) : (
            <TooltipProvider>
              <div className="flex flex-col gap-0.5">
                {openTodos.map(renderTodoRow)}
                {/* Split by done, not sliced by length, and NOT reordered:
                          `seq` is authored execution order and todos reference
                          each other, so this is the one list here whose sort
                          carries meaning. The head/toggle/tail shape is the same
                          as every other section — only the sort differs. */}
                <SectionMoreRow
                  testId="sidebar-todos-more"
                  noun="done"
                  hiddenCount={doneTodos.length}
                  open={todosExpanded}
                  onToggle={() => {
                    setTodosExpanded((v) => !v);
                  }}
                />
                {todosExpanded && doneTodos.map(renderTodoRow)}
              </div>
            </TooltipProvider>
          )}
        </section>
      )}

      {/* One server projection owns proposal/history/attachment precedence. */}
      <SidebarDocumentsSection
        projectId={projectId ?? ""}
        taskId={taskId ?? ""}
        documents={heavySlices.slices.documents?.documentSidebar}
      />

      {taskId && <TaskChannelsSection key={taskId} taskId={taskId} />}

      {/* Changes — uncommitted tracked + untracked files relative to
                  HEAD; committed diffs live on their Git commit rows. See
                  latestWorktreeChangedFromUiEvents for fold semantics. */}
      {!isGoal &&
        hasCodeRepo &&
        worktreeChanges &&
        worktreeChanges.changedFiles.length > 0 &&
        (() => {
          const VISIBLE_LIMIT = 12;
          const totalCount = worktreeChanges.changedFiles.length;
          const visible = worktreeChanges.changedFiles.slice(0, VISIBLE_LIMIT);
          const hidden = totalCount - visible.length;
          const changesSummary = `${String(totalCount)} changed ${totalCount === 1 ? "file" : "files"}${
            worktreeChanges.summaryOnly ? " · summary only" : ""
          }`;
          return (
            <section>
              <TooltipProvider>
                {/* The heading opens the whole diff in one tap: on touch the
                    tooltip stays off and the count is read from the name. */}
                <Tooltip disabled={coarsePointer}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => {
                          openWorktreeDiff();
                        }}
                        data-testid="sidebar-changes-heading"
                        aria-label={`Changes: ${changesSummary}`}
                        className="mb-1.5 flex cursor-pointer text-left"
                      />
                    }
                  >
                    <h3 className={cn(sectionLabel, "mb-0")}>Changes</h3>
                  </TooltipTrigger>
                  <TooltipContent side="left">{changesSummary}</TooltipContent>
                </Tooltip>
                <div className="flex flex-col gap-0.5">
                  {visible.map((f) => {
                    const badge = fileKindBadge(f.kind);
                    const tooltipPath = `${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}${
                      f.binary ? " (binary)" : ""
                    }`;
                    return (
                      <Tooltip key={(f.oldPath ?? "") + ":" + f.path}>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              onClick={() => {
                                openWorktreeDiff(f.path);
                              }}
                              className="sb-row text-t1"
                            />
                          }
                        >
                          <KindBadge letter={badge.letter} word={badge.word} tone={badge.tone} />
                          <span className="font-mono text-12 truncate">
                            {f.oldPath ? (
                              <>
                                <span className="text-t3">{f.oldPath}</span>
                                <span className="mx-1.5">→</span>
                                {f.path}
                              </>
                            ) : (
                              f.path
                            )}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent side="left" align="center">
                          <span className="font-mono text-12 break-all">{tooltipPath}</span>
                        </TooltipContent>
                      </Tooltip>
                    );
                  })}
                  {hidden > 0 && (
                    <button
                      type="button"
                      data-testid="sidebar-changes-more"
                      onClick={() => {
                        openWorktreeDiff();
                      }}
                      className="sb-row lid sect cursor-pointer text-left text-11"
                    >
                      <ChevronRight className="size-3.5 shrink-0" />
                      {`${String(hidden)} more`}
                    </button>
                  )}
                </div>
              </TooltipProvider>
            </section>
          );
        })()}

      {/* Git actions/artifacts only apply to code deliverables backed by a repository. */}
      {!!data && gitSection?.kind === "full" && (
        <section>
          <div className="flex items-center justify-between mb-1.5">
            {(() => {
              const coordAgent = data.agents.find((a) => a.wireName === "coordinator");
              const bs = coordAgent?.branchStatus;
              // The base the coordinator actually measured against, else
              // the one the task is configured to use (its own override,
              // or the project default it inherits).
              const base = bs?.base ?? data.task.baseBranch ?? projectRow?.defaultBranch ?? null;
              const counts = bs && (bs.ahead > 0 || bs.behind > 0) ? bs : null;
              const title = <h3 className="sect">Git</h3>;
              const countsMark = counts ? (
                <span className="font-mono text-11 text-t3 leading-none">
                  {counts.ahead > 0 && <span>↑{counts.ahead}</span>}
                  {counts.ahead > 0 && counts.behind > 0 && <span> </span>}
                  {counts.behind > 0 && <span>↓{counts.behind}</span>}
                </span>
              ) : null;
              const baseSummary = !base
                ? null
                : counts
                  ? `${String(counts.behind)} behind / ${String(counts.ahead)} ahead of origin/${base}`
                  : bs
                    ? `Up to date with origin/${base}`
                    : `Based on origin/${base}`;
              // With anything to review, the title opens the whole task's
              // changes in one tap, like the Changes heading: on touch the
              // tooltip stays off and the label carries its text.
              if (
                diffDrawerCtx &&
                projectId &&
                taskId &&
                taskReviewAvailable({
                  coordinatorAgentId,
                  branchStatus: bs,
                  coordinatorChanges,
                  hasCommits: taskHasCommits,
                })
              ) {
                return (
                  <TooltipProvider>
                    <Tooltip disabled={coarsePointer || !baseSummary}>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            onClick={() => {
                              diffDrawerCtx.openScope({ projectId, taskId, scope: "task" });
                            }}
                            data-testid="sidebar-git-heading"
                            aria-label={baseSummary ? `Git: ${baseSummary}` : "Git"}
                            className="flex cursor-pointer items-center gap-1.5 text-left"
                          />
                        }
                      >
                        {title}
                        {countsMark}
                      </TooltipTrigger>
                      {baseSummary ? (
                        <TooltipContent side="bottom">{baseSummary}</TooltipContent>
                      ) : null}
                    </Tooltip>
                  </TooltipProvider>
                );
              }
              // Nothing to say without a base — a bare "Git" tooltip
              // would be a hover target that reveals no information.
              if (!base) return <div className="flex items-center gap-1.5">{title}</div>;
              return (
                <TooltipProvider>
                  <Tooltip>
                    {/* The TITLE is the trigger, not just the ↑↓ counts:
                                the counts are an 11px glyph pair that vanishes
                                entirely when the branch is in sync, so the base
                                branch was unreachable exactly when it was the
                                only thing left to report. */}
                    <TooltipTrigger
                      render={<div className="flex items-center gap-1.5 cursor-default" />}
                    >
                      {title}
                      {countsMark}
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{baseSummary}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              );
            })()}
            {/* A section-header action, not a row action: 28px/16px like
                        the left sidebar's header buttons. At 20px/12px a `--t2`
                        MoreHorizontal is three faint dots. */}
            <DropdownMenu>
              <DropdownMenuTrigger className="iconbtn size-7" aria-label="Git actions">
                <MoreHorizontal className="size-4" />
              </DropdownMenuTrigger>
              {/* Three groups, weakest commitment first: read origin,
                        then bring origin into the branch, then publish the
                        branch. The separators are what stop a mis-click on
                        "Rebase" from landing on a push. */}
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => {
                    if (gitBusy) {
                      toast.info("A git action is already running");
                      return;
                    }
                    if (
                      readiness.canEditSettings &&
                      readiness.canControlAgents &&
                      projectId &&
                      taskId
                    )
                      gitFetch.mutate({ projectId, taskId, requestId: crypto.randomUUID() });
                  }}
                  disabled={
                    !readiness.canEditSettings || !readiness.canControlAgents || gitFetch.isPending
                  }
                >
                  <PendingIcon pending={gitFetch.isPending} icon={Download} />
                  Fetch
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => {
                    if (gitBusy) {
                      toast.info("A git action is already running");
                      return;
                    }
                    if (
                      readiness.canEditSettings &&
                      readiness.canControlAgents &&
                      projectId &&
                      taskId
                    )
                      gitRebase.mutate({ projectId, taskId, requestId: crypto.randomUUID() });
                  }}
                  disabled={
                    !readiness.canEditSettings || !readiness.canControlAgents || gitRebase.isPending
                  }
                >
                  {/* Not `GitBranch`: it is `GitMerge` rotated 180°, and
                            at 16px in the row directly above Merge the two were
                            one glyph. A rebase makes the history linear — that
                            is the shape this draws. */}
                  <PendingIcon pending={gitRebase.isPending} icon={GitCommitVertical} />
                  Rebase
                </DropdownMenuItem>
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => {
                    if (gitBusy) {
                      toast.info("A git action is already running");
                      return;
                    }
                    if (
                      readiness.canEditSettings &&
                      readiness.canControlAgents &&
                      projectId &&
                      taskId
                    )
                      gitMerge.mutate({ projectId, taskId, requestId: crypto.randomUUID() });
                  }}
                  disabled={
                    !readiness.canEditSettings || !readiness.canControlAgents || gitMerge.isPending
                  }
                >
                  <PendingIcon pending={gitMerge.isPending} icon={GitMerge} />
                  Merge
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => {
                    if (gitBusy) {
                      toast.info("A git action is already running");
                      return;
                    }
                    if (
                      readiness.canEditSettings &&
                      readiness.canControlAgents &&
                      projectId &&
                      taskId
                    )
                      gitPush.mutate({ projectId, taskId, requestId: crypto.randomUUID() });
                  }}
                  disabled={
                    !readiness.canEditSettings || !readiness.canControlAgents || gitPush.isPending
                  }
                >
                  <PendingIcon pending={gitPush.isPending} icon={Upload} />
                  Push
                </DropdownMenuItem>
                {/* Closes the menu: the dialog takes its place, and a menu
                    left open behind it drifts past a phone's edge. */}
                <DropdownMenuItem
                  onClick={() => {
                    if (gitBusy) {
                      toast.info("A git action is already running");
                      return;
                    }
                    if (!projectId || !taskId) return;
                    const binding = sshPushBinding();
                    if (binding === null) {
                      toast.error(REPOSITORY_UNVERIFIED);
                      return;
                    }
                    const scope = {
                      projectId,
                      taskId,
                      binding,
                      remoteId: selectedRemote?.id ?? null,
                    };
                    setTimeout(() => {
                      setSshPush({ scope, key: "" });
                    }, 0);
                  }}
                  disabled={
                    !readiness.canEditSettings ||
                    !readiness.canControlAgents ||
                    !projectId ||
                    !taskId ||
                    gitPushSsh.isPending
                  }
                >
                  <KeyRound />
                  Push with SSH key…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="flex flex-col gap-0.5">
            {heavySlices.slices.artifact === undefined && (
              <SkeletonRows
                data-testid="sidebar-git-artifacts-skeleton"
                widths={[70, 48]}
                lead="square"
                rowClassName="h-[26px]"
              />
            )}
            {partitioned.git.pr && (
              <ArtifactRow
                artifact={partitioned.git.pr}
                onSelect={setSelectedArtifact}
                gitProvider={projectGit?.gitProvider ?? null}
                repoUrl={projectGit?.repoUrl ?? null}
                prStatus={
                  partitioned.git.pr.prNumber != null
                    ? derivePrStatus(
                        partitioned.git.pr.refData,
                        data.prEventStatuses[partitioned.git.pr.prNumber],
                      )
                    : undefined
                }
                ciProgress={
                  partitioned.git.pr.prNumber != null &&
                  data.prEventStatuses[partitioned.git.pr.prNumber] === undefined
                    ? deriveCiProgress(partitioned.git.pr.refData)
                    : null
                }
                ciHandoff={prCiHandoff(data.task.ciOutcomeHandoff, partitioned.git.pr.refData)}
              />
            )}
            {/* The PR stands in for its branch here. */}
            {!partitioned.git.pr && partitioned.git.branch && (
              <ArtifactRow
                artifact={partitioned.git.branch}
                onSelect={setSelectedArtifact}
                gitProvider={projectGit?.gitProvider ?? null}
                repoUrl={projectGit?.repoUrl ?? null}
                historicalBranchOwner={projectId && taskId ? { projectId, taskId } : null}
              />
            )}
            {headCommits.map((a) => (
              <ArtifactRow
                key={a.id}
                artifact={a}
                onSelect={setSelectedArtifact}
                onCommitClick={(artifactId) => {
                  if (diffDrawerCtx && projectId && taskId) {
                    diffDrawerCtx.openCommit({ projectId, taskId, artifactId });
                  }
                }}
                gitProvider={projectGit?.gitProvider ?? null}
                repoUrl={projectGit?.repoUrl ?? null}
              />
            ))}
            {/* Between head and tail: expanding adds older commits BELOW
                      the row you clicked, never above it. */}
            <SectionMoreRow
              testId="sidebar-commits-more"
              noun="older"
              hiddenCount={tailCommits.length}
              open={commitsExpanded}
              onToggle={() => {
                setCommitsExpanded((v) => !v);
              }}
            />
            {commitsExpanded &&
              tailCommits.map((a) => (
                <ArtifactRow
                  key={a.id}
                  artifact={a}
                  onSelect={setSelectedArtifact}
                  onCommitClick={(artifactId) => {
                    if (diffDrawerCtx && projectId && taskId) {
                      diffDrawerCtx.openCommit({ projectId, taskId, artifactId });
                    }
                  }}
                  gitProvider={projectGit?.gitProvider ?? null}
                  repoUrl={projectGit?.repoUrl ?? null}
                />
              ))}
          </div>
        </section>
      )}

      {/* History outlives the project's repository: a pushed branch stays
          readable, and opens only if its original repository still verifies. */}
      {!!data && gitSection?.kind === "retained-branch" && (
        <section>
          <div className="flex items-center justify-between mb-1.5">
            <h3 className="sect">Git</h3>
          </div>
          <div className="flex flex-col gap-0.5">
            <ArtifactRow
              artifact={gitSection.branch}
              onSelect={setSelectedArtifact}
              gitProvider={null}
              repoUrl={null}
              historicalBranchOwner={projectId && taskId ? { projectId, taskId } : null}
            />
          </div>
        </section>
      )}

      {projectId && taskId && <TaskMemoryChanges projectId={projectId} taskId={taskId} />}
      {projectId && taskId && (
        <TaskUncoverActivity
          key={`uncover:${taskId}`}
          projectId={projectId}
          taskId={taskId}
          rows={heavySlices.slices.uncover?.rows}
        />
      )}

      {!isGoal && (
        <>
          <SidebarFileArtifactsSection
            title="Screenshots"
            foldTestId="sidebar-screenshots-more"
            artifacts={partitioned.screenshots}
            onSelect={setSelectedArtifact}
            onOpenViewer={setViewerArtifact}
            gitProvider={projectGit?.gitProvider ?? null}
            repoUrl={projectGit?.repoUrl ?? null}
          />
          <SidebarFileArtifactsSection
            title="Files"
            foldTestId="sidebar-files-more"
            artifacts={partitioned.files}
            onSelect={setSelectedArtifact}
            onOpenViewer={setViewerArtifact}
            gitProvider={projectGit?.gitProvider ?? null}
            repoUrl={projectGit?.repoUrl ?? null}
          />
        </>
      )}
    </>
  );

  // Borderless quiet actions on the sidebar's own 16px gutter — see
  // `.sb-action`. No divider: the body's own bottom padding is the separation.
  // The `px-4 pt-0 pb-2.5` box is the shell's; `pb-2.5` mirrors the left
  // sidebar's mode-rail footer — both footers sit on the same shell background,
  // so their hover boxes, equal at 36px, must share a bottom offset or the two
  // rails read as misaligned across the page.
  const rightSidebarFooter = (
    <>
      {data?.task && (
        <>
          {/* Two clusters, not one even row. Archive and Duplicate put the task
              ASIDE or copy it — a lane of last resort, so they pin left as
              label-less icons with their name on a tooltip. The right lane is
              what moves THIS task forward — Return to planning — and keeps
              its label because that is the decision the panel is actually
              asking for. Ranking them by `justify-around`
              made a two-word escape hatch as loud as the commit action. */}
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div className="flex items-center gap-0.5">
              {projectId && taskId && (
                <TaskExecutionControl
                  projectId={projectId}
                  taskId={taskId}
                  state={data.taskState}
                  command={executionCommand}
                />
              )}
              {!isTerminal && (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label="Archive"
                          disabled={!readiness.actionsConfirmed || archivePending}
                          className="sb-action icon-only"
                          onClick={() => {
                            setCancelDialogOpen(true);
                          }}
                        />
                      }
                    >
                      <PendingIcon pending={archivePending} icon={Archive} className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent side="top">Archive</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          disabled={!readiness.canEditSettings || reopenInFlight}
                          aria-label="Duplicate as new"
                          className="sb-action icon-only"
                          onClick={() => {
                            setRestartDialogOpen(true);
                          }}
                        />
                      }
                    >
                      <Copy className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent side="top">Duplicate as new</TooltipContent>
                  </Tooltip>
                </>
              )}
              {isTerminal && (
                <>
                  {offeredArchiveFailure !== null && (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label="Archive"
                            className="sb-action icon-only"
                            onClick={() => {
                              void handleArchive();
                            }}
                            disabled={!readiness.actionsConfirmed || archiveFailure.isPending}
                          />
                        }
                      >
                        <PendingIcon
                          pending={archiveFailure.isPending}
                          icon={Archive}
                          className="size-3.5"
                        />
                      </TooltipTrigger>
                      <TooltipContent side="top">Archive</TooltipContent>
                    </Tooltip>
                  )}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label="Duplicate"
                          className="sb-action icon-only"
                          onClick={() => {
                            void handleDuplicate();
                          }}
                          disabled={!readiness.canEditSettings || duplicate.isPending}
                        />
                      }
                    >
                      <PendingIcon pending={duplicate.isPending} icon={Copy} className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent side="top">Duplicate</TooltipContent>
                  </Tooltip>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-x-2">
              <CommandRetryControl entries={closeCommand.entries} discard={closeCommand.discard} />
              {/* The task's own control, so it lives beside the task's own
                  lifecycle actions rather than inside a Plan or task drawer the
                  user has to open first. It renders nothing outside `execute`. */}
              {projectId && taskId && <RequestReplanning projectId={projectId} taskId={taskId} />}
            </div>
          </div>
        </>
      )}
    </>
  );

  const sharedDrawers = (
    <>
      <AlertDialog open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{archiveOptions.title}</AlertDialogTitle>
            <AlertDialogDescription>{archiveOptions.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Nevermind</AlertDialogCancel>
            {archiveOptions.cancel !== null && (
              <AlertDialogAction
                variant="destructive"
                data-testid="sidebar-archive-cancel"
                onClick={() => {
                  void handleCancel();
                }}
                disabled={
                  !readiness.actionsConfirmed || updateStatus.isPending || closeCommand.pending
                }
              >
                <PendingIcon pending={updateStatus.isPending} icon={X} />
                {archiveOptions.cancel}
              </AlertDialogAction>
            )}
            {archiveOptions.close !== null && (
              <AlertDialogAction
                data-testid="sidebar-archive-close"
                onClick={(event) => {
                  event.preventDefault();
                  handleClose();
                }}
                disabled={
                  !readiness.actionsConfirmed || updateStatus.isPending || closeCommand.pending
                }
              >
                <PendingIcon pending={closeCommand.pending} icon={Check} />
                {archiveOptions.close}
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={restartDialogOpen}
        onOpenChange={(open) => {
          // Reopen is one operation: it can't be dismissed halfway through.
          if (!open && reopenInFlight) return;
          setRestartDialogOpen(open);
        }}
      >
        <AlertDialogContent className="data-[size=default]:sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>{duplicateOptions.title}</AlertDialogTitle>
            <AlertDialogDescription>{duplicateOptions.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={reopenInFlight}>Nevermind</AlertDialogCancel>
            {reopenOffered && (
              <AlertDialogAction
                variant="outline"
                data-testid="sidebar-reopen-as-new"
                onClick={() => {
                  void handleReopen();
                }}
                disabled={reopenInFlight || duplicate.isPending}
              >
                <PendingIcon pending={reopenInFlight} icon={RotateCcw} />
                Reopen as new task
              </AlertDialogAction>
            )}
            <AlertDialogAction
              onClick={() => {
                void handleRestart();
              }}
              disabled={!readiness.canEditSettings || duplicate.isPending || reopenInFlight}
            >
              <PendingIcon pending={duplicate.isPending} icon={Copy} />
              Create new task
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Drawer
        open={selectedArtifact !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedArtifact(null);
        }}
        direction="right"
      >
        <DrawerContent className="h-[100dvh] min-h-0">
          {currentSelectedArtifact && projectId && (
            <ArtifactDrawerBody
              projectId={projectId}
              taskId={taskId}
              artifact={currentSelectedArtifact}
            />
          )}
        </DrawerContent>
      </Drawer>

      {artifactViewerUsed ? (
        <ArtifactDialog
          artifact={viewerArtifact}
          open={viewerArtifact !== null}
          onOpenChange={(open) => {
            if (!open) setViewerArtifact(null);
          }}
        />
      ) : null}

      <Drawer
        open={selectedSubagent !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedSubagent(null);
        }}
        direction="right"
      >
        <DrawerContent className="h-[100dvh] min-h-0">
          <DrawerHeader>
            <DrawerTitle>subagent · {selectedSubagent?.agentType ?? ""}</DrawerTitle>
            <DrawerDescription>{selectedSubagent?.description ?? ""}</DrawerDescription>
          </DrawerHeader>
          <ScrollArea className="min-h-0 flex-1 px-4 pb-4">
            {selectedSubagent && <SubagentDrawerBody subagent={selectedSubagent} />}
          </ScrollArea>
        </DrawerContent>
      </Drawer>

      {/*
       * Push with SSH key dialog. The pasted key is one-shot: cleared on
       * cancel and on successful push. It is sent over tRPC to the control
       * plane and forwarded into the runtime's in-memory ssh-agent — never
       * persisted on this side.
       */}
      <Dialog
        open={sshPush !== null}
        onOpenChange={(open) => {
          if (!open) closeSshPush();
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Push branch via SSH</DialogTitle>
            <DialogDescription>
              Paste an unencrypted SSH private key with permission to push to this repo. The key is
              used once and never stored.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={sshPush?.key ?? ""}
            onChange={(e) => {
              const key = e.target.value;
              setSshPush((current) => (current ? { ...current, key } : current));
            }}
            placeholder={
              "-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----"
            }
            rows={12}
            spellCheck={false}
            autoComplete="off"
            aria-label="SSH private key"
            className="font-mono text-base md:text-xs"
            disabled={gitPushSsh.isPending}
          />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                closeSshPush();
              }}
              disabled={gitPushSsh.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                const opened = sshPush;
                if (!readiness.canEditSettings || !readiness.canControlAgents || !opened) return;
                const trimmed = opened.key.trim();
                if (trimmed.length === 0) return;
                const { scope } = opened;
                // Sealed only for the scope the dialog opened with, and only
                // while the current projection still names it.
                const bindingUrl = sshPushBinding();
                if (bindingUrl === null) {
                  toast.error(REPOSITORY_UNVERIFIED);
                  return;
                }
                if (
                  bindingUrl !== scope.binding ||
                  scope.projectId !== projectId ||
                  scope.taskId !== taskId
                ) {
                  closeSshPush();
                  return;
                }
                if (sealing.current || !projectRow || !sshCurrent.current?.()) return;
                sealing.current = scope;
                const signal = repository.readSignal();
                setSshPush({ scope, key: "" });
                void (async () => {
                  try {
                    const key = await getVerifiedSealingKey(
                      await utils.account.publicKey.fetch({
                        accountId: projectRow.accountId,
                      }),
                      { accountId: projectRow.accountId },
                    );
                    if (
                      sealing.current !== scope ||
                      repository.readSignal() !== signal ||
                      !sshCurrent.current?.()
                    )
                      return;
                    const envelope = await sealSecret(
                      key.publicKey,
                      key.kid,
                      trimmed,
                      sshKeyBinding(bindingUrl),
                    );
                    // The dialog may have closed or left its scope while the
                    // key was sealed: that envelope is dropped.
                    if (
                      sealing.current !== scope ||
                      repository.readSignal() !== signal ||
                      !sshCurrent.current?.()
                    )
                      return;
                    closeSshPush();
                    gitPushSsh.mutate({
                      projectId: scope.projectId,
                      taskId: scope.taskId,
                      requestId: crypto.randomUUID(),
                      sshPrivateKey: envelope,
                      ...(scope.remoteId
                        ? { expectedRoute: { remoteId: scope.remoteId, webUrl: scope.binding } }
                        : {}),
                    });
                  } catch (error) {
                    if (sealing.current === scope)
                      toast.error(errorText(error, "Could not seal SSH key"));
                  } finally {
                    if (sealing.current === scope) closeSshPush();
                  }
                })();
              }}
              disabled={
                !readiness.canEditSettings ||
                !readiness.canControlAgents ||
                !projectId ||
                !taskId ||
                (sshPush?.key.trim().length ?? 0) === 0 ||
                gitPushSsh.isPending
              }
            >
              <PendingIcon pending={gitPushSsh.isPending} icon={Upload} />
              Push
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  return (
    <RightSidebarShell
      ariaLabel="Task panel"
      collapsedOpenerLabel="Open task panel"
      footer={rightSidebarFooter}
      drawers={sharedDrawers}
    >
      {rightSidebarSections}
    </RightSidebarShell>
  );
}

/**
 * The right sidebar on a DOCUMENT route.
 *
 * It fetches nothing: `DocumentMetaPanel` renders what the mounted editor
 * published, because a second `document.get` from out here would force a second
 * Slack Canvas pull under a different query key (see `contexts/document-view`).
 *
 * Renders on the revision route too: that URL is this same page with a revision
 * row held, so the panel belongs there as much as here — it is what says which
 * document you are reading a version of, and releasing the row is the way back.
 */
function DocumentRightSidebar() {
  const { setAvailable } = useRightSidebar();
  const view = useDocumentView(DOCUMENT_PAGE_VIEW_ID);
  const isAvailable = view !== null;
  useEffect(() => {
    setAvailable(isAvailable);
  }, [isAvailable, setAvailable]);
  if (!isAvailable) return null;
  return (
    <RightSidebarShell
      ariaLabel="Document panel"
      footer={
        documentHasPanelActions(view) ? (
          <DocumentMetaActions viewId={DOCUMENT_PAGE_VIEW_ID} />
        ) : null
      }
    >
      <DocumentMetaPanel viewId={DOCUMENT_PAGE_VIEW_ID} />
    </RightSidebarShell>
  );
}

/**
 * Picks the variant for the current route.
 *
 * A dispatcher rather than a branch inside one component: each variant's hooks
 * then run only on the routes that need them, and exactly one of them owns
 * `setAvailable`, which the narrow-viewport trigger and the edge-drag gesture
 * both key off.
 */
export function AppSidebarRight() {
  const { documentSeq } = useRouteEntities();
  if (documentSeq !== undefined) return <DocumentRightSidebar />;
  return <TaskRightSidebar />;
}

/**
 * Goal-mode right-panel sections: the goalie-reported progress bar + note, the
 * an amend-base popover (writes `tasks.baseBranch` +
 * rebases via `amendGoalBase`), the goal's Result, and its child tasks with the
 * untriaged backlog (`task.goalBacklog`) nested under each backlog task's
 * parent. Rendered only for a `kind==='goal'` task; the regular right panel
 * never mounts this.
 */
export function goalPlanRowPolicy(input: { planId: string | null }): boolean {
  return input.planId !== null;
}

/**
 * Open children newest first, done ones (≡ archived, the left sidebar's split)
 * by finish time. Resolvers return children by `number` ascending, the order
 * they were spawned, but a parent that has run for days is read from its
 * latest work backwards. A `failed` child stays open, where it can be seen.
 */
export function splitChildTasks(children: readonly TaskItem[]): {
  openChildren: TaskItem[];
  doneChildren: TaskItem[];
} {
  const newestFirst = [...children].sort((a, b) => b.number - a.number);
  return {
    openChildren: newestFirst.filter((c) => !isArchivedSidebarTask(c)),
    doneChildren: children.filter((c) => isArchivedSidebarTask(c)).sort(compareDoneTasks),
  };
}

/** A linked project a child lives in (`task.childrenSlice` `childProjects`). */
export interface SidebarChildProject {
  id: string;
  slug: string;
}

/**
 * Where a child row links. A child in the parent's project uses the route's
 * project; a linked child uses its own project, which the row also names.
 */
export function childTaskLink(
  input: {
    accountSlug: string | null | undefined;
    routeProjectSlug: string | null | undefined;
    parentProjectId: string;
    child: Pick<TaskItem, "projectId" | "number">;
    childProjects: readonly SidebarChildProject[];
  },
  taskPath: ReturnType<typeof useEntityUrls>["taskPath"],
): { href: string; linkedProjectSlug: string | null } {
  const linked =
    input.child.projectId === input.parentProjectId
      ? null
      : (input.childProjects.find((project) => project.id === input.child.projectId) ?? null);
  const projectSlug = linked ? linked.slug : input.routeProjectSlug;
  return {
    href:
      input.accountSlug && projectSlug
        ? taskPath(input.accountSlug, projectSlug, input.child.number)
        : "#",
    linkedProjectSlug: linked?.slug ?? null,
  };
}

/** One Children row: dot, number, title, and the user-managed badge. */
export function ChildTaskRow({
  task,
  href,
  testId,
  contextProjectId,
  linkedProjectSlug = null,
  depth,
  backlog = false,
  tooltipPool,
}: {
  task: TaskItem;
  href: string;
  testId: string;
  /** The parent's project: chain lines from any other name their slug. */
  contextProjectId: string;
  /** Set for a child in a linked project; the row's id reads `slug#N`. */
  linkedProjectSlug?: string | null;
  depth?: number;
  backlog?: boolean;
  tooltipPool?: ReadonlyMap<string, TaskItem>;
}) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={
            <TaskLink
              href={href}
              data-testid={testId}
              data-backlog={backlog ? "" : undefined}
              data-project={linkedProjectSlug ?? undefined}
              style={
                depth && depth > 1
                  ? { paddingLeft: `${(10 + goalChildIndentPx(depth - 1)).toFixed(0)}px` }
                  : undefined
              }
              className={cn("sb-row", backlog ? "text-t2" : "text-t1")}
            />
          }
        >
          {/* A nested row is untriaged backlog, never started, so it has no dot:
              the `└` takes the dot column, under its parent's dot. */}
          {depth ? (
            <span className="flex w-2 shrink-0 justify-center">
              <TreeGlyph className="font-mono text-12 leading-none text-t3" />
            </span>
          ) : (
            <StatusDot task={task} />
          )}
          {/* The id: `#N`, or `slug#N` for a child in a linked project. The
              slug gives way first, so `#N` and the title survive the narrowest
              rail; the full slug stays in its title and the row tooltip. */}
          <span className="flex min-w-0 max-w-[45%] shrink-0 font-mono text-12 text-t3">
            {linkedProjectSlug ? (
              <span
                className="min-w-[2ch] truncate"
                data-testid={`child-project-${task.id}`}
                title={linkedProjectSlug}
              >
                {linkedProjectSlug}
              </span>
            ) : null}
            <span className="shrink-0">#{task.number}</span>
          </span>
          <span className="min-w-8 truncate">
            {task.title.length > 0 ? task.title : (task.briefExcerpt ?? "Untitled")}
          </span>
        </TooltipTrigger>
        <TaskRowTooltipContent
          side="left"
          projectId={task.projectId}
          task={task}
          pool={tooltipPool}
          contextProjectId={contextProjectId}
        >
          {task.userManaged ? (
            <span className="opacity-60" data-testid={`child-user-managed-${task.id}`}>
              User managed
            </span>
          ) : null}
          {backlog ? <span className="opacity-60">Untriaged backlog</span> : null}
        </TaskRowTooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * A collab task's Children: the tasks it owns through `parent_task_id`, in its
 * own project and in linked projects the viewer may see. Omitted when empty.
 */
export function CollabChildrenSection({
  projectId,
  accountSlug,
  routeProjectSlug,
  taskChildren,
  childProjects,
  loading,
}: {
  projectId: string;
  accountSlug: string | null | undefined;
  routeProjectSlug: string | null | undefined;
  taskChildren: readonly TaskItem[];
  childProjects: readonly SidebarChildProject[];
  loading: boolean;
}) {
  const { taskPath } = useEntityUrls();
  const [expanded, setExpanded] = useState(false);
  const { openChildren, doneChildren } = useMemo(
    () => splitChildTasks(taskChildren),
    [taskChildren],
  );
  const tooltipPool = useMemo(
    () => new Map(taskChildren.map((task) => [task.id, task])),
    [taskChildren],
  );
  const renderRow = (child: TaskItem) => {
    const link = childTaskLink(
      {
        accountSlug,
        routeProjectSlug,
        parentProjectId: projectId,
        child,
        childProjects,
      },
      taskPath,
    );
    return (
      <ChildTaskRow
        key={child.id}
        task={child}
        href={link.href}
        contextProjectId={projectId}
        linkedProjectSlug={link.linkedProjectSlug}
        testId={`collab-child-row-${child.id}`}
        tooltipPool={tooltipPool}
      />
    );
  };
  if (loading) {
    return (
      <section>
        <h3 className={sectionLabel}>Children</h3>
        <SkeletonRows widths={[70, 48]} rowClassName="h-7" />
      </section>
    );
  }
  if (taskChildren.length === 0) return null;
  return (
    <section data-testid="collab-children">
      <h3 className={sectionLabel}>Children</h3>
      <div className="flex flex-col gap-0.5">
        {openChildren.map(renderRow)}
        <SectionMoreRow
          testId="collab-children-more"
          noun="done"
          hiddenCount={doneChildren.length}
          open={expanded}
          onToggle={() => {
            setExpanded((v) => !v);
          }}
        />
        {expanded && doneChildren.map(renderRow)}
      </div>
    </section>
  );
}

/** Task ids a child-task artifact points at (`child_task_id` or a linked `target_task_id`). */
export function childTaskArtifactTargetId(refData: ArtifactRefData): string | null {
  const id = refData.child_task_id ?? refData.target_task_id;
  return typeof id === "string" ? id : null;
}

export function SidebarTaskProgress({
  kind,
  progressPct,
  progressNote,
  headingAction,
}: {
  kind: "goal" | "collab";
  progressPct: number | null;
  progressNote: string | null;
  headingAction?: ReactNode;
}) {
  if (kind === "collab" && progressPct === null) return null;
  const pct = progressPct === null ? null : Math.max(0, Math.min(100, progressPct));

  return (
    <section>
      <div className="flex items-center justify-between mb-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <h3 className={cn(sectionLabel, "mb-0")}>Progress</h3>
        </div>
        {headingAction}
      </div>
      {pct !== null ? (
        // Keep the bar and number visible and reveal longer notes on hover.
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  className={cn(
                    "flex h-[26px] items-center gap-2",
                    progressNote && "cursor-default",
                  )}
                />
              }
              data-testid={`${kind}-progress`}
            >
              <span className="w-[4ch] shrink-0 font-mono text-12 tabular-nums">{pct}%</span>
              <div className="sb-progress flex-1">
                <span style={{ width: `${String(pct)}%` }} />
              </div>
            </TooltipTrigger>
            {progressNote ? (
              <TooltipContent side="left" className="max-w-72">
                <span className="whitespace-pre-wrap">{progressNote}</span>
              </TooltipContent>
            ) : null}
          </Tooltip>
        </TooltipProvider>
      ) : (
        <p className="text-xs text-t3">No progress reported yet</p>
      )}
    </section>
  );
}

/** What the task's repository setup says about the project, once current. */
export type RepositoryMode = "unknown" | "legacy" | "converted";

export function GoalModeSections({
  projectId,
  taskId,
  progressPct,
  progressNote,
  baseBranch,
  defaultBranch,
  mode,
  remoteDefault,
  repository,
  hasRepo,
  goalChildren,
  planRow,
  resultRow,
  childrenLoading = false,
}: {
  projectId: string;
  taskId: string;
  progressPct: number | null;
  progressNote: string | null;
  baseBranch: string | null;
  /** Null for a repo-less project — the base-branch row falls back to a placeholder. */
  defaultBranch: string | null | undefined;
  /**
   * The task's repository setup: `legacy` keeps the project's default and its
   * unscoped check; `converted` uses the selected remote's default, and the
   * amendment decides; `unknown` shows the saved branch and submits nothing.
   */
  mode: RepositoryMode;
  /** The selected remote's default branch, with remotes. */
  remoteDefault: string | null;
  repository: { current: boolean; isHeld: () => boolean };
  hasRepo: boolean;
  childrenLoading?: boolean;
  goalChildren: TaskItem[];
  planRow: ReactNode;
  resultRow: ReactNode;
}) {
  const { taskPath } = useEntityUrls();
  const { accountSlug, projectSlug } = useRouteEntities();
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const amend = trpc.task.amendGoalBase.useMutation({
    onSuccess: () => {
      void utils.task.snapshot.invalidate({ projectId, taskId });
      void utils.task.taskMetaSlice.invalidate({ projectId, taskId });
    },
  });
  const amendWrite = useAsyncWrite({
    key: taskId,
    write: (baseBranch: string) =>
      amend.mutateAsync({
        projectId,
        taskId,
        requestId: crypto.randomUUID(),
        baseBranch,
      }),
  });
  // Amend-base control — same debounced origin check as the task-setup view's
  // BaseBranchControl, so an invalid branch disables the action upfront instead
  // of surfacing as an opaque rebase failure.
  const [baseOpen, setBaseOpen] = useState(false);
  const [baseInput, setBaseInput] = useState<string | null>(null);
  const baseValue = baseInput ?? baseBranch ?? "";
  const trimmedBase = baseValue.trim();
  // A blank branch means the default: the selected remote's with remotes,
  // the project's without, none while the mode is unknown.
  const fallbackBase =
    mode === "converted" ? remoteDefault : mode === "legacy" ? (defaultBranch ?? null) : null;
  const proposedBase = trimmedBase.length > 0 ? trimmedBase : (fallbackBase ?? "");
  const [debouncedBase, setDebouncedBase] = useState(proposedBase);
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedBase(proposedBase);
    }, 400);
    return () => {
      clearTimeout(t);
    };
  }, [proposedBase]);
  // Only a project without remotes checks the branch on its origin before
  // submit; with remotes the amendment decides.
  const legacyCheck = mode === "legacy";
  const { data: baseCheck, error: baseCheckError } = trpc.project.checkBranchExists.useQuery(
    { projectId, branch: debouncedBase },
    { enabled: legacyCheck && shouldCheckGoalBaseBranch({ hasRepo, branch: debouncedBase }) },
  );
  const baseValidation = legacyCheck
    ? baseBranchValidation({
        branch: proposedBase,
        checkedBranch: debouncedBase,
        exists: baseCheck?.exists,
        error: baseCheckError,
      })
    : { message: null, blocking: false };
  const baseError =
    baseValidation.message ?? (mode === "converted" ? (amend.error?.message ?? null) : null);
  const baseInvalid = baseValidation.blocking;
  const baseSubmitBlocked =
    mode === "unknown" || (mode === "converted" && trimmedBase === "" && !remoteDefault);

  // Same split the left sidebar's task lists use: done ≡ archived, and the done
  // ones collapse into a group. `isArchivedSidebarTask` is shared so the two
  // sidebars can never disagree about what "done" means — in particular a
  // `failed` child stays in the open list, where the user can still see it.
  // The per-status count chips that used to head this section are gone: they
  // summarised a list that is now one click away, and read as a second status
  // system next to the dots on the rows themselves.
  const [expanded, setExpanded] = useState(false);
  const { openChildren, doneChildren } = useMemo(
    () => splitChildTasks(goalChildren),
    [goalChildren],
  );

  // Untriaged backlog: tasks the goal's work spun off and the goalie has not
  // promoted. Cards come from the left sidebar's `task.list` load (one cache
  // entry); an item whose card has not landed yet is skipped until it does.
  const { data: projectTasks } = useNormalizedTaskList(sidebarTaskListInput(projectId));
  const { data: backlogData } = trpc.task.goalBacklog.useQuery({ projectId });
  const openRows = useMemo(() => {
    const cardById = new Map((projectTasks ?? []).map((task) => [task.id, task]));
    const backlog = (backlogData?.items ?? []).flatMap((item) => {
      if (item.ownerTaskId !== taskId) return [];
      const task = cardById.get(item.taskId);
      return task && !isArchivedSidebarTask(task)
        ? [{ task, parentTaskId: item.parentTaskId }]
        : [];
    });
    return buildGoalChildTree(openChildren, backlog);
  }, [projectTasks, backlogData, taskId, openChildren]);

  // Row tooltips walk the related chain through every card this panel holds,
  // the same body the left sidebar's rows show.
  const tooltipPool = useMemo(() => {
    const pool = new Map<string, TaskItem>();
    for (const task of projectTasks ?? []) pool.set(task.id, task);
    for (const task of goalChildren) pool.set(task.id, task);
    return pool;
  }, [projectTasks, goalChildren]);

  const renderChildRow = (c: TaskItem, options: { depth?: number; backlog?: boolean } = {}) => (
    <ChildTaskRow
      key={c.id}
      task={c}
      href={accountSlug && projectSlug ? taskPath(accountSlug, projectSlug, c.number) : "#"}
      testId={`goal-child-row-${c.id}`}
      contextProjectId={projectId}
      depth={options.depth}
      backlog={options.backlog}
      tooltipPool={tooltipPool}
    />
  );

  return (
    <>
      <SidebarTaskProgress
        kind="goal"
        progressPct={progressPct}
        progressNote={progressNote}
        headingAction={
          hasRepo ? (
            <Popover open={baseOpen} onOpenChange={setBaseOpen}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn(
                      "h-6 shrink-0 gap-1 px-1.5 text-xs",
                      baseInvalid ? "text-destructive" : "text-t3",
                    )}
                  />
                }
                data-testid="goal-base-branch-trigger"
              >
                <GitBranch className="size-3.5" />
                <span className="font-mono">{baseBranch ?? fallbackBase ?? "base"}</span>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-60">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="goal-base-branch" className="text-xs font-medium text-t3">
                    Base branch
                  </label>
                  <Input
                    id="goal-base-branch"
                    type="text"
                    data-testid="goal-base-branch-input"
                    {...amendWrite.asyncProps}
                    className="h-7 text-base md:text-xs"
                    placeholder={fallbackBase ?? "default"}
                    value={baseValue}
                    aria-invalid={baseInvalid}
                    onChange={(e) => {
                      setBaseInput(e.target.value);
                      amend.reset();
                    }}
                  />
                  {baseError !== null && (
                    <div
                      className={
                        baseInvalid ? "text-13 text-[var(--tone-error)]" : "text-13 text-t3"
                      }
                    >
                      {baseError}
                    </div>
                  )}
                  <Button
                    size="sm"
                    className="h-7"
                    data-testid="goal-base-branch-save"
                    disabled={
                      !readiness.canEditSettings ||
                      amendWrite.state === "saving" ||
                      baseInvalid ||
                      baseSubmitBlocked
                    }
                    onClick={() => {
                      if (
                        !readiness.canEditSettings ||
                        baseInvalid ||
                        baseSubmitBlocked ||
                        amendWrite.state === "saving" ||
                        !repository.current ||
                        repository.isHeld()
                      )
                        return;
                      void amendWrite.submit(trimmedBase);
                    }}
                  >
                    <PendingIcon
                      pending={amendWrite.state === "saving"}
                      icon={GitBranch}
                      className="size-3.5"
                    />
                    Rebase onto base
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          ) : null
        }
      />

      {planRow}
      {resultRow}

      {/* Open child tasks, with the done ones behind the disclosure. Omitted
          entirely when empty, like the other right-sidebar sections. */}
      {childrenLoading && (
        <section>
          <h3 className={sectionLabel}>Children</h3>
          <SkeletonRows widths={[70, 48]} rowClassName="h-7" />
        </section>
      )}
      {(goalChildren.length > 0 || openRows.length > 0) && (
        <section>
          <h3 className={sectionLabel}>Children</h3>
          <div className="flex flex-col gap-0.5">
            {openRows.map(({ task, depth, backlog }) => renderChildRow(task, { depth, backlog }))}
            {/* Between the open children and the done ones: expanding the
                archive pushes it down from here, it never appears above. */}
            <SectionMoreRow
              testId="goal-children-more"
              noun="done"
              hiddenCount={doneChildren.length}
              open={expanded}
              onToggle={() => {
                setExpanded((v) => !v);
              }}
            />
            {expanded && doneChildren.map((c) => renderChildRow(c))}
          </div>
        </section>
      )}
    </>
  );
}

function TodoSidebarRow({
  todo,
  onOpen,
}: {
  todo: { seq: number; kind: TodoKind; content: string; completed: boolean };
  onOpen: () => void;
}) {
  const badge = todoKindBadge(todo.kind);
  return (
    // No completion icon: the reference mock's `.todo` is kind badge + text
    // only, with `.todo.done` carrying the whole done state via line-through +
    // muted ink. The icons it replaced were also off-token (raw `emerald-500`
    // where status colour must come from the `--tone-*` set).
    <button type="button" onClick={onOpen} className="sb-row text-left">
      <KindBadge letter={badge.letter} word={badge.word} tone={badge.tone} />
      <span className={cn("truncate", todo.completed ? "text-t3 line-through" : "text-t1")}>
        {todo.content}
      </span>
    </button>
  );
}

type ArtifactRowLinks = Pick<
  ComponentProps<typeof ArtifactRow>,
  "onSelect" | "onOpenViewer" | "gitProvider" | "repoUrl"
>;

/** A stored-file section (Screenshots, Files): the tail folds past five rows. */
export function SidebarFileArtifactsSection({
  title,
  foldTestId,
  artifacts,
  ...links
}: ArtifactRowLinks & {
  title: string;
  foldTestId: string;
  artifacts: readonly SidebarArtifact[];
}) {
  if (artifacts.length === 0) return null;
  return (
    <section>
      <h3 className={sectionLabel}>{title}</h3>
      <div className="flex flex-col gap-0.5">
        <FoldedRows testId={foldTestId}>
          {artifacts.map((a) => (
            <ArtifactRow key={a.id} artifact={a} {...links} />
          ))}
        </FoldedRows>
      </div>
    </section>
  );
}

/** The Task section's subtask rows; the tail folds past five rows. */
export function SidebarSubtaskArtifactRows({
  projectId,
  artifacts,
  ...links
}: Omit<ArtifactRowLinks, "onOpenViewer"> & {
  projectId: string;
  artifacts: readonly SidebarArtifact[];
}) {
  if (artifacts.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <FoldedRows testId="sidebar-subtasks-more">
        {artifacts.map((a) => (
          <ChildTaskArtifactRow key={a.id} projectId={projectId} artifact={a} {...links} />
        ))}
      </FoldedRows>
    </div>
  );
}

/**
 * A subtask row reads its child's live state, so a follow-up the user archived
 * or folded in shows crossed out next to the ones still to run.
 */
function ChildTaskArtifactRow({
  projectId,
  artifact,
  ...row
}: Omit<ComponentProps<typeof ArtifactRow>, "demoted" | "cancelled" | "id"> & {
  projectId: string;
}) {
  const childId = artifact.refData.child_task_id;
  const childNumber = artifact.refData.child_task_number;
  const lookup =
    typeof childId === "string"
      ? { projectId, id: childId }
      : typeof childNumber === "number"
        ? { projectId, number: childNumber }
        : null;
  const { data: child } = useTaskEntity(lookup ?? { projectId, id: "" }, {
    enabled: lookup !== null && projectId.length > 0,
  });
  const cancelled = child?.phase === "closed" && child.outcome === "abandoned";
  // Only a child this lookup resolved in the task's own project has a number
  // to show. Projected linked children, handoffs and unavailable projections
  // carry no local child, so their rows go without an id.
  const id = lookup !== null && child ? child.number : null;
  return <ArtifactRow {...row} artifact={artifact} demoted cancelled={cancelled} id={id} />;
}

export function ArtifactRow({
  artifact,
  onSelect,
  onOpenViewer,
  onCommitClick,
  gitProvider,
  repoUrl,
  demoted = false,
  cancelled = false,
  id = null,
  prStatus,
  ciProgress = null,
  ciHandoff = null,
  historicalBranchOwner = null,
}: {
  artifact: {
    id: string;
    type: ArtifactType;
    title: string;
    prNumber: number | null;
    prUrl: string | null;
    refData: ArtifactRefData;
    seq?: number | null;
  };
  onSelect: (a: {
    id: string;
    type: ArtifactType;
    title: string;
    refData: ArtifactRefData;
  }) => void;
  /**
   * Optional. When provided AND the artifact is a viewable file type
   * (screenshot / html-snippet / file), clicks open the shared in-page
   * `ArtifactDialog` instead of the local right-side drawer.
   */
  onOpenViewer?: (a: ResolvedArtifact) => void;
  /**
   * Optional. When provided AND `artifact.type === "commit"`, clicks
   * dispatch to this callback instead of opening the local drawer. The
   * caller is expected to route through the global `DiffDrawerContext`
   * so chat-transcript and right sidebar share one drawer impl.
   */
  onCommitClick?: (artifactId: string) => void;
  gitProvider: GitProvider | null;
  repoUrl: string | null;
  /** Demoted child-task rendering (muted icon, "Subtask" label). */
  demoted?: boolean;
  /** Task-only: the task was closed abandoned, so its row reads crossed out. */
  cancelled?: boolean;
  /** Task-only: the local child's number, shown as `#N` before the title. */
  id?: number | null;
  /** PR-only: derived CI / conflict / merge status dot. */
  prStatus?: PrStatus;
  /** PR-only: per-job CI progress from `ciRun`, for an open PR. */
  ciProgress?: CiProgress | null;
  /** PR-only: this head's failed CI outcome is on its way to the coordinator. */
  ciHandoff?: Pick<CiOutcomeHandoff, "stage"> | null;
  /**
   * Branch-only: the task that owns this pushed branch. With it the row opens
   * the branch after the server verifies its original repository; without it
   * the row is plain text.
   */
  historicalBranchOwner?: { projectId: string; taskId: string } | null;
}) {
  const viewType = artifact.type;
  const typeLabel = ((): string => {
    switch (viewType) {
      case "branch-pushed":
        return "Branch";
      case "commit":
        return "Commit";
      case "pr":
        return "PR";
      case "task":
        return demoted ? "Subtask" : "Task";
      case "memory-created":
        return "Memory created";
      case "memory-updated":
        return "Memory updated";
      case "memory-deleted":
        return "Memory removed";
      case "screenshot":
        return "Screenshot";
      case "file":
        return "File";
      case "html-snippet":
        return "Snippet";
      case "diff":
        return "Diff";
      case "markdown":
        return "Markdown";
      case "text":
        return "Text";
      case "pdf":
        return "PDF";
      case "video":
        return "Video";
      case "audio":
        return "Audio";
    }
  })();

  const label = artifact.title || typeLabel;
  const isRemovedMemory = artifact.type === "memory-deleted";
  const isGone = isRemovedMemory || cancelled;
  // The row's id: a PR's number, or a local subtask's. Visible as `#N` before
  // the title, and part of the row's name so same-titled rows stay distinct.
  const rowId = artifact.type === "pr" ? artifact.prNumber : artifact.type === "task" ? id : null;
  const idText = rowId != null ? `#${String(rowId)}` : null;
  // The type word is not drawn — the icon and the section say it — so it lives
  // here: the tooltip and the accessible name of the actionable element.
  const tooltipLabel = `${typeLabel}${idText ? ` ${idText}` : ""}: ${label}${cancelled ? " (cancelled)" : ""}`;
  const iconClass = sidebarRowIcon;
  // Every content row in this sidebar carries first-class ink (`--t1`):
  // task title, plan, agents, todos, changed files, branch/commit/PR. Mute
  // type prefixes and genuinely inactive entries, not whole categories.
  const rowClass = cn(
    // `.sb-row`, not `.itm` — every row in this sidebar shares one hover box
    // (radius, padding, and `--hover-soft` fill). `.itm` is the app-wide row
    // with a heavier `--bubble` hover at radius 8; it stays owned by the left
    // sidebar, task lists and menus.
    "sb-row",
    isGone ? "text-t3" : "text-t1",
  );

  const icon = <ArtifactTypeIcon type={viewType} className={iconClass} />;

  // What a click does — one decision, in `artifactRowAction`, shared with
  // nothing else but assertable on its own: stored-file types open the shared
  // in-page dialog (when wired), task + memory open the local right-side
  // drawer, a commit routes through the global `DiffDrawerContext` (shared with
  // the chat transcript), and everything else falls back to the provider URL.
  const rowAction = artifactRowAction({
    type: viewType,
    hasViewer: onOpenViewer != null,
    hasCommitDispatcher: onCommitClick != null,
  });
  const isCommitWithDispatcher = rowAction === "commit";
  const isViewerArtifact = rowAction === "viewer";
  const hasDrawer = rowAction === "drawer";

  const href =
    rowAction === "link" && gitProvider && repoUrl
      ? artifactHref(gitProvider, repoUrl, artifact)
      : null;

  // The PR and CI destinations are sibling links within the shared tooltip trigger.
  const prDotHref =
    artifact.type === "pr" && prStatus && gitProvider && repoUrl
      ? ciRunHref(gitProvider, repoUrl, artifact.refData)
      : null;
  const ciTitle =
    gitProvider === "gitlab"
      ? ciProgress?.pipelineId != null
        ? `Pipeline #${String(ciProgress.pipelineId)}`
        : "Pipeline"
      : typeof artifact.refData.headSha === "string"
        ? `Checks · ${artifact.refData.headSha.slice(0, 7)}`
        : "Checks";
  const handoffLabel = ciHandoff ? CI_HANDOFF_LABEL[ciHandoff.stage] : null;
  // The handoff keeps the in-flight pulse the task dot shows for the same failure.
  const dotStatus: PrStatus | undefined =
    prStatus && handoffLabel ? { ...prStatus, mark: "green-pulse", label: handoffLabel } : prStatus;
  const statusDot =
    artifact.type === "pr" && dotStatus ? (
      prDotHref ? (
        <a
          href={prDotHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="pr-ci-dot"
          className="flex shrink-0 items-center"
        >
          <StatusMarkDot mark={dotStatus.mark} label={dotStatus.label} className="inline-block" />
        </a>
      ) : (
        <span data-testid="pr-ci-dot" className="flex shrink-0 cursor-default items-center">
          <StatusMarkDot mark={dotStatus.mark} label={dotStatus.label} className="inline-block" />
        </span>
      )
    ) : null;
  const showCiLine =
    ciProgress != null && (handoffLabel != null || deriveCiState(artifact.refData).hasRunning);
  // Room for the dot that sits over the row's right padding.
  const prRowClass = statusDot ? cn(rowClass, "pr-[26px]") : rowClass;

  // A branch name's last segment is the part that identifies it (`…/coordinator`,
  // `…/fix-2`), and right-truncation is exactly what eats it in a 240px sidebar.
  // Keep the final `/segment` pinned and let the prefix truncate instead.
  const branchSplit =
    artifact.type === "branch-pushed"
      ? (() => {
          const at = label.lastIndexOf("/");
          return at > 0 && at < label.length - 1
            ? { head: label.slice(0, at), tail: label.slice(at) }
            : null;
        })()
      : null;

  const renderInner = (leading: ReactNode) => (
    <>
      {leading}
      {/* A static row is a generic element with no name of its own, so the
          type it does not draw is read out here; an actionable row's
          aria-label overrides this text. */}
      <span className="sr-only">{`${typeLabel}${idText ? " " : ": "}`}</span>
      {idText ? (
        <span className="shrink-0 font-mono text-12 text-t3">
          {idText}
          <span className="sr-only">: </span>
        </span>
      ) : null}
      {branchSplit ? (
        <span className="flex min-w-0 overflow-hidden">
          <span className="truncate">{branchSplit.head}</span>
          <span className="shrink-0">{branchSplit.tail}</span>
        </span>
      ) : (
        <span className={cn("truncate", isGone && "line-through")}>{label}</span>
      )}
      {cancelled ? <span className="sr-only"> (cancelled)</span> : null}
    </>
  );
  const inner = renderInner(icon);

  const tooltipContent = (
    <TooltipContent side="left" align="center">
      {tooltipLabel}
    </TooltipContent>
  );

  if (artifact.type === "branch-pushed" && historicalBranchOwner) {
    return (
      <HistoricalBranchArtifactRow
        projectId={historicalBranchOwner.projectId}
        taskId={historicalBranchOwner.taskId}
        artifactId={artifact.id}
        className={cn(rowClass, "cursor-pointer text-left")}
        ariaLabel={tooltipLabel}
        tooltip={tooltipContent}
        idle={inner}
        pending={renderInner(<Spinner aria-hidden="true" className={iconClass} />)}
      />
    );
  }

  if (isViewerArtifact && onOpenViewer) {
    const openViewer = onOpenViewer;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                openViewer({
                  id: artifact.id,
                  type: viewType,
                  title: artifact.title,
                  seq: artifact.seq ?? null,
                });
              }}
              className={cn(rowClass, "cursor-pointer text-left")}
              data-artifact-id={artifact.id}
              aria-label={tooltipLabel}
            />
          }
        >
          {inner}
        </TooltipTrigger>
        {tooltipContent}
      </Tooltip>
    );
  }

  if (hasDrawer) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                onSelect(artifact);
              }}
              className={cn(rowClass, "cursor-pointer text-left")}
              data-artifact-id={artifact.id}
              aria-label={tooltipLabel}
            />
          }
        >
          {inner}
        </TooltipTrigger>
        {tooltipContent}
      </Tooltip>
    );
  }

  if (isCommitWithDispatcher && onCommitClick != null) {
    const dispatcher = onCommitClick;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                dispatcher(artifact.id);
              }}
              className={cn(rowClass, "cursor-pointer text-left")}
              data-artifact-id={artifact.id}
              aria-label={tooltipLabel}
            />
          }
        >
          {inner}
        </TooltipTrigger>
        {tooltipContent}
      </Tooltip>
    );
  }

  if (artifact.type === "pr") {
    return (
      <Tooltip>
        <TooltipTrigger
          tabIndex={-1}
          render={
            <div
              className="relative -mx-2.5 flex flex-col"
              data-testid="pr-row"
              data-artifact-id={artifact.id}
            />
          }
        >
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(prRowClass, "!mx-0")}
              aria-label={tooltipLabel}
            >
              {inner}
            </a>
          ) : (
            <div className={cn(prRowClass, "!mx-0")}>{inner}</div>
          )}
          {statusDot ? (
            <span className="absolute top-1/2 right-2.5 flex -translate-y-1/2">{statusDot}</span>
          ) : null}
          {showCiLine ? (
            <CiStatusLine counts={ciProgress.counts} pulsing={handoffLabel != null} />
          ) : null}
        </TooltipTrigger>
        <TooltipContent side="left" align="center">
          <PrArtifactTooltip
            label={tooltipLabel}
            status={prStatus}
            progress={ciProgress}
            ciTitle={ciTitle}
            handoff={handoffLabel}
          />
        </TooltipContent>
      </Tooltip>
    );
  }

  if (href) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className={prRowClass}
              data-artifact-id={artifact.id}
              aria-label={tooltipLabel}
            />
          }
        >
          {inner}
        </TooltipTrigger>
        {tooltipContent}
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger render={<div className={prRowClass} data-artifact-id={artifact.id} />}>
        {inner}
      </TooltipTrigger>
      {tooltipContent}
    </Tooltip>
  );
}

/**
 * A pushed branch from this task's history. Nothing is fetched on render: a
 * click asks the server whether the branch's original repository is still the
 * one the task pushed to, and opens it in a new tab only on a fresh yes.
 */
function HistoricalBranchArtifactRow({
  projectId,
  taskId,
  artifactId,
  className,
  ariaLabel,
  tooltip,
  idle,
  pending,
}: {
  projectId: string;
  taskId: string;
  artifactId: string;
  className: string;
  ariaLabel: string;
  tooltip: ReactNode;
  idle: ReactNode;
  pending: ReactNode;
}) {
  const item = useMemo(() => ({ taskId, artifactId }), [taskId, artifactId]);
  const branch = useHistoricalBranchOpen(item, projectId);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={branch.open ?? undefined}
            className={className}
            data-artifact-id={artifactId}
            data-testid="sidebar-historical-branch"
            aria-label={ariaLabel}
            aria-busy={branch.pending || undefined}
          />
        }
      >
        {branch.pending ? pending : idle}
      </TooltipTrigger>
      {tooltip}
    </Tooltip>
  );
}

function ArtifactDrawerBody({
  projectId,
  taskId,
  artifact,
}: {
  projectId: string;
  taskId?: string;
  artifact: { id: string; type: ArtifactType; title: string; refData: ArtifactRefData };
}) {
  const ref = artifact.refData;

  if (artifact.type === "task") {
    if (typeof ref.handoff_id === "string" && taskId) {
      return (
        <HandoffArtifactDrawer
          projectId={projectId}
          taskId={taskId}
          handoffId={ref.handoff_id}
          projectionAvailable={typeof ref.target_task_id === "string"}
        />
      );
    }
    const artifactTaskId = ref.child_task_id;
    const artifactProjectId = projectId;
    if (
      typeof artifactTaskId === "string" &&
      artifactTaskId.trim().length > 0 &&
      typeof artifactProjectId === "string" &&
      artifactProjectId.trim().length > 0
    ) {
      return (
        <TaskArtifactDrawer
          projectId={artifactProjectId}
          taskId={artifactTaskId}
          title={artifact.title}
        />
      );
    }
  }

  if (
    (artifact.type === "memory-created" || artifact.type === "memory-updated") &&
    typeof ref.memory_seq === "number"
  ) {
    return (
      <MemoryArtifactDrawer
        projectId={projectId}
        taskId={taskId}
        seq={ref.memory_seq}
        type={artifact.type}
        title={artifact.title}
      />
    );
  }

  // screenshot / html-snippet / file artifacts are rendered by the shared,
  // responsive `ArtifactDialog` (see `viewerArtifact`) — not this drawer.

  // Commit drawers are rendered by `DiffDrawerStack` via the global
  // `DiffDrawerContext` — this branch is unreachable for commit artifacts
  // because the row click is dispatched to the context instead of `onSelect`.

  return null;
}

function HandoffArtifactDrawer({
  projectId,
  taskId,
  handoffId,
  projectionAvailable,
}: {
  projectId: string;
  taskId: string;
  handoffId: string;
  projectionAvailable: boolean;
}) {
  const { data, isLoading } = trpc.task.resolveHandoffArtifact.useQuery(
    { projectId, taskId, handoffId },
    { staleTime: 0, enabled: projectionAvailable },
  );
  const href = useCanonicalTaskHref(data?.href);
  if (projectionAvailable && isLoading)
    return <SkeletonRows className="gap-3" rowClassName="h-4" />;
  if (!projectionAvailable || !data)
    return (
      <>
        <DrawerHeader>
          <DrawerTitle>Development task unavailable</DrawerTitle>
        </DrawerHeader>
        <p className="px-4 text-xs text-t3">Current project access is required.</p>
      </>
    );
  return (
    <TaskArtifactDrawer
      projectId={data.projectId}
      taskId={data.taskId}
      title={data.title}
      href={href}
    />
  );
}

function TaskArtifactDrawer({
  projectId,
  taskId,
  title,
  href,
}: {
  projectId: string;
  taskId: string;
  title: string;
  href?: string | null;
}) {
  const { data: taskEntity, isLoading: entityLoading } = useTaskEntity({ projectId, id: taskId });
  const { data: taskMeta, isLoading: taskMetaLoading } = trpc.task.taskMetaSlice.useQuery({
    projectId,
    taskId,
  });
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const isLoading = entityLoading || taskMetaLoading;
  const task = taskMeta?.task;

  return (
    <>
      <DrawerHeader>
        <DrawerTitle>{taskEntity ? `Task #${String(taskEntity.number)}` : "Task"}</DrawerTitle>
        <DrawerDescription>{title}</DrawerDescription>
        {href ? (
          <TaskLink href={href} prefetch={false} className="text-xs text-t2 underline">
            Open task
          </TaskLink>
        ) : null}
        {taskEntity ? (
          <RelatedTaskChain projectId={projectId} task={taskEntity} current={taskEntity} />
        ) : null}
      </DrawerHeader>
      <ScrollArea className="min-h-0 flex-1 px-4 pb-4">
        {isLoading ? (
          <SkeletonRows className="gap-3" rowClassName="h-4" />
        ) : taskEntity && task ? (
          <div className="flex flex-col gap-4 text-sm">
            <div>
              <div className="text-xs font-medium text-t3 mb-1">Content</div>
              <MarkdownView
                value={task.content}
                projectId={projectId}
                taskId={taskId}
                repoUrl={project?.repoUrl}
                defaultBranch={task.baseBranch ?? project?.defaultBranch}
              />
            </div>
            <TaskAttachedDocuments projectId={projectId} taskId={taskId} />
          </div>
        ) : (
          <p className="text-xs text-t3">Task not found</p>
        )}
      </ScrollArea>
    </>
  );
}

function MemoryArtifactDrawer({
  projectId,
  taskId,
  seq,
  type,
  title,
}: {
  projectId: string;
  taskId?: string;
  seq: number;
  type: "memory-created" | "memory-updated";
  title: string;
}) {
  const { data: memory, isLoading } = trpc.memory.getBySeq.useQuery({ projectId, seq });
  const { data: project } = trpc.project.get.useQuery({ id: projectId });

  return (
    <>
      <DrawerHeader>
        <DrawerTitle>{type === "memory-created" ? "Memory created" : "Memory updated"}</DrawerTitle>
        <DrawerDescription>{title}</DrawerDescription>
      </DrawerHeader>
      <ScrollArea className="min-h-0 flex-1 px-4 pb-4">
        {isLoading ? (
          <SkeletonRows className="gap-3" rowClassName="h-4" />
        ) : memory ? (
          <div className="flex flex-col gap-3 text-sm">
            <div className="text-xs text-t3">{memory.description}</div>
            <MarkdownView
              value={memory.content}
              projectId={projectId}
              taskId={taskId}
              repoUrl={project?.repoUrl}
              defaultBranch={project?.defaultBranch}
            />
          </div>
        ) : (
          <p className="text-xs text-t3">Memory not found</p>
        )}
      </ScrollArea>
    </>
  );
}

interface AgentSlotWait {
  runtimeId: string;
  runtimeName: string;
  reason: "capacity" | "limit_too_small";
}

/** The live slot read names the runtime; the agent projection's name covers the first load. */
export function agentSlotWaitText(
  slotWait: AgentSlotWait,
  usage: { inUse: number; limit: number; name: string } | undefined,
): string {
  const runtimeName = usage?.name ?? slotWait.runtimeName;
  return slotWait.reason === "limit_too_small"
    ? `Fork needs 2 agent slots on ${runtimeName} (limit 1)`
    : `Waiting for a free agent slot on ${runtimeName}${usage ? ` (${String(usage.inUse)}/${String(usage.limit)} in use)` : ""}`;
}

/** Mounted only while the agent tooltip is open. */
function AgentSlotWaitTooltip({ slotWait }: { slotWait: AgentSlotWait }) {
  const usage = trpc.runtime.slotUsage.useQuery(
    { runtimeId: slotWait.runtimeId },
    { staleTime: 0 },
  );
  return <p className="max-w-64 text-12">{agentSlotWaitText(slotWait, usage.data)}</p>;
}
