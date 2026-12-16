"use client";

import { memo, useMemo, type ReactNode } from "react";
import { Bot, FileText, Plug } from "lucide-react";
import { MarkdownView } from "@/components/markdown-view";
import { ChatBubble } from "@/components/chat-message-bubbles";
import { UserChatRow } from "@/components/chat/user-chat-row";
import type { ChatRetryKind } from "@/lib/chat-retry-overlay";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import { useMemoryRowNavigation } from "@/hooks/use-memory-row-navigation";
import { useHistoricalBranchOpen } from "@/hooks/use-historical-branch-open";
import { Spinner } from "@/components/ui/spinner";
import { useDiffDrawerContext } from "@/contexts/diff-drawer";
import { useUncLink } from "@/contexts/unc-link";
import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { useWithdrawnCommitArtifactIds } from "@/contexts/withdrawn-commits";
import type { ArtifactType, GitProvider, ValidationEffort } from "@/server/db/schema";
import { artifactTranscriptPresentation } from "@/lib/artifact-view";
import { ArtifactTypeIcon } from "@/components/artifact-type-icon";
import type { ValidationFindingRow } from "@/server/engine/task-views";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { documentTranscriptLinkTarget } from "@/lib/chat-transcript-events";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { ToolCallRow } from "@/components/chat/tool-rows";
import { SystemInputRow, formatLatency } from "@/components/chat/system-input-rows";
import { DreamingBubble } from "@/components/chat/dreaming-row";
import { CheckTranscriptRow } from "@/components/chat/check-row";
import { RailRow } from "@/components/chat/rail-row";
import { ChannelEventRow, ChannelMessageRow, ChannelPostRow } from "@/components/chat/channel-rows";
import { userActFailureReason } from "@/lib/user-act-body";
import { UserActRow } from "@/components/chat/user-act-row";
import { DirectedMessageRow } from "@/components/chat/directed-message-row";
import { ArtifactChipBubble } from "@/components/chat/artifact-chip-bubble";
import { TaskStatusTranscriptRow } from "@/components/chat/task-status-row";
import { ChildTransitionRow } from "@/components/chat/child-transition-row";
import { GoalFindingsRow } from "@/components/chat/goal-findings-row";

import { ValidationRow } from "@/components/chat/validation-row";
import { ResultRow } from "@/components/chat/result-row";
import type {
  SubagentTranscriptEvent,
  ValidationTranscriptEvent,
} from "@/components/chat/transcript-event-types";
import { DeliveryFailureFrame } from "@/components/chat/delivery-failure";

