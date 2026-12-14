"use client";

import { Check, MessageSquare, X } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { checkStatusIconClass } from "@/lib/chat-check-presentation";
import { cn } from "@/lib/utils";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { userActBody } from "@/lib/user-act-body";
import { useUncLink } from "@/contexts/unc-link";
import { useOpenCustomLink } from "@/hooks/use-custom-link-interceptor";
import { parseCustomLink } from "@/lib/custom-link";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { UserTurnRow } from "@/components/chat/user-turn-row";
import { useTaskResultView } from "@/hooks/use-task-result-view";
import { DeliveryFailureFrame } from "@/components/chat/delivery-failure";

type UserActTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "user-act" }>;

/** The plan drawer, at the revision this act was about. */
function planHref(taskId: string | undefined, planId: string | undefined): string | undefined {
  return taskId && planId
    ? `/api/go/task/${encodeURIComponent(taskId)}?planId=${encodeURIComponent(planId)}`
    : undefined;
}

/** What the reviewer was looking at, for the row's detail. */
function scopeLabel(ev: UserActTranscriptEvent): string {
  switch (ev.scope) {
    case "commit":
      return ev.sha ? `commit ${ev.sha.slice(0, 7)}` : "a commit";
    case "uncommitted":
      return "uncommitted changes";
    case "task":
      return "the whole task";
    default:
      return "the changes";
  }
}

/**
 * A person's act on a plan, a diff or a wireframe.
 *
 * One rule, shared with every other user-initiated act: if they wrote
 * something, it renders as their turn — a sentence over their own bubble, the
 * same shape an `ask_user` answer takes. The bubble holds each comment with what
 * it points at, then any freeform feedback (`userActBody`). If they wrote
 * nothing the row stored (an approval, or a row written before comments were
 * stored), it stays one quiet row on the trailing edge with the count.
 *
 * The sentence opens what the act was about: the plan drawer at that revision,
 * the wireframe revision, the Result, or the document diff. A repository diff
 * batch has no single surface to open.
 *
 * Verb labels, not `Plan approved`. The row says what a person DID, and the
 * sentence above a bubble has to be a verb phrase anyway — two vocabularies for
 * one act is the drift this component exists to end. Impersonal outcomes (a
 * merged PR, a control-plane verdict) keep their noun labels on `RailRow`,
 * because nobody did those.
 */
interface UserActRowProps {
  ev: UserActTranscriptEvent;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}

export function UserActRow(props: UserActRowProps) {
  return props.ev.variant === "result-merging" ? (
    <ResultMergingActRow {...props} />
  ) : (
    <UserActContent {...props} />
  );
}

function ResultMergingActRow(props: UserActRowProps) {
  const { ev, projectId, taskId } = props;
  const resultView = useTaskResultView(projectId, taskId);
  const issue = [resultView?.currentResult, resultView?.winningAcceptedResult].find(
    (result) => result?.id === ev.resultId && result?.currentAttemptId === ev.attemptId,
  )?.mergeIssue;
  return (
    <UserActContent
      {...props}
      mergeOutcomeUnknown={issue?.kind === "unresolved" && issue.commandId === ev.commandId}
    />
  );
}

