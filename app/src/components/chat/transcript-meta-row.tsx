"use client";

import Link from "next/link";
import { linkPrefetch } from "@/lib/link-prefetch";
import { cn } from "@/lib/utils";
import { ChevronRight } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { DocumentLink, type DocumentLinkTarget } from "@/components/document-link";

/**
 * The transcript's one-line row: icon slot, label, optional detail, optional
 * disclosure.
 *
 * Every structured event in the chat renders through this — tool calls, MCP
 * activity, artifacts, validations, rail outcomes, checks, session breaks — so
 * that "one quiet layer" is enforced by construction rather than by each call
 * site remembering the same six classes. Anything that needs to look different
 * gets a SEMANTIC prop here (`tier`, `align`, `tone`), never a `className` at
 * the call site: a rule expressed once in CSS is a rule; the same rule pasted
 * at fifteen call sites is a coincidence waiting to drift.
 */

export function TranscriptMetaRow({
  icon,
  lead,
  label,
  detail,
  expanded = false,
  expandable = false,
  nested = false,
  tone = "default",
  align = "left",
  tier = "activity",
  onClick,
  href,
  documentTarget,
  newTab = false,
  download = false,
  ariaLabel,
  className,
  buttonRef,
  disabled = false,
  wrapLabel = false,
  testId,
  data,
}: {
  /** Omit to drop the slot entirely — it exists to tell one quiet grey row from
   *  another, which an error row (red, and the only one) does not need. */
  icon?: ReactNode;
  /**
   * The ACT, in front of the thing it acted on — `saved a memory`, `created`.
   * Always the quiet tier, whatever the row's `tier` is.
   *
   * It exists because the alternative reads wrong: folding both into one label
   * (`saved a memory — Slack binding health fields are additive`) gives a verb
   * that barely varies the same weight as the content it introduces, and the
   * eye has to parse past it on every row to find what actually happened.
   */
  lead?: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  expanded?: boolean;
  expandable?: boolean;
  nested?: boolean;
  tone?: "default" | "warning" | "error";
  /** `"right"` pushes the row to the trailing edge of the transcript column
   *  (the right rail — user actions and external outcomes, as opposed to the
   *  left-rail rows the agents produce). A semantic prop rather than a raw
   *  `className` so the placement rule lives in CSS, not at each call site. */
  align?: "left" | "right";
  /** `"outcome"` lifts the LABEL one ink tier. The default `"activity"` tier is
   *  t3 throughout — right for "N events" or "Session cleared", wrong for a
   *  commit or a pushed branch, which is the row a reader scans the transcript
   *  FOR. Semantic like `align`, so the tier rule lives in CSS rather than
   *  being re-derived at every call site. */
  tier?: "activity" | "outcome";
  onClick?: () => void;
  href?: string;
  documentTarget?: DocumentLinkTarget;
  newTab?: boolean;
  download?: boolean;
  ariaLabel?: string;
  className?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  disabled?: boolean;
  wrapLabel?: boolean;
  /** Handle for a spec to name this row. Rows whose label also appears in a
   *  toast need one — otherwise a text query matches both and the assertion
   *  becomes a race between the transcript and the notification. */
  testId?: string;
  data?: Record<string, string | undefined>;
}) {
  const interactive = Boolean(onClick ?? href ?? documentTarget);
  const rowClass = cn(
    "chat-meta-row font-sans",
    expanded && "is-expanded",
    nested && "is-nested",
    tone === "warning" && "is-warning",
    tone === "error" && "is-error",
    align === "right" && "is-rail",
    tier === "outcome" && "is-outcome",
    interactive && "is-interactive",
    className,
  );
  const content = (
    <>
      {icon ? <span className="chat-meta-icon">{icon}</span> : null}
      {/* `shrink-0`: the act is short and fixed, so the label is what should
          give way when the row runs out of width. */}
      {lead ? <span className="chat-meta-lead shrink-0">{lead}</span> : null}
      {/* Regular weight, not `font-medium`: metadata is one quiet layer, and
          hierarchy here is colour, not weight. */}
      <span
        className={cn(
          "chat-meta-label tracking-wide",
          wrapLabel
            ? "min-w-0 break-words"
            : // An error's label IS the cause — it wraps instead of ellipsising,
              // where every other row carries a summary that can afford to be
              // cut. Checked BEFORE the detail case, so an error row that also
              // carries one (the merge-conflict rail row, `· main`) still
              // wraps. Must be decided here, not in CSS: `truncate` is a
              // utility and would beat a components-layer override
              // (DESIGN.md §8.1).
              tone === "error" || tone === "warning"
              ? "min-w-0 break-words"
              : detail
                ? // `shrink-0` PLUS a cap, not plain shrinking. The row clips its
                  // overflow, so a label that refuses to shrink at all (a 453px PR
                  // title in a 290px row on a phone) was cut mid-word with no
                  // ellipsis to say so — but letting it shrink freely costs the
                  // short labels that state WHAT the row is ("Read", "Pushed
                  // branch"), because flex distributes shrink by size and takes a
                  // slice from them too. The cap only engages for a label long
                  // enough to be a summary in its own right, and leaves 40% of the
                  // reading column for the detail.
                  //
                  // `cqi`, NEVER `%`. The row is `width: fit-content`, so a
                  // percentage max-width resolves against the row's own
                  // shrink-to-fit width — which was computed from the full label,
                  // because intrinsic sizing ignores percentage max-widths. The
                  // cap then bit on every label+detail row even with half the
                  // column empty: a 186px label in a 266px row got 153px and an
                  // ellipsis, with a dead gap before the detail. The container
                  // unit measures the reading column (`@container` in
                  // `chat-transcript.tsx`), which is what the 60% always meant.
                  "min-w-0 max-w-[60cqi] shrink-0 truncate"
                : "min-w-0 truncate",
        )}
      >
        {label}
      </span>
      {detail ? <span className="chat-meta-detail min-w-0 truncate">{detail}</span> : null}
      {expandable ? (
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-200",
            expanded && "rotate-90",
          )}
        />
      ) : null}
    </>
  );

  if (documentTarget) {
    return (
      <DocumentLink
        target={documentTarget}
        aria-label={ariaLabel}
        disabled={disabled}
        className={rowClass}
        data-testid={testId}
        {...data}
      >
        {content}
      </DocumentLink>
    );
  }
  if (onClick) {
    return (
      <button
        ref={buttonRef}
        type="button"
        aria-label={ariaLabel}
        aria-expanded={expandable ? expanded : undefined}
        disabled={disabled}
        className={rowClass}
        data-testid={testId}
        {...data}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }
  if (href && (newTab || download)) {
    return (
      <a
        href={href}
        target={newTab ? "_blank" : undefined}
        rel={newTab ? "noopener noreferrer" : undefined}
        download={download || undefined}
        aria-label={ariaLabel}
        className={rowClass}
        data-testid={testId}
        {...data}
      >
        {content}
      </a>
    );
  }
  if (href) {
    return (
      <Link
        href={href}
        prefetch={linkPrefetch(href)}
        aria-label={ariaLabel}
        className={rowClass}
        data-testid={testId}
        {...data}
      >
        {content}
      </Link>
    );
  }
  return (
    <div className={rowClass} data-testid={testId} {...data}>
      {content}
    </div>
  );
}
