"use client";

import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { cn } from "@/lib/utils";
import { MessageSquareText } from "lucide-react";
import { MarkdownView } from "@/components/markdown-view";
import { literalEmptyLinePlaceholders } from "@/lib/markdown-render";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import type { SystemInputKind } from "@/server/db/json-types";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";

/**
 * The non-comms `SystemInput` rows — lifecycle notices and agent reminders.
 * Verbose-only: concise keeps `comms` alone, which is the premise of
 * the mode (`lib/transcript-verbosity.ts`).
 *
 * Comms kinds do NOT come through here. They map to `kind: "directed"` and
 * render as a sentence over prose (`DirectedMessageRow`); these are the ones
 * with nobody to attribute them to, so they stay a label and a disclosure.
 */

export const SYSTEM_INPUT_LABELS = {
  assignment: "Assignment",
  question: "Question",
  blocker: "Blocker",
  blocker_resolved: "Blocker resolved",
  blocker_cascade_ready: "Blocker cascade ready",
  worker_errored: "Worker error",
  worker_exited: "Worker exited",
  worker_spawn_failed: "Worker spawn failed",
  assignment_finished: "Assignment finished",
  question_answered: "Question answered",
  child_status_notice: "Child status",
  goal_child_notice: "Goal child notice",
  task_notice: "Task update",
  task_assignment: "Task assignment",
  memory_review: "Memory review",
  resume_continue_nudge: "Resume nudge",
  incomplete_todos_nudge: "Incomplete todos nudge",
  pre_plan_changes_nudge: "Pre-plan changes nudge",
  unsubmitted_result_nudge: "Result not submitted",
  ci_failure_unfixed_nudge: "CI failure unfixed",
  worker_work_unintegrated_nudge: "Worker work unintegrated",
  workers_idle_unstopped_nudge: "Workers idle unstopped",
  result_accept_workers_unstopped_nudge: "Acceptance blocked: workers running",
  result_accept_work_unintegrated_nudge: "Acceptance blocked: work not integrated",
  result_accept_goal_children_nudge: "Acceptance blocked: goal tasks open",
  long_idle_workers_nudge: "Workers idle too long",
  stale_blocker_nudge: "Stale blocker nudge",
  run_dev_server_nudge: "Run dev server",
  finish_task_nudge: "Finish task nudge",
  goal_idle_nudge: "Goal idle nudge",
  goal_pending_decision_nudge: "Goal pending decision nudge",
  plan_verdict: "Plan decision",
  validation_assignment: "Validation assignment",
  validation_settlement: "Validation report",
  integration_delivery: "Integration delivery",
  cross_task_question: "Cross-task question",
  cross_task_answer: "Cross-task answer",
  result_invalidated_notice: "Result invalidated",
  chat_mention_notice: "Chat mention",
  colleague_joined_notice: "Colleague joined",
  todo_cancelled_notice: "Todo cancelled",
  goal_replacement_notice: "Goal replacement",
  goal_relation_notice: "Goal relation",
  goal_feedback_notice: "Goal feedback",
  review_notice: "Review feedback",
  document_repair_notice: "Document repair",
  replanning_notice: "Return to planning",
  user_chat: "User chat",
  handoff_return_notice: "Handoff returned",
  memory_repair_notice: "Memory repair",
  document_attachment_notice: "Document attachment",
  document_comments: "Document comments",
  plan_comments: "Plan comments",
  wireframe_comments: "Wireframe comments",
  code_comments: "Code comments",
  git_sync_request: "Git sync request",
  finding_notice: "Finding update",
  validation_notice: "Validation notice",
  git_push_request: "Git push request",
  fork_failure_notice: "Fork failed",
  merge_conflict_notice: "Merge conflict",
  channel_routing_notice: "Channel routing",
  channel_attached_notice: "Channel attached",
  plan_validation_findings_nudge: "Plan findings nudge",
  result_validation_findings_nudge: "Result findings nudge",
} as const satisfies Record<SystemInputKind, string>;

export type SystemEvent = Extract<ChatTranscriptEvent, { kind: "system" }>;
export function SystemInputRow({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  nested = false,
}: {
  ev: SystemEvent;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  nested?: boolean;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure(`system:${ev.id}`);
  const label = SYSTEM_INPUT_LABELS[ev.inputKind];
  const preview = ev.text.split("\n")[0] ?? "";

  return (
    <div className="chat-meta-stack">
      <TranscriptMetaRow
        icon={<MessageSquareText className="size-3" />}
        label={label}
        detail={!expanded && preview ? preview : undefined}
        expanded={expanded}
        expandable
        nested={nested}
        onClick={() => {
          setExpanded((p) => !p);
        }}
        className="w-full"
      />
      {expanded ? (
        <div
          className={cn(
            "chat-meta-expanded-content min-w-0 whitespace-normal",
            nested ? "pl-[26px]" : "pl-[18px]",
          )}
        >
          {/* Shows the text as the agent receives it, `<br />` placeholders included. */}
          <MarkdownView
            value={literalEmptyLinePlaceholders(ev.text)}
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Sub-second latencies stay in ms; anything longer reads better in seconds.
 * Summed run latencies routinely cross into multi-second territory, where
 * `1432ms` is noticeably harder to scan than `1.4s`.
 */
export function formatLatency(ms: number): string {
  return ms < 1000 ? `${String(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function SystemInputGroup({
  events: evts,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: {
  events: SystemEvent[];
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure(`systems:${evts[0]?.id ?? ""}`);
  const uniqueLabels = [...new Set(evts.map((e) => SYSTEM_INPUT_LABELS[e.inputKind]))];
  const label = `${String(evts.length)} × ${uniqueLabels.join(", ")}`;

  return (
    <div className="chat-meta-stack">
      <TranscriptMetaRow
        icon={<MessageSquareText className="size-3" />}
        label={label}
        expanded={expanded}
        expandable
        onClick={() => {
          setExpanded((p) => !p);
        }}
        className="w-full"
      />
      {expanded
        ? evts.map((event) => (
            <SystemInputRow
              key={event.id}
              ev={event}
              projectId={projectId}
              taskId={taskId}
              repoUrl={repoUrl}
              defaultBranch={defaultBranch}
              nested
            />
          ))
        : null}
    </div>
  );
}

/**
 * Bubble for a viewable file artifact (html-snippet or screenshot) in the
 * transcript. Both open the shared, responsive `ArtifactDialog` in-page:
 * - html-snippet → compact chip trigger
 * - screenshot   → inline thumbnail preview trigger (no more new-tab navigation)
 */
