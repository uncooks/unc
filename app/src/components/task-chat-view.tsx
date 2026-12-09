"use client";

import { isFirstStartProvisionGuidance } from "@/lib/agent-error-copy";
import { useToolchainsPreparing } from "@/hooks/use-toolchains-preparing";

import { TaskNavigationComplete } from "@/contexts/task-navigation";

import { cn } from "@/lib/utils";
import { errorText } from "@/lib/error-text";
import { usePendingAskUserQuestion } from "@/hooks/use-pending-ask-user-question";

import { selectTaskArtifactInvalidation } from "@/lib/task-artifact-invalidation";
import { useRegisterViewedTask } from "@/contexts/notification-cards";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { useCommandOutbox } from "@/components/command-outbox-provider";
import { jsonPayload, useSubmitCommand, type CoordinatorStart } from "@/hooks/use-submit-command";
import { useChatDeliveryActions } from "@/hooks/use-chat-delivery-actions";
import {
  useChatCommandOverlay,
  useQuestionCommandOverlay,
  useTaskCommandOverlay,
} from "@/hooks/use-command-overlay";
import {
  useTaskCommandReconciliation,
  chatCommandEvidence,
} from "@/hooks/use-task-command-reconciliation";
import { commandOverlay, chatCommandHasEvidence } from "@/lib/command-overlay";
import { useCommandDraftState, useCommandDraftStore } from "@/components/command-draft-provider";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";

import {
  memo,
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useChatVerbose } from "@/components/chat-verbose";
import { LocalCommandRows } from "@/components/local-command-rows";
import { uncoverTitleIndex } from "@/lib/uncover-copy";
import { ChatTranscript } from "@/components/chat-transcript";
import {
  INITIAL_TASK_HEADER_UI,
  TaskChatHeader,
  useTaskChatTitle,
  type TaskHeaderUi,
} from "@/components/task-chat-header";
import { useRightSidebar } from "@/components/ui/sidebar";
import { createTranscriptProjector } from "@/lib/chat-transcript-projection";
import { Button } from "@/components/ui/button";
import { TaskPageSkeleton } from "@/components/task-page-skeleton";
import { notFound, useSearchParams } from "next/navigation";
import type { FindingsSelection } from "@/components/validation-findings";
import { useUncLink } from "@/contexts/unc-link";
import { WithdrawnCommitsProvider } from "@/contexts/withdrawn-commits";
import type { PlanComment } from "@/components/plan-review";
import {
  PlanApprovalView,
  planBodyModeAvailable,
  type PlanSwitchGuard,
} from "@/components/plan-approval-view";
import { ContentModeSwitcher, type ContentMode } from "@/components/content-mode-switcher";
import { useTaskUiEventsContext } from "@/contexts/task-ui-events";
import { useUserPrefs } from "@/contexts/user-prefs";
import {
  askingUserQuestions,
  formatWorkingActivityLabel,
  latestAskingUserAgentId,
  latestErrorDetailFromUiEvents,
  latestSpawnRetryFromUiEvents,
  latestFeedbackRequest,
  latestWorkingActivityFromUiEvents,
} from "@/lib/working-activity-from-ui-events";
import {
  runtimePresenceLabel,
  runtimePresencePlaceable,
  agentDisplayState,
  type AgentDisplayState,
} from "@/lib/status-tone";
import { buildAgentAvatarMap, transcriptAgentRoster } from "@/lib/role-avatar";
import { isTaskChatCaughtUp, taskSyncParts, taskSyncShownParts } from "@/lib/task-catchup";
import { useTaskSyncPending } from "@/hooks/use-task-slice-freshness";
import { filterEventsForAgentView, isEventVisibleForTaskKind } from "@/lib/task-agent-filter";
import {
  agentPreviewControls,
  chatSendGate,
  findTaskCoordinator,
  liveTaskCoordinator,
  selectTaskStatusAgent,
} from "@/lib/task-status-agent";
import { latestCodexAuthState } from "@/lib/codex-auth-events";
import { AskingUserPanel } from "@/components/asking-user-panel";
import type { ForgeChannelRef } from "@/lib/forge-channel-ref";
import { ChannelAttachmentPanel } from "@/components/channel-attachment-panel";
import { DocumentAccessPanel } from "@/components/document-access-panel";
import { FeedbackPanel } from "@/components/feedback-panel";
import { AgentAuthPanel, isAgentAuthFailure } from "@/components/agent-auth-panel";
import { useAgentTerminal } from "@/hooks/use-agent-terminal";
import { AgentActionsMenu } from "@/components/agent-actions-menu";
import { useTaskAgentCommandLabels } from "@/hooks/use-task-command";
import { DevServerPreviewDialog } from "@/components/dev-server-preview-dialog";
import { PlaywrightPreviewDialog } from "@/components/playwright-preview-dialog";
import { startingDetail } from "@/lib/spawn-progress";
import {
  buildAgentStatusLine,
  buildTaskSyncStatusLine,
  useDisplayedWorkingActivity,
} from "@/components/agent-status-line";
import type { WireQuestionAnswer } from "@/server/runtime/protocol";
import { serializeUiWsMessage, type UiEventWire } from "@/lib/ui-event-wire";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { RuntimeRow } from "@/components/runtime-select";
import { defaultAgentPrefs } from "@/lib/agent-prefs";
import { isRuntimeAdapterType } from "@/lib/adapter-types";
import { NoRuntimesBanner } from "@/components/no-runtimes-banner";
import { TaskSetupView } from "@/components/task-setup-view";
import { useDraftStorage } from "@/hooks/use-draft-storage";
import { useEventCallback } from "@/hooks/use-event-callback";
import { ResultReviewStatusButton } from "@/components/result-review-status-button";
import {
  ChatComposer,
  ComposerSendAvailabilityProvider,
  useComposerSendAvailability,
} from "@/components/chat-composer";
import { showGitControls } from "@/lib/task-ui-capabilities";
import { taskSupportsValidation, validationAttemptHint } from "@/lib/validation-effort";
import { useTaskEntity } from "@/hooks/use-task-entity-cache";
import { planValidationChip, planValidationSummary } from "@/lib/validation-dot";
import { PlanReviewStatusButton } from "@/components/plan-review-status-button";
import { useResultValidationRequest } from "@/hooks/use-result-validation-request";
import { SplitButton, type SplitButtonAction } from "@/components/ui/split-button";
import {
  FindingDecisionPanel,
  type FindingDecisionCard,
} from "@/components/finding-decision-panel";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { CHAT_HEAVY_SLICES } from "@/lib/task-page-slices";
import {
  hasShownPlan,
  markPlanShown,
  nextPlanView,
  planAttention,
  planAwaitingUserApproval,
  planSuppressed,
  type PlanView,
  type SuppressedPlan,
} from "@/lib/plan-auto-open";
import {
  messageFocusStep,
  resolvesRequest,
  type MessageFocusRequest,
  type MessageTargetResolution,
} from "@/lib/chat-transcript-window";
import { TASK_EVENT_ID_RE, TASK_MESSAGE_PARAM } from "@/lib/entity-urls";
import { trpcVanillaClient } from "@/lib/trpc";

const EMPTY_DECISION_CARDS: readonly FindingDecisionCard[] = [];
// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------

