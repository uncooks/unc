"use client";

import { useEffect, type ReactNode } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatVerboseSsrProvider } from "@/components/chat-verbose";
import { RefIconSprite } from "@/components/ref-icon-sprite";
import { runStartupPrune } from "@/lib/client-db/deferred-prune";
import { runWhenIdle } from "@/lib/idle";
import { preloadShellOverlays } from "@/lib/preload-shell-overlays";
import { armAuthRedirect } from "@/lib/auth-redirect";

/**
 * Providers that only the signed-in app needs.
 *
 * Split out of `Providers` so the signed-out routes stop paying for them: none
 * of `/login`, `/claim` or `/invitations` renders a tooltip or a toast (they
 * report errors through inline alerts), no `useChatVerbose` consumer lives
 * outside `(app)`, and sweeping the task journal for a visitor who is not
 * signed in is pure waste. `/onboarding` does toast, so it mounts its own
 * `Toaster` rather than dragging this whole tree back to the root.
 */
export function AppProviders({
  children,
  chatVerbose,
}: {
  children: ReactNode;
  /** The verbosity the server stamped onto `<html data-chat-verbose>` for this
   *  render. Feeds `useChatVerbose`'s hydration snapshot so the first committed
   *  render agrees with the attribute — see `ChatVerboseSsrProvider`. */
  chatVerbose: boolean;
}) {
  // Whole-task LRU eviction of the IndexedDB event journal and task slices,
  // once per app start and at idle, so it stays off the bootstrap read and the
  // first journal load. Task warm-up waits for it to settle. The same idle
  // moment fetches the chunks of the lazily mounted overlays.
  useEffect(
    () =>
      runWhenIdle(
        () => {
          void runStartupPrune();
          preloadShellOverlays();
        },
        { timeout: 5_000 },
      ),
    [],
  );

  // A tRPC `UNAUTHORIZED` or a websocket close with the session gone sends the
  // user to `/login` with a return path. Armed only here, in the signed-in tree.
  useEffect(() => armAuthRedirect(), []);

  return (
    <TooltipProvider delay={0}>
      <ChatVerboseSsrProvider value={chatVerbose}>
        <RefIconSprite />
        {children}
      </ChatVerboseSsrProvider>
    </TooltipProvider>
  );
}
