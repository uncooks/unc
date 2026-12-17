"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { isRealtimeShutdown } from "@/contexts/realtime-shutdown";
import { useViewer } from "@/contexts/viewer";
import {
  historicalBranchItemKey,
  startHistoricalBranchOpen,
  type HistoricalBranchItem,
  type HistoricalBranchOpenHandle,
} from "@/lib/historical-branch-open";

/** One committed (row, viewer) identity; revoked in the commit that replaces it. */
interface Ownership {
  live: boolean;
  refreshing: boolean;
  handle: HistoricalBranchOpenHandle | null;
}

/**
 * The explicit open for one historical branch row. `open` is null when the row
 * has no owning task or no exact artifact/event identity: it renders as text.
 *
 * A reply is used only by the identity that asked for it. The ownership token
 * lives in a layout effect, so the commit that removes the row or gives it
 * another task, item or viewer revokes the token and closes the reserved tab
 * before any later reply can be handled, not one passive-effect flush later.
 */
export function useHistoricalBranchOpen(
  item: HistoricalBranchItem | null,
  projectId: string,
): { open: (() => void) | null; pending: boolean } {
  const utils = trpc.useUtils();
  const viewerId = useViewer()?.id ?? null;
  const key = item ? historicalBranchItemKey(item) : null;
  const owner = useRef<Ownership | null>(null);
  const [pendingHandle, setPendingHandle] = useState<HistoricalBranchOpenHandle | null>(null);

  useLayoutEffect(() => {
    const token: Ownership = { live: true, refreshing: false, handle: null };
    owner.current = token;
    return () => {
      token.live = false;
      token.handle?.cancel();
      if (owner.current === token) owner.current = null;
    };
  }, [key, viewerId, projectId]);

  if (!item) return { open: null, pending: false };

  const open = () => {
    const token = owner.current;
    if (!token?.live || token.refreshing) return;
    // Repeated clicks on a live reservation add nothing; a closed tab ends it.
    if (token.handle?.isWaiting()) return;
    token.handle?.cancel();
    const handle = startHistoricalBranchOpen(item, projectId, {
      reserve: () => window.open("about:blank", "_blank"),
      resolve: (input, signal) =>
        "sha" in input
          ? utils.client.task.resolveHistoricalCommitLink.mutate(input, { signal })
          : utils.client.task.resolveHistoricalBranchLink.mutate(input, { signal }),
      isCurrent: () => token.live && !isRealtimeShutdown(),
    });
    token.handle = handle;
    setPendingHandle(handle);
    void handle.outcome.then(async (outcome) => {
      if (token.live && token.handle === handle && !isRealtimeShutdown()) {
        const kind = "sha" in item ? "commit" : "branch";
        if (outcome === "denied") {
          toast.error("Couldn't verify this " + kind);
          if ("sha" in item) {
            // The probe can record a conflict without changing the task version.
            // Let the drawer's local read decide whether a retry is still valid.
            token.refreshing = true;
            await utils.task.artifactSlice.invalidate({ projectId, taskId: item.taskId });
            token.refreshing = false;
          }
        } else if (outcome === "blocked") toast.error("Couldn't open a new tab for this " + kind);
      }
      if (token.handle === handle) token.handle = null;
      setPendingHandle((current) => (current === handle ? null : current));
    });
  };

  return { open, pending: pendingHandle !== null };
}
