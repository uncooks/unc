import { cn } from "@/lib/utils";
import { markAnimation, markTone, type StatusMark } from "@/lib/status-tone";

/**
 * The one status dot. Every dot in the app — task rows, agent chips, plan and
 * validation passes — renders through here, so a mark looks the same wherever
 * it appears and no surface can invent its own pairing of colour and motion.
 *
 * The three shapes a mark can take:
 *
 * - **no dot** — an 8px spacer rather than nothing at all, so a row without a
 *   dot keeps its label on the same offset as the rows around it.
 * - **ping** — a solid dot under an expanding halo. Means blocked on you, and
 *   it REPLACES the underlying state rather than layering over it: a task that
 *   needs a human says only that, so the halo can never read as decoration on
 *   top of some other colour.
 * - **plain or pulsing** — the tone's `.dot` class, with `.pulse-soft` when
 *   something is running.
 *
 * `label` decides accessibility: pass one and the dot is an image with that
 * name, omit it and the dot is hidden from the accessibility tree because
 * something beside it already says the same thing.
 */
export function StatusMarkDot({
  mark,
  label,
  hollow = false,
  className,
}: {
  mark: StatusMark;
  label?: string;
  /** Draw a ring instead of a disc — the status is about a PLAN, not code.
   *  Decided by `taskStateHollow`, never at a call site. */
  hollow?: boolean;
  className?: string;
}) {
  const tone = markTone(mark);
  const a11y =
    label === undefined
      ? ({ "aria-hidden": true } as const)
      : ({ role: "img", "aria-label": label, title: label } as const);

  if (tone === null) {
    // Nothing is drawn, but the row still holds the 8px so its label lines up
    // with its neighbours' — and a named dot keeps its name as screen-reader
    // text, because "cancelled" is exactly the thing the missing dot was saying.
    return (
      <span className={cn("size-2 shrink-0", className)} aria-hidden={label === undefined}>
        {label === undefined ? null : <span className="sr-only">{label}</span>}
      </span>
    );
  }

  if (markAnimation(mark) === "ping") {
    return (
      <span
        className={cn(
          "relative inline-flex size-2 shrink-0 items-center justify-center",
          className,
        )}
        {...a11y}
      >
        {/* No `aria-hidden` on either half: when `label` is set the wrapper is
            `role="img"`, which already hides its subtree, and when it is not the
            wrapper is itself hidden. Marking them again only made the markup
            claim the dot was decorative even where it is the labelled thing. */}
        {/* The halo stays a solid wash even when the core is hollow: it is the
            expanding interrupt, not a second copy of the dot, and a ring of it
            at 8px reads as a smudge rather than urgency. */}
        <span className="dot-halo animate-ping" />
        <span className={cn("dot relative", tone, hollow && "hollow")} />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "dot",
        tone,
        hollow && "hollow",
        markAnimation(mark) === "pulse" && "pulse-soft",
        className,
      )}
      {...a11y}
    />
  );
}
