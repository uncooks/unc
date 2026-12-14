"use client";

import { cn } from "@/lib/utils";
import { senderDisplayName } from "@/components/agent-tag";
import { acceptedResultChip, resultAttemptChip } from "@/lib/result-status";
import { ResultPublicationRetry } from "@/components/result-publication-retry";
import { ResultPublicationManagement } from "@/components/result-publication-management";
import { ResultDecisions } from "@/components/result-decisions";
import { ResultItems } from "@/components/result-items";
import { useUncLink } from "@/contexts/unc-link";
import { useTaskResultView } from "@/hooks/use-task-result-view";
import type { ResultTaskAttemptView, ResultTaskView } from "@/server/engine/results/task-view";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";
import type { ResultTranscriptEvent } from "@/components/chat/transcript-event-types";
import { TranscriptPeer } from "@/components/chat/transcript-peer";
import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";

/**
 * A Result attempt submitted for review — the transcript's record of the
 * deliverable arriving.
 *
 * The event carries the immutable submission (summary, ids, author). Review
 * state never rides it: the row joins the attempt live from the task's Result
 * slice, so the chip at the end of the sentence says what the attempt is NOW —
 * ready for review while the decision is the reader's, running while a pass
 * runs, accepted once it landed, with no second row for the change of state.
 * The same join decides whether the inline Accept / Request changes controls
 * mount: only while this attempt is the task's live review target. Everything
 * heavier — override, accept and merge, attempt history —
 * lives behind the header in the Result drawer.
 *
 * The summary is NEVER clamped (`collapsible={false}`). Every other transcript
 * row is one line of a log the reader skims; this one is the deliverable the
 * task exists to produce, and it is what the decision beneath it is made on —
 * hiding two thirds of it behind "Read more" asks for a verdict on a summary
 * the card refuses to show.
 *
 * The styling is the transcript's milestone treatment (`.result-card` in
 * components.css): every attempt is a bordered card tinted in its chip's
 * tone — amber while the decision is the reader's, green once accepted, red
 * when a pass could not run, grey for the rest — so an attempt reads the same
 * whatever became of it.
 *
 * An attempt the slice no longer carries renders from the event alone, its
 * controls dropped and the header still opening the drawer that reads it by
 * id. An accepted one (a conversation checkpoint accepted while its task stays
 * open, or one that lost) keeps a green "Accepted" chip from the slice's
 * accepted-attempt ids; any other (a cancelled Result) drops the chip.
 */
