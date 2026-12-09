"use client";

import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";

/**
 * A goalie sending a child task back to work, with the findings it wrote.
 *
 * The event's findings explain why the child task goes back to work. A verb
 * and a link to the child task are not enough on their own.
 *
 * So it takes the shape of the assignment it is, the one a coordinator's
 * `assign` already has: the author leads the sentence, the avatar stays in the
 * gutter, the brief is clamped underneath. Same act one level up — somebody
 * handing somebody else work, with the reasons attached.
 *
 * `audience="agent"`: the findings are addressed to the child's coordinator and
 * the reader is overhearing them, which is the call `COMMS_KIND_INTENT` makes
 * for every other brief.
 *
 * The header opens the child task, the body expands in place. Two targets, and
 * the split is the same one every prose row makes — `TranscriptSentence` stops
 * the click before the row can toggle underneath it.
 */
export function GoalReturnToWorkRow({
  findings,
  taskRef,
  onOpenTask,
  actorName,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: {
  /** The goalie's brief. Absent only if the stored args were unparseable, and
   *  the row is then its header alone. */
  findings?: string;
  /** The child's public `#N`, when the args carried a `task_<n>` id. */
  taskRef?: string;
  onOpenTask?: () => void;
  /** The run frame's name for the goalie, leading the sentence instead of
   *  sitting on a line of its own. */
  actorName?: string;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  return (
    <TranscriptProseRow
      actor={actorName}
      header={
        <>
          <span className="shrink-0">sent a task back to work</span>
          {/* An identifier, so mono one step under the row's 13px sans. */}
          {taskRef ? <span className="shrink-0 font-mono text-12 text-t3">· {taskRef}</span> : null}
        </>
      }
      headerAction={onOpenTask}
      headerAriaLabel={onOpenTask ? "Open the child task" : undefined}
      body={findings}
      audience="agent"
      projectId={projectId}
      taskId={taskId}
      repoUrl={repoUrl}
      defaultBranch={defaultBranch}
      testId="goal-return-to-work"
    />
  );
}
