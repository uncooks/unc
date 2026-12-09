import { findingNeedsDecision, findingState } from "@/lib/validation-finding-state";
import { validationAttemptHint, validationEffortBudget } from "@/lib/validation-effort";
import type { PlanApprovalStatus, ValidationItem } from "@/server/db/schema";
import type { ValidationFindingRow, ValidationOutlook } from "@/server/engine/task-views";

/**
 * The findings reading of a validation target — the current plan revision or
 * the current Result attempt — from the snapshot alone.
 *
 * One reading for the whole target, not one per pass: a row of per-pass marks
 * said how many passes ran and what each one's findings look like NOW, which is
 * neither what a plan under validation wants (its open findings) nor what an
 * approved plan wants (nothing). It states what is open, what waits on a
 * person, and what runs next; the sidebar's status dot carries it as a table
 * in its tooltip.
 */
export interface ValidationRowSummaryInput {
  /** The target's passes' findings, from `snapshot.validations[].findings`. */
  findings: readonly ValidationFindingRow[];
  /** A pass on the target is queued or running. */
  running: boolean;
  /** At least one pass on the target reached `completed`. */
  completed: boolean;
  outlook: ValidationOutlook | null;
  /** The plan's approval status; absent for a Result target. */
  approvalStatus?: PlanApprovalStatus;
}

/** `done` is the affirmative green: an approved plan, a clean settled target. */
export type SummaryTone = "error" | "attention" | "done" | "t1" | "t3";

export interface ValidationRowSummary {
  /** The findings (or approval) segment. Null when there is nothing to say yet. */
  primary: { text: string; tone: SummaryTone } | null;
  /** The tooltip's table: open findings by severity, the ones waiting on a
   *  person under DECISION (each finding in one row only), or what closed. */
  rows: { label: string; value: string }[];
  /** Sentences under the table: approval, what runs next. */
  notes: string[];
}

const SEVERITY_TONE: Record<ValidationItem["severity"], SummaryTone> = {
  BLOCKER: "error",
  MAJOR: "attention",
  MINOR: "t1",
};

const SEVERITY_ORDER: ValidationItem["severity"][] = ["BLOCKER", "MAJOR", "MINOR"];

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function passes(count: number, adjective: string): string {
  return `${String(count)} ${adjective} ${count === 1 ? "pass" : "passes"}`;
}

function outlookNote(outlook: ValidationOutlook | null): string | null {
  if (!outlook) return null;
  if (outlook.next === "reverify") {
    const then =
      outlook.freshRemaining > 0 ? `, then ${passes(outlook.freshRemaining, "fresh")}` : "";
    return `On resubmission: re-verification of ${plural(outlook.reverifyDue, "finding")}${then}`;
  }
  if (outlook.next === "fresh") {
    // The next fresh pass's ordinal against the budget: `pass 2 of 2`.
    const ordinal = validationEffortBudget(outlook.effort) - outlook.freshRemaining + 1;
    return `On resubmission: fresh ${validationAttemptHint(Math.max(1, ordinal), outlook.effort)}`;
  }
  return "No more passes budgeted";
}

export function validationRowSummary(input: ValidationRowSummaryInput): ValidationRowSummary {
  const open = input.findings.filter((finding) => finding.status === "open");
  const decisions = open.filter((finding) => findingNeedsDecision(findingState(finding)));
  const highest = SEVERITY_ORDER.find((severity) =>
    open.some((finding) => finding.severity === severity),
  );

  // A decided plan is history: nothing runs on it and its findings are closed
  // by the decision.
  if (input.approvalStatus === "approved") {
    return { primary: { text: "approved", tone: "done" }, rows: [], notes: [] };
  }
  if (input.approvalStatus === "rejected") {
    return { primary: { text: "rejected", tone: "error" }, rows: [], notes: [] };
  }

  let primary: ValidationRowSummary["primary"] = null;
  if (decisions.length > 0) {
    // What needs the user beats what is merely open: the row has room for one
    // of the two, and the table keeps both.
    primary = { text: plural(decisions.length, "decision"), tone: "attention" };
  } else if (open.length > 0) {
    primary = { text: `${String(open.length)} open`, tone: SEVERITY_TONE[highest ?? "MINOR"] };
  } else if (input.findings.length > 0) {
    primary = { text: `${String(input.findings.length)} closed`, tone: "done" };
  } else if (input.completed) {
    primary = { text: "no findings", tone: "done" };
  }

  // Each finding lands in exactly one row: the ones waiting on a person under
  // DECISION, the rest under their severity.
  const rows: ValidationRowSummary["rows"] = [];
  if (open.length > 0) {
    const undecided = open.filter((finding) => !decisions.includes(finding));
    for (const severity of SEVERITY_ORDER) {
      const count = undecided.filter((finding) => finding.severity === severity).length;
      if (count > 0) rows.push({ label: severity, value: String(count) });
    }
    if (decisions.length > 0) rows.push({ label: "DECISION", value: String(decisions.length) });
  } else if (input.findings.length > 0) {
    rows.push({ label: "CLOSED", value: String(input.findings.length) });
  }

  const notes: string[] = [];
  if (open.length === 0 && input.findings.length === 0 && input.completed) {
    notes.push("No findings");
  }
  if (input.approvalStatus === "pending") notes.push("Pending your approval");
  if (input.running) {
    const remaining = input.outlook?.toGo ?? 0;
    notes.push(
      remaining > 0
        ? `Validating, ${passes(remaining, "more")} budgeted`
        : "Validating, the last budgeted pass",
    );
  } else {
    const next = outlookNote(input.outlook);
    if (next) notes.push(next);
  }

  return { primary, rows, notes };
}

/** The table and notes as one line, for an accessible name. */
export function validationRowSummaryDetail(summary: ValidationRowSummary): string {
  return [...summary.rows.map((row) => `${row.label} ${row.value}`), ...summary.notes].join(" · ");
}
