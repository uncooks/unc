"use client";

import { useMemo, useState } from "react";
import { useRevealTarget } from "@/hooks/use-reveal-target";
import {
  FindingDecisionActions,
  type FindingDecisionTarget,
} from "@/components/finding-decision-actions";
import { FindingOwnerAction } from "@/components/finding-owner-action";
import { MarkdownView } from "@/components/markdown-view";
import { SectionMoreRow } from "@/components/sidebar-section-more-row";
import { parseUncRef } from "@/lib/unc-ref";
import { cn } from "@/lib/utils";
import {
  FINDING_STATE_CHIP,
  FINDING_STATE_LABEL,
  type ValidationFindingState,
} from "@/lib/validation-finding-state";
import type { ValidationItem } from "@/server/db/schema";
import type { FindingNote } from "@/server/engine/findings";

/**
 * One validator report — the summary and the findings — rendered the same way
 * everywhere it appears: the chat row, the findings drawer's tabs, and the
 * decision panel beside the composer. What differs per host is density and
 * what a host knows about a finding, not the shape.
 */
export interface ReportFinding {
  ref: string;
  severity: ValidationItem["severity"];
  title: string;
  detail: string | null;
  path: string | null;
  /** Live state from the snapshot. Absent, or `open`, paints no state chip. */
  state?: ValidationFindingState;
  /** The last word on the finding — the agent's case, or the owner's reason —
   *  shown under the detail. */
  note?: FindingNote | null;
  /** Set when the finding waits on the user: its detail ends in the owner's controls. */
  decision?: FindingDecisionTarget | null;
}

export const SEVERITY_ORDER: Record<ValidationItem["severity"], number> = {
  BLOCKER: 0,
  MAJOR: 1,
  MINOR: 2,
};

/** Chip tones mirror `badgeClass()` — error / attention / inactive-neutral. */
export const SEVERITY_CHIP: Record<ValidationItem["severity"], string> = {
  BLOCKER: "chip error",
  MAJOR: "chip attention",
  MINOR: "chip inactive",
};

/** The same three tones as `.dot`s: a finding line leads with the mark, not the word. */
const SEVERITY_DOT: Record<ValidationItem["severity"], string> = {
  BLOCKER: "dot error",
  MAJOR: "dot attention",
  MINOR: "dot inactive",
};

/** Who wrote a note, as the line above it. */
const NOTE_AUTHOR: Record<FindingNote["author"], string> = {
  user: "Owner",
  goalie: "Goalie",
  collab_parent: "Parent",
  coordinator: "Coordinator",
  validator: "Validator",
  system: "System",
};

/** States a finding has left behind; everything else still counts as open. */
const CLOSED_STATES: ReadonlySet<ValidationFindingState> = new Set([
  "resolved",
  "accepted",
  "rejected",
  "superseded",
  "cancelled",
  "unverified",
]);

