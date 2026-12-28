import type { ComponentProps } from "react";
import { ChevronDown, Pencil } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The one look for a settings VALUE you pick: Runtime, Workflow, Subtasks, and
 * the base branch at rest. No box — the value reads as text in t1 at the row's
 * size, a chevron (or a pencil, for a typed value) says it opens, `--bubble`
 * on hover and `--sel` while its popup is open (Base UI stamps
 * `data-popup-open`; a Popover trigger also carries `aria-expanded`).
 *
 * Values default to sans at the row's size; callers showing an identifier
 * (runtime, branch) set mono.
 *
 * The trigger pads its own box, so a trigger at a row's right edge takes
 * {@link PICKER_EDGE_END} to put its glyph on the column edge; the padding then
 * bleeds into the gutter instead of insetting the value. It is a shift, not a
 * negative margin: a margin narrows the content-sized cell around the trigger,
 * and `max-w-full` then truncates the value by the same 6px.
 *
 * `compact` is the right sidebar's 24px / mono 12px rhythm, shared by its
 * Workflow/Runtime/Subtasks values (sans 12 is off the type scale).
 */
export function pickerTriggerClass({ compact = false }: { compact?: boolean } = {}): string {
  return cn(
    "inline-flex min-w-0 max-w-full shrink cursor-pointer items-center whitespace-nowrap border-0 bg-transparent font-sans font-normal text-t1 outline-none select-none transition-colors",
    "hover:bg-bubble data-popup-open:bg-sel aria-expanded:bg-sel",
    "focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1",
    "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent",
    compact
      ? "h-6 gap-1 rounded-[var(--radius-6)] pr-1 pl-1.5 font-mono text-12"
      : "h-7 gap-1.5 rounded-[var(--radius-8)] pr-1.5 pl-2 text-14",
  );
}

/**
 * The picker as a plain button, for popover triggers (`render={<PickerButton />}`).
 * `aria-invalid` marks a required pick that is missing; forms find the first
 * invalid control by it.
 */
export function PickerButton({
  compact = false,
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & { compact?: boolean }) {
  return (
    <button
      type={type}
      data-variant="picker"
      className={cn(
        pickerTriggerClass({ compact }),
        // A missing required pick reads like any invalid field beside it: the
        // same destructive border and halo a box control draws. The border is an
        // inset ring, so the value keeps its size and place.
        "aria-invalid:inset-ring aria-invalid:inset-ring-destructive aria-invalid:text-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}

/** Puts a right-edge trigger's glyph on the column edge (its `pr-1.5`). */
export const PICKER_EDGE_END = "translate-x-1.5";

export function PickerChevron({ compact = false }: { compact?: boolean }) {
  return (
    <ChevronDown
      aria-hidden
      className={cn("pointer-events-none shrink-0 text-t3", compact ? "size-3" : "size-3.5")}
    />
  );
}

/** A typed value's affordance: it is edited in place, not picked from a list. */
export function PickerPencil() {
  return <Pencil aria-hidden className="pointer-events-none size-3.5 shrink-0 text-t3" />;
}
