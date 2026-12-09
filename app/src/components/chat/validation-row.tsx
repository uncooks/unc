"use client";

import { useMemo } from "react";
import { validationAttemptHint } from "@/lib/validation-effort";
import { findingState } from "@/lib/validation-finding-state";
import { cn } from "@/lib/utils";
import { senderDisplayName } from "@/components/agent-tag";
import type { ValidationEffort } from "@/server/db/schema";
import type { ValidationFindingRow } from "@/server/engine/task-views";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";
import type { ValidationTranscriptEvent } from "@/components/chat/transcript-event-types";
import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";
import { TranscriptPeer } from "@/components/chat/transcript-peer";
import {
  SEVERITY_CHIP,
  ValidationReport,
  sortFindingsBySeverity,
  type ReportFinding,
} from "@/components/validation-report";

/**
 * What the pass DID, in the four states it can be in.
 *
 * Verbs rather than a noun and a status chip. A completed pass states how
 * many findings it returned — the report on the event is immutable, so the
 * count is the pass's own and never waits on the round.
 */
function validationPhrase(ev: ValidationTranscriptEvent): string {
  const what = ev.validationKind === "plan" ? "the plan" : "the code";
  switch (ev.status) {
    case "started":
      // Present tense: it has not happened yet, and every other row in the
      // transcript is a thing that already did.
      return `is reviewing ${what}`;
    case "completed": {
      // A failed plan gate rejects the plan itself, and that rail row has been
      // folded in (`dedupeTaskOutcomeToolCalls`). Say what actually happened
      // rather than describing the finding and leaving the consequence to a
      // second row with no author on it.
      if (ev.rejectedPlan) return "rejected the plan";
      // A passing gate on a task with no human approver releases the plan, and
      // that approval has been folded in the same way. Says the consequence
      // instead of leaving it to a second row with no author on it.
      if (ev.approvedPlan) return "approved the plan";
      const count = ev.findings.length;
      return count === 0
        ? "completed, no findings"
        : `completed, ${String(count)} ${count === 1 ? "finding" : "findings"}`;
    }
    case "errored":
      return `could not review ${what}`;
    case "cancelled":
      return `stopped reviewing ${what}`;
  }
}

/**
 * A validation pass.
 *
 * The sentence names the validator only when nothing else will — the same rule
 * `DirectedMessageRow` follows. Unfiltered, the event is attributed to the
 * validator and the run header above already carries that avatar and name, so
 * repeating it puts two faces on one row. Under an agent filter `showSender` is
 * off and there is no run header at all, so an unnamed `rejected the plan`
 * would be an outcome with no author.
 *
 * The header opens the findings drawer. The body is the validator's summary
 * through the shared three-line clamp; under it the findings as one line each,
 * severity first, expanding to their detail on click. The event carries what
 * the validator returned; `liveFindings` (the snapshot's rows for this pass,
 * joined on ref) adds the state each finding is in NOW — needs decision,
 * disputed, resolved — and the last word on it, the agent's case or the
 * owner's reason. Both are absent where no snapshot is loaded.
 */
export function ValidationRow({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  validationEffort,
  liveFindings,
  canActOnFindings = false,
  agentAvatarMap,
  filterAgentId = null,
  onValidationClick,
  actorName,
}: {
  ev: ValidationTranscriptEvent;
  projectId: string;
  taskId?: string;
  /** The summary is prose like any other, so it links SHAs and branches the
   *  same way. */
  repoUrl?: string | null;
  defaultBranch?: string | null;
  validationEffort?: ValidationEffort;
  /** The snapshot's finding rows for this pass; absent renders no state chips. */
  liveFindings?: readonly ValidationFindingRow[];
  /** The server's verdict that the user may comment on or reject this pass's
   *  open findings now. The report still hides the control on a closed finding. */
  canActOnFindings?: boolean;
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
  filterAgentId?: number | null;
  onValidationClick?: (ev: ValidationTranscriptEvent) => void;
  /** The run frame's name for the validator, handed down to lead the sentence
   *  instead of sitting on a line of its own. Mutually exclusive with `named`
   *  below: the frame only has a name when no filter is active. */
  actorName?: string;
}) {
  // "pass N of M" against the current effort budget; past the budget (or under
  // effort 'off') the denominator drops and it reads "pass N".
  const hint = validationAttemptHint(ev.attempt, validationEffort ?? "off");
  // Under a filter the run header is suppressed, so this row is the only place
  // the validator can be named. Unfiltered the header has it already.
  const named = filterAgentId != null && ev.agentId !== filterAgentId;
  const validatorIdentity = ev.agentId != null ? agentAvatarMap?.get(ev.agentId) : undefined;
  const openFindings =
    ev.status === "completed" && onValidationClick
      ? () => {
          onValidationClick(ev);
        }
      : undefined;
  const findings = useMemo<ReportFinding[]>(() => {
    const liveByRef = new Map((liveFindings ?? []).map((row) => [row.ref, row] as const));
    return ev.findings.map((finding) => {
      const live = liveByRef.get(finding.ref);
      return { ...finding, ...(live ? { state: findingState(live), note: live.note } : {}) };
    });
  }, [ev.findings, liveFindings]);
  const highest = sortFindingsBySeverity(findings)[0]?.severity;

  return (
    <TranscriptProseRow
      actor={actorName}
      header={
        <>
          {named ? (
            <TranscriptPeer
              name={senderDisplayName(ev.validatorWire)}
              identity={validatorIdentity}
            />
          ) : null}
          <span className="shrink-0">{validationPhrase(ev)}</span>
          <span className="shrink-0 text-t3">· {hint}</span>
          {highest && ev.status === "completed" ? (
            <span className={cn("shrink-0", SEVERITY_CHIP[highest])}>{highest}</span>
          ) : null}
        </>
      }
      headerAction={openFindings}
      headerAriaLabel={openFindings ? "Show validation findings" : undefined}
      // Actor, phrase, pass hint and severity chip are all shrink-0; on a
      // phone column they wrap so the chip stays clear of the timestamp gutter.
      headerWrap
      body={
        ev.status === "completed"
          ? (ev.summary ?? undefined)
          : ev.status === "cancelled"
            ? ev.cancelReason
            : undefined
      }
      footer={
        ev.status === "completed" && findings.length > 0 ? (
          <ValidationReport
            density="compact"
            summary={null}
            findings={findings}
            projectId={projectId}
            taskId={taskId}
            canActOnFindings={canActOnFindings}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        ) : undefined
      }
      marker={named ? "inbound" : "none"}
      markerIdentity={named ? validatorIdentity : undefined}
      projectId={projectId}
      taskId={taskId}
      repoUrl={repoUrl}
      defaultBranch={defaultBranch}
      testId="validation-row"
      data={{ "data-validation-status": ev.status }}
    />
  );
}