function ComposerRestartControl({ onRestart }: { onRestart: () => Promise<void> }) {
  const available = useComposerSendAvailability();
  return (
    <Popover>
      <PopoverTrigger
        disabled={!available}
        aria-label="Restart"
        className="iconbtn size-7 cursor-pointer"
      >
        <RotateCcw className="size-3.5" />
      </PopoverTrigger>
      {/* Confirmation step, not a menu: restarting drops the coordinator's
              CLI session, so it stays two clicks away. */}
      <PopoverContent align="end" className="w-56 p-3">
        <div className="flex flex-col gap-2">
          <span className="text-13 text-t3">
            Start a new conversation — the coordinator loses its current session.
          </span>
          <Button
            variant="outline"
            size="sm"
            className="self-end text-xs"
            disabled={!available}
            onClick={() => {
              void onRestart();
            }}
          >
            Restart
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Bound on the `search.messageTarget` lookup; past it the request offers Retry. */
const MESSAGE_TARGET_TIMEOUT_MS = 15_000;

/** Removes the `message` focus parameter from the current URL, if it still names `eventId`. */
function stripMessageParam(eventId: string): void {
  const url = new URL(window.location.href);
  if (url.searchParams.get(TASK_MESSAGE_PARAM) !== eventId) return;
  url.searchParams.delete(TASK_MESSAGE_PARAM);
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

// The acknowledgement child owns the navigation-feedback subscription.
export const TaskChatView = memo(function TaskChatView({
  projectId,
  taskId,
}: {
  projectId: string;
  taskId: string;
}) {
  useRegisterViewedTask(taskId);
  const outbox = useCommandOutbox();
  const submitCommand = useSubmitCommand();
  const reconciliation = useTaskCommandReconciliation(projectId, taskId);
  const chatCommands = useChatCommandOverlay(taskId, reconciliation);
  const planCommands = useTaskCommandOverlay("plan", taskId, reconciliation);
  const resultCommands = useTaskCommandOverlay("result", taskId, reconciliation);
  const questionCommands = useQuestionCommandOverlay(taskId, reconciliation);

  const {
    events,
    journalHydrated,
    maxJournalEventId,
    receivedHeadId,
    connectionState,
    visitReplay,
    spawnProgress,
    reconcileSpawnProgressAgents,
    provideAnswersAck,
    wsSend,
    setOnPtyOutput,
    filterAgentId,
    selectFilterAgentForTask,
    registerActiveTask,
  } = useTaskUiEventsContext();
  // Register our (server-resolved) ids so the shared `/ws/ui` connection targets
  // this task immediately, without waiting on the slug→id route resolution.
  useEffect(() => {
    registerActiveTask(projectId, taskId);
    return () => {
      registerActiveTask(undefined, undefined);
    };
  }, [registerActiveTask, projectId, taskId]);
  const { draft, setDraft, clearDraft, registerLiveDraft, takeDraftFocusRestore } = useDraftStorage(
    `unc.taskChatDraft.${taskId}`,
  );
  const { setSelectedSubagent } = useRightSidebar();
  const [commandPersisting, setCommandPersisting] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  // Who has the full-screen plan open: `auto` (opened once per Plan on the
  // coordinator's first idle, see `lib/plan-auto-open.ts`), `user` ("Review
  // plan"), or nobody.
  const [planView, setPlanView] = useState<PlanView>("closed");
  const lastSeenPlanIdRef = useRef<string | null>(null);
  // Task header brief/details toggle (only relevant when task has both) — default: details.
  // The brief is reference material, not part of the conversation — collapsed by
  // default so the transcript starts at the top of the page.
  // Runtime/adapter/model for a first spawn. Derived only — the chat composer  // exposes no selectors; the task-setup view and the workflow's coordinator
  // role own that choice, and a live agent's own config wins over both.
  const [prefs, setPrefs] = useState(defaultAgentPrefs);
  const prefsInitialized = useRef(false);
  const [headerUi, setHeaderUi] = useState<TaskHeaderUi>(INITIAL_TASK_HEADER_UI);

  const utils = trpc.useUtils();
  // Single consolidated task-detail snapshot (replaces task.get / listAgents /
  // getPendingPlan / getPreviousPlan / getPendingUserQuestion). Kept fresh by
  // `/ws/ui` entity frames keep this current without a per-event refetch.
  const {
    data: snapshotBase,
    error: snapshotBaseError,
    isSuccess: snapshotBaseSettled,
  } = useNormalizedTaskSnapshot({
    projectId,
    taskId,
  });
  const heavySlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotBase,
    slices: CHAT_HEAVY_SLICES,
  });
  const snapshot = heavySlices.data;
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const transcriptReady = heavySlices.slices.taskMeta !== undefined;
  const composerReady =
    heavySlices.slices.plan !== undefined && heavySlices.slices.todo !== undefined;
  const invalidateSnapshot = useCallback(async () => {
    await Promise.all([
      utils.task.snapshot.invalidate({ projectId, taskId }),
      utils.task.planSlice.invalidate({ projectId, taskId }),
      utils.task.todoSlice.invalidate({ projectId, taskId }),
      utils.task.resultSlice.invalidate({ projectId, taskId }),
      utils.task.artifactSlice.invalidate({ projectId, taskId }),
      utils.task.agentSlice.invalidate({ projectId, taskId }),
      utils.task.validationSlice.invalidate({ projectId, taskId }),
      utils.task.taskMetaSlice.invalidate({ projectId, taskId }),
      utils.task.projectSetupSlice.invalidate({ projectId, taskId }),
    ]);
  }, [utils, projectId, taskId]);
  // The retry behind the first-load error card. A RESET rather than a refetch,
  // for the reason `useTaskHeavySlices.refetch` documents: TanStack only
  // replaces an in-flight fetch once the query holds data, so on a first request
  // that never settled `refetch()` hands back the same pending promise and asks
  // the server nothing — which is the state this button is pressed in. The
  // snapshot query needs the same treatment, not just the slices: the slices are
  // `enabled` on it, so a stuck snapshot leaves every one of them unasked.
  const retryTaskDetail = useCallback(async () => {
    await Promise.all([utils.task.snapshot.reset({ projectId, taskId }), heavySlices.refetch()]);
  }, [utils, projectId, taskId, heavySlices]);
  const task = snapshot?.task ?? null;
  const taskState = snapshot?.taskState ?? null;
  const hasValidator = snapshot?.hasValidator ?? false;
  const validationList = useMemo(() => snapshot?.validations ?? [], [snapshot?.validations]);
  // Per-pass live finding rows for the transcript's validation rows.
  const validationFindingsById = useMemo(
    () => new Map(validationList.map((v) => [v.id, v.findings] as const)),
    [validationList],
  );
  const actionableValidationIds = useMemo(
    () => new Set(validationList.filter((v) => v.canActOnFindings).map((v) => v.id)),
    [validationList],
  );
  // Commit rows the branch reconcile withdrew (an amend's replaced commit, a
  // rebase's dropped one). The transcript strikes them through.
  const artifactList = snapshot?.artifacts;
  const withdrawnCommitIds = useMemo(
    () =>
      new Set(
        (artifactList ?? [])
          .filter((a) => a.type === "commit" && a.refData.rewriteRetired === true)
          .map((a) => a.id),
      ),
    [artifactList],
  );
  // The findings waiting on a person. `TaskEntityChanged` frames invalidate
  // this query, so the composer-slot panel follows every decision write.
  const findingDecisionCards = trpc.task.findingDecisionCards.useQuery({ projectId, taskId });
  const decisionCards = findingDecisionCards.data ?? EMPTY_DECISION_CARDS;
  const codeReviewing = snapshot?.codeReviewing ?? false;
  const codeReviewStale = snapshot?.codeReviewStale ?? false;
  // Per-kind attempt counts (running + completed) backing the "pass N of M"
  // hints on the validate buttons — the next click fires attempt N+1.
  const planAttempts = snapshot?.planAttempts ?? 0;
  const codeAttempts = snapshot?.codeAttempts ?? 0;
  const validationEffort = task?.validationEffort ?? "off";
  const currentResult = snapshot?.currentResult ?? null;

  const chatVerbose = useChatVerbose();

  // Server-side last-used runtime pref
  const { data: savedRuntimePref } = trpc.runtimePref.get.useQuery({ projectId });
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const isCreated = snapshot?.taskState.phase === "setup";
  const pendingPlan = snapshot?.pendingPlan ?? null;
  const askUser = usePendingAskUserQuestion({
    projectId,
    taskId,
    events,
    sliceQuestion: snapshot?.pendingUserQuestion,
    todos: snapshot?.todos,
    questionCommands,
  });
  const { pendingQuestion, questionCommand } = askUser;
  const draftStore = useCommandDraftStore();
  const planOwner = `plan:${pendingPlan?.id ?? "none"}`;
  const [planComments, setPlanComments] = useCommandDraftState<PlanComment[]>(
    planOwner,
    "comments",
    [],
  );
  const [editingCommentId, setEditingCommentId] = useCommandDraftState<string | null>(
    planOwner,
    "editingCommentId",
    null,
  );
  // The chat panel's own switcher state, kept with the plan's draft because the
  // panel unmounts the plan on every Discuss. The plan drawer keeps its own.
  const [chatBodyMode, setChatBodyMode] = useCommandDraftState<ContentMode>(
    planOwner,
    "chatBodyMode",
    "new",
  );
  const planSwitchGuardRef = useRef<PlanSwitchGuard["current"]>(null);
  useEffect(
    () =>
      draftStore.mountHost(planOwner, () => {
        setPlanView("user");
      }),
    [draftStore, planOwner],
  );

  const visibleChatCommands = useMemo(() => {
    const evidence = chatCommandEvidence(taskId, events, task?.eventsVisibleAfterId);
    return (
      [...chatCommands, ...questionCommands, ...planCommands, ...resultCommands]
        .sort((a, b) => a.createdAt - b.createdAt)
        .filter((entry) => !chatCommandHasEvidence(entry, evidence))
        // A Result acceptance in flight shows on the decision button that sent
        // it, not as a row. The row returns once it needs Discard: refused, or
        // after an attempt whose outcome is unknown.
        .filter(
          (entry) =>
            entry.kind !== "reviewResult" ||
            entry.state === "refused" ||
            entry.hadUnknownAttempt === true,
        )
    );
  }, [
    chatCommands,
    questionCommands,
    planCommands,
    resultCommands,
    taskId,
    events,
    task?.eventsVisibleAfterId,
  ]);

  useEffect(() => {
    commandOverlay.observeChat(chatCommandEvidence(taskId, events, task?.eventsVisibleAfterId));
  }, [taskId, events, task?.eventsVisibleAfterId]);

  const previousPlan = snapshot?.previousPlan ?? null;
  const agentList = snapshot?.agents;
  const workflowEnabled = Boolean(task?.workflowId);
  const { data: taskWorkflow, isLoading: workflowLoading } = trpc.workflow.get.useQuery(
    { projectId, id: task?.workflowId ?? "" },
    { enabled: workflowEnabled },
  );

  // -- Runtime list & connected filter ----------------------------------------
  const { data: runtimeList } = trpc.runtime.listForProject.useQuery({ projectId });
  const connectedRuntimes: RuntimeRow[] = useMemo(
    () => (runtimeList ?? []).filter((r) => r.socketConnected),
    [runtimeList],
  );
  const connectedRuntimeIds = useMemo(
    () => new Set(connectedRuntimes.map((r) => r.id)),
    [connectedRuntimes],
  );
  const hasRuntimes = connectedRuntimes.length > 0;

  // -- Coordinator agent detection ---------------------------------------------
  // The coordinator row is resolved by wire name (`findTaskCoordinator`): the
  // workflow's `coordinatorRoleId` can be repointed after spawn, the row's
  // `roleId` cannot.
  const coordinatorRow = useMemo(() => findTaskCoordinator(agentList), [agentList]);
  const liveAgent = useMemo(
    () => liveTaskCoordinator(agentList, connectedRuntimeIds),
    [agentList, connectedRuntimeIds],
  );
  const agentAlive = liveAgent != null;

  // Agents the transcript attributes rows to: own agents plus goal-owned
  // reviewers of this task's passes. Transcript-only — `agentList` stays the
  // task's own agents for every other consumer.
  const transcriptAgents = useMemo(
    () => transcriptAgentRoster(agentList ?? [], validationList),
    [agentList, validationList],
  );

  // Map agentId → wire name for sender labels in transcript
  const agentRoleMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const a of transcriptAgents) {
      map.set(a.id, a.wireName);
    }
    return map;
  }, [transcriptAgents]);

  // Map agentId → avatar identity (role face + instance ordinal). Kept separate
  // from `agentRoleMap` so `buildAgentColorMap` and its mindmap palette
  // contract stay untouched.
  const agentAvatarMap = useMemo(
    () => buildAgentAvatarMap(transcriptAgents, snapshot?.roles ?? []),
    [transcriptAgents, snapshot?.roles],
  );

  // Coordinator agent id for transcript dot color — independent of live state.
  const coordinatorChatAgentId = coordinatorRow?.id ?? null;

  const [selectedDocumentRefs, setSelectedDocumentRefs] = useState<string[]>([]);
  const selectDocument = useCallback((ref: string) => {
    setSelectedDocumentRefs((current) => (current.includes(ref) ? current : [...current, ref]));
  }, []);

  const chatDelivery = useChatDeliveryActions({
    projectId,
    taskId,
    ownerRef: taskId,
    enabled: readiness.actionsConfirmed,
  });

  const resetConversation = trpc.task.resetConversation.useMutation();
  const uncLink = useUncLink();

  // -- Validation passes ----------------------------------------------------
  // The findings body is a body of `UncRefDrawer`; this view only pushes it.
  const openFindings = useCallback(
    (selection: FindingsSelection) => {
      uncLink?.open({ kind: "validation", taskId, selection, findingRef: null }, { projectId });
    },
    [uncLink, projectId, taskId],
  );
  const setSelectedValidationId = useCallback(
    (validationId: string) => {
      openFindings({ validationId });
    },
    [openFindings],
  );
  // The current pending plan's passes, read the way the sidebar dot reads them:
  // queued or running is validating, and the newest terminal pass decides
  // the rest, so a fresh error isn't masked by an earlier success.
  const planSummary = useMemo(
    () => planValidationSummary(validationList, pendingPlan?.id ?? null),
    [validationList, pendingPlan?.id],
  );
  const {
    validating: planValidating,
    completed: completedValidation,
    errored: validationErrored,
    passIds: planPassIds,
  } = planSummary;
  const isGoal = task?.kind === "goal";
  const goalPlanValidationAllowed =
    !isGoal ||
    (pendingPlan?.approvalStatus === "pending" && Boolean(snapshot?.goalPlanValidatorRoleId));
  const hasCompletedCodeReview = validationList.some(
    (v) => v.kind === "result" && v.status === "completed",
  );
  const { data: taskEntity } = useTaskEntity({ projectId, id: taskId });
  const codeDelivery = task?.deliveryCode !== "not_required";
  const resultValidationNoun = codeDelivery ? "Code" : "Result";
  const resultValidation = useResultValidationRequest({
    projectId,
    taskId,
    snapshot,
    currentResult,
    noun: resultValidationNoun,
    onSettled: invalidateSnapshot,
  });
  const onReviewCode = resultValidation.request;

  // -- Agent filter (default = coordinator) -----------------------------------
  // `coordinator` chat mode selects the coordinator as soon as it exists, even
  // when it is the only agent. The user's `team` mode opens unfiltered. The
  // selection is filed under this view's `taskId`, which the provider may not
  // show yet; it applies once the provider renders with that task.
  // Settled once the default was applied, or once a message focus request
  // took the filter over (revealed or landed on a row). One render-visible
  // flag, so the effect below and a waiting focus request never disagree.
  const [filterDefaultSettled, setFilterDefaultSettled] = useState(false);
  const { taskChatMode } = useUserPrefs();

  useEffect(() => {
    if (filterDefaultSettled) return;
    if (taskChatMode === "team") return;
    if (coordinatorRow) {
      selectFilterAgentForTask(taskId, coordinatorRow.id);
      setFilterDefaultSettled(true);
    }
  }, [coordinatorRow, filterDefaultSettled, selectFilterAgentForTask, taskChatMode, taskId]);

  // Who owns the task's narrative in this view. The coordinator's transcript is
  // the task read as a whole, so task-scope rows (status flips, plan verdicts,
  // user chat, validation gates) stay in it; a worker's is its own work, and
  // none of those rows are its doing. Unidentifiable coordinator — no workflow,
  // or a single-agent task the user filtered by hand — keeps everything rather
  // than guessing a view empty.
  const filterOwnsTaskScope =
    coordinatorChatAgentId == null || filterAgentId === coordinatorChatAgentId;

  const uncoverTitles = useMemo(
    () =>
      uncoverTitleIndex(
        events
          .flatMap((ev) =>
            ev.taskId === taskId && ev.payload.type === "McpToolCall" && ev.payload.uncover
              ? [ev.payload.uncover]
              : [],
          )
          .reverse(),
      ),
    [events, taskId],
  );

  const filteredEvents = useMemo(() => {
    const forKind = events.filter((ev) => isEventVisibleForTaskKind(ev, task?.kind));
    return filterAgentId
      ? filterEventsForAgentView(forKind, filterAgentId, { taskScope: filterOwnsTaskScope })
      : forKind;
  }, [events, filterAgentId, filterOwnsTaskScope, task?.kind]);

  // -- Message focus request (`?message=<eventId>`, from the search palette) ---
  // Every appearance of the parameter is a new activation, so a repeat hit on
  // this same page lands again. The request waits for the server's answer
  // (local absence may only mean replay has not got there), for the default
  // agent filter, and for the row to reach `events`; see `messageFocusStep`.
  const searchParams = useSearchParams();
  const messageParam = searchParams.get(TASK_MESSAGE_PARAM);
  const [seenMessageParam, setSeenMessageParam] = useState<string | null>(null);
  const [activationCount, setActivationCount] = useState(0);
  const [focusRequest, setFocusRequest] = useState<MessageFocusRequest | null>(null);
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [targetResolution, setTargetResolution] = useState<MessageTargetResolution | null>(null);
  const [suppressedPlan, setSuppressedPlan] = useState<SuppressedPlan | null>(null);
  const planSliceLoaded = heavySlices.slices.plan !== undefined;
  if (messageParam !== seenMessageParam) {
    setSeenMessageParam(messageParam);
    if (messageParam == null) {
      // The URL no longer asks for a message (history moved): drop the request.
      setFocusRequest(null);
    } else {
      const activation = activationCount + 1;
      setActivationCount(activation);
      setFocusRequest({ taskId, eventId: messageParam, activation });
      setSuppressedPlan({ id: pendingPlan?.id ?? null, resolved: planSliceLoaded });
      if (planView !== "closed") setPlanView("closed");
    }
  }
  if (suppressedPlan && !suppressedPlan.resolved && planSliceLoaded) {
    setSuppressedPlan({ id: pendingPlan?.id ?? null, resolved: true });
  }
  const focusRequestRef = useRef(focusRequest);
  focusRequestRef.current = focusRequest;

  useEffect(() => {
    if (!focusRequest || !TASK_EVENT_ID_RE.test(focusRequest.eventId)) return;
    const answering = { ...focusRequest, attempt: lookupAttempt };
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("message lookup timed out"));
    }, MESSAGE_TARGET_TIMEOUT_MS);
    let live = true;
    trpcVanillaClient.search.messageTarget
      .query(
        { projectId, taskId: focusRequest.taskId, eventId: focusRequest.eventId },
        { signal: controller.signal },
      )
      .then(
        (target) => {
          if (live) {
            setTargetResolution({ ...answering, outcome: target.visible ? "visible" : "absent" });
          }
        },
        () => {
          if (live) setTargetResolution({ ...answering, outcome: "error" });
        },
      )
      .finally(() => {
        clearTimeout(timer);
      });
    return () => {
      live = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [focusRequest, lookupAttempt, projectId]);

  const currentResolution =
    focusRequest &&
    resolvesRequest(targetResolution, focusRequest) &&
    targetResolution.attempt === lookupAttempt
      ? targetResolution
      : null;
  const focusTargetId = focusRequest?.eventId ?? null;
  const targetInEvents = useMemo(
    () => focusTargetId != null && events.some((ev) => ev.id === focusTargetId),
    [events, focusTargetId],
  );
  const targetInFiltered = useMemo(
    () => focusTargetId != null && filteredEvents.some((ev) => ev.id === focusTargetId),
    [filteredEvents, focusTargetId],
  );
  // Settled once the default agent filter cannot change any more. A failed
  // agent slice leaves the transcript unfiltered for good.
  const filterDecided =
    taskChatMode === "team" ||
    heavySlices.sliceStates.agent.error != null ||
    filterDefaultSettled ||
    (heavySlices.slices.agent !== undefined && coordinatorRow == null);
  const focusStep = focusRequest
    ? messageFocusStep({
        request: focusRequest,
        resolution: currentResolution,
        floor: task?.eventsVisibleAfterId ?? null,
        filterDecided,
        inEvents: targetInEvents,
        inFiltered: targetInFiltered,
      })
    : null;

  const settleFocus = useCallback((request: MessageFocusRequest, outcome: "found" | "missing") => {
    const current = focusRequestRef.current;
    if (current?.activation !== request.activation) return;
    setFocusRequest(null);
    stripMessageParam(request.eventId);
    if (outcome === "found") {
      // The landed row stays visible: no late default filter on top of it.
      setFilterDefaultSettled(true);
    } else {
      toast.error("That message is no longer in this conversation");
    }
  }, []);
  const retryLookup = useCallback((request: MessageFocusRequest) => {
    if (focusRequestRef.current?.activation !== request.activation) return;
    setLookupAttempt((attempt) => attempt + 1);
  }, []);

  useEffect(() => {
    if (!focusRequest) return;
    if (focusStep === "missing") settleFocus(focusRequest, "missing");
    else if (focusStep === "unfilter") {
      setFilterDefaultSettled(true);
      selectFilterAgentForTask(taskId, null);
    }
  }, [focusRequest, focusStep, settleFocus, selectFilterAgentForTask, taskId]);

  // Issued for every failed attempt, so a failed Retry offers Retry again.
  // One toast id per attempt: Sonner is still closing the previous toast (an
  // action click closes it), and re-issuing that same id would be swallowed
  // by its removal.
  const failedResolution = focusStep === "error" ? currentResolution : null;
  useEffect(() => {
    if (!failedResolution) return;
    const request: MessageFocusRequest = {
      taskId: failedResolution.taskId,
      eventId: failedResolution.eventId,
      activation: failedResolution.activation,
    };
    const id = `message-target:${String(request.activation)}:${String(failedResolution.attempt)}`;
    toast.error("Couldn't look up that message", {
      id,
      duration: Number.POSITIVE_INFINITY,
      action: {
        label: "Retry",
        onClick: () => {
          retryLookup(request);
        },
      },
    });
    // Dismissed once this attempt is superseded: retried, settled or replaced.
    return () => {
      toast.dismiss(id);
    };
  }, [failedResolution, retryLookup]);

  const transcriptFocusRequest = useMemo(
    () => (focusStep === "focus" ? focusRequest : null),
    [focusStep, focusRequest],
  );

  const deliveryPaused =
    taskState?.pausedAt != null ||
    (selectTaskStatusAgent(agentList, filterAgentId, liveAgent)?.executionPaused ?? false);

  // Every transcript row is handed these, and `ChatTranscriptEventRow` is
  // `memo()`d — an inline lambda here would hand a thousand rows a new prop on
  // every render and defeat it.
  const interruptAndSend = useCallback(() => {
    if (!deliveryPaused && readiness.canControlAgents && liveAgent)
      wsSend(serializeUiWsMessage({ type: "interruptAgent", agentId: String(liveAgent.id) }));
  }, [liveAgent, wsSend, readiness.canControlAgents, deliveryPaused]);
  const openValidation = useCallback(
    (ev: { validationId: string }) => {
      setSelectedValidationId(ev.validationId);
    },
    [setSelectedValidationId],
  );

  // -- Transcript events ------------------------------------------------------
  // Projected incrementally: a row object survives by reference across every
  // journal hydrate, catch-up frame and live event that does not change it, so
  // appending one event re-renders one row rather than the whole transcript.
  // Reset on the same inputs the journal re-hydrates on (`taskId`,
  // `chatVerbose`) — a different history is a different cache.
  // `taskId` is a RESET signal, not an input to the factory — the lint rule
  // reads it as unnecessary because the callback does not close over it.
  const verbosity = chatVerbose ? "verbose" : "concise";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const projector = useMemo(() => createTranscriptProjector(verbosity), [taskId, verbosity]);
  const projectedTranscriptEvents = useMemo(
    () => projector.project(filteredEvents),
    [projector, filteredEvents],
  );
  // A Result's own transcript card carries its summary from submission
  // through acceptance (see `result-row.tsx`); no post-acceptance summary is
  // spliced in after the fact.

  // -- Agent status (scoped to selected agent, fallback coordinator) -----------
  const coordinatorAgentId = coordinatorChatAgentId ?? liveAgent?.id ?? null;
  const statusAgent = useMemo(
    () => selectTaskStatusAgent(agentList, filterAgentId, liveAgent),
    [agentList, filterAgentId, liveAgent],
  );
  const executionPaused = statusAgent?.executionPaused ?? false;
  const statusAgentId = statusAgent?.id ?? null;
  // A pending start/stop names the status agent's next state, so it replaces
  // the state label in the status line.
  const agentCommandLabels = useTaskAgentCommandLabels(taskId);
  const statusCommandLabel =
    executionPaused || statusAgentId == null
      ? null
      : (agentCommandLabels.get(`agent:${String(statusAgentId)}`) ?? null);

  // The agent row's own state, the same value the right sidebar's agent chip
  // draws. Events only supply the working detail and its elapsed counter: a
  // fold over them misses every control-plane write (a question blocking the
  // agent, a Slack message waking it), so it drifted from the chip.
  const agentState: AgentDisplayState | null = statusAgent
    ? agentDisplayState(statusAgent, runtimeList)
    : null;

  useEffect(() => {
    if (agentList) reconcileSpawnProgressAgents(agentList);
  }, [agentList, spawnProgress, reconcileSpawnProgressAgents]);

  // Catch-up detection: the `/ws/ui` backlog replays every event on
  // connect; on a slow link that can take a while, during which the
  // event-derived agent state reflects only the last *received* event (a stale
  // "WORKING"), not the live state. Compare the latest received event id against
  // `snapshot.latestEventId` (the id of the most recent event the chat will
  // receive). `isTaskChatCaughtUp` degrades safely — a failed snapshot or a dead
  // socket never leaves the chat stuck on the loading placeholder.
  // The snapshot's target can be a delta the replay or merge strips; the raw
  // head (and the replay marker's `head`) still reaches it.
  const renderedTailId = events.at(-1)?.id ?? null;
  const latestReceivedEventId =
    receivedHeadId !== null && (renderedTailId === null || receivedHeadId > renderedTailId)
      ? receivedHeadId
      : renderedTailId;
  const caughtUp = isTaskChatCaughtUp({
    snapshotPending: !snapshotBase,
    latestEventId: snapshot?.latestEventId,
    latestReceivedEventId,
    wsConnectionState: connectionState,
  });

  // A cached `latestEventId` can be stale-low, so `caughtUp` alone reads true
  // the moment the journal restores. The visit's own replay completing, and
  // every mounted slice settling, is what makes the view current.
  const { pendingPaths, whenSettled } = useTaskSyncPending({ projectId, taskId });
  const visitReplayDone = visitReplay.taskId === taskId && visitReplay.done;
  const conversationPending = !visitReplayDone || !caughtUp;
  const syncParts = taskSyncParts({ conversationPending, pendingPaths });
  // Latched per mount: once the visit synced, only the conversation falling
  // behind again shows Syncing; a frame's slice refresh does not. The latch
  // effect is declared after the replay-driven invalidations below.
  const [synced, setSynced] = useState(false);
  const syncSettled = syncParts.length === 0;
  // Until the latch arms, the line stays up even across a pass with nothing
  // published pending: the latch, not the published list, ends the visit's sync.
  const showSync = !synced || !caughtUp;

  const workingActivity = useMemo(
    () => latestWorkingActivityFromUiEvents(events, statusAgentId),
    [events, statusAgentId],
  );

  // The status line holds a retracted tool label briefly; the question panel
  // keeps reading the raw activity.
  const displayedActivity = useDisplayedWorkingActivity(workingActivity, {
    agentId: statusAgentId,
    tailId: renderedTailId,
    settled: caughtUp && connectionState === "open",
  });

  const askingQuestions = useMemo(
    () => askingUserQuestions(workingActivity?.activity ?? null),
    [workingActivity],
  );

  const askingAgentId = useMemo(() => latestAskingUserAgentId(events), [events]);

  const handleProvideAnswers = useCallback(
    (answers: WireQuestionAnswer[], requestId: string): boolean => {
      if (!askingAgentId) return false;
      return wsSend(
        serializeUiWsMessage({
          type: "provideAnswers",
          requestId,
          agentId: askingAgentId,
          answers,
        }),
      );
    },
    [wsSend, askingAgentId],
  );

  const feedbackData = useMemo(() => latestFeedbackRequest(events), [events]);

  const handleProvideFeedback = useCallback(
    (agentId: string, option: string) => {
      if (!readiness.canControlAgents) return;
      wsSend(serializeUiWsMessage({ type: "provideFeedback", agentId, option }));
    },
    [wsSend, readiness.canControlAgents],
  );

  const { onOpenTerminal, terminal } = useAgentTerminal(wsSend, setOnPtyOutput);
  const errorDetail = useMemo(
    () =>
      statusAgent?.state === "errored" &&
      statusAgent.errorType === "spawn_failed" &&
      isFirstStartProvisionGuidance(statusAgent.lastErrorMessage)
        ? { detail: "spawn_failed", providerMessage: statusAgent.lastErrorMessage }
        : latestErrorDetailFromUiEvents(events, statusAgentId),
    [
      events,
      statusAgentId,
      statusAgent?.state,
      statusAgent?.errorType,
      statusAgent?.lastErrorMessage,
    ],
  );
  const spawnRetryAt = useMemo(
    () => latestSpawnRetryFromUiEvents(events, statusAgentId),
    [events, statusAgentId],
  );
  const codexAuthState = useMemo(
    () => (statusAgent ? latestCodexAuthState(events, statusAgent.id) : null),
    [events, statusAgent],
  );
  const taskRuntime = snapshot?.runtime;
  const agentRuntime = runtimeList?.find((runtime) => runtime.id === statusAgent?.runtimeId);
  const preparingToolchains = useToolchainsPreparing(
    taskRuntime && taskRuntime.id === statusAgent?.runtimeId
      ? taskRuntime.connected && (agentRuntime?.socketConnected ?? true)
        ? taskRuntime
        : null
      : agentRuntime?.socketConnected
        ? agentRuntime
        : null,
  );

  const statusButtons = useMemo((): ReactNode => {
    // Dev-server (green globe) and Playwright (violet monitor) indicators, only
    // while the live process that hosts them is still running.
    const preview = statusAgent
      ? agentPreviewControls(statusAgent, connectedRuntimeIds)
      : { devServer: false, playwright: false };
    const devServerBtn =
      statusAgent && preview.devServer ? <DevServerPreviewDialog agentId={statusAgent.id} /> : null;
    const playwrightBtn =
      statusAgent && preview.playwright ? (
        <PlaywrightPreviewDialog agentId={statusAgent.id} />
      ) : null;

    // The two indicators stay inline — they only exist when the agent HAS one
    // running, so they carry a presence signal a menu item would hide. Every
    // actual action lives in the menu.
    return statusAgent ? (
      <>
        {devServerBtn}
        {playwrightBtn}
        <AgentActionsMenu
          agent={statusAgent}
          projectId={projectId}
          taskId={taskId}
          runtimeConnected={connectedRuntimes.some((r) => r.id === statusAgent.runtimeId)}
          displayState={agentState}
          wsSend={wsSend}
          setOnPtyOutput={setOnPtyOutput}
          onOpenTerminal={onOpenTerminal}
        />
      </>
    ) : null;
  }, [
    statusAgent,
    connectedRuntimeIds,
    connectedRuntimes,
    projectId,
    taskId,
    agentState,
    wsSend,
    setOnPtyOutput,
    onOpenTerminal,
  ]);

  /**
   * The status block, in two parts because they take different widths.
   *
   * `line` is one or two short rows and shares its row with the attention
   * actions (Review plan, Validate code, the terminal chip). `panel` is a full
   * interactive surface — an `ask_user` question, a Codex auth flow, a feedback
   * prompt — and takes the whole column, starting below both.
   *
   * They must stay separate. The actions are `shrink-0` and sit in a flex row,
   * so anything sharing their row loses that width for its entire height: two
   * buttons are roughly half a phone's width, which is survivable for a line of
   * status text and crushes a panel.
   */
  const status = useMemo((): { line?: ReactNode; panel?: ReactNode } => {
    const startDetail =
      agentState === "starting" && statusAgent
        ? {
            ...startingDetail(statusAgent, spawnProgress.get(statusAgent.id)),
            waitingForToolchains: preparingToolchains,
          }
        : undefined;

    // ask_user (MCP coordinator tool) wins over the Claude TUI AskUserQuestion
    // when both are present — coords use the MCP tool, so an inline panel for
    // the pending DB-backed question is the right surface.
    if (pendingQuestion) {
      const accessRequest = pendingQuestion.documentAccess;
      const channelRequest = pendingQuestion.channelAttachment;
      return {
        line: buildAgentStatusLine(
          agentState,
          questionCommand?.label ??
            (accessRequest
              ? "Waiting for your access decision"
              : channelRequest
                ? "Waiting for your channel attachment decision"
                : "Waiting for your answer"),
          statusButtons,
          undefined,
          undefined,
          statusCommandLabel,
          startDetail,
        ),
        panel: questionCommand ? null : accessRequest ? (
          <DocumentAccessPanel
            projectId={projectId}
            taskId={taskId}
            question={{
              seq: pendingQuestion.seq,
              targetUser: pendingQuestion.targetUser,
              documentAccess: accessRequest,
            }}
            isPending={askUser.isPersisting}
            onAnswer={(answers) => askUser.answer(pendingQuestion, answers)}
          />
        ) : channelRequest ? (
          <ChannelAttachmentPanel
            projectId={projectId}
            taskId={taskId}
            question={{
              seq: pendingQuestion.seq,
              targetUser: pendingQuestion.targetUser,
              channelAttachment: channelRequest,
            }}
            isPending={askUser.isPersisting}
            onAttach={(refs) => askUser.answer(pendingQuestion, ["Attached channels."], refs)}
            onDismiss={() => askUser.dismiss(pendingQuestion, "Channel attachment dismissed.")}
          />
        ) : (
          <AskingUserPanel
            kind="ask_user"
            question={pendingQuestion}
            projectId={projectId}
            taskId={taskId}
            offerJoinableRoles
            repoUrl={project?.repoUrl}
            defaultBranch={task?.baseBranch ?? project?.defaultBranch}
            isPending={askUser.isPersisting}
            onAnswer={(answers) => askUser.answer(pendingQuestion, answers)}
            onDismiss={(message) => askUser.dismiss(pendingQuestion, message)}
          />
        ),
      };
    }

    // Findings waiting on the user — a pending decision or an open dispute —
    // take the same slot an `ask_user` question does: sticky beside the
    // composer, never over the transcript. `ask_user` wins when both are
    // present, since it already blocks the agent.
    if (decisionCards.length > 0) {
      return {
        line: buildAgentStatusLine(
          agentState,
          "Waiting for your decision",
          statusButtons,
          undefined,
          undefined,
          statusCommandLabel,
          startDetail,
        ),
        panel: <FindingDecisionPanel projectId={projectId} taskId={taskId} cards={decisionCards} />,
      };
    }

    // Still streaming the WS backlog — the event-derived state below can't be
    // trusted yet, so no agent status or question panel renders; the Syncing
    // line takes the slot. `pendingQuestion` above is server truth (snapshot)
    // and is intentionally shown even mid-catch-up.
    if (!caughtUp && agentState !== "starting") return {};

    if (askingQuestions) {
      return {
        line: buildAgentStatusLine(
          agentState,
          questionCommand?.label ?? "Waiting for your answer",
          statusButtons,
          undefined,
          undefined,
          statusCommandLabel,
          startDetail,
        ),
        panel: (
          <AskingUserPanel
            kind="tui"
            questions={askingQuestions}
            projectId={projectId}
            taskId={taskId}
            offerJoinableRoles
            provideAnswersAck={provideAnswersAck}
            connectionState={connectionState}
            onSubmit={handleProvideAnswers}
          />
        ),
      };
    }

    const detail =
      agentState === "working" && displayedActivity?.activity
        ? formatWorkingActivityLabel(displayedActivity.activity)
        : null;
    const line = buildAgentStatusLine(
      agentState,
      detail,
      statusButtons,
      errorDetail,
      displayedActivity?.since ?? null,
      statusCommandLabel,
      startDetail,
      executionPaused ? null : spawnRetryAt,
      displayedActivity?.held ?? false,
    );
    if (statusAgent && isAgentAuthFailure(agentState, errorDetail)) {
      return {
        line,
        panel: (
          <AgentAuthPanel
            key={statusAgent.id}
            projectId={projectId}
            taskId={taskId}
            agent={statusAgent}
            errorDetail={errorDetail}
            authState={codexAuthState}
            onOpenTerminal={onOpenTerminal}
          />
        ),
      };
    }
    if (feedbackData) {
      return {
        line,
        panel: (
          <>
            {/*
            Keyed by event id: Claude's survey is two prompts in sequence, and
            answering the first swaps in the second. Without a key the panel
            keeps its latched `submitted` state and the second prompt renders as
            "Feedback submitted" instead of asking its question.
          */}
            <FeedbackPanel
              disabled={!readiness.canControlAgents}
              key={feedbackData.id}
              request={feedbackData.request}
              onSubmit={(option) => {
                handleProvideFeedback(feedbackData.agentId, option);
              }}
            />
          </>
        ),
      };
    }
    return { line };
  }, [
    readiness.canControlAgents,
    statusButtons,
    caughtUp,
    agentState,
    displayedActivity,
    askingQuestions,
    provideAnswersAck,
    connectionState,
    pendingQuestion,
    decisionCards,
    onOpenTerminal,
    preparingToolchains,
    handleProvideAnswers,
    handleProvideFeedback,
    feedbackData,
    errorDetail,
    spawnRetryAt,
    statusAgent,
    projectId,
    taskId,
    project?.repoUrl,
    project?.defaultBranch,
    task?.baseBranch,
    askUser,
    codexAuthState,
    questionCommand,
    spawnProgress,
    statusCommandLabel,
    executionPaused,
  ]);
  // The Syncing line keeps the agent controls of whichever line it stands in for.
  const syncStatusLine = showSync
    ? buildTaskSyncStatusLine({
        actions: status.line == null ? undefined : statusButtons,
        parts: taskSyncShownParts({ synced, syncParts }),
        pendingPaths: pendingPaths.join(","),
        conversationPending,
      })
    : null;
  const statusSlotLine = syncStatusLine ?? status.line;

  // -- Load previous session callback -----------------------------------------
  // Its identity is the history scope: `ChatTranscript` drops loaded history
  // when any of these change, so a filtered or re-verbosed view never shows
  // rows from the old one.
  const loadPreviousSession = useCallback(
    async (beforeEventId: string): Promise<UiEventWire[]> => {
      const wireEvents = await utils.task.loadPreviousSession.fetch({
        projectId,
        taskId,
        beforeEventId,
        verbose: chatVerbose,
      });
      const forKind = wireEvents.filter((ev) => isEventVisibleForTaskKind(ev, task?.kind));
      return filterAgentId
        ? filterEventsForAgentView(forKind, filterAgentId, { taskScope: filterOwnsTaskScope })
        : forKind;
    },
    [
      projectId,
      taskId,
      chatVerbose,
      filterAgentId,
      filterOwnsTaskScope,
      utils.task.loadPreviousSession,
      task?.kind,
    ],
  );

  // -- Resolve effective runtime -----------------------------------------------
  const effectiveRuntimeId = useMemo(() => {
    if (prefs.runtimeId && connectedRuntimes.some((r) => r.id === prefs.runtimeId)) {
      return prefs.runtimeId;
    }
    return connectedRuntimes[0]?.id ?? null;
  }, [prefs.runtimeId, connectedRuntimes]);

  // The coordinator start a send needs, resolved from the current task state;
  // a refused message's Retry resolves it again, since the runtime choice or
  // the coordinator may have changed since.
  const resolveCoordinatorStart = useCallback(():
    | { kind: "refused"; reason: string; detail: string }
    | { kind: "ok"; preparation: CoordinatorStart | undefined } => {
    const gate = chatSendGate({
      taskState: snapshot?.taskState ?? null,
      agents: agentList,
      runtimes: runtimeList ?? [],
    });
    if (gate.kind === "refused") return gate;
    return {
      kind: "ok",
      preparation:
        gate.kind === "start"
          ? {
              projectId,
              taskId,
              adapterType: prefs.adapterId,
              model: prefs.model,
              effort: prefs.effort,
              runtimeId: effectiveRuntimeId ?? undefined,
              action: gate.action,
              commandId: crypto.randomUUID(),
            }
          : undefined,
    };
  }, [
    snapshot?.taskState,
    agentList,
    runtimeList,
    projectId,
    taskId,
    prefs.adapterId,
    prefs.model,
    prefs.effort,
    effectiveRuntimeId,
  ]);
  const retryCommand = useEventCallback((commandId: string) => {
    const start = resolveCoordinatorStart();
    if (start.kind === "refused") {
      toast.error(`Message not sent: ${start.reason}`, { description: start.detail });
      return;
    }
    void outbox.retry(commandId, {
      preparation: start.preparation ? jsonPayload(start.preparation) : undefined,
    });
  });

  // -- Composer ---------------------------------------------------------------
  // `composerText` comes from the composer, which reads the editor itself. NOT
  // from `draft`: that is React state behind Milkdown's 200ms debounce, so a
  // send pressed right after a keystroke sent the message without it.
  const send = useCallback(
    async (composerText: string, channelRefs: ForgeChannelRef[] = []) => {
      const text = composerText.trim();
      if (!text || !readiness.canSend || commandPersisting) return false;

      // /new or /clear → reset conversation
      if (text === "/new" || text === "/clear") {
        clearDraft();
        setSelectedDocumentRefs([]);
        try {
          await resetConversation.mutateAsync({ projectId, taskId });
          void invalidateSnapshot();
        } catch (e) {
          const msg = errorText(e, "Failed to reset");
          toast.error(msg);
        }
        return;
      }

      if (channelRefs.length > 20) {
        toast.error("Attach at most 20 channels per message");
        return false;
      }
      const documentRefs = selectedDocumentRefs;
      setCommandPersisting(true);

      try {
        const start = resolveCoordinatorStart();
        if (start.kind === "refused") {
          toast.error(`Message not sent: ${start.reason}`, { description: start.detail });
          return false;
        }
        const result = await submitCommand({
          kind: "sendCoordinatorInput",
          draft: {
            values: { text, documentRefs, channelRefs: channelRefs.map((ref) => ({ ...ref })) },
          },
          projectId,
          taskId,
          ownerRef: taskId,
          surface: "chat",
          label: text,
          input: {
            projectId,
            taskId,
            text,
            commandId: crypto.randomUUID(),
            documentRefs: documentRefs.length > 0 ? documentRefs : undefined,
            channelRefs: channelRefs.length > 0 ? channelRefs : undefined,
          },
          preparation: start.preparation,
        });
        if (!result.ok) return false;
        setSelectedDocumentRefs((current) => current.filter((ref) => !documentRefs.includes(ref)));
        return true;
      } catch (error) {
        toast.error("Message not sent", {
          description: errorText(error, "Could not submit message"),
        });
        return false;
      } finally {
        setCommandPersisting(false);
      }
    },
    [
      readiness.canSend,
      commandPersisting,
      clearDraft,
      selectedDocumentRefs,
      projectId,
      taskId,
      resolveCoordinatorStart,
      submitCommand,
      resetConversation,
      invalidateSnapshot,
    ],
  );

  // Every handler the composer gets goes through `useEventCallback`. `send`
  // alone depends on the snapshot and on three tRPC mutation objects, all of
  // which are new on every render, so passing it straight through would rebuild
  // the composer's props on each of the many renders a working agent causes and
  // make `memo(ChatComposer)` a no-op.
  const onSend = useEventCallback((text: string, channelRefs?: ForgeChannelRef[]) =>
    send(text, channelRefs),
  );

  const managerRuntimeOnline =
    task?.kind !== "manager" ||
    (runtimeList ?? []).some(
      (runtime) =>
        (!task.runtimeId || runtime.id === task.runtimeId) &&
        runtimePresencePlaceable(runtimePresenceLabel(runtime)),
    );
  const sendReady = readiness.canSend && managerRuntimeOnline;
  const sendAllowedRef = useRef(sendReady);
  useInsertionEffect(() => {
    sendAllowedRef.current = sendReady;
  }, [sendReady]);
  const canSend = useCallback(() => sendAllowedRef.current, []);

  const handleNewConversation = useEventCallback(async () => {
    if (!readiness.canSend) return;
    try {
      await resetConversation.mutateAsync({ projectId, taskId });
      void invalidateSnapshot();
    } catch (e) {
      const msg = errorText(e, "Failed to reset");
      toast.error(msg);
    }
  });

  // -- Prefs: derive from live agent config or workflow coordinator config -----
  // Priority: live agent's agentConfig > workflow coordinator role > defaults.
  // Only runtimeId is persisted to localStorage.
  const workflowSettled = !workflowEnabled || !workflowLoading;

  useEffect(() => {
    // Wait for the task snapshot to load before deriving prefs. On client-side
    // navigation `savedRuntimePref` (project-scoped) is already cached, so
    // without this guard the effect would run while `task` is still null —
    // `workflowEnabled` would read false, `taskWorkflow` would be undefined, and
    // prefs would be locked to defaults (sonnet) before the workflow coordinator
    // config arrives.
    if (
      !task ||
      heavySlices.slices.taskMeta === undefined ||
      heavySlices.slices.agent === undefined
    )
      return;
    if (!workflowSettled) return;
    if (savedRuntimePref === undefined) return; // still loading
    queueMicrotask(() => {
      const ac = liveAgent?.agentConfig;

      if (prefsInitialized.current && !ac) {
        // Runtime went offline / agent gone — preserve adapter+model to avoid
        // resetting the user's selection back to defaults (e.g. opus → sonnet).
        // Only sync runtimeId which can legitimately change.
        setPrefs((prev) => ({ ...prev, runtimeId: savedRuntimePref.runtimeId }));
        return;
      }

      // Live agent config takes priority over workflow preset
      const ca = taskWorkflow?.coordinatorAgent;
      const cfg = ac ?? ca;
      setPrefs({
        runtimeId: savedRuntimePref.runtimeId,
        adapterId: cfg && isRuntimeAdapterType(cfg.type) ? cfg.type : defaultAgentPrefs.adapterId,
        model: cfg?.model ?? defaultAgentPrefs.model,
        effort: cfg?.effort,
      });
      prefsInitialized.current = true;
    });
  }, [
    projectId,
    task,
    workflowSettled,
    taskWorkflow,
    liveAgent,
    savedRuntimePref,
    heavySlices.slices.taskMeta,
    heavySlices.slices.agent,
  ]);

  const artifactEventsSeen = useRef<{ taskId: string; ids: Set<string> }>({
    taskId,
    ids: new Set(),
  });

  // -- Invalidate sidebar artifacts on events that touch refData -------------
  // ArtifactCreated covers new artifacts (PR opened, commit pushed, etc.).
  // The Webhook* events below update the existing PR artifact's refData (CI
  // dot, merge_conflict flag) — without invalidating here, the sidebar
  // would show stale status until something else triggers a refetch.
  useEffect(() => {
    if (!journalHydrated) return;
    if (artifactEventsSeen.current.taskId !== taskId)
      artifactEventsSeen.current = { taskId, ids: new Set() };
    const selection = selectTaskArtifactInvalidation({
      events,
      journalHydrated,
      maxJournalEventId,
      seenEventIds: artifactEventsSeen.current.ids,
    });
    for (const id of selection.observedEventIds) artifactEventsSeen.current.ids.add(id);
    if (selection.invalidateArtifacts)
      void utils.task.artifactSlice.invalidate({ projectId, taskId });
  }, [events, journalHydrated, maxJournalEventId, utils.task.artifactSlice, projectId, taskId]);

  // Runs after the effect above in the same commit, and re-reads the live
  // pending list, so a refetch the final replay batch started holds the latch.
  useEffect(() => {
    if (!syncSettled || synced) return;
    return whenSettled(() => {
      setSynced(true);
    });
  }, [syncSettled, synced, whenSettled]);

  const uploadScope = useMemo(() => ({ type: "task" as const, taskId }), [taskId]);

  const handleClearDocuments = useEventCallback(() => {
    setSelectedDocumentRefs([]);
  });
  // A document stays attached while a pill for it is in the draft.
  const dropRemovedDocumentRefs = useCallback((hrefs: string[]) => {
    setSelectedDocumentRefs((current) => {
      const next = current.filter((ref) => !hrefs.includes(ref));
      return next.length === current.length ? current : next;
    });
  }, []);

  // The restart confirmation, rebuilt only when the agent's liveness changes.
  // Inline JSX here would be a new `trailing` node on every render, which the
  // composer's memo compares by identity.
  const composerTrailing = useMemo(
    () =>
      agentAlive && hasRuntimes ? (
        <ComposerRestartControl onRestart={handleNewConversation} />
      ) : null,
    [agentAlive, hasRuntimes, handleNewConversation],
  );

  // Stable object so `PlanApprovalView` sees one identity across renders.
  const planDraft = useMemo(
    () => ({
      comments: planComments,
      setComments: setPlanComments,
      editingCommentId,
      setEditingCommentId,
    }),
    [planComments, editingCommentId, setPlanComments, setEditingCommentId],
  );

  const titleInput = useTaskChatTitle({
    canEditTitle: readiness.canEditTitle,
    editedTitle: headerUi.editedTitle,
    projectId,
    serverTitle: task?.title ?? "",
    setUi: setHeaderUi,
    taskId,
  });
  const taskHeader = task ? (
    <TaskChatHeader
      projectId={projectId}
      taskId={taskId}
      task={task}
      repoUrl={project?.repoUrl}
      defaultBranch={project?.defaultBranch}
      ui={headerUi}
      setUi={setHeaderUi}
      titleInput={titleInput}
    />
  ) : null;

  // The full-screen plan follows the COORDINATOR, whatever agent the transcript
  // is filtered to. It auto-opens once per Plan when awaiting user approval
  // on coordinator idle. Validation, coordinator work, or an `ask_user` question
  // yields to the collapsed status line; becoming ready again does not reopen it.
  // Attention stays `unknown` until every input that can make the plan yield
  // has loaded (agents, the workflow's coordinator role, the question bound by
  // `task.actions`), so a late slice cannot consume the one-time open.
  const awaitingPlanApproval = planAwaitingUserApproval(taskState);
  const coordinatorAgent = selectTaskStatusAgent(agentList, null, liveAgent);
  const planAttentionReady =
    composerReady &&
    heavySlices.slices.agent !== undefined &&
    heavySlices.slices.taskMeta !== undefined &&
    heavySlices.sliceStates.actions.data !== undefined &&
    workflowSettled;
  {
    // React pattern for resetting state on prop change: setState during render.
    const pid = pendingPlan?.id ?? null;
    let view = planView;
    if (pid !== lastSeenPlanIdRef.current) {
      lastSeenPlanIdRef.current = pid;
      view = "closed";
    }
    view = nextPlanView({
      view,
      hasPlan: pid != null,
      awaitingApproval: awaitingPlanApproval,
      attention: planAttention({
        inputsReady: planAttentionReady,
        coordinatorState: coordinatorAgent?.state ?? null,
        questionPending: pendingQuestion != null,
      }),
      shown: pid != null && hasShownPlan(pid),
      suppressAuto: planSuppressed({
        requestActive: focusRequest != null,
        suppressed: suppressedPlan,
        pendingPlanId: pid,
      }),
    });
    if (view !== planView) setPlanView(view);
  }
  // Any opening spends the Plan's one-time auto-open, so an explicit close of a
  // user-opened Plan is not undone by the next idle.
  const shownPlanId = planView !== "closed" ? (pendingPlan?.id ?? null) : null;
  useEffect(() => {
    if (shownPlanId) markPlanShown(shownPlanId);
  }, [shownPlanId]);
  const planExpanded = composerReady && pendingPlan != null && planView !== "closed";

  // The task is gone or out of reach: `task.snapshot` answers `null` for a task
  // outside the project and `NOT_FOUND` without membership. The route resolved
  // it from cached data, so this is where lost access surfaces. A normalized
  // `null` only mirrors that server answer; a task missing from the entity
  // cache reads as `undefined` while the snapshot refetches.
  if (
    (snapshotBaseSettled && snapshotBase === null) ||
    snapshotBaseError?.data?.code === "NOT_FOUND"
  ) {
    notFound();
  }
  // The full-page wait belongs only to the snapshot base. Slice waits stay local.
  if (snapshotBaseError && !snapshotBase) {
    return (
      <div className="surface-page flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="flex flex-col gap-3">
          <TaskNavigationComplete />
          <p className="text-sm text-danger">Task details could not be loaded.</p>
          <Button variant="outline" size="sm" onClick={() => void retryTaskDetail()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }
  if (!snapshotBase) return <TaskPageSkeleton data-testid="task-chat-loading" />;
  if (isCreated) {
    return <TaskSetupView projectId={projectId} taskId={taskId} />;
  }

  const isSending = commandPersisting;
  // Composer only delivers to the coordinator. When the user filters the
  // transcript to a non-coordinator agent, hide the composer so they can't
  // type into a dead-end. Status line stays visible.
  const composerHiddenByFilter =
    filterAgentId != null && coordinatorAgentId != null && filterAgentId !== coordinatorAgentId;
  // Who may start a Result review pass, and when. A parked review with a Result
  // keeps the control: admitting the pass wakes the coordinator. Code work
  // needs its repository; Other and Collab work validates the Result itself
  // (`taskSupportsValidation`). A Result whose automatic round still waits
  // for the coordinator's review dream (`resultValidationOwed`) keeps the
  // control disabled: a manual pass would discharge that round.
  // Without a validator there is no one to run the pass, so the button hides
  // entirely (the subagent fallback is gone with the validation refactor).
  //
  // A pass already having run does NOT close this: the user decides how many
  // reviews the deliverable gets, so the control stays for the whole
  // deliverable-assessment window and starts attempt N+1 each click. Neither
  // does `validationEffort` — the dial bounds the automatic gates only, and a
  // manual pass past the budget shows a bare `pass N` hint.
  const canValidateCode =
    task != null &&
    hasValidator &&
    snapshot != null &&
    (codeDelivery
      ? showGitControls({ deliveryCode: task.deliveryCode, repoUrl: project?.repoUrl ?? null })
      : taskSupportsValidation(task)) &&
    snapshot.taskState.phase === "assess" &&
    (snapshot.taskState.assessMode === "deliverable" ||
      (snapshot.taskState.assessMode === "dormant" && snapshot.resultReviewTarget != null));
  // Attention control — one split button floated right of the status line,
  // naming what the task waits on. Its primary opens the surface that owns the
  // decision (the plan panel, the Result drawer); the upward chevron holds the
  // validation pass for the same target, and for a Result also Accept and
  // Accept and merge (`ResultReviewStatusButton`). A pending plan reaching
  // this line is always a collapsed one: `planExpanded` replaces the whole
  // transcript.
  //
  // Amber with the ping while the decision is the user's. Every menu action
  // spins the primary from the click: a requested, queued or running pass keeps
  // it neutral with a spinner; a Result decision being sent keeps the amber and
  // names itself on the same button.
  const codeValidateDisabled =
    taskEntity?.resultValidationOwed === true ||
    !readiness.canRetryResult ||
    !readiness.canControlAgents ||
    !readiness.isSliceConfirmed("task.validationSlice");
  const validateObject = codeDelivery ? "code" : "result";
  const codeValidateLabel = codeReviewing
    ? `Validating ${validateObject} (${validationAttemptHint(Math.max(codeAttempts, 1), validationEffort)})`
    : `Validate ${validateObject} (${validationAttemptHint(codeAttempts + 1, validationEffort)})${
        hasCompletedCodeReview && codeReviewStale ? " · code changed" : ""
      }`;
  const codeValidateItem: SplitButtonAction = {
    key: "validate-code",
    label: codeValidateLabel,
    onSelect: onReviewCode,
    disabled: codeValidateDisabled || resultValidation.isPending || codeReviewing,
    testId: "status-validate-code",
  };
  const reviewTarget = snapshot?.resultReviewTarget ?? null;
  const hasPlanValidator = isGoal ? goalPlanValidationAllowed : hasValidator;
  const planValidationUnavailable =
    pendingPlan != null && snapshot?.planValidationUnavailable?.planId === pendingPlan.id;
  const planChip = planValidationChip({
    summary: planSummary,
    unavailable: planValidationUnavailable,
  });
  const attentionActions = pendingPlan ? (
    <>
      {/* The plan pass's outcome sits beside the control; a running pass is the
          primary's spinner instead. */}
      {planChip === "validated" && completedValidation ? (
        <button
          type="button"
          onClick={() => {
            setSelectedValidationId(completedValidation.id);
          }}
          className="chip done cursor-pointer transition-colors hover:brightness-95"
        >
          ✓ Validated
        </button>
      ) : planChip === "failed" ? (
        <span className="chip error">Validation failed</span>
      ) : null}
      <PlanReviewStatusButton
        projectId={projectId}
        taskId={taskId}
        planId={pendingPlan.id}
        isGoal={isGoal}
        validationAllowed={goalPlanValidationAllowed}
        snapshot={snapshot}
        planPassIds={planPassIds}
        onSettled={invalidateSnapshot}
        awaitingApproval={awaitingPlanApproval}
        hasValidator={hasPlanValidator}
        planValidating={planValidating}
        validationFailed={validationErrored || planValidationUnavailable}
        planAttempts={planAttempts}
        validationEffort={validationEffort}
        cancelRoundId={
          snapshot?.browserValidationGates?.plan?.planId === pendingPlan.id
            ? (snapshot.browserValidationGates.plan.gate.postCancellation?.roundId ?? null)
            : null
        }
        onOpen={() => {
          setPlanView("user");
        }}
      />
    </>
  ) : reviewTarget && currentResult ? (
    <ResultReviewStatusButton
      projectId={projectId}
      taskId={taskId}
      result={currentResult}
      reviewTarget={reviewTarget}
      codeValidateItem={canValidateCode ? codeValidateItem : null}
      codeReviewing={codeReviewing}
      onSettled={invalidateSnapshot}
      onOpen={() => {
        uncLink?.open(
          {
            kind: "result",
            taskId,
            resultId: currentResult.id,
            attemptId: reviewTarget.attemptId,
            itemRef: null,
          },
          { projectId },
        );
      }}
    />
  ) : canValidateCode ? (
    <SplitButton
      size="sm"
      variant="outline"
      primaryLabel={codeValidateLabel}
      primaryPending={resultValidation.isPending || codeReviewing}
      primaryDisabled={codeValidateItem.disabled}
      onPrimary={onReviewCode}
      items={[]}
      testIdPrefix="status-validate-code"
    />
  ) : null;

  return (
    <div
      className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="task-chat-view"
      data-message-target={focusRequest ? (currentResolution?.outcome ?? "pending") : undefined}
    >
      {terminal}
      <TaskNavigationComplete />
      {(planExpanded || !transcriptReady) && visibleChatCommands.length > 0 ? (
        <div className="mx-auto w-full max-w-4xl px-6 py-3">
          <LocalCommandRows
            entries={visibleChatCommands}
            projectId={projectId}
            taskId={taskId}
            repoUrl={project?.repoUrl}
            defaultBranch={task?.baseBranch ?? project?.defaultBranch}
            onDiscard={(commandId) => {
              outbox.discard(commandId);
            }}
            onRetry={retryCommand}
          />
        </div>
      ) : null}
      {planExpanded ? (
        <PlanApprovalView
          // Each revision reads its own owner-keyed draft.
          key={pendingPlan.id}
          projectId={projectId}
          taskId={taskId}
          plan={pendingPlan}
          compareWith={previousPlan?.content ?? null}
          bodyMode={chatBodyMode}
          onBodyModeChange={setChatBodyMode}
          switchGuardRef={planSwitchGuardRef}
          mode="approve"
          validations={validationList}
          hasValidator={hasValidator}
          planAttempts={planAttempts}
          validationEffort={validationEffort}
          isGoal={task?.kind === "goal"}
          repoUrl={project?.repoUrl}
          defaultBranch={task?.baseBranch ?? project?.defaultBranch}
          onDiscuss={() => {
            setPlanView("closed");
          }}
          onDecide={() => {
            setPlanView("closed");
          }}
          onCommentsSent={() => {
            setPlanView("closed");
          }}
          onOpenValidation={setSelectedValidationId}
          draft={planDraft}
          header={
            <div className="mb-3 flex items-start justify-between gap-2">
              <h2 className="text-lg font-bold tracking-tight text-t1">Plan pending approval</h2>
              <div className="flex shrink-0 items-center gap-2">
                {planBodyModeAvailable(previousPlan?.content ?? null, pendingPlan.content) ? (
                  <ContentModeSwitcher
                    mode={chatBodyMode}
                    onModeChange={(next) => {
                      if (planSwitchGuardRef.current?.() !== true) setChatBodyMode(next);
                    }}
                  />
                ) : null}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 shrink-0 -mr-1 text-t3 hover:text-t1"
                        aria-label="Collapse"
                        onClick={() => {
                          setPlanView("closed");
                        }}
                      >
                        <X className="size-4" />
                      </Button>
                    }
                  />
                  <TooltipContent>Collapse</TooltipContent>
                </Tooltip>
              </div>
            </div>
          }
        />
      ) : !transcriptReady ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 pt-4 pr-12 pl-6">
            {taskHeader}
            <SkeletonStatus data-testid="task-transcript-loading">
              <Skeleton className="mb-3 h-4 w-3/4" />
              <Skeleton className="h-4 w-1/2" />
            </SkeletonStatus>
            {syncStatusLine}
          </div>
        </div>
      ) : (
        <>
          {/* The channel name the destination rows print. Resolved per snapshot
              rather than carried on each event, so a `channel_rename` reaches
              rows written months ago — the context module has the why. */}
          <WithdrawnCommitsProvider ids={withdrawnCommitIds}>
            <ChatTranscript
              projectId={projectId}
              taskId={taskId}
              repoUrl={project?.repoUrl}
              defaultBranch={task?.baseBranch ?? project?.defaultBranch}
              gitProvider={project?.gitProvider}
              events={projectedTranscriptEvents}
              uncoverTitles={uncoverTitles}
              historyLoaded={caughtUp}
              focusRequest={transcriptFocusRequest}
              onFocusSettled={settleFocus}
              localCommands={composerHiddenByFilter ? [] : visibleChatCommands}
              onDiscardCommand={(commandId) => {
                outbox.discard(commandId);
              }}
              onRetryCommand={retryCommand}
              agentRoleMap={agentRoleMap}
              agentAvatarMap={agentAvatarMap}
              showSender={!filterAgentId}
              filterAgentId={filterAgentId}
              emptyTitle={task ? "" : "Task"}
              emptyDescription={null}
              taskHeader={taskHeader}
              nativeScroll
              windowed
              statusLine={
                statusSlotLine != null || status.panel != null || attentionActions ? (
                  <>
                    {/* Wraps instead of squeezing. The status block's flex basis is
                    its first row (bar, label, actions menu; the detail row is
                    `contain: inline-size`), so when that row and the attention
                    actions cannot share the line, the actions drop to their own
                    right-aligned line below instead of the menu running under
                    them. `gap-y-3` leaves 8px under their 4px top overhang. */}
                    <div className="flex flex-wrap items-start justify-end gap-x-3 gap-y-3">
                      <div className="min-w-0 flex-[1_1_auto]">{statusSlotLine}</div>
                      {/* `-mt-1` centres 28px controls on the status block's fixed
                    20px first row (`STATUS_FIRST_ROW_CLASS`), so the button and
                    the label share one axis. The 4px overhang leaves 8px of the
                    transcript's 12px item gap above the controls.
                    `max-w-full` caps it to the row, so on a phone too narrow for
                    chip + split button on one line its own `flex-wrap` stacks
                    them rather than pushing one off-screen. */}
                      {attentionActions ? (
                        <div
                          className={cn(
                            "-mt-1 min-h-5 max-w-full shrink-0 flex-wrap items-center justify-end gap-2",
                            composerFocused ? "hidden md:flex" : "flex",
                          )}
                          data-testid="task-attention-actions"
                        >
                          {attentionActions}
                        </div>
                      ) : null}
                    </div>
                    {status.panel}
                  </>
                ) : undefined
              }
              onLoadPreviousSession={loadPreviousSession}
              interruptDisabled={!readiness.canControlAgents}
              cancelDisabled={chatDelivery.cancelDisabled}
              executionPaused={deliveryPaused}
              onInterruptAndSend={deliveryPaused ? undefined : interruptAndSend}
              onCancel={chatDelivery.onCancel}
              onRetry={chatDelivery.onRetry}
              retryDisabled={chatDelivery.retryDisabled}
              onSubagentClick={setSelectedSubagent}
              onValidationClick={openValidation}
              validationEffort={validationEffort}
              validationFindingsById={validationFindingsById}
              actionableValidationIds={actionableValidationIds}
            />
          </WithdrawnCommitsProvider>
        </>
      )}

      {!composerReady ? (
        <SkeletonStatus
          className="border-t border-line px-6 py-4"
          data-testid="task-composer-loading"
        >
          <Skeleton className="h-4 w-2/5" />
        </SkeletonStatus>
      ) : (
        !planExpanded &&
        !composerHiddenByFilter && (
          <div className="border-t border-[var(--line)]">
            {!managerRuntimeOnline && (
              <div className="flex justify-center px-6 py-4">
                <NoRuntimesBanner />
              </div>
            )}
            {deliveryPaused && (
              <p className="px-6 pt-3 text-13 text-t3" data-testid="paused-composer-notice">
                Messages are saved and will be delivered when you Resume.
              </p>
            )}
            <ComposerSendAvailabilityProvider value={sendReady}>
              <ChatComposer
                projectId={projectId}
                repoUrl={project?.repoUrl}
                defaultBranch={task?.baseBranch ?? project?.defaultBranch}
                uploadScope={uploadScope}
                sourceTaskId={taskId}
                offerJoinableRoles
                draft={draft}
                setDraft={setDraft}
                clearDraft={clearDraft}
                registerLiveDraft={registerLiveDraft}
                takeDraftFocusRestore={takeDraftFocusRestore}
                onSend={onSend}
                sending={isSending}
                canSend={canSend}
                placeholder="Message to coordinator..."
                sendTestId="task-chat-send"
                clearTestId="task-chat-clear"
                enableWireframe
                onDocumentSelect={selectDocument}
                onRefsRemoved={dropRemovedDocumentRefs}
                onClearDocuments={handleClearDocuments}
                uploadOwnershipKey={`chat:${taskId}`}
                trailing={composerTrailing}
                onFocusChange={setComposerFocused}
              />
            </ComposerSendAvailabilityProvider>
          </div>
        )
      )}
    </div>
  );
});