function UserActContent({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  mergeOutcomeUnknown = false,
}: UserActRowProps & { mergeOutcomeUnknown?: boolean }) {
  const uncLink = useUncLink();
  const documentDiffDrawer = useDocumentDiffDrawer();
  const href = planHref(taskId, ev.planId);
  const wireframeRef = ev.variant === "wireframe-commented" ? ev.wireframeRef : undefined;
  const { openCustomLink } = useOpenCustomLink({ projectId, taskId, repoUrl, defaultBranch });
  const wireframeLink = wireframeRef ? parseCustomLink(wireframeRef) : null;
  // The ref names its own project; it resolves like the same link in prose,
  // so a linked project's wireframe opens there rather than under this one.
  const openWireframe =
    wireframeRef && wireframeLink
      ? () => {
          openCustomLink(wireframeLink, { metaKey: false, ctrlKey: false }, wireframeRef);
        }
      : undefined;
  const resultId = ev.resultId;
  const openResult =
    resultId && taskId && uncLink
      ? () => {
          uncLink.open(
            { kind: "result", taskId, resultId, attemptId: ev.attemptId ?? null, itemRef: null },
            { projectId },
          );
        }
      : undefined;
  const documentTarget = ev.variant === "document-commented" ? ev.documentTarget : undefined;
  const openDocument =
    documentTarget && taskId && documentDiffDrawer
      ? () => {
          const context = {
            projectId,
            taskId,
            ...(ev.resultAttemptRef ? { resultAttemptRef: ev.resultAttemptRef } : {}),
          };
          documentDiffDrawer.openDocumentDiff(
            documentTarget.kind === "proposal_diff"
              ? { ...context, target: documentTarget }
              : { ...context, target: documentTarget },
          );
        }
      : undefined;
  const onOpen = openWireframe ?? openResult ?? openDocument;
  const ariaLabel = href
    ? "Open plan"
    : openWireframe
      ? "Open wireframe"
      : openResult
        ? "Open Result"
        : openDocument
          ? "Open document diff"
          : undefined;
  const body = userActBody(ev);
  const label =
    ev.variant === "result-accept-returned"
      ? "Accepted the Result, but it needs changes first"
      : ev.variant === "result-accepted"
        ? "Accepted the Result"
        : ev.variant === "result-merging"
          ? "Merging the Result"
          : ev.variant === "result-merged"
            ? "Merged the Result"
            : ev.variant === "result-merge-failed"
              ? "Merge failed"
              : ev.variant === "result-changes-requested"
                ? "Requested changes on the Result"
                : ev.variant === "plan-approved"
                  ? "Approved the plan"
                  : ev.variant === "plan-rejected"
                    ? "Rejected the plan"
                    : ev.variant === "plan-commented"
                      ? "Commented on the plan"
                      : ev.variant === "wireframe-commented"
                        ? "Commented on the wireframe"
                        : ev.variant === "document-commented"
                          ? "Commented on the document"
                          : `Commented on ${scopeLabel(ev)}`;
  // Named per variant: `approved the plan` is close enough to the approval toast
  // that a text query would race the notification.
  const testId = `transcript-user-act-${ev.variant}`;

  if (body != null) {
    return (
      <UserTurnRow
        sentence={
          ev.variant === "result-accept-returned" ? (
            <span className="inline-flex items-center gap-1.5">
              <X className="size-3 shrink-0" />
              {label}
            </span>
          ) : (
            <span className="shrink-0">{label}</span>
          )
        }
        href={href}
        onOpen={onOpen}
        ariaLabel={ariaLabel}
        body={body}
        failure={ev.deliveryFailure}
        projectId={projectId}
        taskId={taskId}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
        testId={testId}
        data={{
          "data-direction": "user-verdict",
          ...(ev.commandId ? { "data-command-id": ev.commandId } : {}),
          ...(ev.resultId ? { "data-result-id": ev.resultId } : {}),
          ...(ev.attemptId ? { "data-attempt-id": ev.attemptId } : {}),
        }}
      />
    );
  }

  const comments = ev.commentCount ?? 0;
  const detail = mergeOutcomeUnknown
    ? "· outcome unknown"
    : comments > 0
      ? `· ${String(comments)} ${comments === 1 ? "comment" : "comments"}${
          ev.variant === "wireframe-commented" && ev.wireframeRef ? ` on ${ev.wireframeRef}` : ""
        }`
      : ev.feedbackPreview
        ? `· ${ev.feedbackPreview}`
        : undefined;

  const meta = (
    <TranscriptMetaRow
      testId={testId}
      data={{
        "data-command-id": ev.commandId,
        "data-result-id": ev.resultId,
        "data-attempt-id": ev.attemptId,
      }}
      icon={
        ev.variant === "result-merging" ? (
          <Spinner className="size-3" />
        ) : ev.variant === "plan-approved" ||
          ev.variant === "result-accepted" ||
          ev.variant === "result-merged" ? (
          <Check className={cn("size-3", checkStatusIconClass("passed"))} />
        ) : ev.variant === "plan-rejected" ||
          ev.variant === "result-changes-requested" ||
          ev.variant === "result-merge-failed" ||
          ev.variant === "result-accept-returned" ? (
          <X className="size-3" />
        ) : (
          <MessageSquare className="size-3" />
        )
      }
      label={label}
      detail={detail}
      align="right"
      tier="outcome"
      href={href}
      onClick={onOpen}
      ariaLabel={ariaLabel}
    />
  );
  return ev.deliveryFailure !== undefined ? (
    <DeliveryFailureFrame message={ev.deliveryFailure}>{meta}</DeliveryFailureFrame>
  ) : (
    meta
  );
}