export function ResultRow({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  agentRoleMap,
  agentAvatarMap,
  filterAgentId = null,
  actorName,
}: {
  ev: ResultTranscriptEvent;
  projectId: string;
  taskId?: string;
  /** The summary is prose like any other, so it links SHAs and branches. */
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** Agent id → wire name, naming the submitter under an agent filter. */
  agentRoleMap?: Map<number, string>;
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
  filterAgentId?: number | null;
  /** The run frame's name for the coordinator, handed down to lead the
   * sentence instead of sitting on a line of its own (see ValidationRow). */
  actorName?: string;
}) {
  const uncLink = useUncLink();
  const resultView = useTaskResultView(projectId, taskId);
  // Under a filter the run header is suppressed, so this row is the only place
  // the coordinator can be named. Unfiltered the header has it already.
  const named = filterAgentId != null && ev.agentId !== filterAgentId;
  const submitterIdentity = ev.agentId != null ? agentAvatarMap?.get(ev.agentId) : undefined;
  const submitterName =
    ev.agentId != null ? (agentRoleMap?.get(ev.agentId) ?? `#${String(ev.agentId)}`) : "agent";
  const liveAttemptIn = (result: ResultTaskView | null | undefined): ResultTaskAttemptView | null =>
    result?.attempts.find((item) => item.id === ev.attemptId) ?? null;
  const live =
    liveAttemptIn(resultView?.currentResult) ?? liveAttemptIn(resultView?.winningAcceptedResult);
  const liveResult = liveAttemptIn(resultView?.currentResult)
    ? (resultView?.currentResult ?? null)
    : liveAttemptIn(resultView?.winningAcceptedResult)
      ? (resultView?.winningAcceptedResult ?? null)
      : null;
  // A conversation checkpoint accepted while its task stays open is in
  // neither view; the accepted-attempt ids still say what it is.
  const chip = live
    ? resultAttemptChip(live)
    : resultView?.acceptedAttemptIds.includes(ev.attemptId)
      ? acceptedResultChip()
      : null;
  const summary = live?.summary ?? ev.summary;
  const reviewTarget = resultView?.resultReviewTarget ?? null;
  // The inline controls mount only while this attempt IS the live review
  // target — the object form keeps the non-null narrowing the props need.
  const actionable =
    live !== null &&
    liveResult !== null &&
    reviewTarget !== null &&
    reviewTarget.resultId === liveResult.id &&
    reviewTarget.attemptId === ev.attemptId &&
    liveResult.currentAttemptId === ev.attemptId
      ? { result: liveResult, attempt: live }
      : null;
  const openResult = uncLink
    ? () => {
        uncLink.open(
          {
            kind: "result",
            taskId: taskId ?? "",
            resultId: ev.resultId,
            attemptId: ev.attemptId,
            itemRef: null,
          },
          { projectId },
        );
      }
    : undefined;

  // Every attempt is one card, tinted in its chip's tone, so the card and the
  // chip at the end of its header always agree.
  return (
    <div
      className={cn("result-card", `is-${chip?.tone ?? "neutral"}`)}
      data-testid="result-card"
      {...(live ? { "data-result-state": live.state } : {})}
    >
      <TranscriptProseRow
        actor={actorName}
        header={
          <>
            {named ? (
              <TranscriptPeer
                name={senderDisplayName(submitterName)}
                identity={submitterIdentity}
              />
            ) : null}
            <span className="min-w-0 truncate">submitted a Result for review</span>
          </>
        }
        headerTrailing={chip ? <span className={chip.className}>{chip.label}</span> : null}
        collapsible={false}
        headerAction={openResult}
        headerAriaLabel={openResult ? "Open Result review" : undefined}
        body={summary}
        footer={
          live || actionable ? (
            <>
              {/* What was submitted, as lines — the same list the drawer
                  shows, so opening the drawer is for reading an item, not for
                  finding out there were any. */}
              {live && taskId ? (
                <div className="mt-3">
                  <ResultItems attempt={live} projectId={projectId} taskId={taskId} />
                </div>
              ) : null}
              {live && liveResult && taskId && live.publication.state === "failed" ? (
                <ResultPublicationRetry
                  projectId={projectId}
                  taskId={taskId}
                  resultId={liveResult.id}
                  attemptId={live.id}
                  publication={live.publication}
                  readOnly={liveResult.currentAttemptId !== live.id}
                />
              ) : null}
              {live && taskId ? (
                <ResultPublicationManagement
                  projectId={projectId}
                  taskId={taskId}
                  reviews={live.reviews}
                />
              ) : null}
              {/* Mounted only while this attempt IS the task's live review
                  target, so the gate query and the mutation hooks never spin
                  up for a decision that cannot be made from here. The roster
                  is null: Accept and Request changes read none, and the retry
                  controls that do live in the drawer. */}
              {live && liveResult && taskId ? (
                <ResultDecisions
                  className="mt-3"
                  projectId={projectId}
                  taskId={taskId}
                  result={liveResult}
                  attempt={live}
                  reviewTarget={reviewTarget}
                  context={null}
                />
              ) : null}
            </>
          ) : undefined
        }
        marker={named ? "inbound" : "none"}
        markerIdentity={named ? submitterIdentity : undefined}
        projectId={projectId}
        taskId={taskId}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
      />
    </div>
  );
}
