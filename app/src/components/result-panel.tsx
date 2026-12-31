"use client";

import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { slackWriteWarningCopy } from "@/lib/slack-write-warnings";

import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useResultReview, type ResultReviewTarget } from "@/hooks/use-result-review";
import { useValidationRequestPending } from "@/hooks/use-validation-request-pending";
import { useNow } from "@/hooks/use-now";

import { useRevealTarget } from "@/hooks/use-reveal-target";
import { ExternalLink, RotateCw } from "lucide-react";
import type { ResultTaskAttemptView, ResultTaskView } from "@/server/engine/results/task-view";
import { Button } from "@/components/ui/button";
import {
  ValidationFindingsSection,
  type FindingsSelection,
} from "@/components/validation-findings";
import { formatRelativeAgo } from "@/lib/relative-time";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { PendingIcon } from "@/components/ui/pending-icon";
import { MarkdownView } from "@/components/markdown-view";
import { ResultPublicationRetry } from "@/components/result-publication-retry";
import { ResultPublicationManagement } from "@/components/result-publication-management";
import { ResultDecisions } from "@/components/result-decisions";
import { ResultItems } from "@/components/result-items";
import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";
import { TranscriptSentence } from "@/components/chat/transcript-sentence";
import { useUncLink } from "@/contexts/unc-link";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { isManagerKind } from "@/lib/manager-task";
import { derivePrStatus } from "@/lib/pr-status";
import {
  resultAttemptValidationReason,
  resultAttemptValidationRetryable,
} from "@/lib/result-status";

const RESULT_ACTION_SLICES = ["agents", "projectSetup"] as const;
/** Read apart from the action slices, so the PR status never holds the decisions back. */
const RESULT_ARTIFACT_SLICES = ["artifacts"] as const;

/** Where a drawer opened on the code review lands: the pass or target the
 *  entry point named, and the one finding a ref named. */
export interface ResultReviewFocus {
  selection: FindingsSelection;
  focusFindingRef: string | null;
}

/** The review decision as the verb of its history sentence. */
const REVIEW_DECISION_VERB: Record<ResultTaskAttemptView["reviews"][number]["decision"], string> = {
  accept: "accepted",
  changes_requested: "requested changes",
  member_completion: "completed",
  member_override: "accepted over findings",
  provider_merge: "merged",
  provider_close: "closed without merge",
};

/** Where the decision came from, when it is not the app itself: the
 *  sentence's subject when no person or agent decided. */
const REVIEW_INGRESS_LABEL: Partial<
  Record<ResultTaskAttemptView["reviews"][number]["ingress"], string>
> = {
  git_webhook: "Git provider",
  slack: "Slack",
  mcp_agent: "Agent tool",
  scheduler: "Scheduler",
};

/** The actors `task-view` names when no person or agent decided — the source
 *  says who it was, so the sentence names that instead. */
const PLACEHOLDER_ACTORS = new Set(["System", "Provider"]);

/** A SHA as the rest of the drawer writes one: 9 characters, full on hover. */
function ShortSha({ sha }: { sha: string }) {
  return <span title={sha}>{sha.slice(0, 9)}</span>;
}

/**
 * Why the attempt's validation could not run, and Retry for it. The header
 * chip carries the status and the Code review section carries the passes. A
 * round a member cancelled shows neither: nothing failed, and the status
 * line's Validate starts another pass.
 */
/**
 * The panel may retry an attempt's validation: an acting surface on the
 * current attempt of a live review. A Manager task has no validation, so its
 * unavailable pass keeps its reason without a Retry.
 */
export function validationRetryAllowed(input: {
  readOnly: boolean;
  managerTask: boolean;
  currentAttempt: boolean;
  reviewLive: boolean;
}): boolean {
  return !input.readOnly && !input.managerTask && input.currentAttempt && input.reviewLive;
}

export function ResultValidationRetry({
  attempt,
  retryAllowed,
  disabled,
  pending,
  onRetry,
}: {
  attempt: ResultTaskAttemptView;
  /** The surface may act on the attempt: not read-only, current, review live. */
  retryAllowed: boolean;
  disabled: boolean;
  pending: boolean;
  onRetry: () => void;
}) {
  const canRetry = retryAllowed && resultAttemptValidationRetryable(attempt);
  const reason = resultAttemptValidationReason(attempt);
  if (!canRetry && !reason) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-13">
      {canRetry ? (
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onRetry}>
          <PendingIcon pending={pending} icon={RotateCw} />
          Retry validation
        </Button>
      ) : null}
      {reason ? <p className="w-full text-12 text-t3">{reason}</p> : null}
    </div>
  );
}

