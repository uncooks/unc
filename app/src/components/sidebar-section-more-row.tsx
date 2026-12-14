"use client";

import { ChevronRight } from "lucide-react";
import { Children, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** How many rows a long right-sidebar section shows before collapsing the rest
 *  behind its "N more" disclosure. */
export const SIDEBAR_SECTION_HEAD = 5;

/**
 * The tail-of-section disclosure: a section renders its head slice and hides the
 * rest behind this row.
 *
 * Same vocabulary as the left sidebar's "Load more" rows — `.lid` over 11px
 * caps — so a folded list reads identically on both sides of the app. `text-11` is a utility because `.sb-row`'s own
 * `font-size` is declared after `.sect` in the same layer and would otherwise
 * win.
 *
 * Rows nested under another step in, not this row: see `sidebarNestedRowIndent`.
 *
 * Shared rather than private to the task sidebar: the document metadata panel
 * folds its revision history the same way, and it cannot import from the
 * sidebar that renders it without a cycle.
 */
export function SectionMoreRow({
  testId,
  noun,
  hiddenCount,
  countIsLowerBound = false,
  open,
  onToggle,
  variant = "lid",
  className,
}: {
  testId: string;
  /** What the tail CONTAINS ("done", "older"), not "more" — a section whose head
   *  is empty (every todo finished, no running child) would otherwise read "15
   *  more" than nothing. Sentence-case in source; `.sect` renders it caps. */
  noun: string;
  /** How many rows the collapsed state hides — NOT how many are hidden right
   *  now, or the row would erase itself the moment it opened. */
  hiddenCount: number;
  /** The query has another page, so this is the number already known to be
   * hidden rather than the final hidden count. */
  countIsLowerBound?: boolean;
  open: boolean;
  onToggle: () => void;
  /**
   * `lid` is the sidebar's caps label. `row` is the last row of a drawer list
   * (Result items, findings): 13px sentence case in the list rows' own 8px
   * box and radius, so it reads as the list's tail rather than as a section
   * label, and the chevron starts where the rows' text does.
   */
  variant?: "lid" | "row";
  className?: string;
}) {
  if (hiddenCount <= 0) return null;
  return (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "sb-row lid cursor-pointer text-left",
        variant === "lid" ? "sect text-11" : "mx-0 rounded-8 px-2 py-2",
        className,
      )}
    >
      <ChevronRight
        className={cn(
          "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
          open && "rotate-90",
        )}
      />
      {/* Count and noun stay put when open — the row keeps its identity and the
          chevron alone carries the state, exactly like the left sidebar's done
          groups. "Show less" threw away the one number the row exists to say. */}
      {`${String(hiddenCount)}${countIsLowerBound ? "+" : ""} ${noun}`}
    </button>
  );
}

/**
 * A list section's rows with the tail folded: the first `SIDEBAR_SECTION_HEAD`
 * rows, then the "N more" disclosure, then the rest while it is open. Between
 * head and tail, so expanding adds rows below the one you clicked. Rows are
 * the children, keyed by their caller.
 */
export function FoldedRows({ testId, children }: { testId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const rows = Children.toArray(children);
  return (
    <>
      {rows.slice(0, SIDEBAR_SECTION_HEAD)}
      <SectionMoreRow
        testId={testId}
        noun="more"
        hiddenCount={rows.length - SIDEBAR_SECTION_HEAD}
        open={open}
        onToggle={() => {
          setOpen((v) => !v);
        }}
      />
      {open && rows.slice(SIDEBAR_SECTION_HEAD)}
    </>
  );
}
