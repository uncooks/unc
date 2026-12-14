"use client";

import { useSyncStatus } from "@/hooks/use-sync-status";

export function ConnectionEdge() {
  const { status } = useSyncStatus();
  return (
    <div className="connection-edge" data-state={status}>
      <span className="sr-only" role="status">
        {status === "disconnected"
          ? "Disconnected — retrying…"
          : status === "updating"
            ? "Updating…"
            : null}
      </span>
    </div>
  );
}