/**
 * The Result's CONTENT, and nothing around it.
 *
 * No header, no page padding, no width cap: the drawer that hosts it names the
 * surface in its own `DrawerHeader` and pads its own scroller, the way every
 * other entity drawer body does. A second header and nested scroller would
 * duplicate the identity and shift the content out of the drawer's grid.
 *
 * The attempt selection is the HOST's, for the same reason: the header states
 * which attempt is on screen, so it cannot be the one thing that does not know,
 * and the picker rides the host drawer's control cluster.
 */
export function ResultPanel({
  projectId,
  taskId,
  result,
  attempt,
  reviewTarget,
  focusItemRef = null,
  review = null,
  readOnly = false,
  onClose,
}: {
  projectId: string;
  taskId: string;
  result: ResultTaskView;
  /** The attempt on screen, chosen by the host. */
  attempt: ResultTaskAttemptView;
  reviewTarget?: ResultReviewTarget | null;
  /** What a `resultItem` ref named: opens the supporting disclosure when the
   *  item is in it, and marks the row. */
  focusItemRef?: string | null;
  /** Opened on the code review: scrolls to it, on the pass or finding named. */
  review?: ResultReviewFocus | null;
  /**
   * Suppresses EVERY mutation control, not just the review footer.
   *
   * A withheld `reviewTarget` is not read-only: `requestValidation` and
   * `retryResultValidation` gate on the attempt and the task's assess state,
   * and `retryResultPublication` gates only on publication state. A cancelled
   * Result with a failed publication would still offer a button that acts on
   * it. This prop is the boundary; `reviewTarget === null` stays what it is,
   * an absent review assignment.
   */
  readOnly?: boolean;
  /** Closes the drawer after a review command is persisted on this device. Absent inline. */
  onClose?: () => void;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const snapshotQuery = useNormalizedTaskSnapshot({ projectId, taskId });
  const heavySlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotQuery.data,
    slices: RESULT_ACTION_SLICES,
  });
  const artifactSlices = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: snapshotQuery.data,
    slices: RESULT_ARTIFACT_SLICES,
  });
  const artifactData = artifactSlices.data;
  // The same PR row status the sidebar shows, for the PR the code item names.
  const prStatus = (pullRequestNumber: number) => {
    if (!artifactData) return undefined;
    const pr = artifactData.artifacts.find(
      (artifact) => artifact.type === "pr" && artifact.prNumber === pullRequestNumber,
    );
    return pr
      ? derivePrStatus(pr.refData, artifactData.prEventStatuses[pullRequestNumber])
      : undefined;
  };
  const reviewable = attempt.id === reviewTarget?.attemptId;
  // Validation retries need the panel's roster. Decisions and publication
  // retries each live in their shared control, with their own mutation state.
  const { reviewLive, retryValidation, retryUnavailableValidation, retryCurrentValidation } =
    useResultReview({
      projectId,
      taskId,
      result,
      attempt,
      reviewTarget,
      context: heavySlices.data,
    });
  const codeEvidence =
    attempt.items.find(
      (item) => item.type === "repository_snapshot" || item.type === "goal_child_snapshot",
    ) ?? null;
  // The review is the Result's, across every attempt: the section keeps the
  // entry point's pass selection when there is one, and otherwise opens on
  // the attempt on screen.
  const reviewSelection: FindingsSelection = review?.selection ?? {
    kind: "result",
    attemptId: attempt.id,
  };
  // Shared per task with the status line's Validate, so either surface spins.
  const validationRequested = useValidationRequestPending(taskId, { kind: "result" });
  const retryPending =
    retryValidation.isPending || retryUnavailableValidation.isPending || validationRequested;
  const retryAllowed = validationRetryAllowed({
    readOnly,
    managerTask: snapshotQuery.data ? isManagerKind(snapshotQuery.data.task) : false,
    currentAttempt: attempt.id === result.currentAttemptId,
    reviewLive,
  });
  const reviewKey = review ? JSON.stringify(review) : null;
  // A named finding owns the reveal; the section must not override it.
  const reviewRef = useRevealTarget(review?.focusFindingRef ? null : reviewKey, "start");

  const actionsNotice = heavySlices.error ? (
    <div
      role="alert"
      className="flex w-full items-center justify-between gap-2 text-13 text-destructive"
      data-testid="result-actions-error"
    >
      <span>Result actions could not be loaded.</span>
      <Button size="sm" variant="outline" onClick={() => void heavySlices.refetch()}>
        Retry
      </Button>
    </div>
  ) : null;

  return (
    // One rhythm for the drawer: every section — the submission, the review,
    // the history, the decision — sits 40px from the next, and none adds
    // padding of its own or draws a rule to say so. Inside a section, its
    // heading sits 12px above the content, and prose 12px above its table:
    // the gap inside a section stays well under the gap between two, so each
    // reads as one group. Rules belong to the tables.
    <section
      className="flex min-w-0 flex-col gap-10"
      aria-label={`${result.wire} review`}
      data-testid="result-panel"
    >
      {/* The submission: what the attempt says, then what it handed over,
          then what became of its validation and pull request — all of it the
          attempt's own. It opens the drawer, under the header that names the
          attempt, so it needs no heading of its own. */}
      <section className="flex min-w-0 flex-col gap-3" aria-label="Submission">
        <MarkdownView
          className="text-15 text-t1"
          value={attempt.summary}
          projectId={projectId}
          taskId={taskId}
        />
        {/* What was handed over, as one bounded object under the prose that
            describes it: radius 12 around 4px of air, so the rows' radius 8
            sits concentric inside it. */}
        <div className="min-w-0 rounded-12 border border-line p-1">
          <ResultItems
            attempt={attempt}
            projectId={projectId}
            taskId={taskId}
            focusItemRef={focusItemRef}
            prStatus={prStatus}
          />
        </div>
        {attempt.slackCardWarnings.length > 0 ? (
          <p
            role="status"
            data-testid="result-slack-card-warning"
            className="text-12 text-attention"
          >
            {slackWriteWarningCopy(attempt.slackCardWarnings)}
          </p>
        ) : null}
        <ResultValidationRetry
          attempt={attempt}
          retryAllowed={retryAllowed}
          disabled={!readiness.canRetryResult || retryPending}
          pending={retryPending}
          onRetry={retryCurrentValidation}
        />
        {/* A line only while the pull request is not there yet. A designated
            one is already the code item's link and its `MR #N`, with the
            branch and head beside it, so a block restating them said
            everything twice. */}
        {attempt.publication.state === "pending" ? (
          <p className="text-13 text-t3">Pull request creation is in progress.</p>
        ) : attempt.publication.state === "failed" ? (
          <ResultPublicationRetry
            projectId={projectId}
            taskId={taskId}
            resultId={result.id}
            attemptId={attempt.id}
            publication={attempt.publication}
            readOnly={readOnly}
          />
        ) : null}
      </section>
      {/* The code review the decision is made on, in the drawer that makes it:
          the same tabs, filter and finding decisions the findings drawer had. */}
      <ValidationFindingsSection
        sectionRef={reviewRef}
        projectId={projectId}
        taskId={taskId}
        selection={reviewSelection}
        focusFindingRef={review?.focusFindingRef ?? null}
        onClose={onClose}
      />
      {attempt.reviews.length ? (
        <section className="flex min-w-0 flex-col gap-3" aria-label="Result review history">
          {/* The same section header the code review wears. */}
          <h2 className="shead">Review history</h2>
          {/* The items' card: same frame, same row, no rules between. */}
          <div className="flex min-w-0 flex-col rounded-12 border border-line p-1">
            {attempt.reviews.map((entry) => (
              <ReviewEntry
                key={entry.id}
                entry={entry}
                submittedHeadSha={codeEvidence?.snapshot?.headSha ?? null}
                projectId={projectId}
                taskId={taskId}
              />
            ))}
          </div>
        </section>
      ) : null}
      {!readOnly ? (
        <ResultPublicationManagement
          projectId={projectId}
          taskId={taskId}
          reviews={attempt.reviews}
        />
      ) : null}
      {/* The same block the transcript card renders — see `ResultDecisions`.
          The panel adds no control of its own to it: Accept and merge is a
          variant of Accept and rides its split button, and the retries above
          act on validation and publication, not on the review. */}
      {reviewable && !readOnly && heavySlices.sliceStates.actions.data === undefined ? (
        // The decision row before the context it decides on has loaded: its
        // buttons' shape, not buttons that cannot act yet.
        (actionsNotice ?? (
          <SkeletonStatus
            className="flex flex-wrap items-center justify-end gap-2"
            data-testid="result-decisions-loading"
          >
            <Skeleton className="h-8 w-32" />
            <Skeleton className="h-8 w-24" />
          </SkeletonStatus>
        ))
      ) : (
        <ResultDecisions
          projectId={projectId}
          taskId={taskId}
          result={result}
          attempt={attempt}
          reviewTarget={reviewTarget}
          context={heavySlices.data ?? null}
          readOnly={readOnly}
          actionsNotice={actionsNotice}
          onClose={onClose}
        />
      )}
    </section>
  );
}

