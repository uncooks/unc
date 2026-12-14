"use client";

import { SidebarInset, useRightSidebar, useSidebar } from "@/components/ui/sidebar";
import { useRouteEntities } from "@/contexts/route-entities";
import { cn } from "@/lib/utils";
import { PanelLeftOpenIcon, PanelRightOpenIcon } from "lucide-react";
import { RealtimeStatusIndicator } from "@/components/realtime-status-indicator";
import { useEdgeDrawerGesture } from "@/hooks/use-edge-drawer-gesture";
import { useIsNarrow } from "@/hooks/use-mobile";
import { NOTIFICATION_TONE_VAR } from "@/components/notification-cards";
import { useVisibleNotificationCards } from "@/contexts/notification-cards";
import { notificationBadge } from "@/lib/notification-display";

export function AppMainInset({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const {
    open: rightOpen,
    toggleOpen: toggleRightOpen,
    setOpen: setRightOpen,
    available: rightAvailable,
    setDragProgress: setRightDragProgress,
  } = useRightSidebar();
  const { isMobile, openMobile, setOpenMobile, setMobileDragProgress, toggleSidebar } =
    useSidebar();
  const { onDocumentRoute } = useRouteEntities();
  const isNarrow = useIsNarrow();
  const badge = notificationBadge(useVisibleNotificationCards());

  // Edge-drag gestures make the sidebars follow the finger and settle on
  // release (see useEdgeDrawerGesture). The left drawer is a phone-only overlay
  // (`isMobile`); the right drawer is an overlay on all narrow widths
  // (`isNarrow`, phones + tablets). Desktop is untouched.
  useEdgeDrawerGesture({
    leftEnabled: isMobile,
    rightEnabled: isNarrow,
    leftOpen: openMobile,
    rightOpen,
    rightAvailable,
    setLeftProgress: setMobileDragProgress,
    setRightProgress: setRightDragProgress,
    setLeftOpen: setOpenMobile,
    setRightOpen,
  });

  return (
    <AppMainFrame
      className={className}
      chrome={
        <div className="pointer-events-none absolute top-0 right-[env(safe-area-inset-right)] left-(--main-inset-left) z-50 lg:hidden">
          <RealtimeStatusIndicator />
          <div className="pointer-events-none absolute inset-x-0 top-0 z-50 flex justify-between p-2">
            {/* Both drawer triggers are plain `.iconbtn`s, the app's quiet icon
            button — the old pair mixed a shadcn `SidebarTrigger` (ghost button,
            `--accent` hover) with a hand-rolled bordered chip, so the two edges
            of the same bar looked unrelated. The `*Open` panel glyphs carry a
            direction arrow: on mobile these only ever open a drawer, the drawer
            closes itself. */}
            <div className="pointer-events-auto">
              <button
                type="button"
                onClick={() => {
                  toggleSidebar();
                }}
                className="iconbtn relative size-7"
                aria-label={
                  badge
                    ? `Open navigation, ${String(badge.count)} notification${badge.count === 1 ? "" : "s"}`
                    : "Open navigation"
                }
              >
                <PanelLeftOpenIcon className="size-4" />
                {/* Pending notifications live at the top of the left sidebar, which
                is closed on these widths: count, coloured by the highest
                severity. */}
                {badge && (
                  <span
                    aria-hidden="true"
                    data-testid="notification-toggle-badge"
                    data-severity={badge.severity}
                    className="absolute -top-1 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold text-white"
                    style={{ background: NOTIFICATION_TONE_VAR[badge.severity] }}
                  >
                    {badge.count > 9 ? "9+" : String(badge.count)}
                  </span>
                )}
              </button>
            </div>
            {rightAvailable && (
              <div className="pointer-events-auto">
                <button
                  type="button"
                  onClick={() => {
                    toggleRightOpen();
                  }}
                  className="iconbtn size-7"
                  // Names the panel it opens: the right sidebar is task meta on a
                  // task route and document meta on a document one, and this is the
                  // only way in below `lg`, where it opens as a drawer.
                  aria-label={onDocumentRoute ? "Open document panel" : "Open task panel"}
                >
                  <PanelRightOpenIcon className="size-4" />
                </button>
              </div>
            )}
          </div>
        </div>
      }
    >
      {children}
    </AppMainFrame>
  );
}

/**
 * The main column's geometry without its chrome: the inset beside the left
 * sidebar, the top padding that clears the mobile bar, and the safe-area body.
 * `AppMainInset` fills `chrome` with the realtime indicator and the drawer
 * triggers. `AppShellSkeleton` renders the frame bare, because both of those
 * read contexts that mount only after the client cache bootstrap.
 */
export function AppMainFrame({
  children,
  chrome,
  className,
  "data-testid": testId,
}: {
  children: React.ReactNode;
  chrome?: React.ReactNode;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <SidebarInset
      className={cn(
        // pt-11 = 44px: the mobile bar is a 28px row inset 8px from the top
        // (`top-2` on the status indicator, `py-2` on the trigger row), so
        // 8 + 28 + 8 clears it with the SAME gap below as above. `pt-14` (56px)
        // left a 12px void under the bar.
        "relative flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent pt-11 [--main-inset-left:env(safe-area-inset-left)] md:peer-data-[state=expanded]:[--main-inset-left:0px] lg:!m-0 lg:pt-0",
        className,
      )}
      data-testid={testId}
    >
      {chrome}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden pl-(--main-inset-left) pr-[env(safe-area-inset-right)]">
        {children}
      </div>
    </SidebarInset>
  );
}
