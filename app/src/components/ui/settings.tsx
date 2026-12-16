"use client";

import * as React from "react";
import { ChevronLeft, ChevronRight, ChevronUp, Plus } from "lucide-react";

import { cn } from "@/lib/utils";
import { DialogClose, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { Check } from "lucide-react";
import { PendingIcon } from "@/components/ui/pending-icon";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Settings-surface primitives. Every settings panel — account,
 * org and project — is built from the same four shapes: a titled `<section>`,
 * 48px label-left/control-right rows, a collection table, and a dialog for
 * multi-field mutations. They lived as copy-pasted Tailwind in each panel;
 * this module is the single definition.
 *
 * Nothing here wraps content in a `<Card>`: settings tabs already render
 * inside a `.surface-card`, so a second surface would nest.
 */

/**
 * A label-left/control-right row STACKS on a phone when its control is a box —
 * a `.field` (which is also what `InlineEdit` skins its input), an `Input`, a
 * select trigger, or a popover trigger. Those controls state their own width
 * (`.iedit` is 20rem, a workflow name is as long as it is), so at 390px they
 * leave the label column ~15px and its description renders one word per line.
 * Stacked, the label sits over the control: the shape the same forms already
 * take on the onboarding card. Only the `.field`/`Input` arms give a full-width
 * control — a select trigger is `w-fit` and the popover triggers cap
 * themselves, so those simply move to their own line.
 *
 * Deliberately keyed on the CONTROL, not applied to every row: a 44px switch or
 * a two-item segmented control fits beside its label at any width, and stacking
 * those puts the control on a line of its own for nothing. Tailwind, not a
 * `@layer components` rule, because the utilities layer outranks components and
 * `items-center` is already on these elements (DESIGN §8.1).
 *
 * Shared by `SettingsRow` here and the task-setup view's `SetupRow` — the two
 * places that render this shape. A picker-look trigger (`data-variant="picker"`,
 * `ui/picker-trigger.tsx`) is a value, not a box, and never stacks its row.
 */
export const SETTINGS_ROW_STACK_NARROW =
  "max-sm:has-[.field]:flex-col max-sm:has-[.field]:items-stretch max-sm:has-[.field]:gap-1.5 " +
  "max-sm:has-[[data-slot=select-trigger]:not([data-variant=picker])]:flex-col max-sm:has-[[data-slot=select-trigger]:not([data-variant=picker])]:items-stretch max-sm:has-[[data-slot=select-trigger]:not([data-variant=picker])]:gap-1.5 " +
  "max-sm:has-[[data-slot=popover-trigger]:not([data-variant=picker])]:flex-col max-sm:has-[[data-slot=popover-trigger]:not([data-variant=picker])]:items-stretch max-sm:has-[[data-slot=popover-trigger]:not([data-variant=picker])]:gap-1.5 " +
  "max-sm:has-[[data-slot=input]]:flex-col max-sm:has-[[data-slot=input]]:items-stretch max-sm:has-[[data-slot=input]]:gap-1.5";

// ---------------------------------------------------------------------------
// Section
// ---------------------------------------------------------------------------

export interface SettingsSectionProps {
  /** Optional: `RuntimesSettingsTable` renders one section under two different
   *  headings and passes none in one of them. Without a title the heading
   *  element is skipped entirely rather than rendered empty. */
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** Right-floating header action — typically `<SettingsAddButton/>`. */
  action?: React.ReactNode;
  /** Keep a short title beside its action without reserving space for a description. */
  compactHeader?: boolean;
  /**
   * `"sub"` renders the header at `.shead-sub` (14/600) instead of `.shead`
   * (16/600) — for a collection that belongs TO the section above it rather
   * than standing beside it (Workflows → Roles). Two 16px heads in one tab
   * read as two pages.
   */
  variant?: "section" | "sub";
  className?: string;
  children?: React.ReactNode;
  "data-testid"?: string;
}

/** Titled section: `.shead` + optional `.shead-desc`, optional action on the
 *  header row. Sections are separated by spacing alone — no dividers. */
export function SettingsSection({
  title,
  description,
  action,
  compactHeader = false,
  variant = "section",
  className,
  children,
  "data-testid": testId,
}: SettingsSectionProps) {
  const Heading = variant === "sub" ? "h4" : "h3";
  const hasHeader = title != null || description != null || action != null;
  return (
    <section className={cn("flex flex-col", className)} data-testid={testId}>
      {hasHeader ? (
        // The action is buttons — intrinsically `shrink-0` — so on a narrow
        // pane a non-wrapping header pushed itself past the panel's right edge
        // (32px of clipped "Add memory" at 390px) and starved the description
        // into one word per line. `basis-64` is the wrap threshold: once the
        // action no longer fits beside a 16rem text column it drops to its own
        // line. Width-driven, not breakpoint-driven, so a narrow desktop pane
        // gets the same treatment.
        <div
          className={cn(
            "mb-2 flex flex-wrap justify-between gap-x-4 gap-y-2",
            compactHeader ? "items-center" : "items-start",
          )}
        >
          <div className={cn("min-w-0 flex-1", compactHeader ? "basis-auto" : "basis-64")}>
            {title != null ? (
              <Heading className={variant === "sub" ? "shead-sub" : "shead"}>{title}</Heading>
            ) : null}
            {description ? <p className="shead-desc">{description}</p> : null}
          </div>
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/**
 * A collection's archived tail: a quiet disclosure row that heads the archived
 * rows below it. Belongs INSIDE a `SettingsTable`, between the live rows and
 * the archived ones — it is the archived group's header, so it has to sit above
 * what it reveals.
 *
 * Replaces a "Show archived" switch parked on a section header. A switch up
 * there names one collection while governing another, disappears from view
 * once you have scrolled to the table it affects, and stays on screen when
 * nothing is archived. Here the control states its own scope and count, and it
 * is absent when there is nothing to disclose — so the caller renders it
 * unconditionally and this returns null on an empty archive.
 */
export function SettingsArchivedDisclosure({
  count,
  open,
  onToggle,
  noun,
  state = "archived",
  colSpan,
  "data-testid": testId,
}: {
  count: number;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** Singular noun for the collection, e.g. "workflow". */
  noun: string;
  /** What the tail rows are, e.g. "unknown" for runtime agents. */
  state?: string;
  /** Column count of the table it sits in — derive it, never a literal. */
  colSpan: number;
  "data-testid"?: string;
}) {
  if (count === 0) return null;
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="p-0">
        <button
          type="button"
          className="flex w-full items-center gap-1.5 px-2 py-2 text-13 text-[var(--t3)] transition-colors hover:bg-[var(--bubble)] hover:text-[var(--t1)]"
          aria-expanded={open}
          onClick={() => {
            onToggle(!open);
          }}
          data-testid={testId}
        >
          {/* The chevron carries the open/closed state, the same way an
              expandable table row's does — so the label stays put and keeps
              stating the count instead of flipping to "Hide…" and making the
              control re-measure under the pointer. */}
          <ChevronRight
            className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
            aria-hidden
          />
          {`${String(count)} ${state} ${count === 1 ? noun : `${noun}s`}`}
        </button>
      </TableCell>
    </TableRow>
  );
}

/**
 * Pager for a server-paged settings table. Sits BELOW the table, outside it —
 * a row inside the `<tbody>` would scroll away with the columns on a table wide
 * enough to need `overflow-x-auto`.
 *
 * Renders nothing when everything fits on one page, so a collection that never
 * grows past a page never grows a control either. The range readout is the
 * point of it: with a server-side `offset`, "51–100 of 431" is the only thing
 * on screen that says how much there is.
 */
export function SettingsPagination({
  offset,
  limit,
  total,
  onOffsetChange,
  "data-testid": testId,
}: {
  offset: number;
  limit: number;
  total: number;
  onOffsetChange: (offset: number) => void;
  "data-testid"?: string;
}) {
  if (total <= limit) return null;
  const first = offset + 1;
  const last = Math.min(offset + limit, total);
  const current = Math.floor(offset / limit);
  return (
    <SettingsPageControls
      current={current}
      pageCount={Math.ceil(total / limit)}
      range={`${String(first)}–${String(last)} of ${String(total)}`}
      onPageChange={(page) => {
        onOffsetChange(page * limit);
      }}
      data-testid={testId}
    />
  );
}

/** Cursor-based collections show only the pages and range the service has revealed. */
export function SettingsPageControls({
  current,
  pageCount,
  range,
  onPageChange,
  disabled = false,
  "data-testid": testId,
}: {
  current: number;
  pageCount: number;
  range: React.ReactNode;
  onPageChange: (page: number) => void;
  disabled?: boolean;
  "data-testid"?: string;
}) {
  return (
    <div
      className="flex items-center justify-between gap-3 pt-2 text-13 text-[var(--t3)]"
      data-testid={testId}
    >
      <span className="tabular-nums">{range}</span>
      {/* One tight group, not a row of standalone buttons: these controls only
          mean anything together, and 4px between 24px targets is what makes
          them read as a single pager rather than three loose icon buttons. */}
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          className={PAGER_BTN}
          aria-label="Previous page"
          disabled={disabled || current === 0}
          onClick={() => {
            onPageChange(current - 1);
          }}
        >
          <ChevronLeft width={14} height={14} />
        </button>
        {pageWindow(current, pageCount).map((p, i) =>
          p === null ? (
            // Gap marker, not a control — it exists so the run of numbers reads
            // as "and more between these", which a plain jump from 2 to 12
            // does not. Same 24px box as the buttons so the row stays even.
            <span
              key={`gap-${String(i)}`}
              className="grid h-6 w-6 place-items-center text-[var(--t3)]"
              aria-hidden
            >
              …
            </span>
          ) : (
            <button
              key={p}
              disabled={disabled}
              type="button"
              // Selection is `--sel`, never an accent fill — the app-wide rule
              // for a selected row, and the reason selection
              // survives the B&W themes where primary IS the ink.
              className={cn(
                PAGER_BTN,
                p === current && "bg-[var(--sel)] font-medium text-[var(--t1)]",
              )}
              aria-current={p === current ? "page" : undefined}
              onClick={() => {
                onPageChange(p);
              }}
            >
              {p + 1}
            </button>
          ),
        )}
        <button
          type="button"
          className={PAGER_BTN}
          aria-label="Next page"
          disabled={disabled || current + 1 >= pageCount}
          onClick={() => {
            onPageChange(current + 1);
          }}
        >
          <ChevronRight width={14} height={14} />
        </button>
      </div>
    </div>
  );
}

/**
 * One pager cell: a 24px box on the compact 6px radius, quiet at rest.
 * `tabular-nums` so 9 → 10 doesn't shift the row, and `pointer-events-none`
 * on the disabled ends so a dead arrow doesn't light up under the pointer.
 */
const PAGER_BTN =
  "grid h-6 min-w-6 cursor-pointer place-items-center rounded-6 px-1 tabular-nums text-[var(--t2)] transition-colors hover:bg-[var(--bubble)] hover:text-[var(--t1)] disabled:pointer-events-none disabled:opacity-35";

/**
 * The page numbers to show: always the first and last, always the current and
 * its neighbours, `null` wherever a run was skipped. Fixed width by
 * construction — a pager that lists every page of a 400-row table is wider than
 * the table, and one that reflows as you walk through it moves the button you
 * are clicking out from under the pointer.
 */
function pageWindow(current: number, pageCount: number): (number | null)[] {
  const shown = new Set<number>([0, pageCount - 1, current - 1, current, current + 1]);
  const out: (number | null)[] = [];
  let gap = false;
  for (let p = 0; p < pageCount; p++) {
    if (shown.has(p)) {
      out.push(p);
      gap = false;
    } else if (!gap) {
      out.push(null);
      gap = true;
    }
  }
  return out;
}

/**
 * A section's add-action: labelled ghost button with a leading plus.
 *
 * Ghost, not filled primary — a settings tab stacks several collections and
 * one filled button per section would flatten the hierarchy (one primary per
 * screen). It carries its label rather than being a
 * bare plus icon-button: sections render nothing at all when their collection
 * is empty, so this button is the only thing naming the action.
 */
export function SettingsAddButton({
  label,
  className,
  ...props
}: React.ComponentProps<"button"> & {
  /** Visible text and accessible name, e.g. "Add server". */
  label: string;
}) {
  return (
    <button type="button" className={cn("btn btn-ghost shrink-0", className)} {...props}>
      <Plus width={14} height={14} />
      {label}
    </button>
  );
}

/**
 * The Cancel + submit pair that closes every settings form, with an optional
 * left slot for an action belonging to the thing being edited rather than to
 * the form (Archive).
 *
 * One definition because there are four of these — the MCP server form, the
 * new-API-key form, the workflow form and the role editor drawer — and they had
 * drifted: three used the `.btn` tier, the drawer used shadcn `Button`s, and
 * the gaps disagreed.
 */
export function SettingsFormActions({
  submitLabel,
  onCancel,
  pending,
  disabled,
  cancelDisabled,
  cancelLabel = "Cancel",
  submitTestId,
  className,
  children,
}: {
  submitLabel: React.ReactNode;
  onCancel: () => void;
  pending?: boolean;
  disabled?: boolean;
  /** For a write that is already on its way: leaving no longer cancels it. */
  cancelDisabled?: boolean;
  cancelLabel?: string;
  submitTestId?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={cn("mt-4 flex flex-row flex-wrap items-center justify-between gap-4", className)}
    >
      <div className="flex flex-row flex-wrap gap-4">{children}</div>
      <div className="flex flex-row flex-wrap gap-4">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={cancelDisabled === true}
        >
          {cancelLabel}
        </button>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={pending === true || disabled === true}
          data-testid={submitTestId}
        >
          <PendingIcon pending={pending === true} icon={Check} />
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

export interface SettingsRowProps {
  label: React.ReactNode;
  description?: React.ReactNode;
  /** When set the label renders as a `<label>` bound to the control. */
  htmlFor?: string;
  className?: string;
  /** The control — always right-aligned. */
  children?: React.ReactNode;
  "data-testid"?: string;
}

/**
 * Label (+ optional description) left, control right, 48px minimum so a control
 * that appears or changes never shifts the row.
 *
 * There is deliberately no state badge beside the label. A "Set"/"Not set" chip
 * said what the control on the right already says — Replace vs Set token,
 * Re-register vs Register — so the row stated its state twice, once as a word
 * and once as an action.
 */
export function SettingsRow({
  label,
  description,
  htmlFor,
  className,
  children,
  "data-testid": testId,
}: SettingsRowProps) {
  // Medium, matching a table's name column: the label is the row's subject and
  // colour alone did not separate it from the description under it.
  const labelClass = "text-14 font-medium text-[var(--t1)]";
  return (
    <div
      className={cn(
        // `py-2` on every row, so adjacent rows are 16px apart. The 48px floor
        // only governs rows whose content is shorter than it; a row carrying a
        // description outgrows it and used to sit flush against its neighbour.
        "flex min-h-[48px] items-center justify-between gap-4 py-2",
        SETTINGS_ROW_STACK_NARROW,
        className,
      )}
      data-testid={testId}
    >
      <div className="flex min-w-0 flex-col">
        <div className="flex min-w-0 items-center gap-2">
          {htmlFor ? (
            <label htmlFor={htmlFor} className={labelClass}>
              {label}
            </label>
          ) : (
            <span className={labelClass}>{label}</span>
          )}
        </div>
        {description ? <span className="shead-desc">{description}</span> : null}
      </div>
      {children}
    </div>
  );
}

/**
 * A full-width field: label above, control below.
 *
 * The exception to `SettingsRow`, for a control a label-left/control-right row
 * cannot hold — a textarea, a markdown editor. Sits under the run of rows, so
 * the prose blocks of a form group at its foot instead of interleaving with
 * the single-line values.
 *
 * `htmlFor` binds the label when the control is labelable; a Milkdown editor
 * is not, so it passes `label` alone and the label renders as a plain heading.
 * `trailing` is the right-hand slot on the label line (the memory editor's
 * token counter).
 */
export function SettingsField({
  label,
  htmlFor,
  trailing,
  className,
  children,
  "data-testid": testId,
}: {
  label: React.ReactNode;
  htmlFor?: string;
  trailing?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
  "data-testid"?: string;
}) {
  const labelClass = "text-14 font-medium text-[var(--t1)]";
  return (
    <div className={cn("mt-4 flex flex-col gap-2", className)} data-testid={testId}>
      <div className="flex items-baseline justify-between gap-2">
        {htmlFor ? (
          <label htmlFor={htmlFor} className={labelClass}>
            {label}
          </label>
        ) : (
          <span className={labelClass}>{label}</span>
        )}
        {trailing}
      </div>
      {children}
    </div>
  );
}

/**
 * A column header whose meaning isn't obvious from the word alone: dotted
 * underline plus the app's standard tooltip. Pass it as a column's `label`.
 *
 * Shared because the analytics memory table abbreviates nine headers to keep
 * thirteen columns in the pane.
 */
export function HintedHead({ label, hint }: { label: string; hint: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="cursor-help underline decoration-dotted underline-offset-4" />}
      >
        {label}
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

// ---------------------------------------------------------------------------
// Collection states
// ---------------------------------------------------------------------------

/**
 * A settings collection with no rows at all.
 *
 * This is deliberately NOT a decorative placeholder: it must say what to
 * create and, when the collection has a prerequisite the header button cannot
 * express (a workflow needs a coordinator role, so Add is disabled until one
 * exists), name that prerequisite and offer the action that satisfies it.
 * Nothing to say beyond the section description → still render nothing.
 */
export function SettingsEmpty({
  title,
  description,
  actionLabel,
  onAction,
  "data-testid": testId,
}: {
  /** One line naming what is missing, e.g. "No workflows yet". */
  title: string;
  /** What to do about it, and why — the actionable half. */
  description: React.ReactNode;
  /** Omitted when the section header's own Add button is already usable. */
  actionLabel?: string;
  onAction?: () => void;
  "data-testid"?: string;
}) {
  return (
    <div
      className="flex flex-col items-start gap-1.5 rounded-8 border border-dashed border-[var(--line)] px-4 py-5"
      data-testid={testId}
    >
      <p className="text-13 font-medium text-[var(--t1)]">{title}</p>
      <p className="text-13 text-[var(--t3)]">{description}</p>
      {actionLabel != null && onAction != null ? (
        <button type="button" className="btn btn-ghost mt-1.5" onClick={onAction}>
          <Plus width={14} height={14} />
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

/** Label and value bar widths per row — uneven, so the stack reads as rows of
 *  different settings rather than as one repeated bar. */
const SETTINGS_SKELETON_ROWS = [
  [28, 18],
  [36, 24],
  [22, 14],
] as const;

/**
 * A settings pane that has not loaded: three rows on `SettingsRow`'s own
 * geometry (48px floor, `py-2`, label left, value right), so the real rows land
 * where these already stood.
 */
export function SettingsLoading({ "data-testid": testId }: { "data-testid"?: string } = {}) {
  return (
    <SkeletonStatus className="flex flex-col" data-testid={testId}>
      {SETTINGS_SKELETON_ROWS.map(([label, value], i) => (
        <div key={i} className="flex min-h-[48px] items-center justify-between gap-4 py-2">
          <Skeleton className="h-3.5" style={{ width: `${String(label)}%` }} />
          <Skeleton className="h-3.5" style={{ width: `${String(value)}%` }} />
        </div>
      ))}
    </SkeletonStatus>
  );
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

export interface SettingsTableColumn {
  key: string;
  label: React.ReactNode;
  align?: "end";
  /** Header cell utilities — widths for gutter columns (`w-10`), padding
   *  overrides for the ones holding only an affordance (an expand chevron, a
   *  drag handle) rather than a label. */
  className?: string;
  /** Renders the header as a sort button. Requires `sort`/`onSort` on the
   *  table; the caller owns the comparator and the sorted rows. */
  sortable?: boolean;
}

export interface SettingsTableSort {
  key: string;
  direction: "asc" | "desc";
}

/**
 * The chevron that opens an expandable row. Lives INSIDE the row's first
 * labelled cell, not in a gutter column of its own — as a column it pushed the
 * name clear of the header above it.
 *
 * `aria-hidden`: the row itself carries `aria-expanded` and the click handler,
 * so this is decoration. Sized and spaced here rather than at each call site,
 * which is how the workflows and API-keys tables had already drifted apart.
 */
export function SettingsExpandChevron({
  expanded,
  "data-testid": testId,
}: {
  expanded: boolean;
  "data-testid"?: string;
}) {
  return (
    <span
      aria-hidden
      data-testid={testId}
      className="flex size-5 shrink-0 items-center justify-center"
    >
      <ChevronRight
        className={cn("size-3.5 text-[var(--t3)] transition-transform", expanded && "rotate-90")}
      />
    </span>
  );
}

/**
 * The detail row an expandable row reveals. Every rule it encodes is one that
 * has already been got wrong somewhere:
 *
 * - It is a SIBLING of its parent row, never nested inside it. Nested is
 *   invalid table markup, and it breaks `parentRow.getByTestId(...)` in e2e —
 *   specs have to expand first and locate at page scope. Give it
 *   a testid distinct from the parent's.
 * - `colSpan` must be DERIVED from the column list. Written as a literal it
 *   goes stale the moment a column is added or removed.
 * - The content sits in `w-0 min-w-full`. The settings tables are auto-layout,
 *   so without this the detail cell's min-content — long URLs, mono agent
 *   labels, nowrap names — feeds into column sizing and the whole table jumps
 *   wider the moment a row is expanded. A definite width contributes 0
 *   intrinsically, and the percentage min-width fills the cell once the columns
 *   are settled.
 * - That box re-asserts `whitespace-normal`. `TableCell` is `whitespace-nowrap`,
 *   and nowrap prose overflows the table-width box, making the table container
 *   scroll sideways and clipping the parent rows' identity column. Chromium
 *   masks this for `<p>` (the global `p { text-wrap: pretty }` resets the wrap
 *   mode there); Safari keeps the inherited nowrap.
 */
export function SettingsDetailRow({
  colSpan,
  className,
  children,
  "data-testid": testId,
}: {
  colSpan: number;
  className?: string;
  children: React.ReactNode;
  "data-testid"?: string;
}) {
  return (
    <TableRow data-testid={testId} className={cn("bg-bubble/30 hover:bg-bubble/30", className)}>
      <TableCell colSpan={colSpan} className="p-0">
        <div className="w-0 min-w-full whitespace-normal">{children}</div>
      </TableCell>
    </TableRow>
  );
}

/**
 * Rich collections are tables: 13px cells, bold `--t1` headers.
 * `font-bold` is passed as a utility class rather than set from
 * `.settings-table th`, because a components-layer rule loses to `TableHead`'s
 * own `font-medium` utility regardless of specificity.
 */
export function SettingsTable({
  columns,
  className,
  children,
  sort,
  onSort,
  "data-testid": testId,
}: {
  columns: readonly SettingsTableColumn[];
  className?: string;
  children: React.ReactNode;
  /** Current sort, when any column is `sortable`. */
  sort?: SettingsTableSort;
  /** Called with the column key when a sortable header is activated. The
   *  caller decides whether that means "switch column" or "flip direction". */
  onSort?: (key: string) => void;
  "data-testid"?: string;
}) {
  return (
    <div className="overflow-x-auto">
      <Table
        className={cn(
          // No per-row rules. A hairline under every row draws the table as a
          // grid when the rows are the content — the header keeps its own
          // rule because that one separates labels from data,
          // and row hover carries the rest.
          //
          // As a utility, not a `.settings-table tbody tr` rule in
          // components.css: the utilities layer beats the components layer, so
          // a components rule loses to `TableRow`'s own `border-b` regardless
          // of specificity. The arbitrary variant also
          // out-specifies the plain utility it has to override.
          "settings-table text-13 [&_tbody_tr]:border-0",
          className,
        )}
        data-testid={testId}
      >
        <TableHeader>
          <TableRow>
            {columns.map((c) => {
              const active = sort?.key === c.key;
              return (
                <TableHead
                  key={c.key}
                  aria-sort={
                    active ? (sort.direction === "asc" ? "ascending" : "descending") : undefined
                  }
                  className={cn("font-bold", c.align === "end" && "text-end", c.className)}
                >
                  {c.sortable && onSort ? (
                    <button
                      type="button"
                      // Inherits the header's own weight and colour: a sort
                      // control is the header, not a widget sitting in it.
                      className={cn(
                        "inline-flex items-center gap-1",
                        active ? "text-[var(--t1)]" : "hover:text-[var(--t1)]",
                      )}
                      onClick={() => {
                        onSort(c.key);
                      }}
                    >
                      {c.label}
                      {/* Reserved even when inactive so switching the sort
                          column never re-flows the header row. */}
                      <ChevronUp
                        width={12}
                        height={12}
                        className={cn(
                          "transition-transform",
                          !active && "invisible",
                          active && sort.direction === "desc" && "rotate-180",
                        )}
                      />
                    </button>
                  ) : (
                    c.label
                  )}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>{children}</TableBody>
      </Table>
    </div>
  );
}

/**
 * True when a click landed on (or inside) a control, so a click-to-expand row
 * can ignore it.
 *
 * Settings rows that expand are full of buttons, inputs and select triggers.
 * Checking the click target keeps the whole row live without requiring
 * propagation guards on every interactive cell.
 *
 * Distinct from the identically-named helper in `use-edge-drawer-gesture.ts`:
 * that one guards `preventDefault()` on touchstart and deliberately also
 * matches `label` and `[contenteditable]`, which are not relevant here.
 */
/**
 * Props that make a whole row activate its primary action — expanding it, or
 * opening the editor it stands for — by pointer OR keyboard.
 *
 * Spread rather than copied, because getting it right takes four details that
 * were already drifting across five rows: `isRowControlTarget` on BOTH paths
 * (the keyboard one was missed, so Enter on a row's own remove button
 * suppressed that button and ran the row's action instead), `preventDefault`
 * so Space does not scroll, and no `role="button"` — that overrides a `<tr>`'s
 * implicit `row` role and drops the whole table out of the accessibility tree.
 * A non-`<tr>` consumer adds `role="button"` itself.
 */
export function rowActivation(onActivate: () => void): {
  tabIndex: number;
  onClick: (e: React.MouseEvent) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
} {
  return {
    tabIndex: 0,
    onClick: (e) => {
      if (isRowControlTarget(e.target)) return;
      onActivate();
    },
    onKeyDown: (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (isRowControlTarget(e.target)) return;
      e.preventDefault();
      onActivate();
    },
  };
}

export function isRowControlTarget(target: EventTarget | null): boolean {
  // `Element`, not `HTMLElement`: a click on an icon inside a control targets
  // the `<svg>` (or its `<path>`), which is an SVGElement.
  if (!(target instanceof Element)) return false;
  return (
    // Base UI's Switch and Checkbox render a `<span>` with the role, not a
    // native control, so the role is what names them.
    target.closest(
      "button, input, select, textarea, a, [role='combobox'], [role='switch'], [role='checkbox'], [data-slot='select-trigger']",
    ) != null
  );
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

/** Dialog surface per the token set: radius 12 + `--shadow-lg`. */
export function SettingsDialogContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DialogContent>) {
  return (
    <DialogContent
      className={cn("rounded-[var(--radius-12)] shadow-[var(--shadow-lg)] sm:max-w-md", className)}
      {...props}
    >
      {children}
    </DialogContent>
  );
}

/** Stacked label/control pair inside a dialog — 13px `--t1` label above the
 *  control (dialogs use labelled fields; settings ROWS use inline edit). The
 *  label is first-class here, not a secondary annotation: it is the only thing
 *  naming an empty field, so t2 read as disabled next to the input's own t1. */
export function DialogField({
  label,
  htmlFor,
  description,
  className,
  children,
}: {
  label: React.ReactNode;
  htmlFor?: string;
  description?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-13 text-[var(--t1)]">
          {label}
        </label>
      ) : (
        <span className="text-13 text-[var(--t1)]">{label}</span>
      )}
      {children}
      {description ? <span className="shead-desc">{description}</span> : null}
    </div>
  );
}

/**
 * Dialog footer: neutral Cancel + the dialog's single filled-primary confirm.
 * `onCancel` is optional — without it Cancel is a `DialogClose`, which is the
 * right thing whenever closing needs no extra cleanup.
 */
export function SettingsDialogActions({
  submitLabel,
  pending,
  disabled,
  onCancel,
  cancelLabel = "Cancel",
  submitTestId,
}: {
  submitLabel: React.ReactNode;
  pending?: boolean;
  disabled?: boolean;
  onCancel?: () => void;
  cancelLabel?: string;
  submitTestId?: string;
}) {
  return (
    <DialogFooter>
      {onCancel ? (
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          {cancelLabel}
        </button>
      ) : (
        <DialogClose className="btn btn-ghost" type="button">
          {cancelLabel}
        </DialogClose>
      )}
      <button
        type="submit"
        className="btn btn-primary"
        disabled={pending === true || disabled === true}
        data-testid={submitTestId}
      >
        <PendingIcon pending={pending === true} icon={Check} />
        {submitLabel}
      </button>
    </DialogFooter>
  );
}

/**
 * A full-width attention notice inside settings: a stale confirmation, a
 * connection problem. `role="alert"` announces it when it appears; a standing
 * notice that is always on the page passes `role="note"` so it is neither
 * announced on mount nor counted among the page's live alerts.
 */
export function SettingsAttentionCallout({
  children,
  className,
  role = "alert",
  ref,
  "data-testid": testId,
}: {
  children: React.ReactNode;
  className?: string;
  role?: "alert" | "note";
  ref?: React.Ref<HTMLSpanElement>;
  "data-testid"?: string;
}) {
  return (
    <span
      ref={ref}
      className={cn(
        "block rounded-8 bg-[var(--tone-attention-soft)] p-3 text-[var(--tone-attention)]",
        className,
      )}
      role={role}
      data-testid={testId}
    >
      {children}
    </span>
  );
}