/**
 * One review decision as a row of the items' card: the decision, then who,
 * from where and when on the right; the commits it named; its feedback.
 */
function ReviewEntry({
  entry,
  submittedHeadSha,
  projectId,
  taskId,
}: {
  entry: ResultTaskAttemptView["reviews"][number];
  /** The head the attempt submitted; an accepted head is named only when it
   *  differs. */
  submittedHeadSha: string | null;
  projectId: string;
  taskId: string;
}) {
  const uncLink = useUncLink();
  const now = useNow(60_000);
  // The person or agent who decided; failing one, where the decision came
  // from; failing both, the placeholder `task-view` named.
  const actor = PLACEHOLDER_ACTORS.has(entry.actor)
    ? (REVIEW_INGRESS_LABEL[entry.ingress] ?? entry.actor)
    : entry.actor;
  const acceptedHead =
    submittedHeadSha && entry.acceptedHeadSha && entry.acceptedHeadSha !== submittedHeadSha
      ? entry.acceptedHeadSha
      : null;
  const revision = entry.acceptedProviderRevision;
  return (
    <div
      className="flex min-w-0 flex-col gap-1 px-2 py-2 text-13 leading-[18px]"
      data-testid="result-review-entry"
    >
      {/* The transcript's opening sentence, with the time parked where a chat
          row parks its chip: the drawer has no gutter to hang it in. The
          decision is a verb, not a badge — the header chip is the attempt's
          standing, and this is one event on the way to it. */}
      <TranscriptSentence
        actor={actor}
        trailing={
          <span className="text-13 text-t3" title={entry.createdAt.toLocaleString()}>
            {formatRelativeAgo(entry.createdAt, now)}
          </span>
        }
      >
        {REVIEW_DECISION_VERB[entry.decision]}
      </TranscriptSentence>
      {acceptedHead || entry.mergeSha ? (
        <div className="font-mono text-11 text-t3">
          {acceptedHead ? (
            <>
              accepted <ShortSha sha={acceptedHead} />
            </>
          ) : null}
          {acceptedHead && entry.mergeSha ? " · " : null}
          {entry.mergeSha ? (
            <>
              merge <ShortSha sha={entry.mergeSha} />
            </>
          ) : null}
        </div>
      ) : null}
      {/* The feedback is the transcript's prose row without its sentence —
          the one above, with the commits between them: the chat body's
          15/24, clamped to 3 lines, the row the trigger for "Read more". A CI
          report's fenced log stays inside the clamp until it is asked for. */}
      {entry.feedback ? (
        <div className="min-w-0 text-15">
          <TranscriptProseRow
            stateKey={`review:${entry.id}`}
            body={entry.feedback}
            projectId={projectId}
            taskId={taskId}
          />
        </div>
      ) : null}
      {revision === "source unavailable" ? (
        <span className="text-12 text-t3">source unavailable</span>
      ) : revision ? (
        <button
          type="button"
          className="inline-flex items-center gap-1 self-start text-12 text-link hover:underline"
          onClick={() => {
            uncLink?.open(
              {
                kind: "document",
                documentId: revision.documentId,
                revisionId: revision.documentRevisionId,
              },
              { projectId, actingTaskId: taskId },
            );
          }}
        >
          Open accepted provider revision v{String(revision.documentVersion)}
          <ExternalLink className="size-3" />
        </button>
      ) : null}
    </div>
  );
}
