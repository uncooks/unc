"use client";

import { cn } from "@/lib/utils";

/** Which body a review surface shows: the marked-up diff, the base, or the new snapshot. */
export type ContentMode = "changes" | "old" | "new";

const MODES: { id: ContentMode; label: string }[] = [
  { id: "old", label: "Old" },
  { id: "changes", label: "Changes" },
  { id: "new", label: "New" },
];

/**
 * The old | changes | new switcher a document or plan drawer puts beside its
 * corner controls. Comments are taken only in `new`; hosts hide the switcher
 * when there is no earlier version to compare against.
 */
export function ContentModeSwitcher({
  mode,
  onModeChange,
}: {
  mode: ContentMode;
  onModeChange: (mode: ContentMode) => void;
}) {
  return (
    <div className="seg" role="tablist" aria-label="Content view">
      {MODES.map((entry) => (
        <button
          key={entry.id}
          type="button"
          role="tab"
          aria-selected={mode === entry.id}
          onClick={() => {
            if (entry.id !== mode) onModeChange(entry.id);
          }}
          className={cn("seg-item", mode === entry.id && "active")}
          data-testid={`content-mode-${entry.id}`}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
}