function TranscriptErrorRow({
  message,
  detail,
  reason,
  testId,
  data,
}: {
  message: string;
  detail?: string;
  reason?: string;
  testId?: string;
  data?: Record<string, string | undefined>;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure("error-details");
  if (reason)
    return (
      <div className="chat-meta-stack" data-testid={testId} {...data}>
        <TranscriptMetaRow icon={<span aria-hidden="true">✕</span>} label={message} tone="error" />
        <TranscriptMetaRow label={reason} tone="error" wrapLabel />
      </div>
    );
  // No icon on the summary: its red tone already conveys the failure.
  if (!detail) return <TranscriptMetaRow label={message} tone="error" />;
  return (
    <div className="chat-meta-stack">
      <TranscriptMetaRow label={message} tone="error" />
      <TranscriptMetaRow
        label="Details"
        expandable
        expanded={expanded}
        onClick={() => {
          setExpanded((value) => !value);
        }}
      />
      {expanded ? (
        <pre className="chat-meta-expanded-content mt-1 max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-words pl-[18px] font-mono text-xs text-muted-foreground">
          {detail}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * A failed call is one red header: server, tool and status share the label,
 * so the row's error tone paints all of it. Its error text, often a long
 * server response, waits behind the header's disclosure.
 */
function ExternalMcpCallRow({
  ev,
}: {
  ev: Extract<ChatTranscriptEvent, { kind: "external-mcp-call" }>;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure("mcp-error");
  const label = ev.tool ?? ev.method;
  if (ev.status !== "error")
    return (
      <TranscriptMetaRow
        icon={<Plug className="size-3" />}
        label={ev.server}
        detail={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0">· {label}</span>
            <span className="shrink-0">· {formatLatency(ev.latencyMs)}</span>
          </span>
        }
      />
    );
  // A tool failure arrives over a successful transport (2xx). Anything else
  // that failed, including legacy rows without `httpStatus`, is transport.
  const toolFailed = ev.httpStatus !== undefined && ev.httpStatus >= 200 && ev.httpStatus < 300;
  const header = `${ev.server} · ${label} · ${toolFailed ? "tool error" : "transport error"}`;
  if (!ev.error)
    return <TranscriptMetaRow icon={<Plug className="size-3" />} label={header} tone="error" />;
  return (
    <div className="chat-meta-stack">
      <TranscriptMetaRow
        icon={<Plug className="size-3" />}
        label={header}
        tone="error"
        expandable
        expanded={expanded}
        onClick={() => {
          setExpanded((value) => !value);
        }}
      />
      {expanded ? (
        <pre className="chat-meta-expanded-content mt-1 max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-words pl-[18px] font-mono text-xs text-muted-foreground">
          {ev.error}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * One transcript event → one row.
 *
 * The switch has NO return-type annotation on purpose — see the note on the
 * `default`-less `switch (ev.kind)`: TypeScript's exhaustiveness check is what
 * catches a new transcript kind here, and an annotation would let a missing
 * case fall through to `undefined` and render nothing, silently.
 */

/** A withdrawn commit was either rewritten away, or its replacement is recorded
 *  under another entry; the copy has to be true of both. */
export const WITHDRAWN_COMMIT_TOOLTIP =
  "Replaced: the branch was rewritten (amend, rebase) or this commit is listed under another entry";

export const ChatTranscriptEventRow = memo(function ChatTranscriptEventRow({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  bubbleTestIds,
  executionPaused = false,
  interruptDisabled = false,
  cancelDisabled = false,
  retryDisabled = false,
  retryCommand,
  onRetry,
  onDiscardCommand,
  onInterruptAndSend,
  onCancel,
  onSubagentClick,
  onValidationClick,
  validationEffort,
  liveFindings,
  canActOnFindings,
  agentRoleMap,
  agentAvatarMap,
  filterAgentId,
  gitProvider,
  actorName,
  followedByEvents,
}: {
  ev: ChatTranscriptEvent;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  bubbleTestIds?: { user?: string; agent?: string };
  /** Agent id → display name, completing a directed message's phrase. */
  agentRoleMap?: Map<number, string>;
  /** Forwarded to `DirectedMessageRow` — see its prop docs. */
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
  filterAgentId?: number | null;
  /** The project's forge, for labelling a PR vs a GitLab MR on rail rows. */
  gitProvider?: GitProvider | null;
  /** This row's author, when the run frame handed its name line down to be the
   *  sentence's subject. Set only for `ACTOR_LED_TRANSCRIPT_KINDS`. */
  actorName?: string;
  /** Whether anything follows this row in the transcript. Only the task summary
   *  reads it: it is a document, and a document that is not the last thing on
   *  the page needs a bottom edge as much as a top one. */
  followedByEvents?: boolean;
  executionPaused?: boolean;
  interruptDisabled?: boolean;
  cancelDisabled?: boolean;
  retryDisabled?: boolean;
  retryCommand?: CommandOverlayEntry;
  onRetry?: (eventId: string, kind: ChatRetryKind) => void;
  onDiscardCommand?: (commandId: string) => void;
  onInterruptAndSend?: () => void;
  onCancel?: (eventId: string) => void;
  onSubagentClick?: (ev: SubagentTranscriptEvent) => void;
  onValidationClick?: (ev: ValidationTranscriptEvent) => void;
  /** The task's effort dial — backs the "N of M" hint on validation rows. */
  validationEffort?: ValidationEffort;
  /** This pass's live finding rows, looked up by the transcript per row so the
   *  memo sees a stable reference for every row the snapshot did not touch. */
  liveFindings?: readonly ValidationFindingRow[];
  /** The snapshot's server verdict that the user may comment on or reject
   *  this pass's open findings now. Absent renders no owner action. */
  canActOnFindings?: boolean;
}) {
  const diffDrawerCtx = useDiffDrawerContext();
  const uncLink = useUncLink();
  const withdrawnCommitIds = useWithdrawnCommitArtifactIds();
  const openTaskLink = uncLink
    ? (taskDbId: string, scope?: { projectId?: string }) => {
        uncLink.open({ kind: "task", taskId: taskDbId }, { projectId: scope?.projectId });
      }
    : undefined;

  switch (ev.kind) {
    case "user":
      return (
        <UserChatRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
          testId={bubbleTestIds?.user}
          executionPaused={executionPaused}
          interruptDisabled={interruptDisabled}
          cancelDisabled={cancelDisabled}
          retryDisabled={retryDisabled}
          onInterruptAndSend={onInterruptAndSend}
          onCancel={onCancel}
          onRetry={onRetry}
          retryCommand={retryCommand}
          onDiscardCommand={onDiscardCommand}
        />
      );
    case "agent":
      return (
        <ChatBubble
          role="agent"
          data-testid={bubbleTestIds?.agent}
          innerClassName="whitespace-normal min-w-0"
          copyText={ev.text}
        >
          <MarkdownView
            value={ev.text}
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        </ChatBubble>
      );
    case "tool": {
      return (
        <ToolCallRow
          tool={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
          actorName={actorName}
        />
      );
    }
    case "delta":
      if (!ev.delta) return null;
      return (
        <div className="min-w-0 max-w-[min(100%,56rem)] whitespace-normal text-t1">
          <MarkdownView
            value={ev.delta}
            streaming
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        </div>
      );
    case "error":
      return <TranscriptErrorRow message={ev.message} detail={ev.detail} />;
    case "warning":
      return (
        <div className="min-w-0">
          <TranscriptMetaRow label={ev.message} tone="warning" />
          {ev.detail ? (
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
              {ev.detail}
            </pre>
          ) : null}
        </div>
      );
    case "notice":
      return <TranscriptMetaRow label={ev.message} wrapLabel />;
    case "task-status":
      return (
        <TaskStatusTranscriptRow event={ev} projectId={projectId} openTaskLink={openTaskLink} />
      );
    case "child-transition":
      return <ChildTransitionRow event={ev} projectId={projectId} taskId={taskId} />;
    case "goal-findings": {
      const openGoal = openTaskLink
        ? () => {
            openTaskLink(ev.goalTaskDbId, { projectId });
          }
        : undefined;
      return (
        <GoalFindingsRow
          findings={ev.findings}
          goalTaskNumber={ev.goalTaskNumber}
          onOpenGoal={openGoal}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    }
    case "check": {
      return <CheckTranscriptRow event={ev} />;
    }
    case "artifact": {
      // Snippets, screenshots and diffs open the shared, responsive in-page
      // viewer: chip trigger, plus an inline thumbnail for a screenshot.
      // `artifactTranscriptPresentation` owns which is which.
      if (
        ev.artifactId &&
        artifactTranscriptPresentation(ev.artifactType as ArtifactType) !== "row"
      ) {
        return <ArtifactChipBubble ev={ev} />;
      }
      const artifactIcon = (
        <ArtifactTypeIcon type={ev.artifactType as ArtifactType} className="size-3" />
      );
      // Outcomes, not activity: a commit, a pushed branch, a PR, a new memory
      // and a created task are what the reader is scanning for. A downloaded
      // file stays on the quiet activity tier.
      // A commit the branch reconcile withdrew (the pre-amend commit an amend
      // replaced, a commit a rebase dropped) keeps its row, still opening the
      // drawer, but struck through on the quiet tier.
      const commitArtifactId = ev.artifactType === "commit" ? ev.artifactId : undefined;
      const commitWithdrawn = commitArtifactId != null && withdrawnCommitIds.has(commitArtifactId);
      const artifactData =
        commitArtifactId != null
          ? {
              "data-artifact-id": commitArtifactId,
              ...(commitWithdrawn ? { "data-withdrawn": "true" } : {}),
            }
          : undefined;
      const artifactTier =
        ev.artifactType === "file" || commitWithdrawn ? "activity" : ("outcome" as const);
      // The commit and PR subtitles identify the branch. Use 12px mono
      // against the row's 13px sans so the identifier reads separately from
      // the subject text beside it.
      const branchDetail = ev.artifactType === "commit" || ev.artifactType === "pr";
      // `branch-pushed` is the one artifact whose LABEL is a bare identifier —
      // `engine/push.ts:296` puts the branch name there and passes no subtitle.
      // Same rule as the branch detail above, applied one slot over.
      const artifactLabel =
        ev.artifactType === "branch-pushed" ? (
          <span className="font-mono text-12">{ev.title}</span>
        ) : commitWithdrawn ? (
          <span className="line-through" title={WITHDRAWN_COMMIT_TOOLTIP}>
            {ev.title}
          </span>
        ) : (
          ev.title
        );
      const artifactDetail =
        ev.subtitle == null || ev.subtitle === ev.title ? undefined : (
          <>
            {"· "}
            {branchDetail ? <span className="font-mono text-12">{ev.subtitle}</span> : ev.subtitle}
          </>
        );
      // A pushed branch opens only through a fresh server check of its original
      // repository; a URL carried by the event (replayed, cached) is never used.
      if (ev.artifactType === "branch-pushed") {
        return ev.artifactId && taskId ? (
          <HistoricalBranchTranscriptRow
            projectId={projectId}
            taskId={taskId}
            eventId={ev.id}
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
          />
        ) : (
          <TranscriptMetaRow
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
            tier={artifactTier}
            testId="transcript-historical-branch"
            data={{ "data-event-id": ev.id }}
          />
        );
      }
      const taskArtifactId = ev.artifactType === "task" ? ev.taskDbId : undefined;
      if (taskArtifactId && openTaskLink) {
        return (
          <TranscriptMetaRow
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
            tier={artifactTier}
            onClick={() => {
              openTaskLink(taskArtifactId, {
                projectId: ev.taskProjectId ?? projectId,
              });
            }}
          />
        );
      }
      // Commit artifacts open the shared diff drawer (same as right sidebar)
      // when both an artifactId and a taskId are known. Falls back to the
      // external commit URL for legacy events that pre-date `artifactId`.
      const commitDispatchTarget =
        ev.artifactType === "commit" &&
        ev.artifactId != null &&
        taskId != null &&
        diffDrawerCtx != null
          ? { artifactId: ev.artifactId, taskId, ctx: diffDrawerCtx }
          : null;
      // New-memory artifacts route like the memory-write tool row.
      const memorySeq =
        ev.artifactType === "memory-created" && ev.memorySeq != null ? ev.memorySeq : null;
      if (commitDispatchTarget) {
        return (
          <TranscriptMetaRow
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
            tier={artifactTier}
            data={artifactData}
            onClick={() => {
              commitDispatchTarget.ctx.openCommit({
                projectId,
                taskId: commitDispatchTarget.taskId,
                artifactId: commitDispatchTarget.artifactId,
              });
            }}
          />
        );
      }
      if (memorySeq != null) {
        return (
          <MemoryArtifactRow
            seq={memorySeq}
            projectId={projectId}
            taskId={taskId}
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
          />
        );
      }
      if (ev.artifactType === "file" && ev.artifactId) {
        return (
          <TranscriptMetaRow
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
            tier="activity"
            href={`/api/artifact-file/${ev.artifactId}?download=1`}
            download
          />
        );
      }
      if (ev.url) {
        return (
          <TranscriptMetaRow
            icon={artifactIcon}
            label={artifactLabel}
            detail={artifactDetail}
            tier={artifactTier}
            data={artifactData}
            href={ev.url}
            newTab
          />
        );
      }
      return (
        <TranscriptMetaRow
          icon={artifactIcon}
          label={artifactLabel}
          detail={artifactDetail}
          tier={artifactTier}
          data={artifactData}
        />
      );
    }
    case "task-summary":
      // Treat the closing statement as a document, not a metadata row:
      // use the task-brief's 16/600 heading, hairline, and 15px body.
      // Keep the entire summary readable without an expand action.
      return (
        <div className="flex min-w-0 flex-col" data-testid="task-summary-bubble">
          <h3 className="font-sans text-16 font-semibold text-t1">Result</h3>
          <div className="mt-2 border-t border-line pt-3" />
          <div className="min-w-0 whitespace-normal text-t1">
            <MarkdownView
              value={ev.summary}
              projectId={projectId}
              taskId={taskId}
              repoUrl={repoUrl}
              defaultBranch={defaultBranch}
            />
          </div>
          {/* Closes the block when the transcript carries on past it: the rule
              under the heading opens a document, and without a matching one at
              the foot whatever comes next reads as still part of the summary.
              Last row in the transcript, there is nothing to separate from. */}
          {followedByEvents ? <div className="mt-3 border-t border-line" /> : null}
        </div>
      );
    case "document": {
      // A document write is a milestone, not chatter: one meta row naming the
      // document and the version it produced.
      const documentAction =
        ev.action === "created"
          ? "created"
          : ev.action === "patched"
            ? "edited"
            : ev.action === "moved"
              ? "moved"
              : "updated";
      const movePreposition =
        ev.moveDirection === "out" ? "to" : ev.moveDirection === "in" ? "from" : undefined;
      const moveTaskDbId = ev.moveTaskDbId;
      const moveTaskNumber = ev.moveTaskNumber;
      const moveTask =
        movePreposition !== undefined && moveTaskNumber !== undefined
          ? `${movePreposition} #${String(moveTaskNumber)}`
          : undefined;
      const moveTaskControl =
        movePreposition !== undefined &&
        moveTaskNumber !== undefined &&
        openTaskLink &&
        moveTaskDbId !== undefined ? (
          <button
            type="button"
            aria-label={`Open task #${String(moveTaskNumber)}`}
            className="shrink-0 rounded-sm pr-2 text-13 text-t3 underline underline-offset-2 hover:text-t1 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1"
            onClick={() => {
              openTaskLink(moveTaskDbId, { projectId });
            }}
          >
            #{String(moveTaskNumber)}
          </button>
        ) : undefined;
      const documentDetail =
        ev.action === "moved" && moveTask !== undefined
          ? moveTaskControl
            ? `v${String(ev.version)} · ${movePreposition ?? ""}`
            : `v${String(ev.version)} · ${moveTask}`
          : `v${String(ev.version)}`;
      const documentRow = (
        <TranscriptMetaRow
          icon={<FileText className="size-3" />}
          lead={documentAction}
          label={ev.title}
          detail={documentDetail}
          tier="outcome"
          documentTarget={documentTranscriptLinkTarget(ev, projectId, taskId)}
          ariaLabel={`Open document ${ev.title}`}
        />
      );
      return moveTaskControl ? (
        <div className="flex w-fit max-w-full items-center">
          {documentRow}
          {moveTaskControl}
        </div>
      ) : (
        documentRow
      );
    }
    case "system": {
      const row = (
        <SystemInputRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
      return ev.deliveryFailure !== undefined ? (
        <DeliveryFailureFrame message={ev.deliveryFailure}>{row}</DeliveryFailureFrame>
      ) : (
        row
      );
    }
    case "rail":
      return <RailRow ev={ev} taskId={taskId} gitProvider={gitProvider} />;
    case "channel-message":
      return (
        <ChannelMessageRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    case "channel-event":
      return (
        <ChannelEventRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    case "channel-post":
      return (
        <ChannelPostRow
          ev={ev}
          actorName={actorName}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    case "user-act": {
      const reason = userActFailureReason(ev);
      if (reason)
        return (
          <TranscriptErrorRow
            message="Merge failed"
            reason={reason}
            testId="transcript-user-act-result-merge-failed"
            data={{
              "data-command-id": ev.commandId,
              "data-result-id": ev.resultId,
              "data-attempt-id": ev.attemptId,
            }}
          />
        );
      return (
        <UserActRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    }
    case "directed":
      return (
        <DirectedMessageRow
          ev={ev}
          onDiscardCommand={onDiscardCommand}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
          agentRoleMap={agentRoleMap}
          agentAvatarMap={agentAvatarMap}
          filterAgentId={filterAgentId}
          actorName={actorName}
        />
      );
    case "reset":
      return null; // rendered separately by SessionDivider
    case "dreaming":
      return (
        <DreamingBubble
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    case "subagent": {
      const onSubagent = onSubagentClick;
      return (
        <TranscriptMetaRow
          icon={<Bot className="size-3" />}
          label="Subagent"
          detail={
            <span className="flex min-w-0 items-center gap-1.5">
              {ev.agentType ? <span className="shrink-0">· {ev.agentType}</span> : null}
              {ev.description ? <span className="truncate">— {ev.description}</span> : null}
            </span>
          }
          onClick={
            onSubagent
              ? () => {
                  onSubagent(ev);
                }
              : undefined
          }
          ariaLabel={onSubagent ? "Show subagent details" : undefined}
        />
      );
    }
    case "external-mcp-call":
      return <ExternalMcpCallRow ev={ev} />;
    case "validation":
      return (
        <ValidationRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
          validationEffort={validationEffort}
          liveFindings={liveFindings}
          canActOnFindings={canActOnFindings}
          agentAvatarMap={agentAvatarMap}
          filterAgentId={filterAgentId}
          onValidationClick={onValidationClick}
          actorName={actorName}
        />
      );
    case "result":
      return (
        <ResultRow
          ev={ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
          agentRoleMap={agentRoleMap}
          agentAvatarMap={agentAvatarMap}
          filterAgentId={filterAgentId}
          actorName={actorName}
        />
      );
  }
});

function HistoricalBranchTranscriptRow({
  projectId,
  taskId,
  eventId,
  icon,
  label,
  detail,
}: {
  projectId: string;
  taskId: string;
  eventId: string;
  icon: ReactNode;
  label: ReactNode;
  detail: ReactNode;
}) {
  const item = useMemo(() => ({ taskId, eventId }), [taskId, eventId]);
  const branch = useHistoricalBranchOpen(item, projectId);
  return (
    <TranscriptMetaRow
      icon={branch.pending ? <Spinner aria-hidden="true" className="size-3" /> : icon}
      label={label}
      detail={detail}
      tier="outcome"
      onClick={branch.open ?? undefined}
      testId="transcript-historical-branch"
      data={{ "data-event-id": eventId, "aria-busy": branch.pending ? "true" : undefined }}
    />
  );
}

function MemoryArtifactRow({
  seq,
  projectId,
  taskId,
  icon,
  label,
  detail,
}: {
  seq: number;
  projectId: string;
  taskId?: string;
  icon: ReactNode;
  label: ReactNode;
  detail: ReactNode;
}) {
  const navigation = useMemoryRowNavigation({ projectId, taskId, seq, deleted: false });
  return (
    <TranscriptMetaRow
      icon={icon}
      label={label}
      detail={detail}
      tier="outcome"
      onClick={navigation.onClick}
      data={navigation.busy ? { "aria-busy": "true" } : undefined}
    />
  );
}
