"use client";

import type { ReactNode } from "react";
import { MobileDrawer } from "@/components/ui/mobile-drawer";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarResizeHandle,
  useRightSidebar,
} from "@/components/ui/sidebar";
import { useIsNarrow } from "@/hooks/use-mobile";

/**
 * The right sidebar's chrome, shared by every variant that fills it.
 *
 * There are two now — task meta and document meta — and they agree on
 * everything structural: the drawer below `lg`, the 16px collapsed rail, the
 * docked panel with its resize handle, and the `.rside-body` scroller whose
 * `gap-6` sets the rhythm between sections. Only the sections differ, so only
 * the sections live in the variants.
 *
 * `.rside-body` publishes `--carve-pad`, which the selected agent chip bleeds
 * by; keep it on the scrolling column, not on an ancestor.
 */
export function RightSidebarShell({
  ariaLabel,
  children,
  footer,
  drawers,
  collapsedOpenerLabel,
}: {
  /** Names the mobile drawer for assistive tech — "Task panel", "Document panel". */
  ariaLabel: string;
  children: ReactNode;
  footer?: ReactNode;
  /** Dialogs that must render in BOTH the narrow and docked branches. */
  drawers?: ReactNode;
  /**
   * Names a native button on the collapsed desktop rail. Without it the rail is
   * the mouse-only resize handle; with it, keyboard and assistive technology can
   * reopen a panel that holds controls found nowhere else (task Pause/Resume).
   */
  collapsedOpenerLabel?: string;
}) {
  const isNarrow = useIsNarrow();
  const {
    open: rightOpen,
    toggleOpen: toggleRightOpen,
    setOpen: setRightOpen,
    widthPx: rightWidthPx,
    setWidthPx: setRightWidthPx,
    dragProgress: rightDragProgress,
  } = useRightSidebar();

  const body = (
    <>
      <SidebarContent>
        {/* h-full, NOT a --banner-h calc: this body renders into BOTH the docked
            desktop sidebar and the MobileDrawer, and only the docked one is
            displaced by the banner. */}
        <ScrollArea className="scroll-fade h-full">
          <div className="flex flex-col gap-6 rside-body">{children}</div>
        </ScrollArea>
      </SidebarContent>
      {footer ? <SidebarFooter className="px-4 pt-0 pb-2.5">{footer}</SidebarFooter> : null}
    </>
  );

  if (isNarrow) {
    return (
      <>
        <MobileDrawer
          open={rightOpen}
          onClose={() => {
            setRightOpen(false);
          }}
          side="right"
          progress={rightDragProgress}
          expandable
          aria-label={ariaLabel}
          className="rside-drawer w-[95vw] max-w-[18rem] bg-[var(--content)] text-t1 sm:max-w-[80vw] md:max-w-[60vw]"
        >
          {body}
        </MobileDrawer>
        {drawers}
      </>
    );
  }

  return (
    <>
      {!rightOpen ? (
        <div
          className="sticky top-0 hidden h-[calc(100svh-var(--banner-h,0px))] transition-[height] duration-200 ease-out lg:flex relative"
          style={{ width: "16px" }}
        >
          {collapsedOpenerLabel ? (
            <button
              type="button"
              aria-label={collapsedOpenerLabel}
              onClick={toggleRightOpen}
              className="absolute inset-0 w-full cursor-pointer outline-none after:absolute after:inset-y-0 after:left-0 after:w-[2px] after:transition-colors hover:after:bg-sidebar-border focus-visible:[outline:var(--focus-ring)] focus-visible:-outline-offset-2"
            />
          ) : (
            <SidebarResizeHandle
              side="right"
              onToggle={toggleRightOpen}
              widthPx={rightWidthPx}
              onResize={setRightWidthPx}
              className="inset-0 w-full cursor-pointer"
            />
          )}
        </div>
      ) : (
        <RightSidebarDock>
          <SidebarResizeHandle
            side="right"
            onToggle={toggleRightOpen}
            widthPx={rightWidthPx}
            onResize={setRightWidthPx}
          />
          {body}
        </RightSidebarDock>
      )}
      {drawers}
    </>
  );
}

/**
 * The docked panel at `lg` and up: sticky, full shell height under the notice
 * band, at the provider's width. `RightSidebarShell` fills it with the resize
 * handle and the sections. `AppShellSkeleton` fills it with bars while the
 * client cache bootstraps. That is why the dock reads neither `open` nor
 * `useIsNarrow`: both differ between the server render and a narrow client's
 * first render, and below `lg` the dock is hidden anyway.
 */
export function RightSidebarDock({ children }: { children: ReactNode }) {
  const { widthPx } = useRightSidebar();
  return (
    <Sidebar
      collapsible="none"
      className="sticky top-0 hidden h-[calc(100svh-var(--banner-h,0px))] transition-[height] duration-200 ease-out lg:flex"
      side="right"
      style={{ width: `${String(widthPx)}px` }}
    >
      {children}
    </Sidebar>
  );
}
