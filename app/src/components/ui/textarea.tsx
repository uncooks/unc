import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * A multi-line value. Wears the SAME box every other editable surface states —
 * `--content` fill, `--line` border, radius 8 — as `.field`, `SelectTrigger`
 * and the Milkdown editor do. A tint fill here made one form show three
 * surfaces (white input, tinted textarea, differently-tinted editor) for three
 * things that are all "a box you type into"; tint is the vocabulary for
 * controls sitting on chrome, not for a field on a white panel.
 *
 * No focus outline: the fill and border already mark the box, so a ring around
 * a control that is a box at rest reads as a second border rather than a state.
 *
 * It grows with its content. `field-sizing-content` is the whole mechanism —
 * `rows` stops being a fixed height and becomes the floor, so a one-line value
 * gets a small box and a long one gets as many lines as it needs instead of a
 * scrollbar inside a half-empty box. `max-h-[40vh]` caps it before it can push
 * a dialog's actions off screen; `overflow-y-auto` makes that cap scroll rather
 * than clip. `resize-none` because the drag handle fights the mechanism:
 * dragging it sets an explicit height, which pins the box for good.
 */
function Textarea({ className, rows = 1, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      // `rows={1}`, and no `min-h`: under `field-sizing: content` both act as
      // the FLOOR, and a textarea's default of 2 rows plus a 4rem min-height
      // meant a one-line description always sat in a two-line box with the
      // second line empty. A caller that genuinely wants a taller starting box
      // (the SSH key paste) passes its own `rows`.
      rows={rows}
      className={cn(
        // `text-base md:text-sm`, like `Input`: under 16px iOS Safari zooms in
        // on focus and never zooms back out.
        "async-border field-sizing-content max-h-[40vh] w-full resize-none overflow-y-auto rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-base outline-none transition-colors placeholder:text-t3 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-sm",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
