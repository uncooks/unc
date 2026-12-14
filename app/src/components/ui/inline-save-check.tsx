"use client";

import type { Ref } from "react";
import { Check } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * Right padding a field reserves while the check sits inside it: 4px inset +
 * 28px button + 6px gap, the gutter `.iedit.dirty .iedit-input` opens.
 */
export const INLINE_SAVE_GUTTER = "pr-[38px]";

/**
 * The save action of a single-value settings field, laid inside the field's
 * own box (a `relative` container) instead of in a row beside or under it.
 * Render it only while the field's draft differs from its saved value.
 *
 * Pressing it never moves focus: mousedown's default is prevented, so the
 * field's own blur handling sees no click-away. Saving happens on activation
 * (`click`), which also covers Enter/Space and assistive technology; a press
 * dragged off the check or a secondary-button press saves nothing.
 *
 * `end` places it in the bottom-right corner for a multi-line box; `center`
 * centres it vertically for a single line.
 */
export function InlineSaveCheck({
  onSave,
  disabled,
  placement = "center",
  ref,
  "data-testid": testId,
}: {
  onSave: () => void;
  disabled?: boolean;
  placement?: "center" | "end";
  ref?: Ref<HTMLButtonElement>;
  "data-testid"?: string;
}) {
  return (
    <button
      ref={ref}
      type="button"
      className={cn(
        "btn btn-attention iedit-save",
        placement === "end" && "top-auto bottom-1.5 transform-none",
      )}
      aria-label="Save"
      data-testid={testId}
      disabled={disabled}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={onSave}
    >
      <Check width={16} height={16} />
    </button>
  );
}
