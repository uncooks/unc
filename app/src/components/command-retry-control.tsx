"use client";

import type { CommandOverlayEntry } from "@/lib/command-contract";

export function CommandRetryControl({
  entries,
  discard,
}: {
  entries: readonly CommandOverlayEntry[];
  discard: (commandId: string) => void;
}) {
  return (
    <>
      {entries
        .filter((entry) => entry.hadUnknownAttempt)
        .map((entry) => (
          <button
            key={entry.commandId}
            type="button"
            className="iconbtn"
            aria-label={`Stop retrying ${entry.label}`}
            title="Stop retrying. The server may already have applied this action."
            onClick={() => {
              discard(entry.commandId);
            }}
          >
            ×
          </button>
        ))}
    </>
  );
}
