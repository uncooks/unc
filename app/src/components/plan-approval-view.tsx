"use client";

import { jsonPayload, useSubmitCommand } from "@/hooks/use-submit-command";
import { useEventCallback } from "@/hooks/use-event-callback";
import { useTrayNote } from "@/components/comments/use-tray-note";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import type { PlanCommandKind } from "@/lib/plan-approval-controller";
import type { EnqueueResult } from "@/lib/command-outbox";
import { usePlanDecisionOutcomes } from "@/hooks/use-plan-decision-status";
import { pendingPlanDecision } from "@/lib/plan-decision-status";
import { usePlanCommandOverlay } from "@/hooks/use-command-overlay";
import { useTaskCommandReconciliation } from "@/hooks/use-task-command-reconciliation";
import { useCommandDraftStore } from "@/components/command-draft-provider";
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
  type ReactNode,
  useSyncExternalStore,
} from "react";
import { ClipboardCheck, RotateCcw, ShieldCheck, Square, X } from "lucide-react";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ControlHint } from "@/components/ui/control-hint";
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
import type { CommentProse } from "@/components/inline-comment";
import {
  CommentLayerProvider,
  useCommentLayer,
  useCommentLayerScope,
} from "@/components/comments/comment-layers";
import { useFocusRootOnEntry, useReviewRoot } from "@/hooks/use-review-root";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { planValidationSummary, type ValidationDotInput } from "@/lib/validation-dot";
import { validationAttemptHint } from "@/lib/validation-effort";
import type { PlanApprovalStatus, ValidationEffort } from "@/server/db/schema";
import { renderedTaskAction } from "@/lib/task-state/client-actions";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { usePlanValidationRequest } from "@/hooks/use-plan-validation-request";
import { useCancelValidation } from "@/hooks/use-cancel-validation";

const PLAN_ACTION_SLICES = ["agents", "validation", "projectSetup"] as const;

// ---------------------------------------------------------------------------
// Plan approval view
// ---------------------------------------------------------------------------

interface PlanCommentPayload {
  comments: { quote: string; body: string }[];
  feedback?: string;
}

function filledComments(comments: PlanComment[]): PlanCommentPayload["comments"] {
  return comments
    .filter(({ body }) => !isBlankMarkdown(body))
    .map(({ quote, body }) => ({ quote, body }));
}

