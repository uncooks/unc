"use client";

import { toast } from "sonner";
import { cn } from "@/lib/utils";

/**
 * The gap since the row above, in ONE unit and at most four glyphs (`+45m`,
 * `+2h`). Not a stopwatch: the gutter is 32px and the four-glyph case already
 * crops there, so a second unit (`+1h20m`) would lose most of itself — and it
 * answers a question nobody asked of a rhythm marker anyway. The exact instant
 * is a click away.
 */
function elapsedLabel(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `+${String(s)}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `+${String(m)}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `+${String(h)}h`;
  return `+${String(Math.round(h / 24))}d`;
}

/**
 * When a row happened, as a chip in the row's control gutter — the column just
 * outside its free edge, in the padding the transcript column already has.
 *
 * Absolute, always, for every row shape. That is the whole point: a stamp in
 * flow is invisible at rest and still takes its width, so a row pinned to the
 * transcript's right edge stops meeting it, and a row with no line of its own
 * needs the gap above tuned per shape. Out of flow there is one placement for
 * every row, and the only variation is vertical: a person's own bubble already
 * has its avatar at the top of that column, so its chip drops below the face
 * (`is-below-avatar`).
 *
 * Revealed on hover and invisible at rest: a column of times down a long
 * transcript is something the eye has to skip on every line, and it competes
 * with the identifiers that carry the meaning here.
 *
 * The label is a DURATION, which no locale or timezone can disagree about, so
 * it renders identically on the server and the client and needs no mount gate.
 * The absolute instant — the thing a locale does own — is reached by clicking:
 * the ISO string goes to the clipboard and the toast states it in full. That
 * path works on touch, which is what `title` alone never did.
 */
export function TranscriptTime({
  createdAt,
  previousAt,
  className,
}: {
  createdAt: string;
  /** The row above's timestamp. Null for the first row of the transcript,
   *  which has no gap to state and so renders nothing — its "when" is the
   *  task's own, and the header above it owns that. */
  previousAt: string | null;
  className?: string;
}) {
  const at = new Date(createdAt);
  const prev = previousAt != null ? new Date(previousAt) : null;
  if (Number.isNaN(at.getTime())) return null;
  if (prev == null || Number.isNaN(prev.getTime())) return null;

  const gap = at.getTime() - prev.getTime();
  // Clock skew between the row above and this one. There is no gap to state.
  if (gap < 0) return null;

  return (
    <button
      type="button"
      className={cn("chat-row-time", className)}
      aria-label="Copy timestamp"
      // Set on the first hover rather than rendered, because the string is
      // locale- and timezone-resolved: as an attribute it would differ between
      // the server pass and the browser and trip hydration, and gating it on
      // `useMounted` would cost every row in the transcript a second render for
      // a tooltip most rows never show.
      onPointerEnter={(e) => {
        e.currentTarget.title ||= at.toLocaleString(undefined, {
          dateStyle: "full",
          timeStyle: "long",
        });
      }}
      onClick={() => {
        void (async () => {
          try {
            await navigator.clipboard.writeText(at.toISOString());
            // The absolute time, stated where a coarse pointer can read it.
            toast.success(
              `Copied ${at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}`,
            );
          } catch {
            toast.error("Could not copy to clipboard");
          }
        })();
      }}
    >
      <time dateTime={createdAt}>{elapsedLabel(gap)}</time>
    </button>
  );
}
