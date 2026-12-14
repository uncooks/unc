"use client";

import { useCommandMutation } from "@/hooks/use-command-mutation";
import { usePlanDecisionOutcomes } from "@/hooks/use-plan-decision-status";
import { pendingPlanDecision } from "@/lib/plan-decision-status";
import { usePlanCommandOverlay } from "@/hooks/use-command-overlay";
import { useTaskCommandReconciliation } from "@/hooks/use-task-command-reconciliation";
import { useCommandDraftState, useCommandDraftStore } from "@/components/command-draft-provider";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";

import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { ClipboardCheck, MessageSquare, RotateCcw, ShieldCheck, Square, X } from "lucide-react";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { PendingIcon } from "@/components/ui/pending-icon";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PlanDiffView } from "@/components/plan-diff-view";
import { MarkdownView } from "@/components/markdown-view";
import type { ContentMode } from "@/components/content-mode-switcher";
import { PlanReview, type PlanComment, type PlanReviewHandle } from "@/components/plan-review";
import { useRegionCommentActions } from "@/components/comments/use-region-comment-actions";
import { CommentBar } from "@/components/comments/comment-bar";
import { CommentNavigator, commentCountLabel } from "@/components/comments/comment-navigator";
import { useCommentUploadGate } from "@/components/inline-comment";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput } from "@/components/prose-input";
import {
  CommentLayerProvider,
  useCommentLayer,
  useCommentLayerScope,
} from "@/components/comments/comment-layers";
import {
  useFocusRootOnEntry,
  useCommentActionModEnter,
  useReviewRoot,
} from "@/hooks/use-review-root";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { cn } from "@/lib/utils";
import { planValidationSummary, type ValidationDotInput } from "@/lib/validation-dot";
import { validationAttemptHint } from "@/lib/validation-effort";
import type { PlanApprovalStatus, ValidationEffort } from "@/server/db/schema";
import {
  renderedTaskAction,
  resolveTaskActionAttempt,
  type TaskActionAttempt,
} from "@/lib/task-state/client-actions";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { usePlanValidationRequest } from "@/hooks/use-plan-validation-request";
import { useCancelValidation } from "@/hooks/use-cancel-validation";

const PLAN_ACTION_SLICES = ["agents", "validation", "projectSetup"] as const;

const PLAN_DECISION_SLICES = ["task.actions", "task.validationSlice"] as const;

// ---------------------------------------------------------------------------
// Plan approval view
// ---------------------------------------------------------------------------

/** Caller-owned comment draft. See `PlanApprovalView`'s `draft`. */
export interface PlanApprovalDraft {
  comments: PlanComment[];
  setComments: Dispatch<SetStateAction<PlanComment[]>>;
  editingCommentId: string | null;
  setEditingCommentId: Dispatch<SetStateAction<string | null>>;
}

/**
 * Whether a plan offers the old | changes | new switcher: there is a previous
 * revision and it differs. Otherwise the body is the plan alone.
 */
export function planBodyModeAvailable(compareWith: string | null, content: string): boolean {
  return compareWith != null && compareWith !== content;
}

/** The view's upload gate for its host: true means a comment editor still holds an upload. */
export interface PlanSwitchGuard {
  current: (() => boolean) | null;
}

export interface PlanApprovalPlan {
  id: string;
  content: string;
  approvalStatus: PlanApprovalStatus;
  number?: number;
  revision?: number;
}

/**
 * The plan surface: the plan body (New), the previous revision (Old) or the
 * diff between them (Changes), the region comments gathered on New, and the
 * action row that acts on it. The host owns the mode and renders the switcher.
 *
 * Two modes, because a plan is only actionable while it is `pending`:
 *
 * - `approve`  — the live gate. Approve / Reject / comments / Validate.
 * - `readonly` — a plan already approved or rejected, or any older plan. The
 *   body is plain and comments are off (there is no coordinator waiting to
 *   read them); the host's mode switcher still compares revisions.
 *
 * It owns the comment draft and the approve/reject/validate
 * mutations, so both the chat's full-screen panel and the right sidebar's
 * drawer get identical behaviour without either re-implementing it. Callers
 * mount it keyed by plan id (`key={plan.id}`) — a new plan is a new component,
 * which is what discards comments gathered against the plan it replaced.
 */
