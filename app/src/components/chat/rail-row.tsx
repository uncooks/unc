"use client";

import { Check, GitMerge, TriangleAlert, X } from "lucide-react";
import { prRefLabel } from "@/lib/pr-ref";
import type { GitProvider } from "@/server/db/schema";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { checkStatusIconClass } from "@/lib/chat-check-presentation";
import { cn } from "@/lib/utils";

type RailTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "rail" }>;

/**
 * An outcome from outside the agents and outside any person — the control plane
 * releasing a plan on a passing validation, the forge merging or closing a PR.
 * Right-aligned so the transcript reads as two rails: what the agents did on the
 * left, what happened to them on the right.
 *
 * A PERSON's plan verdict does NOT come through here: it is their turn, and it
 * renders as one (`UserActRow`). Which is why these labels stay nouns — nobody
 * did them, so there is no actor for a verb to belong to.
 */
export function RailRow({
  ev,
  taskId,
  gitProvider,
}: {
  ev: RailTranscriptEvent;
  taskId?: string;
  gitProvider?: GitProvider | null;
}) {
  // Named per variant: several of these labels ("Plan approved") are also toast
  // copy, so a spec matching on text alone would race the notification.
  const testId = `transcript-rail-${ev.variant}`;
  const prRef = ev.prNumber != null ? prRefLabel(gitProvider, ev.prNumber) : null;
  const planHref =
    ev.planId && taskId
      ? `/api/go/task/${encodeURIComponent(taskId)}?planId=${encodeURIComponent(ev.planId)}`
      : undefined;

  switch (ev.variant) {
    case "plan-approved":
      // Only reachable for a control-plane approval — `engine/validation.ts`
      // releasing a plan nobody has to approve, or `engine/auto-validation.ts`
      // doing the same after losing its validator. Adjacent to the pass that
      // caused it this row is folded away entirely (`dedupeTaskOutcomeToolCalls`);
      // what is left is the validator-loss case, and "automatically" is the
      // whole point of it — an unqualified "Plan approved" read as if a person
      // had done it.
      return (
        <TranscriptMetaRow
          testId={testId}
          icon={<Check className={cn("size-3", checkStatusIconClass("passed"))} />}
          label="Plan approved automatically"
          align="right"
          tier="outcome"
          href={planHref}
          ariaLabel={planHref ? "Open plan" : undefined}
        />
      );
    case "plan-rejected":
      // No detail. `UserRejectPlan.detail` is the rejection REASON, and for the
      // failed plan gate that reaches this row the reason is already in the
      // transcript above — as the validator's directed reply, at reading size
      // and attributed to whoever wrote it. Echoing it here as truncated t3
      // printed the same prose twice. The row's job is that the plan was
      // rejected.
      return (
        <TranscriptMetaRow
          testId={testId}
          icon={<X className="size-3" />}
          label="Plan rejected"
          align="right"
          tier="outcome"
          href={planHref}
          ariaLabel={planHref ? "Open plan" : undefined}
        />
      );
    case "pr-merged":
      return (
        <TranscriptMetaRow
          testId={testId}
          icon={<GitMerge className="size-3" />}
          label={`${prRef ?? "PR"} merged`}
          align="right"
          tier="outcome"
          href={ev.prUrl}
          newTab
          ariaLabel="Open pull request"
        />
      );
    case "pr-closed":
      return (
        <TranscriptMetaRow
          testId={testId}
          icon={<X className="size-3" />}
          label={`${prRef ?? "PR"} closed`}
          align="right"
          tier="outcome"
          href={ev.prUrl}
          newTab
          ariaLabel="Open pull request"
        />
      );
    case "merge-conflict":
      return (
        <TranscriptMetaRow
          testId={testId}
          icon={<TriangleAlert className="size-3" />}
          label={`${prRef ?? "PR"} has merge conflicts`}
          detail={ev.detail ? `· ${ev.detail}` : undefined}
          align="right"
          tier="outcome"
          tone="error"
        />
      );
  }
}
