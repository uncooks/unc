"use client";

import { useMemo } from "react";

import { ValidationReport, type ReportFinding } from "@/components/validation-report";
import { cn } from "@/lib/utils";
import type { FindingNote } from "@/server/engine/findings";

/** One finding waiting on the user, as `task.findingDecisionCards` returns it. */
export interface FindingDecisionCard {
  findingId: string;
  ref: string;
  type: "pending_decision";
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  title: string;
  detail: string | null;
  note: FindingNote | null;
  /** The coordinator's question. */
  proposal: string | null;
  options: string[];
}

/**
 * The findings waiting on the user, in the composer's status slot — the same
 * place an `ask_user` question sits, so it stays put while the transcript
 * scrolls and never covers it. The rows are the report's rows: the same line,
 * detail, note and controls the findings drawer shows for these findings, so
 * a decision looks the same wherever it is taken. Every row arrives expanded;
 * each is waiting on the reader.
 *
 * The host owns the query (`task.findingDecisionCards`) and decides whether
 * this panel is what the slot shows.
 */
export function FindingDecisionPanel({
  projectId,
  taskId,
  cards,
  className,
}: {
  projectId: string;
  taskId: string;
  cards: readonly FindingDecisionCard[];
  className?: string;
}) {
  const findings = useMemo<ReportFinding[]>(
    () =>
      cards.map((card) => ({
        ref: card.ref,
        severity: card.severity,
        title: card.title,
        detail: card.detail,
        path: null,
        state: card.type,
        note: card.note,
        decision: {
          findingId: card.findingId,
          type: card.type,
          proposal: card.proposal,
          options: card.options,
        },
      })),
    [cards],
  );
  if (cards.length === 0) return null;
  return (
    <section
      aria-label="Finding decisions"
      className={cn("flex min-w-0 flex-col gap-2 py-2 pl-6 max-w-[min(100%,56rem)]", className)}
      data-testid="finding-decision-panel"
    >
      <p className="text-t3">
        {cards.length === 1
          ? "1 finding needs your decision"
          : `${String(cards.length)} findings need your decision`}
      </p>
      <ValidationReport
        density="full"
        summary={null}
        findings={findings}
        projectId={projectId}
        taskId={taskId}
        canActOnFindings
      />
    </section>
  );
}
