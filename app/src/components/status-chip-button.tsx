"use client";

import { markAnimation, markTone } from "@/lib/status-tone";
import { cn } from "@/lib/utils";
import type { DotState } from "@/lib/validation-dot";

/**
 * A status mark you can click, and that says what it is.
 *
 * A bare mark next to a status word reads as a stray dot, and in a read-only
 * plan drawer it would be the only route to the findings. Where there is width
 * for text, spend it.
 *
 * `.chip` + the bare tone name is the app's chip vocabulary (`components.css`
 * defines `.chip.active`, `.chip.error`, …), the same pairing the sidebar chips
 * use, rather than Tailwind colour utilities.
 */
export function StatusChipButton({
  state,
  label,
  onClick,
  selected = false,
  testId,
}: {
  state: DotState;
  /** The chip's visible text, and its accessible name. */
  label: string;
  onClick: () => void;
  /** Marks the item this chip points at as the one currently open. */
  selected?: boolean;
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "chip cursor-pointer transition-opacity hover:opacity-80",
        // A chip always draws, so an unmarked state still needs a tone: it
        // falls back to neutral rather than vanishing the way a dot can.
        markTone(state.mark) ?? "inactive",
        // The ping's expanding halo has no chip form, and a chip is wide enough
        // to say "Pending approval" in words — so both animations land on the
        // pulse here and the urgency is carried by the label.
        markAnimation(state.mark) !== "none" && "animate-pulse",
        selected && "ring-1 ring-current",
      )}
    >
      {label}
    </button>
  );
}
