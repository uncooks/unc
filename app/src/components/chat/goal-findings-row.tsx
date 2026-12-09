"use client";

import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";

/**
 * The goalie's findings, on the task they were written about.
 *
 * `GoalReturnToWorkRow` is the same act on the goalie's own transcript. This is
 * the other end of it, and until now the other end showed one `went back to
 * work` line: a verb, no reason, nothing to open. The findings existed only in
 * a PTY line that concise mode dropped.
 *
 * Three things separate this from the goalie's version, and they all follow
 * from the author being somewhere else:
 *
 * - the sentence carries its own subject (`the goal sent this task back to
 *   work`) instead of taking a name from the run frame, because there is no
 *   frame here — the event is written with no `agentId` on purpose;
 * - `marker="inbound"` draws the rule and indent that say this arrived from
 *   outside the task, with no `markerIdentity` to colour it, since a goal has
 *   no avatar to borrow a hue from;
 * - the header opens the GOAL, not a child.
 *
 * `audience="agent"`: the findings are addressed to this task's coordinator and
 * the reader is overhearing them — the same call the goalie-side row makes
 * about the same words.
 */
export function GoalFindingsRow({
  findings,
  goalTaskNumber,
  onOpenGoal,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: {
  findings: string;
  goalTaskNumber: number;
  onOpenGoal?: () => void;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  return (
    <TranscriptProseRow
      header={
        <>
          <span className="shrink-0">the goal sent this task back to work</span>
          {/* An identifier, so mono one step under the row's 13px sans
              — same treatment the goalie-side row gives the
              child it names. */}
          <span className="shrink-0 font-mono text-12 text-t3">· #{goalTaskNumber}</span>
        </>
      }
      headerAction={onOpenGoal}
      headerAriaLabel={onOpenGoal ? "Open the goal" : undefined}
      body={findings}
      audience="agent"
      marker="inbound"
      projectId={projectId}
      taskId={taskId}
      repoUrl={repoUrl}
      defaultBranch={defaultBranch}
      testId="goal-findings"
    />
  );
}