export function sortFindingsBySeverity<T extends { severity: ValidationItem["severity"] }>(
  findings: readonly T[],
): T[] {
  return [...findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/** The validation pass and report position, as a slash-separated pair. */
export function shortFindingRef(ref: string): string {
  const parsed = parseUncRef(ref);
  if (parsed?.kind === "validationFinding") {
    return `${String(parsed.validationSequence)}/${String(parsed.findingPosition)}`;
  }
  return ref.split("/").slice(-2).join("/");
}

/**
 * One finding's line: severity dot, short id, state chip, title, then the
 * path pinned right and truncated from the left so the file name and line
 * range survive. A subgrid row of the list's grid, so neighbouring findings'
 * ids and titles line up as a table.
 *
 * Closed, the title is one truncated line; open, it wraps in full, since the
 * detail under it does not repeat it. The cells sit on the first line, so the
 * dot is centred in a box one line tall.
 *
 * On a phone the list drops the path column: the title takes the whole
 * remaining width and the path wraps to its own line under it, still aligned
 * with the title and still truncated from the left.
 */
function FindingLine({ finding, expanded }: { finding: ReportFinding; expanded: boolean }) {
  return (
    <>
      <span className="flex h-[18px] items-center">
        <span
          className={cn(SEVERITY_DOT[finding.severity])}
          role="img"
          aria-label={finding.severity}
          title={finding.severity}
        />
      </span>
      <span className="font-mono text-12 text-t3">{shortFindingRef(finding.ref)}</span>
      <span className="flex min-w-0 items-start gap-1.5">
        {finding.state && finding.state !== "open" ? (
          <span className={cn("shrink-0", FINDING_STATE_CHIP[finding.state])}>
            {FINDING_STATE_LABEL[finding.state]}
          </span>
        ) : null}
        {expanded ? (
          <span className="min-w-0 text-t1">{finding.title}</span>
        ) : (
          <span className="min-w-0 truncate text-t1" title={finding.title}>
            {finding.title}
          </span>
        )}
      </span>
      {finding.path ? (
        <span
          dir="rtl"
          className="max-w-[28ch] truncate text-right font-mono text-12 text-t3 max-sm:col-start-3 max-sm:max-w-none max-sm:text-left"
          title={finding.path}
        >
          <bdi>{finding.path}</bdi>
        </span>
      ) : (
        <span />
      )}
    </>
  );
}

/**
 * The finding list: a hairline table of one-line findings, each a button that
 * opens its detail under it, as markdown across the title and path columns,
 * the same measure as the summary above it. `full` starts
 * with the open findings expanded — what still needs a reader is readable on
 * arrival, history is a line; `compact` starts with every line closed.
 */
export function ValidationReport({
  summary,
  findings,
  density,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  emptyText = "No findings.",
  highlightRef,
  canActOnFindings = false,
  foldClosed = false,
  framed = false,
  onClose,
}: {
  /** The validator's markdown summary; null when the host renders it itself. */
  summary: string | null;
  findings: readonly ReportFinding[];
  density: "compact" | "full";
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** What to say when there are no findings and no summary. */
  emptyText?: string;
  /** The finding a `validationFinding` ref named; marked and scrolled to. */
  highlightRef?: string | null;
  /** Explicit host capability. Historical and decision-only hosts pass false. */
  canActOnFindings?: boolean;
  /**
   * Closed findings fold behind an `N closed` row at the table's end, the
   * list disclosure Result items use. What is still open is the question a
   * reader arrives with; history is one click away.
   */
  foldClosed?: boolean;
  /** The table sits in a card: rows take the card's inner radius and keep
   *  their last row's padding inside it. */
  framed?: boolean;
  /** Closes the drawer this sits in once an owner decision lands. Absent inline. */
  onClose?: () => void;
}) {
  const revealFinding = useRevealTarget(highlightRef);
  const sorted = useMemo(() => sortFindingsBySeverity(findings), [findings]);
  // A row whose owner dialog is open holds its place: a refresh that closes
  // it must not fold it away and take the draft with it.
  const [pinnedRefs, setPinnedRefs] = useState<ReadonlySet<string>>(() => new Set());
  const pin = (ref: string) => (open: boolean) => {
    setPinnedRefs((prev) => {
      if (prev.has(ref) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(ref);
      else next.delete(ref);
      return next;
    });
  };
  const isClosed = (finding: ReportFinding) =>
    finding.state !== undefined && CLOSED_STATES.has(finding.state) && !pinnedRefs.has(finding.ref);
  const head = foldClosed ? sorted.filter((finding) => !isClosed(finding)) : sorted;
  const tail = foldClosed ? sorted.filter(isClosed) : [];
  const [tailOpen, setTailOpen] = useState(false);
  // Derived from where the named finding sits NOW, not latched from what a
  // resolver said earlier: a finding that closed between the ref resolving and
  // this render is in the tail, and the tail opens for it.
  const tailExpanded = tailOpen || tail.some((finding) => finding.ref === highlightRef);
  const [openRefs, setOpenRefs] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        density === "full"
          ? sorted
              .filter((finding) => !finding.state || !CLOSED_STATES.has(finding.state))
              .map((finding) => finding.ref)
          : [],
      ),
  );
  const toggle = (ref: string) => {
    setOpenRefs((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  };
  // A finding owns every click inside it: the line toggles it, and so does
  // its open detail or note, so the text is its own way back to one line.
  // None of it reaches the host — a transcript row toggles its own clamp on
  // any click, and a click on a finding is not a click on the summary. Two
  // clicks in the body are not a toggle: one that landed on a link, button
  // or field is that element's, and one that ends a text selection is a copy.
  const onBodyClick = (ref: string) => (e: React.MouseEvent) => {
    e.stopPropagation();
    if (
      e.target instanceof Element &&
      e.target.closest("a, button, input, textarea, select, [contenteditable]")
    ) {
      return;
    }
    if (window.getSelection()?.toString()) return;
    toggle(ref);
  };
  const empty = sorted.length === 0 && !summary;
  const renderFinding = (finding: ReportFinding) => {
    const expanded = openRefs.has(finding.ref);
    // A note that only repeats the detail is not a second voice.
    // `report_finding` files a needs_decision finding's detail as its
    // proposal, and the proposal is what that pending decision's
    // comment carries — so until someone actually answers, the note IS
    // the detail, and printing both stacked the same paragraph twice
    // under a VALIDATOR tag.
    // An escalation's question is printed above its options, so a note that
    // only repeats it is dropped too.
    const noteText = finding.note?.text.trim();
    const note =
      noteText === (finding.detail?.trim() ?? "") ||
      (finding.decision?.proposal != null && noteText === finding.decision.proposal.trim())
        ? null
        : finding.note;
    const body = expanded && (finding.detail !== null || note != null || finding.decision != null);
    // One finding is one hover target, line and open body alike: the
    // fill says "this is what a click here acts on".
    return (
      <div
        key={finding.ref}
        ref={finding.ref === highlightRef ? revealFinding : undefined}
        className={cn(
          "col-span-5 grid grid-cols-subgrid transition-colors hover:bg-[var(--hover-soft)] max-sm:col-span-4",
          // In a card the row takes the card's inner radius, and a border on a
          // rounded box bends up into its corners: the rule is drawn apart
          // from the box instead, inset to the rows' text.
          framed
            ? "relative rounded-8 after:absolute after:inset-x-2 after:bottom-0 after:h-px after:bg-line last:after:hidden"
            : "border-b border-line last:border-b-0",
          finding.ref === highlightRef && "bg-[var(--hover-soft)] ring-1 ring-accent",
        )}
        data-highlighted={finding.ref === highlightRef ? "true" : undefined}
        data-testid={
          finding.decision
            ? `finding-decision-${finding.decision.type}`
            : "validation-report-finding"
        }
      >
        {/* The transcript's structured-row type: 13px sans on an 18px
                    line, mono identifiers one step down at 12px, with 8px above
                    and below — a hairline table, not the sidebar's 26px rhythm.
                    Set here rather than inherited, because the chat host is
                    15px prose and the drawer is 14px UI. The open body below
                    takes the same size, so the title never reads smaller than
                    what it heads. */}
        <button
          type="button"
          className="col-span-4 grid cursor-pointer grid-cols-subgrid items-start gap-x-2 px-2 py-2 text-left font-sans text-13 leading-[18px] max-sm:col-span-3"
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            toggle(finding.ref);
          }}
        >
          <FindingLine finding={finding} expanded={expanded} />
        </button>
        {/* Only where it acts. A control that can never be pressed on this
            row says nothing a reader can use, so there is no placeholder.
            Held on the first line rather than centred on the row, which an
            open finding's body makes tall: 3px puts the 28px button's middle
            on the line's, 8px padding plus half of 18. */}
        {taskId !== undefined &&
        canActOnFindings &&
        (!finding.state || !CLOSED_STATES.has(finding.state) || pinnedRefs.has(finding.ref)) ? (
          <div
            className="col-start-5 flex items-start pt-[3px] pr-1 max-sm:col-start-4"
            onClick={(event) => {
              event.stopPropagation();
            }}
          >
            <FindingOwnerAction
              projectId={projectId}
              taskId={taskId}
              findingRef={finding.ref}
              findingLabel={`${shortFindingRef(finding.ref)}: ${finding.title}`}
              enabled={!finding.state || !CLOSED_STATES.has(finding.state)}
              onOpenChange={pin(finding.ref)}
            />
          </div>
        ) : null}
        {body ? (
          <div
            className="col-span-2 col-start-3 flex min-w-0 cursor-pointer flex-col gap-2 pr-2 pb-2 text-13 leading-[18px] max-sm:col-span-3 max-sm:col-start-1 max-sm:pl-2"
            onClick={onBodyClick(finding.ref)}
          >
            {finding.detail ? (
              <MarkdownView
                className="text-t2"
                value={finding.detail}
                projectId={projectId}
                taskId={taskId}
                repoUrl={repoUrl}
                defaultBranch={defaultBranch}
              />
            ) : null}
            {note ? (
              // The agent's words as a quote: the prose blockquote
              // rule, attributed with the transcript's sender tag.
              <div className="flex min-w-0 flex-col gap-1 border-l-2 border-line pl-3">
                <span className="font-mono text-[0.6rem] leading-none tracking-wider text-t3/60 uppercase">
                  {NOTE_AUTHOR[note.author]}
                </span>
                <MarkdownView
                  className="text-t3"
                  value={note.text}
                  projectId={projectId}
                  taskId={taskId}
                  repoUrl={repoUrl}
                  defaultBranch={defaultBranch}
                />
              </div>
            ) : null}
            {finding.decision && taskId ? (
              // The owner's controls are not a way to close the
              // finding: a click beside the box must not fold the
              // box away mid-sentence.
              <div
                className="cursor-default pt-2"
                onClick={(e) => {
                  e.stopPropagation();
                }}
              >
                <FindingDecisionActions
                  projectId={projectId}
                  taskId={taskId}
                  findingRef={finding.ref}
                  target={finding.decision}
                  onClose={onClose}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="validation-report">
      {summary ? (
        <MarkdownView
          className="text-t1"
          value={summary}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      ) : null}
      {sorted.length > 0 ? (
        // Unframed, the last line's 8px of padding is hover fill, not layout:
        // pulled back up so the table ends where its text does, and a host's
        // own band below it is not stacked on top. In a card that padding is
        // the card's air.
        <div
          className={cn(
            "grid min-w-0 grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] gap-x-2 max-sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]",
            !framed && "-mb-2",
          )}
        >
          {head.map(renderFinding)}
          <SectionMoreRow
            variant="row"
            className="col-span-5 max-sm:col-span-4"
            testId="validation-report-closed"
            noun="closed"
            hiddenCount={tail.length}
            open={tailExpanded}
            onToggle={() => {
              setTailOpen((open) => !open);
            }}
          />
          {tailExpanded ? tail.map(renderFinding) : null}
        </div>
      ) : null}
      {empty ? <p className="text-t3">{emptyText}</p> : null}
    </div>
  );
}