export function PlanApprovalView({
  projectId,
  taskId,
  plan,
  compareWith,
  mode,
  bodyMode = "new",
  onBodyModeChange,
  switchGuardRef,
  validations,
  hasValidator,
  planAttempts,
  validationEffort,
  isGoal = false,
  repoUrl,
  defaultBranch,
  header,
  onDiscuss,
  onDecide,
  onOpenValidation,
  onCommentsSent,
  approveTestIdPrefix = "plan-approve-full",
  draft,
  className,
  draftReopen = false,
}: {
  projectId: string;
  taskId: string;
  plan: PlanApprovalPlan;
  draftReopen?: boolean;
  /** Previous plan's body — enables Old and Changes when it differs. */
  compareWith: string | null;
  mode: "approve" | "readonly";
  /** The host's switcher state. Comments are drafted and sent only in `new`. */
  bodyMode?: ContentMode;
  /** Returns the host to New when a comment is revealed or a rejection carries drafts. */
  onBodyModeChange?: (mode: ContentMode) => void;
  /** Receives this view's upload gate; the host consults it before switching modes. */
  switchGuardRef?: PlanSwitchGuard;
  /** The task's validation rows (newest first); filtered to this plan inside. */
  validations: readonly ValidationDotInput[];
  hasValidator: boolean;
  /** Highest allocated plan attempt — the next click fires attempt N+1. */
  planAttempts: number;
  validationEffort: ValidationEffort;
  isGoal?: boolean;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** Rendered above the plan body (the chat panel's title + collapse button). */
  header?: ReactNode;
  /** Omitted → no "Discuss" button (there is nothing to collapse into). */
  onDiscuss?: () => void;
  /** Takes the user to the chat, where finding decisions are made. Omitted →
   *  the gate message renders without its `Decide` control. */
  onDecide?: () => void;
  onOpenValidation: (validationId: string) => void;
  /** Fired when Comment sends the draft. The host
   *  closes the view: the plan's next state arrives in the transcript. */
  onCommentsSent?: () => void;
  /** Distinguishes this instance's approve controls when two are mounted at
   *  once — the chat panel and the sidebar drawer can both be open. */
  approveTestIdPrefix?: string;
  /** Lifts the in-progress comment draft to the caller.
   *  The chat panel needs this because it UNMOUNTS this component whenever the
   *  plan is collapsed ("Discuss") — half-written comments must survive a trip
   *  to the transcript and back, which they did before this view was its own
   *  component. A caller that keeps the view mounted (the drawer) omits it and
   *  gets ordinary local state. */
  draft?: PlanApprovalDraft;
  className?: string;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const draftStore = useCommandDraftStore();
  const reconciliation = useTaskCommandReconciliation(projectId, taskId);
  const planCommands = usePlanCommandOverlay(plan.id, reconciliation);
  const planCommand = planCommands[0];
  const pendingDecision = pendingPlanDecision(planCommands, taskId, plan);
  const decisionOutcomes = usePlanDecisionOutcomes();
  const restoredDecisionId = useRef<string | undefined>(undefined);
  const closedDecisionId = useRef<string | undefined>(undefined);
  const [submittedDecisionId, setSubmittedDecisionId] = useState<string>();

  useEffect(() => {
    if (pendingDecision) restoredDecisionId.current = pendingDecision.commandId;
    const id = submittedDecisionId ?? restoredDecisionId.current;
    const settled = id ? decisionOutcomes.get(id) : undefined;
    if (
      settled?.outcome !== "accepted" ||
      settled.taskId !== taskId ||
      settled.planId !== plan.id ||
      settled.revision !== (plan.revision ?? null) ||
      closedDecisionId.current === settled.commandId
    )
      return;
    closedDecisionId.current = settled.commandId;
    onDecide?.();
  }, [
    decisionOutcomes,
    onDecide,
    pendingDecision,
    plan.id,
    plan.revision,
    submittedDecisionId,
    taskId,
  ]);

  const invalidatePlanSurface = useCallback(async () => {
    await Promise.all([
      utils.task.snapshot.invalidate({ projectId, taskId }),
      utils.task.planSlice.invalidate({ projectId, taskId }),
      utils.task.validationSlice.invalidate({ projectId, taskId }),
      utils.task.getValidationTarget.invalidate(),
      utils.task.list.invalidate({ projectId }),
    ]);
  }, [utils, projectId, taskId]);
  const { data: snapshotBase } = useNormalizedTaskSnapshot({ projectId, taskId });
  const heavySlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotBase,
    slices: PLAN_ACTION_SLICES,
  });
  const snapshot = heavySlices.data;
  const snapshotApproveAction = renderedTaskAction(snapshot?.taskState, "approve_plan", plan.id);
  const snapshotRejectAction = renderedTaskAction(snapshot?.taskState, "reject_plan", plan.id);

  // Local fallbacks, used only when the caller does not lift the draft. Hooks
  // run either way — `draft` never changes identity for a given mount site.
  const localComments = useCommandDraftState<PlanComment[]>(`plan:${plan.id}`, "comments", []);
  const localEditingId = useCommandDraftState<string | null>(
    `plan:${plan.id}`,
    "editingCommentId",
    null,
  );
  const [planComments, setPlanComments] = draft
    ? [draft.comments, draft.setComments]
    : localComments;
  // Id of the comment currently open in the inline editor (null = none).
  const [editingCommentId, setEditingCommentId] = draft
    ? [draft.editingCommentId, draft.setEditingCommentId]
    : localEditingId;
  const bodyView: ContentMode = planBodyModeAvailable(compareWith, plan.content) ? bodyMode : "new";
  // The chat panel and the drawer share this plan's draft, so the open dialog
  // names the host whose Reject opened it; "" is closed. A refusal restores the
  // captured host over a blank current value and reopens it there.
  const rejectHost = draftReopen ? "drawer" : "inline";
  const [rejectDialog, setRejectDialog] = useCommandDraftState(
    `plan:${plan.id}`,
    "rejectDialog",
    "",
  );
  const rejectOpen = rejectDialog === rejectHost;
  const [rejectFeedback, setRejectFeedback] = useCommandDraftState(
    `plan:${plan.id}`,
    "rejectFeedback",
    "",
  );
  const [rejectUploading, setRejectUploading] = useState(false);
  const commentUploads = useCommentUploadGate();
  const planReviewRef = useRef<PlanReviewHandle | null>(null);
  // Also on the switch back to New: the body that holds the comment mounts then.
  useEffect(() => {
    if (editingCommentId && bodyView === "new") planReviewRef.current?.reveal(editingCommentId);
  }, [editingCommentId, bodyView]);
  const holdSwitch = commentUploads.holdSwitch;
  useEffect(() => {
    if (!switchGuardRef) return;
    switchGuardRef.current = holdSwitch;
    return () => {
      switchGuardRef.current = null;
    };
  }, [holdSwitch, switchGuardRef]);
  const rejectEditorRef = useRef<MilkdownComposerHandle | null>(null);
  // Comments and feedback live in the plan's command draft (or the caller's
  // lifted draft), so their uploads belong to the plan for the page's life.
  const uploadOwnership = useComposerUploadOwnership(`plan:${plan.id}`, { storage: "page" });
  const addUploads = useCallback(
    (ids: string[]) => {
      uploadOwnership?.add(ids);
    },
    [uploadOwnership],
  );
  // The chat and a drawer can mount this plan at once. Each mount's live
  // feedback editor and open selection comment hold uploads for every send.
  const holdText = useCallback(
    (read: () => string) => uploadOwnership?.holdText(read) ?? (() => undefined),
    [uploadOwnership],
  );
  useEffect(() => holdText(() => rejectEditorRef.current?.getMarkdown() ?? ""), [holdText]);
  const heldTextRef = useRef({ comments: planComments, rejectFeedback });
  useEffect(() => {
    heldTextRef.current = { comments: planComments, rejectFeedback };
  });
  /** Every text the plan's draft still holds, read when a send settles. */
  const heldPlanText = useCallback(() => {
    const stored = draftStore.get(`plan:${plan.id}`);
    const comments = (stored.comments as PlanComment[] | undefined) ?? heldTextRef.current.comments;
    const feedback =
      rejectEditorRef.current?.getMarkdown() ??
      (typeof stored.rejectFeedback === "string"
        ? stored.rejectFeedback
        : heldTextRef.current.rejectFeedback);
    return [...comments.map((comment) => comment.body), feedback].join("\n\n");
  }, [draftStore, plan.id]);
  const trackPlanSend = useCallback(
    (text: string, send: () => Promise<{ ok: boolean }>) => {
      const run = async () => (await send()).ok;
      void (uploadOwnership ? uploadOwnership.track(text, run, heldPlanText) : run()).catch(
        () => undefined,
      );
    },
    [uploadOwnership, heldPlanText],
  );
  const approveAttemptRef = useRef<TaskActionAttempt | null>(null);
  const rejectAttemptRef = useRef<TaskActionAttempt | null>(null);
  const rejectAttemptPayloadRef = useRef("");
  // The comment-only path takes no action witness (it moves no owner), just a
  // command id the server binds to a hash of the exact comments.
  const commentCommandRef = useRef<string | null>(null);
  const commentPayloadKey = JSON.stringify(planComments);
  useEffect(() => {
    commentCommandRef.current = null;
  }, [commentPayloadKey]);
  // The chat panel and the sidebar drawer can both be mounted at once, so the
  // feedback field cannot own a hardcoded document-wide id.
  const rejectFieldId = useId();
  const validationSlice = heavySlices.slices.validation;
  const planGate = validationSlice?.browserValidationGates.plan;
  const approvalGate = planGate?.planId === plan.id ? planGate.gate : undefined;
  const approveAction = approvalGate?.postCancellation
    ? renderedTaskAction(approvalGate.postCancellation, "approve_plan", plan.id)
    : snapshotApproveAction;
  const rejectAction = approvalGate?.postCancellation
    ? renderedTaskAction(approvalGate.postCancellation, "reject_plan", plan.id)
    : snapshotRejectAction;
  const activeValidationRoundId = approvalGate?.postCancellation?.roundId ?? null;
  const decisionGate = approvalGate?.postCancellation ?? approvalGate;
  const gateBlocked =
    validationSlice === undefined || approvalGate === undefined || decisionGate?.open === false;
  // Plan controls stay enabled while a frame revalidates the actions and the
  // validation gate. The click sends the last-known owner and round id, and the
  // server refuses a stale one. Approve also needs the findings gate open; a
  // rejection has no findings gate.
  const approveBlocked = !readiness.canDecidePlan || gateBlocked || approveAction === null;
  const rejectBlocked =
    !readiness.canDecidePlan ||
    validationSlice === undefined ||
    approvalGate === undefined ||
    rejectAction === null;
  // Names the first missing input behind a blocked plan decision.
  const planDecisionMissing = (kind: "approve_plan" | "reject_plan"): string =>
    readiness.unconfirmed(PLAN_DECISION_SLICES) ??
    (validationSlice === undefined
      ? "validation state hasn't loaded yet"
      : approvalGate === undefined
        ? `the validation gate belongs to plan ${planGate?.planId ?? "none"}, not ${plan.id}`
        : `${kind} is not offered for plan ${plan.id} (plan gate is ${decisionGate?.open === false ? "closed" : "open"})`);
  const rejectMissing = planDecisionMissing("reject_plan");
  const cancelValidation = useCancelValidation({
    projectId,
    taskId,
    onSettled: invalidatePlanSurface,
  });
  const { cancel: cancelRound } = cancelValidation;
  const onCancelValidation = useCallback(() => {
    const roundId = approvalGate?.postCancellation?.roundId;
    if (!roundId || !readiness.canDecidePlan) return;
    cancelRound(roundId, { targetKind: "plan", planId: plan.id });
  }, [readiness.canDecidePlan, approvalGate?.postCancellation?.roundId, cancelRound, plan.id]);

  const approve = useCommandMutation("approvePlan", {
    projectId,
    taskId,
    ownerRef: plan.id,
    surface: "plan",
    label: "Plan approved",
    draft: {
      values: { planNumber: plan.number ?? null, planRevision: plan.revision ?? null },
      ...(draftReopen ? { reopen: { kind: "plan", taskId, planId: plan.id } } : {}),
    },
    onPersisted: () => {
      approveAttemptRef.current = null;
    },
  });
  const reject = useCommandMutation("rejectPlan", {
    projectId,
    taskId,
    ownerRef: plan.id,
    surface: "plan",
    label: "Plan rejected",
    draft: {
      values: { planNumber: plan.number ?? null, planRevision: plan.revision ?? null },
      ...(draftReopen ? { reopen: { kind: "plan", taskId, planId: plan.id } } : {}),
    },
    onPersisted: () => {
      // Retries reuse the persisted row; a later source submission gets a fresh attempt.
      rejectAttemptRef.current = null;
    },
  });
  const comment = useCommandMutation("commentOnPlan", {
    projectId,
    taskId,
    ownerRef: plan.id,
    surface: "plan",
    label: "Comments sent",
    draft: {
      values: { planNumber: plan.number ?? null, planRevision: plan.revision ?? null },
      ...(draftReopen ? { reopen: { kind: "plan", taskId, planId: plan.id } } : {}),
    },
    onPersisted: () => {
      commentCommandRef.current = null;
      onCommentsSent?.();
    },
  });

  const filledComments = useCallback(
    () =>
      ((draftStore.get(`plan:${plan.id}`).comments as PlanComment[] | undefined) ?? planComments)
        .filter((c) => c.body.trim().length > 0)
        .map((c) => ({ quote: c.quote, body: c.body })),
    [planComments, draftStore, plan.id],
  );

  const sendComments = useCallback(() => {
    const payload = filledComments();
    if (payload.length === 0 || commentUploads.uploading) return;
    commentCommandRef.current ??= crypto.randomUUID();
    if (!readiness.canDecidePlan) return;
    const commandId = commentCommandRef.current;
    trackPlanSend(payload.map((c) => c.body).join("\n\n"), () =>
      comment.mutateAsync({ projectId, taskId, planId: plan.id, comments: payload, commandId }),
    );
  }, [
    readiness.canDecidePlan,
    filledComments,
    commentUploads.uploading,
    comment,
    projectId,
    taskId,
    plan.id,
    trackPlanSend,
  ]);

  const commentActions = useRegionCommentActions(setPlanComments, setEditingCommentId);
  const addPlanComment = commentActions.add;
  const editPlanComment = useCallback(
    (id: string, body: string) => {
      commentActions.edit(id, body);
    },
    [commentActions],
  );

  // Only comments with text travel with a rejection; with none, Reject asks for feedback.
  const filledCommentCount = planComments.filter((c) => c.body.trim().length > 0).length;

  const summary = useMemo(
    () => planValidationSummary(validations, plan.id),
    [validations, plan.id],
  );
  const planValidating = summary.validating;
  const completedValidation = summary.completed;
  const validationErrored = summary.errored;
  const planValidationUnavailable =
    snapshot?.planValidationUnavailable?.planId === plan.id
      ? snapshot.planValidationUnavailable
      : null;
  const goalPlanValidationAllowed =
    !isGoal ||
    (mode === "approve" &&
      plan.approvalStatus === "pending" &&
      Boolean(snapshot?.goalPlanValidatorRoleId));
  const hasPlanValidator = isGoal ? goalPlanValidationAllowed : hasValidator;
  // -- Validate plan ---------------------------------------------------------
  // The attempt hint degrades to a bare `pass N` past the effort budget.
  const requestValidation = usePlanValidationRequest({
    projectId,
    taskId,
    planId: plan.id,
    isGoal,
    allowed: goalPlanValidationAllowed,
    canDecide: readiness.canDecidePlan,
    snapshot,
    passIds: summary.passIds,
    onSettled: invalidatePlanSurface,
  });
  const onValidatePlan = requestValidation.request;
  const validatePending = requestValidation.isPending || planValidating;
  const nextPassHint = validationAttemptHint(planAttempts + 1, validationEffort);

  const approvePending = pendingDecision?.kind === "approvePlan" || approve.isPersisting;
  const rejectPending = pendingDecision?.kind === "rejectPlan" || reject.isPersisting;
  const decisionPending = approvePending || rejectPending;
  const canComment = mode === "approve" && planCommand === undefined && !decisionPending;
  const showDecisions = canComment || decisionPending;
  // Either verdict in flight locks the whole comment row: they read the same
  // draft, and the losing click would send it a second time.
  const sendingComments = decisionPending || comment.isPending;
  /** `feedback` is the dialog's text; the direct path sends the filled comments alone. */
  const submitReject = useCallback(
    (typed = "") => {
      if (sendingComments || cancelValidation.isPending) return;
      if (rejectUploading || commentUploads.uploading) return;
      const feedback = isBlankMarkdown(typed) ? "" : typed.trim();
      const payload = filledComments();
      if (!feedback && payload.length === 0) return;
      if (rejectBlocked) {
        toast.error(`Plan can't be rejected: ${rejectMissing}`);
        return;
      }
      const payloadKey = JSON.stringify({ feedback, comments: payload });
      rejectAttemptRef.current = resolveTaskActionAttempt(
        rejectAttemptPayloadRef.current === payloadKey ? rejectAttemptRef.current : null,
        rejectAction,
        () => crypto.randomUUID(),
      );
      if (!readiness.canDecidePlan) return;
      rejectAttemptPayloadRef.current = payloadKey;
      if (feedback) setRejectFeedback(feedback);
      const attempt = rejectAttemptRef.current;
      trackPlanSend([feedback, ...payload.map((c) => c.body)].join("\n\n"), async () => {
        const result = await reject.mutateAsync({
          projectId,
          taskId,
          ...(feedback ? { feedback } : {}),
          ...(payload.length ? { comments: payload } : {}),
          validationRoundId: activeValidationRoundId,
          ...attempt,
        });
        if (result.ok) setSubmittedDecisionId(result.id);
        return result;
      });
    },
    [
      sendingComments,
      cancelValidation.isPending,
      rejectUploading,
      commentUploads.uploading,
      filledComments,
      rejectBlocked,
      rejectMissing,
      rejectAction,
      readiness.canDecidePlan,
      setRejectFeedback,
      trackPlanSend,
      reject,
      projectId,
      taskId,
      activeValidationRoundId,
    ],
  );
  /** The dialog's live text: `rejectFeedback` trails the editor by 200ms. */
  const typedFeedback = () => rejectEditorRef.current?.getMarkdown() ?? rejectFeedback;
  // Task-scoped: uploads in the rejection feedback go to this task, and the
  // `@` popover offers its files.
  const uploadScope = useMemo(() => ({ type: "task" as const, taskId }), [taskId]);
  // Comments are drafted and sent from New only; Old and Changes are for reading.
  const commentAction = canComment && bodyView === "new" && filledCommentCount > 0;
  // Comment and Reject both carry the drafts, so both chevrons open this list.
  const commentList = {
    items: canComment
      ? [...planComments]
          .sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
          .map((comment, index) => ({
            id: comment.id,
            number: index + 1,
            label: comment.body || "New comment",
            detail: comment.quote || "General",
          }))
      : [],
    onReveal: (id: string) => {
      if (!commentUploads.holdSwitch()) {
        if (bodyView !== "new") onBodyModeChange?.("new");
        setEditingCommentId(id);
        planReviewRef.current?.reveal(id);
      }
    },
    onClear: () => {
      setPlanComments([]);
      setEditingCommentId(null);
    },
    disabled: !readiness.canDecidePlan || sendingComments,
    uploading: commentUploads.uploading,
  };

  // Cmd/Ctrl+Enter anywhere on the plan presses Comment (never Reject), once
  // no comment card, list, picker or the Reject dialog is open.
  const { root: reviewRoot, rootRef: reviewRootRef } = useReviewRoot();
  const layers = useCommentLayerScope();
  useCommentLayer(rejectOpen, layers);
  const { onRootKeyDown } = useCommentActionModEnter(
    reviewRoot,
    layers.isOpen,
    commentAction
      ? {
          run: sendComments,
          blocked: !readiness.canDecidePlan || sendingComments || commentUploads.uploading,
        }
      : null,
  );
  useFocusRootOnEntry(reviewRoot);

  return (
    <CommentLayerProvider value={layers}>
      <div
        ref={reviewRootRef}
        tabIndex={-1}
        onKeyDown={onRootKeyDown}
        data-plan-owner-id={plan.id}
        data-decision-pending={pendingDecision?.kind}
        className={cn("flex min-h-0 flex-1 flex-col overflow-hidden outline-none", className)}
      >
        {heavySlices.error ? (
          <div className="flex items-center justify-between gap-2 px-4 py-2 text-xs text-danger">
            <span>Plan actions could not be loaded.</span>
            <Button size="sm" variant="outline" onClick={() => void heavySlices.refetch()}>
              Retry
            </Button>
          </div>
        ) : null}
        <AlertDialog
          open={rejectOpen}
          onOpenChange={(open) => {
            if (open) return;
            // Closing unmounts the editor and drops its upload gate: an upload
            // still on its way keeps the dialog open.
            if (rejectUploading) return;
            // Closing also drops the editor's 200ms-delayed `onChange`: keep the
            // live text so a reopened dialog shows it.
            if (rejectEditorRef.current) setRejectFeedback(rejectEditorRef.current.getMarkdown());
            setRejectDialog("");
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reject plan</AlertDialogTitle>
              <AlertDialogDescription>
                Feedback is sent to the coordinator when the runtime is connected.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Field>
              <FieldLabel id={`${rejectFieldId}-label`}>Feedback</FieldLabel>
              <ProseInput
                id={rejectFieldId}
                ariaLabelledBy={`${rejectFieldId}-label`}
                required
                autoFocus
                value={rejectFeedback}
                onChange={setRejectFeedback}
                onSubmit={submitReject}
                composerRef={rejectEditorRef}
                onUploadPendingChange={setRejectUploading}
                projectId={projectId}
                taskId={taskId}
                uploadScope={uploadScope}
                onUploaded={addUploads}
                attachesDocuments
                offerJoinableRoles
                repoUrl={repoUrl}
                defaultBranch={defaultBranch}
                editorClassName="[&_.ProseMirror]:min-h-20"
              />
            </Field>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={rejectUploading}>Cancel</AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={
                  decisionPending ||
                  rejectBlocked ||
                  cancelValidation.isPending ||
                  rejectUploading ||
                  commentUploads.uploading ||
                  isBlankMarkdown(rejectFeedback)
                }
                onClick={() => {
                  submitReject(typedFeedback());
                }}
              >
                <PendingIcon pending={rejectPending} icon={X} />
                Reject plan
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <ScrollArea className="min-h-0 flex-1">
          <div className="px-8 pt-4 pb-4">
            {header}
            {canComment && decisionGate?.message ? (
              <p
                className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-13 text-[var(--tone-attention)]"
                role="status"
              >
                <span>{decisionGate.message}</span>
                {/* The decision itself lives in the chat's composer slot, so
                  the way to it is back to the chat — the same collapse
                  Discuss performs. A host with nothing to collapse into
                  (no callback) states the gate and offers nothing. */}
                {onDecide && decisionGate.refusalCode === "pending_decisions" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid={`${approveTestIdPrefix}-decide`}
                    onClick={onDecide}
                  >
                    Decide
                  </Button>
                ) : null}
              </p>
            ) : null}
            {bodyView === "changes" && compareWith != null ? (
              <PlanDiffView
                oldContent={compareWith}
                newContent={plan.content}
                projectId={projectId}
                taskId={taskId}
                repoUrl={repoUrl}
                defaultBranch={defaultBranch}
                scrollable={false}
              />
            ) : bodyView === "old" && compareWith != null ? (
              <div data-testid="plan-old-body">
                <MarkdownView
                  value={compareWith}
                  projectId={projectId}
                  taskId={taskId}
                  repoUrl={repoUrl}
                  defaultBranch={defaultBranch}
                  className="text-sm text-t1"
                />
              </div>
            ) : (
              <>
                {canComment && (
                  <p className="mb-3 text-xs text-t3">
                    Select any part of the plan to comment on it.
                  </p>
                )}
                <PlanReview
                  ref={planReviewRef}
                  projectId={projectId}
                  taskId={taskId}
                  repoUrl={repoUrl}
                  defaultBranch={defaultBranch}
                  content={plan.content}
                  comments={canComment ? planComments : []}
                  onAddComment={canComment ? addPlanComment : undefined}
                  onEditComment={editPlanComment}
                  onRemoveComment={commentActions.remove}
                  uploadGate={commentUploads}
                  pending={sendingComments}
                  onUploaded={addUploads}
                  holdText={holdText}
                  attachesDocuments
                  returnFocus={reviewRoot}
                />
              </>
            )}
            {canComment && planValidationUnavailable ? (
              <div
                className="mt-4 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2"
                data-testid="plan-validation-unavailable"
                role="status"
              >
                <p className="text-sm font-medium text-destructive">Validation unavailable</p>
                <p className="mt-1 text-xs text-t2">{planValidationUnavailable.reason}</p>
              </div>
            ) : null}
          </div>
        </ScrollArea>

        {/* Validation state is folded into the single Validate control in the
          action row below (and mirrored in the collapsed bar) — no separate
          status stripe. */}
        {/* A read-only plan has no controls, so its footer collapses to nothing. */}
        {canComment && snapshotBase == null ? (
          // The verdict row before the task state it acts on has loaded: its
          // buttons' shape, not buttons that cannot act yet.
          <SkeletonStatus
            className="shrink-0 border-t border-line px-8 py-2 flex flex-wrap items-center gap-2"
            data-testid="plan-actions-loading"
          >
            <Skeleton className="h-8 w-28" />
            <Skeleton className="h-8 w-20" />
          </SkeletonStatus>
        ) : (
          showDecisions && (
            <CommentBar
              {...commentList}
              // Comment exists only once a comment has text. Without it the list
              // stays on Reject's chevron, so the bar carries no lone chevron.
              items={commentAction ? commentList.items : []}
              action={
                commentAction
                  ? {
                      label: "Comment",
                      count: filledCommentCount,
                      variant: "outline",
                      icon: <PendingIcon pending={comment.isPending} icon={MessageSquare} />,
                      disabled:
                        !readiness.canDecidePlan || sendingComments || commentUploads.uploading,
                      onClick: sendComments,
                    }
                  : undefined
              }
              leading={
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    data-testid={`${approveTestIdPrefix}-primary`}
                    disabled={
                      approveBlocked ||
                      sendingComments ||
                      cancelValidation.isPending ||
                      planComments.length > 0 ||
                      commentUploads.uploading
                    }
                    onClick={() => {
                      if (!approveAction) {
                        toast.error(
                          `Plan can't be approved: ${planDecisionMissing("approve_plan")}`,
                        );
                        return;
                      }
                      approveAttemptRef.current = resolveTaskActionAttempt(
                        approveAttemptRef.current,
                        approveAction,
                        () => crypto.randomUUID(),
                      );
                      if (!readiness.canDecidePlan) return;
                      void approve
                        .mutateAsync({
                          projectId,
                          taskId,
                          validationRoundId: activeValidationRoundId,
                          ...approveAttemptRef.current,
                        })
                        .then((result) => {
                          if (result.ok) setSubmittedDecisionId(result.id);
                        });
                    }}
                  >
                    <PendingIcon pending={approvePending} icon={ClipboardCheck} />
                    Approve
                  </Button>
                  <CommentNavigator
                    {...commentList}
                    // The list and its Clear belong to New, where the drafts are
                    // drawn; elsewhere Reject keeps only its count.
                    items={bodyView === "new" ? commentList.items : []}
                    listLabel={`${commentCountLabel(planComments.length)} sent with rejection`}
                    action={{
                      label: "Reject",
                      "data-testid": `${approveTestIdPrefix}-reject`,
                      icon: <PendingIcon pending={rejectPending} icon={X} />,
                      count: filledCommentCount,
                      variant: "outline",
                      disabled:
                        rejectBlocked ||
                        sendingComments ||
                        cancelValidation.isPending ||
                        commentUploads.uploading,
                      onClick: () => {
                        // Without comments, Reject asks for feedback instead.
                        if (filledCommentCount === 0) {
                          setRejectDialog(rejectHost);
                          return;
                        }
                        // Comments are sent from New only: show them first.
                        if (bodyView !== "new") {
                          if (commentUploads.holdSwitch()) return;
                          onBodyModeChange?.("new");
                          return;
                        }
                        submitReject();
                      },
                    }}
                  />
                  {onDiscuss && (
                    <Button variant="ghost" className="text-t2" onClick={onDiscuss}>
                      Discuss
                    </Button>
                  )}
                </div>
              }
            >
              {/* One validation state at a time. Every branch that is not "a
                  pass is running right now" carries a way to start another one:
                  a plan the user is still deciding on can always be handed to
                  the validator again, whatever the effort dial says and however
                  many passes it has already had. */}
              <div className="flex flex-wrap items-center gap-2">
                {canComment &&
                  (planValidationUnavailable ? (
                    goalPlanValidationAllowed && (
                      <Button
                        variant="outline"
                        data-testid="plan-validation-retry"
                        disabled={!readiness.canDecidePlan || decisionPending || validatePending}
                        onClick={onValidatePlan}
                      >
                        <PendingIcon pending={requestValidation.isPending} icon={RotateCcw} />
                        Retry validation
                      </Button>
                    )
                  ) : completedValidation ? (
                    <>
                      <Button
                        variant="outline"
                        onClick={() => {
                          onOpenValidation(completedValidation.id);
                        }}
                      >
                        ✓ View findings
                      </Button>
                      {hasPlanValidator && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Re-validate"
                                data-testid="plan-validate-again"
                                disabled={
                                  !readiness.canDecidePlan || decisionPending || validatePending
                                }
                                onClick={onValidatePlan}
                              >
                                <PendingIcon
                                  pending={requestValidation.isPending}
                                  icon={RotateCcw}
                                />
                              </Button>
                            }
                          />
                          <TooltipContent>
                            {`Run another validation pass on this plan (${nextPassHint}).`}
                          </TooltipContent>
                        </Tooltip>
                      )}
                    </>
                  ) : planValidating ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="flex items-center gap-1.5 text-sm text-t2">
                        <Spinner className="size-3.5" />
                        {`Validating… (${validationAttemptHint(Math.max(planAttempts, 1), validationEffort)})`}
                      </span>
                      <Button
                        variant="outline"
                        aria-label="Cancel validation"
                        data-testid="plan-cancel-validation"
                        disabled={
                          !readiness.canDecidePlan ||
                          activeValidationRoundId === null ||
                          cancelValidation.isPending
                        }
                        onClick={onCancelValidation}
                      >
                        <PendingIcon pending={cancelValidation.isPending} icon={Square} />
                        Cancel
                      </Button>
                      {cancelValidation.error ? (
                        <span className="text-xs text-destructive" role="alert">
                          {`Cancellation failed: ${cancelValidation.error.message}`}
                        </span>
                      ) : null}
                    </div>
                  ) : hasPlanValidator ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant={validationErrored ? "destructive" : "outline"}
                            data-testid="plan-validate"
                            disabled={
                              !readiness.canDecidePlan || decisionPending || validatePending
                            }
                            onClick={onValidatePlan}
                          >
                            <PendingIcon pending={validatePending} icon={ShieldCheck} />
                            {validationErrored
                              ? "Validation failed"
                              : `Validate plan (${nextPassHint})`}
                          </Button>
                        }
                      />
                      <TooltipContent>
                        {validationErrored
                          ? "The last pass errored — click to run it again."
                          : "Hand this plan to the validator for a review pass."}
                      </TooltipContent>
                    </Tooltip>
                  ) : validationErrored ? (
                    <span className="text-sm text-destructive">Validation failed</span>
                  ) : null)}
              </div>
            </CommentBar>
          )
        )}
      </div>
    </CommentLayerProvider>
  );
}