function planCommentLimits({ comments, feedback }: PlanCommentPayload): string | null {
  if (comments.length > 50) return "Send no more than 50 comments at a time.";
  if (comments.some(({ quote }) => quote.length > 8192))
    return "Each quote can contain at most 8,192 characters.";
  if (comments.some(({ body }) => body.length > 8192))
    return "Each comment can contain at most 8,192 characters.";
  if (feedback && feedback.length > 8192) return "Feedback can contain at most 8,192 characters.";
  return null;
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
 * Each host subscribes to the same draft and command controller, keyed by Plan ID.
 * Mode, comment focus and close callbacks belong to the host.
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
  /** The chat panel's collapse back into the transcript. Omitted → no
   *  "Discuss" button: the drawer closes through its own dismissals. */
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
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const draftStore = useCommandDraftStore();
  const controller = draftStore.planApproval(plan.id);
  const submit = useSubmitCommand();
  const host = draftReopen ? "drawer" : "inline";
  const planComments = useSyncExternalStore(
    draftStore.subscribe,
    controller.comments,
    controller.comments,
  );
  const rejectHost = useSyncExternalStore(
    draftStore.subscribe,
    controller.rejectHost,
    controller.rejectHost,
  );
  const persisting = useSyncExternalStore(
    draftStore.subscribe,
    controller.getPersisting,
    controller.getPersisting,
  );
  const rejectOpen = rejectHost === host;
  const reconciliation = useTaskCommandReconciliation(projectId, taskId);
  const planCommands = usePlanCommandOverlay(plan.id, reconciliation);
  const planCommand = planCommands.find((entry) => entry.state !== "refused");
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

  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const bodyView: ContentMode = planBodyModeAvailable(compareWith, plan.content) ? bodyMode : "new";
  const planReviewRef = useRef<PlanReviewHandle | null>(null);
  useEffect(() => {
    if (editingCommentId && bodyView === "new") planReviewRef.current?.reveal(editingCommentId);
  }, [editingCommentId, bodyView]);
  const uploadOwnership = useComposerUploadOwnership(controller.owner, { storage: "page" });
  const prose = useMemo<CommentProse>(
    () => ({
      projectId,
      taskId,
      repoUrl,
      defaultBranch,
      attachesDocuments: true,
      onUploaded: (ids) => uploadOwnership?.add(ids),
    }),
    [projectId, taskId, repoUrl, defaultBranch, uploadOwnership],
  );
  const holdText = useCallback(
    (read: () => string) => uploadOwnership?.holdText(read) ?? (() => undefined),
    [uploadOwnership],
  );
  const discardUploads = useCallback(
    (ids: string[]) => {
      void uploadOwnership?.discardUploaded(ids);
    },
    [uploadOwnership],
  );
  const rejectFieldId = useId();
  const dialogReasonId = useId();
  const trayReasonId = useId();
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

  const commandDraft = {
    values: { planNumber: plan.number ?? null, planRevision: plan.revision ?? null },
    ...(draftReopen ? { reopen: { kind: "plan", taskId, planId: plan.id } } : {}),
  };
  const submitPlan = useEventCallback(
    async (
      kind: PlanCommandKind,
      payload: object,
      queue: (commandId: string) => Promise<EnqueueResult>,
      text?: string,
    ) => {
      try {
        await controller.run(kind, jsonPayload(payload), async (id) => {
          const enqueue = async () => {
            const result = await queue(id);
            if (result.ok) {
              if (kind === "commentOnPlan") onCommentsSent?.();
              else setSubmittedDecisionId(result.id);
            }
            return result.ok;
          };
          if (text !== undefined && uploadOwnership)
            await uploadOwnership.track(text, enqueue, controller.heldText);
          else await enqueue();
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not queue Plan command");
      }
    },
  );

  const commentActions = useRegionCommentActions(controller.setComments, setEditingCommentId);
  const anchors = filledComments(planComments);
  const appendCommentUpload = useCallback(
    (id: string, markdown: string) => {
      controller.appendUpload(id, markdown);
    },
    [controller],
  );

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

  const approvePending = pendingDecision?.kind === "approvePlan" || persisting === "approvePlan";
  const rejectPending = pendingDecision?.kind === "rejectPlan" || persisting === "rejectPlan";
  const decisionPending = approvePending || rejectPending;
  const canComment = mode === "approve";
  const sending = planCommand !== undefined || persisting !== null;
  const sendBlocked =
    !canComment || !readiness.canDecidePlan || sending || cancelValidation.isPending;
  const rejectProcessBlocked =
    !canComment || rejectBlocked || sending || cancelValidation.isPending;

  const switchToNew = useEventCallback(() => {
    if (!draftStore.trayNotes.holdSwitch(controller.owner)) onBodyModeChange?.("new");
  });
  const { root: reviewRoot, rootRef: reviewRootRef } = useReviewRoot();
  const layers = useCommentLayerScope();
  useCommentLayer(rejectOpen, layers);
  useFocusRootOnEntry(reviewRoot);
  const note = useTrayNote<PlanCommentPayload>({
    owner: controller.owner,
    field: "note",
    prose,
    root: reviewRoot,
    layers,
    blocked: sendBlocked,
    discardUploads,
    prepare: (markdown) => {
      const comments = filledComments(controller.comments());
      if (bodyView !== "new" && comments.length) return { kind: "intent", run: switchToNew };
      if (!isBlankMarkdown(markdown)) comments.push({ quote: "", body: markdown });
      return comments.length ? { kind: "submit", payload: { comments } } : { kind: "empty" };
    },
    limits: planCommentLimits,
    submit: async ({ comments }) => {
      const input = { projectId, taskId, planId: plan.id, comments };
      await submitPlan(
        "commentOnPlan",
        input,
        (commandId) =>
          submit({
            kind: "commentOnPlan",
            projectId,
            taskId,
            ownerRef: plan.id,
            surface: "plan",
            label: "Comments sent",
            input: { ...input, commandId },
            draft: commandDraft,
            draftFields: ["comments", "note"],
          }),
        comments.map(({ body }) => body).join("\n\n"),
      );
    },
  });
  const { holdSwitch } = note;
  useEffect(() => {
    if (!switchGuardRef) return;
    switchGuardRef.current = holdSwitch;
    return () => {
      switchGuardRef.current = null;
    };
  }, [holdSwitch, switchGuardRef]);

  const rejectPlan = async ({ comments, feedback }: PlanCommentPayload, dialog: boolean) => {
    if (!rejectAction || rejectProcessBlocked) return;
    const input = {
      projectId,
      taskId,
      ...(feedback ? { feedback } : {}),
      ...(comments.length ? { comments } : {}),
      validationRoundId: activeValidationRoundId,
      action: rejectAction,
    };
    await submitPlan(
      "rejectPlan",
      input,
      (commandId) =>
        submit({
          kind: "rejectPlan",
          projectId,
          taskId,
          ownerRef: plan.id,
          surface: "plan",
          label: "Plan rejected",
          input: { ...input, commandId },
          draft: commandDraft,
          draftFields: dialog
            ? ["comments", "rejectFeedback", "rejectDialog"]
            : ["comments", "note"],
        }),
      [feedback, ...comments.map(({ body }) => body)].join("\n\n"),
    );
  };

  const { root: dialogRoot, rootRef: dialogRootRef } = useReviewRoot();
  const dialogLayers = useCommentLayerScope();
  const dialogNote = useTrayNote<PlanCommentPayload>({
    owner: controller.owner,
    field: "rejectFeedback",
    prose,
    root: dialogRoot,
    layers: dialogLayers,
    blocked: rejectProcessBlocked || !rejectOpen,
    discardUploads,
    prepare: (feedback) =>
      isBlankMarkdown(feedback)
        ? { kind: "empty" }
        : {
            kind: "submit",
            payload: { feedback, comments: filledComments(controller.comments()) },
          },
    limits: planCommentLimits,
    submit: (payload) => rejectPlan(payload, true),
  });

  const rejectReason =
    bodyView !== "new" && anchors.length
      ? null
      : planCommentLimits({ comments: anchors, feedback: note.fieldProps.value });
  const onReject = () => {
    if (rejectProcessBlocked || controller.isBlocked()) return;
    const comments = filledComments(controller.comments());
    if (bodyView !== "new" && comments.length) {
      switchToNew();
      return;
    }
    const markdown = note.commit();
    const feedback = isBlankMarkdown(markdown) ? undefined : markdown;
    if (!feedback && comments.length === 0) {
      controller.setRejectHost(host);
      return;
    }
    const payload = { comments, feedback };
    if (!planCommentLimits(payload)) void rejectPlan(payload, false);
  };
  const onApprove = () => {
    if (
      !approveAction ||
      approveBlocked ||
      sending ||
      cancelValidation.isPending ||
      controller.isBlocked()
    )
      return;
    if (filledComments(controller.comments()).length || !isBlankMarkdown(note.commit())) return;
    const input = {
      projectId,
      taskId,
      validationRoundId: activeValidationRoundId,
      action: approveAction,
    };
    void submitPlan("approvePlan", input, (commandId) =>
      submit({
        kind: "approvePlan",
        projectId,
        taskId,
        ownerRef: plan.id,
        surface: "plan",
        label: "Plan approved",
        input: { ...input, commandId },
        draft: commandDraft,
        draftFields: [],
      }),
    );
  };
  const commentList = {
    items:
      bodyView === "new"
        ? [...planComments]
            .sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
            .map((comment, index) => ({
              id: comment.id,
              number: index + 1,
              anchor: comment.line ? `Line ${String(comment.line)}` : "Selection",
              label: comment.body || "New comment",
              detail: comment.quote,
            }))
        : [],
    onReveal: (id: string) => {
      if (holdSwitch()) return;
      setEditingCommentId(id);
      planReviewRef.current?.reveal(id);
    },
    onClear: () => {
      controller.setComments([]);
      setEditingCommentId(null);
    },
    disabled: sendBlocked,
    uploading: note.uploading,
  };

  // The verdict buttons depend on these actions, so the failure takes a line of
  // their row, or the row's place while there are no buttons.
  const actionsError = heavySlices.error ? (
    <div
      role="alert"
      className="flex w-full items-center justify-between gap-2 text-13 text-destructive"
      data-testid="plan-actions-error"
    >
      <span>Plan actions could not be loaded.</span>
      <Button size="sm" variant="outline" onClick={() => void heavySlices.refetch()}>
        Retry
      </Button>
    </div>
  ) : null;

  return (
    <CommentLayerProvider value={layers}>
      <div
        ref={reviewRootRef}
        tabIndex={-1}
        onKeyDown={note.onRootKeyDown}
        data-plan-owner-id={plan.id}
        data-decision-pending={pendingDecision?.kind}
        className="flex min-h-0 flex-1 flex-col overflow-hidden outline-none"
      >
        <CommentLayerProvider value={dialogLayers}>
          <AlertDialog
            open={rejectOpen}
            onOpenChange={(open) => {
              if (open || draftStore.trayNotes.isUploading(controller.owner)) return;
              dialogNote.flush();
              if (controller.rejectHost() === host) controller.setRejectHost(null);
            }}
          >
            <AlertDialogContent ref={dialogRootRef} onKeyDown={dialogNote.onRootKeyDown}>
              <AlertDialogHeader>
                <AlertDialogTitle>Reject plan</AlertDialogTitle>
              </AlertDialogHeader>
              <Field>
                <FieldLabel id={`${rejectFieldId}-label`}>Feedback</FieldLabel>
                <SurfaceNoteField
                  {...dialogNote.fieldProps}
                  id={rejectFieldId}
                  ariaLabelledBy={`${rejectFieldId}-label`}
                  placeholder="What should change?"
                  required
                  autoFocus
                  offerJoinableRoles
                  editorClassName="[&_.ProseMirror]:min-h-20"
                />
                {dialogNote.disabledReason && (
                  <p id={dialogReasonId} className="comment-bar-reason" role="status">
                    {dialogNote.disabledReason}
                  </p>
                )}
              </Field>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={dialogNote.uploading}>Cancel</AlertDialogCancel>
                <Button
                  variant="destructive"
                  aria-describedby={dialogNote.disabledReason ? dialogReasonId : undefined}
                  disabled={
                    rejectProcessBlocked ||
                    dialogNote.uploading ||
                    dialogNote.empty ||
                    Boolean(dialogNote.disabledReason)
                  }
                  onClick={dialogNote.runPrimary}
                >
                  <PendingIcon pending={rejectPending} icon={X} />
                  Reject plan
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </CommentLayerProvider>

        <ScrollArea className="min-h-0 flex-1">
          <div className="px-8 pt-4 pb-4">
            {header}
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
              <PlanReview
                ref={planReviewRef}
                projectId={projectId}
                taskId={taskId}
                repoUrl={repoUrl}
                defaultBranch={defaultBranch}
                content={plan.content}
                comments={canComment ? planComments : []}
                onAddComment={canComment && !sending ? commentActions.add : undefined}
                onEditComment={commentActions.edit}
                onRemoveComment={commentActions.remove}
                onAppendUpload={appendCommentUpload}
                beginUpload={note.beginBatch}
                uploading={note.uploading}
                holdSwitch={holdSwitch}
                pending={sending}
                onUploaded={prose.onUploaded}
                holdText={holdText}
                attachesDocuments
                returnFocus={reviewRoot}
              />
            )}
          </div>
        </ScrollArea>

        {/* Validation state is folded into the single Validate control in the
          action row below (and mirrored in the collapsed bar) — no separate
          status stripe. */}
        {/* A read-only plan has no controls, so its footer collapses to nothing
          unless its actions failed to load. */}
        {actionsError && (snapshotBase == null || !(canComment || decisionPending)) ? (
          <div className="shrink-0 border-t border-line px-8 py-2">{actionsError}</div>
        ) : canComment && snapshotBase == null ? (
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
          (canComment || decisionPending) && (
            <CommentBar
              {...commentList}
              verb="send"
              surfaceNote={<SurfaceNoteField {...note.fieldProps} />}
              action={{
                disabled: sendBlocked || note.uploading || (note.empty && anchors.length === 0),
                pending: planCommand?.kind === "commentOnPlan" || persisting === "commentOnPlan",
                onClick: note.runPrimary,
              }}
              disabledReason={note.disabledReason ?? rejectReason}
              disabledReasonId={trayReasonId}
              decisions={
                <>
                  {actionsError}
                  <div className="flex flex-wrap items-center gap-2">
                    {canComment && planValidationUnavailable ? (
                      <ControlHint
                        hint={planValidationUnavailable.reason}
                        role="status"
                        testId="plan-validation-unavailable-reason"
                        focusLabel="Validation unavailable"
                        mark
                      >
                        {() => (
                          <span
                            className="text-sm text-attention"
                            data-testid="plan-validation-unavailable"
                          >
                            Validation unavailable
                          </span>
                        )}
                      </ControlHint>
                    ) : null}
                    {planValidationUnavailable ? (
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
                    ) : null}
                    {onDiscuss && (
                      <Button variant="ghost" className="text-t2" onClick={onDiscuss}>
                        Discuss
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {/* The decision itself lives in the chat's composer slot, so
                      the way to it is back to the chat — the same collapse
                      Discuss performs. A host with nothing to collapse into
                      (no callback) states the gate and offers nothing. */}
                    {canComment && onDecide && decisionGate?.refusalCode === "pending_decisions" ? (
                      <Button
                        variant="outline"
                        data-testid={`${approveTestIdPrefix}-decide`}
                        onClick={onDecide}
                      >
                        Decide
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      data-testid={`${approveTestIdPrefix}-reject`}
                      aria-describedby={rejectReason ? trayReasonId : undefined}
                      disabled={rejectProcessBlocked || note.uploading || Boolean(rejectReason)}
                      onClick={onReject}
                    >
                      <PendingIcon pending={rejectPending} icon={X} />
                      Reject
                      {anchors.length > 0 && (
                        <span className="btn-count" aria-hidden>
                          {anchors.length}
                        </span>
                      )}
                    </Button>
                    <ControlHint
                      hint={
                        canComment && decisionGate?.open === false ? decisionGate.message : null
                      }
                      role="status"
                      testId={`${approveTestIdPrefix}-blocked`}
                      focusLabel="Approve"
                    >
                      {(describedBy) => (
                        <Button
                          data-testid={`${approveTestIdPrefix}-primary`}
                          aria-describedby={describedBy}
                          disabled={
                            approveBlocked ||
                            sending ||
                            cancelValidation.isPending ||
                            anchors.length > 0 ||
                            !note.empty ||
                            note.uploading
                          }
                          onClick={onApprove}
                        >
                          <PendingIcon pending={approvePending} icon={ClipboardCheck} />
                          Approve
                        </Button>
                      )}
                    </ControlHint>
                  </div>
                </>
              }
            />
          )
        )}
      </div>
    </CommentLayerProvider>
  );
}
