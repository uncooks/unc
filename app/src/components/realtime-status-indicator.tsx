"use client";

import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";

import { useEffect, useState } from "react";
import { useRequestActivity } from "@/hooks/use-request-activity";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { useRouteEntities } from "@/contexts/route-entities";
import { useChatScroller } from "@/contexts/chat-scroll";
import { Spinner } from "@/components/ui/spinner";
import { UncWordmark } from "@/components/brand-mark";
import { cn } from "@/lib/utils";

// A request that is still in flight after this long reads as "slow / hanging"
// and surfaces a Loading… pill. Fast requests (the common case) never trip it.
const SLOW_REQUEST_MS = 5000;

/**
 * Mobile top-bar center element (lives in the empty space between the sidebar
 * toggles). Cross-fades between:
 *  - a status pill for connectivity and catch-up, or "Loading…" when
 *    request activity persists for more than five seconds;
 *  - a context label — the current task `#<n> <title>`, or `unc` elsewhere.
 * The status pill takes over whenever there's something to report, and fades
 * back to the context label when things settle. Mobile only (`lg:hidden`).
 */
export function RealtimeStatusIndicator() {
  const { reason } = useSyncStatus();
  const busy = useRequestActivity();

  const [slow, setSlow] = useState(false);

  useEffect(() => {
    // Idle: nothing to arm. Slow is reset by the cleanup of the previous
    // (busy) run, so no synchronous setState is needed here.
    if (!busy) return;
    // Busy: flag as slow only if it's still busy after the threshold. setState
    // happens in the async timer / cleanup, never synchronously in the body.
    const id = setTimeout(() => {
      setSlow(true);
    }, SLOW_REQUEST_MS);
    return () => {
      clearTimeout(id);
      setSlow(false);
    };
  }, [busy]);

  const { projectId, taskId } = useRouteEntities();
  const { data: taskData } = useNormalizedTaskSnapshot(
    { projectId: projectId ?? "", taskId: taskId ?? "" },
    { enabled: Boolean(projectId && taskId) },
  );

  const statusLabel =
    reason === "offline"
      ? "Offline"
      : reason === "reconnecting"
        ? "Reconnecting…"
        : reason === "recovering"
          ? "Recovering…"
          : reason === "syncing"
            ? "Syncing…"
            : slow
              ? "Loading…"
              : null;
  const statusActive = statusLabel !== null;

  const contextLabel =
    taskId && taskData?.task
      ? `#${String(taskData.task.number)} ${
          taskData.task.title.trim().length > 0
            ? taskData.task.title
            : (taskData.task.briefExcerpt ?? "Task")
        }`
      : "unc";

  // The bar is the only fixed piece of chrome a thumb can reach in a long
  // chat, so it doubles as the jump control: tap to go to the top of the
  // conversation, tap again to come back to the newest message. Live only when
  // a transcript has registered itself and the status pill is not covering the
  // label.
  const scroller = useChatScroller();
  const tappable = scroller !== null && !statusActive;

  return (
    <div className="pointer-events-none absolute inset-x-0 top-2 z-50 flex justify-center px-14 lg:hidden">
      <div className="relative flex h-7 min-w-0 max-w-full items-center justify-center">
        {/* Status pill */}
        <div
          className={cn(
            "absolute inset-0 flex items-center justify-center transition-opacity duration-300",
            statusActive ? "opacity-100" : "opacity-0",
          )}
          aria-live="polite"
        >
          {statusLabel && (
            <div className="bg-content/90 text-t3 border-line inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs shadow-sm backdrop-blur-sm">
              <Spinner className="size-3" />
              <span>{statusLabel}</span>
            </div>
          )}
        </div>
        {/* Context label */}
        <div
          className={cn(
            "flex min-w-0 items-center justify-center transition-opacity duration-300",
            statusActive ? "opacity-0" : "opacity-100",
          )}
        >
          {/* Outside a task there is no title to show, so the slot holds the
              wordmark instead of the product's name set as text. `text-t1`
              feeds `currentColor`, which is the whole of its theme handling. */}
          {contextLabel === "unc" ? (
            <UncWordmark className="text-t1" />
          ) : tappable ? (
            <button
              type="button"
              data-testid="topbar-chat-scroll-toggle"
              aria-label="Jump to the top or bottom of the conversation"
              onClick={() => {
                scroller.toggleTopBottom();
              }}
              className="text-t1 pointer-events-auto max-w-full truncate text-xs font-medium"
            >
              {contextLabel}
            </button>
          ) : (
            // Content, not chrome — `--t1` like every other title in the app.
            <span className="text-t1 max-w-full truncate text-xs font-medium">{contextLabel}</span>
          )}
        </div>
      </div>
    </div>
  );
}
